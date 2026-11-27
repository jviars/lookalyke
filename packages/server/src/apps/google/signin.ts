/**
 * Google > Sign-in: a fake "Sign in with Google" (OAuth 2.0 authorization code flow with OpenID Connect).
 *
 *   GET  /o/oauth2/v2/auth             our own page, plainly labelled as Lookalyke's fake sign-in (not Google's look)
 *   POST /o/oauth2/v2/auth/decision    the page's form: Allow or Cancel, then back to the app's redirect_uri
 *   POST /oauth2/token                 code -> access token (+ refresh token when offline, + id token); refresh grant
 *   GET  /userinfo, /oauth2/v{1,2,3}/userinfo, /v1/userinfo
 *   GET  /oauth2/v3/certs              the sandbox's id-token signing key (RS256) as a JWKS
 *   POST /revoke (and /oauth2/revoke), GET /tokeninfo (and /oauth2/v3/tokeninfo), GET /.well-known/openid-configuration
 *
 * Why this is written here and not taken from emulate's Google plugin: its OAuth signs id tokens with one key for the
 * whole process and an issuer that is the emulator's own address, issues a refresh token to everybody, expires tokens
 * after 3600 s, and keeps tokens in memory (a restart signs everybody out). Calendar, Drive and Gmail still use the
 * plugin's data; they ask THIS file who a token belongs to (see workspace.ts).
 *
 * The OAuth client: client_id = lookalyke-<12 hex>.apps.googleusercontent.com (made from the public key, shown in
 * Connect) and client_secret = the sandbox's secret key. The browser carries no key, so the consent page and the token
 * exchange are `open` paths whose sandbox is found from the client_id. Any web-address redirect_uri is accepted unless
 * the sandbox lists some in settings (then a mismatch is Google's redirect_uri_mismatch error).
 */
import crypto from "node:crypto";
import { json, lkOf, readBody, type AppDefinition, type FakeApp, type FakeContext, type Lk } from "../../define-app.js";
import { deriveHex } from "../../ids.js";
import { clientIdFor, esc, G, makeUser, normalizeScopes, plural, splitScopes, type AccessRecord, type GoogleState, type GoogleUser } from "./shared.js";

const ISSUER = "https://accounts.google.com";
const TOKEN_LIFETIME = 3599;
const CODE_LIFETIME_MS = 10 * 60 * 1000;
const b64url = (b: Buffer | string) => Buffer.from(b).toString("base64url");
const st = (lk: Lk<any>) => lk.state as GoogleState;

/* ------------------------------------------------------------------ */
/* Which sandbox does a keyless browser request belong to?             */
/* ------------------------------------------------------------------ */

const TOKEN_PATHS = new Set(["/oauth2/token", "/token", "/oauth2/v4/token"]);
const USERINFO = /^\/(userinfo|v1\/userinfo|oauth2\/v[123]\/userinfo)$/;

export const googleOpen: NonNullable<AppDefinition["open"]> = {
  match(method, path) {
    if (method === "GET" && (path === "/o/oauth2/v2/auth" || path === "/o/oauth2/auth")) return true;
    if (method === "POST" && (path === "/o/oauth2/v2/auth/decision" || path === "/o/oauth2/v2/auth/callback")) return true;
    if (method === "POST" && TOKEN_PATHS.has(path)) return true;
    if (method === "POST" && (path === "/oauth2/revoke" || path === "/revoke")) return true;
    if (method === "GET" && /^\/oauth2\/v[13]\/certs$/.test(path)) return true;
    if (method === "GET" && /^(\/oauth2\/v[23])?\/tokeninfo$/.test(path)) return true;
    if (method === "GET" && path === "/.well-known/openid-configuration") return true;
    if ((method === "GET" || method === "POST") && USERINFO.test(path)) return true;
    if (method === "GET" && path.startsWith("/photo/")) return true;
    return false;
  },
  sandboxId({ path, query, form, sandboxes }) {
    const byClient = (cid: string | null | undefined) => (cid ? sandboxes.find((s) => clientIdFor(s.publicKey) === cid)?.id ?? null : null);
    const byToken = (tok: string | null | undefined) => {
      const m = tok ? /lkt_([a-z0-9][a-z0-9-]*)_[0-9A-Za-z]{8,}/.exec(tok) : null;
      return m && sandboxes.some((s) => s.id === m[1]) ? m[1]! : null;
    };
    if (path.startsWith("/photo/")) {
      const id = path.split("/")[2];
      return sandboxes.find((s) => s.id === id)?.id ?? null;
    }
    const fromClient = byClient(query.get("client_id")) ?? byClient(form.client_id);
    if (fromClient) return fromClient;
    const secret = form.client_secret;
    if (secret) {
      const hit = sandboxes.find((s) => s.secretKey === secret);
      if (hit) return hit.id;
    }
    const fromToken = byToken(query.get("access_token")) ?? byToken(query.get("token")) ?? byToken(form.token) ?? byToken(form.access_token) ?? byToken(form.refresh_token);
    if (fromToken) return fromToken;
    const jwt = query.get("id_token") ?? form.id_token;
    if (jwt) {
      const aud = parseJwtPayload(jwt)?.aud;
      const hit = typeof aud === "string" ? byClient(aud) : null;
      if (hit) return hit;
    }
    // Public documents anybody may read (the keys, the discovery document) fall back to the main sandbox.
    if (/^\/(oauth2\/v[13]\/certs|\.well-known\/openid-configuration)$/.test(path)) return (sandboxes.find((s) => s.id === "main") ?? sandboxes[0])?.id ?? null;
    return null;
  },
};

