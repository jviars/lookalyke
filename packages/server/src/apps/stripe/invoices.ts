/**
 * Invoices and invoice items. A draft collects lines; finalizing gives it a number, makes it open and makes a payment
 * intent for it; paying (by card, or out of band), voiding or marking it uncollectible ends it. Nothing here moves on a
 * timer: auto_advance is recorded but an invoice only changes when something asks it to.
 *
 * Numbers run account-wide: `<8-character prefix>-<4 digits>`, from 1001 (the busy-spring-week data leaves the next at 1043).
 */
import type { FakeApp, Lk } from "../../define-app.js";
import { randomBase62 } from "../../ids.js";
import { resolvePaymentMethod } from "./cards.js";
import { defaultPaymentMethod, findCustomer } from "./customers.js";
import { changed, emitEvent } from "./hooks.js";
import { confirmIntent, links, newIntent, type Attempt } from "./payments.js";
import { customerOf, invNo, show, showList, who } from "./render.js";
import { route } from "./routes.js";
import type { Rec, StripeState } from "./state.js";
import { bad, bool, byId, currency, expandOf, fail, int, isObj, listOf, meta, missing, money, need, newId, noSuch, params, pid, searchOf, secs, stamp, str, versionBefore } from "./util.js";

const DAY = 86400;

/* ------------------------------------------------------------------ */
/* Lines and totals                                                    */
/* ------------------------------------------------------------------ */

function itemLine(inv: Rec, item: Rec): Rec {
  return {
    id: item._lineId ?? (item._lineId = newId("il")),
    object: "line_item",
    amount: item.amount,
    currency: item.currency,
    description: item.description,
    discount_amounts: [],
    discountable: item.discountable,
    discounts: [],
    invoice: inv.id,
    livemode: false,
    metadata: item.metadata,
    parent: { invoice_item_details: { invoice_item: item.id, proration: item.proration, proration_details: { credited_items: null }, subscription: null }, subscription_item_details: null, type: "invoice_item_details" },
    period: item.period,
    pretax_credit_amounts: [],
    pricing: item.pricing,
    quantity: item.quantity,
    subscription: null,
    subtotal: item.amount,
    taxes: [],
  };
}

/** Rebuild a draft's lines and totals from the items attached to it (and the lines a subscription put there). */
export function recalc(lk: Lk<StripeState>, inv: Rec): void {
  const st = lk.state;
  const lines: Rec[] = [...((inv._subLines ?? []) as Rec[]), ...st.invoiceItems.filter((i) => i.invoice === inv.id).map((i) => itemLine(inv, i))];
  for (const l of lines) l.invoice = inv.id;
  const subtotal = lines.reduce((s, l) => s + l.amount, 0);
  inv.lines = { object: "list", data: lines.slice(0, 10), has_more: lines.length > 10, total_count: lines.length, url: `/v1/invoices/${inv.id}/lines` };
  inv._allLines = lines;
  inv.subtotal = subtotal;
  inv.subtotal_excluding_tax = subtotal;
  inv.total = subtotal;
  inv.total_excluding_tax = subtotal;
  inv.amount_due = subtotal;
  inv.amount_remaining = Math.max(0, subtotal - inv.amount_paid);
}

/* ------------------------------------------------------------------ */
/* Making and moving invoices                                          */
/* ------------------------------------------------------------------ */

export interface InvoiceInit {
  customer: Rec;
  currency: string;
  collectionMethod: string;
  autoAdvance: boolean;
  daysUntilDue?: number | null;
  dueDate?: number | null;
  description?: string | null;
  footer?: string | null;
  metadata?: Record<string, string>;
  defaultPaymentMethod?: string | null;
  statementDescriptor?: string | null;
  billingReason?: string;
  subscription?: string | null;
  subLines?: Rec[];
}

