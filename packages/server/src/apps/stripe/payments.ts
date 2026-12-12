/**
 * Taking money: payment intents, charges and refunds, and the one place a card is actually tried (`attemptCharge`).
 *
 * A card is tried like this. A trigger can force the outcome. Otherwise the card itself decides (4000000000000002
 * always declines, a saved card past its date has expired); and a card that would have worked meets the dashboard's
 * "next card payment" setting. Whatever happens, the charge is saved, balance transactions follow a success, and the
 * events Stripe sends for it are sent.
 */
import type { FakeApp, Lk } from "../../define-app.js";
import { DECLINES, isExpired, type CardOutcome, type Decline } from "./cards.js";
import { findCustomer } from "./customers.js";
import { changed, emitEvent } from "./hooks.js";
import { addBalanceTxn, feeFor } from "./money.js";
import { paymentMethodFor } from "./methods.js";
import { cardLabel, invNo, show, showList, who } from "./render.js";
import { needClientSecret, route } from "./routes.js";
import { outcomeSetting, type Rec, type StripeState } from "./state.js";
import { arr, bad, BASIL, bool, byId, clientSecret, currency, expandOf, fail, int, isObj, listOf, meta, MIN_CHARGE, money, need, newId, noSuch, params, pid, searchOf, secs, stamp, str, versionBefore } from "./util.js";

/** Invoices hook in here: when a payment intent that belongs to an invoice succeeds or fails, the invoice follows. */
export const links: {
  onIntentSucceeded: (lk: Lk<StripeState>, pi: Rec, charge: Rec) => void;
  onIntentFailed: (lk: Lk<StripeState>, pi: Rec, charge: Rec) => void;
  /** Subscriptions hook in here: an invoice they made was paid. */
  onInvoicePaid: (lk: Lk<StripeState>, inv: Rec) => void;
} = { onIntentSucceeded: () => {}, onIntentFailed: () => {}, onInvoicePaid: () => {} };

/* ------------------------------------------------------------------ */
/* Trying a card                                                       */
/* ------------------------------------------------------------------ */

export interface Attempt {
  amount: number;
  currency: string;
  pm: Rec;
  customer?: string | null;
  description?: string | null;
  metadata?: Record<string, string>;
  receiptEmail?: string | null;
  paymentIntent?: string | null;
  /** Lookalyke's own link to the invoice this pays (not shown by the API). */
  invoice?: string | null;
  capture: boolean;
  /** A trigger can say how this ends whatever the card is. */
  force?: "success" | Exclude<CardOutcome, "ok">;
  statementDescriptor?: string | null;
  created?: number;
  /** Seeds: build history without announcing anything. */
  silent?: boolean;
}

export interface Attempted {
  charge: Rec;
  ok: boolean;
  decline?: Decline;
  /** What decided it: the card itself, the dashboard's setting, or a trigger. */
  cause?: "card" | "setting" | "trigger";
  /** The words for the setting, when that was the cause: "Declined". */
  settingLabel?: string;
}

const SETTING_LABEL: Record<string, string> = { generic_decline: "Declined", insufficient_funds: "Not enough money", expired_card: "Card expired" };

/** Decide how a charge ends. Consumes the dashboard's "next payment" setting when it is what decided. */
function decide(lk: Lk<StripeState>, a: Attempt): { outcome: Exclude<CardOutcome, "ok"> | "ok"; cause?: Attempted["cause"]; settingLabel?: string } {
  if (a.force) return a.force === "success" ? { outcome: "ok" } : { outcome: a.force, cause: "trigger" };
  const own = (a.pm._card?.outcome ?? "ok") as CardOutcome;
  if (own !== "ok") return { outcome: own, cause: "card" };
  if (isExpired(a.pm, lk.now())) return { outcome: "expired_card", cause: "card" };
  const s = outcomeSetting(lk);
  if (s.outcome) {
    const outcome = s.outcome === "declined" ? "generic_decline" : s.outcome === "expired" ? "expired_card" : "insufficient_funds";
    if (s.scope === "next") lk.settings.cardOutcome = "success";
    return { outcome, cause: "setting", settingLabel: s.scope === "every" ? `Every card payment is set to ${SETTING_LABEL[outcome]}.` : `The next card payment was set to ${SETTING_LABEL[outcome]}.` };
  }
  return { outcome: "ok" };
}

function cardDetails(pm: Rec, amount: number, ok: boolean, captureBefore: number | null): Rec {
  const c = pm.card;
  return {
    amount_authorized: ok ? amount : null,
    authorization_code: null,
    brand: c.brand,
    ...(captureBefore ? { capture_before: captureBefore } : {}),
    checks: c.checks,
    country: c.country,
    exp_month: c.exp_month,
    exp_year: c.exp_year,
    extended_authorization: { status: "disabled" },
    fingerprint: c.fingerprint,
    funding: c.funding,
    incremental_authorization: { status: "unavailable" },
    installments: null,
    last4: c.last4,
    mandate: null,
    multicapture: { status: "unavailable" },
    network: c.brand === "amex" ? "amex" : c.brand,
    network_token: { used: false },
    network_transaction_id: null,
    overcapture: { maximum_amount_capturable: amount, status: "unavailable" },
    regulated_status: c.regulated_status ?? "unregulated",
    three_d_secure: null,
    wallet: null,
  };
}

