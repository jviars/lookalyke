/**
 * Which AWS service a path is for, and how that service writes an error.
 *
 *   S3                    `<Error><Code/><Message/><RequestId/><HostId/></Error>` (application/xml); HEAD answers carry no body
 *   STS, IAM, SQS (Query) `<ErrorResponse><Error><Type>Sender</Type><Code/><Message/></Error><RequestId/></ErrorResponse>`
 *   SQS (JSON 1.0)        `{"__type": ..., "message": ...}` with `x-amzn-query-error: <Code>;Sender` (the SDK's query-compatible mode)
 *   KMS, Cognito          `{"__type": ..., "message": ...}` (application/x-amz-json-1.1) with `x-amzn-errortype`
 *   Cognito hosted UI     OAuth's `{"error": ..., "error_description": ...}`
 *
 * Status codes and codes come from the services' Common Errors pages (STS, SQS, KMS) where they list them; the S3 codes
 * (InvalidAccessKeyId, SignatureDoesNotMatch, AccessDenied, RequestTimeTooSkewed, AuthorizationQueryParametersError,
 * XAmzContentSHA256Mismatch, BadDigest) are S3's documented error codes, all 403 except the last three (400).
 */
import crypto from "node:crypto";
import { escapeXml } from "./util.js";

export type Service = "s3" | "sqs" | "sts" | "iam" | "kms" | "cognito-idp" | "cognito-identity" | "oauth";

/**
 * The other services' API calls are all POSTs to their path; anything else there (a `PUT /sqs` to make a bucket called
 * "sqs") is S3's, and S3 refuses that bucket name.
 */
export function serviceOf(subPath: string, method: string): Service {
  const first = subPath.split("/")[1] ?? "";
  const depth = subPath.split("/").filter(Boolean).length;
  if (first === "cognito-idp" && depth > 1) return "oauth";
  if (method !== "POST") return "s3";
  if (first === "sqs" || first === "sts" || first === "iam" || first === "kms" || first === "cognito-identity" || first === "cognito-idp") return first;
  return "s3";
}

/**
 * A POST to the app's root (`AWS_ENDPOINT_URL=<address>/aws`, one address for every service): which service it is
 * for, from the signature's credential scope, the JSON protocol's `X-Amz-Target`, or the Query protocol's API version.
 */
export function rootService(headers: Headers, body: string): Service | null {
  const scope = /Credential=[^/]+\/\d{8}\/[^/]+\/([a-z0-9-]+)\/aws4_request/.exec(headers.get("authorization") ?? "")?.[1];
  if (scope === "sqs" || scope === "sts" || scope === "iam" || scope === "kms" || scope === "cognito-idp" || scope === "cognito-identity") return scope;
  const target = headers.get("x-amz-target") ?? "";
  if (target.startsWith("AmazonSQS.")) return "sqs";
  if (target.startsWith("TrentService.")) return "kms";
  if (target.startsWith("AWSCognitoIdentityProviderService.")) return "cognito-idp";
  if (target.startsWith("AWSCognitoIdentityService.")) return "cognito-identity";
  const version = new URLSearchParams(body).get("Version");
  if (version === "2011-06-15") return "sts";
  if (version === "2010-05-08") return "iam";
  if (version === "2012-11-05") return "sqs";
  return null;
}

/** The name AWS gives the service in Activity sentences and the Saved data tab. */
export const SERVICE_NAMES: Record<Service, string> = { s3: "S3", sqs: "SQS", sts: "STS", iam: "IAM", kms: "KMS", "cognito-idp": "Cognito", "cognito-identity": "Cognito identity pools", oauth: "Cognito" };

export const requestId = () => crypto.randomBytes(8).toString("hex").toUpperCase();
const hostId = () => crypto.randomBytes(32).toString("base64");

export interface AwsErr {
  status: number;
  code: string;
  message: string;
  /** More S3 error elements (StringToSign, Expires, ServerTime ...). */
  extra?: Record<string, string>;
}

export function render(service: Service, method: string, contentType: string, e: AwsErr): Response {
  const rid = requestId();
  if (service === "s3") {
    const headers = { "content-type": "application/xml", "x-amz-request-id": rid, "x-amz-id-2": hostId() };
    if (method === "HEAD") return new Response(null, { status: e.status, headers });
    const extra = Object.entries(e.extra ?? {})
      .map(([k, v]) => `<${k}>${escapeXml(v)}</${k}>`)
      .join("");
    return new Response(`<?xml version="1.0" encoding="UTF-8"?>\n<Error><Code>${escapeXml(e.code)}</Code><Message>${escapeXml(e.message)}</Message>${extra}<RequestId>${rid}</RequestId><HostId>${hostId()}</HostId></Error>`, { status: e.status, headers });
  }
  if (service === "oauth") {
    return new Response(JSON.stringify({ error: e.code, error_description: e.message }), { status: e.status, headers: { "content-type": "application/json;charset=UTF-8" } });
  }
  const sqsJson = service === "sqs" && /application\/x-amz-json-1\.0/i.test(contentType);
  if (service === "sts" || service === "iam" || (service === "sqs" && !sqsJson)) {
    const xml = `<?xml version="1.0" encoding="UTF-8"?>\n<ErrorResponse><Error><Type>${e.status >= 500 ? "Receiver" : "Sender"}</Type><Code>${escapeXml(e.code)}</Code><Message>${escapeXml(e.message)}</Message></Error><RequestId>${rid}</RequestId></ErrorResponse>`;
    return new Response(xml, { status: e.status, headers: { "content-type": "text/xml", "x-amzn-requestid": rid } });
  }
  const headers: Record<string, string> = {
    "content-type": sqsJson ? "application/x-amz-json-1.0" : "application/x-amz-json-1.1",
    "x-amzn-requestid": rid,
    "x-amzn-errortype": e.code,
  };
  if (sqsJson) headers["x-amzn-query-error"] = `${e.code};${e.status >= 500 ? "Receiver" : "Sender"}`;
  return new Response(JSON.stringify({ __type: e.code, message: e.message }), { status: e.status, headers });
}

