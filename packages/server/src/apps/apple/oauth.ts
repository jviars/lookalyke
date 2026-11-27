/**
 * Sign in with Apple on top of emulate's Apple plugin.
 *
 * The plugin keeps the Apple IDs, makes the sign-in codes, knows whether this is a person's first authorization of an
 * app (and so whether to send the `user` JSON with their name and email), exchanges codes, refreshes, and revokes.
 * Lookalyke adds what Apple does and the plugin doesn't:
 *
 *   - the `client_secret` is checked as Apple checks it: an ES256 JWT signed with the sandbox's .p8 key, header `kid` =
 *     its Key ID, `iss` = its Team ID, `aud` = https://appleid.apple.com, `sub` = the client_id, `exp` no more than six
 *     months away; anything else is Apple's `invalid_client`;
 *   - the authorization rules of "Request an authorization to the Sign in with Apple server": `response_mode` must be
 *     `form_post` when any scope is asked for, `response_type` is `code` or `code id_token` (and then not `query`);
 *   - the answer goes back as a form POST (with `user` on the first authorization, holding only what was asked), or
 *     in the query or fragment; the hybrid flow's id token carries `c_hash`;
 *   - id tokens signed with the sandbox's own key (derived from its secret key: stable across restarts), with Apple's
 *     claims; Lookalyke's own sign-in card instead of the plugin's picker;
 *   - errors in Apple's ErrorResponse shape, `{ "error": "<code>" }`.
 *
 * Sources (developer.apple.com/documentation): signinwithapplerestapi/generate-and-validate-tokens, .../revoke-tokens,
 * .../errorresponse, .../tokenresponse, signinwithapple/incorporating-sign-in-with-apple-into-other-platforms,
 * accountorganizationaldatasharing/creating-a-client-secret, signinwithapple/verifying-a-user, and
 * https://appleid.apple.com/.well-known/openid-configuration.
 */
import crypto from "node:crypto";
import { getAppleStore, type AppleUser } from "@emulators/apple";
import type { Store } from "@emulators/core";
import { json, type Lk } from "../../define-app.js";
import { consentError, consentPage, currentLk, htmlResponse, parseBodyText, safeRedirect, type EmulatorParts } from "../kit.js";
import { callInner, decodeJwt, deliver, halfHash, isInner, signRs256, through, verifyEs256 } from "../microsoft/oidc-kit.js";
import { appleClientPublicKey, appleKeyId, appleServicesId, appleSigningKey, appleTeamId } from "./keys.js";
import type { AppleUserExtra } from "./seed.js";

export type AUser = AppleUser & AppleUserExtra;

const AUD = "https://appleid.apple.com";
const SIX_MONTHS = 15777000;
const ID_TOKEN_LIFETIME = 86400; // Apple's id tokens are good for a day
const PENDING = "apple.oauth.pendingCodes";
const REFRESH = "apple.oauth.refreshTokens";
const TRACKER = "apple.oauth.firstAuthTracker";
const CODES = "lk.apple.codes";
const GRANTS = "lk.apple.grants";

export const users = (store: Store) => getAppleStore(store).users.all() as AUser[];
/** The address an app gets for a person: their own, or their Hide My Email relay address. */
export const sharedEmail = (u: AUser) => (u.is_private_email && u.private_relay_email ? u.private_relay_email : u.email);

/** Apple's error answer: `{ "error": "invalid_client" }` and nothing else, as its ErrorResponse object documents. */
export const appleError = (error: string, status = 400) => json({ error }, status, { "cache-control": "no-store", pragma: "no-cache" });
export const applePage = (status: number, title: string, message: string) => htmlResponse(consentError("Apple", title, message), status);

/* ------------------------------------------------------------------ */
/* The client secret                                                   */
/* ------------------------------------------------------------------ */

