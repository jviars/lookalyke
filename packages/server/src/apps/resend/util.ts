/**
 * Small pieces every Resend route shares: the error format, ids and times, address parsing, and cursor paging.
 */
import crypto from "node:crypto";
import { json } from "../../define-app.js";

/* ---------- errors: { statusCode, name, message } ---------- */

export interface Problem {
  status: number;
  name: string;
  message: string;
}

export const problem = (status: number, name: string, message: string): Problem => ({ status, name, message });

/** The body Resend sends for every error. */
export const errorBody = (p: Problem) => ({ statusCode: p.status, name: p.name, message: p.message });

/** Answer with a problem, from inside a route (`c` is the emulator's context). */
export const fail = (c: any, p: Problem) => c.json(errorBody(p), p.status);

export const validation = (message: string, status = 422) => problem(status, "validation_error", message);
export const notFound = (what: string) => problem(404, "not_found", `${what} not found`);
export const isSending = (method: string, path: string) => method === "POST" && (path === "/emails" || path === "/emails/batch");

/** Rate-limit headers, as Resend sends them on every answer (not enforced here: the numbers just show the shape). */
export const RATE_HEADERS: Record<string, string> = { "ratelimit-limit": "10", "ratelimit-policy": "10;w=1", "ratelimit-remaining": "9", "ratelimit-reset": "1" };

/** What the pipeline's own refusals (a wrong key, a turned-off app, Break things) look like in Resend's format. */
export function pipelineError(status: number, message: string, c: { req: { header(name: string): string | undefined } }): Response {
  let name: string;
  let code = status;
  if (status === 401) {
    if (/^No API key/i.test(message) || !c.req.header("authorization")) {
      name = "missing_api_key";
      message = "Missing API key in the authorization header. Send the sandbox's key as `Authorization: Bearer <key>` (Connect shows it).";
    } else if (/^Invalid API key/i.test(message)) {
      name = "validation_error";
      code = 400;
      message = "API key is invalid. Use this sandbox's key from Connect.";
    } else name = "validation_error";
  } else if (status === 403) name = "restricted_api_key";
  else if (status === 404) name = "not_found";
  else if (status === 405) name = "method_not_allowed";
  else if (status === 409) name = "invalid_idempotent_request";
  else if (status === 429) name = "rate_limit_exceeded";
  else if (status >= 500) name = status === 503 ? "service_unavailable" : "application_error";
  else name = "validation_error";
  const headers: Record<string, string> = { ...RATE_HEADERS };
  if (code === 429) Object.assign(headers, { "ratelimit-remaining": "0", "retry-after": "1" });
  return json(errorBody({ status: code, name, message }), code, headers);
}

/* ---------- ids and times ---------- */

export const uuid = () => crypto.randomUUID();
export const isUuid = (s: string) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(s);
export const invalidId = (field = "id") => problem(422, "invalid_parameter", `The \`${field}\` must be a valid UUID.`);

export const iso = (ms: number) => new Date(ms).toISOString();
/** How Resend writes a stored time in lists and resources: 2026-04-03 22:13:42.674981+00 */
export const pg = (isoTime: string | undefined | null) => (isoTime ? isoTime.replace("T", " ").replace("Z", "+00") : null);

/** An ISO time from `scheduled_at`: ISO 8601, or the simple natural language Resend takes ("in 1 hour", "in 30 min"). */
export function parseWhen(value: unknown, now: number): number | null {
  if (typeof value !== "string" || !value.trim()) return null;
  const s = value.trim();
  const rel = /^in\s+(\d+(?:\.\d+)?)\s*(sec(?:ond)?s?|min(?:ute)?s?|hours?|hrs?|days?|weeks?)$/i.exec(s);
  if (rel) {
    const n = Number(rel[1]);
    const unit = rel[2]!.toLowerCase();
    const ms = unit.startsWith("s") ? 1000 : unit.startsWith("m") ? 60_000 : unit.startsWith("h") ? 3_600_000 : unit.startsWith("d") ? 86_400_000 : 604_800_000;
    return Math.round(now + n * ms);
  }
  if (/^\d{4}-\d{2}-\d{2}/.test(s)) {
    const t = Date.parse(s);
    return Number.isNaN(t) ? null : t;
  }
  return null;
}

