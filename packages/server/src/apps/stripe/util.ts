/**
 * Small pieces every Stripe route uses: ids in Stripe's shapes, Stripe's error object, request parameters (form or
 * JSON, with Stripe's brackets), lists with cursor pagination, expand[], and money for the sentences.
 */
import crypto from "node:crypto";
import type { Context } from "hono";
import { json, parseForm, readBody, type FakeContext, type Lk } from "../../define-app.js";
import { randomBase62 } from "../../ids.js";
import type { Rec, StripeState } from "./state.js";

/** What a Stripe account created today answers with. It is the version stripe-node v23 sends. */
export const API_VERSION = "2026-11-18.endive";
/** The version that dropped invoice.payment_intent, invoice.paid and friends. Older versions get them back. */
export const BASIL = "2025-03-31";

/* ------------------------------------------------------------------ */
/* Ids                                                                 */
/* ------------------------------------------------------------------ */

const SHORT = new Set(["cus", "prod", "req", "si", "acct"]);
/** Stripe's ids: `cus_` and `prod_` take 14 characters, most others take a leading digit and 23 more (`pi_3Nf...`). */
export function newId(prefix: string): string {
  if (SHORT.has(prefix)) return `${prefix}_${randomBase62(14)}`;
  const lead = prefix === "pi" || prefix === "ch" || prefix === "re" || prefix === "txn" || prefix === "py" ? "3" : "1";
  return `${prefix}_${lead}${randomBase62(23)}`;
}
export const clientSecret = (id: string) => `${id}_secret_${randomBase62(24)}`;
export const signingSecret = () => `whsec_${randomBase62(32)}`;
const hash = (s: string) => crypto.createHash("sha256").update(s).digest();
/** The same card number always gives the same fingerprint. */
export function fingerprint(seed: string): string {
  const b = hash(seed);
  let out = "";
  const A = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
  for (let i = 0; i < 16; i++) out += A[b[i]! % A.length];
  return out;
}

export const secs = (ms: number) => Math.floor(ms / 1000);

/* ------------------------------------------------------------------ */
/* Errors                                                              */
/* ------------------------------------------------------------------ */

export type ErrorType = "invalid_request_error" | "card_error" | "api_error" | "idempotency_error" | "authentication_error";

export class StripeError extends Error {
  constructor(
    public status: number,
    public body: { type: ErrorType; message: string; code?: string; param?: string; decline_code?: string; [k: string]: unknown },
  ) {
    super(body.message);
  }
}

export interface FailOpts {
  code?: string;
  param?: string;
  decline_code?: string;
  extra?: Record<string, unknown>;
}

/** Throw Stripe's error object. */
export function fail(status: number, type: ErrorType, message: string, o: FailOpts = {}): never {
  throw new StripeError(status, { type, message, ...(o.code ? { code: o.code } : {}), ...(o.param ? { param: o.param } : {}), ...(o.decline_code ? { decline_code: o.decline_code } : {}), ...(o.extra ?? {}) });
}
export const bad = (message: string, param?: string, code?: string): never => fail(400, "invalid_request_error", message, { param, code });
export const missing = (param: string): never => fail(400, "invalid_request_error", `Missing required param: ${param}.`, { param, code: "parameter_missing" });
export const noSuch = (what: string, id: string, param?: string): never =>
  fail(param ? 400 : 404, "invalid_request_error", `No such ${what}: '${id}'`, { code: "resource_missing", param });

/** The JSON Stripe answers an error with. `doc_url` follows the code, as it does on stripe.com. */
export function errorBody(e: StripeError): { error: Record<string, unknown> } {
  const b = { ...e.body } as Record<string, unknown>;
  const code = typeof b.code === "string" ? b.code : null;
  const ordered: Record<string, unknown> = {};
  if (b.charge !== undefined) ordered.charge = b.charge;
  if (code) ordered.code = code;
  if (b.decline_code !== undefined) ordered.decline_code = b.decline_code;
  if (code) ordered.doc_url = `https://stripe.com/docs/error-codes/${code.replace(/_/g, "-")}`;
  ordered.message = b.message;
  if (b.param !== undefined) ordered.param = b.param;
  for (const [k, v] of Object.entries(b)) if (!(k in ordered) && k !== "type") ordered[k] = v;
  ordered.type = b.type;
  return { error: ordered };
}

