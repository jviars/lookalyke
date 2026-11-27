/**
 * Pieces the two hand-shaped sign-in providers share (Microsoft here, Apple in ../apple): the id-token signing key,
 * signing and checking JWTs with node:crypto, the OIDC hashes, and how the browser is sent back to the app.
 *
 * The signing key. Both plugins sign id tokens with a key made when the process starts, so every restart would make
 * every token an app holds unverifiable. Here each sandbox's RSA key is DERIVED from its secret key (HMAC-SHA256 as a
 * deterministic generator, then the usual search for two 1024-bit primes), so it is the same after a restart, a reset or
 * a seed load, and nobody without the secret key can make it. Its public half is what the keys documents serve.
 *
 * Why derived rather than stored: the keys documents (`/discovery/v2.0/keys`, Apple's `/auth/keys`) are fetched with no
 * key and, for Apple and Microsoft's `common` endpoint, nothing that says which sandbox they are for. Real Apple serves
 * every key it signs with from one address; so does this, by listing the public key of every sandbox (see `allSandboxes`).
 * That needs each sandbox's key without reading its saved state, which a derivation gives.
 *
 * Nothing here writes a sandbox's secret key anywhere; only keys derived from it through HMAC leave this file.
 */
import crypto from "node:crypto";
import { esc } from "../kit.js";

export const b64url = (b: Buffer | string) => Buffer.from(b).toString("base64url");
const fromB64url = (s: string) => Buffer.from(s, "base64url");

/* ------------------------------------------------------------------ */
/* Deterministic keys                                                  */
/* ------------------------------------------------------------------ */

/** An endless stream of bytes from a seed (HMAC-SHA256 in counter mode). */
function stream(seed: string, label: string) {
  let counter = 0;
  return (n: number): Buffer => {
    const parts: Buffer[] = [];
    let have = 0;
    while (have < n) {
      const block = crypto.createHmac("sha256", seed).update(`${label}:${counter++}`).digest();
      parts.push(block);
      have += block.length;
    }
    return Buffer.concat(parts).subarray(0, n);
  };
}

const big = (b: Buffer) => BigInt(`0x${b.toString("hex") || "0"}`);
const bytes = (n: bigint, len?: number) => {
  let hex = n.toString(16);
  if (hex.length % 2) hex = `0${hex}`;
  const b = Buffer.from(hex, "hex");
  return len && b.length < len ? Buffer.concat([Buffer.alloc(len - b.length), b]) : b;
};
const mod = (a: bigint, m: bigint) => ((a % m) + m) % m;
function invert(a: bigint, m: bigint): bigint {
  let [r0, r1] = [mod(a, m), m];
  let [s0, s1] = [1n, 0n];
  while (r1) {
    const q = r0 / r1;
    [r0, r1] = [r1, r0 - q * r1];
    [s0, s1] = [s1, s0 - q * s1];
  }
  return mod(s0, m);
}
const SMALL_PRIMES = (() => {
  const out: bigint[] = [];
  for (let n = 3; out.length < 300; n += 2) if (out.every((p) => BigInt(n) % p !== 0n)) out.push(BigInt(n));
  return out;
})();

const E = 65537n;
function primeFrom(next: (n: number) => Buffer): bigint {
  for (;;) {
    const b = Buffer.from(next(128));
    b[0]! |= 0xc0; // the top two bits set, so p*q is a full 2048 bits
    b[127]! |= 1;
    const p = big(b);
    if (SMALL_PRIMES.some((s) => p % s === 0n)) continue;
    if ((p - 1n) % E === 0n) continue;
    if (crypto.checkPrimeSync(p, { checks: 40 })) return p;
  }
}

export interface SigningKey {
  kid: string;
  privateKey: crypto.KeyObject;
  /** The public half as a JWK (kty, n, e). */
  publicJwk: { kty: "RSA"; n: string; e: string };
}

const rsaCache = new Map<string, SigningKey>();

/**
 * The sandbox's RS256 id-token key for one app (`label` keeps Apple's and Microsoft's apart). The same secret key always
 * gives the same key; it is computed once per process.
 */