/** Why a client_secret is refused, or null if Apple would take it. */
export function clientSecretProblem(lk: Lk<any>, clientId: string, secret: string | undefined): string | null {
  if (!secret) return "no client_secret was sent";
  const jwt = decodeJwt(secret);
  if (!jwt) return "the client_secret is not a JWT";
  const { header: h, payload: p } = jwt;
  const now = Math.floor(lk.now() / 1000);
  if (h.alg !== "ES256") return `the client_secret is signed with ${h.alg ?? "no algorithm"}, not ES256`;
  if (h.kid !== appleKeyId(lk.sandbox.publicKey)) return "the client_secret's kid is not this sandbox's Key ID";
  if (p.iss !== appleTeamId(lk.sandbox.publicKey)) return "the client_secret's iss is not this sandbox's Team ID";
  if (!(p.aud === AUD || (Array.isArray(p.aud) && p.aud.includes(AUD)))) return `the client_secret's aud is not ${AUD}`;
  if (p.sub !== clientId) return "the client_secret's sub is not the client_id";
  if (typeof p.iat !== "number" || p.iat > now + 60) return "the client_secret's iat is missing or in the future";
  if (typeof p.exp !== "number" || p.exp <= now) return "the client_secret has expired";
  if (p.exp - now > SIX_MONTHS) return "the client_secret's exp is more than six months away";
  if (!verifyEs256(jwt, appleClientPublicKey(lk.sandbox.secretKey))) return "the client_secret's signature does not match this sandbox's key";
  return null;
}

/* ------------------------------------------------------------------ */
/* Id tokens                                                           */
/* ------------------------------------------------------------------ */

interface CodeInfo {
  first: boolean;
  scopes: string[];
  challenge: string | null;
  method: string | null;
  at: number;
}

const grants = (store: Store) => store.getData<Record<string, { email: boolean }>>(GRANTS) ?? {};

export function idToken(lk: Lk<any>, store: Store, user: AUser, clientId: string, o: { nonce?: string | null; first?: boolean; scopes?: string[]; accessToken?: string; code?: string; authTime?: number } = {}): string {
  const now = Math.floor(lk.now() / 1000);
  const c: Record<string, unknown> = { iss: lk.appUrl, aud: clientId, exp: now + ID_TOKEN_LIFETIME, iat: now, sub: user.uid };
  if (o.nonce) c.nonce = o.nonce;
  if (o.code) c.c_hash = halfHash(o.code);
  if (o.accessToken) c.at_hash = halfHash(o.accessToken);
  // The email is in every id token once the person has shared it with the app (Apple: "the user's email is provided
  // in the identity token for all requests").
  const shared = o.scopes?.includes("email") || grants(store)[`${user.uid}:${clientId}`]?.email;
  if (shared) {
    c.email = sharedEmail(user);
    c.email_verified = true;
    if (user.is_private_email) c.is_private_email = true;
  }
  c.auth_time = o.authTime ?? now;
  c.nonce_supported = true;
  // "When someone uses your app and Sign in with Apple for the first time, the identification servers return the user
  // status. Subsequent attempts don't return the user status."
  if (o.first) c.real_user_status = user.real_user_status;
  return signRs256(appleSigningKey(lk.sandbox.secretKey), c, { typ: undefined });
}

/* ------------------------------------------------------------------ */
/* Checking an authorization request                                   */
/* ------------------------------------------------------------------ */

interface Auth {
  clientId: string;
  redirectUri: string;
  scopes: string[];
  hybrid: boolean;
  mode: string;
}

