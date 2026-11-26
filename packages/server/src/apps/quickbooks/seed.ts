/**
 * "Busy spring week" for QuickBooks: Maple Crew Landscaping's books, telling the same story as the Stripe seed.
 *
 * The same 40 clients, and the same 12 open invoices (same clients, amounts and ages: Maple Ridge HOA's $1,240.00
 * spring cleanup is the oldest). Stripe numbers its invoices 1001 to 1042 in the order they were made; so do these, and the
 * next one an app makes is #1043. The 30 invoices that are not open are paid (28) or voided (2), with a payment for each
 * paid one, so every customer's Balance and the Accounts Receivable figure add up to what is still owed.
 *
 * Dates are worked out from the clock, so "past due" and "this week" stay true whenever the seed is loaded. Records are
 * made through the same code the API uses, so they are exactly what a call would have made (and send no webhooks).
 */
import type { Lk } from "../../define-app.js";
import { writeEntity, type Ctx } from "./records.js";
import { addDays, find, ptDate, qbState, type QbState } from "./state.js";

const DAY = 86_400_000;
const MIN = 60_000;

/** Forty clients: crews, associations and offices that hire a lawn and roofing business (same names as the Stripe seed). */
const CLIENTS: Array<[name: string, email: string, phone?: string]> = [
  ["Maple Ridge HOA", "board@mapleridge.example", "(555) 010-3367"],
  ["Dana Whitfield", "dana@example.com", "(555) 010-4471"],
  ["Ortega Landscaping", "office@ortega.example", "(555) 010-2290"],
  ["Pine Court Dental", "billing@pinecourt.example"],
  ["Harbor Street Bakery", "hello@harborstreet.example"],
  ["Redwood Plumbing", "accounts@redwood.example"],
  ["Sun Valley Storage", "pay@sunvalley.example"],
  ["K. Nakamura", "k.nakamura@example.com"],
  ["Cedar Hollow HOA", "treasurer@cedarhollow.example"],
  ["Brightwater Roofing Supply", "ap@brightwater.example"],
  ["Lakeview Townhomes HOA", "manager@lakeviewtownhomes.example"],
  ["Northgate Gutter Co", "office@northgategutter.example"],
  ["Birchwood Family Dentistry", "frontdesk@birchwooddental.example"],
  ["Alder Creek Apartments", "leasing@aldercreek.example"],
  ["Foxglove Garden Center", "orders@foxglove.example"],
  ["Granite Peak Climbing Gym", "billing@granitepeak.example"],
  ["Hawthorne Elementary PTA", "pta@hawthorne.example"],
  ["Ironwood Auto Repair", "shop@ironwoodauto.example"],
  ["Juniper Hill HOA", "board@juniperhill.example"],
  ["Kestrel Roofing", "dispatch@kestrelroofing.example"],
  ["Larkspur Landscaping", "hello@larkspurlandscaping.example"],
  ["Meadowbrook Senior Living", "facilities@meadowbrook.example"],
  ["Northwind Veterinary", "office@northwindvet.example"],
  ["Oakmont Estates HOA", "board@oakmontestates.example"],
  ["Peregrine Property Group", "ap@peregrineproperty.example"],
  ["Quarry Lane Storage", "billing@quarrylane.example"],
  ["Riverbend Church", "admin@riverbendchurch.example"],
  ["Sagebrush Condominiums", "hoa@sagebrushcondos.example"],
  ["Tamarack Tree Service", "jobs@tamaracktree.example"],
  ["Upland Orchard Farm", "farm@uplandorchard.example"],
  ["Valley View Pediatrics", "billing@valleyviewpeds.example"],
  ["Westfield Homeowners", "board@westfieldhoa.example"],
  ["Yarrow Street Cafe", "owner@yarrowcafe.example"],
  ["Zephyr Heating & Air", "service@zephyrhvac.example"],
  ["Aspen Grove HOA", "hoa@aspengrove.example"],
  ["Bluebell Preschool", "director@bluebellpreschool.example"],
  ["Copperfield Mini Storage", "office@copperfieldstorage.example"],
  ["Driftwood Dental Group", "ap@driftwooddental.example"],
  ["Elmhurst Townhome Association", "manager@elmhursttownhomes.example"],
  ["Fernhill Real Estate", "accounts@fernhillrealty.example"],
];

