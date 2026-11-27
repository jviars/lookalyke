/**
 * Sign in with Okta (OAuth 2.0 / OpenID Connect) against the sandbox's fake org.
 *
 *   Org authorization server      /oauth2/v1/{authorize,token,keys,userinfo,introspect,revoke,logout}, issuer = org URL
 *   Custom authorization servers  /oauth2/{authServerId}/v1/..., issuer = org URL + /oauth2/{authServerId}
 *                                 (`default` is there from the start, audience `api://default`)
 *   Discovery                     /.well-known/openid-configuration and /.well-known/oauth-authorization-server, both
 *                                 also under /oauth2/{authServerId}
 *
 * The plugin answers codes, tokens, refresh, userinfo, introspection, revocation and logout. Lookalyke adds:
 *   - its own sign-in card (plainly labelled as fake) in place of the plugin's picker;
 *   - the client check: client id = the sandbox's OIDC app (`0oa...`, made from its PUBLIC key) or any app made in the
 *     sandbox, authenticated with the sandbox's secret key (client_secret_basic / client_secret_post), with a
 *     private_key_jwt assertion signed by a key registered on the app, or not at all (a public client, which must use
 *     PKCE, as Okta requires: "PKCE code verifier is required when the token endpoint authentication method is 'NONE'");
 *   - id tokens re-signed with the sandbox's own key (kept in its saved state, so they verify after a restart), with the
 *     claims Okta puts in them (ver, jti, amr, idp, at_hash);
 *   - a refresh token only when `offline_access` was asked for ("A refresh token is returned only if the
 *     offline_access scope is requested", developer.okta.com/docs/guides/refresh-tokens);
 *   - client credentials: on the org server only `okta.*` scopes (that is what an access token for Okta's own API is),
 *     never `openid`; a `scope` is required.
 *
 * The browser carries no key, so these paths are `open`: the sandbox is found from the client id, an assertion's
 * issuer, or a token Lookalyke issued. Discovery and the keys carry nothing, so they are answered for the main sandbox.
 */
import crypto from "node:crypto";
import { getOktaStore } from "@emulators/okta";
import type { AppDefinition, Lk } from "../../define-app.js";
import { consentError, consentPage, currentLk, foldBasicClient, htmlResponse, parseBodyText, safeRedirect, same, withBody, withResponseBody, type EmulatorParts } from "../kit.js";
import { downstream, isInner } from "./api.js";
import { emitOkta, systemEvent } from "./hooks.js";
import { atHash, belongsTo, clientIdFor, decodeJwt, jwks, oauthError, orgIdFor, signJwt, verifyJwt, type OktaState } from "./shared.js";

const ORG = "org";
/** /oauth2/v1/<what> is the org server; /oauth2/<id>/v1/<what> a custom one. */
export function oauthRoute(path: string): { server: string; what: string } | null {
  const m = /^\/oauth2\/(?:([^/]+)\/)?v1\/([a-z/]+)$/.exec(path);
  if (!m) return null;
  return { server: m[1] ?? ORG, what: m[2]! };
}
const DISCOVERY = /^(?:\/oauth2\/([^/]+))?\/\.well-known\/(openid-configuration|oauth-authorization-server)$/;

export const oktaOpen: NonNullable<AppDefinition["open"]> = {
  match(method, path) {
    if (method === "GET" && DISCOVERY.test(path)) return true;
    const r = oauthRoute(path);
    if (!r) return false;
    if (method === "GET") return ["authorize", "keys", "logout"].includes(r.what);
    if (method === "POST") return ["authorize/callback", "token", "introspect", "revoke"].includes(r.what);
    return false;
  },
  sandboxId({ path, query, form, sandboxes }) {
    const byClient = (id: unknown) => (typeof id === "string" && id ? sandboxes.find((s) => belongsTo(id, s.publicKey))?.id ?? null : null);
    const byToken = (t: unknown) => {
      const m = typeof t === "string" ? /lkt_([a-z0-9][a-z0-9-]*)_[0-9A-Za-z]{8,}/.exec(t) : null;
      return m && sandboxes.some((s) => s.id === m[1]) ? m[1]! : null;
    };
    const fromAssertion = typeof form.client_assertion === "string" ? byClient(decodeJwt(form.client_assertion)?.payload.iss) : null;
    const hint = query.get("id_token_hint");
    const fromHint = hint ? byClient(decodeJwt(hint)?.payload.aud) : null;
    const found = byClient(query.get("client_id")) ?? byClient(form.client_id) ?? fromAssertion ?? byToken(form.token) ?? fromHint;
    if (found) return found;
    // Public documents anybody may read: the discovery documents and the signing keys.
    if (DISCOVERY.test(path) || oauthRoute(path)?.what === "keys" || oauthRoute(path)?.what === "logout") return (sandboxes.find((s) => s.id === "main") ?? sandboxes[0])?.id ?? null;
    return null;
  },
};

