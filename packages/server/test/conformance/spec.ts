/**
 * Loads a vendor's API description (downloaded once into test/conformance/.cache), finds the operation a request
 * went to, and validates an answer against the response schema the vendor documents.
 *
 * OpenAPI 3.0 schemas are not quite JSON Schema, so they are converted on load: `nullable: true` becomes a type that
 * also allows null (where it sits beside an allOf/anyOf/oneOf, as in Lob's `failure_reason`, the whole schema is
 * wrapped, since the vendor plainly means "this object, or null"), and the boolean
 * `exclusiveMinimum`/`exclusiveMaximum` become numbers. 3.1 documents are JSON
 * Schema 2020-12 already. Ajv validates with strict mode off, so vendor extensions (`x-...`) are ignored.
 */
import Ajv2020, { type ErrorObject, type ValidateFunction } from "ajv/dist/2020.js";
import addFormats from "ajv-formats";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import YAML from "yaml";
import type { Issue, SpecSource } from "./types.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const CACHE_DIR = path.join(HERE, ".cache");
const METHODS = ["get", "put", "post", "delete", "options", "head", "patch", "trace"];

const cacheFile = (src: SpecSource) => path.join(CACHE_DIR, `${src.name}-${crypto.createHash("sha256").update(src.url).digest("hex").slice(0, 12)}.json`);

export const isCached = (src: SpecSource) => fs.existsSync(cacheFile(src));

/** Downloads a description into the cache (as JSON) unless it is there already. */
export async function fetchSpec(src: SpecSource): Promise<void> {
  const file = cacheFile(src);
  if (fs.existsSync(file)) return;
  const res = await fetch(src.url, { headers: { "user-agent": "lookalyke-conformance" } });
  if (!res.ok) throw new Error(`Couldn't download ${src.name} from ${src.url}: ${res.status}`);
  const text = await res.text();
  const raw = src.format === "yaml" || /\.ya?ml(\?|$)/.test(src.url) ? YAML.parse(text, { maxAliasCount: -1 }) : JSON.parse(text);
  fs.mkdirSync(CACHE_DIR, { recursive: true });
  fs.writeFileSync(file, JSON.stringify(raw));
}

/* ------------------------------------------------------------------ */
/* OpenAPI 3.0 -> JSON Schema                                          */
/* ------------------------------------------------------------------ */

function convert(node: any, is30: boolean): any {
  if (Array.isArray(node)) return node.map((n) => convert(n, is30));
  if (!node || typeof node !== "object") return node;
  const out: any = {};
  for (const [k, v] of Object.entries(node)) out[k] = convert(v, is30);
  if (is30) {
    if (out.nullable === true) {
      delete out.nullable;
      const composed = out.allOf || out.anyOf || out.oneOf;
      if (typeof out.type === "string" && !composed) {
        out.type = [out.type, "null"];
        if (Array.isArray(out.enum) && !out.enum.includes(null)) out.enum = [...out.enum, null];
      } else if (!out.type || composed) {
        const inner = { ...out };
        for (const k of Object.keys(out)) delete out[k];
        out.anyOf = [inner, { type: "null" }];
        // keep annotations a reader looks for
        if (inner.description) out.description = inner.description;
      }
    } else if (out.nullable === false) delete out.nullable;
    if (typeof out.exclusiveMinimum === "boolean") {
      if (out.exclusiveMinimum && typeof out.minimum === "number") {
        out.exclusiveMinimum = out.minimum;
        delete out.minimum;
      } else delete out.exclusiveMinimum;
    }
    if (typeof out.exclusiveMaximum === "boolean") {
      if (out.exclusiveMaximum && typeof out.maximum === "number") {
        out.exclusiveMaximum = out.maximum;
        delete out.maximum;
      } else delete out.exclusiveMaximum;
    }
  }
  // Ajv would try to use these as keywords with other meanings, or reject them.
  delete out.discriminator;
  delete out.xml;
  delete out.example;
  return out;
}

/** Pointer-safe: refs inside the response schema itself are rewritten to point into the whole document. */
function rebase(node: any, id: string): any {
  if (Array.isArray(node)) return node.map((n) => rebase(n, id));
  if (!node || typeof node !== "object") return node;
  const out: any = {};
  for (const [k, v] of Object.entries(node)) out[k] = k === "$ref" && typeof v === "string" && v.startsWith("#") ? `${id}${v}` : rebase(v, id);
  return out;
}

/* ------------------------------------------------------------------ */
/* A loaded spec                                                       */
/* ------------------------------------------------------------------ */

interface Op {
  method: string;
  template: string;
  re: RegExp;
  literals: number;
  responses: Record<string, any>;
}

export interface Verdict {
  /** "GET /v1/customers/{customer}", or null when the spec has no such operation. */
  op: string | null;
  /** The schema used ("200", "4XX", "default"), or null when the spec documents no body for this status. */
  documented: string | null;
  issues: Issue[];
}

export class Spec {
  private ajv: Ajv2020;
  private ops: Op[] = [];
  private compiled = new Map<string, ValidateFunction | null>();
  readonly id: string;
  readonly doc: any;

