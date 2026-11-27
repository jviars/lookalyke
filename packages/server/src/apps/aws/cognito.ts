/**
 * Cognito user pools and identity pools on top of emulate's plugin. The plugin answers the user-pool API (SignUp,
 * ConfirmSignUp, InitiateAuth with USER_PASSWORD_AUTH and refresh tokens, RespondToAuthChallenge for
 * NEW_PASSWORD_REQUIRED, ForgotPassword, GetUser, the Admin* calls, ListUsers), RS256 tokens with a JWKS and discovery
 * document, the hosted UI's token and userInfo endpoints, and identity pools' GetId and GetCredentialsForIdentity.
 *
 * Lookalyke adds:
 *   - the sandbox's own ids: its user pool, app client and identity pool are made from its PUBLIC key (Connect shows
 *     them), so a call that carries no signature (InitiateAuth, SignUp, the hosted UI) can say whose it is. When the key
 *     changes, or another sandbox's saved data is loaded, they are renamed to match;
 *   - the hosted UI's sign-in page (`/oauth2/authorize`) is Lookalyke's own card, plainly labelled, instead of the
 *     plugin's picker; any http(s) or app-scheme `redirect_uri` is accepted (Cognito accepts only the app client's
 *     registered callback URLs) and `/logout` sends the browser to its `logout_uri`;
 *   - the calls Cognito lets through without a signature are the ones the AWS SDK sends without one; the Admin* calls
 *     and ListUsers need a SigV4 signature, as on AWS.
 */
import { randomBytes } from "node:crypto";
import { getCognitoStore } from "@emulators/aws";
import type { Store } from "@emulators/core";
import type { Lk } from "../../define-app.js";
import { consentError, consentPage, currentLk, htmlResponse, parseBodyText, safeRedirect, type EmulatorParts } from "../kit.js";
import { appClientId, identityPoolId, userPoolId } from "./util.js";

/** User-pool actions the SDK sends unsigned (their auth scheme is "none" in the Cognito service model). */
export const PUBLIC_IDP = new Set([
  "InitiateAuth",
  "RespondToAuthChallenge",
  "SignUp",
  "ConfirmSignUp",
  "ResendConfirmationCode",
  "ForgotPassword",
  "ConfirmForgotPassword",
  "GetUser",
  "ChangePassword",
  "GlobalSignOut",
  "RevokeToken",
  "UpdateUserAttributes",
  "DeleteUser",
  "GetUserAttributeVerificationCode",
  "VerifyUserAttribute",
]);
export const PUBLIC_IDENTITY = new Set(["GetId", "GetCredentialsForIdentity", "GetOpenIdToken"]);

const DEFAULTS_KEY = "lk.aws.defaults";
interface Defaults {
  pool: string;
  client: string;
  identityPool: string;
}

export const derivedIds = (publicKey: string): Defaults => ({ pool: userPoolId(publicKey), client: appClientId(publicKey), identityPool: identityPoolId(publicKey) });

const providerName = (pool: string) => `cognito-idp.${pool.split("_")[0]}.amazonaws.com/${pool}`;

/** Rename the sandbox's default pool, client and identity pool (and everything that names them) to `to`. */
export function rekey(store: Store, from: Defaults, to: Defaults) {
  const cs = getCognitoStore(store);
  const swapPool = (s: string) => (s === from.pool ? to.pool : s);
  for (const p of cs.pools.all()) if (p.pool_id === from.pool) cs.pools.update(p.id, { pool_id: to.pool });
  for (const c of cs.clients.all()) {
    if (c.pool_id === from.pool || c.client_id === from.client) cs.clients.update(c.id, { pool_id: swapPool(c.pool_id), client_id: c.client_id === from.client ? to.client : c.client_id });
  }
  for (const col of [cs.users, cs.sessions, cs.challenges, cs.codes] as any[]) {
    for (const r of col.all()) {
      const patch: any = {};
      if (r.pool_id === from.pool) patch.pool_id = to.pool;
      if (r.client_id === from.client) patch.client_id = to.client;
      if (Object.keys(patch).length) col.update(r.id, patch);
    }
  }
  for (const ip of cs.identityPools.all()) {
    const providers = (ip.providers ?? []).map((p: any) => ({ user_pool_id: swapPool(p.user_pool_id), client_id: p.client_id === from.client ? to.client : p.client_id }));
    cs.identityPools.update(ip.id, { pool_id: ip.pool_id === from.identityPool ? to.identityPool : ip.pool_id, providers });
  }
  for (const i of cs.identities.all()) {
    const patch: any = {};
    if (i.pool_id === from.identityPool) patch.pool_id = to.identityPool;
    if (typeof i.principal === "string" && i.principal.startsWith(`${providerName(from.pool)}:`)) patch.principal = `${providerName(to.pool)}:${i.principal.slice(providerName(from.pool).length + 1)}`;
    if (Object.keys(patch).length) cs.identities.update(i.id, patch);
  }
  const key = store.getData(`aws.cognito.signing.${from.pool}`);
  if (key && from.pool !== to.pool) {
    store.setData(`aws.cognito.signing.${to.pool}`, key);
    store.setData(`aws.cognito.signing.${from.pool}`, undefined);
  }
  store.setData(DEFAULTS_KEY, to);
}

