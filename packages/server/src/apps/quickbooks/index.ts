/**
 * QuickBooks Online: a fake of the accounting API (v3) and of Intuit's OAuth 2.0 sign-in, one fake company per sandbox.
 *
 * Point a client at `<address>/quickbooks`:
 *
 *   /v3/company/<company id>/companyinfo, preferences, query, batch
 *   /v3/company/<company id>/customer, item, account, invoice, payment   (+ invoice/<id>/send)
 *   webhooks in Intuit's CloudEvents format (or the older eventNotifications one, with the `legacyWebhooks` setting)
 *   /connect/oauth2, /oauth2/v1/tokens/bearer, /v2/oauth2/tokens/revoke (and /oauth2/v1/tokens/revoke), /.well-known/openid-configuration
 *
 * The company id (Connect shows it) is worked out from the public key, which is also the OAuth client id; the client
 * secret is the sandbox's secret key. A server-side app can skip OAuth and send the secret key as the Bearer token.
 */
import type { Context } from "hono";
import { DOT, defineApp, json, type DataPanel, type Lk, type Note, type SavedRecordDto } from "../../define-app.js";
import { consentError, htmlResponse } from "../kit.js";
import { oauthRoutes, qbOpen } from "./oauth.js";
import { EVENTS } from "./records.js";
import { accountingRoutes } from "./routes.js";
import { busySpringWeek } from "./seed.js";
import {
  invoiceName,
  hideKeys,
  isVoided,
  money,
  ptDate,
  qbState,
  authFailure,
  QbFault,
  faultResponse,
  quickbooksRealm,
  type QbState,
} from "./state.js";
import { quickbooksTriggers } from "./triggers.js";
import crypto from "node:crypto";

export { quickbooksRealm };

/** QuickBooks answers a refused call in the shape that call's path uses: OAuth errors, the sign-in page, or a Fault. */
function qbError(status: number, message: string, c: Context): Response {
  const path = new URL(c.req.url).pathname.replace(/^\/quickbooks/, "");
  if (path.startsWith("/oauth2/")) {
    const error = status === 401 || status === 404 ? "invalid_client" : status === 429 ? "rate_limit_exceeded" : status >= 500 ? "server_error" : "invalid_request";
    return json({ error }, status === 404 ? 401 : status, { "cache-control": "no-store", pragma: "no-cache" });
  }
  if (path.startsWith("/connect/")) return htmlResponse(consentError("QuickBooks", status === 401 ? "Unknown client" : `Error ${status}`, status === 401 ? "That client_id does not belong to any sandbox here. Copy the Client ID from Connect." : message), status);
  if (status === 401) return authFailure(`Token invalid: AuthenticationFailed. ${message}`);
  if (status === 403) return faultResponse(new QbFault(403, "SystemFault", [{ Message: "message=ApplicationAuthorizationFailed; errorCode=003100; statusCode=403", Detail: message, code: "3100" }]));
  if (status === 429) return faultResponse(new QbFault(429, "SystemFault", [{ Message: "message=ThrottleExceeded; errorCode=003001; statusCode=429", Detail: message, code: "3001" }]));
  if (status === 404) return faultResponse(new QbFault(404, "ValidationFault", [{ Message: "Resource Not Found", Detail: message, code: "404" }]));
  if (status >= 500) return faultResponse(new QbFault(status, "SystemFault", [{ Message: "An application error has occurred while processing your request", Detail: message, code: "10000" }]));
  return faultResponse(new QbFault(status, "ValidationFault", [{ Message: "Request has invalid or unsupported property", Detail: message, code: "2010" }]));
}

/* ----- Saved data ----- */

const invoiceState = (lk: Lk<QbState>, inv: any): { text: string; tone?: SavedRecordDto["tone"] } => {
  if (isVoided(inv)) return { text: "Voided", tone: "muted" };
  if (Number(inv.Balance) <= 0) return { text: "Paid" };
  if (String(inv.DueDate) < ptDate(lk.now())) return { text: "Past due", tone: "error" };
  return { text: Number(inv.Balance) < Number(inv.TotalAmt) ? "Partly paid" : "Open", tone: "warn" };
};

