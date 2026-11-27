/**
 * Orders, in the shapes ABC publishes (apidocs.abcsupply.com/place-orders, /get-orders, /get-order-history):
 *
 *   POST /api/order/v2/orders                         place orders: the body is a LIST of orders, the answer is 202
 *                                                     { request: { batchId, ... }, orders: [{ requestId, confirmationNumber, message }] }
 *   GET  /api/order/v2/orders?confirmationNumber=     one order by the confirmation number Place Orders gave
 *   GET  /api/order/v2/orders/:orderNumber            one order by ABC's order number
 *   GET  /api/order/v2/orders/orderHistory            a page of the account's orders in a date range
 *
 * There is no way to change or cancel an order through ABC's API: the branch does that. Here the triggers stand in for
 * the branch ("An order moves to its next step", "An order is delivered", "An order is canceled").
 *
 * An order's life: Place Orders hands it to the branch and answers with a confirmation number. Until the branch takes
 * it up, Get Order answers 202 ("successfully submitted to the branch but has not yet been submitted by the branch
 * for fulfillment") and there is no order number. Then it is Requested, Scheduled, Delivered (a delivery), or
 * In Progress, Picked Up (a customer pickup, with Ready For Pickup in between for an express pickup). The fake's branch
 * moves an order on by itself at 2, 6 and 20 minutes (every request catches up whatever is due), and each step posts an
 * Order Update Event to the registered webhooks.
 */
import { json, lkOf, type FakeApp, type FakeContext, type Lk } from "../../define-app.js";
import { branchName, findBranch, findItem, money, priceFor, stockAt, uomName, type Branch } from "./data.js";
import { indexOf } from "./catalog.js";
import { sendOrderUpdate } from "./notify.js";
import { need } from "./oauth.js";
import { branchLink, itemLink } from "./search.js";
import { ACCOUNT, DELIVERY_SERVICES, TAX_RATE, flowOf, isFinal, kindOf, upgrade, type AbcState, type DeliveryService, type OrderAddress, type OrderContact, type OrderLine, type OrderRec, type OrderStatus } from "./state.js";
import { abcError, dayOf, isObj, iso, jsonList, orderDelay, pageOf, plural, Problems, str, say } from "./util.js";

const MIN = 60_000;
const round2 = (n: number) => Math.round(n * 100) / 100;
/** "NOTE: this field is limited to 16 characters at this time." A longer one is accepted and cut downstream (2026-10-12 update). */
const PO_MAX = 16;
/** "Please be aware there is a 99 item limit on line items for orders." */
const MAX_LINES = 99;
const TOO_MANY_LINES = "\"Orders are limited to less than 100 line items for this account. Please reduce the number of line items and resubmit your order.\"";
const APPOINTMENT_TYPES = ["AT", "AM", "PM", "FS", "ST", "TR"];
const NOT_YET = "The order has been successfully submitted to the branch but has not yet been submitted by the branch for fulfillment. Please try again later or contact the branch for additional information.";

/* ---------------------------------------------------------------------------------------------------------------- */
/* how an order looks                                                                                               */
/* ---------------------------------------------------------------------------------------------------------------- */

/** Tax is a flat 7.25% (the fake's own; ABC works it out from the account and the address). */
export function totalsOf(lines: OrderLine[]) {
  const subTotal = round2(lines.reduce((n, l) => n + l.amount, 0));
  const tax = round2(subTotal * TAX_RATE);
  return { subTotal, tax, total: round2(subTotal + tax) };
}

/** Has the branch taken the order up? Before that it has a confirmation number and nothing else to show. */
export const accepted = (o: OrderRec) => o.status !== "Submitted";
/** "Delivery", "Will Call" (a customer pickup) or "Express Pickup": the kinds of order ABC's status tables are headed by. */
const orderType = (o: OrderRec) => ({ delivery: "Delivery", pickup: "Will Call", express: "Express Pickup" })[kindOf(o.deliveryService)];
/** What the fake calls it in plain words: the confirmation number is what the app has from the start. */
export const orderLabel = (o: OrderRec) => `order ${o.confirmationNumber}${o.purchaseOrder ? ` (PO ${o.purchaseOrder})` : ""}`;
/** A status in a sentence: an order still with the branch has none of ABC's yet. */
export const statusWords = (s: OrderStatus) => (s === "Submitted" ? "waiting for the branch" : s);