/** The plugin's own default pool, client and identity pool, as its seed makes them. */
export const PLUGIN_DEFAULTS: Defaults = { pool: "us-east-1_emulate", client: "emulateclient", identityPool: "us-east-1:00000000-0000-4000-8000-000000000001" };

export function ensureIds(store: Store, lk: Lk<any>) {
  const want = derivedIds(lk.sandbox.publicKey);
  const have = store.getData<Defaults>(DEFAULTS_KEY) ?? PLUGIN_DEFAULTS;
  if (have.pool !== want.pool || have.client !== want.client || have.identityPool !== want.identityPool) rekey(store, have, want);
}

export function extendCognito({ app, store }: EmulatorParts) {
  const cs = () => getCognitoStore(store);
  // Before anything else: the ids match the sandbox's key.
  app.use("*", async (_c: any, next: () => Promise<void>) => {
    const lk = currentLk();
    if (lk) ensureIds(store, lk);
    await next();
  });

  /** The plugin's checks for an authorize request, but with any safe redirect address. */
  const check = (poolId: string, p: URLSearchParams): { error: [string, string] } | { client: any; scopes: string[]; redirect: string } => {
    const pool = cs().pools.findOneBy("pool_id", poolId);
    if (!pool) return { error: ["Unknown user pool", "That user pool is not in this sandbox. Copy the issuer from Connect."] };
    const client = cs().clients.findOneBy("client_id", p.get("client_id") ?? "");
    if (!client || client.pool_id !== poolId) return { error: ["Unknown app client", "That client_id does not belong to this user pool. Copy it from Connect."] };
    const redirect = p.get("redirect_uri") ?? "";
    if (!redirect || !safeRedirect(redirect)) return { error: ["No place to send you back to", "The sign-in link needs a redirect_uri that is a web address or your app's own scheme."] };
    if (p.get("response_type") !== "code") return { error: ["Only the code flow", "response_type must be code: the implicit flow (response_type=token) is not simulated."] };
    const scopes = [...new Set((p.get("scope") ?? "openid").split(/[\s+]+/).filter(Boolean))];
    const bad = scopes.find((s) => !client.scopes.includes(s));
    if (bad) return { error: ["Scope not allowed", `The app client does not allow the scope ${bad}. It allows: ${client.scopes.join(" ")}.`] };
    const challenge = p.get("code_challenge");
    if ((challenge && (!/^[A-Za-z0-9_-]{43}$/.test(challenge) || p.get("code_challenge_method") !== "S256")) || (!challenge && p.get("code_challenge_method"))) return { error: ["PKCE needs S256", "code_challenge must be a base64url SHA-256 (43 characters) with code_challenge_method=S256."] };
    return { client, scopes, redirect };
  };

  app.get("/cognito-idp/:poolId/oauth2/authorize", (c: any) => {
    const lk = currentLk()!;
    const poolId = c.req.param("poolId");
    const p = new URL(c.req.url).searchParams;
    const r = check(poolId, p);
    if ("error" in r) return htmlResponse(consentError("Cognito", r.error[0], r.error[1]), 400);
    const users = cs()
      .users.findBy("pool_id", poolId)
      .filter((u) => u.enabled && u.status === "CONFIRMED");
    const fields: Record<string, string> = {};
    for (const k of ["client_id", "redirect_uri", "response_type", "scope", "state", "nonce", "code_challenge", "code_challenge_method"]) if (p.has(k)) fields[k] = p.get(k)!;
    return htmlResponse(
      consentPage({
        service: "Cognito",
        clientName: r.client.client_name,
        action: `${lk.appUrl}/cognito-idp/${poolId}/oauth2/authorize`,
        userField: "username",
        fields,
        users: users.map((u) => ({ value: u.username, name: u.attributes.name || u.username, detail: [u.username, u.attributes.email].filter((x, i, a) => x && a.indexOf(x) === i).join(" · ") })),
        scopes: r.scopes,
        note: "The accounts are this sandbox's confirmed Cognito users; sign one up (SignUp, then ConfirmSignUp with code 123456) to see it here.",
      }),
    );
  });

  app.post("/cognito-idp/:poolId/oauth2/authorize", async (c: any) => {
    const poolId = c.req.param("poolId");
    const f = parseBodyText(await c.req.raw.clone().text());
    const p = new URLSearchParams(Object.entries(f).map(([k, v]) => [k, String(v)]));
    const r = check(poolId, p);
    if ("error" in r) return htmlResponse(consentError("Cognito", r.error[0], r.error[1]), 400);
    const user = cs().users.findBy("pool_id", poolId).find((u) => u.username === p.get("username"));
    if (!user || !user.enabled || user.status !== "CONFIRMED") return htmlResponse(consentError("Cognito", "Unknown account", "That account is not a confirmed user of this pool."), 400);
    const code = cs().codes.insert({
      token: randomBytes(32).toString("base64url"),
      pool_id: poolId,
      client_id: r.client.client_id,
      username: user.username,
      redirect_uri: r.redirect,
      scope: r.scopes.join(" "),
      nonce: p.get("nonce") ?? undefined,
      code_challenge: p.get("code_challenge") ?? undefined,
      expires_at: Date.now() + 5 * 60_000,
    } as any);
    const to = new URL(r.redirect);
    to.searchParams.set("code", code.token);
    if (p.has("state")) to.searchParams.set("state", p.get("state")!);
    return new Response(null, { status: 302, headers: { location: to.toString() } });
  });

  // The hosted UI's sign-out: back to the app's logout_uri.
  app.get("/cognito-idp/:poolId/logout", (c: any) => {
    const p = new URL(c.req.url).searchParams;
    const client = cs().clients.findOneBy("client_id", p.get("client_id") ?? "");
    if (!client || client.pool_id !== c.req.param("poolId")) return htmlResponse(consentError("Cognito", "Unknown app client", "That client_id does not belong to this user pool."), 400);
    const to = p.get("logout_uri") ?? p.get("redirect_uri") ?? "";
    if (!to || !safeRedirect(to)) return htmlResponse(consentError("Cognito", "Signed out", "You are signed out. (No logout_uri was given to send you back to.)"), 200);
    return new Response(null, { status: 302, headers: { location: to } });
  });
}

