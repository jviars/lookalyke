/** Quo's small, shared pieces: its error format, dates, ids, paging, and how it checks a request body. */
import { json, type Lk } from "../../define-app.js";
import { deriveHex } from "../../ids.js";

export const DOCS = "https://quo.com/docs";
export const E164 = /^\+[1-9]\d{1,14}$/;

/* ---------- errors ---------- */

const TITLES: Record<number, string> = {
  400: "Bad Request",
  401: "Unauthorized",
  402: "Payment Required",
  403: "Forbidden",
  404: "Not Found",
  409: "Conflict",
  413: "Payload Too Large",
  429: "Too Many Requests",
  500: "Unexpected",
  502: "Bad Gateway",
  503: "Service Unavailable",
};

export interface FieldError {
  path: string;
  message: string;
  value?: unknown;
  schema: { type: string };
}

/**
 * The first two digits of a v1 error code say which part of the API answered (Quo's v1 OpenAPI gives each its own
 * constants: calls 0100404, messages 0200404, webhooks 0300404, phone numbers 0400404, contacts 0800404, users 1100404).
 */
export const FAMILIES = { calls: "01", messages: "02", webhooks: "03", "phone-numbers": "04", contacts: "08", users: "11" } as const;
export type Family = keyof typeof FAMILIES;

/** Which part of the v1 API a path belongs to (/v1/webhooks/messages is webhooks). Anything else counts as messages. */
export const familyOf = (path: string): Family => {
  const part = /^\/v1\/([^/?]+)/.exec(path)?.[1] ?? "";
  return part in FAMILIES ? (part as Family) : "messages";
};

/**
 * Quo's v1 error body: { message, code, status, docs, title, errors? }. The code is seven digits: the family (see
 * FAMILIES), a kind, and the status, like "0200404". The kind is 00 unless the error is one of Quo's named ones (a user
 * who opted out is 0201400, too many participants on a call list is 0101400).
 */
export function quoError(status: number, message: string, o: { family?: Family; code?: string; title?: string; errors?: FieldError[] } = {}): Response {
  const body: Record<string, unknown> = {
    message,
    code: o.code ?? (status === 429 ? "RATE_LIMIT_EXCEEDED" : `${FAMILIES[o.family ?? "messages"]}00${status}`),
    status,
    docs: DOCS,
    title: o.title ?? TITLES[status] ?? "Error",
  };
  if (o.errors?.length) body.errors = o.errors;
  return json(body, status);
}

export const badRequest = (message: string, errors: FieldError[] = [], family: Family = "messages") => quoError(400, message, { errors, family });

export const fieldError = (path: string, message: string, type = "string", value?: unknown): FieldError => ({ path, message, ...(value !== undefined ? { value } : {}), schema: { type } });

/**
 * The current API's error body (Quo-Api-Version 2026-03-30): { title, message, docs, trace?, errors? }. No `code` or
 * `status`: the title names Quo's refusals ("User Opted Out").
 */
export function currentError(status: number, message: string, o: { title?: string; errors?: FieldError[]; trace?: boolean } = {}): Response {
  const body: Record<string, unknown> = { title: o.title ?? TITLES[status] ?? "Error", message, docs: DOCS };
  if (o.trace) body.trace = trace();
  if (o.errors?.length) body.errors = o.errors;
  return json(body, status);
}

/** The id Quo puts on an error so its support can find the request: a long number, as a string. */
export const trace = () => `${1 + Math.floor(Math.random() * 9)}${Array.from({ length: 18 }, () => Math.floor(Math.random() * 10)).join("")}`;

/** The one sentence api.quo.com answers a request with when its version header is missing or isn't a version it has. */
export const versionMessage = (version: string) => `Unsupported or missing Quo-Api-Version header. Supported versions: ${version}`;

/**
 * What api.quo.com answers for a path it doesn't have, on either API and with or without a key: its web server's own
 * page, not a JSON error ("Cannot GET /nope").
 */
export function noSuchRoute(method: string, path: string): Response {
  const esc = (x: string) => x.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
  const page = `<!DOCTYPE html>\n<html lang="en">\n<head>\n<meta charset="utf-8">\n<title>Error</title>\n</head>\n<body>\n<pre>Cannot ${esc(method)} ${esc(path)}</pre>\n</body>\n</html>\n`;
  return new Response(page, { status: 404, headers: { "content-type": "text/html; charset=utf-8", "content-security-policy": "default-src 'none'", "x-content-type-options": "nosniff" } });
}

