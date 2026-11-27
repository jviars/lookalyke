/**
 * Microsoft Entra ID (v2.0 endpoints) on top of emulate's Microsoft plugin.
 *
 * The plugin keeps the people, makes the sign-in codes (with their PKCE challenge), checks PKCE, redirect address and
 * expiry at the exchange, issues access and refresh tokens (and rotates refresh tokens), and answers Graph's /me and
 * /users/{id}. This file adds what real Entra does that the plugin doesn't:
 *
 *   - tenant-scoped addresses (`/{tenant}/oauth2/v2.0/...`, tenant = common | organizations | consumers | the tenant's
 *     id | its verified domain), and which accounts each tenant lets in;
 *   - the discovery documents as Entra serves them (the `common` and `organizations` ones say `{tenantid}` in the issuer),
 *     and the keys document;
 *   - id tokens in the v2.0 shape signed with the sandbox's own key (derived from its secret key, so a restart changes
 *     nothing), `client_info` for MSAL, and access tokens that are JWTs for the app's own API;
 *   - the client checks (client id = a GUID from the public key, secret = the sandbox's secret key) and every refusal in
 *     Entra's error shape with its AADSTS code;
 *   - the sign-in card (Lookalyke's own, not the plugin's picker), `form_post` and the hybrid flow (`code id_token`).
 *
 * Sources: learn.microsoft.com/entra/identity-platform/v2-oauth2-auth-code-flow (requests, answers, error shape),
 * .../reference-error-codes (AADSTS codes), .../id-token-claims-reference, .../access-token-claims-reference,
 * .../v2-protocols-oidc (discovery), and https://login.microsoftonline.com/common/v2.0/.well-known/openid-configuration.
 */
import crypto from "node:crypto";
import { getMicrosoftStore, type MicrosoftUser } from "@emulators/microsoft";
import type { Store } from "@emulators/core";
import { json, type FakeApp, type Lk } from "../../define-app.js";
import { consentError, consentPage, currentLk, htmlResponse, parseBodyText, safeRedirect, same, uuidFrom, type EmulatorParts } from "../kit.js";
import { CONSUMERS_TENANT, GRAPH_APP_ID, microsoftClientId, microsoftTenantId, TENANT_DOMAIN, TENANT_NAME } from "./ids.js";
import { allSandboxes, b64url, callInner, decodeJwt, deliver, halfHash, isInner, rsaKeyFor, signRs256, through, type SigningKey } from "./oidc-kit.js";
export { isInner, through } from "./oidc-kit.js";
import type { MsUserExtra } from "./seed.js";

export type MsUser = MicrosoftUser & MsUserExtra;

const TOKEN_LIFETIME = 3599;
const CODE_TTL_MS = 10 * 60 * 1000; // the plugin's; Entra's codes "typically expire after about 1 minute"
const PENDING = "microsoft.oauth.pendingCodes";
const REFRESH = "microsoft.oauth.refreshTokens";
const REDEEMED = "lk.microsoft.redeemed";
const PUBLIC_RT = "lk.microsoft.publicRefresh";
const REVOKED_RT = "lk.microsoft.revokedRefresh";
/** The header `around` uses to tell the routes which tenant the address named (never taken from the caller). */
export const TENANT_HEADER = "x-lookalyke-ms-tenant";

/* ------------------------------------------------------------------ */
/* Keys                                                                */
/* ------------------------------------------------------------------ */

/** The sandbox's id-token key. Its kid is shaped like Entra's: the base64url SHA-1 of the key (27 characters). */
export const signingKey = (secretKey: string): SigningKey =>
  rsaKeyFor(secretKey, "microsoft", (jwk) => b64url(crypto.createHash("sha1").update(`${jwk.n}.${jwk.e}`).digest()));

/* ------------------------------------------------------------------ */
/* Tenants                                                             */
/* ------------------------------------------------------------------ */

export type TenantKind = "common" | "organizations" | "consumers" | "tenant";
export interface Tenant {
  kind: TenantKind;
  /** As written in addresses this answers with. */
  segment: string;
}

/** The tenants this sandbox answers for; null for one Entra would say does not exist (AADSTS90002). */
export function resolveTenant(publicKey: string, raw: string): Tenant | null {
  const t = raw.toLowerCase();
  if (t === "common" || t === "organizations" || t === "consumers") return { kind: t, segment: t };
  if (t === CONSUMERS_TENANT) return { kind: "consumers", segment: CONSUMERS_TENANT };
  const tid = microsoftTenantId(publicKey);
  if (t === tid || t === TENANT_DOMAIN) return { kind: "tenant", segment: tid };
  return null;
}

