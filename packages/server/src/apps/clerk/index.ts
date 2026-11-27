import clerkPlugin, { getClerkStore } from "@emulators/clerk";
import { defineApp, json, type Lk } from "../../define-app.js";
import { emulateState } from "../../emulate-adapter.js";
import { dataPanel, foldBasicClient, mountPlugin, parseBodyText, parseJson, withBody, withResponseBody } from "../kit.js";
import { beforeMetadataChange, extendBackend, sessionJwk, toMillis } from "./backend.js";
import { CLERK_EVENTS, describeClerk } from "./describe.js";
import { extendFrontend, frontendAllows } from "./frontend.js";
import { emitFor, signSvix, traceId } from "./hooks.js";
import { clerkOpen, extendOAuth } from "./oauth.js";
import { busySpringWeek, tidySeed } from "./seed.js";
import { clerkTriggers } from "./triggers.js";

const state = () => ({ ...emulateState(), seed: null as string | null });
export type ClerkState = ReturnType<typeof state>;

/**
 * Clerk's words for each status: a short `message`, the fuller `long_message`, and a snake_case `code`. A key Clerk
 * does not know is `clerk_key_invalid`, and no key at all is `authorization_header_format_invalid` (the Backend API's
 * error reference on clerk.com/docs); `long_message` carries Lookalyke's own hint about which key to use.
 */
const SHORT: Record<number, [code: string, message: string]> = {
  400: ["bad_request", "Bad request"],
  401: ["clerk_key_invalid", "The provided Clerk Secret Key is invalid. Make sure that your Clerk Secret Key is correct."],
  403: ["forbidden", "Forbidden"],
  404: ["resource_not_found", "Resource not found"],
  422: ["form_param_value_invalid", "Invalid value"],
  429: ["too_many_requests", "Too many requests"],
};
const clerkError = (status: number, message: string) => {
  let [code, short] = SHORT[status] ?? (status >= 500 ? ["internal_server_error", "Internal server error"] : ["bad_request", "Bad request"]);
  if (status === 401 && message.startsWith("No API key")) [code, short] = ["authorization_header_format_invalid", "Invalid Authorization header format"];
  return json({ errors: [{ message: short, long_message: message, code, meta: {} }], clerk_trace_id: traceId() }, status);
};

/** The plugin's codes are SHOUTING_CASE; Clerk's are snake_case, and its error bodies carry a trace id. */
const CODES: Record<string, string> = { UNAUTHORIZED: "clerk_key_invalid", RESOURCE_NOT_FOUND: "resource_not_found", DUPLICATE_RECORD: "form_identifier_exists", INVALID_REQUEST_BODY: "form_param_missing", SESSION_NOT_ACTIVE: "session_not_active" };

const MEMBERSHIPS = /^\/v1\/organizations\/[^/]+\/memberships$/;
const MEMBERSHIP = /^\/v1\/organizations\/([^/]+)\/memberships\/([^/]+)$/;
const METADATA_FIELDS = ["public_metadata", "private_metadata", "unsafe_metadata"];

/**
 * Clerk: the Backend API (users, email addresses, organizations, memberships, invitations, sessions and session tokens,
 * JWKS), Clerk as an OAuth provider, the Frontend API paths a browser needs to start (`/v1/environment`, `/v1/client`),
 * and webhooks, answered by emulate's Clerk plugin and kept per sandbox. Use `@clerk/backend` with
 * `apiUrl: "<address>/clerk"` and `secretKey` set to the sandbox's key. The sandbox's public key opens the two Frontend
 * API paths here, but it is not a Clerk publishable key (`pk_test_` + the base64 of "<Frontend API host>$"), which is
 * what `authenticateRequest` and ClerkJS ask for: see the first note.
 */
