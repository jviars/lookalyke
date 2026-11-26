/**
 * Subscriptions: recurring prices for a customer. Creating one makes its first invoice and tries to pay it; a
 * declined card leaves it `incomplete`. Nothing renews by itself (there is no clock): the first period is all there is.
 */
import type { FakeApp, Lk } from "../../define-app.js";
import { resolvePaymentMethod } from "./cards.js";
import { defaultPaymentMethod, findCustomer } from "./customers.js";
import { changed, emitEvent } from "./hooks.js";
import { finalizeInvoice, newInvoice, payInvoice, recalc } from "./invoices.js";
import { links } from "./payments.js";
import { show, showList, who } from "./render.js";
import { route } from "./routes.js";
import type { Rec, StripeState } from "./state.js";
import { arr, bad, bool, byId, clean, currency, expandOf, fail, int, isObj, listOf, meta, money, need, newId, noSuch, params, pid, searchOf, secs, stamp, str, StripeError, versionBefore } from "./util.js";
import { insertPrice } from "./catalog.js";

/** Add a billing interval to a time (months and years by the calendar). */
export function addInterval(ts: number, interval: string, count: number): number {
  const d = new Date(ts * 1000);
  if (interval === "day") d.setUTCDate(d.getUTCDate() + count);
  else if (interval === "week") d.setUTCDate(d.getUTCDate() + 7 * count);
  else if (interval === "month") d.setUTCMonth(d.getUTCMonth() + count);
  else d.setUTCFullYear(d.getUTCFullYear() + count);
  return Math.floor(d.getTime() / 1000);
}

export interface SubItemInput {
  price: Rec;
  quantity: number;
}

export interface SubInit {
  customer: Rec;
  items: SubItemInput[];
  defaultPaymentMethod?: Rec | null;
  trialEnd?: number | null;
  metadata?: Record<string, string>;
  collectionMethod?: string;
  daysUntilDue?: number | null;
  cancelAtPeriodEnd?: boolean;
  paymentBehavior?: string;
  description?: string | null;
  billingMode?: string;
  /** Forwarded to the payment (a trigger can decide how it ends). */
  force?: "success";
  created?: number;
}

function itemFor(lk: Lk<StripeState>, subId: string, input: SubItemInput, start: number): Rec {
  const price = input.price;
  const end = addInterval(start, price.recurring.interval, price.recurring.interval_count);
  return {
    id: newId("si"),
    object: "subscription_item",
    billing_thresholds: null,
    created: secs(lk.now()),
    current_period_end: end,
    current_period_start: start,
    discounts: [],
    metadata: {},
    price: clean(price),
    quantity: input.quantity,
    subscription: subId,
    tax_rates: [],
  };
}

function lineFor(sub: Rec, item: Rec, productName: string, trial: boolean): Rec {
  const price = item.price;
  const amount = trial ? 0 : (price.unit_amount ?? 0) * item.quantity;
  const every = price.recurring.interval_count > 1 ? `${price.recurring.interval_count} ${price.recurring.interval}s` : price.recurring.interval;
  return {
    id: newId("il"),
    object: "line_item",
    amount,
    currency: price.currency,
    description: trial ? `Trial period for ${productName}` : `${item.quantity} × ${productName} (at ${money(price.unit_amount ?? 0, price.currency)} / ${every})`,
    discount_amounts: [],
    discountable: true,
    discounts: [],
    invoice: "",
    livemode: false,
    metadata: {},
    parent: { invoice_item_details: null, subscription_item_details: { invoice_item: null, proration: false, proration_details: { credited_items: null }, subscription: sub.id, subscription_item: item.id }, type: "subscription_item_details" },
    period: { start: item.current_period_start, end: item.current_period_end },
    pretax_credit_amounts: [],
    pricing: { price_details: { price: price.id, product: price.product }, type: "price_details", unit_amount_decimal: String(price.unit_amount ?? 0) },
    quantity: item.quantity,
    subscription: sub.id,
    subtotal: amount,
    taxes: [],
  };
}

/**
 * Start a subscription: its first invoice is made, finalized and (for a card customer) paid. A refused card leaves the
 * subscription `incomplete` and its invoice open. With `error_if_incomplete` nothing is kept and the decline is thrown.
 */
