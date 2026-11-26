/**
 * Starting data: "busy-spring-week" (40 clients of a lawn and roofing crew, 12 open invoices, 9 saved cards, a
 * month of payments and payouts behind them) and "card-trouble" (5 clients whose cards are expired or will decline).
 *
 * The history is made with the same code your app's calls run (invoices are finalized and paid, charges move the
 * balance, a payout takes some of it), with the clock walked back and every announcement switched off. So the numbers
 * agree with each other: the next invoice number really is the next one, and the balance is what the payments left.
 */
import type { Lk } from "../../define-app.js";
import { fingerprint } from "./util.js";
import { insertPaymentMethod, type NewCard } from "./cards.js";
import { insertPrice, insertProduct } from "./catalog.js";
import { insertCustomer } from "./customers.js";
import { muted } from "./hooks.js";
import { finalizeInvoice, newInvoice, payInvoice, recalc } from "./invoices.js";
import { createPayout, landPayout, availableUsd } from "./money.js";
import { refundCharge } from "./payments.js";
import { boot, type Rec, type StripeState } from "./state.js";
import { byId, secs, stamp, StripeError, newId } from "./util.js";

const DAY = 86400_000;
const MIN = 60_000;

/** Run `fn` as if it were `at` (milliseconds), then put the clock back. */
function at<T>(lk: Lk<StripeState>, ms: number, fn: () => T): T {
  const real = lk.now;
  lk.now = () => ms;
  try {
    return fn();
  } finally {
    lk.now = real;
  }
}

/** A saved card with the details a seed wants (any brand and last four), made without going through card-number checks. */
function card(lk: Lk<StripeState>, o: { brand: string; last4: string; month: number; year: number; outcome?: NewCard["outcome"]; funding?: string }): NewCard {
  return { brand: o.brand, last4: o.last4, funding: o.funding ?? "credit", country: "US", exp_month: o.month, exp_year: o.year, fingerprint: fingerprint(`${o.brand}${o.last4}${lk.sandbox.id}`), outcome: o.outcome ?? "ok", attachFails: false, cvcFails: false };
}

/** Month and year `n` months from now (negative: in the past). */
function monthsFromNow(lk: Lk<StripeState>, n: number): { month: number; year: number } {
  const d = new Date(lk.now());
  const m = d.getUTCFullYear() * 12 + d.getUTCMonth() + n;
  return { month: (m % 12) + 1, year: Math.floor(m / 12) };
}

interface Who {
  name: string;
  email: string;
  phone?: string;
}

/** Forty clients: crews, associations and offices that hire a lawn and roofing business. */
const CLIENTS: Who[] = [
  { name: "Maple Ridge HOA", email: "board@mapleridge.example", phone: "+15550103367" },
  { name: "Dana Whitfield", email: "dana@example.com", phone: "+15550104471" },
  { name: "Ortega Landscaping", email: "office@ortega.example", phone: "+15550102290" },
  { name: "Pine Court Dental", email: "billing@pinecourt.example" },
  { name: "Harbor Street Bakery", email: "hello@harborstreet.example" },
  { name: "Redwood Plumbing", email: "accounts@redwood.example" },
  { name: "Sun Valley Storage", email: "pay@sunvalley.example" },
  { name: "K. Nakamura", email: "k.nakamura@example.com" },
  { name: "Cedar Hollow HOA", email: "treasurer@cedarhollow.example" },
  { name: "Brightwater Roofing Supply", email: "ap@brightwater.example" },
  { name: "Lakeview Townhomes HOA", email: "manager@lakeviewtownhomes.example" },
  { name: "Northgate Gutter Co", email: "office@northgategutter.example" },
  { name: "Birchwood Family Dentistry", email: "frontdesk@birchwooddental.example" },
  { name: "Alder Creek Apartments", email: "leasing@aldercreek.example" },
  { name: "Foxglove Garden Center", email: "orders@foxglove.example" },
  { name: "Granite Peak Climbing Gym", email: "billing@granitepeak.example" },
  { name: "Hawthorne Elementary PTA", email: "pta@hawthorne.example" },
  { name: "Ironwood Auto Repair", email: "shop@ironwoodauto.example" },
  { name: "Juniper Hill HOA", email: "board@juniperhill.example" },
  { name: "Kestrel Roofing", email: "dispatch@kestrelroofing.example" },
  { name: "Larkspur Landscaping", email: "hello@larkspurlandscaping.example" },
  { name: "Meadowbrook Senior Living", email: "facilities@meadowbrook.example" },
  { name: "Northwind Veterinary", email: "office@northwindvet.example" },
  { name: "Oakmont Estates HOA", email: "board@oakmontestates.example" },
  { name: "Peregrine Property Group", email: "ap@peregrineproperty.example" },
  { name: "Quarry Lane Storage", email: "billing@quarrylane.example" },
  { name: "Riverbend Church", email: "admin@riverbendchurch.example" },
  { name: "Sagebrush Condominiums", email: "hoa@sagebrushcondos.example" },
  { name: "Tamarack Tree Service", email: "jobs@tamaracktree.example" },
  { name: "Upland Orchard Farm", email: "farm@uplandorchard.example" },
  { name: "Valley View Pediatrics", email: "billing@valleyviewpeds.example" },
  { name: "Westfield Homeowners", email: "board@westfieldhoa.example" },
  { name: "Yarrow Street Cafe", email: "owner@yarrowcafe.example" },
  { name: "Zephyr Heating & Air", email: "service@zephyrhvac.example" },
  { name: "Aspen Grove HOA", email: "hoa@aspengrove.example" },
  { name: "Bluebell Preschool", email: "director@bluebellpreschool.example" },
  { name: "Copperfield Mini Storage", email: "office@copperfieldstorage.example" },
  { name: "Driftwood Dental Group", email: "ap@driftwooddental.example" },
  { name: "Elmhurst Townhome Association", email: "manager@elmhursttownhomes.example" },
  { name: "Fernhill Real Estate", email: "accounts@fernhillrealty.example" },
];

