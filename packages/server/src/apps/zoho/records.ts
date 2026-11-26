/**
 * What creating, changing and removing Zoho Books records does: the validation Zoho does, the figures it works out
 * (totals, balances, due dates, invoice numbers, statuses) and the plain-English sentence for Activity.
 *
 * Nothing here knows about HTTP, so a route, a seed and a trigger all go through the same code.
 */
import type { Lk } from "../../define-app.js";
import {
  CURRENCY,
  ZError,
  addDays,
  contains,
  daysBetween,
  doesNotExist,
  invalidValue,
  isDate,
  money,
  newId,
  ptDate,
  ptStamp,
  refused,
  round2,
  type ZohoState,
} from "./state.js";

export interface Outcome {
  /** The extra keys of the answer: { contact: {...} } */
  body: Record<string, unknown>;
  /** Zoho's own success message: "The contact has been created". */
  message: string;
  /** Plain English for Activity. */
  sentence: string;
  title: string;
}

const find = <T extends { [k: string]: any }>(rows: T[], key: string, id: unknown) => rows.find((r) => r[key] === String(id ?? ""));
export const findContact = (s: ZohoState, id: unknown) => find(s.contacts, "contact_id", id);
export const findInvoice = (s: ZohoState, id: unknown) => find(s.invoices, "invoice_id", id);
export const findItem = (s: ZohoState, id: unknown) => find(s.items, "item_id", id);
export const findPayment = (s: ZohoState, id: unknown) => find(s.payments, "payment_id", id);

const str = (v: unknown) => (typeof v === "string" ? v.trim() : v === undefined || v === null ? "" : String(v).trim());
const num = (v: unknown): number | undefined => {
  if (typeof v === "number") return Number.isFinite(v) ? v : undefined;
  if (typeof v === "string" && v.trim() !== "" && Number.isFinite(Number(v))) return Number(v);
  return undefined;
};

/* ------------------------------------------------------------------ */
/* Invoice status                                                      */
/* ------------------------------------------------------------------ */

/** draft, sent, overdue, partially_paid, paid or void, as Zoho shows it today. */
export function statusOf(inv: any, today: string): string {
  if (inv.status === "void" || inv.status === "draft" || inv.status === "paid") return inv.status;
  if (inv.balance <= 0) return "paid";
  if (inv.due_date < today) return "overdue";
  return inv.status;
}
export const isOpen = (inv: any) => inv.status !== "draft" && inv.status !== "void" && inv.balance > 0;

/* ------------------------------------------------------------------ */
/* Contacts                                                            */
/* ------------------------------------------------------------------ */

const ADDRESS_KEYS = ["attention", "address", "street2", "city", "state", "state_code", "zip", "country", "fax", "phone"];
const cleanAddress = (a: any) => (a && typeof a === "object" ? Object.fromEntries(ADDRESS_KEYS.filter((k) => a[k] !== undefined).map((k) => [k, a[k]])) : {});

function makePerson(s: ZohoState, p: any, primary: boolean): any {
  return {
    contact_person_id: p.contact_person_id ? String(p.contact_person_id) : newId(s),
    salutation: str(p.salutation),
    first_name: str(p.first_name),
    last_name: str(p.last_name),
    email: str(p.email),
    phone: str(p.phone),
    mobile: str(p.mobile),
    designation: str(p.designation),
    department: str(p.department),
    skype: str(p.skype),
    is_primary_contact: primary || p.is_primary_contact === true,
    communication_preference: { is_sms_enabled: false, is_whatsapp_enabled: false },
    enable_portal: p.enable_portal === true,
  };
}

function personsFrom(s: ZohoState, input: any, existing: any[] = []): any[] {
  let list: any[] = Array.isArray(input.contact_persons) ? input.contact_persons.filter((p: any) => p && typeof p === "object") : [];
  // The classic style puts one person's details on the contact itself.
  if (!list.length && !existing.length && (input.email || input.first_name || input.last_name || input.phone || input.mobile)) list = [{ first_name: input.first_name, last_name: input.last_name, email: input.email, phone: input.phone, mobile: input.mobile }];
  if (!list.length) return existing;
  const out = [...existing];
  for (const p of list) {
    const at = p.contact_person_id ? out.findIndex((x) => x.contact_person_id === String(p.contact_person_id)) : -1;
    if (at >= 0) out[at] = makePerson(s, { ...out[at], ...p, contact_person_id: out[at].contact_person_id }, out[at].is_primary_contact);
    else out.push(makePerson(s, p, false));
  }
  const primaries = out.filter((p) => p.is_primary_contact);
  if (!primaries.length && out[0]) out[0].is_primary_contact = true;
  else if (primaries.length > 1) for (const p of primaries.slice(1)) p.is_primary_contact = false;
  return out;
}

const TERM_LABEL = (days: number) => (days === 0 ? "Due on Receipt" : `Net ${days}`);

function validateContact(s: ZohoState, c: any, selfId?: string) {
  if (!str(c.contact_name)) throw invalidValue("contact_name", "contact_name is required: it is how the contact is searched and shown.");
  if (!["customer", "vendor"].includes(c.contact_type)) throw invalidValue("contact_type", `contact_type is "${c.contact_type}"; Zoho Books takes customer or vendor.`);
  const dup = s.contacts.find((x) => x.contact_id !== selfId && x.contact_type === c.contact_type && String(x.contact_name).toLowerCase() === String(c.contact_name).toLowerCase());
  if (dup) throw new ZError(400, 3062, `The ${c.contact_type} "${c.contact_name}" already exists. Please specify a different name.`, { text: `Another ${c.contact_type} in this sandbox is already called ${c.contact_name} (id ${dup.contact_id}).`, linkLabel: "See saved data", to: "/services/zoho?tab=data" });
}

