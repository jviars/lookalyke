/**
 * Square payments and refunds.
 *
 * `POST /v2/payments` takes a `source_id` (a test token like cnon:card-nonce-ok, or a card on file) and an
 * `idempotency_key`, and answers a Payment with `card_details`, `receipt_url`, `receipt_number` and an `order_id`
 * (Square makes an order for every payment). `autocomplete: false` leaves it APPROVED until it is completed or canceled.
 * A refund is accepted as PENDING and is COMPLETED a moment later, with refund.created then refund.updated.
 */
import { json, readBody, type FakeApp } from "../../define-app.js";
import { attachTender, computeTotals, emitOrder } from "./orders.js";
import { cardError, OUTCOME_WORDS, resolveSource, type Resolved } from "./sources.js";
import { customerName, findCustomer, findOrder, findPayment, mainLocation, type Lks } from "./state.js";
import { emitSquare } from "./webhooks.js";
import { clone, compact, E, idemGet, idemSet, iso, listBody, mixedId, money, need, paginate, parseMoney, parseTime, route, sqError, SqError, usd, type J, type Money } from "./util.js";

const feeFor = (m: Money) => Math.round(m.amount * 0.029) + 30;
const DAY = 86_400_000;

/** The same payment as it looked before it was captured (payment.created is sent in that state). */
function authorizedView(p: J): J {
  const v = clone(p);
  if (v.status === "COMPLETED") {
    v.status = "APPROVED";
    v.card_details.status = "AUTHORIZED";
    delete v.card_details.card_payment_timeline?.captured_at;
    delete v.processing_fee;
  }
  return v;
}

export const emitPayment = (lk: Lks, kind: "created" | "updated", p: J, view: J = p) => emitSquare(lk, `payment.${kind}`, "payment", p.id, { payment: view }, `Sent payment.${kind} (${p.status.toLowerCase()}, ${usd(p.total_money)})`);

