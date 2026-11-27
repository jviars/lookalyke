/**
 * Google, one app made of six parts, each checked against what Google itself publishes:
 *
 *   Calendar, Drive, Gmail, OAuth2 userinfo, Gemini (v1beta and v1), Places (New)
 *       Google's discovery documents (https://developers.google.com/discovery), turned into OpenAPI by
 *       ../google-discovery.ts. The URLs are not versioned, so each is pinned by its `revision` (a date).
 *   Maps web services (geocoding, legacy Places, directions, distance matrix)
 *       github.com/googlemaps/openapi-specification (Apache-2.0), the last commit that shipped dist/ before the
 *       repository was emptied in 2026.
 *   Sign-in (OAuth 2.0 and OpenID Connect)
 *       Google publishes no API description for accounts.google.com and oauth2.googleapis.com, so these answers are
 *       checked by hand against its written reference: https://developers.google.com/identity/openid-connect/openid-connect
 *       and https://developers.google.com/identity/protocols/oauth2/web-server (see checkSignin).
 */
import { fromDiscovery } from "../google-discovery.js";
import type { AppConformance, Issue, ResponseSeen, SpecSource } from "../types.js";

const FETCHED = "fetched 2026-11-27";
const disc = (name: string, url: string, revision: string, errors: "legacy" | "aip193"): SpecSource => ({
  name,
  url,
  version: `rev ${revision} (${FETCHED})`,
  license: "CC-BY-4.0",
  transform: fromDiscovery({ errors, revision }),
});

export const calendarSpec = disc("google-calendar", "https://www.googleapis.com/discovery/v1/apis/calendar/v3/rest", "20261118", "legacy");
export const driveSpec = disc("google-drive", "https://www.googleapis.com/discovery/v1/apis/drive/v3/rest", "20261117", "legacy");
export const gmailSpec = disc("google-gmail", "https://www.googleapis.com/discovery/v1/apis/gmail/v1/rest", "20261116", "legacy");
export const oauth2Spec = disc("google-oauth2", "https://www.googleapis.com/discovery/v1/apis/oauth2/v2/rest", "20200213", "legacy");
export const geminiSpec = disc("google-gemini", "https://generativelanguage.googleapis.com/$discovery/rest?version=v1beta", "20261126", "aip193");
export const geminiV1Spec = disc("google-gemini-v1", "https://generativelanguage.googleapis.com/$discovery/rest?version=v1", "20261126", "aip193");
export const placesSpec = disc("google-places", "https://places.googleapis.com/$discovery/rest?version=v1", "20261123", "aip193");

// "chore: update dist folder [skip ci]", 2023-10-03 (info.version 1.22.5).
const MAPS_SHA = "ef437434d55ad2d988c0fc8c0b3d14fe2dcb7441";
export const mapsSpec: SpecSource = {
  name: "google-maps",
  url: `https://raw.githubusercontent.com/googlemaps/openapi-specification/${MAPS_SHA}/dist/google-maps-platform-openapi3.json`,
  version: `1.22.5 (${MAPS_SHA.slice(0, 12)})`,
  license: "Apache-2.0",
};

const part = (...parts: string[]) => (e: ResponseSeen) => parts.includes(e.part ?? "");

function driveTransfer(e: ResponseSeen): "download" | "export" | "resumable" | null {
  if (e.part !== "drive" || e.status !== 200) return null;
  const query = new URLSearchParams(e.query);
  if (e.method === "GET" && /^\/drive\/v3\/files\/[^/]+\/export$/.test(e.path)) return "export";
  if (e.method === "GET" && /^\/drive\/v3\/files\/[^/]+$/.test(e.path) && query.get("alt") === "media") return "download";
  if (e.method === "POST" && e.path === "/upload/drive/v3/files" && query.get("uploadType") === "resumable") return "resumable";
  return null;
}