export function createContact(lk: Lk<ZohoState>, input: any): Outcome {
  const s = lk.state;
  const now = ptStamp(lk.now());
  const days = num(input.payment_terms);
  const rec: any = {
    contact_id: newId(s),
    contact_name: str(input.contact_name),
    company_name: str(input.company_name),
    contact_type: input.contact_type === undefined ? "customer" : str(input.contact_type),
    customer_sub_type: str(input.customer_sub_type) || "business",
    credit_limit: num(input.credit_limit) ?? 0,
    is_portal_enabled: false,
    language_code: str(input.language_code) || "en",
    is_taxable: true,
    website: str(input.website),
    payment_terms: days ?? 15,
    payment_terms_label: str(input.payment_terms_label) || TERM_LABEL(days ?? 15),
    ...CURRENCY,
    status: "active",
    payment_reminder_enabled: true,
    custom_fields: Array.isArray(input.custom_fields) ? input.custom_fields : [],
    billing_address: cleanAddress(input.billing_address),
    shipping_address: cleanAddress(input.shipping_address),
    notes: str(input.notes),
    contact_persons: [],
    created_time: now,
    last_modified_time: now,
  };
  validateContact(s, rec);
  rec.contact_persons = personsFrom(s, input);
  rec.primary_contact_id = rec.contact_persons.find((p: any) => p.is_primary_contact)?.contact_person_id ?? "";
  s.contacts.push(rec);
  return { body: { contact: contactView(lk, rec, true) }, message: "The contact has been created", sentence: `Added ${rec.contact_type} ${rec.contact_name}`, title: `Add ${rec.contact_name}` };
}

export function updateContact(lk: Lk<ZohoState>, id: string, input: any): Outcome {
  const s = lk.state;
  const rec = findContact(s, id);
  if (!rec) throw doesNotExist("Contact", id);
  const next = { ...rec };
  for (const k of ["contact_name", "company_name", "website", "language_code", "customer_sub_type", "notes", "payment_terms_label"] as const) if (input[k] !== undefined) next[k] = str(input[k]);
  if (input.contact_type !== undefined) next.contact_type = str(input.contact_type);
  if (input.credit_limit !== undefined) next.credit_limit = num(input.credit_limit) ?? next.credit_limit;
  if (input.payment_terms !== undefined) {
    next.payment_terms = num(input.payment_terms) ?? next.payment_terms;
    if (input.payment_terms_label === undefined) next.payment_terms_label = TERM_LABEL(next.payment_terms);
  }
  if (input.billing_address) next.billing_address = { ...rec.billing_address, ...cleanAddress(input.billing_address) };
  if (input.shipping_address) next.shipping_address = { ...rec.shipping_address, ...cleanAddress(input.shipping_address) };
  if (Array.isArray(input.custom_fields)) next.custom_fields = input.custom_fields;
  validateContact(s, next, rec.contact_id);
  next.contact_persons = personsFrom(s, input, rec.contact_persons);
  next.primary_contact_id = next.contact_persons.find((p: any) => p.is_primary_contact)?.contact_person_id ?? "";
  next.last_modified_time = ptStamp(lk.now());
  s.contacts[s.contacts.indexOf(rec)] = next;
  // Invoices keep the customer's name as it was written when they were made, except that Zoho shows the current one.
  for (const inv of s.invoices) if (inv.customer_id === next.contact_id) inv.customer_name = next.contact_name;
  return { body: { contact: contactView(lk, next, true) }, message: "Contact has been updated successfully", sentence: `Updated ${next.contact_type} ${next.contact_name}`, title: `Update ${next.contact_name}` };
}

export function setContactStatus(lk: Lk<ZohoState>, id: string, status: "active" | "inactive"): Outcome {
  const rec = findContact(lk.state, id);
  if (!rec) throw doesNotExist("Contact", id);
  rec.status = status;
  rec.last_modified_time = ptStamp(lk.now());
  return { body: {}, message: `The contact has been marked as ${status}.`, sentence: `Marked ${rec.contact_name} as ${status}`, title: `Mark ${rec.contact_name} ${status}` };
}

export function deleteContact(lk: Lk<ZohoState>, id: string): Outcome {
  const s = lk.state;
  const rec = findContact(s, id);
  if (!rec) throw doesNotExist("Contact", id);
  if (s.invoices.some((i) => i.customer_id === id) || s.payments.some((p) => p.customer_id === id))
    throw refused(1, "The contact cannot be deleted because it has transactions. Mark it inactive instead.", `${rec.contact_name} has invoices or payments, so Zoho Books only lets it be marked inactive.`);
  s.contacts.splice(s.contacts.indexOf(rec), 1);
  return { body: {}, message: "The contact has been deleted.", sentence: `Deleted ${rec.contact_type} ${rec.contact_name}`, title: `Delete ${rec.contact_name}` };
}

/** What the customer owes (open invoices) and holds in unused credit (the unapplied part of payments). */
export function balances(s: ZohoState, customerId: string) {
  const owed = round2(s.invoices.filter((i) => i.customer_id === customerId && isOpen(i)).reduce((t, i) => t + i.balance, 0));
  const unused = round2(s.payments.filter((p) => p.customer_id === customerId).reduce((t, p) => t + p.unused_amount, 0));
  return { owed, unused };
}

