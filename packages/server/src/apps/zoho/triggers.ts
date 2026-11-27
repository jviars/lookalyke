/**
 * Things that happen in Zoho Books without your app asking. "A customer pays an invoice" records a real customer payment
 * against the oldest open invoice (or the one named), so its balance drops, its status moves to paid (or partially paid) and the customer's
 * outstanding amount changes. The real Zoho Books can tell an app about this with a webhook, but only one its owner set up
 * under a workflow rule (Settings > Automation); this fake has no workflow rules and sends none, so your app finds out by asking.
 */
import { DOT, type Lk, type Trigger } from "../../define-app.js";
import { createPayment, isOpen } from "./records.js";
import { money, ptDate, type ZohoState } from "./state.js";

const open = (lk: Lk<ZohoState>) => lk.state.invoices.filter(isOpen);
/** The invoice that has waited longest: the earliest issue date, then the earliest made. */
const oldest = (rows: any[]) => [...rows].sort((a, b) => a.date.localeCompare(b.date) || Number(a.invoice_id) - Number(b.invoice_id))[0];

function pick(lk: Lk<ZohoState>, wanted?: string) {
  const list = open(lk);
  if (wanted) {
    const w = wanted.trim().replace(/^#/, "");
    const hit = list.find((i) => i.invoice_number === w || i.invoice_number === `INV-${w.padStart(6, "0")}` || i.invoice_id === w);
    if (!hit) throw new Error(`There is no open invoice ${wanted}. Pick one that still has a balance.`);
    return hit;
  }
  const hit = oldest(list);
  if (!hit) throw new Error("There is no open invoice to pay. Make one (or load the Busy spring week data) and try again.");
  return hit;
}

export const zohoTriggers: Trigger<ZohoState>[] = [
  {
    id: "customer-pays-invoice",
    label: "A customer pays an invoice",
    hint: (lk) => {
      const inv = oldest(open(lk));
      return inv ? `Zoho Books${DOT}invoice ${inv.invoice_number}, ${inv.customer_name}, ${money(inv.balance)}` : `Zoho Books${DOT}no open invoice yet`;
    },
    run(lk, params) {
      const inv = pick(lk, params.invoice);
      const wanted = params.amount ? Number(params.amount) : inv.balance;
      if (!Number.isFinite(wanted) || wanted <= 0) throw new Error(`"${params.amount}" is not an amount.`);
      const amount = Math.min(wanted, inv.balance);
      const made = createPayment(lk, {
        customer_id: inv.customer_id,
        payment_mode: "banktransfer",
        amount,
        date: ptDate(lk.now()),
        description: `Payment for ${inv.invoice_number}`,
        invoices: [{ invoice_id: inv.invoice_id, amount_applied: amount }],
      });
      const left = lk.state.invoices.find((i) => i.invoice_id === inv.invoice_id)!.balance as number;
      lk.note({ sentence: made.sentence, title: made.title, tag: "payments" });
      return { message: `${inv.customer_name} paid ${money(amount)} on invoice ${inv.invoice_number}${left > 0 ? `, ${money(left)} still owed` : ", now paid in full"} (payment ${(made.body.payment as any).payment_id}). This fake sends no Zoho webhooks (the real one sends them only from workflow rules you set up), so your app finds out by asking.` };
    },
  },
];
