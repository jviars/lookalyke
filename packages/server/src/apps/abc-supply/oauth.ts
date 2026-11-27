/**
 * ABC Supply's partner API signs in with OAuth 2.0 on its own authorization server (an Okta one), as laid out at
 * apidocs.abcsupply.com/authorization-methods:
 *
 *   GET  /oauth2/<server>/v1/authorize   the authorization code flow, with or without PKCE: a sign-in page, then back
 *                                        to redirect_uri with ?code=...&state=...
 *   POST /oauth2/<server>/v1/token       grant_type=client_credentials | authorization_code | refresh_token, the
 *                                        client id and secret in an HTTP Basic header (the form body is taken too)
 *                                        -> { token_type: "Bearer", expires_in: 1800, access_token, scope, refresh_token? }
 *
 * "Access tokens have a lifetime of 30 minutes." A refresh token comes only from the code flow, and only when
 * `offline_access` was asked for; each refresh gives "a new access token and new refresh token", and one left unused
 * for 30 days is dead. ABC's page shows the requests but not the token answer; the answer here is OAuth's standard one.
 *
 * The secret is the sandbox's secret key. For client credentials the client id is accepted as it comes; the sign-in
 * page has no secret to go by, so there the client id must be the sandbox's public key (what Connect shows). The
 * secret key is also accepted straight away as the Bearer token (what Connect's curl does). A token carries the scopes
 * it asked for, and a call that needs one it lacks is a 403. /oauth2/token and /oauth2/v1/token answer too.
 */
import { createHash } from "node:crypto";
import type { AppDefinition, FakeApp, FakeContext, Lk } from "../../define-app.js";
import { lkOf, readBody } from "../../define-app.js";
import { consentError, consentPage, htmlResponse, safeRedirect } from "../kit.js";
import { ACCOUNT, DEFAULT_SCOPES, SCOPES, upgrade, type AbcState } from "./state.js";
import { abcError, oauthError, say } from "./util.js";

/** "Access tokens have a lifetime of 30 minutes." */
const TOKEN_LIFETIME_SEC = 1800;
const CODE_LIFETIME_MS = 5 * 60_000;
/** "If 30 days pass without the refresh token being used, the user will have to go through the authorization flow again." */
const REFRESH_IDLE_MS = 30 * 24 * 3600_000;
const TOKEN_PATH = /^\/oauth2(\/[^/]+)*\/token\/?$/;
const AUTHORIZE_PATH = /^\/oauth2(\/[^/]+)*\/authorize\/?$/;
const DECISION_PATH = /^\/oauth2(\/[^/]+)*\/authorize\/decision\/?$/;
export const isTokenPath = (path: string) => TOKEN_PATH.test(path);
export const isAuthorizePath = (path: string) => AUTHORIZE_PATH.test(path) || DECISION_PATH.test(path);
const CONNECT = { linkLabel: "See Connect", to: "/services/abc-supply" };

/**
 * Keyless requests: the sign-in page (found from its client id, the sandbox's public key) and the token endpoint
 * (from the secret, the client id, or the code or refresh token being traded in, which carry the sandbox's id).
 */
export const abcOpen: NonNullable<AppDefinition["open"]> = {
  match: (method, path) => (method === "POST" && (isTokenPath(path) || DECISION_PATH.test(path))) || (method === "GET" && AUTHORIZE_PATH.test(path)),
  sandboxId({ query, form, sandboxes }) {
    const secret = typeof form.client_secret === "string" ? form.client_secret : "";
    const bySecret = secret ? sandboxes.find((s) => s.secretKey === secret) : undefined;
    if (bySecret) return bySecret.id;
    const id = (typeof form.client_id === "string" && form.client_id) || query.get("client_id") || "";
    const byId = id ? sandboxes.find((s) => s.publicKey === id) : undefined;
    if (byId) return byId.id;
    for (const tok of [form.code, form.refresh_token]) {
      const m = typeof tok === "string" ? /lkt_([a-z0-9][a-z0-9-]*)_[0-9A-Za-z]{8,}/.exec(tok) : null;
      if (m && sandboxes.some((s) => s.id === m[1])) return m[1]!;
    }
    return null;
  },
};

const granted = new WeakMap<Request, string[]>();

/** The scopes the caller's token carries. */
export const scopesOf = (c: FakeContext): string[] => granted.get(c.req.raw) ?? [];

/** Null if the token may do this; otherwise the 403 to send. With several scopes, any one of them will do. */
export function need(c: FakeContext, ...scopes: string[]): Response | null {
  const have = scopesOf(c);
  if (scopes.some((s) => have.includes(s))) return null;
  const scope = scopes[0]!;
  return abcError(403, `The access token does not have the ${scope} scope.`, [{ field: "scope", message: `${scopes.join(" or ")} is required` }]);
}

