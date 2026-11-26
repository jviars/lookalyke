/**
 * Lob's small, shared pieces: its error format, its ids, its signed asset links, its dates, its way of paging, and
 * how it reads a body (JSON, or form-encoded the way `curl -d` sends it).
 *
 * Every shape here was checked against Lob's own test mode (the public test key in Lob's docs), not guessed.
 */
import crypto from "node:crypto";
import { json, readBody, type FakeContext, type Lk } from "../../define-app.js";
import { deriveHex, randomHex } from "../../ids.js";
import { redactString } from "../../redact.js";

/* ---------- errors ---------- */

const CODES: Record<number, string> = {
  401: "invalid_api_key",
  403: "forbidden",
  404: "not_found",
  408: "request_timeout",
  409: "conflict",
  413: "invalid",
  422: "invalid",
  429: "rate_limit_exceeded",
  500: "internal_server_error",
  502: "service_unavailable",
  503: "service_unavailable",
};

/** `{ error: { message, status_code, code } }`, the only error body Lob sends. */
export function lobError(status: number, message: string, code?: string): Response {
  return json({ error: { message, status_code: status, code: code ?? CODES[status] ?? "bad_request" } }, status, { "content-type": "application/json; charset=utf-8" });
}

/** 422 invalid, the way Lob reports a field that did not pass validation: "to is required". */
export const invalid = (message: string, code = "invalid") => lobError(422, message, code);
export const notFound = (what: string) => lobError(404, `${what} not found`, "not_found");

/** What the pipeline answers with for a refused key, a turned-off app, and Break things' Errors mode. */
export function pipelineError(status: number, message: string): Response {
  if (status === 401) {
    // Lob says "Missing authentication" when there is no key at all, and the sign-up sentence for a key it does not know.
    return /^No API key/i.test(message)
      ? lobError(401, "Missing authentication", "unauthorized")
      : lobError(401, "Your API key is not valid. Please sign up on lob.com to get a valid api key.", "invalid_api_key");
  }
  if (status === 429) return lobError(429, "Rate limit exceeded. Please wait 5 seconds and try your request again.", "rate_limit_exceeded");
  if (status >= 500) return lobError(status, "An internal server error occurred, please contact support@lob.com.", CODES[status] ?? "internal_server_error");
  return lobError(status, message, CODES[status]);
}

/* ---------- ids and signed links ---------- */

/** `psc_` and 16 hex characters, like Lob's. */
export const newId = (prefix: string) => `${prefix}_${randomHex(16)}`;
/** The same id every time for the same seed (seeds must come out the same on every run). */
export const stableId = (lk: Lk<any>, prefix: string, seed: string) => `${prefix}_${deriveHex(`${lk.sandbox.publicKey}:lob:${seed}`, 16)}`;

/** 86 url-safe characters, the length of the signature on a real asset link. */
const signature = () => crypto.randomBytes(66).toString("base64url").slice(0, 86);

/**
 * Lob's asset links are `https://lob-assets.com/postcards/psc_x.pdf?version=v1&expires=<epoch seconds>&signature=...`.
 * The official SDK refuses any other host, so this is the one place a fake has to look like the real address. Nothing
 * lives there: the links are well-formed but lead nowhere (the notes say so).
 */
export function assetUrl(lk: Lk<any>, folder: "postcards" | "letters", id: string, suffix: string): string {
  const expires = Math.floor(lk.now() / 1000) + 30 * 24 * 3600;
  return `https://lob-assets.com/${folder}/${id}${suffix}?version=v1&expires=${expires}&signature=${signature()}`;
}

/* ---------- dates ---------- */

export const iso = (ms: number) => new Date(ms).toISOString();
export const dayOf = (ms: number) => new Date(ms).toISOString().slice(0, 10);
export const DAY_MS = 24 * 3600_000;

/** A `send_date` Lob would take: a date (midnight UTC), or a date-time (with no zone it is UTC). Null when it is not one. */
export function parseSendDate(raw: unknown): number | null {
  if (typeof raw !== "string" || !raw.trim()) return null;
  const s = raw.trim();
  if (!/^\d{4}-\d{2}-\d{2}(T[\d:.]+(Z|[+-]\d{2}:?\d{2})?)?$/.test(s)) return null;
  const t = Date.parse(/T/.test(s) && !/(Z|[+-]\d{2}:?\d{2})$/.test(s) ? `${s}Z` : s);
  return Number.isFinite(t) ? t : null;
}

/* ---------- reading a body ---------- */

/** Reads a body the way Lob does: JSON, or form fields (`to[name]=...`), or nothing. */
export const bodyOf = (c: FakeContext): Promise<Record<string, any>> => readBody(c);

export const isObj = (v: unknown): v is Record<string, any> => !!v && typeof v === "object" && !Array.isArray(v);