/* ------------------------------------------------------------------ */
/* Request parameters                                                  */
/* ------------------------------------------------------------------ */

const parsed = new WeakMap<object, Record<string, any>>();

/** Everything the request carried: the query string, and the body (form or JSON). The body wins. Read once, kept. */
export async function params(c: Context): Promise<Rec> {
  const raw = c.req.raw;
  const hit = parsed.get(raw);
  if (hit) return hit;
  const url = new URL(c.req.url);
  const query = url.search ? parseForm(url.search.slice(1)) : {};
  const body = ["GET", "HEAD", "DELETE"].includes(c.req.method) ? {} : await readBody(c);
  const merged = { ...query, ...body };
  parsed.set(raw, merged);
  return merged;
}

export const isObj = (v: unknown): v is Rec => !!v && typeof v === "object" && !Array.isArray(v);

/** A string parameter. Empty string means "unset it" to Stripe, so it comes back as null. */
export function str(v: unknown, param: string, o: { nullable?: boolean } = {}): string | null | undefined {
  if (v === undefined) return undefined;
  if (v === null || v === "") return o.nullable === false ? undefined : null;
  if (typeof v === "string") return v;
  if (typeof v === "number" || typeof v === "boolean") return String(v);
  return bad(`Invalid string: ${JSON.stringify(v)}`, param);
}

export function int(v: unknown, param: string): number | undefined {
  if (v === undefined || v === null || v === "") return undefined;
  const n = typeof v === "number" ? v : typeof v === "string" && /^-?\d+$/.test(v.trim()) ? Number(v) : NaN;
  if (!Number.isInteger(n)) return bad(`Invalid integer: ${typeof v === "string" ? v : JSON.stringify(v)}`, param, "parameter_invalid_integer");
  return n;
}

export const bool = (v: unknown): boolean | undefined => (v === undefined || v === "" ? undefined : v === true || v === "true" || v === "1");

/** An array parameter, from `a[]=x&a[]=y`, `a[0]=x`, or JSON. */
export function arr(v: unknown): any[] {
  if (v === undefined || v === null || v === "") return [];
  if (Array.isArray(v)) return v.filter((x) => x !== undefined && x !== null);
  if (isObj(v)) return Object.keys(v).sort((a, b) => Number(a) - Number(b)).map((k) => v[k]);
  return [v];
}

export function need<T>(v: T | undefined | null, param: string): T {
  if (v === undefined || v === null || (v as unknown) === "") return missing(param);
  return v;
}

/** Metadata: up to 50 keys, 40-character keys, 500-character values; an empty value deletes the key, "" clears all. */
export function meta(v: unknown, current: Record<string, string> = {}, param = "metadata"): Record<string, string> | undefined {
  if (v === undefined) return undefined;
  if (v === "" || v === null) return {};
  if (!isObj(v)) return bad(`Invalid object: ${param}`, param, "parameter_invalid_empty");
  const out = { ...current };
  for (const [k, val] of Object.entries(v)) {
    if (k.length > 40) bad(`Metadata key "${k.slice(0, 20)}..." is too long. Keys can be up to 40 characters long.`, `${param}[${k}]`);
    if (val === "" || val === null) delete out[k];
    else {
      const s = String(val);
      if (s.length > 500) bad(`Metadata values can have up to 500 characters, but you passed in a value with ${s.length} characters. Try storing the value in a different manner.`, `${param}[${k}]`);
      out[k] = s;
    }
  }
  if (Object.keys(out).length > 50) bad("You have passed in more than 50 metadata keys. You can have up to 50 keys per object.", param);
  return out;
}

const CURRENCIES: Set<string> = (() => {
  try {
    return new Set((Intl as any).supportedValuesOf("currency").map((c: string) => c.toLowerCase()));
  } catch {
    return new Set(["usd", "eur", "gbp", "cad", "aud", "jpy"]);
  }
})();

export function currency(v: unknown, param = "currency"): string | undefined {
  const s = str(v, param);
  if (s === undefined || s === null) return undefined;
  const c = s.toLowerCase();
  if (!CURRENCIES.has(c)) return bad(`Invalid currency: ${c}. Stripe currently supports these currencies: ${[...CURRENCIES].slice(0, 12).join(", ")}, ...`, param);
  return c;
}

/* ------------------------------------------------------------------ */
/* Money for sentences                                                 */
/* ------------------------------------------------------------------ */