/** A contact as Zoho answers: the whole record for one contact, or the shorter row used in lists. */
export function contactView(lk: Lk<ZohoState>, c: any, detail: boolean): any {
  const s = lk.state;
  const { owed, unused } = balances(s, c.contact_id);
  const primary = c.contact_persons.find((p: any) => p.is_primary_contact) ?? c.contact_persons[0];
  const common = {
    email: primary?.email ?? "",
    phone: primary?.phone ?? "",
    mobile: primary?.mobile ?? "",
    outstanding_receivable_amount: owed,
    outstanding_receivable_amount_bcy: owed,
    unused_credits_receivable_amount: unused,
    unused_credits_receivable_amount_bcy: unused,
  };
  if (detail) return { ...c, has_transaction: s.invoices.some((i) => i.customer_id === c.contact_id), ...common };
  return {
    contact_id: c.contact_id,
    contact_name: c.contact_name,
    company_name: c.company_name,
    contact_type: c.contact_type,
    customer_sub_type: c.customer_sub_type,
    status: c.status,
    first_name: primary?.first_name ?? "",
    last_name: primary?.last_name ?? "",
    payment_terms: c.payment_terms,
    payment_terms_label: c.payment_terms_label,
    currency_id: c.currency_id,
    currency_code: c.currency_code,
    ...common,
    has_attachment: false,
    is_linked_with_zohocrm: false,
    created_time: c.created_time,
    last_modified_time: c.last_modified_time,
  };
}

export function contactMatches(c: any, q: URLSearchParams): boolean {
  const status = (q.get("status") ?? (q.get("filter_by") ?? "").replace(/^Status\./, "")).toLowerCase();
  if (status && status !== "all" && c.status !== status) return false;
  const type = q.get("contact_type");
  if (type && c.contact_type !== type) return false;
  const primary = c.contact_persons.find((p: any) => p.is_primary_contact) ?? c.contact_persons[0];
  return (
    (!q.get("contact_name") || String(c.contact_name).toLowerCase() === q.get("contact_name")!.toLowerCase()) &&
    contains(c.contact_name, q.get("contact_name_contains")) &&
    (!q.get("contact_name_startswith") || String(c.contact_name).toLowerCase().startsWith(q.get("contact_name_startswith")!.toLowerCase())) &&
    contains(c.company_name, q.get("company_name_contains")) &&
    contains(primary?.email, q.get("email_contains")) &&
    (!q.get("email") || String(primary?.email ?? "").toLowerCase() === q.get("email")!.toLowerCase()) &&
    contains(primary?.phone, q.get("phone_contains")) &&
    (!q.get("search_text") || [c.contact_name, c.company_name, primary?.email, primary?.first_name, primary?.last_name].some((v) => contains(v, q.get("search_text"))))
  );
}

/* ------------------------------------------------------------------ */
/* Items                                                               */
/* ------------------------------------------------------------------ */

export function createItem(lk: Lk<ZohoState>, input: any): Outcome {
  const s = lk.state;
  const name = str(input.name);
  if (!name) throw invalidValue("name", "name is required for an item.");
  const rate = num(input.rate);
  if (rate === undefined || rate < 0) throw invalidValue("rate", "rate is required for an item and has to be a number.");
  if (s.items.some((i) => String(i.name).toLowerCase() === name.toLowerCase())) throw new ZError(400, 1001, `The item "${name}" already exists.`, { text: `Another item in this sandbox is already called ${name}.`, linkLabel: "See saved data", to: "/services/zoho?tab=data" });
  const now = ptStamp(lk.now());
  const rec = {
    item_id: newId(s),
    name,
    status: "active",
    description: str(input.description),
    rate,
    unit: str(input.unit),
    sku: str(input.sku),
    product_type: str(input.product_type) || "service",
    item_type: str(input.item_type) || "sales",
    purchase_rate: num(input.purchase_rate) ?? 0,
    account_id: "460000000000388",
    account_name: "Sales",
    tax_id: str(input.tax_id),
    source: "api",
    is_linked_with_zohocrm: false,
    created_time: now,
    last_modified_time: now,
  };
  s.items.push(rec);
  return { body: { item: rec }, message: "The item has been added.", sentence: `Added item ${name} (${money(rate)})`, title: `Add item ${name}` };
}

export function updateItem(lk: Lk<ZohoState>, id: string, input: any): Outcome {
  const s = lk.state;
  const rec = findItem(s, id);
  if (!rec) throw doesNotExist("Item", id);
  const name = input.name !== undefined ? str(input.name) : rec.name;
  if (!name) throw invalidValue("name");
  if (s.items.some((i) => i.item_id !== rec.item_id && String(i.name).toLowerCase() === name.toLowerCase())) throw new ZError(400, 1001, `The item "${name}" already exists.`);
  if (input.rate !== undefined) {
    const rate = num(input.rate);
    if (rate === undefined || rate < 0) throw invalidValue("rate");
    rec.rate = rate;
  }
  rec.name = name;
  for (const k of ["description", "unit", "sku", "product_type", "item_type", "tax_id"] as const) if (input[k] !== undefined) rec[k] = str(input[k]);
  rec.last_modified_time = ptStamp(lk.now());
  return { body: { item: rec }, message: "Item details have been updated.", sentence: `Updated item ${rec.name}`, title: `Update item ${rec.name}` };
}

