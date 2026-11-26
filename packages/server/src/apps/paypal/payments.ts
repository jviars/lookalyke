/**
 * PayPal Payments v2: show a capture, refund it (all of it or part), show a refund, and work on an authorization (show,
 * capture all or part of it, void it, reauthorize it).
 */
import { json, readBody, type FakeApp } from "../../define-app.js";
import { authorizationView, breakdown, buyerName, makeCapture, refundView, standaloneCapture } from "./orders.js";
import { emitPayPal } from "./webhooks.js";
import { findAuthorization, findCapture, findRefund, type Found, type Lks } from "./state.js";
import { compact, idemGet, idemSet, iso, issue, minorOf, money, notFound, parseAmount, ppId, pretty, route, strip, summaryAmount, type J } from "./util.js";

const DAY = 86_400_000;
const refundedOf = (c: J): bigint => BigInt(c._refunded ?? "0");
const remaining = (c: J): bigint => minorOf(c.amount) - refundedOf(c);

/** Refund a capture (all of it, or `amount`). Sends PAYMENT.CAPTURE.REFUNDED unless `silent`. */
export function refundCapture(lk: Lks, found: Found, body: J, opts: { silent?: boolean; at?: number } = {}): J {
  const { order, unit, item: capture } = found;
  const cur = capture.amount.currency_code;
  if (capture.status === "REFUNDED") throw issue("CAPTURE_FULLY_REFUNDED");
  if (capture.status !== "COMPLETED" && capture.status !== "PARTIALLY_REFUNDED") throw issue("CAPTURE_NOT_COMPLETED");
  const left = remaining(capture);
  let amount = left;
  if (body.amount !== undefined && body.amount !== null) {
    if (body.amount.currency_code !== cur) throw issue("REFUND_CAPTURE_CURRENCY_MISMATCH", { field: "/amount/currency_code", value: String(body.amount.currency_code ?? "") });
    amount = parseAmount(body.amount.value, cur, "/amount/value");
    if (amount <= 0n) throw issue("CANNOT_BE_ZERO_OR_NEGATIVE", { field: "/amount/value", value: String(body.amount.value) });
    if (amount > left) throw issue("REFUND_AMOUNT_EXCEEDED", { field: "/amount/value", value: String(body.amount.value) });
  }
  const now = opts.at ?? lk.now();
  const total = refundedOf(capture) + amount;
  const part = breakdown(amount, cur);
  // PayPal gives back the fee in proportion to what is refunded.
  const fee = (minorOf(capture.seller_receivable_breakdown.paypal_fee) * amount) / minorOf(capture.amount);
  const refund: J = compact({
    id: ppId(),
    amount: money(amount, cur),
    status: "COMPLETED",
    invoice_id: body.invoice_id ?? capture.invoice_id,
    custom_id: body.custom_id,
    note_to_payer: body.note_to_payer,
    seller_payable_breakdown: { gross_amount: part.gross_amount, paypal_fee: money(fee, cur), net_amount: money(amount - fee, cur), total_refunded_amount: money(total, cur) },
    create_time: iso(now),
    update_time: iso(now),
    _capture_id: capture.id,
    _order_id: order.id,
  });
  unit.payments.refunds = [...(unit.payments.refunds ?? []), refund];
  capture._refunded = total.toString();
  capture.status = total >= minorOf(capture.amount) ? "REFUNDED" : "PARTIALLY_REFUNDED";
  capture.update_time = iso(now);
  order.update_time = iso(now);
  if (!opts.silent) emitPayPal(lk, "PAYMENT.CAPTURE.REFUNDED", "refund", refundView(lk, refund, capture.id), `A ${summaryAmount(refund.amount)} capture payment was refunded`);
  return refund;
}

