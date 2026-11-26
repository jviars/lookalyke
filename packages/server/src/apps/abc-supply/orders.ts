/**
 * Orders: place, read, list, change and cancel.
 *
 *   POST   /api/order/v2/orders          place an order (Delivery or Pickup) -> 201, status "Received"
 *   GET    /api/order/v2/orders/:id      by order number
 *   GET    /api/order/v2/orders          newest first; status, purchaseOrder, branchNumber, deliveryService; paged
 *   PUT    /api/order/v2/orders/:id      change it while it is Received
 *   DELETE /api/order/v2/orders/:id      cancel it while it is Received
 *
 * An order moves Received -> Confirmed -> Scheduled -> Delivered by itself, a few minutes apart (every request catches up
 * whatever is due), or at once from the "An order is delivered" trigger. A repeated requestId gives back the same order.
 */
import { json, lkOf, type FakeApp, type FakeContext, type Lk } from "../../define-app.js";
import { findBranch, findItem, money, priceFor, stockAt } from "./data.js";
import { branchIn, indexOf } from "./catalog.js";
import { need } from "./oauth.js";
import { ACCOUNT, STATUS_FLOW, TAX_RATE, type AbcState, type OrderLine, type OrderRec, type OrderStatus, type ShipTo } from "./state.js";
import { abcError, dayOf, isObj, iso, jsonBody, orderDelay, paged, plural, Problems, str, type FieldError, say } from "./util.js";

const MIN = 60_000;
const round2 = (n: number) => Math.round(n * 100) / 100;

/* ---------------------------------------------------------------------------------------------------------------- */
/* how an order looks                                                                                               */
/* ---------------------------------------------------------------------------------------------------------------- */

export function totalsOf(lines: OrderLine[]) {
  const subtotal = round2(lines.reduce((n, l) => n + l.extendedPrice, 0));
  const tax = round2(subtotal * TAX_RATE);
  return { subtotal, tax, total: round2(subtotal + tax) };
}

export function formatOrder(o: OrderRec) {
  return {
    orderNumber: o.orderNumber,
    requestId: o.requestId,
    purchaseOrder: o.purchaseOrder,
    status: o.status,
    branchNumber: o.branchNumber,
    branchName: findBranch(o.branchNumber)?.name ?? null,
    accountNumber: o.accountNumber,
    deliveryService: o.deliveryService,
    requestedDate: o.requestedDate,
    scheduledDate: o.scheduledDate,
    shipTo: o.shipTo,
    comments: o.comments,
    lines: o.lines,
    totals: totalsOf(o.lines),
    createdDate: iso(o.createdAt),
    lastModifiedDate: iso(o.modifiedAt),
    statusHistory: o.history.map((h) => ({ status: h.status, date: iso(h.at) })),
  };
}

/** "order 1124000417 (PO DW-0415)": what Activity calls an order. */
export const orderLabel = (o: OrderRec) => `order ${o.orderNumber}${o.purchaseOrder ? ` (PO ${o.purchaseOrder})` : ""}`;

/* ---------------------------------------------------------------------------------------------------------------- */
/* the life of an order                                                                                             */
/* ---------------------------------------------------------------------------------------------------------------- */

function applyStatus(o: OrderRec, status: OrderStatus, at: number) {
  o.status = status;
  o.modifiedAt = at;
  o.history.push({ status, at });
  if (status === "Scheduled") o.scheduledDate = o.requestedDate;
}

/** Everything that is already due happens now (called at the start of each request, trigger and panel read). */
export function settle(lk: Lk<AbcState>) {
  const now = lk.now();
  for (const o of lk.state.orders) {
    while (o.steps[0] && o.steps[0].due <= now) {
      const step = o.steps.shift()!;
      applyStatus(o, step.status, step.due);
    }
  }
}

