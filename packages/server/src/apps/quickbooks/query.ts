/**
 * QuickBooks' query language, the part apps use:
 *
 *   select * | count(*) | field, field from <Entity>
 *     [where field op value [and field op value ...]]
 *     [order by field [asc|desc] [, ...]]        (also written ORDERBY)
 *     [startposition n] [maxresults n]
 *
 * with the operators = < > <= >= like in. Keywords and entity names are case-insensitive, strings are in single quotes
 * (a quote inside one is written \' ), and `%` is the wildcard for `like`. Like QuickBooks, a query for records that can
 * be made inactive (customers, items, accounts) leaves the inactive ones out unless the query says something about Active.
 * `CURRENT_DATE` stands for today (Intuit's own example: `TxnDate <= CURRENT_DATE`), and `Id` takes only = and in.
 *
 * Faults follow Intuit's error table (docs/develop/troubleshooting/error-codes): 4000 for a query that cannot be parsed and
 * 4001 for one that parses but is not valid, each with the table's general Message and the specific reason in Detail.
 */
import { DATA_LINK, QbFault } from "./state.js";

const QUERY_WHY = { text: "The query is not in QuickBooks' query language. It looks like: select * from Customer where DisplayName = 'Dana Whitfield' startposition 1 maxresults 20.", linkLabel: "See saved data", to: DATA_LINK };

type Lit = string | number | boolean;
type Op = "=" | "<" | ">" | "<=" | ">=" | "like" | "in";

interface Cond {
  field: string;
  op: Op;
  value: Lit | Lit[];
}

interface Tok {
  t: "id" | "str" | "num" | "op" | "punct";
  v: string;
  pos: number;
}

export interface ParsedQuery {
  select: { kind: "all" } | { kind: "count" } | { kind: "fields"; fields: string[] };
  entity: string;
  where: Cond[];
  order: Array<{ field: string; dir: "asc" | "desc" }>;
  start: number;
  max: number | null;
}

export const parseError = (tok: Tok | undefined, sql: string) => {
  const shown = tok ? tok.v : "<EOF>";
  const col = (tok?.pos ?? sql.length) + 1;
  return new QbFault(400, "ValidationFault", [
    {
      Message: "The query cannot be parsed, refer to detailed message for reasons",
      Detail: `QueryParserError: Encountered " ${tok?.t === "str" ? "<STRING>" : tok ? "<ID>" : "<EOF>"} "${shown} "" at line 1, column ${col}.\nWas expecting one of:\n    <EOF> \n    "where" ...\n    "orderby" ...\n    "startposition" ...\n    "maxresults" ...`,
      code: "4000",
    },
  ], QUERY_WHY);
};

const validationError = (message: string) => new QbFault(400, "ValidationFault", [{ Message: "The query is invalid", Detail: `QueryValidationError: ${message}`, code: "4001" }], QUERY_WHY);

function tokenize(sql: string): Tok[] {
  const out: Tok[] = [];
  let i = 0;
  while (i < sql.length) {
    const ch = sql[i]!;
    if (/\s/.test(ch)) {
      i++;
      continue;
    }
    if (ch === "'") {
      let j = i + 1;
      let s = "";
      for (;;) {
        if (j >= sql.length) throw parseError({ t: "str", v: sql.slice(i), pos: i }, sql);
        const c = sql[j]!;
        if (c === "\\" && j + 1 < sql.length) {
          s += sql[j + 1];
          j += 2;
        } else if (c === "'" && sql[j + 1] === "'") {
          s += "'";
          j += 2;
        } else if (c === "'") {
          j++;
          break;
        } else {
          s += c;
          j++;
        }
      }
      out.push({ t: "str", v: s, pos: i });
      i = j;
      continue;
    }
    const two = sql.slice(i, i + 2);
    if (two === "<=" || two === ">=") {
      out.push({ t: "op", v: two, pos: i });
      i += 2;
      continue;
    }
    if (ch === "=" || ch === "<" || ch === ">") {
      out.push({ t: "op", v: ch, pos: i });
      i++;
      continue;
    }
    if (ch === "(" || ch === ")" || ch === "," || ch === "*") {
      out.push({ t: "punct", v: ch, pos: i });
      i++;
      continue;
    }
    const num = /^-?\d+(\.\d+)?/.exec(sql.slice(i));
    if (num) {
      out.push({ t: "num", v: num[0], pos: i });
      i += num[0].length;
      continue;
    }
    const id = /^[A-Za-z_][A-Za-z0-9_.]*/.exec(sql.slice(i));
    if (id) {
      out.push({ t: "id", v: id[0], pos: i });
      i += id[0].length;
      continue;
    }
    throw parseError({ t: "id", v: ch, pos: i }, sql);
  }
  return out;
}