/** Try the card. Saves the charge (succeeded or failed), the money movement, and announces `charge.succeeded` / `charge.failed`. */
export function attemptCharge(lk: Lk<StripeState>, a: Attempt): Attempted {
  const st = lk.state;
  const d = decide(lk, a);
  const created = a.created ?? secs(lk.now());
  const id = newId("ch");
  const decline = d.outcome === "ok" ? undefined : DECLINES[d.outcome];
  const ok = !decline;
  let txn: Rec | null = null;
  if (ok && a.capture) txn = addBalanceTxn(lk, { type: "charge", amount: a.amount, currency: a.currency, source: id, fee: feeFor(a.amount), created });
  const charge: Rec = stamp(st, {
    id,
    object: "charge",
    amount: a.amount,
    amount_captured: ok && a.capture ? a.amount : 0,
    amount_refunded: 0,
    application: null,
    application_fee: null,
    application_fee_amount: null,
    balance_transaction: txn?.id ?? null,
    billing_details: structuredClone(a.pm.billing_details),
    calculated_statement_descriptor: (a.statementDescriptor ?? st.account.name).toUpperCase().slice(0, 22),
    captured: ok && a.capture,
    created,
    currency: a.currency,
    customer: a.customer ?? null,
    description: a.description ?? null,
    disputed: false,
    failure_balance_transaction: null,
    failure_code: decline?.code ?? null,
    failure_message: decline?.message ?? null,
    fraud_details: {},
    livemode: false,
    metadata: a.metadata ?? {},
    on_behalf_of: null,
    outcome: ok
      ? { advice_code: null, network_advice_code: null, network_decline_code: null, network_status: "approved_by_network", reason: null, risk_level: "normal", risk_score: 14, seller_message: "Payment complete.", type: "authorized" }
      : { advice_code: null, network_advice_code: null, network_decline_code: null, network_status: decline!.networkStatus, reason: decline!.reason, risk_level: decline!.risk, risk_score: decline!.risk === "highest" ? 98 : 31, seller_message: decline!.seller, type: decline!.outcomeType },
    paid: ok,
    payment_intent: a.paymentIntent ?? null,
    payment_method: a.pm.id,
    payment_method_details: { card: cardDetails(a.pm, a.amount, ok, ok && !a.capture ? created + 7 * 86400 : null), type: "card" },
    radar_options: {},
    receipt_email: a.receiptEmail ?? null,
    receipt_number: null,
    receipt_url: `${lk.appUrl}/receipt/${lk.sandbox.id}/${id}`,
    refunded: false,
    review: null,
    shipping: null,
    source: null,
    source_transfer: null,
    statement_descriptor: a.statementDescriptor ?? null,
    statement_descriptor_suffix: null,
    status: ok ? "succeeded" : "failed",
    transfer_data: null,
    transfer_group: null,
    ...(a.invoice ? { _invoice: a.invoice } : {}),
  });
  st.charges.push(charge);
  if (!a.silent) emitEvent(lk, ok ? "charge.succeeded" : "charge.failed", charge);
  return { charge, ok, decline, cause: d.cause, settingLabel: d.settingLabel };
}

/** The words in Activity for a payment that went through or did not. */
export function paymentNote(lk: Lk<StripeState>, r: Attempted, o: { pm: Rec; customer?: string | null; invoice?: Rec; amount: number; currency: string; title?: string; hold?: boolean }): void {
  const st = lk.state;
  const name = o.customer ? who(st, o.customer) : null;
  const card = cardLabel(o.pm);
  const what = o.invoice ? `invoice ${invNo(o.invoice)}${name ? `, ${name}` : ""}, ${money(o.amount, o.currency)}` : `a ${money(o.amount, o.currency)} ${o.hold ? "hold" : "payment"}${name ? `, ${name}` : ""}`;
  // A manual-capture payment only holds the money until it is captured, so Activity calls it a hold.
  const title = o.title ?? (o.invoice ? (o.invoice.number ? `Pay invoice ${invNo(o.invoice)}` : "Pay an invoice") : `${o.hold ? "Hold" : "Charge"} ${money(o.amount, o.currency)}`);
  if (r.ok) {
    const sentence = o.invoice
      ? `${card} paid invoice ${invNo(o.invoice)}${name ? `, ${name}` : ""}, ${money(o.amount, o.currency)}`
      : o.hold
        ? `Put a ${money(o.amount, o.currency)} hold on ${card.toLowerCase()}${name ? ` for ${name}` : ""}, to capture later`
        : `Charged ${name ?? "a card"} ${money(o.amount, o.currency)} on ${card.toLowerCase()}`;
    lk.note({ sentence, title, tag: "payments" });
    return;
  }
  const d = r.decline!;
  let why: { text: string; linkLabel: string; to: string } | undefined;
  if (r.cause === "setting") why = { text: r.settingLabel ?? "The next card payment was set to Declined.", linkLabel: "Change in Break things", to: "/break" };
  else if (r.cause === "card") {
    const expired = d.code === "expired_card";
    why = { text: expired ? `${card} has expired (${String(o.pm.card.exp_month).padStart(2, "0")}/${String(o.pm.card.exp_year).slice(-2)}).` : `${card} is set up to ${d.decline_code === "insufficient_funds" ? "come back with not enough money" : "be declined"} when it is charged.`, linkLabel: "See the card in Saved data", to: "/services/stripe?tab=data" };
  }
  const reason = d.code === "expired_card" ? "has expired" : d.decline_code === "insufficient_funds" ? "had not enough money" : d.code === "incorrect_cvc" ? "failed the security code check" : d.code === "processing_error" ? "hit a processing error" : "was declined";
  lk.note({ sentence: `${card} ${reason} for ${what}`, title, attention: true, ...(why ? { why } : {}), tag: "payments" });
}

