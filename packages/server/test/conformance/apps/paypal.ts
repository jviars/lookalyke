/**
 * PayPal, checked against PayPal's own OpenAPI descriptions (github.com/paypal/paypal-rest-api-specifications,
 * Apache-2.0), pinned to one commit: Orders v2, Payments v2 and Webhooks v1.
 */
import type { AppConformance, Issue, ResponseSeen, SpecSource } from "../types.js";

const PAYPAL_SHA = "90e8041ffe02d80c452d2b476bedd59a8d219bdc";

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

const pp = (name: string, file: string, version: string): SpecSource => ({
  name,
  url: `https://raw.githubusercontent.com/paypal/paypal-rest-api-specifications/${PAYPAL_SHA}/openapi/${file}.json`,
  version: `${version} (${PAYPAL_SHA.slice(0, 12)})`,
  license: "Apache-2.0",
  transform: dropBrokenPatterns,
});

export const ordersSpec = pp("paypal-orders", "checkout_orders_v2", "Orders v2 2.32");
export const paymentsSpec = pp("paypal-payments", "payments_payment_v2", "Payments v2 2.12");
export const webhooksSpec = pp("paypal-webhooks", "notifications_webhooks_v1", "Webhooks v1 1.11");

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
    { op: /^GET \/v1\/notifications\/certs\/CERT-LK-[^/]+$/, issue: /^unmatched$/, why: "Lookalyke publishes a local certificate for verifying its fake PayPal webhook signatures." },
  ],
};

export default paypal;