/** Lob does not mind whether `metadata` arrived as an object or as a JSON string (a form field). */
export function asObject(v: unknown): Record<string, any> | null | undefined {
  if (v === undefined) return undefined;
  if (v === null || v === "") return null;
  if (isObj(v)) return v;
  if (typeof v === "string") {
    try {
      const parsed = JSON.parse(v);
      return isObj(parsed) ? parsed : null;
    } catch {
      return null;
    }
  }
  return null;
}

/* ---------- lists ---------- */

interface Listable {
  id: string;
  createdAt: number;
}

const encodeCursor = (x: Listable) => Buffer.from(JSON.stringify({ dateOffset: new Date(x.createdAt).toISOString(), idOffset: x.id })).toString("base64");
function decodeCursor(raw: string | null): { at: number; id: string } | null {
  if (!raw) return null;
  try {
    const j = JSON.parse(Buffer.from(raw, "base64").toString("utf8"));
    const at = Date.parse(j.dateOffset);
    return Number.isFinite(at) && typeof j.idOffset === "string" ? { at, id: j.idOffset } : null;
  } catch {
    return null;
  }
}

/** A query value that may arrive as `metadata[k]=v` (curl), `metadata={"k":"v"}` (the SDK), or `date_created[gt]=...`. */
export function filterOf(url: URL, name: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of url.searchParams) {
    const m = new RegExp(`^${name}\\[([^\\]]+)\\]$`).exec(k);
    if (m) out[m[1]!] = v;
    else if (k === name) {
      const o = asObject(v);
      if (o) for (const [kk, vv] of Object.entries(o)) out[kk] = String(vv);
    }
  }
  return out;
}

/** Lob's list envelope: newest first, `limit` (1..100, default 10), `after` / `before` cursors, `next_url`, `previous_url`, `count`. */
export function listResponse<T extends Listable>(lk: Lk<any>, c: FakeContext, path: string, all: T[], format: (x: T) => unknown, matches: (x: T) => boolean = () => true): Response {
  const url = new URL(c.req.url);
  const limitRaw = url.searchParams.get("limit");
  const limit = limitRaw === null ? 10 : Number(limitRaw);
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) return invalid("limit must be an integer between 1 and 100");
  const after = url.searchParams.get("after");
  const before = url.searchParams.get("before");
  if (after && before) return invalid("only one of before and after can be provided");

  // newest first; a tie falls back to the id so the order is stable
  const sorted = all.filter(matches).sort((a, b) => b.createdAt - a.createdAt || (a.id < b.id ? 1 : -1));
  const total = sorted.length;
  let start = 0;
  const cursor = decodeCursor(after ?? before);
  if ((after || before) && !cursor) return invalid("after or before is not a valid page token");
  if (cursor) {
    const i = sorted.findIndex((x) => x.createdAt === cursor.at && x.id === cursor.id);
    const pos = i >= 0 ? i : sorted.findIndex((x) => x.createdAt < cursor.at);
    if (after) start = i >= 0 ? i + 1 : pos < 0 ? sorted.length : pos;
    else start = Math.max(0, (i >= 0 ? i : pos < 0 ? sorted.length : pos) - limit);
  }
  const page = sorted.slice(start, start + limit);

  const keep = new URLSearchParams();
  for (const [k, v] of url.searchParams) if (k !== "after" && k !== "before") keep.append(k, v);
  if (!keep.has("limit")) keep.set("limit", String(limit));
  const link = (cur: string, kind: "after" | "before") => {
    const q = new URLSearchParams(keep);
    q.set(kind, cur);
    return `${lk.appUrl}${path}?${q.toString()}`;
  };
  const hasNext = start + limit < sorted.length;
  const hasPrev = start > 0;
  const last = page[page.length - 1];
  const first = page[0];
  const body: Record<string, unknown> = {
    data: page.map(format),
    object: "list",
    next_url: hasNext && last ? link(encodeCursor(last), "after") : null,
    previous_url: hasPrev && first ? link(encodeCursor(first), "before") : null,
    count: page.length,
  };
  if (/total_count/.test(url.search)) body.total_count = total;
  return json(body, 200, { "content-type": "application/json; charset=utf-8" });
}

/** Lob's rate-limit headers (150 requests per 5 seconds per endpoint). The fake never actually limits. */
export function rateHeaders(lk: Lk<any>): Record<string, string> {
  return { "ratelimit-limit": "150", "ratelimit-remaining": "149", "ratelimit-reset": String(Math.floor(lk.now() / 1000) + 5) };
}

export const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** Text a person typed that is about to go into an Activity sentence: the sandbox's own keys are blanked out of it. */
export const scrub = (lk: Lk<any>, s: string) => redactString(s, [lk.sandbox.secretKey, lk.sandbox.publicKey, lk.webhookSecret()]);
