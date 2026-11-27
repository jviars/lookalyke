/**
 * What creating, changing, deleting and voiding a QuickBooks record does: the validation QuickBooks does (and its exact
 * faults), the figures it works out (totals, balances, due dates, document numbers) and the webhook events it causes.
 *
 * Nothing here knows about HTTP, so a route, a batch item and a trigger all go through the same code.
 */
import crypto from "node:crypto";
import type { Lk } from "../../define-app.js";
import {
  ACCOUNT_TYPES,
  DEFAULT_TERM,
  TERMS,
  USD,
  addDays,
  appliedTo,
  badRef,
  businessRule,
  classificationOf,
  duplicateName,
  find,
  inactiveRef,
  invalidProperty,
  invoiceName,
  isVoided,
  meta,
  money,
  nextId,
  notFound,
  ptDate,
  ptIso,
  realmOf,
  recompute,
  ref,
  required,
  round2,
  stale,
  touch,
  validation,
  SUBTYPE_TYPE,
  type Entity,
  type QbState,
} from "./state.js";

export type Operation = "Create" | "Update" | "Delete" | "Void" | "Emailed";

export interface Change {
  name: Entity;
  id: string;
  operation: Operation;
  at: number;
}

export interface Ctx {
  lk: Lk<QbState>;
  /** What changed during this request, sent to the app as one webhook at the end. */
  changes: Change[];
}

export interface Result {
  body: Record<string, any>;
  /** For Activity: "Made invoice #1043 for Maple Ridge HOA, $1,240.00" */
  sentence: string;
  title: string;
}

const SYSTEM = new Set(["Id", "SyncToken", "MetaData", "domain", "sparse", "time"]);
const writable = (input: Record<string, any>) => Object.fromEntries(Object.entries(input).filter(([k]) => !SYSTEM.has(k)));
const isoDate = (v: unknown) => typeof v === "string" && /^\d{4}-\d{2}-\d{2}$/.test(v) && !Number.isNaN(Date.parse(`${v}T00:00:00Z`));

const changed = (ctx: Ctx, name: Entity, id: string, operation: Operation) => ctx.changes.push({ name, id, operation, at: ctx.lk.now() });

/* ------------------------------------------------------------------ */
/* Customers, items, accounts                                          */
/* ------------------------------------------------------------------ */

function customerDisplay(r: any): string {
  const given = String(r.DisplayName ?? "").trim();
  if (given) return given;
  return [r.Title, r.GivenName, r.MiddleName, r.FamilyName, r.Suffix].filter((x) => typeof x === "string" && x.trim()).join(" ").trim();
}

function buildCustomer(ctx: Ctx, input: any, existing: any | undefined, sparse: boolean): any {
  const st = ctx.lk.state;
  const base = existing ? (sparse ? { ...existing } : { Balance: existing.Balance, BalanceWithJobs: existing.BalanceWithJobs }) : {};
  const rec: any = { ...base, ...writable(input) };
  const display = customerDisplay(rec);
  if (!display) throw required("DisplayName");
  if (display.length > 500) throw invalidProperty("DisplayName", `${display.slice(0, 20)}\u2026 (longer than 500 characters)`);
  const dup = st.data.Customer.find((c) => c.Id !== existing?.Id && String(c.DisplayName).toLowerCase() === display.toLowerCase());
  if (dup) throw duplicateName(dup.Id, "customer, vendor or employee");
  rec.DisplayName = display;
  rec.FullyQualifiedName = display;
  rec.PrintOnCheckName ??= display;
  rec.Active ??= true;
  rec.Taxable ??= true;
  rec.Job ??= false;
  rec.BillWithParent ??= false;
  rec.Balance ??= 0;
  rec.BalanceWithJobs ??= 0;
  rec.PreferredDeliveryMethod ??= "Print";
  rec.CurrencyRef ??= { ...USD };
  return rec;
}

const ITEM_TYPES = ["Service", "Inventory", "NonInventory", "Category", "Group"];

