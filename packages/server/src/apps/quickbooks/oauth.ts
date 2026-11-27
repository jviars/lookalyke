/**
 * "Connect to QuickBooks": Intuit's OAuth 2.0 authorization code flow, as the community `intuit-oauth` client drives it.
 *
 *   GET  /connect/oauth2               our own sign-in card, plainly labelled as Lookalyke's fake (never Intuit's look)
 *   POST /connect/oauth2/decision      the card's form: pick the company, then back to redirect_uri with code, state, realmId
 *   POST /oauth2/v1/tokens/bearer      authorization_code and refresh_token grants; Basic clientId:clientSecret
 *   POST /v2/oauth2/tokens/revoke      (and /oauth2/v1/tokens/revoke) revoke a refresh token (and the access tokens it made) or an access token;
 *                                      400 for a token this sandbox never issued
 *   GET  /.well-known/openid-configuration   (also openid_configuration and openid_sandbox_configuration)
 *
 * The client id is the sandbox's PUBLIC key and the client secret is its secret key. A browser carries no key, so these
 * paths are `open`: the sandbox is found from the client id on the page, or from what the token request itself carries.
 * Basic credentials arrive as the pipeline's `basic-pass` key (the secret), which is how a token request is matched.
 */
import { json, lkOf, readBody, type AppDefinition, type FakeApp, type FakeContext, type Lk } from "../../define-app.js";
import { consentError, consentPage, esc, htmlResponse, safeRedirect } from "../kit.js";
import { COMPANY } from "./seed-data.js";
import { CONNECT_LINK, realmOf, same, tid, type QbState } from "./state.js";

const ACCESS_SECONDS = 3600;
const REFRESH_SECONDS = 8726400;
// "All refresh tokens have a maximum validity period of five years" (Intuit's authorization FAQ; in force since 2026).
// Refreshing moves the 100-day expiry along but never this one.
const HARD_SECONDS = 157680000;
const CODE_MS = 5 * 60 * 1000;
const GRACE_MS = 24 * 3600 * 1000;
const DEFAULT_SCOPE = "com.intuit.quickbooks.accounting";

const TOKEN_PATH = "/oauth2/v1/tokens/bearer";
// Intuit's discovery document names /v2/oauth2/tokens/revoke (on developer.api.intuit.com); the v1 path is kept for older callers.
const REVOKE_PATH = "/v2/oauth2/tokens/revoke";
const REVOKE_PATHS = [REVOKE_PATH, "/oauth2/v1/tokens/revoke"];
const DISCOVERY = /^\/\.well-known\/openid[-_](sandbox_)?configuration$/;

export const qbOpen: NonNullable<AppDefinition["open"]> = {
  match(method, path) {
    if (method === "GET" && path === "/connect/oauth2") return true;
    if (method === "POST" && path === "/connect/oauth2/decision") return true;
    if (method === "POST" && (path === TOKEN_PATH || REVOKE_PATHS.includes(path))) return true;
    if (method === "GET" && DISCOVERY.test(path)) return true;
    return false;
  },
  sandboxId({ path, query, form, sandboxes }) {
    const byClient = (cid: unknown) => (typeof cid === "string" && cid ? sandboxes.find((s) => s.publicKey === cid)?.id ?? null : null);
    const byToken = (tok: unknown) => {
      const m = typeof tok === "string" ? /lkt_([a-z0-9][a-z0-9-]*)_[0-9A-Za-z]{8,}/.exec(tok) : null;
      return m && sandboxes.some((s) => s.id === m[1]) ? m[1]! : null;
    };
    const hit = byClient(query.get("client_id")) ?? byClient(form.client_id);
    if (hit) return hit;
    if (typeof form.client_secret === "string" && form.client_secret) {
      const s = sandboxes.find((x) => x.secretKey === form.client_secret);
      if (s) return s.id;
    }
    const viaToken = byToken(form.code) ?? byToken(form.refresh_token) ?? byToken(form.token);
    if (viaToken) return viaToken;
    // The discovery document is public: any sandbox's will do, so it answers from the main one.
    if (DISCOVERY.test(path)) return (sandboxes.find((s) => s.id === "main") ?? sandboxes[0])?.id ?? null;
    return null;
  },
};