export function rsaKeyFor(secretKey: string, label: string, kid: (publicJwk: { n: string; e: string }) => string): SigningKey {
  const cacheKey = `${label}\u0000${secretKey}`;
  const hit = rsaCache.get(cacheKey);
  if (hit) return hit;
  const next = stream(secretKey, `lookalyke ${label} id-token signing key`);
  let p = primeFrom(next);
  let q = primeFrom(next);
  if (p < q) [p, q] = [q, p];
  const n = p * q;
  const phi = (p - 1n) * (q - 1n);
  const d = invert(E, phi);
  const jwk = { kty: "RSA" as const, n: b64url(bytes(n)), e: b64url(bytes(E)), d: b64url(bytes(d)), p: b64url(bytes(p)), q: b64url(bytes(q)), dp: b64url(bytes(d % (p - 1n))), dq: b64url(bytes(d % (q - 1n))), qi: b64url(bytes(invert(q, p))) };
  const key: SigningKey = { kid: kid(jwk), privateKey: crypto.createPrivateKey({ key: jwk, format: "jwk" }), publicJwk: { kty: "RSA", n: jwk.n, e: jwk.e } };
  rsaCache.set(cacheKey, key);
  return key;
}

const P256_N = 0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551n;

/** A P-256 key made from a seed: d = HMAC stream mod (n - 1) + 1. */
export function p256From(seed: string, label: string): { privateKey: crypto.KeyObject; publicKey: crypto.KeyObject; jwk: { kty: "EC"; crv: "P-256"; x: string; y: string } } {
  const d = mod(big(stream(seed, label)(48)), P256_N - 1n) + 1n;
  const ecdh = crypto.createECDH("prime256v1");
  ecdh.setPrivateKey(bytes(d, 32));
  const pub = ecdh.getPublicKey();
  const x = b64url(pub.subarray(1, 33));
  const y = b64url(pub.subarray(33, 65));
  const privateKey = crypto.createPrivateKey({ key: { kty: "EC", crv: "P-256", x, y, d: b64url(bytes(d, 32)) }, format: "jwk" });
  return { privateKey, publicKey: crypto.createPublicKey(privateKey), jwk: { kty: "EC", crv: "P-256", x, y } };
}

/* ------------------------------------------------------------------ */
/* JWTs                                                                */
/* ------------------------------------------------------------------ */

export function signRs256(key: SigningKey, claims: Record<string, unknown>, header: Record<string, unknown> = {}): string {
  const head = b64url(JSON.stringify({ typ: "JWT", alg: "RS256", kid: key.kid, ...header }));
  const body = b64url(JSON.stringify(claims));
  const sig = crypto.sign("RSA-SHA256", Buffer.from(`${head}.${body}`), key.privateKey);
  return `${head}.${body}.${b64url(sig)}`;
}

export interface DecodedJwt {
  header: Record<string, any>;
  payload: Record<string, any>;
  signingInput: string;
  signature: Buffer;
}

/** Split and parse a compact JWS without checking it. */
export function decodeJwt(token: string): DecodedJwt | null {
  const parts = token.split(".");
  if (parts.length !== 3) return null;
  try {
    const header = JSON.parse(fromB64url(parts[0]!).toString("utf8"));
    const payload = JSON.parse(fromB64url(parts[1]!).toString("utf8"));
    if (!header || typeof header !== "object" || !payload || typeof payload !== "object") return null;
    return { header, payload, signingInput: `${parts[0]}.${parts[1]}`, signature: fromB64url(parts[2]!) };
  } catch {
    return null;
  }
}

/** ES256: the signature is the 64-byte r||s form JWS uses. */
export function verifyEs256(jwt: DecodedJwt, publicKey: crypto.KeyObject): boolean {
  if (jwt.signature.length !== 64) return false;
  try {
    return crypto.verify("sha256", Buffer.from(jwt.signingInput), { key: publicKey, dsaEncoding: "ieee-p1363" }, jwt.signature);
  } catch {
    return false;
  }
}

/** OIDC's at_hash / c_hash for RS256: the left half of the SHA-256 of the value, base64url. */
export const halfHash = (value: string) => b64url(crypto.createHash("sha256").update(value, "ascii").digest().subarray(0, 16));

/* ------------------------------------------------------------------ */
/* Which sandboxes exist (for the keys documents)                       */
/* ------------------------------------------------------------------ */