/** Who may sign in through this tenant: `organizations` and the tenant itself take work accounts, `consumers` personal ones. */
export const allowedIn = (tenant: Tenant, u: MsUser) => (tenant.kind === "common" ? true : tenant.kind === "consumers" ? u.account === "personal" : u.account === "work");

export const tenantFromHeader = (publicKey: string, req: { header(name: string): string | undefined }): Tenant => resolveTenant(publicKey, req.header(TENANT_HEADER) ?? "common") ?? { kind: "common", segment: "common" };

/* ------------------------------------------------------------------ */
/* Entra's error answer                                                */
/* ------------------------------------------------------------------ */

const stamp = (ms: number) => new Date(ms).toISOString().replace("T", " ").replace(/\.\d+Z$/, "Z");

/**
 * `{ error, error_description, error_codes, timestamp, trace_id, correlation_id, error_uri }`, as in the token
 * endpoint's documented error response. The correlation id is the `client-request-id` the client sent (MSAL sends one),
 * as Entra echoes it.
 */
export function aadError(status: number, error: string, code: number, message: string, correlation?: string | null): Response {
  const ts = stamp(Date.now());
  const trace = crypto.randomUUID();
  const corr = correlation && /^[0-9a-f-]{36}$/i.test(correlation) ? correlation : crypto.randomUUID();
  return json(
    {
      error,
      error_description: `AADSTS${code}: ${message} Trace ID: ${trace} Correlation ID: ${corr} Timestamp: ${ts}`,
      error_codes: [code],
      timestamp: ts,
      trace_id: trace,
      correlation_id: corr,
      error_uri: `https://login.microsoftonline.com/error?code=${code}`,
    },
    status,
    { "cache-control": "no-store, no-cache", pragma: "no-cache" },
  );
}

/** Entra's own sign-in error page, as Lookalyke's card: "AADSTS700016: Application with identifier ... was not found". */
export const aadPage = (status: number, code: number, message: string) => htmlResponse(consentError("Microsoft", "Sorry, but we’re having trouble signing you in.", `AADSTS${code}: ${message}`), status);

export const MSG = {
  unknownClient: (id: string) => `Application with identifier '${id}' was not found in the directory '${TENANT_NAME}'. This can happen if the application has not been installed by the administrator of the tenant or consented to by any user in the tenant. You may have sent your authentication request to the wrong tenant.`,
  badSecret: (id: string) => `Invalid client secret provided. Ensure the secret being sent in the request is the client secret value, not the client secret ID, for a secret added to app '${id}'.`,
  noSecret: "The request body must contain the following parameter: 'client_assertion' or 'client_secret'.",
  missing: (p: string) => `The request body must contain the following parameter: '${p}'.`,
  tenant: (t: string) => `Tenant '${t}' not found. Check to make sure you have the correct tenant ID and are signing into the correct cloud. Check with your subscription administrator, this may happen if there are no active subscriptions for the tenant.`,
};

/* ------------------------------------------------------------------ */
/* Discovery and keys                                                  */
/* ------------------------------------------------------------------ */

export function discoveryDoc(lk: Lk<any>, tenant: Tenant) {
  const a = lk.appUrl;
  const tid = microsoftTenantId(lk.sandbox.publicKey);
  // `common` and `organizations` can't name one tenant, so (as on login.microsoftonline.com) the issuer carries the
  // `{tenantid}` placeholder; `consumers` is Microsoft's own tenant for personal accounts.
  const issuer = tenant.kind === "tenant" ? `${a}/${tid}/v2.0` : tenant.kind === "consumers" ? `${a}/${CONSUMERS_TENANT}/v2.0` : `${a}/{tenantid}/v2.0`;
  const t = tenant.segment;
  return {
    token_endpoint: `${a}/${t}/oauth2/v2.0/token`,
    token_endpoint_auth_methods_supported: ["client_secret_post", "client_secret_basic"],
    jwks_uri: `${a}/${t}/discovery/v2.0/keys`,
    response_modes_supported: ["query", "fragment", "form_post"],
    subject_types_supported: ["pairwise"],
    id_token_signing_alg_values_supported: ["RS256"],
    response_types_supported: ["code", "code id_token"],
    scopes_supported: ["openid", "profile", "email", "offline_access"],
    issuer,
    request_uri_parameter_supported: false,
    userinfo_endpoint: `${a}/oidc/userinfo`,
    authorization_endpoint: `${a}/${t}/oauth2/v2.0/authorize`,
    http_logout_supported: true,
    frontchannel_logout_supported: true,
    end_session_endpoint: `${a}/${t}/oauth2/v2.0/logout`,
    claims_supported: ["sub", "iss", "cloud_instance_name", "cloud_instance_host_name", "cloud_graph_host_name", "msgraph_host", "aud", "exp", "iat", "auth_time", "acr", "nonce", "preferred_username", "name", "tid", "ver", "at_hash", "c_hash", "email"],
    code_challenge_methods_supported: ["plain", "S256"],
    tenant_region_scope: tenant.kind === "tenant" ? "NA" : null,
    cloud_instance_name: "microsoftonline.com",
    cloud_graph_host_name: "graph.windows.net",
    msgraph_host: "graph.microsoft.com",
    rbac_url: "https://pas.windows.net",
  };
}

