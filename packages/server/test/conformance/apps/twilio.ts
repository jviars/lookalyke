/**
 * Twilio, checked against Twilio's own OpenAPI descriptions (github.com/twilio/twilio-oai, MIT), pinned to one commit:
 * the 2010-04-01 API (api.twilio.com: Accounts, Messages, Media, IncomingPhoneNumbers, Calls), Verify v2
 * (verify.twilio.com) and Lookups v2 (lookups.twilio.com). The fake answers all three under /twilio, with the same paths.
 *
 * The descriptions document only successful answers and leave every object open, so `check` adds what they can't say:
 * the error envelope, the RFC 2822 dates of the 2010 API, and any field the fake sends that the description doesn't
 * have. Webhooks (status callbacks, incoming messages) are checked against Twilio's documented parameters.
 */
import { Spec } from "../spec.js";
import type { AppConformance, Issue, ResponseSeen, SpecSource } from "../types.js";

const TWILIO_OAI_SHA = "090e1654f5ca1f6a01b6a117fbec5f75c44f44d7";
const oai = (file: string, name: string, transform?: SpecSource["transform"]): SpecSource => ({
  name,
  url: `https://raw.githubusercontent.com/twilio/twilio-oai/${TWILIO_OAI_SHA}/spec/json/${file}`,
  version: TWILIO_OAI_SHA.slice(0, 12),
  license: "MIT",
  transform,
});

export const twilioApiSpec = oai("twilio_api_v2010.json", "twilio-api-v2010", (doc) => {
  // The published list examples use relative URI references for page links.
  // https://www.twilio.com/docs/messaging/api/message-resource
  for (const item of Object.values<any>(doc.paths)) {
    const fields = item.get?.responses?.["200"]?.content?.["application/json"]?.schema?.properties;
    if (!fields?.first_page_uri) continue;
    for (const field of ["first_page_uri", "next_page_uri", "previous_page_uri", "uri"]) {
      if (fields[field]?.format === "uri") fields[field].format = "uri-reference";
    }
  }
  // Unset SMS and callback settings are empty strings in Twilio's examples.
  // https://www.twilio.com/docs/phone-numbers/api/incomingphonenumber-resource
  const number = doc.components.schemas["api.v2010.account.incoming_phone_number"].properties;
  for (const field of ["sms_application_sid", "sms_fallback_url", "sms_url", "status_callback"]) {
    number[field] = { anyOf: [number[field], { const: "" }] };
  }
  return doc;
});
export const twilioVerifySpec = oai("twilio_verify_v2.json", "twilio-verify-v2");
export const twilioLookupsSpec = oai("twilio_lookups_v2.json", "twilio-lookups-v2", (doc) => {
  // A basic lookup leaves unrequested packages and absent validation errors null in Twilio's published example.
  // https://www.twilio.com/docs/lookup/v2-api
  const example = doc.paths["/v2/PhoneNumbers/{PhoneNumber}"].get.responses["200"].content["application/json"].examples.fetch.value;
  const fields = doc.components.schemas.LookupResponse.properties;
  for (const [key, value] of Object.entries(example)) {
    if (value === null && fields[key]) fields[key].nullable = true;
  }
  return doc;
});

/* ---------------------------------------------------------------------------------------------------------------- */
/* fields the description doesn't have (shared with quo.ts)                                                         */
/* ---------------------------------------------------------------------------------------------------------------- */

/** The JSON schema a spec documents for this answer, or null. */
export function responseSchema(spec: Spec, e: ResponseSeen, path = e.path): any {
  const op = spec.find(e.method, path) as any;
  if (!op) return null;
  const code = String(e.status);
  const key = [code, `${code[0]}XX`, `${code[0]}xx`, "default"].find((k) => op.responses[k]);
  if (!key) return null;
  const res = deref(spec, op.responses[key]);
  const content = res?.content ?? {};
  const json = Object.keys(content).find((k) => /json/i.test(k));
  return json ? (content[json].schema ?? null) : null;
}