const ZERO_DECIMAL = new Set(["bif", "clp", "djf", "gnf", "jpy", "kmf", "krw", "mga", "pyg", "rwf", "ugx", "vnd", "vuv", "xaf", "xof", "xpf"]);
const THREE_DECIMAL = new Set(["bhd", "jod", "kwd", "omr", "tnd"]);

/** 124000, "usd" -> "$1,240.00" */
export function money(amount: number, cur = "usd"): string {
  const c = cur.toLowerCase();
  const v = ZERO_DECIMAL.has(c) ? amount : THREE_DECIMAL.has(c) ? amount / 1000 : amount / 100;
  try {
    return new Intl.NumberFormat("en-US", { style: "currency", currency: c.toUpperCase() }).format(v);
  } catch {
    return `${v.toFixed(2)} ${c.toUpperCase()}`;
  }
}

/** The smallest charge Stripe takes, in the smallest unit of the currency (USD: 50 cents). */
export const MIN_CHARGE: Record<string, number> = { usd: 50, eur: 50, gbp: 30, cad: 50, aud: 50, jpy: 50, chf: 50, sgd: 50, hkd: 400, mxn: 1000, nok: 300, sek: 300, dkk: 250, inr: 50 };

/* ------------------------------------------------------------------ */
/* What a request knew (version, idempotency key), for the events it caused */
/* ------------------------------------------------------------------ */

export interface ReqInfo {
  version: string;
  idempotencyKey: string | null;
  requestId: string;
}
const reqInfos = new WeakMap<object, ReqInfo>();
export const setReqInfo = (lk: Lk<any>, info: ReqInfo) => void reqInfos.set(lk, info);
export const reqInfo = (lk: Lk<any>): ReqInfo => reqInfos.get(lk) ?? { version: API_VERSION, idempotencyKey: null, requestId: lk.requestId ?? "" };

/** Do something as if the request had named another API version (an event is shaped by the account's or its endpoint's version, not the request's). */
export function atVersion<T>(lk: Lk<any>, version: string, fn: () => T): T {
  const had = reqInfos.get(lk);
  reqInfos.set(lk, { ...reqInfo(lk), version });
  try {
    return fn();
  } finally {
    if (had) reqInfos.set(lk, had);
    else reqInfos.delete(lk);
  }
}

/** Versions are dates (2024-06-20) with an optional name (2025-03-31.basil); they sort as text. */
export const versionBefore = (lk: Lk<any>, date: string) => reqInfo(lk).version.slice(0, 10) < date;

/* ------------------------------------------------------------------ */
/* Records                                                             */
/* ------------------------------------------------------------------ */

export const byId = <T extends Rec>(list: T[], id: unknown): T | undefined => (typeof id === "string" ? list.find((r) => r.id === id) : undefined);

/** Newest first, as Stripe lists: by `created`, then by the order they were made. */
export const when = (r: Rec): number => r.created ?? r.date ?? 0;
export const newestFirst = <T extends Rec>(list: T[]): T[] => [...list].sort((a, b) => when(b) - when(a) || (b._seq ?? 0) - (a._seq ?? 0));

export function stamp(st: StripeState, rec: Rec): Rec {
  rec._seq = ++st.seq;
  return rec;
}

/** A copy without Lookalyke's own bookkeeping (fields starting with `_`). */
export function clean<T>(v: T): T {
  if (Array.isArray(v)) return v.map(clean) as any;
  if (isObj(v)) {
    const o: Rec = {};
    for (const [k, val] of Object.entries(v)) if (!k.startsWith("_")) o[k] = clean(val);
    return o as any;
  }
  return v;
}

/* ------------------------------------------------------------------ */
/* Lists                                                               */
/* ------------------------------------------------------------------ */

export interface ListOpts {
  /** Pre-filtered; the rest of the cursor, limit and created handling happens here. */
  url: string;
  resource: string;
}

function createdFilter(created: unknown): (n: number) => boolean {
  if (created === undefined) return () => true;
  if (isObj(created)) {
    const gt = int(created.gt, "created[gt]");
    const gte = int(created.gte, "created[gte]");
    const lt = int(created.lt, "created[lt]");
    const lte = int(created.lte, "created[lte]");
    return (n) => (gt === undefined || n > gt) && (gte === undefined || n >= gte) && (lt === undefined || n < lt) && (lte === undefined || n <= lte);
  }
  const exact = int(created, "created");
  return (n) => exact === undefined || n === exact;
}