function buildItem(ctx: Ctx, input: any, existing: any | undefined, sparse: boolean): any {
  const st = ctx.lk.state;
  const rec: any = { ...(existing && sparse ? existing : {}), ...writable(input) };
  const name = String(rec.Name ?? "").trim();
  if (!name) throw required("Name");
  const dup = st.data.Item.find((i) => i.Id !== existing?.Id && String(i.Name).toLowerCase() === name.toLowerCase());
  if (dup) throw duplicateName(dup.Id, "item");
  rec.Name = name;
  rec.Type ??= "Service";
  if (!ITEM_TYPES.includes(rec.Type)) throw invalidProperty("Type", String(rec.Type));
  if (rec.Type !== "Category" && rec.Type !== "Group") {
    const accountId = rec.IncomeAccountRef?.value;
    if (!accountId) throw required("IncomeAccountRef");
    const acct = find(st, "Account", accountId);
    if (!acct) throw badRef("Accounts", String(accountId));
    rec.IncomeAccountRef = ref(acct, "Name");
  }
  rec.FullyQualifiedName = name;
  rec.Active ??= true;
  rec.SubItem ??= false;
  rec.Taxable ??= false;
  rec.UnitPrice ??= 0;
  rec.PurchaseCost ??= 0;
  rec.TrackQtyOnHand ??= false;
  if (typeof rec.UnitPrice !== "number") throw invalidProperty("UnitPrice", String(rec.UnitPrice));
  return rec;
}

function buildAccount(ctx: Ctx, input: any, existing: any | undefined, sparse: boolean): any {
  const st = ctx.lk.state;
  const rec: any = { ...(existing && sparse ? existing : existing ? { CurrentBalance: existing.CurrentBalance, CurrentBalanceWithSubAccounts: existing.CurrentBalanceWithSubAccounts } : {}), ...writable(input) };
  const name = String(rec.Name ?? "").trim();
  if (!name) throw required("Name");
  const dup = st.data.Account.find((a) => a.Id !== existing?.Id && String(a.Name).toLowerCase() === name.toLowerCase());
  if (dup) throw duplicateName(dup.Id, "account");
  rec.Name = name;
  rec.AccountType ??= rec.AccountSubType ? SUBTYPE_TYPE[String(rec.AccountSubType)] : undefined;
  if (!rec.AccountType) throw required("AccountType");
  if (!ACCOUNT_TYPES.includes(rec.AccountType)) throw invalidProperty("AccountType", String(rec.AccountType));
  rec.Classification = classificationOf(rec.AccountType);
  rec.FullyQualifiedName = name;
  rec.SubAccount ??= false;
  rec.Active ??= true;
  rec.CurrentBalance ??= 0;
  rec.CurrentBalanceWithSubAccounts ??= 0;
  rec.CurrencyRef ??= { ...USD };
  return rec;
}

/* ------------------------------------------------------------------ */
/* Invoices                                                            */
/* ------------------------------------------------------------------ */