export function deleteItem(lk: Lk<ZohoState>, id: string): Outcome {
  const s = lk.state;
  const rec = findItem(s, id);
  if (!rec) throw doesNotExist("Item", id);
  if (s.invoices.some((i) => i.line_items.some((l: any) => l.item_id === id))) throw refused(1, "The item cannot be deleted because it is used in transactions. Mark it inactive instead.", `${rec.name} is on invoices, so Zoho Books only lets it be marked inactive.`);
  s.items.splice(s.items.indexOf(rec), 1);
  return { body: {}, message: "The item has been deleted.", sentence: `Deleted item ${rec.name}`, title: `Delete item ${rec.name}` };
}

export function setItemStatus(lk: Lk<ZohoState>, id: string, status: "active" | "inactive"): Outcome {
  const rec = findItem(lk.state, id);
  if (!rec) throw doesNotExist("Item", id);
  rec.status = status;
  rec.last_modified_time = ptStamp(lk.now());
  return { body: {}, message: `The item has been marked as ${status}.`, sentence: `Marked item ${rec.name} as ${status}`, title: `Mark ${rec.name} ${status}` };
}

export const itemMatches = (i: any, q: URLSearchParams) => {
  const status = (q.get("status") ?? (q.get("filter_by") ?? "").replace(/^Status\./, "")).toLowerCase();
  if (status && status !== "all" && i.status !== status) return false;
  return contains(i.name, q.get("name_contains")) && (!q.get("name_startswith") || String(i.name).toLowerCase().startsWith(q.get("name_startswith")!.toLowerCase())) && (!q.get("name") || String(i.name).toLowerCase() === q.get("name")!.toLowerCase()) && contains(i.sku, q.get("sku")) && (!q.get("search_text") || [i.name, i.sku, i.description].some((v) => contains(v, q.get("search_text"))));
};

/* ------------------------------------------------------------------ */
/* Invoices                                                            */
/* ------------------------------------------------------------------ */

export const invoiceNumber = (n: number) => `INV-${String(n).padStart(6, "0")}`;

function parseDiscount(v: unknown, base: number): { text: string; amount: number } {
  if (v === undefined || v === null || v === "") return { text: "0", amount: 0 };
  const t = String(v).trim();
  if (t.endsWith("%")) {
    const pct = Number(t.slice(0, -1));
    if (Number.isFinite(pct)) return { text: t, amount: round2((base * pct) / 100) };
  }
  const n = Number(t);
  if (Number.isFinite(n)) return { text: t, amount: round2(n) };
  throw invalidValue("discount");
}

function buildLines(s: ZohoState, raw: unknown): { lines: any[]; subTotal: number } {
  if (!Array.isArray(raw) || !raw.length) throw invalidValue("line_items", "An invoice needs at least one line item.");
  const lines = raw.map((l: any, i) => {
    if (!l || typeof l !== "object") throw invalidValue("line_items");
    const item = l.item_id ? findItem(s, l.item_id) : undefined;
    if (l.item_id && !item) throw invalidValue("item_id", `Item ${l.item_id} is not in this sandbox.`);
    const name = str(l.name) || item?.name;
    if (!name) throw invalidValue("name", "Each line item needs an item_id or a name.");
    const rate = num(l.rate) ?? item?.rate;
    if (rate === undefined) throw invalidValue("rate", `Line item ${i + 1} has no rate and no item to take one from.`);
    const quantity = num(l.quantity) ?? 1;
    const gross = round2(rate * quantity);
    const disc = parseDiscount(l.discount, gross);
    return {
      line_item_id: newId(s),
      ...(item ? { item_id: item.item_id } : {}),
      name,
      description: str(l.description) || (item?.description ?? ""),
      item_order: i + 1,
      bcy_rate: rate,
      rate,
      quantity,
      unit: str(l.unit) || (item?.unit ?? ""),
      discount_amount: disc.amount,
      discount: disc.text.endsWith("%") ? disc.text : Number(disc.text),
      tax_id: "",
      tax_name: "",
      tax_type: "tax",
      tax_percentage: 0,
      item_total: round2(gross - disc.amount),
      item_type: item?.product_type ?? "service",
      product_type: item?.product_type ?? "service",
    };
  });
  return { lines, subTotal: round2(lines.reduce((t, l) => t + l.item_total, 0)) };
}

function computeTotals(inv: any, discountInput: unknown) {
  const disc = parseDiscount(discountInput, inv.sub_total);
  inv.discount = disc.text.endsWith("%") ? disc.text : Number(disc.text);
  inv.discount_amount = disc.amount;
  inv.total = round2(inv.sub_total - disc.amount + inv.shipping_charge + inv.adjustment);
  inv.balance = inv.status === "void" ? 0 : round2(inv.total - inv.payment_made);
}