const PRODUCTS: Array<{ name: string; description: string; unit: number; every?: "month" | "week" }> = [
  { name: "Spring cleanup", description: "Beds cleared, edges cut, first mow of the year", unit: 24000 },
  { name: "Weekly mowing", description: "Mow, edge and blow, once a week", unit: 8500, every: "week" },
  { name: "Gutter cleaning", description: "Clear and flush gutters and downspouts", unit: 18000 },
  { name: "Roof inspection", description: "Walk-over inspection with a photo report", unit: 32000 },
  { name: "Mulch installation", description: "Delivered and spread, per yard", unit: 6500 },
  { name: "Lawn care plan", description: "Monthly: mowing, fertilizing and weed control", unit: 12000, every: "month" },
];

const DESCRIPTIONS = ["Spring cleanup", "Gutter cleaning", "Roof inspection", "Mulch installation", "Lawn care plan, April", "Aeration and overseeding", "Shrub trimming", "Storm damage repair", "Patio power wash", "Irrigation start-up"];

/** Deterministic numbers, so the same seed makes the same sandbox every time. */
function rng(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

function makeCatalog(lk: Lk<StripeState>, base: number) {
  at(lk, base - 70 * DAY, () => {
    for (const p of PRODUCTS) {
      const prod = insertProduct(lk, { name: p.name, description: p.description });
      const price = insertPrice(lk, { product: prod.id, currency: "usd", unitAmount: p.unit, recurring: p.every ? { interval: p.every, interval_count: 1 } : null });
      prod.default_price = price.id;
    }
  });
}

/** A draft that becomes an open invoice, with one or more lines, made at `t`. */
function openInvoice(lk: Lk<StripeState>, cust: Rec, t: number, lines: Array<[string, number]>, o: { method: "charge_automatically" | "send_invoice"; days?: number }): Rec {
  return at(lk, t, () => {
    const inv = newInvoice(lk, { customer: cust, currency: "usd", collectionMethod: o.method, autoAdvance: false, daysUntilDue: o.method === "send_invoice" ? (o.days ?? 30) : null, description: lines[0]![0] });
    for (const [description, amount] of lines) {
      const now = secs(lk.now());
      lk.state.invoiceItems.push(
        stamp(lk.state, { id: newId("ii"), object: "invoiceitem", amount, currency: "usd", customer: cust.id, customer_account: null, date: now, description, discountable: true, discounts: [], invoice: inv.id, livemode: false, metadata: {}, net_amount: amount, parent: null, period: { start: now, end: now }, pricing: null, proration: false, quantity: 1, quantity_decimal: "1", tax_rates: [], test_clock: null }),
      );
    }
    recalc(lk, inv);
    return at(lk, t + 2 * MIN, () => finalizeInvoice(lk, inv));
  });
}

function savedCard(lk: Lk<StripeState>, cust: Rec, c: NewCard) {
  const pm = insertPaymentMethod(lk, c, { customer: cust.id, billing: { address: { city: null, country: null, line1: null, line2: null, postal_code: null, state: null }, email: cust.email, name: cust.name, phone: null, tax_id: null } });
  cust.invoice_settings.default_payment_method = pm.id;
  return pm;
}

function customer(lk: Lk<StripeState>, w: Who, t: number): Rec {
  return at(lk, t, () => insertCustomer(lk, { name: w.name, email: w.email, phone: w.phone ?? null, metadata: {} }));
}

export function busySpringWeek(lk: Lk<StripeState>) {
  boot(lk);
  const st = lk.state;
  st.seed = "busy-spring-week";
  st.account.name = "Maple Crew";
  const now = lk.now();
  const rand = rng(1043);
  const nextYear = new Date(now).getUTCFullYear() + 1;

  muted(() => {
    makeCatalog(lk, now);

    // 40 clients, signed up over the last ten weeks.
    const clients = CLIENTS.map((w, i) => customer(lk, w, now - (68 - i * 1.4) * DAY));
    const by = (name: string) => clients.find((c) => c.name === name)!;

    // 9 saved cards.
    const carded: Array<[string, NewCard]> = [
      ["Dana Whitfield", card(lk, { brand: "visa", last4: "4242", month: 9, year: nextYear + 1 })],
      ["Harbor Street Bakery", card(lk, { brand: "amex", last4: "0005", month: 2, year: nextYear + 2 })],
      ["Pine Court Dental", card(lk, { brand: "mastercard", last4: "1881", ...monthsFromNow(lk, 1) })],
      ["Sun Valley Storage", card(lk, { brand: "visa", last4: "1111", month: 6, year: nextYear + 1 })],
      ["Lakeview Townhomes HOA", card(lk, { brand: "mastercard", last4: "4444", month: 11, year: nextYear + 2 })],
      ["Northgate Gutter Co", card(lk, { brand: "visa", last4: "5556", month: 3, year: nextYear + 1, funding: "debit" })],
      ["Kestrel Roofing", card(lk, { brand: "discover", last4: "1117", month: 8, year: nextYear + 1 })],
      ["Alder Creek Apartments", card(lk, { brand: "visa", last4: "3155", month: 5, year: nextYear + 2 })],
      ["Foxglove Garden Center", card(lk, { brand: "amex", last4: "8431", month: 10, year: nextYear })],
    ];
    for (const [name, c] of carded) at(lk, now - 40 * DAY, () => savedCard(lk, by(name), c));

    // Forty-two invoices, numbered 1001 to 1042 in the order they were finalized. Twelve are still open; the oldest of
    // those is Maple Ridge HOA's, which has no card on file.
    const amounts = [12000, 18000, 24000, 32000, 6500, 8500, 45000, 28000, 15000, 9500, 36000, 21000];
    const cards: Array<[string, string]> = [["visa", "4242"], ["mastercard", "4444"], ["amex", "0005"], ["visa", "1881"], ["discover", "1117"], ["visa", "5556"]];
    type Plan = { t: number; kind: "paid" | "open" | "void" | "uncollectible"; client: Rec; lines: Array<[string, number]>; method: "charge_automatically" | "send_invoice"; days: number };
    const open: Array<[string, Array<[string, number]>, "charge_automatically" | "send_invoice", number, number]> = [
      ["Maple Ridge HOA", [["Spring cleanup, common areas", 124000]], "send_invoice", 24, 45],
      ["Redwood Plumbing", [["Storm damage repair", 205000]], "send_invoice", 23, 14],
      ["Ortega Landscaping", [["Aeration and overseeding", 95500]], "send_invoice", 20, 14],
      ["Pine Court Dental", [["Gutter cleaning", 69000]], "charge_automatically", 17, 0],
      ["Harbor Street Bakery", [["Roof inspection", 18000]], "charge_automatically", 15, 0],
      ["Sun Valley Storage", [["Mulch installation", 48000]], "charge_automatically", 13, 0],
      ["K. Nakamura", [["Patio power wash", 21500]], "send_invoice", 11, 30],
      ["Dana Whitfield", [["Lawn care plan, April", 31500]], "charge_automatically", 9, 0],
      ["Cedar Hollow HOA", [["Spring cleanup", 186000]], "send_invoice", 7, 30],
      ["Brightwater Roofing Supply", [["Roof inspection", 340000]], "send_invoice", 5, 30],
      ["Lakeview Townhomes HOA", [["Shrub trimming", 112000]], "charge_automatically", 3, 0],
      ["Northgate Gutter Co", [["Irrigation start-up", 54000]], "charge_automatically", 1, 0],
    ];
    const plans: Plan[] = open.map(([name, lines, method, ago, days]) => ({ t: now - ago * DAY, kind: "open", client: by(name), lines, method, days: days || 30 }));
    for (let i = 0; i < 30; i++) {
      const c = clients[Math.floor(rand() * clients.length)]!;
      const amount = amounts[Math.floor(rand() * amounts.length)]!;
      const d = DESCRIPTIONS[Math.floor(rand() * DESCRIPTIONS.length)]!;
      const lines: Array<[string, number]> = rand() > 0.7 ? [[d, amount], ["Disposal fee", 4500]] : [[d, amount]];
      const kind = i === 11 ? "uncollectible" : i === 18 ? "void" : "paid";
      plans.push({ t: now - (58 - i * 1.9) * DAY + Math.floor(rand() * 5) * 60 * MIN, kind, client: c, lines, method: "send_invoice", days: 14 });
    }
    plans.sort((a, b) => a.t - b.t);
    const paid: Rec[] = [];
    for (const p of plans) {
      if (p.kind === "open") {
        openInvoice(lk, p.client, p.t, p.lines, { method: p.method, days: p.days });
        continue;
      }
      const inv = openInvoice(lk, p.client, p.t, p.lines, { method: "send_invoice", days: 14 });
      if (p.kind === "paid") {
        const [brand, last4] = cards[Math.floor(rand() * cards.length)]!;
        at(lk, p.t + (3 + Math.floor(rand() * 600)) * MIN, () => {
          const pm = insertPaymentMethod(lk, card(lk, { brand, last4, month: 12, year: new Date(lk.now()).getUTCFullYear() + 3 }), {});
          payInvoice(lk, inv, { paymentMethod: pm.id, force: "success" });
        });
        paid.push(inv);
      } else if (p.kind === "uncollectible") {
        at(lk, p.t + 30 * DAY > now ? now - DAY : p.t + 30 * DAY, () => {
          inv.status = "uncollectible";
          inv.status_transitions.marked_uncollectible_at = secs(lk.now());
        });
      } else {
        at(lk, p.t + 2 * DAY, () => {
          inv.status = "void";
          inv.amount_remaining = 0;
          inv.status_transitions.voided_at = secs(lk.now());
          const pi = byId(st.paymentIntents, inv._pi);
          if (pi) pi.status = "canceled";
        });
      }
    }
    // One of the paid ones was partly refunded.
    const refunded = paid.find((inv) => inv.amount_paid >= 12000 && inv.status_transitions.paid_at < secs(now) - 6 * 86400);
    const charge = refunded ? byId(st.charges, refunded._charge) : undefined;
    if (charge) at(lk, now - 5 * DAY, () => refundCharge(lk, charge, 8000, { reason: "requested_by_customer" }));

    // Two payouts have gone to the bank.
    const balance = () => availableUsd(lk);
    const first = Math.min(248050, Math.floor(balance() * 0.35));
    const second = Math.min(312000, Math.floor(balance() * 0.4));
    at(lk, now - 9 * DAY, () => {
      const po = createPayout(lk, { amount: first, currency: "usd", description: "STRIPE PAYOUT", automatic: true });
      landPayout(lk, po);
    });
    at(lk, now - 2 * DAY, () => {
      const po = createPayout(lk, { amount: second, currency: "usd", description: "STRIPE PAYOUT", automatic: true });
      landPayout(lk, po);
    });
  });
}

export function cardTrouble(lk: Lk<StripeState>) {
  boot(lk);
  const st = lk.state;
  st.seed = "card-trouble";
  st.account.name = "Maple Crew";
  const now = lk.now();
  const past = monthsFromNow(lk, -3);

  muted(() => {
    makeCatalog(lk, now);
    const trouble: Array<[Who, NewCard, number, string]> = [
      [CLIENTS[0]!, card(lk, { brand: "visa", last4: "0341", month: 4, year: new Date(now).getUTCFullYear() + 1, outcome: "generic_decline" }), 124000, "Spring cleanup, common areas"],
      [CLIENTS[5]!, card(lk, { brand: "visa", last4: "4242", month: past.month, year: past.year }), 205000, "Storm damage repair"],
      [CLIENTS[6]!, card(lk, { brand: "visa", last4: "9995", month: 7, year: new Date(now).getUTCFullYear() + 1, outcome: "insufficient_funds" }), 48000, "Mulch installation"],
      [CLIENTS[3]!, card(lk, { brand: "mastercard", last4: "1881", month: past.month, year: past.year }), 69000, "Gutter cleaning"],
      [CLIENTS[4]!, card(lk, { brand: "visa", last4: "0002", month: 9, year: new Date(now).getUTCFullYear() + 2, outcome: "generic_decline" }), 18000, "Roof inspection"],
    ];
    trouble.forEach(([w, c, amount, what], i) => {
      const t = now - (9 - i * 1.5) * DAY;
      const cust = customer(lk, w, t - 30 * DAY);
      at(lk, t - 20 * DAY, () => savedCard(lk, cust, c));
      const inv = openInvoice(lk, cust, t, [[what, amount]], { method: "charge_automatically" });
      // The first attempt already failed: the invoice is open, the charge is on record, the customer is behind.
      at(lk, t + 60 * MIN, () => {
        try {
          payInvoice(lk, inv, {});
        } catch (e) {
          if (!(e instanceof StripeError) || e.status !== 402) throw e;
        }
      });
    });
  });
}