const jwk = (secretKey: string, issuer: string) => {
  const k = signingKey(secretKey);
  return { kty: "RSA", use: "sig", kid: k.kid, x5t: k.kid, n: k.publicJwk.n, e: k.publicJwk.e, issuer };
};

/** A tenant's keys document lists its key; `common` and friends list every sandbox's (the request says nothing about which). */
export function keysDoc(lk: Lk<any>, tenant: Tenant) {
  if (tenant.kind === "tenant") return { keys: [jwk(lk.sandbox.secretKey, `${lk.appUrl}/${microsoftTenantId(lk.sandbox.publicKey)}/v2.0`)] };
  return { keys: allSandboxes(lk.sandbox).map((s) => jwk(s.secretKey, `${lk.appUrl}/{tenantid}/v2.0`)) };
}

/* ------------------------------------------------------------------ */
/* Tokens                                                              */
/* ------------------------------------------------------------------ */

const splitScopes = (s: unknown) => String(s ?? "").split(/[\s+]+/).filter(Boolean);
/** The id token's `sub` is pairwise: one value per user and application. */
const pairwiseSub = (oid: string, clientId: string) => b64url(crypto.createHash("sha256").update(`${oid}:${clientId}`).digest()).slice(0, 43);
const uti = () => b64url(crypto.randomBytes(16)).slice(0, 22);

/** Is this access token for the app's own API (`api://<client id>/...`, `<client id>/...`)? Otherwise it is for Graph. */
export const forOwnApi = (scopes: string[], clientId: string) => scopes.some((s) => s.startsWith(`api://${clientId}/`) || s.startsWith(`${clientId}/`));

export function idToken(lk: Lk<any>, user: MsUser, clientId: string, scopes: string[], o: { nonce?: string | null; code?: string } = {}): string {
  const now = Math.floor(lk.now() / 1000);
  const c: Record<string, unknown> = { aud: clientId, iss: `${lk.appUrl}/${user.tenant_id}/v2.0`, iat: now, nbf: now, exp: now + 3600 };
  if (o.code) c.c_hash = halfHash(o.code);
  if (scopes.includes("email") && user.email) c.email = user.email;
  if (scopes.includes("profile")) c.name = user.name;
  if (o.nonce) c.nonce = o.nonce;
  if (scopes.includes("profile")) {
    c.oid = user.oid;
    c.preferred_username = user.preferred_username;
  }
  Object.assign(c, { sub: pairwiseSub(user.oid, clientId), tid: user.tenant_id, uti: uti(), ver: "2.0" });
  return signRs256(signingKey(lk.sandbox.secretKey), c);
}

/** A v2.0 access token for the app's own API (the app checks it against the keys document, as it would Entra's). */
function apiToken(lk: Lk<any>, clientId: string, scopes: string[], user: MsUser | null, confidential: boolean): string {
  const now = Math.floor(lk.now() / 1000);
  const tid = user?.tenant_id ?? microsoftTenantId(lk.sandbox.publicKey);
  const c: Record<string, unknown> = { aud: clientId, iss: `${lk.appUrl}/${tid}/v2.0`, iat: now, nbf: now, exp: now + TOKEN_LIFETIME + 1, azp: clientId, azpacr: confidential ? "1" : "0" };
  if (user) {
    const scp = scopes.filter((s) => forOwnApi([s], clientId)).map((s) => s.split("/").pop()!).filter((s) => s !== ".default");
    Object.assign(c, { name: user.name, oid: user.oid, preferred_username: user.preferred_username, scp: scp.join(" ") || "user_impersonation", sub: pairwiseSub(user.oid, clientId) });
  } else {
    const sp = uuidFrom(`microsoft-sp:${clientId}`);
    Object.assign(c, { idtyp: "app", oid: sp, sub: sp });
  }
  Object.assign(c, { tid, uti: uti(), ver: "2.0" });
  return signRs256(signingKey(lk.sandbox.secretKey), c);
}

