/**
 * AWS Signature Version 4, checked the way AWS checks it.
 *
 * The access key id is the sandbox's PUBLIC key (it travels in clear on every request) and the secret access key is
 * the sandbox's SECRET key, which never travels: the client signs with it and we sign again with it and compare.
 *
 * Sources: "Create a signed AWS API request" (docs.aws.amazon.com/IAM/latest/UserGuide/reference_sigv-create-signed-request.html):
 * the canonical request is method, canonical URI, canonical query string (names and values URI-encoded one by one,
 * sorted after encoding; a name with no value is `name=`), canonical headers (lowercase names, trimmed values), the
 * signed header list and the payload hash; the signing key is HMAC chained over date, region, service, "aws4_request".
 * S3 signs the path as sent; every other service signs it normalized and encoded once more (the AWS SDKs' signer,
 * @smithy/signature-v4 `uriEscapePath`). The 15-minute window is the Common Errors pages' "RequestExpired: ... more than
 * 15 minutes after the date stamp ... or more than 15 minutes in the future".
 * Streaming bodies (aws-chunked) follow "Checking object integrity: uploading" in the S3 user guide.
 */
import crypto from "node:crypto";

export const ALGORITHM = "AWS4-HMAC-SHA256";
export const SKEW_MS = 15 * 60_000;
export const MAX_PRESIGN_SECONDS = 604_800;
export const EMPTY_SHA256 = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";

export const sha256Hex = (data: string | Buffer) => crypto.createHash("sha256").update(data).digest("hex");
const hmac = (key: Buffer | string, data: string) => crypto.createHmac("sha256", key).update(data).digest();

export function signingKey(secret: string, date: string, region: string, service: string): Buffer {
  return hmac(hmac(hmac(hmac(`AWS4${secret}`, date), region), service), "aws4_request");
}

/** RFC 3986 encoding as SigV4 wants it: everything but A-Z a-z 0-9 - _ . ~ */
export const uriEncode = (s: string) => encodeURIComponent(s).replace(/[!'()*]/g, (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`);

const safeDecode = (s: string) => {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
};

/** The canonical query string, from the query as sent (`search` without the "?"), leaving out `omit`. */
export function canonicalQuery(search: string, omit?: string): string {
  if (!search) return "";
  const pairs: Array<[string, string]> = [];
  for (const part of search.split("&")) {
    if (!part) continue;
    const i = part.indexOf("=");
    const k = safeDecode(i < 0 ? part : part.slice(0, i));
    const v = i < 0 ? "" : safeDecode(part.slice(i + 1));
    if (omit && k === omit) continue;
    pairs.push([uriEncode(k), uriEncode(v)]);
  }
  pairs.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0));
  return pairs.map(([k, v]) => `${k}=${v}`).join("&");
}

/** The canonical URI: S3 as sent; other services normalized and encoded once more (the SDK signer's `uriEscapePath`). */
export function canonicalUri(path: string, s3: boolean): string {
  if (s3) return path || "/";
  const segs: string[] = [];
  for (const seg of path.split("/")) {
    if (!seg || seg === ".") continue;
    if (seg === "..") segs.pop();
    else segs.push(seg);
  }
  const norm = `${path.startsWith("/") ? "/" : ""}${segs.join("/")}${segs.length && path.endsWith("/") ? "/" : ""}`;
  return uriEncode(norm).replace(/%2F/g, "/") || "/";
}

export interface Scope {
  accessKeyId: string;
  date: string;
  region: string;
  service: string;
}

export function parseCredential(cred: string): Scope | null {
  const p = cred.split("/");
  if (p.length !== 5 || p[4] !== "aws4_request" || !/^\d{8}$/.test(p[1]!)) return null;
  return { accessKeyId: p[0]!, date: p[1]!, region: p[2]!, service: p[3]! };
}

export interface AuthHeader {
  scope: Scope;
  signedHeaders: string[];
  signature: string;
}

