/**
 * Plain-English Activity sentences for Stripe: "Added customer Maple Ridge HOA", "Listed 3 open invoices".
 * Routes that know more (a declined card, a finalized invoice) say so themselves with `lk.note`; this is for the rest,
 * and for what went wrong ("Couldn't pay invoice in_x: No such invoice (Stripe answered 404)").
 */
import { describer, plural, type DescribeCtx } from "../kit.js";
import { accountName, invNo, who } from "./render.js";
import { byId, money } from "./util.js";

const count = (c: DescribeCtx) => (Array.isArray(c.res?.data) ? c.res.data.length : 0);
const name = (c: DescribeCtx) => (c.res?.name || c.res?.email || c.params.id) as string;
const filter = (c: DescribeCtx, key: string, label: string) => (c.query.get(key) ? ` ${label} ${c.query.get(key)}` : "");

export const describeStripe = describer(
  "Stripe",
  [
    /* ----- customers ----- */
    ["POST /v1/customers", (c) => ({ title: "Add customer", ok: `Added customer ${name(c)}`, cant: "add a customer" })],
    ["GET /v1/customers/search", (c) => ({ title: "Search customers", ok: `Searched customers for ${c.query.get("query") ?? ""} (${plural(count(c), "match", "matches")})`, cant: "search customers" })],
    ["GET /v1/customers/:id/payment_methods", (c) => ({ title: "List saved cards", ok: `Listed ${plural(count(c), "saved card")} of ${who(c.lk.state, c.params.id)}`, cant: `list the saved cards of ${c.params.id}` })],
    ["GET /v1/customers/:id/payment_methods/:pm", (c) => ({ title: "Read saved card", ok: `Read saved card ending ${c.res?.card?.last4 ?? "?"}`, cant: `read saved card ${c.params.pm}` })],
    ["GET /v1/customers/:id", (c) => ({ title: `Look up ${name(c)}`, ok: `Looked up ${name(c)}`, cant: `look up customer ${c.params.id}` })],
    ["POST /v1/customers/:id", (c) => ({ title: `Update ${name(c)}`, ok: `Updated customer ${name(c)}`, cant: `update customer ${c.params.id}` })],
    ["DELETE /v1/customers/:id", (c) => ({ title: "Delete customer", ok: `Deleted customer ${c.params.id}`, cant: `delete customer ${c.params.id}` })],
    ["GET /v1/customers", (c) => ({ title: "List customers", ok: `Listed ${plural(count(c), "customer")}${filter(c, "email", "with the email")}`, cant: "list customers" })],

    ["POST /v1/ephemeral_keys", () => ({ title: "Make an ephemeral key", ok: "Made a short-lived key for a customer's saved cards", cant: "make an ephemeral key" })],
    ["POST /v1/customer_sessions", () => ({ title: "Open a customer session", ok: "Opened a customer session", cant: "open a customer session" })],

    /* ----- saved cards ----- */
    ["POST /v1/payment_methods/:id/attach", (c) => ({ title: "Save a card", ok: `Saved card ending ${c.res?.card?.last4 ?? "?"} for ${who(c.lk.state, c.res?.customer)}`, cant: `save card ${c.params.id} for a customer` })],
    ["POST /v1/payment_methods/:id/detach", (c) => ({ title: "Remove a card", ok: `Removed card ending ${c.res?.card?.last4 ?? "?"}`, cant: `remove card ${c.params.id}` })],
    ["POST /v1/payment_methods", (c) => ({ title: "Make a card", ok: `Made a ${c.res?.card?.brand ?? "card"} payment method ending ${c.res?.card?.last4 ?? "?"}`, cant: "make a payment method" })],
    ["GET /v1/payment_methods/:id", (c) => ({ title: "Read saved card", ok: `Read saved card ending ${c.res?.card?.last4 ?? "?"}`, cant: `read payment method ${c.params.id}` })],
    ["POST /v1/payment_methods/:id", (c) => ({ title: "Update a card", ok: `Updated card ending ${c.res?.card?.last4 ?? "?"}`, cant: `update payment method ${c.params.id}` })],
    ["GET /v1/payment_methods", (c) => ({ title: "List saved cards", ok: `Listed ${plural(count(c), "saved card")}${filter(c, "customer", "of")}`, cant: "list payment methods" })],
    ["POST /v1/tokens", (c) => ({ title: "Make a card token", ok: `Made a card token for a ${c.res?.card?.brand ?? "card"} ending ${c.res?.card?.last4 ?? "?"}`, cant: "make a card token" })],
    ["GET /v1/tokens/:id", () => ({ title: "Read card token", ok: "Read a card token", cant: "read a card token" })],

    /* ----- setup intents ----- */
    ["POST /v1/setup_intents", (c) => ({ title: "Start saving a card", ok: `Started saving a card${c.res?.customer ? ` for ${who(c.lk.state, c.res.customer)}` : ""}`, cant: "start saving a card" })],
    ["GET /v1/setup_intents/:id", (c) => ({ title: "Check saving a card", ok: `Checked saving a card (${String(c.res?.status ?? "").replace(/_/g, " ")})`, cant: `check setup intent ${c.params.id}` })],
    ["POST /v1/setup_intents/:id/confirm", (c) => ({ title: "Save a card", ok: `Saved a card${c.res?.customer ? ` for ${who(c.lk.state, c.res.customer)}` : ""}`, cant: "save a card" })],
    ["POST /v1/setup_intents/:id/cancel", () => ({ title: "Cancel saving a card", ok: "Canceled saving a card", cant: "cancel saving a card" })],
    ["POST /v1/setup_intents/:id", () => ({ title: "Change saving a card", ok: "Changed a setup intent", cant: "change a setup intent" })],
    ["GET /v1/setup_intents", (c) => ({ title: "List setup intents", ok: `Listed ${plural(count(c), "setup intent")}`, cant: "list setup intents" })],

    /* ----- payments ----- */
    ["POST /v1/payment_intents", (c) => ({ title: "Start a payment", ok: `Started a ${money(c.res?.amount ?? 0, c.res?.currency ?? "usd")} payment`, cant: "start a payment" })],
    ["GET /v1/payment_intents/search", (c) => ({ title: "Search payments", ok: `Searched payments (${plural(count(c), "match", "matches")})`, cant: "search payments" })],
    ["GET /v1/payment_intents/:id", (c) => ({ title: "Check a payment", ok: `Checked a ${money(c.res?.amount ?? 0, c.res?.currency ?? "usd")} payment (${String(c.res?.status ?? "").replace(/_/g, " ")})`, cant: `check payment ${c.params.id}` })],
    ["POST /v1/payment_intents/:id/confirm", (c) => ({ title: "Take a payment", ok: `Took a ${money(c.res?.amount ?? 0, c.res?.currency ?? "usd")} payment`, cant: `take payment ${c.params.id}` })],
    ["POST /v1/payment_intents/:id/capture", (c) => ({ title: "Capture a payment", ok: `Took the ${money(c.res?.amount_received ?? 0, c.res?.currency ?? "usd")} that was on hold`, cant: `capture payment ${c.params.id}` })],
    ["POST /v1/payment_intents/:id/cancel", (c) => ({ title: "Cancel a payment", ok: `Canceled a ${money(c.res?.amount ?? 0, c.res?.currency ?? "usd")} payment`, cant: `cancel payment ${c.params.id}` })],
    ["POST /v1/payment_intents/:id", (c) => ({ title: "Change a payment", ok: `Changed a ${money(c.res?.amount ?? 0, c.res?.currency ?? "usd")} payment`, cant: `change payment ${c.params.id}` })],
    ["GET /v1/payment_intents", (c) => ({ title: "List payments", ok: `Listed ${plural(count(c), "payment")}${filter(c, "customer", "of")}`, cant: "list payments" })],
    ["POST /v1/charges", (c) => ({ title: "Charge a card", ok: `Charged ${money(c.res?.amount ?? 0, c.res?.currency ?? "usd")}`, cant: "charge a card" })],
    ["GET /v1/charges/search", (c) => ({ title: "Search charges", ok: `Searched charges (${plural(count(c), "match", "matches")})`, cant: "search charges" })],
    ["GET /v1/charges/:id", (c) => ({ title: "Look up a charge", ok: `Looked up a ${money(c.res?.amount ?? 0, c.res?.currency ?? "usd")} charge (${c.res?.status ?? ""})`, cant: `look up charge ${c.params.id}` })],
    ["POST /v1/charges/:id/capture", (c) => ({ title: "Capture a charge", ok: `Captured a ${money(c.res?.amount_captured ?? 0, c.res?.currency ?? "usd")} charge`, cant: `capture charge ${c.params.id}` })],
    ["POST /v1/charges/:id", () => ({ title: "Change a charge", ok: "Changed a charge", cant: "change a charge" })],
    ["GET /v1/charges", (c) => ({ title: "List charges", ok: `Listed ${plural(count(c), "charge")}${filter(c, "customer", "of")}`, cant: "list charges" })],
    ["POST /v1/refunds", (c) => ({ title: "Refund", ok: `Refunded ${money(c.res?.amount ?? 0, c.res?.currency ?? "usd")}`, cant: "refund a payment" })],
    ["GET /v1/refunds/:id", (c) => ({ title: "Look up a refund", ok: `Looked up a ${money(c.res?.amount ?? 0, c.res?.currency ?? "usd")} refund`, cant: `look up refund ${c.params.id}` })],
    ["POST /v1/refunds/:id/cancel", () => ({ title: "Cancel a refund", ok: "Canceled a refund", cant: "cancel a refund" })],
    ["POST /v1/refunds/:id", () => ({ title: "Change a refund", ok: "Changed a refund", cant: "change a refund" })],
    ["GET /v1/refunds", (c) => ({ title: "List refunds", ok: `Listed ${plural(count(c), "refund")}`, cant: "list refunds" })],

    /* ----- invoices ----- */
    ["POST /v1/invoices", (c) => ({ title: "Make a draft invoice", ok: `Made a draft invoice for ${money(c.res?.amount_due ?? 0, c.res?.currency ?? "usd")}, ${who(c.lk.state, c.res?.customer)}`, cant: "make an invoice" })],
    ["GET /v1/invoices/search", (c) => ({ title: "Search invoices", ok: `Searched invoices (${plural(count(c), "match", "matches")})`, cant: "search invoices" })],
    ["GET /v1/invoices/:id/lines", (c) => ({ title: "List invoice lines", ok: `Listed ${plural(count(c), "line")} of an invoice`, cant: `list the lines of ${c.params.id}` })],
    ["GET /v1/invoices/:id", (c) => ({ title: `Read invoice ${invNo(c.res)}`, ok: `Read invoice ${invNo(c.res)}, ${who(c.lk.state, c.res?.customer)} (${c.res?.status ?? ""})`, cant: `read invoice ${c.params.id}` })],
    ["POST /v1/invoices/:id/finalize", (c) => ({ title: `Finalize invoice ${invNo(c.res)}`, ok: `Finalized invoice ${invNo(c.res)}, ${who(c.lk.state, c.res?.customer)}, ${money(c.res?.amount_due ?? 0, c.res?.currency ?? "usd")}`, cant: `finalize invoice ${c.params.id}` })],
    ["POST /v1/invoices/:id/pay", (c) => ({ title: `Pay invoice ${invNo(c.res)}`, ok: `Paid invoice ${invNo(c.res)}, ${who(c.lk.state, c.res?.customer)}`, cant: `pay invoice ${c.params.id}` })],
    ["POST /v1/invoices/:id/send", (c) => ({ title: `Send invoice ${invNo(c.res)}`, ok: `Sent invoice ${invNo(c.res)} to ${c.res?.customer_email ?? "the customer"}`, cant: `send invoice ${c.params.id}` })],
    ["POST /v1/invoices/:id/void", (c) => ({ title: `Void invoice ${invNo(c.res)}`, ok: `Voided invoice ${invNo(c.res)}`, cant: `void invoice ${c.params.id}` })],
    ["POST /v1/invoices/:id/mark_uncollectible", (c) => ({ title: `Write off invoice ${invNo(c.res)}`, ok: `Marked invoice ${invNo(c.res)} as uncollectible`, cant: `mark invoice ${c.params.id} uncollectible` })],
    ["POST /v1/invoices/:id", (c) => ({ title: "Update invoice", ok: `Updated invoice ${invNo(c.res)}`, cant: `update invoice ${c.params.id}` })],
    ["DELETE /v1/invoices/:id", () => ({ title: "Delete a draft invoice", ok: "Deleted a draft invoice", cant: "delete an invoice" })],
    ["GET /v1/invoices", (c) => ({ title: "List invoices", ok: `Listed ${plural(count(c), "invoice")}${c.query.get("status") ? ` (${c.query.get("status")})` : ""}${filter(c, "customer", "of")}`, cant: "list invoices" })],
    ["GET /v1/invoice_payments", (c) => ({ title: "List invoice payments", ok: `Listed ${plural(count(c), "invoice payment")}`, cant: "list invoice payments" })],
    ["POST /v1/invoiceitems", (c) => ({ title: "Add an invoice line", ok: `Added ${money(c.res?.amount ?? 0, c.res?.currency ?? "usd")} to ${who(c.lk.state, c.res?.customer)}'s next invoice`, cant: "add an invoice line" })],
    ["GET /v1/invoiceitems/:id", () => ({ title: "Read an invoice line", ok: "Read an invoice line", cant: "read an invoice line" })],
    ["POST /v1/invoiceitems/:id", () => ({ title: "Change an invoice line", ok: "Changed an invoice line", cant: "change an invoice line" })],
    ["DELETE /v1/invoiceitems/:id", () => ({ title: "Remove an invoice line", ok: "Removed an invoice line", cant: "remove an invoice line" })],
    ["GET /v1/invoiceitems", (c) => ({ title: "List invoice lines", ok: `Listed ${plural(count(c), "invoice line")}`, cant: "list invoice lines" })],

    /* ----- products and prices ----- */
    ["POST /v1/products", (c) => ({ title: `Add ${c.res?.name ?? "a product"}`, ok: `Added product ${c.res?.name ?? ""}`, cant: "add a product" })],
    ["GET /v1/products/search", (c) => ({ title: "Search products", ok: `Searched products (${plural(count(c), "match", "matches")})`, cant: "search products" })],
    ["GET /v1/products/:id", (c) => ({ title: `Look up ${c.res?.name ?? "a product"}`, ok: `Looked up product ${c.res?.name ?? c.params.id}`, cant: `look up product ${c.params.id}` })],
    ["POST /v1/products/:id", (c) => ({ title: `Update ${c.res?.name ?? "a product"}`, ok: `Updated product ${c.res?.name ?? c.params.id}`, cant: `update product ${c.params.id}` })],
    ["DELETE /v1/products/:id", () => ({ title: "Delete a product", ok: "Deleted a product", cant: "delete a product" })],
    ["GET /v1/products", (c) => ({ title: "List products", ok: `Listed ${plural(count(c), "product")}`, cant: "list products" })],
    ["POST /v1/prices", (c) => ({ title: "Set a price", ok: `Set a price of ${c.res?.unit_amount === null ? "the customer's choice" : money(c.res?.unit_amount ?? 0, c.res?.currency ?? "usd")}`, cant: "set a price" })],
    ["GET /v1/prices/search", (c) => ({ title: "Search prices", ok: `Searched prices (${plural(count(c), "match", "matches")})`, cant: "search prices" })],
    ["GET /v1/prices/:id", (c) => ({ title: "Look up a price", ok: `Looked up a price of ${money(c.res?.unit_amount ?? 0, c.res?.currency ?? "usd")}`, cant: `look up price ${c.params.id}` })],
    ["POST /v1/prices/:id", () => ({ title: "Update a price", ok: "Updated a price", cant: "update a price" })],
    ["GET /v1/prices", (c) => ({ title: "List prices", ok: `Listed ${plural(count(c), "price")}`, cant: "list prices" })],

    /* ----- subscriptions and Checkout ----- */
    ["POST /v1/subscriptions", (c) => ({ title: "Start a subscription", ok: `Started a subscription for ${who(c.lk.state, c.res?.customer)} (${c.res?.status ?? ""})`, cant: "start a subscription" })],
    ["GET /v1/subscriptions/search", (c) => ({ title: "Search subscriptions", ok: `Searched subscriptions (${plural(count(c), "match", "matches")})`, cant: "search subscriptions" })],
    ["GET /v1/subscriptions/:id", (c) => ({ title: "Read a subscription", ok: `Read ${who(c.lk.state, c.res?.customer)}'s subscription (${c.res?.status ?? ""})`, cant: `read subscription ${c.params.id}` })],
    ["POST /v1/subscriptions/:id", (c) => ({ title: "Change a subscription", ok: `Changed ${who(c.lk.state, c.res?.customer)}'s subscription`, cant: `change subscription ${c.params.id}` })],
    ["DELETE /v1/subscriptions/:id", (c) => ({ title: "Cancel a subscription", ok: `Canceled ${who(c.lk.state, c.res?.customer)}'s subscription`, cant: `cancel subscription ${c.params.id}` })],
    ["GET /v1/subscriptions", (c) => ({ title: "List subscriptions", ok: `Listed ${plural(count(c), "subscription")}`, cant: "list subscriptions" })],
    ["GET /v1/subscription_items", (c) => ({ title: "List subscription items", ok: `Listed ${plural(count(c), "subscription item")}`, cant: "list subscription items" })],
    ["POST /v1/checkout/sessions", (c) => ({ title: "Start Checkout", ok: `Started a Checkout page for ${money(c.res?.amount_total ?? 0, c.res?.currency ?? "usd")}`, cant: "start Checkout" })],
    ["GET /v1/checkout/sessions/:id", (c) => ({ title: "Check Checkout", ok: `Checked a Checkout page (${c.res?.status ?? ""})`, cant: `check Checkout session ${c.params.id}` })],
    ["POST /v1/checkout/sessions/:id/expire", () => ({ title: "Expire Checkout", ok: "Expired a Checkout page", cant: "expire a Checkout page" })],
    ["GET /v1/checkout/sessions/:id/line_items", (c) => ({ title: "List Checkout items", ok: `Listed ${plural(count(c), "item")} of a Checkout page`, cant: "list Checkout items" })],
    ["GET /v1/checkout/sessions", (c) => ({ title: "List Checkout pages", ok: `Listed ${plural(count(c), "Checkout page")}`, cant: "list Checkout pages" })],

    /* ----- money ----- */
    ["GET /v1/account", (c) => ({ title: "Read the account", ok: `Read the Stripe account (${c.res?.business_profile?.name ?? "this sandbox"})`, cant: "read the account" })],
    ["GET /v1/accounts/:id", (c) => ({ title: "Read the account", ok: `Read the Stripe account (${c.res?.business_profile?.name ?? "this sandbox"})`, cant: `read account ${c.params.id}` })],
    ["GET /v1/accounts", (c) => ({ title: "List connected accounts", ok: `Listed ${plural(count(c), "connected account")}`, cant: "list connected accounts" })],
    ["POST /v1/accounts/:id", (c) => ({ title: "Update connected account", ok: `Updated connected account ${accountName(c.res, c.params.id)}`, cant: `update account ${c.params.id}` })],
    ["DELETE /v1/accounts/:id", (c) => ({ title: "Delete connected account", ok: `Deleted connected account ${c.params.id}`, cant: `delete account ${c.params.id}` })],
    ["POST /v1/accounts", () => ({ title: "Add connected account", ok: "Made a connected account", cant: "make a connected account" })],
    ["POST /v1/account_links", () => ({ title: "Make an onboarding link", ok: "Made an onboarding link", cant: "make an onboarding link" })],
    ["POST /v1/transfers/:id/reversals/:rev", () => ({ title: "Change a reversal", ok: "Changed a transfer reversal", cant: "change a transfer reversal" })],
    ["GET /v1/transfers/:id/reversals/:rev", (c) => ({ title: "Look up a reversal", ok: `Looked up a ${money(c.res?.amount ?? 0, c.res?.currency ?? "usd")} reversal`, cant: `look up reversal ${c.params.rev}` })],
    ["POST /v1/transfers/:id/reversals", (c) => ({ title: "Reverse a transfer", ok: `Took back ${money(c.res?.amount ?? 0, c.res?.currency ?? "usd")} of a transfer`, cant: `reverse transfer ${c.params.id}` })],
    ["GET /v1/transfers/:id/reversals", (c) => ({ title: "List reversals", ok: `Listed ${plural(count(c), "reversal")} of a transfer`, cant: `list the reversals of ${c.params.id}` })],
    ["POST /v1/transfers/:id", () => ({ title: "Change a transfer", ok: "Changed a transfer", cant: "change a transfer" })],
    ["GET /v1/transfers/:id", (c) => ({ title: "Look up a transfer", ok: `Looked up a ${money(c.res?.amount ?? 0, c.res?.currency ?? "usd")} transfer to ${accountName(byId(c.lk.state.accounts ?? [], c.res?.destination), c.res?.destination)}`, cant: `look up transfer ${c.params.id}` })],
    ["POST /v1/transfers", (c) => ({ title: "Transfer", ok: `Sent ${money(c.res?.amount ?? 0, c.res?.currency ?? "usd")} to a connected account`, cant: "send a transfer" })],
    ["GET /v1/transfers", (c) => ({ title: "List transfers", ok: `Listed ${plural(count(c), "transfer")}${filter(c, "destination", "to")}`, cant: "list transfers" })],
    ["GET /v1/balance", (c) => ({ title: "Read balance", ok: `Read the balance (${money(c.res?.available?.[0]?.amount ?? 0, c.res?.available?.[0]?.currency ?? "usd")} available)`, cant: "read the balance" })],
    ["GET /v1/balance_transactions/:id", () => ({ title: "Read a balance change", ok: "Read a balance change", cant: "read a balance change" })],
    ["GET /v1/balance_transactions", (c) => ({ title: "List balance changes", ok: `Listed ${plural(count(c), "balance change")}`, cant: "list balance changes" })],
    ["POST /v1/payouts/:id/cancel", () => ({ title: "Cancel payout", ok: "Canceled a payout", cant: "cancel a payout" })],
    ["POST /v1/payouts/:id", () => ({ title: "Change a payout", ok: "Changed a payout", cant: "change a payout" })],
    ["POST /v1/payouts", (c) => ({ title: "Pay out", ok: `Paid out ${money(c.res?.amount ?? 0, c.res?.currency ?? "usd")} to the bank`, cant: "pay out to the bank" })],
    ["GET /v1/payouts/:id", (c) => ({ title: "Look up a payout", ok: `Looked up a ${money(c.res?.amount ?? 0, c.res?.currency ?? "usd")} payout (${c.res?.status ?? ""})`, cant: `look up payout ${c.params.id}` })],
    ["GET /v1/payouts", (c) => ({ title: "List payouts", ok: `Listed ${plural(count(c), "payout")}`, cant: "list payouts" })],

    /* ----- the pages a real account links to ----- */
    ["GET /i/:sbx/:token/pdf", () => ({ title: "Download invoice PDF", ok: "Downloaded an invoice PDF", cant: "download an invoice PDF" })],
    ["GET /i/:sbx/:token", () => ({ title: "Open invoice page", ok: "Opened an invoice page", cant: "open an invoice page" })],
    ["POST /i/:sbx/:token/pay", () => ({ title: "Pay on the invoice page", ok: "Used the invoice page to pay", cant: "pay on the invoice page" })],
    ["GET /receipt/:sbx/:id", () => ({ title: "Open receipt", ok: "Opened a receipt page", cant: "open a receipt page" })],
    ["GET /c/pay/:sbx/:id", () => ({ title: "Open Checkout page", ok: "Opened a Checkout page", cant: "open a Checkout page" })],
    ["POST /c/pay/:sbx/:id", () => ({ title: "Pay on Checkout", ok: "Used the Checkout page", cant: "use the Checkout page" })],

    /* ----- webhooks and events ----- */
    ["POST /v1/webhook_endpoints", (c) => ({ title: "Add webhook endpoint", ok: `Added a webhook endpoint sending to ${hostOf(c.res?.url)}`, cant: "add a webhook endpoint" })],
    ["GET /v1/webhook_endpoints/:id", (c) => ({ title: "Read webhook endpoint", ok: `Read the webhook endpoint sending to ${hostOf(c.res?.url)}`, cant: `read webhook endpoint ${c.params.id}` })],
    ["POST /v1/webhook_endpoints/:id", (c) => ({ title: "Change webhook endpoint", ok: `Changed the webhook endpoint sending to ${hostOf(c.res?.url)}`, cant: `change webhook endpoint ${c.params.id}` })],
    ["DELETE /v1/webhook_endpoints/:id", () => ({ title: "Remove webhook endpoint", ok: "Removed a webhook endpoint", cant: "remove a webhook endpoint" })],
    ["GET /v1/webhook_endpoints", (c) => ({ title: "List webhook endpoints", ok: `Listed ${plural(count(c), "webhook endpoint")}`, cant: "list webhook endpoints" })],
    ["GET /v1/events/:id", (c) => ({ title: "Read event", ok: `Read event ${c.res?.type ?? c.params.id}`, cant: `read event ${c.params.id}` })],
    ["GET /v1/events", (c) => ({ title: "List events", ok: `Listed ${plural(count(c), "event")}${c.query.get("type") ? ` of type ${c.query.get("type")}` : ""}`, cant: "list events" })],
  ],
  (c) => ({ title: `${c.method} ${c.path}`.slice(0, 60), ok: `Your app called Stripe: ${c.method} ${c.path}`, cant: `call ${c.method} ${c.path}` }),
);

function hostOf(u: unknown): string {
  try {
    return new URL(String(u)).host;
  } catch {
    return String(u ?? "an address");
  }
}
