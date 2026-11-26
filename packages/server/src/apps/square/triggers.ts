/**
 * Things that happen on Square without your app asking: a customer pays, a card is declined, a payment is refunded, a
 * new customer signs up. Each one changes the saved data for real (the payment is there afterwards) and sends the
 * events Square would.
 */
import { DOT, type Trigger } from "../../define-app.js";
import { createCustomer } from "./customers.js";
import { createFailedPayment, createPayment, createRefund, refundable } from "./payments.js";
import { customerName, findCustomer, findPayment, type Lks, type SquareState } from "./state.js";
import { addressCount } from "./webhooks.js";
import { money, usd, type J, type Money } from "./util.js";

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** "350", "350.00", "$1,240.50" -> cents */
function cents(v: string | undefined): number | null {
  if (!v) return null;
  const n = Number(v.replace(/[$,\s]/g, ""));
  return Number.isFinite(n) && n > 0 ? Math.round(n * 100) : null;
}

function pickCustomer(lk: Lks, who?: string): J | undefined {
  const list = lk.state.customers;
  if (who) {
    const w = who.toLowerCase();
    return list.find((c) => c.id === who) ?? list.find((c) => customerName(c).toLowerCase().includes(w) || String(c.email_address ?? "").toLowerCase().includes(w));
  }
  return list[0];
}

/** What a typical payment is: the first price on the price list, else $350.00. */
function defaultAmount(lk: Lks): Money {
  const first = lk.state.catalog.find((o) => o.type === "ITEM")?.item_data?.variations?.[0]?.item_variation_data?.price_money;
  return first ? { amount: first.amount, currency: first.currency } : money(35000);
}

const sentTo = (lk: Lks, types: string[]) => {
  const n = Math.max(...types.map((t) => addressCount(lk, t)));
  return n ? ` Sent to ${plural(n, "address", "addresses")}.` : " Nothing was sent: no webhook subscription matches and no address is set in Webhooks.";
};

export const squareTriggers: Trigger<SquareState>[] = [
  {
    id: "payment.completed",
    label: "A card payment goes through",
    hint: (lk) => `Square${DOT}${usd(defaultAmount(lk))}${pickCustomer(lk) ? ` from ${customerName(pickCustomer(lk))}` : ""}`,
    run(lk, params) {
      const who = pickCustomer(lk, params.customer);
      if (params.customer && !who) throw new Error(`There is no customer matching \u201c${params.customer}\u201d. Add one (or load the Busy spring week data) and try again.`);
      const amount = cents(params.amount) ?? defaultAmount(lk).amount;
      const { payment } = createPayment(lk, { source_id: "cnon:card-nonce-ok", idempotency_key: lk.id("trigger", 16), amount_money: money(amount), customer_id: who?.id, note: params.note ?? "Payment made from the Lookalyke trigger" }, { ignoreSetting: true });
      return { message: `Took ${usd(payment.total_money)}${who ? ` from ${customerName(who)}` : ""} (payment ${payment.id}).${sentTo(lk, ["payment.created", "payment.updated"])}` };
    },
  },
  {
    id: "payment.failed",
    label: "A card is declined",
    hint: (lk) => `Square${DOT}${usd(defaultAmount(lk))}${pickCustomer(lk) ? ` from ${customerName(pickCustomer(lk))}` : ""}`,
    run(lk, params) {
      const who = pickCustomer(lk, params.customer);
      if (params.customer && !who) throw new Error(`There is no customer matching \u201c${params.customer}\u201d.`);
      const reason = (["declined", "cvv", "postal", "expiration"] as const).find((r) => r === params.reason) ?? "declined";
      const payment = createFailedPayment(lk, { customerId: who?.id, amount: money(cents(params.amount) ?? defaultAmount(lk).amount), note: params.note ?? "Payment declined from the Lookalyke trigger", reason });
      return { message: `A ${usd(payment.total_money)} card payment${who ? ` from ${customerName(who)}` : ""} was declined (payment ${payment.id}, FAILED).${sentTo(lk, ["payment.created", "payment.updated"])}` };
    },
  },
  {
    id: "refund.created",
    label: "A payment is refunded",
    hint: (lk) => {
      const p = [...lk.state.payments].reverse().find((x) => refundable(x) > 0);
      return p ? `Square${DOT}${usd(p.total_money)} payment${findCustomer(lk.state, p.customer_id) ? ` from ${customerName(findCustomer(lk.state, p.customer_id))}` : ""}` : `Square${DOT}no payment to refund yet`;
    },
    run(lk, params) {
      const p = params.payment ? findPayment(lk.state, params.payment) : [...lk.state.payments].reverse().find((x) => refundable(x) > 0);
      if (!p) throw new Error(params.payment ? `There is no payment ${params.payment}.` : "There is no completed payment to refund yet. Take a payment (or load the Busy spring week data) and try again.");
      const left = refundable(p);
      const amount = Math.min(cents(params.amount) ?? left, left);
      if (amount <= 0) throw new Error(`Payment ${p.id} has nothing left to refund.`);
      const { refund } = createRefund(lk, { idempotency_key: lk.id("trigger", 16), payment_id: p.id, amount_money: money(amount, p.total_money.currency), reason: params.reason ?? "Refunded from the Lookalyke trigger" });
      const who = findCustomer(lk.state, p.customer_id);
      return { message: `Refunded ${usd(refund.amount_money)}${who ? ` to ${customerName(who)}` : ""} (refund ${refund.id}).${sentTo(lk, ["refund.created", "refund.updated", "payment.updated"])}` };
    },
  },
  {
    id: "customer.created",
    label: "A new customer signs up",
    hint: (lk) => `Square${DOT}${plural(lk.state.customers.length, "customer")} so far`,
    run(lk, params) {
      const n = lk.state.customers.length + 1;
      const customer = createCustomer(lk, {
        given_name: params.given_name ?? params.name ?? "New",
        family_name: params.family_name ?? (params.name ? undefined : `Customer ${n}`),
        email_address: params.email ?? `new.customer${n}@example.com`,
        reference_id: params.reference_id,
      });
      return { message: `${customerName(customer)} signed up as a Square customer (${customer.id}).${sentTo(lk, ["customer.created"])}` };
    },
  },
];