/** Capture some or all of what an authorization holds. */
export function captureAuthorization(lk: Lks, found: Found, body: J, opts: { silent?: boolean } = {}): J {
  const { order, unit, item: auth } = found;
  const cur = auth.amount.currency_code;
  if (auth.status === "VOIDED") throw issue("AUTHORIZATION_VOIDED");
  if (auth.status === "CAPTURED") throw issue("PREVIOUSLY_CAPTURED");
  if (Date.parse(auth.expiration_time) < lk.now()) throw issue("AUTHORIZATION_VOIDED");
  const captured = BigInt(auth._captured ?? "0");
  const left = minorOf(auth.amount) - captured;
  let amount = left;
  if (body.amount !== undefined && body.amount !== null) {
    if (body.amount.currency_code !== cur) throw issue("AUTH_CAPTURE_CURRENCY_MISMATCH", { field: "/amount/currency_code", value: String(body.amount.currency_code ?? "") });
    amount = parseAmount(body.amount.value, cur, "/amount/value");
    if (amount <= 0n) throw issue("CANNOT_BE_ZERO_OR_NEGATIVE", { field: "/amount/value", value: String(body.amount.value) });
    if (amount > left) throw issue("AUTHORIZATION_AMOUNT_EXCEEDED", { field: "/amount/value", value: String(body.amount.value) });
  }
  const now = lk.now();
  const final = body.final_capture === true;
  const capture = makeCapture({ invoice_id: body.invoice_id ?? auth.invoice_id, custom_id: auth.custom_id }, amount, cur, now, { final_capture: final, _order_id: order.id, _auth_id: auth.id });
  unit.payments.captures = [...(unit.payments.captures ?? []), capture];
  auth._captured = (captured + amount).toString();
  auth.status = final || captured + amount >= minorOf(auth.amount) ? "CAPTURED" : "PARTIALLY_CAPTURED";
  auth.update_time = iso(now);
  order.update_time = iso(now);
  if (!opts.silent) emitPayPal(lk, "PAYMENT.CAPTURE.COMPLETED", "capture", standaloneCapture(lk, capture, order.id), `Payment completed for ${summaryAmount(capture.amount)}`);
  return capture;
}

export function voidAuthorization(lk: Lks, found: Found, opts: { silent?: boolean } = {}): J {
  const { order, item: auth } = found;
  if (auth.status === "VOIDED") throw issue("PREVIOUSLY_VOIDED");
  if (auth.status === "CAPTURED") throw issue("PREVIOUSLY_CAPTURED");
  // (what is still held after a partial capture can be released)
  auth.status = "VOIDED";
  auth.update_time = iso(lk.now());
  order.update_time = auth.update_time;
  if (!opts.silent) emitPayPal(lk, "PAYMENT.AUTHORIZATION.VOIDED", "authorization", { ...authorizationView(lk, auth, order.id), supplementary_data: { related_ids: { order_id: order.id } } }, `A payment authorization for ${summaryAmount(auth.amount)} was voided`);
  return auth;
}

/** A capture PayPal turned down after the fact (a risk review, say): the capture is DECLINED and PAYMENT.CAPTURE.DENIED is sent. */
export function denyOrderCapture(lk: Lks, order: J, opts: { silent?: boolean } = {}): J {
  const unit = order.purchase_units[0]!;
  const cur = unit.amount.currency_code;
  const now = lk.now();
  const capture = makeCapture(unit, minorOf(unit.amount), cur, now, { _order_id: order.id });
  capture.status = "DECLINED";
  delete capture.seller_receivable_breakdown;
  delete capture.seller_protection;
  delete capture.final_capture;
  unit.payments ??= {};
  unit.payments.captures = [...(unit.payments.captures ?? []), capture];
  order.status = "COMPLETED";
  order.update_time = iso(now);
  if (!opts.silent) emitPayPal(lk, "PAYMENT.CAPTURE.DENIED", "capture", standaloneCapture(lk, capture, order.id), `A ${summaryAmount(capture.amount)} capture payment was denied`);
  return capture;
}

const wanted = (c: { req: { header(n: string): string | undefined } }) => /return=representation/i.test(c.req.header("prefer") ?? "");