function buildLines(ctx: Ctx, raw: any[], checkInactive: boolean): { lines: any[]; subtotal: number; discounts: number } {
  const st = ctx.lk.state;
  const body: any[] = [];
  const discounts: any[] = [];
  let n = 0;
  let subtotal = 0;
  for (const l of raw) {
    if (!l || typeof l !== "object") continue;
    const type = l.DetailType ?? (l.SalesItemLineDetail ? "SalesItemLineDetail" : l.DiscountLineDetail ? "DiscountLineDetail" : l.DescriptionLineDetail ? "DescriptionOnly" : undefined);
    if (type === "SubTotalLineDetail") continue;
    if (!type) throw required("Line.DetailType");
    if (type === "SalesItemLineDetail") {
      const d = l.SalesItemLineDetail ?? {};
      const itemId = d.ItemRef?.value;
      if (!itemId) throw required("ItemRef");
      const item = find(st, "Item", itemId);
      if (!item) throw badRef("Item", String(itemId));
      if (checkInactive && item.Active === false) throw inactiveRef(`Item "${item.Name}"`);
      const qty = typeof d.Qty === "number" ? d.Qty : undefined;
      let unit = typeof d.UnitPrice === "number" ? d.UnitPrice : undefined;
      let amount = typeof l.Amount === "number" ? l.Amount : typeof l.Amount === "string" && l.Amount.trim() && !Number.isNaN(Number(l.Amount)) ? Number(l.Amount) : undefined;
      if (amount === undefined) amount = round2((unit ?? (Number(item.UnitPrice) || 0)) * (qty ?? 1));
      if (unit === undefined && qty) unit = round2(amount / qty);
      n++;
      subtotal += amount;
      body.push({
        Id: String(n),
        LineNum: n,
        ...(l.Description ? { Description: String(l.Description) } : {}),
        Amount: round2(amount),
        DetailType: "SalesItemLineDetail",
        SalesItemLineDetail: {
          ItemRef: ref(item, "Name"),
          ...(unit !== undefined ? { UnitPrice: unit } : {}),
          ...(qty !== undefined ? { Qty: qty } : {}),
          ...(d.ServiceDate ? { ServiceDate: d.ServiceDate } : {}),
          TaxCodeRef: d.TaxCodeRef ?? { value: "NON" },
        },
      });
    } else if (type === "DescriptionOnly") {
      n++;
      body.push({ Id: String(n), LineNum: n, Description: String(l.Description ?? ""), Amount: Number(l.Amount) || 0, DetailType: "DescriptionOnly", DescriptionLineDetail: l.DescriptionLineDetail ?? {} });
    } else if (type === "DiscountLineDetail") {
      discounts.push(l);
    } else {
      throw invalidProperty("Line.DetailType", String(type));
    }
  }
  if (!body.length) throw required("Line");
  subtotal = round2(subtotal);
  let off = 0;
  const discountLines = discounts.map((l) => {
    const d = l.DiscountLineDetail ?? {};
    const amount = d.PercentBased ? round2((subtotal * Number(d.DiscountPercent ?? 0)) / 100) : round2(Number(l.Amount) || 0);
    off += amount;
    n++;
    return { Id: String(n), LineNum: n, Amount: amount, DetailType: "DiscountLineDetail", DiscountLineDetail: { ...(d.PercentBased ? { PercentBased: true, DiscountPercent: d.DiscountPercent } : {}), ...(d.DiscountAccountRef ? { DiscountAccountRef: d.DiscountAccountRef } : {}) } };
  });
  return { lines: [...body, { Amount: subtotal, DetailType: "SubTotalLineDetail", SubTotalLineDetail: {} }, ...discountLines], subtotal, discounts: round2(off) };
}

function buildInvoice(ctx: Ctx, input: any, existing: any | undefined, sparse: boolean): any {
  const st = ctx.lk.state;
  const now = ctx.lk.now();
  const base = existing ? (sparse ? { ...existing } : { DocNumber: existing.DocNumber, TxnDate: existing.TxnDate, PrivateNote: undefined }) : {};
  const rec: any = { ...base, ...writable(input) };

  const custId = rec.CustomerRef?.value;
  if (!custId) throw required("CustomerRef");
  const cust = find(st, "Customer", custId);
  if (!cust) throw badRef("Customer", String(custId));
  if (cust.Active === false && (!existing || String(existing.CustomerRef?.value) !== String(custId))) throw inactiveRef(`Customer "${cust.DisplayName}"`);
  rec.CustomerRef = ref(cust, "DisplayName");

  const { lines, subtotal, discounts } = buildLines(ctx, Array.isArray(rec.Line) ? rec.Line : [], !!input.Line);
  rec.Line = lines;
  const tax = typeof rec.TxnTaxDetail?.TotalTax === "number" ? rec.TxnTaxDetail.TotalTax : 0;
  rec.TxnTaxDetail = { ...(rec.TxnTaxDetail ?? {}), TotalTax: tax };
  rec.TotalAmt = round2(subtotal - discounts + tax);

  if (rec.DocNumber !== undefined && rec.DocNumber !== null && String(rec.DocNumber) !== "") {
    rec.DocNumber = String(rec.DocNumber);
    if (st.data.Invoice.some((i) => i.Id !== existing?.Id && i.DocNumber === rec.DocNumber))
      throw validation("6140", "Duplicate Document Number Error", "You must specify a different number. This number has already been used.", { text: `Invoice number ${rec.DocNumber} is already on another invoice in this sandbox.`, linkLabel: "See saved data", to: "/services/quickbooks?tab=data" });
    const asNumber = Number(rec.DocNumber);
    if (!existing && Number.isInteger(asNumber) && asNumber >= st.nextDoc) st.nextDoc = asNumber + 1;
  } else {
    rec.DocNumber = String(st.nextDoc++);
  }

  rec.TxnDate = rec.TxnDate ?? ptDate(now);
  if (!isoDate(rec.TxnDate)) throw invalidProperty("TxnDate", String(rec.TxnDate));
  const term = rec.SalesTermRef?.value ?? cust.SalesTermRef?.value ?? DEFAULT_TERM;
  const days = TERMS.find((t) => t.Id === String(term))?.DueDays ?? 30;
  rec.SalesTermRef ??= { value: String(term) };
  rec.DueDate = rec.DueDate ?? addDays(rec.TxnDate, days);
  if (!isoDate(rec.DueDate)) throw invalidProperty("DueDate", String(rec.DueDate));

  rec.ApplyTaxAfterDiscount ??= false;
  rec.PrintStatus ??= "NeedToPrint";
  rec.EmailStatus ??= "NotSet";
  rec.Deposit ??= 0;
  rec.AllowIPNPayment ??= false;
  rec.AllowOnlinePayment ??= false;
  rec.AllowOnlineCreditCardPayment ??= false;
  rec.AllowOnlineACHPayment ??= false;
  // PayPal and Affirm as invoice payment options: added in July 2026, shown as false in Intuit's sample answers.
  rec.AllowOnlinePayPalPayment ??= false;
  rec.AllowOnlineAffirmPayment ??= false;
  rec.CurrencyRef ??= { ...USD };
  if (cust.BillAddr && !rec.BillAddr) rec.BillAddr = cust.BillAddr;
  if (cust.ShipAddr && !rec.ShipAddr) rec.ShipAddr = cust.ShipAddr;
  if (rec.PrivateNote === undefined) delete rec.PrivateNote;

  const applied = existing ? appliedTo(st, existing.Id) : 0;
  if (rec.TotalAmt < applied) throw businessRule("Business Validation Error: The invoice total cannot be less than the payments already applied to it.", `Payments of ${money(applied)} are applied to this invoice, so its total cannot drop to ${money(rec.TotalAmt)}.`);
  rec.Balance = round2(rec.TotalAmt - applied);
  rec.LinkedTxn = existing?.LinkedTxn ?? [];
  return rec;
}

