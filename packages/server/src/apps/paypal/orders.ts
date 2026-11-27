/**
 * PayPal Orders v2: create, show, patch, authorize and capture.
 *
 * A buyer approves an order in a PayPal window. Lookalyke has no such window for a server-only app, so an order is
 * approved when (a) the buyer opens its `approve` link (a plain page of Lookalyke's, with Approve and Cancel), (b) a
 * trigger approves it, or (c) the `autoApprove` setting is on (it is, by default) and the order is captured or
 * authorized while still CREATED: it is approved on the spot, with a CHECKOUT.ORDER.APPROVED event, then captured.
 */
import { json, readBody, type FakeApp } from "../../define-app.js";
import { emitPayPal } from "./webhooks.js";
import { BUYERS, findOrder, type Buyer, type Lks } from "./state.js";
import { CURRENCIES, clone, compact, decimals, idemGet, idemSet, iso, issue, link, minorOf, missing, money, notFound, parseAmount, ppError, ppId, pretty, route, strip, summaryAmount, type J } from "./util.js";

const INTENTS = ["CAPTURE", "AUTHORIZE"];
const DAY = 86_400_000;
const FEE_PERCENT = 349n; // 3.49% + 49 cents, PayPal's standard US checkout rate
const FEE_FIXED = 49n;

/* ------------------------------------------------------------------ */
/* Checking an order request                                           */
/* ------------------------------------------------------------------ */

const BREAKDOWN_PLUS = ["item_total", "tax_total", "shipping", "handling", "insurance"];
const BREAKDOWN_MINUS = ["shipping_discount", "discount"];

/** Check an `amount` ({ currency_code, value, breakdown }) the way PayPal does and return it as it should be kept. */
export function checkAmount(amount: J | undefined, at: string, items?: J[]): J {
  if (!amount || typeof amount !== "object") throw missing(at);
  const cur = amount.currency_code;
  if (!cur) throw missing(`${at}/currency_code`);
  if (typeof cur !== "string" || !CURRENCIES.has(cur)) throw issue("INVALID_CURRENCY_CODE", { field: `${at}/currency_code`, value: String(cur) });
  if (amount.value === undefined || amount.value === null || amount.value === "") throw missing(`${at}/value`);
  const total = parseAmount(amount.value, cur, `${at}/value`);
  if (total <= 0n) throw issue("CANNOT_BE_ZERO_OR_NEGATIVE", { field: `${at}/value`, value: String(amount.value) });
  const out: J = { currency_code: cur, value: String(amount.value) };
  const b = amount.breakdown;
  if (b && typeof b === "object") {
    let sum = 0n;
    for (const k of [...BREAKDOWN_PLUS, ...BREAKDOWN_MINUS]) {
      if (!b[k]) continue;
      if (b[k].currency_code !== cur) throw issue("MULTI_CURRENCY_ORDER", { field: `${at}/breakdown/${k}/currency_code`, value: String(b[k].currency_code) });
      const v = parseAmount(b[k].value, cur, `${at}/breakdown/${k}/value`);
      sum += BREAKDOWN_PLUS.includes(k) ? v : -v;
    }
    if (sum !== total) throw issue("AMOUNT_MISMATCH", { field: `${at}/value`, value: String(amount.value) });
    out.breakdown = clone(b);
  }
  if (items?.length) {
    if (!b?.item_total) throw issue("ITEM_TOTAL_REQUIRED", { field: `${at}/breakdown/item_total`, value: "" });
    const want = items.reduce((n, it, j) => {
      if (!it.unit_amount) throw missing(`${at.replace(/\/amount$/, "")}/items/${j}/unit_amount`);
      return n + parseAmount(it.unit_amount.value, cur, `${at.replace(/\/amount$/, "")}/items/${j}/unit_amount/value`) * BigInt(Math.max(0, Math.floor(Number(it.quantity ?? 1))));
    }, 0n);
    if (want !== parseAmount(b.item_total.value, cur, `${at}/breakdown/item_total/value`)) throw issue("ITEM_TOTAL_MISMATCH", { field: `${at}/breakdown/item_total/value`, value: String(b.item_total.value) });
  }
  return out;
}