const list = (store: Store, key: string): string[] => store.getData<string[]>(key) ?? [];
const addTo = (store: Store, key: string, v: string, cap = 500) => store.setData(key, [...list(store, key).filter((x) => x !== v), v].slice(-cap));

export const users = (store: Store) => getMicrosoftStore(store).users.all() as MsUser[];
export const userByOid = (store: Store, oid: string) => users(store).find((u) => u.oid === oid);

/* ------------------------------------------------------------------ */
/* Routes inside the emulator                                          */
/* ------------------------------------------------------------------ */

const AUTH_FIELDS = ["client_id", "redirect_uri", "scope", "state", "nonce", "response_type", "response_mode", "code_challenge", "code_challenge_method", "login_hint", "domain_hint", "prompt"] as const;

interface AuthCheck {
  clientId: string;
  redirectUri: string;
  scopes: string[];
  hybrid: boolean;
  mode: string;
}

/** The checks Entra makes before it shows anything: a bad client or redirect is a page; anything else goes back to the app. */
function checkAuthorize(lk: Lk<any>, p: Record<string, string>): { ok: true; v: AuthCheck } | { ok: false; res: Response } {
  const clientId = microsoftClientId(lk.sandbox.publicKey);
  if (!p.client_id) return { ok: false, res: aadPage(400, 900144, MSG.missing("client_id")) };
  if (p.client_id !== clientId) return { ok: false, res: aadPage(400, 700016, MSG.unknownClient(p.client_id)) };
  if (!p.redirect_uri) return { ok: false, res: aadPage(400, 900971, "No reply address provided.") };
  if (!safeRedirect(p.redirect_uri)) return { ok: false, res: aadPage(400, 50011, `The redirect URI '${p.redirect_uri}' specified in the request does not match the redirect URIs configured for the application '${clientId}'.`) };
  const back = (error: string, code: number, message: string, mode = "query") =>
    ({ ok: false as const, res: deliver("Microsoft", mode, p.redirect_uri!, { error, error_description: `AADSTS${code}: ${message}`, error_uri: `https://login.microsoftonline.com/error?code=${code}`, state: p.state }) });
  const rt = splitScopes(p.response_type).sort().join(" ");
  const hybrid = rt === "code id_token";
  const mode = p.response_mode || (hybrid ? "fragment" : "query");
  if (!["query", "fragment", "form_post"].includes(mode)) return back("invalid_request", 90023, `The response_mode '${mode}' is not supported.`);
  if (rt !== "code" && !hybrid) return back("unsupported_response_type", 700054, `response_type '${p.response_type ?? ""}' is not enabled for the application. Lookalyke answers the authorization code flow (code) and the hybrid flow (code id_token).`, mode);
  if (hybrid && mode === "query") return back("invalid_request", 90023, "The response_mode 'query' is not allowed when an id_token is returned from the authorization endpoint. Use fragment or form_post.", "fragment");
  const scopes = splitScopes(p.scope);
  if (!scopes.length) return back("invalid_request", 900144, MSG.missing("scope"), mode);
  if (hybrid && !scopes.includes("openid")) return back("invalid_request", 900144, "The request must contain the 'openid' scope when an id_token is requested.", mode);
  if (hybrid && !p.nonce) return back("invalid_request", 900144, MSG.missing("nonce"), mode);
  if (p.code_challenge_method && !["plain", "S256"].includes(p.code_challenge_method)) return back("invalid_request", 90023, `The code_challenge_method '${p.code_challenge_method}' is not supported. Use S256 or plain.`, mode);
  return { ok: true, v: { clientId, redirectUri: p.redirect_uri, scopes, hybrid, mode } };
}


