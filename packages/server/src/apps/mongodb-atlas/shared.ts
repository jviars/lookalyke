/**
 * MongoDB Atlas pieces: ids, the error body, resource versions, HTTP Digest, and the service-account client id.
 */
import crypto from "node:crypto";
import type { Lk } from "../../define-app.js";
import { emulateState } from "../../emulate-adapter.js";
import { deriveHex } from "../../ids.js";
import { same } from "../kit.js";

export interface SaToken {
  clientId: string;
  /** Milliseconds since the epoch. */
  expiresAt: number;
}
export const atlasState = () => ({ ...emulateState(), seed: null as string | null, saTokens: {} as Record<string, SaToken>, orgName: "Maple Ridge Builders" });
export type AtlasState = ReturnType<typeof atlasState>;

/** The organization's id: a 24-hex ObjectId made from the sandbox's PUBLIC key. */
export const orgIdFor = (publicKey: string) => deriveHex(`atlas-org:${publicKey}`, 24);
/** The service account's client id, in Atlas's shape (`mdb_sa_id_` and an ObjectId), made from the PUBLIC key. */
export const serviceAccountIdFor = (publicKey: string) => `mdb_sa_id_${deriveHex(`atlas-sa:${publicKey}`, 24)}`;

/* ------------------------------------------------------------------ */
/* Errors                                                              */
/* ------------------------------------------------------------------ */

const REASONS: Record<number, string> = { 400: "Bad Request", 401: "Unauthorized", 402: "Payment Required", 403: "Forbidden", 404: "Not Found", 405: "Method Not Allowed", 406: "Not Acceptable", 409: "Conflict", 410: "Gone", 429: "Too Many Requests", 500: "Internal Server Error", 503: "Service Unavailable" };
export const reasonFor = (status: number) => REASONS[status] ?? (status >= 500 ? "Internal Server Error" : "Bad Request");

/** Atlas's error body: { detail, error, errorCode, parameters, reason } (the ApiError schema of its OpenAPI description). */
export function atlasError(status: number, errorCode: string, detail: string, parameters: unknown[] = [], headers: Record<string, string> = {}) {
  return new Response(JSON.stringify({ detail, error: status, errorCode, parameters, reason: reasonFor(status) }), { status, headers: { "content-type": "application/json", ...headers } });
}

/* ------------------------------------------------------------------ */
/* Resource versions                                                   */
/* ------------------------------------------------------------------ */

/** The resource versions Atlas has released (github.com/mongodb/openapi, openapi/v2/versions.json). */
export const RELEASED = ["2023-01-01", "2023-02-01", "2023-10-01", "2023-11-15", "2024-05-30", "2024-08-05", "2024-10-23", "2024-11-13", "2025-02-19", "2025-03-12"];

/** Which versions each endpoint this fake answers has, per Atlas's OpenAPI description. */
export function versionsFor(method: string, path: string): string[] {
  if (/^\/api\/atlas\/v2\/groups\/[^/]+\/clusters(\/[^/]+)?$/.test(path)) {
    if (method === "DELETE") return ["2023-01-01", "2023-02-01"];
    if (method === "POST" || method === "PATCH") return ["2023-01-01", "2023-02-01", "2024-08-05", "2024-10-23"];
    return ["2023-01-01", "2023-02-01", "2024-08-05"];
  }
  if (method === "GET" && path === "/api/atlas/v2/orgs") return ["2023-01-01", "preview"];
  return ["2023-01-01"];
}

/**
 * The version a request asked for, resolved for this endpoint: the newest the endpoint has on or before the date asked
 * for. A missing Accept header, a malformed one, or a date Atlas never released is 406 INVALID_VERSION_DATE, as is a date
 * before the endpoint's first version.
 */
export function resolveVersion(accept: string | null, method: string, path: string): string | null {
  const asked = [...(accept ?? "").matchAll(/application\/vnd\.atlas\.(\d{4}-\d{2}-\d{2}|preview)\+json/g)].map((m) => m[1]!);
  const have = versionsFor(method, path);
  for (const v of asked) {
    if (v === "preview") {
      if (have.includes("preview")) return "preview";
      continue;
    }
    if (!RELEASED.includes(v)) continue;
    const ok = have.filter((h) => h !== "preview" && h <= v).sort();
    if (ok.length) return ok[ok.length - 1]!;
  }
  return null;
}

