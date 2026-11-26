/**
 * Things that happen in QuickBooks without your app asking. "A customer pays an invoice" records a real Payment against
 * the oldest open invoice (or the one named), so its Balance drops and the customer's balance moves, and sends the
 * webhook QuickBooks would: Payment Create and Invoice Update.
 */
import { DOT, type Lk, type Trigger } from "../../define-app.js";
import { flushChanges, writeEntity, type Ctx } from "./records.js";
import { invoiceName, isVoided, money, ptDate, type QbState } from "./state.js";

const open = (lk: Lk<QbState>) => lk.state.data.Invoice.filter((i) => !isVoided(i) && Number(i.Balance) > 0);

/** Oldest first: the one that has waited longest (earliest invoice date, then the one made first). */
const oldestFirst = (a: any, b: any) => String(a.TxnDate).localeCompare(String(b.TxnDate)) || Number(a.Id) - Number(b.Id);

/** The invoice to pay: named by number (with or without #) or id, or else the oldest open one. */
function pick(lk: Lk<QbState>, wanted?: string) {
  const list = open(lk);
  if (wanted) {
    const w = wanted.trim().replace(/^#/, "");
    const hit = list.find((i) => i.DocNumber === w || i.Id === w);
    if (!hit) throw new Error(`There is no open invoice ${wanted}. Pick one that still has a balance.`);
    return hit;
  }
  const oldest = [...list].sort(oldestFirst)[0];
  if (!oldest) throw new Error("There is no open invoice to pay. Make one (or load the Busy spring week data) and try again.");
  return oldest;
}

export const quickbooksTriggers: Trigger<QbState>[] = [
  {
    id: "customer-pays-invoice",
    label: "A customer pays an invoice",
    hint: (lk) => {
      const inv = [...open(lk)].sort(oldestFirst)[0];
      return inv ? `QuickBooks${DOT}invoice ${invoiceName(inv)}, ${inv.CustomerRef.name}, ${money(inv.Balance)}` : `QuickBooks${DOT}no open invoice yet`;
    },
    run(lk, params) {
      const inv = pick(lk, params.invoice);
      const wantedAmount = params.amount ? Number(params.amount) : inv.Balance;
      if (!Number.isFinite(wantedAmount) || wantedAmount <= 0) throw new Error(`"${params.amount}" is not an amount.`);
      const amount = Math.min(wantedAmount, inv.Balance);
      const ctx: Ctx = { lk, changes: [] };
      const undeposited = lk.state.data.Account.find((a) => a.Name === "Undeposited Funds");
      const made = writeEntity(ctx, "Payment", {
        CustomerRef: { value: inv.CustomerRef.value },
        TotalAmt: amount,
        TxnDate: ptDate(lk.now()),
        ...(undeposited ? { DepositToAccountRef: { value: undeposited.Id } } : {}),
        Line: [{ Amount: amount, LinkedTxn: [{ TxnId: inv.Id, TxnType: "Invoice" }] }],
      });
      const refs = flushChanges(lk, ctx.changes);
      const left = (lk.state.data.Invoice.find((i) => i.Id === inv.Id) ?? inv).Balance as number;
      const sent = refs.length ? `Sent Payment Create and Invoice Update to ${refs.length === 1 ? "1 address" : `${refs.length} addresses`}.` : "Nothing was sent: no address is set under Webhooks for QuickBooks.";
      return { message: `${inv.CustomerRef.name} paid ${money(amount)} on invoice ${invoiceName(inv)}${left > 0 ? `, ${money(left)} still owed` : ", now paid in full"} (payment ${(made.body.Payment as any).Id}). ${sent}` };
    },
  },
];