export function createSubscription(lk: Lk<StripeState>, o: SubInit): Rec {
  const st = lk.state;
  const now = o.created ?? secs(lk.now());
  const cur = o.items[0]!.price.currency;
  for (const i of o.items) if (i.price.currency !== cur) bad(`You cannot combine currencies on a single subscription. This subscription has had a price in ${cur} and you are trying to add a price in ${i.price.currency}.`, "items");
  const method = o.collectionMethod ?? "charge_automatically";
  const behavior = o.paymentBehavior ?? "allow_incomplete";
  const id = newId("sub");
  const trialing = !!o.trialEnd && o.trialEnd > now;
  const sub: Rec = stamp(st, {
    id,
    object: "subscription",
    application: null,
    application_fee_percent: null,
    automatic_tax: { disabled_reason: null, enabled: false, liability: null },
    billing_cycle_anchor: trialing ? o.trialEnd! : now,
    billing_cycle_anchor_config: null,
    // API versions from 2025-09-30.clover default to flexible billing; older ones to classic.
    billing_mode: (o.billingMode ?? (versionBefore(lk, "2025-09-30") ? "classic" : "flexible")) === "flexible" ? { flexible: { proration_discounts: "included" }, type: "flexible", updated_at: now } : { type: "classic" },
    billing_schedules: [],
    billing_thresholds: null,
    cancel_at: null,
    cancel_at_period_end: !!o.cancelAtPeriodEnd,
    canceled_at: null,
    cancellation_details: { comment: null, feedback: null, reason: null },
    collection_method: method,
    created: now,
    currency: cur,
    customer: o.customer.id,
    customer_account: null,
    days_until_due: method === "send_invoice" ? (o.daysUntilDue ?? 30) : null,
    default_payment_method: o.defaultPaymentMethod?.id ?? null,
    default_source: null,
    default_tax_rates: [],
    description: o.description ?? null,
    discounts: [],
    ended_at: null,
    invoice_settings: { account_tax_ids: null, issuer: { type: "self" } },
    items: { object: "list", data: [], has_more: false, total_count: 0, url: `/v1/subscription_items?subscription=${id}` },
    latest_invoice: null,
    livemode: false,
    metadata: o.metadata ?? {},
    next_pending_invoice_item_invoice: null,
    on_behalf_of: null,
    pause_collection: null,
    payment_settings: { payment_method_options: null, payment_method_types: null, save_default_payment_method: "off" },
    pending_invoice_item_interval: null,
    pending_setup_intent: null,
    pending_update: null,
    schedule: null,
    start_date: now,
    status: "incomplete",
    test_clock: null,
    transfer_data: null,
    trial_end: trialing ? o.trialEnd! : null,
    trial_settings: { end_behavior: { missing_payment_method: "create_invoice" } },
    trial_start: trialing ? now : null,
  });
  const items = o.items.map((i) => itemFor(lk, id, i, trialing ? o.trialEnd! : now));
  if (trialing) for (const it of items) {
    it.current_period_start = now;
    it.current_period_end = o.trialEnd!;
  }
  sub.items.data = items;
  sub.items.total_count = items.length;
  st.subscriptions.push(sub);

  const lines = items.map((it) => lineFor(sub, it, byId(st.products, it.price.product)?.name ?? "Subscription", trialing));
  const inv = newInvoice(lk, {
    customer: o.customer,
    currency: cur,
    collectionMethod: method,
    autoAdvance: false,
    daysUntilDue: method === "send_invoice" ? (o.daysUntilDue ?? 30) : null,
    billingReason: "subscription_create",
    subscription: id,
    subLines: lines,
    defaultPaymentMethod: o.defaultPaymentMethod?.id ?? null,
    description: o.description,
  });
  recalc(lk, inv);
  inv.period_start = now;
  sub.latest_invoice = inv.id;

  const rollback = () => {
    st.subscriptions = st.subscriptions.filter((x) => x.id !== id);
    st.invoices = st.invoices.filter((x) => x.id !== inv.id);
  };
  emitEvent(lk, "invoice.created", inv);
  finalizeInvoice(lk, inv);
  const payable = inv.status === "open" && method === "charge_automatically" && behavior !== "default_incomplete";
  if (trialing || inv.status === "paid") sub.status = trialing ? "trialing" : "active";
  else if (method === "send_invoice") sub.status = "active";
  else if (payable) {
    const pm = o.defaultPaymentMethod ?? defaultPaymentMethod(st, o.customer);
    if (!pm) {
      if (behavior === "error_if_incomplete") {
        rollback();
        fail(400, "invalid_request_error", "This customer has no attached payment source or default payment method. Please consider adding a default payment method. For more information, visit https://stripe.com/docs/billing/subscriptions/payment-methods-setting#payment-method-priority.");
      }
    } else {
      try {
        payInvoice(lk, inv, { paymentMethod: pm.id, force: o.force });
        sub.status = "active";
      } catch (e) {
        if (!(e instanceof StripeError) || e.status !== 402) throw e;
        if (behavior === "error_if_incomplete") {
          rollback();
          throw e;
        }
      }
    }
  }
  emitEvent(lk, "customer.subscription.created", sub);
  return sub;
}