/**
 * What the pipeline answers with for a refused key, a turned-off app, and Break things' Errors mode. Each API has its own
 * body, seen at api.quo.com:
 *   - under /v1 a refused key is { error: { message, key: "Unauthorized", trace } } (the first shape of v1's 401), and the
 *     rest are v1 errors with the path's family in the code;
 *   - everywhere else it is the current API's { title, message, docs, trace }, with no code or status.
 */
export function pipelineError(status: number, message: string, path = "/v1"): Response {
  if (/^\/v1(\/|$)/.test(path)) {
    if (status === 401) return json({ error: { message, key: "Unauthorized", trace: trace() } }, 401);
    return quoError(status, message, { family: familyOf(path) });
  }
  return currentError(status, message, { trace: status === 401 });
}

/** The current API's pages: `limit` 1 to 50 (10 by default) and `after`, the last page's `nextCursor`. Answers { data, nextCursor }. */
export function cursorPage<T>(items: T[], q: URLSearchParams, format: (x: T) => unknown): { ok: true; body: Record<string, unknown> } | { ok: false; res: Response } {
  const raw = q.get("limit");
  const limit = raw === null || raw === "" ? 10 : Number(raw);
  if (!Number.isInteger(limit) || limit < 1 || limit > 50) return { ok: false, res: currentError(400, "Validation failed for 1 field.", { errors: [fieldError("/query/limit", "must be between 1 and 50", "integer", raw)] }) };
  let offset = 0;
  const after = q.get("after");
  if (after) {
    const decoded = Buffer.from(after, "base64url").toString("utf8");
    if (!/^o:\d+$/.test(decoded)) return { ok: false, res: currentError(400, "Validation failed for 1 field.", { errors: [fieldError("/query/after", "is not a cursor this list gave out", "string", after)] }) };
    offset = Number(decoded.slice(2));
  }
  const next = offset + limit < items.length ? Buffer.from(`o:${offset + limit}`).toString("base64url") : null;
  return { ok: true, body: { data: items.slice(offset, offset + limit).map(format), nextCursor: next } };
}

/* ---------- ids and dates ---------- */

export const iso = (ms: number) => new Date(ms).toISOString();

/** The ids Quo gives out: two letters and some characters. Worked out from the PUBLIC key so they repeat. */
export const stableId = (lk: Lk<any>, prefix: string, seed: string, len = 10) => `${prefix}${deriveHex(`${lk.sandbox.publicKey}:quo:${seed}`, len)}`;

/* ---------- paging ---------- */

/**
 * v1 pages with maxResults and an opaque pageToken; the answer is { data, totalItems, nextPageToken }. Messages and calls
 * take up to 100 a page; users and contacts up to 50 (v1's OpenAPI: `maxResults` maximum 50 on /v1/users and /v1/contacts).
 */
export function pageOf<T>(items: T[], q: URLSearchParams, format: (x: T) => unknown, o: { family?: Family; most?: number } = {}): { ok: true; body: Record<string, unknown> } | { ok: false; res: Response } {
  const most = o.most ?? 100;
  const rawMax = q.get("maxResults");
  const max = rawMax === null || rawMax === "" ? 10 : Number(rawMax);
  if (!Number.isInteger(max) || max < 1 || max > most) return { ok: false, res: badRequest("Invalid query", [fieldError("/maxResults", `Expected integer to be between 1 and ${most}`, "integer", rawMax)], o.family) };
  let offset = 0;
  const token = q.get("pageToken");
  if (token) {
    try {
      const t = JSON.parse(Buffer.from(token, "base64url").toString("utf8")) as { o?: unknown };
      if (typeof t.o !== "number" || !Number.isInteger(t.o) || t.o < 0) throw new Error("bad");
      offset = t.o;
    } catch {
      return { ok: false, res: badRequest("Invalid query", [fieldError("/pageToken", "Invalid page token", "string", token)], o.family) };
    }
  }
  const next = offset + max < items.length ? Buffer.from(JSON.stringify({ o: offset + max })).toString("base64url") : null;
  return { ok: true, body: { data: items.slice(offset, offset + max).map(format), totalItems: items.length, nextPageToken: next } };
}

/** Every value of a repeated query field (participants=a&participants=b), with or without the [] ending. */
export function listParam(q: URLSearchParams, name: string): string[] {
  return [...q.getAll(name), ...q.getAll(`${name}[]`)].filter((x) => x !== "");
}

/** First 80 characters of a text, for a sentence. */
export const clip = (s: string, n = 80) => {
  const flat = s.replace(/\s+/g, " ").trim();
  return flat.length > n ? `${flat.slice(0, n - 1).trimEnd()}\u2026` : flat;
};

export const isHttpUrl = (s: string) => {
  try {
    const u = new URL(s);
    return u.protocol === "http:" || u.protocol === "https:";
  } catch {
    return false;
  }
};