/** Make a payment. Throws Square's own error for a card that fails. Sends the events unless `silent`. */
export function createPayment(lk: Lks, body: J, opts: { silent?: boolean; at?: number; ignoreSetting?: boolean } = {}): { payment: J; replayed: boolean } {
  const source = need(body, "source_id");
  need(body, "idempotency_key");
  const replay = idemGet(lk.state, "payment", body.idempotency_key, body);
  if (replay?.id) {
    const found = findPayment(lk.state, replay.id);
    if (found) return { payment: found, replayed: true };
  }

  const loc = body.location_id ? lk.state.locations.find((l) => l.id === body.location_id) : mainLocation(lk.state);
  if (!loc) throw E.notFound(`Location \`${body.location_id}\` was not found.`, "location_id");
  const order = body.order_id ? findOrder(lk.state, body.order_id) : undefined;
  if (body.order_id && !order) throw E.notFound(`Order with id \`${body.order_id}\` not found.`, "order_id");
  if (order && ["COMPLETED", "CANCELED"].includes(order.state)) throw E.bad(`Order \`${order.id}\` is ${order.state.toLowerCase()} and can't take another payment.`, "order_id");

  const amount = body.amount_money !== undefined ? parseMoney(body.amount_money, "amount_money") : order ? (clone(order.net_amount_due_money) as Money) : (() => { throw E.missing("amount_money"); })();
  const tip = body.tip_money ? parseMoney(body.tip_money, "tip_money") : undefined;
  const appFee = body.app_fee_money ? parseMoney(body.app_fee_money, "app_fee_money") : undefined;
  if (amount.amount <= 0 && !(tip && tip.amount > 0)) throw sqError(400, "INVALID_REQUEST_ERROR", "VALUE_TOO_LOW", "The value provided is too low.", "amount_money.amount");
  if (amount.currency !== loc.currency) throw sqError(400, "INVALID_REQUEST_ERROR", "CURRENCY_MISMATCH", `The payment currency ${amount.currency} does not match the location's currency ${loc.currency}.`, "amount_money.currency");
  if (tip && tip.currency !== amount.currency) throw sqError(400, "INVALID_REQUEST_ERROR", "CURRENCY_MISMATCH", "The tip currency does not match the payment currency.", "tip_money.currency");
  if (typeof body.reference_id === "string" && body.reference_id.length > 40) throw sqError(400, "INVALID_REQUEST_ERROR", "VALUE_TOO_LONG", "The value provided is too long. The maximum is 40 characters.", "reference_id");
  if (typeof body.note === "string" && body.note.length > 500) throw sqError(400, "INVALID_REQUEST_ERROR", "VALUE_TOO_LONG", "The value provided is too long. The maximum is 500 characters.", "note");
  const customer = body.customer_id ? findCustomer(lk.state, body.customer_id) : undefined;
  if (body.customer_id && !customer) throw sqError(404, "INVALID_REQUEST_ERROR", "CUSTOMER_NOT_FOUND", `The provided customer id \`${body.customer_id}\` can't be found in the merchant's customers list.`, "customer_id");

  const autocomplete = body.autocomplete !== false;
  const resolved = resolveSource(lk, source, { consumeSetting: !opts.silent, skipSetting: opts.silent || opts.ignoreSetting });
  // A card on file made with the Cards API belongs to a customer. Square's reference says of customer_id: "This is
  // required if the source_id refers to a card on file created using the Cards API." It does not say which error a
  // missing or different customer gets, so that is not refused here: the card is charged whoever is named.
  const bad = resolved.failed ?? resolved.fromSetting;
  if (bad) {
    // "If the issuing bank rejects the request, the status is FAILED" (docs/payments-api/take-payments/card-payments):
    // the call answers the card's error, and the payment is still there afterwards, FAILED, with its events.
    const failed = createFailedPayment(
      lk,
      { customerId: body.customer_id, amount, tip, note: body.note, reason: bad, resolved, locationId: loc.id, orderId: order?.id, referenceId: body.reference_id },
      { silent: opts.silent, at: opts.at },
    );
    const err = cardError(bad);
    err.meta = { outcome: bad, fromSetting: !!resolved.fromSetting, source, amount, customer: customer ? customerName(customer) : undefined, paymentId: failed.id };
    throw err;
  }

  const now = opts.at ?? lk.now();
  const total = money(amount.amount + (tip?.amount ?? 0), amount.currency);
  const id = mixedId(29);
  const payment: J = compact({
    id,
    created_at: iso(now),
    updated_at: iso(now),
    amount_money: amount,
    tip_money: tip,
    total_money: total,
    app_fee_money: appFee,
    approved_money: clone(amount),
    status: autocomplete ? "COMPLETED" : "APPROVED",
    delay_duration: autocomplete ? undefined : (body.delay_duration ?? "PT168H"),
    delay_action: autocomplete ? undefined : (body.delay_action ?? "CANCEL"),
    delayed_until: autocomplete ? undefined : iso(now + 7 * DAY),
    source_type: "CARD",
    card_details: cardDetails(loc, resolved, autocomplete, now),
    location_id: loc.id,
    order_id: order?.id,
    reference_id: body.reference_id,
    customer_id: body.customer_id,
    team_member_id: body.team_member_id,
    buyer_email_address: body.buyer_email_address,
    billing_address: body.billing_address,
    shipping_address: body.shipping_address,
    note: body.note,
    statement_description_identifier: body.statement_description_identifier,
    risk_evaluation: { created_at: iso(now), risk_level: amount.amount === 2222 ? "MODERATE" : amount.amount === 3333 ? "HIGH" : "NORMAL" },
    receipt_number: id.slice(0, 4),
    receipt_url: `https://squareup.com/receipt/preview/${id}`,
    application_details: { square_product: "ECOMMERCE_API", application_id: lk.state.applicationId },
    version_token: mixedId(44),
  });
  if (autocomplete) payment.processing_fee = [{ effective_at: iso(now + 1000), type: "INITIAL", amount_money: money(feeFor(amount), amount.currency) }];

  // Square makes an order for every payment that doesn't bring one.
  let attached = order;
  if (!attached) {
    attached = {
      id: mixedId(28),
      location_id: loc.id,
      ...compact({ reference_id: body.reference_id, customer_id: body.customer_id }),
      source: { name: `Sandbox for ${lk.state.applicationId}` },
      state: "OPEN",
      version: 1,
      created_at: iso(now),
      updated_at: iso(now),
      total_money: total,
      tenders: [],
    };
    computeTotals(lk, attached);
    lk.state.orders.push(attached);
    // No order.created for this one: "This event is triggered only by the CreateOrder endpoint call." (Square's
    // order.created reference). The order.updated that follows when the payment is attached is still sent.
    payment.order_id = attached.id;
  }
  lk.state.payments.push(payment);
  idemSet(lk.state, "payment", body.idempotency_key, body, { id: payment.id });

  if (!opts.silent) emitPayment(lk, "created", payment, authorizedView(payment));
  if (autocomplete) {
    attachTender(lk, attached, payment, { silent: opts.silent, at: now });
    if (!opts.silent) emitPayment(lk, "updated", payment);
  }
  return { payment, replayed: false };
}

