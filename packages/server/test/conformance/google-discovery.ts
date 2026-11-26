/**
 * Google publishes no OpenAPI for Calendar, Drive, Gmail, OAuth2, Gemini or Places (New), but it publishes a discovery
 * document for each (https://developers.google.com/discovery/v1/reference/apis): every schema, and every method's
 * HTTP verb, path and response. This turns one into OpenAPI 3.0 for spec.ts:
 *
 *   - `schemas` become `components.schemas`, with discovery's bare `$ref: "Event"` rewritten to a JSON pointer,
 *     `type: "any"` dropped (any value), and the request-only annotations (`required: true`, `annotations`) removed;
 *   - each method (nested resources included) becomes an operation at `servicePath + (flatPath ?? path)`; flatPath
 *     keeps literal segments (`v1beta/models/{modelsId}:generateContent`), where `path` has `{+model}` which spans
 *     slashes; a method that takes media uploads is also mounted at each upload path, and a resumable one also takes
 *     the PUT that finishes the upload (with 308 Resume Incomplete);
 *   - the method's `response` is the 200 answer; a method with none answers 204 with no body (Google answers an empty
 *     message with 204: Calendar events.delete, Drive files.delete, Gmail messages.delete);
 *   - every other status is Google's error envelope, https://cloud.google.com/apis/design/errors#http_mapping:
 *     `{ error: { code, message, status, details[] } }`, plus `errors[]` (message, domain, reason) on the older
 *     googleapis.com APIs (Calendar, Drive, Gmail, OAuth2: see each one's "Resolve errors" guide).
 *
 * A discovery document lists every field an answer can have, so by default an object accepts only the fields it lists
 * (`closed`): a field the fake invents is a difference, as it is against Stripe's spec.
 */

const CANONICAL = ["OK", "CANCELLED", "UNKNOWN", "INVALID_ARGUMENT", "DEADLINE_EXCEEDED", "NOT_FOUND", "ALREADY_EXISTS", "PERMISSION_DENIED", "UNAUTHENTICATED", "RESOURCE_EXHAUSTED", "FAILED_PRECONDITION", "ABORTED", "OUT_OF_RANGE", "UNIMPLEMENTED", "INTERNAL", "UNAVAILABLE", "DATA_LOSS"];

export const ERROR_SCHEMA = "LookalykeGoogleError";

export interface DiscoveryOptions {
  /** "legacy": the googleapis.com APIs, whose errors also carry `errors[]`. "aip193": newer APIs (Gemini, Places), which don't. */
  errors: "legacy" | "aip193";
  /** Only the fields the document lists are accepted (default true). */
  closed?: boolean;
  /** The revision this config was checked against; a different one downloaded later is reported once. */
  revision?: string;
}

/** Google's error envelope as JSON Schema. */
export function googleErrorSchema(kind: "legacy" | "aip193") {
  const item = { type: "object", required: ["message", "domain", "reason"], additionalProperties: false, properties: { message: { type: "string" }, domain: { type: "string" }, reason: { type: "string" }, location: { type: "string" }, locationType: { type: "string" }, extendedHelp: { type: "string" }, sendReport: { type: "string" } } };
  const props: Record<string, unknown> = {
    code: { type: "integer" },
    message: { type: "string" },
    status: { type: "string", enum: CANONICAL },
    details: { type: "array", items: { type: "object", required: ["@type"], properties: { "@type": { type: "string" } } } },
  };
  if (kind === "legacy") props.errors = { type: "array", minItems: 1, items: item };
  return {
    type: "object",
    required: ["error"],
    additionalProperties: false,
    properties: { error: { type: "object", required: kind === "legacy" ? ["code", "message", "errors", "status"] : ["code", "message", "status"], additionalProperties: false, properties: props } },
  };
}

const DROP = new Set(["id", "annotations", "enumDescriptions", "enumDeprecated", "default", "readOnly", "location", "repeated", "pattern", "minimum", "maximum"]);

function schemaOf(node: any, closed: boolean): any {
  if (Array.isArray(node)) return node.map((n) => schemaOf(n, closed));
  if (!node || typeof node !== "object") return node;
  const out: any = {};
  for (const [k, v] of Object.entries<any>(node)) {
    if (DROP.has(k)) continue;
    if (k === "required" && !Array.isArray(v)) continue;
    if (k === "$ref" && typeof v === "string") out.$ref = v.startsWith("#") ? v : `#/components/schemas/${v}`;
    else if (k === "type" && v === "any") continue;
    else if (k === "format" && v === "byte") out.format = "base64url";
    else if (k === "format" && typeof v !== "string") continue;
    else if (k === "properties") out.properties = Object.fromEntries(Object.entries<any>(v).map(([p, s]) => [p, schemaOf(s, closed)]));
    else if (k === "items" || k === "additionalProperties") out[k] = typeof v === "object" ? schemaOf(v, closed) : v;
    else out[k] = v;
  }
  if (closed && out.properties && out.additionalProperties === undefined) out.additionalProperties = false;
  return out;
}

const json = (schema: unknown) => ({ "application/json": { schema } });

const warned = new Set<string>();

export function discoveryToOpenApi(doc: any, opts: DiscoveryOptions): any {
  if (opts.revision && doc.revision !== opts.revision && !warned.has(doc.id)) {
    warned.add(doc.id);
    console.warn(`  note: ${doc.id} discovery document is revision ${doc.revision}; the config was checked against ${opts.revision}.`);
  }
  const closed = opts.closed !== false;
  const schemas: Record<string, unknown> = {};
  for (const [name, s] of Object.entries<any>(doc.schemas ?? {})) schemas[name] = schemaOf(s, closed);
  schemas[ERROR_SCHEMA] = googleErrorSchema(opts.errors);
  const error = { description: "Google's error envelope", content: json({ $ref: `#/components/schemas/${ERROR_SCHEMA}` }) };

  const paths: Record<string, Record<string, unknown>> = {};
  const add = (p: string, verb: string, op: unknown) => {
    const at = (paths[p] ??= {});
    if (!at[verb]) at[verb] = op;
  };
  const service = String(doc.servicePath ?? "");
  const walk = (res: any) => {
    for (const m of Object.values<any>(res.methods ?? {})) {
      const ok = m.response ? { "200": { description: "OK", content: json({ $ref: `#/components/schemas/${m.response.$ref}` }) } } : { "204": { description: "No Content" } };
      const op = { operationId: m.id, responses: { ...ok, default: error } };
      const verb = String(m.httpMethod).toLowerCase();
      const rel = String(m.flatPath ?? m.path);
      add(rel.startsWith("/") ? rel : `/${service}${rel}`, verb, op);
      for (const [kind, proto] of Object.entries<any>(m.mediaUpload?.protocols ?? {})) {
        add(proto.path, verb, op);
        if (kind === "resumable") add(proto.path.replace(/^\/resumable/, ""), "put", { operationId: `${m.id}.resume`, responses: { ...ok, "308": { description: "Resume Incomplete" }, default: error } });
      }
    }
    for (const r of Object.values<any>(res.resources ?? {})) walk(r);
  };
  walk(doc);

  return {
    openapi: "3.0.3",
    info: { title: doc.title ?? doc.name, version: `${doc.version} rev ${doc.revision}` },
    servers: [{ url: `${doc.rootUrl ?? ""}${service}` }],
    paths,
    components: { schemas },
  };
}

/** A `transform` for a SpecSource. */
export const fromDiscovery = (opts: DiscoveryOptions) => (raw: any) => discoveryToOpenApi(raw, opts);
