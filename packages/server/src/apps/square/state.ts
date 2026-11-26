/**
 * What Square keeps for a sandbox. Everything is kept in the same shape the API sends, so a route can return a record
 * as it is. Never holds the sandbox's keys.
 */
import type { Lk } from "../../define-app.js";
import { mixedId, upperId, type IdemEntry, type J } from "./util.js";

export interface SquareState {
  seed: string | null;
  /** sq0idp-..., shown as the application_id on payments. */
  applicationId: string;
  merchant: J;
  locations: J[];
  customers: J[];
  /** Top-level catalog objects (items carry their variations inside item_data). */
  catalog: J[];
  payments: J[];
  refunds: J[];
  orders: J[];
  cards: J[];
  /** Webhook subscriptions, each with its own signature key (shown once, when it is made). */
  subscriptions: J[];
  idem: Record<string, IdemEntry>;
  /** Last catalog change, for catalog.version.updated. */
  catalogUpdatedAt: number;
  /** Catalog object versions are milliseconds and only go up. */
  lastVersion: number;
}

export function freshState(): SquareState {
  const merchantId = `ML${upperId(11)}`;
  const locationId = `L${upperId(12)}`;
  const created = "2021-03-04T15:12:09.000Z";
  return {
    seed: null,
    applicationId: `sq0idp-${mixedId(22)}`,
    merchant: { id: merchantId, business_name: "Maple Crew", country: "US", language_code: "en-US", currency: "USD", status: "ACTIVE", main_location_id: locationId, created_at: created },
    locations: [
      {
        id: locationId,
        name: "Maple Crew HQ",
        address: { address_line_1: "400 Maple Street", locality: "Maple Ridge", administrative_district_level_1: "OH", postal_code: "44021", country: "US" },
        timezone: "America/New_York",
        capabilities: ["CREDIT_CARD_PROCESSING", "AUTOMATIC_TRANSFERS"],
        status: "ACTIVE",
        created_at: created,
        merchant_id: merchantId,
        country: "US",
        language_code: "en-US",
        currency: "USD",
        phone_number: "+1 555-010-0100",
        business_name: "Maple Crew",
        type: "PHYSICAL",
        website_url: "https://maplecrew.example",
        business_hours: {},
        business_email: "hello@maplecrew.example",
        description: "Lawn, snow and gutter crews for Maple Ridge.",
        mcc: "7349",
        coordinates: { latitude: 41.5, longitude: -81.6 },
      },
    ],
    customers: [],
    catalog: [],
    payments: [],
    refunds: [],
    orders: [],
    cards: [],
    subscriptions: [],
    idem: {},
    catalogUpdatedAt: 0,
    lastVersion: 0,
  };
}

export type Lks = Lk<SquareState>;

export const mainLocation = (s: SquareState): J => s.locations[0]!;

/** A catalog/order version: the current time in ms, but always higher than the last one handed out. */
export function nextVersion(lk: Lks): number {
  const v = Math.max(lk.state.lastVersion + 1, lk.now());
  lk.state.lastVersion = v;
  return v;
}

/** "Maple Ridge HOA", or "Dana Whitfield", or the email, whichever the customer has. */
export function customerName(c: J | undefined | null): string {
  if (!c) return "a customer";
  if (c.company_name) return String(c.company_name);
  const full = [c.given_name, c.family_name].filter(Boolean).join(" ").trim();
  return full || c.nickname || c.email_address || c.phone_number || "a customer";
}

export const findCustomer = (s: SquareState, id: unknown): J | undefined => s.customers.find((c) => c.id === id);
export const findPayment = (s: SquareState, id: unknown): J | undefined => s.payments.find((p) => p.id === id);
export const findOrder = (s: SquareState, id: unknown): J | undefined => s.orders.find((o) => o.id === id);
export const findCard = (s: SquareState, id: unknown): J | undefined => s.cards.find((c) => c.id === id);

/** Every catalog object, including each item's variations as objects of their own. */
export function allCatalogObjects(s: SquareState): J[] {
  const out: J[] = [];
  for (const o of s.catalog) {
    out.push(o);
    if (o.type === "ITEM") for (const v of o.item_data?.variations ?? []) out.push(v);
  }
  return out;
}
export const findCatalogObject = (s: SquareState, id: unknown): J | undefined => allCatalogObjects(s).find((o) => o.id === id);

/** "N days (and H hours) ago", for seeds that want things spread over a week. */
export const daysAgo = (lk: Lks, days: number, hours = 0) => lk.now() - days * 86_400_000 - hours * 3_600_000;