export default defineApp<ClerkState>({
  id: "clerk",
  name: "Clerk",
  path: "/clerk",
  category: "Sign-in",
  auth: [{ kind: "bearer" }, { kind: "basic-pass" }, { kind: "query", name: "publishable_key" }, { kind: "query", name: "_clerk_publishable_key" }, { kind: "query", name: "__clerk_publishable_key" }, { kind: "header", name: "x-clerk-publishable-key" }],
  error: clerkError,
  state,
  open: clerkOpen,
  publicKeyAllows: frontendAllows,
  sign: signSvix,
  describe: describeClerk,
  events: CLERK_EVENTS,
  routes(app) {
    mountPlugin(app, {
      plugin: clerkPlugin,
      rateLimit: false,
      user: { login: "instance", id: 0, scopes: ["*"] },
      seed: (store, baseUrl, lk: Lk<ClerkState>) => {
        if (lk.state.seed === "busy-spring-week") busySpringWeek(store, baseUrl);
      },
      tidySeed: (store) => tidySeed(store),
      persistTokens: true,
      extend: (parts) => {
        const cs = getClerkStore(parts.store);
        // Clerk refuses a second user with the same email address or username; the plugin does not.
        parts.app.use("/v1/users", async (c: any, next: () => Promise<void>) => {
          if (c.req.method !== "POST") return next();
          const body = parseBodyText(await c.req.raw.clone().text());
          const emails: string[] = ([] as unknown[]).concat(body.email_address ?? []).map(String);
          const taken = (what: string, param: string) => c.json({ errors: [{ message: `That ${what} is taken. Please try another.`, long_message: `That ${what} is taken. Please try another.`, code: "form_identifier_exists", meta: { param_name: param } }], clerk_trace_id: traceId() }, 422);
          if (emails.some((e) => cs.emailAddresses.findOneBy("email_address", e))) return taken("email address", "email_address");
          if (typeof body.username === "string" && body.username && cs.users.findOneBy("username", body.username)) return taken("username", "username");
          return next();
        });
        // GET /v1/users/count takes the same filters as the list (the SDK asks for the count with them); the plugin counts everyone.
        parts.app.get("/v1/users/count", async (c: any) => {
          const url = new URL(c.req.url);
          url.pathname = "/v1/users";
          url.searchParams.set("limit", "1");
          url.searchParams.set("offset", "0");
          const res = await parts.app.fetch(new Request(url, { headers: c.req.raw.headers }));
          const j: any = await res.json();
          return res.status === 200 ? c.json({ object: "total_count", total_count: j.total_count }) : c.json(j, res.status);
        });
        extendBackend(parts);
        extendFrontend(parts);
        extendOAuth(parts);
      },
      wrapTokens: { paths: /^\/oauth\/token$/, fields: ["access_token"] },
      around: async (req, lk, run) => {
        const url = new URL(req.url);
        const path = url.pathname;
        if (req.method === "POST" && path === "/oauth/token") return run(await foldBasicClient(req));
        const ua = req.headers.get("user-agent");
        // Since API version 2026-05-12 "PATCH /v1/users/{user_id} no longer accepts" the metadata fields (nor does the
        // organization one): they are written through /metadata. Here they are left out of the update, not refused
        // (the upgrade guide does not say what Clerk answers when they are sent).
        if (req.method === "PATCH" && /^\/v1\/(users|organizations)\/[^/]+$/.test(path) && !beforeMetadataChange(req.headers.get("clerk-api-version"))) {
          const text = await req.text();
          const body = parseJson(text);
          const has = body && typeof body === "object" && METADATA_FIELDS.some((k) => k in body);
          if (has) for (const k of METADATA_FIELDS) delete body[k];
          req = withBody(req, has ? JSON.stringify(body) : text);
        }
        // DeleteOrganizationMembership answers the membership that was removed (and so does the webhook); the plugin
        // answers a "deleted object" stub, so the membership is read before it goes.
        const leaving = req.method === "DELETE" ? MEMBERSHIP.exec(path) : null;
        let left: unknown = null;
        if (leaving) {
          const list = await run(new Request(new URL(`/v1/organizations/${leaving[1]}/memberships?limit=500`, url), { headers: req.headers }));
          const all = list.status === 200 ? parseJson(await list.text()) : null;
          left = (all?.data ?? []).find((m: any) => m?.public_user_data?.user_id === leaving[2]) ?? null;
        }
        let res = await run(req);
        // Clerk says exactly `application/json`, and its SDK only parses a body when it does.
        if ((res.headers.get("content-type") ?? "").includes("json") && res.headers.get("content-type") !== "application/json") {
          const h = new Headers(res.headers);
          h.set("content-type", "application/json");
          res = new Response(res.body, { status: res.status, statusText: res.statusText, headers: h });
        }
        if (!(res.headers.get("content-type") ?? "").includes("json")) return res;
        if (res.status >= 400) return shapeError(res, req.method, path);
        if (res.status !== 200 || !path.startsWith("/v1/")) return res;
        let j = parseJson(await res.clone().text());
        if (j === null || typeof j !== "object") return res;
        // Milliseconds, as Clerk sends every `*_at` (see toMillis); the webhooks below carry the same numbers.
        j = toMillis(j);
        if (req.method === "GET" && path === "/v1/jwks" && Array.isArray(j.keys)) j.keys.push(sessionJwk());
        // Clerk's user list is a bare array (the count comes from /v1/users/count); the plugin wraps it like the other lists.
        if (req.method === "GET" && path === "/v1/users" && Array.isArray(j.data)) j = j.data;
        // GetSessionList is a bare array too, unless `paginated=true` is sent (which @clerk/backend always does).
        if (req.method === "GET" && path === "/v1/sessions" && Array.isArray(j.data) && url.searchParams.get("paginated") !== "true") j = j.data;
        if (leaving && left) j = toMillis(left);
        if (req.method === "POST" && /^\/v1\/users\/[^/]+\/verify_password$/.test(path)) {
          // VerifyPassword: 200 `{ verified: true }` is "The provided password was correct."; a wrong one is 422.
          if (j.verified !== true) return json({ errors: [{ message: "incorrect password", long_message: "The provided password is not the one the user has set", code: "incorrect_password", meta: {} }], clerk_trace_id: traceId() }, 422);
          j = { verified: true };
        }
        const text = JSON.stringify(j);
        if (req.method !== "GET") emitFor(lk, req.method, path, text, ua);
        return withResponseBody(res, text);
      },
    });
    clerkTriggers.attach(app);
  },
  seeds: {
    "busy-spring-week": (lk) => {
      lk.state.seed = "busy-spring-week";
    },
  },
  triggers: clerkTriggers.list,
  data: dataPanel([
    {
      id: "users",
      label: "Users",
      key: "clerk.users",
      map: (u, all) => {
        const emails = all("clerk.emails").filter((e) => e.user_id === u.clerk_id);
        const primary = emails.find((e) => e.is_primary) ?? emails[0];
        return { id: u.clerk_id, primary: primary?.email_address ?? u.username ?? u.clerk_id, secondary: [u.first_name, u.last_name].filter(Boolean).join(" "), meta: u.banned ? "banned" : u.locked ? "locked" : "", tone: u.banned || u.locked ? "error" : undefined };
      },
    },
    { id: "orgs", label: "Organizations", key: "clerk.orgs", map: (o) => ({ id: o.clerk_id, primary: o.name, secondary: o.slug, meta: `${o.members_count} ${o.members_count === 1 ? "member" : "members"}` }) },
    { id: "sessions", label: "Sessions", key: "clerk.sessions", map: (s, all) => ({ id: s.clerk_id, primary: s.clerk_id, secondary: all("clerk.users").find((u) => u.clerk_id === s.user_id)?.username ?? s.user_id, meta: s.status, tone: s.status === "active" ? "ok" : "muted" }) },
  ]),
  notes: [
    "The sandbox's secret key is the Backend API's `sk_` key (`Authorization: Bearer <key>`). The sandbox's public key is allowed only on `/v1/environment` and `/v1/client`; it is not a Clerk publishable key, which is `pk_test_` + the base64 of `<Frontend API host>$`. `verifyToken(token, { secretKey, apiUrl })` needs none. `authenticateRequest` needs a well-formed one (make it from this server's host, which must contain a dot: 127.0.0.1:4100, not localhost) and then accepts a session token sent as `Authorization: Bearer`; the cookie and handshake flows of a browser, and ClerkJS, need Clerk's Frontend API, which this fake does not have.",
    "Timestamps (`created_at`, `expire_at`...) are milliseconds, as Clerk's are. Session tokens are version 2 (`v: 2`, the organization in `o`, permissions in `fea` / `o.per` / `o.fpm`) with the header `@clerk/backend` checks, and last an hour unless `expires_in_seconds` says otherwise. They are signed with a key made when the server starts, so ones minted before a restart no longer verify.",
    "Metadata follows API version 2026-05-12: `PATCH .../metadata` deep-merges and a key set to null is removed, `PUT .../metadata` replaces, and metadata sent to plain `PATCH /v1/users/{id}` or `/v1/organizations/{id}` is left out. Send an older `Clerk-API-Version` to get the older behaviour.",
    "Webhooks are Svix-signed (`svix-id`, `svix-timestamp`, `svix-signature`) with the sandbox's webhook secret, and go to the address set under Webhooks: Clerk has no API for registering endpoints.",
    "Sign in with Clerk (OAuth): client id `lookalyke-<hex>` and client secret = the sandbox's secret key. Set the authorize, token and userinfo addresses by hand: `/.well-known/openid-configuration` only answers a request that carries the sandbox's key, which an OIDC client does not send.",
    "Not covered: ClerkJS sign-in and sign-up flows (`/v1/client/sign_ins`...), email and SMS delivery, passkeys, SAML.",
  ],
});

