/**
 * Okta pieces every file here uses: the ids a sandbox owns, Okta's error body, and the sandbox's signing key.
 */
import crypto from "node:crypto";
import type { Lk } from "../../define-app.js";
import { emulateState } from "../../emulate-adapter.js";
import { deriveHex, randomBase62 } from "../../ids.js";

export interface EventHook {
  id: string;
  name: string;
  status: "ACTIVE" | "INACTIVE";
  verificationStatus: "UNVERIFIED" | "VERIFIED";
  events: string[];
  uri: string;
  headers: Array<{ key: string; value: string }>;
  authKey: string | null;
  /** The secret the hook's Authorization header carries. Never returned by the API (Okta leaves `value` out too). */
  authValue: string | null;
  created: string;
  lastUpdated: string;
  createdBy: string;
}

export interface SigningKey {
  kid: string;
  privateJwk: Record<string, string>;
  publicJwk: Record<string, string>;
}

export const oktaState = () => ({ ...emulateState(), seed: null as string | null, eventHooks: [] as EventHook[], signing: null as SigningKey | null });
export type OktaState = ReturnType<typeof oktaState>;

/* ------------------------------------------------------------------ */
/* Ids                                                                 */
/* ------------------------------------------------------------------ */

/**
 * The sandbox's OIDC app, and so its client id: Okta's shape (`0oa` + 17 characters, 20 in all, the app's own id), made
 * from the sandbox's PUBLIC key. Every other app made in the sandbox shares its first eight characters after `0oa`, so a
 * browser request that carries only a client id still says which sandbox it is for.
 */
export const clientIdFor = (publicKey: string) => `0oa${deriveHex(`okta-client:${publicKey}`, 17)}`;
const appPrefix = (publicKey: string) => clientIdFor(publicKey).slice(0, 11);
export const newAppId = (publicKey: string) => `${appPrefix(publicKey)}${deriveHex(crypto.randomBytes(16).toString("hex"), 9)}`;
export const belongsTo = (clientId: string, publicKey: string) => clientId.length === 20 && clientId.startsWith(appPrefix(publicKey));
/** The org's id (`00o...`), as the System Log and id tokens name it. */
export const orgIdFor = (publicKey: string) => `00o${deriveHex(`okta-org:${publicKey}`, 17)}`;
/** Okta's error id is "oae" and random characters. */
export const errorId = () => `oae${randomBase62(19)}`;

/* ------------------------------------------------------------------ */
/* Errors                                                              */
/* ------------------------------------------------------------------ */

/** Okta's management API error body (developer.okta.com/docs/reference/error-codes). */
export function oktaErrorBody(errorCode: string, errorSummary: string, errorCauses: Array<{ errorSummary: string }> = []) {
  return { errorCode, errorSummary, errorLink: errorCode, errorId: errorId(), errorCauses };
}
export const oktaError = (status: number, errorCode: string, errorSummary: string, errorCauses: Array<{ errorSummary: string }> = [], headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(oktaErrorBody(errorCode, errorSummary, errorCauses)), { status, headers: { "content-type": "application/json", ...headers } });

/** The code and summary Okta gives each status (E0000011 for a token it doesn't know, E0000047 for too many calls). */
export function codeForStatus(status: number): [string, string] {
  if (status === 400) return ["E0000001", "Api validation failed"];
  if (status === 401) return ["E0000011", "Invalid token provided"];
  if (status === 403) return ["E0000006", "You do not have permission to perform the requested action"];
  if (status === 404) return ["E0000007", "Not found: Resource not found"];
  if (status === 405) return ["E0000022", "The endpoint does not support the provided HTTP method"];
  if (status === 429) return ["E0000047", "API call exceeded rate limit due to too many requests."];
  return ["E0000009", "Internal Server Error"];
}

/** Okta's rate-limit headers: the limit, what is left of it, and when it resets (seconds since the epoch). */
export const rateLimitHeaders = (limit: number, remaining: number) => ({
  "x-rate-limit-limit": String(limit),
  "x-rate-limit-remaining": String(remaining),
  "x-rate-limit-reset": String(Math.floor(Date.now() / 1000) + 60),
});

/** OAuth endpoints answer RFC 6749's { error, error_description }. */
export const oauthError = (status: number, error: string, description: string, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify({ error, error_description: description }), { status, headers: { "content-type": "application/json", ...headers } });

/* ------------------------------------------------------------------ */
/* Signing                                                             */
/* ------------------------------------------------------------------ */

