/**
 * Cloudflare, checked against Cloudflare's own OpenAPI description (github.com/cloudflare/api-schemas, BSD-3-Clause),
 * pinned to one commit.
 */
import type { AppConformance } from "../types.js";

// "Update schema: openapi.json, openapi.yaml", 2026-11-26 (info.version 4.0.0).
const CF_SHA = "c020280b640697061f994f8fe305d7523e0f17b6";

export const cloudflareSpec = {
  name: "cloudflare",
  url: `https://raw.githubusercontent.com/cloudflare/api-schemas/${CF_SHA}/openapi.json`,
  version: `4.0.0 (${CF_SHA.slice(0, 12)})`,
  license: "BSD-3-Clause",
};

const cloudflare: AppConformance = {
  app: "cloudflare",
  specs: [{ source: cloudflareSpec, mapPath: (p) => (p.startsWith("/client/v4/") ? p.slice("/client/v4".length) : null) }],
};

export default cloudflare;