export function newInvoice(lk: Lk<StripeState>, o: InvoiceInit): Rec {
  const st = lk.state;
  const now = secs(lk.now());
  const c = o.customer;
  const inv: Rec = stamp(st, {
    id: newId("in"),
    object: "invoice",
    account_country: st.account.country,
    account_name: st.account.name,
    account_tax_ids: null,
    amount_due: 0,
    amount_overpaid: 0,
    amount_paid: 0,
    amount_paid_off_stripe: 0,
    amount_remaining: 0,
    amount_shipping: 0,
    application: null,
    attempt_count: 0,
    attempted: false,
    auto_advance: o.autoAdvance,
    automatic_tax: { disabled_reason: null, enabled: false, liability: null, provider: null, status: null },
    automatically_finalizes_at: o.autoAdvance ? now + 3600 : null,
    billing_reason: o.billingReason ?? "manual",
    collection_method: o.collectionMethod,
    created: now,
    currency: o.currency,
    custom_fields: null,
    customer: c.id,
    customer_account: null,
    customer_address: c.address,
    customer_email: c.email,
    customer_name: c.name,
    customer_phone: c.phone,
    customer_shipping: c.shipping,
    customer_tax_exempt: c.tax_exempt ?? "none",
    customer_tax_ids: [],
    default_payment_method: o.defaultPaymentMethod ?? null,
    default_source: null,
    default_tax_rates: [],
    description: o.description ?? null,
    discounts: [],
    due_date: o.dueDate ?? null,
    effective_at: null,
    ending_balance: null,
    footer: o.footer ?? c.invoice_settings?.footer ?? null,
    from_invoice: null,
    hosted_invoice_url: null,
    invoice_pdf: null,
    issuer: { type: "self" },
    last_finalization_error: null,
    latest_revision: null,
    lines: { object: "list", data: [], has_more: false, total_count: 0, url: "" },
    livemode: false,
    metadata: o.metadata ?? {},
    next_payment_attempt: null,
    number: null,
    on_behalf_of: null,
    parent: o.subscription ? { quote_details: null, subscription_details: { metadata: {}, subscription: o.subscription }, type: "subscription_details" } : null,
    payment_settings: { default_mandate: null, payment_method_options: null, payment_method_types: null },
    period_end: now,
    period_start: now,
    post_payment_credit_notes_amount: 0,
    pre_payment_credit_notes_amount: 0,
    receipt_number: null,
    rendering: null,
    shipping_cost: null,
    shipping_details: null,
    starting_balance: c.balance ?? 0,
    statement_descriptor: o.statementDescriptor ?? null,
    status: "draft",
    status_transitions: { finalized_at: null, marked_uncollectible_at: null, paid_at: null, voided_at: null },
    subtotal: 0,
    subtotal_excluding_tax: 0,
    test_clock: null,
    total: 0,
    total_discount_amounts: [],
    total_excluding_tax: 0,
    total_pretax_credit_amounts: [],
    total_taxes: [],
    webhooks_delivered_at: null,
    _days: o.daysUntilDue ?? null,
    _hosted: randomBase62(24),
    _payments: [],
    _subLines: o.subLines ?? [],
  });
  st.invoices.push(inv);
  recalc(lk, inv);
  return inv;
}

const isFinal = (inv: Rec) => inv.status !== "draft";

/** An intent for the invoice's amount, made when it is finalized (and again if it was ever lost). */
function ensureIntent(lk: Lk<StripeState>, inv: Rec): Rec {
  const st = lk.state;
  const have = inv._pi ? byId(st.paymentIntents, inv._pi) : undefined;
  if (have) return have;
  const pi = newIntent(lk, {
    amount: inv.amount_remaining,
    currency: inv.currency,
    customer: inv.customer,
    description: inv.description ?? `Invoice ${inv.number ?? ""}`.trim(),
    metadata: {},
    types: ["card"],
    setupFutureUsage: null,
    invoice: inv.id,
  });
  inv._pi = pi.id;
  return pi;
}

/** Draft -> open: numbered, given its web page, and (unless it is free) given a payment intent. A free invoice is simply paid. */
export function finalizeInvoice(lk: Lk<StripeState>, inv: Rec, o: { autoAdvance?: boolean } = {}): Rec {
  const st = lk.state;
  if (inv.status !== "draft") return bad(`This invoice is already finalized, you can't re-finalize a non-draft invoice.`, undefined, "invoice_not_editable");
  const cust = byId(st.customers, inv.customer);
  if (!inv.number) {
    const seq = st.account.nextInvoiceNumber++;
    inv.number = `${st.account.invoicePrefix}-${String(seq).padStart(4, "0")}`;
  }
  const before = structuredClone(inv);
  const now = secs(lk.now());
  recalc(lk, inv);
  if (cust) {
    inv.customer_email = cust.email;
    inv.customer_name = cust.name;
    inv.customer_phone = cust.phone;
    inv.customer_address = cust.address;
    inv.customer_shipping = cust.shipping;
  }
  if (o.autoAdvance !== undefined) inv.auto_advance = o.autoAdvance;
  inv.automatically_finalizes_at = null;
  inv.status = "open";
  inv.status_transitions.finalized_at = now;
  inv.effective_at = now;
  inv.period_end = now;
  inv.ending_balance = 0;
  if (inv.collection_method === "send_invoice" && !inv.due_date) inv.due_date = now + (inv._days ?? 30) * DAY;
  inv.hosted_invoice_url = `${lk.appUrl}/i/${lk.sandbox.id}/${inv._hosted}`;
  inv.invoice_pdf = `${lk.appUrl}/i/${lk.sandbox.id}/${inv._hosted}/pdf`;
  inv.webhooks_delivered_at = now;
  // Items on it are frozen in their lines.
  for (const l of (inv._allLines ?? []) as Rec[]) l.invoice = inv.id;
  if (inv.amount_due > 0) ensureIntent(lk, inv);
  emitEvent(lk, "invoice.finalized", inv);
  if (inv.amount_due === 0) {
    inv.status = "paid";
    inv.amount_remaining = 0;
    inv.status_transitions.paid_at = now;
    emitEvent(lk, "invoice.updated", inv, { previous: changed(before, inv) });
    emitEvent(lk, "invoice.paid", inv);
    emitEvent(lk, "invoice.payment_succeeded", inv);
  } else {
    emitEvent(lk, "invoice.updated", inv, { previous: changed(before, inv) });
  }
  return inv;
}

