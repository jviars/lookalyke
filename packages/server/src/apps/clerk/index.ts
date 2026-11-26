import clerkPlugin, { getClerkStore } from "@emulators/clerk";
import { defineApp, json, type Lk } from "../../define-app.js";
import { emulateState } from "../../emulate-adapter.js";
import { dataPanel, foldBasicClient, mountPlugin, parseBodyText, withResponseBody } from "../kit.js";
import { CLERK_EVENTS, describeClerk } from "./describe.js";
import { extendFrontend, frontendAllows } from "./frontend.js";
import { emitFor, signSvix, traceId } from "./hooks.js";
import { clerkOpen, extendOAuth } from "./oauth.js";
import { busySpringWeek, tidySeed } from "./seed.js";
import { clerkTriggers } from "./triggers.js";

const state = () => ({ ...emulateState(), seed: null as string | null });
export type ClerkState = ReturnType<typeof state>;

/** Clerk's words for each status: a short `message`, the fuller `long_message`, and a snake_case `code`. */
const SHORT: Record<number, [code: string, message: string]> = {
  400: ["bad_request", "Bad request"],
  401: ["authentication_invalid", "Invalid authentication"],
  403: ["forbidden", "Forbidden"],
  404: ["resource_not_found", "Resource not found"],
  422: ["form_param_value_invalid", "Invalid value"],
  429: ["too_many_requests", "Too many requests"],
};
const clerkError = (status: number, message: string) => {
  const [code, short] = SHORT[status] ?? (status >= 500 ? ["internal_server_error", "Internal server error"] : ["bad_request", "Bad request"]);
  return json({ errors: [{ message: short, long_message: message, code, meta: {} }], clerk_trace_id: traceId() }, status);
};

/** The plugin's codes are SHOUTING_CASE; Clerk's are snake_case, and its error bodies carry a trace id. */
const CODES: Record<string, string> = { UNAUTHORIZED: "authentication_invalid", RESOURCE_NOT_FOUND: "resource_not_found", DUPLICATE_RECORD: "form_identifier_exists", INVALID_REQUEST_BODY: "form_param_missing", SESSION_NOT_ACTIVE: "session_not_active" };

/**
 * Clerk: the Backend API (users, email addresses, organizations, memberships, invitations, sessions and session tokens,
 * JWKS), Clerk as an OAuth provider, the Frontend API paths a browser needs to start (`/v1/environment`, `/v1/client`),
 * and webhooks, answered by emulate's Clerk plugin and kept per sandbox. Use `@clerk/backend` with
 * `apiUrl: "<address>/clerk"` and `secretKey` set to the sandbox's key; the public key is the publishable key.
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
        // PUT /v1/users/:id/metadata replaces each metadata field it is given (the SDK's updateUser sends it); the plugin only merges.
        parts.app.put("/v1/users/:userId/metadata", async (c: any) => {
          if (!c.get("authUser")) return clerkError(401, "Invalid or missing secret key");
          const user = cs.users.findOneBy("clerk_id", c.req.param("userId"));
          if (!user) return json({ errors: [{ message: "Resource not found", long_message: "User not found", code: "resource_not_found", meta: {} }], clerk_trace_id: traceId() }, 404);
          const body = parseBodyText(await c.req.raw.text());
          const patch: Record<string, unknown> = { updated_at_unix: Math.floor(Date.now() / 1000) };
          for (const k of ["public_metadata", "private_metadata", "unsafe_metadata"]) if (body[k] !== undefined) patch[k] = body[k] ?? {};
          cs.users.update(user.id, patch);
          const url = new URL(c.req.url);
          url.pathname = `/v1/users/${user.clerk_id}`;
          url.search = "";
          return parts.app.fetch(new Request(url, { headers: c.req.raw.headers }));
        });
        extendFrontend(parts);
        extendOAuth(parts);
      },
      wrapTokens: { paths: /^\/oauth\/token$/, fields: ["access_token"] },
      around: async (req, lk, run) => {
        const url = new URL(req.url);
        if (req.method === "POST" && url.pathname === "/oauth/token") return run(await foldBasicClient(req));
        const ua = req.headers.get("user-agent");
        let res = await run(req);
        // Clerk says exactly `application/json`, and its SDK only parses a body when it does.
        if ((res.headers.get("content-type") ?? "").includes("json") && res.headers.get("content-type") !== "application/json") {
          const h = new Headers(res.headers);
          h.set("content-type", "application/json");
          res = new Response(res.body, { status: res.status, statusText: res.statusText, headers: h });
        }
        if (res.status >= 400 && (res.headers.get("content-type") ?? "").includes("json")) return shapeError(res);
        // Clerk's user list is a bare array (the count comes from /v1/users/count); the plugin wraps it like the other lists.
        if (req.method === "GET" && url.pathname === "/v1/users" && res.status === 200) {
          const j = JSON.parse(await res.clone().text());
          if (Array.isArray(j?.data)) return withResponseBody(res, JSON.stringify(j.data));
        }
        if (res.status === 200 && req.method !== "GET") emitFor(lk, req.method, url.pathname, await res.clone().text(), ua);
        return res;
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
    "The sandbox's secret key is the Backend API's `sk_` key (`Authorization: Bearer <key>`); the sandbox's public key is the publishable key, allowed only on `/v1/environment` and `/v1/client` for a browser.",
    "Webhooks are Svix-signed (`svix-id`, `svix-timestamp`, `svix-signature`) with the sandbox's webhook secret, and go to the address set under Webhooks: Clerk has no API for registering endpoints.",
    "Sign in with Clerk (OAuth): client id `lookalyke-<hex>` and client secret = the sandbox's secret key; OIDC discovery is not available (set the addresses by hand). Session tokens are signed with a key made when the server starts, so ones minted before a restart no longer verify.",
    "Not covered: ClerkJS sign-in and sign-up flows (`/v1/client/sign_ins`...), email and SMS delivery, passkeys, SAML.",
  ],
});

async function shapeError(res: Response): Promise<Response> {
  try {
    const j = JSON.parse(await res.clone().text());
    if (!j || !Array.isArray(j.errors)) return res;
    j.errors = j.errors.map((e: any) => ({ ...e, code: CODES[e?.code] ?? e?.code, meta: e?.meta ?? {} }));
    j.clerk_trace_id ??= traceId();
    return withResponseBody(res, JSON.stringify(j));
  } catch {
    return res;
  }
}
