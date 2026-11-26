/**
 * Saving cards: payment methods (create, attach, detach, update, list), tokens (what Stripe.js hands the browser), and
 * setup intents (the "save this card for later" flow).
 */
import type { FakeApp, Lk } from "../../define-app.js";
import { billingDetails, cardFrom, attachError, BRAND_NAMES, insertPaymentMethod, readExpiry, resolvePaymentMethod, type CardOutcome, type NewCard } from "./cards.js";
import { attachPaymentMethod, findCustomer, cardsOf } from "./customers.js";
import { emitEvent, changed } from "./hooks.js";
import { cardLabel, show, showList, who } from "./render.js";
import { route, needClientSecret } from "./routes.js";
import type { Rec, StripeState } from "./state.js";
import { arr, bad, bool, byId, clientSecret, expandOf, fail, isObj, listOf, meta, newId, noSuch, params, pid, secs, stamp, str } from "./util.js";

/** A card the request describes, in any of the ways Stripe takes one: `card[...]`, `payment_method_data[card][...]`. */
export function cardInput(lk: Lk<StripeState>, p: Rec): { card: NewCard; billing: Rec; metadata?: Record<string, string> } {
  const type = str(p.type, "type") ?? "card";
  if (type !== "card") bad(`The payment method type provided: ${type} is invalid. This fake only has cards. Use type=card.`, "type");
  if (!isObj(p.card)) return bad("Missing required param: card.", "card", "parameter_missing");
  return { card: cardFrom(lk, p.card as any), billing: billingDetails(p.billing_details), metadata: meta(p.metadata) };
}

/** Test PaymentMethod ids and real ones, or a card typed in (`payment_method_data`): the payment method a confirm should use. */
export function paymentMethodFor(lk: Lk<StripeState>, p: Rec, fallback?: string | null): Rec | undefined {
  if (p.payment_method !== undefined && p.payment_method !== "") return resolvePaymentMethod(lk, p.payment_method);
  if (isObj(p.payment_method_data)) {
    const { card, billing, metadata } = cardInput(lk, p.payment_method_data);
    return insertPaymentMethod(lk, card, { billing, metadata });
  }
  if (fallback) return byId(lk.state.paymentMethods, fallback);
  return undefined;
}

/** Stripe.js sends the card number to `/v1/payment_methods` or `/v1/tokens` with the publishable key. */
function legacyCard(card: NewCard, id: string): Rec {
  const names = BRAND_NAMES[card.brand] ?? BRAND_NAMES.unknown!;
  return {
    id,
    object: "card",
    address_city: null,
    address_country: null,
    address_line1: null,
    address_line1_check: null,
    address_line2: null,
    address_state: null,
    address_zip: null,
    address_zip_check: null,
    brand: names.legacy,
    country: card.country,
    cvc_check: card.cvcFails ? "fail" : "unchecked",
    dynamic_last4: null,
    exp_month: card.exp_month,
    exp_year: card.exp_year,
    fingerprint: card.fingerprint,
    funding: card.funding,
    last4: card.last4,
    metadata: {},
    name: null,
    regulated_status: "unregulated",
    tokenization_method: null,
    wallet: null,
  };
}

/* ------------------------------------------------------------------ */
/* Setup intents                                                       */
/* ------------------------------------------------------------------ */

const cleanPm = (pm: Rec) => JSON.parse(JSON.stringify(pm, (k, v) => (k.startsWith("_") ? undefined : v)));

/** What a SetupIntent keeps in `last_setup_error` after a card is refused. */
function setupError(pm: Rec, e: { code?: string; decline_code?: string; message: string; param?: string }): Rec {
  return {
    ...(e.code ? { code: e.code } : {}),
    ...(e.decline_code ? { decline_code: e.decline_code } : {}),
    doc_url: `https://stripe.com/docs/error-codes/${(e.code ?? "card_declined").replace(/_/g, "-")}`,
    message: e.message,
    ...(e.param ? { param: e.param } : {}),
    payment_method: cleanPm(pm),
    type: "card_error",
  };
}

