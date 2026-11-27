/**
 * Zoho Books: a fake of the Books API (v3) and of Zoho's accounts server for OAuth, one fake organization per sandbox.
 *
 * Point your app's Zoho accounts address (`ZOHO_ACCOUNTS_URL`) at `<address>/zoho`. The token answer names that same
 * address as the `api_domain`, so the Books calls follow to `<address>/zoho/books/v3/...`.
 *
 *   /oauth/v2/auth, /oauth/v2/token, /oauth/v2/token/revoke
 *   /books/v3/organizations, contacts, items, invoices, customerpayments
 *
 * The client secret is the sandbox's secret key (the client id is free), and a server-side app can skip OAuth and send
 * the secret key as `Authorization: Zoho-oauthtoken <secret key>`. The organization id comes from GET /organizations.
 */
import type { Context } from "hono";
import { DOT, defineApp, json, lkOf, type DataPanel, type Lk, type Note, type SavedRecordDto } from "../../define-app.js";
import { consentError, htmlResponse } from "../kit.js";
import { booksRoutes } from "./books.js";
import { oauthRoutes, zohoOpen } from "./oauth.js";
import { balances, statusOf } from "./records.js";
import { busySpringWeek } from "./seed.js";
import { zohoTriggers } from "./triggers.js";
import { hideKeysInNotes, money, ptDate, zjson, zohoOrgId, zohoState, type ZohoState } from "./state.js";

export { zohoOrgId };

/** Zoho answers a refused call in the shape that call's path uses: an OAuth error, the sign-in page, or `{ code, message }`. */
function zohoError(status: number, message: string, c: Context): Response {
  const path = new URL(c.req.url).pathname.replace(/^\/zoho/, "");
  if (path.startsWith("/oauth/v2/auth")) return htmlResponse(consentError("Zoho", status === 401 ? "invalid_client" : `Error ${status}`, status === 401 ? "No sandbox here owns that client. Use the sandbox's secret key as the client_secret." : message), status);
  if (path.startsWith("/oauth/")) {
    if (status === 429) return json({ error: "Access Denied", error_description: "You have made too many requests continuously. Please try again after some time." }, 429, { "cache-control": "no-store" });
    // A token request finds its sandbox by the client_secret, so one that found none had a secret no sandbox owns:
    // Zoho's invalid_client_secret ("the parameter client_secret is missing or its value is invalid").
    const unowned = path === "/oauth/v2/token" && (status === 401 || status === 404);
    return json({ error: status >= 500 ? "server_error" : unowned ? "invalid_client_secret" : "invalid_client" }, status >= 500 ? status : 400, { "cache-control": "no-store", pragma: "no-cache" });
  }
  if (status === 401 || status === 403) return zjson({ code: 57, message: "You are not authorized to perform this operation" }, status);
  if (status === 404) return zjson({ code: 5, message }, 404);
  // Zoho's own wording (typo included): the per-minute limit, code 44, from the API call limits section of its docs.
  if (status === 429) return zjson({ code: 44, message: "For security reasons your organization has been blocked as it have exceeded the maximum number of requests per minute that can originate from an organization." }, 429);
  if (status >= 500) return zjson({ code: 1000, message: "Internal error" }, status);
  return zjson({ code: 1, message }, status);
}

/* ----- Saved data ----- */

const STATUS_TEXT: Record<string, string> = { draft: "Draft", sent: "Sent", overdue: "Past due", partially_paid: "Partly paid", paid: "Paid", void: "Voided" };
const STATUS_TONE: Record<string, SavedRecordDto["tone"]> = { draft: "muted", sent: "warn", overdue: "error", partially_paid: "warn", void: "muted" };

const data: DataPanel<ZohoState> = {
  collections(lk: Lk<ZohoState>) {
    const s = lk.state;
    const today = ptDate(lk.now());
    const newest = <T,>(rows: T[]) => [...rows].reverse();
    return [
      {
        id: "customers",
        label: "Customers",
        records: newest(s.contacts).map((c) => {
          const primary = c.contact_persons.find((p: any) => p.is_primary_contact);
          return { id: c.contact_id, primary: c.contact_name, secondary: primary?.email ?? "", meta: `${c.status === "inactive" ? "Inactive \u00b7 " : ""}${c.contact_type === "vendor" ? "Vendor \u00b7 " : ""}${money(balances(s, c.contact_id).owed)} owed`, tone: c.status === "inactive" ? ("muted" as const) : undefined };
        }),
      },
      {
        id: "invoices",
        label: "Invoices",
        records: newest(s.invoices).map((i) => {
          const status = statusOf(i, today);
          return { id: i.invoice_id, primary: `Invoice ${i.invoice_number}`, secondary: i.customer_name, meta: `${money(i.total)}${DOT}${STATUS_TEXT[status] ?? status}`, tone: STATUS_TONE[status] };
        }),
      },
      {
        id: "payments",
        label: "Payments",
        records: newest(s.payments).map((p) => ({ id: p.payment_id, primary: `Payment of ${money(p.amount)}`, secondary: p.customer_name, meta: `${p.date}${p.invoices[0] ? `${DOT}invoice ${p.invoices[0].invoice_number}` : ""}` })),
      },
      {
        id: "items",
        label: "Items",
        records: newest(s.items).map((i) => ({ id: i.item_id, primary: i.name, secondary: i.product_type, meta: money(i.rate), tone: i.status === "inactive" ? ("muted" as const) : undefined })),
      },
    ];
  },
};