/** The 402 a failed payment answers with: the card error, the charge, the payment intent, the card. */
export function declineError(lk: Lk<StripeState>, r: Attempted, extra: Rec = {}): never {
  const d = r.decline!;
  const pmId = r.charge.payment_method;
  const pm = byId(lk.state.paymentMethods, pmId);
  return fail(402, "card_error", d.message, {
    code: d.code,
    decline_code: d.decline_code,
    param: d.param,
    extra: { charge: r.charge.id, ...(pm ? { payment_method: show(lk, pm) } : {}), ...extra },
  });
}

/* ------------------------------------------------------------------ */
/* Payment intents                                                     */
/* ------------------------------------------------------------------ */

export interface IntentInit {
  amount: number;
  currency: string;
  customer?: string | null;
  description?: string | null;
  metadata?: Record<string, string>;
  receiptEmail?: string | null;
  captureMethod?: string;
  automatic?: boolean;
  /** `automatic_payment_methods[allow_redirects]`: "always" (Stripe's default) or "never". */
  allowRedirects?: string;
  types?: string[];
  setupFutureUsage?: string | null;
  statementDescriptor?: string | null;
  statementDescriptorSuffix?: string | null;
  shipping?: Rec | null;
  paymentMethod?: string | null;
  invoice?: string | null;
  created?: number;
}

export function newIntent(lk: Lk<StripeState>, o: IntentInit): Rec {
  const st = lk.state;
  const id = newId("pi");
  const pi: Rec = stamp(st, {
    id,
    object: "payment_intent",
    allowed_payment_method_types: o.types?.length ? o.types : ["card"],
    amount: o.amount,
    amount_capturable: 0,
    amount_details: { tip: {} },
    amount_received: 0,
    application: null,
    application_fee_amount: null,
    automatic_payment_methods: o.automatic ? { allow_redirects: o.allowRedirects ?? "always", enabled: true } : null,
    canceled_at: null,
    cancellation_reason: null,
    capture_method: o.captureMethod ?? "automatic_async",
    client_secret: clientSecret(id),
    confirmation_method: "automatic",
    created: o.created ?? secs(lk.now()),
    currency: o.currency,
    customer: o.customer ?? null,
    customer_account: null,
    description: o.description ?? null,
    excluded_payment_method_types: null,
    last_payment_error: null,
    latest_charge: null,
    livemode: false,
    managed_payments: null,
    metadata: o.metadata ?? {},
    next_action: null,
    on_behalf_of: null,
    payment_method: o.paymentMethod ?? null,
    payment_method_configuration_details: o.automatic ? { id: `pmc_1${id.slice(4, 27)}`, parent: null } : null,
    payment_method_options: { card: { installments: null, mandate_options: null, network: null, request_three_d_secure: "automatic" } },
    payment_method_types: o.types?.length ? o.types : ["card"],
    payment_record: null,
    processing: null,
    receipt_email: o.receiptEmail ?? null,
    review: null,
    setup_future_usage: o.setupFutureUsage ?? null,
    shipping: o.shipping ?? null,
    source: null,
    statement_descriptor: o.statementDescriptor ?? null,
    statement_descriptor_suffix: o.statementDescriptorSuffix ?? null,
    status: o.paymentMethod ? "requires_confirmation" : "requires_payment_method",
    transfer_data: null,
    transfer_group: null,
    ...(o.invoice ? { _invoice: o.invoice } : {}),
  });
  st.paymentIntents.push(pi);
  return pi;
}

/** `automatic` captures at once ("automatic_async" is what Stripe's API reports for it), `manual` waits for a capture. */
const captures = (pi: Rec) => pi.capture_method !== "manual";

const CONFIRMABLE = ["requires_payment_method", "requires_confirmation", "requires_action"];

/** Last error saved on a failed payment intent. */
function paymentError(lk: Lk<StripeState>, r: Attempted): Rec {
  const d = r.decline!;
  const pm = byId(lk.state.paymentMethods, r.charge.payment_method);
  return {
    charge: r.charge.id,
    code: d.code,
    ...(d.decline_code ? { decline_code: d.decline_code } : {}),
    doc_url: `https://stripe.com/docs/error-codes/${d.code.replace(/_/g, "-")}`,
    message: d.message,
    ...(d.param ? { param: d.param } : {}),
    payment_method: pm ? show(lk, pm) : null,
    type: "card_error",
  };
}