export function createInvoice(lk: Lk<ZohoState>, input: any, opts: { send?: boolean; ignoreAutoNumber?: boolean } = {}): Outcome {
  const s = lk.state;
  const customer = findContact(s, input.customer_id);
  if (!input.customer_id || !customer || customer.contact_type !== "customer") throw invalidValue("customer_id", input.customer_id ? `${input.customer_id} is not a customer in this sandbox.` : "customer_id is required to make an invoice.");
  const { lines, subTotal } = buildLines(s, input.line_items);
  const today = ptDate(lk.now());
  const date = input.date === undefined ? today : input.date;
  if (!isDate(date)) throw invalidValue("date", "date has to look like 2024-05-01.");
  const terms = num(input.payment_terms) ?? customer.payment_terms ?? 15;
  const dueDate = input.due_date === undefined ? addDays(date, terms) : input.due_date;
  if (!isDate(dueDate)) throw invalidValue("due_date", "due_date has to look like 2024-05-01.");

  let number: string;
  if (str(input.invoice_number)) {
    number = str(input.invoice_number);
    if (s.invoices.some((i) => i.invoice_number === number)) throw refused(1, `The invoice number "${number}" already exists. Please use a different one.`, `Invoice number ${number} is already on another invoice in this sandbox.`);
    const m = /^INV-(\d+)$/.exec(number);
    if (m && Number(m[1]) >= s.nextInvoice) s.nextInvoice = Number(m[1]) + 1;
  } else {
    if (opts.ignoreAutoNumber) throw invalidValue("invoice_number", "invoice_number is required when ignore_auto_number_generation is true.");
    number = invoiceNumber(s.nextInvoice++);
  }

  const now = ptStamp(lk.now());
  const id = newId(s);
  const inv: any = {
    invoice_id: id,
    ach_payment_initiated: false,
    invoice_number: number,
    date,
    status: opts.send ? "sent" : "draft",
    payment_terms: terms,
    payment_terms_label: terms === 0 ? "Due on Receipt" : `Net ${terms}`,
    due_date: dueDate,
    payment_expected_date: "",
    last_payment_date: "",
    reference_number: str(input.reference_number),
    customer_id: customer.contact_id,
    customer_name: customer.contact_name,
    contact_persons: customer.contact_persons.filter((p: any) => p.is_primary_contact).map((p: any) => p.contact_person_id),
    ...CURRENCY,
    exchange_rate: 1,
    discount: 0,
    discount_amount: 0,
    is_discount_before_tax: true,
    discount_type: "entity_level",
    is_inclusive_tax: false,
    recurring_invoice_id: "",
    is_viewed_by_client: false,
    has_attachment: false,
    client_viewed_time: "",
    line_items: lines,
    shipping_charge: num(input.shipping_charge) ?? 0,
    adjustment: num(input.adjustment) ?? 0,
    adjustment_description: str(input.adjustment_description),
    sub_total: subTotal,
    tax_total: 0,
    total: 0,
    taxes: [],
    payment_reminder_enabled: true,
    payment_made: 0,
    credits_applied: 0,
    tax_amount_withheld: 0,
    balance: 0,
    write_off_amount: 0,
    allow_partial_payments: true,
    price_precision: 2,
    is_emailed: false,
    reminders_sent: 0,
    last_reminder_sent_date: "",
    billing_address: customer.billing_address,
    shipping_address: customer.shipping_address,
    notes: str(input.notes),
    terms: str(input.terms),
    custom_fields: Array.isArray(input.custom_fields) ? input.custom_fields : [],
    template_id: "460000000052069",
    template_name: "Standard Template",
    created_time: now,
    last_modified_time: now,
    attachment_name: "",
    can_send_in_mail: true,
    salesperson_id: "",
    salesperson_name: "",
    invoice_hash: lk.id("inv", 24).slice(4).toLowerCase(),
  };
  computeTotals(inv, input.discount);
  s.invoices.push(inv);
  if (opts.send) inv.is_emailed = true;
  return {
    body: { invoice: invoiceView(lk, inv, true) },
    message: "The invoice has been created.",
    sentence: `Made invoice ${number} for ${customer.contact_name}, ${money(inv.total)}${opts.send ? " and sent it" : ""}`,
    title: `Make invoice ${number}`,
  };
}

export function updateInvoice(lk: Lk<ZohoState>, id: string, input: any): Outcome {
  const s = lk.state;
  const inv = findInvoice(s, id);
  if (!inv) throw doesNotExist("Invoice", id);
  if (inv.status === "void") throw refused(1, "A voided invoice cannot be edited.", `Invoice ${inv.invoice_number} was voided.`);
  if (input.customer_id !== undefined && input.customer_id !== inv.customer_id) {
    const c = findContact(s, input.customer_id);
    if (!c || c.contact_type !== "customer") throw invalidValue("customer_id");
    inv.customer_id = c.contact_id;
    inv.customer_name = c.contact_name;
  }
  if (input.line_items !== undefined) {
    const built = buildLines(s, input.line_items);
    inv.line_items = built.lines;
    inv.sub_total = built.subTotal;
  }
  if (input.date !== undefined) {
    if (!isDate(input.date)) throw invalidValue("date");
    inv.date = input.date;
  }
  if (input.due_date !== undefined) {
    if (!isDate(input.due_date)) throw invalidValue("due_date");
    inv.due_date = input.due_date;
  }
  for (const k of ["reference_number", "notes", "terms", "adjustment_description"] as const) if (input[k] !== undefined) inv[k] = str(input[k]);
  if (input.shipping_charge !== undefined) inv.shipping_charge = num(input.shipping_charge) ?? 0;
  if (input.adjustment !== undefined) inv.adjustment = num(input.adjustment) ?? 0;
  computeTotals(inv, input.discount !== undefined ? input.discount : inv.discount);
  if (inv.total < inv.payment_made) throw refused(1, "The invoice total cannot be less than the payments already applied to it.", `${money(inv.payment_made)} is already paid on ${inv.invoice_number}.`);
  inv.balance = round2(inv.total - inv.payment_made);
  settle(inv);
  inv.last_modified_time = ptStamp(lk.now());
  return { body: { invoice: invoiceView(lk, inv, true) }, message: "Invoice information has been updated.", sentence: `Updated invoice ${inv.invoice_number} for ${inv.customer_name}, now ${money(inv.total)}`, title: `Update invoice ${inv.invoice_number}` };
}

