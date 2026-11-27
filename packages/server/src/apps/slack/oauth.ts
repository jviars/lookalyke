/**
 * Installing the app (OAuth v2) and "Sign in with Slack" (OpenID Connect) against the sandbox's workspace.
 *
 *   GET  /oauth/v2/authorize              our own card (labelled as Lookalyke's fake): pick who installs the app
 *   POST /oauth/v2/authorize/callback     the card's form: makes the plugin's code, back to redirect_uri?code&state
 *   POST /api/oauth.v2.access             the plugin's exchange, behind the client check (around in index.ts): bot
 *                                         token, `authed_user` (with a user token when `user_scope` was asked),
 *                                         `team`, `scope`, `app_id`; `incoming_webhook` when `incoming-webhook` was asked
 *   GET  /openid/connect/authorize        the same card for Sign in with Slack (scope must have `openid`)
 *   POST /openid/connect/authorize/callback
 *   POST /api/openid.connect.token        code -> { ok, access_token (xoxp-), token_type: "Bearer", id_token }
 *   GET|POST /api/openid.connect.userInfo
 *   GET  /openid/connect/keys             the sandbox's id-token key (RS256) as a JWKS
 *   GET  /.well-known/openid-configuration
 *
 * The plugin has no Sign in with Slack; that part is written here, on the plugin's own users and token records, so an
 * OIDC access token is a real user token for the Web API too. The plugin's own sign-in page is never shown.
 *
 * Client id: Slack-shaped `<digits>.<digits>` from the sandbox's PUBLIC key (ids.ts); client secret: the sandbox's
 * secret key, by HTTP Basic (Slack's recommendation) or the form. Any http(s) or app-scheme redirect_uri is accepted
 * (a sandbox has no Redirect URLs registered), and it has to be sent; the exchange must repeat it when it was.
 * PKCE: a `code_challenge` (S256 or plain) on the link makes `code_verifier` required at the exchange, which then needs
 * no client secret.
 */
import crypto from "node:crypto";
import type { Store } from "@emulators/core";
import { getSlackStore } from "@emulators/slack";
import type { AppDefinition, Lk } from "../../define-app.js";
import { deriveHex } from "../../ids.js";
import { consentError, consentPage, currentLk, foldBasicClient, htmlResponse, parseBodyText, safeRedirect, same, withBody, type EmulatorParts } from "../kit.js";
import { CLIENT_SECRET_STANDIN, slackClientId, slackWebhookToken, slackWebhookUrl, TEAM_DOMAIN, TEAM_ID, TEAM_NAME } from "./ids.js";