/** Clerk's shape for an error the plugin (or emulate's core, for a path nothing answers) made. */
async function shapeError(res: Response, method: string, path: string): Promise<Response> {
  try {
    const j = JSON.parse(await res.clone().text());
    // Nothing answers this path: emulate's core says so in GitHub's shape. Clerk's own words for it:
    if (res.status === 404 && j && !Array.isArray(j.errors) && typeof j.message === "string") {
      return withResponseBody(res, JSON.stringify({ errors: [{ message: "not found", long_message: "Resource not found", code: "resource_not_found", meta: {} }], clerk_trace_id: traceId() }));
    }
    if (!j || !Array.isArray(j.errors)) return res;
    // Adding someone who is already a member: Clerk's 400 `already_a_member_in_organization`.
    if (method === "POST" && MEMBERSHIPS.test(path) && j.errors[0]?.code === "DUPLICATE_RECORD") {
      return json({ errors: [{ message: "already a member", long_message: "The user is already a member of the organization.", code: "already_a_member_in_organization", meta: {} }], clerk_trace_id: traceId() }, 400);
    }
    j.errors = j.errors.map((e: any) => ({ ...e, code: CODES[e?.code] ?? e?.code, meta: e?.meta ?? {} }));
    j.clerk_trace_id ??= traceId();
    return withResponseBody(res, JSON.stringify(j));
  } catch {
    return res;
  }
}