/** After a payment or an edit: a sent invoice that is fully covered is paid; one partly covered is partially paid. */
function settle(inv: any) {
  if (inv.status === "draft" || inv.status === "void") return;
  inv.status = inv.balance <= 0 && inv.total > 0 ? "paid" : inv.payment_made > 0 ? "partially_paid" : "sent";
}

export function markSent(lk: Lk<ZohoState>, id: string): Outcome {
  const inv = findInvoice(lk.state, id);
  if (!inv) throw doesNotExist("Invoice", id);
  if (inv.status === "void") throw refused(1, "A voided invoice cannot be marked as sent.", `Invoice ${inv.invoice_number} was voided.`);
  if (inv.status === "draft") inv.status = inv.payment_made > 0 ? "partially_paid" : "sent";
  inv.last_modified_time = ptStamp(lk.now());
  return { body: {}, message: "Invoice status has been changed to Sent.", sentence: `Marked invoice ${inv.invoice_number} for ${inv.customer_name} as sent`, title: `Send invoice ${inv.invoice_number}` };
}

export function voidInvoice(lk: Lk<ZohoState>, id: string): Outcome {
  const inv = findInvoice(lk.state, id);
  if (!inv) throw doesNotExist("Invoice", id);
  if (inv.payment_made > 0) throw refused(1, "Payments are applied to this invoice. Delete them before voiding it.", `${money(inv.payment_made)} of payments are applied to invoice ${inv.invoice_number}; remove them before voiding it.`);
  inv.status = "void";
  inv.balance = 0;
  inv.last_modified_time = ptStamp(lk.now());
  return { body: {}, message: "Invoice status has been changed to Void.", sentence: `Voided invoice ${inv.invoice_number} for ${inv.customer_name} (was ${money(inv.total)})`, title: `Void invoice ${inv.invoice_number}` };
}

export function emailInvoice(lk: Lk<ZohoState>, id: string, input: any): Outcome {
  const s = lk.state;
  const inv = findInvoice(s, id);
  if (!inv) throw doesNotExist("Invoice", id);
  if (inv.status === "void") throw refused(1, "A voided invoice cannot be emailed.", `Invoice ${inv.invoice_number} was voided.`);
  const customer = findContact(s, inv.customer_id);
  const primary = customer?.contact_persons.find((p: any) => p.is_primary_contact)?.email;
  const to: string[] = Array.isArray(input.to_mail_ids) ? input.to_mail_ids.map(String) : typeof input.to_mail_ids === "string" && input.to_mail_ids ? [input.to_mail_ids] : primary ? [primary] : [];
  if (!to.length || to.some((a) => !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(a))) throw invalidValue("to_mail_ids", "to_mail_ids needs at least one email address (the customer has none on file).");
  if (inv.status === "draft") inv.status = "sent";
  inv.is_emailed = true;
  inv.last_modified_time = ptStamp(lk.now());
  return { body: {}, message: "The invoice has been emailed.", sentence: `Emailed invoice ${inv.invoice_number} to ${to.join(", ")}`, title: `Email invoice ${inv.invoice_number}` };
}

export function deleteInvoice(lk: Lk<ZohoState>, id: string): Outcome {
  const s = lk.state;
  const inv = findInvoice(s, id);
  if (!inv) throw doesNotExist("Invoice", id);
  if (inv.payment_made > 0) throw refused(1, "Payments are applied to this invoice. Delete them before deleting it.", `${money(inv.payment_made)} of payments are applied to invoice ${inv.invoice_number}; remove them before deleting it.`);
  s.invoices.splice(s.invoices.indexOf(inv), 1);
  return { body: {}, message: "The invoice has been deleted.", sentence: `Deleted invoice ${inv.invoice_number} for ${inv.customer_name}`, title: `Delete invoice ${inv.invoice_number}` };
}

/** Payments applied to one invoice, as the invoice's own `payments` list shows them. */
export function invoicePayments(s: ZohoState, invoiceId: string) {
  const out: any[] = [];
  for (const p of s.payments) {
    for (const a of p.invoices) {
      if (a.invoice_id === invoiceId) out.push({ payment_id: p.payment_id, payment_number: p.payment_number, invoice_payment_id: `${p.payment_id}${out.length + 1}`, payment_mode: p.payment_mode, description: p.description, date: p.date, reference_number: p.reference_number, exchange_rate: 1, amount: a.amount_applied, bank_charges: 0, tax_amount_withheld: 0 });
    }
  }
  return out;
}