/** Moves an order on: one step, or all the way to `to`. Statuses passed on the way are recorded. Null if it can't move. */
export function advance(lk: Lk<AbcState>, o: OrderRec, to?: OrderStatus): OrderStatus[] | null {
  if (o.status === "Cancelled") return null;
  const from = STATUS_FLOW.indexOf(o.status);
  const target = to ? STATUS_FLOW.indexOf(to) : from + 1;
  if (from < 0 || target <= from || target >= STATUS_FLOW.length) return null;
  const moved = STATUS_FLOW.slice(from + 1, target + 1);
  const now = lk.now();
  moved.forEach((s, i) => applyStatus(o, s, now - (moved.length - 1 - i) * 1000));
  o.steps = [];
  return moved;
}

/** What an order does by itself after it is placed: confirmed in 2 minutes, scheduled in 6, delivered in 20. */
const plan = (now: number): OrderRec["steps"] => [
  { status: "Confirmed", due: now + orderDelay(2 * MIN) },
  { status: "Scheduled", due: now + orderDelay(6 * MIN) },
  { status: "Delivered", due: now + orderDelay(20 * MIN) },
];

/* ---------------------------------------------------------------------------------------------------------------- */
/* reading a request                                                                                                */
/* ---------------------------------------------------------------------------------------------------------------- */

function readLines(lk: Lk<AbcState>, raw: unknown, branchNumber: string, problems: Problems): OrderLine[] | null {
  if (!Array.isArray(raw) || raw.length === 0) {
    problems.add("lines", "must contain at least one line");
    return null;
  }
  if (raw.length > 100) {
    problems.add("lines", "must contain no more than 100 lines");
    return null;
  }
  const branch = findBranch(branchNumber)!;
  const before = problems.list.length;
  const out: OrderLine[] = [];
  raw.forEach((r: unknown, i: number) => {
    const line = isObj(r) ? r : {};
    const at = `lines[${i}]`;
    const itemNumber = str(line.itemNumber);
    const uom = str(line.uom).toUpperCase();
    const quantity = Number(line.quantity);
    if (!itemNumber) return void problems.add(`${at}.itemNumber`, "is required");
    const item = findItem(itemNumber);
    if (!item) return void problems.add(`${at}.itemNumber`, `Item ${itemNumber} was not found`);
    if (stockAt(item, branch) === null) return void problems.add(`${at}.itemNumber`, `Item ${item.itemNumber} is not stocked at the ${branch.name} branch`);
    if (!uom) problems.add(`${at}.uom`, "is required");
    else if (!item.uoms.some((u) => u.code === uom)) problems.add(`${at}.uom`, `Unit of measure ${uom} is not available for ${item.itemNumber}. Use ${item.uoms.map((u) => u.code).join(", ")}.`);
    if (!Number.isFinite(quantity) || quantity <= 0) problems.add(`${at}.quantity`, "must be greater than 0");
    else if (quantity > 100000) problems.add(`${at}.quantity`, "must be 100000 or less");
    const unit = uom ? priceFor(item, branch, uom, indexOf(lk.state, item.itemNumber)) : null;
    if (unit === null || !Number.isFinite(quantity) || quantity <= 0) return;
    out.push({ id: str(line.id) || String(i + 1), itemNumber: item.itemNumber, description: item.description, quantity, uom, unitPrice: unit, extendedPrice: round2(unit * quantity), status: "Valid" });
  });
  return problems.list.length > before ? null : out;
}

function readShipTo(raw: unknown, problems: Problems): ShipTo | null {
  if (!isObj(raw)) {
    problems.add("shipTo", "is required for a Delivery");
    return null;
  }
  const line1 = str(raw.addressLine1);
  const city = str(raw.city);
  const state = str(raw.state).toUpperCase();
  const zip = str(raw.postalCode);
  const before = problems.list.length;
  if (!line1) problems.add("shipTo.addressLine1", "is required");
  if (!city) problems.add("shipTo.city", "is required");
  if (!/^[A-Z]{2}$/.test(state)) problems.add("shipTo.state", "must be a 2-letter state code");
  if (!/^\d{5}(-\d{4})?$/.test(zip)) problems.add("shipTo.postalCode", "must be a 5-digit ZIP or ZIP+4");
  if (problems.list.length > before) return null;
  return { name: str(raw.name) || null, addressLine1: line1, addressLine2: str(raw.addressLine2) || null, city, state, postalCode: zip };
}

