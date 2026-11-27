/**
 * What PayPal keeps for a sandbox. Orders carry their captures, authorizations and refunds inside
 * `purchase_units[].payments`, exactly where PayPal shows them. Never holds the sandbox's keys.
 */
import type { Lk } from "../../define-app.js";
import { createHash } from "node:crypto";
import { deriveHex } from "../../ids.js";
import { merchantId, upper, type J } from "./util.js";

export interface PayPalState {
  seed: string | null;
  /** APP-80W284485P519543T, shown as the app_id of an access token. */
  appId: string;
  merchant: { merchant_id: string; email: string; business_name: string };
  /** The access tokens handed out lately (a short hash of each, never the token), with when they stop working. A token not listed here, from before a reset, still works. */
  tokens: Array<{ hash: string; at: number; expires: number }>;
  orders: J[];
  webhooks: Array<{ id: string; url: string; event_types: string[]; created_at: number }>;
  /** Webhook events sent, newest last (so `GET /v1/notifications/webhooks-events` has something to show). */
  events: J[];
  /** PayPal-Request-Ids seen: what was answered first, and (`ref`) the id of what the call made. */
  idem: Record<string, { status: number; body: unknown; ref?: string }>;
}

export function freshState(): PayPalState {
  return {
    seed: null,
    appId: `APP-${upper(17)}`,
    merchant: { merchant_id: merchantId(), email: "payments@maplecrew.example", business_name: "Maple Crew HQ" },
    tokens: [],
    orders: [],
    webhooks: [],
    events: [],
    idem: {},
  };
}

export type Lks = Lk<PayPalState>;

/** The people who can pay in this sandbox. A buyer who approves an order is the first of them unless the order says otherwise. */
export interface Buyer {
  given_name: string;
  surname: string;
  email: string;
  payer_id: string;
  address: { address_line_1: string; admin_area_2: string; admin_area_1: string; postal_code: string; country_code: string };
}
export const BUYERS: Buyer[] = [
  { given_name: "Dana", surname: "Whitfield", email: "dana.whitfield@personal.example.com", payer_id: "QYR5Z8XDVJNXQ", address: { address_line_1: "12 Elm Court", admin_area_2: "Maple Ridge", admin_area_1: "OH", postal_code: "44021", country_code: "US" } },
  { given_name: "Marcus", surname: "Ortega", email: "marcus.ortega@personal.example.com", payer_id: "9XK3M7LPDQ2HW", address: { address_line_1: "88 Harbor Street", admin_area_2: "Maple Ridge", admin_area_1: "OH", postal_code: "44021", country_code: "US" } },
  { given_name: "Priya", surname: "Nair", email: "priya.nair@personal.example.com", payer_id: "T4NB8CF2RVQ6E", address: { address_line_1: "3 Pine Court", admin_area_2: "Maple Ridge", admin_area_1: "OH", postal_code: "44021", country_code: "US" } },
  { given_name: "Harper", surname: "Lindqvist", email: "harper.lindqvist@personal.example.com", payer_id: "H7WD2ZP5LKA3M", address: { address_line_1: "41 Redwood Lane", admin_area_2: "Maple Ridge", admin_area_1: "OH", postal_code: "44021", country_code: "US" } },
];
export const findBuyer = (who?: string): Buyer | undefined => (who ? BUYERS.find((b) => `${b.given_name} ${b.surname}`.toLowerCase().includes(who.toLowerCase()) || b.email.toLowerCase().includes(who.toLowerCase())) : BUYERS[0]);

/** A short, one-way fingerprint of an access token. */
export const tokenHash = (token: string) => createHash("sha256").update(token).digest("hex").slice(0, 24);

/** The id events carry in the signature when they go to the sandbox's own address (not a registered webhook): derived from the public key. */
export const virtualWebhookId = (lk: Lks) => `0LK${deriveHex(lk.sandbox.publicKey, 14).toUpperCase()}`;

export const findOrder = (s: PayPalState, id: unknown): J | undefined => s.orders.find((o) => o.id === id);

export interface Found {
  order: J;
  unit: J;
  item: J;
}
const search = (s: PayPalState, kind: "captures" | "authorizations" | "refunds", id: unknown): Found | undefined => {
  for (const order of s.orders) for (const unit of order.purchase_units ?? []) {
    const item = (unit.payments?.[kind] ?? []).find((x: J) => x.id === id);
    if (item) return { order, unit, item };
  }
  return undefined;
};
export const findCapture = (s: PayPalState, id: unknown) => search(s, "captures", id);
export const findAuthorization = (s: PayPalState, id: unknown) => search(s, "authorizations", id);
export const findRefund = (s: PayPalState, id: unknown) => search(s, "refunds", id);

/** The buyer behind an order (by the payer id it was approved with), else the first buyer. */
export const buyerOf = (order: J): Buyer => BUYERS.find((b) => b.payer_id === order.payer?.payer_id) ?? BUYERS[0]!;