/** "2026-11-27T14:55:20.690-05:00": a time on the branch's clock (every branch here is in Eastern time). */
function branchTime(ms: number): string {
  const parts = Object.fromEntries(new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23", timeZoneName: "longOffset" }).formatToParts(new Date(ms)).map((p) => [p.type, p.value]));
  const offset = /([+-]\d{2}:\d{2})/.exec(parts.timeZoneName ?? "")?.[1] ?? "+00:00";
  return `${parts.year}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}:${parts.second}.${String(ms % 1000).padStart(3, "0")}${offset}`;
}

function accountsOf(lk: Lk<any>, o: OrderRec) {
  const base = o.shipTo.number.replace(/-.*$/, "");
  const name = base === ACCOUNT.number ? ACCOUNT.name : null; // "For certain accounts, this field is unavailable and will return as null."
  const link = (kind: string, number: string) => ({ href: `${lk.appUrl}/api/account/v1/${kind}/${number}` });
  return {
    soldTo: { number: base, name, links: link("soldtos", base) },
    billTo: { number: base, name, links: link("billtos", base) },
    shipTo: { number: o.shipTo.number, name: o.shipTo.name, links: link("shiptos", o.shipTo.number) },
  };
}

const linesOf = (lk: Lk<any>, o: OrderRec) =>
  o.lines.map((l) => {
    const item = findItem(l.itemNumber);
    return {
      id: l.id,
      itemNumber: l.itemNumber,
      links: { href: itemLink(lk, l.itemNumber) },
      orderedQty: { value: l.orderedQty.value, uomCode: l.orderedQty.uom, uom: uomName(item, l.orderedQty.uom) },
      unitPrice: { value: l.unitPrice.value, uomCode: l.unitPrice.uom, uom: uomName(item, l.unitPrice.uom) },
      amount: l.amount,
      comments: l.comment ? [{ code: "L", description: l.comment }] : [],
    };
  });

/** A delivery's stops so far, newest first, with the codes ABC's examples use (AG scheduled, X1 arrived, CD complete). */
function deliveryHistory(o: OrderRec) {
  const at = (s: OrderStatus) => o.history.find((h) => h.status === s)?.at;
  const out: Array<{ name: string; code: string; ladingException: string; notes: string; localTime: string; utcTime: string }> = [];
  const add = (name: string, code: string, ms: number) => out.unshift({ name, code, ladingException: "", notes: "", localTime: branchTime(ms), utcTime: iso(ms) });
  const scheduled = at("Scheduled");
  const delivered = at("Delivered");
  if (scheduled !== undefined) add("Scheduled", "AG", scheduled);
  if (delivered !== undefined) {
    add("Arrived at Delivery Location", "X1", Math.max(scheduled ?? 0, delivered - 9 * MIN));
    add("Delivery Complete", "CD", delivered);
  }
  return out;
}

/**
 * Get Order's answer (apidocs.abcsupply.com/get-orders). With `event`, the same order as the Order Update Event carries
 * it (apidocs.abcsupply.com/order-update-event): the sales order also has the client's tracking id and ABC's order type
 * code ("SO": Sales Order, "SA": Customer Pickup), and each shipment says where it is going.
 */
export function formatOrder(lk: Lk<any>, o: OrderRec, event = false) {
  const amounts = totalsOf(o.lines);
  const branch = findBranch(o.branchNumber);
  const done = o.history.find((h) => h.status === "Delivered" || h.status === "Picked Up")?.at;
  const appointment = o.deliveryAppointment ?? { instructionsTypeCode: "AT", instructions: "", fromTime: "00:00", toTime: "00:00" };
  return {
    salesOrder: {
      ...(event ? { trackingId: o.requestId ?? "" } : {}),
      confirmationNumber: o.confirmationNumber,
      orderNumber: o.orderNumber,
      purchaseOrder: o.purchaseOrder,
      createdDate: dayOf(o.createdAt),
      orderType: event ? (kindOf(o.deliveryService) === "delivery" ? "SO" : "SA") : orderType(o),
      deliveryService: o.deliveryService,
      ...(event ? { referenceOrderNumber: "0", referenceShipmentNumber: "0" } : {}),
      status: o.status,
      currency: o.currency,
    },
    dates: { deliveryRequestedFor: o.deliveryRequestedFor, orderedOn: dayOf(o.createdAt) },
    deliveryAppointment: { ...appointment, timeZoneCode: "ET" },
    orderAmounts: amounts,
    charges: [],
    ...accountsOf(lk, o),
    branch: { number: o.branchNumber, name: branch ? branchName(branch) : null, storefront: "abc", links: { href: branchLink(lk, o.branchNumber) } },
    lines: linesOf(lk, o),
    shipments: [
      {
        shipmentNumber: `${o.orderNumber}-1`,
        status: o.status,
        total: amounts.total,
        dates: { deliveryRequestedOn: o.deliveryRequestedFor, deliveredOn: done === undefined ? null : dayOf(done), invoicedOn: null },
        ...(event ? { shipment: { instructionTypeCode: appointment.instructionsTypeCode, latitude: branch ? String(branch.latitude) : "", longitude: branch ? String(branch.longitude) : "", proofOfDeliveryURL: "" } } : {}),
        address: o.shipTo.address,
        comments: o.orderComments,
        amounts,
        charges: [],
        deliveryHistory: deliveryHistory(o),
        lines: linesOf(lk, o),
      },
    ],
  };
}

/* ---------------------------------------------------------------------------------------------------------------- */
/* the life of an order                                                                                             */
/* ---------------------------------------------------------------------------------------------------------------- */

/** Sets a status and tells the registered webhooks, as ABC does "when any field on the order changes". */
function applyStatus(lk: Lk<AbcState>, o: OrderRec, status: OrderStatus, at: number): number {
  o.status = status;
  o.modifiedAt = at;
  o.history.push({ status, at });
  return sendOrderUpdate(lk, formatOrder(lk, o, true), `Told your app that ${orderLabel(o)} is now ${status}`);
}

/** Everything that is already due happens now (called at the start of each request, trigger and panel read). */
export function settle(lk: Lk<AbcState>) {
  upgrade(lk.state);
  const now = lk.now();
  for (const o of lk.state.orders) {
    while (o.steps[0] && o.steps[0].due <= now) {
      const step = o.steps.shift()!;
      applyStatus(lk, o, step.status, step.due);
    }
  }
}

/** Moves an order on: one step, or all the way to its last one. Statuses passed on the way are recorded. Null if it can't move. */
export function advance(lk: Lk<AbcState>, o: OrderRec, allTheWay = false): { moved: OrderStatus[]; sent: number } | null {
  if (isFinal(o)) return null;
  const flow = flowOf(o);
  const from = flow.indexOf(o.status);
  if (from < 0) return null;
  const moved = flow.slice(from + 1, allTheWay ? flow.length : from + 2);
  const now = lk.now();
  o.steps = [];
  let sent = 0;
  moved.forEach((s, i) => (sent += applyStatus(lk, o, s, now - (moved.length - 1 - i) * 1000)));
  return { moved, sent };
}

/** The branch cancels the order (there is no cancel call in ABC's API). Null if it is already finished. */
export function cancel(lk: Lk<AbcState>, o: OrderRec): { sent: number } | null {
  if (isFinal(o)) return null;
  o.steps = [];
  return { sent: applyStatus(lk, o, "Canceled", lk.now()) };
}

/** What an order does by itself after it is placed: the branch takes it up in 2 minutes, the last step is at 20. */
const plan = (now: number, service: DeliveryService): OrderRec["steps"] => {
  const [, ...rest] = flowOf({ deliveryService: service });
  const due = rest.length === 2 ? [2 * MIN, 20 * MIN] : [2 * MIN, 6 * MIN, 20 * MIN];
  return rest.map((status, i) => ({ status, due: now + orderDelay(due[i]!) }));
};

/* ---------------------------------------------------------------------------------------------------------------- */
/* reading a Place Orders request                                                                                   */
/* ---------------------------------------------------------------------------------------------------------------- */

interface Draft {
  requestId: string;
  purchaseOrder: string;
  branchNumber: string;
  deliveryService: DeliveryService;
  currency: string;
  deliveryRequestedFor: string | null;
  deliveryAppointment: OrderRec["deliveryAppointment"];
  shipTo: OrderRec["shipTo"];
  orderComments: OrderRec["orderComments"];
  lines: Array<{ id: string; itemNumber: string; quantity: number; uom: string; priceUom: string; comment: string | null }>;
}

/**
 * Checks one order of the list against the fields ABC marks as required. What is missing or malformed is a 400 for
 * the whole request ("Required fields are missing or improperly formatted"); what is wrong with an order that is
 * well-formed (an item the branch doesn't have, too many lines) fails that order alone, inside the 202.
 */
function readOrder(raw: unknown, at: string, problems: Problems): Draft | null {
  const before = problems.list.length;
  const o = isObj(raw) ? raw : {};
  const req = (v: unknown, field: string) => {
    const s = str(v);
    if (!s) problems.add(`${at}.${field}`, "is required");
    return s;
  };
  if (!isObj(raw)) problems.add(at, "must be an order object");
  const requestId = req(o.requestId, "requestId");
  const purchaseOrder = req(o.purchaseOrder, "purchaseOrder");
  const branchNumber = req(o.branchNumber, "branchNumber");
  const service = str(o.deliveryService).toUpperCase();
  if (!service) problems.add(`${at}.deliveryService`, "is required");
  else if (!(DELIVERY_SERVICES as readonly string[]).includes(service)) problems.add(`${at}.deliveryService`, `must be one of ${DELIVERY_SERVICES.join(", ")}`);
  const typeCode = str(o.typeCode);
  if (!typeCode) problems.add(`${at}.typeCode`, "is required");
  else if (typeCode !== "SO") problems.add(`${at}.typeCode`, "must be SO, the only type code there is");
  const currency = req(o.currency, "currency");

  let deliveryRequestedFor: string | null = null;
  const wanted = isObj(o.dates) ? str(o.dates.deliveryRequestedFor) : "";
  if (wanted) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(wanted) || !Number.isFinite(Date.parse(`${wanted}T00:00:00Z`))) problems.add(`${at}.dates.deliveryRequestedFor`, "must be a date like 2027-12-31");
    else deliveryRequestedFor = wanted;
  }

  // "this object is optional, but if included in request then all fields in object are required"
  let deliveryAppointment: Draft["deliveryAppointment"] = null;
  if (o.deliveryAppointment !== undefined && o.deliveryAppointment !== null) {
    const a = isObj(o.deliveryAppointment) ? o.deliveryAppointment : {};
    const code = str(a.instructionsTypeCode).toUpperCase();
    if (!APPOINTMENT_TYPES.includes(code)) problems.add(`${at}.deliveryAppointment.instructionsTypeCode`, `must be one of ${APPOINTMENT_TYPES.join(", ")}`);
    if (typeof a.instructions !== "string") problems.add(`${at}.deliveryAppointment.instructions`, "is required (it may be empty)");
    else if (a.instructions.length > 255) problems.add(`${at}.deliveryAppointment.instructions`, "must be 255 characters or fewer");
    for (const k of ["fromTime", "toTime"]) if (!/^\d{2}:\d{2}$/.test(str(a[k]))) problems.add(`${at}.deliveryAppointment.${k}`, "must be a time like 13:00 (send 00:00 when it doesn't apply)");
    deliveryAppointment = { instructionsTypeCode: code, instructions: typeof a.instructions === "string" ? a.instructions : "", fromTime: str(a.fromTime), toTime: str(a.toTime) };
  }

  const s = isObj(o.shipTo) ? o.shipTo : null;
  if (!s) problems.add(`${at}.shipTo`, "is required");
  const addr = s && isObj(s.address) ? s.address : null;
  if (s && !addr) problems.add(`${at}.shipTo.address`, "is required");
  const address: OrderAddress = { line1: "", line2: "", line3: "", city: "", state: "", postal: "", country: "USA" };
  if (addr) {
    for (const k of ["line1", "city", "state", "postal"] as const) address[k] = req(addr[k], `shipTo.address.${k}`);
    address.line2 = str(addr.line2);
    address.line3 = str(addr.line3);
    address.country = str(addr.country) || "USA";
  }
  const contacts: OrderContact[] = [];
  if (s && !Array.isArray(s.contacts)) problems.add(`${at}.shipTo.contacts`, "is required: a list with the submitting contact (SM) and the delivery contact (DC)");
  for (const c of s && Array.isArray(s.contacts) ? s.contacts : []) {
    if (!isObj(c)) continue;
    contacts.push({ name: str(c.name), functionCode: str(c.functionCode), email: str(c.email), phones: (Array.isArray(c.phones) ? c.phones : []).filter(isObj).map((p: Record<string, any>) => ({ number: str(p.number), type: str(p.type), ext: str(p.ext) })) });
  }
  const shipTo = { name: s ? req(s.name, "shipTo.name") : "", number: s ? req(s.number, "shipTo.number") : "", address, contacts };

  const orderComments = (Array.isArray(o.orderComments) ? o.orderComments : []).filter(isObj).map((x: Record<string, any>) => ({ code: str(x.code) || "0", description: str(x.description) }));

  const lines: Draft["lines"] = [];
  if (!Array.isArray(o.lines) || o.lines.length === 0) problems.add(`${at}.lines`, "must contain at least one line");
  else {
    o.lines.forEach((r: unknown, i: number) => {
      const line = isObj(r) ? r : {};
      const here = `${at}.lines[${i}]`;
      const id = str(line.id);
      if (!id) problems.add(`${here}.id`, "is required");
      const itemNumber = str(line.itemNumber);
      if (!itemNumber) problems.add(`${here}.itemNumber`, "is required");
      if (!str(line.itemDescription)) problems.add(`${here}.itemDescription`, "is required");
      const qty = isObj(line.orderedQty) ? line.orderedQty : {};
      const quantity = Number(qty.value);
      if (!isObj(line.orderedQty)) problems.add(`${here}.orderedQty`, "is required: { value, uom }");
      else {
        if (!Number.isFinite(quantity) || quantity <= 0) problems.add(`${here}.orderedQty.value`, "must be greater than 0");
        if (!str(qty.uom)) problems.add(`${here}.orderedQty.uom`, "is required");
      }
      const price = isObj(line.unitPrice) ? line.unitPrice : {};
      if (!isObj(line.unitPrice)) problems.add(`${here}.unitPrice`, "is required: { value, uom, instructions }");
      else {
        if (typeof price.value !== "number" || !Number.isFinite(price.value) || price.value < 0) problems.add(`${here}.unitPrice.value`, "must be a number");
        if (!str(price.uom)) problems.add(`${here}.unitPrice.uom`, "is required");
      }
      lines.push({ id, itemNumber, quantity, uom: str(qty.uom).toUpperCase(), priceUom: str(price.uom).toUpperCase(), comment: isObj(line.comments) ? str(line.comments.description) || null : null });
    });
  }
  if (problems.list.length > before) return null;
  return { requestId, purchaseOrder, branchNumber, deliveryService: service as DeliveryService, currency, deliveryRequestedFor, deliveryAppointment, shipTo, orderComments, lines };
}