function buildUnits(body: J): J[] {
  if (body.purchase_units === undefined || body.purchase_units === null) throw missing("/purchase_units");
  if (!Array.isArray(body.purchase_units) || !body.purchase_units.length) throw issue("INVALID_ARRAY_MIN_ITEMS", { field: "/purchase_units", value: "" });
  const units: J[] = body.purchase_units;
  const seen = new Set<string>();
  let currency: string | null = null;
  return units.map((u, i) => {
    const at = `/purchase_units/${i}`;
    if (!u || typeof u !== "object") throw missing(at);
    if (units.length > 1 && !u.reference_id) throw issue("REFERENCE_ID_REQUIRED", { field: `${at}/reference_id`, value: "" });
    const ref = String(u.reference_id ?? "default");
    if (seen.has(ref)) throw issue("DUPLICATE_REFERENCE_ID", { field: `${at}/reference_id`, value: ref });
    seen.add(ref);
    for (const [k, max] of [["description", 127], ["custom_id", 255], ["invoice_id", 127], ["soft_descriptor", 22]] as const) {
      if (typeof u[k] === "string" && u[k].length > max) throw issue("INVALID_STRING_LENGTH", { field: `${at}/${k}`, value: u[k] });
    }
    const amount = checkAmount(u.amount, `${at}/amount`, Array.isArray(u.items) ? u.items : undefined);
    if (currency && currency !== amount.currency_code) throw issue("MULTI_CURRENCY_ORDER", { field: `${at}/amount/currency_code`, value: amount.currency_code });
    currency = amount.currency_code;
    return compact({
      reference_id: ref,
      amount,
      payee: u.payee?.email_address || u.payee?.merchant_id ? u.payee : undefined,
      description: u.description,
      custom_id: u.custom_id,
      invoice_id: u.invoice_id,
      soft_descriptor: u.soft_descriptor,
      items: Array.isArray(u.items) ? clone(u.items) : undefined,
      shipping: u.shipping ? clone(u.shipping) : undefined,
      payment_instruction: u.payment_instruction ? clone(u.payment_instruction) : undefined,
    });
  });
}

/* ------------------------------------------------------------------ */
/* How an order looks                                                  */
/* ------------------------------------------------------------------ */

const orderPath = (lk: Lks, id: string) => `${lk.appUrl}/v2/checkout/orders/${id}`;
const approveUrl = (lk: Lks, id: string) => `${lk.appUrl}/checkoutnow?token=${id}&sb=${encodeURIComponent(lk.sandbox.id)}`;

export function orderLinks(lk: Lks, o: J): J[] {
  const self = orderPath(lk, o.id);
  const out = [link(self, "self")];
  if (o.status === "CREATED") out.push(link(approveUrl(lk, o.id), "approve"));
  else if (o.status === "PAYER_ACTION_REQUIRED") out.push(link(approveUrl(lk, o.id), "payer-action"));
  if (o.status === "CREATED" || o.status === "APPROVED" || o.status === "PAYER_ACTION_REQUIRED") {
    out.push(link(self, "update", "PATCH"));
    out.push(link(`${self}/${o.intent === "AUTHORIZE" ? "authorize" : "capture"}`, o.intent === "AUTHORIZE" ? "authorize" : "capture", "POST"));
  }
  return out;
}

/** `up` is what the capture came from: the authorization it was captured from (as in PayPal's capture-authorization samples), else the order. */
export const captureLinks = (lk: Lks, c: J, orderId: string) => [
  link(`${lk.appUrl}/v2/payments/captures/${c.id}`, "self"),
  link(`${lk.appUrl}/v2/payments/captures/${c.id}/refund`, "refund", "POST"),
  link(c._auth_id ? `${lk.appUrl}/v2/payments/authorizations/${c._auth_id}` : orderPath(lk, orderId), "up"),
];
export const authorizationLinks = (lk: Lks, a: J, orderId: string) => {
  const self = `${lk.appUrl}/v2/payments/authorizations/${a.id}`;
  const open = a.status === "CREATED" || a.status === "PARTIALLY_CAPTURED";
  return [link(self, "self"), ...(open ? [link(`${self}/capture`, "capture", "POST"), link(`${self}/void`, "void", "POST"), link(`${self}/reauthorize`, "reauthorize", "POST")] : []), link(orderPath(lk, orderId), "up")];
};
export const refundLinks = (lk: Lks, r: J, captureId: string) => [link(`${lk.appUrl}/v2/payments/refunds/${r.id}`, "self"), link(`${lk.appUrl}/v2/payments/captures/${captureId}`, "up")];

