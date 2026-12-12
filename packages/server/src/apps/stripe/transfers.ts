/**
 * Connect, the part a platform uses to pay the businesses it works with: connected accounts (`/v1/accounts`), the
 * onboarding link (`/v1/account_links`), transfers from the platform's balance to a connected account, and reversals
 * that take some or all of a transfer back.
 *
 * A connected account is ready the moment it is made: there is no onboarding to finish, so a capability it asks for
 * is active at once (a Standard account has them all). An account link goes straight back to its `return_url`.
 * Transfers move money out of the platform's balance; one tied to a charge (`source_transaction`) may use that charge's
 * money even before it is available, as on Stripe. What a connected account does with the money is not kept.
 */
import type { FakeApp, Lk } from "../../define-app.js";
import { randomBase62 } from "../../ids.js";
import { emitEvent } from "./hooks.js";
import { addBalanceTxn, balanceOf } from "./money.js";
import { accountName, show, showList } from "./render.js";
import { route } from "./routes.js";
import type { Rec, StripeState } from "./state.js";
import { bad, byId, currency, expandOf, fail, int, isObj, listOf, meta, money, need, newId, noSuch, params, pid, secs, stamp, str } from "./util.js";

const ACCOUNT_TYPES = ["standard", "express", "custom"] as const;

/** Who controls the account and pays its fees, as Stripe describes each kind. */
function controllerFor(type: string): Rec {
  if (type === "standard") return { fees: { payer: "account" }, is_controller: true, losses: { payments: "stripe" }, requirement_collection: "stripe", stripe_dashboard: { type: "full" }, type: "application" };
  if (type === "express") return { fees: { payer: "application_express" }, is_controller: true, losses: { payments: "application" }, requirement_collection: "stripe", stripe_dashboard: { type: "express" }, type: "application" };
  return { fees: { payer: "application_custom" }, is_controller: true, losses: { payments: "application" }, requirement_collection: "application", stripe_dashboard: { type: "none" }, type: "application" };
}

/** `capabilities[transfers][requested]=true` and the like: every capability asked for is active at once. */
function capabilitiesFrom(v: unknown, current: Rec = {}): Rec {
  if (v === undefined || v === "") return current;
  if (!isObj(v)) bad("Invalid object", "capabilities");
  const out: Rec = { ...current };
  for (const [name, ask] of Object.entries(v as Rec)) {
    if (!isObj(ask)) bad("Invalid object", `capabilities[${name}]`);
    const requested = (ask as Rec).requested;
    if (requested === true || requested === "true") out[name] = "active";
    else if (requested === false || requested === "false") delete out[name];
  }
  return out;
}

function businessProfile(v: unknown, current: Rec | null = null): Rec | null {
  if (v === undefined) return current;
  if (v === "") return null;
  if (!isObj(v)) bad("Invalid object", "business_profile");
  const p = v as Rec;
  const base = current ?? { annual_revenue: null, estimated_worker_count: null, mcc: null, name: null, product_description: null, support_address: null, support_email: null, support_phone: null, support_url: null, url: null };
  return { ...base, ...(p.name !== undefined ? { name: str(p.name, "business_profile[name]") ?? null } : {}), ...(p.mcc !== undefined ? { mcc: str(p.mcc, "business_profile[mcc]") ?? null } : {}), ...(p.url !== undefined ? { url: str(p.url, "business_profile[url]") ?? null } : {}), ...(p.product_description !== undefined ? { product_description: str(p.product_description, "business_profile[product_description]") ?? null } : {}) };
}

/** A transfer's reversals, the way the transfer shows them. */
function reversalList(st: StripeState, tr: Rec): Rec {
  const data = st.transferReversals.filter((r) => r.transfer === tr.id).sort((a, b) => b.created - a.created || (b._seq ?? 0) - (a._seq ?? 0));
  return { object: "list", data, has_more: false, total_count: data.length, url: `/v1/transfers/${tr.id}/reversals` };
}

/** A copy of the transfer with its reversals filled in, ready for `show` (the stored one keeps none). */
function withReversals(st: StripeState, tr: Rec): Rec {
  return { ...tr, reversals: reversalList(st, tr) };
}