export const ISSUER = "https://slack.com";
const CODE_TTL_MS = 10 * 60 * 1000;
const b64url = (b: Buffer | string) => Buffer.from(b).toString("base64url");
const slackJson = (body: Record<string, unknown>, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" } });
const fail = (error: string, extra: Record<string, unknown> = {}) => slackJson({ ok: false, error, ...extra });

/* ------------------------------------------------------------------ */
/* Which sandbox does a keyless request belong to?                     */
/* ------------------------------------------------------------------ */

const LKT = /lkt_([a-z0-9][a-z0-9-]*)_[0-9A-Za-z]{8,}/;

/**
 * Paths a request reaches with no key in a header: browser pages and exchanges (found from the client id), an incoming
 * webhook (found from its URL), a response_url or upload URL (they carry the sandbox), and a Web API call that sends its
 * token as the `token` form field, which Slack accepts as well as the Authorization header.
 */
export const slackOpen: NonNullable<AppDefinition<any>["open"]> = {
  match(method, path) {
    if (method === "GET" && (path === "/oauth/v2/authorize" || path === "/openid/connect/authorize" || path === "/openid/connect/keys" || path === "/.well-known/openid-configuration")) return true;
    if (method === "POST" && (path === "/oauth/v2/authorize/callback" || path === "/openid/connect/authorize/callback")) return true;
    if (method === "POST" && (/^\/services\/[^/]+\/[^/]+\/[^/]+$/.test(path) || /^\/actions\/[^/]+\/[^/]+$/.test(path) || /^\/upload\/v1\/[^/]+\/[^/]+$/.test(path))) return true;
    return (method === "POST" || method === "GET") && path.startsWith("/api/");
  },
  sandboxId({ path, query, form, sandboxes }) {
    const seg = path.split("/");
    if (path.startsWith("/services/")) {
      const token = seg[4] ?? "";
      return sandboxes.find((s) => same(slackWebhookToken(s.secretKey), token))?.id ?? null;
    }
    if (path.startsWith("/actions/") || path.startsWith("/upload/v1/")) {
      const id = path.startsWith("/actions/") ? seg[2] : seg[3];
      return sandboxes.find((s) => s.id === id)?.id ?? null;
    }
    const byClient = (cid: unknown) => (typeof cid === "string" && cid ? (sandboxes.find((s) => slackClientId(s.publicKey) === cid)?.id ?? null) : null);
    const fromClient = byClient(query.get("client_id")) ?? byClient(form.client_id);
    if (fromClient) return fromClient;
    if (path === "/openid/connect/keys" || path === "/.well-known/openid-configuration") return (sandboxes.find((s) => s.id === "main") ?? sandboxes[0])?.id ?? null;
    // A Web API call with `token=` in the body.
    const token = typeof form.token === "string" ? form.token : "";
    if (token) {
      const hit = sandboxes.find((s) => same(s.secretKey, token));
      if (hit) return hit.id;
      const m = LKT.exec(token);
      if (m && sandboxes.some((s) => s.id === m[1])) return m[1]!;
    }
    return null;
  },
};

/* ------------------------------------------------------------------ */
/* The card                                                            */
/* ------------------------------------------------------------------ */

const splitScopes = (s: string | undefined) => (s ?? "").split(/[\s,]+/).filter(Boolean);

function people(store: Store) {
  return getSlackStore(store)
    .users.all()
    .filter((u) => !u.is_bot && !u.deleted && u.team_id === TEAM_ID);
}

function card(lk: Lk<any>, store: Store, o: { action: string; fields: Record<string, string>; scopes: string[]; title: string }) {
  return htmlResponse(
    consentPage({
      service: "Slack",
      clientName: o.title,
      action: `${lk.appUrl}${o.action}`,
      userField: "user_id",
      fields: o.fields,
      users: people(store).map((u) => ({ value: u.user_id, name: u.real_name || u.name, detail: `@${u.name} · ${u.email}`, tag: u.is_admin ? "admin" : undefined })),
      scopes: o.scopes,
      note: `The people are this sandbox's fake Slack workspace, ${TEAM_NAME}.`,
    }),
  );
}

const pageError = (title: string, message: string, status = 400) => htmlResponse(consentError("Slack", title, message), status);

function redirectTo(uri: string, params: Record<string, string | undefined>): Response {
  const u = new URL(uri);
  for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== "") u.searchParams.set(k, v);
  return new Response(null, { status: 302, headers: { location: u.toString(), "cache-control": "no-store" } });
}

/** What the link must carry, for both flows. */
function checkLink(lk: Lk<any>, q: Record<string, string>): Response | null {
  if (q.client_id !== slackClientId(lk.sandbox.publicKey)) return pageError("Unknown client", "That client_id does not belong to this sandbox. Copy it from Connect.");
  if (!q.redirect_uri || !safeRedirect(q.redirect_uri)) return pageError("No place to send you back to", "The link needs a redirect_uri that is a web address. (Slack falls back to the Redirect URL registered for the app; this sandbox has none registered.)");
  if (q.code_challenge && q.code_challenge_method && !["S256", "plain"].includes(q.code_challenge_method)) return pageError("Unsupported code challenge", `code_challenge_method must be S256 or plain, not ${q.code_challenge_method}.`);
  return null;
}

function checkVerifier(challenge: { challenge: string; method: string }, verifier: unknown): boolean {
  if (typeof verifier !== "string" || !verifier) return false;
  const want = challenge.method === "plain" ? verifier : crypto.createHash("sha256").update(verifier).digest("base64url");
  return same(want, challenge.challenge);
}

/* ------------------------------------------------------------------ */
/* State kept beside the plugin's (in the app's own records)           */
/* ------------------------------------------------------------------ */

