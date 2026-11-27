/**
 * Pieces every part of the Google fake shares: which part answers a path, Google's error shapes, the saved state, and
 * a handful of small helpers.
 *
 * Google is ONE app made of six parts (the dashboard shows them as a submenu): Sign-in, Calendar, Drive, Gmail, Gemini
 * and Maps. The pipeline asks `partOf` before anything else, so each part has its own on/off switch, request counts and
 * Break things settings.
 */
import type { Context } from "hono";
import { json } from "../../define-app.js";
import { emulateState } from "../../emulate-adapter.js";
import { deriveHex } from "../../ids.js";

export type GooglePartId = "signin" | "calendar" | "drive" | "gmail" | "gemini" | "maps";

export const PART_LABEL: Record<GooglePartId, string> = { signin: "Sign-in", calendar: "Calendar", drive: "Drive", gmail: "Gmail", gemini: "Gemini", maps: "Maps" };

/** Which part answers this path (relative to /google). */
export function partOf(path: string): GooglePartId | undefined {
  if (/^\/(o\/oauth2\/|oauth2\/|token$|revoke$|tokeninfo$|userinfo$|v1\/userinfo$|photo\/|\.well-known\/openid-configuration$)/.test(path)) return "signin";
  if (/^\/(calendar\/|discovery\/v1\/apis\/calendar\/)/.test(path)) return "calendar";
  if (/^\/(drive\/|upload\/drive\/|discovery\/v1\/apis\/drive\/)/.test(path)) return "drive";
  if (/^\/(gmail\/|upload\/gmail\/|discovery\/v1\/apis\/gmail\/)/.test(path)) return "gmail";
  if (/^\/(v1beta\/|v1alpha\/|upload\/v1beta\/|v1\/models)/.test(path)) return "gemini";
  if (/^\/(maps\/api\/|v1\/places|directions\/v2:|distancematrix\/v2:)/.test(path)) return "maps";
  return undefined;
}

/** The OAuth client id the dashboard's Connect panel shows for a sandbox. The formula is part of the contract. */
export const clientIdFor = (publicKey: string) => `lookalyke-${deriveHex(publicKey, 12)}.apps.googleusercontent.com`;

/* ------------------------------------------------------------------ */
/* Errors                                                              */
/* ------------------------------------------------------------------ */

const STATUS_NAME: Record<number, string> = {
  400: "INVALID_ARGUMENT",
  401: "UNAUTHENTICATED",
  403: "PERMISSION_DENIED",
  404: "NOT_FOUND",
  405: "METHOD_NOT_ALLOWED",
  409: "ABORTED",
  410: "NOT_FOUND",
  412: "FAILED_PRECONDITION",
  413: "INVALID_ARGUMENT",
  429: "RESOURCE_EXHAUSTED",
  499: "CANCELLED",
  500: "INTERNAL",
  501: "UNIMPLEMENTED",
  502: "UNAVAILABLE",
  503: "UNAVAILABLE",
  504: "DEADLINE_EXCEEDED",
};
const REASON: Record<number, string> = { 400: "badRequest", 401: "authError", 403: "forbidden", 404: "notFound", 409: "conflict", 410: "deleted", 412: "conditionNotMet", 429: "rateLimitExceeded", 500: "backendError", 502: "backendError", 503: "backendError", 504: "backendError" };

export function statusName(status: number): string {
  return STATUS_NAME[status] ?? (status >= 500 ? "INTERNAL" : "INVALID_ARGUMENT");
}

export interface ErrorOpts {
  reason?: string;
  details?: unknown[];
  status?: string;
  location?: string;
  locationType?: string;
  /** The text of `errors[0]` when it differs from the top-level message ("Invalid Credentials"). */
  itemMessage?: string;
  /**
   * The newer APIs (Gemini, Places (New), Routes) answer the plain Cloud error, {error:{code,message,status,details}},
   * without the `errors` array the older googleapis.com APIs (Calendar, Drive, Gmail, OAuth2) add.
   */
  modern?: boolean;
}

/** Google's error body: {error:{code,message,errors:[{message,domain,reason}],status}}, or without `errors` when modern. */
export function googleErrorBody(status: number, message: string, opts: ErrorOpts = {}) {
  const reason = opts.reason ?? REASON[status] ?? "backendError";
  return {
    error: {
      code: status,
      message,
      ...(opts.modern ? {} : { errors: [{ message: opts.itemMessage ?? message, domain: "global", reason, ...(opts.location ? { location: opts.location, locationType: opts.locationType ?? "parameter" } : {}) }] }),
      status: opts.status ?? statusName(status),
      ...(opts.details ? { details: opts.details } : {}),
    },
  };
}