function checkAuthorize(lk: Lk<any>, p: Record<string, string>): { ok: true; v: Auth } | { ok: false; res: Response } {
  const clientId = appleServicesId(lk.sandbox.publicKey);
  const page = (title: string, msg: string) => ({ ok: false as const, res: applePage(400, title, msg) });
  if (p.client_id !== clientId) return page("invalid_client", "Invalid client id or web redirect url. Copy the Services ID from this sandbox's Connect panel.");
  if (!p.redirect_uri || !safeRedirect(p.redirect_uri)) return page("invalid_request", "Invalid web redirect url. The sign-in link needs a redirect_uri that is a web address.");
  const rt = (p.response_type ?? "").split(/[\s+]+/).filter(Boolean).sort().join(" ");
  if (rt !== "code" && rt !== "code id_token") return page("unsupported_response_type", `response_type must be code or code id_token (requesting only id_token is unsupported), not ${p.response_type || "nothing"}.`);
  const hybrid = rt === "code id_token";
  const scopes = (p.scope ?? "").split(/[\s+]+/).filter(Boolean);
  const bad = scopes.find((s) => !["name", "email", "openid"].includes(s));
  if (bad) return page("invalid_scope", `The scope ${bad} is not one Apple has. Valid values are name and email.`);
  const mode = p.response_mode || (hybrid ? "fragment" : "query");
  if (!["query", "fragment", "form_post"].includes(mode)) return page("invalid_request", `response_mode must be query, fragment or form_post, not ${mode}.`);
  // "If you requested any scopes, the value must be form_post."
  if (scopes.some((s) => s === "name" || s === "email") && mode !== "form_post") return page("invalid_request", "response_mode must be form_post when name or email scope is requested.");
  // "When requesting id_token, response_mode must be either fragment or form_post."
  if (hybrid && mode === "query") return page("invalid_request", "response_mode must be fragment or form_post when id_token is requested.");
  if (p.code_challenge_method && !["S256", "plain"].includes(p.code_challenge_method)) return page("invalid_request", `Unsupported code_challenge_method ${p.code_challenge_method}.`);
  return { ok: true, v: { clientId, redirectUri: p.redirect_uri, scopes, hybrid, mode } };
}

const FIELDS = ["client_id", "redirect_uri", "response_type", "response_mode", "scope", "state", "nonce", "code_challenge", "code_challenge_method"] as const;

/* ------------------------------------------------------------------ */
/* Routes inside the emulator                                          */
/* ------------------------------------------------------------------ */