const CLIENT_FAILED = "Client authentication failed. Either the client or the client credentials are invalid.";

/** Is this client id one of the sandbox's apps? The sandbox's own OIDC app always is. */
function knownClient(store: any, lk: Lk<any>, clientId: string): any | null {
  if (!belongsTo(clientId, lk.sandbox.publicKey)) return null;
  const app = getOktaStore(store).apps.findOneBy("okta_id", clientId);
  if (app) return app;
  return clientId === clientIdFor(lk.sandbox.publicKey) ? { okta_id: clientId, label: "Lookalyke", settings: {}, credentials: {} } : null;
}

function serverExists(store: any, server: string): boolean {
  if (server === ORG) return true;
  const s = getOktaStore(store).authorizationServers.findOneBy("server_id", server);
  return !!s && s.status === "ACTIVE";
}

/**
 * Who the client is, the way Okta checks it at the token, introspect and revoke endpoints. Returns the error answer, or
 * how the client authenticated.
 */
function authenticateClient(store: any, lk: Lk<any>, f: Record<string, any>, tokenUrl: string): Response | { clientId: string; method: "secret" | "jwt" | "none"; app: any } {
  if (typeof f.client_assertion === "string") {
    if (f.client_assertion_type !== "urn:ietf:params:oauth:client-assertion-type:jwt-bearer") return oauthError(400, "invalid_request", "The client_assertion_type is invalid.");
    const d = decodeJwt(f.client_assertion);
    const iss = d?.payload.iss;
    if (!d || typeof iss !== "string" || d.payload.sub !== iss || (f.client_id && f.client_id !== iss)) return oauthError(401, "invalid_client", "The client_assertion token is invalid: iss and sub must both be the client_id.");
    const app = knownClient(store, lk, iss);
    if (!app) return oauthError(401, "invalid_client", CLIENT_FAILED);
    const aud = Array.isArray(d.payload.aud) ? d.payload.aud : [d.payload.aud];
    if (!aud.includes(tokenUrl)) return oauthError(401, "invalid_client", `The audience claim for client_assertion must be the endpoint invoked for the request (${tokenUrl}).`);
    const now = Math.floor(lk.now() / 1000);
    if (typeof d.payload.exp !== "number" || d.payload.exp < now) return oauthError(401, "invalid_client", "The client_assertion token is expired.");
    if (typeof d.payload.iat === "number" && d.payload.exp - d.payload.iat > 3600) return oauthError(401, "invalid_client", "The client_assertion token has an expiration too far into the future.");
    const keys = (app.settings?.oauthClient?.jwks?.keys ?? []) as Array<Record<string, any>>;
    if (!keys.length) return oauthError(401, "invalid_client", "The client_assertion signature is invalid: no public key is registered for this app. Add one with POST /api/v1/apps/{appId}/credentials/jwks or in settings.oauthClient.jwks.");
    if (!verifyJwt(f.client_assertion, keys.filter((k) => k.status !== "INACTIVE"))) return oauthError(401, "invalid_client", "The client_assertion signature is invalid.");
    return { clientId: iss, method: "jwt", app };
  }
  const clientId = typeof f.client_id === "string" ? f.client_id : "";
  const app = clientId ? knownClient(store, lk, clientId) : null;
  if (!app) return oauthError(401, "invalid_client", CLIENT_FAILED);
  if (typeof f.client_secret === "string" && f.client_secret) {
    if (!same(f.client_secret, lk.sandbox.secretKey)) return oauthError(401, "invalid_client", CLIENT_FAILED);
    return { clientId, method: "secret", app };
  }
  return { clientId, method: "none", app };
}

const scopesOf = (s: unknown) => (typeof s === "string" ? s.split(/\s+/).filter(Boolean) : []);
const OIDC_SCOPES = new Set(["openid", "profile", "email", "address", "phone", "offline_access", "groups", "device_sso"]);