/** `today` is what CURRENT_DATE stands for: the date in the company's time zone, as 2024-05-01. */
export function parseQuery(sql: string, today = new Date().toISOString().slice(0, 10)): ParsedQuery {
  const toks = tokenize(sql.trim().replace(/;+\s*$/, ""));
  let p = 0;
  const peek = () => toks[p];
  const isKw = (t: Tok | undefined, kw: string) => !!t && t.t === "id" && t.v.toLowerCase() === kw;
  const eatKw = (kw: string) => {
    if (isKw(peek(), kw)) {
      p++;
      return true;
    }
    return false;
  };
  const expectKw = (kw: string) => {
    if (!eatKw(kw)) throw parseError(peek(), sql);
  };
  const lit = (): Lit => {
    const t = peek();
    if (!t) throw parseError(t, sql);
    p++;
    if (t.t === "str") return t.v;
    if (t.t === "num") return Number(t.v);
    if (t.t === "id" && (t.v.toLowerCase() === "true" || t.v.toLowerCase() === "false")) return t.v.toLowerCase() === "true";
    if (t.t === "id" && t.v.toLowerCase() === "current_date") return today;
    throw parseError(t, sql);
  };

  expectKw("select");
  let select: ParsedQuery["select"];
  if (peek()?.v === "*") {
    p++;
    select = { kind: "all" };
  } else if (isKw(peek(), "count")) {
    p++;
    if (peek()?.v !== "(") throw parseError(peek(), sql);
    p++;
    if (peek()?.v !== "*") throw parseError(peek(), sql);
    p++;
    if (peek()?.v !== ")") throw parseError(peek(), sql);
    p++;
    select = { kind: "count" };
  } else {
    const fields: string[] = [];
    for (;;) {
      const t = peek();
      if (!t || t.t !== "id" || t.v.toLowerCase() === "from") throw parseError(t, sql);
      fields.push(t.v);
      p++;
      if (peek()?.v === ",") {
        p++;
        continue;
      }
      break;
    }
    select = { kind: "fields", fields };
  }
  expectKw("from");
  const ent = peek();
  if (!ent || ent.t !== "id") throw parseError(ent, sql);
  p++;
  const q: ParsedQuery = { select, entity: ent.v, where: [], order: [], start: 1, max: null };

  if (eatKw("where")) {
    for (;;) {
      const f = peek();
      if (!f || f.t !== "id") throw parseError(f, sql);
      p++;
      const o = peek();
      if (!o) throw parseError(o, sql);
      let op: Op;
      if (o.t === "op") {
        op = o.v as Op;
        p++;
        q.where.push({ field: f.v, op, value: lit() });
      } else if (isKw(o, "like")) {
        p++;
        q.where.push({ field: f.v, op: "like", value: lit() });
      } else if (isKw(o, "in")) {
        p++;
        if (peek()?.v !== "(") throw parseError(peek(), sql);
        p++;
        const values: Lit[] = [];
        for (;;) {
          values.push(lit());
          if (peek()?.v === ",") {
            p++;
            continue;
          }
          break;
        }
        if (peek()?.v !== ")") throw parseError(peek(), sql);
        p++;
        q.where.push({ field: f.v, op: "in", value: values });
      } else throw parseError(o, sql);
      if (eatKw("and")) continue;
      break;
    }
  }
  if (isKw(peek(), "orderby") || (isKw(peek(), "order") && isKw(toks[p + 1], "by"))) {
    if (eatKw("order")) expectKw("by");
    else p++;
    for (;;) {
      const f = peek();
      if (!f || f.t !== "id") throw parseError(f, sql);
      p++;
      let dir: "asc" | "desc" = "asc";
      if (eatKw("desc")) dir = "desc";
      else eatKw("asc");
      q.order.push({ field: f.v, dir });
      if (peek()?.v === ",") {
        p++;
        continue;
      }
      break;
    }
  }
  // startposition and maxresults may come in either order
  for (let guard = 0; guard < 2; guard++) {
    if (eatKw("startposition")) {
      const t = peek();
      if (!t || t.t !== "num") throw parseError(t, sql);
      p++;
      q.start = Math.max(1, Math.floor(Number(t.v)));
    } else if (eatKw("maxresults")) {
      const t = peek();
      if (!t || t.t !== "num") throw parseError(t, sql);
      p++;
      q.max = Math.floor(Number(t.v));
    }
  }
  if (peek()) throw parseError(peek(), sql);
  return q;
}

/* ------------------------------------------------------------------ */
/* Running it                                                          */
/* ------------------------------------------------------------------ */

