/**
 * "Busy spring week" for Square: eight customers, a small price list, a few saved cards, and a week of payments (one
 * refunded in part, one declined, one still waiting to be captured). Nothing here sends a webhook.
 */
import { createCard } from "./cards.js";
import { upsertObjects } from "./catalog.js";
import { createCustomer } from "./customers.js";
import { createOrder } from "./orders.js";
import { createFailedPayment, createPayment, createRefund } from "./payments.js";
import { daysAgo, freshState, mainLocation, type Lks } from "./state.js";
import { money, type J } from "./util.js";

const HOUR = 3_600_000;

export function busySpringWeek(lk: Lks) {
  // Start from a clean slate (the location and merchant keep their ids).
  const fresh = freshState();
  const keep = { applicationId: lk.state.applicationId, merchant: lk.state.merchant, locations: lk.state.locations };
  Object.assign(lk.state, fresh, keep, { seed: "busy-spring-week" });

  const loc = mainLocation(lk.state).id as string;
  const customer = (n: number, h: number, input: J) => createCustomer(lk, { ...input, reference_id: `MR-${1000 + n}` }, { silent: true, at: daysAgo(lk, 30 - n * 2, h) });
  const hoa = customer(1, 0, { company_name: "Maple Ridge HOA", email_address: "board@mapleridge.example", phone_number: "+1 555-010-1001", note: "Gate code 4471. Bills go to the board treasurer.", address: { address_line_1: "1 Maple Ridge Common", locality: "Maple Ridge", administrative_district_level_1: "OH", postal_code: "44021", country: "US" } });
  const dana = customer(2, 0, { given_name: "Dana", family_name: "Whitfield", email_address: "dana@example.com", phone_number: "+1 555-010-4471" });
  const ortega = customer(3, 0, { company_name: "Ortega Landscaping", email_address: "office@ortega.example" });
  const dental = customer(4, 0, { company_name: "Pine Court Dental", email_address: "billing@pinecourt.example", phone_number: "+1 555-010-1881" });
  const bakery = customer(5, 0, { company_name: "Harbor Street Bakery", email_address: "hello@harborstreet.example" });
  const plumbing = customer(6, 0, { company_name: "Redwood Plumbing", email_address: "accounts@redwood.example" });
  const storage = customer(7, 0, { company_name: "Sun Valley Storage", email_address: "pay@sunvalley.example" });
  customer(8, 0, { given_name: "K.", family_name: "Nakamura", email_address: "k.nakamura@example.com" });

  // A small price list.
  const price = (cents: number) => money(cents);
  upsertObjects(
    lk,
    [
      { type: "CATEGORY", id: "#yard", category_data: { name: "Yard services" } },
      { type: "CATEGORY", id: "#seasonal", category_data: { name: "Seasonal" } },
      { type: "TAX", id: "#tax", tax_data: { name: "Sales tax", percentage: "7.5", inclusion_type: "ADDITIVE" } },
      { type: "ITEM", id: "#spring", item_data: { name: "Spring cleanup", description: "Beds, edges and haul-away.", category_id: "#yard", variations: [{ type: "ITEM_VARIATION", id: "#spring-std", item_variation_data: { item_id: "#spring", name: "Standard lot", price_money: price(35000) } }, { type: "ITEM_VARIATION", id: "#spring-lg", item_variation_data: { item_id: "#spring", name: "Large lot", price_money: price(52000) } }] } },
      { type: "ITEM", id: "#mulch", item_data: { name: "Mulch delivery", description: "Hardwood mulch, spread.", category_id: "#yard", variations: [{ type: "ITEM_VARIATION", id: "#mulch-1", item_variation_data: { item_id: "#mulch", name: "Per cubic yard", price_money: price(4500) } }, { type: "ITEM_VARIATION", id: "#mulch-5", item_variation_data: { item_id: "#mulch", name: "5-yard load", price_money: price(20000) } }] } },
      { type: "ITEM", id: "#gutter", item_data: { name: "Gutter cleaning", category_id: "#yard", variations: [{ type: "ITEM_VARIATION", id: "#gutter-1", item_variation_data: { item_id: "#gutter", name: "Single story", price_money: price(18000) } }, { type: "ITEM_VARIATION", id: "#gutter-2", item_variation_data: { item_id: "#gutter", name: "Two story", price_money: price(26000) } }] } },
      { type: "ITEM", id: "#aeration", item_data: { name: "Lawn aeration", category_id: "#yard", variations: [{ type: "ITEM_VARIATION", id: "#aeration-1", item_variation_data: { item_id: "#aeration", name: "Standard", price_money: price(12000) } }] } },
      { type: "ITEM", id: "#snow", item_data: { name: "Snow plowing, season", category_id: "#seasonal", variations: [{ type: "ITEM_VARIATION", id: "#snow-1", item_variation_data: { item_id: "#snow", name: "Driveway", price_money: price(60000) } }] } },
    ],
    () => "seed",
    true,
  );

  // Saved cards.
  const card = (c: J, source: string, name: string) => createCard(lk, { sourceId: source, customerId: c.id, cardholderName: name }, { silent: true });
  const hoaCard = card(hoa, "cnon:card-nonce-ok", "Maple Ridge HOA");
  const danaCard = card(dana, "cnon:card-nonce-ok", "Dana Whitfield");
  card(dental, "ccof:customer-card-id-mastercard-ok", "Pine Court Dental");
  card(bakery, "ccof:customer-card-id-american-express-ok", "Harbor Street Bakery");

  // A week of payments.
  const pay = (n: number, c: J, cents: number, ago: number, source: string, note: string, extra: J = {}) =>
    createPayment(lk, { source_id: source, idempotency_key: `seed-${n}`, amount_money: price(cents), customer_id: c.id, note, location_id: loc, ...extra }, { silent: true, at: lk.now() - ago }).payment;
  pay(1, hoa, 35000, 6 * 24 * HOUR, hoaCard.id, "Spring cleanup, common areas");
  pay(2, dana, 31500, 5 * 24 * HOUR, danaCard.id, "Spring cleanup and mulch");
  pay(3, bakery, 18000, 4 * 24 * HOUR, "cnon:card-nonce-ok", "Gutter cleaning");
  const storagePay = pay(4, storage, 48000, 3 * 24 * HOUR, "cnon:card-nonce-ok", "Spring cleanup, two lots");
  pay(5, ortega, 12000, 2 * 24 * HOUR, "cnon:card-nonce-ok", "Lawn aeration");
  pay(6, hoa, 20000, 24 * HOUR, hoaCard.id, "5-yard mulch load");
  pay(7, plumbing, 205000, 3 * HOUR, "cnon:card-nonce-ok", "Annual grounds contract, deposit", { autocomplete: false });
  createRefund(lk, { idempotency_key: "seed-refund-1", payment_id: storagePay.id, amount_money: price(8000), reason: "Skipped the back lot" }, { silent: true });
  createFailedPayment(lk, { customerId: dental.id, amount: price(69000), note: "Spring cleanup and aeration", reason: "declined" }, { silent: true, at: lk.now() - 20 * HOUR });

  // An order waiting to be paid.
  createOrder(
    lk,
    {
      location_id: loc,
      customer_id: dana.id,
      reference_id: "job-2201",
      line_items: [
        { name: "Gutter cleaning", variation_name: "Two story", quantity: "1", base_price_money: price(26000) },
        { name: "Lawn aeration", quantity: "1", base_price_money: price(12000) },
      ],
      taxes: [{ name: "Sales tax", percentage: "7.5", scope: "ORDER" }],
    },
    { silent: true, at: lk.now() - 2 * HOUR },
  );
}
