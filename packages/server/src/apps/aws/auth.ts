/**
 * Who signed this request, and did they sign it right.
 *
 * Two kinds of credentials work:
 *   - the sandbox's own: access key id = its PUBLIC key (lk_public_...), secret access key = its SECRET key;
 *   - temporary ones this fake handed out (STS AssumeRole / AssumeRoleWithWebIdentity, Cognito identity pools'
 *     GetCredentialsForIdentity): their access key id carries the sandbox (`ASIA` + a Lookalyke token), their secret
 *     and session token are kept in the app's state, and a request with them must also carry `X-Amz-Security-Token`.
 *
 * Header-signed requests (`Authorization: AWS4-HMAC-SHA256 ...`) and presigned URLs (`X-Amz-Credential` in the query)
 * are both checked; so are the chunk signatures of a STREAMING-AWS4-HMAC-SHA256-PAYLOAD body.
 */
import type { Lk } from "../../define-app.js";
import { badSignature, malformed, missingAuth, skewed, unknownKey, type AwsErr, type Service } from "./errors.js";
import { amzDateMs, canonicalHeaders, canonicalQuery, canonicalUri, dechunk, EMPTY_SHA256, MAX_PRESIGN_SECONDS, parseAuthorization, parseCredential, sameHex, sha256Hex, sign, SKEW_MS, stringToSign, type Scope } from "./sigv4.js";

export interface TempCred {
  secret: string;
  token: string;
  expiresAt: number;
  /** What GetCallerIdentity says for these credentials. */
  arn: string;
  userId: string;
}

export interface AuthState {
  temp?: Record<string, TempCred>;
}

export type Verified =
  | { kind: "none"; body: Buffer }
  | { kind: "signed"; how: "header" | "query"; scope: Scope; body: Buffer; trailers: Record<string, string>; streaming: boolean; temp?: TempCred }
  | { kind: "error"; error: AwsErr };

const KEY_HINT = "Lookalyke: the access key id is the sandbox's public key (lk_public_...) and the secret access key is its secret key; Connect shows both.";

function credentialFor(lk: Lk<AuthState>, service: Service, id: string, token: string | null): { secret: string; temp?: TempCred } | AwsErr {
  if (id === lk.sandbox.publicKey) return { secret: lk.sandbox.secretKey };
  if (id === lk.sandbox.secretKey) return unknownKey(service, "That is the sandbox's SECRET key, sent in clear as the access key id. It belongs in the secret access key only; the access key id is the public key (lk_public_...).");
  const temp = lk.state.temp?.[id];
  if (!temp) return unknownKey(service, KEY_HINT);
  if (!token || token !== temp.token) return unknownKey(service, "These are temporary credentials: send their session token too (X-Amz-Security-Token).");
  if (temp.expiresAt <= Date.now()) {
    if (service === "s3") return { status: 400, code: "ExpiredToken", message: "The provided token has expired." };
    return { status: 403, code: service === "kms" || service.startsWith("cognito") ? "ExpiredTokenException" : "ExpiredToken", message: "The security token included in the request is expired" };
  }
  return { secret: temp.secret, temp };
}

/**
 * Check the request. `prefixes` are the paths this app may have been reached under (`/aws`, or a hosted copy's own
 * prefix); the client signed the full path, so each is tried.
 */
