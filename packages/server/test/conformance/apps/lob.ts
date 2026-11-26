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

export const lobSpec = {
  name: "lob",
  url: `https://raw.githubusercontent.com/lob/lob-openapi/${LOB_SHA}/dist/lob-api-bundled.yml`,
  version: `1.22.0 (${LOB_SHA.slice(0, 12)})`,
  license: "MIT",
  format: "yaml" as const,
  transform: inlineMediaTypes,
};

const lob: AppConformance = {
  app: "lob",
  specs: [{ source: lobSpec, mapPath: (p) => (p.startsWith("/v1/") ? p.slice(3) : null) }],
};

export default lob;