export function extendOAuth(parts: EmulatorParts) {
  const { app, store } = parts;
  const os = getOktaStore(store);

  // The keys: the sandbox's own, kept in its saved state (the plugin's change every time the process starts).
  const keys = (c: any) => {
    const lk = currentLk() as Lk<OktaState>;
    return c.json(jwks(lk), 200, { "cache-control": "max-age=3600, must-revalidate" });
  };
  app.get("/oauth2/v1/keys", keys);
  app.get("/oauth2/:as/v1/keys", (c: any) => (serverExists(store, c.req.param("as")) ? keys(c) : c.json(notFoundServer(c.req.param("as")), 404)));

  // Our sign-in card replaces the plugin's page: registered first, so it answers first.
  const authorize = (c: any, server: string) => {
    const lk = currentLk() as Lk<OktaState>;
    const q = (k: string) => c.req.query(k) ?? "";
    if (!serverExists(store, server)) return htmlResponse(consentError("Okta", "No such authorization server", `This org has no active authorization server "${server}". The default one is /oauth2/default.`), 404);
    const clientId = q("client_id");
    const client = knownClient(store, lk, clientId);
    if (!client) return htmlResponse(consentError("Okta", "Unknown client", "That client_id does not belong to this sandbox. Copy it from Connect."), 400);
    const redirectUri = q("redirect_uri");
    if (!redirectUri || !safeRedirect(redirectUri)) return htmlResponse(consentError("Okta", "No place to send you back to", "The sign-in link needs a redirect_uri that is a web address."), 400);
    const responseType = q("response_type") || "code";
    if (responseType !== "code") return redirectError(redirectUri, q("state"), "unsupported_response_type", "Lookalyke's fake Okta answers response_type=code only (the authorization code flow, with or without PKCE).", q("response_mode"));
    const scope = q("scope");
    if (!scope) return redirectError(redirectUri, q("state"), "invalid_scope", "The authorization request must include a scope.", q("response_mode"));
    if (q("code_challenge") && q("code_challenge_method") && q("code_challenge_method") !== "S256") return redirectError(redirectUri, q("state"), "invalid_request", "PKCE code challenge method must be 'S256'.", q("response_mode"));
    const base = server === ORG ? "/oauth2/v1" : `/oauth2/${encodeURIComponent(server)}/v1`;
    const assigned = new Set(os.appAssignments.findBy("app_okta_id", clientId).map((a) => a.user_okta_id));
    const users = os.users
      .all()
      .sort((x, y) => (x.status === "ACTIVE" ? 0 : 1) - (y.status === "ACTIVE" ? 0 : 1) || x.login.localeCompare(y.login))
      .map((u) => ({
        value: u.okta_id,
        name: u.display_name || `${u.first_name} ${u.last_name}`.trim() || u.login,
        detail: u.login,
        tag: u.status !== "ACTIVE" ? u.status.toLowerCase() : client.credentials?.oauthClient?.client_id === clientId && !assigned.has(u.okta_id) ? "not assigned" : undefined,
      }));
    return htmlResponse(
      consentPage({
        service: "Okta",
        clientName: client.label,
        action: `${lk.appUrl}${base}/authorize/callback`,
        userField: "user_ref",
        fields: { redirect_uri: redirectUri, scope: scope || "openid", state: q("state"), nonce: q("nonce"), client_id: clientId, response_mode: q("response_mode") || "query", code_challenge: q("code_challenge"), code_challenge_method: q("code_challenge_method") },
        users,
        scopes: scopesOf(scope || "openid"),
        note: "The people are this sandbox's fake Okta users. As in Okta, a person who is not active, or not assigned to the app, is turned away.",
      }),
    );
  };
  app.get("/oauth2/v1/authorize", (c: any) => authorize(c, ORG));
  app.get("/oauth2/:as/v1/authorize", (c: any) => authorize(c, c.req.param("as")));

  app.use("/oauth2/*", async (c: any, next: () => Promise<void>) => {
    const r = oauthRoute(c.req.path);
    if (!r || c.req.method !== "POST" || isInner(c)) return next();
    const lk = currentLk() as Lk<OktaState>;
    const f = parseBodyText(await c.req.raw.clone().text());

    // The card posts back here: check it is ours, then let the plugin make the code.
    if (r.what === "authorize/callback") {
      if (!knownClient(store, lk, String(f.client_id ?? ""))) return htmlResponse(consentError("Okta", "Unknown client", "That client_id does not belong to this sandbox."), 400);
      if (!safeRedirect(String(f.redirect_uri ?? ""))) return htmlResponse(consentError("Okta", "No place to send you back to", "The redirect_uri is not a web address."), 400);
      const user = os.users.findOneBy("okta_id", String(f.user_ref ?? ""));
      if (!user) return htmlResponse(consentError("Okta", "Unknown person", "That person is not in this sandbox's Okta org."), 400);
      if (user.status !== "ACTIVE") return redirectError(String(f.redirect_uri), String(f.state ?? ""), "access_denied", `The user is ${user.status.toLowerCase()} and cannot sign in.`, String(f.response_mode ?? ""));
      const res = await downstream(app, c);
      const loc = res.headers.get("location") ?? "";
      if (res.status === 302 && /[?&]code=/.test(loc)) emitOkta(lk, [systemEvent(lk, store, "user.session.start", { actor: { kind: "user", user }, targets: [], displayMessage: "User login to Okta" })]);
      return res;
    }
    if (!["token", "introspect", "revoke"].includes(r.what)) return next();
    if (!serverExists(store, r.server)) return c.json(notFoundServer(r.server), 404);
    const tokenUrl = `${lk.appUrl}${r.server === ORG ? "/oauth2/v1" : `/oauth2/${r.server}/v1`}/${r.what}`;
    const who = authenticateClient(store, lk, f, tokenUrl);
    if (who instanceof Response) return who;
    if (r.what !== "token") return next();

    const grant = String(f.grant_type ?? "");
    const scopes = scopesOf(f.scope);
    if (grant === "authorization_code" && who.method === "none" && !f.code_verifier) return oauthError(400, "invalid_request", "PKCE code verifier is required when the token endpoint authentication method is 'NONE'.");
    if (grant === "client_credentials") {
      if (who.method === "none") return oauthError(400, "unauthorized_client", "The client is not authorized to use the provided grant type. Configured grant types: [authorization_code, refresh_token].");
      if (!scopes.length) return oauthError(400, "invalid_scope", "The authorization server resource does not have any configured default scopes, 'scope' must be provided.");
      const oidc = scopes.find((s) => OIDC_SCOPES.has(s));
      if (oidc) return oauthError(400, "invalid_scope", `The client may not request the '${oidc}' scope.`);
      if (r.server === ORG && scopes.some((s) => !s.startsWith("okta."))) return oauthError(400, "invalid_scope", "One or more scopes are not configured for the authorization server resource.");
    }
    if (grant === "password") return oauthError(400, "unsupported_grant_type", "The authorization grant type is not supported by the authorization server.");
    return next();
  });

  // A person deactivated or deleted can't keep signing in with a token they already have.
  app.use("/oauth2/*", async (c: any, next: () => Promise<void>) => {
    const r = oauthRoute(c.req.path);
    if (r?.what !== "userinfo") return next();
    const token = c.get("authToken");
    const access = token ? (store.getData<Map<string, any>>("okta.oauth.accessTokens")?.get(token) ?? null) : null;
    const user = access?.userOktaId ? os.users.findOneBy("okta_id", access.userOktaId) : null;
    if (access && user && user.status !== "ACTIVE") return c.json({ error: "invalid_token", error_description: "The access token is invalid." }, 401, { "www-authenticate": 'Bearer error="invalid_token", error_description="The access token is invalid."' });
    return next();
  });

  // Logout sends the browser only to a web address.
  app.use("/oauth2/*", async (c: any, next: () => Promise<void>) => {
    if (oauthRoute(c.req.path)?.what !== "logout") return next();
    const to = c.req.query("post_logout_redirect_uri");
    if (to && !safeRedirect(to)) return htmlResponse(consentError("Okta", "No place to send you back to", "post_logout_redirect_uri is not a web address."), 400);
    return next();
  });
}

