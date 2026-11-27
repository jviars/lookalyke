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

/**
 * An authorization and its reauthorizations are one hold on the buyer's money. A reauthorization is an authorization of
 * its own (a new id, `_reauth_of` the original), so what is captured or voided through one of them shows on all.
 */
const rootOf = (unit: J, auth: J): J => (auth._reauth_of ? (((unit.payments?.authorizations ?? []) as J[]).find((a) => a.id === auth._reauth_of) ?? auth) : auth);
const familyOf = (unit: J, root: J): J[] => ((unit.payments?.authorizations ?? []) as J[]).filter((a) => a.id === root.id || a._reauth_of === root.id);
/** How much is held now: the newest reauthorization's amount, else the original's. */
const heldBy = (family: J[]): bigint => minorOf(family.at(-1)!.amount);

/** Capture some or all of what an authorization holds. The error codes are the Payments v2 reference's. */
export function captureAuthorization(lk: Lks, found: Found, body: J, opts: { silent?: boolean } = {}): J {
  const { order, unit, item: auth } = found;
  const root = rootOf(unit, auth);
  const family = familyOf(unit, root);
  const cur = auth.amount.currency_code;
  if (root.status === "VOIDED") throw issue("AUTHORIZATION_VOIDED");
  if (root.status === "CAPTURED") throw issue("AUTHORIZATION_ALREADY_CAPTURED");
  if (Date.parse(root.expiration_time) < lk.now()) throw issue("AUTHORIZATION_EXPIRED");
  const held = heldBy(family);
  const captured = BigInt(root._captured ?? "0");
  const left = held - captured;
  let amount = left;
  if (body.amount !== undefined && body.amount !== null) {
    if (body.amount.currency_code !== cur) throw issue("AUTH_CAPTURE_CURRENCY_MISMATCH", { field: "/amount/currency_code", value: String(body.amount.currency_code ?? "") });
    amount = parseAmount(body.amount.value, cur, "/amount/value");
    if (amount <= 0n) throw issue("CANNOT_BE_ZERO_OR_NEGATIVE", { field: "/amount/value", value: String(body.amount.value) });
    // PayPal lets some accounts capture over the authorized amount (an overage limit); this fake stops at what is held.
    if (amount > left) throw issue("MAX_CAPTURE_AMOUNT_EXCEEDED", { field: "/amount/value", value: String(body.amount.value) });
  }
  const now = lk.now();
  const final = body.final_capture === true;
  const capture = makeCapture({ invoice_id: body.invoice_id ?? auth.invoice_id, custom_id: auth.custom_id }, amount, cur, now, { final_capture: final, _order_id: order.id, _auth_id: auth.id });
  unit.payments.captures = [...(unit.payments.captures ?? []), capture];
  for (const a of family) {
    a._captured = (captured + amount).toString();
    a.status = final || captured + amount >= held ? "CAPTURED" : "PARTIALLY_CAPTURED";
    a.update_time = iso(now);
  }
  order.update_time = iso(now);
  if (!opts.silent) emitPayPal(lk, "PAYMENT.CAPTURE.COMPLETED", "capture", standaloneCapture(lk, capture, order.id), `Payment completed for ${summaryAmount(capture.amount)}`);
  return capture;
}

export function voidAuthorization(lk: Lks, found: Found, opts: { silent?: boolean } = {}): J {
  const { order, unit, item: auth } = found;
  // "A reauthorization cannot be voided. Please void the original parent authorization."
  if (auth._reauth_of) throw issue("CANNOT_BE_VOIDED");
  if (auth.status === "VOIDED") throw issue("PREVIOUSLY_VOIDED");
  if (auth.status === "CAPTURED") throw issue("PREVIOUSLY_CAPTURED");
  // (what is still held after a partial capture can be released)
  const now = iso(lk.now());
  for (const a of familyOf(unit, auth)) {
    a.status = "VOIDED";
    a.update_time = now;
  }
  order.update_time = now;
  if (!opts.silent) emitPayPal(lk, "PAYMENT.AUTHORIZATION.VOIDED", "authorization", { ...authorizationView(lk, auth, order.id), supplementary_data: { related_ids: { order_id: order.id } } }, `A payment authorization for ${summaryAmount(auth.amount)} was voided`);
  return auth;
}

const HONOR_PERIOD = 3 * DAY;

/**
 * Reauthorize, as the Payments v2 reference describes it: allowed once the three-day honor period is over (422
 * REAUTHORIZATION_TOO_SOON before that), each reauthorization starting a new honor period of its own; the answer is a
 * new authorization (its samples show a new id), which cannot itself be reauthorized (REAUTHORIZATION_NOT_SUPPORTED);
 * the amount may go "up to 115% of the original authorized amount, not to exceed an increase of $75 USD" (the US rule,
 * used here for every buyer). The original's 29 days are not extended: "If 30 days have transpired since the date of
 * the original authorization, you must create an authorized payment instead".
 */
