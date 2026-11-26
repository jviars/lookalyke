/**
 * How one app is checked against the vendor's published API descriptions.
 *
 * Each app config describes which published API descriptions and webhook checks apply to the fake's traffic.
 */
import type { Observed } from "../../src/core.js";

export type ResponseSeen = Extract<Observed, { kind: "response" }>;
export type WebhookSeen = Extract<Observed, { kind: "webhook" }>;

/** One problem found. `where` is a JSON pointer into the body ("/data/0/customer"). */
export interface Issue {
  where: string;
  message: string;
}

/** Where a vendor publishes its API description. Prefer immutable commits and versioned URLs when available. */
export interface SpecSource {
  /** A short name used in reports and the cache ("stripe", "google-calendar"). */
  name: string;
  url: string;
  /** What the vendor calls the version (a commit SHA, an API version date). */
  version: string;
  /** The description's license, for the notices file ("MIT", "Apache-2.0", "CC-BY-4.0"). */
  license: string;
  /** "json" (default) or "yaml". */
  format?: "json" | "yaml";
  /** Turn what was downloaded into an OpenAPI 3.x document (a Google discovery document, say). */
  transform?: (raw: any) => any;
}

/** One spec, and which of the app's traffic it covers. */
export interface SpecUse {
  source: SpecSource;
  /** Which of this app's answers this spec describes. Default: all of them. */
  match?: (e: ResponseSeen) => boolean;
  /**
   * The fake's path (after the app's own prefix, e.g. "/v1/customers/cus_1" for /stripe/v1/customers/cus_1) as the
   * spec writes it. Strip a server base path here ("/client/v4/zones" -> "/zones"). Return null to skip.
   */
  mapPath?: (path: string, e: ResponseSeen) => string | null;
}

export interface Allowed {
  /** "GET /v1/customers/{customer}" (the spec's template), or a RegExp over it. Omit for any operation. */
  op?: string | RegExp;
  /** Matches the issue's text ("/data/0/foo: must have required property 'bar'"), or "unmatched" for a path the spec lacks. */
  issue?: RegExp;
  /** Why this difference is right or deliberate. Required: an allowance with no reason is a bug being hidden. */
  why: string;
}

export interface AppConformance {
  /** The app's id in the registry ("stripe"). */
  app: string;
  specs: SpecUse[];
  /**
   * Checks the specs cannot express (a GraphQL schema, a webhook payload with no published schema). Return issues;
   * an empty list means it passed; `null` means this answer is not something this check covers.
   */
  check?: (e: ResponseSeen) => Issue[] | null;
  checkWebhook?: (e: WebhookSeen) => Issue[] | null;
  /** Differences that are right or deliberate. Each needs a reason, shown in the report. */
  allowed?: Allowed[];
}
