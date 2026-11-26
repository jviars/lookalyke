/**
 * Zoho Books: what a sandbox holds, the answers it gives, and the small helpers every route shares.
 *
 * One organization per sandbox ("Maple Crew Landscaping"). Its organization_id is an 11-digit string made from the
 * sandbox's PUBLIC key, so the secret key never appears in anything the fake returns.
 */
import crypto from "node:crypto";
import { json, type Lk } from "../../define-app.js";
import { deriveHex } from "../../ids.js";

export interface ZohoState {
  /** Next id. Zoho's ids are long numeric strings that only ever go up. */
  seq: number;
  /** The next invoice number: INV-001043 once the Busy spring week data is loaded. */
  nextInvoice: number;
  nextPayment: number;
  contacts: any[];
  items: any[];
  invoices: any[];
  payments: any[];
  oauth: {
    codes: Record<string, { redirectUri: string; scope: string; offline: boolean; issuedAt: number; used?: boolean }>;
    access: Record<string, { issuedAt: number; expiresAt: number; scope: string; refresh: string | null; revoked?: boolean }>;
    refresh: Record<string, { issuedAt: number; scope: string; revoked?: boolean }>;
  };
}

export const zohoState = (): ZohoState => ({
  seq: 1,
  nextInvoice: 1,
  nextPayment: 1,
  contacts: [],
  items: [],
  invoices: [],
  payments: [],
  oauth: { codes: {}, access: {}, refresh: {} },
});

/** The organization_id: 11 digits, made from the public key (Zoho's own are 8 to 11 digits). */
export function zohoOrgId(publicKey: string): string {
  const n = parseInt(deriveHex(`${publicKey}:zoho-org`, 10), 16);
  return String(10_000_000_000 + (n % 90_000_000_000));
}
export const orgOf = (lk: Lk<any>) => zohoOrgId(lk.sandbox.publicKey);

/* ------------------------------------------------------------------ */
/* Time and money                                                      */
/* ------------------------------------------------------------------ */

const PT = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Los_Angeles", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23", timeZoneName: "longOffset" });

/** Zoho writes times with the zone glued on: `2024-05-01T10:15:30-0700`. */
export function ptStamp(ms: number): string {
  const p: Record<string, string> = {};
  for (const part of PT.formatToParts(ms)) p[part.type] = part.value;
  const off = ((p.timeZoneName ?? "GMT").replace("GMT", "") || "+00:00").replace(":", "");
  return `${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}:${p.second}${off}`;
}
export const ptDate = (ms: number) => ptStamp(ms).slice(0, 10);

export function addDays(date: string, days: number): string {
  const d = new Date(`${date}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}
export const daysBetween = (from: string, to: string) => Math.round((Date.parse(`${to}T12:00:00Z`) - Date.parse(`${from}T12:00:00Z`)) / 86_400_000);

export const round2 = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100;
export const money = (n: number) => `$${Math.abs(n).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

export const isDate = (v: unknown) => typeof v === "string" && /^\d{4}-\d{2}-\d{2}$/.test(v) && !Number.isNaN(Date.parse(`${v}T00:00:00Z`));

export function newId(state: ZohoState): string {
  return String(460_000_000_026_000 + state.seq++);
}

export const CURRENCY = { currency_id: "460000000000097", currency_code: "USD", currency_symbol: "$" };

/* ------------------------------------------------------------------ */
/* Answers                                                             */
/* ------------------------------------------------------------------ */

const JSON_TYPE = "application/json;charset=UTF-8";
export const zjson = (body: unknown, status = 200, headers: Record<string, string> = {}) => json(body, status, { "content-type": JSON_TYPE, ...headers });

export const DATA_LINK = "/services/zoho?tab=data";
export const CONNECT_LINK = "/services/zoho";

/** A refusal in Zoho's shape: { code, message } with the HTTP status Zoho uses for it. */
export class ZError extends Error {
  constructor(
    public status: number,
    public code: number,
    message: string,
    /** Plain-English reason for Activity, with the setting or page that explains it. */
    public why?: { text: string; linkLabel: string; to: string },
  ) {
    super(message);
  }
}

export const zError = (e: ZError) => zjson({ code: e.code, message: e.message }, e.status);

const dataWhy = (text: string) => ({ text, linkLabel: "See saved data", to: DATA_LINK });

export const invalidValue = (field: string, why?: string) => new ZError(400, 1, `Invalid value passed for ${field}`, dataWhy(why ?? `The request left out ${field} or sent a value Zoho Books does not accept for it.`));
export const notAuthorized = (why: string) => new ZError(401, 57, "You are not authorized to perform this operation", { text: why, linkLabel: "See Connect", to: CONNECT_LINK });
export const doesNotExist = (what: string, id: string) => new ZError(404, 1002, `${what} does not exist.`, dataWhy(`${what} ${id} was never made in this sandbox (or was deleted).`));
export const refused = (code: number, message: string, why?: string) => new ZError(400, code, message, why ? dataWhy(why) : undefined);

export const ok = (message: string, extra: Record<string, unknown> = {}, status = 200) => zjson({ code: 0, message, ...extra }, status);

/* ------------------------------------------------------------------ */
/* Lists                                                               */
/* ------------------------------------------------------------------ */

export function paginate<T>(rows: T[], query: URLSearchParams): { slice: T[]; page: number; perPage: number; hasMore: boolean } {
  const perPage = Math.min(200, Math.max(1, parseInt(query.get("per_page") ?? "200", 10) || 200));
  const page = Math.max(1, parseInt(query.get("page") ?? "1", 10) || 1);
  const start = (page - 1) * perPage;
  return { slice: rows.slice(start, start + perPage), page, perPage, hasMore: start + perPage < rows.length };
}

export function sortRows<T extends Record<string, any>>(rows: T[], column: string, order: "A" | "D"): T[] {
  const dir = order === "A" ? 1 : -1;
  return [...rows].sort((a, b) => {
    const x = a[column];
    const y = b[column];
    if (x === y) return 0;
    if (typeof x === "number" && typeof y === "number") return (x - y) * dir;
    return String(x ?? "").localeCompare(String(y ?? ""), undefined, { sensitivity: "base", numeric: true }) * dir;
  });
}

export const contains = (hay: unknown, needle: string | null) => !needle || String(hay ?? "").toLowerCase().includes(needle.toLowerCase());

/**
 * Activity sentences repeat what a request carried (a search word, a name, a reason). If that was one of this sandbox's
 * own keys, it is hidden there too: from here on every `lk.note` of this request is scrubbed of both keys.
 */
export function hideKeysInNotes(lk: Lk<any>) {
  const keys = [lk.sandbox.secretKey, lk.sandbox.publicKey].filter((k) => k && k.length >= 6);
  const hide = (t: string) => keys.reduce((out, k) => out.split(k).join("\u2022\u2022\u2022\u2022"), t);
  const note = lk.note.bind(lk);
  lk.note = (n) => note({ ...n, sentence: n.sentence === undefined ? undefined : hide(n.sentence), title: n.title === undefined ? undefined : hide(n.title), why: n.why && { ...n.why, text: hide(n.why.text) } });
}

/** Constant-time comparison. */
export function same(a: string, b: string): boolean {
  const x = Buffer.from(a, "utf8");
  const y = Buffer.from(b, "utf8");
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

export const randomToken = (n: number) => crypto.randomBytes(n).toString("hex");