// The discovery document describes JSON metadata. The Drive guides describe these alternate responses:
// https://developers.google.com/workspace/drive/api/guides/manage-downloads
// https://developers.google.com/workspace/drive/api/guides/manage-uploads
function checkDriveTransfer(e: ResponseSeen): Issue[] | null {
  switch (driveTransfer(e)) {
    case "download":
      return e.contentType ? [] : [{ where: "", message: "a file download must identify the media type" }];
    case "export":
      return e.contentType.split(";")[0] === new URLSearchParams(e.query).get("mimeType") ? [] : [{ where: "", message: "a file export must use the requested media type" }];
    case "resumable":
      return !e.resBody ? [] : [{ where: "", message: "resumable upload initiation must have an empty body" }];
    default:
      return null;
  }
}

const only = (v: Record<string, unknown>, keys: string[], what: string): Issue[] =>
  Object.keys(v).filter((k) => !keys.includes(k)).map((k) => ({ where: `/${k}`, message: `${what} has no field "${k}"` }));
const need = (v: Record<string, unknown>, fields: Record<string, "string" | "number" | "boolean" | "object">): Issue[] =>
  Object.entries(fields).flatMap(([k, t]) => (typeof v[k] === t && v[k] !== null ? [] : [{ where: `/${k}`, message: `must be a ${t} (got ${v[k] === undefined ? "nothing" : JSON.stringify(v[k]).slice(0, 40)})` }]));

/**
 * Sign-in: the token endpoint, OpenID Connect userinfo, the signing keys and the discovery document, as Google's
 * identity guides describe them. `null` for everything else (the consent page is Lookalyke's own, and the OAuth2 v2
 * userinfo and tokeninfo methods have a discovery document).
 */
function checkSignin(e: ResponseSeen): Issue[] | null {
  if (e.part !== "signin") return null;
  let v: any = null;
  try {
    v = JSON.parse(e.resBody ?? "");
  } catch {
    /* not JSON */
  }
  const obj = v && typeof v === "object" && !Array.isArray(v);
  const notJson: Issue[] = [{ where: "", message: "must be a JSON object" }];

  if (e.method === "GET" && e.path === "/o/oauth2/v2/auth") return []; // the sign-in page, or the redirect back to the app
  if (e.method === "POST" && /^\/(?:oauth2\/(?:v4\/)?token|token)$/.test(e.path)) {
    if (!obj) return notJson;
    // "error" and "error_description": RFC 6749 5.2, which Google's token endpoint follows.
    if (e.status >= 400) return [...need(v, { error: "string" }), ...only(v, ["error", "error_description"], "a token error")];
    return [
      ...need(v, { access_token: "string", expires_in: "number", scope: "string", token_type: "string" }),
      ...(v.token_type === "Bearer" ? [] : [{ where: "/token_type", message: `must be "Bearer" (got ${JSON.stringify(v.token_type)})` }]),
      ...only(v, ["access_token", "expires_in", "refresh_token", "refresh_token_expires_in", "scope", "token_type", "id_token"], "a token response"),
    ];
  }
  if (/^\/(?:userinfo|v1\/userinfo|oauth2\/v3\/userinfo)$/.test(e.path)) {
    if (!obj) return notJson;
    if (e.status >= 400) return need(v, { error: "object" });
    return [...need(v, { sub: "string" }), ...only(v, ["sub", "name", "given_name", "family_name", "picture", "email", "email_verified", "hd"], "OpenID Connect userinfo")];
  }
  if (e.method === "GET" && e.path === "/oauth2/v3/certs") {
    if (!obj || !Array.isArray(v.keys) || !v.keys.length) return [{ where: "/keys", message: "must be a non-empty list of JSON Web Keys" }];
    return v.keys.flatMap((k: any, i: number) => need(k ?? {}, { kty: "string", alg: "string", use: "string", kid: "string", n: "string", e: "string" }).map((x) => ({ where: `/keys/${i}${x.where}`, message: x.message })));
  }
  if (e.method === "GET" && e.path === "/oauth2/v1/certs") {
    return obj && Object.values(v).every((pem) => typeof pem === "string" && pem.includes("BEGIN CERTIFICATE")) ? [] : [{ where: "", message: "must map each key id to a PEM certificate" }];
  }
  if (e.method === "GET" && e.path === "/.well-known/openid-configuration") {
    if (!obj) return notJson;
    const lists = ["response_types_supported", "subject_types_supported", "id_token_signing_alg_values_supported", "scopes_supported", "claims_supported"];
    return [
      ...need(v, { issuer: "string", authorization_endpoint: "string", token_endpoint: "string", userinfo_endpoint: "string", revocation_endpoint: "string", jwks_uri: "string" }),
      ...lists.filter((k) => !Array.isArray(v[k])).map((k) => ({ where: `/${k}`, message: "must be a list" })),
      ...(Array.isArray(v.claims_supported) && v.claims_supported.includes("locale") ? [{ where: "/claims_supported", message: "Google no longer lists the locale claim" }] : []),
    ];
  }
  if (/^\/(?:oauth2\/v3\/)?tokeninfo$/.test(e.path)) {
    if (!obj) return notJson;
    // Every value is a string here, numbers and booleans included (exp, expires_in, email_verified).
    if (e.status >= 400) return [...need(v, { error: "string" }), ...only(v, ["error", "error_description"], "a tokeninfo error")];
    return Object.entries(v).filter(([, x]) => typeof x !== "string").map(([k]) => ({ where: `/${k}`, message: "tokeninfo answers every value as a string" }));
  }
  if (e.method === "POST" && /^\/(?:oauth2\/)?revoke$/.test(e.path)) {
    if (e.status < 400) return [];
    return obj ? [...need(v, { error: "string" }), ...only(v, ["error", "error_description"], "a revocation error")] : notJson;
  }
  return null;
}