/** Every route but the sign-in page and the token endpoint needs `Authorization: Bearer <token>`: the secret key, or a token this sandbox issued. */
export async function authenticate(c: FakeContext, next: () => Promise<void>): Promise<Response | void> {
  const lk = lkOf<AbcState>(c);
  const path = new URL(c.req.url).pathname;
  if (isTokenPath(path) || isAuthorizePath(path)) return next();
  const m = /^Bearer\s+(.+)$/i.exec(c.req.header("authorization") ?? "");
  const unauthorized = (message: string, error?: string) => abcError(401, message, [], { "www-authenticate": `Bearer realm="abc-supply"${error ? `, error="${error}"` : ""}` });
  if (!m) return unauthorized("The request has no access token. Send Authorization: Bearer <token>.");
  const token = m[1]!.trim();
  if (token === lk.sandbox.secretKey) {
    granted.set(c.req.raw, DEFAULT_SCOPES);
    return next();
  }
  const rec = lk.state.tokens[token];
  if (!rec) return unauthorized("The access token is not valid.", "invalid_token");
  if (rec.expiresAt <= lk.now()) return unauthorized("The access token has expired. Ask the token endpoint for a new one.", "invalid_token");
  granted.set(c.req.raw, rec.scope.split(" "));
  return next();
}

/* ---------------------------------------------------------------------------------------------------------------- */
/* the sign-in page (authorization code flow, with or without PKCE)                                                 */
/* ---------------------------------------------------------------------------------------------------------------- */

const back = (uri: string, params: Record<string, string | undefined>) => {
  const u = new URL(uri);
  for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== "") u.searchParams.set(k, v);
  return new Response(null, { status: 302, headers: { location: u.toString(), "cache-control": "no-store" } });
};

/** What a sign-in request asks for, checked the same way when the page is shown and when its form comes back. */
function readAuthorize(lk: Lk<AbcState>, p: Record<string, string | undefined>): { ok: true; redirectUri: string; scopes: string[] } | { ok: false; res: Response } {
  const refuse = (title: string, message: string) => {
    say(lk, { sentence: `ABC Supply's sign-in page turned down a request: ${title.toLowerCase()}`, title: "Open the sign-in page", attention: true, why: { text: message, ...CONNECT } });
    return { ok: false as const, res: htmlResponse(consentError("ABC Supply", title, message), 400) };
  };
  if (p.client_id !== lk.sandbox.publicKey) return refuse("Unknown client", "That client_id does not belong to this sandbox. For the sign-in page the Client ID is the one Connect shows.");
  const redirectUri = p.redirect_uri ?? "";
  if (!redirectUri || !safeRedirect(redirectUri)) return refuse("No place to send you back to", "The sign-in link needs a redirect_uri that is a web address.");
  const err = (error: string, description: string) => {
    say(lk, { sentence: `ABC Supply sent a sign-in back with ${error}`, title: "Open the sign-in page", attention: true, why: { text: description, ...CONNECT } });
    return { ok: false as const, res: back(redirectUri, { error, error_description: description, state: p.state }) };
  };
  if ((p.response_type ?? "code") !== "code") return err("unsupported_response_type", "ABC Supply signs in with response_type=code.");
  const scopes = (p.scope ?? "").trim() ? [...new Set(p.scope!.trim().split(/\s+/))] : DEFAULT_SCOPES;
  const unknown = scopes.filter((s) => !SCOPES.includes(s));
  if (unknown.length) return err("invalid_scope", `These scopes don't exist: ${unknown.join(", ")}.`);
  if (p.code_challenge !== undefined && (p.code_challenge_method ?? "plain") !== "S256") return err("invalid_request", "With a code_challenge, send code_challenge_method=S256.");
  return { ok: true, redirectUri, scopes };
}

function authorize(c: FakeContext): Response {
  const lk = lkOf<AbcState>(c);
  const q = c.req.query();
  const ask = readAuthorize(lk, q);
  if (!ask.ok) return ask.res;
  say(lk, { sentence: "Showed the ABC Supply sign-in page", title: "Open the sign-in page" });
  const fields: Record<string, string> = { client_id: q.client_id ?? "", redirect_uri: ask.redirectUri, response_type: "code", scope: ask.scopes.join(" ") };
  for (const k of ["state", "code_challenge", "code_challenge_method"]) if (q[k] !== undefined) fields[k] = q[k]!;
  const action = `${lk.appUrl}${new URL(c.req.url).pathname.replace(/\/$/, "")}/decision`;
  return htmlResponse(
    consentPage({
      service: "ABC Supply",
      action,
      userField: "person",
      fields,
      users: [
        { value: "approve", name: ACCOUNT.name, detail: `ABC Supply account ${ACCOUNT.number}`, tag: "Continue" },
        { value: "deny", name: "Cancel", detail: "Send your app back as if the customer said no" },
      ],
      scopes: ask.scopes,
      note: "Signing in gives your app a user token for this sandbox's fake ABC Supply customer.",
    }),
  );
}