/** The branch's view of a well-formed order: priced lines, or why it can't take it (the fake's own words, after "Error: "). */
function priceLines(lk: Lk<AbcState>, d: Draft, branch: Branch): OrderLine[] | string {
  const out: OrderLine[] = [];
  for (const l of d.lines) {
    const item = findItem(l.itemNumber);
    if (!item) return `Error: Item ${l.itemNumber} was not found`;
    if (stockAt(item, branch) === null) return `Error: Item ${item.itemNumber} is not stocked at branch ${branch.number}`;
    const index = indexOf(lk.state, item.itemNumber);
    const each = priceFor(item, branch, l.uom, index);
    if (each === null) return `Error: Unit of measure ${l.uom} is not available for item ${item.itemNumber}. Use ${item.uoms.map((u) => u.code).join(", ")}.`;
    // The price is the branch's, in the unit the app priced in when the item has it, else the unit ordered.
    const priceUom = priceFor(item, branch, l.priceUom, index) === null ? l.uom : l.priceUom;
    out.push({ id: l.id, itemNumber: item.itemNumber, itemDescription: item.description, orderedQty: { value: l.quantity, uom: l.uom }, unitPrice: { value: priceFor(item, branch, priceUom, index)!, uom: priceUom }, amount: round2(each * l.quantity), comment: l.comment });
  }
  return out;
}