function deref(spec: Spec, node: any): any {
  let n = node;
  for (let i = 0; i < 20 && n && typeof n.$ref === "string"; i++) {
    n = n.$ref
      .replace(/^#\//, "")
      .split("/")
      .map((s: string) => s.replace(/~1/g, "/").replace(/~0/g, "~"))
      .reduce((acc: any, k: string) => acc?.[k], spec.doc);
  }
  return n;
}

/** Every branch of a schema (allOf, anyOf, oneOf), flattened. */
function branches(spec: Spec, node: any, out: any[] = []): any[] {
  const n = deref(spec, node);
  if (!n || typeof n !== "object") return out;
  out.push(n);
  for (const k of ["allOf", "anyOf", "oneOf"]) for (const b of n[k] ?? []) branches(spec, b, out);
  return out;
}

/** Fields in `value` that the schema doesn't list (objects the schema leaves free-form are not looked into). */
export function extraFields(spec: Spec, schema: any, value: unknown, where = ""): Issue[] {
  if (!schema || value === null || typeof value !== "object") return [];
  const all = branches(spec, schema);
  if (Array.isArray(value)) {
    const items = all.map((b) => b.items).filter(Boolean);
    if (!items.length) return [];
    return value.flatMap((v, i) => extraFields(spec, { anyOf: items }, v, `${where}/${i}`));
  }
  const props: Record<string, any[]> = {};
  let open = false;
  for (const b of all) {
    if (b.properties) for (const [k, s] of Object.entries(b.properties)) (props[k] ??= []).push(s);
    if (b.additionalProperties && b.additionalProperties !== false) open = true;
    if (b.patternProperties) open = true;
  }
  if (!Object.keys(props).length || open) return [];
  const out: Issue[] = [];
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (!props[k]) out.push({ where: `${where}/${k}`, message: `field "${k}" isn't in the spec` });
    else out.push(...extraFields(spec, { anyOf: props[k] }, v, `${where}/${k}`));
  }
  return out;
}

/* ---------------------------------------------------------------------------------------------------------------- */
/* Twilio's own rules                                                                                               */
/* ---------------------------------------------------------------------------------------------------------------- */

const RFC2822 = /^(Mon|Tue|Wed|Thu|Fri|Sat|Sun), \d{2} (Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) \d{4} \d{2}:\d{2}:\d{2} \+0000$/;
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;

/** Dates: RFC 2822 in the 2010 API ("Thu, 30 Jul 2015 20:12:31 +0000"), ISO 8601 in Verify and Lookups. */
function dates(v: unknown, rfc: boolean, where = ""): Issue[] {
  if (!v || typeof v !== "object") return [];
  if (Array.isArray(v)) return v.flatMap((x, i) => dates(x, rfc, `${where}/${i}`));
  const out: Issue[] = [];
  for (const [k, x] of Object.entries(v as Record<string, unknown>)) {
    if (/^(date_|start_time$|end_time$|time$)/.test(k) && typeof x === "string" && !(rfc ? RFC2822 : ISO).test(x)) out.push({ where: `${where}/${k}`, message: `must be ${rfc ? "an RFC 2822 date" : "an ISO 8601 date"} (got ${JSON.stringify(x)})` });
    else out.push(...dates(x, rfc, `${where}/${k}`));
  }
  return out;
}

/**
 * Twilio's error envelope (twilio.com/docs/usage/twilios-response#exceptions): status (the HTTP status), message, and
 * Twilio's numeric code with its more_info page. A 401 also carries `detail` (as the real service sends it, e.g.
 * "Your AccountSid or AuthToken was incorrect."); twilio-node's RestException reads code, message, more_info, details.
 */