/** A capture, authorization or refund as PayPal shows it on its own: with the order it belongs to and its links. */
export const captureView = (lk: Lks, c: J, orderId: string): J => ({ ...strip(c), links: captureLinks(lk, c, orderId) });
export const standaloneCapture = (lk: Lks, c: J, orderId: string): J => ({ ...captureView(lk, c, orderId), supplementary_data: { related_ids: { order_id: orderId } } });
export const authorizationView = (lk: Lks, a: J, orderId: string): J => ({ ...strip(a), links: authorizationLinks(lk, a, orderId) });
export const refundView = (lk: Lks, r: J, captureId: string): J => ({ ...strip(r), links: refundLinks(lk, r, captureId) });

/** The whole order, with each capture, authorization and refund carrying its links. */
export function orderView(lk: Lks, o: J): J {
  const v = strip(o);
  for (const u of v.purchase_units ?? []) {
    const p = u.payments;
    if (!p) continue;
    if (p.captures) p.captures = p.captures.map((c: J) => ({ ...c, links: captureLinks(lk, c, o.id) }));
    if (p.authorizations) p.authorizations = p.authorizations.map((a: J) => ({ ...a, links: authorizationLinks(lk, a, o.id) }));
    if (p.refunds) p.refunds = p.refunds.map((r: J) => ({ ...r, links: refundLinks(lk, r, (o.purchase_units.flatMap((x: J) => x.payments?.refunds ?? []).find((x: J) => x.id === r.id)?._capture_id as string) ?? "") }));
  }
  const { id, intent, status, payment_source, payer, purchase_units, create_time, update_time } = v;
  return compact({ id, intent, status, payment_source, payer, purchase_units, create_time, update_time, links: orderLinks(lk, o) });
}

const minimal = (lk: Lks, o: J): J => ({ id: o.id, status: o.status, links: orderLinks(lk, o) });

/**
 * What capture and authorize answer unless `Prefer: return=representation` is sent ("By default, the response is
 * minimal", Orders v2 reference). PayPal's samples for it carry id, status, payment_source, payer, links and, for each
 * purchase unit, only reference_id, shipping and payments: no intent, no amounts, no items, no times.
 */
function settled(lk: Lks, o: J): J {
  const v = orderView(lk, o);
  return compact({
    id: v.id,
    status: v.status,
    payment_source: v.payment_source,
    purchase_units: (v.purchase_units ?? []).map((u: J) => compact({ reference_id: u.reference_id, shipping: u.shipping, payments: u.payments })),
    payer: v.payer,
    links: v.links,
  });
}

/* ------------------------------------------------------------------ */
/* What happens to an order                                            */
/* ------------------------------------------------------------------ */

export interface OrderInput {
  intent: string;
  purchase_units: J[];
  payment_source?: J;
  application_context?: J;
  payer?: J;
  processing_instruction?: string;
}

/** Make an order from a request body (also used by triggers and seeds). */
export function createOrder(lk: Lks, body: J, opts: { at?: number } = {}): J {
  if (body.intent === undefined || body.intent === null || body.intent === "") throw missing("/intent");
  if (!INTENTS.includes(String(body.intent))) throw issue("INVALID_PARAMETER_VALUE", { field: "/intent", value: String(body.intent) });
  const units = buildUnits(body);
  if (units.length > 1 && body.intent === "AUTHORIZE") throw ppError("UNPROCESSABLE_ENTITY", [{ issue: "UNSUPPORTED_INTENT", description: "`intent=AUTHORIZE` is not supported for multiple purchase units. Only `intent=CAPTURE` is supported." }]);
  const now = opts.at ?? lk.now();
  const wantsPayerAction = !!body.payment_source?.paypal;
  const order: J = compact({
    id: ppId(),
    intent: body.intent,
    status: wantsPayerAction ? "PAYER_ACTION_REQUIRED" : "CREATED",
    processing_instruction: body.processing_instruction,
    purchase_units: units.map((u) => ({ ...u, payee: u.payee ?? { email_address: lk.state.merchant.email, merchant_id: lk.state.merchant.merchant_id } })),
    create_time: iso(now),
    // Working fields: where to send the buyer back to, and what shipping the buyer may choose.
    _return_url: body.payment_source?.paypal?.experience_context?.return_url ?? body.application_context?.return_url,
    _cancel_url: body.payment_source?.paypal?.experience_context?.cancel_url ?? body.application_context?.cancel_url,
    _shipping_preference: body.payment_source?.paypal?.experience_context?.shipping_preference ?? body.application_context?.shipping_preference,
    _brand: body.payment_source?.paypal?.experience_context?.brand_name ?? body.application_context?.brand_name,
  });
  lk.state.orders.push(order);
  return order;
}