  constructor(readonly source: SpecSource, raw: any) {
    const doc = source.transform ? source.transform(raw) : raw;
    const is30 = typeof doc.openapi === "string" ? doc.openapi.startsWith("3.0") : !!doc.swagger;
    this.doc = convert(doc, is30);
    this.id = `spec-${source.name}`;
    this.ajv = new Ajv2020({ strict: false, allErrors: true, verbose: true, validateSchema: false, logger: false, validateFormats: true });
    addFormats(this.ajv);
    this.ajv.addFormat("base64url", /^(?:[A-Za-z0-9_-]{4})*(?:[A-Za-z0-9_-]{2}(?:==)?|[A-Za-z0-9_-]{3}=?)?$/);
    for (const f of ["int32", "int64", "float", "double", "byte", "binary", "password", "unix-time", "decimal", "uint32", "uint64", "int8", "int16", "uint8", "google-datetime", "google-duration", "google-fieldmask", "html", "phone", "uuid4", "timestamp", "currency", "integer", "number"]) {
      if (!this.ajv.formats[f]) this.ajv.addFormat(f, true);
    }
    this.ajv.addSchema({ ...this.doc, $id: this.id });
    for (const [template, item] of Object.entries<any>(this.doc.paths ?? {})) {
      for (const m of METHODS) {
        const op = item?.[m];
        if (!op) continue;
        const segs = template.split("/");
        const literals = segs.filter((s) => s && !s.includes("{")).length;
        const pattern = template
          .split(/(\{[^}]+\})/)
          .map((part) => (/^\{[^}]+\}$/.test(part) ? (part.startsWith("{+") ? "(.+?)" : "([^/]+?)") : part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")))
          .join("");
        this.ops.push({ method: m.toUpperCase(), template, re: new RegExp(`^${pattern}/?$`), literals, responses: op.responses ?? {} });
      }
    }
    // Most specific first: more literal segments win ("/v1/customers/search" over "/v1/customers/{customer}").
    this.ops.sort((a, b) => b.literals - a.literals || a.template.length - b.template.length);
  }

  private static loaded = new Map<string, Spec>();

  /** The spec, loaded once per process (configs use this to check a webhook payload against a component). */
  static get(src: SpecSource): Spec {
    let s = Spec.loaded.get(src.name);
    if (!s) Spec.loaded.set(src.name, (s = Spec.load(src)));
    return s;
  }

  static load(src: SpecSource): Spec {
    const file = cacheFile(src);
    if (!fs.existsSync(file)) throw new Error(`${src.name} isn't downloaded. Run \`pnpm conformance\` (it downloads what it needs) or \`pnpm conformance:fetch\`.`);
    return new Spec(src, JSON.parse(fs.readFileSync(file, "utf8")));
  }

  /** The operation a request went to. */
  find(method: string, p: string): Op | null {
    const clean = p.split("?")[0]!;
    return this.ops.find((o) => o.method === method.toUpperCase() && o.re.test(clean)) ?? null;
  }

  /** Every operation in the spec, as "GET /v1/customers". */
  operations(): string[] {
    return this.ops.map((o) => `${o.method} ${o.template}`);
  }

  check(method: string, p: string, status: number, contentType: string, body: string | null): Verdict {
    const op = this.find(method, p);
    if (!op) return { op: null, documented: null, issues: [] };
    const name = `${op.method} ${op.template}`;
    const code = String(status);
    const key = [code, `${code[0]}XX`, `${code[0]}xx`, "default"].find((k) => op.responses[k]);
    if (!key) {
      const documented = Object.keys(op.responses).join(", ") || "none";
      // A 2xx the spec doesn't list is a real difference; an error status nobody documented is common in specs.
      return { op: name, documented: null, issues: status < 400 ? [{ where: "", message: `status ${status} isn't documented for this operation (documented: ${documented})` }] : [] };
    }
    const response = this.resolve(op.responses[key]);
    const content = response?.content as Record<string, any> | undefined;
    if (!content || !Object.keys(content).length) {
      if (body && body.trim() && status !== 204 && !/json/.test(contentType)) return { op: name, documented: key, issues: [] };
      return { op: name, documented: key, issues: [] };
    }
    const jsonKey = Object.keys(content).find((k) => /json/i.test(k));
    if (!jsonKey) return { op: name, documented: key, issues: [] }; // documented as text, a file, a stream ...
    if (/event-stream/i.test(contentType)) return { op: name, documented: key, issues: [] };
    if (!body || !body.trim()) return { op: name, documented: key, issues: status === 204 ? [] : [{ where: "", message: `the spec documents a JSON body for ${status}, the fake sent none` }] };
    let parsed: unknown;
    try {
      parsed = JSON.parse(body);
    } catch {
      return { op: name, documented: key, issues: [{ where: "", message: `the spec documents JSON for ${status}, the fake sent ${contentType || "something else"}` }] };
    }
    const schema = content[jsonKey]?.schema;
    if (!schema) return { op: name, documented: key, issues: [] };
    const v = this.compile(`${name} ${key} ${jsonKey}`, schema);
    if (!v) return { op: name, documented: key, issues: [] };
    return { op: name, documented: key, issues: v(parsed) ? [] : describe(v.errors ?? []) };
  }

