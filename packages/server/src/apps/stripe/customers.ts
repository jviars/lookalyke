/**
 * Customers: create, read, update, delete, list, search. And the saved-card bookkeeping that hangs off a customer
 * (attaching a payment method, the default one invoices use).
 */
import type { FakeApp, Lk } from "../../define-app.js";
import { randomBase62 } from "../../ids.js";
import { attachError, cardFromToken, insertPaymentMethod, resolvePaymentMethod } from "./cards.js";
import { emitEvent, changed } from "./hooks.js";
import { show, showList } from "./render.js";
import { route } from "./routes.js";
import type { Rec, StripeState } from "./state.js";
import { arr, bad, bool, byId, currency, expandOf, fail, int, isObj, listOf, meta, missing, need, newId, noSuch, params, pid, searchOf, secs, stamp, str } from "./util.js";

export function findCustomer(st: StripeState, id: unknown, param?: string): Rec {
  const s = typeof id === "string" ? id : "";
  const c = byId(st.customers, s);
  if (c) return c;
  if (st.deleted[s] === "customer") return fail(param ? 400 : 404, "invalid_request_error", `No such customer: '${s}'. This customer has been deleted.`, { code: "resource_missing", param });
  return noSuch("customer", s, param);
}

function address(v: unknown, param: string): Rec | null | undefined {
  if (v === undefined) return undefined;
  if (v === "" || v === null) return null;
  if (!isObj(v)) return bad(`Invalid object: ${param}`, param, "parameter_invalid_empty");
  const pick = (k: string) => str(v[k], `${param}[${k}]`) ?? null;
  return { city: pick("city"), country: pick("country"), line1: pick("line1"), line2: pick("line2"), postal_code: pick("postal_code"), state: pick("state") };
}

function shipping(v: unknown): Rec | null | undefined {
  if (v === undefined) return undefined;
  if (v === "" || v === null) return null;
  if (!isObj(v)) return bad("Invalid object: shipping", "shipping", "parameter_invalid_empty");
  return { address: address(v.address, "shipping[address]") ?? { city: null, country: null, line1: null, line2: null, postal_code: null, state: null }, name: str(v.name, "shipping[name]") ?? null, phone: str(v.phone, "shipping[phone]") ?? null };
}

/** `business_name` and `individual_name` are left out of a customer until they are set ("" takes them off again). */
function optionalNames(cust: Rec, p: Rec): void {
  for (const k of ["business_name", "individual_name"]) {
    if (p[k] === undefined) continue;
    const v = str(p[k], k);
    if (v && v.length > 150) bad(`Invalid ${k}: must be at most 150 characters`, k);
    if (v) cust[k] = v;
    else delete cust[k];
  }
}

/** Put a payment method on a customer. A card Stripe would not accept for saving is refused here, as Stripe refuses it. */
export function attachPaymentMethod(lk: Lk<StripeState>, pm: Rec, customer: Rec, param = "payment_method"): void {
  if (pm.customer === customer.id) return;
  if (pm.customer) bad("The payment method you provided has already been attached to a customer.", param);
  const refused = attachError(pm);
  if (refused) fail(refused.status, "card_error", refused.body.message, { code: refused.body.code, decline_code: refused.body.decline_code, param: refused.body.param, extra: { payment_method: show(lk, pm) } });
  pm.customer = customer.id;
  emitEvent(lk, "payment_method.attached", pm);
}

/** The card an invoice charges when it is not told which: the customer's default payment method, or default source. */
export function defaultPaymentMethod(st: StripeState, customer: Rec | undefined): Rec | undefined {
  if (!customer) return undefined;
  const id = customer.invoice_settings?.default_payment_method;
  if (id) return byId(st.paymentMethods, id);
  if (customer.default_source) return st.paymentMethods.find((p) => p._cardId === customer.default_source && p.customer === customer.id);
  return undefined;
}

/** The customer's own cards, newest first. */
export const cardsOf = (st: StripeState, customerId: string) => st.paymentMethods.filter((p) => p.customer === customerId);