export function extendEntra(parts: EmulatorParts) {
  const { app, store } = parts;

  /* ----- the sign-in card ----- */
  app.get("/oauth2/v2.0/authorize", (c: any) => {
    const lk = currentLk()!;
    const p = Object.fromEntries(new URL(c.req.url).searchParams) as Record<string, string>;
    const tenant = tenantFromHeader(lk.sandbox.publicKey, c.req);
    const checked = checkAuthorize(lk, p);
    if (!checked.ok) {
      lk.note({ sentence: "Turned away a Microsoft sign-in request: something in the sign-in link is wrong", title: "Sign-in page", attention: true });
      return checked.res;
    }
    const v = checked.v;
    if (p.prompt === "none") {
      lk.note({ sentence: "Told the app nobody is signed in to Microsoft (prompt=none)", title: "Sign-in page" });
      return deliver("Microsoft", v.mode, v.redirectUri, { error: "login_required", error_description: "AADSTS50058: A silent sign-in request was sent but no user is signed in.", state: p.state });
    }
    const hint = (p.login_hint ?? "").toLowerCase();
    const people = users(store)
      .filter((u) => allowedIn(tenant, u))
      .sort((x, y) => (x.email === hint ? -1 : y.email === hint ? 1 : 0));
    lk.note({ sentence: `Showed the fake Microsoft sign-in card (${tenant.kind === "tenant" ? `the ${TENANT_NAME} tenant` : `the ${tenant.segment} endpoint`}) asking for ${v.scopes.join(", ")}`, title: "Sign-in page" });
    const fields: Record<string, string> = { tenant: tenant.segment };
    for (const k of AUTH_FIELDS) if (p[k] !== undefined) fields[k] = p[k]!;
    fields.response_mode = v.mode;
    return htmlResponse(
      consentPage({
        service: "Microsoft",
        action: `${lk.appUrl}/oauth2/v2.0/authorize/callback`,
        userField: "email",
        fields,
        users: people.map((u) => ({ value: u.email, name: u.name, detail: `${u.preferred_username} · ${u.account === "work" ? `work account, ${TENANT_NAME}` : "personal Microsoft account"}`, tag: u.email === hint ? "login_hint" : u.job_title ?? undefined })),
        scopes: v.scopes,
        note: tenant.kind === "consumers" ? "Only personal Microsoft accounts can sign in through the consumers endpoint." : tenant.kind === "common" ? "Work accounts are in this sandbox's fake Maple Crew tenant; the personal one is a Microsoft account." : "Only work accounts in this sandbox's fake Maple Crew tenant can sign in here.",
      }),
    );
  });

  /* ----- the card posts here: the plugin makes the code, and the answer goes back the way the app asked ----- */
  app.use("/oauth2/v2.0/authorize/callback", async (c: any, next: () => Promise<void>) => {
    if (c.req.method !== "POST" || isInner(c)) return next();
    const lk = currentLk()!;
    const f = parseBodyText(await c.req.raw.clone().text()) as Record<string, string>;
    const checked = checkAuthorize(lk, f);
    if (!checked.ok) return checked.res;
    const v = checked.v;
    const tenant = resolveTenant(lk.sandbox.publicKey, f.tenant ?? "common") ?? { kind: "common" as const, segment: "common" };
    const user = users(store).find((u) => u.email === f.email);
    if (!user || !allowedIn(tenant, user)) return aadPage(400, 50034, `The user account ${f.email ?? ""} does not exist in the '${tenant.segment}' directory. To sign into this application, the account must be added to the directory.`);
    const body = new URLSearchParams({ email: user.email, redirect_uri: v.redirectUri, scope: f.scope ?? "", state: f.state ?? "", nonce: f.nonce ?? "", client_id: v.clientId, response_mode: "query", code_challenge: f.code_challenge ?? "", code_challenge_method: f.code_challenge_method ?? "" });
    const req = new Request(c.req.url, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: body.toString() });
    const res = await callInner(app, req);
    const code = new URL(res.headers.get("location") ?? "about:blank").searchParams.get("code");
    if (!code) return res;
    lk.note({ sentence: `${user.preferred_username} signed in on the fake Microsoft card`, title: "Allow sign-in" });
    const params: Record<string, string | undefined> = { code, state: f.state };
    if (v.hybrid) params.id_token = idToken(lk, user, v.clientId, v.scopes, { nonce: f.nonce, code });
    // `session_state` is sent with every answer, as Entra does.
    params.session_state = uuidFrom(`session:${user.oid}:${lk.sandbox.id}`);
    return deliver("Microsoft", v.mode, v.redirectUri, params);
  });

  /* ----- the token endpoint ----- */
  app.use("/oauth2/v2.0/token", async (c: any, next: () => Promise<void>) => {
    if (c.req.method !== "POST" || isInner(c)) return next();
    const lk = currentLk()!;
    const corr = c.req.header("client-request-id");
    const text = await c.req.raw.clone().text();
    const f = ((c.req.header("content-type") ?? "").includes("json") ? parseBodyText(text) : Object.fromEntries(new URLSearchParams(text))) as Record<string, string>;
    const refuse = (status: number, error: string, code: number, message: string, why: string) => {
      lk.note({ sentence: `Refused a Microsoft token request: ${why}`, title: "Token request", attention: true });
      return aadError(status, error, code, message, corr);
    };
    const clientId = microsoftClientId(lk.sandbox.publicKey);
    const grant = f.grant_type ?? "";
    if (!f.client_id) return refuse(400, "invalid_request", 900144, MSG.missing("client_id"), "no client_id");
    if (f.client_id !== clientId) return refuse(400, "unauthorized_client", 700016, MSG.unknownClient(f.client_id), "the client id is not this sandbox's");
    if (!grant) return refuse(400, "invalid_request", 900144, MSG.missing("grant_type"), "no grant_type");
    if (!["authorization_code", "refresh_token", "client_credentials"].includes(grant)) return refuse(400, "unsupported_grant_type", 70003, `The app requested an unsupported grant type '${grant}'.`, `grant_type ${grant} is not one Lookalyke answers`);
    const secret = f.client_secret;
    if (secret !== undefined && !(typeof secret === "string" && same(secret, lk.sandbox.secretKey))) return refuse(401, "invalid_client", 7000215, MSG.badSecret(clientId), "the client secret is not this sandbox's secret key");
    const confidential = secret !== undefined;

    const pending = store.getData<Map<string, any>>(PENDING) ?? new Map();
    const refreshMap = store.getData<Map<string, any>>(REFRESH) ?? new Map();
    let pendingCode: any = null;
    if (grant === "authorization_code") {
      if (!f.code) return refuse(400, "invalid_request", 900144, MSG.missing("code"), "no code");
      pendingCode = pending.get(f.code);
      if (!pendingCode) {
        if (list(store, REDEEMED).includes(hashOf(f.code))) return refuse(400, "invalid_grant", 54005, "OAuth2 Authorization code was already redeemed, please retry with a new valid code or use an existing refresh token.", "that sign-in code was already used");
        return refuse(400, "invalid_grant", 9002313, "Invalid request. Request is malformed or invalid.", "that sign-in code was never issued");
      }
      if (Date.now() - pendingCode.created_at > CODE_TTL_MS) return refuse(400, "invalid_grant", 70008, "The provided authorization code or refresh token has expired due to inactivity. Send a new interactive authorization request for this user and resource.", "the sign-in code has expired");
      if (!f.redirect_uri) return refuse(400, "invalid_request", 900144, MSG.missing("redirect_uri"), "no redirect_uri");
      if (f.redirect_uri !== pendingCode.redirectUri) return refuse(400, "invalid_grant", 50011, `The redirect URI '${f.redirect_uri}' specified in the request does not match the redirect URI used to request the authorization code for the application '${clientId}'.`, "the redirect address is not the one the person was sent back to");
      if (pendingCode.codeChallenge && !f.code_verifier) return refuse(400, "invalid_request", 900144, MSG.missing("code_verifier"), "the sign-in used PKCE but no code_verifier was sent");
      if (!confidential && !pendingCode.codeChallenge) return refuse(401, "invalid_client", 7000218, MSG.noSecret, "no client secret (only a sign-in that used PKCE may be redeemed without one)");
    } else if (grant === "refresh_token") {
      if (!f.refresh_token) return refuse(400, "invalid_request", 900144, MSG.missing("refresh_token"), "no refresh_token");
      if (list(store, REVOKED_RT).includes(hashOf(f.refresh_token))) return refuse(400, "invalid_grant", 50173, "The provided grant has expired due to it being revoked, a fresh auth token is needed. The user might have changed or reset their password.", "the refresh token was revoked (revokeSignInSessions)");
      const stored = refreshMap.get(f.refresh_token);
      if (!stored || (stored.clientId && stored.clientId !== clientId)) return refuse(400, "invalid_grant", 9002313, "Invalid request. Request is malformed or invalid.", "the refresh token is not one this sandbox issued");
      if (!confidential && !list(store, PUBLIC_RT).includes(hashOf(f.refresh_token))) return refuse(401, "invalid_client", 7000218, MSG.noSecret, "no client secret");
    } else {
      if (!confidential) return refuse(401, "invalid_client", 7000218, MSG.noSecret, "client credentials need the client secret");
      const scopes = splitScopes(f.scope);
      if (!scopes.length) return refuse(400, "invalid_request", 900144, MSG.missing("scope"), "no scope");
      const bad = scopes.find((s) => !s.endsWith("/.default"));
      if (bad) return refuse(400, "invalid_scope", 70011, `The provided value for the input parameter 'scope' is not valid. The scope ${f.scope} is not valid. Client credential flows must have a scope value with /.default suffixed to the resource identifier (application ID URI).`, `scope ${bad} has no /.default`);
      const known = (s: string) => /^(https:\/\/graph\.microsoft\.com|00000003-0000-0000-c000-000000000000)\/\.default$/i.test(s) || forOwnApi([s], clientId);
      const unknown = scopes.find((s) => !known(s));
      if (unknown) return refuse(400, "invalid_resource", 500011, `The resource principal named ${unknown.replace(/\/\.default$/, "")} was not found in the tenant named ${TENANT_NAME}. This can happen if the application has not been installed by the administrator of the tenant or consented to by any user in the tenant. You might have sent your authentication request to the wrong tenant.`, `there is no API ${unknown} in this sandbox`);
    }

    const before = new Set(refreshMap.keys());
    const usedRefresh = grant === "refresh_token" ? refreshMap.get(f.refresh_token!) : null;
    const res = await through(app, c, text);
    let j: any;
    try {
      j = JSON.parse(await res.clone().text());
    } catch {
      return res;
    }
    if (res.status !== 200) {
      // what the plugin refused that the checks above let through: PKCE
      if (/PKCE/i.test(String(j?.error_description))) return refuse(400, "invalid_grant", 501481, "The Code_Verifier does not match the code_challenge supplied in the authorization request.", "the PKCE code verifier is wrong");
      return refuse(400, j?.error === "invalid_grant" ? "invalid_grant" : "invalid_request", 9002313, `Invalid request. Request is malformed or invalid. ${String(j?.error_description ?? "")}`.trim(), String(j?.error_description ?? "the request was refused"));
    }
    const freshRefresh = [...(store.getData<Map<string, any>>(REFRESH) ?? new Map()).keys()].find((k) => !before.has(k));
    const scopes = splitScopes(j.scope);
    const claims = typeof j.id_token === "string" ? decodeJwt(j.id_token)?.payload : null;
    const user = claims?.oid ? (userByOid(store, String(claims.oid)) ?? null) : null;
    const out: Record<string, unknown> = { token_type: "Bearer" };

    if (grant === "authorization_code") addTo(store, REDEEMED, hashOf(f.code!));
    if (grant === "refresh_token") {
      // Entra does not revoke a refresh token when it is used ("You're expected to discard the old refresh token"); the plugin does.
      const map = store.getData<Map<string, any>>(REFRESH)!;
      if (usedRefresh && !map.has(f.refresh_token!)) map.set(f.refresh_token!, usedRefresh);
    }
    if (grant !== "client_credentials") out.scope = scopes.join(" ");
    out.expires_in = TOKEN_LIFETIME;
    out.ext_expires_in = TOKEN_LIFETIME;

    // The access token: a JWT for the app's own API; for Graph, a token only this fake reads (Microsoft: "Don't attempt
    // to validate or read tokens for any API you don't own ... Tokens for Microsoft services can use a special format
    // that will not validate as a JWT"). It carries the sandbox, so Graph calls find it with no other key.
    const own = forOwnApi(grant === "client_credentials" ? splitScopes(f.scope) : scopes, clientId);
    if (own) out.access_token = apiToken(lk, clientId, scopes.length ? scopes : splitScopes(f.scope), grant === "client_credentials" ? null : user, confidential);
    else {
      const wrapped = lk.token();
      (lk.state.tokens ??= {})[wrapped] = j.access_token;
      out.access_token = wrapped;
    }

    // A refresh token only for `offline_access`, as documented; a public client's stays usable without a secret.
    const wantsRefresh = grant === "refresh_token" || scopes.includes("offline_access");
    if (freshRefresh && wantsRefresh) {
      const wrapped = lk.token(); // (a prefix would stop the adapter from recognising it on the way back in)
      (lk.state.tokens ??= {})[wrapped] = freshRefresh;
      out.refresh_token = wrapped;
      if (!confidential) addTo(store, PUBLIC_RT, hashOf(freshRefresh));
    } else if (freshRefresh) store.getData<Map<string, any>>(REFRESH)!.delete(freshRefresh);

    if (user && scopes.includes("openid")) out.id_token = idToken(lk, user, clientId, scopes, { nonce: grant === "authorization_code" ? pendingCode?.nonce : null });
    if (user && f.client_info === "1") out.client_info = b64url(JSON.stringify({ uid: user.oid, utid: user.tenant_id }));

    const who = user ? user.preferred_username : "the app itself";
    lk.note({
      sentence: grant === "authorization_code" ? `Signed in ${who} with Microsoft (${own ? "token for your own API" : "Graph token"}${out.refresh_token ? ", refresh token" : ""})` : grant === "refresh_token" ? `Refreshed ${who}'s Microsoft token` : `Gave the app a Microsoft token of its own (client credentials) for ${own ? "your own API" : "Microsoft Graph"}`,
      title: grant === "client_credentials" ? "Client credentials" : grant === "refresh_token" ? "Refresh token" : "Sign in",
    });
    return json(out, 200, { "cache-control": "no-store, no-cache", pragma: "no-cache" });
  });

  /* ----- the end-session endpoint: back to the app, if it gave a safe address ----- */
  app.get("/oauth2/v2.0/logout", (c: any) => {
    const lk = currentLk()!;
    const back = c.req.query("post_logout_redirect_uri");
    lk.note({ sentence: "Signed the browser out of the fake Microsoft sign-in", title: "Sign out" });
    if (back && safeRedirect(back)) {
      const u = new URL(back);
      const state = c.req.query("state");
      if (state) u.searchParams.set("state", state);
      return new Response(null, { status: 302, headers: { location: u.toString(), "cache-control": "no-store" } });
    }
    return htmlResponse(consentError("Microsoft", "You signed out of your account", "It’s a good idea to close all browser windows."));
  });
}