function cardDetails(loc: J, r: Resolved, captured: boolean, now: number): J {
  return {
    status: captured ? "CAPTURED" : "AUTHORIZED",
    card: { card_brand: r.card.card_brand, last_4: r.card.last_4, exp_month: r.card.exp_month, exp_year: r.card.exp_year, fingerprint: r.card.fingerprint, card_type: r.card.card_type, prepaid_type: "NOT_PREPAID", bin: r.card.bin },
    entry_method: r.entry,
    cvv_status: "CVV_ACCEPTED",
    avs_status: "AVS_ACCEPTED",
    statement_description: `SQ *${String(loc.name).toUpperCase().slice(0, 18)}`,
    card_payment_timeline: compact({ authorized_at: iso(now), captured_at: captured ? iso(now) : undefined }),
  };
}

/** Square's own codes for a delayed-capture payment that is no longer waiting. */
function notCompletable(p: J, action: "complete" | "cancel"): SqError {
  const code = p.status === "COMPLETED" ? "DELAYED_TRANSACTION_CAPTURED" : p.status === "CANCELED" ? "DELAYED_TRANSACTION_CANCELED" : p.status === "FAILED" ? "DELAYED_TRANSACTION_FAILED" : "BAD_REQUEST";
  return sqError(400, "INVALID_REQUEST_ERROR", code, `Payment \`${p.id}\` is ${p.status}; only an APPROVED payment can be ${action === "complete" ? "completed" : "canceled"}.`);
}

/** APPROVED -> COMPLETED (the money is captured). */
export function completePayment(lk: Lks, p: J, opts: { silent?: boolean } = {}): J {
  if (p.status !== "APPROVED") throw notCompletable(p, "complete");
  const now = lk.now();
  p.status = "COMPLETED";
  p.card_details.status = "CAPTURED";
  p.card_details.card_payment_timeline = { ...(p.card_details.card_payment_timeline ?? {}), captured_at: iso(now) };
  p.processing_fee = [{ effective_at: iso(now + 1000), type: "INITIAL", amount_money: money(feeFor(p.amount_money), p.amount_money.currency) }];
  delete p.delay_duration;
  delete p.delay_action;
  delete p.delayed_until;
  p.updated_at = iso(now);
  p.version_token = mixedId(44);
  const order = findOrder(lk.state, p.order_id);
  if (order) attachTender(lk, order, p, { silent: opts.silent });
  if (!opts.silent) emitPayment(lk, "updated", p);
  return p;
}