export function mountPayments(app: FakeApp) {
  app.get("/v2/payments/captures/:id", route((c, lk: Lks) => {
    const f = findCapture(lk.state, c.req.param("id"));
    if (!f) throw notFound();
    lk.note({ sentence: `Looked up a ${pretty(f.item.amount)} PayPal payment (${String(f.item.status).toLowerCase().replace(/_/g, " ")})`, title: "Show capture", tag: "payments" });
    return json(standaloneCapture(lk, f.item, f.order.id));
  }));

  app.post("/v2/payments/captures/:id/refund", route(async (c, lk: Lks) => {
    const f = findCapture(lk.state, c.req.param("id"));
    if (!f) throw notFound();
    const reqId = c.req.header("paypal-request-id");
    const replay = idemGet(lk.state, `refund:${f.item.id}`, reqId);
    if (replay) return json(replay.body, replay.status);
    const refund = refundCapture(lk, f, await readBody(c));
    const view = refundView(lk, refund, f.item.id);
    const reply = wanted(c) ? view : { id: view.id, status: view.status, links: view.links };
    idemSet(lk.state, `refund:${f.item.id}`, reqId, { status: 201, body: reply });
    const full = f.item.status === "REFUNDED";
    lk.note({
      sentence: `Refunded ${pretty(refund.amount)} to ${buyerName(f.order)}${full ? " (the whole payment)" : ` of ${pretty(f.item.amount)}`}`,
      title: "Refund payment",
      idempotencyKey: reqId,
      tag: "payments",
    });
    return json(reply, 201);
  }));

  app.get("/v2/payments/refunds/:id", route((c, lk: Lks) => {
    const f = findRefund(lk.state, c.req.param("id"));
    if (!f) throw notFound();
    lk.note({ sentence: `Looked up a ${pretty(f.item.amount)} PayPal refund`, title: "Show refund", tag: "payments" });
    return json(refundView(lk, f.item, f.item._capture_id));
  }));

  app.get("/v2/payments/authorizations/:id", route((c, lk: Lks) => {
    const f = findAuthorization(lk.state, c.req.param("id"));
    if (!f) throw notFound();
    lk.note({ sentence: `Looked up a ${pretty(f.item.amount)} PayPal authorization (${String(f.item.status).toLowerCase().replace(/_/g, " ")})`, title: "Show authorization", tag: "payments" });
    return json({ ...authorizationView(lk, f.item, f.order.id), supplementary_data: { related_ids: { order_id: f.order.id } } });
  }));

  app.post("/v2/payments/authorizations/:id/capture", route(async (c, lk: Lks) => {
    const f = findAuthorization(lk.state, c.req.param("id"));
    if (!f) throw notFound();
    const reqId = c.req.header("paypal-request-id");
    const replay = idemGet(lk.state, `authcapture:${f.item.id}`, reqId);
    if (replay) return json(replay.body, replay.status);
    const capture = captureAuthorization(lk, f, await readBody(c));
    const view = standaloneCapture(lk, capture, f.order.id);
    const reply = wanted(c) ? strip(view) : { id: view.id, status: view.status, links: view.links };
    idemSet(lk.state, `authcapture:${f.item.id}`, reqId, { status: 201, body: reply });
    lk.note({ sentence: `Captured ${pretty(capture.amount)} of the ${pretty(f.item.amount)} PayPal authorization from ${buyerName(f.order)}${f.item.status === "CAPTURED" ? "" : " (some is still held)"}`, title: "Capture authorization", idempotencyKey: reqId, tag: "payments" });
    return json(reply, 201);
  }));

  app.post("/v2/payments/authorizations/:id/void", route((c, lk: Lks) => {
    const f = findAuthorization(lk.state, c.req.param("id"));
    if (!f) throw notFound();
    const auth = voidAuthorization(lk, f);
    lk.note({ sentence: `Voided the ${pretty(auth.amount)} PayPal authorization from ${buyerName(f.order)}`, title: "Void authorization", tag: "payments" });
    return wanted(c) ? json({ ...authorizationView(lk, auth, f.order.id) }) : new Response(null, { status: 204 });
  }));

  app.post("/v2/payments/authorizations/:id/reauthorize", route(async (c, lk: Lks) => {
    const f = findAuthorization(lk.state, c.req.param("id"));
    if (!f) throw notFound();
    const auth = f.item;
    if (auth.status === "VOIDED") throw issue("AUTHORIZATION_VOIDED");
    if (auth.status === "CAPTURED") throw issue("PREVIOUSLY_CAPTURED");
    const body = await readBody(c);
    if (body.amount) {
      const v = parseAmount(body.amount.value, auth.amount.currency_code, "/amount/value");
      if (v > minorOf(auth.amount)) throw issue("AUTHORIZATION_AMOUNT_EXCEEDED", { field: "/amount/value", value: String(body.amount.value) });
      auth.amount = money(v, auth.amount.currency_code);
    }
    auth.expiration_time = iso(lk.now() + 29 * DAY);
    auth.update_time = iso(lk.now());
    lk.note({ sentence: `Extended the ${pretty(auth.amount)} PayPal authorization from ${buyerName(f.order)}`, title: "Reauthorize", tag: "payments" });
    const view = authorizationView(lk, auth, f.order.id);
    return json(wanted(c) ? view : { id: view.id, status: view.status, links: view.links }, 201);
  }));
}