const hashOf = (s: string) => crypto.createHash("sha256").update(s).digest("base64url").slice(0, 22);

/** Revoke every refresh token a person holds (Graph's revokeSignInSessions). Returns how many. */
export function revokeSessions(store: Store, user: MsUser): number {
  const map = store.getData<Map<string, any>>(REFRESH) ?? new Map();
  let n = 0;
  for (const [k, v] of [...map.entries()]) {
    if (v.email !== user.email) continue;
    map.delete(k);
    addTo(store, REVOKED_RT, hashOf(k));
    n++;
  }
  return n;
}

export const GRAPH_AUDIENCE = GRAPH_APP_ID;

/** Outer routes (before the plugin): discovery and keys, which are the fake's own. */
export function discoveryRoutes(app: FakeApp, lkOf: (c: any) => Lk<any>) {
  const tenantOr = (lk: Lk<any>, raw: string) => resolveTenant(lk.sandbox.publicKey, raw);
  const doc = (c: any, raw: string) => {
    const lk = lkOf(c);
    const t = tenantOr(lk, raw);
    if (!t) {
      lk.note({ sentence: `Refused Microsoft's sign-in settings for tenant ${raw}: there is no such tenant here`, title: "Discovery", attention: true });
      return aadError(400, "invalid_tenant", 90002, MSG.tenant(raw), c.req.header("client-request-id"));
    }
    lk.note({ sentence: `Sent Microsoft's sign-in settings (OpenID discovery) for ${t.kind === "tenant" ? `the ${TENANT_NAME} tenant` : t.segment}`, title: "Discovery" });
    return json(discoveryDoc(lk, t), 200, { "cache-control": "max-age=86400, private" });
  };
  app.get("/:tenant/v2.0/.well-known/openid-configuration", (c) => doc(c, c.req.param("tenant")));
  app.get("/v2.0/.well-known/openid-configuration", (c) => doc(c, "common"));
  app.get("/.well-known/openid-configuration", (c) => doc(c, "common"));
  const keys = (c: any, raw: string) => {
    const lk = lkOf(c);
    const t = tenantOr(lk, raw);
    if (!t) return aadError(400, "invalid_tenant", 90002, MSG.tenant(raw), c.req.header("client-request-id"));
    lk.note({ sentence: "Sent Microsoft's public signing keys for id tokens", title: "Signing keys" });
    return json(keysDoc(lk, t), 200, { "cache-control": "max-age=86400, private" });
  };
  app.get("/:tenant/discovery/v2.0/keys", (c) => keys(c, c.req.param("tenant")));
  app.get("/discovery/v2.0/keys", (c) => keys(c, "common"));
}