function errorEnvelope(e: ResponseSeen, body: any): Issue[] {
  const out: Issue[] = [];
  if (!body || typeof body !== "object" || Array.isArray(body)) return [{ where: "", message: "an error must be a JSON object" }];
  if (body.status !== e.status) out.push({ where: "/status", message: `must be the HTTP status ${e.status} (got ${JSON.stringify(body.status)})` });
  if (typeof body.message !== "string" || !body.message) out.push({ where: "/message", message: "must be a non-empty string" });
  if (!Number.isInteger(body.code)) out.push({ where: "/code", message: `must be Twilio's numeric error code (got ${JSON.stringify(body.code)})` });
  else if (body.more_info !== `https://www.twilio.com/docs/errors/${body.code}`) out.push({ where: "/more_info", message: `must be https://www.twilio.com/docs/errors/${body.code} (got ${JSON.stringify(body.more_info)})` });
  if (body.detail !== undefined && typeof body.detail !== "string") out.push({ where: "/detail", message: "must be a string" });
  for (const k of Object.keys(body)) if (!["code", "message", "more_info", "status", "detail", "details"].includes(k)) out.push({ where: `/${k}`, message: `field "${k}" isn't in Twilio's error envelope` });
  return out;
}

const specFor = (path: string) => (path.startsWith("/2010-04-01") ? twilioApiSpec : path.startsWith("/v2/PhoneNumbers") ? twilioLookupsSpec : path.startsWith("/v2/") ? twilioVerifySpec : null);

function check(e: ResponseSeen): Issue[] | null {
  if (!e.resBody || !/json/.test(e.contentType)) return null;
  let body: any;
  try {
    body = JSON.parse(e.resBody);
  } catch {
    return [{ where: "", message: "the answer says JSON but isn't" }];
  }
  if (e.status >= 400) return errorEnvelope(e, body);
  const src = specFor(e.path);
  if (!src) return null;
  const spec = Spec.get(src);
  return [...dates(body, src === twilioApiSpec), ...extraFields(spec, responseSchema(spec, e), body)];
}

/* ---------------------------------------------------------------------------------------------------------------- */
/* webhooks                                                                                                         */
/* ---------------------------------------------------------------------------------------------------------------- */

const SID = (prefix: string) => new RegExp(`^${prefix}[0-9a-f]{32}$`);
const E164 = /^\+[1-9]\d{6,14}$/;

/**
 * Incoming message (twilio.com/docs/messaging/guides/webhook-request): the request parameters, the media and
 * geographic ones, OptOutType (twilio.com/docs/messaging/tutorials/advanced-opt-out), and ApiVersion and SmsStatus,
 * which Twilio's requests carry alongside them.
 */
const INBOUND_REQUIRED = ["MessageSid", "SmsSid", "SmsMessageSid", "AccountSid", "From", "To", "Body", "NumMedia", "NumSegments"];
const INBOUND_OPTIONAL = ["MessagingServiceSid", "ApiVersion", "SmsStatus", "OptOutType", "FromCity", "FromState", "FromZip", "FromCountry", "ToCity", "ToState", "ToZip", "ToCountry"];
/**
 * Status callback (twilio.com/docs/messaging/guides/track-outbound-message-status): a subset of the request
 * parameters plus MessageStatus, ErrorCode (failed or undelivered only) and RawDlrDoneDate (delivered or undelivered
 * SMS, YYMMDDhhmm).
 */
const STATUS_REQUIRED = ["MessageSid", "SmsSid", "AccountSid", "From", "To", "MessageStatus", "SmsStatus", "ApiVersion"];
const STATUS_OPTIONAL = ["MessagingServiceSid", "ErrorCode", "RawDlrDoneDate"];

