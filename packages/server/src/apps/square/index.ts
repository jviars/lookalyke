import { defineApp, DOT, lkOf, type DataPanel, type SavedRecordDto } from "../../define-app.js";
import { mountCards } from "./cards.js";
import { mountCatalog } from "./catalog.js";
import { mountCustomers } from "./customers.js";
import { describeSquare } from "./describe.js";
import { mountLocations } from "./locations.js";
import { mountOrders } from "./orders.js";
import { mountPayments } from "./payments.js";
import { busySpringWeek } from "./seed.js";
import { OUTCOMES } from "./sources.js";
import { customerName, findCustomer, freshState, type SquareState } from "./state.js";
import { squareTriggers } from "./triggers.js";
import { DEFAULT_VERSION, errorResponse, pipelineError, sqError, usd, type J } from "./util.js";
import { mountWebhooks, signSquare, SQUARE_EVENTS } from "./webhooks.js";

const BRANDS: Record<string, string> = { VISA: "Visa", MASTERCARD: "Mastercard", AMERICAN_EXPRESS: "Amex", DISCOVER: "Discover", JCB: "JCB", DISCOVER_DINERS: "Diners Club", UNION_PAY: "UnionPay" };
const brand = (b: string) => BRANDS[b] ?? b;
const when = (iso: string) => iso.slice(0, 10);

const data: DataPanel<SquareState> = {
  collections(lk) {
    const s = lk.state;
    const who = (id: unknown) => customerName(findCustomer(s, id));
    const cardOf = (id: string) => s.cards.filter((c) => c.customer_id === id && c.enabled !== false)[0];
    const now = lk.now();
    const expired = (c: J) => Date.UTC(Number(c.exp_year), Number(c.exp_month), 1) < now;
    const tone = (status: string): SavedRecordDto["tone"] => (status === "COMPLETED" ? "ok" : status === "APPROVED" || status === "PENDING" ? "warn" : status === "FAILED" ? "error" : "muted");
    const items = s.catalog.filter((o) => o.type === "ITEM");
    return [
      {
        id: "customers",
        label: "Customers",
        records: s.customers.map((c) => {
          const card = cardOf(c.id);
          return { id: c.id, primary: customerName(c), secondary: c.email_address ?? c.phone_number ?? "", meta: card ? `${brand(card.card_brand)} ending ${card.last_4}` : "No saved card", tone: card && expired(card) ? "error" : undefined };
        }),
      },
      {
        id: "items",
        label: "Catalog items",
        records: items.map((o) => {
          const prices = (o.item_data.variations ?? []).map((v: J) => v.item_variation_data?.price_money?.amount).filter((n: unknown): n is number => typeof n === "number");
          const cat = s.catalog.find((x) => x.id === o.item_data.category_id);
          return { id: o.id, primary: o.item_data.name, secondary: cat ? cat.category_data.name : `${o.item_data.variations?.length ?? 0} variation${o.item_data.variations?.length === 1 ? "" : "s"}`, meta: prices.length ? (Math.min(...prices) === Math.max(...prices) ? usd({ amount: prices[0]! }) : `${usd({ amount: Math.min(...prices) })} to ${usd({ amount: Math.max(...prices) })}`) : "Variable price" };
        }),
      },
      {
        id: "payments",
        label: "Payments",
        records: [...s.payments].reverse().map((p) => ({
          id: p.id,
          primary: `${usd(p.total_money)}${p.customer_id ? ` ${DOT} ${who(p.customer_id)}` : ""}`,
          secondary: `${p.card_details?.card ? `${brand(p.card_details.card.card_brand)} ending ${p.card_details.card.last_4}` : p.source_type}${p.note ? ` ${DOT} ${p.note}` : ""}`,
          meta: `${p.status === "COMPLETED" && p.refunded_money ? `Refunded ${usd(p.refunded_money)}` : p.status.toLowerCase()} ${DOT} ${when(p.created_at)}`,
          tone: p.refunded_money ? "muted" : tone(p.status),
        })),
      },
      {
        id: "refunds",
        label: "Refunds",
        records: [...s.refunds].reverse().map((r) => ({ id: r.id, primary: usd(r.amount_money), secondary: r.reason ?? `Payment ${String(r.payment_id).slice(0, 8)}\u2026`, meta: `${r.status.toLowerCase()} ${DOT} ${when(r.created_at)}`, tone: r.status === "COMPLETED" ? "ok" : "warn" })),
      },
      {
        id: "orders",
        label: "Orders",
        records: [...s.orders].reverse().map((o) => ({ id: o.id, primary: `${usd(o.total_money)}${o.customer_id ? ` ${DOT} ${who(o.customer_id)}` : ""}`, secondary: o.line_items?.length ? o.line_items.map((l: J) => l.name).join(", ") : "Payment only", meta: `${o.state.toLowerCase()}${o.net_amount_due_money?.amount ? ` ${DOT} ${usd(o.net_amount_due_money)} due` : ""}`, tone: o.state === "OPEN" ? "warn" : o.state === "COMPLETED" ? "ok" : "muted" })),
      },
      {
        id: "cards",
        label: "Saved cards",
        records: s.cards.map((c) => ({ id: c.id, primary: `${brand(c.card_brand)} ending ${c.last_4}`, secondary: who(c.customer_id), meta: c.enabled === false ? "Disabled" : `Expires ${String(c.exp_month).padStart(2, "0")}/${c.exp_year}`, tone: c.enabled === false ? "muted" : expired(c) ? "error" : undefined })),
      },
      {
        id: "webhooks",
        label: "Webhook subscriptions",
        records: s.subscriptions.map((w) => ({ id: w.id, primary: w.name, secondary: w.notification_url, meta: `${w.event_types.length} event${w.event_types.length === 1 ? "" : "s"}${w.enabled ? "" : " (off)"}`, tone: w.enabled ? undefined : "muted" })),
      },
    ];
  },
};