/** Confirm a payment intent: try the card, move the intent, and send what Stripe sends. A decline is thrown as Stripe's 402. */
export function confirmIntent(lk: Lk<StripeState>, pi: Rec, p: Rec, o: { force?: Attempt["force"]; quiet?: boolean } = {}): Rec {
  const st = lk.state;
  if (!CONFIRMABLE.includes(pi.status)) {
    return bad(`You cannot confirm this PaymentIntent because it has a status of ${pi.status}. Only a PaymentIntent with one of the following statuses may be confirmed: requires_payment_method, requires_confirmation, requires_action.`, undefined, "payment_intent_unexpected_state");
  }
  const pm = paymentMethodFor(lk, p, pi.payment_method);
  if (!pm) {
    return bad("You cannot confirm this PaymentIntent because it's missing a payment method. You can either update the PaymentIntent with a payment method and then confirm it again, or confirm it again directly with a payment method or ConfirmationToken.", undefined, "payment_intent_unexpected_state");
  }
  if (pm.customer && pi.customer && pm.customer !== pi.customer) {
    bad(`The customer does not have a payment method with the ID ${pm.id}. The payment method must be attached to the customer.`, "payment_method", "resource_missing");
  }
  checkCardAmount(pm, pi.amount, pi.currency);
  if (p.receipt_email !== undefined) pi.receipt_email = str(p.receipt_email, "receipt_email") ?? null;
  if (p.setup_future_usage !== undefined) pi.setup_future_usage = str(p.setup_future_usage, "setup_future_usage") ?? null;
  const before = structuredClone(pi);
  const r = attemptCharge(lk, { amount: pi.amount, currency: pi.currency, pm, customer: pi.customer, description: pi.description, metadata: pi.metadata, receiptEmail: pi.receipt_email, paymentIntent: pi.id, invoice: pi._invoice ?? null, capture: captures(pi), force: o.force, statementDescriptor: pi.statement_descriptor });
  pi.latest_charge = r.charge.id;
  const inv = pi._invoice ? byId(st.invoices, pi._invoice) : undefined;
  if (!r.ok) {
    pi.status = "requires_payment_method";
    pi.payment_method = null;
    pi.last_payment_error = paymentError(lk, r);
    emitEvent(lk, "payment_intent.payment_failed", pi, { previous: changed(before, pi) });
    links.onIntentFailed(lk, pi, r.charge);
    paymentNote(lk, r, { pm, customer: pi.customer, invoice: inv, amount: pi.amount, currency: pi.currency, hold: !captures(pi) });
    return declineError(lk, r, { payment_intent: show(lk, pi) });
  }
  pi.payment_method = pm.id;
  pi.last_payment_error = null;
  if (captures(pi)) {
    pi.status = "succeeded";
    pi.amount_received = pi.amount;
    pi.amount_capturable = 0;
  } else {
    pi.status = "requires_capture";
    pi.amount_capturable = pi.amount;
  }
  // Saving the card for later: `setup_future_usage` with a customer keeps it on the customer.
  if (pi.setup_future_usage && pi.customer && !pm.customer) {
    pm.customer = pi.customer;
    emitEvent(lk, "payment_method.attached", pm);
  }
  emitEvent(lk, pi.status === "succeeded" ? "payment_intent.succeeded" : "payment_intent.amount_capturable_updated", pi, { previous: changed(before, pi) });
  links.onIntentSucceeded(lk, pi, r.charge);
  if (!o.quiet) paymentNote(lk, r, { pm, customer: pi.customer, invoice: inv, amount: pi.amount, currency: pi.currency, hold: !captures(pi) });
  return pi;
}

/** Money out of a captured charge, back to the card. */
export function refundCharge(lk: Lk<StripeState>, charge: Rec, amount: number | undefined, o: { reason?: string | null; metadata?: Record<string, string>; description?: string | null; silent?: boolean; created?: number } = {}): Rec {
  const st = lk.state;
  const refundable = charge.amount_captured - charge.amount_refunded;
  if (charge.status !== "succeeded" || !charge.captured) bad(`Charge ${charge.id} has not been captured and cannot be refunded. Cancel the PaymentIntent to release the hold instead.`, "charge", "charge_not_refundable");
  if (refundable <= 0) fail(400, "invalid_request_error", `Charge ${charge.id} has already been refunded.`, { code: "charge_already_refunded", param: "charge" });
  const amt = amount ?? refundable;
  if (amt < 1) bad("Invalid positive integer", "amount", "parameter_invalid_integer");
  if (amt > refundable) bad(`Refund amount (${money(amt, charge.currency)}) is greater than unrefunded amount on charge (${money(refundable, charge.currency)})`, "amount");
  const id = newId("re");
  const created = o.created ?? secs(lk.now());
  const txn = addBalanceTxn(lk, { type: "refund", amount: -amt, currency: charge.currency, source: id, description: `REFUND FOR CHARGE (${charge.id})`, created });
  const before = structuredClone(charge);
  charge.amount_refunded += amt;
  charge.refunded = charge.amount_refunded >= charge.amount_captured;
  const refund: Rec = stamp(st, {
    id,
    object: "refund",
    amount: amt,
    application: null,
    balance_transaction: txn.id,
    charge: charge.id,
    created,
    currency: charge.currency,
    customer: charge.customer,
    ...(o.description ? { description: o.description } : {}),
    // The acquirer reference number comes days later; until then the refund says it is pending.
    destination_details: { card: { reference_status: "pending", reference_type: "acquirer_reference_number", type: "refund" }, type: "card" },
    metadata: o.metadata ?? {},
    payment_intent: charge.payment_intent,
    payment_method: charge.payment_method,
    reason: o.reason ?? null,
    receipt_number: null,
    source_transfer_reversal: null,
    status: "succeeded",
    transfer_reversal: null,
  });
  st.refunds.push(refund);
  if (!o.silent) {
    emitEvent(lk, "charge.refunded", charge, { previous: changed(before, charge) });
    emitEvent(lk, "refund.created", refund);
  }
  return refund;
}

/* ------------------------------------------------------------------ */
/* Routes                                                              */
/* ------------------------------------------------------------------ */

const REASONS = ["duplicate", "fraudulent", "requested_by_customer"];