const serviceOf = (raw: unknown): "Delivery" | "Pickup" | null => {
  const v = str(raw).toLowerCase();
  return v === "delivery" ? "Delivery" : v === "pickup" ? "Pickup" : null;
};

function checkDate(lk: Lk<AbcState>, raw: unknown, problems: Problems): string | null {
  const v = str(raw);
  if (!v) return void problems.add("requestedDate", "is required"), null;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(v) || !Number.isFinite(Date.parse(`${v}T00:00:00Z`))) return void problems.add("requestedDate", "must be a date like 2026-05-18"), null;
  if (v < dayOf(lk.now())) return void problems.add("requestedDate", "must not be in the past"), null;
  return v;
}

const refuse = (lk: Lk<AbcState>, title: string, sentence: string, problems: FieldError[]) =>
  say(lk, { sentence, title, why: { text: problems.map((p) => `${p.field} ${p.message}`).join("; ").slice(0, 300), linkLabel: "See Connect", to: "/services/abc-supply" }, attention: true });

/* ---------------------------------------------------------------------------------------------------------------- */
/* routes                                                                                                           */
/* ---------------------------------------------------------------------------------------------------------------- */

async function createOrder(c: FakeContext): Promise<Response> {
  const lk = lkOf<AbcState>(c);
  const st = lk.state;
  const denied = need(c, "order.write");
  if (denied) return denied;
  const read = await jsonBody(c);
  if ("error" in read) return read.error;
  const body = read.body;

  const requestId = str(body.requestId) || null;
  if (requestId && st.requestIds[requestId]) {
    const again = st.orders.find((o) => o.orderNumber === st.requestIds[requestId]);
    if (again) {
      say(lk, { sentence: `Sent back ${orderLabel(again)}, which this requestId already placed`, title: "Place an order", idempotencyKey: requestId });
      return json(formatOrder(again), 200, { location: `${lk.appUrl}/api/order/v2/orders/${again.orderNumber}` });
    }
  }

  const problems = new Problems();
  const branch = branchIn(body.branchNumber, "branchNumber", problems);
  const po = str(body.purchaseOrder);
  if (po.length > 25) problems.add("purchaseOrder", "must be 25 characters or fewer");
  const service = serviceOf(body.deliveryService);
  if (!service) problems.add("deliveryService", body.deliveryService === undefined ? "is required" : "must be Delivery or Pickup");
  const date = checkDate(lk, body.requestedDate, problems);
  const comments = str(body.comments);
  if (comments.length > 500) problems.add("comments", "must be 500 characters or fewer");
  const shipTo = service === "Delivery" ? readShipTo(body.shipTo, problems) : null;
  const lines = branch ? readLines(lk, body.lines, branch.number, problems) : (problems.add("lines", Array.isArray(body.lines) && body.lines.length ? "can't be checked until branchNumber is valid" : "must contain at least one line"), null);
  if (problems.any || !branch || !service || !date || !lines) {
    refuse(lk, "Place an order", "ABC Supply turned down an order", problems.list);
    return problems.response();
  }

  const now = lk.now();
  const order: OrderRec = {
    orderNumber: `${branch.number}${String(++st.seq).padStart(6, "0")}`,
    requestId,
    purchaseOrder: po || null,
    branchNumber: branch.number,
    accountNumber: str(body.accountNumber) || ACCOUNT.number,
    deliveryService: service,
    requestedDate: date,
    scheduledDate: null,
    shipTo,
    comments: comments || null,
    status: "Received",
    lines,
    createdAt: now,
    modifiedAt: now,
    history: [{ status: "Received", at: now }],
    steps: plan(now),
  };
  st.orders.push(order);
  if (requestId) st.requestIds[requestId] = order.orderNumber;
  const total = totalsOf(lines).total;
  say(lk, { sentence: `Placed ${service === "Delivery" ? "a delivery" : "a pickup"} order${order.purchaseOrder ? ` ${order.purchaseOrder}` : ""} from ${branch.name} (${plural(lines.length, "line")}, ${money(total)})`, title: `Place order ${order.orderNumber}`, ...(requestId ? { idempotencyKey: requestId } : {}) });
  return json(formatOrder(order), 201, { location: `${lk.appUrl}/api/order/v2/orders/${order.orderNumber}` });
}