/* ------------------------------------------------------------------ */
/* Payments                                                            */
/* ------------------------------------------------------------------ */

function buildPayment(ctx: Ctx, input: any, existing: any | undefined, sparse: boolean): any {
  const st = ctx.lk.state;
  const now = ctx.lk.now();
  const base = existing ? (sparse ? { ...existing } : { TxnDate: existing.TxnDate }) : {};
  const rec: any = { ...base, ...writable(input) };

  const custId = rec.CustomerRef?.value;
  if (!custId) throw required("CustomerRef");
  const cust = find(st, "Customer", custId);
  if (!cust) throw badRef("Customer", String(custId));
  if (cust.Active === false && (!existing || String(existing.CustomerRef?.value) !== String(custId))) throw inactiveRef(`Customer "${cust.DisplayName}"`);
  rec.CustomerRef = ref(cust, "DisplayName");

  const lines: any[] = [];
  let applied = 0;
  for (const l of Array.isArray(rec.Line) ? rec.Line : []) {
    const amount = Number(l?.Amount);
    if (!Number.isFinite(amount) || amount <= 0) throw required("Line.Amount");
    const linked = Array.isArray(l.LinkedTxn) ? l.LinkedTxn : [];
    for (const t of linked) {
      if (t?.TxnType !== "Invoice") throw invalidProperty("LinkedTxn.TxnType", String(t?.TxnType));
      const inv = find(st, "Invoice", t.TxnId);
      if (!inv) throw badRef("Invoice", String(t.TxnId));
      if (inv.CustomerRef?.value !== cust.Id) throw businessRule(`Business Validation Error: Invoice ${invoiceName(inv)} belongs to ${inv.CustomerRef?.name}, not ${cust.DisplayName}.`, `A payment can only be applied to its own customer's invoices; invoice ${invoiceName(inv)} is ${inv.CustomerRef?.name}'s.`);
      if (isVoided(inv)) throw businessRule(`Business Validation Error: Invoice ${invoiceName(inv)} is voided.`, `Invoice ${invoiceName(inv)} was voided, so it cannot take a payment.`);
      // How much is still owed, not counting what THIS payment already applied (an update re-applies it).
      const others = round2(appliedTo(st, inv.Id) - (existing ? (existing.Line ?? []).reduce((s: number, el: any) => s + (el.LinkedTxn ?? []).filter((x: any) => x.TxnType === "Invoice" && x.TxnId === inv.Id).length * (Number(el.Amount) || 0), 0) : 0));
      const owed = round2(Number(inv.TotalAmt) - others);
      if (amount > owed + 0.001) throw businessRule(`Business Validation Error: The amount applied to invoice ${invoiceName(inv)} is more than the balance due.`, `Invoice ${invoiceName(inv)} has ${money(owed)} left to pay, but the payment applies ${money(amount)} to it.`);
    }
    applied += amount;
    lines.push({ Amount: round2(amount), LinkedTxn: linked.map((t: any) => ({ TxnId: String(t.TxnId), TxnType: "Invoice" })) });
  }
  applied = round2(applied);
  rec.Line = lines;

  if (rec.TotalAmt === undefined || rec.TotalAmt === null) {
    if (!lines.length) throw required("TotalAmt");
    rec.TotalAmt = applied;
  }
  rec.TotalAmt = round2(Number(rec.TotalAmt));
  if (!Number.isFinite(rec.TotalAmt) || rec.TotalAmt <= 0) throw required("TotalAmt");
  if (rec.TotalAmt < applied) throw businessRule("Business Validation Error: The payment total is less than the amounts applied to invoices.", `The payment is ${money(rec.TotalAmt)} but ${money(applied)} is applied to invoices.`);
  rec.TxnDate = rec.TxnDate ?? ptDate(now);
  if (!isoDate(rec.TxnDate)) throw invalidProperty("TxnDate", String(rec.TxnDate));
  if (rec.DepositToAccountRef?.value) {
    const acct = find(st, "Account", rec.DepositToAccountRef.value);
    if (!acct) throw badRef("Accounts", String(rec.DepositToAccountRef.value));
    rec.DepositToAccountRef = ref(acct, "Name");
  }
  rec.ProcessPayment ??= false;
  rec.UnappliedAmt = round2(rec.TotalAmt - applied);
  return rec;
}

