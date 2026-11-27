/**
 * Starting data, the dashboard's "Saved data" tab, and what can be made to happen (the branch moves an order on,
 * delivers it or cancels it; a price changes).
 *
 * "busy-spring-week": the contractor's orders in every stage (delivered, scheduled for tomorrow, requested, still with
 * the branch, a pickup, one canceled), for the customers the other fakes use. Order numbers and times are fixed from `lk.now()`.
 */
import { DOT, type DataPanel, type Lk, type SavedRecordDto, type Trigger } from "../../define-app.js";
import { BRANCHES, branchName, findBranch, findItem, money, phoneShown, priceFor, uomName, MAIN_BRANCH } from "./data.js";
import { advance, cancel, orderLabel, settle, statusWords, totalsOf } from "./orders.js";
import { ACCOUNT, flowOf, isFinal, kindOf, type AbcState, type DeliveryService, type OrderLine, type OrderRec, type OrderStatus } from "./state.js";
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
  service: DeliveryService;
  status: OrderStatus;
  ageMs: number;
  /** Days from today the order was asked for (negative: in the past). */
  forDays: number;
  job: [name: string, line1: string, zip: string];
  lines: Array<[itemNumber: string, quantity: number, uom: string]>;
  comments?: string;
}

const ORDERS: SeedOrder[] = [
  { n: 411, po: "MR-HOA-0412", branch: "1124", service: "OTR", status: "Delivered", ageMs: 5 * DAY, forDays: -4, job: ["Maple Ridge HOA", "1200 Maple Ridge Dr", "45503"], lines: [["RF-30-CHAR", 90, "BD"], ["RF-UL-SYN", 3, "RL"], ["RF-IW-36", 4, "RL"], ["RF-DE-WHT", 40, "EA"], ["RF-RC-CHAR", 6, "BD"], ["RF-NL-RFG125", 2, "BX"]], comments: "Leave the pallets in the north lot." },
  { n: 412, po: "DW-0415", branch: "1124", service: "OTG", status: "Scheduled", ageMs: 20 * HOUR, forDays: 1, job: ["Dana Whitfield", "88 Cedar Ct", "45504"], lines: [["RF-25-WTHW", 36, "BD"], ["RF-UL-FELT30", 2, "RL"], ["RF-DE-BRN", 20, "EA"], ["RF-ST-STRT", 3, "BD"], ["RF-VT-RIDGE", 4, "EA"]] },
  { n: 413, po: "PC-0416", branch: "1124", service: "OTR", status: "Requested", ageMs: 2 * HOUR, forDays: 3, job: ["Pine Court Dental", "22 Pine Ct", "45502"], lines: [["RF-30-WTHW", 8, "SQ"], ["RF-IW-36", 2, "RL"], ["RF-PB-3", 6, "EA"], ["RF-FL-STEP", 1, "BD"]] },
  { n: 414, po: "OL-0417", branch: "1124", service: "OTG", status: "Submitted", ageMs: 4 * 60_000, forDays: 2, job: ["Ortega Landscaping", "410 Industrial Pkwy", "45505"], lines: [["RF-30-CHAR", 15, "BD"], ["RF-RC-GRY", 3, "BD"]] },
  { n: 415, po: "HSB-0418", branch: "1124", service: "CPU", status: "In Progress", ageMs: 10 * 60_000, forDays: 1, job: ["Harbor Street Bakery", "9 Harbor St", "45503"], lines: [["RF-SK-CLR", 6, "EA"], ["RF-NL-CAP1", 1, "BX"]], comments: "Will pick up before 9." },
  { n: 416, po: "SV-0409", branch: "1130", service: "OTG", status: "Canceled", ageMs: 3 * DAY, forDays: 5, job: ["Sun Valley Storage", "750 Sun Valley Rd", "45505"], lines: [["RF-OSB-716", 40, "EA"], ["RF-UL-SYN", 2, "RL"]] },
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
      return { id: String(i + 1), itemNumber, itemDescription: item.description, orderedQty: { value: quantity, uom }, unitPrice: { value: unit, uom }, amount: Math.round(unit * quantity * 100) / 100, comment: null };
    });
    const createdAt = now - s.ageMs;
    const flow = flowOf({ deliveryService: s.service });
    // a canceled order was taken up by the branch first
    const path: OrderStatus[] = s.status === "Canceled" ? [flow[0]!, flow[1]!, "Canceled"] : flow.slice(0, flow.indexOf(s.status) + 1);
    const history = path.map((status, i) => ({ status, at: createdAt + (i * Math.max(0, s.ageMs - 60_000)) / Math.max(1, path.length - 1) }));
    const o: OrderRec = {
      confirmationNumber: `C10-${14880000 + s.n}`,
      orderNumber: `${s.branch}${String(s.n).padStart(6, "0")}`,
      requestId: null,
      purchaseOrder: s.po,
      branchNumber: s.branch,
      deliveryService: s.service,
      currency: "USD",
      deliveryRequestedFor: dayOf(now + s.forDays * DAY),
      deliveryAppointment: null,
      shipTo: { name: s.job[0], number: `${ACCOUNT.number}-001`, address: { line1: s.job[1], line2: "", line3: "", city: "Springfield", state: "OH", postal: s.job[2], country: "USA" }, contacts: [] },
      orderComments: s.comments ? [{ code: "H", description: s.comments }] : [],
      status: s.status,
      lines,
      createdAt,
      modifiedAt: history[history.length - 1]!.at,
      history,
      // seeded orders stay where they are until a trigger moves them, so every stage is there to look at
      steps: [],
    };
    st.orders.push(o);
  }
  st.seq = 416;
}