const notFound = (id: string) => abcError(404, `Order ${id} was not found`, [{ field: "orderNumber", message: `Order ${id} was not found` }]);

function getOrder(c: FakeContext): Response {
  const lk = lkOf<AbcState>(c);
  const denied = need(c, "order.read");
  if (denied) return denied;
  const id = c.req.param("id") ?? "";
  const o = lk.state.orders.find((x) => x.orderNumber === id);
  if (!o) {
    say(lk, { sentence: `Looked for order ${id} and ABC Supply doesn't have it`, title: `Look up order ${id}`, why: { text: "No order has that number. Order numbers come back when an order is placed.", linkLabel: "See Saved data", to: "/services/abc-supply" }, attention: true });
    return notFound(id);
  }
  say(lk, { sentence: `Looked up ${orderLabel(o)}: ${o.status}`, title: `Look up order ${o.orderNumber}` });
  return json(formatOrder(o));
}

function listOrders(c: FakeContext): Response {
  const lk = lkOf<AbcState>(c);
  const denied = need(c, "order.read");
  if (denied) return denied;
  const q = new URL(c.req.url).searchParams;
  const status = q.get("status");
  const po = q.get("purchaseOrder");
  const branch = q.get("branchNumber");
  const service = q.get("deliveryService") ? serviceOf(q.get("deliveryService")) : null;
  const problems = new Problems();
  if (status && ![...STATUS_FLOW, "Cancelled"].some((s) => s.toLowerCase() === status.toLowerCase())) problems.add("status", `must be one of ${[...STATUS_FLOW, "Cancelled"].join(", ")}`);
  if (q.get("deliveryService") && !service) problems.add("deliveryService", "must be Delivery or Pickup");
  if (problems.any) return problems.response();
  const list = [...lk.state.orders]
    .filter((o) => (!status || o.status.toLowerCase() === status.toLowerCase()) && (!po || o.purchaseOrder === po) && (!branch || o.branchNumber === branch) && (!service || o.deliveryService === service))
    .sort((a, b) => b.createdAt - a.createdAt || (a.orderNumber < b.orderNumber ? 1 : -1));
  const page = paged(c, list.map(formatOrder), "orders");
  if ("error" in page) return page.error;
  say(lk, { sentence: `Listed orders${status ? ` that are ${status}` : ""} (${plural(list.length, "order")})`, title: "List orders" });
  return json(page.body);
}

/** An order can only be changed while it is Received. */
function notChangeable(lk: Lk<AbcState>, o: OrderRec, verb: "changed" | "cancelled"): Response {
  const message = o.status === "Cancelled" ? `Order ${o.orderNumber} is already Cancelled` : `Order ${o.orderNumber} can no longer be ${verb} because it is ${o.status}. Only a Received order can be ${verb}.`;
  say(lk, {
    sentence: `ABC Supply wouldn't let ${orderLabel(o)} be ${verb}`,
    title: verb === "changed" ? `Change order ${o.orderNumber}` : `Cancel order ${o.orderNumber}`,
    why: { text: o.status === "Cancelled" ? "It was already cancelled." : `It is ${o.status}; only a Received order can be ${verb}. Orders move on by themselves a few minutes after they are placed.`, linkLabel: "See Saved data", to: "/services/abc-supply" },
    attention: true,
  });
  return abcError(409, message, [{ field: "status", message: `Order is ${o.status}` }]);
}