/**
 * What QuickBooks does to the payments on an invoice that is voided (docs/workflows/manage-linked-transactions): "Each
 * Payment object is reset to its unapplied state: the voided payment amount is added back to the Payment.UnappliedAmt
 * attribute" and "the Payment.Line.LinkedTxn elements related to the voided invoice are cleared". A payment line here is
 * only ever the amount put toward its linked invoices, so a line left with no link goes, and `recompute` then counts
 * its amount as unapplied. Returns the payments that changed.
 */
function unapplyFrom(st: QbState, invoiceId: string): any[] {
  const freed: any[] = [];
  for (const p of st.data.Payment) {
    let hit = false;
    const lines: any[] = [];
    for (const l of p.Line ?? []) {
      const kept = (l.LinkedTxn ?? []).filter((t: any) => !(t.TxnType === "Invoice" && t.TxnId === invoiceId));
      if (kept.length === (l.LinkedTxn ?? []).length) lines.push(l);
      else {
        hit = true;
        if (kept.length) lines.push({ ...l, LinkedTxn: kept });
      }
    }
    if (hit) {
      p.Line = lines;
      freed.push(p);
    }
  }
  return freed;
}

const linkedInvoiceIds = (payment: any): string[] => [...new Set<string>((payment?.Line ?? []).flatMap((l: any) => (l.LinkedTxn ?? []).filter((t: any) => t.TxnType === "Invoice").map((t: any) => String(t.TxnId))))];

/** Invoices whose figures moved because a payment changed: their SyncToken moves and an app is told. */
function touchInvoices(ctx: Ctx, ids: string[]) {
  const st = ctx.lk.state;
  for (const id of ids) {
    const inv = find(st, "Invoice", id);
    if (!inv) continue;
    touch(inv, ctx.lk.now());
    changed(ctx, "Invoice", inv.Id, "Update");
  }
}

/* ------------------------------------------------------------------ */
/* One entry point for create, update, delete and void                 */
/* ------------------------------------------------------------------ */

const BUILDERS = { Customer: buildCustomer, Item: buildItem, Account: buildAccount, Invoice: buildInvoice, Payment: buildPayment } as const;

const LABEL: Record<Entity, string> = { Customer: "customer", Item: "item", Account: "account", Invoice: "invoice", Payment: "payment" };

