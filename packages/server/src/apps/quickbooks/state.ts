/**
 * QuickBooks Online: what a sandbox holds, the faults it answers with, and the small helpers every route shares.
 *
 * One fake company per sandbox. Its company id (the "realm") is worked out from the sandbox's PUBLIC key the same way
 * the dashboard's Connect panel does it, so the two always agree and the secret key never shows up anywhere.
 */
import crypto from "node:crypto";
import { json, type Lk } from "../../define-app.js";
import { deriveHex, randomHex } from "../../ids.js";

export type Entity = "Customer" | "Item" | "Account" | "Invoice" | "Payment";
export const ENTITIES: Entity[] = ["Customer", "Item", "Account", "Invoice", "Payment"];

export interface CodeRec {
  redirectUri: string;
  scope: string;
  issuedAt: number;
  used?: boolean;
}
export interface AccessRec {
  issuedAt: number;
  expiresAt: number;
  refresh: string | null;
}
export interface RefreshRec {
  issuedAt: number;
  expiresAt: number;
  /** When the five-year limit on this sign-in runs out (it does not move when the token is refreshed). Older records have none. */
  hardExpiresAt?: number;
  /** Intuit rotates refresh tokens; the old one keeps working for a day after the new one is issued. */
  supersededAt?: number;
  revoked?: boolean;
}

export interface QbState {
  /** Next id for each kind of record. Invoices and payments share one sequence, as QuickBooks' transactions do. */
  seq: { name: number; item: number; account: number; txn: number };
  /** The next invoice number QuickBooks hands out. */
  nextDoc: number;
  data: Record<Entity, any[]>;
  oauth: { codes: Record<string, CodeRec>; access: Record<string, AccessRec>; refresh: Record<string, RefreshRec> };
  /** Answers to calls that carried a `requestid`, so a retried create does not make a second record. */
  replay: Record<string, { status: number; body: unknown }>;
  replayOrder: string[];
}

/** The company id, in the shape Connect shows: 16 digits, made from the public key. */
export const quickbooksRealm = (publicKey: string) => String(parseInt(deriveHex(publicKey, 8), 16)).padEnd(16, "0").slice(0, 16);
export const realmOf = (lk: Lk<any>) => quickbooksRealm(lk.sandbox.publicKey);

/* ------------------------------------------------------------------ */
/* Time and money                                                      */
/* ------------------------------------------------------------------ */

const PT = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Los_Angeles", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23", timeZoneName: "longOffset" });

/** QuickBooks stamps records in US Pacific time: `2024-05-01T10:15:30-07:00` (with milliseconds for the `time` field). */
export function ptIso(ms: number, withMs = false): string {
  const p: Record<string, string> = {};
  for (const part of PT.formatToParts(ms)) p[part.type] = part.value;
  const off = (p.timeZoneName ?? "GMT").replace("GMT", "") || "+00:00";
  return `${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}:${p.second}${withMs ? `.${String(Math.floor(ms) % 1000).padStart(3, "0")}` : ""}${off}`;
}
export const ptDate = (ms: number) => ptIso(ms).slice(0, 10);