const st = (lk: Lk<any>) => lk.state as QbState;

const tokenError = (lk: Lk<any>, status: number, error: string, why: string, sentence: string) => {
  lk.note({ sentence, title: "Get access token", why: { text: why, linkLabel: "See Connect", to: CONNECT_LINK }, attention: true });
  return json({ error }, status, { "cache-control": "no-store", pragma: "no-cache", intuit_tid: tid() });
};

const safeDecode = (s: string) => {
  try {
    return decodeURIComponent(s.replace(/\+/g, " "));
  } catch {
    return s;
  }
};

/** The client id and secret the request carries: a Basic header (what Intuit asks for) or, leniently, the form. */
function clientCredentials(c: FakeContext, form: Record<string, any>): { id: string; secret: string } {
  const basic = /^Basic\s+(.+)$/i.exec(c.req.header("authorization") ?? "");
  if (basic) {
    const dec = Buffer.from(basic[1]!, "base64").toString("utf8");
    const i = dec.indexOf(":");
    if (i >= 0) return { id: safeDecode(dec.slice(0, i)), secret: safeDecode(dec.slice(i + 1)) };
  }
  return { id: String(form.client_id ?? ""), secret: String(form.client_secret ?? "") };
}

function prune(state: QbState, now: number) {
  for (const [k, v] of Object.entries(state.oauth.codes)) if (v.issuedAt + CODE_MS < now - 3600_000) delete state.oauth.codes[k];
  for (const [k, v] of Object.entries(state.oauth.access)) if (v.expiresAt < now - 24 * 3600_000) delete state.oauth.access[k];
  for (const [k, v] of Object.entries(state.oauth.refresh)) if (v.expiresAt < now - 24 * 3600_000 || (v.supersededAt && v.supersededAt + GRACE_MS < now - 24 * 3600_000)) delete state.oauth.refresh[k];
}

/** Mint an access token (and, for a code or a refresh, the refresh token that goes with it). */
function issue(lk: Lk<any>, refreshToken: string | null) {
  const s = st(lk);
  const now = lk.now();
  prune(s, now);
  const access = lk.token("eyJlbmMi");
  s.oauth.access[access] = { issuedAt: now, expiresAt: now + ACCESS_SECONDS * 1000, refresh: refreshToken };
  return access;
}

/** A new refresh token. `hardExpiresAt` is carried over from the token it replaces, so the five years count from the sign-in. */
function newRefresh(lk: Lk<any>, hardExpiresAt?: number): string {
  const s = st(lk);
  const now = lk.now();
  const hard = hardExpiresAt ?? now + HARD_SECONDS * 1000;
  const token = lk.token("AB11");
  s.oauth.refresh[token] = { issuedAt: now, expiresAt: Math.min(now + REFRESH_SECONDS * 1000, hard), hardExpiresAt: hard };
  return token;
}