/** What the crew sells: the Stripe seed's six products, plus the one-off jobs its invoices name. */
const ITEMS: Array<[name: string, description: string, price: number]> = [
  ["Spring cleanup", "Beds cleared, edges cut, first mow of the year", 240],
  ["Weekly mowing", "Mow, edge and blow, once a week", 85],
  ["Gutter cleaning", "Clear and flush gutters and downspouts", 180],
  ["Roof inspection", "Walk-over inspection with a photo report", 320],
  ["Mulch installation", "Delivered and spread, per yard", 65],
  ["Lawn care plan", "Monthly: mowing, fertilizing and weed control", 120],
  ["Aeration and overseeding", "Core aeration with a premium seed mix", 400],
  ["Shrub trimming", "Shape and trim shrubs, haul away clippings", 280],
  ["Storm damage repair", "Clear fallen limbs and repair damaged beds and fences", 650],
  ["Patio power wash", "Pressure wash patios and walkways", 215],
  ["Irrigation start-up", "Spring start-up and check of every zone", 540],
  ["Disposal fee", "Haul-away and dump fee", 45],
];

/** The twelve open invoices: client, what it was for, the item it is billed as, amount, days ago, days until due. */
const OPEN: Array<[client: string, line: string, item: string, amount: number, daysAgo: number, dueDays: number]> = [
  ["Maple Ridge HOA", "Spring cleanup, common areas", "Spring cleanup", 1240, 24, 45],
  ["Redwood Plumbing", "Storm damage repair", "Storm damage repair", 2050, 23, 14],
  ["Ortega Landscaping", "Aeration and overseeding", "Aeration and overseeding", 955, 20, 14],
  ["Pine Court Dental", "Gutter cleaning", "Gutter cleaning", 690, 17, 15],
  ["Harbor Street Bakery", "Roof inspection", "Roof inspection", 180, 15, 15],
  ["Sun Valley Storage", "Mulch installation", "Mulch installation", 480, 13, 15],
  ["K. Nakamura", "Patio power wash", "Patio power wash", 215, 11, 30],
  ["Dana Whitfield", "Lawn care plan, April", "Lawn care plan", 315, 9, 15],
  ["Cedar Hollow HOA", "Spring cleanup", "Spring cleanup", 1860, 7, 30],
  ["Brightwater Roofing Supply", "Roof inspection", "Roof inspection", 3400, 5, 30],
  ["Lakeview Townhomes HOA", "Shrub trimming", "Shrub trimming", 1120, 3, 15],
  ["Northgate Gutter Co", "Irrigation start-up", "Irrigation start-up", 540, 1, 15],
];

const PAID_AMOUNTS = [120, 180, 240, 320, 65, 85, 450, 280, 150, 95, 360, 210];
const PAID_JOBS = ["Spring cleanup", "Gutter cleaning", "Roof inspection", "Mulch installation", "Lawn care plan", "Aeration and overseeding", "Shrub trimming", "Storm damage repair", "Patio power wash", "Irrigation start-up"];
const STREETS = ["Orchard Lane", "Maple Avenue", "Birch Court", "Harbor Street", "Alder Way", "Willow Road", "Cedar Drive", "Foxglove Lane"];