async function changeOrder(c: FakeContext): Promise<Response> {
  const lk = lkOf<AbcState>(c);
  const denied = need(c, "order.write");
  if (denied) return denied;
  const id = c.req.param("id") ?? "";
  const o = lk.state.orders.find((x) => x.orderNumber === id);
  if (!o) return notFound(id);
  const read = await jsonBody(c);
  if ("error" in read) return read.error;
  const body = read.body;
  if (o.status !== "Received") return notChangeable(lk, o, "changed");

  const problems = new Problems();
  if (body.branchNumber !== undefined && str(body.branchNumber) !== o.branchNumber) problems.add("branchNumber", "cannot be changed on an order");
  let po: string | null | undefined;
  if (body.purchaseOrder !== undefined) {
    const v = str(body.purchaseOrder);
    if (v.length > 25) problems.add("purchaseOrder", "must be 25 characters or fewer");
    po = v || null;
  }
  const service = body.deliveryService !== undefined ? serviceOf(body.deliveryService) : o.deliveryService;
  if (!service) problems.add("deliveryService", "must be Delivery or Pickup");
  const date = body.requestedDate !== undefined ? checkDate(lk, body.requestedDate, problems) : o.requestedDate;
  let comments: string | null | undefined;
  if (body.comments !== undefined) {
    const v = str(body.comments);
    if (v.length > 500) problems.add("comments", "must be 500 characters or fewer");
    comments = v || null;
  }
  let shipTo: ShipTo | null = o.shipTo;
  if (service === "Delivery" && (body.shipTo !== undefined || !o.shipTo)) shipTo = readShipTo(body.shipTo, problems);
  if (service === "Pickup") shipTo = null;
  const lines = body.lines !== undefined ? readLines(lk, body.lines, o.branchNumber, problems) : o.lines;
  if (problems.any || !service || !date || !lines) {
    refuse(lk, `Change order ${o.orderNumber}`, `ABC Supply turned down a change to ${orderLabel(o)}`, problems.list);
    return problems.response();
  }
  if (po !== undefined) o.purchaseOrder = po;
  if (comments !== undefined) o.comments = comments;
  o.deliveryService = service;
  o.requestedDate = date;
  o.shipTo = shipTo;
  o.lines = lines;
  o.modifiedAt = lk.now();
  say(lk, { sentence: `Changed ${orderLabel(o)} (${plural(o.lines.length, "line")}, ${money(totalsOf(o.lines).total)})`, title: `Change order ${o.orderNumber}` });
  return json(formatOrder(o));
}

function cancelOrder(c: FakeContext): Response {
  const lk = lkOf<AbcState>(c);
  const denied = need(c, "order.write");
  if (denied) return denied;
  const id = c.req.param("id") ?? "";
  const o = lk.state.orders.find((x) => x.orderNumber === id);
  if (!o) return notFound(id);
  if (o.status !== "Received") return notChangeable(lk, o, "cancelled");
  applyStatus(o, "Cancelled", lk.now());
  o.steps = [];
  say(lk, { sentence: `Cancelled ${orderLabel(o)}`, title: `Cancel order ${o.orderNumber}` });
  return json(formatOrder(o));
}

export function mountOrders(app: FakeApp) {
  app.post("/api/order/v2/orders", createOrder);
  app.get("/api/order/v2/orders/:id", getOrder);
  app.get("/api/order/v2/orders", listOrders);
  app.put("/api/order/v2/orders/:id", changeOrder);
  app.delete("/api/order/v2/orders/:id", cancelOrder);
}
