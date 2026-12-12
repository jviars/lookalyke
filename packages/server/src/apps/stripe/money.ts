/**
 * Money that moves inside the account: balance transactions, the balance, and payouts to the bank.
 *
 * Charges are available the moment they succeed (Stripe's test card 4000000000000077 does this too; ordinary test
 * charges wait two days there). Fees are Stripe's usual 2.9% + 30 cents.
 */
import type { FakeApp, Lk } from "../../define-app.js";
import { emitEvent } from "./hooks.js";
import { show, showList } from "./render.js";
import { route } from "./routes.js";
import type { Rec, StripeState } from "./state.js";
import { bad, byId, currency, expandOf, fail, int, listOf, meta, money, need, newId, noSuch, params, pid, secs, stamp, str } from "./util.js";

export const feeFor = (amount: number) => Math.round(amount * 0.029) + 30;

export function addBalanceTxn(lk: Lk<StripeState>, o: { type: string; amount: number; currency: string; source: string | null; description?: string | null; fee?: number; created?: number }): Rec {
  const st = lk.state;
  const fee = o.fee ?? 0;
  const created = o.created ?? secs(lk.now());
  const txn: Rec = stamp(st, {
    id: newId("txn"),
    object: "balance_transaction",
    amount: o.amount,
    available_on: created,
    balance_type: "payments",
    created,
    currency: o.currency,
    description: o.description ?? null,
    exchange_rate: null,
    fee,
    fee_details: fee ? [{ amount: fee, application: null, currency: o.currency, description: "Stripe processing fees", type: "stripe_fee" }] : [],
    net: o.amount - fee,
    reporting_category: o.type === "payout_cancel" ? "payout_reversal" : o.type === "transfer_refund" ? "transfer_reversal" : o.type,
    source: o.source,
    status: "available",
    type: o.type,
  });
  st.balanceTransactions.push(txn);
  return txn;
}

/** What is available and pending, per currency. */
export function balanceOf(lk: Lk<StripeState>): Record<string, { available: number; pending: number }> {
  const now = secs(lk.now());
  const out: Record<string, { available: number; pending: number }> = {};
  for (const t of lk.state.balanceTransactions) {
    const b = (out[t.currency] ??= { available: 0, pending: 0 });
    if (t.available_on <= now) b.available += t.net;
    else b.pending += t.net;
  }
  if (!Object.keys(out).length) out.usd = { available: 0, pending: 0 };
  return out;
}

export const availableUsd = (lk: Lk<StripeState>) => balanceOf(lk).usd?.available ?? 0;

/** How long a payout made through the API takes to land in this fake (a trigger lands it at once). */
export const PAYOUT_LANDS_AFTER_SECONDS = 120;

export function createPayout(lk: Lk<StripeState>, o: { amount: number; currency: string; description?: string | null; method?: string; metadata?: Record<string, string>; statementDescriptor?: string | null; destination?: string | null; automatic?: boolean; created?: number; status?: string }): Rec {
  const st = lk.state;
  const bank = st.account.bank;
  const created = o.created ?? secs(lk.now());
  const id = newId("po");
  const txn = addBalanceTxn(lk, { type: "payout", amount: -o.amount, currency: o.currency, source: id, description: "STRIPE PAYOUT", created });
  const po: Rec = stamp(st, {
    id,
    object: "payout",
    amount: o.amount,
    application_fee: null,
    application_fee_amount: null,
    arrival_date: created + (o.method === "instant" ? 0 : 2 * 86400),
    automatic: !!o.automatic,
    balance_transaction: txn.id,
    created,
    currency: o.currency,
    description: o.description ?? null,
    destination: o.destination ?? bank.id,
    failure_balance_transaction: null,
    failure_code: null,
    failure_message: null,
    livemode: false,
    metadata: o.metadata ?? {},
    method: o.method ?? "standard",
    original_payout: null,
    payout_method: o.destination ?? bank.id,
    reconciliation_status: "not_applicable",
    reversed_by: null,
    source_type: "card",
    statement_descriptor: o.statementDescriptor ?? null,
    status: o.status ?? "pending",
    trace_id: null,
    type: "bank_account",
  });
  st.payouts.push(po);
  return po;
}