/* ---------- addresses ---------- */

const ADDRESS_FORMAT = "The email address needs to follow the `email@example.com` or `Name <email@example.com>` format.";
export const addressMessage = (field: string) => `Invalid \`${field}\` field. ${ADDRESS_FORMAT}`;

/** `Acme <hello@acme.dev>` or `hello@acme.dev`; null if it is neither. */
export function parseAddress(raw: unknown): { name: string | null; email: string } | null {
  if (typeof raw !== "string") return null;
  const s = raw.trim();
  if (!s) return null;
  const angle = /^(.*?)\s*<([^<>\s]+)>$/.exec(s);
  const email = angle ? angle[2]! : s;
  if (!/^[^\s@<>,;:"()[\]\\]+@[^\s@<>,;:"()[\]\\]+\.[^\s@<>,;:"()[\]\\]+$/.test(email)) return null;
  const name = angle ? angle[1]!.replace(/^"|"$/g, "").trim() : "";
  return { name: name || null, email };
}

export const bareEmail = (raw: string) => parseAddress(raw)?.email ?? raw;

/** A string or an array of strings, as a list. Anything else is null so the caller can complain. */
export function asList(v: unknown): string[] | null {
  if (v === undefined || v === null) return [];
  if (typeof v === "string") return [v];
  if (Array.isArray(v) && v.every((x) => typeof x === "string")) return v as string[];
  return null;
}

/** "Hello <b>Dana</b>" -> "Hello Dana", for the plain-text view of an email that only had HTML. */
export function htmlToText(html: string): string {
  return html
    .replace(/<(script|style)[\s\S]*?<\/\1>/gi, "")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|h[1-6]|li|tr)>/gi, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/** A subject kept to one short line for a sentence. */
export const shortSubject = (s: unknown, max = 60) => {
  const t = String(s ?? "").replace(/\s+/g, " ").trim();
  return t.length > max ? `${t.slice(0, max - 1)}\u2026` : t;
};

/** "dana@example.com", "dana@example.com and 1 other", "dana@example.com and 3 others". */
export function people(list: string[]): string {
  const first = list[0] ? bareEmail(list[0]) : "nobody";
  if (list.length <= 1) return first;
  return `${first} and ${list.length - 1} other${list.length === 2 ? "" : "s"}`;
}

/* ---------- cursor paging (limit, after, before) ---------- */

/**
 * Resend pages by id. `items` are in list order (newest first). `after` starts the page after that item, `before` ends
 * it just before that item. With no `limit` and `all` set, everything comes back (domains, api keys, segments).
 */
export function paginate<T extends { uuid: string }>(items: T[], q: URLSearchParams, defaultLimit: number | "all"): { data: T[]; has_more: boolean } {
  const raw = q.get("limit");
  const limit = raw === null ? (defaultLimit === "all" ? Infinity : defaultLimit) : Math.min(100, Math.max(1, Number.parseInt(raw, 10) || 20));
  const after = q.get("after");
  const before = q.get("before");
  if (after) {
    const i = items.findIndex((x) => x.uuid === after);
    const rest = i < 0 ? [] : items.slice(i + 1);
    return { data: rest.slice(0, limit), has_more: rest.length > limit };
  }
  if (before) {
    const i = items.findIndex((x) => x.uuid === before);
    const head = i < 0 ? [] : items.slice(0, i);
    const data = Number.isFinite(limit) ? head.slice(Math.max(0, head.length - limit)) : head;
    return { data, has_more: head.length > data.length };
  }
  return { data: items.slice(0, limit), has_more: items.length > limit };
}

export const list = (data: unknown[], hasMore = false) => ({ object: "list", has_more: hasMore, data });

/** The body of a request as an object: JSON, or nothing. `null` when it was not JSON at all. */
export async function jsonBody(c: any): Promise<Record<string, any> | null> {
  const text = await c.req.text();
  if (!text.trim()) return {};
  try {
    const v = JSON.parse(text);
    return v && typeof v === "object" && !Array.isArray(v) ? v : null;
  } catch {
    return null;
  }
}

export const badJson = () => problem(422, "validation_error", "Invalid JSON body. Send a JSON object with `Content-Type: application/json`.");

export const sha256 = (s: string) => crypto.createHash("sha256").update(s).digest("hex");
