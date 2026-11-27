/** Twilio's small, shared pieces: its error format, its dates, its ids, its way of paging, and how it reads a form. */
import { json, type FakeContext, type Lk } from "../../define-app.js";
import { deriveHex, randomHex } from "../../ids.js";

export const API_VERSION = "2010-04-01";

/** The Account SID of this sandbox: AC + 32 hex, derived from the PUBLIC key (never from the secret key). */
export const accountSid = (lk: Lk<any>) => `AC${deriveHex(lk.sandbox.publicKey, 32)}`;

/** A fresh SID: a two-letter prefix and 32 hex characters, like Twilio's. */
export const newSid = (prefix: string) => `${prefix}${randomHex(32)}`;

/** A repeatable SID (seeds and the business number must come out the same every time). */
export const stableSid = (lk: Lk<any>, prefix: string, seed: string) => `${prefix}${deriveHex(`${lk.sandbox.publicKey}:${seed}`, 32)}`;

/* ---------- errors ---------- */

const GENERIC_CODES: Record<number, number> = { 400: 20001, 401: 20003, 403: 20003, 404: 20404, 405: 20405, 413: 20413, 429: 20429, 500: 20500, 502: 20502, 503: 20503 };

/** Twilio's own error body: { code, message, more_info, status } (and `detail` on one of the 401s). */
export function twilioError(status: number, message: string, code?: number, detail?: string, headers: Record<string, string> = {}): Response {
  const c = code ?? GENERIC_CODES[status] ?? 20000 + status;
  return json({ code: c, ...(detail ? { detail } : {}), message, more_info: `https://www.twilio.com/docs/errors/${c}`, status }, status, headers);
}

/**
 * Twilio's 401s. Four of them are api.twilio.com's own answers, read from the live API in November 2026; each came
 * with `WWW-Authenticate: Basic realm="Twilio API"` and `X-Twilio-Error-Code`, and none had a `detail`:
 *   none   no credentials                         20003 "Authentication Error - No credentials provided"
 *   user   a user name that is no kind of SID     20003 "Authentication Error - invalid username"
 *   user   an AC... SID that is nobody's account  20003 "auth account AC... does not exist"
 *   key    an SK... API key with a wrong secret   70051 "The authorization with Key failed"
 * `token` (a real account's SID with a wrong Auth Token) is "Authenticate" with a `detail`. That one can't be read
 * without a real account, so it is the unconfirmed one.
 */
export function authError(kind: "none" | "user" | "key" | "token", user?: string): Response {
  const headers = { "www-authenticate": 'Basic realm="Twilio API"', "x-twilio-error-code": kind === "key" ? "70051" : "20003" };
  if (kind === "key") return twilioError(401, "The authorization with Key failed", 70051, undefined, headers);
  if (kind === "none") return twilioError(401, "Authentication Error - No credentials provided", 20003, undefined, headers);
  if (kind === "user") return twilioError(401, user && /^AC[0-9a-f]{32}$/i.test(user) ? `auth account ${user} does not exist` : "Authentication Error - invalid username", 20003, undefined, headers);
  return twilioError(401, "Authenticate", 20003, "Your AccountSid or AuthToken was incorrect.", headers);
}

/** The user name of a request's Basic header, or "" when it has none. */
export function basicUser(c: FakeContext): string {
  const m = /^Basic\s+(.+)$/i.exec(c.req.header("authorization") ?? "");
  if (!m) return "";
  const decoded = Buffer.from(m[1]!, "base64").toString("utf8");
  return decoded.slice(0, Math.max(0, decoded.indexOf(":")));
}

/** What the pipeline answers with for a refused key, a turned-off app, and Break things' Errors mode. */
export function pipelineError(status: number, message: string, c?: FakeContext): Response {
  if (status === 401) {
    if (c && !c.req.header("authorization")) return authError("none");
    // The password was no sandbox's key. For an API key (an SK... user name) Twilio has an answer of its own.
    return authError(c && /^SK[0-9a-f]{32}$/i.test(basicUser(c)) ? "key" : "token");
  }
  return twilioError(status, message);
}

/** "The requested resource /2010-04-01/Accounts/AC.../Messages/SM....json was not found" */
export function notFound(c: FakeContext, what?: string): Response {
  return twilioError(404, `The requested resource ${what ?? new URL(c.req.url).pathname} was not found`, 20404);
}

/* ---------- dates ---------- */