/** Read `a.b.c` off a record, ignoring the case of each name. A reference `{ value, name }` reads as its value. */
function read(rec: any, path: string): unknown {
  let cur: any = rec;
  for (const part of path.split(".")) {
    if (cur == null || typeof cur !== "object") return undefined;
    const key = Object.keys(cur).find((k) => k.toLowerCase() === part.toLowerCase());
    cur = key === undefined ? undefined : cur[key];
  }
  if (cur && typeof cur === "object" && !Array.isArray(cur) && "value" in cur) return cur.value;
  return cur;
}

const DATE_LIKE = /^\d{4}-\d{2}-\d{2}(T|$)/;

function compare(a: unknown, b: Lit): number {
  if (typeof a === "string" && typeof b === "string" && DATE_LIKE.test(a) && DATE_LIKE.test(b)) {
    const x = Date.parse(a);
    const y = Date.parse(b);
    if (!Number.isNaN(x) && !Number.isNaN(y)) return x - y;
  }
  if ((typeof a === "number" || (typeof a === "string" && a.trim() !== "" && !Number.isNaN(Number(a)))) && (typeof b === "number" || (typeof b === "string" && b.trim() !== "" && !Number.isNaN(Number(b))))) return Number(a) - Number(b);
  const x = String(a).toLowerCase();
  const y = String(b).toLowerCase();
  return x < y ? -1 : x > y ? 1 : 0;
}

function matches(rec: any, c: Cond): boolean {
  const v = read(rec, c.field);
  if (v === undefined || v === null) return false;
  switch (c.op) {
    case "=":
      return compare(v, c.value as Lit) === 0;
    case "<":
      return compare(v, c.value as Lit) < 0;
    case ">":
      return compare(v, c.value as Lit) > 0;
    case "<=":
      return compare(v, c.value as Lit) <= 0;
    case ">=":
      return compare(v, c.value as Lit) >= 0;
    case "like": {
      const re = new RegExp(`^${String(c.value).replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/%/g, ".*")}$`, "i");
      return re.test(String(v));
    }
    case "in":
      return (c.value as Lit[]).some((x) => compare(v, x) === 0);
  }
}

function pick(rec: any, fields: string[]): any {
  const out: any = {};
  for (const f of fields) {
    const parts = f.split(".");
    let src: any = rec;
    let dst: any = out;
    for (let i = 0; i < parts.length; i++) {
      if (src == null || typeof src !== "object") break;
      const key = Object.keys(src).find((k) => k.toLowerCase() === parts[i]!.toLowerCase());
      if (key === undefined) break;
      if (i === parts.length - 1) dst[key] = src[key];
      else {
        dst[key] ??= {};
        dst = dst[key];
        src = src[key];
      }
    }
  }
  return out;
}

/**
 * The properties QuickBooks knows on each kind of record. A query that names one it does not know is refused (as QuickBooks
 * refuses it) instead of quietly answering with nothing, so a typo shows up in the first test run.
 */
const KNOWN: Record<string, string[]> = {
  Customer: ["Id", "SyncToken", "MetaData", "DisplayName", "GivenName", "MiddleName", "FamilyName", "Title", "Suffix", "CompanyName", "FullyQualifiedName", "PrintOnCheckName", "Active", "Balance", "BalanceWithJobs", "Job", "ParentRef", "Taxable", "Notes", "PrimaryEmailAddr", "PrimaryPhone", "Mobile", "Fax", "AlternatePhone", "WebAddr", "BillAddr", "ShipAddr", "BillWithParent", "PreferredDeliveryMethod", "ResaleNum", "SalesTermRef", "PaymentMethodRef", "CurrencyRef", "OpenBalanceDate", "IsProject", "TaxExemptionReasonId", "DefaultTaxCodeRef", "CustomerTypeRef", "ContactName"],
  Item: ["Id", "SyncToken", "MetaData", "Name", "Description", "Active", "FullyQualifiedName", "Taxable", "UnitPrice", "Type", "IncomeAccountRef", "ExpenseAccountRef", "AssetAccountRef", "PurchaseDesc", "PurchaseCost", "TrackQtyOnHand", "QtyOnHand", "InvStartDate", "Sku", "SubItem", "ParentRef", "Level", "SalesTaxIncluded", "PurchaseTaxIncluded", "SalesTaxCodeRef", "PurchaseTaxCodeRef"],
  Account: ["Id", "SyncToken", "MetaData", "Name", "SubAccount", "ParentRef", "FullyQualifiedName", "Active", "Classification", "AccountType", "AccountSubType", "AcctNum", "CurrentBalance", "CurrentBalanceWithSubAccounts", "CurrencyRef", "Description", "TaxCodeRef"],
  Invoice: ["Id", "SyncToken", "MetaData", "DocNumber", "TxnDate", "DueDate", "CustomerRef", "TotalAmt", "Balance", "Deposit", "EmailStatus", "PrintStatus", "BillEmail", "BillEmailCc", "BillEmailBcc", "BillAddr", "ShipAddr", "ShipDate", "TrackingNum", "SalesTermRef", "PrivateNote", "CustomerMemo", "Line", "LinkedTxn", "TxnTaxDetail", "ApplyTaxAfterDiscount", "CurrencyRef", "ExchangeRate", "ClassRef", "DepartmentRef", "ShipMethodRef", "AllowIPNPayment", "AllowOnlinePayment", "AllowOnlineCreditCardPayment", "AllowOnlineACHPayment", "AllowOnlinePayPalPayment", "AllowOnlineAffirmPayment", "HomeBalance", "TxnSource", "TaxExemptionRef", "DeliveryInfo", "InvoiceLink"],
  Payment: ["Id", "SyncToken", "MetaData", "TxnDate", "CustomerRef", "TotalAmt", "UnappliedAmt", "PaymentRefNum", "PaymentMethodRef", "DepositToAccountRef", "ProcessPayment", "PrivateNote", "Line", "LinkedTxn", "CurrencyRef", "ExchangeRate", "TxnSource", "TransactionLocationType"],
  Term: ["Id", "SyncToken", "MetaData", "Name", "Active", "Type", "DiscountPercent", "DueDays", "DiscountDays", "DayOfMonthDue", "DueNextMonthDays", "DiscountDayOfMonth"],
};