export function addDays(date: string, days: number): string {
  const d = new Date(`${date}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

export const round2 = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100;
export const money = (n: number) => `${n < 0 ? "-" : ""}$${Math.abs(n).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

export const USD = { value: "USD", name: "United States Dollar" };

/** Payment terms the fake company offers (what `SalesTermRef` points at). */
export const TERMS = [
  { Name: "Due on receipt", DueDays: 0, Id: "1" },
  { Name: "Net 15", DueDays: 15, Id: "2" },
  { Name: "Net 30", DueDays: 30, Id: "3" },
  { Name: "Net 60", DueDays: 60, Id: "4" },
];
export const DEFAULT_TERM = "3";

/* ------------------------------------------------------------------ */
/* Faults                                                              */
/* ------------------------------------------------------------------ */

export interface FaultError {
  Message: string;
  Detail: string;
  code: string;
}

/** A refusal in QuickBooks' own shape. Thrown by the record code, answered by the route. */
export class QbFault extends Error {
  constructor(
    public status: number,
    public type: "ValidationFault" | "SystemFault" | "AUTHENTICATION" | "AUTHORIZATION",
    public errors: FaultError[],
    /** Plain-English reason for Activity, with the setting or page that explains it. */
    public why?: { text: string; linkLabel: string; to: string },
  ) {
    super(errors[0]?.Message ?? "Fault");
  }
}

export const DATA_LINK = "/services/quickbooks?tab=data";
export const CONNECT_LINK = "/services/quickbooks";

export const validation = (code: string, Message: string, Detail: string, why?: QbFault["why"], status = 400) => new QbFault(status, "ValidationFault", [{ Message, Detail, code }], why);

export const required = (param: string) =>
  validation("2020", "Required param missing, need to supply the required value for the API", `Required parameter ${param} is missing in the request`, { text: `The request left out ${param}, which QuickBooks needs.`, linkLabel: "See saved data", to: DATA_LINK });

export const notFound = (id: string, what: string) =>
  validation("610", "Object Not Found", `Object Not Found : Object doesn't exist: {Id=${id}}`, { text: `${what} ${id} was never made in this sandbox (or was deleted).`, linkLabel: "See saved data", to: DATA_LINK });

export const inactiveRef = (what: string) =>
  validation("610", "Object Not Found", "Object Not Found : Something you're trying to use has been made inactive. Check the fields with accounts, customers, items, vendors or employees.", { text: `${what} is inactive, so QuickBooks will not use it on a new record.`, linkLabel: "See saved data", to: DATA_LINK });

export const badRef = (kind: string, id: string) =>
  validation("2500", "Invalid Reference Id", `Invalid Reference Id : ${kind} element id ${id} is not found`, { text: `${kind} ${id} is not in this sandbox.`, linkLabel: "See saved data", to: DATA_LINK });

export const stale = (what: string, sent: string, current: string) =>
  validation("5010", "Stale Object Error", "Stale Object Error : You and another user were working on this at the same time. The other user finished before you did, so your work was not saved.", {
    text: `Your app sent SyncToken ${sent} for ${what}, but it is already at ${current}. Another change was saved after your app read it.`,
    linkLabel: "See saved data",
    to: DATA_LINK,
  });

export const businessRule = (Detail: string, why?: string) => validation("6000", "Business Validation Error", Detail, why ? { text: why, linkLabel: "See saved data", to: DATA_LINK } : undefined);

export const duplicateName = (id: string, what: string) =>
  validation("6240", "Duplicate Name Exists Error", `The name supplied already exists. : Id=${id}`, { text: `Another ${what} in this sandbox already uses that name (id ${id}). QuickBooks names must be unique.`, linkLabel: "See saved data", to: DATA_LINK });

export const invalidProperty = (name: string, value: string) =>
  validation("2010", "Request has invalid or unsupported property", `Property Name:${name} Property Value:${value}`, { text: `QuickBooks does not accept ${value} for ${name}.`, linkLabel: "See saved data", to: DATA_LINK });

/** Every answer carries intuit_tid, the id support asks for. */
export const tid = () => `1-${randomHex(8)}-${randomHex(24)}`;

const JSON_TYPE = "application/json;charset=UTF-8";

export const qbJson = (body: unknown, status = 200, headers: Record<string, string> = {}) => json(body, status, { "content-type": JSON_TYPE, intuit_tid: tid(), ...headers });

export function faultBody(f: QbFault, now = Date.now()) {
  return { Fault: { Error: f.errors, type: f.type }, time: ptIso(now, true) };
}
export const faultResponse = (f: QbFault, now = Date.now()) => qbJson(faultBody(f, now), f.status);

/**
 * A refused token. This is the Java-object shape QuickBooks answers with for a bad or expired access token: lower-case
 * `fault`, a `message=AuthenticationFailed; errorCode=003200; statusCode=401` line, and the time as epoch milliseconds.
 */
export function authFailure(detail: string, now = Date.now()): Response {
  return qbJson(
    {
      warnings: null,
      intuitObject: null,
      fault: { error: [{ message: "message=AuthenticationFailed; errorCode=003200; statusCode=401", detail, code: "3200", element: null }], type: "AUTHENTICATION" },
      report: null,
      queryResponse: null,
      batchItemResponse: [],
      attachableResponse: [],
      syncErrorResponse: null,
      requestId: null,
      time: now,
      status: null,
      cdcresponse: [],
    },
    401,
    { "www-authenticate": 'Bearer realm="Intuit", error="invalid_token"' },
  );
}

/** The refusal for a company id that is not this sandbox's company. */
export const wrongRealm = (given: string, mine: string) =>
  new QbFault(
    403,
    "SystemFault",
    [{ Message: "message=ApplicationAuthorizationFailed; errorCode=003100; statusCode=403", Detail: `AuthorizationFailure: Not authorized to access company ${given}`, code: "3100" }],
    { text: `The URL names company ${given}, but this sandbox's company is ${mine}.`, linkLabel: "See Connect", to: CONNECT_LINK },
  );

/* ------------------------------------------------------------------ */
/* Records                                                             */
/* ------------------------------------------------------------------ */

export type SeqKey = keyof QbState["seq"];
const seqKey = (e: Entity): SeqKey => (e === "Customer" ? "name" : e === "Item" ? "item" : e === "Account" ? "account" : "txn");

export function nextId(state: QbState, entity: Entity): string {
  return String(state.seq[seqKey(entity)]++);
}

export const meta = (ms: number) => ({ CreateTime: ptIso(ms), LastUpdatedTime: ptIso(ms) });

export function touch(rec: any, ms: number) {
  rec.SyncToken = String(Number(rec.SyncToken ?? "0") + 1);
  rec.MetaData = { ...(rec.MetaData ?? {}), LastUpdatedTime: ptIso(ms) };
}

export function find(state: QbState, entity: Entity, id: unknown): any | undefined {
  const s = String(id ?? "");
  return state.data[entity].find((r) => r.Id === s);
}

/** `{ value, name }` reference to a record, the way QuickBooks writes it. */
export function ref(rec: any, nameField: string): { value: string; name: string } {
  return { value: rec.Id, name: rec[nameField] };
}

const ACCOUNT_CLASS: Record<string, string> = {
  Bank: "Asset",
  "Other Current Asset": "Asset",
  "Fixed Asset": "Asset",
  "Other Asset": "Asset",
  "Accounts Receivable": "Asset",
  "Accounts Payable": "Liability",
  "Credit Card": "Liability",
  "Long Term Liability": "Liability",
  "Other Current Liability": "Liability",
  Equity: "Equity",
  Income: "Revenue",
  "Other Income": "Revenue",
  Expense: "Expense",
  "Other Expense": "Expense",
  "Cost of Goods Sold": "Expense",
};
export const ACCOUNT_TYPES = Object.keys(ACCOUNT_CLASS);
export const classificationOf = (type: string) => ACCOUNT_CLASS[type];

/** AccountSubType -> AccountType, for the sub types an app is most likely to send on its own. */
export const SUBTYPE_TYPE: Record<string, string> = {
  Checking: "Bank",
  Savings: "Bank",
  CashOnHand: "Bank",
  AccountsReceivable: "Accounts Receivable",
  AccountsPayable: "Accounts Payable",
  UndepositedFunds: "Other Current Asset",
  ServiceFeeIncome: "Income",
  SalesOfProductIncome: "Income",
  OtherPrimaryIncome: "Income",
  Auto: "Expense",
  Insurance: "Expense",
  Utilities: "Expense",
  SuppliesMaterials: "Expense",
  SuppliesMaterialsCogs: "Cost of Goods Sold",
  OpeningBalanceEquity: "Equity",
  OwnersEquity: "Equity",
  CreditCard: "Credit Card",
};

export function makeAccount(state: QbState, a: { Name: string; AccountType: string; AccountSubType?: string; AcctNum?: string }, ms: number): any {
  const rec: any = {
    Name: a.Name,
    SubAccount: false,
    FullyQualifiedName: a.Name,
    Active: true,
    Classification: classificationOf(a.AccountType),
    AccountType: a.AccountType,
    ...(a.AccountSubType ? { AccountSubType: a.AccountSubType } : {}),
    ...(a.AcctNum ? { AcctNum: a.AcctNum } : {}),
    CurrentBalance: 0,
    CurrentBalanceWithSubAccounts: 0,
    CurrencyRef: { ...USD },
    domain: "QBO",
    sparse: false,
    Id: nextId(state, "Account"),
    SyncToken: "0",
    MetaData: meta(ms),
  };
  state.data.Account.push(rec);
  return rec;
}

/** Every new sandbox starts with the chart of accounts a new QuickBooks company has, so items and payments have somewhere to point. */
export function qbState(): QbState {
  const state: QbState = {
    seq: { name: 1, item: 1, account: 1, txn: 100 },
    nextDoc: 1001,
    data: { Customer: [], Item: [], Account: [], Invoice: [], Payment: [] },
    oauth: { codes: {}, access: {}, refresh: {} },
    replay: {},
    replayOrder: [],
  };
  const created = Date.parse("2019-03-14T16:12:44Z");
  for (const a of [
    { Name: "Services", AccountType: "Income", AccountSubType: "ServiceFeeIncome" },
    { Name: "Sales of Product Income", AccountType: "Income", AccountSubType: "SalesOfProductIncome" },
    { Name: "Accounts Receivable (A/R)", AccountType: "Accounts Receivable", AccountSubType: "AccountsReceivable" },
    { Name: "Undeposited Funds", AccountType: "Other Current Asset", AccountSubType: "UndepositedFunds" },
    { Name: "Checking", AccountType: "Bank", AccountSubType: "Checking" },
    { Name: "Savings", AccountType: "Bank", AccountSubType: "Savings" },
    { Name: "Accounts Payable (A/P)", AccountType: "Accounts Payable", AccountSubType: "AccountsPayable" },
    { Name: "Cost of Goods Sold", AccountType: "Cost of Goods Sold", AccountSubType: "SuppliesMaterialsCogs" },
    { Name: "Fuel", AccountType: "Expense", AccountSubType: "Auto" },
    { Name: "Insurance", AccountType: "Expense", AccountSubType: "Insurance" },
    { Name: "Supplies", AccountType: "Expense", AccountSubType: "SuppliesMaterials" },
    { Name: "Opening Balance Equity", AccountType: "Equity", AccountSubType: "OpeningBalanceEquity" },
  ]) {
    makeAccount(state, a, created);
  }
  return state;
}

/* ------------------------------------------------------------------ */
/* Looking at what is in the books                                     */
/* ------------------------------------------------------------------ */

export const isVoided = (rec: any) => rec?.PrivateNote === "Voided";

/** How much of an invoice is covered by payments. */
export function appliedTo(state: QbState, invoiceId: string): number {
  let sum = 0;
  for (const p of state.data.Payment) {
    for (const line of p.Line ?? []) {
      for (const t of line.LinkedTxn ?? []) if (t.TxnType === "Invoice" && t.TxnId === invoiceId) sum += Number(line.Amount) || 0;
    }
  }
  return round2(sum);
}

/**
 * Brings every figure that depends on other records back in line: each invoice's Balance and links to its payments, each
 * payment's unapplied amount, each customer's Balance, and the A/R account. Called after any change to the books.
 */
export function recompute(state: QbState) {
  const owed = new Map<string, number>();
  for (const inv of state.data.Invoice) {
    const applied = appliedTo(state, inv.Id);
    inv.Balance = isVoided(inv) ? 0 : round2(Number(inv.TotalAmt) - applied);
    inv.LinkedTxn = state.data.Payment.filter((p) => (p.Line ?? []).some((l: any) => Number(l.Amount) > 0 && (l.LinkedTxn ?? []).some((t: any) => t.TxnType === "Invoice" && t.TxnId === inv.Id))).map((p) => ({ TxnId: p.Id, TxnType: "Payment" }));
    owed.set(inv.CustomerRef?.value, round2((owed.get(inv.CustomerRef?.value) ?? 0) + inv.Balance));
  }
  for (const p of state.data.Payment) {
    const applied = round2((p.Line ?? []).reduce((s: number, l: any) => s + (Number(l.Amount) || 0), 0));
    p.UnappliedAmt = round2(Number(p.TotalAmt) - applied);
  }
  for (const c of state.data.Customer) {
    c.Balance = owed.get(c.Id) ?? 0;
    c.BalanceWithJobs = c.Balance;
  }
  const ar = state.data.Account.find((a) => a.AccountType === "Accounts Receivable");
  if (ar) {
    const total = round2([...owed.values()].reduce((s, n) => s + n, 0));
    ar.CurrentBalance = total;
    ar.CurrentBalanceWithSubAccounts = total;
  }
}

/** "#1043", the way an invoice is named in sentences. */
export const invoiceName = (inv: any) => (inv?.DocNumber ? `#${inv.DocNumber}` : `(id ${inv?.Id})`);

const MASK = "\u2022\u2022\u2022\u2022";

/** Hides this sandbox's own keys in a piece of text (a search word, a name, an error detail) that is about to be shown. */
export function hideKeys(lk: Lk<any>, text: string): string {
  return [lk.sandbox.secretKey, lk.sandbox.publicKey].filter((k) => k && k.length >= 6).reduce((out, k) => out.split(k).join(MASK), text);
}

/**
 * Activity sentences repeat what a request carried (a query's search word, a customer's name, a requestid). If that was
 * one of the sandbox's own keys it is hidden there too: from here on every `lk.note` of this request is scrubbed.
 */
export function hideKeysInNotes(lk: Lk<any>) {
  const note = lk.note.bind(lk);
  const hide = (t: string | undefined) => (t === undefined ? undefined : hideKeys(lk, t));
  lk.note = (n) => note({ ...n, sentence: hide(n.sentence), title: hide(n.title), idempotencyKey: hide(n.idempotencyKey), why: n.why && { ...n.why, text: hideKeys(lk, n.why.text) } });
}

/** Constant-time comparison. */
export function same(a: string, b: string): boolean {
  const x = Buffer.from(a, "utf8");
  const y = Buffer.from(b, "utf8");
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

export const REPLAY_KEEP = 100;
