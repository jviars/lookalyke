/**
 * Starting data, the dashboard's "Saved data" tab, and what can be made to happen (an order is delivered, a price changes).
 *
 * "busy-spring-week": the contractor's orders in every stage (delivered, scheduled for tomorrow, confirmed, received,
 * a pickup, one cancelled), for the customers the other fakes use. Order numbers and times are fixed from `lk.now()`.
 */
import { DOT, type DataPanel, type Lk, type SavedRecordDto, type Trigger } from "../../define-app.js";
import { BRANCHES, findBranch, findItem, money, priceFor, MAIN_BRANCH } from "./data.js";
import { advance, orderLabel, settle, totalsOf } from "./orders.js";
import { ACCOUNT, STATUS_FLOW, type AbcState, type OrderLine, type OrderRec, type OrderStatus, type ShipTo } from "./state.js";
import { dayOf, plural } from "./util.js";

const HOUR = 3600_000;
const DAY = 24 * HOUR;

/* ---------------------------------------------------------------------------------------------------------------- */
/* the seed                                                                                                         */
/* ---------------------------------------------------------------------------------------------------------------- */

interface SeedOrder {
  n: number;
  po: string;
  branch: string;
  service: "Delivery" | "Pickup";
  status: OrderStatus;
  ageMs: number;
  /** Days from today the order was asked for (negative: in the past). */
  forDays: number;
  shipTo: ShipTo | null;
  lines: Array<[itemNumber: string, quantity: number, uom: string]>;
  comments?: string;
}

const ship = (name: string, line1: string, zip: string): ShipTo => ({ name, addressLine1: line1, addressLine2: null, city: "Springfield", state: "OH", postalCode: zip });

const ORDERS: SeedOrder[] = [
  { n: 411, po: "MR-HOA-0412", branch: "1124", service: "Delivery", status: "Delivered", ageMs: 5 * DAY, forDays: -4, shipTo: ship("Maple Ridge HOA", "1200 Maple Ridge Dr", "45503"), lines: [["RF-30-CHAR", 90, "BDL"], ["RF-UL-SYN", 3, "RL"], ["RF-IW-36", 4, "RL"], ["RF-DE-WHT", 40, "EA"], ["RF-RC-CHAR", 6, "BDL"], ["RF-NL-RFG125", 2, "BX"]], comments: "Leave the pallets in the north lot." },
  { n: 412, po: "DW-0415", branch: "1124", service: "Delivery", status: "Scheduled", ageMs: 20 * HOUR, forDays: 1, shipTo: ship("Dana Whitfield", "88 Cedar Ct", "45504"), lines: [["RF-25-WTHW", 36, "BDL"], ["RF-UL-FELT30", 2, "RL"], ["RF-DE-BRN", 20, "EA"], ["RF-ST-STRT", 3, "BDL"], ["RF-VT-RIDGE", 4, "EA"]] },
  { n: 413, po: "PC-0416", branch: "1124", service: "Delivery", status: "Confirmed", ageMs: 2 * HOUR, forDays: 3, shipTo: ship("Pine Court Dental", "22 Pine Ct", "45502"), lines: [["RF-30-WTHW", 8, "SQ"], ["RF-IW-36", 2, "RL"], ["RF-PB-3", 6, "EA"], ["RF-FL-STEP", 1, "BDL"]] },
  { n: 414, po: "OL-0417", branch: "1124", service: "Delivery", status: "Received", ageMs: 4 * 60_000, forDays: 2, shipTo: ship("Ortega Landscaping", "410 Industrial Pkwy", "45505"), lines: [["RF-30-CHAR", 15, "BDL"], ["RF-RC-GRY", 3, "BDL"]] },
  { n: 415, po: "HSB-0418", branch: "1124", service: "Pickup", status: "Received", ageMs: 10 * 60_000, forDays: 1, shipTo: null, lines: [["RF-SK-CLR", 6, "EA"], ["RF-NL-CAP1", 1, "BX"]], comments: "Will pick up before 9." },
  { n: 416, po: "SV-0409", branch: "1130", service: "Delivery", status: "Cancelled", ageMs: 3 * DAY, forDays: 5, shipTo: ship("Sun Valley Storage", "750 Sun Valley Rd", "45505"), lines: [["RF-OSB-716", 40, "EA"], ["RF-UL-SYN", 2, "RL"]] },
];

