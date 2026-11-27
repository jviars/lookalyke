/**
 * Cloudflare, checked against Cloudflare's own OpenAPI description (github.com/cloudflare/api-schemas, BSD-3-Clause),
 * pinned to one commit.
 */
import type { AppConformance } from "../types.js";

// "Update schema: openapi.json, openapi.yaml", 2026-11-27 (info.version 4.0.0).
const CF_SHA = "904c543412786c28ed09dc263c6668df8901cf18";

export const cloudflareSpec = {
  name: "cloudflare",
  url: `https://raw.githubusercontent.com/cloudflare/api-schemas/${CF_SHA}/openapi.json`,
  version: `4.0.0 (${CF_SHA.slice(0, 12)})`,
  license: "BSD-3-Clause",
};

const cloudflare: AppConformance = {
  app: "cloudflare",
  specs: [{ source: cloudflareSpec, mapPath: (p) => (p.startsWith("/client/v4/") ? p.slice("/client/v4".length) : null) }],
  allowed: [
    {
      op: /\/dns_records(?:\/|$)/,
      issue: /missing required field "data"$/,
      why: "dns-records_dns-record-response lists `data` as required for every record, but only the record types with structured data (SRV, CAA and the like) have one: the same description's ARecord, CNAMERecord, MXRecord and TXTRecord define no `data`, and neither do the SDK's RecordResponse types (cloudflare v7). The suite asserts `data` on SRV and CAA records itself.",
    },
    {
      op: "DELETE /zones/{zone_id}/dns_records/{dns_record_id}",
      issue: /^\/result: must be object \(got null\)$/,
      why: "The failure response is allOf a `result` object with an id and the common failure envelope, whose `result` is null. Both cannot hold; Cloudflare answers every failure with result: null.",
    },
    {
      issue: /^\/errors\/0\/code: must be >= 1000$/,
      why: "Cloudflare's rate-limit answer is HTTP 429 with error code 971 (\"Please wait and consider throttling your request speed\"), below the description's minimum of 1000 for an error code.",
    },
  ],
};

export default cloudflare;
