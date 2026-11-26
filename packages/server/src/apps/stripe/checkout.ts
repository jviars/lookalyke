/**
 * Checkout Sessions: the "send the customer to a Stripe page to pay" flow. Creating a session returns a `url` to the
 * fake's own labelled page (hosted.ts); typing a test card there completes it, and the events a real Checkout sends
 * go out. Payment, setup and subscription modes work. Embedded Checkout and payment links do not.
 */
import type { FakeApp, Lk } from "../../define-app.js";
import { randomBase62 } from "../../ids.js";
import { cardFrom, insertPaymentMethod } from "./cards.js";
import { insertPrice, insertProduct } from "./catalog.js";
import { attachPaymentMethod, findCustomer, insertCustomer } from "./customers.js";
import { emitEvent } from "./hooks.js";
import { confirmSetupIntent } from "./methods.js";
import { confirmIntent, newIntent } from "./payments.js";
import { show, showList, who } from "./render.js";
import { route } from "./routes.js";
import type { Rec, StripeState } from "./state.js";
import { arr, bad, byId, clean, clientSecret, currency, expandOf, int, isObj, listOf, meta, money, need, newId, noSuch, params, pid, secs, stamp, str, StripeError } from "./util.js";
import { createSubscription } from "./subs.js";

const missing = (param: string): never => bad(`Missing required param: ${param}.`, param, "parameter_missing");

interface Line {
  id: string;
  price: Rec;
  quantity: number;
  description: string;
  amount_subtotal: number;
  amount_total: number;
  currency: string;
}

/** Items the request names, each a price that exists (or one made on the spot). */
function linesFrom(lk: Lk<StripeState>, v: unknown, mode: string): Line[] {
  const st = lk.state;
  const list = arr(v);
  if (!list.length) {
    if (mode === "setup") return [];
    return missing("line_items");
  }
  return list.map((raw, i) => {
    if (!isObj(raw)) return bad(`Invalid object: line_items[${i}]`, `line_items[${i}]`, "parameter_invalid_empty");
    const quantity = int(raw.quantity, `line_items[${i}][quantity]`) ?? 1;
    if (quantity < 1) bad("Invalid positive integer", `line_items[${i}][quantity]`, "parameter_invalid_integer");
    let price: Rec | undefined;
    if (raw.price !== undefined) {
      price = byId(st.prices, raw.price) ?? noSuch("price", String(raw.price), `line_items[${i}][price]`);
      if (!price.active) bad(`The price specified is inactive. This field only accepts active prices.`, `line_items[${i}][price]`);
    } else if (isObj(raw.price_data)) {
      const d = raw.price_data;
      const cur = currency(need(d.currency, `line_items[${i}][price_data][currency]`))!;
      let productId = str(d.product, "product") ?? undefined;
      if (productId && !byId(st.products, productId)) noSuch("product", productId, `line_items[${i}][price_data][product]`);
      if (!productId) {
        const pd = isObj(d.product_data) ? d.product_data : bad(`Missing required param: line_items[${i}][price_data][product_data].`, `line_items[${i}][price_data][product_data]`, "parameter_missing");
        productId = insertProduct(lk, { name: need(str(pd.name, "name"), `line_items[${i}][price_data][product_data][name]`) as string, active: true }).id;
      }
      const unit = int(need(d.unit_amount, `line_items[${i}][price_data][unit_amount]`), "unit_amount")!;
      const rec = isObj(d.recurring) ? { interval: String(need(d.recurring.interval, "interval")), interval_count: int(d.recurring.interval_count, "interval_count") ?? 1 } : null;
      price = insertPrice(lk, { product: productId as string, currency: cur, unitAmount: unit, recurring: rec });
    } else return missing(`line_items[${i}][price]`);
    if (mode === "payment" && price.recurring) bad("You specified `payment` mode but passed a recurring price. Either switch to `subscription` mode or use only one-time prices.", "line_items");
    if (mode === "subscription" && !price.recurring) bad("You specified `subscription` mode but passed a one-time price. Either switch to `payment` mode or use only recurring prices.", "line_items");
    const unit = price.unit_amount ?? 0;
    const name = byId(st.products, price.product)?.name ?? price.id;
    return { id: newId("li"), price: clean(price), quantity, description: name, amount_subtotal: unit * quantity, amount_total: unit * quantity, currency: price.currency };
  });
}