/** "Thu, 30 Jul 2015 20:12:31 +0000" (the 2010-04-01 API) */
export const rfc2822 = (ms: number) => new Date(ms).toUTCString().replace("GMT", "+0000");
/** "2015-07-30T20:12:31Z" (Verify and the newer APIs) */
export const iso = (ms: number) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");

/* ---------- reading a form ---------- */

/** One field of a request, by name. Twilio reads names without minding case. */
export function param(b: Record<string, any>, name: string): string | undefined {
  let v = b[name];
  if (v === undefined) {
    const low = name.toLowerCase();
    const key = Object.keys(b).find((k) => k.toLowerCase() === low);
    if (key) v = b[key];
  }
  if (Array.isArray(v)) v = v[0];
  if (v === undefined || v === null) return undefined;
  return typeof v === "string" ? v : String(v);
}

/** Every value of a repeated field (MediaUrl=a&MediaUrl=b), with or without the [] ending. */
export function params(b: Record<string, any>, name: string): string[] {
  const out: string[] = [];
  const low = name.toLowerCase();
  for (const [k, v] of Object.entries(b)) {
    const key = k.toLowerCase().replace(/\[\]$/, "");
    if (key !== low) continue;
    for (const x of Array.isArray(v) ? v : [v]) if (x !== undefined && x !== null && x !== "") out.push(String(x));
  }
  return out;
}

/* ---------- paging (the 2010-04-01 API) ---------- */

/** Twilio's list envelope: the records under their own key, plus page, page_size, start, end and the links. */
export function listPage<T>(c: FakeContext, key: string, items: T[], path: string, format: (x: T) => unknown): Response {
  const url = new URL(c.req.url);
  const size = Math.min(1000, Math.max(1, Math.floor(Number(url.searchParams.get("PageSize"))) || 50));
  const page = Math.max(0, Math.floor(Number(url.searchParams.get("Page"))) || 0);
  const base = new URLSearchParams(url.searchParams);
  for (const k of ["Page", "PageSize", "PageToken"]) base.delete(k);
  const link = (p: number) => {
    const q = new URLSearchParams(base);
    q.set("PageSize", String(size));
    q.set("Page", String(p));
    return `${path}?${q}`;
  };
  const start = page * size;
  const rows = items.slice(start, start + size);
  return json({
    end: Math.max(start, start + rows.length - 1),
    first_page_uri: link(0),
    next_page_uri: start + size < items.length ? link(page + 1) : null,
    page,
    page_size: size,
    previous_page_uri: page > 0 ? link(page - 1) : null,
    start,
    uri: link(page),
    [key]: rows.map(format),
  });
}

/** Verify and Lookups page differently: the records under their key and a `meta` block with full URLs. */
export function metaPage<T>(c: FakeContext, key: string, items: T[], format: (x: T) => unknown): Response {
  const url = new URL(c.req.url);
  const size = Math.min(1000, Math.max(1, Math.floor(Number(url.searchParams.get("PageSize"))) || 50));
  const page = Math.max(0, Math.floor(Number(url.searchParams.get("Page"))) || 0);
  const base = `${url.origin}${url.pathname}`;
  const link = (p: number) => `${base}?PageSize=${size}&Page=${p}`;
  const start = page * size;
  return json({
    [key]: items.slice(start, start + size).map(format),
    meta: {
      page,
      page_size: size,
      first_page_url: link(0),
      previous_page_url: page > 0 ? link(page - 1) : null,
      url: `${base}${url.search}`,
      next_page_url: start + size < items.length ? link(page + 1) : null,
      key,
    },
  });
}

/* ---------- small things ---------- */

/** First 80 characters of a text, for a sentence. */
export const clip = (s: string, n = 80) => {
  const flat = s.replace(/\s+/g, " ").trim();
  return flat.length > n ? `${flat.slice(0, n - 1).trimEnd()}\u2026` : flat;
};

/** Segments a text is billed as: GSM-style text is 160 per message (153 when it is split), anything else 70 (67). */
export function segmentsOf(body: string | null | undefined): number {
  if (!body) return 0;
  const chars = [...body];
  const wide = chars.some((ch) => ch.codePointAt(0)! > 0xff); // curly quotes and emoji are not GSM text
  const [single, split] = wide ? [70, 67] : [160, 153];
  return chars.length <= single ? 1 : Math.ceil(chars.length / split);
}

export const isHttpUrl = (s: string) => {
  try {
    const u = new URL(s);
    return u.protocol === "http:" || u.protocol === "https:";
  } catch {
    return false;
  }
};