/** An invoice as Zoho answers: the whole record (with its payments and invoice_url) for one, the shorter row in lists. */
export function invoiceView(lk: Lk<ZohoState>, inv: any, detail: boolean): any {
  const today = ptDate(lk.now());
  const status = statusOf(inv, today);
  const lastPayment = lk.state.payments.filter((p) => p.invoices.some((a: any) => a.invoice_id === inv.invoice_id)).map((p) => p.date).sort().pop() ?? "";
  const { invoice_hash, ...rest } = inv;
  if (detail) {
    return { ...rest, status, last_payment_date: lastPayment, invoice_url: `${lk.appUrl}/SecurePayment?CInvoiceID=${invoice_hash}`, payments: invoicePayments(lk.state, inv.invoice_id) };
  }
  const due = inv.balance > 0 && inv.status !== "draft" && inv.status !== "void" ? daysBetween(today, inv.due_date) : null;
  return {
    invoice_id: inv.invoice_id,
    ach_payment_initiated: false,
    customer_name: inv.customer_name,
    customer_id: inv.customer_id,
    status,
    invoice_number: inv.invoice_number,
    reference_number: inv.reference_number,
    date: inv.date,
    due_date: inv.due_date,
    due_days: due === null ? "" : due < 0 ? `Overdue by ${-due} days` : due === 0 ? "Due today" : `Due in ${due} day(s)`,
    currency_id: inv.currency_id,
    schedule_time: "",
    currency_code: inv.currency_code,
    is_viewed_by_client: inv.is_viewed_by_client,
    has_attachment: false,
    client_viewed_time: "",
    total: inv.total,
    balance: inv.balance,
    created_time: inv.created_time,
    last_modified_time: inv.last_modified_time,
    is_emailed: inv.is_emailed,
    reminders_sent: inv.reminders_sent,
    last_reminder_sent_date: "",
    payment_expected_date: "",
    last_payment_date: lastPayment,
    custom_fields: [],
    documents: "",
    salesperson_id: "",
    salesperson_name: "",
    shipping_charge: inv.shipping_charge,
    adjustment: inv.adjustment,
    write_off_amount: 0,
    exchange_rate: 1,
  };
}

export function invoiceMatches(inv: any, q: URLSearchParams, today: string): boolean {
  const status = effectiveFilter(q);
  if (status) {
    const eff = statusOf(inv, today);
    if (status === "unpaid") {
      if (!isOpen(inv)) return false;
    } else if (status === "viewed") {
      if (!inv.is_viewed_by_client) return false;
    } else if (eff !== status) return false; // sent, draft, overdue, paid, void, partially_paid: each is its own status
  }
  const date = (k: string, v: string | null, cmp: (a: string, b: string) => boolean) => !v || cmp(inv[k], v);
  return (
    (!q.get("customer_id") || inv.customer_id === q.get("customer_id")) &&
    (!q.get("customer_name") || String(inv.customer_name).toLowerCase() === q.get("customer_name")!.toLowerCase()) &&
    contains(inv.customer_name, q.get("customer_name_contains")) &&
    (!q.get("invoice_number") || inv.invoice_number === q.get("invoice_number")) &&
    contains(inv.invoice_number, q.get("invoice_number_contains")) &&
    (!q.get("reference_number") || inv.reference_number === q.get("reference_number")) &&
    date("date", q.get("date"), (a, b) => a === b) &&
    date("date", q.get("date_start"), (a, b) => a >= b) &&
    date("date", q.get("date_end"), (a, b) => a <= b) &&
    date("due_date", q.get("due_date"), (a, b) => a === b) &&
    date("due_date", q.get("due_date_start"), (a, b) => a >= b) &&
    date("due_date", q.get("due_date_end"), (a, b) => a <= b) &&
    (!q.get("search_text") || [inv.invoice_number, inv.customer_name, inv.reference_number].some((v) => contains(v, q.get("search_text"))))
  );
}

const FILTERS: Record<string, string> = { sent: "sent", draft: "draft", overdue: "overdue", paid: "paid", void: "void", unpaid: "unpaid", partiallypaid: "partially_paid", partially_paid: "partially_paid", viewed: "viewed" };
function effectiveFilter(q: URLSearchParams): string | undefined {
  const raw = (q.get("status") ?? (q.get("filter_by") ?? "").replace(/^Status\./, "")).toLowerCase().replace(/\s+/g, "");
  if (!raw || raw === "all") return undefined;
  return FILTERS[raw];
}

/* ------------------------------------------------------------------ */
/* Customer payments                                                   */
/* ------------------------------------------------------------------ */