export function mountTransferRoutes(app: FakeApp) {
  const r = route(app);
  const connected = (lk: Lk<StripeState>, id: string, param?: string): Rec => byId(lk.state.accounts, id) ?? noSuch("account", id, param);

  /* ----- connected accounts ----- */

  r.post("/v1/accounts", async (c, lk) => {
    const st = lk.state;
    const p = await params(c);
    const type = str(p.type, "type") ?? (isObj(p.controller) ? "none" : "standard");
    if (type !== "none" && !(ACCOUNT_TYPES as readonly string[]).includes(type)) bad(`Invalid type: must be one of custom, express, none, or standard`, "type");
    if ((type === "express" || type === "custom") && p.capabilities === undefined) {
      bad("You must request the `transfers` or `card_payments` capability (or both) when creating an Express or Custom account.", "capabilities");
    }
    const created = secs(lk.now());
    const id = `acct_1${randomBase62(15)}`;
    const caps = type === "standard" ? { card_payments: "active", transfers: "active" } : capabilitiesFrom(p.capabilities);
    const acct: Rec = stamp(st, {
      id,
      object: "account",
      business_profile: businessProfile(p.business_profile),
      business_type: str(p.business_type, "business_type") ?? null,
      capabilities: caps,
      charges_enabled: true,
      controller: controllerFor(type === "none" ? "custom" : type),
      country: str(p.country, "country") ?? st.account.country,
      created,
      default_currency: currency(p.default_currency, "default_currency") ?? "usd",
      details_submitted: true,
      email: str(p.email, "email") ?? null,
      external_accounts: { object: "list", data: [], has_more: false, total_count: 0, url: `/v1/accounts/${id}/external_accounts` },
      metadata: meta(p.metadata) ?? {},
      payouts_enabled: true,
      type,
    });
    st.accounts.push(acct);
    lk.note({ sentence: `Made ${type === "none" ? "a" : `an ${type === "standard" ? "Standard" : type === "express" ? "Express" : "Custom"}`} connected account, ${accountName(acct)}`, title: "Add connected account", tag: "payments" });
    return Response.json(show(lk, acct, expandOf(p)));
  });

  r.get("/v1/accounts", async (c, lk) => {
    const p = await params(c);
    return Response.json(showList(lk, listOf(lk.state.accounts, p, { url: "/v1/accounts", resource: "account" }), expandOf(p)));
  });

  r.post("/v1/accounts/:id", async (c, lk) => {
    if (pid(c) === lk.state.account.id) bad("You can only update the platform's own account from the Dashboard.", undefined);
    const acct = connected(lk, pid(c));
    const p = await params(c);
    const before = structuredClone(acct);
    if (p.metadata !== undefined) acct.metadata = meta(p.metadata, acct.metadata) ?? acct.metadata;
    if (p.email !== undefined) acct.email = str(p.email, "email", { nullable: true }) ?? null;
    if (p.business_type !== undefined) acct.business_type = str(p.business_type, "business_type", { nullable: true }) ?? null;
    if (p.default_currency !== undefined) acct.default_currency = currency(p.default_currency, "default_currency") ?? acct.default_currency;
    acct.business_profile = businessProfile(p.business_profile, acct.business_profile);
    if (acct.type !== "standard") acct.capabilities = capabilitiesFrom(p.capabilities, acct.capabilities);
    const previous: Rec = {};
    for (const k of Object.keys(acct)) if (!k.startsWith("_") && JSON.stringify(before[k]) !== JSON.stringify(acct[k])) previous[k] = before[k] ?? null;
    if (Object.keys(previous).length) emitEvent(lk, "account.updated", acct, { previous });
    return Response.json(show(lk, acct, expandOf(p)));
  });

  r.delete("/v1/accounts/:id", async (c, lk) => {
    const st = lk.state;
    if (pid(c) === st.account.id) bad("You cannot delete your own account.", undefined);
    const acct = connected(lk, pid(c));
    st.accounts = st.accounts.filter((a) => a.id !== acct.id);
    st.deleted[acct.id] = "account";
    lk.note({ sentence: `Deleted connected account ${accountName(acct)}`, title: "Delete connected account", tag: "payments" });
    return Response.json({ id: acct.id, object: "account", deleted: true });
  });

  r.post("/v1/account_links", async (c, lk) => {
    const p = await params(c);
    const id = str(need(p.account, "account"), "account")!;
    const acct = connected(lk, id, "account");
    const type = str(need(p.type, "type"), "type")!;
    if (type !== "account_onboarding" && type !== "account_update") bad("Invalid type: must be one of account_onboarding or account_update", "type");
    const returnUrl = str(p.return_url, "return_url");
    if (!returnUrl) bad("Missing required param: return_url.", "return_url", "parameter_missing");
    const created = secs(lk.now());
    lk.note({ sentence: `Made an onboarding link for ${accountName(acct)}; it goes straight to your return_url, since the account is ready`, title: "Make an onboarding link", tag: "payments" });
    return Response.json({ object: "account_link", created, expires_at: created + 300, url: returnUrl });
  });

  /* ----- transfers ----- */

  r.post("/v1/transfers", async (c, lk) => {
    const st = lk.state;
    const p = await params(c);
    const amount = int(need(p.amount, "amount"), "amount")!;
    if (amount < 1) bad("Invalid positive integer", "amount", "parameter_invalid_integer");
    const cur = currency(need(p.currency, "currency"))!;
    const destId = str(need(p.destination, "destination"), "destination")!;
    if (destId === st.account.id) bad("You cannot transfer to your own account.", "destination");
    const dest = byId(st.accounts, destId) ?? noSuch("destination", destId, "destination");
    if (dest.capabilities?.transfers !== "active" && dest.capabilities?.legacy_payments !== "active") {
      bad(`Your destination account needs to have at least one of the following capabilities enabled: transfers, crypto_transfers, legacy_payments`, "destination", "insufficient_capabilities_for_transfer");
    }
    const sourceId = str(p.source_transaction, "source_transaction") ?? null;
    if (sourceId) {
      const charge = byId(st.charges, sourceId) ?? noSuch("charge", sourceId, "source_transaction");
      if (charge.status !== "succeeded" || !charge.captured) bad(`The source_transaction ${charge.id} has not been captured. Capture the charge before transferring its funds.`, "source_transaction");
      if (charge.currency !== cur) bad(`The currency of source_transaction's balance transaction (${charge.currency}) must be the same as the transfer currency (${cur})`, "currency");
      const used = st.transfers.filter((t) => t.source_transaction === charge.id).reduce((a, t) => a + t.amount - t.amount_reversed, 0);
      const left = charge.amount_captured - charge.amount_refunded - used;
      if (amount > left) bad(`Insufficient funds on the source_transaction: the transfer of ${money(amount, cur)} is more than the ${money(Math.max(0, left), cur)} left on ${charge.id}.`, "amount", "balance_insufficient");
    } else if (amount > (balanceOf(lk)[cur]?.available ?? 0)) {
      fail(400, "invalid_request_error", "You have insufficient available funds in your Stripe account. Try adding funds directly to your available balance by creating Charges using the 4000000000000077 test card. See: https://stripe.com/docs/testing#available-balance", { code: "balance_insufficient" });
    }
    const id = newId("tr");
    const txn = addBalanceTxn(lk, { type: "transfer", amount: -amount, currency: cur, source: id, description: str(p.description, "description") ?? null });
    const tr: Rec = stamp(st, {
      id,
      object: "transfer",
      amount,
      amount_reversed: 0,
      balance_transaction: txn.id,
      created: secs(lk.now()),
      currency: cur,
      description: str(p.description, "description") ?? null,
      destination: dest.id,
      destination_payment: `py_${randomBase62(24)}`,
      livemode: false,
      metadata: meta(p.metadata) ?? {},
      reversed: false,
      source_transaction: sourceId,
      source_type: str(p.source_type, "source_type") ?? "card",
      transfer_group: str(p.transfer_group, "transfer_group") ?? null,
    });
    st.transfers.push(tr);
    emitEvent(lk, "transfer.created", withReversals(st, tr));
    lk.note({ sentence: `Sent ${money(amount, cur)} to ${accountName(dest)}${sourceId ? ` from charge ${sourceId}` : ""}`, title: `Transfer ${money(amount, cur)}`, tag: "payments" });
    return Response.json(show(lk, withReversals(st, tr), expandOf(p)));
  });

  r.get("/v1/transfers", async (c, lk) => {
    const p = await params(c);
    let rows = lk.state.transfers;
    const dest = str(p.destination, "destination");
    const group = str(p.transfer_group, "transfer_group");
    if (dest) rows = rows.filter((t) => t.destination === dest);
    if (group) rows = rows.filter((t) => t.transfer_group === group);
    rows = rows.map((t) => withReversals(lk.state, t));
    return Response.json(showList(lk, listOf(rows, p, { url: "/v1/transfers", resource: "transfer" }), expandOf(p)));
  });

  r.get("/v1/transfers/:id/reversals/:rev", async (c, lk) => {
    const tr = byId(lk.state.transfers, pid(c)) ?? noSuch("transfer", pid(c));
    const rev = lk.state.transferReversals.find((x) => x.id === pid(c, "rev") && x.transfer === tr.id) ?? noSuch("transfer_reversal", pid(c, "rev"));
    const p = await params(c);
    return Response.json(show(lk, rev, expandOf(p)));
  });

  r.post("/v1/transfers/:id/reversals/:rev", async (c, lk) => {
    const tr = byId(lk.state.transfers, pid(c)) ?? noSuch("transfer", pid(c));
    const rev = lk.state.transferReversals.find((x) => x.id === pid(c, "rev") && x.transfer === tr.id) ?? noSuch("transfer_reversal", pid(c, "rev"));
    const p = await params(c);
    if (p.metadata !== undefined) rev.metadata = meta(p.metadata, rev.metadata ?? {}) ?? rev.metadata;
    return Response.json(show(lk, rev, expandOf(p)));
  });

  r.get("/v1/transfers/:id/reversals", async (c, lk) => {
    const tr = byId(lk.state.transfers, pid(c)) ?? noSuch("transfer", pid(c));
    const p = await params(c);
    const rows = lk.state.transferReversals.filter((x) => x.transfer === tr.id);
    return Response.json(showList(lk, listOf(rows, p, { url: `/v1/transfers/${tr.id}/reversals`, resource: "transfer_reversal" }), expandOf(p)));
  });

  r.post("/v1/transfers/:id/reversals", async (c, lk) => {
    const st = lk.state;
    const tr = byId(st.transfers, pid(c)) ?? noSuch("transfer", pid(c));
    const p = await params(c);
    const left = tr.amount - tr.amount_reversed;
    if (left <= 0) bad(`Transfer ${tr.id} has already been fully reversed.`, undefined, "transfer_already_reversed");
    const amount = p.amount === undefined ? left : int(p.amount, "amount")!;
    if (amount < 1) bad("Invalid positive integer", "amount", "parameter_invalid_integer");
    if (amount > left) bad(`You cannot reverse ${money(amount, tr.currency)}: only ${money(left, tr.currency)} of transfer ${tr.id} is left to reverse.`, "amount");
    const id = newId("trr");
    const txn = addBalanceTxn(lk, { type: "transfer_refund", amount, currency: tr.currency, source: id, description: str(p.description, "description") ?? null });
    const rev: Rec = stamp(st, {
      id,
      object: "transfer_reversal",
      amount,
      balance_transaction: txn.id,
      created: secs(lk.now()),
      currency: tr.currency,
      destination_payment_refund: `pyr_${randomBase62(24)}`,
      metadata: meta(p.metadata) ?? {},
      source_refund: null,
      transfer: tr.id,
    });
    st.transferReversals.push(rev);
    tr.amount_reversed += amount;
    tr.reversed = tr.amount_reversed >= tr.amount;
    emitEvent(lk, "transfer.reversed", withReversals(st, tr));
    const dest = byId(st.accounts, tr.destination);
    lk.note({ sentence: `Took back ${money(amount, tr.currency)} of the ${money(tr.amount, tr.currency)} sent to ${accountName(dest, tr.destination)}${tr.reversed ? " (all of it now)" : ""}`, title: `Reverse ${money(amount, tr.currency)}`, tag: "payments" });
    return Response.json(show(lk, rev, expandOf(p)));
  });

  r.get("/v1/transfers/:id", async (c, lk) => {
    const tr = byId(lk.state.transfers, pid(c)) ?? noSuch("transfer", pid(c));
    const p = await params(c);
    return Response.json(show(lk, withReversals(lk.state, tr), expandOf(p)));
  });

  r.post("/v1/transfers/:id", async (c, lk) => {
    const tr = byId(lk.state.transfers, pid(c)) ?? noSuch("transfer", pid(c));
    const p = await params(c);
    const before = structuredClone(tr);
    if (p.metadata !== undefined) tr.metadata = meta(p.metadata, tr.metadata) ?? tr.metadata;
    if (p.description !== undefined) tr.description = str(p.description, "description", { nullable: true }) ?? null;
    const previous: Rec = {};
    for (const k of ["metadata", "description"]) if (JSON.stringify(before[k]) !== JSON.stringify(tr[k])) previous[k] = before[k] ?? null;
    if (Object.keys(previous).length) emitEvent(lk, "transfer.updated", withReversals(lk.state, tr), { previous });
    return Response.json(show(lk, withReversals(lk.state, tr), expandOf(p)));
  });
}