function sentenceFor(entity: Entity, rec: any, verb: "created" | "updated", input: any, st: QbState): { sentence: string; title: string } {
  switch (entity) {
    case "Customer":
      if (verb === "created") return { sentence: `Added customer ${rec.DisplayName}`, title: `Add customer ${rec.DisplayName}` };
      if (input.Active === false) return { sentence: `Made customer ${rec.DisplayName} inactive`, title: `Deactivate ${rec.DisplayName}` };
      return { sentence: `Updated customer ${rec.DisplayName}`, title: `Update ${rec.DisplayName}` };
    case "Item":
      return verb === "created" ? { sentence: `Added item ${rec.Name} (${money(rec.UnitPrice)})`, title: `Add item ${rec.Name}` } : { sentence: `Updated item ${rec.Name}`, title: `Update item ${rec.Name}` };
    case "Account":
      return verb === "created" ? { sentence: `Added account ${rec.Name}`, title: `Add account ${rec.Name}` } : { sentence: `Updated account ${rec.Name}`, title: `Update account ${rec.Name}` };
    case "Invoice":
      return verb === "created"
        ? { sentence: `Made invoice ${invoiceName(rec)} for ${rec.CustomerRef.name}, ${money(rec.TotalAmt)}`, title: `Make invoice ${invoiceName(rec)}` }
        : { sentence: `Updated invoice ${invoiceName(rec)} for ${rec.CustomerRef.name}, now ${money(rec.TotalAmt)}`, title: `Update invoice ${invoiceName(rec)}` };
    case "Payment": {
      const invs = linkedInvoiceIds(rec).map((id) => find(st, "Invoice", id)).filter(Boolean);
      const on = invs.length === 1 ? ` on invoice ${invoiceName(invs[0])}` : invs.length > 1 ? ` on ${invs.length} invoices` : ", not applied to an invoice";
      return {
        sentence: `${verb === "created" ? "Recorded" : "Updated"} a ${money(rec.TotalAmt)} payment from ${rec.CustomerRef.name}${on}`,
        title: invs.length === 1 ? `Pay invoice ${invoiceName(invs[0])}` : `${verb === "created" ? "Record" : "Update"} payment`,
      };
    }
  }
}

export function writeEntity(ctx: Ctx, entity: Entity, input: any, operation?: string): Result {
  const st = ctx.lk.state;
  const now = ctx.lk.now();
  if (!input || typeof input !== "object" || Array.isArray(input)) throw validation("2020", "Required param missing, need to supply the required value for the API", `Required parameter ${entity} is missing in the request`);
  const op = String(operation ?? (input.Id ? "update" : "create")).toLowerCase();

  if (op === "delete" || op === "void") {
    if (entity !== "Invoice" && entity !== "Payment") throw validation("2010", "Request has invalid or unsupported property", `Operation ${op} is not supported for ${entity}. ${entity === "Customer" ? "Make it inactive with Active: false." : "Make it inactive instead."}`);
    return removeOrVoid(ctx, entity, input, op);
  }
  if (op !== "create" && op !== "update") throw invalidProperty("operation", op);

  if (op === "update" || input.Id) {
    if (!input.Id) throw required("Id");
    const existing = find(st, entity, input.Id);
    if (!existing) throw notFound(String(input.Id), `${LABEL[entity][0]!.toUpperCase()}${LABEL[entity].slice(1)}`);
    if (input.SyncToken === undefined || input.SyncToken === null || input.SyncToken === "") throw required("SyncToken");
    if (String(input.SyncToken) !== existing.SyncToken) throw stale(`${LABEL[entity]} ${entity === "Invoice" ? invoiceName(existing) : existing.Id}`, String(input.SyncToken), existing.SyncToken);
    const sparse = input.sparse === true;
    const before = entity === "Payment" ? linkedInvoiceIds(existing) : [];
    const built = BUILDERS[entity](ctx, input, existing, sparse);
    const rec = { ...built, Id: existing.Id, domain: "QBO", sparse: false, SyncToken: existing.SyncToken, MetaData: existing.MetaData };
    touch(rec, now);
    st.data[entity][st.data[entity].indexOf(existing)] = rec;
    recompute(st);
    changed(ctx, entity, rec.Id, "Update");
    if (entity === "Payment") touchInvoices(ctx, [...new Set([...before, ...linkedInvoiceIds(rec)])]);
    recompute(st);
    return { body: { [entity]: sparse ? { ...rec, sparse: true } : rec }, ...sentenceFor(entity, rec, "updated", input, st) };
  }

  const built = BUILDERS[entity](ctx, input, undefined, false);
  const rec = { ...built, domain: "QBO", sparse: false, Id: nextId(st, entity), SyncToken: "0", MetaData: meta(now) };
  st.data[entity].push(rec);
  recompute(st);
  changed(ctx, entity, rec.Id, "Create");
  if (entity === "Payment") touchInvoices(ctx, linkedInvoiceIds(rec));
  recompute(st);
  return { body: { [entity]: rec }, ...sentenceFor(entity, rec, "created", input, st) };
}