/** The invoice's payment intent worked: it is paid. Called by the payment code (before the card's own events are done). */
function markPaid(lk: Lk<StripeState>, inv: Rec, pi: Rec, charge: Rec): void {
  const before = structuredClone(inv);
  const now = secs(lk.now());
  inv.status = "paid";
  inv.amount_paid = inv.amount_due;
  inv.amount_remaining = 0;
  inv.attempt_count += 1;
  inv.attempted = true;
  inv.next_payment_attempt = null;
  inv.status_transitions.paid_at = now;
  inv._charge = charge.id;
  (inv._payments as Rec[]).push({ id: newId("inpay"), amount_paid: inv.amount_due, amount_requested: inv.amount_due, created: now, payment_intent: pi.id, status: "paid", paid_at: now });
  const cust = byId(lk.state.customers, inv.customer);
  if (cust) cust.delinquent = false;
  emitEvent(lk, "invoice.updated", inv, { previous: changed(before, inv) });
  emitEvent(lk, "invoice.paid", inv);
  emitEvent(lk, "invoice.payment_succeeded", inv);
  links.onInvoicePaid(lk, inv);
}

function markFailed(lk: Lk<StripeState>, inv: Rec): void {
  const before = structuredClone(inv);
  inv.attempt_count += 1;
  inv.attempted = true;
  inv.next_payment_attempt = inv.auto_advance ? secs(lk.now()) + DAY : null;
  const cust = byId(lk.state.customers, inv.customer);
  if (cust && inv.collection_method === "charge_automatically") cust.delinquent = true;
  emitEvent(lk, "invoice.payment_failed", inv);
  emitEvent(lk, "invoice.updated", inv, { previous: changed(before, inv) });
}

/**
 * An invoice that can still be paid: open, or written off as uncollectible. Stripe's status table
 * (docs.stripe.com/invoicing/integration/workflow-transitions) has both rows for an uncollectible one:
 * pay -> `invoice.paid` -> `paid`, and pay (failing) -> `invoice.payment_failed` -> still `uncollectible`.
 */
const payable = (inv: Rec | undefined): inv is Rec => !!inv && (inv.status === "open" || inv.status === "uncollectible");

links.onIntentSucceeded = (lk, pi, charge) => {
  const inv = pi._invoice ? byId(lk.state.invoices, pi._invoice) : undefined;
  if (payable(inv)) markPaid(lk, inv, pi, charge);
};
links.onIntentFailed = (lk, pi) => {
  const inv = pi._invoice ? byId(lk.state.invoices, pi._invoice) : undefined;
  if (payable(inv)) markFailed(lk, inv);
};

export interface PayOptions {
  paymentMethod?: unknown;
  force?: Attempt["force"];
  paidOutOfBand?: boolean;
  /** When there is no card to use: make one (a trigger paying "the oldest open invoice" must be able to). */
  provide?: () => Rec | undefined;
}

/** Pay an open invoice. A decline is thrown as Stripe's 402, after the invoice and the events have recorded it. */
export function payInvoice(lk: Lk<StripeState>, inv: Rec, o: PayOptions = {}): Rec {
  const st = lk.state;
  if (inv.status === "paid") return bad("Invoice is already paid.");
  if (inv.status === "void") return bad("You can only pay open invoices. This invoice has been voided.", undefined);
  if (inv.status === "draft") return bad("You can only pay open invoices. This invoice is a draft: finalize it first.", undefined);
  if (o.paidOutOfBand) {
    const before = structuredClone(inv);
    const now = secs(lk.now());
    inv.status = "paid";
    inv._paidOutOfBand = true;
    inv.amount_paid = 0;
    inv.amount_paid_off_stripe = inv.amount_due;
    inv.amount_remaining = 0;
    inv.attempted = true;
    inv.status_transitions.paid_at = now;
    const cust = byId(st.customers, inv.customer);
    if (cust) cust.delinquent = false;
    emitEvent(lk, "invoice.updated", inv, { previous: changed(before, inv) });
    emitEvent(lk, "invoice.paid", inv);
    emitEvent(lk, "invoice.payment_succeeded", inv);
    lk.note({ sentence: `Marked invoice ${invNo(inv)}, ${who(st, inv.customer)}, ${money(inv.amount_due, inv.currency)} as paid outside Stripe`, title: `Mark invoice ${invNo(inv)} paid` });
    return inv;
  }
  const cust = customerOf(st, inv.customer);
  let pm: Rec | undefined;
  if (o.paymentMethod !== undefined && o.paymentMethod !== "") pm = resolvePaymentMethod(lk, o.paymentMethod);
  else pm = (inv.default_payment_method ? byId(st.paymentMethods, inv.default_payment_method) : undefined) ?? defaultPaymentMethod(st, cust) ?? o.provide?.();
  if (!pm) {
    lk.note({ sentence: `Invoice ${invNo(inv)} for ${who(st, inv.customer)} could not be paid: ${cust ? "the customer has no saved card" : "no card"}`, title: `Pay invoice ${invNo(inv)}`, attention: true, why: { text: `${who(st, inv.customer)} has no default card saved.`, linkLabel: "See saved data", to: "/services/stripe?tab=data" } });
    return fail(400, "invalid_request_error", "This customer has no attached payment source or default payment method. Please consider adding a default payment method. For more information, visit https://stripe.com/docs/billing/subscriptions/payment-methods-setting#payment-method-priority.");
  }
  const pi = ensureIntent(lk, inv);
  pi.amount = inv.amount_remaining;
  confirmIntent(lk, pi, { payment_method: pm.id }, { force: o.force });
  return inv;
}

