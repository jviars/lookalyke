/**
 * OAuth2 (topics/oauth2): "Sign in with Discord" and adding the bot to a server.
 *
 *   GET  /oauth2/authorize            our own card (labelled as Lookalyke's fake): pick who signs in, and for `bot` which
 *                                     server the bot joins. Also answers at /api/oauth2/authorize.
 *   POST /oauth2/authorize            the card's form: adds the bot (scope `bot`), then back to redirect_uri with
 *                                     `code`, `state` and `iss` (and `guild_id`, `permissions` for a bot install)
 *   POST /api/v10/oauth2/token        authorization_code (with PKCE), refresh_token, client_credentials; the client
 *                                     by HTTP Basic, the form, or none with an S256 code_verifier. Form bodies only.
 *   POST /api/v10/oauth2/token/revoke
 *   GET  /api/v10/oauth2/@me          the current authorization, with a Bearer token
 *
 * Client id: the application id (made from the sandbox's PUBLIC key). Client secret: the sandbox's secret key. Any
 * http(s) or app-scheme redirect_uri is taken (a sandbox has no registered redirects); the exchange must repeat it.
 * Tokens are kept only as hashes.
 */
import crypto from "node:crypto";
import type { Context } from "hono";
import { json, lkOf, type FakeApp } from "../../define-app.js";
import { randomBase62 } from "../../ids.js";
import { consentError, consentPage, htmlResponse, safeRedirect, same } from "../kit.js";
import { hashToken, identify } from "./auth.js";
import { BOT, discordApplicationId, discordPublicKey } from "./ids.js";
import { P } from "./perms.js";
import { appId, APP_NAME, findGuild, findMember, findUser, guildObj, guildPerms, iso, newId, OWNER_ID, personName, userObj, type DCode, type DiscordState, type DLk } from "./state.js";
import { V } from "./routes.js";

export const ISSUER = "https://discord.com";
const CODE_TTL_MS = 10 * 60_000;
const TOKEN_TTL_S = 604_800;

/** The scopes this fake grants. Others Discord lists (rpc, voice, ...) need Discord's approval and aren't simulated. */
export const SCOPES = ["identify", "email", "guilds", "guilds.members.read", "connections", "applications.commands", "applications.commands.update", "bot", "openid"];
/** What a client-credentials token may carry (topics/oauth2, "Client Credentials Grant"). */
const CC_SCOPES = ["identify", "email", "guilds", "connections", "applications.commands.update", "applications.commands.permissions.update"];

const L = (c: Context) => lkOf<DiscordState>(c as any) as DLk;
const oauthJson = (body: Record<string, unknown>, status = 200) => json(body, status, { "cache-control": "no-store", pragma: "no-cache" });
export const oauthError = (error: string, description?: string, status = 400) => oauthJson({ error, ...(description ? { error_description: description } : {}) }, status);
const page = (title: string, message: string, status = 400) => htmlResponse(consentError("Discord", title, message), status);
const split = (s: unknown) => String(s ?? "").split(/[\s+]+/).filter(Boolean);
const b64url = (b: Buffer) => b.toString("base64url");

/** The sandbox an OAuth browser page or token exchange belongs to, from its client_id. */
export const sandboxByClient = (raw: unknown, sandboxes: Array<{ id: string; publicKey: string }>) => (typeof raw === "string" && raw ? (sandboxes.find((s) => discordApplicationId(s.publicKey) === raw)?.id ?? null) : null);

/* ------------------------------------------------------------------ */
/* The card                                                            */
/* ------------------------------------------------------------------ */

interface AuthReq {
  scopes: string[];
  redirect: string;
  responseType: string;
  state: string;
  challenge: string;
  method: string;
  permissions: string;
  guildId: string;
}