export function createPayment(lk: Lk<ZohoState>, input: any): Outcome {
  const s = lk.state;
  const customer = findContact(s, input.customer_id);
  if (!input.customer_id || !customer || customer.contact_type !== "customer") throw invalidValue("customer_id", input.customer_id ? `${input.customer_id} is not a customer in this sandbox.` : "customer_id is required to record a payment.");
  if (!str(input.payment_mode)) throw invalidValue("payment_mode", "payment_mode is required (cash, check, creditcard, banktransfer, ...).");
  const amount = num(input.amount);
  if (amount === undefined || amount <= 0) throw invalidValue("amount", "amount is required and has to be more than zero.");
  const date = input.date === undefined ? ptDate(lk.now()) : input.date;
  if (!isDate(date)) throw invalidValue("date", "date has to look like 2024-05-01.");

  const applications: Array<{ inv: any; applied: number }> = [];
  let appliedTotal = 0;
  for (const a of Array.isArray(input.invoices) ? input.invoices : []) {
    const inv = findInvoice(s, a?.invoice_id);
    if (!inv) throw invalidValue("invoice_id", `Invoice ${a?.invoice_id} is not in this sandbox.`);
    if (inv.customer_id !== customer.contact_id) throw refused(1, `Invoice ${inv.invoice_number} belongs to ${inv.customer_name}, not ${customer.contact_name}.`, `A payment can only be applied to its own customer's invoices; ${inv.invoice_number} is ${inv.customer_name}'s.`);
    if (inv.status === "void") throw refused(1, `Invoice ${inv.invoice_number} is void and cannot take a payment.`, `Invoice ${inv.invoice_number} was voided.`);
    const applied = num(a.amount_applied);
    if (applied === undefined || applied <= 0) throw invalidValue("amount_applied", "amount_applied has to be more than zero.");
    const already = applications.filter((x) => x.inv === inv).reduce((t, x) => t + x.applied, 0);
    if (applied + already > inv.balance + 0.001) throw refused(1, `The amount applied to invoice ${inv.invoice_number} is more than its balance due.`, `Invoice ${inv.invoice_number} has ${money(inv.balance)} left to pay, but the payment applies ${money(applied)} to it.`);
    applications.push({ inv, applied: round2(applied) });
    appliedTotal += applied;
  }
  appliedTotal = round2(appliedTotal);
  if (appliedTotal > amount + 0.001) throw refused(1, "The amount applied to invoices is more than the payment amount.", `The payment is ${money(amount)} but ${money(appliedTotal)} is applied to invoices.`);

  const now = ptStamp(lk.now());
  const payment: any = {
    payment_id: newId(s),
    payment_number: String(s.nextPayment++),
    payment_mode: str(input.payment_mode),
    amount,
    amount_refunded: 0,
    bank_charges: num(input.bank_charges) ?? 0,
    date,
    status: "success",
    reference_number: str(input.reference_number),
    description: str(input.description),
    customer_id: customer.contact_id,
    customer_name: customer.contact_name,
    email: customer.contact_persons.find((p: any) => p.is_primary_contact)?.email ?? "",
    invoices: [],
    unused_amount: round2(amount - appliedTotal),
    bcy_amount: amount,
    bcy_unused_amount: round2(amount - appliedTotal),
    payment_type: "Payment",
    account_id: str(input.account_id) || "460000000000358",
    account_name: "Undeposited Funds",
    currency_code: CURRENCY.currency_code,
    currency_symbol: CURRENCY.currency_symbol,
    created_time: now,
    last_modified_time: now,
  };
  for (const { inv, applied } of applications) {
    if (inv.status === "draft") inv.status = "sent";
    inv.payment_made = round2(inv.payment_made + applied);
    inv.balance = round2(inv.total - inv.payment_made);
    settle(inv);
    inv.last_modified_time = now;
    payment.invoices.push({ invoice_id: inv.invoice_id, invoice_number: inv.invoice_number, date: inv.date, invoice_amount: inv.total, amount_applied: applied, balance_amount: inv.balance, tax_amount_withheld: 0 });
  }
  s.payments.push(payment);
  const on = applications.length === 1 ? ` on invoice ${applications[0]!.inv.invoice_number}` : applications.length > 1 ? ` on ${applications.length} invoices` : ", not applied to an invoice";
  return {
    body: { payment },
    message: "The payment has been created.",
    sentence: `Recorded a ${money(amount)} payment from ${customer.contact_name}${on}`,
    title: applications.length === 1 ? `Pay invoice ${applications[0]!.inv.invoice_number}` : "Record payment",
  };
}

export function deletePayment(lk: Lk<ZohoState>, id: string): Outcome {
  const s = lk.state;
  const p = findPayment(s, id);
  if (!p) throw doesNotExist("Payment", id);
  for (const a of p.invoices) {
    const inv = findInvoice(s, a.invoice_id);
    if (!inv) continue;
    inv.payment_made = round2(Math.max(0, inv.payment_made - a.amount_applied));
    inv.balance = inv.status === "void" ? 0 : round2(inv.total - inv.payment_made);
    if (inv.status === "paid" || inv.status === "partially_paid") inv.status = inv.payment_made > 0 ? "partially_paid" : "sent";
    inv.last_modified_time = ptStamp(lk.now());
  }
  s.payments.splice(s.payments.indexOf(p), 1);
  return { body: {}, message: "The payment has been deleted.", sentence: `Deleted the ${money(p.amount)} payment from ${p.customer_name}`, title: "Delete payment" };
}

export function paymentRow(p: any) {
  return {
    payment_id: p.payment_id,
    payment_number: p.payment_number,
    invoice_numbers: p.invoices.map((a: any) => a.invoice_number).join(", "),
    date: p.date,
    payment_mode: p.payment_mode,
    amount: p.amount,
    bcy_amount: p.bcy_amount,
    unused_amount: p.unused_amount,
    bcy_unused_amount: p.bcy_unused_amount,
    account_id: p.account_id,
    account_name: p.account_name,
    description: p.description,
    reference_number: p.reference_number,
    customer_id: p.customer_id,
    customer_name: p.customer_name,
    created_time: p.created_time,
    last_modified_time: p.last_modified_time,
  };
}

export function paymentMatches(p: any, q: URLSearchParams): boolean {
  return (
    (!q.get("customer_id") || p.customer_id === q.get("customer_id")) &&
    contains(p.customer_name, q.get("customer_name_contains")) &&
    (!q.get("payment_mode") || p.payment_mode === q.get("payment_mode")) &&
    (!q.get("reference_number") || p.reference_number === q.get("reference_number")) &&
    (!q.get("date") || p.date === q.get("date")) &&
    (!q.get("date_start") || p.date >= q.get("date_start")!) &&
    (!q.get("date_end") || p.date <= q.get("date_end")!) &&
    (!q.get("search_text") || [p.customer_name, p.reference_number, p.payment_number, p.description].some((v) => contains(v, q.get("search_text"))))
  );
}