/** An incomplete subscription whose first invoice got paid (a customer confirmed its payment) becomes active. */
links.onInvoicePaid = (lk, inv) => {
  const subId = inv.parent?.subscription_details?.subscription;
  const sub = subId ? byId(lk.state.subscriptions, subId) : undefined;
  if (sub && sub.status === "incomplete") {
    const before = structuredClone(sub);
    sub.status = "active";
    emitEvent(lk, "customer.subscription.updated", sub, { previous: changed(before, sub) });
  }
};

/** `items[0][price]=price_x&items[0][quantity]=2`, or `price_data` for a price made on the spot. */
export function subscriptionItems(lk: Lk<StripeState>, v: unknown, param = "items"): SubItemInput[] {
  const st = lk.state;
  const list = arr(v);
  if (!list.length) return missing(param);
  return list.map((raw, i) => {
    if (!isObj(raw)) return bad(`Invalid object: ${param}[${i}]`, `${param}[${i}]`, "parameter_invalid_empty");
    const quantity = int(raw.quantity, `${param}[${i}][quantity]`) ?? 1;
    if (quantity < 1) bad("Invalid positive integer", `${param}[${i}][quantity]`, "parameter_invalid_integer");
    let price: Rec | undefined;
    if (raw.price !== undefined) price = byId(st.prices, raw.price) ?? noSuch("price", String(raw.price), `${param}[${i}][price]`);
    else if (isObj(raw.price_data)) {
      const d = raw.price_data;
      const prod = byId(st.products, need(d.product, `${param}[${i}][price_data][product]`)) ?? noSuch("product", String(d.product), `${param}[${i}][price_data][product]`);
      const rec = isObj(d.recurring) ? d.recurring : bad("Missing required param: price_data[recurring].", `${param}[${i}][price_data][recurring]`, "parameter_missing");
      price = insertPrice(lk, { product: prod.id, currency: currency(need(d.currency, "price_data[currency]"))!, unitAmount: int(need(d.unit_amount, "price_data[unit_amount]"), "price_data[unit_amount]")!, recurring: { interval: String(rec.interval), interval_count: int(rec.interval_count, "interval_count") ?? 1 } });
    } else return missing(`${param}[${i}][price]`);
    if (!price.recurring) bad(`The price specified is a one-time price: ${price.id}. Subscriptions need a recurring price.`, `${param}[${i}][price]`);
    return { price, quantity };
  });
}

const missing = (param: string): never => bad(`Missing required param: ${param}.`, param, "parameter_missing");

