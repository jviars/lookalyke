/**
 * Lob, checked against Lob's own OpenAPI description (github.com/lob/lob-openapi, MIT), pinned to one commit.
 */
import type { AppConformance } from "../types.js";

const LOB_SHA = "3d9baefb710ae474cae38d6d5b3a28bea5859944";

/**
 * Lob's bundle writes many responses as `content: { $ref: "#/components/mediaTypes/postcard" }`, which OpenAPI doesn't
 * allow (a `content` map can't be a reference); left alone, those operations (GET /postcards/{psc_id} among them)
 * would go unchecked. Each is inlined so the answer is validated against the media type it points to.
 */
function inlineMediaTypes(doc: any): any {
  const media = doc.components?.mediaTypes ?? {};
  const walk = (node: any): void => {
    if (!node || typeof node !== "object") return;
    if (node.content && typeof node.content.$ref === "string") {
      const name = node.content.$ref.replace("#/components/mediaTypes/", "");
      if (media[name]) node.content = media[name];
    }
    for (const v of Object.values(node)) walk(v);
  };
  walk(doc.paths);
  walk(doc.components?.responses);
  return doc;
}

/**
 * `signed_link` carries a pattern that Lob's own example links fail (it wants `'` or `_signature` after the id and has
 * no `?` before the query: https://lob-assets.com/letters/ltr_4868c3b754655f90.pdf?expires=...&signature=... does not
 * match). A pattern the vendor's examples fail can't judge the fake's links, so it is dropped; the links are still
 * checked as strings, and lob.test.ts asserts their shape.
 */
function dropBrokenLinkPattern(doc: any): any {
  const link = doc.components?.schemas?.signed_link;
  if (link?.pattern && !new RegExp(link.pattern).test("https://lob-assets.com/letters/ltr_4868c3b754655f90.pdf?expires=1540372221&signature=8r94fse8uam7wGWmW5baxXulU88X2CA")) delete link.pattern;
  return doc;
}

export const lobSpec = {
  name: "lob",
  url: `https://raw.githubusercontent.com/lob/lob-openapi/${LOB_SHA}/dist/lob-api-bundled.yml`,
  version: `1.22.0 (${LOB_SHA.slice(0, 12)})`,
  license: "MIT",
  format: "yaml" as const,
  transform: (doc: any) => dropBrokenLinkPattern(inlineMediaTypes(doc)),
};

const lob: AppConformance = {
  app: "lob",
  specs: [{ source: lobSpec, mapPath: (p) => (p.startsWith("/v1/") ? p.slice(3) : null) }],
  allowed: [
    {
      op: /^POST \/(?:bulk\/)?us_verifications$/,
      issue: /\/dpv_footnotes\/\d+: must be one of .*\(got "PB"\)$/,
      why: "Lob's US Verification Details table documents the PB footnote (\"The address is identified as PO Box street address\"), along with TA, IA and C1; the dpv_footnote enum leaves all four out.",
    },
    {
      op: /^POST \/(?:bulk\/)?us_verifications$/,
      issue: /\/components\/(?:zip_code_plus_4: must match pattern|county_fips: must match pattern|carrier_route_type: must be one of .*\(got ""\))/,
      why: "For an address Lob can't match, the components it has no value for are empty strings, as street_predirection and its neighbours are in Lob's own example; the ZIP+4 and FIPS patterns and the carrier route enum describe a matched address.",
    },
    { op: "GET /v1/nothing", issue: /^unmatched$/, why: "The suite asks for a route Lob doesn't have, on purpose, to check its 404 answer." },
  ],
};

export default lob;