function removeOrVoid(ctx: Ctx, entity: "Invoice" | "Payment", input: any, op: "delete" | "void" | string): Result {
  const st = ctx.lk.state;
  const now = ctx.lk.now();
  if (!input.Id) throw required("Id");
  const rec = find(st, entity, input.Id);
  if (!rec) throw notFound(String(input.Id), LABEL[entity][0]!.toUpperCase() + LABEL[entity].slice(1));
  if (input.SyncToken === undefined || input.SyncToken === null || input.SyncToken === "") throw required("SyncToken");
  if (String(input.SyncToken) !== rec.SyncToken) throw stale(`${LABEL[entity]} ${entity === "Invoice" ? invoiceName(rec) : rec.Id}`, String(input.SyncToken), rec.SyncToken);

  if (entity === "Invoice") {
    const applied = appliedTo(st, rec.Id);
    if (op === "delete") {
      if (applied > 0) throw businessRule(`Business Validation Error: This invoice has payments applied to it. Delete or unlink the payments first.`, `${money(applied)} of payments are applied to invoice ${invoiceName(rec)}; remove them before deleting it.`);
      st.data.Invoice.splice(st.data.Invoice.indexOf(rec), 1);
      recompute(st);
      changed(ctx, "Invoice", rec.Id, "Delete");
      return { body: { Invoice: { status: "Deleted", domain: "QBO", Id: rec.Id } }, sentence: `Deleted invoice ${invoiceName(rec)} for ${rec.CustomerRef.name}`, title: `Delete invoice ${invoiceName(rec)}` };
    }
    const was = rec.TotalAmt;
    for (const l of rec.Line) l.Amount = 0;
    rec.TotalAmt = 0;
    rec.PrivateNote = "Voided";
    touch(rec, now);
    const freed = unapplyFrom(st, rec.Id);
    recompute(st);
    changed(ctx, "Invoice", rec.Id, "Void");
    for (const p of freed) {
      touch(p, now);
      changed(ctx, "Payment", p.Id, "Update");
    }
    return {
      body: { Invoice: rec },
      sentence: `Voided invoice ${invoiceName(rec)} for ${rec.CustomerRef.name} (was ${money(was)})${applied > 0 ? `; ${money(applied)} of payments on it went back to unapplied` : ""}`,
      title: `Void invoice ${invoiceName(rec)}`,
    };
  }

  const affected = linkedInvoiceIds(rec);
  if (op === "delete") {
    st.data.Payment.splice(st.data.Payment.indexOf(rec), 1);
    recompute(st);
    changed(ctx, "Payment", rec.Id, "Delete");
    touchInvoices(ctx, affected);
    recompute(st);
    return { body: { Payment: { status: "Deleted", domain: "QBO", Id: rec.Id } }, sentence: `Deleted the ${money(rec.TotalAmt)} payment from ${rec.CustomerRef.name}`, title: "Delete payment" };
  }
  const was = rec.TotalAmt;
  for (const l of rec.Line) l.Amount = 0;
  rec.TotalAmt = 0;
  rec.PrivateNote = "Voided";
  touch(rec, now);
  recompute(st);
  changed(ctx, "Payment", rec.Id, "Void");
  touchInvoices(ctx, affected);
  recompute(st);
  return { body: { Payment: rec }, sentence: `Voided the ${money(was)} payment from ${rec.CustomerRef.name}`, title: "Void payment" };
}

/** `POST /invoice/:id/send`: marks it emailed, the way QuickBooks does when it sends an invoice to the customer. */
export function sendInvoice(ctx: Ctx, id: string, sendTo: string | undefined): Result {
  const st = ctx.lk.state;
  const inv = find(st, "Invoice", id);
  if (!inv) throw notFound(id, "Invoice");
  const to = (sendTo ?? "").trim() || inv.BillEmail?.Address;
  if (!to) throw required("BillEmail");
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(to)) throw invalidProperty("sendTo", to);
  inv.BillEmail = { Address: to };
  inv.EmailStatus = "EmailSent";
  inv.DeliveryInfo = { DeliveryType: "Email", DeliveryTime: ptIso(ctx.lk.now()) };
  touch(inv, ctx.lk.now());
  changed(ctx, "Invoice", inv.Id, "Emailed");
  return { body: { Invoice: inv }, sentence: `Emailed invoice ${invoiceName(inv)} to ${to}`, title: `Email invoice ${invoiceName(inv)}` };
}

