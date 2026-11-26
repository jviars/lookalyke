/**
 * Things that happen on PayPal without your app asking: a buyer approves an order, a buyer pays, a capture is refunded,
 * a capture is denied. Each one changes the saved data for real and sends the events PayPal would.
 */
import { DOT, type Trigger } from "../../define-app.js";
import { approveOrder, buyerName, captureOrder, createOrder, orderTotal } from "./orders.js";
import { denyOrderCapture, refundCapture } from "./payments.js";
import { BUYERS, findBuyer, findCapture, type Lks, type PayPalState } from "./state.js";
import { addressCount } from "./webhooks.js";
import { pretty, type J } from "./util.js";

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** "350", "350.00", "$1,240.50" -> "350.00" */
const dollars = (v: string | undefined): string | null => {
  if (!v) return null;
  const n = Number(v.replace(/[$,\s]/g, ""));
  return Number.isFinite(n) && n > 0 ? n.toFixed(2) : null;
};

const sentTo = (lk: Lks, types: string[]) => {
  const n = Math.max(...types.map((t) => addressCount(lk, t)));
  return n ? ` Sent to ${plural(n, "address", "addresses")}.` : " Nothing was sent: no webhook was registered and no address is set in Webhooks.";
};

/** The latest order a buyer has not finished with (CREATED, PAYER_ACTION_REQUIRED or APPROVED). */
const waiting = (lk: Lks): J | undefined => [...lk.state.orders].reverse().find((o) => ["CREATED", "PAYER_ACTION_REQUIRED", "APPROVED"].includes(o.status));
const refundable = (lk: Lks) => [...lk.state.orders].reverse().flatMap((o) => (o.purchase_units ?? []).flatMap((u: J) => u.payments?.captures ?? [])).find((c: J) => c.status === "COMPLETED" || c.status === "PARTIALLY_REFUNDED");

/** What a typical sale is: the total of the newest order, else $350.00. */
const typical = (lk: Lks): string => {
  const last = lk.state.orders.at(-1)?.purchase_units?.[0]?.amount;
  return last?.currency_code === "USD" ? last.value : "350.00";
};

function newOrder(lk: Lks, params: Record<string, string | undefined>, intent = "CAPTURE"): J {
  const value = dollars(params.amount) ?? typical(lk);
  return createOrder(lk, { intent, purchase_units: [{ reference_id: "default", description: params.description ?? "Order made from the Lookalyke trigger", amount: { currency_code: "USD", value } }] });
}

export const paypalTriggers: Trigger<PayPalState>[] = [
  {
    id: "order.approved",
    label: "A buyer approves an order",
    hint: (lk) => {
      const o = lk.state.orders.filter((x) => x.status === "CREATED" || x.status === "PAYER_ACTION_REQUIRED").at(-1);
      return o ? `PayPal${DOT}${orderTotal(o)} order ${o.id}, waiting for its buyer` : `PayPal${DOT}no order is waiting for a buyer`;
    },
    run(lk, params) {
      const order = params.order ? lk.state.orders.find((o) => o.id === params.order) : lk.state.orders.filter((o) => o.status === "CREATED" || o.status === "PAYER_ACTION_REQUIRED").at(-1);
      if (!order) throw new Error(params.order ? `There is no order ${params.order}.` : "No order is waiting for a buyer. Create one with POST /v2/checkout/orders first.");
      if (order.status !== "CREATED" && order.status !== "PAYER_ACTION_REQUIRED") throw new Error(`Order ${order.id} is already ${String(order.status).toLowerCase()}.`);
      const buyer = findBuyer(params.buyer);
      if (params.buyer && !buyer) throw new Error(`There is no sandbox buyer matching \u201c${params.buyer}\u201d.`);
      approveOrder(lk, order, { buyer: buyer ?? BUYERS[0] });
      return { message: `${buyerName(order)} approved the ${orderTotal(order)} order ${order.id}. Your app can capture it now.${sentTo(lk, ["CHECKOUT.ORDER.APPROVED"])}` };
    },
  },
  {
    id: "order.completed",
    label: "A buyer pays for an order",
    hint: (lk) => {
      const o = waiting(lk);
      return o ? `PayPal${DOT}${orderTotal(o)} order ${o.id}` : `PayPal${DOT}a new $${typical(lk)} order from ${BUYERS[0]!.given_name} ${BUYERS[0]!.surname}`;
    },
    run(lk, params) {
      const open = params.order ? lk.state.orders.find((o) => o.id === params.order) : params.amount ? undefined : waiting(lk);
      if (params.order && !open) throw new Error(`There is no order ${params.order}.`);
      if (open && open.intent !== "CAPTURE") throw new Error(`Order ${open.id} was made with intent AUTHORIZE; it can be authorized, not captured.`);
      if (open && open.status === "COMPLETED") throw new Error(`Order ${open.id} is already completed.`);
      const buyer = findBuyer(params.buyer);
      if (params.buyer && !buyer) throw new Error(`There is no sandbox buyer matching \u201c${params.buyer}\u201d.`);
      const order = open ?? newOrder(lk, params);
      approveOrder(lk, order, { buyer: buyer ?? BUYERS[0] });
      captureOrder(lk, order, {}, { ignoreSetting: true });
      const capture = order.purchase_units[0].payments.captures[0];
      return { message: `${buyerName(order)} paid ${orderTotal(order)} (order ${order.id}, capture ${capture.id}).${sentTo(lk, ["PAYMENT.CAPTURE.COMPLETED", "CHECKOUT.ORDER.COMPLETED"])}` };
    },
  },
  {
    id: "capture.refunded",
    label: "A payment is refunded",
    hint: (lk) => {
      const c = refundable(lk);
      return c ? `PayPal${DOT}${pretty(c.amount)} capture ${c.id}` : `PayPal${DOT}no payment to refund yet`;
    },
    run(lk, params) {
      const c = params.capture ? lk.state.orders.flatMap((o) => o.purchase_units.flatMap((u: J) => u.payments?.captures ?? [])).find((x: J) => x.id === params.capture) : refundable(lk);
      if (!c) throw new Error(params.capture ? `There is no capture ${params.capture}.` : "There is no completed payment to refund yet. Take a payment (or load the Busy spring week data) and try again.");
      const found = findCapture(lk.state, c.id)!;
      const value = dollars(params.amount);
      const body = value ? { amount: { currency_code: c.amount.currency_code, value } } : {};
      const refund = refundCapture(lk, found, body);
      return { message: `Refunded ${pretty(refund.amount)} of the ${pretty(c.amount)} payment from ${buyerName(found.order)} (refund ${refund.id}).${sentTo(lk, ["PAYMENT.CAPTURE.REFUNDED"])}` };
    },
  },
  {
    id: "capture.denied",
    label: "A payment is denied",
    hint: (lk) => `PayPal${DOT}a new $${typical(lk)} order from ${BUYERS[0]!.given_name} ${BUYERS[0]!.surname}`,
    run(lk, params) {
      const order = newOrder(lk, params);
      approveOrder(lk, order, { buyer: findBuyer(params.buyer) ?? BUYERS[0] });
      const capture = denyOrderCapture(lk, order);
      return { message: `PayPal denied the ${pretty(capture.amount)} payment from ${buyerName(order)} (capture ${capture.id}, DECLINED).${sentTo(lk, ["PAYMENT.CAPTURE.DENIED", "CHECKOUT.ORDER.APPROVED"])}` };
    },
  },
];

