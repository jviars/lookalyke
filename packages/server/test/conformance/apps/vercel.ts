/**
 * Vercel, checked against Vercel's own OpenAPI description (https://openapi.vercel.sh/, the one @vercel/sdk is generated
 * from). It is published unversioned, so `version` records its `info.version` and the day it was downloaded; the
 * download is kept in test/conformance/.cache.
 */
import { oneOfAsAnyOf } from "../transforms.js";
import type { AppConformance } from "../types.js";

// Vercel's description writes its alternatives as `oneOf` even where they overlap: an empty list of webhooks fits both
// list shapes, `{ count, next, prev }` fits both pagination shapes, and a finished deployment fits two of the
// deployment shapes. Its own SDK (generated from this description) takes the first that fits; see oneOfAsAnyOf.
export const vercelSpec = {
  name: "vercel",
  url: "https://openapi.vercel.sh/",
  version: "0.0.1 (downloaded 2026-12-05)",
  license: "Vercel's published API description (no separate license stated)",
  transform: oneOfAsAnyOf,
};

const vercel: AppConformance = {
  app: "vercel",
  specs: [{ source: vercelSpec }],
  allowed: [
    { op: "GET /v99/nothing-here", issue: /^unmatched$/, why: "The suite asks for a route Vercel doesn't have, on purpose, to check its not_found answer." },
    { op: "POST /__lookalyke/deployments", issue: /^unmatched$/, why: "This Lookalyke-only trigger endpoint is checked by the suite for refusing outside callers." },
  ],
};

export default vercel;
