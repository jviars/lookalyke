/**
 * Mailgun, checked against the OpenAPI descriptions its documentation site serves beside each API reference
 * (https://documentation.mailgun.com): the sending API (messages, domains, events, logs, stats, suppressions, routes,
 * webhooks) and the validation API. They are published unversioned, so `version` records each one's `info.version` and
 * the day it was downloaded; the download is kept in test/conformance/.cache.
 */
import type { AppConformance, SpecSource } from "../types.js";

const DOWNLOADED = "downloaded 2026-11-27";

/**
 * Mailgun's descriptions are generated from its Go types, and where the generator could not describe a type (an
 * RFC 822 time, an optional string) it wrote a bare `type: object`. The examples beside those schemas show what is
 * really sent: `"created_at": "Thu, 11 Dec 2025 01:49:40 UTC"`, `"did_you_mean": "john_snow@yahoo.com"`. So an
 * `object` with nothing said about it (no properties, no additionalProperties) is read as "any value", both where it
 * stands alone and where it sits beside an allOf reference.
 */
function dropStrayObjectType(doc: any): any {
  const says = (node: any) => node.properties || node.additionalProperties !== undefined || node.patternProperties || node.required || node.oneOf || node.anyOf;
  const walk = (node: any): void => {
    if (Array.isArray(node)) return node.forEach(walk);
    if (!node || typeof node !== "object") return;
    if (node.type === "object" && !says(node)) delete node.type;
    Object.values(node).forEach(walk);
  };
  walk(doc);
  return doc;
}

const mg = (name: string, path: string, version: string): SpecSource => ({
  name,
  url: `https://documentation.mailgun.com/_bundle/docs/${path}?download`,
  version: `${version} (${DOWNLOADED})`,
  license: "Mailgun's published API description (no separate license stated)",
  transform: dropStrayObjectType,
});

export const mailgunSpec = mg("mailgun", "mailgun/api-reference/send/mailgun.json", "3.0.0");
export const validateSpec = mg("mailgun-validate", "validate/oas/openapi-validate-final.json", "validate");

const mailgun: AppConformance = {
  app: "mailgun",
  specs: [
    { source: validateSpec, match: (e) => /^\/v[34]\/address\//.test(e.path) },
    { source: mailgunSpec, match: (e) => !/^\/v[34]\/address\//.test(e.path) },
  ],
  allowed: [
    {
      op: /^POST \/v3\/\{domain_name\}\/messages(?:\.mime)?$/,
      issue: /the spec documents JSON for 401, the fake sent text\/plain/,
      why: "The description's 401 for sending is the bare word Forbidden under application/json; api.mailgun.net sends that word as text/plain (probed 2026-11-27), and so does the fake.",
    },
    {
      op: "GET /v3/domains/{domain_name}/messages/{storage_key}",
      issue: /^\/: missing required field "X-Mailgun-(?:Tag|Template-Name|Template-Variables)"$/,
      why: "The description's required list for a stored message is the key list of its one example, which was sent with a tag and a template. A message sent with neither has no such headers.",
    },
    { op: /^GET \/v3\/domains(?:\/[^/]+)?$/, issue: /^unmatched$/, why: "The description covers domains under /v4 (what mailgun.js calls). api.mailgun.net still answers the older GET /v3/domains and /v3/domains/{name} (probed 2026-11-27: 401 for a bad key, not 404), so the fake keeps them for older clients." },
    { op: /^GET \/v3\/[^/]+\/events\/[^/]+$/, issue: /^unmatched$/, why: "The next and previous pages of the events log: the description lists the first page only, and the addresses in its `paging` carry a page token as one more path segment." },
    { op: "POST /__lookalyke/event", issue: /^unmatched$/, why: "This Lookalyke-only trigger endpoint is checked by the suite for refusing outside callers." },
  ],
};

export default mailgun;
