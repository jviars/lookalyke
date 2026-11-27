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
 * Quo's error body: { message, code, status, docs, title, errors? }. The code is seven digits (02 + a kind + the status),
 * like "0200404"; the kind is 00 unless the error is one of Quo's named ones (a user who opted out is 0201400).
 */
export function quoError(status: number, message: string, o: { code?: string; title?: string; errors?: FieldError[] } = {}): Response {
  const body: Record<string, unknown> = {
    message,
    code: o.code ?? (status === 429 ? "RATE_LIMIT_EXCEEDED" : `0200${status}`),
    status,
    docs: DOCS,
    title: o.title ?? TITLES[status] ?? "Error",
  };
  if (o.errors?.length) body.errors = o.errors;
  return json(body, status);
}

/** What the pipeline answers with for a refused key, a turned-off app, and Break things' Errors mode. */
export const pipelineError = (status: number, message: string) => quoError(status, message);

export const badRequest = (message: string, errors: FieldError[] = []) => quoError(400, message, { errors });

export const fieldError = (path: string, message: string, type = "string", value?: unknown): FieldError => ({ path, message, ...(value !== undefined ? { value } : {}), schema: { type } });

/**
 * The current API's error body (Quo-Api-Version 2026-03-30): { title, message, docs, errors? }. No `code` or `status`:
 * the title names Quo's refusals ("User Opted Out").
 */
export function currentError(status: number, message: string, o: { title?: string; errors?: FieldError[] } = {}): Response {
  const body: Record<string, unknown> = { title: o.title ?? TITLES[status] ?? "Error", message, docs: DOCS };
  if (o.errors?.length) body.errors = o.errors;
  return json(body, status);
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

/** Quo pages with maxResults and an opaque pageToken; the answer is { data, totalItems, nextPageToken }. */
export function pageOf<T>(items: T[], q: URLSearchParams, format: (x: T) => unknown): { ok: true; body: Record<string, unknown> } | { ok: false; res: Response } {
  const rawMax = q.get("maxResults");
  const max = rawMax === null || rawMax === "" ? 10 : Number(rawMax);
  if (!Number.isInteger(max) || max < 1 || max > 100) return { ok: false, res: badRequest("Invalid query", [fieldError("/maxResults", "Expected integer to be between 1 and 100", "integer", rawMax)]) };
  let offset = 0;
  const token = q.get("pageToken");
  if (token) {
    try {
      const t = JSON.parse(Buffer.from(token, "base64url").toString("utf8")) as { o?: unknown };
      if (typeof t.o !== "number" || !Number.isInteger(t.o) || t.o < 0) throw new Error("bad");
      offset = t.o;
    } catch {
      return { ok: false, res: badRequest("Invalid query", [fieldError("/pageToken", "Invalid page token", "string", token)]) };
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