const data: DataPanel<QbState> = {
  collections(lk) {
    const s = lk.state;
    const newest = <T,>(rows: T[]) => [...rows].reverse();
    return [
      {
        id: "customers",
        label: "Customers",
        records: newest(s.data.Customer).map((c) => ({ id: c.Id, primary: c.DisplayName, secondary: c.PrimaryEmailAddr?.Address ?? "", meta: `${c.Active === false ? "Inactive \u00b7 " : ""}${money(c.Balance ?? 0)} owed`, tone: c.Active === false ? ("muted" as const) : undefined })),
      },
      {
        id: "invoices",
        label: "Invoices",
        records: newest(s.data.Invoice).map((inv) => {
          const st = invoiceState(lk, inv);
          return { id: inv.Id, primary: `Invoice ${invoiceName(inv)}`, secondary: inv.CustomerRef?.name ?? "", meta: `${money(inv.TotalAmt)}${DOT}${st.text}`, tone: st.tone };
        }),
      },
      {
        id: "payments",
        label: "Payments",
        records: newest(s.data.Payment).map((p) => {
          const invs = (p.Line ?? []).flatMap((l: any) => (l.LinkedTxn ?? []).map((t: any) => s.data.Invoice.find((i) => i.Id === t.TxnId))).filter(Boolean);
          return { id: p.Id, primary: `Payment of ${money(p.TotalAmt)}`, secondary: p.CustomerRef?.name ?? "", meta: `${p.TxnDate}${invs.length ? `${DOT}invoice ${invoiceName(invs[0])}` : ""}`, tone: p.PrivateNote === "Voided" ? ("muted" as const) : undefined };
        }),
      },
      {
        id: "items",
        label: "Items",
        records: newest(s.data.Item).map((i) => ({ id: i.Id, primary: i.Name, secondary: i.Type, meta: money(i.UnitPrice ?? 0), tone: i.Active === false ? ("muted" as const) : undefined })),
      },
    ];
  },
};

/* ----- Activity ----- */

/** A sentence for whatever a route did not already describe (keys the request carried are hidden in it). */
function describe(req: { method: string; path: string; status: number; response: string | null; lk: Lk<QbState> }): Note | void {
  const note = describeRaw(req);
  if (!note) return;
  return { ...note, sentence: note.sentence === undefined ? undefined : hideKeys(req.lk, note.sentence), title: note.title === undefined ? undefined : hideKeys(req.lk, note.title) };
}

function describeRaw(req: { method: string; path: string; status: number; response: string | null }): Note | void {
  let res: any = null;
  try {
    res = req.response ? JSON.parse(req.response) : null;
  } catch {
    /* not JSON */
  }
  if (req.status >= 400) {
    const msg = String(res?.Fault?.Error?.[0]?.Message ?? res?.fault?.error?.[0]?.message ?? res?.error ?? "").replace(/\s+/g, " ").slice(0, 140);
    return { sentence: `QuickBooks turned down ${req.method} ${req.path}${msg ? `: ${msg}` : ""} (${req.status})`, title: "Refused request", attention: req.status >= 500 || undefined };
  }
  if (req.path.startsWith("/.well-known/")) return { sentence: "Read QuickBooks' sign-in settings", title: "Read discovery document" };
  if (req.path === "/connect/oauth2") return { sentence: "Showed the fake QuickBooks sign-in page", title: "Open sign-in page" };
  return { sentence: `Your app called QuickBooks (${req.method} ${req.path})`, title: `${req.method === "GET" ? "Read" : "Call"} ${req.path.split("/").filter(Boolean).pop() ?? "/"}`.slice(0, 60) };
}

