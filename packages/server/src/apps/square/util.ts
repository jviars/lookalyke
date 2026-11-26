/**
 * Small pieces every Square route uses: ids in Square's shapes, money, dates, Square's error format, cursors and
 * idempotency keys.
 */
import { createHash, randomBytes } from "node:crypto";
import { json, lkOf, type FakeContext, type Lk } from "../../define-app.js";

export type J = Record<string, any>;
export interface Money {
  amount: number;
  currency: string;
}

/** The newest Square-Version the SDK sends; a request's own `square-version` header is echoed back instead. */
export const DEFAULT_VERSION = "2026-11-18";

const UPPER = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ";
const B62 = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
const pick = (alphabet: string, n: number) => {
  const bytes = randomBytes(n);
  let out = "";
  for (let i = 0; i < n; i++) out += alphabet[bytes[i]! % alphabet.length];
  return out;
};
/** Customer, location, merchant and catalog ids are upper-case letters and digits. */
export const upperId = (n: number) => pick(UPPER, n);
/** Payment, refund and order ids are mixed-case letters and digits. */
export const mixedId = (n: number) => pick(B62, n);

export const iso = (ms: number) => new Date(ms).toISOString();
export const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v));
export const compact = (o: J): J => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined && v !== null));

/* ------------------------------------------------------------------ */
/* Errors, in Square's own format                                      */
/* ------------------------------------------------------------------ */

export interface SqErrorItem {
  category: "AUTHENTICATION_ERROR" | "INVALID_REQUEST_ERROR" | "PAYMENT_METHOD_ERROR" | "RATE_LIMIT_ERROR" | "API_ERROR" | "REFUND_ERROR";
  code: string;
  detail?: string;
  field?: string;
}

/** Thrown by anything that cannot go on; the route turns it into `{ errors: [...] }` with the status. */
export class SqError extends Error {
  /** What Lookalyke knows about why (used for Activity, never sent). */
  meta?: J;
  constructor(
    public status: number,
    public errors: SqErrorItem[],
  ) {
    super(errors[0]?.detail ?? errors[0]?.code ?? "Square error");
  }
  get code() {
    return this.errors[0]?.code ?? "";
  }
}

export const sqError = (status: number, category: SqErrorItem["category"], code: string, detail: string, field?: string) => new SqError(status, [compact({ category, code, detail, field }) as SqErrorItem]);

export const E = {
  notFound: (detail = "Resource not found.", field?: string) => sqError(404, "INVALID_REQUEST_ERROR", "NOT_FOUND", detail, field),
  missing: (field: string) => sqError(400, "INVALID_REQUEST_ERROR", "MISSING_REQUIRED_PARAMETER", "Field must be set", field),
  invalid: (field: string, detail: string) => sqError(400, "INVALID_REQUEST_ERROR", "INVALID_VALUE", detail, field),
  bad: (detail: string, field?: string) => sqError(400, "INVALID_REQUEST_ERROR", "BAD_REQUEST", detail, field),
  conflict: (code: string, detail: string, field?: string) => sqError(409, "INVALID_REQUEST_ERROR", code, detail, field),
  reused: () => sqError(400, "INVALID_REQUEST_ERROR", "IDEMPOTENCY_KEY_REUSED", "The idempotency key can only be used with the same request parameters as the original request.", "idempotency_key"),
};

const CATEGORY: Record<number, [SqErrorItem["category"], string]> = {
  401: ["AUTHENTICATION_ERROR", "UNAUTHORIZED"],
  403: ["AUTHENTICATION_ERROR", "FORBIDDEN"],
  404: ["INVALID_REQUEST_ERROR", "NOT_FOUND"],
  429: ["RATE_LIMIT_ERROR", "RATE_LIMITED"],
  500: ["API_ERROR", "INTERNAL_SERVER_ERROR"],
  503: ["API_ERROR", "SERVICE_UNAVAILABLE"],
};

/** The error the pipeline sends for a refused key, an app that is off, and Break things' Errors mode. */
export function pipelineError(status: number, message: string): Response {
  const [category, code] = CATEGORY[status] ?? (status >= 500 ? (["API_ERROR", "INTERNAL_SERVER_ERROR"] as const) : (["INVALID_REQUEST_ERROR", "BAD_REQUEST"] as const));
  return json({ errors: [{ category, code, detail: message }] }, status);
}

export const errorResponse = (e: SqError) => json({ errors: e.errors }, e.status);

/** Wraps a route: a SqError becomes Square's error body, anything else is a real bug and goes on up. */
export function route(fn: (c: FakeContext, lk: Lk<any>) => Promise<Response> | Response) {
  return async (c: FakeContext) => {
    try {
      return await fn(c, lkOf(c));
    } catch (e) {
      if (e instanceof SqError) return errorResponse(e);
      throw e;
    }
  };
}

/* ------------------------------------------------------------------ */
/* Money                                                               */
/* ------------------------------------------------------------------ */