interface OidcCode {
  userId: string;
  scope: string[];
  nonce: string;
  redirectUri: string;
  challenge?: { challenge: string; method: string };
  at: number;
}
interface SlackOAuthState {
  pkce?: Record<string, { challenge: string; method: string; at: number }>;
  oidc?: { codes: Record<string, OidcCode>; key?: { kid: string; privateJwk: Record<string, unknown>; publicJwk: Record<string, unknown> } };
}
const st = (lk: Lk<any>) => lk.state as SlackOAuthState;

function signingKey(lk: Lk<any>) {
  const s = st(lk);
  s.oidc ??= { codes: {} };
  if (!s.oidc.key) {
    const { privateKey, publicKey } = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
    s.oidc.key = { kid: deriveHex(crypto.randomBytes(16).toString("hex"), 32), privateJwk: privateKey.export({ format: "jwk" }) as Record<string, unknown>, publicJwk: publicKey.export({ format: "jwk" }) as Record<string, unknown> };
  }
  return s.oidc.key;
}

function signJwt(lk: Lk<any>, claims: Record<string, unknown>): string {
  const key = signingKey(lk);
  const head = b64url(JSON.stringify({ alg: "RS256", kid: key.kid, typ: "JWT" }));
  const body = b64url(JSON.stringify(claims));
  const sig = crypto.sign("RSA-SHA256", Buffer.from(`${head}.${body}`), crypto.createPrivateKey({ key: key.privateJwk as any, format: "jwk" }));
  return `${head}.${body}.${b64url(sig)}`;
}

/** The claims Slack puts in an id token and answers from userInfo (docs.slack.dev, Sign in with Slack). */
function claimsFor(lk: Lk<any>, u: any, scope: string[]) {
  const out: Record<string, unknown> = { sub: u.user_id, "https://slack.com/user_id": u.user_id, "https://slack.com/team_id": TEAM_ID };
  if (scope.includes("email")) Object.assign(out, { email: u.email, email_verified: true, date_email_verified: Math.floor(Date.parse(u.created_at ?? new Date(lk.now()).toISOString()) / 1000) });
  if (scope.includes("profile")) {
    const p = u.profile ?? {};
    Object.assign(out, {
      name: u.real_name || u.name,
      picture: p.image_512 || p.image_192 || "",
      given_name: p.first_name ?? "",
      family_name: p.last_name ?? "",
      locale: "en-US",
      "https://slack.com/team_name": TEAM_NAME,
      "https://slack.com/team_domain": TEAM_DOMAIN,
      "https://slack.com/user_image_24": p.image_24 ?? "",
      "https://slack.com/user_image_48": p.image_48 ?? "",
      "https://slack.com/user_image_192": p.image_192 ?? "",
      "https://slack.com/team_image_default": true,
    });
  }
  return out;
}

/* ------------------------------------------------------------------ */
/* Routes inside the emulator                                          */
/* ------------------------------------------------------------------ */