export function insertCustomer(lk: Lk<StripeState>, o: Partial<Rec> & { created?: number }): Rec {
  const st = lk.state;
  const cust: Rec = stamp(st, {
    id: newId("cus"),
    object: "customer",
    address: null,
    balance: 0,
    cash_balance: null,
    created: o.created ?? secs(lk.now()),
    currency: null,
    customer_account: null,
    default_source: null,
    delinquent: false,
    description: null,
    discount: null,
    email: null,
    invoice_credit_balance: {},
    invoice_prefix: newId("cus").slice(4, 12).toUpperCase().replace(/[^A-Z0-9]/g, "X"),
    invoice_settings: { custom_fields: null, default_payment_method: null, footer: null, rendering_options: null },
    livemode: false,
    metadata: {},
    name: null,
    next_invoice_sequence: 1,
    phone: null,
    preferred_locales: [],
    shipping: null,
    tax_exempt: "none",
    test_clock: null,
  });
  Object.assign(cust, o);
  st.customers.push(cust);
  return cust;
}

export function mountCustomerRoutes(app: FakeApp) {
  const r = route(app);

  r.post("/v1/customers", async (c, lk) => {
    const p = await params(c);
    const st = lk.state;
    const settings = isObj(p.invoice_settings) ? p.invoice_settings : {};
    const cur = currency(p.currency);
    // Validate everything that can be refused before anything is saved.
    const email = str(p.email, "email");
    if (typeof email === "string" && !/^[^\s@]+@[^\s@]+$/.test(email)) bad(`Invalid email address: ${email}`, "email", "email_invalid");
    const pmRef = p.payment_method !== undefined ? resolvePaymentMethod(lk, p.payment_method) : undefined;
    const defaultPm = settings.default_payment_method ? resolvePaymentMethod(lk, settings.default_payment_method, "invoice_settings[default_payment_method]") : undefined;
    const names: Rec = {};
    optionalNames(names, p);
    const cust = insertCustomer(lk, {
      ...names,
      address: address(p.address, "address") ?? null,
      balance: int(p.balance, "balance") ?? 0,
      currency: cur ?? null,
      description: str(p.description, "description") ?? null,
      email: email ?? null,
      metadata: meta(p.metadata) ?? {},
      name: str(p.name, "name") ?? null,
      phone: str(p.phone, "phone") ?? null,
      preferred_locales: Array.isArray(p.preferred_locales) ? p.preferred_locales.map(String) : [],
      shipping: shipping(p.shipping) ?? null,
      tax_exempt: str(p.tax_exempt, "tax_exempt") || "none",
    });
    if (settings.footer !== undefined) cust.invoice_settings.footer = str(settings.footer, "invoice_settings[footer]") ?? null;
    if (typeof p.invoice_prefix === "string" && p.invoice_prefix) cust.invoice_prefix = p.invoice_prefix;
    try {
      if (pmRef) attachPaymentMethod(lk, pmRef, cust);
      if (defaultPm) {
        attachPaymentMethod(lk, defaultPm, cust, "invoice_settings[default_payment_method]");
        cust.invoice_settings.default_payment_method = defaultPm.id;
      }
      if (typeof p.source === "string" && p.source) {
        const pm = insertPaymentMethod(lk, cardFromToken(lk, p.source), { customer: cust.id, legacy: true });
        cust.default_source = pm._cardId;
      }
    } catch (e) {
      st.customers = st.customers.filter((x) => x.id !== cust.id);
      throw e;
    }
    emitEvent(lk, "customer.created", cust);
    lk.note({ sentence: `Added customer ${cust.name || cust.email || cust.id}`, title: `Add ${cust.name || cust.email || "a customer"}` });
    return Response.json(show(lk, cust, expandOf(p)));
  });

  r.get("/v1/customers/search", async (c, lk) => {
    const p = await params(c);
    const res = searchOf(lk.state.customers, p, "/v1/customers/search", (x) => x);
    return Response.json(showList(lk, res, expandOf(p)));
  });

  r.get("/v1/customers/:id", async (c, lk) => {
    const id = pid(c);
    const st = lk.state;
    if (!byId(st.customers, id) && st.deleted[id] === "customer") return Response.json({ id, object: "customer", deleted: true });
    const cust = findCustomer(st, id);
    const p = await params(c);
    lk.note({ sentence: `Looked up ${cust.name || cust.email || cust.id}`, title: `Look up ${cust.name || cust.email || "a customer"}` });
    return Response.json(show(lk, cust, expandOf(p)));
  });

  r.post("/v1/customers/:id", async (c, lk) => {
    const cust = findCustomer(lk.state, pid(c));
    const p = await params(c);
    const before = structuredClone(cust);
    // Check first, change after.
    const cur = currency(p.currency);
    const email = str(p.email, "email");
    if (typeof email === "string" && !/^[^\s@]+@[^\s@]+$/.test(email)) bad(`Invalid email address: ${email}`, "email", "email_invalid");
    const settings = isObj(p.invoice_settings) ? p.invoice_settings : undefined;
    let newDefault: Rec | null | undefined;
    if (settings && settings.default_payment_method !== undefined) {
      if (settings.default_payment_method === "" || settings.default_payment_method === null) newDefault = null;
      else {
        const pm = resolvePaymentMethod(lk, settings.default_payment_method, "invoice_settings[default_payment_method]");
        if (pm.customer !== cust.id) bad(`The customer does not have a payment method with the ID ${pm.id}. The payment method must be attached to the customer.`, "invoice_settings[default_payment_method]", "resource_missing");
        newDefault = pm;
      }
    }
    if (p.default_source !== undefined && p.default_source !== "" && !lk.state.paymentMethods.some((x) => x._cardId === p.default_source && x.customer === cust.id)) noSuch("source", String(p.default_source), "default_source");
    const addr = address(p.address, "address");
    const ship = shipping(p.shipping);
    optionalNames({}, p);
    const tokenCard = typeof p.source === "string" && p.source ? cardFromToken(lk, p.source) : undefined;
    optionalNames(cust, p);
    if (addr !== undefined) cust.address = addr;
    if (ship !== undefined) cust.shipping = ship;
    if (email !== undefined) cust.email = email;
    if (p.name !== undefined) cust.name = str(p.name, "name") ?? null;
    if (p.phone !== undefined) cust.phone = str(p.phone, "phone") ?? null;
    if (p.description !== undefined) cust.description = str(p.description, "description") ?? null;
    if (cur) cust.currency = cur;
    if (p.balance !== undefined) cust.balance = int(p.balance, "balance") ?? 0;
    if (p.metadata !== undefined) cust.metadata = meta(p.metadata, cust.metadata) ?? cust.metadata;
    if (p.tax_exempt !== undefined) cust.tax_exempt = str(p.tax_exempt, "tax_exempt") || "none";
    if (settings) {
      if (newDefault !== undefined) cust.invoice_settings.default_payment_method = newDefault?.id ?? null;
      if (settings.footer !== undefined) cust.invoice_settings.footer = str(settings.footer, "invoice_settings[footer]") ?? null;
    }
    if (p.default_source !== undefined) cust.default_source = str(p.default_source, "default_source") ?? null;
    if (tokenCard) {
      const pm = insertPaymentMethod(lk, tokenCard, { customer: cust.id, legacy: true });
      cust.default_source = pm._cardId;
    }
    emitEvent(lk, "customer.updated", cust, { previous: changed(before, cust) });
    lk.note({ sentence: `Updated customer ${cust.name || cust.email || cust.id}`, title: `Update ${cust.name || cust.email || "a customer"}` });
    return Response.json(show(lk, cust, expandOf(p)));
  });

  r.delete("/v1/customers/:id", async (c, lk) => {
    const st = lk.state;
    const cust = findCustomer(st, pid(c));
    // Their cards are let go, and any subscription ends with them.
    for (const pm of st.paymentMethods) if (pm.customer === cust.id) pm.customer = null;
    st.customers = st.customers.filter((x) => x.id !== cust.id);
    st.deleted[cust.id] = "customer";
    for (const sub of st.subscriptions) {
      if (sub.customer === cust.id && sub.status !== "canceled") {
        sub.status = "canceled";
        sub.canceled_at = secs(lk.now());
        sub.ended_at = sub.canceled_at;
        emitEvent(lk, "customer.subscription.deleted", sub);
      }
    }
    emitEvent(lk, "customer.deleted", cust);
    lk.note({ sentence: `Deleted customer ${cust.name || cust.email || cust.id}`, title: `Delete ${cust.name || cust.email || "a customer"}` });
    return Response.json({ id: cust.id, object: "customer", deleted: true });
  });

  r.get("/v1/customers", async (c, lk) => {
    const p = await params(c);
    let rows = lk.state.customers;
    const email = str(p.email, "email");
    if (email) rows = rows.filter((x) => (x.email ?? "").toLowerCase() === email.toLowerCase());
    return Response.json(showList(lk, listOf(rows, p, { url: "/v1/customers", resource: "customer" }), expandOf(p)));
  });

  /* ----- a customer's saved cards ----- */

  r.get("/v1/customers/:id/payment_methods", async (c, lk) => {
    const cust = findCustomer(lk.state, pid(c));
    const p = await params(c);
    const type = str(p.type, "type");
    const rows = cardsOf(lk.state, cust.id).filter((x) => !type || x.type === type);
    return Response.json(showList(lk, listOf(rows, p, { url: `/v1/customers/${cust.id}/payment_methods`, resource: "payment method" }), expandOf(p)));
  });

  r.get("/v1/customers/:id/payment_methods/:pm", async (c, lk) => {
    const cust = findCustomer(lk.state, pid(c));
    const pm = byId(lk.state.paymentMethods, pid(c, "pm"));
    if (!pm || pm.customer !== cust.id) return noSuch("PaymentMethod", pid(c, "pm"));
    const p = await params(c);
    return Response.json(show(lk, pm, expandOf(p)));
  });

  /* ----- what mobile and Elements checkouts ask for before they show saved cards ----- */

  r.post("/v1/ephemeral_keys", async (c, lk) => {
    const p = await params(c);
    const cust = findCustomer(lk.state, need(p.customer, "customer"), "customer");
    const now = secs(lk.now());
    lk.note({ sentence: `Made a short-lived key so ${cust.name || cust.email || "a customer"} can see their saved cards in the app`, title: "Make an ephemeral key" });
    return Response.json({ id: newId("ephkey"), object: "ephemeral_key", associated_objects: [{ id: cust.id, type: "customer" }], created: now, expires: now + 3600, livemode: false, secret: `ek_test_${randomBase62(40)}` });
  });

  r.post("/v1/customer_sessions", async (c, lk) => {
    const p = await params(c);
    const cust = findCustomer(lk.state, need(p.customer, "customer"), "customer");
    if (!isObj(p.components)) return bad("Missing required param: components.", "components", "parameter_missing");
    const components = sessionComponents(p.components);
    const now = secs(lk.now());
    lk.note({ sentence: `Opened a customer session for ${cust.name || cust.email || "a customer"}`, title: "Open a customer session" });
    return Response.json({ object: "customer_session", client_secret: `cuss_secret_${randomBase62(40)}`, components, created: now, customer: cust.id, customer_account: null, expires_at: now + 1800, livemode: false });
  });
}