export function seedBusySpringWeek(lk: Lk<AbcState>) {
  const st = lk.state;
  const now = lk.now();
  st.orders = [];
  st.priceIndex = {};
  st.priceChanges = [];
  st.requestIds = {};
  for (const s of ORDERS) {
    const branch = findBranch(s.branch)!;
    const lines: OrderLine[] = s.lines.map(([itemNumber, quantity, uom], i) => {
      const item = findItem(itemNumber)!;
      const unit = priceFor(item, branch, uom)!;
      return { id: String(i + 1), itemNumber, description: item.description, quantity, uom, unitPrice: unit, extendedPrice: Math.round(unit * quantity * 100) / 100, status: "Valid" };
    });
    const createdAt = now - s.ageMs;
    const path: OrderStatus[] = s.status === "Cancelled" ? ["Received", "Cancelled"] : STATUS_FLOW.slice(0, STATUS_FLOW.indexOf(s.status) + 1);
    const history = path.map((status, i) => ({ status, at: createdAt + (i * Math.max(0, s.ageMs - 60_000)) / Math.max(1, path.length - 1) }));
    const o: OrderRec = {
      orderNumber: `${s.branch}${String(s.n).padStart(6, "0")}`,
      requestId: null,
      purchaseOrder: s.po,
      branchNumber: s.branch,
      accountNumber: ACCOUNT.number,
      deliveryService: s.service,
      requestedDate: dayOf(now + s.forDays * DAY),
      scheduledDate: path.includes("Scheduled") ? dayOf(now + s.forDays * DAY) : null,
      shipTo: s.shipTo,
      comments: s.comments ?? null,
      status: s.status,
      lines,
      createdAt,
      modifiedAt: history[history.length - 1]!.at,
      history,
      steps: [],
    };
    st.orders.push(o);
  }
  st.seq = 416;
}

/* ---------------------------------------------------------------------------------------------------------------- */
/* the "Saved data" tab                                                                                             */
/* ---------------------------------------------------------------------------------------------------------------- */

const toneOf = (s: OrderStatus): SavedRecordDto["tone"] => (s === "Delivered" ? "ok" : s === "Cancelled" ? "muted" : s === "Received" ? "warn" : undefined);

export const abcData: DataPanel<AbcState> = {
  collections(lk) {
    settle(lk);
    const st = lk.state;
    const orders: SavedRecordDto[] = [...st.orders]
      .sort((a, b) => b.createdAt - a.createdAt)
      .map((o) => {
        const tone = toneOf(o.status);
        return { id: o.orderNumber, primary: o.purchaseOrder ? `PO ${o.purchaseOrder}` : `Order ${o.orderNumber}`, secondary: `${findBranch(o.branchNumber)?.name ?? o.branchNumber}${DOT}${o.deliveryService}${DOT}${plural(o.lines.length, "line")}${DOT}${money(totalsOf(o.lines).total)}`, meta: o.status, ...(tone ? { tone } : {}) };
      });
    return [
      { id: "orders", label: "Orders", records: orders },
      { id: "branches", label: "Branches", records: BRANCHES.map((b) => ({ id: b.number, primary: `ABC Supply ${b.name}`, secondary: `${b.line1}, ${b.city}, ${b.state} ${b.postalCode}`, meta: b.phone })) },
      {
        id: "prices",
        label: "Price changes",
        records: [...st.priceChanges].reverse().map((p) => ({ id: `${p.itemNumber}:${p.at}`, primary: p.itemNumber, secondary: `${findItem(p.itemNumber)?.description ?? ""}`, meta: `${money(p.from)} to ${money(p.to)} (${p.percent > 0 ? "+" : ""}${p.percent}%)`, tone: (p.percent > 0 ? "warn" : "ok") as SavedRecordDto["tone"] })),
      },
    ];
  },
};

/* ---------------------------------------------------------------------------------------------------------------- */
/* triggers                                                                                                         */
/* ---------------------------------------------------------------------------------------------------------------- */