export default defineApp<QbState>({
  id: "quickbooks",
  name: "QuickBooks",
  path: "/quickbooks",
  category: "Accounting",
  // Bearer carries the access token (the secret key, or one the sign-in flow issued). Basic carries Intuit's token request
  // credentials, clientId:clientSecret, so its password (the secret key) finds the sandbox.
  auth: [{ kind: "bearer" }, { kind: "basic-pass" }],
  error: qbError,
  state: qbState,
  open: qbOpen,
  routes(app) {
    oauthRoutes(app);
    accountingRoutes(app);
  },
  // Webhooks are sent in Intuit's CloudEvents format; a sandbox whose app still reads the older `eventNotifications`
  // body turns this on (PUT /_lookalyke/api/apps/quickbooks/settings with { "patch": { "legacyWebhooks": true } }).
  settings: () => ({ legacyWebhooks: false }),
  // Intuit's webhook signature, the same for both formats: base64 of HMAC-SHA256 over the raw body, keyed with the verifier token.
  sign: ({ secret, body }) => ({ "intuit-signature": crypto.createHmac("sha256", secret).update(body).digest("base64") }),
  triggers: quickbooksTriggers,
  seeds: { "busy-spring-week": busySpringWeek },
  describe,
  events: EVENTS,
  data,
  notes: [
    "Revoke answers at Intuit's /v2/oauth2/tokens/revoke (what the discovery document names) and at the older /oauth2/v1/tokens/revoke; a token this sandbox never issued answers 400. The discovery document lists what Intuit's does except userinfo_endpoint and jwks_uri: this fake has no OpenID Connect, so there is no id_token and no user info.",
    "Point your client at <address>/quickbooks. The Client ID is the sandbox's public key, the Client secret is its secret key, and the Company ID is the 16 digits Connect shows (a different company ID in the URL answers 403).",
    "A server-side app can skip OAuth and send the secret key as the Bearer token. To try the sign-in flow instead, open /connect/oauth2 (a plainly labelled fake page, not Intuit's) with a scope: a link with no scope goes back to your app with error=invalid_scope. The code exchange needs the same redirect_uri as the link. Tokens last one hour, refresh tokens rotate like Intuit's, and any refresh token your app already holds is accepted until it is revoked.",
    "A refresh token lasts 100 days from its last use and never longer than five years from the sign-in, as Intuit's do since 2026. Send the header x-include-refresh-token-hard-expires-in: true on a token request to get x_refresh_token_hard_expires_in, the seconds left of the five years.",
    "Records carry SyncToken, MetaData in Pacific time, and domain QBO. Updating needs the current SyncToken (an old one answers Fault 5010, Stale Object Error); `sparse: true` changes only the fields sent. A customer is made inactive with Active: false, and queries leave inactive records out unless they ask for them.",
    "Invoices get DocNumber from 1043 on the Busy spring week data (1001 on an empty sandbox), a due date from the payment terms, and a Balance. A payment with Line.LinkedTxn lowers that Balance; operation=delete removes an invoice, and is refused while payments are applied to it (what Intuit does there is not documented).",
    "operation=void zeroes an invoice. If payments were applied to it they are un-applied, as Intuit describes: the amounts go back to each payment's UnappliedAmt and the links between them are cleared. A payment is voided the way Intuit's SDKs do it, POST /payment?operation=update&include=void; /payment?operation=void also works here, which is a Lookalyke convenience and not Intuit's.",
    "The query language handles select * / count(*) / field lists, where with = < > <= >= like in joined by and, order by, startposition and maxresults, and CURRENT_DATE. Id takes only = and in, as Intuit says; a query that cannot be read answers Fault 4000 and one that names something unknown 4001, with the reason in Detail. Entities this fake keeps no records of (Vendor, Bill, Estimate, ...) answer with an empty QueryResponse. Not covered: reports, CDC, attachments, PDFs, taxes, multi-currency.",
    "A batch takes at most 30 requests, the most Intuit recommends in one batch (the number its servers enforce is not published); more answers Fault 1040, Batch size exceeds allowed limit.",
    "Webhooks go to the sandbox's address in Intuit's CloudEvents format: a JSON array with one event for every record a request changed (a payment sends qbo.payment.created.v1 and qbo.invoice.updated.v1), each with specversion, id, source, type, datacontenttype, time, intuitentityid, intuitaccountid (the company ID) and an empty data. They are signed in the intuit-signature header (base64 HMAC-SHA256 of the raw body, keyed with the signing secret shown in Webhooks).",
    "The event names created, updated and deleted are Intuit's own. Intuit publishes no name for a void or an emailed invoice, so qbo.invoice.void.v1, qbo.payment.void.v1 and qbo.invoice.emailed.v1 follow what a third-party guide reports seeing and may differ from the real ones. The body is sent as application/json; Intuit says CloudEvents may arrive as application/cloudevents+json, so your endpoint should not turn a request down for its content type.",
    "If your app still reads the format Intuit used before (eventNotifications, which it asked every app to move off by May 15, 2026), turn on the legacyWebhooks setting for the sandbox: PUT /_lookalyke/api/apps/quickbooks/settings with { \"patch\": { \"legacyWebhooks\": true } }. The signature is the same.",
    "Answers are always JSON, even if a client forgot Accept: application/json (the real service would answer XML).",
  ],
});