export const versionError = () => atlasError(406, "INVALID_VERSION_DATE", "Invalid accept header or version date.");

/* ------------------------------------------------------------------ */
/* HTTP Digest (RFC 7616), as Atlas API keys use it                    */
/* ------------------------------------------------------------------ */

export const REALM = "MMS Public API";
const NONCE_KEY = crypto.randomBytes(32);
const NONCE_TTL_MS = 5 * 60 * 1000;

/**
 * A stateless nonce: when it was made and an HMAC of that with a key this process keeps, so any nonce this process
 * handed out can be checked without remembering it, and expires after five minutes (a restart makes old ones stale).
 */
export function makeNonce(now = Date.now()): string {
  const ts = now.toString(16);
  return Buffer.from(`${ts}:${crypto.createHmac("sha256", NONCE_KEY).update(ts).digest("hex").slice(0, 32)}`).toString("base64");
}
function nonceState(nonce: string, now = Date.now()): "ok" | "stale" | "bad" {
  const dec = Buffer.from(nonce, "base64").toString("utf8");
  const [ts, mac] = dec.split(":");
  if (!ts || !mac || !same(mac, crypto.createHmac("sha256", NONCE_KEY).update(ts).digest("hex").slice(0, 32))) return "bad";
  return now - parseInt(ts, 16) > NONCE_TTL_MS ? "stale" : "ok";
}

/** The challenge Atlas sends with a 401 (`WWW-Authenticate: Digest realm="MMS Public API", ...`). */
export const challenge = (stale = false) => `Digest realm="${REALM}", domain="", nonce="${makeNonce()}", algorithm=MD5, qop="auth", stale=${stale ? "true" : "false"}`;

export function parseDigest(header: string): Record<string, string> | null {
  const m = /^Digest\s+(.*)$/is.exec(header);
  if (!m) return null;
  const out: Record<string, string> = {};
  for (const p of m[1]!.matchAll(/([a-zA-Z0-9_-]+)\s*=\s*(?:"((?:[^"\\]|\\.)*)"|([^,\s]*))/g)) out[p[1]!.toLowerCase()] = (p[2] ?? p[3] ?? "").replace(/\\(.)/g, "$1");
  return out;
}

/**
 * Check a Digest `Authorization` header: the username is the sandbox's public key, the password its secret key, the
 * response hash RFC 7616's (qop=auth, MD5 or SHA-256), over this request's method and URI.
 */
export function checkDigest(lk: Lk<any>, header: string, method: string, uri: string): "ok" | "stale" | "bad" {
  const d = parseDigest(header);
  if (!d || d.username !== lk.sandbox.publicKey || d.realm !== REALM || !d.nonce || !d.response || !d.uri) return "bad";
  const alg = (d.algorithm ?? "MD5").toUpperCase();
  const hash = alg === "MD5" ? "md5" : alg === "SHA-256" ? "sha256" : null;
  if (!hash) return "bad";
  const h = (s: string) => crypto.createHash(hash).update(s).digest("hex");
  // The URI the client signed must be this request's (its path and query, or the absolute form).
  const signed = d.uri.replace(/^https?:\/\/[^/]+/i, "");
  if (signed !== uri) return "bad";
  const ha1 = h(`${d.username}:${REALM}:${lk.sandbox.secretKey}`);
  const ha2 = h(`${method}:${d.uri}`);
  const qop = d.qop;
  const expect = qop === "auth" ? h(`${ha1}:${d.nonce}:${d.nc ?? ""}:${d.cnonce ?? ""}:auth:${ha2}`) : qop ? null : h(`${ha1}:${d.nonce}:${ha2}`);
  if (!expect || !same(expect, d.response.toLowerCase())) return "bad";
  return nonceState(d.nonce);
}
