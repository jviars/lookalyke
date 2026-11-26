/**
 * Things that happen at Stripe without your app asking: a card payment goes through, a card is declined, a payout
 * lands. Each runs the same code your app's own calls run, so state, balance and events agree with what an app would see.
 */
import { DOT, type Lk, type Trigger } from "../../define-app.js";
import { cardFromToken, insertPaymentMethod } from "./cards.js";
import { emitEvent } from "./hooks.js";
import { payInvoice } from "./invoices.js";
import { availableUsd, createPayout, landPayout } from "./money.js";
import { cardLabel, invNo, who } from "./render.js";
import { outcomeSetting, type Rec, type StripeState } from "./state.js";
import { byId, money, secs, StripeError, when } from "./util.js";

/** Open invoices with something left to pay, oldest first. */
export const openInvoices = (st: StripeState): Rec[] => st.invoices.filter((i) => i.status === "open" && i.amount_remaining > 0).sort((a, b) => when(a) - when(b) || (a._seq ?? 0) - (b._seq ?? 0));

function target(lk: Lk<StripeState>, params: Record<string, string | undefined>): Rec {
  const st = lk.state;
  if (params.invoice) {
    const inv = byId(st.invoices, params.invoice);
    if (!inv) throw new Error(`There is no invoice ${params.invoice} in this sandbox.`);
    if (inv.status !== "open") throw new Error(`Invoice ${invNo(inv)} is ${inv.status}, not open, so it can't be paid.`);
    return inv;
  }
  const inv = openInvoices(st)[0];
  if (!inv) throw new Error("There is no open invoice to pay. Make one and finalize it (or load the Busy spring week data) and try again.");
  return inv;
}

/** Count what a trigger sends, so it can say so (and say when nothing was sent). */
function counting<T>(lk: Lk<StripeState>, fn: () => T): { out: T; sent: number; events: string[] } {
  const emit = lk.emit;
  let sent = 0;
  const events: string[] = [];
  lk.emit = (e) => {
    const refs = emit.call(lk, e);
    sent += refs.length;
    events.push(e.type);
    return refs;
  };
  try {
    return { out: fn(), sent, events };
  } finally {
    lk.emit = emit;
  }
}

const sentTo = (n: number) => (n ? "" : " Nothing was delivered: no webhook endpoint was added with POST /v1/webhook_endpoints and no address is set in Webhooks.");
const ORDER = ["invoice.paid", "invoice.payment_succeeded", "invoice.payment_failed", "payment_intent.succeeded", "payment_intent.payment_failed", "charge.succeeded", "charge.failed", "payout.created", "payout.paid"];
const order = (e: string) => (ORDER.indexOf(e) < 0 ? 99 : ORDER.indexOf(e));
const list = (events: string[]) => {
  const uniq = [...new Set(events.filter((e) => /^(invoice|payment_intent|charge|payout)\./.test(e) && !/\.(updated|created)$/.test(e) || e === "payout.created"))].sort((a, b) => order(a) - order(b));
  return uniq.length > 1 ? `${uniq.slice(0, -1).join(", ")} and ${uniq[uniq.length - 1]}` : (uniq[0] ?? "events");
};

/** A card on the customer, for a trigger that has to pay and found none. `tok` names the kind (Stripe's own test names). */
function giveCard(lk: Lk<StripeState>, inv: Rec, tok: "tok_visa" | "tok_chargeCustomerFail"): Rec | undefined {
  const st = lk.state;
  const cust = byId(st.customers, inv.customer);
  if (!cust) return undefined;
  const pm = insertPaymentMethod(lk, cardFromToken(lk, tok), { customer: cust.id, billing: { address: { city: null, country: null, line1: null, line2: null, postal_code: null, state: null }, email: cust.email, name: cust.name, phone: null, tax_id: null } });
  cust.invoice_settings.default_payment_method = pm.id;
  emitEvent(lk, "payment_method.attached", pm);
  return pm;
}

