/**
 * Google, one app made of six parts, each checked against what Google itself publishes:
 *
 *   Calendar, Drive, Gmail, OAuth2 userinfo, Gemini (v1beta and v1), Places (New)
 *       Google's discovery documents (https://developers.google.com/discovery), turned into OpenAPI by
 *       ../google-discovery.ts. The URLs are not versioned, so each is pinned by its `revision` (a date).
 *   Maps web services (geocoding, legacy Places, directions, distance matrix)
 *       github.com/googlemaps/openapi-specification (Apache-2.0), the last commit that shipped dist/ before the
 *       repository was emptied in 2026.
 */
import { fromDiscovery } from "../google-discovery.js";
import type { AppConformance, Issue, ResponseSeen, SpecSource } from "../types.js";

const FETCHED = "fetched 2026-11-26";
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
export const geminiSpec = disc("google-gemini", "https://generativelanguage.googleapis.com/$discovery/rest?version=v1beta", "20261125", "aip193");
export const geminiV1Spec = disc("google-gemini-v1", "https://generativelanguage.googleapis.com/$discovery/rest?version=v1", "20261125", "aip193");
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

const google: AppConformance = {
  app: "google",
  check: checkDriveTransfer,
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
  ],
};

export default google;