/** APPROVED -> CANCELED (the hold is released). */
export function cancelPayment(lk: Lks, p: J): J {
  if (p.status !== "APPROVED") throw notCompletable(p, "cancel");
  const now = lk.now();
  p.status = "CANCELED";
  p.card_details.status = "VOIDED";
  p.card_details.card_payment_timeline = { ...(p.card_details.card_payment_timeline ?? {}), voided_at: iso(now) };
  delete p.delayed_until;
  p.updated_at = iso(now);
  const order = findOrder(lk.state, p.order_id);
  if (order) {
    order.tenders = (order.tenders ?? []).filter((t: J) => t.payment_id !== p.id);
    if (!order.tenders.length) delete order.tenders;
    computeTotals(lk, order);
    order.updated_at = iso(now);
    order.version += 1;
    emitOrder(lk, "updated", order);
  }
  emitPayment(lk, "updated", p);
  return p;
}

/**
 * A payment that Square could not complete: it is kept, FAILED, and payment.updated says so. Used by the trigger and
 * the seed, and by CreatePayment itself when the card fails (which passes the card and the rest of the request).
 */
export function createFailedPayment(
  lk: Lks,
  input: { customerId?: string; amount: Money; tip?: Money; note?: string; reason?: Parameters<typeof cardError>[0]; resolved?: Resolved; locationId?: string; orderId?: string; referenceId?: string },
  opts: { silent?: boolean; at?: number } = {},
): J {
  const loc = (input.locationId ? lk.state.locations.find((l) => l.id === input.locationId) : undefined) ?? mainLocation(lk.state);
  const now = opts.at ?? lk.now();
  const reason = input.reason ?? "declined";
  const err = cardError(reason).errors[0]!;
  const id = mixedId(29);
  const r = input.resolved ?? resolveSource(lk, "cnon:card-nonce-ok", { skipSetting: true });
  const payment: J = compact({
    id,
    created_at: iso(now),
    updated_at: iso(now),
    amount_money: input.amount,
    tip_money: input.tip,
    total_money: money(input.amount.amount + (input.tip?.amount ?? 0), input.amount.currency),
    status: "PENDING",
    source_type: "CARD",
    card_details: { ...cardDetails(loc, r, false, now), status: "AUTHORIZED" },
    location_id: loc.id,
    order_id: input.orderId,
    reference_id: input.referenceId,
    customer_id: input.customerId,
    note: input.note,
    receipt_number: id.slice(0, 4),
    application_details: { square_product: "ECOMMERCE_API", application_id: lk.state.applicationId },
    version_token: mixedId(44),
  });
  lk.state.payments.push(payment);
  if (!opts.silent) emitPayment(lk, "created", payment, clone(payment));
  payment.status = "FAILED";
  payment.card_details.status = "FAILED";
  payment.card_details.errors = [err];
  delete payment.card_details.card_payment_timeline;
  payment.updated_at = iso(now);
  if (!opts.silent) emitPayment(lk, "updated", payment);
  return payment;
}

export const refundTotal = (p: J) => p.refunded_money?.amount ?? 0;
export const refundable = (p: J) => (p.status === "COMPLETED" ? p.total_money.amount - refundTotal(p) : 0);