export function extendApple(parts: EmulatorParts) {
  const { app, store } = parts;

  app.get("/auth/authorize", (c: any) => {
    const lk = currentLk()!;
    const p = Object.fromEntries(new URL(c.req.url).searchParams) as Record<string, string>;
    const checked = checkAuthorize(lk, p);
    if (!checked.ok) {
      lk.note({ sentence: "Turned away a Sign in with Apple request: something in the sign-in link is wrong", title: "Sign-in page", attention: true });
      return checked.res;
    }
    const v = checked.v;
    const fields: Record<string, string> = {};
    for (const k of FIELDS) if (p[k] !== undefined) fields[k] = p[k]!;
    fields.response_mode = v.mode;
    lk.note({ sentence: `Showed the fake Sign in with Apple card${v.scopes.length ? ` asking for ${v.scopes.filter((s) => s !== "openid").join(" and ")}` : ""}`, title: "Sign-in page" });
    return htmlResponse(
      consentPage({
        service: "Apple",
        action: `${lk.appUrl}/auth/authorize/callback`,
        userField: "email",
        fields,
        users: users(store).map((u) => ({ value: u.email, name: u.name, detail: u.is_private_email ? `${u.email} · hides it: the app gets ${u.private_relay_email}` : u.email, tag: u.is_private_email ? "Hide My Email" : undefined })),
        scopes: v.scopes,
        note: "The accounts are this sandbox's fake Apple IDs. On a person's first sign-in to the app, their name and email go with the answer.",
      }),
    );
  });

  app.use("/auth/authorize/callback", async (c: any, next: () => Promise<void>) => {
    if (c.req.method !== "POST" || isInner(c)) return next();
    const lk = currentLk()!;
    const f = parseBodyText(await c.req.raw.clone().text()) as Record<string, string>;
    const checked = checkAuthorize(lk, f);
    if (!checked.ok) return checked.res;
    const v = checked.v;
    const user = users(store).find((u) => u.email === f.email);
    if (!user) return applePage(400, "Unknown Apple ID", "That account is not in this sandbox.");
    const tracker = store.getData<Set<string>>(TRACKER);
    const first = !tracker?.has(`${user.email}:${v.clientId}`);
    const body = new URLSearchParams({ email: user.email, redirect_uri: v.redirectUri, scope: f.scope ?? "", state: f.state ?? "", nonce: f.nonce ?? "", client_id: v.clientId, response_mode: "query" });
    const res = await callInner(app, new Request(c.req.url, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: body.toString() }));
    const code = new URL(res.headers.get("location") ?? "about:blank").searchParams.get("code");
    if (!code) return res;
    const codes = store.getData<Record<string, CodeInfo>>(CODES) ?? {};
    const cutoff = Date.now() - 10 * 60_000;
    for (const [k, x] of Object.entries(codes)) if (x.at < cutoff) delete codes[k];
    codes[code] = { first, scopes: v.scopes, challenge: f.code_challenge || null, method: f.code_challenge_method || (f.code_challenge ? "plain" : null), at: Date.now() };
    store.setData(CODES, codes);
    if (v.scopes.includes("email")) store.setData(GRANTS, { ...grants(store), [`${user.uid}:${v.clientId}`]: { email: true } });
    const params: Record<string, string | undefined> = { state: f.state, code };
    if (v.hybrid) params.id_token = idToken(lk, store, user, v.clientId, { nonce: f.nonce, code, first, scopes: v.scopes });
    // `user` only on the first authorization, holding only what the scopes asked for.
    const wantsName = v.scopes.includes("name");
    const wantsEmail = v.scopes.includes("email");
    if (first && (wantsName || wantsEmail)) params.user = JSON.stringify({ ...(wantsName ? { name: { firstName: user.given_name, lastName: user.family_name } } : {}), ...(wantsEmail ? { email: sharedEmail(user) } : {}) });
    lk.note({ sentence: `${user.name} signed in with Apple on the fake card${first ? " for the first time (name and email go with the answer)" : ""}`, title: "Allow sign-in" });
    return deliver("Apple", v.mode, v.redirectUri, params);
  });

  /* ----- POST /auth/token ----- */
  app.use("/auth/token", async (c: any, next: () => Promise<void>) => {
    if (c.req.method !== "POST" || isInner(c)) return next();
    const lk = currentLk()!;
    const text = await c.req.raw.clone().text();
    const f = Object.fromEntries(new URLSearchParams(text)) as Record<string, string>;
    const refuse = (error: string, why: string) => {
      lk.note({ sentence: `Refused a Sign in with Apple token request: ${why}`, title: "Token request", attention: true });
      return appleError(error);
    };
    const clientId = appleServicesId(lk.sandbox.publicKey);
    if (f.client_id !== clientId) return refuse("invalid_client", "the client_id is not this sandbox's Services ID");
    const problem = clientSecretProblem(lk, clientId, f.client_secret);
    if (problem) return refuse("invalid_client", problem);
    const grant = f.grant_type;
    if (!grant) return refuse("invalid_request", "no grant_type");
    if (grant === "client_credentials") {
      // Apple's own use of this grant is the team-transfer API (scope=user.migration), which Lookalyke does not have.
      if (f.scope !== "user.migration") return refuse("invalid_scope", `scope ${f.scope || "(none)"} is not user.migration`);
      lk.note({ sentence: "Gave the app an Apple access token for user migration (client credentials)", title: "Client credentials" });
      return json({ access_token: crypto.randomBytes(32).toString("hex"), token_type: "Bearer", expires_in: 3600 }, 200, { "cache-control": "no-store", pragma: "no-cache" });
    }
    if (grant !== "authorization_code" && grant !== "refresh_token") return refuse("unsupported_grant_type", `grant_type ${grant} is not one Apple has`);

    let user: AUser | undefined;
    let info: CodeInfo | undefined;
    let nonce: string | null = null;
    if (grant === "authorization_code") {
      if (!f.code) return refuse("invalid_request", "no code");
      const pending = store.getData<Map<string, any>>(PENDING)?.get(f.code);
      if (!pending) return refuse("invalid_grant", "the code is unknown, used, or expired (codes are good for five minutes and once)");
      if (pending.clientId !== clientId) return refuse("invalid_grant", "the code was issued to another client");
      if (!f.redirect_uri) return refuse("invalid_request", "no redirect_uri (it must repeat the one in the sign-in link)");
      if (f.redirect_uri !== pending.redirectUri) return refuse("invalid_client", "the redirect_uri is not the one in the sign-in link");
      info = (store.getData<Record<string, CodeInfo>>(CODES) ?? {})[f.code];
      if (info?.challenge) {
        const v = f.code_verifier ?? "";
        const expected = info.method === "S256" ? crypto.createHash("sha256").update(v).digest("base64url") : v;
        if (!v || expected !== info.challenge) return refuse("invalid_grant", f.code_verifier ? "the PKCE code_verifier does not match" : "the sign-in used PKCE but no code_verifier was sent");
      }
      nonce = pending.nonce ?? null;
      user = users(store).find((u) => u.email === pending.email);
    } else {
      if (!f.refresh_token) return refuse("invalid_request", "no refresh_token");
      const stored = store.getData<Map<string, any>>(REFRESH)?.get(f.refresh_token);
      if (!stored || stored.clientId !== clientId) return refuse("invalid_grant", "the refresh token is unknown or revoked");
      user = users(store).find((u) => u.email === stored.email);
    }
    const res = await through(app, c, text);
    if (res.status !== 200) {
      lk.note({ sentence: "Refused a Sign in with Apple token request: the code has expired", title: "Token request", attention: true });
      return appleError("invalid_grant");
    }
    const j: any = await res.json();
    if (!user) return appleError("invalid_grant");
    if (grant === "authorization_code") {
      const codes = store.getData<Record<string, CodeInfo>>(CODES) ?? {};
      delete codes[f.code!];
      store.setData(CODES, codes);
    }
    const out: Record<string, unknown> = { access_token: j.access_token, token_type: "Bearer", expires_in: 3600 };
    if (grant === "authorization_code") out.refresh_token = j.refresh_token;
    out.id_token = idToken(lk, store, user, clientId, { nonce, first: info?.first, scopes: info?.scopes, accessToken: j.access_token, authTime: info ? Math.floor(info.at / 1000) : undefined });
    lk.note({ sentence: grant === "authorization_code" ? `Signed in ${user.name} with Apple (${sharedEmail(user)})` : `Checked ${user.name}'s Apple refresh token and gave a new access token`, title: grant === "authorization_code" ? "Sign in" : "Refresh token" });
    return json(out, 200, { "cache-control": "no-store", pragma: "no-cache" });
  });

  /* ----- POST /auth/revoke ----- */
  app.use("/auth/revoke", async (c: any, next: () => Promise<void>) => {
    if (c.req.method !== "POST" || isInner(c)) return next();
    const lk = currentLk()!;
    const text = await c.req.raw.clone().text();
    const f = Object.fromEntries(new URLSearchParams(text)) as Record<string, string>;
    const clientId = appleServicesId(lk.sandbox.publicKey);
    const problem = f.client_id !== clientId ? "the client_id is not this sandbox's Services ID" : clientSecretProblem(lk, clientId, f.client_secret);
    if (problem) {
      lk.note({ sentence: `Refused to revoke an Apple token: ${problem}`, title: "Revoke", attention: true });
      return appleError("invalid_client");
    }
    if (!f.token) {
      lk.note({ sentence: "Refused to revoke an Apple token: no token was sent", title: "Revoke", attention: true });
      return appleError("invalid_request");
    }
    if (f.token_type_hint && !["refresh_token", "access_token"].includes(f.token_type_hint)) return appleError("invalid_request");
    const stored = store.getData<Map<string, any>>(REFRESH)?.get(f.token);
    // Revoking invalidates "the tokens and associated user authorizations": the next sign-in is a first one again.
    if (stored) forget(store, stored.email, clientId);
    await through(app, c, text);
    lk.note({ sentence: stored ? `Revoked ${stored.email}'s Sign in with Apple authorization for the app` : "Revoked an Apple token (it was unknown or already revoked, which Apple also answers 200)", title: "Revoke" });
    return new Response(null, { status: 200 });
  });

  /* ----- the keys: every sandbox's (the address says nothing about which sandbox, like Apple's one keys document) ----- */
}

/** A person's authorization of the app ends: tokens gone, and the next sign-in is a first one (name and email again). */
export function forget(store: Store, email: string, clientId: string) {
  store.getData<Set<string>>(TRACKER)?.delete(`${email}:${clientId}`);
  const map = store.getData<Map<string, any>>(REFRESH);
  for (const [k, v] of [...(map?.entries() ?? [])]) if (v.email === email && v.clientId === clientId) map!.delete(k);
  const user = users(store).find((u) => u.email === email);
  if (user) {
    const g = { ...grants(store) };
    delete g[`${user.uid}:${clientId}`];
    store.setData(GRANTS, g);
  }
}