/* ------------------------------------------------------------------ */
/* Routes                                                              */
/* ------------------------------------------------------------------ */

const label = (st: StripeState, inv: Rec) => `${invNo(inv)}, ${who(st, inv.customer)}, ${money(inv.amount_due, inv.currency)}`;

/** Prices and one-off amounts become an invoice item's amount, pricing and quantity. */
function priced(lk: Lk<StripeState>, p: Rec, cur: string | undefined): { amount: number; currency: string; pricing: Rec | null; quantity: number } {
  const st = lk.state;
  const quantity = int(p.quantity, "quantity") ?? 1;
  if (quantity < 0) bad("Invalid non-negative integer", "quantity", "parameter_invalid_integer");
  const priceRef = isObj(p.pricing) && p.pricing.price !== undefined ? str(p.pricing.price, "pricing[price]") : p.price !== undefined ? str(p.price, "price") : undefined;
  if (priceRef) {
    const price = byId(st.prices, priceRef) ?? noSuch("price", priceRef, "price");
    if (price.unit_amount === null) bad("This price has no unit amount. Pass `amount`, or use a price with a fixed amount.", "price");
    return { amount: price.unit_amount * quantity, currency: price.currency, pricing: { price_details: { price: price.id, product: price.product }, type: "price_details", unit_amount_decimal: String(price.unit_amount) }, quantity };
  }
  if (isObj(p.price_data)) {
    const d = p.price_data;
    const c = currency(need(d.currency, "price_data[currency]"), "price_data[currency]")!;
    const prod = d.product ? (byId(st.products, d.product) ?? noSuch("product", String(d.product), "price_data[product]")) : undefined;
    const unit = int(need(d.unit_amount, "price_data[unit_amount]"), "price_data[unit_amount]")!;
    return { amount: unit * quantity, currency: c, pricing: { price_details: { price: null, product: prod?.id ?? null }, type: "price_details", unit_amount_decimal: String(unit) }, quantity };
  }
  if (p.unit_amount !== undefined || p.unit_amount_decimal !== undefined) {
    const unit = p.unit_amount !== undefined ? int(p.unit_amount, "unit_amount")! : Math.round(Number(p.unit_amount_decimal));
    if (!Number.isFinite(unit)) bad(`Invalid number: ${String(p.unit_amount_decimal)}`, "unit_amount_decimal");
    return { amount: unit * quantity, currency: cur ?? "usd", pricing: { price_details: { price: null, product: null }, type: "price_details", unit_amount_decimal: String(unit) }, quantity };
  }
  const amount = int(p.amount, "amount");
  if (amount === undefined) return missing("amount");
  return { amount, currency: cur ?? "usd", pricing: null, quantity: 1 };
}

