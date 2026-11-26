/** A small client for the dashboard API: a cookie jar, an optional admin token, JSON in and out. */
import crypto from "node:crypto";
import { expect } from "vitest";
import type { RunningServer } from "../src/index.js";
import { startTestServer } from "./helpers.js";

export interface Reply<T = any> {
  status: number;
  body: T;
  headers: Headers;
  /** Every Set-Cookie line of this answer, as sent. */
  setCookies: string[];
}

export function dash(srv: RunningServer, opts: { token?: string; sandbox?: string; origin?: string } = {}) {
  const jar = new Map<string, string>();
  const base = `${srv.url}/_lookalyke/api`;
  const call = async <T = any>(method: string, path: string, body?: unknown, extra: Record<string, string> = {}): Promise<Reply<T>> => {
    const headers: Record<string, string> = { ...extra };
    if (opts.token) headers.authorization = `Bearer ${opts.token}`;
    if (opts.sandbox) headers["x-lookalyke-sandbox"] = opts.sandbox;
    if (opts.origin) headers.origin = opts.origin;
    if (jar.size) headers.cookie = [...jar].map(([k, v]) => `${k}=${v}`).join("; ");
    let payload: string | undefined;
    if (body !== undefined) {
      payload = JSON.stringify(body);
      headers["content-type"] = "application/json";
    }
    const res = await fetch(`${base}${path}`, { method, headers, body: payload });
    const setCookies = res.headers.getSetCookie();
    for (const line of setCookies) {
      const [pair] = line.split(";");
      const i = pair!.indexOf("=");
      const name = pair!.slice(0, i);
      const value = pair!.slice(i + 1);
      if (/max-age=0/i.test(line) || value === "") jar.delete(name);
      else jar.set(name, value);
    }
    const text = await res.text();
    let parsed: any = text;
    try {
      parsed = text ? JSON.parse(text) : null;
    } catch {
      /* not JSON */
    }
    return { status: res.status, body: parsed, headers: res.headers, setCookies };
  };
  return {
    jar,
    get: <T = any>(path: string, extra?: Record<string, string>) => call<T>("GET", path, undefined, extra),
    post: <T = any>(path: string, body?: unknown, extra?: Record<string, string>) => call<T>("POST", path, body ?? {}, extra),
    put: <T = any>(path: string, body?: unknown) => call<T>("PUT", path, body ?? {}),
    patch: <T = any>(path: string, body?: unknown) => call<T>("PATCH", path, body ?? {}),
    del: <T = any>(path: string) => call<T>("DELETE", path),
  };
}

export type Dash = ReturnType<typeof dash>;

/* ---------------------------------------------------------------------------------------------------------------- */
/* A software passkey: enough of a WebAuthn authenticator to register and sign in, using only node:crypto.              */
/* ---------------------------------------------------------------------------------------------------------------- */

const b64u = (b: Buffer | Uint8Array) => Buffer.from(b).toString("base64url");
const sha256 = (b: Buffer | string) => crypto.createHash("sha256").update(b).digest();

/** The few CBOR shapes a registration needs: small ints, byte strings, text, arrays and maps. */
export function cbor(v: unknown): Buffer {
  const head = (major: number, n: number) => {
    if (n < 24) return Buffer.from([(major << 5) | n]);
    if (n < 256) return Buffer.from([(major << 5) | 24, n]);
    if (n < 65536) return Buffer.from([(major << 5) | 25, n >> 8, n & 255]);
    throw new Error("too big for this encoder");
  };
  if (typeof v === "number") return v >= 0 ? head(0, v) : head(1, -1 - v);
  if (typeof v === "string") return Buffer.concat([head(3, Buffer.byteLength(v)), Buffer.from(v)]);
  if (Buffer.isBuffer(v)) return Buffer.concat([head(2, v.length), v]);
  if (Array.isArray(v)) return Buffer.concat([head(4, v.length), ...v.map(cbor)]);
  if (v instanceof Map) return Buffer.concat([head(5, v.size), ...[...v].flatMap(([k, x]) => [cbor(k), cbor(x)])]);
  throw new Error("unsupported CBOR value");
}

export class SoftPasskey {
  readonly credentialId = crypto.randomBytes(32);
  private keys = crypto.generateKeyPairSync("ec", { namedCurve: "P-256" });
  counter = 0;

  constructor(private origin: string, private rpID: string) {}

  /** The answer a browser would send for `navigator.credentials.create` with these options. */
  register(options: { challenge: string }) {
    const jwk = this.keys.publicKey.export({ format: "jwk" });
    const cose = cbor(new Map<number, unknown>([[1, 2], [3, -7], [-1, 1], [-2, Buffer.from(jwk.x!, "base64url")], [-3, Buffer.from(jwk.y!, "base64url")]]));
    const idLen = Buffer.alloc(2);
    idLen.writeUInt16BE(this.credentialId.length);
    const counter = Buffer.alloc(4);
    const authData = Buffer.concat([sha256(this.rpID), Buffer.from([0x45]), counter, Buffer.alloc(16), idLen, this.credentialId, cose]); // user present, verified, with credential data
    const clientData = Buffer.from(JSON.stringify({ type: "webauthn.create", challenge: options.challenge, origin: this.origin, crossOrigin: false }));
    return {
      id: b64u(this.credentialId),
      rawId: b64u(this.credentialId),
      type: "public-key",
      response: { clientDataJSON: b64u(clientData), attestationObject: b64u(cbor(new Map<string, unknown>([["fmt", "none"], ["attStmt", new Map()], ["authData", authData]]))), transports: ["internal"] },
      clientExtensionResults: {},
      authenticatorAttachment: "platform",
    };
  }

  /** The answer for `navigator.credentials.get`. `tamper` signs the wrong thing. */
  assert(options: { challenge: string }, o: { tamper?: boolean; origin?: string } = {}) {
    const counter = Buffer.alloc(4);
    counter.writeUInt32BE(++this.counter);
    const authData = Buffer.concat([sha256(this.rpID), Buffer.from([0x05]), counter]);
    const clientData = Buffer.from(JSON.stringify({ type: "webauthn.get", challenge: options.challenge, origin: o.origin ?? this.origin, crossOrigin: false }));
    const signed = Buffer.concat([authData, sha256(clientData)]);
    const signature = crypto.sign("sha256", o.tamper ? Buffer.concat([signed, Buffer.from("x")]) : signed, this.keys.privateKey);
    return {
      id: b64u(this.credentialId),
      rawId: b64u(this.credentialId),
      type: "public-key",
      response: { clientDataJSON: b64u(clientData), authenticatorData: b64u(authData), signature: b64u(signature), userHandle: b64u(Buffer.from("someone")) },
      clientExtensionResults: {},
      authenticatorAttachment: "platform",
    };
  }
}

export const PASSWORD = "correct horse battery";

/** A copy that requires sign-in (as a public one does), with the owner made through first run. */
export async function withOwner(opts: Parameters<typeof startTestServer>[0] = {}) {
  const srv = await startTestServer({ requireSignIn: true, ...opts });
  const owner = dash(srv, { origin: srv.url });
  const r = await owner.post("/auth/first-run", { name: "Alex Morgan", email: "Alex@Example.com", password: PASSWORD });
  expect(r.status).toBe(200);
  return { srv, owner };
}

/** The Set-Cookie line for one cookie name, as sent. */
export const cookieLine = (r: { setCookies: string[] }, name: string) => r.setCookies.find((l) => l.startsWith(`${name}=`)) ?? "";