export function verify(req: Request, lk: Lk<AuthState>, service: Service, body: Buffer, prefixes: string[]): Verified {
  const url = new URL(req.url);
  const search = url.search.slice(1);
  const s3 = service === "s3";
  const now = Date.now();
  const auth = req.headers.get("authorization") ?? "";
  const query = url.searchParams.get("X-Amz-Credential");

  if (/^AWS4-HMAC-SHA256\s/i.test(auth)) {
    const a = parseAuthorization(auth);
    if (!a) return { kind: "error", error: malformed(service, "The authorization header is malformed: it needs Credential=<id>/<date>/<region>/<service>/aws4_request, SignedHeaders and Signature.") };
    const cred = credentialFor(lk, service, a.scope.accessKeyId, req.headers.get("x-amz-security-token"));
    if ("code" in cred) return { kind: "error", error: cred };
    const amzDate = req.headers.get("x-amz-date") ?? "";
    const t = amzDateMs(amzDate);
    if (!Number.isFinite(t)) return { kind: "error", error: malformed(service, "AWS authentication requires a valid x-amz-date header (yyyyMMdd'T'HHmmss'Z').") };
    if (amzDate.slice(0, 8) !== a.scope.date) return { kind: "error", error: malformed(service, `The authorization header is malformed; Invalid credential date. Date is not the same as X-Amz-Date: ${a.scope.date}.`) };
    if (Math.abs(now - t) > SKEW_MS) return { kind: "error", error: skewed(service, amzDate, new Date(now)) };
    if (!a.signedHeaders.includes("host")) return { kind: "error", error: malformed(service, "The host header must be signed.") };
    let payload: string;
    const sent = req.headers.get("x-amz-content-sha256");
    if (s3) {
      if (!sent) return { kind: "error", error: { status: 400, code: "InvalidRequest", message: "Missing required header for this request: x-amz-content-sha256" } };
      payload = sent;
      if (/^[0-9a-f]{64}$/.test(sent) && sha256Hex(body) !== sent) {
        return { kind: "error", error: { status: 400, code: "XAmzContentSHA256Mismatch", message: "The provided 'x-amz-content-sha256' header does not match what was computed.", extra: { ClientComputedContentSHA256: sent, S3ComputedContentSHA256: sha256Hex(body) } } };
      }
    } else payload = sha256Hex(body);
    const host = url.host;
    const headers = canonicalHeaders(req.headers, a.signedHeaders, host);
    let matched = false;
    let first = "";
    for (const p of prefixes) {
      const cr = [req.method, canonicalUri(p + url.pathname, s3), canonicalQuery(search), headers, a.signedHeaders.join(";"), payload].join("\n");
      const sts = stringToSign(amzDate, a.scope, cr);
      first ||= cr;
      if (sameHex(sign(cred.secret, a.scope, sts), a.signature)) {
        matched = true;
        break;
      }
    }
    if (!matched) return { kind: "error", error: badSignature(service, s3 ? { AWSAccessKeyId: a.scope.accessKeyId, StringToSign: stringToSign(amzDate, a.scope, first), SignatureProvided: a.signature, CanonicalRequest: first } : undefined) };
    let out = body;
    let trailers: Record<string, string> = {};
    const streaming = s3 && payload.startsWith("STREAMING-");
    if (streaming) {
      const signed = payload.startsWith("STREAMING-AWS4-HMAC-SHA256-PAYLOAD");
      const d = dechunk(body, signed ? { secret: cred.secret, scope: a.scope, amzDate, seed: a.signature } : undefined);
      if (d.error === "signature") return { kind: "error", error: badSignature(service) };
      if (d.error) return { kind: "error", error: { status: 400, code: "IncompleteBody", message: "The request body is not a well-formed aws-chunked body." } };
      const declared = req.headers.get("x-amz-decoded-content-length");
      if (declared && Number(declared) !== d.body.length) return { kind: "error", error: { status: 400, code: "IncompleteBody", message: "You did not provide the number of bytes specified by the x-amz-decoded-content-length header." } };
      out = d.body;
      trailers = d.trailers;
    }
    return { kind: "signed", how: "header", scope: a.scope, body: out, trailers, streaming, temp: cred.temp };
  }

  if (query) {
    const q = url.searchParams;
    const qErr = (message: string): Verified => ({ kind: "error", error: s3 ? { status: 400, code: "AuthorizationQueryParametersError", message } : malformed(service, message) });
    if (q.get("X-Amz-Algorithm") !== "AWS4-HMAC-SHA256") return qErr("X-Amz-Algorithm only supports \"AWS4-HMAC-SHA256\"");
    const scope = parseCredential(query);
    if (!scope) return qErr("Error parsing the X-Amz-Credential parameter; the Credential is mal-formed; expecting \"<YOUR-AKID>/YYYYMMDD/REGION/SERVICE/aws4_request\".");
    const cred = credentialFor(lk, service, scope.accessKeyId, q.get("X-Amz-Security-Token"));
    if ("code" in cred) return { kind: "error", error: cred };
    const amzDate = q.get("X-Amz-Date") ?? "";
    const t = amzDateMs(amzDate);
    if (!Number.isFinite(t)) return qErr("X-Amz-Date must be in the ISO8601 Long Format \"yyyyMMdd'T'HHmmss'Z'\"");
    const expires = Number(q.get("X-Amz-Expires") ?? "");
    if (!Number.isInteger(expires) || expires < 1) return qErr("X-Amz-Expires must be a positive whole number of seconds.");
    if (expires > MAX_PRESIGN_SECONDS) return qErr("X-Amz-Expires must be less than a week (in seconds) that is 604800");
    const signedHeaders = (q.get("X-Amz-SignedHeaders") ?? "").split(";").filter(Boolean);
    const signature = q.get("X-Amz-Signature") ?? "";
    if (!signedHeaders.includes("host") || !/^[0-9a-f]{64}$/.test(signature)) return qErr("Query-string authentication requires the X-Amz-SignedHeaders (with host) and X-Amz-Signature parameters.");
    if (now > t + expires * 1000) {
      const exp = new Date(t + expires * 1000).toISOString();
      return { kind: "error", error: s3 ? { status: 403, code: "AccessDenied", message: "Request has expired", extra: { "X-Amz-Expires": String(expires), Expires: exp, ServerTime: new Date(now).toISOString() } } : { status: 400, code: "RequestExpired", message: `Request has expired (it was good until ${exp}).` } };
    }
    if (t - now > SKEW_MS) return { kind: "error", error: s3 ? { status: 403, code: "AccessDenied", message: "Request is not valid yet" } : skewed(service, amzDate, new Date(now)) };
    const payload = s3 ? (q.get("X-Amz-Content-Sha256") ?? "UNSIGNED-PAYLOAD") : body.length ? sha256Hex(body) : EMPTY_SHA256;
    const headers = canonicalHeaders(req.headers, signedHeaders, url.host);
    let first = "";
    for (const p of prefixes) {
      const cr = [req.method, canonicalUri(p + url.pathname, s3), canonicalQuery(search, "X-Amz-Signature"), headers, signedHeaders.join(";"), payload].join("\n");
      first ||= cr;
      if (sameHex(sign(cred.secret, scope, stringToSign(amzDate, scope, cr)), signature)) return { kind: "signed", how: "query", scope, body, trailers: {}, streaming: false, temp: cred.temp };
    }
    return { kind: "error", error: badSignature(service, s3 ? { AWSAccessKeyId: scope.accessKeyId, StringToSign: stringToSign(amzDate, scope, first), SignatureProvided: signature, CanonicalRequest: first } : undefined) };
  }

  // The hosted UI takes Basic (client secret) and Bearer (an access token) for its own endpoints.
  if (auth && service !== "oauth") return { kind: "error", error: missingAuth(service, "Only AWS Signature Version 4 is accepted (Authorization: AWS4-HMAC-SHA256 ...).") };
  return { kind: "none", body };
}

/** Drop temporary credentials that have run out, so the state does not grow without end. */
export function pruneTemp(state: AuthState) {
  if (!state.temp) return;
  const now = Date.now();
  // Kept a day past their end, so a late request still hears "expired" rather than "unknown".
  for (const [k, v] of Object.entries(state.temp)) if (v.expiresAt + 86_400_000 <= now) delete state.temp[k];
}