export function oauthRoutes(app: FakeApp) {
  /* ----- the sign-in card ----- */
  app.get("/connect/oauth2", (c) => {
    const lk = lkOf<QbState>(c);
    const q = c.req.query();
    const redirect = q.redirect_uri ?? "";
    if (q.client_id !== lk.sandbox.publicKey) return htmlResponse(consentError("QuickBooks", "Unknown client", "That client_id does not belong to this sandbox. Copy the Client ID from Connect."), 400);
    if (!redirect || !safeRedirect(redirect)) return htmlResponse(consentError("QuickBooks", "No place to send you back to", "The sign-in link needs a redirect_uri that is a web address."), 400);
    if (q.response_type && q.response_type !== "code") return htmlResponse(consentError("QuickBooks", "Unsupported response_type", "QuickBooks signs in with response_type=code."), 400);
    // `scope` is required, and "if the authorization request has a scope issue, the server sends an invalid_scope error"
    // (Intuit's OAuth 2.0 guide, step 11). Which scopes an app may ask for is not checked: only that it asked for some.
    if (!(q.scope ?? "").trim()) {
      const to = new URL(redirect);
      to.searchParams.set("error", "invalid_scope");
      if (q.state) to.searchParams.set("state", q.state);
      lk.note({ sentence: "QuickBooks sent a sign-in back with invalid_scope: the link had no scope", title: "Open sign-in page", why: { text: `The sign-in link needs a scope, such as scope=${DEFAULT_SCOPE}.`, linkLabel: "See Connect", to: CONNECT_LINK }, attention: true });
      return new Response(null, { status: 302, headers: { location: to.toString(), "cache-control": "no-store" } });
    }
    const scope = q.scope!;
    const realm = realmOf(lk);
    let page = consentPage({
      service: "QuickBooks",
      action: `${lk.appUrl}/connect/oauth2/decision`,
      userField: "realmId",
      fields: { client_id: q.client_id ?? "", redirect_uri: redirect, scope, state: q.state ?? "", response_type: "code" },
      users: [{ value: realm, name: COMPANY.name, detail: `Company ID ${realm}`, tag: "fake company" }],
      scopes: scope.split(/\s+/).filter(Boolean),
      note: "The company is this sandbox's fake QuickBooks company.",
    });
    const back = new URL(redirect);
    back.searchParams.set("error", "access_denied");
    if (q.state) back.searchParams.set("state", q.state);
    page = page.replace("</main>", `<div class="foot"><a href="${esc(back.toString())}">Cancel and go back to your app</a> (sends error=access_denied)</div></main>`);
    return htmlResponse(page);
  });

  app.post("/connect/oauth2/decision", async (c) => {
    const lk = lkOf<QbState>(c);
    const f = await readBody(c);
    const redirect = String(f.redirect_uri ?? "");
    if (f.client_id !== lk.sandbox.publicKey) return htmlResponse(consentError("QuickBooks", "Unknown client", "That client_id does not belong to this sandbox."), 400);
    if (!redirect || !safeRedirect(redirect)) return htmlResponse(consentError("QuickBooks", "No place to send you back to", "The redirect_uri is not a web address."), 400);
    if (f.realmId !== realmOf(lk)) return htmlResponse(consentError("QuickBooks", "Unknown company", "That company is not in this sandbox."), 400);
    const code = lk.token("AB11");
    st(lk).oauth.codes[code] = { redirectUri: redirect, scope: String(f.scope || DEFAULT_SCOPE), issuedAt: lk.now() };
    const to = new URL(redirect);
    to.searchParams.set("code", code);
    if (f.state) to.searchParams.set("state", String(f.state));
    to.searchParams.set("realmId", realmOf(lk));
    lk.note({ sentence: `Signed in to ${COMPANY.name} on the fake QuickBooks sign-in page`, title: "Connect to QuickBooks", tag: "other" });
    return new Response(null, { status: 302, headers: { location: to.toString(), "cache-control": "no-store" } });
  });

  /* ----- tokens ----- */
  app.post(TOKEN_PATH, async (c) => {
    const lk = lkOf<QbState>(c);
    const s = st(lk);
    const form = await readBody(c);
    const creds = clientCredentials(c, form);
    if (!same(creds.id, lk.sandbox.publicKey) || !same(creds.secret, lk.sandbox.secretKey))
      return tokenError(lk, 401, "invalid_client", "The Client ID is the sandbox's public key and the Client secret is its secret key, sent as Basic client_id:client_secret.", "QuickBooks turned down a token request: the client ID or secret was wrong");

    const now = lk.now();
    const grant = String(form.grant_type ?? "");
    // The time left of the five years is only sent when asked for: the `x-include-refresh-token-hard-expires-in: true`
    // header of Intuit's examples, or the `x_refresh_token_hard_expires_in=true` field its parameter table lists.
    const wantsHard = (c.req.header("x-include-refresh-token-hard-expires-in") ?? "").toLowerCase() === "true" || String(form.x_refresh_token_hard_expires_in ?? "").toLowerCase() === "true";
    const respond = (access: string, refresh: string) => {
      const rec = s.oauth.refresh[refresh]!;
      const out = {
        token_type: "bearer",
        access_token: access,
        refresh_token: refresh,
        expires_in: ACCESS_SECONDS,
        x_refresh_token_expires_in: Math.max(0, Math.floor((rec.expiresAt - now) / 1000)),
        ...(wantsHard ? { x_refresh_token_hard_expires_in: Math.max(0, Math.floor(((rec.hardExpiresAt ?? now + HARD_SECONDS * 1000) - now) / 1000)) } : {}),
      };
      return json(out, 200, { "cache-control": "no-store", pragma: "no-cache", intuit_tid: tid() });
    };

    if (grant === "authorization_code") {
      const code = String(form.code ?? "");
      const rec = s.oauth.codes[code];
      if (!rec || rec.used || rec.issuedAt + CODE_MS < now) {
        return tokenError(lk, 400, "invalid_grant", rec?.used ? "That authorization code was already used. A code works once." : rec ? "That authorization code expired (they last 5 minutes)." : "That authorization code was not issued by this sandbox's sign-in page.", "QuickBooks turned down a token request: the authorization code was not valid");
      }
      // Intuit lists redirect_uri as required here. The error it answers for a missing one is not documented; invalid_request
      // is OAuth's own name for a required parameter that was left out.
      if (!form.redirect_uri) return tokenError(lk, 400, "invalid_request", "The token request needs redirect_uri, the same one the sign-in link used.", "QuickBooks turned down a token request: no redirect_uri was sent");
      if (String(form.redirect_uri) !== rec.redirectUri) return tokenError(lk, 400, "invalid_grant", "The redirect_uri has to be the same one the sign-in link used.", "QuickBooks turned down a token request: redirect_uri did not match the sign-in link");
      rec.used = true;
      const refresh = newRefresh(lk);
      const access = issue(lk, refresh);
      lk.note({ sentence: "Your app swapped a sign-in code for a QuickBooks access token", title: "Get access token", tag: "other" });
      return respond(access, refresh);
    }

    if (grant === "refresh_token") {
      const old = String(form.refresh_token ?? "");
      if (!old) return tokenError(lk, 400, "invalid_request", "The refresh_token field is empty.", "QuickBooks turned down a token request: no refresh_token was sent");
      const rec = s.oauth.refresh[old];
      // A refresh token this sandbox issued is held to its rules; any other value is accepted, so an app can start from a
      // refresh token it already keeps in its settings without going through the sign-in page first.
      if (rec && (rec.revoked || rec.expiresAt < now || (rec.hardExpiresAt !== undefined && rec.hardExpiresAt < now) || (rec.supersededAt && rec.supersededAt + GRACE_MS < now)))
        return tokenError(
          lk,
          400,
          "invalid_grant",
          rec.revoked ? "That refresh token was revoked." : rec.hardExpiresAt !== undefined && rec.hardExpiresAt < now ? "That sign-in is more than five years old, the longest a refresh token lasts. Sign in again." : "That refresh token has expired or was replaced more than a day ago.",
          "QuickBooks turned down a token request: the refresh token is no longer valid",
        );
      if (!rec && /lkt_/.test(old)) return tokenError(lk, 400, "invalid_grant", "That refresh token looks like one of this sandbox's but it is not in its records (the sandbox was reset?).", "QuickBooks turned down a token request: unknown refresh token");
      const fresh = newRefresh(lk, rec?.hardExpiresAt);
      if (rec && !rec.supersededAt) rec.supersededAt = now;
      const access = issue(lk, fresh);
      lk.note({ sentence: "Your app refreshed its QuickBooks access token", title: "Refresh access token", tag: "other" });
      return respond(access, fresh);
    }

    return tokenError(lk, 400, "unsupported_grant_type", "QuickBooks supports authorization_code and refresh_token.", `QuickBooks turned down a token request: grant_type ${grant || "(none)"} is not supported`);
  });

  app.on("POST", REVOKE_PATHS, async (c) => {
    const lk = lkOf<QbState>(c);
    const s = st(lk);
    const body = await readBody(c);
    const creds = clientCredentials(c, body);
    if (!same(creds.id, lk.sandbox.publicKey) || !same(creds.secret, lk.sandbox.secretKey))
      return tokenError(lk, 401, "invalid_client", "The Client ID is the sandbox's public key and the Client secret is its secret key.", "QuickBooks turned down a revoke request: the client ID or secret was wrong");
    const token = String(body.token ?? "");
    if (s.oauth.refresh[token]) {
      s.oauth.refresh[token]!.revoked = true;
      for (const rec of Object.values(s.oauth.access)) if (rec.refresh === token) rec.expiresAt = 0;
    } else if (s.oauth.access[token]) {
      s.oauth.access[token]!.expiresAt = 0;
    } else {
      // "If it didn't, or there was an error, you'll see status_code 400" (Intuit's OAuth 2.0 guide, step 16). The body of
      // that answer is not documented; this one is OAuth's plain { error }.
      return tokenError(lk, 400, "invalid_request", "That token is not one this sandbox issued, so there was nothing to revoke.", "QuickBooks turned down a revoke request: it does not know that token");
    }
    lk.note({ sentence: "Your app disconnected from QuickBooks (revoked a token)", title: "Revoke token", tag: "other" });
    return new Response(null, { status: 200, headers: { intuit_tid: tid(), "cache-control": "no-store" } });
  });

  /* ----- discovery ----- */
  // Field for field what https://developer.api.intuit.com/.well-known/openid_configuration answers, with this sandbox's
  // addresses, minus `userinfo_endpoint` and `jwks_uri`: this fake has no OpenID Connect (no id_token, no user info, no
  // keys), so it does not name addresses it would not answer at. The scopes listed are Intuit's own list, which holds
  // only the OpenID ones; the accounting and payment scopes work without being in it, as they do at Intuit.
  app.get("/.well-known/:doc", (c) => {
    const lk = lkOf<QbState>(c);
    if (!DISCOVERY.test(`/.well-known/${c.req.param("doc")}`)) return json({ error: "not_found" }, 404);
    return json(
      {
        issuer: "https://oauth.platform.intuit.com/op/v1",
        authorization_endpoint: `${lk.appUrl}/connect/oauth2`,
        token_endpoint: `${lk.appUrl}${TOKEN_PATH}`,
        revocation_endpoint: `${lk.appUrl}${REVOKE_PATH}`,
        response_types_supported: ["code"],
        subject_types_supported: ["public"],
        id_token_signing_alg_values_supported: ["RS256"],
        scopes_supported: ["openid", "email", "profile", "address", "phone"],
        token_endpoint_auth_methods_supported: ["client_secret_post", "client_secret_basic"],
        claims_supported: ["aud", "exp", "iat", "iss", "realmid", "sub"],
      },
      200,
      { "cache-control": "no-store" },
    );
  });
}

/** Whether an access token this sandbox issued still works, and if not, why (for the 401's detail and Activity). */
export function checkIssuedToken(lk: Lk<any>, token: string): { ok: true } | { ok: false; detail: string; why: string } {
  const s = st(lk);
  const rec = s.oauth.access[token];
  if (!rec) return { ok: false, detail: "Token invalid: AuthenticationFailed", why: "That access token is not one this sandbox issued. Use the secret key from Connect, or sign in through /connect/oauth2." };
  if (rec.expiresAt <= lk.now()) {
    const revoked = rec.refresh && s.oauth.refresh[rec.refresh]?.revoked;
    return { ok: false, detail: revoked ? "Token revoked: AuthenticationFailed" : "Token expired: AuthenticationFailed", why: revoked ? "The access token was revoked." : "The access token expired (they last one hour). Ask for a new one with the refresh token." };
  }
  return { ok: true };
}