/**
 * Intuit: "Filtering on the ID field does not support operators >, <, >=, <=, !=, and LIKE. Only = and IN are supported
 * for the ID field." (docs/learn/explore-the-quickbooks-online-api/data-queries). Paging by `Id > '123'` is the usual way
 * to trip over it, so it is refused here too rather than quietly answered.
 */
function checkIdFilters(where: Cond[]) {
  for (const c of where) {
    if (c.field.toLowerCase() === "id" && c.op !== "=" && c.op !== "in") throw validationError(`Operator ${c.op.toUpperCase()} is not supported for property Id. Only = and IN are supported.`);
  }
}

function checkFields(entity: string, fields: string[]) {
  const known = KNOWN[entity];
  if (!known) return;
  for (const f of fields) {
    const top = f.split(".")[0]!.toLowerCase();
    if (!known.some((k) => k.toLowerCase() === top)) throw validationError(`property ${f} not found for Entity ${entity}`);
  }
}

const HAS_ACTIVE = new Set(["Customer", "Item", "Account", "Vendor", "Employee"]);
export const MAX_RESULTS = 1000;
export const DEFAULT_RESULTS = 100;

export interface QueryEnv {
  /** Names QuickBooks has that this fake keeps no records of: they answer with nothing, not with an error. */
  emptyEntities: string[];
  /** The rows for an entity this fake keeps, or undefined for one it does not know at all. */
  rows(entity: string): any[] | undefined;
  /** The canonical spelling of an entity name ("customer" -> "Customer"), or undefined. */
  canonical(name: string): string | undefined;
  /** Today in the company's time zone (2024-05-01), for CURRENT_DATE. */
  today?: string;
}

export function runQuery(sql: string, env: QueryEnv): { QueryResponse: Record<string, unknown> } {
  const q = parseQuery(sql, env.today);
  const entity = env.canonical(q.entity);
  if (!entity) throw validationError(`Entity ${q.entity} is not supported by this query endpoint.`);
  checkIdFilters(q.where);
  checkFields(entity, [...q.where.map((c) => c.field), ...q.order.map((o) => o.field), ...(q.select.kind === "fields" ? q.select.fields : [])]);
  const all = env.rows(entity) ?? [];
  let rows = all.filter((r) => q.where.every((c) => matches(r, c)));
  if (HAS_ACTIVE.has(entity) && !q.where.some((c) => c.field.toLowerCase() === "active")) rows = rows.filter((r) => r.Active !== false);

  if (q.select.kind === "count") return { QueryResponse: { totalCount: rows.length } };

  const orders = q.order.length ? q.order : [{ field: "Id", dir: "asc" as const }];
  rows = [...rows].sort((a, b) => {
    for (const o of orders) {
      const av = read(a, o.field);
      const bv = read(b, o.field);
      if (av === bv) continue;
      if (av === undefined || av === null) return 1;
      if (bv === undefined || bv === null) return -1;
      const d = compare(av, bv as Lit);
      if (d !== 0) return o.dir === "asc" ? d : -d;
    }
    return 0;
  });
  const total = rows.length;
  const max = Math.min(q.max ?? DEFAULT_RESULTS, MAX_RESULTS);
  let page = rows.slice(q.start - 1, q.start - 1 + max);
  if (q.select.kind === "fields") page = page.map((r) => pick(r, (q.select as { fields: string[] }).fields));
  if (!page.length) return { QueryResponse: {} };
  return { QueryResponse: { [entity]: page, startPosition: q.start, maxResults: page.length, totalCount: total } };
}