const b64url = (b: Buffer | string) => Buffer.from(b).toString("base64url");

/**
 * The sandbox's id-token signing key (RS256), made once and kept in its saved state, so tokens signed before a restart
 * still verify after it. Keys that carry no API key (discovery, JWKS) are answered for the main sandbox; every key this
 * process has seen is listed there too, so an id token from any sandbox verifies against the one JWKS address.
 */
const seen = new Map<string, Record<string, string>>();

export function signingKey(lk: Lk<OktaState>): SigningKey {
  const st = lk.state;
  if (!st.signing) {
    const { privateKey, publicKey } = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
    const publicJwk = publicKey.export({ format: "jwk" }) as Record<string, string>;
    const kid = crypto.createHash("sha256").update(`${publicJwk.n}`).digest("base64url").slice(0, 43);
    st.signing = { kid, privateJwk: privateKey.export({ format: "jwk" }) as Record<string, string>, publicJwk };
  }
  seen.set(st.signing.kid, st.signing.publicJwk);
  return st.signing;
}

export function jwks(lk: Lk<OktaState>) {
  const own = signingKey(lk);
  const keys = [own.kid, ...[...seen.keys()].filter((k) => k !== own.kid)].map((kid) => {
    const j = kid === own.kid ? own.publicJwk : seen.get(kid)!;
    return { kty: "RSA", alg: "RS256", kid, use: "sig", e: j.e, n: j.n };
  });
  return { keys };
}

export function signJwt(lk: Lk<OktaState>, claims: Record<string, unknown>): string {
  const key = signingKey(lk);
  const head = b64url(JSON.stringify({ kid: key.kid, alg: "RS256" }));
  const body = b64url(JSON.stringify(claims));
  const sig = crypto.sign("RSA-SHA256", Buffer.from(`${head}.${body}`), crypto.createPrivateKey({ key: key.privateJwk as any, format: "jwk" }));
  return `${head}.${body}.${b64url(sig)}`;
}

export function decodeJwt(jwt: string): { header: Record<string, any>; payload: Record<string, any> } | null {
  try {
    const [h, p] = jwt.split(".");
    return { header: JSON.parse(Buffer.from(h ?? "", "base64url").toString("utf8")), payload: JSON.parse(Buffer.from(p ?? "", "base64url").toString("utf8")) };
  } catch {
    return null;
  }
}

/** Check a JWT's RS256/RS384/RS512 signature against a list of public JWKs (a client's private_key_jwt assertion). */
export function verifyJwt(jwt: string, keys: Array<Record<string, any>>): boolean {
  const parts = jwt.split(".");
  if (parts.length !== 3) return false;
  const d = decodeJwt(jwt);
  const alg = String(d?.header.alg ?? "");
  const hash = ({ RS256: "RSA-SHA256", RS384: "RSA-SHA384", RS512: "RSA-SHA512" } as Record<string, string>)[alg];
  if (!hash) return false;
  const candidates = d?.header.kid ? keys.filter((k) => !k.kid || k.kid === d.header.kid) : keys;
  for (const k of candidates) {
    try {
      const pub = crypto.createPublicKey({ key: { kty: k.kty, n: k.n, e: k.e } as any, format: "jwk" });
      if (crypto.verify(hash, Buffer.from(`${parts[0]}.${parts[1]}`), pub, Buffer.from(parts[2]!, "base64url"))) return true;
    } catch {
      /* not a usable key */
    }
  }
  return false;
}

export const atHash = (accessToken: string) => b64url(crypto.createHash("sha256").update(accessToken).digest().subarray(0, 16));

/** Scopes Okta's management API checks for an OAuth access token: `okta.<resource>.read` or `.manage` (manage covers read). */
export function requiredScope(method: string, path: string): string | null {
  const m = /^\/api\/v1\/(users|groups|apps|authorizationServers|eventHooks)(\/|$)/.exec(path);
  if (!m) return null;
  if (path === "/api/v1/users/me") return "okta.users.read.self";
  return `okta.${m[1]}.${method === "GET" || method === "HEAD" ? "read" : "manage"}`;
}
export function hasScope(granted: string[], need: string): boolean {
  if (granted.includes(need)) return true;
  if (need.endsWith(".read") && granted.includes(need.replace(/\.read$/, ".manage"))) return true;
  if (need === "okta.users.read.self") return granted.some((s) => s === "okta.users.read" || s === "okta.users.manage" || s === "okta.users.manage.self");
  return false;
}