function checkLink(lk: DLk, q: Record<string, string>): { req: AuthReq } | { res: Response } {
  if (q.client_id !== appId(lk)) return { res: page("Unknown application", "That client_id isn't this sandbox's application. Copy the Application ID from Connect.") };
  const scopes = split(q.scope);
  if (!scopes.length) return { res: page("No scope", "The link needs a scope, for example scope=identify or scope=bot.") };
  const bad = scopes.find((s) => !SCOPES.includes(s));
  if (bad) return { res: page("Invalid scope", `Lookalyke's Discord doesn't grant the scope “${bad}”. It grants ${SCOPES.join(", ")}.`) };
  // Only `bot` and `applications.commands` need no redirect (the bot authorization flow, topics/oauth2 "Bot Users").
  const botOnly = scopes.every((s) => s === "bot" || s === "applications.commands");
  const redirect = q.redirect_uri ?? "";
  if (redirect && !safeRedirect(redirect)) return { res: page("Invalid redirect_uri", "redirect_uri has to be a web address (or your app's own scheme).") };
  if (!botOnly && !redirect) return { res: page("Missing redirect_uri", "Send the address to come back to as redirect_uri. Any http(s) address works here; Discord would want it registered on the app.") };
  const responseType = q.response_type ?? (redirect ? "" : "code");
  if (redirect && responseType !== "code" && responseType !== "token") return { res: page("Invalid response_type", "response_type has to be code (or token, the implicit grant).") };
  const method = q.code_challenge_method ?? (q.code_challenge ? "S256" : "");
  if (q.code_challenge && method !== "S256") return { res: page("Invalid code_challenge_method", "Discord takes S256 PKCE challenges.") };
  if (q.permissions && !/^\d{1,20}$/.test(q.permissions)) return { res: page("Invalid permissions", "permissions has to be a permission integer, like 2048.") };
  return { req: { scopes, redirect, responseType, state: q.state ?? "", challenge: q.code_challenge ?? "", method, permissions: q.permissions ?? "0", guildId: q.guild_id ?? "" } };
}

function card(lk: DLk, q: Record<string, string>, r: AuthReq): Response {
  const bot = r.scopes.includes("bot");
  const people = lk.state.users;
  const users = bot
    ? people.flatMap((u) =>
        lk.state.guilds
          // The person needs MANAGE_GUILD in the server to add a bot to it (topics/oauth2 "Bot Authorization Flow").
          .filter((g) => (guildPerms(lk, g.id, u.id) & P.MANAGE_GUILD) !== 0n && (!r.guildId || q.disable_guild_select !== "true" || g.id === r.guildId))
          .map((g) => ({ value: `${u.id}:${g.id}`, name: u.global_name ?? u.username, detail: `@${u.username} · adds ${APP_NAME} to ${g.name}`, tag: findMember(lk, g.id, BOT) ? "bot already there" : g.id === r.guildId ? "suggested" : undefined })),
      )
    : people.map((u) => ({ value: u.id, name: u.global_name ?? u.username, detail: `@${u.username}${r.scopes.includes("email") ? ` · ${u.email}` : ""}` }));
  const fields = Object.fromEntries(Object.entries(q).filter(([k]) => ["client_id", "redirect_uri", "response_type", "scope", "state", "code_challenge", "code_challenge_method", "permissions", "guild_id", "integration_type", "prompt", "disable_guild_select"].includes(k)));
  return htmlResponse(
    consentPage({
      service: "Discord",
      clientName: APP_NAME,
      action: `${lk.appUrl}/oauth2/authorize`,
      userField: "lookalyke_user",
      fields,
      users,
      scopes: r.scopes,
      note: bot ? "Each choice is a person and a server they can manage (Manage Server), as Discord's server picker shows." : "The people are this sandbox's fake Discord users, the Maple Ridge Roofing crew.",
    }),
  );
}

function redirectTo(uri: string, params: Record<string, string | undefined>, fragment = false): Response {
  const u = new URL(uri);
  const p = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== "") p.set(k, v);
  if (fragment) u.hash = p.toString();
  else for (const [k, v] of p) u.searchParams.set(k, v);
  return new Response(null, { status: 302, headers: { location: u.toString(), "cache-control": "no-store" } });
}