const json11 = (s: Service) => s === "kms" || s === "cognito-idp" || s === "cognito-identity";

/** An access key id that is not this sandbox's. */
export function unknownKey(service: Service, hint: string): AwsErr {
  if (service === "s3") return { status: 403, code: "InvalidAccessKeyId", message: `The AWS Access Key Id you provided does not exist in our records. ${hint}` };
  if (json11(service)) return { status: 403, code: "UnrecognizedClientException", message: `The security token included in the request is invalid. ${hint}` };
  if (service === "oauth") return { status: 401, code: "invalid_client", message: hint };
  return { status: 403, code: "InvalidClientTokenId", message: `The security token included in the request is invalid. ${hint}` };
}

/** No signature at all where one is needed. */
export function missingAuth(service: Service, hint: string): AwsErr {
  if (service === "s3") return { status: 403, code: "AccessDenied", message: `Access Denied. ${hint}` };
  if (json11(service)) return { status: 400, code: "MissingAuthenticationTokenException", message: `Missing Authentication Token. ${hint}` };
  if (service === "oauth") return { status: 400, code: "invalid_request", message: hint };
  return { status: 403, code: "MissingAuthenticationToken", message: `Request is missing Authentication Token. ${hint}` };
}

/** The signature we calculated is not the one sent. */
export function badSignature(service: Service, extra?: Record<string, string>): AwsErr {
  const message = "The request signature we calculated does not match the signature you provided. Check your AWS Secret Access Key and signing method. Consult the service documentation for details.";
  if (service === "s3") return { status: 403, code: "SignatureDoesNotMatch", message, extra };
  if (json11(service)) return { status: 400, code: "InvalidSignatureException", message };
  return { status: 403, code: "SignatureDoesNotMatch", message };
}

/** A header-signed request more than 15 minutes off the server's clock. */
export function skewed(service: Service, amzDate: string, now: Date): AwsErr {
  if (service === "s3") return { status: 403, code: "RequestTimeTooSkewed", message: "The difference between the request time and the current time is too large.", extra: { RequestTime: amzDate, ServerTime: now.toISOString(), MaxAllowedSkewMilliseconds: "900000" } };
  // Common Errors (STS, SQS): RequestExpired, 400.
  return { status: 400, code: "RequestExpired", message: `Request has expired: the date stamp ${amzDate} is more than 15 minutes from the server time ${now.toISOString()}.` };
}

export function malformed(service: Service, message: string): AwsErr {
  if (service === "s3") return { status: 400, code: "AuthorizationHeaderMalformed", message };
  return { status: json11(service) ? 403 : 400, code: "IncompleteSignature", message };
}

/** For Lookalyke's own refusals (app turned off, Break things): a code each service uses for that status. */
export function forStatus(service: Service, status: number, message: string): AwsErr {
  const s3: Record<number, string> = { 400: "InvalidRequest", 401: "AccessDenied", 403: "AccessDenied", 404: "NotFound", 409: "OperationAborted", 413: "EntityTooLarge", 429: "SlowDown", 500: "InternalError", 503: "ServiceUnavailable" };
  const query: Record<number, string> = { 400: "InvalidParameterValue", 401: "NotAuthorized", 403: "AccessDenied", 404: "NotFound", 413: "RequestEntityTooLarge", 429: "Throttling", 500: "InternalFailure", 503: "ServiceUnavailable" };
  const json: Record<number, string> = { 400: "ValidationException", 401: "NotAuthorized", 403: "AccessDeniedException", 404: "ResourceNotFoundException", 413: "RequestEntityTooLargeException", 429: "ThrottlingException", 500: "InternalFailure", 503: "ServiceUnavailable" };
  const oauth: Record<number, string> = { 401: "invalid_client", 429: "temporarily_unavailable", 503: "temporarily_unavailable" };
  const table = service === "s3" ? s3 : service === "oauth" ? oauth : json11(service) ? json : query;
  const fallback = service === "s3" ? (status >= 500 ? "InternalError" : "InvalidRequest") : service === "oauth" ? (status >= 500 ? "server_error" : "invalid_request") : status >= 500 ? "InternalFailure" : json11(service) ? "ValidationException" : "InvalidParameterValue";
  return { status, code: table[status] ?? fallback, message };
}