/* ------------------------------------------------------------------ */
/* Webhooks                                                            */
/* ------------------------------------------------------------------ */

/**
 * The verb in a CloudEvents `type` for each thing that can happen to a record. Intuit's docs show created, updated and
 * merged (docs/develop/webhooks/configure-webhooks and .../data-objects) and its sample app shows deleted
 * (IntuitDeveloper/SampleApp-Webhooks-Java-Cloudevents). It publishes no name for Void or Emailed; `void` and `emailed`
 * are what a third-party guide (Hookdeck) reports seeing, which is the best there is to go on.
 */
const CLOUD_VERB: Record<Operation, string> = { Create: "created", Update: "updated", Delete: "deleted", Void: "void", Emailed: "emailed" };

/** "qbo.invoice.created.v1": Intuit's `namespace.entitytype.eventname.version`. */
export const cloudEventType = (name: string, operation: Operation) => `qbo.${name.toLowerCase()}.${CLOUD_VERB[operation]}.v1`;

/**
 * Sends what changed as one webhook.
 *
 * The body is Intuit's CloudEvents format, the only one its docs describe now: a JSON array with one event per changed
 * record, each naming its company in `intuitaccountid`. `source` is "intuit." and an opaque value Intuit says to ignore;
 * here it is made from the company id so it stays the same for a sandbox. `data` is empty, as in Intuit's own example
 * (it carries something only in cases this fake has none of, such as a merge's `deletedid`).
 *
 * A sandbox with the `legacyWebhooks` setting on gets the format Intuit used before (and asked every app to move off by
 * May 15, 2026): { eventNotifications: [{ realmId, dataChangeEvent: { entities } }] }. The signature is the same for both.
 */
export function flushChanges(lk: Lk<QbState>, changes: Change[]) {
  const seen = new Set<string>();
  const entities: Array<{ name: Entity; id: string; operation: Operation; at: number }> = [];
  for (const c of changes) {
    const key = `${c.name}:${c.id}:${c.operation}`;
    if (seen.has(key)) continue;
    seen.add(key);
    entities.push({ name: c.name, id: c.id, operation: c.operation, at: c.at });
  }
  changes.length = 0;
  if (!entities.length) return [];
  const first = entities[0]!;
  const sentence = `Sent QuickBooks webhook: ${entities.map((e) => `${e.name} ${e.operation}`).join(", ")}`;
  const realm = realmOf(lk);
  if (lk.settings.legacyWebhooks) {
    return lk.emit({
      type: `${first.name}.${first.operation}`,
      payload: { eventNotifications: [{ realmId: realm, dataChangeEvent: { entities: entities.map((e) => ({ name: e.name, id: e.id, operation: e.operation, lastUpdated: new Date(Math.floor(e.at / 1000) * 1000).toISOString() })) } }] },
      sentence,
    });
  }
  const source = `intuit.${crypto.createHash("sha256").update(realm).digest("base64")}`;
  return lk.emit({
    type: cloudEventType(first.name, first.operation),
    payload: entities.map((e) => ({
      specversion: "1.0",
      id: crypto.randomUUID(),
      source,
      type: cloudEventType(e.name, e.operation),
      datacontenttype: "application/json",
      time: new Date(e.at).toISOString(),
      intuitentityid: e.id,
      intuitaccountid: realm,
      data: {},
    })),
    sentence,
  });
}

const NAMES = ["Customer", "Item", "Account", "Invoice", "Payment"];
const LEGACY_EVENTS = NAMES.flatMap((name) => ["Create", "Update", "Delete"].map((op) => `${name}.${op}`)).concat(["Invoice.Void", "Invoice.Emailed", "Payment.Void"]);
/** Every event name this fake can send: the CloudEvents types first, then the legacy names a sandbox with `legacyWebhooks` on sends. */
export const EVENTS = LEGACY_EVENTS.map((e) => {
  const [name, op] = e.split(".") as [string, Operation];
  return cloudEventType(name, op);
}).concat(LEGACY_EVENTS);