/** Add the bot to a server, with its own managed role carrying the permissions the link asked for. */
function addBot(lk: DLk, guildId: string, permissions: string) {
  const g = findGuild(lk, guildId)!;
  if (findMember(lk, guildId, BOT)) return;
  let role = g.roles.find((r) => r.bot);
  if (!role) {
    role = { id: newId(lk), name: APP_NAME, color: 0, permissions, position: Math.max(...g.roles.map((r) => r.position)) + 1, hoist: false, managed: true, mentionable: false, bot: true };
    g.roles.push(role);
  }
  lk.state.members.push({ guild_id: guildId, user_id: BOT, nick: null, roles: [role.id], joined_at: lk.now() });
}

/** Discord's webhook events (events/webhook-events) go to the app's Webhook Events URL when it has subscribed. */
export function sendEvent(lk: DLk, type: "APPLICATION_AUTHORIZED" | "APPLICATION_DEAUTHORIZED", data: Record<string, unknown>, sentence: string) {
  const a = lk.state.app;
  if (!a.event_webhooks_url || a.event_webhooks_status !== 2 || !a.event_webhooks_types.includes(type)) return [];
  return lk.emit({ type, payload: { version: 1, application_id: appId(lk), type: 1, event: { type, timestamp: new Date(lk.now()).toISOString().replace(/Z$/, "000"), data } }, targets: [{ url: a.event_webhooks_url }], onlyTargets: true, sentence });
}

/* ------------------------------------------------------------------ */
/* Token endpoint                                                      */
/* ------------------------------------------------------------------ */

function issue(lk: DLk, o: { user: string; scopes: string[]; refresh: boolean; cc: boolean }) {
  const access = lk.token("");
  const refresh = o.refresh ? randomBase62(30) : null;
  lk.state.oauth.tokens.push({ hash: hashToken(access), refresh_hash: refresh ? hashToken(refresh) : null, user_id: o.user, scopes: o.scopes, expires: lk.now() + TOKEN_TTL_S * 1000, client_credentials: o.cc });
  return { access, refresh };
}

/** The client: HTTP Basic, or client_id and client_secret in the form, or only client_id (public, with PKCE). */
function client(lk: DLk, c: Context, form: URLSearchParams): { auth: "secret" | "none" } | { res: Response } {
  const basic = /^Basic\s+(.+)$/i.exec(c.req.header("authorization") ?? "");
  let id = form.get("client_id") ?? "";
  let secret = form.get("client_secret") ?? "";
  if (basic) {
    const dec = Buffer.from(basic[1]!, "base64").toString("utf8");
    const i = dec.indexOf(":");
    // The two halves are form-encoded (RFC 6749 2.3.1); a stray % that doesn't decode is simply a wrong credential.
    try {
      id = decodeURIComponent(i < 0 ? dec : dec.slice(0, i));
      secret = decodeURIComponent(i < 0 ? "" : dec.slice(i + 1));
    } catch {
      return { res: oauthError("invalid_client", undefined, 401) };
    }
  }
  if (id !== appId(lk)) return { res: oauthError("invalid_client", undefined, 401) };
  if (!secret) return { auth: "none" };
  return same(secret, lk.sandbox.secretKey) ? { auth: "secret" } : { res: oauthError("invalid_client", undefined, 401) };
}

