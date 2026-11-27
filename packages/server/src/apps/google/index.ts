import { defineApp, json, lkOf, type DataPanel, type FakeApp, type FakeContext, type Lk, type Note, type SavedRecordDto } from "../../define-app.js";
import { describeAi } from "../ai-shared.js";
import { describeWorkspace, snapshotOf } from "./describe.js";
import { geminiRoutes } from "./gemini.js";
import { mapsRoutes } from "./maps.js";
import { cloudErr, errorInfo, gErr, googleSettings, googleState, hasAnyScope, legacyFailure, legacyStatusFor, parseJson, partOf, PART_LABEL, subPathOf, type GooglePartId, type GoogleState } from "./shared.js";
import { errorPage, googleOpen, lookupAccess, signinRoutes } from "./signin.js";
import { workspaceRoutes } from "./workspace.js";

const TOKEN_PATH = /^\/(oauth2\/(v4\/)?token|token)$/;
const NEW_MAPS = /^\/(v1\/places|directions\/v2:|distancematrix\/v2:)/;
const SERVICE: Record<string, string> = { calendar: "calendar-json.googleapis.com", drive: "drive.googleapis.com", gmail: "gmail.googleapis.com" };

/** The token endpoint's error codes: RFC 6749 section 5.2, and Google's own for its outages ("internal_failure"). */
function tokenErrorCode(status: number) {
  if (status === 401) return "invalid_client";
  if (status === 429 || status === 503) return "temporarily_unavailable";
  return status >= 500 ? "internal_failure" : "invalid_request";
}

