import oktaPlugin from "@emulators/okta";
import { defineApp, type Lk } from "../../define-app.js";
import { consentError, dataPanel, errorText, htmlResponse, mountPlugin } from "../kit.js";
import { aroundApi, extendManagement } from "./api.js";
import { describeOkta } from "./describe.js";
import { extendEventHooks, OKTA_EVENTS, signOkta } from "./hooks.js";
import { aroundOAuth, extendOAuth, oauthRoute, oktaOpen } from "./oauth.js";
import { ADMIN_LOGIN, seedOkta } from "./seed.js";
import { clientIdFor, codeForStatus, oauthError, oktaError, oktaState, rateLimitHeaders, type OktaState } from "./shared.js";
import { oktaTriggers } from "./triggers.js";

const isOAuth = (path: string) => /\/oauth2\//.test(path) || /\/\.well-known\//.test(path);

/**
 * Okta: an org with users, groups, apps and authorization servers (the management API at /api/v1), OAuth 2.0 / OpenID
 * Connect on the org authorization server and on custom ones (`default` included), and Event Hooks, answered by
 * emulate's Okta plugin and kept per sandbox. The org URL is `<address>/okta`.
 *
 * What Lookalyke adds: Okta's own auth (SSWS API token = the sandbox's secret key; OAuth access tokens with `okta.*`
 * scopes), Okta's error bodies, `limit`/`after` paging with Link headers and `search`/`filter`, its own sign-in card,
 * id tokens signed with a key kept per sandbox, the client check (see oauth.ts), Event Hooks through the webhook
 * engine, and the Maple Ridge Builders org as starting data.
 */