/* ---------------------------------------------------------------------------------------------------------------- */
/* routes                                                                                                           */
/* ---------------------------------------------------------------------------------------------------------------- */

async function placeOrders(c: FakeContext): Promise<Response> {
  const lk = lkOf<AbcState>(c);
  const st = lk.state;
  const denied = need(c, "order.write");
  if (denied) return denied;
  const read = await jsonList(c);
  if ("error" in read) {
    say(lk, { sentence: "ABC Supply turned down an order request", title: "Place orders", why: { text: "Place Orders takes a JSON list of orders, like [ { ... } ], even for one order.", linkLabel: "See Connect", to: "/services/abc-supply" }, attention: true });
    return read.error;
  }
  const problems = new Problems();
  if (!read.list.length) problems.add("body", "must contain at least one order");
  const drafts = read.list.map((raw, i) => readOrder(raw, `[${i}]`, problems));
  if (problems.any) {
    say(lk, { sentence: "ABC Supply turned down an order request", title: "Place orders", why: { text: problems.list.map((p) => `${p.field} ${p.message}`).join("; ").slice(0, 300), linkLabel: "See Connect", to: "/services/abc-supply" }, attention: true });
    return problems.response();
  }
  // 401: "Ship-To number or branch number are invalid for the user." (Any ship-to number is taken here; the branch must exist.)
  const strangers = drafts.flatMap((d, i) => (findBranch(d!.branchNumber) ? [] : [{ field: `[${i}].branchNumber`, message: `Branch ${d!.branchNumber} was not found` }]));
  if (strangers.length) {
    say(lk, { sentence: "ABC Supply turned down an order request: it names a branch that doesn't exist", title: "Place orders", why: { text: `${strangers.map((p) => p.message).join("; ")}. Branch numbers come from GET /api/location/v1/branches.`, linkLabel: "See Saved data", to: "/services/abc-supply" }, attention: true });
    return abcError(401, "Ship-To number or branch number are invalid for the user.", strangers);
  }

  const now = lk.now();
  const seen = new Set<string>();
  const placed: OrderRec[] = [];
  const cut: string[] = [];
  const results = drafts.map((draft) => {
    const d = draft!;
    const fail = (message: string) => ({ requestId: d.requestId, confirmationNumber: null as string | null, message });
    // within one request every order needs its own requestId (ABC's 2025-05-12 release)
    if (seen.has(d.requestId)) return fail("Error: requestId must be unique");
    seen.add(d.requestId);
    // A requestId from an earlier request gives back the order it placed. ABC's docs don't say what it does here.
    const earlier = st.orders.find((o) => o.confirmationNumber === st.requestIds[d.requestId]);
    if (earlier) return { requestId: d.requestId, confirmationNumber: earlier.confirmationNumber, message: "Ordered successfully" };
    if (d.lines.length > MAX_LINES) return fail(TOO_MANY_LINES);
    const branch = findBranch(d.branchNumber)!;
    const lines = priceLines(lk, d, branch);
    if (typeof lines === "string") return fail(lines);
    const n = ++st.seq;
    if (d.purchaseOrder.length > PO_MAX) cut.push(d.purchaseOrder);
    const order: OrderRec = {
      confirmationNumber: `C10-${14880000 + n}`,
      orderNumber: `${branch.number}${String(n).padStart(6, "0")}`,
      requestId: d.requestId,
      purchaseOrder: d.purchaseOrder.slice(0, PO_MAX),
      branchNumber: branch.number,
      deliveryService: d.deliveryService,
      currency: d.currency,
      deliveryRequestedFor: d.deliveryRequestedFor,
      deliveryAppointment: d.deliveryAppointment,
      shipTo: d.shipTo,
      orderComments: d.orderComments,
      status: "Submitted",
      lines,
      createdAt: now,
      modifiedAt: now,
      history: [{ status: "Submitted", at: now }],
      steps: plan(now, d.deliveryService),
    };
    st.orders.push(order);
    st.requestIds[d.requestId] = order.confirmationNumber;
    placed.push(order);
    return { requestId: d.requestId, confirmationNumber: order.confirmationNumber, message: "Ordered successfully" };
  });
  const failed = results.filter((r) => r.confirmationNumber === null);
  const one = placed.length === 1 && results.length === 1 ? placed[0]! : null;
  const why = failed.length
    ? { text: failed.map((f) => `${f.requestId}: ${f.message.replace(/^Error: |"/g, "")}`).join("; ").slice(0, 300), linkLabel: "See Saved data", to: "/services/abc-supply" }
    : cut.length
      ? { text: `ABC keeps 16 characters of a PO number: ${cut.map((p) => `${p} became ${p.slice(0, PO_MAX)}`).join("; ")}. Keep PO numbers to 16 characters or fewer.`, linkLabel: "See Saved data", to: "/services/abc-supply" }
      : null;
  say(lk, {
    sentence: one
      ? `Placed ${kindOf(one.deliveryService) === "delivery" ? "a delivery" : "a pickup"} order ${one.purchaseOrder} from ${findBranch(one.branchNumber)!.name} (${plural(one.lines.length, "line")}, ${money(totalsOf(one.lines).total)})`
      : `Sent ABC Supply ${plural(results.length, "order")}: ${results.length - failed.length} taken, ${failed.length} failed`,
    title: one ? `Place order ${one.confirmationNumber}` : "Place orders",
    ...(results.length === 1 ? { idempotencyKey: results[0]!.requestId } : {}),
    ...(why ? { why, attention: true } : {}),
  });
  // An order's own failure is not an HTTP error: the answer is 202 either way, with ordersFailed counting them.
  // (`recievedTime` and `ordersSucceded` are spelled as ABC's API spells them.)
  return json({ request: { batchId: `B${++st.batchSeq}`, recievedTime: iso(now).slice(0, 23), ordersReceived: results.length, ordersFailed: failed.length, ordersSucceded: results.length - failed.length }, orders: results }, 202);
}