export function confirmSetupIntent(lk: Lk<StripeState>, si: Rec, p: Rec): Rec {
  const st = lk.state;
  if (si.status !== "requires_payment_method" && si.status !== "requires_confirmation" && si.status !== "requires_action") {
    return bad(`You cannot confirm this SetupIntent because it has a status of ${si.status}. Only a SetupIntent with one of the following statuses may be confirmed: requires_payment_method, requires_confirmation, requires_action.`, undefined, "setup_intent_unexpected_state");
  }
  const pm = paymentMethodFor(lk, p, si.payment_method);
  if (!pm) return bad("You cannot confirm this SetupIntent because it's missing a payment method. You can either update the SetupIntent with a payment method and then confirm it again, or confirm it again directly with a payment method or ConfirmationToken.", undefined, "setup_intent_unexpected_state");
  if (si.customer && pm.customer && pm.customer !== si.customer) bad(`The customer does not have a payment method with the ID ${pm.id}. The payment method must be attached to the customer.`, "payment_method", "resource_missing");
  const refused = attachError(pm);
  if (refused) {
    const before = structuredClone(si);
    si.status = "requires_payment_method";
    si.payment_method = null;
    si.last_setup_error = setupError(pm, refused.body as any);
    emitEvent(lk, "setup_intent.setup_failed", si, { previous: changed(before, si) });
    lk.note({ sentence: `${cardLabel(pm)} could not be saved${si.customer ? ` for ${who(st, si.customer)}` : ""}: ${refused.body.message}`, title: "Save a card", attention: true, why: { text: `${cardLabel(pm)} is a Stripe test card that is refused when it is saved.`, linkLabel: "See saved data", to: "/services/stripe?tab=data" } });
    const e = fail(402, "card_error", refused.body.message, { code: refused.body.code, decline_code: refused.body.decline_code, param: refused.body.param, extra: { payment_method: cleanPm(pm), setup_intent: show(lk, si) } });
    return e;
  }
  const before = structuredClone(si);
  si.payment_method = pm.id;
  si.last_setup_error = null;
  si.latest_attempt = newId("setatt");
  si.status = "succeeded";
  if (si.customer && !pm.customer) {
    pm.customer = si.customer;
    emitEvent(lk, "payment_method.attached", pm);
  }
  emitEvent(lk, "setup_intent.succeeded", si, { previous: changed(before, si) });
  lk.note({ sentence: `Saved ${cardLabel(pm).toLowerCase()}${si.customer ? ` for ${who(st, si.customer)}` : ""}`, title: `Save ${cardLabel(pm).toLowerCase()}` });
  return si;
}