/** Google answers in several dialects; this picks the one the path in question uses. */
function googleError(status: number, message: string, c: Parameters<Parameters<typeof defineApp>[0]["error"]>[2]) {
  const sub = subPathOf(c);
  const part = partOf(sub);
  // The older Maps web services answer HTTP 200 and put the failure in `status`.
  if (part === "maps" && /^\/maps\/api\//.test(sub)) return json(legacyFailure(sub, legacyStatusFor(status), message), 200);
  if (part === "signin") {
    if (/^\/o\/oauth2\//.test(sub)) return status === 401 ? errorPage(401, "Error 401: invalid_client", "The OAuth client was not found. Copy the client id from this sandbox's Connect panel.") : errorPage(status, `Error ${status}`, message);
    // The token names no sandbox here, so nothing could look it up: Google's own answer to a token it doesn't know.
    if (status === 401 && /^\/(oauth2\/)?revoke$/.test(sub)) return json({ error: "invalid_token", error_description: "Token expired or revoked" }, 400);
    if (status === 401 && /^(\/oauth2\/v[23])?\/tokeninfo$/.test(sub)) return json({ error: "invalid_token", error_description: "Invalid Value" }, 400);
    if (TOKEN_PATH.test(sub)) return json({ error: tokenErrorCode(status), error_description: status === 401 ? "Unauthorized" : status >= 500 ? "Backend Error" : message }, status, { "cache-control": "no-store" });
  }
  // The pipeline refused the key before the fake ran: was there none, or one nobody issued?
  const refused = status === 401 ? (/^No API key/.test(message) ? "missing" : /^Invalid API key/.test(message) ? "invalid" : null) : null;
  if (part === "gemini" || (part === "maps" && NEW_MAPS.test(sub))) {
    const service = part === "gemini" ? "generativelanguage.googleapis.com" : sub.startsWith("/v1/places") ? "places.googleapis.com" : "routes.googleapis.com";
    // Google turns away a key it doesn't know with 400 API_KEY_INVALID, and a call with no key at all with 403.
    if (refused === "invalid") return cloudErr(400, message, { status: "INVALID_ARGUMENT", details: [errorInfo("API_KEY_INVALID", service)] });
    if (refused === "missing") return cloudErr(403, message, { status: "PERMISSION_DENIED" });
    return cloudErr(status, message);
  }
  if (refused && part && SERVICE[part]) {
    const missing = refused === "missing";
    return gErr(401, message, { reason: missing ? "required" : "authError", itemMessage: missing ? "Login Required." : "Invalid Credentials", location: "Authorization", locationType: "header", details: [errorInfo(missing ? "CREDENTIALS_MISSING" : "ACCESS_TOKEN_TYPE_UNSUPPORTED", SERVICE[part]!)] });
  }
  return gErr(status, message);
}

/**
 * Gemini and Maps take a key, but the pipeline also lets through anything shaped like a sign-in token (it only reads the
 * sandbox's name off it). So here a token has to be one this sandbox really issued and still honours, with a scope that
 * covers the call, or it is turned away like a bad key.
 */
function credentialProblem(c: FakeContext, part: "gemini" | "maps"): Response | null {
  const lk = lkOf<GoogleState>(c);
  const url = new URL(c.req.url);
  const bearer = /^Bearer\s+(.+)$/i.exec(c.req.header("authorization") ?? "")?.[1]?.trim();
  const carried = [bearer, c.req.header("x-goog-api-key"), url.searchParams.get("key"), url.searchParams.get("access_token")].filter((x): x is string => !!x);
  if (carried.some((k) => k === lk.sandbox.secretKey || k === lk.sandbox.publicKey)) return null;
  for (const k of carried) {
    const rec = lookupAccess(lk, k);
    if (!rec) continue;
    if (lk.settings.checkScopes === false || hasAnyScope(rec.scope, part === "gemini" ? ["generative-language", "generative-language.retriever", "cloud-platform"] : ["cloud-platform"])) return null;
    lk.note({ sentence: `Refused ${rec.email}: the sign-in token does not allow ${part === "gemini" ? "Gemini" : "Maps"}`, title: "Missing permission", attention: true });
    if (part === "maps" && /^\/maps\/api\//.test(subPathOf(c))) return googleError(403, "Request had insufficient authentication scopes.", c);
    return cloudErr(403, "Request had insufficient authentication scopes.", { status: "PERMISSION_DENIED", details: [errorInfo("ACCESS_TOKEN_SCOPE_INSUFFICIENT", part === "gemini" ? "generativelanguage.googleapis.com" : "places.googleapis.com")] });
  }
  lk.note({ sentence: `Refused a ${part === "gemini" ? "Gemini" : "Maps"} request: the token is not one this sandbox issued, or has expired`, title: "Refused request", attention: true });
  // A bearer token nobody issued is 401 UNAUTHENTICATED; a key (header or ?key=) nobody issued is the 400 an unknown API key gets.
  if (!bearer) return googleError(401, `Invalid API key provided. Use the sandbox's key from Connect.`, c);
  return part === "maps" && /^\/maps\/api\//.test(subPathOf(c))
    ? googleError(401, "Request had invalid authentication credentials.", c)
    : cloudErr(401, "Request had invalid authentication credentials. Expected an API key or an OAuth 2 access token that this sandbox issued.", { status: "UNAUTHENTICATED", details: [errorInfo("ACCESS_TOKEN_TYPE_UNSUPPORTED", part === "gemini" ? "generativelanguage.googleapis.com" : "places.googleapis.com")] });
}

const when = (iso: string | null | undefined) => {
  const t = iso ? new Date(iso) : null;
  return t && !Number.isNaN(t.getTime()) ? t.toISOString().replace("T", " ").slice(0, 16) : "";
};

const dataPanel: DataPanel<GoogleState> = {
  collections(lk: Lk<GoogleState>) {
    const snap = snapshotOf(lk);
    const users: SavedRecordDto[] = lk.state.users.map((u) => ({ id: u.sub, primary: u.name, secondary: u.email, meta: `Google ID ${u.sub}` }));
    const events: SavedRecordDto[] = snap("calendar_events")
      .filter((e) => e.status !== "cancelled")
      .sort((a, b) => String(a.start_date_time ?? a.start_date).localeCompare(String(b.start_date_time ?? b.start_date)))
      .slice(0, 200)
      .map((e) => ({ id: e.google_id, primary: e.summary || "(no title)", secondary: e.location ?? "", meta: when(e.start_date_time) || String(e.start_date ?? "") }));
    const files: SavedRecordDto[] = snap("drive_items")
      .slice(0, 200)
      .map((f) => ({ id: f.google_id, primary: f.name, secondary: f.mime_type === "application/vnd.google-apps.folder" ? "Folder" : f.mime_type, meta: f.trashed ? "In the trash" : f.size ? `${f.size} bytes` : "", tone: f.trashed ? ("muted" as const) : undefined }));
    const mail: SavedRecordDto[] = snap("messages")
      .sort((a, b) => Number(b.internal_date) - Number(a.internal_date))
      .slice(0, 200)
      .map((m) => ({ id: m.gmail_id, primary: m.subject || "(no subject)", secondary: m.from, meta: `${when(new Date(Number(m.internal_date)).toISOString())}${(m.label_ids ?? []).includes("UNREAD") ? " \u00b7 unread" : ""}`, tone: (m.label_ids ?? []).includes("UNREAD") ? ("warn" as const) : undefined }));
    return [
      { id: "users", label: "Test users", records: users },
      { id: "events", label: "Calendar events", records: events },
      { id: "files", label: "Drive files", records: files },
      { id: "mail", label: "Gmail messages", records: mail },
    ];
  },
};

/**
 * Google: ONE app made of six parts (Sign-in, Calendar, Drive, Gmail, Gemini, Maps), each with its own on/off switch,
 * request count and Break things settings (see `partOf`). Point clients at `<address>/google`:
 *
 *   Sign-in   /o/oauth2/v2/auth, /oauth2/token, /userinfo, /oauth2/v3/certs        our own fake sign-in page (labelled)
 *   Calendar  /calendar/v3/...                                                      emulate's Google plugin + gap-fillers
 *   Drive     /drive/v3/..., /upload/drive/v3/...
 *   Gmail     /gmail/v1/users/me/...
 *   Gemini    /v1beta/models/{model}:generateContent                                @google/genai with baseUrl
 *   Maps      /maps/api/geocode/json, /maps/api/place/..., /v1/places:searchText, /directions/v2:computeRoutes
 *
 * One emulator per sandbox holds Calendar, Drive and Gmail, so Dana's calendar, files and mail belong to the same
 * test user the sign-in page signs in. Gemini is answered by the shared AI engine. Maps is written for Lookalyke.
 */
export default defineApp<GoogleState>({
  id: "google",
  name: "Google",
  path: "/google",
  category: "Sign-in",
  // Basic carries the OAuth client secret (the sandbox's secret key) on token requests.
  auth: [{ kind: "bearer" }, { kind: "header", name: "x-goog-api-key" }, { kind: "query", name: "key" }, { kind: "basic-pass" }],
  error: googleError,
  state: googleState,
  settings: googleSettings,
  partOf,
  open: googleOpen,
  // Only Maps has a key that is safe in a browser.
  publicKeyAllows: (method, path) => partOf(path) === "maps" && (method === "GET" || method === "POST"),
  routes(app: FakeApp) {
    app.use("*", async (c, next) => {
      const part = partOf(new URL(c.req.url).pathname);
      const bad = part === "gemini" || part === "maps" ? credentialProblem(c, part) : null;
      if (bad) return bad;
      await next();
    });
    signinRoutes(app);
    workspaceRoutes(app);
    geminiRoutes(app);
    mapsRoutes(app);
    app.all("*", (c) => {
      const path = new URL(c.req.url).pathname;
      (c.env.lk as Lk<any>).note({ sentence: `Google has nothing at ${path}`, title: "Not found", attention: true });
      return gErr(404, "Not Found");
    });
  },
  seeds: {
    "busy-spring-week": (lk) => {
      lk.state.seed = { name: "busy-spring-week", at: lk.now() };
    },
  },
  describe(req): Note | void {
    const part = partOf(req.path) as GooglePartId | undefined;
    if (!part) return { sentence: `Google answered ${req.method} ${req.path}`, title: "Google request" };
    if (part === "gemini") {
      const ai = describeAi("gemini", req);
      if (ai) return ai;
    }
    if (part === "calendar" || part === "drive" || part === "gmail") {
      const lk = req.lk;
      return describeWorkspace({ part, method: req.method, path: req.path, query: req.query, reqBody: parseJson(req.body), status: req.status, resBody: parseJson(req.response), lk, email: lk.state.users[0]?.email ?? "", before: snapshotOf(lk) });
    }
    if (part === "signin" && req.path.startsWith("/photo/")) return { sentence: "Showed a test user's profile picture", title: "Profile picture" };
    const answer = parseJson(req.response);
    // The older Maps services answer HTTP 200 and carry the failure in `status`.
    if (part === "maps" && typeof answer?.status === "string" && !["OK", "ZERO_RESULTS"].includes(answer.status)) {
      const msg = String(answer.error_message ?? "").replace(/\s+/g, " ").slice(0, 140);
      return { sentence: `Google Maps refused the request (${answer.status})${msg ? `: ${msg}` : ""}`, title: "Refused request", attention: answer.status === "UNKNOWN_ERROR" };
    }
    if (req.status >= 400) {
      const msg = String(answer?.error?.message ?? answer?.error_description ?? "").replace(/\s+/g, " ").slice(0, 140);
      return { sentence: `Google ${PART_LABEL[part]} refused the request (${req.status})${msg ? `: ${msg}` : ""}`, title: "Refused request" };
    }
    return { sentence: `Google ${PART_LABEL[part]} answered ${req.method} ${req.path}`, title: `${PART_LABEL[part]} request` };
  },
  notes: [
    "Sign-in answers Google's own oauth2.googleapis.com paths too: POST /revoke (token in the form body or the query string) and GET /tokeninfo, next to /oauth2/revoke and /oauth2/v3/tokeninfo.",
    "Sign-in is Lookalyke's own page (plainly labelled, not Google's), not a copy of Google's. Any web address is accepted as the redirect address unless you list some in settings. Tokens last 3599 seconds; a refresh token is issued when the app asks for access_type=offline. Id tokens are signed RS256 with a key made for this sandbox (/oauth2/v3/certs) and name https://accounts.google.com as the issuer.",
    "The OAuth client is lookalyke-<12 hex>.apps.googleusercontent.com (shown in Connect) with the sandbox's secret key as the client secret. The public discovery and key documents answer for the main sandbox when no client_id is given.",
    "Calendar, Drive and Gmail share one test user per sign-in (the secret key on its own acts as the default user in settings). Sign-in tokens are limited to the scopes the person allowed; turn off checkScopes in settings to let any token call anything.",
    "Calendar: events and calendars, free/busy, incremental sync. Recurring events are stored but not expanded. Drive: files, folders, uploads (media, multipart, resumable in one chunk or several), download, export of Docs types as their stored text, copy, trash, permissions. Gmail: messages, threads, labels, drafts, history, send (a message to another test user arrives in their inbox). Gmail ids made by emulate for drafts and imports are not Gmail-shaped.",
    "Gemini is answered by the shared AI engine (emulate's, which speaks Gemini's own dialect), so reply rules written for OpenAI or Anthropic apply here: text, streaming, function calling (each functionCall carries an `id` and a stand-in `thoughtSignature`, as Gemini 3 and later do) and JSON output. Lookalyke adds what the engine leaves out: counting tokens, embeddings (repeatable stand-ins) and the model list (Gemini 4, the Gemini 3 Flash models, gemini-2.5-flash-lite, gemini-embedding-2 and gemini-embedding-001; any model id is accepted in a request). This is the generateContent API, which Google now calls legacy: the Interactions API (POST /v1beta/interactions) is not covered. Files, grounding and caching are not supported.",
    "Maps is deterministic: seeded places in Maple Ridge, BC, and any other address gets coordinates made from a hash of its text, so the same address always has the same place. Roads are the straight line times 1.3; driving is 45 km/h. The older Maps services answer HTTP 200 with a status field; Places (New) and Routes use Google's error shape.",
  ],
  data: dataPanel,
});