const wantsShipping = (o: J, unit: J) => o._shipping_preference !== "NO_SHIPPING" && !(unit.items?.length && unit.items.every((i: J) => i.category === "DIGITAL_GOODS"));

const payerOf = (b: Buyer) => ({ name: { given_name: b.given_name, surname: b.surname }, email_address: b.email, payer_id: b.payer_id, address: { country_code: b.address.country_code } });

/** The buyer approves: the order is APPROVED and carries who they are (and where to ship, unless it needs no shipping). */
export function approveOrder(lk: Lks, order: J, opts: { buyer?: Buyer; silent?: boolean } = {}): boolean {
  if (order.status !== "CREATED" && order.status !== "PAYER_ACTION_REQUIRED") return false;
  const b = opts.buyer ?? BUYERS[0]!;
  order.status = "APPROVED";
  order.payer = payerOf(b);
  order.payment_source = { paypal: { email_address: b.email, account_id: b.payer_id, name: { given_name: b.given_name, surname: b.surname }, address: { country_code: b.address.country_code } } };
  for (const u of order.purchase_units) {
    if (!u.shipping && wantsShipping(order, u)) u.shipping = { name: { full_name: `${b.given_name} ${b.surname}` }, address: clone(b.address) };
  }
  order.update_time = iso(lk.now());
  if (!opts.silent) emitPayPal(lk, "CHECKOUT.ORDER.APPROVED", "checkout-order", orderView(lk, order), "An order has been approved by buyer");
  return true;
}

export function capturedFee(amount: bigint, currency: string): bigint {
  const fee = (amount * FEE_PERCENT + 5000n) / 10000n + (decimals(currency) ? FEE_FIXED : 0n);
  return fee > amount ? amount : fee;
}

export function breakdown(amount: bigint, currency: string): J {
  const fee = capturedFee(amount, currency);
  return { gross_amount: money(amount, currency), paypal_fee: money(fee, currency), net_amount: money(amount - fee, currency) };
}

/** Build a capture of `amount` for a purchase unit. */
export function makeCapture(unit: J, amount: bigint, currency: string, now: number, extra: J = {}): J {
  return compact({
    id: ppId(),
    status: "COMPLETED",
    amount: money(amount, currency),
    final_capture: true,
    seller_protection: { status: "ELIGIBLE", dispute_categories: ["ITEM_NOT_RECEIVED", "UNAUTHORIZED_TRANSACTION"] },
    seller_receivable_breakdown: breakdown(amount, currency),
    invoice_id: unit.invoice_id,
    custom_id: unit.custom_id,
    create_time: iso(now),
    update_time: iso(now),
    ...extra,
  });
}

const addTo = (unit: J, kind: "captures" | "authorizations" | "refunds", item: J) => {
  unit.payments ??= {};
  (unit.payments[kind] ??= []).push(item);
};

function checkCapturable(order: J, action: "capture" | "authorize") {
  const wrongIntent = (order.intent === "AUTHORIZE") !== (action === "authorize");
  // PayPal words this one by direction: the Orders reference's 422 sample for capturing an AUTHORIZE order, and the
  // error list's text for authorizing a CAPTURE order (the one in ISSUES).
  if (wrongIntent && action === "capture") {
    throw ppError("UNPROCESSABLE_ENTITY", [{ location: "body", issue: "ACTION_DOES_NOT_MATCH_INTENT", description: "The order was created with an intent of `AUTHORIZE`. To complete authorization, use `/v2/checkout/orders/{order_id}/authorize`. Or, alternately create an order with an intent of `CAPTURE`." }]);
  }
  if (wrongIntent) throw issue("ACTION_DOES_NOT_MATCH_INTENT");
  if (order.status === "COMPLETED") throw issue(action === "authorize" ? "ORDER_ALREADY_AUTHORIZED" : "ORDER_ALREADY_CAPTURED");
  if (order.status === "VOIDED") throw ppError("UNPROCESSABLE_ENTITY", [{ issue: "ORDER_ALREADY_COMPLETED", description: "The order was voided." }]);
}