/** The order a trigger acts on: the one asked for (by order number or PO), or the newest that is still on its way. */
function waiting(lk: Lk<AbcState>, ref?: string): OrderRec | undefined {
  settle(lk);
  const pool = lk.state.orders.filter((o) => (ref ? o.orderNumber === ref || o.purchaseOrder === ref : o.status !== "Delivered" && o.status !== "Cancelled"));
  return pool.sort((a, b) => b.createdAt - a.createdAt)[0];
}

const orderDelivered: Trigger<AbcState> = {
  id: "order.delivered",
  label: "An order is delivered",
  hint: (lk) => {
    const o = waiting(lk);
    return o ? `ABC Supply${DOT}${orderLabel(o)}, ${o.status}` : `ABC Supply${DOT}no order is on its way`;
  },
  run: (lk, params) => {
    const o = waiting(lk, params.order);
    if (!o) return { message: params.order ? `There is no order ${params.order}.` : "No order is on its way, so there is nothing to deliver. Place one with POST /api/order/v2/orders." };
    const from = o.status;
    const moved = advance(lk, o, "Delivered");
    if (!moved) return { message: `${orderLabel(o)} is ${o.status}, so it can't be delivered.` };
    return { message: `${orderLabel(o)} is now Delivered (it was ${from}). There are no webhooks: your app sees it the next time it asks for the order.` };
  },
};

const orderMovesOn: Trigger<AbcState> = {
  id: "order.advance",
  label: "An order moves to its next step",
  hint: (lk) => {
    const o = waiting(lk);
    const next = o ? STATUS_FLOW[STATUS_FLOW.indexOf(o.status) + 1] : null;
    return o && next ? `ABC Supply${DOT}${orderLabel(o)}: ${o.status} to ${next}` : `ABC Supply${DOT}no order is on its way`;
  },
  run: (lk, params) => {
    const o = waiting(lk, params.order);
    if (!o) return { message: params.order ? `There is no order ${params.order}.` : "No order is on its way." };
    const from = o.status;
    const moved = advance(lk, o);
    return { message: moved ? `${orderLabel(o)} moved from ${from} to ${moved[0]}.` : `${orderLabel(o)} is ${o.status} and can't move on.` };
  },
};

const priceChanges: Trigger<AbcState> = {
  id: "price.change",
  label: "A price changes",
  hint: (lk) => {
    const item = findItem("RF-30-CHAR")!;
    const unit = priceFor(item, MAIN_BRANCH, item.baseUom, lk.state.priceIndex[item.itemNumber] ?? 1)!;
    return `ABC Supply${DOT}RF-30-CHAR is ${money(unit)} a bundle at Springfield`;
  },
  run: (lk, params) => {
    const item = findItem(params.item ?? "RF-30-CHAR");
    if (!item) return { message: `There is no item ${params.item}.` };
    const percent = params.percent !== undefined && params.percent !== "" ? Number(params.percent) : 4;
    if (!Number.isFinite(percent) || percent <= -90 || percent > 500) return { message: "The percent has to be a number between -90 and 500." };
    const st = lk.state;
    const before = priceFor(item, MAIN_BRANCH, item.baseUom, st.priceIndex[item.itemNumber] ?? 1)!;
    st.priceIndex[item.itemNumber] = Math.round((st.priceIndex[item.itemNumber] ?? 1) * (1 + percent / 100) * 10000) / 10000;
    const after = priceFor(item, MAIN_BRANCH, item.baseUom, st.priceIndex[item.itemNumber])!;
    st.priceChanges.push({ itemNumber: item.itemNumber, from: before, to: after, percent, at: lk.now() });
    return { message: `${item.itemNumber} now costs ${money(after)} a ${item.baseUom === "BDL" ? "bundle" : item.baseUom} at Springfield (was ${money(before)}, ${percent >= 0 ? "up" : "down"} ${Math.abs(percent)}%). Prices your app asks for from now on use it; orders already placed keep theirs.` };
  },
};

export const abcTriggers: Trigger<AbcState>[] = [orderDelivered, orderMovesOn, priceChanges];