const google: AppConformance = {
  app: "google",
  check: (e) => checkDriveTransfer(e) ?? checkSignin(e),
  specs: [
    { source: calendarSpec, match: part("calendar") },
    { source: driveSpec, match: (e) => e.part === "drive" && !driveTransfer(e) },
    { source: gmailSpec, match: part("gmail") },
    { source: oauth2Spec, match: (e) => e.part === "signin" && /^\/(oauth2\/v2\/(userinfo|tokeninfo)|userinfo\/v2\/me)$/.test(e.path) },
    { source: geminiSpec, match: (e) => e.part === "gemini" && e.path.startsWith("/v1beta/") },
    { source: geminiV1Spec, match: (e) => e.part === "gemini" && e.path.startsWith("/v1/") },
    { source: mapsSpec, match: (e) => e.part === "maps" && e.path.startsWith("/maps/api/") },
    { source: placesSpec, match: (e) => e.part === "maps" && e.path.startsWith("/v1/places") },
  ],
  allowed: [
    { op: /^POST \/o\/oauth2\/v2\/auth\/(?:decision|callback)$/, issue: /^unmatched$/, why: "These form submissions belong to Lookalyke's local OAuth consent page." },
    { op: /^GET \/(?:nothing\/here|calendar\/v3\/something\/unknown)$/, issue: /^unmatched$/, why: "These deliberately nonexistent routes exercise the Google 404 response." },
    { op: /^POST \/(?:directions\/v2:computeRoutes|distancematrix\/v2:computeRouteMatrix)$/, issue: /^unmatched$/, why: "The Routes API has no public description: routes.googleapis.com/$discovery/rest answers 403 and the discovery directory doesn't list it. google.test.ts asserts both answers and their field masks against the Routes API reference." },
    { op: "GET /maps/api/directions/json", issue: /^\/geocoded_waypoints\/\d+\/types\/\d+: must be one of /, why: "A waypoint that geocodes to a business carries that place's types (bakery, food, store), which the 2023 description's enum of address types leaves out; the same description types a Geocoding result's `types` as open strings." },
    { op: "GET /maps/api/place/details/json", issue: /^\/: missing required field "result"$/, why: "A Place Details lookup that fails (NOT_FOUND, INVALID_REQUEST) answers only html_attributions and status at Google; there is no place to put in `result`." },
  ],
};

export default google;