function amountFor(p: Rec, cur: string): number {
  const amount = int(need(p.amount, "amount"), "amount")!;
  if (amount < 1) return bad("This value must be greater than or equal to 1.", "amount", "parameter_invalid_integer");
  const min = MIN_CHARGE[cur];
  if (min && amount < min) fail(400, "invalid_request_error", `Amount must be at least ${money(min, cur)}. You provided ${money(amount, cur)}.`, { code: "amount_too_small", param: "amount" });
  if (amount > MAX_CARD_AMOUNT) fail(400, "invalid_request_error", `Amount must be no more than ${money(MAX_CARD_AMOUNT, cur)}.`, { code: "amount_too_large", param: "amount" });
  return amount;
}

/**
 * The most a card payment can be (docs.stripe.com/currencies, "Maximum charge amounts"): "12 digits for most card
 * payments, for a maximum of 999,999,999,999 in minor units" and "9 digits for American Express in most currencies".
 * (The old 8-digit limit is now only for payment methods other than cards, which this fake does not have.)
 */
const MAX_CARD_AMOUNT = 999_999_999_999;
const MAX_AMEX_AMOUNT = 999_999_999;

/** The card is known now: American Express takes less than the other networks. */
function checkCardAmount(pm: Rec, amount: number, cur: string): void {
  if (pm.card?.brand === "amex" && amount > MAX_AMEX_AMOUNT) fail(400, "invalid_request_error", `Amount must be no more than ${money(MAX_AMEX_AMOUNT, cur)}.`, { code: "amount_too_large", param: "amount" });
}