function mountSetupIntents(app: FakeApp) {
  const r = route(app);

  r.post("/v1/setup_intents", async (c, lk) => {
    const p = await params(c);
    const st = lk.state;
    const customer = p.customer ? findCustomer(st, p.customer, "customer") : undefined;
    const usage = str(p.usage, "usage") ?? "off_session";
    if (!["off_session", "on_session"].includes(usage)) bad("Invalid usage: must be one of off_session or on_session", "usage");
    const types = arr(p.allowed_payment_method_types ?? p.payment_method_types).map(String);
    const auto = isObj(p.automatic_payment_methods) && bool(p.automatic_payment_methods.enabled) ? { allow_redirects: str(p.automatic_payment_methods.allow_redirects, "automatic_payment_methods[allow_redirects]") ?? "always", enabled: true } : null;
    const id = newId("seti");
    const si: Rec = stamp(st, {
      id,
      object: "setup_intent",
      allowed_payment_method_types: types.length ? types : ["card"],
      application: null,
      automatic_payment_methods: auto,
      cancellation_reason: null,
      client_secret: clientSecret(id),
      created: secs(lk.now()),
      customer: customer?.id ?? null,
      customer_account: null,
      description: str(p.description, "description") ?? null,
      excluded_payment_method_types: null,
      flow_directions: null,
      last_setup_error: null,
      latest_attempt: null,
      livemode: false,
      mandate: null,
      metadata: meta(p.metadata) ?? {},
      next_action: null,
      on_behalf_of: null,
      payment_method: null,
      payment_method_configuration_details: auto ? { id: "pmc_1" + id.slice(6, 28), parent: null } : null,
      payment_method_options: { card: { mandate_options: null, network: null, request_three_d_secure: "automatic" } },
      payment_method_types: types.length ? types : ["card"],
      single_use_mandate: null,
      status: "requires_payment_method",
      usage,
    });
    if (p.payment_method !== undefined && p.payment_method !== "") {
      const pm = resolvePaymentMethod(lk, p.payment_method);
      si.payment_method = pm.id;
      si.status = "requires_confirmation";
    }
    st.setupIntents.push(si);
    emitEvent(lk, "setup_intent.created", si);
    if (bool(p.confirm)) confirmSetupIntent(lk, si, p);
    else lk.note({ sentence: `Started saving a card${customer ? ` for ${who(st, customer.id)}` : ""}`, title: "Start saving a card" });
    return Response.json(show(lk, si, expandOf(p)));
  });

  r.get("/v1/setup_intents/:id", async (c, lk) => {
    const si = byId(lk.state.setupIntents, pid(c)) ?? noSuch("setup_intent", pid(c));
    const p = await params(c);
    needClientSecret(lk, si, p, "SetupIntent");
    return Response.json(show(lk, si, expandOf(p)));
  });

  r.post("/v1/setup_intents/:id", async (c, lk) => {
    const si = byId(lk.state.setupIntents, pid(c)) ?? noSuch("setup_intent", pid(c));
    const p = await params(c);
    if (si.status === "succeeded" || si.status === "canceled") bad(`You cannot update this SetupIntent because it has a status of ${si.status}.`, undefined, "setup_intent_unexpected_state");
    if (p.customer !== undefined && p.customer !== "") si.customer = findCustomer(lk.state, p.customer, "customer").id;
    if (p.description !== undefined) si.description = str(p.description, "description") ?? null;
    if (p.metadata !== undefined) si.metadata = meta(p.metadata, si.metadata) ?? si.metadata;
    if (p.payment_method !== undefined && p.payment_method !== "") {
      si.payment_method = resolvePaymentMethod(lk, p.payment_method).id;
      if (si.status === "requires_payment_method") si.status = "requires_confirmation";
    }
    return Response.json(show(lk, si, expandOf(p)));
  });

  r.post("/v1/setup_intents/:id/confirm", async (c, lk) => {
    const si = byId(lk.state.setupIntents, pid(c)) ?? noSuch("setup_intent", pid(c));
    const p = await params(c);
    needClientSecret(lk, si, p, "SetupIntent");
    confirmSetupIntent(lk, si, p);
    return Response.json(show(lk, si, expandOf(p)));
  });

  r.post("/v1/setup_intents/:id/cancel", async (c, lk) => {
    const si = byId(lk.state.setupIntents, pid(c)) ?? noSuch("setup_intent", pid(c));
    const p = await params(c);
    needClientSecret(lk, si, p, "SetupIntent");
    if (si.status === "succeeded" || si.status === "canceled") bad(`You cannot cancel this SetupIntent because it has a status of ${si.status}. Only a SetupIntent with one of the following statuses may be canceled: requires_payment_method, requires_confirmation, requires_action.`, undefined, "setup_intent_unexpected_state");
    const before = structuredClone(si);
    si.status = "canceled";
    si.cancellation_reason = str(p.cancellation_reason, "cancellation_reason") ?? null;
    emitEvent(lk, "setup_intent.canceled", si, { previous: changed(before, si) });
    lk.note({ sentence: "Canceled saving a card", title: "Cancel saving a card" });
    return Response.json(show(lk, si, expandOf(p)));
  });

  r.get("/v1/setup_intents", async (c, lk) => {
    const p = await params(c);
    let rows = lk.state.setupIntents;
    const customer = str(p.customer, "customer");
    const pm = str(p.payment_method, "payment_method");
    if (customer) rows = rows.filter((x) => x.customer === customer);
    if (pm) rows = rows.filter((x) => x.payment_method === pm);
    return Response.json(showList(lk, listOf(rows, p, { url: "/v1/setup_intents", resource: "setup_intent" }), expandOf(p)));
  });
}

/* ------------------------------------------------------------------ */
/* Payment methods and tokens                                          */
/* ------------------------------------------------------------------ */