/* ---------------------------------------------------------------------------------------------------------------- */
/* the "Saved data" tab                                                                                             */
/* ---------------------------------------------------------------------------------------------------------------- */

const toneOf = (o: OrderRec): SavedRecordDto["tone"] => (o.status === "Canceled" ? "muted" : isFinal(o) ? "ok" : o.status === "Submitted" ? "warn" : undefined);
const SERVICE_WORDS: Record<DeliveryService, string> = { COM: "Common carrier", CPU: "Customer pickup", EXP: "Express pickup", OTR: "Our truck, roof", OTG: "Our truck, ground", OTW: "Our truck, window", TPC: "Third-party carrier" };
const hostOf = (url: string) => {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
};

export const abcData: DataPanel<AbcState> = {
  collections(lk) {
    settle(lk);
    const st = lk.state;
    const orders: SavedRecordDto[] = [...st.orders]
      .sort((a, b) => b.createdAt - a.createdAt)
      .map((o) => {
        const tone = toneOf(o);
        return { id: o.confirmationNumber, primary: o.purchaseOrder ? `PO ${o.purchaseOrder}` : `Order ${o.confirmationNumber}`, secondary: `${findBranch(o.branchNumber)?.name ?? o.branchNumber}${DOT}${SERVICE_WORDS[o.deliveryService] ?? o.deliveryService}${DOT}${plural(o.lines.length, "line")}${DOT}${money(totalsOf(o.lines).total)}`, meta: o.status === "Submitted" ? "With the branch" : o.status, ...(tone ? { tone } : {}) };
      });
    return [
      { id: "orders", label: "Orders", records: orders },
      { id: "branches", label: "Branches", records: BRANCHES.map((b) => ({ id: b.number, primary: branchName(b), secondary: `${b.line1}, ${b.city}, ${b.state} ${b.postalCode}`, meta: phoneShown(b) })) },
      {
        id: "prices",
        label: "Price changes",
        records: [...st.priceChanges].reverse().map((p) => ({ id: `${p.itemNumber}:${p.at}`, primary: p.itemNumber, secondary: `${findItem(p.itemNumber)?.description ?? ""}`, meta: `${money(p.from)} to ${money(p.to)} (${p.percent > 0 ? "+" : ""}${p.percent}%)`, tone: (p.percent > 0 ? "warn" : "ok") as SavedRecordDto["tone"] })),
      },
      { id: "webhooks", label: "Webhooks", records: st.webhooks.map((w) => ({ id: w.id, primary: w.name, secondary: `${hostOf(w.url)}${DOT}${w.events.join(", ")}`, meta: "Registered" })) },
    ];
  },
};

/* ---------------------------------------------------------------------------------------------------------------- */
/* triggers                                                                                                         */
/* ---------------------------------------------------------------------------------------------------------------- */