/** Money lands: pending (or in transit) becomes paid, and Stripe says so. */
export function landPayout(lk: Lk<StripeState>, po: Rec) {
  if (po.status === "paid") return;
  po.status = "paid";
  emitEvent(lk, "payout.paid", po);
}

/** Payouts made through the API land after a couple of minutes. Checked at the start of every request. */
export function settlePayouts(lk: Lk<StripeState>) {
  const now = secs(lk.now());
  for (const po of lk.state.payouts) if ((po.status === "pending" || po.status === "in_transit") && now >= po.created + PAYOUT_LANDS_AFTER_SECONDS) landPayout(lk, po);
}

/** The account the sandbox's key belongs to (`GET /v1/account`, which apps use to check a key works). */
function accountObject(lk: Lk<StripeState>): Rec {
  const a = lk.state.account;
  return {
    id: a.id,
    object: "account",
    business_profile: { annual_revenue: null, estimated_worker_count: null, mcc: "7349", name: a.name, product_description: null, support_address: null, support_email: null, support_phone: null, support_url: null, url: null },
    business_type: null,
    capabilities: { card_payments: "active", transfers: "active" },
    charges_enabled: true,
    controller: { type: "account" },
    country: a.country,
    created: a.created,
    default_currency: "usd",
    details_submitted: true,
    email: null,
    metadata: {},
    payouts_enabled: true,
    settings: {
      branding: { icon: null, logo: null, primary_color: null, secondary_color: null },
      card_payments: { decline_on: { avs_failure: false, cvc_failure: false }, statement_descriptor_prefix: null, statement_descriptor_prefix_kana: null, statement_descriptor_prefix_kanji: null },
      dashboard: { display_name: a.name, timezone: "Etc/UTC" },
      payments: { statement_descriptor: a.name.toUpperCase().slice(0, 22), statement_descriptor_kana: null, statement_descriptor_kanji: null },
      payouts: { debit_negative_balances: true, schedule: { delay_days: 2, interval: "daily" }, statement_descriptor: null },
    },
    type: "standard",
  };
}