function parseJwtPayload(jwt: string): Record<string, any> | null {
  try {
    return JSON.parse(Buffer.from(jwt.split(".")[1] ?? "", "base64url").toString("utf8"));
  } catch {
    return null;
  }
}

/* ------------------------------------------------------------------ */
/* Signing key and id tokens                                           */
/* ------------------------------------------------------------------ */

function signingKey(state: GoogleState) {
  if (!state.signing) {
    const { privateKey, publicKey } = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
    state.signing = { kid: deriveHex(crypto.randomBytes(16).toString("hex"), 40), privateJwk: privateKey.export({ format: "jwk" }) as any, publicJwk: publicKey.export({ format: "jwk" }) as any };
  }
  return state.signing;
}

export function signJwt(state: GoogleState, claims: Record<string, unknown>): string {
  const key = signingKey(state);
  const head = b64url(JSON.stringify({ alg: "RS256", kid: key.kid, typ: "JWT" }));
  const body = b64url(JSON.stringify(claims));
  const sig = crypto.sign("RSA-SHA256", Buffer.from(`${head}.${body}`), crypto.createPrivateKey({ key: key.privateJwk as any, format: "jwk" }));
  return `${head}.${body}.${b64url(sig)}`;
}

const photoUrl = (lk: Lk<any>, user: GoogleUser) => `${lk.appUrl}/photo/${lk.sandbox.id}/${user.sub}.svg`;

function idTokenFor(lk: Lk<any>, user: GoogleUser, clientId: string, scope: string[], nonce: string | null, accessToken: string): string {
  const now = Math.floor(lk.now() / 1000);
  const claims: Record<string, unknown> = { iss: ISSUER, azp: clientId, aud: clientId, sub: user.sub };
  if (user.hd) claims.hd = user.hd;
  if (scope.includes(`${G}userinfo.email`)) {
    claims.email = user.email;
    claims.email_verified = true;
  }
  claims.at_hash = b64url(crypto.createHash("sha256").update(accessToken).digest().subarray(0, 16));
  if (nonce) claims.nonce = nonce;
  if (scope.includes(`${G}userinfo.profile`)) Object.assign(claims, { name: user.name, picture: photoUrl(lk, user), given_name: user.given_name, family_name: user.family_name });
  claims.iat = now;
  claims.exp = now + 3600;
  return signJwt(st(lk), claims);
}

/* ------------------------------------------------------------------ */
/* Tokens                                                              */
/* ------------------------------------------------------------------ */

/** The record behind an access token this sandbox issued, if it is still good. */
export function lookupAccess(lk: Lk<any>, token: string): AccessRecord | null {
  const rec = st(lk).oauth.access[token];
  if (!rec) return null;
  if (rec.expiresAt <= lk.now()) return null;
  if (rec.refresh && st(lk).oauth.refresh[rec.refresh]?.revoked) return null;
  return rec;
}

function issueAccess(lk: Lk<any>, email: string, scope: string[], clientId: string, refresh: string | null): { token: string; rec: AccessRecord } {
  const s = st(lk);
  const now = lk.now();
  for (const [k, v] of Object.entries(s.oauth.access)) if (v.expiresAt < now - 24 * 3600_000) delete s.oauth.access[k];
  const token = lk.token("ya29.");
  const rec: AccessRecord = { email, scope, clientId, issuedAt: now, expiresAt: now + TOKEN_LIFETIME * 1000, refresh };
  s.oauth.access[token] = rec;
  return { token, rec };
}

export function ensureUser(lk: Lk<any>, email: string): GoogleUser {
  const s = st(lk);
  const lower = email.trim().toLowerCase();
  let u = s.users.find((x) => x.email === lower);
  if (!u) {
    u = makeUser(lower);
    s.users.push(u);
    // A sandbox keeps a short list of test users; the oldest extras fall off so a loop of sign-ins cannot grow it forever.
    while (s.users.length > 50) s.users.splice(2, 1);
  }
  return u;
}

/* ------------------------------------------------------------------ */
/* The page                                                            */
/* ------------------------------------------------------------------ */