export function extendOAuth(parts: EmulatorParts) {
  const { app, store } = parts;
  const ss = () => getSlackStore(store);
  const query = (c: any) => Object.fromEntries(new URL(c.req.url).searchParams) as Record<string, string>;
  const form = async (c: any) => parseBodyText(await c.req.raw.clone().text()) as Record<string, string>;

  /* ----- installing the app ----- */

  app.get("/oauth/v2/authorize", (c: any) => {
    const lk = currentLk()!;
    const q = query(c);
    const bad = checkLink(lk, q);
    if (bad) return bad;
    const scopes = [...splitScopes(q.scope), ...splitScopes(q.user_scope).map((s) => `${s} (as you)`)];
    if (!scopes.length) return pageError("Nothing to ask for", "The link needs a scope (bot scopes) or user_scope, as Slack's does.");
    return card(lk, store, {
      action: "/oauth/v2/authorize/callback",
      title: `Install ${ss().oauthApps.all()[0]?.name ?? "the app"} in ${TEAM_NAME}`,
      scopes,
      fields: { client_id: q.client_id!, scope: q.scope ?? "", user_scope: q.user_scope ?? "", redirect_uri: q.redirect_uri!, state: q.state ?? "", code_challenge: q.code_challenge ?? "", code_challenge_method: q.code_challenge_method ?? "" },
    });
  });

  // Registered before the plugin's own callback, so the plugin's page and client table are never used.
  app.post("/oauth/v2/authorize/callback", async (c: any) => {
    const lk = currentLk()!;
    const f = await form(c);
    const bad = checkLink(lk, f);
    if (bad) return bad;
    const user = ss().users.findOneBy("user_id", f.user_id ?? "");
    if (!user || user.is_bot || user.deleted) return pageError("Unknown person", "That person is not in this sandbox's workspace.");
    const code = `${Math.floor(lk.now() / 1000)}.${crypto.randomBytes(20).toString("hex")}`;
    // The plugin's own table of pending codes, so its oauth.v2.access makes the tokens.
    let pending = store.getData<Map<string, unknown>>("slack.oauth.pendingCodes");
    if (!pending) store.setData("slack.oauth.pendingCodes", (pending = new Map()));
    pending.set(code, { userId: user.user_id, scope: f.scope ?? "", userScope: f.user_scope ?? "", redirectUri: f.redirect_uri, clientId: f.client_id, created_at: Date.now() });
    if (f.code_challenge) {
      const s = st(lk);
      s.pkce ??= {};
      for (const [k, v] of Object.entries(s.pkce)) if (v.at < lk.now() - CODE_TTL_MS) delete s.pkce[k];
      s.pkce[code] = { challenge: f.code_challenge, method: f.code_challenge_method || "plain", at: lk.now() };
    }
    lk.note({ sentence: `${user.real_name} approved installing the app in ${TEAM_NAME}`, title: "Install approved" });
    return redirectTo(f.redirect_uri!, { code, state: f.state });
  });

  /* ----- Sign in with Slack ----- */

  app.get("/openid/connect/authorize", (c: any) => {
    const lk = currentLk()!;
    const q = query(c);
    const bad = checkLink(lk, q);
    if (bad) return bad;
    if (q.response_type !== "code") return pageError("Unsupported response_type", "Sign in with Slack uses the authorization code flow: response_type=code.");
    const scope = splitScopes(q.scope);
    if (!scope.includes("openid")) return pageError("Missing the openid scope", "Sign in with Slack needs scope=openid (and optionally email and profile).");
    return card(lk, store, {
      action: "/openid/connect/authorize/callback",
      title: "Sign in with Slack",
      scopes: scope,
      fields: { client_id: q.client_id!, scope: q.scope ?? "", redirect_uri: q.redirect_uri!, state: q.state ?? "", nonce: q.nonce ?? "", code_challenge: q.code_challenge ?? "", code_challenge_method: q.code_challenge_method ?? "" },
    });
  });

  app.post("/openid/connect/authorize/callback", async (c: any) => {
    const lk = currentLk()!;
    const f = await form(c);
    const bad = checkLink(lk, f);
    if (bad) return bad;
    const user = ss().users.findOneBy("user_id", f.user_id ?? "");
    if (!user || user.is_bot || user.deleted) return pageError("Unknown person", "That person is not in this sandbox's workspace.");
    const s = st(lk);
    s.oidc ??= { codes: {} };
    for (const [k, v] of Object.entries(s.oidc.codes)) if (v.at < lk.now() - CODE_TTL_MS) delete s.oidc.codes[k];
    const code = `${Math.floor(lk.now() / 1000)}.${crypto.randomBytes(20).toString("hex")}`;
    s.oidc.codes[code] = { userId: user.user_id, scope: splitScopes(f.scope), nonce: f.nonce ?? "", redirectUri: f.redirect_uri!, at: lk.now(), ...(f.code_challenge ? { challenge: { challenge: f.code_challenge, method: f.code_challenge_method || "plain" } } : {}) };
    lk.note({ sentence: `${user.real_name} chose to sign in with Slack`, title: "Sign in with Slack" });
    return redirectTo(f.redirect_uri!, { code, state: f.state });
  });

  app.post("/api/openid.connect.token", async (c: any) => {
    const lk = currentLk()!;
    const f = await form(c);
    const grant = f.grant_type || "authorization_code";
    if (grant === "refresh_token") return fail("invalid_refresh_token");
    if (grant !== "authorization_code") return fail("unsupported_grant_type");
    if (f.client_id !== slackClientId(lk.sandbox.publicKey)) return fail("invalid_client_id");
    const s = st(lk);
    const rec = s.oidc?.codes[f.code ?? ""];
    if (!rec || rec.at < lk.now() - CODE_TTL_MS) return fail("invalid_code");
    if (rec.challenge) {
      if (!checkVerifier(rec.challenge, f.code_verifier)) return fail("invalid_code_verifier");
      if (f.client_secret && !same(f.client_secret, lk.sandbox.secretKey)) return fail("bad_client_secret");
    } else if (typeof f.client_secret !== "string" || !same(f.client_secret, lk.sandbox.secretKey)) return fail("bad_client_secret");
    if (f.redirect_uri !== rec.redirectUri) return fail("bad_redirect_uri");
    delete s.oidc!.codes[f.code!];
    const user = ss().users.findOneBy("user_id", rec.userId);
    if (!user) return fail("invalid_code");
    const token = lk.token("xoxp-");
    ss().tokens.insert({ token, token_type: "user", team_id: TEAM_ID, user_id: user.user_id, scopes: rec.scope, client_id: f.client_id, authed_user_id: user.user_id });
    const now = Math.floor(lk.now() / 1000);
    const atHash = b64url(crypto.createHash("sha256").update(token).digest().subarray(0, 16));
    const idToken = signJwt(lk, { iss: ISSUER, sub: user.user_id, aud: f.client_id, exp: now + 300, iat: now, auth_time: now, ...(rec.nonce ? { nonce: rec.nonce } : {}), at_hash: atHash, ...claimsFor(lk, user, rec.scope) });
    lk.note({ sentence: `Signed ${user.real_name} in with Slack (id token for ${rec.scope.join(", ")})`, title: "Sign in with Slack" });
    return slackJson({ ok: true, access_token: token, token_type: "Bearer", id_token: idToken });
  });

  const userInfo = (c: any) => {
    const lk = currentLk()!;
    // Read from the header: these routes answer before the plugin's own token middleware runs.
    const token = (c.req.header("authorization") ?? "").replace(/^Bearer\s+/i, "").trim() || undefined;
    const rec = token ? ss().tokens.findOneBy("token", token) : undefined;
    if (!token) return fail("not_authed");
    if (!rec) return fail("invalid_auth");
    if (rec.token_type !== "user") return fail("not_allowed_token_type");
    if (!rec.scopes.includes("openid")) return fail("missing_scope", { needed: "openid", provided: rec.scopes.join(",") });
    const user = ss().users.findOneBy("user_id", rec.user_id);
    if (!user) return fail("invalid_auth");
    lk.note({ sentence: `Read who is signed in with Slack: ${user.real_name}`, title: "Sign in with Slack" });
    return slackJson({ ok: true, ...claimsFor(lk, user, rec.scopes) });
  };
  app.get("/api/openid.connect.userInfo", userInfo);
  app.post("/api/openid.connect.userInfo", userInfo);

  app.get("/openid/connect/keys", () => {
    const lk = currentLk()!;
    const key = signingKey(lk);
    const { n, e } = key.publicJwk as { n: string; e: string };
    lk.note({ sentence: "Sent the keys Slack signs id tokens with", title: "Sign-in keys" });
    return slackJson({ keys: [{ e, n, kty: "RSA", kid: key.kid, alg: "RS256", use: "sig" }] });
  });

  app.get("/.well-known/openid-configuration", () => {
    const lk = currentLk()!;
    lk.note({ sentence: "Sent Sign in with Slack's settings (the OpenID discovery document)", title: "Discovery" });
    return slackJson({
      issuer: ISSUER,
      authorization_endpoint: `${lk.appUrl}/openid/connect/authorize`,
      token_endpoint: `${lk.appUrl}/api/openid.connect.token`,
      userinfo_endpoint: `${lk.appUrl}/api/openid.connect.userInfo`,
      jwks_uri: `${lk.appUrl}/openid/connect/keys`,
      scopes_supported: ["openid", "profile", "email"],
      response_types_supported: ["code"],
      response_modes_supported: ["form_post"],
      grant_types_supported: ["authorization_code"],
      subject_types_supported: ["public"],
      id_token_signing_alg_values_supported: ["RS256"],
      claims_supported: ["sub", "auth_time", "iss"],
      claims_parameter_supported: false,
      request_parameter_supported: false,
      request_uri_parameter_supported: true,
      token_endpoint_auth_methods_supported: ["client_secret_post", "client_secret_basic"],
    });
  });
}