function checkWebhook(e: { event: string; payload: unknown; form: boolean }): Issue[] {
  const p = e.payload as Record<string, string>;
  const out: Issue[] = [];
  if (!e.form) out.push({ where: "", message: "Twilio's webhooks are form-encoded (application/x-www-form-urlencoded)" });
  for (const [k, v] of Object.entries(p)) if (typeof v !== "string") out.push({ where: `/${k}`, message: "a form field must be a string" });
  const inbound = e.event === "message.received";
  const required = inbound ? INBOUND_REQUIRED : STATUS_REQUIRED;
  const optional = inbound ? INBOUND_OPTIONAL : STATUS_OPTIONAL;
  for (const k of required) if (p[k] === undefined) out.push({ where: `/${k}`, message: `missing required parameter "${k}"` });
  for (const k of Object.keys(p)) if (!required.includes(k) && !optional.includes(k) && !(inbound && /^Media(Url|ContentType)\d+$/.test(k))) out.push({ where: `/${k}`, message: `parameter "${k}" isn't documented` });
  if (p.MessageSid && !SID("(SM|MM)").test(p.MessageSid)) out.push({ where: "/MessageSid", message: `must be an SM or MM sid (got ${p.MessageSid})` });
  if (p.SmsSid !== p.MessageSid) out.push({ where: "/SmsSid", message: "must equal MessageSid" });
  if (inbound && p.SmsMessageSid !== p.MessageSid) out.push({ where: "/SmsMessageSid", message: "must equal MessageSid" });
  if (p.AccountSid && !SID("AC").test(p.AccountSid)) out.push({ where: "/AccountSid", message: "must be an AC sid" });
  if (p.MessagingServiceSid && !SID("MG").test(p.MessagingServiceSid)) out.push({ where: "/MessagingServiceSid", message: "must be an MG sid" });
  for (const k of ["From", "To"]) if (p[k] && !E164.test(p[k]!)) out.push({ where: `/${k}`, message: `must be E.164 (got ${p[k]})` });
  if (inbound) {
    const n = Number(p.NumMedia);
    if (!/^\d+$/.test(p.NumMedia ?? "")) out.push({ where: "/NumMedia", message: "must be a count" });
    for (let i = 0; i < n; i++) for (const k of [`MediaUrl${i}`, `MediaContentType${i}`]) if (!p[k]) out.push({ where: `/${k}`, message: `NumMedia is ${n}, so "${k}" must be there` });
    if (p.SmsStatus !== undefined && p.SmsStatus !== "received") out.push({ where: "/SmsStatus", message: `must be "received" (got ${p.SmsStatus})` });
    if (p.OptOutType !== undefined && !["STOP", "START", "HELP"].includes(p.OptOutType)) out.push({ where: "/OptOutType", message: "must be STOP, START or HELP" });
  } else {
    const status = p.MessageStatus;
    if (`message.${status}` !== e.event) out.push({ where: "/MessageStatus", message: `the event is ${e.event} but MessageStatus is ${status}` });
    if (p.SmsStatus !== status) out.push({ where: "/SmsStatus", message: "must equal MessageStatus" });
    if (!["queued", "sending", "sent", "failed", "delivered", "undelivered", "read", "canceled"].includes(status ?? "")) out.push({ where: "/MessageStatus", message: `isn't a status callback status (got ${status})` });
    const bad = status === "failed" || status === "undelivered";
    if (bad && !/^\d+$/.test(p.ErrorCode ?? "")) out.push({ where: "/ErrorCode", message: `a ${status} callback carries the ErrorCode` });
    if (!bad && p.ErrorCode !== undefined) out.push({ where: "/ErrorCode", message: "only a failed or undelivered callback carries an ErrorCode" });
    if (p.RawDlrDoneDate !== undefined && !/^\d{10}$/.test(p.RawDlrDoneDate)) out.push({ where: "/RawDlrDoneDate", message: "must be YYMMDDhhmm" });
  }
  return out;
}

/* ---------------------------------------------------------------------------------------------------------------- */
/* the config                                                                                                       */
/* ---------------------------------------------------------------------------------------------------------------- */

const twilio: AppConformance = {
  app: "twilio",
  specs: [
    { source: twilioApiSpec, match: (e) => e.path.startsWith("/2010-04-01/") },
    { source: twilioLookupsSpec, match: (e) => e.path.startsWith("/v2/PhoneNumbers/") },
    { source: twilioVerifySpec, match: (e) => e.path.startsWith("/v2/Services") },
  ],
  check,
  checkWebhook,
  allowed: [
    { op: /^GET \/2010-04-01\/Accounts\/AC[\da-f]{32}\/Nothing\.json$/, issue: /^unmatched$/, why: "This intentionally nonexistent route exercises Twilio's 404 error and Activity description." },
    { op: /^GET \/2010-04-01\/Accounts\/AC[\da-f]{32}\/Messages\/(?:SM|MM)[\da-f]{32}\/Media\/ME[\da-f]{32}$/, issue: /^unmatched$/, why: "Lookalyke serves local media bytes from the extensionless URL in its inbound message callbacks." },
  ],
};

export default twilio;