/** Deterministic numbers, so the same seed makes the same books every time. */
function rng(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

/** The termsId QuickBooks files a number of days under. */
const termFor = (days: number) => (days <= 0 ? "1" : days <= 15 ? "2" : days <= 30 ? "3" : "4");

/** The same context with the clock set to a moment in the past, so seeded records carry believable timestamps. */
const at = (lk: Lk<QbState>, t: number): Lk<QbState> => Object.assign(Object.create(lk), { now: () => t }) as Lk<QbState>;

interface Plan {
  /** How many days ago it was made. Stripe's own spacing, so the two services number their invoices alike. */
  daysAgo: number;
  kind: "open" | "paid" | "void";
  client: string;
  lines: Array<{ item: string; description: string; amount: number }>;
  dueDays: number;
  jitterMin: number;
}

export function busySpringWeek(lk: Lk<QbState>) {
  const state = lk.state;
  // Start from a fresh chart of accounts, items and customers so loading the seed twice gives the same books.
  Object.assign(state, qbState());
  const now = lk.now();
  const ctx = (t: number): Ctx => ({ lk: at(lk, t), changes: [] });
  const rand = rng(1043);

  const income = state.data.Account.find((a) => a.Name === "Services")!;
  const undeposited = state.data.Account.find((a) => a.Name === "Undeposited Funds")!;

  for (const [i, [name, email, phone]] of CLIENTS.entries()) {
    writeEntity(ctx(now - (120 - i) * DAY), "Customer", {
      DisplayName: name,
      CompanyName: name,
      PrimaryEmailAddr: { Address: email },
      ...(phone ? { PrimaryPhone: { FreeFormNumber: phone } } : {}),
      BillAddr: { Line1: `${14 + i * 3} ${STREETS[i % STREETS.length]}`, City: "Maple Ridge", CountrySubDivisionCode: "CA", PostalCode: "94588" },
    });
  }
  for (const [i, [name, description, price]] of ITEMS.entries()) {
    writeEntity(ctx(now - (130 - i) * DAY), "Item", { Name: name, Description: description, Type: "Service", UnitPrice: price, IncomeAccountRef: { value: income.Id, name: income.Name } });
  }

  // Forty-two invoices, numbered 1001 to 1042 in the order they were made. Twelve are still open.
  const plans: Plan[] = OPEN.map(([client, description, item, amount, daysAgo, dueDays]) => ({ daysAgo, kind: "open", client, lines: [{ item, description, amount }], dueDays, jitterMin: 0 }));
  for (let i = 0; i < 30; i++) {
    const client = CLIENTS[Math.floor(rand() * CLIENTS.length)]![0];
    const amount = PAID_AMOUNTS[Math.floor(rand() * PAID_AMOUNTS.length)]!;
    const job = PAID_JOBS[Math.floor(rand() * PAID_JOBS.length)]!;
    const lines = [{ item: job, description: job, amount }, ...(rand() > 0.7 ? [{ item: "Disposal fee", description: "Disposal fee", amount: 45 }] : [])];
    plans.push({ daysAgo: 58 - i * 1.9, kind: i === 11 || i === 18 ? "void" : "paid", client, lines, dueDays: 14, jitterMin: Math.floor(rand() * 5) * 60 });
  }
  // Oldest first; an open invoice and a paid one made at the same moment keep the open one first (as Stripe's do).
  plans.sort((a, b) => b.daysAgo - a.daysAgo + (a.jitterMin - b.jitterMin) / 1440);

  plans.forEach((p, n) => {
    const customer = state.data.Customer.find((c) => c.DisplayName === p.client)!;
    const issued = now - p.daysAgo * DAY + p.jitterMin * MIN;
    const made = writeEntity(ctx(issued), "Invoice", {
      DocNumber: String(1001 + n),
      CustomerRef: { value: customer.Id },
      TxnDate: ptDate(issued),
      DueDate: addDays(ptDate(issued), p.dueDays),
      SalesTermRef: { value: termFor(p.dueDays) },
      BillEmail: customer.PrimaryEmailAddr,
      EmailStatus: "EmailSent",
      Line: p.lines.map((l) => {
        const item = state.data.Item.find((x) => x.Name === l.item)!;
        return { Amount: l.amount, Description: l.description, DetailType: "SalesItemLineDetail", SalesItemLineDetail: { ItemRef: { value: item.Id }, Qty: 1, UnitPrice: l.amount } };
      }),
    });
    const inv = made.body.Invoice as any;
    if (p.kind === "paid") {
      const paidAt = Math.min(now - MIN, issued + (3 + Math.floor(rand() * 600)) * MIN);
      writeEntity(ctx(paidAt), "Payment", {
        CustomerRef: { value: customer.Id },
        TotalAmt: inv.TotalAmt,
        TxnDate: ptDate(paidAt),
        DepositToAccountRef: { value: undeposited.Id },
        Line: [{ Amount: inv.TotalAmt, LinkedTxn: [{ TxnId: inv.Id, TxnType: "Invoice" }] }],
      });
    } else if (p.kind === "void") {
      const current = find(state, "Invoice", inv.Id);
      writeEntity(ctx(Math.min(now - MIN, issued + 2 * DAY)), "Invoice", { Id: inv.Id, SyncToken: current.SyncToken }, "void");
    }
  });
  // Invoice numbers carry on from the last one: the next is #1043.
  state.nextDoc = Math.max(state.nextDoc, 1043);
}
