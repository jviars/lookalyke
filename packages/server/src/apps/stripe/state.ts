/**
 * What the Stripe fake keeps for a sandbox: plain JSON, saved after every request.
 *
 * Records are stored in the shape the API shows them (ids where Stripe shows ids), plus a few fields that start with
 * `_` for Lookalyke's own bookkeeping. Those never leave the server (`clean` strips them).
 */
import type { Lk } from "../../define-app.js";
import { randomBase62 } from "../../ids.js";
import { newId, secs } from "./util.js";

export type Rec = Record<string, any>;

export interface StripeState {
  booted: boolean;
  /** Counts records so lists keep their order when two share a second. */
  seq: number;
  account: {
    id: string;
    /** What invoices say it is from. */
    name: string;
    country: string;
    created: number;
    /** Account-wide invoice numbering: `<prefix>-<4 digits>`. */
    invoicePrefix: string;
    nextInvoiceNumber: number;
    bank: { id: string; last4: string; bankName: string };
  };
  customers: Rec[];
  paymentMethods: Rec[];
  tokens: Rec[];
  setupIntents: Rec[];
  paymentIntents: Rec[];
  charges: Rec[];
  refunds: Rec[];
  products: Rec[];
  prices: Rec[];
  invoices: Rec[];
  invoiceItems: Rec[];
  subscriptions: Rec[];
  payouts: Rec[];
  balanceTransactions: Rec[];
  events: Rec[];
  endpoints: Rec[];
  checkoutSessions: Rec[];
  /** Connect: the platform's connected accounts, its transfers to them, and reversals of those. */
  accounts: Rec[];
  transfers: Rec[];
  transferReversals: Rec[];
  /** Idempotency-Key -> what the first request answered. */
  idempotency: Record<string, { fp: string; status: number; body: string; at: number; requestId: string }>;
  /** Ids that were deleted (a deleted customer still answers `{ deleted: true }`). */
  deleted: Record<string, string>;
  seed: string | null;
}

export const freshState = (): StripeState => ({
  booted: false,
  seq: 0,
  account: { id: "", name: "Lookalyke Sandbox", country: "US", created: 0, invoicePrefix: "", nextInvoiceNumber: 1001, bank: { id: "", last4: "6789", bankName: "STRIPE TEST BANK" } },
  customers: [],
  paymentMethods: [],
  tokens: [],
  setupIntents: [],
  paymentIntents: [],
  charges: [],
  refunds: [],
  products: [],
  prices: [],
  invoices: [],
  invoiceItems: [],
  subscriptions: [],
  payouts: [],
  balanceTransactions: [],
  events: [],
  endpoints: [],
  checkoutSessions: [],
  accounts: [],
  transfers: [],
  transferReversals: [],
  idempotency: {},
  deleted: {},
  seed: null,
});

/** The dashboard's "next card payment" controls (Break things). */
export type CardOutcomeSetting = "success" | "declined" | "insufficient_funds" | "expired";
export interface StripeSettings {
  cardOutcome: CardOutcomeSetting;
  /** "next": the outcome applies once, then goes back to success. "every": until changed. */
  cardScope: "next" | "every";
}
export const defaultSettings = (): StripeSettings => ({ cardOutcome: "success", cardScope: "next" });

/** First use: the account exists (its id, its invoice prefix, the bank payouts go to). */
export function boot(lk: Lk<StripeState>) {
  const st = lk.state;
  // Sandboxes saved before Connect was added have no lists for it.
  st.accounts ??= [];
  st.transfers ??= [];
  st.transferReversals ??= [];
  if (st.booted) return;
  st.booted = true;
  const now = secs(lk.now());
  st.account.id = `acct_1${randomBase62(15)}`;
  st.account.created = now;
  st.account.invoicePrefix = randomBase62(8).toUpperCase().replace(/[^A-Z0-9]/g, "X");
  st.account.bank = { id: newId("ba"), last4: "6789", bankName: "STRIPE TEST BANK" };
}

/** "next"/"every" and the outcome the dashboard names ("goes-through", "insufficient"), whichever spelling it sends. */
export function outcomeSetting(lk: Lk<StripeState>): { outcome: Exclude<CardOutcomeSetting, "success"> | null; scope: "next" | "every" } {
  const raw = String(lk.settings.cardOutcome ?? "success");
  const outcome = raw === "declined" ? "declined" : raw === "insufficient_funds" || raw === "insufficient" ? "insufficient_funds" : raw === "expired" ? "expired" : null;
  return { outcome, scope: lk.settings.cardScope === "every" ? "every" : "next" };
}