const notFoundServer = (id: string) => ({ errorCode: "E0000007", errorSummary: `Not found: Resource not found: ${id} (AuthorizationServer)`, errorLink: "E0000007", errorId: `oae${crypto.randomBytes(10).toString("hex")}`, errorCauses: [] });

function redirectError(redirectUri: string, state: string, error: string, description: string, mode: string): Response {
  const u = new URL(redirectUri);
  const p = new URLSearchParams({ error, error_description: description, ...(state ? { state } : {}) });
  if (mode === "fragment") u.hash = p.toString();
  else for (const [k, v] of p) u.searchParams.set(k, v);
  return new Response(null, { status: 302, headers: { location: u.toString() } });
}

/* ------------------------------------------------------------------ */
/* On the way in and out                                               */
/* ------------------------------------------------------------------ */

/**
 * OAuth requests before the plugin sees them (a Basic client header folded into the body; an assertion's client id
 * named in the body; the `oauth-authorization-server` discovery name), and its answers on the way out (discovery
 * without the plugin's unimplemented registration endpoint, id tokens re-signed with the sandbox's key, no refresh
 * token without offline_access, introspection in Okta's shape).
 */
export async function aroundOAuth(req: Request, lk: Lk<OktaState>, run: (req: Request) => Promise<Response>): Promise<Response> {
  const url = new URL(req.url);
  const disc = DISCOVERY.exec(url.pathname);
  if (disc && req.method === "GET") {
    const inner = new URL(req.url);
    inner.pathname = disc[1] ? `/oauth2/${disc[1]}/.well-known/openid-configuration` : "/.well-known/openid-configuration";
    const res = await run(new Request(inner, { headers: req.headers }));
    if (res.status !== 200) return res;
    const j: any = await res.json();
    delete j.registration_endpoint;
    j.request_parameter_supported = true;
    j.request_object_signing_alg_values_supported = ["HS256", "HS384", "HS512", "RS256", "RS384", "RS512", "ES256", "ES384", "ES512"];
    j.token_endpoint_auth_methods_supported = ["client_secret_basic", "client_secret_post", "client_secret_jwt", "private_key_jwt", "none"];
    j.code_challenge_methods_supported = ["S256"];
    if (disc[2] === "oauth-authorization-server") for (const k of ["userinfo_endpoint", "id_token_signing_alg_values_supported", "subject_types_supported", "claims_supported"]) delete j[k];
    return withResponseBody(res, JSON.stringify(j));
  }
  const r = oauthRoute(url.pathname);
  if (!r || req.method !== "POST" || !["token", "introspect", "revoke"].includes(r.what)) return run(req);

  let inbound = await foldBasicClient(req);
  const text = await inbound.text();
  const f = new URLSearchParams(text);
  if (!f.get("client_id") && f.get("client_assertion")) {
    const iss = decodeJwt(f.get("client_assertion")!)?.payload.iss;
    if (typeof iss === "string") f.set("client_id", iss);
  }
  inbound = withBody(inbound, f.toString(), { "content-type": "application/x-www-form-urlencoded" });
  const res = await run(inbound);
  if (res.status !== 200 || !(res.headers.get("content-type") ?? "").includes("json")) return res;
  const j: any = await res.json().catch(() => null);
  if (!j || typeof j !== "object") return res;

  if (r.what === "token") {
    const asked = scopesOf(j.scope);
    if (typeof j.refresh_token === "string" && !asked.includes("offline_access")) {
      delete lk.state.tokens[j.refresh_token];
      delete j.refresh_token;
    }
    if (typeof j.id_token === "string") {
      const d = decodeJwt(j.id_token);
      if (d) {
        const p = d.payload;
        const now = Math.floor(lk.now() / 1000);
        const claims: Record<string, unknown> = { sub: p.sub, name: p.name, email: p.email, ver: 1, iss: p.iss, aud: p.aud, iat: now, exp: now + 3600, jti: `ID.${crypto.randomBytes(24).toString("base64url")}`, amr: ["pwd"], idp: orgIdFor(lk.sandbox.publicKey) };
        if (p.nonce) claims.nonce = p.nonce;
        Object.assign(claims, { preferred_username: p.preferred_username, auth_time: p.auth_time ?? now, at_hash: atHash(j.access_token) });
        if (!asked.includes("email")) delete claims.email;
        if (!asked.includes("profile")) {
          delete claims.name;
          delete claims.preferred_username;
        }
        if (Array.isArray(p.groups)) claims.groups = p.groups;
        j.id_token = signJwt(lk, claims);
      }
    }
    return withResponseBody(res, JSON.stringify(j), { "cache-control": "no-cache, no-store", pragma: "no-cache" });
  }
  if (r.what === "introspect" && j.active) {
    // Okta names the person by their login in `sub` and by their id in `uid`; an access token's audience is one string.
    const out: Record<string, unknown> = { active: true, scope: j.scope, username: j.username ?? undefined, exp: j.exp, iat: j.iat, sub: j.username ?? j.client_id, aud: Array.isArray(j.aud) ? (r.server === ORG ? lk.appUrl : j.aud[0]) : j.aud, iss: j.iss, jti: `AT.${crypto.createHash("sha256").update(String(f.get("token"))).digest("base64url").slice(0, 40)}`, token_type: j.token_type, client_id: j.client_id, uid: j.sub ?? undefined };
    return withResponseBody(res, JSON.stringify(out));
  }
  return withResponseBody(res, JSON.stringify(j));
}
