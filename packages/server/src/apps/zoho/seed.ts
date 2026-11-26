/**
 * "Busy spring week" for Zoho Books: the same Maple Crew Landscaping as the Stripe seed (40 clients, nine services,
 * invoices INV-001029 to INV-001042: twelve open, three past due, two paid). The next invoice is INV-001043. Dates come
 * from the clock, so "past due" stays true whenever the seed is loaded. The data lives in seed-data.ts.
 *
 * Records are made through the same code the API uses.
 */
import type { Lk } from "../../define-app.js";
import { createContact, createInvoice, createItem, createPayment, invoiceNumber } from "./records.js";
import { SEED_CLIENTS, SEED_INVOICES, SEED_SERVICES } from "./seed-data.js";
import { ptDate, zohoState, type ZohoState } from "./state.js";

const DAY = 86_400_000;

/** The same context with the clock set to a moment in the past, so seeded records carry believable timestamps. */
const at = (lk: Lk<ZohoState>, t: number): Lk<ZohoState> => Object.assign(Object.create(lk), { now: () => t }) as Lk<ZohoState>;

export function busySpringWeek(lk: Lk<ZohoState>) {
  const state = lk.state;
  Object.assign(state, zohoState());
  const now = lk.now();

  for (const [i, c] of SEED_CLIENTS.entries()) {
    const when = at(lk, now - (120 - i) * DAY);
    createContact(when, {
      contact_name: c.name,
      company_name: c.person ? "" : c.name,
      contact_type: "customer",
      customer_sub_type: c.person ? "individual" : "business",
      payment_terms: 15,
      billing_address: { address: c.street, city: c.city, state: "CA", state_code: "CA", zip: "94588", country: "U.S.A", phone: c.phone },
      contact_persons: [{ first_name: c.person?.[0] ?? "Accounts", last_name: c.person?.[1] ?? "Payable", email: c.email, phone: c.phone, is_primary_contact: true }],
    });
  }

  for (const [i, s] of SEED_SERVICES.entries()) {
    createItem(at(lk, now - (130 - i) * DAY), { name: s.name, description: s.description, rate: s.price, product_type: "service", unit: "" });
  }

  for (const inv of SEED_INVOICES) {
    const customer = state.contacts.find((c) => c.contact_name === inv.client)!;
    const item = state.items.find((x) => x.name === inv.service)!;
    const issued = now - inv.daysAgo * DAY;
    const when = at(lk, issued);
    const made = createInvoice(
      when,
      {
        customer_id: customer.contact_id,
        invoice_number: invoiceNumber(inv.number),
        date: ptDate(issued),
        due_date: ptDate(issued + inv.terms * DAY),
        payment_terms: inv.terms,
        line_items: [{ item_id: item.item_id, description: `${inv.service}, ${inv.client}`, rate: inv.amount, quantity: 1 }],
      },
      { send: true },
    );
    if (inv.paid) {
      const paidAt = Math.min(now, issued + 1 * DAY);
      createPayment(at(lk, paidAt), {
        customer_id: customer.contact_id,
        payment_mode: "banktransfer",
        amount: inv.amount,
        date: ptDate(paidAt),
        reference_number: `ACH-${inv.number}`,
        invoices: [{ invoice_id: (made.body.invoice as any).invoice_id, amount_applied: inv.amount }],
      });
    }
  }
  state.nextInvoice = Math.max(state.nextInvoice, 1043);
}