/** `AWS4-HMAC-SHA256 Credential=<id>/<date>/<region>/<service>/aws4_request, SignedHeaders=a;b, Signature=<hex>` */
export function parseAuthorization(value: string): AuthHeader | null {
  const m = /^AWS4-HMAC-SHA256\s+(.*)$/i.exec(value.trim());
  if (!m) return null;
  const parts: Record<string, string> = {};
  for (const kv of m[1]!.split(/\s*,\s*/)) {
    const i = kv.indexOf("=");
    if (i > 0) parts[kv.slice(0, i).trim()] = kv.slice(i + 1).trim();
  }
  const scope = parts.Credential ? parseCredential(parts.Credential) : null;
  if (!scope || !parts.SignedHeaders || !/^[0-9a-f]{64}$/.test(parts.Signature ?? "")) return null;
  return { scope, signedHeaders: parts.SignedHeaders.split(";"), signature: parts.Signature! };
}

/** `20261127T211018Z` -> ms since the epoch, or NaN. */
export function amzDateMs(d: string | null | undefined): number {
  const m = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/.exec(d ?? "");
  return m ? Date.UTC(+m[1]!, +m[2]! - 1, +m[3]!, +m[4]!, +m[5]!, +m[6]!) : NaN;
}

export function canonicalHeaders(headers: Headers, names: string[], host: string): string {
  return names
    .map((n) => {
      const raw = n === "host" ? (headers.get("host") ?? host) : (headers.get(n) ?? "");
      return `${n}:${raw.trim().replace(/\s+/g, " ")}\n`;
    })
    .join("");
}

export function stringToSign(amzDate: string, scope: Scope, canonicalRequest: string): string {
  return [ALGORITHM, amzDate, `${scope.date}/${scope.region}/${scope.service}/aws4_request`, sha256Hex(canonicalRequest)].join("\n");
}

export function sign(secret: string, scope: Scope, toSign: string): string {
  return crypto.createHmac("sha256", signingKey(secret, scope.date, scope.region, scope.service)).update(toSign).digest("hex");
}