/** Stripe's list: `{ object: "list", url, has_more, data }`, newest first, `limit` 1..100 (default 10), `starting_after`, `ending_before`. */
export function listOf(items: Rec[], p: Rec, o: ListOpts, render: (r: Rec) => Rec = (r) => r): Rec {
  const limitRaw = int(p.limit, "limit");
  const limit = limitRaw ?? 10;
  if (limit < 1 || limit > 100) bad(`Invalid limit: must be between 1 and 100 (you passed ${limit}).`, "limit", "parameter_invalid_integer");
  const inRange = createdFilter(p.created);
  let rows = newestFirst(items).filter((r) => inRange(when(r)));
  const after = str(p.starting_after, "starting_after");
  const before = str(p.ending_before, "ending_before");
  // "These parameters are mutually exclusive. You can use either the starting_after or ending_before parameter, but not
  // both simultaneously." (docs.stripe.com/api/pagination)
  if (after && before) bad("You cannot use both starting_after and ending_before: these parameters are mutually exclusive.", "ending_before");
  if (after) {
    const i = rows.findIndex((r) => r.id === after);
    if (i < 0) bad(`Invalid starting_after: ${after}. No such ${o.resource}.`, "starting_after", "resource_missing");
    rows = rows.slice(i + 1);
  }
  let hasMore: boolean;
  if (before && !after) {
    const i = rows.findIndex((r) => r.id === before);
    if (i < 0) bad(`Invalid ending_before: ${before}. No such ${o.resource}.`, "ending_before", "resource_missing");
    const head = rows.slice(0, i);
    hasMore = head.length > limit;
    rows = head.slice(Math.max(0, head.length - limit));
  } else {
    hasMore = rows.length > limit;
    rows = rows.slice(0, limit);
  }
  return { object: "list", url: o.url, has_more: hasMore, data: rows.map(render) };
}

/* ------------------------------------------------------------------ */
/* Expand                                                              */
/* ------------------------------------------------------------------ */

/**
 * The `expand[]` paths of a request. Stripe expands "up to a maximum depth of four levels - for example, the deepest
 * expansion allowed when listing charges is `data.payment_intent.customer.default_source`" (docs.stripe.com/api/expanding_objects),
 * so `data` counts as a level, and a longer path is refused.
 */
export function expandOf(p: Rec): string[] {
  const paths = arr(p.expand).filter((x) => typeof x === "string") as string[];
  for (const path of paths) if (path.split(".").length > 4) bad("You cannot expand more than 4 levels of a property", "expand");
  return paths;
}

/**
 * Replace the ids named by `expand[]` with the objects themselves. A path is dotted (`latest_charge.balance_transaction`,
 * `data.customer` on a list, `lines.data.price`); wherever it lands on an id, `resolve` finds the object.
 */
export function expand(obj: Rec, paths: string[], resolve: (id: string) => Rec | undefined): Rec {
  if (!paths.length) return obj;
  const root = obj.object === "list" || obj.object === "search_result" ? obj : obj;
  for (const raw of paths) {
    const path = raw.split(".");
    if ((root.object === "list" || root.object === "search_result") && path[0] === "data") walk(root, path, resolve);
    else if (root.object === "list" || root.object === "search_result") for (const r of root.data ?? []) walk(r, path, resolve);
    else walk(root, path, resolve);
  }
  return root;
}

function walk(node: any, path: string[], resolve: (id: string) => Rec | undefined): void {
  if (node === null || node === undefined) return;
  if (Array.isArray(node)) {
    for (const n of node) walk(n, path, resolve);
    return;
  }
  if (!isObj(node)) return;
  const [head, ...rest] = path;
  if (head === undefined) return;
  const v = node[head];
  if (rest.length === 0) {
    if (typeof v === "string") {
      const r = resolve(v);
      if (r) node[head] = r;
    }
    return;
  }
  if (typeof v === "string") {
    const r = resolve(v);
    if (r) {
      node[head] = r;
      walk(r, rest, resolve);
    }
    return;
  }
  walk(v, rest, resolve);
}

/* ------------------------------------------------------------------ */
/* Search                                                              */
/* ------------------------------------------------------------------ */

type Cond = { neg: boolean; field: string; op: ":" | "~" | ">" | "<" | ">=" | "<="; value: string };