export function mountPaymentRoutes(app: FakeApp) {
  const r = route(app);

  r.post("/v1/payment_intents", async (c, lk) => {
    const p = await params(c);
    const st = lk.state;
    const cur = currency(need(p.currency, "currency"))!;
    const amount = amountFor(p, cur);
    const customer = p.customer ? findCustomer(st, p.customer, "customer") : undefined;
    const capture = str(p.capture_method, "capture_method") ?? "automatic";
    if (!["automatic", "automatic_async", "manual"].includes(capture)) bad("Invalid capture_method: must be one of automatic, automatic_async, or manual", "capture_method");
    const auto = isObj(p.automatic_payment_methods) ? bool(p.automatic_payment_methods.enabled) : undefined;
    const types = arr(p.allowed_payment_method_types ?? p.payment_method_types).map(String);
    if (auto && types.length) bad("You may only specify one of these parameters: automatic_payment_methods, payment_method_types.", "automatic_payment_methods", "parameters_exclusive");
    const automatic = auto ?? (!types.length && !versionBefore(lk, "2023-08-16"));
    if (!automatic && !types.length && !versionBefore(lk, "2023-08-16")) bad("Missing required param: allowed_payment_method_types.", "allowed_payment_method_types", "parameter_missing");
    const email = str(p.receipt_email, "receipt_email");
    const confirm = bool(p.confirm);
    const pm = p.payment_method ? paymentMethodFor(lk, p, null) : isObj(p.payment_method_data) ? paymentMethodFor(lk, p, null) : undefined;
    if (confirm && !pm) bad("You cannot confirm this PaymentIntent because it's missing a payment method. You can either update the PaymentIntent with a payment method and then confirm it again, or confirm it again directly with a payment method or ConfirmationToken.", undefined, "payment_intent_unexpected_state");
    if (pm && customer && pm.customer && pm.customer !== customer.id) bad(`The customer does not have a payment method with the ID ${pm.id}. The payment method must be attached to the customer.`, "payment_method", "resource_missing");
    const pi = newIntent(lk, {
      amount,
      currency: cur,
      customer: customer?.id,
      description: str(p.description, "description"),
      metadata: meta(p.metadata),
      receiptEmail: email,
      captureMethod: capture === "manual" ? "manual" : "automatic_async",
      automatic,
      allowRedirects: isObj(p.automatic_payment_methods) ? (str(p.automatic_payment_methods.allow_redirects, "automatic_payment_methods[allow_redirects]") ?? undefined) : undefined,
      types: automatic ? ["card"] : types,
      setupFutureUsage: str(p.setup_future_usage, "setup_future_usage"),
      statementDescriptor: str(p.statement_descriptor, "statement_descriptor"),
      statementDescriptorSuffix: str(p.statement_descriptor_suffix, "statement_descriptor_suffix"),
      shipping: isObj(p.shipping) ? (p.shipping as Rec) : null,
      paymentMethod: pm?.id ?? null,
    });
    emitEvent(lk, "payment_intent.created", pi);
    // Taking the payment says what happened to it (went through, or was declined); only a bare start says "started".
    if (confirm) confirmIntent(lk, pi, p);
    else lk.note({ sentence: `Started a ${money(amount, cur)} payment${customer ? ` for ${who(st, customer.id)}` : ""}`, title: `Start a ${money(amount, cur)} payment` });
    return Response.json(show(lk, pi, expandOf(p)));
  });

  r.get("/v1/payment_intents/search", async (c, lk) => {
    const p = await params(c);
    return Response.json(showList(lk, searchOf(lk.state.paymentIntents, p, "/v1/payment_intents/search", (x) => x), expandOf(p)));
  });

  r.get("/v1/payment_intents/:id", async (c, lk) => {
    const pi = byId(lk.state.paymentIntents, pid(c)) ?? noSuch("payment_intent", pid(c));
    const p = await params(c);
    needClientSecret(lk, pi, p, "PaymentIntent");
    lk.note({ sentence: `Checked a ${money(pi.amount, pi.currency)} payment (${pi.status.replace(/_/g, " ")})${pi.customer ? `, ${who(lk.state, pi.customer)}` : ""}`, title: `Check a ${money(pi.amount, pi.currency)} payment` });
    return Response.json(show(lk, pi, expandOf(p)));
  });

  r.post("/v1/payment_intents/:id", async (c, lk) => {
    const st = lk.state;
    const pi = byId(st.paymentIntents, pid(c)) ?? noSuch("payment_intent", pid(c));
    const p = await params(c);
    const final = pi.status === "succeeded" || pi.status === "canceled";
    const touchesMoney = ["amount", "currency", "customer", "payment_method", "capture_method"].some((k) => p[k] !== undefined);
    if (final && touchesMoney) bad(`You cannot update this PaymentIntent because it has a status of ${pi.status}. Only a PaymentIntent with one of the following statuses may be updated: requires_payment_method, requires_confirmation, requires_action.`, undefined, "payment_intent_unexpected_state");
    const cur = p.currency !== undefined ? currency(p.currency) : undefined;
    const amount = p.amount !== undefined ? amountFor(p, cur ?? pi.currency) : undefined;
    const customer = p.customer ? findCustomer(st, p.customer, "customer") : undefined;
    const pm = p.payment_method ? paymentMethodFor(lk, p, null) : undefined;
    if (cur) pi.currency = cur;
    if (amount !== undefined) pi.amount = amount;
    if (customer) pi.customer = customer.id;
    if (p.description !== undefined) pi.description = str(p.description, "description") ?? null;
    if (p.metadata !== undefined) pi.metadata = meta(p.metadata, pi.metadata) ?? pi.metadata;
    if (p.receipt_email !== undefined) pi.receipt_email = str(p.receipt_email, "receipt_email") ?? null;
    if (p.setup_future_usage !== undefined) pi.setup_future_usage = str(p.setup_future_usage, "setup_future_usage") ?? null;
    if (p.statement_descriptor !== undefined) pi.statement_descriptor = str(p.statement_descriptor, "statement_descriptor") ?? null;
    if (isObj(p.shipping)) pi.shipping = p.shipping;
    if (pm) {
      pi.payment_method = pm.id;
      if (pi.status === "requires_payment_method") pi.status = "requires_confirmation";
    }
    lk.note({ sentence: `Changed a ${money(pi.amount, pi.currency)} payment${pi.customer ? `, ${who(st, pi.customer)}` : ""}`, title: `Change a ${money(pi.amount, pi.currency)} payment` });
    return Response.json(show(lk, pi, expandOf(p)));
  });

  r.post("/v1/payment_intents/:id/confirm", async (c, lk) => {
    const pi = byId(lk.state.paymentIntents, pid(c)) ?? noSuch("payment_intent", pid(c));
    const p = await params(c);
    needClientSecret(lk, pi, p, "PaymentIntent");
    confirmIntent(lk, pi, p);
    return Response.json(show(lk, pi, expandOf(p)));
  });

  r.post("/v1/payment_intents/:id/capture", async (c, lk) => {
    const st = lk.state;
    const pi = byId(st.paymentIntents, pid(c)) ?? noSuch("payment_intent", pid(c));
    const p = await params(c);
    if (pi.status !== "requires_capture") bad(`This PaymentIntent could not be captured because it has a status of ${pi.status}. Only a PaymentIntent with one of the following statuses may be captured: requires_capture.`, undefined, "payment_intent_unexpected_state");
    const want = int(p.amount_to_capture, "amount_to_capture") ?? pi.amount_capturable;
    if (want < 1) bad("Invalid positive integer", "amount_to_capture", "parameter_invalid_integer");
    if (want > pi.amount_capturable) bad(`The amount_to_capture (${want}) is greater than the amount that can be captured (${pi.amount_capturable}).`, "amount_to_capture", "amount_too_large");
    const charge = byId(st.charges, pi.latest_charge)!;
    const before = structuredClone(pi);
    const beforeCharge = structuredClone(charge);
    const txn = addBalanceTxn(lk, { type: "charge", amount: want, currency: pi.currency, source: charge.id, fee: feeFor(want) });
    charge.captured = true;
    charge.amount_captured = want;
    charge.balance_transaction = txn.id;
    pi.status = "succeeded";
    pi.amount_received = want;
    pi.amount_capturable = 0;
    if (p.metadata !== undefined) pi.metadata = meta(p.metadata, pi.metadata) ?? pi.metadata;
    emitEvent(lk, "charge.captured", charge, { previous: changed(beforeCharge, charge) });
    emitEvent(lk, "payment_intent.succeeded", pi, { previous: changed(before, pi) });
    links.onIntentSucceeded(lk, pi, charge);
    lk.note({ sentence: `Took the ${money(want, pi.currency)} that was on hold${pi.customer ? ` for ${who(st, pi.customer)}` : ""}`, title: `Capture ${money(want, pi.currency)}` });
    return Response.json(show(lk, pi, expandOf(p)));
  });

  r.post("/v1/payment_intents/:id/cancel", async (c, lk) => {
    const st = lk.state;
    const pi = byId(st.paymentIntents, pid(c)) ?? noSuch("payment_intent", pid(c));
    const p = await params(c);
    needClientSecret(lk, pi, p, "PaymentIntent");
    if (pi.status === "succeeded" || pi.status === "canceled") bad(`You cannot cancel this PaymentIntent because it has a status of ${pi.status}. Only a PaymentIntent with one of the following statuses may be canceled: requires_payment_method, requires_capture, requires_confirmation, requires_action, processing.`, undefined, "payment_intent_unexpected_state");
    const reason = str(p.cancellation_reason, "cancellation_reason") ?? null;
    if (reason && !["duplicate", "fraudulent", "requested_by_customer", "abandoned"].includes(reason)) bad("Invalid cancellation_reason: must be one of duplicate, fraudulent, requested_by_customer, or abandoned", "cancellation_reason");
    const before = structuredClone(pi);
    // Before 2025-03-31.basil, releasing a hold showed on the charge as a refund. Since Basil it does not:
    // "`amount_refunded` will no longer be updated by these actions. `refunded` will no longer be `true` for payment
    // cancellation flows", and "We'll no longer send `charge.refunded` ... events" (the Basil changelog, "Partially
    // capturing or canceling payments no longer creates a Refund"). Only payment_intent.canceled is sent.
    if (pi.status === "requires_capture" && versionBefore(lk, BASIL)) {
      const charge = byId(st.charges, pi.latest_charge);
      if (charge) {
        const bc = structuredClone(charge);
        charge.refunded = true;
        charge.amount_refunded = charge.amount;
        emitEvent(lk, "charge.refunded", charge, { previous: changed(bc, charge) });
      }
    }
    pi.status = "canceled";
    pi.canceled_at = secs(lk.now());
    pi.cancellation_reason = reason;
    pi.amount_capturable = 0;
    emitEvent(lk, "payment_intent.canceled", pi, { previous: changed(before, pi) });
    lk.note({ sentence: `Canceled a ${money(pi.amount, pi.currency)} payment${pi.customer ? `, ${who(st, pi.customer)}` : ""}`, title: `Cancel a ${money(pi.amount, pi.currency)} payment` });
    return Response.json(show(lk, pi, expandOf(p)));
  });

  r.get("/v1/payment_intents", async (c, lk) => {
    const p = await params(c);
    let rows = lk.state.paymentIntents;
    const customer = str(p.customer, "customer");
    if (customer) rows = rows.filter((x) => x.customer === customer);
    return Response.json(showList(lk, listOf(rows, p, { url: "/v1/payment_intents", resource: "payment_intent" }), expandOf(p)));
  });

  /* ----- charges ----- */

  r.post("/v1/charges", async (c, lk) => {
    const st = lk.state;
    const p = await params(c);
    const cur = currency(need(p.currency, "currency"))!;
    const amount = amountFor(p, cur);
    const customer = p.customer ? findCustomer(st, p.customer, "customer") : undefined;
    let pm: Rec | undefined;
    if (p.source !== undefined && p.source !== "") pm = paymentMethodFor(lk, { payment_method: p.source }, null);
    else if (p.payment_method !== undefined) pm = paymentMethodFor(lk, p, null);
    else if (customer) pm = (customer.default_source ? st.paymentMethods.find((x) => x._cardId === customer.default_source) : undefined) ?? (customer.invoice_settings.default_payment_method ? byId(st.paymentMethods, customer.invoice_settings.default_payment_method) : undefined);
    if (!pm) {
      if (customer) fail(402, "card_error", "Cannot charge a customer that has no active card", { code: "missing" , param: "card" });
      return bad("Must provide source or customer.");
    }
    checkCardAmount(pm, amount, cur);
    const capture = bool(p.capture) ?? true;
    const res = attemptCharge(lk, { amount, currency: cur, pm, customer: customer?.id, description: str(p.description, "description"), metadata: meta(p.metadata), receiptEmail: str(p.receipt_email, "receipt_email"), capture, statementDescriptor: str(p.statement_descriptor, "statement_descriptor") });
    paymentNote(lk, res, { pm, customer: customer?.id, amount, currency: cur });
    if (!res.ok) return declineError(lk, res);
    return Response.json(show(lk, res.charge, expandOf(p)));
  });

  r.get("/v1/charges/search", async (c, lk) => {
    const p = await params(c);
    return Response.json(showList(lk, searchOf(lk.state.charges, p, "/v1/charges/search", (x) => x), expandOf(p)));
  });

  r.get("/v1/charges/:id", async (c, lk) => {
    const ch = byId(lk.state.charges, pid(c)) ?? noSuch("charge", pid(c));
    const p = await params(c);
    lk.note({ sentence: `Looked up a ${money(ch.amount, ch.currency)} charge (${ch.status})${ch.customer ? `, ${who(lk.state, ch.customer)}` : ""}`, title: `Look up a ${money(ch.amount, ch.currency)} charge` });
    return Response.json(show(lk, ch, expandOf(p)));
  });

  r.post("/v1/charges/:id", async (c, lk) => {
    const ch = byId(lk.state.charges, pid(c)) ?? noSuch("charge", pid(c));
    const p = await params(c);
    const before = structuredClone(ch);
    if (p.description !== undefined) ch.description = str(p.description, "description") ?? null;
    if (p.metadata !== undefined) ch.metadata = meta(p.metadata, ch.metadata) ?? ch.metadata;
    if (p.receipt_email !== undefined) ch.receipt_email = str(p.receipt_email, "receipt_email") ?? null;
    emitEvent(lk, "charge.updated", ch, { previous: changed(before, ch) });
    return Response.json(show(lk, ch, expandOf(p)));
  });

  r.post("/v1/charges/:id/capture", async (c, lk) => {
    const st = lk.state;
    const ch = byId(st.charges, pid(c)) ?? noSuch("charge", pid(c));
    const p = await params(c);
    if (ch.captured) bad(`Charge ${ch.id} has already been captured; please use a different charge.`, undefined, "charge_already_captured");
    if (ch.status !== "succeeded") bad(`Charge ${ch.id} cannot be captured because it has a status of ${ch.status}.`, undefined);
    const want = int(p.amount, "amount") ?? ch.amount;
    if (want > ch.amount) bad("Cannot capture more than the amount authorized.", "amount");
    const before = structuredClone(ch);
    const txn = addBalanceTxn(lk, { type: "charge", amount: want, currency: ch.currency, source: ch.id, fee: feeFor(want) });
    ch.captured = true;
    ch.amount_captured = want;
    ch.balance_transaction = txn.id;
    emitEvent(lk, "charge.captured", ch, { previous: changed(before, ch) });
    const pi = ch.payment_intent ? byId(st.paymentIntents, ch.payment_intent) : undefined;
    if (pi && pi.status === "requires_capture") {
      const bp = structuredClone(pi);
      pi.status = "succeeded";
      pi.amount_received = want;
      pi.amount_capturable = 0;
      emitEvent(lk, "payment_intent.succeeded", pi, { previous: changed(bp, pi) });
    }
    lk.note({ sentence: `Took the ${money(want, ch.currency)} that was on hold${ch.customer ? ` for ${who(st, ch.customer)}` : ""}`, title: `Capture ${money(want, ch.currency)}` });
    return Response.json(show(lk, ch, expandOf(p)));
  });

  r.get("/v1/charges", async (c, lk) => {
    const p = await params(c);
    let rows = lk.state.charges;
    const customer = str(p.customer, "customer");
    const pi = str(p.payment_intent, "payment_intent");
    if (customer) rows = rows.filter((x) => x.customer === customer);
    if (pi) rows = rows.filter((x) => x.payment_intent === pi);
    return Response.json(showList(lk, listOf(rows, p, { url: "/v1/charges", resource: "charge" }), expandOf(p)));
  });

  /* ----- refunds ----- */

  r.post("/v1/refunds", async (c, lk) => {
    const st = lk.state;
    const p = await params(c);
    const chargeId = str(p.charge, "charge");
    const piId = str(p.payment_intent, "payment_intent");
    if (!chargeId && !piId) return bad("Must provide either charge or payment_intent to create a refund.");
    let charge: Rec | undefined;
    if (chargeId) charge = byId(st.charges, chargeId) ?? noSuch("charge", chargeId, "charge");
    else {
      const pi = byId(st.paymentIntents, piId) ?? noSuch("payment_intent", piId!, "payment_intent");
      charge = pi.latest_charge ? byId(st.charges, pi.latest_charge) : undefined;
      if (!charge || !charge.captured) bad(`The PaymentIntent ${pi.id} has no successful charge to refund.`, "payment_intent", "charge_not_refundable");
    }
    const reason = str(p.reason, "reason") ?? null;
    if (reason && !REASONS.includes(reason)) bad("Invalid reason: must be one of duplicate, fraudulent, or requested_by_customer", "reason");
    const amount = int(p.amount, "amount");
    const refund = refundCharge(lk, charge!, amount, { reason, metadata: meta(p.metadata), description: str(p.description, "description") });
    const inv = charge!._invoice ? byId(st.invoices, charge!._invoice) : undefined;
    const what = inv ? `invoice ${invNo(inv)}` : charge!.customer ? who(st, charge!.customer) : "a payment";
    lk.note({ sentence: `Refunded ${money(refund.amount, refund.currency)} on ${what}`, title: `Refund ${money(refund.amount, refund.currency)}${inv?.number ? ` on invoice ${invNo(inv)}` : ""}` });
    return Response.json(show(lk, refund, expandOf(p)));
  });

  r.get("/v1/refunds/:id", async (c, lk) => {
    const re = byId(lk.state.refunds, pid(c)) ?? noSuch("refund", pid(c));
    const p = await params(c);
    return Response.json(show(lk, re, expandOf(p)));
  });

  r.post("/v1/refunds/:id", async (c, lk) => {
    const re = byId(lk.state.refunds, pid(c)) ?? noSuch("refund", pid(c));
    const p = await params(c);
    if (p.metadata !== undefined) re.metadata = meta(p.metadata, re.metadata) ?? re.metadata;
    return Response.json(show(lk, re, expandOf(p)));
  });

  r.post("/v1/refunds/:id/cancel", async (c, lk) => {
    const re = byId(lk.state.refunds, pid(c)) ?? noSuch("refund", pid(c));
    bad(`This refund can't be canceled because its status is ${re.status}. Card refunds are made at once and cannot be canceled.`, undefined);
    return Response.json({});
  });

  r.get("/v1/refunds", async (c, lk) => {
    const p = await params(c);
    let rows = lk.state.refunds;
    const charge = str(p.charge, "charge");
    const pi = str(p.payment_intent, "payment_intent");
    if (charge) rows = rows.filter((x) => x.charge === charge);
    if (pi) rows = rows.filter((x) => x.payment_intent === pi);
    return Response.json(showList(lk, listOf(rows, p, { url: "/v1/refunds", resource: "refund" }), expandOf(p)));
  });
}