export function mountMoneyRoutes(app: FakeApp) {
  const r = route(app);

  r.get("/v1/account", async (_c, lk) => {
    lk.note({ sentence: `Read the Stripe account (${lk.state.account.name})`, title: "Read the account" });
    return Response.json(accountObject(lk));
  });

  r.get("/v1/accounts/:id", async (c, lk) => {
    if (pid(c) !== lk.state.account.id) {
      // A connected account (see transfers.ts).
      const acct = byId(lk.state.accounts, pid(c)) ?? noSuch("account", pid(c));
      const p = await params(c);
      return Response.json(show(lk, acct, expandOf(p)));
    }
    lk.note({ sentence: `Read the Stripe account (${lk.state.account.name})`, title: "Read the account" });
    return Response.json(accountObject(lk));
  });

  r.get("/v1/balance", async (_c, lk) => {
    const bal = balanceOf(lk);
    const rows = (pick: "available" | "pending") => Object.entries(bal).map(([c, b]) => ({ amount: b[pick], currency: c, source_types: { card: b[pick] } }));
    return Response.json({
      object: "balance",
      available: rows("available"),
      connect_reserved: Object.keys(bal).map((c) => ({ amount: 0, currency: c })),
      instant_available: Object.entries(bal).map(([c, b]) => ({ amount: b.available, currency: c, source_types: { card: b.available } })),
      livemode: false,
      pending: rows("pending"),
      refund_and_dispute_prefunding: { available: Object.keys(bal).map((c) => ({ amount: 0, currency: c })), pending: Object.keys(bal).map((c) => ({ amount: 0, currency: c })) },
    });
  });

  r.get("/v1/balance_transactions/:id", async (c, lk) => {
    const t = byId(lk.state.balanceTransactions, pid(c)) ?? noSuch("balance_transaction", pid(c));
    const p = await params(c);
    return Response.json(show(lk, t, expandOf(p)));
  });

  r.get("/v1/balance_transactions", async (c, lk) => {
    const p = await params(c);
    let rows = lk.state.balanceTransactions;
    const type = str(p.type, "type");
    const source = str(p.source, "source");
    const payout = str(p.payout, "payout");
    const cur = currency(p.currency);
    if (type) rows = rows.filter((t) => t.type === type);
    if (source) rows = rows.filter((t) => t.source === source);
    if (payout) rows = rows.filter((t) => t.source === payout);
    if (cur) rows = rows.filter((t) => t.currency === cur);
    return Response.json(showList(lk, listOf(rows, p, { url: "/v1/balance_transactions", resource: "balance_transaction" }), expandOf(p)));
  });

  /* ----- payouts ----- */

  r.post("/v1/payouts", async (c, lk) => {
    const p = await params(c);
    const amount = int(need(p.amount, "amount"), "amount")!;
    const cur = currency(need(p.currency, "currency"))!;
    if (amount < 1) bad("Invalid positive integer", "amount", "parameter_invalid_integer");
    const method = str(p.method, "method") ?? "standard";
    if (method !== "standard" && method !== "instant") bad(`Invalid method: must be one of standard or instant`, "method");
    const dest = str(p.destination, "destination") ?? null;
    if (dest && dest !== lk.state.account.bank.id) noSuch("external account", dest, "destination");
    const avail = balanceOf(lk)[cur]?.available ?? 0;
    if (amount > avail) fail(400, "invalid_request_error", "You have insufficient funds in your Stripe account for this transfer. Your card balance is too low. You can use the /v1/balance endpoint to view your Stripe balance (for more details, see stripe.com/docs/api#balance).", { code: "balance_insufficient" });
    const po = createPayout(lk, { amount, currency: cur, description: str(p.description, "description"), method, metadata: meta(p.metadata), statementDescriptor: str(p.statement_descriptor, "statement_descriptor"), destination: dest });
    emitEvent(lk, "payout.created", po);
    if (method === "instant") landPayout(lk, po);
    lk.note({ sentence: `Paid out ${money(amount, cur)} to the bank ending ${lk.state.account.bank.last4}`, title: `Pay out ${money(amount, cur)}` });
    return Response.json(show(lk, po, expandOf(p)));
  });

  r.get("/v1/payouts/:id", async (c, lk) => {
    const po = byId(lk.state.payouts, pid(c)) ?? noSuch("payout", pid(c));
    const p = await params(c);
    return Response.json(show(lk, po, expandOf(p)));
  });

  r.post("/v1/payouts/:id", async (c, lk) => {
    const po = byId(lk.state.payouts, pid(c)) ?? noSuch("payout", pid(c));
    const p = await params(c);
    if (p.metadata !== undefined) po.metadata = meta(p.metadata, po.metadata) ?? po.metadata;
    if (p.description !== undefined) po.description = str(p.description, "description") ?? null;
    return Response.json(show(lk, po, expandOf(p)));
  });

  r.post("/v1/payouts/:id/cancel", async (c, lk) => {
    const po = byId(lk.state.payouts, pid(c)) ?? noSuch("payout", pid(c));
    if (po.status !== "pending") bad(`This payout can't be canceled because it has a status of ${po.status}. Only pending payouts can be canceled.`, undefined);
    addBalanceTxn(lk, { type: "payout_cancel", amount: po.amount, currency: po.currency, source: po.id, description: "STRIPE PAYOUT (cancelled)" });
    po.status = "canceled";
    emitEvent(lk, "payout.canceled", po);
    lk.note({ sentence: `Canceled the payout of ${money(po.amount, po.currency)}`, title: "Cancel payout" });
    const p = await params(c);
    return Response.json(show(lk, po, expandOf(p)));
  });

  r.get("/v1/payouts", async (c, lk) => {
    const p = await params(c);
    let rows = lk.state.payouts;
    const status = str(p.status, "status");
    const dest = str(p.destination, "destination");
    if (status) rows = rows.filter((x) => x.status === status);
    if (dest) rows = rows.filter((x) => x.destination === dest);
    return Response.json(showList(lk, listOf(rows, p, { url: "/v1/payouts", resource: "payout" }), expandOf(p)));
  });
}
