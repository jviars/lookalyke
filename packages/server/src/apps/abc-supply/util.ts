/**
 * ABC Supply's small shared pieces: its error body, how a list is paged, and how a request is checked (every problem
 * is collected, then answered together in `errors`).
 */
import { json, type FakeContext, type Lk, type Note } from "../../define-app.js";
import { redactString } from "../../redact.js";

export interface FieldError {
  field: string;
  message: string;
}

const CODES: Record<number, string> = {
  400: "BAD_REQUEST",
  401: "UNAUTHORIZED",
  403: "FORBIDDEN",
  404: "NOT_FOUND",
  405: "METHOD_NOT_ALLOWED",
  409: "CONFLICT",
  413: "PAYLOAD_TOO_LARGE",
  422: "UNPROCESSABLE_ENTITY",
  429: "TOO_MANY_REQUESTS",
  500: "INTERNAL_SERVER_ERROR",
  502: "BAD_GATEWAY",
  503: "SERVICE_UNAVAILABLE",
};

/** `{ code, message, errors: [{ field, message }] }`, the error body ABC Supply's API answers with. */
export function abcError(status: number, message: string, errors: FieldError[] = [], headers: Record<string, string> = {}): Response {
  return json({ code: CODES[status] ?? `ERROR_${status}`, message, errors }, status, headers);
}

/** The OAuth token endpoint answers in OAuth's own shape: { error, error_description }. */
export const oauthError = (status: number, error: string, description: string) => json({ error, error_description: description }, status, { "cache-control": "no-store", pragma: "no-cache" });

/** What the pipeline answers with for a refused key, a turned-off app, and Break things' Errors mode. */
export function pipelineError(status: number, message: string, path = ""): Response {
  if (/^\/oauth2(\/|$)/.test(path)) {
    if (status === 401) return oauthError(401, "invalid_client", "Client authentication failed. Either the client or the client credentials are invalid.");
    if (status === 429) return oauthError(429, "too_many_requests", "Too many requests. Wait a moment and try again.");
    return oauthError(status, status >= 500 ? "server_error" : "invalid_request", message);
  }
  if (status === 401) {
    const none = /^No API key/i.test(message);
    return abcError(401, none ? "The request has no access token. Send Authorization: Bearer <token>." : "The access token is not valid.", [], { "www-authenticate": `Bearer realm="abc-supply"${none ? "" : ', error="invalid_token"'}` });
  }
  if (status === 429) return abcError(429, "Too many requests. Slow down and try again shortly.", [], { "retry-after": "5" });
  if (status >= 500) return abcError(status, "ABC Supply could not complete the request. Try again shortly.");
  return abcError(status, message);
}

/** Collects what is wrong with a request, then answers once. */
export class Problems {
  list: FieldError[] = [];
  add(field: string, message: string) {
    this.list.push({ field, message });
  }
  get any() {
    return this.list.length > 0;
  }
  response(): Response {
    return abcError(400, "Request validation failed", this.list);
  }
}

export const isObj = (v: unknown): v is Record<string, any> => !!v && typeof v === "object" && !Array.isArray(v);
export const str = (v: unknown) => (typeof v === "string" ? v.trim() : typeof v === "number" ? String(v) : "");
export const iso = (ms: number) => new Date(ms).toISOString();
export const dayOf = (ms: number) => new Date(ms).toISOString().slice(0, 10);
export const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** A page of a list: `pageNumber` (from 1) and `pageSize` (1 to 100, default 25); `page` and `limit` are taken too. */
export function paged<T>(c: FakeContext, items: T[], key: string): { body: Record<string, unknown> } | { error: Response } {
  const q = new URL(c.req.url).searchParams;
  const pn = q.get("pageNumber") ?? q.get("page");
  const ps = q.get("pageSize") ?? q.get("limit");
  const problems = new Problems();
  const pageNumber = pn === null ? 1 : Number(pn);
  const pageSize = ps === null ? 25 : Number(ps);
  if (!Number.isInteger(pageNumber) || pageNumber < 1) problems.add("pageNumber", "must be a whole number of 1 or more");
  if (!Number.isInteger(pageSize) || pageSize < 1 || pageSize > 100) problems.add("pageSize", "must be a whole number from 1 to 100");
  if (problems.any) return { error: problems.response() };
  const start = (pageNumber - 1) * pageSize;
  return { body: { [key]: items.slice(start, start + pageSize), pageNumber, pageSize, totalItems: items.length, totalPages: Math.max(1, Math.ceil(items.length / pageSize)) } };
}

/** Reads a JSON body. A body that isn't JSON is answered as ABC Supply would: 400, with the field named "body". */
export async function jsonBody(c: FakeContext): Promise<{ body: Record<string, any> } | { error: Response }> {
  const raw = await c.req.text();
  if (!raw.trim()) return { body: {} };
  try {
    const v = JSON.parse(raw);
    if (!isObj(v)) return { error: abcError(400, "Request validation failed", [{ field: "body", message: "must be a JSON object" }]) };
    return { body: v };
  } catch {
    return { error: abcError(400, "Request validation failed", [{ field: "body", message: "is not valid JSON" }]) };
  }
}

/** Milliseconds, scaled. LOOKALYKE_ORDER_DELAY_SCALE=0 makes an order move along at once; the default is a believable beat. */
export function orderDelay(ms: number): number {
  const s = Number(process.env.LOOKALYKE_ORDER_DELAY_SCALE ?? 1);
  return Math.round(ms * (Number.isFinite(s) && s >= 0 ? s : 1));
}

export type AbcLk = Lk<import("./state.js").AbcState>;

/**
 * `lk.note` for Activity, with the sandbox's own keys blanked out of what is written: an item number, a PO or a search
 * the caller typed goes into a sentence, and a key pasted there by mistake must not reach the dashboard.
 */
export function say(lk: Lk<any>, n: Note): void {
  const secrets = [lk.sandbox.secretKey, lk.sandbox.publicKey, lk.webhookSecret()];
  const clean = (t: string | undefined) => (t === undefined ? t : redactString(t, secrets));
  lk.note({ ...n, sentence: clean(n.sentence), title: clean(n.title), ...(n.why ? { why: { ...n.why, text: clean(n.why.text)! } } : {}) });
}