/** Whose sandbox an unsigned Cognito call is for: from the app client, pool or token it names (all made from a PUBLIC key). */
export function cognitoSandbox(path: string, form: Record<string, any>, sandboxes: Array<{ id: string; publicKey: string }>, claims: (t: unknown) => Record<string, any> | null): string | null {
  const by = (pred: (ids: Defaults) => boolean) => sandboxes.find((s) => pred(derivedIds(s.publicKey)))?.id ?? null;
  const hosted = /^\/cognito-idp\/([^/]+)\//.exec(path);
  if (hosted) return by((d) => d.pool === hosted[1]);
  if (path === "/cognito-idp" || path === "/cognito-idp/") {
    if (typeof form.ClientId === "string") return by((d) => d.client === form.ClientId);
    const c = claims(form.AccessToken);
    if (c) return by((d) => d.client === c.client_id || String(c.iss ?? "").endsWith(`/${d.pool}`));
    return null;
  }
  if (path === "/cognito-identity" || path === "/cognito-identity/") {
    if (typeof form.IdentityPoolId === "string") return by((d) => d.identityPool === form.IdentityPoolId);
    const logins = form.Logins && typeof form.Logins === "object" ? Object.values(form.Logins) : [];
    for (const t of logins) {
      const c = claims(t);
      if (c) {
        const id = by((d) => d.client === c.aud || String(c.iss ?? "").endsWith(`/${d.pool}`));
        if (id) return id;
      }
    }
    return null;
  }
  return null;
}