export function mountInvoiceRoutes(app: FakeApp) {
  const r = route(app);

  /* ----- invoices ----- */

  r.post("/v1/invoices", async (c, lk) => {
    const p = await params(c);
    const st = lk.state;
    const customer = findCustomer(st, need(p.customer, "customer"), "customer");
    const method = str(p.collection_method, "collection_method") ?? "charge_automatically";
    if (!["charge_automatically", "send_invoice"].includes(method)) bad("Invalid collection_method: must be one of charge_automatically or send_invoice", "collection_method");
    const days = int(p.days_until_due, "days_until_due");
    const due = int(p.due_date, "due_date");
    if (method === "send_invoice" && days === undefined && due === undefined) bad("When `collection_method` is `send_invoice`, you must specify either `days_until_due` or `due_date`.", "days_until_due", "parameter_missing");
    if (method === "charge_automatically" && (days !== undefined || due !== undefined)) bad("You can only set `days_until_due` or `due_date` when `collection_method` is `send_invoice`.", days !== undefined ? "days_until_due" : "due_date", "parameter_invalid_empty");
    const behavior = str(p.pending_invoice_items_behavior, "pending_invoice_items_behavior") ?? (versionBefore(lk, "2022-08-01") ? "include" : "exclude");
    if (!["include", "exclude"].includes(behavior)) bad("Invalid pending_invoice_items_behavior: must be one of include or exclude", "pending_invoice_items_behavior");
    const pending = behavior === "include" ? st.invoiceItems.filter((i) => i.customer === customer.id && !i.invoice) : [];
    const cur = currency(p.currency) ?? pending[0]?.currency ?? customer.currency ?? "usd";
    if (p.default_payment_method) {
      const pm = resolvePaymentMethod(lk, p.default_payment_method, "default_payment_method");
      if (pm.customer && pm.customer !== customer.id) bad(`The customer does not have a payment method with the ID ${pm.id}. The payment method must be attached to the customer.`, "default_payment_method", "resource_missing");
    }
    const inv = newInvoice(lk, {
      customer,
      currency: cur,
      collectionMethod: method,
      autoAdvance: bool(p.auto_advance) ?? false,
      daysUntilDue: days ?? null,
      dueDate: due ?? null,
      description: str(p.description, "description"),
      footer: str(p.footer, "footer"),
      metadata: meta(p.metadata),
      defaultPaymentMethod: p.default_payment_method ? String(p.default_payment_method) : null,
      statementDescriptor: str(p.statement_descriptor, "statement_descriptor"),
    });
    const custom = str(p.number, "number");
    if (custom) inv.number = custom;
    for (const i of pending.filter((x) => x.currency === cur)) i.invoice = inv.id;
    recalc(lk, inv);
    emitEvent(lk, "invoice.created", inv);
    lk.note({ sentence: `Made a draft invoice for ${money(inv.amount_due, inv.currency)}, ${who(st, customer.id)}`, title: "Make a draft invoice" });
    return Response.json(show(lk, inv, expandOf(p)));
  });

  r.get("/v1/invoices/search", async (c, lk) => {
    const p = await params(c);
    return Response.json(showList(lk, searchOf(lk.state.invoices, p, "/v1/invoices/search", (x) => x), expandOf(p)));
  });

  r.get("/v1/invoices/:id", async (c, lk) => {
    const inv = byId(lk.state.invoices, pid(c)) ?? noSuch("invoice", pid(c));
    const p = await params(c);
    lk.note({ sentence: inv.number ? `Read invoice ${label(lk.state, inv)} (${inv.status})` : `Read a draft invoice for ${who(lk.state, inv.customer)}, ${money(inv.amount_due, inv.currency)}`, title: inv.number ? `Read invoice ${invNo(inv)}` : "Read a draft invoice" });
    return Response.json(show(lk, inv, expandOf(p)));
  });

  r.post("/v1/invoices/:id", async (c, lk) => {
    const st = lk.state;
    const inv = byId(st.invoices, pid(c)) ?? noSuch("invoice", pid(c));
    const p = await params(c);
    if (inv.status === "void" || inv.status === "paid") {
      const lines = ["collection_method", "days_until_due", "due_date", "default_payment_method", "auto_advance"].some((k) => p[k] !== undefined);
      if (lines) fail(400, "invalid_request_error", `This invoice is ${inv.status} and can no longer be changed (only its description, footer and metadata can).`, { code: "invoice_not_editable" });
    }
    const before = structuredClone(inv);
    const method = p.collection_method !== undefined ? (str(p.collection_method, "collection_method") ?? inv.collection_method) : inv.collection_method;
    if (!["charge_automatically", "send_invoice"].includes(method)) bad("Invalid collection_method: must be one of charge_automatically or send_invoice", "collection_method");
    if (p.default_payment_method) resolvePaymentMethod(lk, p.default_payment_method, "default_payment_method");
    inv.collection_method = method;
    if (p.description !== undefined) inv.description = str(p.description, "description") ?? null;
    if (p.footer !== undefined) inv.footer = str(p.footer, "footer") ?? null;
    if (p.metadata !== undefined) inv.metadata = meta(p.metadata, inv.metadata) ?? inv.metadata;
    if (p.days_until_due !== undefined) {
      inv._days = int(p.days_until_due, "days_until_due") ?? null;
      if (isFinal(inv) && inv._days !== null) inv.due_date = inv.status_transitions.finalized_at + inv._days * DAY;
    }
    if (p.due_date !== undefined) inv.due_date = int(p.due_date, "due_date") ?? null;
    if (p.auto_advance !== undefined) inv.auto_advance = bool(p.auto_advance) ?? false;
    if (p.default_payment_method !== undefined) inv.default_payment_method = p.default_payment_method ? String(p.default_payment_method) : null;
    if (p.statement_descriptor !== undefined) inv.statement_descriptor = str(p.statement_descriptor, "statement_descriptor") ?? null;
    if (p.number !== undefined && inv.status === "draft") inv.number = str(p.number, "number") ?? null;
    emitEvent(lk, "invoice.updated", inv, { previous: changed(before, inv) });
    lk.note({ sentence: inv.number ? `Updated invoice ${label(st, inv)}` : `Updated a draft invoice for ${who(st, inv.customer)}`, title: inv.number ? `Update invoice ${invNo(inv)}` : "Update a draft invoice" });
    return Response.json(show(lk, inv, expandOf(p)));
  });

  r.delete("/v1/invoices/:id", async (c, lk) => {
    const st = lk.state;
    const inv = byId(st.invoices, pid(c)) ?? noSuch("invoice", pid(c));
    if (inv.status !== "draft") fail(400, "invalid_request_error", `You can only delete draft invoices. This invoice is ${inv.status}${inv.status === "open" || inv.status === "uncollectible" ? ", which you can void instead" : ""}.`, { code: "invoice_not_editable" });
    for (const i of st.invoiceItems) if (i.invoice === inv.id) i.invoice = null;
    st.invoices = st.invoices.filter((x) => x.id !== inv.id);
    st.deleted[inv.id] = "invoice";
    emitEvent(lk, "invoice.deleted", inv);
    lk.note({ sentence: `Deleted a draft invoice for ${who(st, inv.customer)}`, title: "Delete a draft invoice" });
    return Response.json({ id: inv.id, object: "invoice", deleted: true });
  });

  r.post("/v1/invoices/:id/finalize", async (c, lk) => {
    const st = lk.state;
    const inv = byId(st.invoices, pid(c)) ?? noSuch("invoice", pid(c));
    const p = await params(c);
    finalizeInvoice(lk, inv, { autoAdvance: bool(p.auto_advance) });
    lk.note({ sentence: `Finalized invoice ${label(st, inv)}`, title: `Finalize invoice ${invNo(inv)}` });
    return Response.json(show(lk, inv, expandOf(p)));
  });

  r.post("/v1/invoices/:id/pay", async (c, lk) => {
    const st = lk.state;
    const inv = byId(st.invoices, pid(c)) ?? noSuch("invoice", pid(c));
    const p = await params(c);
    payInvoice(lk, inv, { paymentMethod: p.payment_method ?? p.source, paidOutOfBand: bool(p.paid_out_of_band) });
    return Response.json(show(lk, inv, expandOf(p)));
  });

  r.post("/v1/invoices/:id/send", async (c, lk) => {
    const st = lk.state;
    const inv = byId(st.invoices, pid(c)) ?? noSuch("invoice", pid(c));
    const p = await params(c);
    if (inv.status === "draft") bad("You can only send finalized invoices. This invoice is a draft: finalize it first.", undefined, "invoice_not_editable");
    if (inv.status !== "open") bad(`You can only send open invoices. This invoice is ${inv.status}.`);
    emitEvent(lk, "invoice.sent", inv);
    lk.note({ sentence: `Sent invoice ${label(st, inv)} to ${inv.customer_email ?? "the customer"}`, title: `Send invoice ${invNo(inv)}` });
    return Response.json(show(lk, inv, expandOf(p)));
  });

  r.post("/v1/invoices/:id/void", async (c, lk) => {
    const st = lk.state;
    const inv = byId(st.invoices, pid(c)) ?? noSuch("invoice", pid(c));
    const p = await params(c);
    if (inv.status === "draft") bad("You can only void finalized invoices. Delete a draft invoice instead.", undefined, "invoice_not_editable");
    if (inv.status !== "open" && inv.status !== "uncollectible") bad(`You can only void open or uncollectible invoices. This invoice is ${inv.status}.`);
    const before = structuredClone(inv);
    inv.status = "void";
    inv.amount_remaining = 0;
    inv.next_payment_attempt = null;
    inv.status_transitions.voided_at = secs(lk.now());
    const pi = inv._pi ? byId(st.paymentIntents, inv._pi) : undefined;
    if (pi && pi.status !== "succeeded" && pi.status !== "canceled") {
      const bp = structuredClone(pi);
      pi.status = "canceled";
      pi.canceled_at = secs(lk.now());
      pi.cancellation_reason = "void_invoice";
      emitEvent(lk, "payment_intent.canceled", pi, { previous: changed(bp, pi) });
    }
    emitEvent(lk, "invoice.voided", inv);
    emitEvent(lk, "invoice.updated", inv, { previous: changed(before, inv) });
    lk.note({ sentence: `Voided invoice ${label(st, inv)}`, title: `Void invoice ${invNo(inv)}` });
    return Response.json(show(lk, inv, expandOf(p)));
  });

  r.post("/v1/invoices/:id/mark_uncollectible", async (c, lk) => {
    const st = lk.state;
    const inv = byId(st.invoices, pid(c)) ?? noSuch("invoice", pid(c));
    const p = await params(c);
    if (inv.status !== "open") bad(`You can only mark open invoices as uncollectible. This invoice is ${inv.status}.`);
    const before = structuredClone(inv);
    inv.status = "uncollectible";
    inv.next_payment_attempt = null;
    inv.status_transitions.marked_uncollectible_at = secs(lk.now());
    const cust = byId(st.customers, inv.customer);
    if (cust) cust.delinquent = false;
    emitEvent(lk, "invoice.marked_uncollectible", inv);
    emitEvent(lk, "invoice.updated", inv, { previous: changed(before, inv) });
    lk.note({ sentence: `Marked invoice ${label(st, inv)} as uncollectible`, title: `Write off invoice ${invNo(inv)}` });
    return Response.json(show(lk, inv, expandOf(p)));
  });

  r.get("/v1/invoices/:id/lines", async (c, lk) => {
    const inv = byId(lk.state.invoices, pid(c)) ?? noSuch("invoice", pid(c));
    const p = await params(c);
    const lines = (inv._allLines ?? []) as Rec[];
    // lines carry no `created`; keep their order by giving the list a fixed sequence
    const ordered = lines.map((l, i) => ({ ...l, created: 0, _seq: lines.length - i }));
    const list = listOf(ordered, p, { url: `/v1/invoices/${inv.id}/lines`, resource: "line item" }, (l) => {
      const { created: _c, _seq: _s, ...rest } = l;
      return rest;
    });
    return Response.json(showList(lk, list, expandOf(p)));
  });

  r.get("/v1/invoices", async (c, lk) => {
    const p = await params(c);
    let rows = lk.state.invoices;
    const customer = str(p.customer, "customer");
    const status = str(p.status, "status");
    const method = str(p.collection_method, "collection_method");
    const sub = str(p.subscription, "subscription");
    if (customer) rows = rows.filter((x) => x.customer === customer);
    if (status) rows = rows.filter((x) => x.status === status);
    if (method) rows = rows.filter((x) => x.collection_method === method);
    if (sub) rows = rows.filter((x) => x.parent?.subscription_details?.subscription === sub);
    return Response.json(showList(lk, listOf(rows, p, { url: "/v1/invoices", resource: "invoice" }), expandOf(p)));
  });

  r.get("/v1/invoice_payments/:id", async (c, lk) => {
    for (const inv of lk.state.invoices) {
      const hit = ((inv._payments ?? []) as Rec[]).find((x) => x.id === pid(c));
      if (hit) {
        const list = show(lk, inv, ["payments"]).payments as Rec;
        return Response.json(list.data.find((x: Rec) => x.id === hit.id));
      }
    }
    return noSuch("invoice_payment", pid(c));
  });

  r.get("/v1/invoice_payments", async (c, lk) => {
    const p = await params(c);
    const invId = str(p.invoice, "invoice");
    const out: Rec[] = [];
    for (const inv of lk.state.invoices) {
      if (invId && inv.id !== invId) continue;
      out.push(...((show(lk, inv, ["payments"]).payments as Rec).data as Rec[]));
    }
    const list = listOf(out, p, { url: "/v1/invoice_payments", resource: "invoice_payment" });
    return Response.json(list);
  });

  /* ----- invoice items ----- */

  r.post("/v1/invoiceitems", async (c, lk) => {
    const st = lk.state;
    const p = await params(c);
    const customer = findCustomer(st, need(p.customer, "customer"), "customer");
    const inv = p.invoice ? (byId(st.invoices, p.invoice) ?? noSuch("invoice", String(p.invoice), "invoice")) : undefined;
    if (inv) {
      if (inv.status !== "draft") fail(400, "invalid_request_error", "You cannot add invoice items to a finalized invoice. Add them to a draft invoice, or create the item without an invoice and it will go on the next one.", { code: "invoice_not_editable", param: "invoice" });
      if (inv.customer !== customer.id) bad("The invoice you provided belongs to a different customer than the invoice item.", "invoice");
    }
    const cur = currency(p.currency) ?? inv?.currency ?? customer.currency ?? undefined;
    const d = priced(lk, p, cur);
    if (inv && d.currency !== inv.currency) bad(`Currency mismatch: the invoice is in ${inv.currency} but the item is in ${d.currency}.`, "currency");
    const now = secs(lk.now());
    const period = isObj(p.period) ? { start: int(p.period.start, "period[start]") ?? now, end: int(p.period.end, "period[end]") ?? now } : { start: now, end: now };
    const item: Rec = stamp(st, {
      id: newId("ii"),
      object: "invoiceitem",
      amount: d.amount,
      currency: d.currency,
      customer: customer.id,
      customer_account: null,
      date: now,
      description: str(p.description, "description") ?? null,
      discountable: bool(p.discountable) ?? true,
      discounts: [],
      invoice: inv?.id ?? null,
      livemode: false,
      metadata: meta(p.metadata) ?? {},
      net_amount: d.amount,
      parent: null,
      period,
      pricing: d.pricing,
      proration: false,
      quantity: d.quantity,
      quantity_decimal: String(d.quantity),
      tax_rates: [],
      test_clock: null,
    });
    st.invoiceItems.push(item);
    if (inv) recalc(lk, inv);
    emitEvent(lk, "invoiceitem.created", item);
    lk.note({ sentence: `Added ${money(item.amount, item.currency)}${item.description ? ` (${item.description})` : ""} ${inv ? `to ${inv.number ? `invoice ${invNo(inv)}` : "a draft invoice"} for` : "to the next invoice for"} ${who(st, customer.id)}`, title: inv?.number ? `Add a line to invoice ${invNo(inv)}` : "Add an invoice line" });
    return Response.json(show(lk, item, expandOf(p)));
  });

  r.get("/v1/invoiceitems/:id", async (c, lk) => {
    const item = byId(lk.state.invoiceItems, pid(c)) ?? noSuch("invoiceitem", pid(c));
    const p = await params(c);
    return Response.json(show(lk, item, expandOf(p)));
  });

  r.post("/v1/invoiceitems/:id", async (c, lk) => {
    const st = lk.state;
    const item = byId(st.invoiceItems, pid(c)) ?? noSuch("invoiceitem", pid(c));
    const p = await params(c);
    const inv = item.invoice ? byId(st.invoices, item.invoice) : undefined;
    if (inv && inv.status !== "draft") fail(400, "invalid_request_error", "You cannot update an invoice item that is on a finalized invoice.", { code: "invoice_not_editable" });
    const before = structuredClone(item);
    if (p.amount !== undefined || p.quantity !== undefined || p.unit_amount !== undefined || p.unit_amount_decimal !== undefined || p.price !== undefined || p.pricing !== undefined) {
      const merged: Rec = { ...p };
      if (merged.amount === undefined && merged.unit_amount === undefined && merged.unit_amount_decimal === undefined && merged.price === undefined && merged.pricing === undefined) merged.unit_amount = Number(item.pricing?.unit_amount_decimal ?? item.amount / Math.max(1, item.quantity));
      const d = priced(lk, merged, item.currency);
      item.amount = d.amount;
      item.net_amount = d.amount;
      item.pricing = d.pricing ?? item.pricing;
      item.quantity = d.quantity;
      item.quantity_decimal = String(d.quantity);
    }
    if (p.description !== undefined) item.description = str(p.description, "description") ?? null;
    if (p.metadata !== undefined) item.metadata = meta(p.metadata, item.metadata) ?? item.metadata;
    if (p.discountable !== undefined) item.discountable = bool(p.discountable) ?? true;
    if (inv) recalc(lk, inv);
    emitEvent(lk, "invoiceitem.updated", item, { previous: changed(before, item) });
    lk.note({ sentence: `Changed a line (${money(item.amount, item.currency)}) for ${who(st, item.customer)}`, title: "Change an invoice line" });
    return Response.json(show(lk, item, expandOf(p)));
  });

  r.delete("/v1/invoiceitems/:id", async (c, lk) => {
    const st = lk.state;
    const item = byId(st.invoiceItems, pid(c)) ?? noSuch("invoiceitem", pid(c));
    const inv = item.invoice ? byId(st.invoices, item.invoice) : undefined;
    if (inv && inv.status !== "draft") fail(400, "invalid_request_error", "You cannot delete an invoice item that is on a finalized invoice.", { code: "invoice_not_editable" });
    st.invoiceItems = st.invoiceItems.filter((x) => x.id !== item.id);
    st.deleted[item.id] = "invoiceitem";
    if (inv) recalc(lk, inv);
    emitEvent(lk, "invoiceitem.deleted", item);
    lk.note({ sentence: `Removed a line (${money(item.amount, item.currency)}) for ${who(st, item.customer)}`, title: "Remove an invoice line" });
    return Response.json({ id: item.id, object: "invoiceitem", deleted: true });
  });

  r.get("/v1/invoiceitems", async (c, lk) => {
    const p = await params(c);
    let rows = lk.state.invoiceItems;
    const customer = str(p.customer, "customer");
    const invoice = str(p.invoice, "invoice");
    const pending = bool(p.pending);
    if (customer) rows = rows.filter((x) => x.customer === customer);
    if (invoice) rows = rows.filter((x) => x.invoice === invoice);
    if (pending !== undefined) rows = rows.filter((x) => (pending ? !x.invoice : !!x.invoice));
    return Response.json(showList(lk, listOf(rows, p, { url: "/v1/invoiceitems", resource: "invoiceitem" }), expandOf(p)));
  });
}