export function mountOAuth(app: FakeApp) {
  const show = (c: Context) => {
    const lk = L(c);
    const q = Object.fromEntries(new URL(c.req.url).searchParams) as Record<string, string>;
    const r = checkLink(lk, q);
    if ("res" in r) return r.res;
    return card(lk, q, r.req);
  };
  app.get("/oauth2/authorize", show);
  app.get("/api/oauth2/authorize", show);

  app.post("/oauth2/authorize", async (c) => {
    const lk = L(c);
    const q = Object.fromEntries(new URLSearchParams(await c.req.text())) as Record<string, string>;
    const r = checkLink(lk, q);
    if ("res" in r) return r.res;
    const req = r.req;
    const [userId, guildId] = String(q.lookalyke_user ?? "").split(":");
    const user = findUser(lk, userId ?? "");
    if (!user) return page("Pick someone", "Choose one of the people on the card.");
    const bot = req.scopes.includes("bot");
    let guild: ReturnType<typeof findGuild>;
    if (bot) {
      guild = findGuild(lk, guildId ?? "");
      if (!guild || !(guildPerms(lk, guild.id, user.id) & P.MANAGE_GUILD)) return page("Pick a server", `${user.global_name} can't add a bot to that server: it needs the Manage Server permission.`);
      addBot(lk, guild.id, req.permissions);
    }
    const scopes = req.scopes.filter((s) => s !== "bot");
    const installing = bot || req.scopes.includes("applications.commands");
    sendEvent(
      lk,
      "APPLICATION_AUTHORIZED",
      { ...(installing ? { integration_type: bot || q.integration_type !== "1" ? 0 : 1 } : {}), user: userObj(lk, user.id), scopes: req.scopes, ...(guild ? { guild: guildObj(lk, guild) } : {}) },
      `Sent APPLICATION_AUTHORIZED: ${user.global_name} ${guild ? `added ${APP_NAME} to ${guild.name}` : "authorized the app"}`,
    );
    lk.note({ sentence: guild ? `${user.global_name} added the bot to ${guild.name}${scopes.length ? ` and authorized ${scopes.join(", ")}` : ""}` : `${user.global_name} authorized the app (${scopes.join(", ")})`, title: guild ? "Add bot" : "Authorize" });
    if (!req.redirect) return htmlResponse(consentError("Discord", "Added to the server", `${APP_NAME} is now in ${guild!.name}. You can close this page.`), 200);
    const extra = guild ? { guild_id: guild.id, permissions: req.permissions } : {};
    if (req.responseType === "token") {
      const t = issue(lk, { user: user.id, scopes, refresh: false, cc: false });
      return redirectTo(req.redirect, { access_token: t.access, token_type: "Bearer", expires_in: String(TOKEN_TTL_S), scope: scopes.join(" "), state: req.state, iss: ISSUER, ...extra }, true);
    }
    const code = randomBase62(30);
    const rec: DCode = { code_hash: hashToken(code), user_id: user.id, scopes, redirect_uri: req.redirect, challenge: req.challenge, method: req.method, expires: lk.now() + CODE_TTL_MS, ...(guild ? { guild_id: guild.id, permissions: req.permissions } : {}) };
    lk.state.oauth.codes.push(rec);
    return redirectTo(req.redirect, { code, state: req.state, iss: ISSUER, ...extra });
  });

  app.post(`${V}/oauth2/token`, async (c) => {
    const lk = L(c);
    // The token URL takes application/x-www-form-urlencoded only (topics/oauth2, "Shared Resources").
    if (!(c.req.header("content-type") ?? "").toLowerCase().includes("application/x-www-form-urlencoded")) return oauthError("invalid_request", "Content-Type must be application/x-www-form-urlencoded");
    const form = new URLSearchParams(await c.req.text());
    const cl = client(lk, c, form);
    if ("res" in cl) return cl.res;
    const grant = form.get("grant_type") ?? "";
    if (grant === "authorization_code") {
      const code = form.get("code") ?? "";
      if (!code) return oauthError("invalid_request", 'Missing "code" in request.');
      const hash = hashToken(code);
      const rec = lk.state.oauth.codes.find((x) => x.code_hash === hash);
      if (!rec || rec.expires <= lk.now()) return oauthError("invalid_grant", 'Invalid "code" in request.');
      if ((form.get("redirect_uri") ?? "") !== rec.redirect_uri) return oauthError("invalid_grant", 'Invalid "redirect_uri" in request.');
      const verifier = form.get("code_verifier") ?? "";
      if (rec.challenge) {
        if (!verifier || b64url(crypto.createHash("sha256").update(verifier).digest()) !== rec.challenge) return oauthError("invalid_grant", 'Invalid "code_verifier" in request.');
      } else if (cl.auth === "none") return oauthError("invalid_client", undefined, 401);
      lk.state.oauth.codes = lk.state.oauth.codes.filter((x) => x !== rec);
      const t = issue(lk, { user: rec.user_id, scopes: rec.scopes, refresh: true, cc: false });
      lk.note({ sentence: `Exchanged a sign-in code for ${personName(lk, rec.user_id)}'s access token (${rec.scopes.join(" ") || "bot only"})`, title: "Token" });
      const g = rec.guild_id ? findGuild(lk, rec.guild_id) : undefined;
      return oauthJson({ token_type: "Bearer", access_token: t.access, expires_in: TOKEN_TTL_S, refresh_token: t.refresh, scope: rec.scopes.join(" "), ...(g ? { guild: guildObj(lk, g) } : {}) });
    }
    if (grant === "refresh_token") {
      if (cl.auth === "none") return oauthError("invalid_client", undefined, 401);
      const hash = hashToken(form.get("refresh_token") ?? "");
      const old = lk.state.oauth.tokens.find((x) => x.refresh_hash === hash);
      if (!old) return oauthError("invalid_grant", 'Invalid "refresh_token" in request.');
      lk.state.oauth.tokens = lk.state.oauth.tokens.filter((x) => x !== old);
      const t = issue(lk, { user: old.user_id, scopes: old.scopes, refresh: true, cc: false });
      lk.note({ sentence: `Refreshed ${personName(lk, old.user_id)}'s access token`, title: "Refresh token" });
      return oauthJson({ token_type: "Bearer", access_token: t.access, expires_in: TOKEN_TTL_S, refresh_token: t.refresh, scope: old.scopes.join(" ") });
    }
    if (grant === "client_credentials") {
      if (cl.auth === "none") return oauthError("invalid_client", undefined, 401);
      const scopes = split(form.get("scope") ?? "identify");
      const bad = scopes.find((s) => !CC_SCOPES.includes(s));
      if (bad) return oauthError("invalid_scope", `The requested scope is invalid, unknown, or malformed.`);
      // The token is the application owner's (topics/oauth2: "get their own bearer tokens for testing purposes").
      const t = issue(lk, { user: OWNER_ID, scopes, refresh: false, cc: true });
      lk.note({ sentence: `Got a client-credentials token for the app's owner (${scopes.join(" ")})`, title: "Token" });
      return oauthJson({ token_type: "Bearer", access_token: t.access, expires_in: TOKEN_TTL_S, scope: scopes.join(" ") });
    }
    return oauthError("unsupported_grant_type", "Unsupported grant type");
  });

  app.post(`${V}/oauth2/token/revoke`, async (c) => {
    const lk = L(c);
    if (!(c.req.header("content-type") ?? "").toLowerCase().includes("application/x-www-form-urlencoded")) return oauthError("invalid_request", "Content-Type must be application/x-www-form-urlencoded");
    const form = new URLSearchParams(await c.req.text());
    const cl = client(lk, c, form);
    if ("res" in cl) return cl.res;
    const token = form.get("token") ?? "";
    if (!token) return oauthError("invalid_request", 'Missing "token" in request.');
    const hash = hashToken(token);
    // Revoking either token ends the whole authorization (topics/oauth2, "Token Revocation Example").
    const hit = lk.state.oauth.tokens.find((x) => x.hash === hash || x.refresh_hash === hash);
    if (hit) {
      lk.state.oauth.tokens = lk.state.oauth.tokens.filter((x) => x !== hit);
      lk.note({ sentence: `Revoked ${personName(lk, hit.user_id)}'s ${hit.client_credentials ? "client-credentials" : "access"} token`, title: "Revoke token" });
    } else lk.note({ sentence: "Asked to revoke a token this sandbox doesn't have (nothing to do)", title: "Revoke token" });
    return oauthJson({});
  });

  app.get(`${V}/oauth2/@me`, (c) => {
    const lk = L(c);
    const w = identify(lk, c.req.header("authorization"));
    if (!w || w.kind !== "user") return json({ message: "401: Unauthorized", code: 0 }, 401);
    return json({
      application: { id: appId(lk), name: APP_NAME, icon: null, description: lk.state.app.description, type: null, bot_public: true, bot_require_code_grant: false, verify_key: discordPublicKey(lk.webhookSecret()), flags: 0, flags_new: "0", hook: true },
      scopes: w.scopes,
      expires: iso(w.token.expires),
      ...(w.scopes.includes("identify") ? { user: userObj(lk, w.ref) } : {}),
    });
  });
}