/**
 * Square: locations, customers, the catalog, payments and refunds, orders, cards on file, and webhook subscriptions
 * (`square` v46: `new SquareClient({ token: <access token>, baseUrl: "<address>/square" })`).
 */
export default defineApp<SquareState>({
  id: "square",
  name: "Square",
  path: "/square",
  category: "Payments",
  auth: [{ kind: "bearer" }],
  error: (status, message) => pipelineError(status, message),
  state: freshState,
  settings: () => ({ nextCard: "ok" }),
  events: SQUARE_EVENTS,
  sign: signSquare,
  describe: describeSquare,

  routes(app) {
    // Square answers every call with the API version it used: the request's Square-Version, or the version pinned to
    // the application ("The default API version is pinned to the application", Square's versioning overview). This
    // fake's application is pinned to the newest version, and whatever the header says is echoed without being checked.
    app.use("*", async (c, next) => {
      await next();
      c.res.headers.set("square-version", c.req.header("square-version") ?? DEFAULT_VERSION);
    });
    mountLocations(app);
    mountCustomers(app);
    mountCatalog(app);
    mountPayments(app);
    mountOrders(app);
    mountCards(app);
    mountWebhooks(app);
    app.all("*", (c) => {
      const lk = lkOf(c);
      lk.note({ sentence: `Your app asked Square for something this fake doesn't have (${c.req.method} ${new URL(c.req.url).pathname})`, title: "Unknown Square request", attention: true });
      return errorResponse(sqError(404, "INVALID_REQUEST_ERROR", "NOT_FOUND", `Resource not found: ${c.req.method} ${new URL(c.req.url).pathname}. Lookalyke's Square doesn't have this endpoint.`));
    });
  },

  triggers: squareTriggers,
  seeds: { "busy-spring-week": busySpringWeek },
  data,

  notes: [
    "Use the official `square` SDK with `new SquareClient({ token: <the sandbox's access token>, baseUrl: \"<address>/square\" })`. The access token is the sandbox's secret key; a public key is refused.",
    "Payments: `source_id` takes Square's sandbox tokens. cnon:card-nonce-ok succeeds (Visa 1111); -rejected-cvv (400 CVV_FAILURE), -rejected-postalcode (400 ADDRESS_VERIFICATION_FAILURE), -rejected-expiration (400 INVALID_EXPIRATION) and cnon:card-nonce-already-used (400 CARD_TOKEN_USED) fail with the codes and statuses Square's CreatePayment reference lists. cnon:card-nonce-declined answers 402 CARD_DECLINED, which is unconfirmed: Square's pages say only that the token is declined, not with which code. ccof:customer-card-id-* test cards and cards saved with POST /v2/cards also work (a saved card is charged whether or not the request names its customer; Square requires customer_id for it).",
    "A card payment that fails answers the card's error, and the payment is kept as FAILED (card_details.errors says why), with payment.created and payment.updated sent, so GET /v2/payments shows it afterwards.",
    `The \"next card\" setting (nextCard: ${OUTCOMES.join(", ")}) makes the NEXT card payment or card save end that way whatever the token, then goes back to ok.`,
    "idempotency_key is required on payments; the same key and request answers the same payment, the same key with a different request is IDEMPOTENCY_KEY_REUSED. Amounts 2222 and 3333 (cents) get a MODERATE and HIGH risk_evaluation, as in Square's sandbox.",
    "A payment without an order_id gets an order of its own (no order.created is sent for it: Square sends that only for CreateOrder; order.updated follows when the payment is attached). POST /v2/payments/cancel with an idempotency key no payment was made with answers 200 and does nothing, as on Square. autocomplete: false leaves the payment APPROVED until it is completed or canceled (delay_duration is recorded, but a hold never runs out by itself). payment.created is sent as APPROVED and payment.updated as COMPLETED.",
    "A refund is accepted as PENDING and is COMPLETED a moment later: refund.created (PENDING) and refund.updated (COMPLETED) are sent together, and reading the refund afterwards shows COMPLETED.",
    "Webhook subscriptions (`/v2/webhooks/subscriptions`) each have their own signature_key, shown when the subscription is made or its key is rotated. Events also go to the sandbox's own \u201cwebhooks go to\u201d address, signed with the webhook signature key. x-square-hmacsha256-signature is base64 HMAC-SHA256 over the notification URL plus the raw body, as WebhooksHelper.verifySignature checks it. Each notification also carries square-environment (Sandbox) and square-initial-delivery-timestamp, and a retry carries square-retry-number and square-retry-reason (http_error, http_timeout, ssl_error or other_error). A customer.deleted event has deleted: true in its data.",
    "Catalog: an object is created with a temporary id that starts with # (answered in id_mappings); any other id must be an existing object, and changing one needs its current version, else VERSION_MISMATCH (Square merges a stale write when it can; this fake refuses it). Listing or searching without naming types answers top-level objects only (items, categories, taxes, discounts and so on); ask for ITEM_VARIATION to get variations as objects of their own.",
    "receipt_url is the same address shape Square's sandbox gives (squareup.com/receipt/preview/...); it is not served by Lookalyke. The Square-Version header is echoed, not enforced: without one, answers say the newest version (on Square it is the version pinned to your application).",
    "Not covered: gift cards, ACH, Cash App Pay, Afterpay, CASH and EXTERNAL payment sources, terminals and devices, invoices, subscriptions, inventory, loyalty, bookings, team, OAuth, bulk customer writes, creating more locations.",
  ],
});
