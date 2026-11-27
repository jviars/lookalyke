import { defineApp, DOT, lkOf, type DataPanel, type SavedRecordDto } from "../../define-app.js";
import { describePayPal } from "./describe.js";
import { checkBearer, mountOAuth, paypalOpen } from "./oauth.js";
import { buyerName, mountOrders, orderTotal } from "./orders.js";
import { mountPayments } from "./payments.js";
import { busySpringWeek } from "./seed.js";
import { freshState, virtualWebhookId, type Lks, type PayPalState } from "./state.js";
import { paypalTriggers } from "./triggers.js";
import { errorResponse, hex, issue, pipelineError, pretty, type J } from "./util.js";
import { mountWebhooks, PAYPAL_EVENTS, signPayPal } from "./webhooks.js";

const when = (iso: string) => iso.slice(0, 10);
const words = (s: string) => s.toLowerCase().replace(/_/g, " ");

const data: DataPanel<PayPalState> = {
  collections(lk) {
    const s = lk.state;
    const orders = s.orders;
    const captures = orders.flatMap((o) => o.purchase_units.flatMap((u: J) => (u.payments?.captures ?? []).map((c: J) => ({ c, o }))));
    const auths = orders.flatMap((o) => o.purchase_units.flatMap((u: J) => (u.payments?.authorizations ?? []).map((a: J) => ({ a, o }))));
    const refunds = orders.flatMap((o) => o.purchase_units.flatMap((u: J) => (u.payments?.refunds ?? []).map((r: J) => ({ r, o }))));
    const tone = (status: string): SavedRecordDto["tone"] => (status === "COMPLETED" || status === "CAPTURED" ? "ok" : status === "DECLINED" || status === "DENIED" ? "error" : status === "CREATED" || status === "APPROVED" || status === "PAYER_ACTION_REQUIRED" || status === "PARTIALLY_REFUNDED" || status === "PARTIALLY_CAPTURED" ? "warn" : "muted");
    return [
      {
        id: "orders",
        label: "Orders",
        records: [...orders].reverse().map((o) => ({ id: o.id, primary: `${orderTotal(o)}${o.payer ? ` ${DOT} ${buyerName(o)}` : ""}`, secondary: o.purchase_units[0]?.description ?? o.purchase_units[0]?.items?.map((i: J) => i.name).join(", ") ?? `Order ${o.id}`, meta: `${words(o.status)}${o.intent === "AUTHORIZE" ? " (authorize)" : ""} ${DOT} ${when(o.create_time)}`, tone: tone(o.status) })),
      },
      {
        id: "captures",
        label: "Payments (captures)",
        records: [...captures].reverse().map(({ c, o }) => ({ id: c.id, primary: `${pretty(c.amount)} ${DOT} ${buyerName(o)}`, secondary: `Order ${o.id}`, meta: `${words(c.status)} ${DOT} ${when(c.create_time)}`, tone: tone(c.status) })),
      },
      {
        id: "authorizations",
        label: "Authorizations",
        records: [...auths].reverse().map(({ a, o }) => ({ id: a.id, primary: `${pretty(a.amount)} ${DOT} ${buyerName(o)}`, secondary: `Order ${o.id}`, meta: `${words(a.status)} ${DOT} expires ${when(a.expiration_time)}`, tone: tone(a.status) })),
      },
      {
        id: "refunds",
        label: "Refunds",
        records: [...refunds].reverse().map(({ r, o }) => ({ id: r.id, primary: `${pretty(r.amount)} ${DOT} ${buyerName(o)}`, secondary: r.note_to_payer ?? `Capture ${r._capture_id}`, meta: `${words(r.status)} ${DOT} ${when(r.create_time)}`, tone: "ok" as const })),
      },
      {
        id: "webhooks",
        label: "Registered webhooks",
        records: [
          { id: virtualWebhookId(lk), primary: "The address in Webhooks", secondary: "Events sent there are signed for this webhook ID (use it with verify-webhook-signature)", meta: `id ${virtualWebhookId(lk)}`, tone: "muted" as const },
          ...s.webhooks.map((w) => ({ id: w.id, primary: w.url, secondary: w.event_types.length === 1 ? w.event_types[0]! : `${w.event_types.length} events`, meta: `id ${w.id}` })),
        ],
      },
    ];
  },
};

/**
 * PayPal: access tokens, Orders v2 (create, show, patch, authorize, capture), Payments v2 (captures, refunds,
 * authorizations), webhooks and the webhook-signature check (`@paypal/paypal-server-sdk`: see the notes for how to
 * point it here).
 */