const CSS = `:root{color-scheme:light dark;--bg:#f3f1ec;--card:#fff;--ink:#1d1c1a;--mute:#6a665e;--line:#e1ddd3;--accent:#2e5b4f;--accent-ink:#fff;--chip:#ebe7dd;--warn:#fbf3df;--warn-ink:#6a4d00}
@media(prefers-color-scheme:dark){:root{--bg:#131311;--card:#1c1b19;--ink:#f0ede6;--mute:#9b968c;--line:#2e2c28;--accent:#86bba9;--accent-ink:#0f1f1a;--chip:#2a2824;--warn:#2a2412;--warn-ink:#e6cf8e}}
*{box-sizing:border-box}body{margin:0;min-height:100vh;display:grid;place-items:center;padding:24px;background:var(--bg);color:var(--ink);font:15px/1.5 ui-sans-serif,system-ui,-apple-system,"Segoe UI",sans-serif}
main{width:100%;max-width:460px;background:var(--card);border:1px solid var(--line);border-radius:14px;padding:26px 26px 22px}
.eyebrow{margin:0 0 14px;font-size:12px;letter-spacing:.06em;text-transform:uppercase;color:var(--mute)}h1{margin:0 0 6px;font-size:20px;line-height:1.25}
p{margin:0 0 14px;color:var(--mute)}code{font:12.5px ui-monospace,SFMono-Regular,Menlo,monospace;background:var(--chip);padding:1px 5px;border-radius:5px;word-break:break-all}
fieldset{border:0;margin:0 0 16px;padding:0}legend{font-weight:600;margin-bottom:8px}
.who{display:flex;gap:10px;align-items:center;padding:9px 11px;border:1px solid var(--line);border-radius:9px;margin-bottom:7px;cursor:pointer}.who:has(input:checked){border-color:var(--accent);box-shadow:0 0 0 1px var(--accent)}
.who b{display:block;font-weight:600}.who small{color:var(--mute)}input[type=email]{width:100%;margin-top:4px;padding:9px 11px;border:1px solid var(--line);border-radius:9px;background:transparent;color:inherit;font:inherit}
ul{list-style:none;margin:0 0 16px;padding:0}li{padding:7px 0;border-top:1px solid var(--line)}li small{display:block;color:var(--mute);font:11.5px ui-monospace,Menlo,monospace;word-break:break-all}
h2{font-size:14px;margin:0 0 4px}.where{font-size:13px}.buttons{display:flex;gap:10px;justify-content:flex-end;margin-top:6px}
button{font:inherit;padding:9px 16px;border-radius:9px;border:1px solid var(--line);background:transparent;color:var(--ink);cursor:pointer}button.go{background:var(--accent);color:var(--accent-ink);border-color:var(--accent);font-weight:600}
.err{background:var(--warn);color:var(--warn-ink);border-radius:9px;padding:10px 12px;margin:0 0 14px}`;