/**
 * Stripe's search language (docs.stripe.com/search): `email:'a@b.c' AND status:'open'`, `name~'ridge'`, `amount>1000`,
 * `-currency:'usd'`. Metadata is `metadata["k"]:"v"` in Stripe's reference and `metadata['k']:'v'` in its examples, so
 * both quotes work; `AND`, `OR` and `NULL` are "case insensitive".
 */
export function parseQuery(q: string): { conds: Cond[]; join: "AND" | "OR" } {
  const text = q.trim();
  if (!text) return bad("Missing required param: query.", "query", "parameter_missing");
  const conds: Cond[] = [];
  const joins = new Set<string>();
  const re = /\s*(?:(AND|OR)\b\s*)?(-)?((?:metadata\[(?:'[^']*'|"[^"]*")\])|[A-Za-z_][\w.]*)\s*(>=|<=|:|~|>|<)\s*(?:'((?:[^'\\]|\\.)*)'|"((?:[^"\\]|\\.)*)"|([^\s]+))/giy;
  let m: RegExpExecArray | null;
  let last = 0;
  while ((m = re.exec(text))) {
    last = re.lastIndex;
    if (m[1]) joins.add(m[1].toUpperCase());
    conds.push({ neg: !!m[2], field: m[3]!, op: m[4] as Cond["op"], value: (m[5] ?? m[6] ?? m[7] ?? "").replace(/\\(.)/g, "$1") });
    if (last >= text.length) break;
  }
  if (!conds.length || last < text.length) return bad(`Invalid search query: ${text}`, "query");
  if (joins.size > 1) return bad("Search query cannot contain both AND and OR.", "query");
  return { conds, join: joins.has("OR") ? "OR" : "AND" };
}

function fieldValue(obj: Rec, field: string): unknown {
  const m = /^metadata\[(?:'([^']*)'|"([^"]*)")\]$/i.exec(field);
  if (m) return obj.metadata?.[(m[1] ?? m[2])!];
  return field.split(".").reduce((o: any, k) => (o === null || o === undefined ? undefined : o[k]), obj);
}

function matches(obj: Rec, c: Cond): boolean {
  const v = fieldValue(obj, c.field);
  let hit: boolean;
  if (c.op === ":") hit = v === null || v === undefined ? c.value.toLowerCase() === "null" : String(v).toLowerCase() === c.value.toLowerCase();
  else if (c.op === "~") hit = v !== null && v !== undefined && String(v).toLowerCase().includes(c.value.toLowerCase());
  else {
    const a = Number(v);
    const b = Number(c.value);
    hit = Number.isFinite(a) && Number.isFinite(b) && (c.op === ">" ? a > b : c.op === "<" ? a < b : c.op === ">=" ? a >= b : a <= b);
  }
  return c.neg ? !hit : hit;
}

/** A search result: `{ object: "search_result", url, has_more, next_page, data }`. `page` is an offset in disguise. */
export function searchOf(items: Rec[], p: Rec, url: string, render: (r: Rec) => Rec): Rec {
  const query = str(p.query, "query");
  const { conds, join } = parseQuery(need(query, "query") as string);
  const limit = int(p.limit, "limit") ?? 10;
  if (limit < 1 || limit > 100) bad(`Invalid limit: must be between 1 and 100 (you passed ${limit}).`, "limit", "parameter_invalid_integer");
  const page = str(p.page, "page");
  const offset = page ? Number(Buffer.from(page, "base64url").toString("utf8")) || 0 : 0;
  const rows = newestFirst(items).filter((r) => {
    const out = r;
    return join === "AND" ? conds.every((c) => matches(out, c)) : conds.some((c) => matches(out, c));
  });
  const slice = rows.slice(offset, offset + limit);
  const more = rows.length > offset + limit;
  return { object: "search_result", url, has_more: more, next_page: more ? Buffer.from(String(offset + limit)).toString("base64url") : null, data: slice.map(render) };
}

/* ------------------------------------------------------------------ */
/* Routes that answer in Stripe's error shape                          */
/* ------------------------------------------------------------------ */

export type Handler = (c: FakeContext, lk: Lk<StripeState>) => Response | Promise<Response>;

/** A path parameter (`:id`) of the request being answered. */
export const pid = (c: Context, name = "id"): string => c.req.param(name) ?? "";

export const reply = (body: unknown, status = 200) => json(body, status);
