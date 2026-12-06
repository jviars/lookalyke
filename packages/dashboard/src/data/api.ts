/**
 * One way to call `/_lookalyke/api/*`. JSON in, JSON out, errors as `ApiError` carrying the server's own sentence
 * (`{ "error": "..." }`), so a toast or an inline message can show it as it is.
 */

export const API_BASE = "/_lookalyke/api";
export const EVENTS_URL = "/_lookalyke/events";

export class ApiError extends Error {
  /** HTTP status, or 0 when nothing answered (the server is down or the address is wrong). */
  readonly status: number;
  readonly data: Record<string, unknown>;
  constructor(message: string, status: number, data: Record<string, unknown> = {}) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.data = data;
  }
  get unreachable() {
    return this.status === 0 || this.status === 502 || this.status === 503 || this.status === 504;
  }
}

/** Routes that belong to no sandbox. Everything else carries the `x-lookalyke-sandbox` header. */
const GLOBAL = /^\/(session|auth|account|people|invites|sandboxes|webhook-hosts|api-keys)(\/|$|\?)/;

export interface CallOptions {
  /** Which sandbox a sandbox-scoped route is about. Default: the one the dashboard is showing. */
  sandbox?: string | null;
  /** A 401 here is an answer (wrong password), not an expired session. */
  expect401?: boolean;
}

/** Wired by the store: who is the active sandbox, and what to do when a signed-in call comes back 401. */
export const hooks: { sandbox: () => string; unauthorized: () => void } = {
  sandbox: () => "",
  unauthorized: () => {},
};

export async function api<T = unknown>(method: string, path: string, body?: unknown, opts: CallOptions = {}): Promise<T> {
  const headers: Record<string, string> = { accept: "application/json" };
  if (body !== undefined) headers["content-type"] = "application/json";
  if (!GLOBAL.test(path)) {
    const sandbox = opts.sandbox === undefined ? hooks.sandbox() : opts.sandbox;
    if (sandbox) headers["x-lookalyke-sandbox"] = sandbox;
  }

  let res: Response;
  try {
    res = await fetch(API_BASE + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), credentials: "same-origin" });
  } catch {
    throw new ApiError("Couldn\u2019t reach Lookalyke. Is it still running?", 0);
  }

  const text = await res.text();
  let data: unknown = null;
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      data = null;
    }
  }

  if (!res.ok) {
    const obj = data && typeof data === "object" ? (data as Record<string, unknown>) : {};
    const message = typeof obj.error === "string" && obj.error ? obj.error : res.status === 401 ? "Sign in first." : `Lookalyke answered ${res.status}.`;
    if (res.status === 401 && !opts.expect401) hooks.unauthorized();
    throw new ApiError(message, res.status, obj);
  }
  // An answer that is not JSON means something else is on this address (a dev server's index.html, a proxy's error page).
  if (data === null && text) throw new ApiError("Whatever answered there isn\u2019t Lookalyke.", 502);
  return data as T;
}

export const get = <T = unknown>(path: string, opts?: CallOptions) => api<T>("GET", path, undefined, opts);
export const post = <T = unknown>(path: string, body: unknown = {}, opts?: CallOptions) => api<T>("POST", path, body, opts);
export const put = <T = unknown>(path: string, body: unknown = {}, opts?: CallOptions) => api<T>("PUT", path, body, opts);
export const patch = <T = unknown>(path: string, body: unknown = {}, opts?: CallOptions) => api<T>("PATCH", path, body, opts);
export const del = <T = unknown>(path: string, opts?: CallOptions) => api<T>("DELETE", path, undefined, opts);

export const seg = encodeURIComponent;