const itemOut = (l: Line): Rec => ({ id: l.id, object: "item", amount_discount: 0, amount_subtotal: l.amount_subtotal, amount_tax: 0, amount_total: l.amount_total, currency: l.currency, description: l.description, price: l.price, quantity: l.quantity });

/** A session nobody paid in time is expired the next time anyone looks. */
export function expireIfDue(lk: Lk<StripeState>, s: Rec): void {
  if (s.status === "open" && s.expires_at <= secs(lk.now())) {
    s.status = "expired";
    s.url = null;
    emitEvent(lk, "checkout.session.expired", s);
  }
}

/** The customer typed a card on the Checkout page. Returns where to send them, or what to tell them went wrong. */
export function completeCheckout(lk: Lk<StripeState>, s: Rec, input: { number?: unknown; email?: string; name?: string }): { redirect?: string; error?: string } {
  const st = lk.state;
  expireIfDue(lk, s);
  if (s.status !== "open") return { error: s.status === "complete" ? "This payment is already done." : "This checkout expired." };
  try {
    const year = new Date(lk.now()).getUTCFullYear() + 3;
    const card = cardFrom(lk, { number: String(input.number ?? "").trim() || "4242424242424242", exp_month: 12, exp_year: year });
    const email = input.email?.trim() || s.customer_email || null;
    let customer = s.customer ? byId(st.customers, s.customer) : undefined;
    let made = false;
    if (!customer && (s.mode !== "payment" || s.customer_creation === "always")) {
      customer = insertCustomer(lk, { email, name: input.name?.trim() || null });
      made = true;
    }
    const pm = insertPaymentMethod(lk, card, { billing: { address: { city: null, country: null, line1: null, line2: null, postal_code: null, state: null }, email, name: input.name?.trim() || null, phone: null, tax_id: null } });
    if (made) emitEvent(lk, "customer.created", customer!);
    const lines = (s._lines ?? []) as Line[];
    const amount = lines.reduce((a, l) => a + l.amount_total, 0);

    if (s.mode === "payment") {
      const pi = newIntent(lk, { amount, currency: s.currency, customer: customer?.id, description: null, metadata: s._piMetadata ?? {}, receiptEmail: email, automatic: false, types: ["card"], setupFutureUsage: s._setupFutureUsage ?? null });
      emitEvent(lk, "payment_intent.created", pi);
      confirmIntent(lk, pi, { payment_method: pm.id });
      s.payment_intent = pi.id;
      s.payment_status = "paid";
    } else if (s.mode === "setup") {
      const id = newId("seti");
      const si: Rec = stamp(st, { id, object: "setup_intent", allowed_payment_method_types: ["card"], application: null, automatic_payment_methods: null, cancellation_reason: null, client_secret: clientSecret(id), created: secs(lk.now()), customer: customer?.id ?? null, customer_account: null, description: null, excluded_payment_method_types: null, flow_directions: null, last_setup_error: null, latest_attempt: null, livemode: false, mandate: null, metadata: {}, next_action: null, on_behalf_of: null, payment_method: null, payment_method_configuration_details: null, payment_method_options: { card: { mandate_options: null, network: null, request_three_d_secure: "automatic" } }, payment_method_types: ["card"], single_use_mandate: null, status: "requires_payment_method", usage: "off_session" });
      st.setupIntents.push(si);
      emitEvent(lk, "setup_intent.created", si);
      confirmSetupIntent(lk, si, { payment_method: pm.id });
      s.setup_intent = si.id;
      s.payment_status = "no_payment_required";
    } else {
      attachPaymentMethod(lk, pm, customer!);
      const items = lines.map((l) => ({ price: byId(st.prices, l.price.id)!, quantity: l.quantity }));
      const sub = createSubscription(lk, { customer: customer!, items, defaultPaymentMethod: pm, metadata: s._subMetadata ?? {}, trialEnd: s._trialDays ? secs(lk.now()) + s._trialDays * 86400 : null, paymentBehavior: "error_if_incomplete" });
      s.subscription = sub.id;
      s.invoice = sub.latest_invoice;
      s.payment_status = sub.status === "trialing" ? "no_payment_required" : "paid";
    }
    s.status = "complete";
    s.url = null;
    if (customer) s.customer = customer.id;
    s.customer_details = { address: null, email, name: input.name?.trim() || null, phone: null, tax_exempt: "none", tax_ids: [] };
    emitEvent(lk, "checkout.session.completed", s);
    lk.note({ sentence: `${who(st, customer?.id)} paid ${s.mode === "setup" ? "(saved a card)" : money(amount, s.currency)} on the Checkout page`, title: "Complete Checkout", tag: "payments" });
    const redirect = typeof s.success_url === "string" ? s.success_url.replace("{CHECKOUT_SESSION_ID}", s.id) : undefined;
    return { redirect };
  } catch (e) {
    if (e instanceof StripeError) {
      lk.note({ sentence: `A card was refused on the Checkout page: ${e.body.message}`, title: "Complete Checkout", attention: true, tag: "payments" });
      return { error: e.body.message };
    }
    throw e;
  }
}