function htmlPage(title: string, inner: string, status = 200): Response {
  const body = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>${esc(title)}</title><style>${CSS}</style></head><body><main>${inner}</main></body></html>`;
  return new Response(body, { status, headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "x-frame-options": "DENY", "referrer-policy": "no-referrer" } });
}

const EYEBROW = `<p class="eyebrow">Lookalyke \u00b7 fake Google sign-in</p>`;

export function errorPage(status: number, headline: string, detail: string): Response {
  return htmlPage(`Lookalyke \u00b7 fake Google sign-in`, `${EYEBROW}<h1>${esc(headline)}</h1><p>${esc(detail)}</p><p>This is Lookalyke's stand-in for Google's sign-in page, not Google. Nothing here is a real Google account.</p>`, status);
}

const SCOPE_WORDS: Array<[RegExp | string, string]> = [
  ["openid", "Confirm who is signing in"],
  [`${G}userinfo.email`, "See the email address"],
  [`${G}userinfo.profile`, "See the name and picture"],
  [`${G}calendar.readonly`, "Read calendars and events"],
  [`${G}calendar.events.readonly`, "Read events on calendars"],
  [`${G}calendar.events`, "Read and change events on calendars"],
  [`${G}calendar`, "Read and change calendars and events"],
  [`${G}drive.readonly`, "Read files in Drive"],
  [`${G}drive.metadata.readonly`, "See the names and details of files in Drive"],
  [`${G}drive.file`, "Read and change only the files this app made in Drive"],
  [`${G}drive`, "Read, change and delete files in Drive"],
  [`${G}gmail.readonly`, "Read email"],
  [`${G}gmail.send`, "Send email"],
  [`${G}gmail.compose`, "Write drafts and send email"],
  [`${G}gmail.modify`, "Read and change email (without deleting it)"],
  [`${G}gmail.labels`, "Read and change email labels"],
  [`${G}gmail.metadata`, "See email subjects and labels, not the text"],
  [`${G}gmail.settings.basic`, "Change basic email settings"],
  ["https://mail.google.com/", "Do anything with email, including deleting it"],
  [`${G}generative-language`, "Use Gemini"],
  [`${G}cloud-platform`, "Use Google Cloud services"],
];
export const scopeWords = (s: string) => SCOPE_WORDS.find(([k]) => k === s)?.[1] ?? "Use this permission";

/* ------------------------------------------------------------------ */
/* Checking an authorization request                                   */
/* ------------------------------------------------------------------ */

interface AuthRequest {
  clientId: string;
  redirectUri: string;
  scope: string[];
  state: string;
  nonce: string;
  challenge: string;
  method: string;
  offline: boolean;
  prompt: string;
  loginHint: string;
}

const safeRedirect = (uri: string) => {
  try {
    return !/^(javascript|data|vbscript|file|blob|about):$/i.test(new URL(uri).protocol);
  } catch {
    return false;
  }
};

function checkAuth(lk: Lk<any>, p: Record<string, string | undefined>): { ok: true; req: AuthRequest } | { ok: false; res: Response } {
  const fail = (status: number, h: string, d: string) => ({ ok: false as const, res: errorPage(status, h, d) });
  if (p.client_id !== clientIdFor(lk.sandbox.publicKey)) return fail(401, "Error 401: invalid_client", "The OAuth client was not found. Copy the client id from this sandbox's Connect panel.");
  const redirectUri = p.redirect_uri ?? "";
  if (!redirectUri) return fail(400, "Error 400: invalid_request", "Missing required parameter: redirect_uri");
  const registered: string[] = Array.isArray(lk.settings.redirectUris) ? lk.settings.redirectUris : [];
  if (!safeRedirect(redirectUri) || (registered.length > 0 && !registered.includes(redirectUri))) {
    return fail(400, "Error 400: redirect_uri_mismatch", `The redirect_uri ${redirectUri} does not match one this sandbox accepts. Change the list in the Google settings, or clear it to accept any web address.`);
  }
  if ((p.response_type ?? "") !== "code") return fail(400, "Error 400: invalid_request", p.response_type ? `Unsupported response_type: ${p.response_type}. Lookalyke supports the authorization code flow (response_type=code).` : "Missing required parameter: response_type");
  const scope = normalizeScopes(splitScopes(p.scope));
  if (!scope.length) return fail(400, "Error 400: invalid_scope", "Missing required parameter: scope");
  const method = p.code_challenge_method ?? (p.code_challenge ? "plain" : "");
  if (p.code_challenge && !["plain", "S256"].includes(method)) return fail(400, "Error 400: invalid_request", `Unsupported code_challenge_method: ${method}`);
  return {
    ok: true,
    req: { clientId: p.client_id!, redirectUri, scope, state: p.state ?? "", nonce: p.nonce ?? "", challenge: p.code_challenge ?? "", method, offline: p.access_type === "offline", prompt: p.prompt ?? "", loginHint: (p.login_hint ?? "").toLowerCase() },
  };
}

function redirectTo(uri: string, params: Record<string, string | undefined>): Response {
  const u = new URL(uri);
  for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== "") u.searchParams.set(k, v);
  return new Response(null, { status: 302, headers: { location: u.toString(), "cache-control": "no-store" } });
}

function consentPage(lk: Lk<any>, r: AuthRequest, raw: Record<string, string | undefined>): Response {
  const users = st(lk).users;
  const preferred = users.find((u) => u.email === r.loginHint) ?? users[0];
  const hidden = ["client_id", "redirect_uri", "response_type", "scope", "state", "nonce", "code_challenge", "code_challenge_method", "access_type", "prompt"].map((k) => `<input type="hidden" name="${k}" value="${esc(raw[k] ?? "")}">`).join("");
  const radios = users.map((u) => `<label class="who"><input type="radio" name="user" value="${esc(u.email)}"${u === preferred ? " checked" : ""}><span><b>${esc(u.name)}</b><small>${esc(u.email)}</small></span></label>`).join("");
  const asks = r.scope.map((s) => `<li>${esc(scopeWords(s))}<small>${esc(s)}</small></li>`).join("");
  return htmlPage(
    "Lookalyke \u00b7 fake Google sign-in",
    `${EYEBROW}<h1>Sign in with a test Google account</h1>
<p>An app is asking to sign someone in. This page stands in for Google's sign-in and runs on your computer; no real Google account is used.</p>
<p>App: <code>${esc(r.clientId)}</code></p>
<form method="post" action="${esc(`${lk.app.path}/o/oauth2/v2/auth/decision`)}">${hidden}
<fieldset><legend>Sign in as</legend>${radios}<label for="other">Use another email</label><input id="other" type="email" name="other_email" placeholder="name@example.com" autocomplete="off"${r.loginHint && !users.some((u) => u.email === r.loginHint) ? ` value="${esc(r.loginHint)}"` : ""}></fieldset>
<h2>The app is asking to</h2><ul>${asks}</ul>
<p class="where">After you choose, this page sends the browser to <code>${esc(r.redirectUri)}</code></p>
<div class="buttons"><button type="submit" name="decision" value="deny">Cancel</button><button class="go" type="submit" name="decision" value="allow">Allow</button></div></form>`,
  );
}

/* ------------------------------------------------------------------ */
/* OAuth error answers                                                 */
/* ------------------------------------------------------------------ */

const oauthError = (status: number, error: string, description: string) => json({ error, error_description: description }, status, { "cache-control": "no-store" });

function userinfoBody(lk: Lk<any>, user: GoogleUser, scope: string[] | null, version: string) {
  const all = scope === null;
  const email = all || scope.includes(`${G}userinfo.email`);
  const profile = all || scope.includes(`${G}userinfo.profile`);
  // Two shapes. The OAuth2 API (googleapis.com/oauth2/v1 and v2, its discovery document's Userinfo) names the
  // account `id` and says `verified_email`; the OpenID Connect endpoint (openidconnect.googleapis.com/v1/userinfo,
  // and /oauth2/v3/userinfo) answers the standard claims `sub` and `email_verified`. Neither sends `locale` any
  // more: Google's own discovery document no longer lists it under claims_supported.
  const legacy = version === "v1" || version === "v2";
  const out: Record<string, unknown> = legacy ? { id: user.sub } : { sub: user.sub };
  if (profile) Object.assign(out, { name: user.name, given_name: user.given_name, family_name: user.family_name, picture: photoUrl(lk, user) });
  if (email) {
    out.email = user.email;
    out[legacy ? "verified_email" : "email_verified"] = true;
    if (user.hd) out.hd = user.hd;
  }
  return out;
}

/* ------------------------------------------------------------------ */
/* Routes                                                              */
/* ------------------------------------------------------------------ */

export function signinRoutes(app: FakeApp) {
  const authPage = (c: FakeContext) => {
    const lk = lkOf<GoogleState>(c);
    const q = Object.fromEntries(new URL(c.req.url).searchParams) as Record<string, string>;
    const checked = checkAuth(lk, q);
    if (!checked.ok) {
      lk.note({ sentence: `Turned away a sign-in request: ${checked.res.status === 401 ? "the client id is not this sandbox's" : "something in the link is wrong"}`, title: "Sign-in page", attention: true });
      return checked.res;
    }
    const r = checked.req;
    if (r.prompt === "none") {
      lk.note({ sentence: "Told the app nobody is signed in (prompt=none)", title: "Sign-in page" });
      return redirectTo(r.redirectUri, { error: "login_required", state: r.state, iss: ISSUER });
    }
    lk.note({ sentence: `Showed the fake Google sign-in page for ${plural(r.scope.length, "permission")}`, title: "Sign-in page" });
    return consentPage(lk, r, q);
  };
  app.get("/o/oauth2/v2/auth", authPage);
  app.get("/o/oauth2/auth", authPage);

  // `/auth/callback` with an `email` field is the form emulate's own sign-in page posts; it is accepted as Allow too.
  const decide = async (c: FakeContext) => {
    const lk = lkOf<GoogleState>(c);
    const f = (await readBody(c)) as Record<string, string>;
    const checked = checkAuth(lk, { response_type: "code", ...f });
    if (!checked.ok) return checked.res;
    const r = checked.req;
    if (f.decision !== undefined && f.decision !== "allow") {
      lk.note({ sentence: "Cancelled the fake Google sign-in, so the app was told access_denied", title: "Sign-in cancelled" });
      return redirectTo(r.redirectUri, { error: "access_denied", state: r.state, iss: ISSUER });
    }
    const email = (f.other_email ?? "").trim() || f.user || f.email || st(lk).users[0]?.email || "";
    if (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      lk.note({ sentence: "Turned away a sign-in: the email did not look like an email address", title: "Allow sign-in", attention: true });
      return errorPage(400, "That email does not look right", "Go back and choose one of the test users, or type a full email address such as name@example.com.");
    }
    const user = ensureUser(lk, email);
    const s = st(lk);
    const now = lk.now();
    for (const [k, v] of Object.entries(s.oauth.codes)) if (now - v.createdAt > CODE_LIFETIME_MS) delete s.oauth.codes[k];
    const code = `4/0A${crypto.randomBytes(45).toString("base64url")}`;
    s.oauth.codes[code] = { email: user.email, scope: r.scope, redirectUri: r.redirectUri, clientId: r.clientId, nonce: r.nonce || null, challenge: r.challenge || null, method: r.method || null, offline: r.offline, createdAt: now };
    lk.note({ sentence: `${user.email} allowed the app on the fake Google sign-in page`, title: "Allow sign-in" });
    // `iss` names the issuer in the redirect (RFC 9207), as Google's does.
    return redirectTo(r.redirectUri, { state: r.state, iss: ISSUER, code, scope: r.scope.join(" "), authuser: "0", prompt: "consent" });
  };
  app.post("/o/oauth2/v2/auth/decision", decide);
  app.post("/o/oauth2/v2/auth/callback", decide);

  /* ----- tokens ----- */
  const tokenEndpoint = async (c: FakeContext) => {
    const lk = lkOf<GoogleState>(c);
    const s = st(lk);
    const body = (await readBody(c)) as Record<string, string>;
    let clientId = body.client_id ?? "";
    let secret = body.client_secret ?? "";
    const basic = /^Basic\s+(.+)$/i.exec(c.req.header("authorization") ?? "");
    if (basic) {
      const dec = Buffer.from(basic[1]!, "base64").toString("utf8");
      const i = dec.indexOf(":");
      if (i >= 0) {
        clientId ||= decodeURIComponent(dec.slice(0, i));
        secret ||= decodeURIComponent(dec.slice(i + 1));
      }
    }
    if (!clientId || clientId !== clientIdFor(lk.sandbox.publicKey)) {
      lk.note({ sentence: "Refused a token request: the client id is not this sandbox's", title: "Token request", attention: true });
      return oauthError(401, "invalid_client", "The OAuth client was not found.");
    }
    if (secret !== lk.sandbox.secretKey) {
      lk.note({ sentence: "Refused a token request: the client secret is not this sandbox's secret key", title: "Token request", attention: true });
      return oauthError(401, "invalid_client", "Unauthorized");
    }
    const grant = body.grant_type ?? "";
    const respond = (extra: Record<string, unknown>) => json({ ...extra }, 200, { "cache-control": "no-store", pragma: "no-cache" });

    if (grant === "authorization_code") {
      if (!body.code) {
        lk.note({ sentence: "Refused a token request: no code was sent", title: "Token request", attention: true });
        return oauthError(400, "invalid_request", "Missing required parameter: code");
      }
      const rec = s.oauth.codes[body.code];
      if (!rec) {
        lk.note({ sentence: "Refused a sign-in code that was never issued, or was already used", title: "Token request", attention: true });
        return oauthError(400, "invalid_grant", "Malformed auth code.");
      }
      delete s.oauth.codes[body.code];
      if (lk.now() - rec.createdAt > CODE_LIFETIME_MS || rec.clientId !== clientId) {
        lk.note({ sentence: "Refused a sign-in code that has expired", title: "Token request", attention: true });
        return oauthError(400, "invalid_grant", "Bad Request");
      }
      if (body.redirect_uri !== undefined ? body.redirect_uri !== rec.redirectUri : !!rec.redirectUri) {
        lk.note({ sentence: "Refused a sign-in code: the redirect address is not the one the person was sent to", title: "Token request", attention: true });
        return oauthError(400, "redirect_uri_mismatch", "Bad Request");
      }
      if (rec.challenge) {
        const v = body.code_verifier;
        const expected = rec.method === "S256" && v ? b64url(crypto.createHash("sha256").update(v).digest()) : v;
        if (!v || expected !== rec.challenge) {
          lk.note({ sentence: "Refused a sign-in code: the PKCE code verifier is missing or wrong", title: "Token request", attention: true });
          return oauthError(400, "invalid_grant", v ? "Invalid code verifier." : "Missing code verifier.");
        }
      }
      const user = s.users.find((u) => u.email === rec.email) ?? ensureUser(lk, rec.email);
      const refresh = rec.offline ? lk.token("1//0g") : null;
      if (refresh) s.oauth.refresh[refresh] = { email: user.email, scope: rec.scope, clientId, issuedAt: lk.now() };
      const { token } = issueAccess(lk, user.email, rec.scope, clientId, refresh);
      lk.note({ sentence: `Signed in ${user.email} with Google`, title: "Sign in" });
      return respond({
        access_token: token,
        expires_in: TOKEN_LIFETIME,
        ...(refresh ? { refresh_token: refresh } : {}),
        scope: rec.scope.join(" "),
        token_type: "Bearer",
        ...(rec.scope.includes("openid") ? { id_token: idTokenFor(lk, user, clientId, rec.scope, rec.nonce, token) } : {}),
      });
    }

    if (grant === "refresh_token") {
      if (!body.refresh_token) {
        lk.note({ sentence: "Refused a token request: no refresh token was sent", title: "Token request", attention: true });
        return oauthError(400, "invalid_request", "Missing required parameter: refresh_token");
      }
      const rec = s.oauth.refresh[body.refresh_token];
      if (!rec || rec.revoked || rec.clientId !== clientId) {
        lk.note({ sentence: "Refused a refresh token that is unknown or has been revoked", title: "Token request", attention: true });
        return oauthError(400, "invalid_grant", "Token has been expired or revoked.");
      }
      const user = s.users.find((u) => u.email === rec.email) ?? ensureUser(lk, rec.email);
      const { token } = issueAccess(lk, user.email, rec.scope, clientId, body.refresh_token);
      lk.note({ sentence: `Refreshed ${user.email}'s Google access`, title: "Refresh token" });
      return respond({ access_token: token, expires_in: TOKEN_LIFETIME, scope: rec.scope.join(" "), token_type: "Bearer", ...(rec.scope.includes("openid") ? { id_token: idTokenFor(lk, user, clientId, rec.scope, null, token) } : {}) });
    }

    lk.note({ sentence: `Refused a token request with grant_type ${body.grant_type || "(none)"}`, title: "Token request", attention: true });
    return oauthError(400, "unsupported_grant_type", body.grant_type ? `Invalid grant_type: ${body.grant_type}` : "Missing required parameter: grant_type");
  };
  for (const p of TOKEN_PATHS) app.post(p, tokenEndpoint);

  /* ----- who am I ----- */
  const userinfo = (c: FakeContext) => {
    const lk = lkOf<GoogleState>(c);
    const url = new URL(c.req.url);
    const version = /\/oauth2\/(v[123])\//.exec(url.pathname)?.[1] ?? "v3";
    const bearer = /^Bearer\s+(.+)$/i.exec(c.req.header("authorization") ?? "")?.[1]?.trim() ?? url.searchParams.get("access_token") ?? "";
    let user: GoogleUser | undefined;
    let scope: string[] | null = null;
    if (bearer === lk.sandbox.secretKey) {
      user = st(lk).users.find((u) => u.email === lk.settings.defaultUser) ?? st(lk).users[0];
    } else {
      const rec = lookupAccess(lk, bearer);
      if (rec) {
        user = st(lk).users.find((u) => u.email === rec.email);
        scope = rec.scope;
      }
    }
    if (!user) {
      lk.note({ sentence: "Refused a profile request: the token is missing, expired or revoked", title: "Profile", attention: true });
      return json({ error: { code: 401, message: "Request had invalid authentication credentials. Expected OAuth 2 access token, login cookie or other valid authentication credential. See https://developers.google.com/identity/sign-in/web/devconsole-project.", status: "UNAUTHENTICATED" } }, 401, { "www-authenticate": 'Bearer realm="https://accounts.google.com/", error="invalid_token"' });
    }
    if (scope && !scope.some((s) => s === "openid" || s === `${G}userinfo.email` || s === `${G}userinfo.profile`)) {
      lk.note({ sentence: `Refused a profile request: the token for ${user.email} has no sign-in scopes`, title: "Profile", attention: true });
      return json({ error: { code: 403, message: "Request had insufficient authentication scopes.", status: "PERMISSION_DENIED" } }, 403);
    }
    lk.note({ sentence: `Read ${user.email}'s Google profile`, title: "Profile" });
    return json(userinfoBody(lk, user, scope, version));
  };
  app.get("/userinfo", userinfo);
  app.post("/userinfo", userinfo);
  app.get("/v1/userinfo", userinfo);
  app.post("/v1/userinfo", userinfo);
  for (const v of ["v1", "v2", "v3"]) app.get(`/oauth2/${v}/userinfo`, userinfo);

  /* ----- keys, discovery, token checks ----- */
  app.get("/oauth2/v3/certs", (c) => {
    const lk = lkOf<GoogleState>(c);
    const key = signingKey(st(lk));
    lk.note({ sentence: "Sent Google's public signing key for id tokens", title: "Signing keys" });
    return json({ keys: [{ ...key.publicJwk, kid: key.kid, use: "sig", alg: "RS256" }] }, 200, { "cache-control": "public, max-age=19000, must-revalidate, no-transform" });
  });
  app.get("/oauth2/v1/certs", (c) => {
    const lk = lkOf<GoogleState>(c);
    const key = signingKey(st(lk));
    const pem = crypto.createPublicKey({ key: key.publicJwk as any, format: "jwk" }).export({ type: "spki", format: "pem" }) as string;
    lk.note({ sentence: "Sent Google's public signing key for id tokens (PEM form)", title: "Signing keys" });
    return json({ [key.kid]: pem }, 200, { "cache-control": "public, max-age=19000, must-revalidate, no-transform" });
  });

  app.get("/.well-known/openid-configuration", (c) => {
    const lk = lkOf<GoogleState>(c);
    const a = lk.appUrl;
    lk.note({ sentence: "Sent Google's sign-in settings (the OpenID discovery document)", title: "Discovery" });
    return json({
      issuer: ISSUER,
      authorization_endpoint: `${a}/o/oauth2/v2/auth`,
      token_endpoint: `${a}/oauth2/token`,
      userinfo_endpoint: `${a}/v1/userinfo`,
      revocation_endpoint: `${a}/revoke`,
      jwks_uri: `${a}/oauth2/v3/certs`,
      response_types_supported: ["code"],
      response_modes_supported: ["query"],
      grant_types_supported: ["authorization_code", "refresh_token"],
      subject_types_supported: ["public"],
      id_token_signing_alg_values_supported: ["RS256"],
      scopes_supported: ["openid", "email", "profile"],
      token_endpoint_auth_methods_supported: ["client_secret_post", "client_secret_basic"],
      claims_supported: ["aud", "email", "email_verified", "exp", "family_name", "given_name", "iat", "iss", "name", "picture", "sub"],
      code_challenge_methods_supported: ["plain", "S256"],
      authorization_response_iss_parameter_supported: true,
    });
  });

  const tokenInfo = (c: FakeContext) => {
    const lk = lkOf<GoogleState>(c);
    const q = new URL(c.req.url).searchParams;
    const idt = q.get("id_token");
    if (idt) {
      const claims = parseJwtPayload(idt);
      if (!claims || claims.aud !== clientIdFor(lk.sandbox.publicKey)) return json({ error: "invalid_token", error_description: "Invalid Value" }, 400);
      lk.note({ sentence: `Checked an id token for ${claims.email ?? "a user"}`, title: "Token info" });
      return json({ iss: claims.iss, azp: claims.azp, aud: claims.aud, sub: claims.sub, email: claims.email, email_verified: String(claims.email_verified ?? false), name: claims.name, picture: claims.picture, exp: String(claims.exp), iat: String(claims.iat), alg: "RS256", typ: "JWT" });
    }
    const rec = lookupAccess(lk, q.get("access_token") ?? "");
    if (!rec) {
      lk.note({ sentence: "Checked a token that is unknown or expired", title: "Token info", attention: true });
      return json({ error: "invalid_token", error_description: "Invalid Value" }, 400);
    }
    lk.note({ sentence: `Checked ${rec.email}'s access token`, title: "Token info" });
    return json({ azp: rec.clientId, aud: rec.clientId, sub: st(lk).users.find((u) => u.email === rec.email)?.sub, scope: rec.scope.join(" "), exp: String(Math.floor(rec.expiresAt / 1000)), expires_in: String(Math.max(0, Math.floor((rec.expiresAt - lk.now()) / 1000))), ...(rec.scope.includes(`${G}userinfo.email`) ? { email: rec.email, email_verified: "true" } : {}), access_type: rec.refresh ? "offline" : "online" });
  };
  app.get("/oauth2/v3/tokeninfo", tokenInfo);
  app.get("/oauth2/v2/tokeninfo", tokenInfo);
  app.get("/tokeninfo", tokenInfo); // oauth2.googleapis.com/tokeninfo

  // Google's address is oauth2.googleapis.com/revoke; it takes the token in the form body or the query string.
  app.on("POST", ["/revoke", "/oauth2/revoke"], async (c) => {
    const lk = lkOf<GoogleState>(c);
    const s = st(lk);
    const body = (await readBody(c)) as Record<string, string>;
    const token = body.token ?? c.req.query("token") ?? "";
    const acc = s.oauth.access[token];
    const ref = s.oauth.refresh[token];
    if (!acc && !ref) {
      lk.note({ sentence: "Tried to revoke a token that is unknown or already gone", title: "Revoke", attention: true });
      return json({ error: "invalid_token", error_description: "Token expired or revoked" }, 400);
    }
    if (ref) {
      ref.revoked = true;
      for (const [k, v] of Object.entries(s.oauth.access)) if (v.refresh === token) delete s.oauth.access[k];
    } else if (acc) {
      delete s.oauth.access[token];
    }
    lk.note({ sentence: `Revoked ${(acc ?? ref)!.email}'s Google access`, title: "Revoke" });
    return json({}, 200);
  });

  /* ----- avatars: a little initial on a colour, so no picture ever has to come from the internet ----- */
  app.get("/photo/:sandbox/:file", (c) => {
    const lk = lkOf<GoogleState>(c);
    const sub = c.req.param("file").replace(/\.svg$/, "");
    const user = st(lk).users.find((u) => u.sub === sub);
    const hue = parseInt(deriveHex(sub, 4), 16) % 360;
    const initial = esc((user?.name ?? user?.email ?? "?").trim()[0]?.toUpperCase() ?? "?");
    lk.note({ sentence: `Showed ${user?.email ?? "a test user"}'s profile picture`, title: "Profile picture" });
    return new Response(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 96 96"><rect width="96" height="96" fill="hsl(${hue} 38% 38%)"/><text x="48" y="62" font-family="system-ui,sans-serif" font-size="44" font-weight="600" text-anchor="middle" fill="#fff">${initial}</text></svg>`, { headers: { "content-type": "image/svg+xml", "cache-control": "public, max-age=3600" } });
  });
}
