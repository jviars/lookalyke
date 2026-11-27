/**
 * Quo, checked against the two OpenAPI descriptions it publishes beside its API reference (https://www.quo.com/docs):
 * the current API (Quo-Api-Version 2026-03-30, paths without /v1) and the legacy v1. Both are served unversioned from
 * Quo's CDN, so `version` records the day each was downloaded; the download is kept in test/conformance/.cache.
 */
import { oneOfAsAnyOf } from "../transforms.js";
import type { AppConformance, SpecSource } from "../types.js";

const DOWNLOADED = "downloaded 2026-11-27";

/**
 * Two repairs, both where the description disagrees with itself and with api.quo.com:
 *
 *   - its error schemas list `code` and `status` as required, but the examples it gives for the same answers have
 *     neither ({ message, docs, title }), and neither do the live API's 400 and 401 bodies; they are made optional;
 *   - its error alternatives overlap (a 403 fits both ForbiddenError and A2PDailyMessageCapReachedError), so `oneOf`
 *     is read as `anyOf`.
 */
function repair(doc: any): any {
  const walk = (node: any): void => {
    if (Array.isArray(node)) return node.forEach(walk);
    if (!node || typeof node !== "object") return;
    if (Array.isArray(node.required) && node.properties?.title && node.properties?.docs && node.required.includes("code") && node.required.includes("status")) node.required = node.required.filter((k: string) => k !== "code" && k !== "status");
    Object.values(node).forEach(walk);
  };
  walk(doc);
  return oneOfAsAnyOf(doc);
}

const quo = (name: string, file: string, version: string): SpecSource => ({
  name,
  url: `https://cdn.quo.com/public-api/${file}`,
  version: `${version} (${DOWNLOADED})`,
  license: "Quo's published API description (no separate license stated)",
  transform: repair,
});

export const quoCurrentSpec = quo("quo-current", "openphone-public-api-2026-03-30-prod.json", "2026-03-30");
export const quoV1Spec = quo("quo-v1", "openphone-public-api-v1-prod.json", "v1");

const config: AppConformance = {
  app: "quo",
  specs: [
    { source: quoV1Spec, match: (e) => e.path.startsWith("/v1/") },
    { source: quoCurrentSpec, match: (e) => !e.path.startsWith("/v1/") && !e.path.startsWith("/media/") },
  ],
  allowed: [
    { op: /^GET \/media\//, issue: /^unmatched$/, why: "A customer's photo: on Quo it is a link on a storage host, not an API route. The fake serves it under its own address." },
    { op: /^(?:GET \/v1\/nothing|POST \/nothing\/%3Chere%3E)$/, issue: /^unmatched$/, why: "The suite asks for routes Quo doesn't have, on purpose, to check its 404 page." },
    {
      op: /^(?:POST|PATCH|GET) \/webhooks/,
      issue: /must be one of .*\(got "contact\.note\.(?:created|updated)"\)$/,
      why: "Quo's changelog (November 19, 2026) added contact.note.created and contact.note.updated to the events a webhook can subscribe to; the description's enum has not caught up.",
    },
  ],
};

export default config;