export function mountSubscriptionRoutes(app: FakeApp) {
  const r = route(app);

  r.post("/v1/subscriptions", async (c, lk) => {
    const st = lk.state;
    const p = await params(c);
    const customer = findCustomer(st, need(p.customer, "customer"), "customer");
    const items = subscriptionItems(lk, p.items);
    const behavior = str(p.payment_behavior, "payment_behavior") ?? "allow_incomplete";
    if (!["allow_incomplete", "default_incomplete", "error_if_incomplete", "pending_if_incomplete"].includes(behavior)) bad("Invalid payment_behavior: must be one of allow_incomplete, default_incomplete, error_if_incomplete, or pending_if_incomplete", "payment_behavior");
    const method = str(p.collection_method, "collection_method") ?? "charge_automatically";
    if (!["charge_automatically", "send_invoice"].includes(method)) bad("Invalid collection_method: must be one of charge_automatically or send_invoice", "collection_method");
    const days = int(p.days_until_due, "days_until_due");
    if (method === "send_invoice" && days === undefined) bad("When `collection_method` is `send_invoice`, you must specify `days_until_due`.", "days_until_due", "parameter_missing");
    const now = secs(lk.now());
    const trialDays = int(p.trial_period_days, "trial_period_days");
    const trialEndRaw = p.trial_end === "now" ? now : int(p.trial_end, "trial_end");
    const trialEnd = trialEndRaw ?? (trialDays ? now + trialDays * 86400 : (items[0]!.price.recurring.trial_period_days ? now + items[0]!.price.recurring.trial_period_days * 86400 : null));
    let dpm: Rec | undefined;
    if (p.default_payment_method) {
      dpm = resolvePaymentMethod(lk, p.default_payment_method, "default_payment_method");
      if (dpm.customer && dpm.customer !== customer.id) bad(`The customer does not have a payment method with the ID ${dpm.id}. The payment method must be attached to the customer.`, "default_payment_method", "resource_missing");
    }
    const mode = isObj(p.billing_mode) ? str(need(p.billing_mode.type, "billing_mode[type]"), "billing_mode[type]")! : undefined;
    if (mode && mode !== "classic" && mode !== "flexible") bad("Invalid billing_mode[type]: must be one of classic or flexible", "billing_mode[type]");
    const sub = createSubscription(lk, { customer, items, defaultPaymentMethod: dpm, trialEnd, metadata: meta(p.metadata), collectionMethod: method, daysUntilDue: days, cancelAtPeriodEnd: bool(p.cancel_at_period_end), paymentBehavior: behavior, description: str(p.description, "description"), billingMode: mode });
    const first = items[0]!;
    const name = byId(st.products, first.price.product)?.name ?? "a plan";
    lk.note({
      sentence: sub.status === "incomplete" ? `Started a subscription to ${name} for ${who(st, customer.id)}, but its first payment didn't go through (incomplete)` : `Started a subscription to ${name} for ${who(st, customer.id)} (${sub.status})`,
      title: `Subscribe ${who(st, customer.id)}`,
      attention: sub.status === "incomplete" || undefined,
    });
    return Response.json(show(lk, sub, expandOf(p)));
  });

  r.get("/v1/subscriptions/search", async (c, lk) => {
    const p = await params(c);
    return Response.json(showList(lk, searchOf(lk.state.subscriptions, p, "/v1/subscriptions/search", (x) => x), expandOf(p)));
  });

  r.get("/v1/subscriptions/:id", async (c, lk) => {
    const sub = byId(lk.state.subscriptions, pid(c)) ?? noSuch("subscription", pid(c));
    const p = await params(c);
    return Response.json(show(lk, sub, expandOf(p)));
  });

  r.post("/v1/subscriptions/:id", async (c, lk) => {
    const st = lk.state;
    const sub = byId(st.subscriptions, pid(c)) ?? noSuch("subscription", pid(c));
    const p = await params(c);
    if (sub.status === "canceled") bad("A canceled subscription can only update its cancellation_details and metadata.", undefined);
    const before = structuredClone(sub);
    if (p.default_payment_method !== undefined) {
      if (p.default_payment_method === "" || p.default_payment_method === null) sub.default_payment_method = null;
      else {
        const pm = resolvePaymentMethod(lk, p.default_payment_method, "default_payment_method");
        if (pm.customer !== sub.customer) bad(`The customer does not have a payment method with the ID ${pm.id}. The payment method must be attached to the customer.`, "default_payment_method", "resource_missing");
        sub.default_payment_method = pm.id;
      }
    }
    if (p.metadata !== undefined) sub.metadata = meta(p.metadata, sub.metadata) ?? sub.metadata;
    if (p.description !== undefined) sub.description = str(p.description, "description") ?? null;
    if (p.cancel_at_period_end !== undefined) {
      sub.cancel_at_period_end = bool(p.cancel_at_period_end) ?? false;
      sub.cancel_at = sub.cancel_at_period_end ? (sub.items.data[0]?.current_period_end ?? null) : null;
      sub.canceled_at = sub.cancel_at_period_end ? secs(lk.now()) : null;
      sub.cancellation_details = { comment: null, feedback: null, reason: sub.cancel_at_period_end ? "cancellation_requested" : null };
    }
    if (p.items !== undefined) {
      const list = arr(p.items);
      const data = [...sub.items.data] as Rec[];
      for (const [i, raw] of list.entries()) {
        if (!isObj(raw)) continue;
        const existing = raw.id ? data.find((d) => d.id === raw.id) : undefined;
        if (raw.id && !existing) noSuch("subscription_item", String(raw.id), `items[${i}][id]`);
        if (existing && bool(raw.deleted)) {
          data.splice(data.indexOf(existing), 1);
          continue;
        }
        if (existing) {
          if (raw.quantity !== undefined) existing.quantity = int(raw.quantity, `items[${i}][quantity]`) ?? existing.quantity;
          if (raw.price !== undefined) {
            const price = byId(st.prices, raw.price) ?? noSuch("price", String(raw.price), `items[${i}][price]`);
            if (!price.recurring) bad(`The price specified is a one-time price: ${price.id}. Subscriptions need a recurring price.`, `items[${i}][price]`);
            existing.price = clean(price);
          }
        } else {
          const [added] = subscriptionItems(lk, [raw]);
          data.push(itemFor(lk, sub.id, added!, data[0]?.current_period_start ?? sub.start_date));
        }
      }
      if (!data.length) bad("You must have at least one item on a subscription.", "items", "parameter_invalid_empty");
      sub.items.data = data;
      sub.items.total_count = data.length;
    }
    emitEvent(lk, "customer.subscription.updated", sub, { previous: changed(before, sub) });
    lk.note({ sentence: `Changed ${who(st, sub.customer)}'s subscription`, title: "Change a subscription" });
    return Response.json(show(lk, sub, expandOf(p)));
  });

  r.delete("/v1/subscriptions/:id", async (c, lk) => {
    const st = lk.state;
    const sub = byId(st.subscriptions, pid(c)) ?? noSuch("subscription", pid(c));
    if (sub.status === "canceled") return noSuch("subscription", sub.id);
    const p = await params(c);
    const now = secs(lk.now());
    sub.status = "canceled";
    sub.canceled_at = now;
    sub.ended_at = now;
    sub.cancel_at_period_end = false;
    sub.cancellation_details = { comment: str(p.cancellation_details?.comment, "cancellation_details[comment]") ?? null, feedback: str(p.cancellation_details?.feedback, "cancellation_details[feedback]") ?? null, reason: "cancellation_requested" };
    emitEvent(lk, "customer.subscription.deleted", sub);
    lk.note({ sentence: `Canceled ${who(st, sub.customer)}'s subscription`, title: "Cancel a subscription" });
    return Response.json(show(lk, sub, expandOf(p)));
  });

  r.get("/v1/subscriptions", async (c, lk) => {
    const p = await params(c);
    let rows = lk.state.subscriptions;
    const customer = str(p.customer, "customer");
    const status = str(p.status, "status");
    const price = str(p.price, "price");
    if (customer) rows = rows.filter((x) => x.customer === customer);
    // Stripe leaves canceled subscriptions out unless they are asked for.
    if (!status) rows = rows.filter((x) => x.status !== "canceled");
    else if (status !== "all") rows = rows.filter((x) => x.status === status);
    if (price) rows = rows.filter((x) => (x.items.data as Rec[]).some((i) => i.price.id === price));
    return Response.json(showList(lk, listOf(rows, p, { url: "/v1/subscriptions", resource: "subscription" }), expandOf(p)));
  });

  r.get("/v1/subscription_items/:id", async (c, lk) => {
    for (const sub of lk.state.subscriptions) {
      const hit = (sub.items.data as Rec[]).find((i) => i.id === pid(c));
      if (hit) return Response.json(hit);
    }
    return noSuch("subscription_item", pid(c));
  });

  r.get("/v1/subscription_items", async (c, lk) => {
    const p = await params(c);
    const subId = need(str(p.subscription, "subscription"), "subscription") as string;
    const sub = byId(lk.state.subscriptions, subId) ?? noSuch("subscription", subId, "subscription");
    const rows = (sub.items.data as Rec[]).map((i, n) => ({ ...i, _seq: sub.items.data.length - n }));
    return Response.json(listOf(rows, p, { url: "/v1/subscription_items", resource: "subscription_item" }, (i) => clean(i)));
  });
}
