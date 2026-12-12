/**
 * How records leave the server: a clean copy in the shape the API shows, with the fields an older API version still
 * carries added back, and `expand[]` applied. Also where an id finds its record, and the names the sentences use.
 */
import type { Lk } from "../../define-app.js";
import type { Rec, StripeState } from "./state.js";
import { BASIL, byId, clean, expand, newestFirst, versionBefore } from "./util.js";

type Table = (st: StripeState) => Rec[];

const TABLES: Array<[prefix: string, table: Table]> = [
  ["cus_", (s) => s.customers],
  ["pm_", (s) => s.paymentMethods],
  ["pi_", (s) => s.paymentIntents],
  ["ch_", (s) => s.charges],
  ["seti_", (s) => s.setupIntents],
  ["re_", (s) => s.refunds],
  ["prod_", (s) => s.products],
  ["price_", (s) => s.prices],
  ["in_", (s) => s.invoices],
  ["ii_", (s) => s.invoiceItems],
  ["sub_", (s) => s.subscriptions],
  ["po_", (s) => s.payouts],
  ["txn_", (s) => s.balanceTransactions],
  ["evt_", (s) => s.events],
  ["we_", (s) => s.endpoints],
  ["cs_", (s) => s.checkoutSessions],
  ["acct_", (s) => s.accounts],
  ["trr_", (s) => s.transferReversals],
  ["tr_", (s) => s.transfers],
];

/** What a connected account is called in a sentence: its business name, its email, or its id. */
export function accountName(acct: Rec | undefined, id: unknown = acct?.id): string {
  return acct?.business_profile?.name || acct?.email || String(id ?? "a connected account");
}

/** The record an id names, whatever kind it is. */
export function lookup(st: StripeState, id: string): Rec | undefined {
  for (const [prefix, table] of TABLES) if (id.startsWith(prefix)) return byId(table(st), id);
  return undefined;
}

/** Optional parts of an object that only appear when asked for with expand[]. */
function wanted(paths: string[]): Set<string> {
  const w = new Set<string>();
  for (const p of paths) for (const seg of p.split(".")) w.add(seg);
  return w;
}

/** One record as the API shows it. */
export function show(lk: Lk<StripeState>, rec: Rec, paths: string[] = []): Rec {
  const want = wanted(paths);
  const out = decorate(lk, rec, want);
  return expand(out, paths, (id) => {
    const r = lookup(lk.state, id);
    return r ? decorate(lk, r, want) : undefined;
  });
}

/** A list (or search result) with its rows shown and `expand[]` applied (`data.customer`). */
export function showList(lk: Lk<StripeState>, list: Rec, paths: string[] = []): Rec {
  const want = wanted(paths);
  list.data = list.data.map((r: Rec) => decorate(lk, r, want));
  return expand(list, paths, (id) => {
    const r = lookup(lk.state, id);
    return r ? decorate(lk, r, want) : undefined;
  });
}

const OLD_LISTS = "2022-11-15";

function decorate(lk: Lk<StripeState>, rec: Rec, want: Set<string>): Rec {
  const st = lk.state;
  const out = clean(rec);
  switch (rec.object) {
    case "invoice": {
      if (versionBefore(lk, BASIL)) {
        const pi = rec._pi ? byId(st.paymentIntents, rec._pi) : undefined;
        out.paid = rec.status === "paid";
        out.paid_out_of_band = !!rec._paidOutOfBand;
        out.payment_intent = rec._pi ?? null;
        out.charge = pi?.latest_charge ?? rec._charge ?? null;
        out.subscription = rec.parent?.subscription_details?.subscription ?? null;
        out.tax = null;
        out.total_tax_amounts = [];
        out.subtotal_excluding_tax = rec.subtotal;
        out.total_excluding_tax = rec.total;
      }
      if (want.has("payments")) out.payments = invoicePayments(rec);
      if (want.has("confirmation_secret")) {
        const pi = rec._pi ? byId(st.paymentIntents, rec._pi) : undefined;
        out.confirmation_secret = rec.status === "open" && pi ? { client_secret: pi.client_secret, type: "payment_intent" } : null;
      }
      break;
    }
    case "payment_intent": {
      if (versionBefore(lk, OLD_LISTS)) {
        const ch = st.charges.filter((c) => c.payment_intent === rec.id);
        out.charges = { object: "list", data: newestFirst(ch).map((c) => clean(c)), has_more: false, total_count: ch.length, url: `/v1/charges?payment_intent=${rec.id}` };
      }
      if (versionBefore(lk, BASIL)) out.invoice = rec._invoice ?? null;
      break;
    }
    case "charge": {
      if (versionBefore(lk, BASIL)) out.invoice = rec._invoice ?? null;
      if (versionBefore(lk, OLD_LISTS)) {
        const rs = st.refunds.filter((r) => r.charge === rec.id);
        out.refunds = { object: "list", data: newestFirst(rs).map((r) => clean(r)), has_more: false, total_count: rs.length, url: `/v1/charges/${rec.id}/refunds` };
      }
      break;
    }
    case "subscription": {
      if (versionBefore(lk, BASIL)) {
        const item = rec.items?.data?.[0];
        out.current_period_start = item?.current_period_start ?? rec.start_date;
        out.current_period_end = item?.current_period_end ?? rec.start_date;
      }
      break;
    }
  }
  return out;
}

/** Invoice payments as Stripe lists them (what replaced `invoice.payment_intent`). */
export function invoicePayments(inv: Rec): Rec {
  const rows = ((inv._payments ?? []) as Rec[]).map((p) => ({
    id: p.id,
    object: "invoice_payment",
    amount_paid: p.amount_paid,
    amount_requested: p.amount_requested,
    created: p.created,
    currency: inv.currency,
    invoice: inv.id,
    is_default: true,
    livemode: false,
    payment: { type: "payment_intent", payment_intent: p.payment_intent },
    status: p.status,
    status_transitions: { canceled_at: null, paid_at: p.paid_at ?? null },
  }));
  return { object: "list", data: rows, has_more: false, url: `/v1/invoice_payments?invoice=${inv.id}` };
}

/* ------------------------------------------------------------------ */
/* Names for the sentences                                             */
/* ------------------------------------------------------------------ */

export function customerOf(st: StripeState, id: unknown): Rec | undefined {
  return typeof id === "string" ? byId(st.customers, id) : undefined;
}

/** "Maple Ridge HOA", or the email, or the id. */
export function who(st: StripeState, id: unknown): string {
  const c = customerOf(st, id);
  if (!c) return typeof id === "string" ? id : "a customer";
  return c.name || c.email || c.id;
}

/** "#1043" (the number is `<prefix>-1043`), or "a draft invoice". */
export function invNo(inv: Rec | undefined): string {
  if (!inv?.number) return "a draft invoice";
  const tail = String(inv.number).split("-").pop();
  return `#${tail}`;
}

/** "Card ending 0341" (or "Card"). */
export function cardLabel(pm: Rec | undefined): string {
  return pm?.card?.last4 ? `Card ending ${pm.card.last4}` : "Card";
}