export default defineApp<OktaState>({
  id: "okta",
  name: "Okta",
  path: "/okta",
  category: "Sign-in",
  // SSWS for an API token; Bearer for an OAuth access token; Basic for an OAuth client's id and secret (client_secret_basic).
  auth: [{ kind: "authorization-prefix", prefix: "SSWS " }, { kind: "bearer" }, { kind: "basic-pass" }],
  error: (status, message, c) => {
    const path = new URL(c.req.url).pathname;
    // A sign-in link whose client id belongs to no sandbox: a page, not JSON, as Okta shows one.
    if (status === 401 && /\/v1\/authorize$/.test(path)) return htmlResponse(consentError("Okta", "Unknown client", "That client_id does not belong to any sandbox here. Copy it from Connect."), 400);
    if (isOAuth(path) && status < 429) {
      if (status === 401) return /\/(token|introspect|revoke)$/.test(path) ? oauthError(401, "invalid_client", "Client authentication failed. Either the client or the client credentials are invalid.") : oauthError(401, "invalid_token", "The access token is invalid.", { "www-authenticate": 'Bearer error="invalid_token", error_description="The access token is invalid."' });
      if (status === 404) return oktaError(404, "E0000007", `Not found: Resource not found: ${message}`);
      return oauthError(status, status === 403 ? "access_denied" : "invalid_request", message);
    }
    // A call with no credentials at all: Okta looks for a session cookie and, finding none, answers "Invalid session".
    if (status === 401 && message.startsWith("No API key")) return oktaError(403, "E0000005", "Invalid session");
    const [code, summary] = codeForStatus(status);
    const extra = status === 429 ? rateLimitHeaders(600, 0) : {};
    const causes = status === 401 || status === 429 ? [] : [{ errorSummary: message }];
    return oktaError(status, code, status === 404 ? `Not found: Resource not found: ${message}` : summary, causes, extra);
  },
  state: oktaState,
  open: oktaOpen,
  sign: signOkta,
  describe: (req) => {
    const n = describeOkta(req);
    // Okta says what went wrong in `errorSummary` and `errorCauses`; the shared describer only knows `message`.
    if (n && req.status >= 400 && req.response) {
      try {
        const j = JSON.parse(req.response);
        const why = j?.errorCauses?.[0]?.errorSummary ?? j?.errorSummary;
        if (why && !errorText(j) && n.sentence) n.sentence = n.sentence.replace(/ \(Okta answered (\d+)\)$/, `: ${why} (Okta answered $1)`);
      } catch {
        /* not JSON */
      }
    }
    return n;
  },
  events: OKTA_EVENTS,
  routes(app) {
    mountPlugin(app, {
      plugin: oktaPlugin,
      rateLimit: false,
      user: { login: ADMIN_LOGIN, id: 1, scopes: ["*"] },
      persistTokens: true,
      seed: (store, _baseUrl, lk) => seedOkta(store, lk),
      wrapTokens: { paths: /^\/oauth2\/(?:[^/]+\/)?v1\/token$/ },
      extend: (parts) => {
        extendManagement(parts);
        extendEventHooks(parts);
        extendOAuth(parts);
      },
      around: async (req, lk: Lk<OktaState>, run) => {
        const path = new URL(req.url).pathname;
        // emulate's own fonts and icon are not Okta's.
        if (path.startsWith("/_emulate/")) return oktaError(404, "E0000007", `Not found: Resource not found: ${path} (Resource)`);
        if (isOAuth(path) || oauthRoute(path)) return aroundOAuth(req, lk, run);
        const res = await aroundApi(req, lk, run);
        if (path.startsWith("/api/") && !res.headers.has("x-rate-limit-limit")) for (const [k, v] of Object.entries(rateLimitHeaders(600, 599))) res.headers.set(k, v);
        return res;
      },
    });
    oktaTriggers.attach(app);
  },
  triggers: oktaTriggers.list,
  data: {
    collections(lk) {
      const base = dataPanel([
        { id: "users", label: "People", key: "okta.users", map: (u) => ({ id: u.okta_id, primary: u.display_name || `${u.first_name} ${u.last_name}`, secondary: u.login, meta: String(u.status).toLowerCase(), tone: u.status === "ACTIVE" ? "ok" : u.status === "SUSPENDED" || u.status === "DEPROVISIONED" ? "error" : "warn" }) },
        { id: "groups", label: "Groups", key: "okta.groups", map: (g, all) => ({ id: g.okta_id, primary: g.name, secondary: g.description ?? "", meta: `${all("okta.group_memberships").filter((m) => m.group_okta_id === g.okta_id).length} members${g.type === "BUILT_IN" ? " · built in" : ""}` }) },
        { id: "apps", label: "Apps", key: "okta.apps", map: (a) => ({ id: a.okta_id, primary: a.label, secondary: `${a.sign_on_mode} · client id ${a.okta_id}`, meta: String(a.status).toLowerCase(), tone: a.status === "ACTIVE" ? "ok" : "muted" }) },
        { id: "servers", label: "Authorization servers", key: "okta.auth_servers", map: (s) => ({ id: s.server_id, primary: s.name, secondary: (s.audiences ?? []).join(", "), meta: String(s.status).toLowerCase() }) },
      ]).collections(lk);
      const hooks = (lk.state.eventHooks ?? []).map((h) => ({ id: h.id, primary: h.name, secondary: h.uri, meta: `${h.verificationStatus.toLowerCase()} · ${h.status.toLowerCase()} · ${h.events.length} event types`, tone: (h.status === "ACTIVE" && h.verificationStatus === "VERIFIED" ? "ok" : "warn") as "ok" | "warn" }));
      return [...base, { id: "hooks", label: "Event hooks", records: hooks }];
    },
  },
  notes: [
    "Sign in with Okta needs HTTPS.",
    "The org URL is `<address>/okta`. The sandbox's secret key is an Okta API token: send `Authorization: SSWS <key>`. With @okta/okta-sdk-nodejs: `new okta.Client({ orgUrl: '<address>/okta', token: '<key>' })` (http and a path both work). The token acts as the org's admin, Dana Whitfield.",
    "OAuth access tokens work on the management API too, as on Okta: one from the org authorization server (`/oauth2/v1/token`) with the `okta.*` scope the call needs (`okta.users.read`, `okta.users.manage`, `okta.groups.manage`, ...). A missing scope is 403 E0000006 with `WWW-Authenticate: ... error=\"insufficient_scope\"`; a token from a custom authorization server is refused (E0000011).",
    "Sign in with Okta: the client id is the sandbox's OIDC app, Maple Ridge Jobs (`0oa...`, shown in Connect), and the client secret is the sandbox's secret key. Issuer `<address>/okta/oauth2/default` (audience `api://default`) or the org's own `<address>/okta`; discovery is at `/.well-known/openid-configuration` under each. Any http(s) or app-scheme redirect_uri is accepted (Okta checks it against the app's registered list). The sign-in page is Lookalyke's own card: pick a person; one who is not ACTIVE, or not assigned to the app, is turned away as Okta would.",
    "The same client may sign in without a secret (a public client) but then must use PKCE (S256), as Okta requires. Refresh tokens come only with `offline_access`. `private_key_jwt` works for any app that has a public key: add one with `POST /api/v1/apps/{appId}/credentials/jwks` (or `settings.oauthClient.jwks`); that is how the Okta SDK's `authorizationMode: 'PrivateKey'` gets its token. Client credentials on the org server take `okta.*` scopes only. Both client_secret_basic (including a secret percent-encoded inside it, as RFC 6749 asks and openid-client and Auth.js do) and client_secret_post work.",
    "Id tokens are RS256, signed with a key kept for the sandbox (they verify after a restart), with Okta's claims (ver, jti, amr, idp, at_hash, nonce). Access tokens are opaque (`lkt_...`), not JWTs as Okta's are: check them with `/introspect`, not with @okta/jwt-verifier. Discovery and `/keys` carry no key, so they answer for the main sandbox (the keys list every sandbox's key this process has seen).",
    "Users: creating one needs firstName, lastName, email and login (E0000001 with errorCauses otherwise); with a password it is ACTIVE, without one PROVISIONED (Okta would email an activation link; `lifecycle/activate` finishes at once here). Deleting an active user deactivates it; deleting again removes it. Lists page with `limit` and `after` and a `Link: <...>; rel=\"next\"` header. `search` and `filter` take Okta's expressions (eq ne gt ge lt le sw ew co pr, and/or, parentheses); `q` matches the start of first name, last name or email. `sortBy`, `expand` and `search` on custom profile attributes beyond the stored ones are not covered.",
    "Event Hooks: register with `POST /api/v1/eventHooks` (channel.config.uri, an `authScheme` header and value, the event types), then `POST /api/v1/eventHooks/{id}/lifecycle/verify`: Lookalyke sends the one-time GET with `X-Okta-Verification-Challenge` and expects `{ \"verification\": \"<value>\" }`. That GET goes only to an address on this machine or to the host your \"webhooks go to\" address points at. Verified, active hooks then get each event as Okta's `com.okta.event_hook` POST with the configured Authorization header; the sandbox's \"webhooks go to\" address gets every event too, with the sandbox's signing secret as the Authorization header. Okta batches events and retries once; Lookalyke sends one event per POST and retries on its own schedule. http:// addresses are accepted (Okta requires https).",
    "Events sent: user.lifecycle.create / activate / deactivate / suspend / unsuspend / reactivate / delete.initiated, user.account.update_profile, user.session.start (a sign-in on the card), group.user_membership.add / remove, group.lifecycle.create / delete, group.profile.update, application.lifecycle.*, application.user_membership.add / remove.",
    "Not covered: the System Log API (`/api/v1/logs`), factors and MFA, passwords and recovery flows, the Okta-hosted sign-in widget and IDX, SAML, inline hooks, policies and rules, scopes and claims management on authorization servers, user types and schemas, DPoP-bound tokens, Okta's real rate limits (Break things gives you a 429 with X-Rate-Limit headers).",
  ],
});

export { clientIdFor as oktaClientId };
