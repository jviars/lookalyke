/**
 * Vercel, checked against Vercel's own OpenAPI description (https://openapi.vercel.sh/, the one @vercel/sdk is generated
 * from). It is published unversioned, so `version` records its `info.version` and the day it was downloaded; the
 * download is kept in test/conformance/.cache.
 */
import type { AppConformance } from "../types.js";

export const vercelSpec = {
  name: "vercel",
  url: "https://openapi.vercel.sh/",
  version: "0.0.1 (downloaded 2026-11-26)",
  license: "Vercel's published API description (no separate license stated)",
};

const vercel: AppConformance = {
  app: "vercel",
  specs: [{ source: vercelSpec }],
};

export default vercel;