export function sameHex(a: string, b: string): boolean {
  const x = Buffer.from(a, "utf8");
  const y = Buffer.from(b, "utf8");
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

/* ------------------------------------------------------------------ */
/* aws-chunked bodies                                                  */
/* ------------------------------------------------------------------ */

export interface Dechunked {
  body: Buffer;
  trailers: Record<string, string>;
  /** Why it could not be read or its chunk signatures did not match, if so. */
  error?: "malformed" | "signature";
}

/**
 * Read an `aws-chunked` body: `{hex-size}[;chunk-signature=<sig>]\r\n{bytes}\r\n ... 0[;chunk-signature=<sig>]\r\n`
 * then any trailer lines (`x-amz-checksum-crc32:<base64>`, and `x-amz-trailer-signature:<sig>` when signed) and a blank
 * line. With `signed`, each chunk's signature is checked in a chain from the request's own signature:
 * "AWS4-HMAC-SHA256-PAYLOAD" \n date \n scope \n previous \n sha256("") \n sha256(chunk); the trailer's is
 * "AWS4-HMAC-SHA256-TRAILER" \n date \n scope \n previous \n sha256(trailer lines).
 */
export function dechunk(raw: Buffer, signed?: { secret: string; scope: Scope; amzDate: string; seed: string }): Dechunked {
  const out: Buffer[] = [];
  const trailers: Record<string, string> = {};
  let pos = 0;
  let prev = signed?.seed ?? "";
  const key = signed ? signingKey(signed.secret, signed.scope.date, signed.scope.region, signed.scope.service) : null;
  const scopeStr = signed ? `${signed.scope.date}/${signed.scope.region}/${signed.scope.service}/aws4_request` : "";
  const lineEnd = () => raw.indexOf("\r\n", pos);
  for (;;) {
    const e = lineEnd();
    if (e < 0) return { body: Buffer.concat(out), trailers, error: "malformed" };
    const header = raw.subarray(pos, e).toString("latin1");
    pos = e + 2;
    const [sizeHex, ...ext] = header.split(";");
    const size = parseInt(sizeHex!.trim(), 16);
    if (!Number.isFinite(size) || size < 0) return { body: Buffer.concat(out), trailers, error: "malformed" };
    const chunk = raw.subarray(pos, pos + size);
    if (chunk.length !== size) return { body: Buffer.concat(out), trailers, error: "malformed" };
    if (key) {
      const sig = ext.map((x) => x.trim()).find((x) => x.startsWith("chunk-signature="))?.slice("chunk-signature=".length) ?? "";
      const want = crypto.createHmac("sha256", key).update(["AWS4-HMAC-SHA256-PAYLOAD", signed!.amzDate, scopeStr, prev, EMPTY_SHA256, sha256Hex(chunk)].join("\n")).digest("hex");
      if (!sameHex(sig, want)) return { body: Buffer.concat(out), trailers, error: "signature" };
      prev = want;
    }
    pos += size;
    if (size === 0) break;
    out.push(chunk);
    if (raw.subarray(pos, pos + 2).toString("latin1") !== "\r\n") return { body: Buffer.concat(out), trailers, error: "malformed" };
    pos += 2;
  }
  // Trailer lines until a blank one (or the end).
  const rest = raw.subarray(pos).toString("latin1");
  const lines: string[] = [];
  let trailerSig = "";
  for (const line of rest.split(/\r?\n/)) {
    if (!line) continue;
    const i = line.indexOf(":");
    if (i < 0) continue;
    const name = line.slice(0, i).trim().toLowerCase();
    const value = line.slice(i + 1).trim();
    if (name === "x-amz-trailer-signature") trailerSig = value;
    else {
      trailers[name] = value;
      lines.push(`${name}:${value}\n`);
    }
  }
  if (key && trailerSig) {
    const want = crypto.createHmac("sha256", key).update(["AWS4-HMAC-SHA256-TRAILER", signed!.amzDate, scopeStr, prev, sha256Hex(lines.join(""))].join("\n")).digest("hex");
    if (!sameHex(trailerSig, want)) return { body: Buffer.concat(out), trailers, error: "signature" };
  }
  return { body: Buffer.concat(out), trailers };
}

/**
 * Sign a request the way `curl --aws-sigv4 "aws:amz:<region>:<service>" --user "<id>:<secret>"` and the AWS SDKs do,
 * for Lookalyke's own callers (Connect's try-it runner): returns the headers to send (x-amz-date,
 * x-amz-content-sha256 and Authorization; host is signed but left for the HTTP client to send).
 */
export function signRequest(o: { method: string; url: string; headers?: Record<string, string>; body?: string | Buffer; accessKeyId: string; secret: string; region: string; service: string; now?: Date }): Record<string, string> {
  const u = new URL(o.url);
  const amzDate = (o.now ?? new Date()).toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");
  const scope: Scope = { accessKeyId: o.accessKeyId, date: amzDate.slice(0, 8), region: o.region, service: o.service };
  const payload = sha256Hex(o.body ?? "");
  const out: Record<string, string> = { ...(o.headers ?? {}), "x-amz-date": amzDate, "x-amz-content-sha256": payload };
  const all = new Headers(out);
  all.set("host", u.host);
  const names = [...new Set([...all.keys()].map((k) => k.toLowerCase()))].sort();
  const cr = [o.method.toUpperCase(), canonicalUri(u.pathname, o.service === "s3"), canonicalQuery(u.search.slice(1)), canonicalHeaders(all, names, u.host), names.join(";"), payload].join("\n");
  out.authorization = `${ALGORITHM} Credential=${o.accessKeyId}/${scope.date}/${scope.region}/${scope.service}/aws4_request, SignedHeaders=${names.join(";")}, Signature=${sign(o.secret, scope, stringToSign(amzDate, scope, cr))}`;
  return out;
}