/** The order a trigger acts on: the one asked for (by confirmation number, order number or PO), or the newest that is still on its way. */
function waiting(lk: Lk<AbcState>, ref?: string): OrderRec | undefined {
  settle(lk);
  const pool = lk.state.orders.filter((o) => (ref ? o.confirmationNumber === ref || o.orderNumber === ref || o.purchaseOrder === ref : !isFinal(o)));
  return pool.sort((a, b) => b.createdAt - a.createdAt)[0];
}

/** How a trigger says whether the app was told: an Order Update Event goes to the registered webhooks (and the sandbox's own address). */
const told = (sent: number) => (sent ? `Sent ${sent === 1 ? "an ORDER_UPDATE webhook" : `${sent} ORDER_UPDATE webhooks`} to your app.` : "No webhook is registered and no address is set, so your app sees it the next time it asks for the order. Register one with POST /api/notification/v2/webhooks, or set “Webhooks go to” in Setup.");
const lastOf = (o: OrderRec) => flowOf(o).at(-1)!;

const orderDelivered: Trigger<AbcState> = {
  id: "order.delivered",
  label: "An order is delivered",
  hint: (lk) => {
    const o = waiting(lk);
    return o ? `ABC Supply${DOT}${orderLabel(o)}, ${statusWords(o.status)}` : `ABC Supply${DOT}no order is on its way`;
  },
  run: (lk, params) => {
    const o = waiting(lk, params.order);
    if (!o) return { message: params.order ? `There is no order ${params.order}.` : "No order is on its way, so there is nothing to deliver. Place one with POST /api/order/v2/orders." };
    const from = statusWords(o.status);
    const moved = advance(lk, o, true);
    if (!moved) return { message: `${orderLabel(o)} is ${o.status}, so it can't be ${kindOf(o.deliveryService) === "delivery" ? "delivered" : "picked up"}.` };
    return { message: `${orderLabel(o)} is now ${lastOf(o)} (it was ${from}). ${told(moved.sent)}` };
  },
};

const orderMovesOn: Trigger<AbcState> = {
  id: "order.advance",
  label: "An order moves to its next step",
  hint: (lk) => {
    const o = waiting(lk);
    const flow = o ? flowOf(o) : [];
    const next = o ? flow[flow.indexOf(o.status) + 1] : null;
    return o && next ? `ABC Supply${DOT}${orderLabel(o)}: ${statusWords(o.status)} to ${next}` : `ABC Supply${DOT}no order is on its way`;
  },
  run: (lk, params) => {
    const o = waiting(lk, params.order);
    if (!o) return { message: params.order ? `There is no order ${params.order}.` : "No order is on its way." };
    const from = statusWords(o.status);
    const moved = advance(lk, o);
    return { message: moved ? `${orderLabel(o)} moved from ${from} to ${moved.moved[0]}. ${told(moved.sent)}` : `${orderLabel(o)} is ${o.status} and can't move on.` };
  },
};

/** ABC's API has no cancel call: the branch cancels an order, and the app hears of it as a Canceled status. */
const orderCanceled: Trigger<AbcState> = {
  id: "order.canceled",
  label: "An order is canceled",
  hint: (lk) => {
    const o = waiting(lk);
    return o ? `ABC Supply${DOT}${orderLabel(o)}, ${statusWords(o.status)}` : `ABC Supply${DOT}no order is on its way`;
  },
  run: (lk, params) => {
    const o = waiting(lk, params.order);
    if (!o) return { message: params.order ? `There is no order ${params.order}.` : "No order is on its way, so there is nothing to cancel." };
    const done = cancel(lk, o);
    return { message: done ? `The branch canceled ${orderLabel(o)}. ${told(done.sent)}` : `${orderLabel(o)} is ${o.status}, so it can't be canceled.` };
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
    return { message: `${item.itemNumber} now costs ${money(after)} a ${uomName(item, item.baseUom).toLowerCase()} at Springfield (was ${money(before)}, ${percent >= 0 ? "up" : "down"} ${Math.abs(percent)}%). Prices your app asks for from now on use it; orders already placed keep theirs.` };
  },
};

export const abcTriggers: Trigger<AbcState>[] = [orderDelivered, orderMovesOn, orderCanceled, priceChanges];