let known: Array<{ id: string; secretKey: string; publicKey: string }> = [];
/** Remember the sandbox list the pipeline hands `open.sandboxId`, for a keys document that lists every sandbox's key. */
export function noteSandboxes(list: Array<{ id: string; secretKey: string; publicKey: string }>) {
  known = list;
}
/** The sandboxes seen so far (empty until a keyless request has come in). */
export const knownSandboxes = () => known;
/** Every sandbox the server has, as of the last keyless request (always at least the one answering). */
export function allSandboxes(current: { id: string; secretKey: string; publicKey: string }) {
  return known.some((s) => s.id === current.id) ? known : [current, ...known];
}

/* ------------------------------------------------------------------ */
/* Sending the browser back                                            */
/* ------------------------------------------------------------------ */

const PAGE = `:root{color-scheme:light dark;--bg:#f4f1ea;--card:#fffdf8;--ink:#1f1d19;--mute:#6b665c;--line:#d9d3c5;--accent:#b4531a}
@media(prefers-color-scheme:dark){:root{--bg:#16150f;--card:#1f1d16;--ink:#f1ede2;--mute:#a49d8c;--line:#37342a;--accent:#e08a4b}}
body{margin:0;min-height:100vh;display:grid;place-items:center;padding:24px;background:var(--bg);color:var(--ink);font:15px/1.5 ui-sans-serif,system-ui,-apple-system,"Segoe UI",sans-serif}
main{max-width:420px;background:var(--card);border:1px solid var(--line);border-radius:14px;padding:20px 18px}
p{margin:0 0 12px;color:var(--mute)}b{color:var(--accent)}button{font:inherit;padding:8px 16px;border-radius:9px;border:1px solid var(--accent);background:var(--accent);color:#fff;cursor:pointer}`;

/**
 * `response_mode=form_post`: a page that POSTs the answer to the app's redirect address as a form, by itself (with a
 * button for a browser without script). Labelled as Lookalyke's, like the sign-in card.
 */
export function formPostPage(service: string, action: string, fields: Record<string, string | undefined>): Response {
  const hidden = Object.entries(fields)
    .filter(([, v]) => v !== undefined && v !== "")
    .map(([k, v]) => `<input type="hidden" name="${esc(k)}" value="${esc(v)}">`)
    .join("");
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex, nofollow"><title>Lookalyke · fake ${esc(service)} sign-in</title><style>${PAGE}</style></head>
<body><main><p>Lookalyke · <b>fake ${esc(service)} sign-in</b></p><p>Sending you back to the app…</p>
<form method="post" action="${esc(action)}">${hidden}<noscript><button type="submit">Continue</button></noscript></form></main>
<script>document.forms[0].submit()</script></body></html>`;
  return new Response(html, { status: 200, headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "x-frame-options": "DENY", "content-security-policy": "frame-ancestors 'none'", "referrer-policy": "no-referrer" } });
}

/** Send the sign-in's answer back the way the app asked: in the query, the fragment, or as a posted form. */
export function deliver(service: string, mode: string, redirectUri: string, params: Record<string, string | undefined>): Response {
  if (mode === "form_post") return formPostPage(service, redirectUri, params);
  const u = new URL(redirectUri);
  const clean = Object.entries(params).filter((e): e is [string, string] => e[1] !== undefined && e[1] !== "");
  if (mode === "fragment") u.hash = new URLSearchParams(clean).toString();
  else for (const [k, v] of clean) u.searchParams.set(k, v);
  return new Response(null, { status: 302, headers: { location: u.toString(), "cache-control": "no-store" } });
}

/* ------------------------------------------------------------------ */
/* Calling the plugin from a middleware                                */
/* ------------------------------------------------------------------ */

/**
 * emulate's router is Hono-like but a middleware never sees the answer of what runs after it, so a middleware that
 * needs the plugin's answer calls the router again with a request marked here, which goes straight through.
 */
const inner = new WeakSet<Request>();
/** Call the router with a request that goes straight through this file's middlewares. */
export const callInner = (app: any, req: Request): Promise<Response> => {
  inner.add(req);
  return app.fetch(req);
};
export const isInner = (c: any) => inner.has(c.req.raw);
export async function through(app: any, c: any, body?: string | null): Promise<Response> {
  const req = new Request(c.req.url, { method: c.req.method, headers: c.req.raw.headers, body: c.req.method === "GET" || c.req.method === "HEAD" ? undefined : (body ?? (await c.req.raw.clone().text())) });
  inner.add(req);
  return app.fetch(req);
}