/** One order, or what to answer instead: 404 if there is none, 202 while the branch hasn't taken it up. */
function answerOrder(lk: Lk<AbcState>, o: OrderRec | undefined, asked: string): Response {
  if (!o) {
    say(lk, { sentence: `Looked for order ${asked} and ABC Supply doesn't have it`, title: `Look up order ${asked}`, why: { text: "No order has that number. Place Orders answers with a confirmation number; the order number comes once the branch has accepted the order.", linkLabel: "See Saved data", to: "/services/abc-supply" }, attention: true });
    return abcError(404, `Order ${asked} was not found`, [{ field: /^C/i.test(asked) ? "confirmationNumber" : "orderNumber", message: `Order ${asked} was not found` }]);
  }
  if (!accepted(o)) {
    say(lk, { sentence: `Looked up ${orderLabel(o)}: the branch hasn't taken it up yet (202)`, title: `Look up order ${o.confirmationNumber}` });
    return json({ confirmationNumber: o.confirmationNumber, message: NOT_YET }, 202);
  }
  say(lk, { sentence: `Looked up ${orderLabel(o)}: ${o.status}`, title: `Look up order ${o.orderNumber}` });
  return json(formatOrder(lk, o));
}

function getByConfirmation(c: FakeContext): Response {
  const lk = lkOf<AbcState>(c);
  const denied = need(c, "order.read", "allOrder.read");
  if (denied) return denied;
  const asked = (new URL(c.req.url).searchParams.get("confirmationNumber") ?? "").trim();
  if (!asked) return abcError(400, "Request validation failed", [{ field: "confirmationNumber", message: "is required: GET /orders?confirmationNumber=C10-... or GET /orders/{orderNumber}" }]);
  return answerOrder(lk, lk.state.orders.find((o) => o.confirmationNumber === asked), asked);
}