const toInt = (v: unknown): number | null => {
  if (typeof v === "bigint") return Number(v);
  if (typeof v === "number") return Number.isInteger(v) ? v : null;
  if (typeof v === "string" && /^-?\d+$/.test(v.trim())) return Number(v);
  return null;
};
export const asInt = toInt;

/** `{ amount: 1000, currency: "USD" }`, checked. Amounts are whole cents (the SDK sends them as bigint). */
export function parseMoney(v: unknown, field: string): Money {
  if (!v || typeof v !== "object") throw E.missing(field);
  const m = v as J;
  if (m.amount === undefined || m.amount === null) throw E.missing(`${field}.amount`);
  const amount = toInt(m.amount);
  if (amount === null) throw E.invalid(`${field}.amount`, `Expected ${field}.amount to be a whole number of the currency's smallest unit.`);
  if (amount < 0) throw sqError(400, "INVALID_REQUEST_ERROR", "VALUE_TOO_LOW", "The value provided is too low.", `${field}.amount`);
  const currency = String(m.currency ?? "").toUpperCase();
  if (!currency) throw E.missing(`${field}.currency`);
  if (!/^[A-Z]{3}$/.test(currency)) throw E.invalid(`${field}.currency`, "Currency is not a valid ISO 4217 code.");
  return { amount, currency };
}

export const money = (amount: number, currency = "USD"): Money => ({ amount, currency });

/** "$350.00" (and "350.00 CAD" for other currencies). */
export function usd(m: Money | { amount: number; currency?: string } | undefined | null): string {
  if (!m) return "$0.00";
  const cur = m.currency ?? "USD";
  const n = (m.amount / 100).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  return cur === "USD" ? `$${n}` : `${n} ${cur}`;
}

/* ------------------------------------------------------------------ */
/* Cursors and idempotency                                             */
/* ------------------------------------------------------------------ */

const encodeCursor = (offset: number) => Buffer.from(`lk-${offset}`).toString("base64url");

/** One page of a list: Square's `cursor` is an opaque string, and a missing one means the last page. */
export function paginate<T>(all: T[], cursor: unknown, limit: unknown, max = 100): { items: T[]; cursor?: string } {
  let start = 0;
  if (cursor !== undefined && cursor !== null && cursor !== "") {
    const m = /^lk-(\d+)$/.exec(Buffer.from(String(cursor), "base64url").toString("utf8"));
    if (!m) throw sqError(400, "INVALID_REQUEST_ERROR", "INVALID_CURSOR", "The provided cursor is invalid.", "cursor");
    start = Number(m[1]);
  }
  const asked = limit === undefined || limit === null || limit === "" ? max : Number(limit);
  if (!Number.isFinite(asked) || asked < 1) throw E.invalid("limit", "The limit must be a positive number.");
  const n = Math.min(max, Math.floor(asked));
  const items = all.slice(start, start + n);
  return { items, cursor: start + n < all.length ? encodeCursor(start + n) : undefined };
}

/** Square leaves an empty list out of the answer instead of sending `[]`. */
export const listBody = (key: string, items: unknown[], cursor?: string, extra: J = {}): J => compact({ ...(items.length ? { [key]: items } : {}), cursor, ...extra });

const fingerprint = (body: J) => createHash("sha1").update(JSON.stringify({ ...body, idempotency_key: undefined })).digest("hex");

export interface IdemEntry {
  fp: string;
  id?: string;
  body?: unknown;
}

/** A key seen before with the same request gives back its entry; with a different request it is Square's IDEMPOTENCY_KEY_REUSED. */
export function idemGet(state: { idem: Record<string, IdemEntry> }, scope: string, key: unknown, body: J): IdemEntry | null {
  if (typeof key !== "string" || !key) return null;
  const hit = state.idem[`${scope}:${key}`];
  if (!hit) return null;
  if (hit.fp !== fingerprint(body)) throw E.reused();
  return hit;
}

export function idemSet(state: { idem: Record<string, IdemEntry> }, scope: string, key: unknown, body: J, entry: Omit<IdemEntry, "fp">) {
  if (typeof key !== "string" || !key) return;
  state.idem[`${scope}:${key}`] = { fp: fingerprint(body), ...entry };
  const keys = Object.keys(state.idem);
  if (keys.length > 300) for (const k of keys.slice(0, keys.length - 300)) delete state.idem[k];
}

/** Required string field. */
export function need(body: J, field: string): string {
  const v = body?.[field];
  if (typeof v !== "string" || !v.trim()) throw E.missing(field);
  return v;
}

/** An ISO-8601 time from a request, or an INVALID_VALUE error naming the field. */
export function parseTime(v: unknown, field: string): number | null {
  if (v === undefined || v === null || v === "") return null;
  const t = Date.parse(String(v));
  if (Number.isNaN(t)) throw E.invalid(field, `Expected ${field} to be a valid RFC 3339 time.`);
  return t;
}