export const gErr = (status: number, message: string, opts: ErrorOpts = {}) => json(googleErrorBody(status, message, opts), status);
/** The plain Cloud error the newer APIs answer (Gemini, Places (New), Routes). */
export const cloudErr = (status: number, message: string, opts: ErrorOpts = {}) => gErr(status, message, { ...opts, modern: true });

/** ErrorInfo, the detail Google attaches to say why (https://cloud.google.com/apis/design/errors#error_info). */
export const errorInfo = (reason: string, service: string, metadata: Record<string, string> = {}) => ({ "@type": "type.googleapis.com/google.rpc.ErrorInfo", reason, domain: "googleapis.com", metadata: { service, ...metadata } });

/** The legacy Maps web services answer HTTP 200 with a `status` field, and an `error_message` when it is not OK. */
export function legacyStatusFor(status: number): string {
  if (status === 429) return "OVER_QUERY_LIMIT";
  if (status === 400 || status === 413) return "INVALID_REQUEST";
  if (status >= 500) return "UNKNOWN_ERROR";
  return "REQUEST_DENIED";
}

/** An empty-but-well-shaped legacy Maps answer carrying a failure. */
export function legacyFailure(path: string, status: string, message: string) {
  const base: Record<string, unknown> = { status, error_message: message };
  if (/\/geocode\//.test(path)) return { ...base, results: [] };
  if (/\/directions\//.test(path)) return { ...base, geocoded_waypoints: [], routes: [] };
  if (/\/distancematrix\//.test(path)) return { ...base, destination_addresses: [], origin_addresses: [], rows: [] };
  if (/\/place\/autocomplete\//.test(path)) return { ...base, predictions: [] };
  if (/\/place\/details\//.test(path)) return { ...base, html_attributions: [] };
  if (/\/place\/findplacefromtext\//.test(path)) return { ...base, candidates: [] };
  if (/\/place\//.test(path)) return { ...base, html_attributions: [], results: [] };
  return { ...base, results: [] };
}

/** The path relative to /google, from a request that still carries the prefix (what `error()` is given). */
export const subPathOf = (c: Context) => new URL(c.req.url).pathname.replace(/^\/google(?=\/|$)/, "") || "/";

/* ------------------------------------------------------------------ */
/* State                                                               */
/* ------------------------------------------------------------------ */

export interface GoogleUser {
  sub: string;
  email: string;
  name: string;
  given_name: string;
  family_name: string;
  /** Google Workspace domain (the `hd` claim); absent for plain accounts. */
  hd?: string | null;
}

export interface CodeRecord {
  email: string;
  scope: string[];
  redirectUri: string;
  clientId: string;
  nonce: string | null;
  challenge: string | null;
  method: string | null;
  offline: boolean;
  createdAt: number;
}
export interface AccessRecord {
  email: string;
  scope: string[];
  clientId: string;
  issuedAt: number;
  expiresAt: number;
  refresh: string | null;
}
export interface RefreshRecord {
  email: string;
  scope: string[];
  clientId: string;
  issuedAt: number;
  revoked?: boolean;
}

export interface GeoHit {
  lat: number;
  lng: number;
  formatted: string;
  placeId: string;
  types: string[];
  components: Array<{ long_name: string; short_name: string; types: string[] }>;
  locationType: string;
  /** A business or landmark name, when the hit is a place and not just an address. */
  name?: string;
  /** The id of the seeded place this hit came from (details, hours and ratings live there). */
  poi?: string;
}

export interface GoogleState extends ReturnType<typeof emulateState> {
  /** The sandbox's test users: the sign-in page lists them, and each has its own mailbox, calendar and Drive. */
  users: GoogleUser[];
  oauth: { codes: Record<string, CodeRecord>; access: Record<string, AccessRecord>; refresh: Record<string, RefreshRecord> };
  /** This sandbox's id-token signing key (RS256), made on first use. */
  signing: { kid: string; privateJwk: Record<string, unknown>; publicJwk: Record<string, unknown> } | null;
  /** Addresses Maps has already answered, so asking again gives the same coordinates and place id. */
  geocodeCache: Record<string, GeoHit>;
  /** Set by the seed; read the first time the Calendar/Drive/Gmail emulator is built. */
  seed: { name: string; at: number } | null;
}

export const numericSub = (email: string) => {
  const h = deriveHex(`sub:${email}`, 40);
  let digits = "";
  for (const ch of h) digits += (parseInt(ch, 16) % 10).toString();
  return `1${digits.slice(0, 20)}`;
};

export function makeUser(email: string, name?: string): GoogleUser {
  const lower = email.trim().toLowerCase();
  const local = lower.split("@")[0] ?? lower;
  const nice = name ?? local.split(/[._+-]+/).filter(Boolean).map((w) => w[0]!.toUpperCase() + w.slice(1)).join(" ") ?? local;
  const parts = nice.split(/\s+/);
  const domain = lower.split("@")[1] ?? "";
  return { sub: numericSub(lower), email: lower, name: nice, given_name: parts[0] ?? nice, family_name: parts.slice(1).join(" "), hd: /^(gmail|googlemail)\.com$/.test(domain) ? null : domain };
}

export const defaultUsers = (): GoogleUser[] => [makeUser("dana@example.com", "Dana Whitfield"), makeUser("alex@example.com", "Alex Morgan")];

export const googleState = (): GoogleState => ({
  ...emulateState(),
  users: defaultUsers(),
  oauth: { codes: {}, access: {}, refresh: {} },
  signing: null,
  geocodeCache: {},
  seed: null,
});

export const googleSettings = () => ({
  /** Who the sandbox's secret key acts as when it is used on its own for Calendar, Drive and Gmail. */
  defaultUser: "dana@example.com",
  /** Turn off to let any sign-in token call anything (real Google checks the scopes it was given). */
  checkScopes: true,
  /** Redirect addresses the sign-in page accepts. Empty means any web address is accepted. */
  redirectUris: [] as string[],
});

/* ------------------------------------------------------------------ */
/* Small helpers                                                       */
/* ------------------------------------------------------------------ */

export const esc = (s: unknown) =>
  String(s ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");

export function parseJson(s: string | null | undefined): any {
  if (!s) return null;
  try {
    return JSON.parse(s);
  } catch {
    return null;
  }
}

export const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
export const curly = (s: string) => `\u201c${s}\u201d`;

export const G = "https://www.googleapis.com/auth/";
export const SCOPE_ALIASES: Record<string, string> = { email: `${G}userinfo.email`, profile: `${G}userinfo.profile` };

/** The scopes as Google reports them: short forms of email and profile become their full names, no repeats. */
export function normalizeScopes(list: string[]): string[] {
  const out: string[] = [];
  for (const s of list) {
    const full = SCOPE_ALIASES[s] ?? s;
    if (!out.includes(full)) out.push(full);
  }
  return out;
}

export const splitScopes = (s: string | null | undefined) => (s ?? "").split(/[\s,]+/).filter(Boolean);

/** Does a token carry at least one of the scopes a call accepts? */
export function hasAnyScope(have: string[], accepted: string[]): boolean {
  return accepted.some((s) => have.includes(s.startsWith("http") ? s : s === "openid" ? s : `${G}${s}`));
}

/* ------------------------------------------------------------------ */
/* The `fields` parameter                                              */
/* ------------------------------------------------------------------ */

export interface FieldMask {
  all: boolean;
  kids: Record<string, FieldMask>;
}

/** `files(id,name),nextPageToken` and `a/b,c(d)` the way Google's partial responses read them. */
export function parseFields(src: string): FieldMask {
  let i = 0;
  const list = (): FieldMask => {
    const m: FieldMask = { all: false, kids: {} };
    while (i < src.length) {
      const path: string[] = [];
      let name = "";
      let sub: FieldMask | null = null;
      while (i < src.length && src[i] !== "," && src[i] !== ")") {
        if (src[i] === "/") {
          path.push(name.trim());
          name = "";
          i++;
        } else if (src[i] === "(") {
          i++;
          sub = list();
        } else name += src[i++];
      }
      if (name.trim()) path.push(name.trim());
      let node = m;
      for (const seg of path.slice(0, -1)) node = node.kids[seg] ??= { all: false, kids: {} };
      const last = path[path.length - 1];
      if (last === "*") node.all = true;
      else if (last) {
        const kid = (node.kids[last] ??= { all: false, kids: {} });
        if (!sub) kid.all = true;
        else {
          kid.kids = { ...kid.kids, ...sub.kids };
          kid.all ||= sub.all;
        }
      }
      if (src[i] === ",") i++;
      else if (src[i] === ")") {
        i++;
        break;
      }
    }
    return m;
  };
  return list();
}

export function applyFields(value: any, mask: FieldMask): any {
  if (mask.all) return value;
  if (Array.isArray(value)) return value.map((v) => applyFields(v, mask));
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, kid] of Object.entries(mask.kids)) if (k in value) out[k] = applyFields(value[k], kid);
    return out;
  }
  return value;
}
