/**
 * Resend, checked against Resend's own OpenAPI description (github.com/resend/resend-openapi, MIT), pinned to one
 * commit. The description also documents every webhook payload (`webhooks:` and the `*Event` components), so webhooks
 * are checked against it too. It documents no error bodies, so errors are checked against the error table at
 * https://resend.com/docs/api-reference/errors (each `name` with the status it comes with, and the
 * `{ statusCode, name, message }` envelope every SDK reads).
 */
import { Spec } from "../spec.js";
import type { AppConformance, Issue } from "../types.js";

const RESEND_SHA = "5ac8a5faa228424374675a9444054cd12aef1c0e";

export const resendSpec = {
  name: "resend",
  url: `https://raw.githubusercontent.com/resend/resend-openapi/${RESEND_SHA}/resend.yaml`,
  version: `1.5.1 @ ${RESEND_SHA.slice(0, 12)}`,
  license: "MIT",
  format: "yaml" as const,
};

/** The documented error names, and the statuses each one is documented with (docs/api-reference/errors). */
const ERRORS: Record<string, number[]> = {
  invalid_idempotency_key: [400],
  validation_error: [400, 401, 403, 422],
  missing_api_key: [401],
  restricted_api_key: [401, 403],
  email_above_quota: [403],
  invalid_permission: [403],
  suspended_api_key: [403],
  not_found: [404],
  method_not_allowed: [405],
  concurrent_idempotent_requests: [409],
  forge_not_enabled: [409],
  invalid_idempotent_request: [409],
  resource_locked: [409],
  forge_unavailable: [422],
  invalid_attachment: [422],
  invalid_parameter: [422],
  missing_required_field: [422],
  missing_required_parameter: [422],
  return_path_unavailable: [422],
  daily_quota_exceeded: [429],
  monthly_quota_exceeded: [429],
  rate_limit_exceeded: [429],
  application_error: [500],
  dns_lookup_failed: [503],
  service_unavailable: [503],
};

function checkError(status: number, body: string | null): Issue[] {
  let v: any;
  try {
    v = JSON.parse(body ?? "");
  } catch {
    return [{ where: "", message: `an error must be Resend's JSON { statusCode, name, message } (got ${JSON.stringify((body ?? "").slice(0, 40))})` }];
  }
  const issues: Issue[] = [];
  if (!v || typeof v !== "object" || Array.isArray(v)) return [{ where: "", message: "an error must be a JSON object" }];
  const extra = Object.keys(v).filter((k) => !["statusCode", "name", "message"].includes(k));
  if (extra.length) issues.push({ where: "", message: `fields Resend's errors don't have: ${extra.join(", ")}` });
  if (v.statusCode !== status) issues.push({ where: "/statusCode", message: `must be the HTTP status ${status} (got ${JSON.stringify(v.statusCode)})` });
  if (typeof v.message !== "string" || !v.message) issues.push({ where: "/message", message: "must be a non-empty string" });
  const allowed = ERRORS[v.name];
  if (!allowed) issues.push({ where: "/name", message: `isn't one of the error names Resend documents (got ${JSON.stringify(v.name)})` });
  else if (!allowed.includes(status)) issues.push({ where: "/name", message: `${v.name} is documented with ${allowed.join(" or ")}, not ${status}` });
  return issues;
}

/** "email.delivery_delayed" -> "EmailDeliveryDelayedEvent", the description's component for that payload. */
const componentOf = (type: string) => `${type.split(/[._]/).map((w) => w.charAt(0).toUpperCase() + w.slice(1)).join("")}Event`;

const resend: AppConformance = {
  app: "resend",
  specs: [{ source: resendSpec }],
  check: (e) => (e.status >= 400 ? checkError(e.status, e.resBody) : null),
  checkWebhook: (e) => {
    const spec = Spec.get(resendSpec);
    const name = componentOf(e.event);
    if (!spec.hasComponent(name)) return [{ where: "", message: `Resend documents no webhook named ${e.event}` }];
    return spec.checkComponent(name, e.payload);
  },
  allowed: [
    { op: "GET /emails", issue: /^\/data\/\d+\/(?:bcc|cc|reply_to): must be array \(got null\)$/, why: "Resend's List Sent Emails reference shows null for empty recipient fields." },
    { op: "GET /emails/{email_id}", issue: /^\/text: must be string \(got null\)$/, why: "Resend's Retrieve Sent Email reference shows null for plain text when the message contains HTML only." },
    { op: "GET /emails/{email_id}", issue: /^\/html: must be string \(got null\)$/, why: "A message sent as plain text only has no HTML: Resend's SDK types Retrieve Sent Email as `html: string | null` (resend v6), the mirror of the null `text` its reference shows." },
    { op: "GET /broadcasts/{id}", issue: /^\/(?:reply_to|preview_text|scheduled_at|sent_at): must be (?:array|string) \(got null\)$/, why: "Resend's Retrieve Broadcast reference shows null for reply_to, scheduled_at and sent_at on a draft, and its SDK types all four as nullable (resend v6 `Broadcast`)." },
    { op: /^(?:GET|POST) \/audiences\/[^/]+\/contacts$/, issue: /^unmatched$/, why: "Audiences became segments and the description dropped these routes, but Resend's own SDK (resend v6) still calls /audiences/{id}/contacts when a contact call is given an audienceId, so the fake keeps answering them." },
    { op: "POST /__lookalyke/event", issue: /^unmatched$/, why: "This Lookalyke-only trigger endpoint is checked by the SDK suite for external access refusal." },
    { op: /^GET \/emails\/[^/]+\/attachments\/[^/]+\/download$/, issue: /unmatched/, why: "The attachment's download_url: on Resend it is a signed link on a storage host, not an API route. The fake serves it under its own address." },
  ],
};

export default resend;