  /** Validates any value against a named component schema ("customer"), for webhook payloads. */
  checkComponent(component: string, value: unknown): Issue[] {
    const v = this.compile(`component ${component}`, { $ref: `#/components/schemas/${component}` });
    if (!v) return [{ where: "", message: `the spec has no schema named ${component}` }];
    return v(value) ? [] : describe(v.errors ?? []);
  }

  hasComponent(component: string): boolean {
    return !!this.doc.components?.schemas?.[component];
  }

  private resolve(node: any): any {
    let n = node;
    for (let i = 0; i < 10 && n && typeof n.$ref === "string"; i++) {
      const ptr = n.$ref.replace(/^#\//, "").split("/").map((s: string) => s.replace(/~1/g, "/").replace(/~0/g, "~"));
      n = ptr.reduce((acc: any, k: string) => acc?.[k], this.doc);
    }
    return n;
  }

  private compile(key: string, schema: any): ValidateFunction | null {
    if (this.compiled.has(key)) return this.compiled.get(key)!;
    let fn: ValidateFunction | null = null;
    try {
      fn = this.ajv.compile(rebase(schema, this.id));
    } catch (e: any) {
      // A spec that Ajv cannot compile is reported once, not hidden.
      fn = Object.assign(() => false, { errors: [{ instancePath: "", message: `the spec's schema couldn't be compiled: ${e?.message ?? e}` }] }) as any;
    }
    this.compiled.set(key, fn);
    return fn;
  }
}

/** Ajv's errors, folded to one line each, with the value the fake sent, and without the noise anyOf produces. */
function describe(errors: ErrorObject[]): Issue[] {
  const got = (e: ErrorObject) => {
    const d = (e as any).data;
    if (d === undefined) return "";
    const t = d === null ? "null" : Array.isArray(d) ? "an array" : typeof d === "object" ? "an object" : JSON.stringify(d).slice(0, 60);
    return ` (got ${t})`;
  };
  // A field allowed to be one of several shapes ("a string id, or the expanded object, or null"): where one branch
  // got further (it reported something deeper or more specific), the other branches' "must be <type>" are noise.
  const branchy = new Set(errors.filter((e) => e.keyword === "anyOf" || e.keyword === "oneOf").map((e) => e.instancePath));
  const isUnder = (p: string, base: string) => p === base || p.startsWith(`${base}/`);
  const keep: ErrorObject[] = [];
  const merged = new Map<string, Set<string>>();
  const structural = new Set(["type", "required", "const", "enum", "additionalProperties"]);
  for (const e of errors) {
    if (e.keyword === "anyOf" || e.keyword === "if") continue;
    if (e.keyword === "oneOf" && !Array.isArray(e.params.passingSchemas)) continue;
    if (structural.has(e.keyword) && branchy.has(e.instancePath)) {
      // Another branch got further: an error strictly inside this value, or a non-structural one at it.
      const deeper = errors.some((o) => o !== e && o.keyword !== "anyOf" && o.keyword !== "oneOf" && ((o.instancePath !== e.instancePath && isUnder(o.instancePath, e.instancePath)) || (o.instancePath === e.instancePath && !structural.has(o.keyword))));
      if (deeper) continue;
      if (e.keyword !== "type") {
        keep.push(e);
        continue;
      }
      const set = merged.get(e.instancePath) ?? new Set<string>();
      set.add(String((e.params as any).type));
      merged.set(e.instancePath, set);
      continue;
    }
    keep.push(e);
  }
  const seen = new Set<string>();
  const out: Issue[] = [];
  for (const [where, types] of merged) {
    const sample = errors.find((e) => e.instancePath === where && e.keyword === "type")!;
    out.push({ where, message: `must be ${[...types].join(" or ")}${got(sample)}` });
  }
  for (const e of keep) {
    let message = e.message ?? e.keyword;
    if (e.keyword === "required") message = `missing required field "${(e.params as any).missingProperty}"`;
    else if (e.keyword === "additionalProperties") message = `field "${(e.params as any).additionalProperty}" isn't in the spec`;
    else if (e.keyword === "enum") message = `must be one of ${JSON.stringify((e.params as any).allowedValues).slice(0, 160)}${got(e)}`;
    else if (e.keyword === "type") message = `must be ${(e.params as any).type}${got(e)}`;
    else if (e.keyword === "format") message = `must be a ${(e.params as any).format}${got(e)}`;
    else if (e.keyword === "const") message = `must be ${JSON.stringify((e.params as any).allowedValue)}${got(e)}`;
    const k = `${e.instancePath}|${message}`;
    if (seen.has(k)) continue;
    seen.add(k);
    out.push({ where: e.instancePath, message });
  }
  if (!out.length) {
    const first = errors[0];
    if (first) return [{ where: first.instancePath, message: first.message ?? first.keyword }];
  }
  return out.slice(0, 25);
}
