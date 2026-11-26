/**
 * Stripe, checked against Stripe's own OpenAPI description (github.com/stripe/openapi, MIT), pinned to one commit.
 */
import { Spec } from "../spec.js";
import type { AppConformance, Issue, WebhookSeen } from "../types.js";

// "Update OpenAPI for 2026-11-18.endive": the release the fake (and stripe-node v23) answers as. The legacy
// openapi/spec3.json stopped at 2026-09-30.endive; latest/openapi.spec3.json carries info.version 2026-11-18.endive.
const STRIPE_SHA = "0f6d4dfafe157c10df393ce8a27d00b186ab3955";

export const stripeSpec = {
  name: "stripe",
  url: `https://raw.githubusercontent.com/stripe/openapi/${STRIPE_SHA}/latest/openapi.spec3.json`,
  version: `2026-11-18.endive (${STRIPE_SHA.slice(0, 12)})`,
  license: "MIT",
};

/**
 * A webhook is an `event` (the spec's component), and its `data.object` is the object the event is about, in the shape
 * the API returns it: a `customer.deleted` event carries the customer as it was, so it is checked as a `customer`.
 */
function checkWebhook(e: WebhookSeen): Issue[] | null {
  const spec = Spec.get(stripeSpec);
  const issues = spec.checkComponent("event", e.payload);
  const obj = (e.payload as any)?.data?.object;
  const kind = typeof obj?.object === "string" ? obj.object : null;
  if (!kind) return [...issues, { where: "/data/object/object", message: "the event's object says no type" }];
  if (!spec.hasComponent(kind)) return [...issues, { where: "/data/object/object", message: `the spec has no object called ${kind}` }];
  return [...issues, ...spec.checkComponent(kind, obj).map((i) => ({ where: `/data/object${i.where}`, message: i.message }))];
}

const stripe: AppConformance = {
  app: "stripe",
  specs: [{ source: stripeSpec }],
  checkWebhook,
  allowed: [
    { op: /^(?:GET \/(?:i\/[^/]+\/[^/]+(?:\/pdf)?|receipt\/[^/]+\/[^/]+|c\/pay\/[^/]+\/[^/]+)|POST \/(?:i\/[^/]+\/[^/]+\/pay|c\/pay\/[^/]+\/[^/]+))$/, issue: /^unmatched$/, why: "Lookalyke serves its own hosted invoices, receipts, PDFs, and Checkout pages outside Stripe's REST API." },
    { op: "GET /v1/nothing_here", issue: /^unmatched$/, why: "The SDK suite requests this deliberately nonexistent route to assert Stripe's 404 error." },
  ],
};

export default stripe;