/** Approve on the spot if the setting allows it (or the request brought a payment source); otherwise the buyer has not approved. */
function ensureApproved(lk: Lks, order: J, body: J) {
  if (order.status === "APPROVED") return false;
  const sourced = !!body?.payment_source && Object.keys(body.payment_source).length > 0;
  if (sourced || lk.settings.autoApprove !== false) return approveOrder(lk, order, { buyer: BUYERS[0] });
  const e = issue("ORDER_NOT_APPROVED");
  e.meta = { setting: `The buyer hasn't approved this order, and auto-approve is off in the PayPal settings. Open the order's approve link, or turn auto-approve on.` };
  throw e;
}

/** If the setting says the next capture is declined, it is (once). */
function maybeDecline(lk: Lks) {
  if (lk.settings.nextCapture === "declined") {
    lk.settings.nextCapture = "completed";
    const e = issue("INSTRUMENT_DECLINED");
    e.meta = { setting: "The next capture was set to be declined in the PayPal settings. It goes back to completing after this one." };
    throw e;
  }
}

/** Capture an approved order (approving it first if the setting says so). Sends the events unless `silent`. */
export function captureOrder(lk: Lks, order: J, body: J, opts: { silent?: boolean; at?: number; ignoreSetting?: boolean } = {}): J {
  checkCapturable(order, "capture");
  if (!opts.ignoreSetting) maybeDecline(lk);
  ensureApproved(lk, order, body);
  const now = opts.at ?? lk.now();
  for (const u of order.purchase_units) {
    const cur = u.amount.currency_code;
    addTo(u, "captures", makeCapture(u, minorOf(u.amount), cur, now, { _order_id: order.id }));
  }
  order.status = "COMPLETED";
  order.update_time = iso(now);
  if (!opts.silent) {
    for (const u of order.purchase_units) for (const c of u.payments.captures) emitPayPal(lk, "PAYMENT.CAPTURE.COMPLETED", "capture", standaloneCapture(lk, c, order.id), `Payment completed for ${summaryAmount(c.amount)}`);
    // "CHECKOUT.ORDER.COMPLETED: A checkout order is processed. Note: For use by marketplaces and platforms only."
    // (developer.paypal.com/api/rest/webhooks/event-names). An ordinary merchant app gets PAYMENT.CAPTURE.COMPLETED.
    if (lk.settings.platformEvents === true) emitPayPal(lk, "CHECKOUT.ORDER.COMPLETED", "checkout-order", orderView(lk, order), "A checkout order is processed");
  }
  return order;
}

export function authorizeOrder(lk: Lks, order: J, body: J, opts: { silent?: boolean; at?: number } = {}): J {
  checkCapturable(order, "authorize");
  maybeDecline(lk);
  ensureApproved(lk, order, body);
  const now = opts.at ?? lk.now();
  for (const u of order.purchase_units) {
    const cur = u.amount.currency_code;
    addTo(u, "authorizations", compact({
      id: ppId(),
      status: "CREATED",
      amount: money(minorOf(u.amount), cur),
      invoice_id: u.invoice_id,
      custom_id: u.custom_id,
      seller_protection: { status: "ELIGIBLE", dispute_categories: ["ITEM_NOT_RECEIVED", "UNAUTHORIZED_TRANSACTION"] },
      expiration_time: iso(now + 29 * DAY),
      create_time: iso(now),
      update_time: iso(now),
      _order_id: order.id,
      _captured: "0",
    }));
  }
  order.status = "COMPLETED";
  order.update_time = iso(now);
  if (!opts.silent) for (const u of order.purchase_units) for (const a of u.payments.authorizations) emitPayPal(lk, "PAYMENT.AUTHORIZATION.CREATED", "authorization", { ...authorizationView(lk, a, order.id), supplementary_data: { related_ids: { order_id: order.id } } }, `A payment authorization was created for ${summaryAmount(a.amount)}`);
  return order;
}

/** Who paid, for Activity: "Dana Whitfield". */
export const buyerName = (o: J): string => {
  const n = o.payer?.name;
  return n ? `${n.given_name} ${n.surname}` : "the buyer";
};