export function reauthorize(lk: Lks, found: Found, body: J): J {
  const { order, unit, item: auth } = found;
  if (auth._reauth_of) throw issue("REAUTHORIZATION_NOT_SUPPORTED");
  if (auth.status === "VOIDED") throw issue("AUTHORIZATION_VOIDED");
  if (auth.status === "CAPTURED") throw issue("AUTHORIZATION_ALREADY_CAPTURED");
  const family = familyOf(unit, auth);
  const now = lk.now();
  if (now - Date.parse(family.at(-1)!.create_time) < HONOR_PERIOD) throw issue("REAUTHORIZATION_TOO_SOON");
  const cur = auth.amount.currency_code;
  let amount = heldBy(family);
  if (body.amount) {
    if (body.amount.currency_code !== undefined && body.amount.currency_code !== cur) throw issue("AUTH_CURRENCY_MISMATCH", { field: "/amount/currency_code", value: String(body.amount.currency_code) });
    amount = parseAmount(body.amount.value, cur, "/amount/value");
    if (amount <= 0n) throw issue("CANNOT_BE_ZERO_OR_NEGATIVE", { field: "/amount/value", value: String(body.amount.value) });
    const original = minorOf(auth.amount);
    const byPercent = (original * 115n) / 100n;
    const byIncrease = original + 7500n;
    const most = cur === "USD" && byIncrease < byPercent ? byIncrease : byPercent;
    if (amount > most) throw issue("AUTHORIZATION_AMOUNT_EXCEEDED", { field: "/amount/value", value: String(body.amount.value) });
  }
  const again: J = compact({
    id: ppId(),
    status: auth.status,
    amount: money(amount, cur),
    invoice_id: auth.invoice_id,
    custom_id: auth.custom_id,
    seller_protection: auth.seller_protection,
    expiration_time: auth.expiration_time,
    create_time: iso(now),
    update_time: iso(now),
    _order_id: order.id,
    _captured: auth._captured ?? "0",
    _reauth_of: auth.id,
  });
  unit.payments.authorizations.push(again);
  order.update_time = iso(now);
  return again;
}

/**
 * A capture PayPal turned down after the fact (a risk review, say): the capture is DECLINED and
 * PAYMENT.CAPTURE.DECLINED is sent, the Payments v2 event ("A payment capture is declined."). PAYMENT.CAPTURE.DENIED is
 * the Payments v1 name for it (developer.paypal.com/api/rest/webhooks/event-names).
 */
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
  if (!opts.silent) emitPayPal(lk, "PAYMENT.CAPTURE.DECLINED", "capture", standaloneCapture(lk, capture, order.id), `A ${summaryAmount(capture.amount)} capture payment was declined`);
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
    // A repeated PayPal-Request-Id shows the refund it made the first time, as it is now. (Orders answer 200 to a
    // repeat; for Payments PayPal's own pages disagree between 200 and 201, so the first status is kept.)
    const replay = idemGet(lk.state, `refund:${f.item.id}`, reqId);
    const before = replay?.ref ? findRefund(lk.state, replay.ref) : undefined;
    if (replay) {
      const again = before ? refundView(lk, before.item, f.item.id) : null;
      return json(again ? (wanted(c) ? again : { id: again.id, status: again.status, links: again.links }) : replay.body, replay.status);
    }
    const refund = refundCapture(lk, f, await readBody(c));
    const view = refundView(lk, refund, f.item.id);
    const reply = wanted(c) ? view : { id: view.id, status: view.status, links: view.links };
    idemSet(lk.state, `refund:${f.item.id}`, reqId, { status: 201, body: reply, ref: refund.id });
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
    const before = replay?.ref ? findCapture(lk.state, replay.ref) : undefined;
    if (replay) {
      const again = before ? standaloneCapture(lk, before.item, f.order.id) : null;
      return json(again ? (wanted(c) ? strip(again) : { id: again.id, status: again.status, links: again.links }) : replay.body, replay.status);
    }
    const capture = captureAuthorization(lk, f, await readBody(c));
    const view = standaloneCapture(lk, capture, f.order.id);
    const reply = wanted(c) ? strip(view) : { id: view.id, status: view.status, links: view.links };
    idemSet(lk.state, `authcapture:${f.item.id}`, reqId, { status: 201, body: reply, ref: capture.id });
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
    const auth = reauthorize(lk, f, await readBody(c));
    lk.note({ sentence: `Reauthorized the PayPal hold on ${buyerName(f.order)}'s account for ${pretty(auth.amount)} (a new authorization, ${auth.id})`, title: "Reauthorize", tag: "payments" });
    const view = authorizationView(lk, auth, f.order.id);
    return json(wanted(c) ? view : { id: view.id, status: view.status, links: view.links }, 201);
  }));
}