export function mountCheckoutRoutes(app: FakeApp) {
  const r = route(app);

  r.post("/v1/checkout/sessions", async (c, lk) => {
    const st = lk.state;
    const p = await params(c);
    const mode = need(str(p.mode, "mode"), "mode") as string;
    if (!["payment", "setup", "subscription"].includes(mode)) bad("Invalid mode: must be one of payment, setup, or subscription", "mode");
    const ui = str(p.ui_mode, "ui_mode") ?? "hosted_page";
    if (ui !== "hosted_page" && ui !== "hosted") bad(`This fake only has hosted Checkout (ui_mode=hosted_page). You passed ${ui}.`, "ui_mode");
    const success = str(p.success_url, "success_url");
    if (!success) missing("success_url");
    if (p.customer && p.customer_email) bad("You may only specify one of these parameters: customer, customer_email.", "customer", "parameters_exclusive");
    const customer = p.customer ? findCustomer(st, p.customer, "customer") : undefined;
    const lines = linesFrom(lk, p.line_items, mode);
    const cur = lines[0]?.currency ?? (customer?.currency as string | undefined) ?? "usd";
    if (lines.some((l) => l.currency !== cur)) bad("All line items must be in the same currency.", "line_items");
    const now = secs(lk.now());
    const expires = int(p.expires_at, "expires_at") ?? now + 86400;
    if (expires < now + 1800 || expires > now + 86400) bad("`expires_at` must be between 30 minutes and 24 hours from now.", "expires_at");
    const total = lines.reduce((a, l) => a + l.amount_total, 0);
    const id = `cs_test_${randomBase62(58)}`;
    const url = `${lk.appUrl}/c/pay/${lk.sandbox.id}/${id}`;
    const pid2 = isObj(p.payment_intent_data) ? p.payment_intent_data : {};
    const sd = isObj(p.subscription_data) ? p.subscription_data : {};
    const s: Rec = stamp(st, {
      id,
      object: "checkout.session",
      adaptive_pricing: null,
      after_expiration: null,
      allow_promotion_codes: null,
      amount_subtotal: total,
      amount_total: total,
      automatic_tax: { enabled: false, liability: null, provider: null, status: null },
      billing_address_collection: null,
      cancel_url: str(p.cancel_url, "cancel_url") ?? null,
      client_reference_id: str(p.client_reference_id, "client_reference_id") ?? null,
      client_secret: null,
      collected_information: null,
      consent: null,
      consent_collection: null,
      created: now,
      currency: mode === "setup" ? null : cur,
      currency_conversion: null,
      custom_fields: [],
      custom_text: { after_submit: null, shipping_address: null, submit: null, terms_of_service_acceptance: null },
      customer: customer?.id ?? null,
      customer_account: null,
      customer_creation: mode === "payment" ? (customer ? null : (str(p.customer_creation, "customer_creation") ?? "if_required")) : null,
      customer_details: null,
      customer_email: str(p.customer_email, "customer_email") ?? null,
      discounts: [],
      expires_at: expires,
      integration_identifier: null,
      invoice: null,
      invoice_creation: mode === "payment" ? { enabled: false, invoice_data: { account_tax_ids: null, custom_fields: null, description: null, footer: null, issuer: null, metadata: {}, rendering_options: null } } : null,
      livemode: false,
      locale: null,
      metadata: meta(p.metadata) ?? {},
      mode,
      origin_context: null,
      payment_intent: null,
      payment_link: null,
      payment_method_collection: mode === "subscription" ? "always" : mode === "setup" ? null : "if_required",
      payment_method_configuration_details: null,
      payment_method_options: { card: { request_three_d_secure: "automatic" } },
      payment_method_types: ["card"],
      payment_status: mode === "setup" ? "no_payment_required" : "unpaid",
      permissions: null,
      phone_number_collection: { enabled: false },
      recovered_from: null,
      redirect_on_completion: "always",
      saved_payment_method_options: null,
      setup_intent: null,
      shipping_address_collection: null,
      shipping_cost: null,
      shipping_options: [],
      status: "open",
      submit_type: null,
      subscription: null,
      success_url: success,
      tax_id_collection: { enabled: false, required: "never" },
      total_details: { amount_discount: 0, amount_shipping: 0, amount_tax: 0 },
      ui_mode: "hosted_page",
      url,
      wallet_options: null,
      _lines: lines,
      _piMetadata: meta(pid2.metadata) ?? {},
      _setupFutureUsage: str(pid2.setup_future_usage, "payment_intent_data[setup_future_usage]") ?? null,
      _subMetadata: meta(sd.metadata) ?? {},
      _trialDays: int(sd.trial_period_days, "subscription_data[trial_period_days]") ?? null,
    });
    st.checkoutSessions.push(s);
    lk.note({ sentence: `Started a Checkout page for ${mode === "setup" ? "saving a card" : money(total, cur)}${customer ? `, ${who(st, customer.id)}` : ""}`, title: "Start Checkout" });
    return Response.json(show(lk, s, expandOf(p)));
  });

  const withItems = (lk: Lk<StripeState>, s: Rec, paths: string[]) => {
    const out = show(lk, s, paths);
    if (paths.includes("line_items")) out.line_items = { object: "list", data: ((s._lines ?? []) as Line[]).map(itemOut), has_more: false, url: `/v1/checkout/sessions/${s.id}/line_items` };
    return out;
  };

  r.get("/v1/checkout/sessions/:id", async (c, lk) => {
    const s = byId(lk.state.checkoutSessions, pid(c)) ?? noSuch("checkout.session", pid(c));
    const p = await params(c);
    expireIfDue(lk, s);
    return Response.json(withItems(lk, s, expandOf(p)));
  });

  r.post("/v1/checkout/sessions/:id/expire", async (c, lk) => {
    const s = byId(lk.state.checkoutSessions, pid(c)) ?? noSuch("checkout.session", pid(c));
    const p = await params(c);
    if (s.status !== "open") bad(`Only Checkout Sessions with a status of \`open\` can be expired. This one is ${s.status}.`);
    s.status = "expired";
    s.url = null;
    emitEvent(lk, "checkout.session.expired", s);
    lk.note({ sentence: "Expired a Checkout page", title: "Expire Checkout" });
    return Response.json(withItems(lk, s, expandOf(p)));
  });

  r.get("/v1/checkout/sessions/:id/line_items", async (c, lk) => {
    const s = byId(lk.state.checkoutSessions, pid(c)) ?? noSuch("checkout.session", pid(c));
    const p = await params(c);
    const rows = ((s._lines ?? []) as Line[]).map((l, i, all) => ({ ...itemOut(l), _seq: all.length - i }));
    const list = listOf(rows, p, { url: `/v1/checkout/sessions/${s.id}/line_items`, resource: "line item" }, (x) => {
      const { _seq: _s, ...rest } = x;
      return rest;
    });
    return Response.json(showList(lk, list, expandOf(p)));
  });

  r.get("/v1/checkout/sessions", async (c, lk) => {
    const p = await params(c);
    let rows = lk.state.checkoutSessions;
    for (const s of rows) expireIfDue(lk, s);
    const customer = str(p.customer, "customer");
    const status = str(p.status, "status");
    const pi = str(p.payment_intent, "payment_intent");
    const sub = str(p.subscription, "subscription");
    const ref = str(p.client_reference_id, "client_reference_id");
    if (customer) rows = rows.filter((x) => x.customer === customer);
    if (status) rows = rows.filter((x) => x.status === status);
    if (pi) rows = rows.filter((x) => x.payment_intent === pi);
    if (sub) rows = rows.filter((x) => x.subscription === sub);
    if (ref) rows = rows.filter((x) => x.client_reference_id === ref);
    return Response.json(showList(lk, listOf(rows, p, { url: "/v1/checkout/sessions", resource: "checkout.session" }), expandOf(p)));
  });
}