/* ------------------------------------------------------------------ */
/* The exchange, before the plugin sees it                             */
/* ------------------------------------------------------------------ */

/**
 * oauth.v2.access's errors are Slack's (docs.slack.dev/reference/methods/oauth.v2.access): invalid_client_id,
 * bad_client_secret, invalid_code, invalid_code_verifier, invalid_grant_type, invalid_refresh_token (this fake does no
 * token rotation, so it has none to refresh). The plugin checks the client secret against its own record, which holds a
 * stand-in, so once the real one is checked here the stand-in is put in its place.
 */
export async function aroundAccess(req: Request, lk: Lk<any>, run: (req: Request) => Promise<Response>): Promise<Response> {
  const folded = await foldBasicClient(req);
  const text = await folded.text();
  const f = parseBodyText(text) as Record<string, string>;
  const grant = f.grant_type || "authorization_code";
  if (grant === "refresh_token") return fail("invalid_refresh_token");
  if (grant !== "authorization_code") return fail("invalid_grant_type");
  if (!f.code) return fail("invalid_code");
  if (f.client_id !== slackClientId(lk.sandbox.publicKey)) return fail("invalid_client_id");
  const pkce = st(lk).pkce?.[f.code];
  if (pkce) {
    delete st(lk).pkce![f.code];
    if (!checkVerifier(pkce, f.code_verifier)) return fail("invalid_code_verifier");
    if (f.client_secret && !same(f.client_secret, lk.sandbox.secretKey)) return fail("bad_client_secret");
  } else if (typeof f.client_secret !== "string" || !same(f.client_secret, lk.sandbox.secretKey)) return fail("bad_client_secret");
  const p = new URLSearchParams();
  for (const [k, v] of Object.entries(f)) if (typeof v === "string" && k !== "client_secret" && k !== "code_verifier") p.set(k, v);
  p.set("client_secret", CLIENT_SECRET_STANDIN);
  const res = await run(withBody(folded, p.toString(), { "content-type": "application/x-www-form-urlencoded" }, ["authorization"]));
  let j: any;
  try {
    j = JSON.parse(await res.clone().text());
  } catch {
    return res;
  }
  if (!j?.ok) return res;
  // The tokens carry the sandbox (`xoxb-lkt_<sandbox>_...`), so Lookalyke knows whose they are; the plugin keeps its own.
  const issued: Record<string, string> = (lk.state.issued ??= {});
  const wrap = (original: unknown, prefix: string) => {
    if (typeof original !== "string") return original;
    const t = lk.token(prefix);
    issued[t] = original;
    return t;
  };
  j.access_token = wrap(j.access_token, "xoxb-");
  if (j.authed_user?.access_token) j.authed_user.access_token = wrap(j.authed_user.access_token, "xoxp-");
  // An install that asked for `incoming-webhook` gets one (Slack's answer has `incoming_webhook`): the sandbox's own.
  if (splitScopes(j.scope).includes("incoming-webhook")) {
    const cols = lk.state?.emulate?.snapshot?.collections ?? {};
    const hook = cols["slack.incoming_webhooks"]?.items?.[0];
    const ch = (cols["slack.channels"]?.items ?? []).find((x: any) => x.name === (hook?.default_channel ?? "general"));
    j.incoming_webhook = { channel: `#${ch?.name ?? "general"}`, channel_id: ch?.channel_id ?? "", configuration_url: `https://${TEAM_DOMAIN}.slack.com/services/${hook?.bot_id ?? ""}`, url: slackWebhookUrl(lk.appUrl, lk.sandbox.secretKey) };
  }
  return slackJson(j);
}

/** The plugin's own token behind one this app handed out, if it is one. */
export const originalToken = (lk: Lk<any>, token: string): string => (LKT.test(token) ? ((lk.state.issued as Record<string, string> | undefined)?.[token] ?? token) : token);