export default defineApp<PayPalState>({
  id: "paypal",
  name: "PayPal",
  path: "/paypal",
  category: "Payments",
  auth: [{ kind: "bearer" }, { kind: "basic-pass" }],
  error: (status, message, c) => pipelineError(status, message, new URL(c.req.url).pathname),
  state: freshState,
  settings: () => ({ autoApprove: true, nextCapture: "completed", platformEvents: false }),
  events: PAYPAL_EVENTS,
  sign: signPayPal,
  describe: describePayPal,
  open: paypalOpen,

  routes(app) {
    // PayPal puts its debug id in a header on every answer (the same one an error carries in its body). The answers
    // the pipeline makes before a request gets here (a refused key, Break things) get theirs in `pipelineError`.
    app.use("*", async (c, next) => {
      await next();
      const res = c.res;
      if (res.headers.has("paypal-debug-id")) return;
      let id = hex(13);
      if (res.status >= 400 && (res.headers.get("content-type") ?? "").includes("json")) {
        try {
          const j = (await res.clone().json()) as J;
          if (typeof j?.debug_id === "string") id = j.debug_id;
        } catch {
          /* keep the made-up one */
        }
      }
      res.headers.set("paypal-debug-id", id);
    });
    app.use("*", async (c, next) => {
      const denied = checkBearer(c);
      if (denied) return denied;
      await next();
    });
    mountOAuth(app);
    mountOrders(app);
    mountPayments(app);
    mountWebhooks(app);
    app.all("*", (c) => {
      const lk = lkOf(c);
      const path = new URL(c.req.url).pathname;
      lk.note({ sentence: `Your app asked PayPal for something this fake doesn't have (${c.req.method} ${path})`, title: "Unknown PayPal request", attention: true });
      return errorResponse(issue("INVALID_RESOURCE_ID"));
    });
  },

  triggers: paypalTriggers,
  seeds: { "busy-spring-week": busySpringWeek },
  data,

  notes: [
    "The client ID is the sandbox's public key and the client secret is its secret key. POST /v1/oauth2/token (Basic client ID : client secret, grant_type=client_credentials) answers an access token that lasts 9 hours (expires_in 32400). Every other call needs it as Authorization: Bearer; the secret key itself as a Bearer token is refused with 401 AUTHENTICATION_FAILURE, as on PayPal.",
    "@paypal/paypal-server-sdk has no base-URL setting, only Environment. Give it `unstable_httpClientOptions: { adapter }` with a small axios adapter that sends api-m.sandbox.paypal.com to <address>/paypal (the tests show one), plus `clientCredentialsAuthCredentials: { oAuthClientId: <public key>, oAuthClientSecret: <secret key> }`.",
    "A buyer approves an order in a PayPal window. Here the order's `approve` link (or `payer-action` link, when payment_source.paypal is sent) opens a plain Lookalyke page with Approve and Cancel, which sends the buyer back to your return_url (with token and PayerID) or cancel_url. A trigger can approve an order too.",
    "autoApprove (on by default): capturing or authorizing an order that is still CREATED approves it on the spot (CHECKOUT.ORDER.APPROVED, then the capture), so server-only flows finish. Turn it off to get 422 ORDER_NOT_APPROVED until the buyer approves.",
    "Negative testing: send PayPal-Mock-Response: {\"mock_application_codes\":\"INSTRUMENT_DECLINED\"} (or TRANSACTION_REFUSED, PAYER_ACCOUNT_RESTRICTED, ORDER_ALREADY_CAPTURED, CAPTURE_FULLY_REFUNDED, INTERNAL_SERVER_ERROR, and the other Orders and Payments error codes) and the call ends with that error before anything changes. The nextCapture setting does the same for the next capture or authorization (declined), once.",
    "Money is checked like PayPal's: two decimals (none for JPY, HUF, TWD), breakdown and item totals must add up (AMOUNT_MISMATCH, ITEM_TOTAL_MISMATCH), one currency per order. The fee on a capture is 3.49% + $0.49.",
    "Prefer: create, refund, capturing an authorization and reauthorize answer the short form (id, status, links) unless Prefer: return=representation. Capturing or authorizing an order is minimal by default too, as on PayPal: id, status, payment_source, payer, links and each purchase unit's reference_id, shipping and payments, without intent, amounts, items or times. Send Prefer: return=representation (or GET the order) for the whole order.",
    "PayPal-Request-Id: a repeated id on create, capture, authorize, refund or capture-authorization does not run the call again. It shows what the first call made as it is now (not the first answer), and for the three Orders calls the repeat answers 200 rather than 201, as PayPal documents.",
    "Authorizations last 29 days. Reauthorize follows PayPal's rules: 422 REAUTHORIZATION_TOO_SOON during the three-day honor period, then a new authorization (a new id) for the same hold, for up to 115% of the original amount and at most $75 more; it does not extend the 29 days, cannot itself be reauthorized or voided (void the original), and a capture through either id counts against the same hold.",
    "Webhooks go to every webhook registered with POST /v1/notifications/webhooks that asked for the event, and to the sandbox's own \u201cwebhooks go to\u201d address. Each has PAYPAL-TRANSMISSION-ID, -TIME, -SIG, PAYPAL-CERT-URL and PAYPAL-AUTH-ALGO. The signature is RSA-SHA256 over id|time|webhook id|crc32(body), made with a key Lookalyke makes when it starts; PAYPAL-CERT-URL serves its (self-signed) certificate. POST /v1/notifications/verify-webhook-signature answers SUCCESS for a genuine delivery and FAILURE for any other.",
    "Events sent: CHECKOUT.ORDER.APPROVED, PAYMENT.CAPTURE.COMPLETED, PAYMENT.CAPTURE.REFUNDED, PAYMENT.AUTHORIZATION.CREATED and .VOIDED, and PAYMENT.CAPTURE.DECLINED for a declined capture (the Payments v2 name; PAYMENT.CAPTURE.DENIED is the v1 one and is not sent). CHECKOUT.ORDER.COMPLETED is, in PayPal's words, for marketplaces and platforms only, so it is sent only when the platformEvents setting is on (it is off by default).",
    "Events to the sandbox's own address are signed for the webhook id derived from the public key (shown here as `webhook id for the sandbox's address`); events to a registered webhook are signed for that webhook's id.",
    "Not covered: subscriptions, vault, payouts, invoicing, disputes, transaction search, Orders confirm-payment-source and tracking, card (advanced checkout) payment sources.",
  ],
});

/** For tests and the dashboard: the id events to the sandbox's own address are signed for. */
export const sandboxWebhookId = (lk: Lks) => virtualWebhookId(lk);