/** A sentence for whatever a route did not already describe. */
function describe(req: { method: string; path: string; status: number; response: string | null }): Note | void {
  let res: any = null;
  try {
    res = req.response ? JSON.parse(req.response) : null;
  } catch {
    /* not JSON */
  }
  if (req.status >= 400) {
    const msg = String(res?.message ?? res?.error ?? "").replace(/\s+/g, " ").slice(0, 140);
    return { sentence: `Zoho Books turned down ${req.method} ${req.path}${msg ? `: ${msg}` : ""} (${req.status})`, title: "Refused request", attention: req.status >= 500 || undefined };
  }
  if (req.path === "/oauth/v2/auth") return { sentence: "Showed the fake Zoho sign-in page", title: "Open sign-in page" };
  return { sentence: `Your app called Zoho Books (${req.method} ${req.path})`, title: `${req.method === "GET" ? "Read" : "Call"} ${req.path.split("/").filter(Boolean).pop() ?? "/"}`.slice(0, 60) };
}

export default defineApp<ZohoState>({
  id: "zoho",
  name: "Zoho Books",
  path: "/zoho",
  category: "Accounting",
  auth: [{ kind: "authorization-prefix", prefix: "Zoho-oauthtoken " }, { kind: "bearer" }],
  error: zohoError,
  state: zohoState,
  open: zohoOpen,
  routes(app) {
    app.use("*", async (c, next) => {
      hideKeysInNotes(lkOf<ZohoState>(c));
      await next();
    });
    oauthRoutes(app);
    booksRoutes(app);
  },
  triggers: zohoTriggers,
  seeds: { "busy-spring-week": busySpringWeek },
  describe,
  data,
  notes: [
    "Set ZOHO_ACCOUNTS_URL to <address>/zoho. Token answers name that address as api_domain, so Books calls go to <address>/zoho/books/v3/. The client secret is the sandbox's secret key; the client id is not checked, but the sign-in page belongs to the sandbox whose public key (or the 1000.-style id made from it) is sent as client_id, and to the main sandbox otherwise.",
    "A server-side app can skip OAuth and send `Authorization: Zoho-oauthtoken <secret key>`. Tokens from /oauth/v2/token last one hour; a refresh token the sign-in page issued is held to its rules, while any other refresh token is accepted when the client secret is right. Token parameters go in the query string (as Zoho's docs show) or in a form body. A token with a narrow scope (ZohoBooks.invoices.READ) is refused with code 57 on what it does not cover; as in Zoho's API files, every POST needs the module's CREATE scope (marking an invoice sent or a contact inactive too) and only PUT needs UPDATE.",
    "Token errors carry Zoho's names: invalid_client_secret for a wrong client secret, invalid_code for a used or expired code or a bad refresh token, invalid_redirect_uri when the code exchange leaves out redirect_uri or sends a different one than the sign-in link, invalid_client for a grant_type Zoho does not know. Zoho is reported to answer some of them with HTTP 200 and the error in the body (its docs do not say); this fake answers 400 with { error }.",
    "Every Books call except GET /organizations needs organization_id (query string or X-com-zoho-organizationid header): a missing or non-numeric one answers 400 code 2 (\"Invalid value passed for organization_id\", as reported in Zoho's community), a well-formed one that is not this sandbox's answers 401 code 57. Zoho's own errors page lists only the HTTP statuses and codes 0, 1002 and 1000, so codes 2 and 57 are not confirmed by it. Rate limiting answers 429 code 44 in Zoho's own words.",
    "Bodies are JSON or the classic form `JSONString=<json>`. Creates answer 201 with Zoho's own message (\"The invoice has been created.\"); lists carry page_context. Ids are long numeric strings.",
    "Invoices start as draft (or sent with ?send=true), get INV-001043 style numbers (from 1043 on the Busy spring week data, INV-000001 on an empty sandbox), and move to sent, partially_paid, paid, overdue (when past due with a balance) or void. A customer payment with invoices[].amount_applied lowers the balance. An invoice_number you send is used as it is (the real service ignores it unless ignore_auto_number_generation=true). status=sent lists only invoices that are in the sent status, not overdue, partly paid or paid ones.",
    "Covered: organizations, contacts (with contact persons), items, invoices (status/sent, status/void, email) and customerpayments. Taxes, currencies, credit notes, estimates, attachments and recurring invoices are not covered. The real Zoho Books sends webhooks from workflow rules its owner sets up (optionally signed in an X-Zoho-Webhook-Signature header); this fake has no workflow rules and sends none, so your app finds out about a payment by asking. Every Books call is filed under payments in Activity. invoice_url is made up and is not served.",
    "The customer payment list is answered under both customerpayments and customer_payments, because Zoho's docs and the service disagree about the name.",
  ],
});