/** The total of an order's purchase units, for sentences ("$350.00"). */
export function orderTotal(o: J): string {
  const units: J[] = o.purchase_units ?? [];
  if (units.length === 1) return pretty(units[0]!.amount);
  const cur = units[0]?.amount.currency_code ?? "USD";
  return pretty(money(units.reduce((n, u) => n + minorOf(u.amount), 0n), cur));
}

/* ------------------------------------------------------------------ */
/* Patching                                                            */
/* ------------------------------------------------------------------ */

/** `/purchase_units/@reference_id=='default'/amount` or `/purchase_units/0/amount` -> the unit and the rest of the path. */
function unitFor(order: J, path: string): { unit: J; rest: string[] } | null {
  const m = /^\/purchase_units\/(?:@reference_id=='([^']*)'|(\d+))(\/.*)?$/.exec(path);
  if (!m) return null;
  const unit = m[1] !== undefined ? order.purchase_units.find((u: J) => u.reference_id === m[1]) : order.purchase_units[Number(m[2])];
  if (!unit) throw issue("REFERENCE_ID_NOT_FOUND", { field: path, value: m[1] ?? m[2] ?? "" });
  return { unit, rest: (m[3] ?? "").split("/").filter(Boolean) };
}

export function patchOrder(order: J, ops: unknown) {
  if (!Array.isArray(ops) || !ops.length) throw missing("/");
  if (order.status === "COMPLETED") throw issue("ORDER_ALREADY_COMPLETED");
  for (const [i, op] of (ops as J[]).entries()) {
    const at = `/${i}`;
    if (!op || typeof op !== "object" || !["add", "replace", "remove"].includes(op.op)) throw issue("INVALID_PARAMETER_VALUE", { field: `${at}/op`, value: String(op?.op ?? "") });
    if (typeof op.path !== "string" || !op.path) throw issue("PATCH_PATH_REQUIRED", { field: `${at}/path`, value: "" });
    if (op.op !== "remove" && op.value === undefined) throw issue("PATCH_VALUE_REQUIRED", { field: `${at}/value`, value: "" });
    if (op.path === "/intent") throw issue("CANNOT_MODIFY_INTENT", { field: op.path, value: String(op.value ?? "") });
    const hit = unitFor(order, op.path);
    if (!hit) throw issue("FIELD_NOT_PATCHABLE", { field: op.path, value: "" });
    const { unit, rest } = hit;
    const [head, ...tail] = rest;
    if (head === "amount" && !tail.length) {
      if (op.op === "remove") throw issue("FIELD_NOT_PATCHABLE", { field: op.path, value: "" });
      // The Orders reference lists `purchase_units[].amount` as replace only; an amount is always there already.
      if (op.op === "add") throw issue("INVALID_PATCH_OPERATION", { field: `${at}/op`, value: "add" });
      unit.amount = checkAmount(op.value, `${at}/value`, unit.items);
    } else if (head && ["description", "custom_id", "invoice_id", "soft_descriptor"].includes(head) && !tail.length) {
      if (op.op === "remove") delete unit[head];
      else unit[head] = op.value;
    } else if (head === "shipping" && tail[0] === "address") {
      unit.shipping ??= {};
      if (op.op === "remove") delete unit.shipping.address;
      else unit.shipping.address = clone(op.value);
    } else if (head === "shipping" && tail[0] === "name") {
      unit.shipping ??= {};
      unit.shipping.name = clone(op.value);
    } else if (head === "items" && !tail.length) {
      unit.items = op.op === "remove" ? undefined : clone(op.value);
    } else throw issue("FIELD_NOT_PATCHABLE", { field: op.path, value: "" });
  }
  // Amounts and items have to still agree after the change.
  for (const [j, u] of order.purchase_units.entries()) checkAmount(u.amount, `/purchase_units/${j}/amount`, u.items);
}

/* ------------------------------------------------------------------ */
/* Routes                                                              */
/* ------------------------------------------------------------------ */

type Headed = { req: { header(n: string): string | undefined } };
const prefersRepresentation = (c: Headed) => /return=representation/i.test(c.req.header("prefer") ?? "");