function getByNumber(c: FakeContext): Response {
  const lk = lkOf<AbcState>(c);
  const denied = need(c, "order.read", "allOrder.read");
  if (denied) return denied;
  const asked = c.req.param("orderNumber") ?? "";
  // the order number only exists once the branch has accepted the order
  return answerOrder(lk, lk.state.orders.find((o) => o.orderNumber === asked && accepted(o)), asked);
}

/** GET /orders/orderHistory?startDate&endDate&itemsPerPage&pageNumber: a summary line per order, by the day it was created. */
function orderHistory(c: FakeContext): Response {
  const lk = lkOf<AbcState>(c);
  const denied = need(c, "order.read", "allOrder.read");
  if (denied) return denied;
  const q = new URL(c.req.url).searchParams;
  const problems = new Problems();
  const dateOf = (name: string) => {
    const v = (q.get(name) ?? "").trim();
    if (v && (!/^\d{4}-\d{2}-\d{2}$/.test(v) || !Number.isFinite(Date.parse(`${v}T00:00:00Z`)))) problems.add(name, "must be a date like 2024-01-31");
    return v;
  };
  const start = dateOf("startDate");
  const end = dateOf("endDate");
  if (!problems.any && start && end && start > end) problems.add("startDate", "must not be after endDate");
  if (problems.any) return problems.response();
  const list = lk.state.orders
    .filter((o) => accepted(o) && (!start || dayOf(o.createdAt) >= start) && (!end || dayOf(o.createdAt) <= end))
    .sort((a, b) => b.createdAt - a.createdAt || (a.orderNumber < b.orderNumber ? 1 : -1));
  const page = pageOf(list, { itemsPerPage: q.get("itemsPerPage"), pageNumber: q.get("pageNumber") }, { dflt: 20 });
  if ("error" in page) return page.error;
  say(lk, { sentence: `Listed the order history${start || end ? ` from ${start || "the start"} to ${end || "today"}` : ""} (${plural(list.length, "order")})`, title: "Order history" });
  return json({
    pagination: page.pagination,
    items: page.items.map((o) => {
      const b = findBranch(o.branchNumber);
      return { orderNumber: o.orderNumber, branch: Number(o.branchNumber), branchCityState: b ? `${b.city}, ${b.state}` : null, invoiceDate: null, orderType: orderType(o), orderStatus: o.status, productQty: o.lines.length };
    }),
  });
}

export function mountOrders(app: FakeApp) {
  app.post("/api/order/v2/orders", placeOrders);
  app.get("/api/order/v2/orders/orderHistory", orderHistory);
  app.get("/api/order/v2/orders/:orderNumber", getByNumber);
  app.get("/api/order/v2/orders", getByConfirmation);
}