/** The features a component gets when it is turned on and `features` leaves them out (Stripe's documented defaults). */
const FEATURE_DEFAULTS: Record<string, Rec> = {
  payment_element: { payment_method_allow_redisplay_filters: ["always"], payment_method_redisplay: "disabled", payment_method_redisplay_limit: 3, payment_method_remove: "disabled", payment_method_save: "disabled", payment_method_save_usage: null },
  customer_sheet: { payment_method_allow_redisplay_filters: ["always"], payment_method_remove: "disabled" },
  mobile_payment_element: { payment_method_allow_redisplay_filters: ["always"], payment_method_redisplay: "disabled", payment_method_remove: "disabled", payment_method_save: "disabled", payment_method_save_allow_redisplay_override: null },
};
const COMPONENTS = ["active_entitlements", "buy_button", "customer_portal", "customer_sheet", "mobile_payment_element", "payment_element", "pricing_table"];

/** Every component, each `enabled` true or false; one that has features shows them when it is on, null when it is off. */
function sessionComponents(v: Rec): Rec {
  const out: Rec = {};
  for (const k of Object.keys(v)) if (!COMPONENTS.includes(k)) bad(`Received unknown parameter: components[${k}]`, `components[${k}]`, "parameter_unknown");
  for (const k of COMPONENTS) {
    const given = isObj(v[k]) ? v[k] : undefined;
    if (v[k] !== undefined && !given) bad(`Invalid object: components[${k}]`, `components[${k}]`, "parameter_invalid_empty");
    if (given && given.enabled === undefined) missing(`components[${k}][enabled]`);
    const on = given ? bool(given.enabled) === true : false;
    const defaults = FEATURE_DEFAULTS[k];
    if (!defaults) {
      out[k] = { enabled: on };
      continue;
    }
    const features: Rec = { ...defaults };
    if (given && isObj(given.features)) {
      for (const [f, x] of Object.entries(given.features)) {
        if (!(f in defaults)) bad(`Received unknown parameter: components[${k}][features][${f}]`, `components[${k}][features][${f}]`, "parameter_unknown");
        features[f] = f === "payment_method_redisplay_limit" ? int(x, `components[${k}][features][${f}]`) : Array.isArray(defaults[f]) ? arr(x).map(String) : str(x, `components[${k}][features][${f}]`);
      }
    }
    out[k] = { enabled: on, features: on ? features : null };
  }
  return out;
}