export const stripeTriggers: Trigger<StripeState>[] = [
  {
    id: "payment.succeeded",
    label: "A card payment goes through",
    hint: (lk) => {
      const inv = openInvoices(lk.state)[0];
      return inv ? `Stripe${DOT}invoice ${invNo(inv)}` : `Stripe${DOT}no open invoice`;
    },
    run(lk, params) {
      const st = lk.state;
      const inv = target(lk, params);
      const had = !!byId(st.customers, inv.customer)?.invoice_settings?.default_payment_method;
      const { sent, events } = counting(lk, () => payInvoice(lk, inv, { force: "success", provide: () => giveCard(lk, inv, "tok_visa") }));
      const paid = byId(st.charges, inv._charge);
      const pm = paid ? byId(st.paymentMethods, paid.payment_method) : undefined;
      return {
        message: `Paid invoice ${invNo(inv)} (${who(st, inv.customer)}, ${money(inv.amount_due, inv.currency)}) with ${pm ? cardLabel(pm).toLowerCase() : "a card"}${had ? "" : ", a Visa that was saved for them"}. Sent ${list(events)}.${sentTo(sent)}`,
      };
    },
  },
  {
    id: "payment.declined",
    label: "A card is declined",
    hint: (lk) => {
      const inv = openInvoices(lk.state)[0];
      return inv ? `Stripe${DOT}the next payment, invoice ${invNo(inv)}` : `Stripe${DOT}the next payment`;
    },
    run(lk, params) {
      const st = lk.state;
      const inv = target(lk, params);
      const cust = byId(st.customers, inv.customer);
      const setting = outcomeSetting(lk);
      const force = setting.outcome === "insufficient_funds" ? "insufficient_funds" : setting.outcome === "expired" ? "expired_card" : "generic_decline";
      const had = !!cust?.invoice_settings?.default_payment_method;
      let error: StripeError | undefined;
      const { sent, events } = counting(lk, () => {
        try {
          payInvoice(lk, inv, { force, provide: () => giveCard(lk, inv, "tok_chargeCustomerFail") });
        } catch (e) {
          if (!(e instanceof StripeError) || e.status !== 402) throw e;
          error = e;
        }
      });
      // The next payment your app tries is declined too (the toast on the dashboard says so).
      lk.settings.cardOutcome = setting.outcome ?? "declined";
      lk.settings.cardScope = setting.scope;
      const pm = cust?.invoice_settings?.default_payment_method ? byId(st.paymentMethods, cust.invoice_settings.default_payment_method) : undefined;
      return {
        message: `${pm ? cardLabel(pm) : "A card"} was declined for invoice ${invNo(inv)}, ${who(st, inv.customer)}, ${money(inv.amount_due, inv.currency)}${had ? "" : ` (they had no saved card, so a Visa ending ${pm?.card?.last4 ?? "0341"} that always declines was saved for them)`}. Sent ${list(events)}${error ? ` (${error.body.message})` : ""}. The next card payment will be declined too.${sentTo(sent)}`,
      };
    },
  },
  {
    id: "payout.paid",
    label: "A payout lands in the bank",
    hint: (lk) => `Stripe${DOT}${money(availableUsd(lk), "usd")}`,
    run(lk, params) {
      const st = lk.state;
      const waiting = st.payouts.find((p) => p.status === "pending" || p.status === "in_transit");
      if (waiting && !params.amount) {
        const { sent } = counting(lk, () => landPayout(lk, waiting));
        return { message: `A payout of ${money(waiting.amount, waiting.currency)} landed in the bank ending ${st.account.bank.last4}. Sent payout.paid.${sentTo(sent)}` };
      }
      const available = availableUsd(lk);
      const amount = params.amount ? Math.round(Number(params.amount)) : available;
      if (!Number.isFinite(amount) || amount < 1) throw new Error(`There is nothing to pay out yet: the balance is ${money(available, "usd")}. Take a payment first.`);
      if (amount > available) throw new Error(`The balance is ${money(available, "usd")}, which is less than ${money(amount, "usd")}.`);
      const { sent } = counting(lk, () => {
        const po = createPayout(lk, { amount, currency: "usd", description: "STRIPE PAYOUT", created: secs(lk.now()) });
        emitEvent(lk, "payout.created", po);
        landPayout(lk, po);
      });
      return { message: `A payout of ${money(amount, "usd")} landed in the bank ending ${st.account.bank.last4}. Sent payout.created and payout.paid.${sentTo(sent)}` };
    },
  },
];