/** Refund a payment. The answer says PENDING (as Square's does); the saved refund is COMPLETED a moment later. */
export function createRefund(lk: Lks, body: J, opts: { silent?: boolean } = {}): { refund: J; reply: J; replayed: boolean } {
  const paymentId = need(body, "payment_id");
  need(body, "idempotency_key");
  const replay = idemGet(lk.state, "refund", body.idempotency_key, body);
  if (replay?.id) {
    const found = lk.state.refunds.find((r) => r.id === replay.id);
    if (found) return { refund: found, reply: found, replayed: true };
  }
  const p = findPayment(lk.state, paymentId);
  if (!p) throw E.notFound(`Could not find payment with id: ${paymentId}`, "payment_id");
  if (p.status === "APPROVED") throw sqError(400, "REFUND_ERROR", "REFUND_ERROR_PAYMENT_NEEDS_COMPLETION", `Payment ${paymentId} is approved and needs to be completed before it can be refunded.`);
  if (p.status !== "COMPLETED") throw sqError(400, "REFUND_ERROR", "PAYMENT_NOT_REFUNDABLE", `Payment ${paymentId} is ${p.status}; only a COMPLETED payment can be refunded.`);
  if (body.amount_money === undefined) throw E.missing("amount_money");
  const amount = parseMoney(body.amount_money, "amount_money");
  if (amount.currency !== p.total_money.currency) throw sqError(400, "INVALID_REQUEST_ERROR", "CURRENCY_MISMATCH", "The refund currency does not match the payment currency.", "amount_money.currency");
  if (amount.amount <= 0) throw sqError(400, "INVALID_REQUEST_ERROR", "VALUE_TOO_LOW", "The value provided is too low.", "amount_money.amount");
  if (amount.amount > refundable(p)) throw sqError(400, "REFUND_ERROR", "REFUND_AMOUNT_INVALID", "The requested refund amount exceeds the amount available to refund.", "amount_money");

  const now = lk.now();
  const refund: J = compact({
    id: `${p.id}_${mixedId(22)}`,
    status: "COMPLETED",
    amount_money: amount,
    payment_id: p.id,
    order_id: p.order_id,
    created_at: iso(now),
    updated_at: iso(now),
    location_id: p.location_id,
    reason: body.reason,
    destination_type: "CARD",
    reference_id: body.reference_id,
  });
  lk.state.refunds.push(refund);
  p.refunded_money = money(refundTotal(p) + amount.amount, amount.currency);
  p.refund_ids = [...(p.refund_ids ?? []), refund.id];
  p.updated_at = iso(now);
  idemSet(lk.state, "refund", body.idempotency_key, body, { id: refund.id });
  const reply = { ...refund, status: "PENDING" };
  if (!opts.silent) {
    emitSquare(lk, "refund.created", "refund", refund.id, { refund: reply }, `Sent refund.created (${usd(amount)})`);
    emitSquare(lk, "refund.updated", "refund", refund.id, { refund }, `Sent refund.updated (completed, ${usd(amount)})`);
    emitPayment(lk, "updated", p);
  }
  return { refund, reply, replayed: false };
}

const asTime = (v: unknown, f: string) => parseTime(v, f);