async function decision(c: FakeContext): Promise<Response> {
  const lk = lkOf<AbcState>(c);
  upgrade(lk.state);
  const form = (await readBody(c)) as Record<string, string | undefined>;
  const ask = readAuthorize(lk, form);
  if (!ask.ok) return ask.res;
  if (form.person === "deny") {
    say(lk, { sentence: "Signed in nobody: the customer cancelled on the ABC Supply sign-in page", title: "Cancel sign-in" });
    return back(ask.redirectUri, { error: "access_denied", error_description: "User did not consent.", state: form.state });
  }
  const st = lk.state;
  const now = lk.now();
  for (const [k, v] of Object.entries(st.codes)) if (now - v.at > 3600_000) delete st.codes[k];
  const code = lk.token("abc.code.");
  st.codes[code] = { redirectUri: ask.redirectUri, scope: ask.scopes.join(" "), challenge: form.code_challenge ?? null, challengeMethod: form.code_challenge ? "S256" : null, at: now, used: false };
  say(lk, { sentence: `${ACCOUNT.name} signed in on the ABC Supply sign-in page`, title: "Sign in" });
  return back(ask.redirectUri, { code, state: form.state });
}

/* ---------------------------------------------------------------------------------------------------------------- */
/* the token endpoint                                                                                               */
/* ---------------------------------------------------------------------------------------------------------------- */

const s256 = (verifier: string) => createHash("sha256").update(verifier).digest("base64url");