/**
 * A repeated PayPal-Request-Id. The Orders reference: "A successful response to an idempotent request returns the HTTP
 * `200 OK` status code", and the idempotency page: "PayPal provides the status of a request at the current time and not
 * the status of the original request." So the order is shown as it is now, in the form this request asks for, with 200.
 */
function replayed(lk: Lks, c: Headed, scope: string, reqId: string | undefined, short: (lk: Lks, o: J) => J): Response | null {
  const hit = idemGet(lk.state, scope, reqId);
  if (!hit) return null;
  const order = hit.ref ? findOrder(lk.state, hit.ref) : undefined;
  if (!order) return json(hit.body, hit.status); // kept from before orders were remembered by id
  return json(prefersRepresentation(c) ? orderView(lk, order) : short(lk, order), 200);
}

export function mountOrders(app: FakeApp) {
  app.post("/v2/checkout/orders", route(async (c, lk: Lks) => {
    const body = await readBody(c);
    const reqId = c.req.header("paypal-request-id");
    const replay = replayed(lk, c, "order", reqId, minimal);
    if (replay) return replay;
    const order = createOrder(lk, body);
    const reply = prefersRepresentation(c) ? orderView(lk, order) : minimal(lk, order);
    idemSet(lk.state, "order", reqId, { status: 201, body: reply, ref: order.id });
    lk.note({ sentence: `Created a ${orderTotal(order)} PayPal order (${order.status === "CREATED" ? "waiting for the buyer to approve" : "waiting for the buyer"})`, title: "Create order", idempotencyKey: reqId, tag: "payments" });
    return json(reply, 201);
  }));

  app.get("/v2/checkout/orders/:id", route((c, lk: Lks) => {
    const order = findOrder(lk.state, c.req.param("id"));
    if (!order) throw notFound();
    lk.note({ sentence: `Looked up a ${orderTotal(order)} PayPal order (${order.status.toLowerCase().replace(/_/g, " ")})`, title: "Show order", tag: "payments" });
    return json(orderView(lk, order));
  }));

  app.patch("/v2/checkout/orders/:id", route(async (c, lk: Lks) => {
    const order = findOrder(lk.state, c.req.param("id"));
    if (!order) throw notFound();
    patchOrder(order, await readBody(c));
    order.update_time = iso(lk.now());
    lk.note({ sentence: `Changed a PayPal order (now ${orderTotal(order)})`, title: "Update order", tag: "payments" });
    return new Response(null, { status: 204 });
  }));

  app.post("/v2/checkout/orders/:id/capture", route(async (c, lk: Lks) => {
    const order = findOrder(lk.state, c.req.param("id"));
    if (!order) throw notFound();
    const reqId = c.req.header("paypal-request-id");
    const replay = replayed(lk, c, `capture:${order.id}`, reqId, settled);
    if (replay) return replay;
    const wasCreated = order.status === "CREATED" || order.status === "PAYER_ACTION_REQUIRED";
    captureOrder(lk, order, await readBody(c));
    const reply = prefersRepresentation(c) ? orderView(lk, order) : settled(lk, order);
    idemSet(lk.state, `capture:${order.id}`, reqId, { status: 201, body: reply, ref: order.id });
    lk.note({ sentence: `Took a ${orderTotal(order)} PayPal payment from ${buyerName(order)}${wasCreated ? " (approved automatically)" : ""}`, title: `Capture ${buyerName(order)}`, idempotencyKey: reqId, tag: "payments" });
    return json(reply, 201);
  }));

  app.post("/v2/checkout/orders/:id/authorize", route(async (c, lk: Lks) => {
    const order = findOrder(lk.state, c.req.param("id"));
    if (!order) throw notFound();
    const reqId = c.req.header("paypal-request-id");
    const replay = replayed(lk, c, `authorize:${order.id}`, reqId, settled);
    if (replay) return replay;
    authorizeOrder(lk, order, await readBody(c));
    const reply = prefersRepresentation(c) ? orderView(lk, order) : settled(lk, order);
    idemSet(lk.state, `authorize:${order.id}`, reqId, { status: 201, body: reply, ref: order.id });
    lk.note({ sentence: `Held ${orderTotal(order)} on ${buyerName(order)}'s PayPal account (authorized, not captured yet)`, title: `Authorize ${buyerName(order)}`, idempotencyKey: reqId, tag: "payments" });
    return json(reply, 201);
  }));
}