export function mountMethodRoutes(app: FakeApp) {
  const r = route(app);

  r.post("/v1/payment_methods", async (c, lk) => {
    const p = await params(c);
    const st = lk.state;
    const { card, billing, metadata } = cardInput(lk, p);
    const customer = p.customer ? findCustomer(st, p.customer, "customer") : undefined;
    const pm = insertPaymentMethod(lk, card, { billing, metadata });
    if (customer) {
      try {
        attachPaymentMethod(lk, pm, customer);
      } catch (e) {
        st.paymentMethods = st.paymentMethods.filter((x) => x.id !== pm.id);
        throw e;
      }
    }
    lk.note({ sentence: `Made a ${card.brand} payment method ending ${card.last4}`, title: `Make card ending ${card.last4}` });
    return Response.json(show(lk, pm, expandOf(p)));
  });

  r.get("/v1/payment_methods/:id", async (c, lk) => {
    const id = pid(c);
    const pm = byId(lk.state.paymentMethods, id) ?? noSuch("PaymentMethod", id);
    const p = await params(c);
    lk.note({ sentence: `Read saved card ending ${pm.card?.last4}${pm.customer ? ` of ${who(lk.state, pm.customer)}` : ""}`, title: `Read saved card ending ${pm.card?.last4}` });
    return Response.json(show(lk, pm, expandOf(p)));
  });

  r.post("/v1/payment_methods/:id", async (c, lk) => {
    const pm = byId(lk.state.paymentMethods, pid(c)) ?? noSuch("PaymentMethod", pid(c));
    const p = await params(c);
    let exp: { month: number; year: number } | undefined;
    if (isObj(p.card)) {
      if (p.card.exp_month !== undefined || p.card.exp_year !== undefined) exp = readExpiry(p.card.exp_month ?? pm.card.exp_month, p.card.exp_year ?? pm.card.exp_year, lk.now());
    }
    if (p.billing_details !== undefined) pm.billing_details = billingDetails(p.billing_details);
    if (p.metadata !== undefined) pm.metadata = meta(p.metadata, pm.metadata) ?? pm.metadata;
    if (exp) {
      pm.card.exp_month = exp.month;
      pm.card.exp_year = exp.year;
    }
    if (p.allow_redisplay !== undefined) pm.allow_redisplay = str(p.allow_redisplay, "allow_redisplay") ?? "unspecified";
    lk.note({ sentence: `Updated card ending ${pm.card.last4}`, title: `Update card ending ${pm.card.last4}` });
    return Response.json(show(lk, pm, expandOf(p)));
  });

  r.get("/v1/payment_methods", async (c, lk) => {
    const p = await params(c);
    const st = lk.state;
    const type = str(p.type, "type");
    let rows: Rec[];
    if (p.customer) rows = cardsOf(st, findCustomer(st, p.customer, "customer").id);
    else rows = st.paymentMethods.filter((x) => x.customer);
    if (type) rows = rows.filter((x) => x.type === type);
    return Response.json(showList(lk, listOf(rows, p, { url: "/v1/payment_methods", resource: "payment method" }), expandOf(p)));
  });

  r.post("/v1/payment_methods/:id/attach", async (c, lk) => {
    const p = await params(c);
    const st = lk.state;
    const ref = pid(c);
    const customer = findCustomer(st, p.customer ?? (bad("Missing required param: customer.", "customer", "parameter_missing") as never), "customer");
    const pm = resolvePaymentMethod(lk, ref, "payment_method");
    try {
      attachPaymentMethod(lk, pm, customer);
    } catch (e: any) {
      lk.note({ sentence: `${cardLabel(pm)} could not be saved for ${who(st, customer.id)}: ${e?.body?.message ?? "refused"}`, title: "Save a card", attention: true, why: { text: `${cardLabel(pm)} is a Stripe test card that is refused when it is saved to a customer.`, linkLabel: "See saved data", to: "/services/stripe?tab=data" } });
      throw e;
    }
    lk.note({ sentence: `Saved ${cardLabel(pm).toLowerCase()} for ${who(st, customer.id)}`, title: `Save ${cardLabel(pm).toLowerCase()}` });
    return Response.json(show(lk, pm, expandOf(p)));
  });

  r.post("/v1/payment_methods/:id/detach", async (c, lk) => {
    const st = lk.state;
    const pm = byId(st.paymentMethods, pid(c)) ?? noSuch("PaymentMethod", pid(c));
    const p = await params(c);
    if (!pm.customer) bad("The payment method you provided is not attached to a customer so detachment is impossible.", undefined, undefined);
    const cust = byId(st.customers, pm.customer);
    const before = structuredClone(pm);
    if (cust) {
      if (cust.invoice_settings?.default_payment_method === pm.id) cust.invoice_settings.default_payment_method = null;
      if (pm._cardId && cust.default_source === pm._cardId) cust.default_source = null;
    }
    pm.customer = null;
    emitEvent(lk, "payment_method.detached", pm, { previous: changed(before, pm) });
    lk.note({ sentence: `Removed card ending ${pm.card?.last4}${cust ? ` from ${who(st, cust.id)}` : ""}`, title: `Remove card ending ${pm.card?.last4}` });
    return Response.json(show(lk, pm, expandOf(p)));
  });

  /* ----- tokens ----- */

  r.post("/v1/tokens", async (c, lk) => {
    const p = await params(c);
    const st = lk.state;
    if (!isObj(p.card)) return bad("Missing required param: card.", "card", "parameter_missing");
    const card = cardFrom(lk, p.card as any);
    const id = newId("tok");
    const tok: Rec = stamp(st, { id, object: "token", card: legacyCard(card, newId("card")), client_ip: null, created: secs(lk.now()), livemode: false, type: "card", used: false, _card: { ...card, fromToken: undefined }, _used: false });
    st.tokens.push(tok);
    if (st.tokens.length > 200) st.tokens.splice(0, st.tokens.length - 200);
    lk.note({ sentence: `Made a card token for a ${card.brand} ending ${card.last4}`, title: "Make a card token" });
    return Response.json({ ...show(lk, tok), used: false });
  });

  r.get("/v1/tokens/:id", async (c, lk) => {
    const tok = byId(lk.state.tokens, pid(c)) ?? noSuch("token", pid(c));
    return Response.json({ ...show(lk, tok), used: !!tok._used });
  });

  mountSetupIntents(app);
}

export type { CardOutcome };
