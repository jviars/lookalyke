/**
 * PayPal, checked against the OpenAPI descriptions its developer site serves beside each API reference
 * (https://developer.paypal.com/api/<api>/<version>/schema.json): Orders v2, Payments v2 and Webhooks v1.
 * They are published unversioned, so `version` records each one's `info.version` and the day it was downloaded; the
 * download is kept in test/conformance/.cache. (github.com/paypal/paypal-rest-api-specifications has the same files
 * under Apache-2.0 but stopped at Orders 2.32 in April 2026; the site is at 2.36.)
 */
import type { AppConformance, Issue, ResponseSeen, SpecSource } from "../types.js";

const DOWNLOADED = "downloaded 2026-11-27";

/**
 * A few `pattern`s in PayPal's descriptions (the email address one, two invoice/description ones) are not valid
 * ECMA-262 regular expressions in Unicode mode (stray escapes such as `\!`), which JSON Schema requires, so any schema
 * that holds an email address cannot be compiled. Those patterns, and only those, are dropped.
 */
function dropBrokenPatterns(node: any): any {
  if (Array.isArray(node)) node.forEach(dropBrokenPatterns);
  else if (node && typeof node === "object") {
    if (typeof node.pattern === "string") {
      try {
        new RegExp(node.pattern, "u");
      } catch {
        delete node.pattern;
      }
    }
    for (const v of Object.values(node)) dropBrokenPatterns(v);
  }
  return node;
}

const pp = (name: string, api: string, version: string): SpecSource => ({
  name,
  url: `https://developer.paypal.com/api/${api}/schema.json`,
  version: `${version} (${DOWNLOADED})`,
  license: "PayPal's published API description (Apache-2.0 in its GitHub mirror)",
  transform: dropBrokenPatterns,
});

export const ordersSpec = pp("paypal-orders", "orders/v2", "Orders v2 2.36");
export const paymentsSpec = pp("paypal-payments", "payments/v2", "Payments v2 2.12");
export const webhooksSpec = pp("paypal-webhooks", "webhooks/v1", "Webhooks v1 1.11");

// The OAuth token response is described separately from Orders and Payments.
// https://developer.paypal.com/api/rest/authentication/
function checkToken(e: ResponseSeen): Issue[] | null {
  if (e.method !== "POST" || e.path !== "/v1/oauth2/token") return null;
  let body: Record<string, unknown>;
  try {
    body = JSON.parse(e.resBody ?? "");
    if (!body || typeof body !== "object" || Array.isArray(body)) throw new Error();
  } catch {
    return [{ where: "", message: "PayPal's token endpoint returns a JSON object" }];
  }
  if (e.status >= 400) {
    return typeof body.error === "string" && typeof body.error_description === "string"
      ? []
      : [{ where: "", message: "OAuth errors must supply error and error_description" }];
  }
  const issues: Issue[] = [];
  for (const field of ["scope", "access_token", "app_id", "nonce"]) {
    if (typeof body[field] !== "string" || !body[field]) issues.push({ where: `/${field}`, message: "must be a non-empty string" });
  }
  if (body.token_type !== "Bearer") issues.push({ where: "/token_type", message: "must be Bearer" });
  if (typeof body.expires_in !== "number" || !Number.isInteger(body.expires_in) || body.expires_in <= 0) {
    issues.push({ where: "/expires_in", message: "must be a positive integer in seconds" });
  }
  if (e.status !== 200) issues.push({ where: "", message: "a successful OAuth token request returns HTTP 200" });
  return issues;
}

const paypal: AppConformance = {
  app: "paypal",
  check: checkToken,
  specs: [
    { source: ordersSpec, match: (e) => e.path.startsWith("/v2/checkout/") },
    { source: paymentsSpec, match: (e) => e.path.startsWith("/v2/payments/") },
    { source: webhooksSpec, match: (e) => e.path.startsWith("/v1/notifications/") && !e.path.startsWith("/v1/notifications/certs/") },
  ],
  allowed: [
    { op: /^(GET|POST) \/checkoutnow$/, issue: /^unmatched$/, why: "Lookalyke serves a local buyer approval page outside the PayPal REST API." },
    { op: "GET /v1/identity/oauth2/userinfo", issue: /^unmatched$/, why: "Log in with PayPal's guide documents this call (GET /v1/identity/oauth2/userinfo?schema=paypalv1.1); the Identity description on the developer site covers only the OpenID Connect variant, /v1/identity/openidconnect/userinfo. paypal.test.ts asserts the answer." },
    { op: /^GET \/v1\/notifications\/certs\/CERT-LK-[^/]+$/, issue: /^unmatched$/, why: "Lookalyke publishes a local certificate for verifying its fake PayPal webhook signatures." },
  ],
};

export default paypal;