export function mountPayments(app: FakeApp) {
  app.post("/v2/payments", route(async (c, lk: Lks) => {
    const body = await readBody(c);
    try {
      const { payment, replayed } = createPayment(lk, body);
      const who = findCustomer(lk.state, payment.customer_id);
      const from = who ? ` from ${customerName(who)}` : "";
      const later = payment.status === "APPROVED";
      lk.note({
        sentence: replayed ? `Square returned the ${usd(payment.total_money)} payment${from} it already took for this idempotency key` : later ? `Authorized a ${usd(payment.total_money)} card payment${from} (not captured yet)` : `Took a ${usd(payment.total_money)} card payment${from}`,
        title: who ? `Charge ${customerName(who)}` : `Card payment ${usd(payment.total_money)}`,
        idempotencyKey: body.idempotency_key,
        tag: "payments",
      });
      return json({ payment: clone(payment) });
    } catch (e) {
      if (e instanceof SqError && e.meta?.outcome) {
        const m = e.meta;
        const words = OUTCOME_WORDS[m.outcome as keyof typeof OUTCOME_WORDS];
        lk.note({
          sentence: `Card payment of ${usd(m.amount)}${m.customer ? ` from ${m.customer}` : ""} ${words}`,
          title: "Card payment failed",
          idempotencyKey: body.idempotency_key,
          attention: true,
          tag: "payments",
          why: m.fromSetting
            ? { text: `The next card in the Square settings was set to ${m.outcome === "declined" ? "decline" : `fail (${m.outcome})`}, so this payment ${words}.`, linkLabel: "Change in Square settings", to: "/services/square" }
            : { text: `The test token ${m.source} always ends this way in Square's sandbox. Use cnon:card-nonce-ok to take a payment.`, linkLabel: "See Square's test tokens", to: "/services/square" },
        });
      }
      throw e;
    }
  }));

  app.get("/v2/payments", route((c, lk: Lks) => {
    const q = new URL(c.req.url).searchParams;
    const begin = asTime(q.get("begin_time"), "begin_time");
    const end = asTime(q.get("end_time"), "end_time");
    let list = lk.state.payments.filter((p) => {
      const t = Date.parse(p.created_at);
      if (begin !== null && t < begin) return false;
      if (end !== null && t >= end) return false;
      if (q.get("location_id") && p.location_id !== q.get("location_id")) return false;
      if (q.get("total") && String(p.total_money.amount) !== q.get("total")) return false;
      if (q.get("last_4") && p.card_details?.card?.last_4 !== q.get("last_4")) return false;
      if (q.get("card_brand") && p.card_details?.card?.card_brand !== q.get("card_brand")) return false;
      return true;
    });
    list = [...list].sort((a, b) => a.created_at.localeCompare(b.created_at));
    if (q.get("sort_order") !== "ASC") list.reverse();
    const { items, cursor } = paginate(list, q.get("cursor"), q.get("limit"), 100);
    lk.note({ sentence: `Listed Square payments (${list.length} found)`, title: "List payments" });
    return json(listBody("payments", items, cursor));
  }));

  // Cancel by the idempotency key the payment was made with (for a payment whose answer was lost).
  app.post("/v2/payments/cancel", route(async (c, lk: Lks) => {
    const body = await readBody(c);
    const key = need(body, "idempotency_key");
    const hit = lk.state.idem[`payment:${key}`];
    const p = hit?.id ? findPayment(lk.state, hit.id) : undefined;
    // "if no payment with the specified idempotency key is found, no action is taken and the endpoint returns
    // successfully" (Square's CancelPaymentByIdempotencyKey reference).
    if (!p) {
      lk.note({ sentence: "Asked Square to cancel the payment made with an idempotency key no payment was made with (nothing to cancel)", title: "Cancel payment", tag: "payments" });
      return json({});
    }
    cancelPayment(lk, p);
    lk.note({ sentence: `Canceled the ${usd(p.total_money)} payment made with that idempotency key`, title: "Cancel payment", tag: "payments" });
    return json({}); // Square answers an empty body here
  }));

  app.get("/v2/payments/:id", route((c, lk: Lks) => {
    const p = findPayment(lk.state, c.req.param("id"));
    if (!p) throw E.notFound(`Could not find payment with id: ${c.req.param("id")}`);
    lk.note({ sentence: `Looked up a ${usd(p.total_money)} Square payment (${p.status.toLowerCase()})`, title: "Read payment" });
    return json({ payment: clone(p) });
  }));

  app.put("/v2/payments/:id", route(async (c, lk: Lks) => {
    const p = findPayment(lk.state, c.req.param("id"));
    if (!p) throw E.notFound(`Could not find payment with id: ${c.req.param("id")}`);
    const body = await readBody(c);
    need(body, "idempotency_key");
    if (p.status !== "APPROVED") throw notCompletable(p, "complete");
    const patch: J = body.payment ?? {};
    if (patch.amount_money) p.amount_money = parseMoney(patch.amount_money, "payment.amount_money");
    if (patch.tip_money) p.tip_money = parseMoney(patch.tip_money, "payment.tip_money");
    for (const k of ["note", "buyer_email_address", "reference_id"]) if (patch[k] !== undefined) p[k] = patch[k];
    p.total_money = money(p.amount_money.amount + (p.tip_money?.amount ?? 0), p.amount_money.currency);
    p.approved_money = clone(p.amount_money);
    p.updated_at = iso(lk.now());
    emitPayment(lk, "updated", p);
    lk.note({ sentence: `Updated a Square payment (now ${usd(p.total_money)})`, title: "Update payment", tag: "payments" });
    return json({ payment: clone(p) });
  }));

  app.post("/v2/payments/:id/complete", route(async (c, lk: Lks) => {
    const p = findPayment(lk.state, c.req.param("id"));
    if (!p) throw E.notFound(`Could not find payment with id: ${c.req.param("id")}`);
    await readBody(c);
    completePayment(lk, p);
    const who = findCustomer(lk.state, p.customer_id);
    lk.note({ sentence: `Captured the ${usd(p.total_money)} payment${who ? ` from ${customerName(who)}` : ""}`, title: "Complete payment", tag: "payments" });
    return json({ payment: clone(p) });
  }));

  app.post("/v2/payments/:id/cancel", route((c, lk: Lks) => {
    const p = findPayment(lk.state, c.req.param("id"));
    if (!p) throw E.notFound(`Could not find payment with id: ${c.req.param("id")}`);
    cancelPayment(lk, p);
    const who = findCustomer(lk.state, p.customer_id);
    lk.note({ sentence: `Canceled the ${usd(p.total_money)} payment${who ? ` from ${customerName(who)}` : ""}`, title: "Cancel payment", tag: "payments" });
    return json({ payment: clone(p) });
  }));

  /* ----- refunds ----- */
  app.post("/v2/refunds", route(async (c, lk: Lks) => {
    const body = await readBody(c);
    try {
      const { refund, reply, replayed } = createRefund(lk, body);
      const p = findPayment(lk.state, refund.payment_id);
      const who = findCustomer(lk.state, p?.customer_id);
      const full = p && refundTotal(p) >= p.total_money.amount;
      lk.note({
        sentence: replayed ? `Square returned the refund it already made for this idempotency key (${usd(refund.amount_money)})` : `Refunded ${usd(refund.amount_money)}${who ? ` to ${customerName(who)}` : ""}${full ? " (the whole payment)" : p ? ` of ${usd(p.total_money)}` : ""}`,
        title: "Refund payment",
        idempotencyKey: body.idempotency_key,
        tag: "payments",
      });
      return json({ refund: clone(reply) });
    } catch (e) {
      if (e instanceof SqError && e.code === "REFUND_AMOUNT_INVALID") {
        const p = findPayment(lk.state, body.payment_id);
        lk.note({
          sentence: `Square refused to refund ${body.amount_money ? usd(body.amount_money) : "that amount"}: only ${usd(money(p ? refundable(p) : 0))} of the payment is left to refund`,
          title: "Refund refused",
          attention: true,
          tag: "payments",
          why: { text: "A payment can only be refunded up to what has not been refunded already.", linkLabel: "See Square's saved payments", to: "/services/square" },
        });
      }
      throw e;
    }
  }));

  app.get("/v2/refunds", route((c, lk: Lks) => {
    const q = new URL(c.req.url).searchParams;
    const begin = asTime(q.get("begin_time"), "begin_time");
    const end = asTime(q.get("end_time"), "end_time");
    let list = lk.state.refunds.filter((r) => {
      const t = Date.parse(r.created_at);
      if (begin !== null && t < begin) return false;
      if (end !== null && t >= end) return false;
      if (q.get("location_id") && r.location_id !== q.get("location_id")) return false;
      if (q.get("status") && r.status !== q.get("status")) return false;
      return true;
    });
    list = [...list].sort((a, b) => a.created_at.localeCompare(b.created_at));
    if (q.get("sort_order") !== "ASC") list.reverse();
    const { items, cursor } = paginate(list, q.get("cursor"), q.get("limit"), 100);
    return json(listBody("refunds", items, cursor));
  }));

  app.get("/v2/refunds/:id", route((c, lk: Lks) => {
    const r = lk.state.refunds.find((x) => x.id === c.req.param("id"));
    if (!r) throw E.notFound(`Could not find refund with id: ${c.req.param("id")}`);
    lk.note({ sentence: `Looked up a ${usd(r.amount_money)} Square refund (${r.status.toLowerCase()})`, title: "Read refund", tag: "payments" });
    return json({ refund: clone(r) });
  }));
}