async function token(c: FakeContext): Promise<Response> {
  const lk = lkOf<AbcState>(c);
  const st = lk.state;
  upgrade(st);
  const form = await readBody(c);
  const field = (k: string) => (typeof form[k] === "string" ? (form[k] as string) : "");
  const basic = /^Basic\s+(.+)$/i.exec(c.req.header("authorization") ?? "");
  let secret = field("client_secret");
  if (basic) {
    const dec = Buffer.from(basic[1]!, "base64").toString("utf8");
    const i = dec.indexOf(":");
    secret ||= decodeURIComponent(i < 0 ? "" : dec.slice(i + 1));
  }
  const refuse = (res: Response, why: string, sentence: string) => {
    say(lk, { sentence, title: "Get an access token", attention: true, why: { text: why, ...CONNECT } });
    return res;
  };
  const badGrant = (description: string, why: string) => refuse(oauthError(400, "invalid_grant", description), why, "ABC Supply turned down a token request");
  const grant = field("grant_type");
  if (!grant) return refuse(oauthError(400, "invalid_request", "The grant_type parameter is required."), "The request has no grant_type. Send grant_type=client_credentials, authorization_code or refresh_token.", "ABC Supply turned down a token request with no grant_type");
  if (!["client_credentials", "authorization_code", "refresh_token"].includes(grant)) {
    return refuse(oauthError(400, "unsupported_grant_type", "The authorization grant type is not supported by the authorization server. Configured grant types: [authorization_code, refresh_token, client_credentials]."), `ABC Supply's authorization server does client_credentials, authorization_code and refresh_token, not ${grant}.`, `ABC Supply turned down a token request (grant type ${grant})`);
  }
  if (secret !== lk.sandbox.secretKey) {
    return refuse(oauthError(401, "invalid_client", "Client authentication failed. Either the client or the client credentials are invalid."), "The client_secret isn't this sandbox's key. Use the API key from Connect.", "ABC Supply refused a token request: the client secret was wrong");
  }

  const now = lk.now();
  for (const [k, v] of Object.entries(st.tokens)) if (v.expiresAt < now - 3600_000) delete st.tokens[k];
  for (const [k, v] of Object.entries(st.refreshTokens)) if (now - v.lastUsedAt > REFRESH_IDLE_MS + 24 * 3600_000) delete st.refreshTokens[k];
  const answer = (scopes: string[], o: { user?: boolean; refresh?: boolean } = {}) => {
    const scope = scopes.join(" ");
    const access = lk.token("abc.");
    st.tokens[access] = { scope, issuedAt: now, expiresAt: now + TOKEN_LIFETIME_SEC * 1000, ...(o.user ? { user: true } : {}) };
    const body: Record<string, unknown> = { token_type: "Bearer", expires_in: TOKEN_LIFETIME_SEC, access_token: access, scope };
    if (o.refresh) {
      const refresh = lk.token("abc.rt.");
      st.refreshTokens[refresh] = { scope, issuedAt: now, lastUsedAt: now };
      body.refresh_token = refresh;
    }
    return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json", "cache-control": "no-store", pragma: "no-cache" } });
  };
  // (ABC's own example for a contractor's client credentials names some scopes twice; a scope counts once)
  const askedScopes = field("scope").trim() ? [...new Set(field("scope").trim().split(/\s+/))] : null;
  const unknown = (askedScopes ?? []).filter((s) => !SCOPES.includes(s));
  if (unknown.length) return refuse(oauthError(400, "invalid_scope", `The authorization server rejected the scope: ${unknown.join(" ")}.`), `These scopes don't exist: ${unknown.join(", ")}.`, "ABC Supply turned down a token request with an unknown scope");

  if (grant === "authorization_code") {
    const code = field("code");
    if (!code) return refuse(oauthError(400, "invalid_request", "The code parameter is required."), "The request has no code. Send the code your redirect_uri was given.", "ABC Supply turned down a token request with no code");
    const rec = st.codes[code];
    if (!rec || rec.used || now - rec.at > CODE_LIFETIME_MS) return badGrant("The authorization code is invalid or has expired.", rec?.used ? "That code was already traded in. A sign-in code works once." : rec ? "That code is more than 5 minutes old. Sign in again." : "This sandbox never gave out that code.");
    if (field("redirect_uri") !== rec.redirectUri) return badGrant("The redirect_uri does not match the one the authorization code was issued for.", "Send the same redirect_uri the sign-in link had.");
    if (rec.challenge) {
      const verifier = field("code_verifier");
      if (!verifier || s256(verifier) !== rec.challenge) return badGrant("PKCE verification failed.", verifier ? "The code_verifier doesn't hash (SHA-256, base64url) to the code_challenge the sign-in link carried." : "The sign-in link had a code_challenge, so the token request needs its code_verifier.");
    }
    rec.used = true;
    const scopes = rec.scope.split(" ");
    say(lk, { sentence: `Exchanged a sign-in code for ${ACCOUNT.name}'s ABC Supply access token (good for 30 minutes)`, title: "Get an access token" });
    return answer(scopes, { user: true, refresh: scopes.includes("offline_access") });
  }

  if (grant === "refresh_token") {
    const given = field("refresh_token");
    if (!given) return refuse(oauthError(400, "invalid_request", "The refresh_token parameter is required."), "The request has no refresh_token.", "ABC Supply turned down a token request with no refresh token");
    const rec = st.refreshTokens[given];
    if (!rec || rec.usedAt || now - rec.lastUsedAt > REFRESH_IDLE_MS) return badGrant("The refresh token is invalid or expired.", rec?.usedAt ? "That refresh token was already used. Each refresh gives a new one: keep the newest." : rec ? "That refresh token went 30 days without being used. The customer has to sign in again." : "This sandbox never gave out that refresh token.");
    const had = rec.scope.split(" ");
    const wider = (askedScopes ?? []).filter((s) => !had.includes(s));
    if (wider.length) return refuse(oauthError(400, "invalid_scope", `The authorization server rejected the scope: ${wider.join(" ")}.`), `A refresh can't add scopes the sign-in didn't have: ${wider.join(", ")}.`, "ABC Supply turned down a token request with a wider scope");
    rec.usedAt = now;
    say(lk, { sentence: "Swapped a refresh token for a new ABC Supply access token and refresh token", title: "Refresh an access token" });
    return answer(askedScopes ?? had, { user: true, refresh: true });
  }

  // client_credentials: a server token. "There is no authorization or refresh token call with the Client Credentials flow."
  say(lk, { sentence: "Gave your app an ABC Supply access token (good for 30 minutes)", title: "Get an access token" });
  return answer(askedScopes ?? DEFAULT_SCOPES);
}

export function mountOauth(app: FakeApp) {
  app.get("/oauth2/*", (c) => (AUTHORIZE_PATH.test(new URL(c.req.url).pathname) ? authorize(c) : abcError(404, "Not found")));
  app.post("/oauth2/*", async (c) => {
    const path = new URL(c.req.url).pathname;
    return isTokenPath(path) ? token(c) : DECISION_PATH.test(path) ? decision(c) : abcError(404, "Not found");
  });
}
