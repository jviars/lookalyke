/**
 * The Saved data tab: customers, invoices, saved cards, payments, payouts and Connect transfers, read from the fake's own records.
 */
import type { DataPanel, SavedRecordDto } from "../../define-app.js";
import { BRAND_NAMES, isExpired } from "./cards.js";
import { accountName, invNo, who } from "./render.js";
import type { Rec, StripeState } from "./state.js";
import { byId, money, newestFirst } from "./util.js";

const two = (n: number) => String(n).padStart(2, "0");
const expires = (pm: Rec) => `${two(pm.card.exp_month)}/${String(pm.card.exp_year).slice(-2)}`;
const brand = (pm: Rec) => {
  const b = pm.card.brand as string;
  return b === "amex" ? "Amex" : b === "mastercard" ? "Mastercard" : b === "diners" ? "Diners Club" : b === "unionpay" ? "UnionPay" : b === "jcb" ? "JCB" : (BRAND_NAMES[b]?.legacy ?? b);
};

/** "ok" cards, cards that will be refused when charged, cards that are past their date, and cards about to be. */
function cardState(pm: Rec, nowMs: number): "ok" | "declines" | "expired" | "soon" {
  if (isExpired(pm, nowMs)) return "expired";
  if (pm._card?.outcome && pm._card.outcome !== "ok") return "declines";
  const d = new Date(nowMs);
  const monthsLeft = (pm.card.exp_year - d.getUTCFullYear()) * 12 + (pm.card.exp_month - (d.getUTCMonth() + 1));
  return monthsLeft <= 2 ? "soon" : "ok";
}

const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

export const stripeData: DataPanel<StripeState> = {
  collections(lk) {
    const st = lk.state;
    const now = lk.now();
    const nowS = Math.floor(now / 1000);
    const cardOf = (cust: Rec): Rec | undefined => {
      const id = cust.invoice_settings?.default_payment_method;
      return (id ? byId(st.paymentMethods, id) : undefined) ?? st.paymentMethods.find((p) => p.customer === cust.id);
    };

    const customers: SavedRecordDto[] = newestFirst(st.customers)
      .slice(0, 200)
      .map((c) => {
        const pm = cardOf(c);
        const state = pm ? cardState(pm, now) : null;
        return {
          id: c.id,
          primary: c.name || c.email || c.id,
          secondary: c.email ?? c.id,
          meta: !pm ? "No saved card" : state === "expired" ? "Card expired" : `Card ending ${pm.card.last4}`,
          tone: state === "expired" ? "error" : state === "declines" || state === "soon" ? "warn" : undefined,
        };
      });

    const invoices: SavedRecordDto[] = newestFirst(st.invoices)
      .slice(0, 200)
      .map((i) => {
        const overdue = i.status === "open" && i.due_date && i.due_date < nowS;
        const label = i.status === "open" ? (overdue ? "Past due" : "Open") : cap(i.status);
        const refunded = st.charges.filter((c) => c._invoice === i.id).reduce((a, c) => a + c.amount_refunded, 0);
        return {
          id: i.id,
          primary: i.number ? `Invoice ${invNo(i)}` : "Draft invoice",
          secondary: who(st, i.customer),
          meta: `${money(i.amount_due, i.currency)} \u00b7 ${label}${refunded ? ` \u00b7 Refunded ${money(refunded, i.currency)}` : ""}`,
          tone: overdue || i.status === "uncollectible" ? "error" : i.status === "open" ? "warn" : i.status === "void" ? "muted" : undefined,
        };
      });

    const cards: SavedRecordDto[] = newestFirst(st.paymentMethods.filter((p) => p.customer))
      .slice(0, 200)
      .map((pm) => {
        const state = cardState(pm, now);
        return {
          id: pm.id,
          primary: `${brand(pm)} ending ${pm.card.last4}`,
          secondary: who(st, pm.customer),
          meta: state === "expired" ? `Expired ${expires(pm)}` : state === "declines" ? `Expires ${expires(pm)} \u00b7 declines when charged` : `Expires ${expires(pm)}`,
          tone: state === "expired" ? "error" : state === "declines" || state === "soon" ? "warn" : undefined,
        };
      });

    const payments: SavedRecordDto[] = newestFirst(st.charges)
      .slice(0, 200)
      .map((c) => {
        const pm = byId(st.paymentMethods, c.payment_method);
        const failed = c.status === "failed";
        return {
          id: c.id,
          primary: money(c.amount, c.currency),
          secondary: `${pm ? `Card ending ${pm.card.last4}` : "Card"}${c.customer ? ` \u00b7 ${who(st, c.customer)}` : ""}`,
          meta: failed ? `Failed: ${String(c.failure_message ?? "declined").replace(/\.$/, "").toLowerCase()}` : c.refunded ? "Refunded" : c.amount_refunded ? `Refunded ${money(c.amount_refunded, c.currency)}` : c.captured ? "Succeeded" : "On hold",
          tone: failed ? "error" : c.refunded || c.amount_refunded ? "muted" : undefined,
        };
      });

    const payouts: SavedRecordDto[] = newestFirst(st.payouts)
      .slice(0, 100)
      .map((p) => ({
        id: p.id,
        primary: money(p.amount, p.currency),
        secondary: `To the bank ending ${st.account.bank.last4}`,
        meta: cap(String(p.status).replace(/_/g, " ")),
        tone: p.status === "pending" || p.status === "in_transit" ? "warn" : p.status === "failed" ? "error" : p.status === "canceled" ? "muted" : undefined,
      }));

    const transfers: SavedRecordDto[] = newestFirst(st.transfers ?? [])
      .slice(0, 100)
      .map((t) => ({
        id: t.id,
        primary: money(t.amount, t.currency),
        secondary: `To ${accountName(byId(st.accounts ?? [], t.destination), t.destination)}`,
        meta: t.reversed ? "Reversed" : t.amount_reversed ? `Reversed ${money(t.amount_reversed, t.currency)}` : "Sent",
        tone: t.reversed || t.amount_reversed ? "muted" : undefined,
      }));

    return [
      { id: "customers", label: "Customers", records: customers },
      { id: "invoices", label: "Invoices", records: invoices },
      { id: "cards", label: "Saved cards", records: cards },
      { id: "payments", label: "Payments", records: payments },
      { id: "payouts", label: "Payouts", records: payouts },
      ...(transfers.length ? [{ id: "transfers", label: "Transfers", records: transfers }] : []),
    ];
  },
};
