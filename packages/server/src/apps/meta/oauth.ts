/**
 * Facebook Login, as an app uses it, and the token tools.
 *
 *   GET  /dialog/oauth                 our own sign-in page (plainly labelled as Lookalyke's, not Meta's look)
 *   POST /dialog/oauth/decision        the page's form: sign in as Dana, or cancel, then back to redirect_uri
 *   GET|POST /oauth/access_token       code -> { access_token, token_type: "bearer", expires_in }; fb_exchange_token; client_credentials
 *   GET  /debug_token?input_token=     what a token is: type, app, user, scopes, expiry
 *
 * The OAuth client is the sandbox: client_id is its public key (or the app id made from it) and the app secret is the
 * sandbox's secret key (the signing secret is accepted too). The browser carries no key, so the sign-in pages and the
 * token exchange are `open` paths whose sandbox is found from the client_id, a client_secret, or a token in the body.
 * Any web redirect_uri is accepted (Facebook would check it against the app's allowed list).
 */
import type { AppDefinition, FakeApp, FakeContext, Lk } from "../../define-app.js";
import { lkOf } from "../../define-app.js";
import { consentError, consentPage, htmlResponse, safeRedirect } from "../kit.js";
import { reply, versionFrom } from "./graph.js";
import { appIdFromKey, appIdOf, DEFAULT_SCOPES, mintToken, type MetaState } from "./state.js";
import { graphError, missingParam, paramsOf, text, unix, unversioned, say } from "./util.js";

const LONG_LIVED_MS = 60 * 24 * 3600_000;
const SHORT_LIVED_MS = 2 * 3600_000;
const CODE_LIFETIME_MS = 10 * 60_000;

/* ---------------------------------------------------------------------------------------------------------------- */
/* which sandbox is a keyless request for?                                                                          */
/* ---------------------------------------------------------------------------------------------------------------- */

const sandboxOfToken = (tok: string | null | undefined, sandboxes: Array<{ id: string; secretKey: string }>): string | null => {
  if (!tok) return null;
  const direct = sandboxes.find((s) => s.secretKey === tok);
  if (direct) return direct.id;
  const m = /lkt_([a-z0-9][a-z0-9-]*)_[0-9A-Za-z]{8,}/.exec(tok);
  return m && sandboxes.some((s) => s.id === m[1]) ? m[1]! : null;
};

/**
 * Anything with no key in the header or query is looked at here: a sign-in page, a token exchange, or a call that carried
 * its access_token in the form body (Graph allows it). The sandbox comes from a client_id, a client_secret or that token.
 */
export const metaOpen: NonNullable<AppDefinition["open"]> = {
  match: () => true,
  sandboxId({ query, form, sandboxes }) {
    const pick = (k: string) => (typeof form[k] === "string" && form[k] ? form[k] : query.get(k));
    const clientId = pick("client_id");
    if (clientId) {
      const hit = sandboxes.find((s) => s.publicKey === clientId || appIdFromKey(s.publicKey) === clientId);
      if (hit) return hit.id;
    }
    const secret = pick("client_secret");
    if (secret) {
      const hit = sandboxes.find((s) => s.secretKey === secret);
      if (hit) return hit.id;
    }
    return sandboxOfToken(pick("access_token"), sandboxes) ?? sandboxOfToken(pick("fb_exchange_token"), sandboxes);
  },
};

/** Paths that need no access token (the rest are checked in the app's own middleware). */
export const isOpenPath = (path: string) => /^\/(dialog\/oauth(\/decision)?|oauth\/access_token)\/?$/.test(unversioned(path));

/* ---------------------------------------------------------------------------------------------------------------- */
/* the sign-in page                                                                                                 */
/* ---------------------------------------------------------------------------------------------------------------- */

const SCOPE_WORDS: Record<string, string> = {
  pages_show_list: "pages_show_list",
  public_profile: "public_profile",
};

const redirectWith = (uri: string, params: Record<string, string | undefined>, hash = "#_=_") => {
  const u = new URL(uri);
  for (const [k, v] of Object.entries(params)) if (v !== undefined) u.searchParams.set(k, v);
  return new Response(null, { status: 302, headers: { location: `${u.toString()}${hash}`, "cache-control": "no-store" } });
};

async function dialog(c: FakeContext): Promise<Response> {
  const lk = lkOf<MetaState>(c);
  const p = await paramsOf(c);
  const redirectUri = text(p, "redirect_uri") ?? "";
  if (!redirectUri || !safeRedirect(redirectUri)) {
    say(lk, { sentence: "Meta's sign-in page turned down a request with no usable redirect_uri", title: "Open the sign-in page", attention: true, why: { text: "redirect_uri was missing or not a web address.", linkLabel: "See Connect", to: "/services/meta" } });
    return htmlResponse(consentError("Meta", "Can't load that address", "The sign-in request has no usable redirect_uri. Send the address your app wants the person returned to."), 400);
  }
  const scopes = (text(p, "scope") ?? "public_profile").split(/[,\s]+/).filter(Boolean);
  say(lk, { sentence: "Showed the Meta sign-in page", title: "Open the sign-in page" });
  const fields: Record<string, string> = { client_id: text(p, "client_id") ?? "", redirect_uri: redirectUri, response_type: text(p, "response_type") ?? "code", scope: scopes.join(",") };
  const state = text(p, "state");
  if (state !== undefined) fields.state = state;
  const named = scopes.map((s) => SCOPE_WORDS[s] ?? s);
  return htmlResponse(
    consentPage({
      service: "Meta",
      action: `${lk.appUrl}/dialog/oauth/decision`,
      userField: "person",
      fields,
      users: [
        { value: "approve", name: lk.state.user.name || "Dana Reyes", detail: `Manages ${lk.state.pages.map((x) => x.name).join(", ") || "Maple Crew"}`, tag: "Continue" },
        { value: "deny", name: "Cancel", detail: "Send your app back as if the person said no" },
      ],
      scopes: named,
      note: "Signing in gives your app a user access token for this sandbox's fake person.",
    }),
  );
}

async function decision(c: FakeContext): Promise<Response> {
  const lk = lkOf<MetaState>(c);
  const p = await paramsOf(c);
  const redirectUri = text(p, "redirect_uri") ?? "";
  if (!redirectUri || !safeRedirect(redirectUri)) return htmlResponse(consentError("Meta", "Can't load that address", "The sign-in request has no usable redirect_uri."), 400);
  const state = text(p, "state");
  const scopes = (text(p, "scope") ?? "public_profile").split(",").filter(Boolean);
  if (text(p, "person") === "deny") {
    say(lk, { sentence: "Signed in nobody: the person cancelled on the Meta sign-in page", title: "Cancel sign-in" });
    return redirectWith(redirectUri, { error: "access_denied", error_code: "200", error_description: "Permissions error", error_reason: "user_denied", state });
  }
  const now = lk.now();
  if ((text(p, "response_type") ?? "code").includes("token")) {
    const token = mintToken(lk, "user", { scopes, expiresInMs: SHORT_LIVED_MS });
    say(lk, { sentence: `${lk.state.user.name} signed in on the Meta sign-in page (token returned in the address)`, title: "Sign in" });
    const frag = new URLSearchParams({ access_token: token, data_access_expiration_time: String(unix(now) + 90 * 86400), expires_in: String(SHORT_LIVED_MS / 1000) });
    if (state !== undefined) frag.set("state", state);
    return new Response(null, { status: 302, headers: { location: `${redirectUri}#${frag.toString()}`, "cache-control": "no-store" } });
  }
  const code = lk.token("AQ");
  lk.state.codes[code] = { redirectUri, scopes, at: now, used: false };
  for (const [k, v] of Object.entries(lk.state.codes)) if (now - v.at > 60 * 60_000) delete lk.state.codes[k];
  say(lk, { sentence: `${lk.state.user.name} signed in on the Meta sign-in page`, title: "Sign in" });
  return redirectWith(redirectUri, { code, state });
}

/* ---------------------------------------------------------------------------------------------------------------- */
/* tokens                                                                                                           */
/* ---------------------------------------------------------------------------------------------------------------- */

/** Does this caller know the app secret? The secret key does, and so does the signing secret. */
const knowsSecret = (lk: Lk<MetaState>, secret: string | undefined) => !!secret && (secret === lk.sandbox.secretKey || secret === lk.webhookSecret());

async function accessToken(c: FakeContext): Promise<Response> {
  const lk = lkOf<MetaState>(c);
  const st = lk.state;
  const v = versionFrom(c);
  const p = await paramsOf(c);
  const clientId = text(p, "client_id");
  if (!clientId) return graphError(400, "Missing client_id parameter.", { code: 101 }, v);
  const secret = text(p, "client_secret");
  if (!secret) return graphError(400, "Missing client_secret parameter.", { code: 101 }, v);
  if (!knowsSecret(lk, secret)) return graphError(400, "Error validating client secret.", { code: 1 }, v);
  const grant = text(p, "grant_type") ?? (text(p, "fb_exchange_token") ? "fb_exchange_token" : text(p, "code") ? "authorization_code" : "");

  if (grant === "client_credentials") {
    const token = mintToken(lk, "app", {});
    say(lk, { sentence: "Gave the app an app access token", title: "Get an app token" });
    return reply(c, { access_token: token, token_type: "bearer" });
  }
  if (grant === "fb_exchange_token") {
    const old = text(p, "fb_exchange_token");
    if (!old) return missingParam("fb_exchange_token", v);
    const rec = st.tokens[old];
    if (!rec || rec.kind !== "user" || rec.revokedAt || (rec.expiresAt && rec.expiresAt <= lk.now())) {
      return graphError(400, "Invalid OAuth access token - Cannot parse access token", { code: 190 }, v);
    }
    const token = mintToken(lk, "user", { scopes: rec.scopes, expiresInMs: LONG_LIVED_MS });
    say(lk, { sentence: "Swapped a short-lived access token for a long-lived one", title: "Extend an access token" });
    return reply(c, { access_token: token, token_type: "bearer", expires_in: LONG_LIVED_MS / 1000 });
  }

  const code = text(p, "code");
  if (!code) return graphError(400, "Missing authorization code", { code: 100, subcode: 36000 }, v);
  const rec = st.codes[code];
  if (!rec) return graphError(400, "Invalid verification code format.", { code: 100, subcode: 36000 }, v);
  if (rec.used) return graphError(400, "This authorization code has been used.", { code: 100, subcode: 36009 }, v);
  if (lk.now() - rec.at > CODE_LIFETIME_MS) return graphError(400, "This authorization code has expired.", { code: 100, subcode: 36007 }, v);
  if (text(p, "redirect_uri") !== rec.redirectUri) {
    return graphError(400, "Error validating verification code. Please make sure your redirect_uri is identical to the one you used in the OAuth dialog request", { code: 100, subcode: 36008 }, v);
  }
  rec.used = true;
  const token = mintToken(lk, "user", { scopes: rec.scopes, expiresInMs: SHORT_LIVED_MS });
  say(lk, { sentence: `Exchanged a sign-in code for ${st.user.name}'s access token`, title: "Get an access token" });
  return reply(c, { access_token: token, token_type: "bearer", expires_in: SHORT_LIVED_MS / 1000 });
}

async function debugToken(c: FakeContext): Promise<Response> {
  const lk = lkOf<MetaState>(c);
  const st = lk.state;
  const v = versionFrom(c);
  const p = await paramsOf(c);
  const input = text(p, "input_token");
  if (!input) return missingParam("input_token", v);
  const now = lk.now();
  const base = { app_id: appIdOf(lk), application: "Maple Crew", data_access_expires_at: unix(now) + 90 * 86400 };
  const issued = st.tokens[input]?.revokedAt ? undefined : st.tokens[input]; // a token the person took back is no token
  const known = input === lk.sandbox.secretKey ? ({ kind: "user", scopes: DEFAULT_SCOPES, issuedAt: now - 86400_000, expiresAt: 0 } as const) : issued;
  const expired = known && known.expiresAt && known.expiresAt <= now;
  if (!known || expired) {
    if (!/^\S{10,}$/.test(input)) return graphError(400, "Invalid OAuth access token - Cannot parse access token", { code: 190 }, v);
    say(lk, { sentence: "Checked an access token: it isn't valid", title: "Check an access token" });
    return reply(c, { data: { error: { code: 190, message: expired ? "Error validating access token: Session has expired." : "Invalid OAuth access token.", subcode: expired ? 463 : 1 }, is_valid: false, scopes: [] } });
  }
  const page = known.kind === "page" ? st.pages.find((x) => x.id === known.pageId) : undefined;
  say(lk, { sentence: `Checked an access token: a valid ${known.kind === "page" ? `${page?.name ?? "page"} page` : known.kind === "app" ? "app" : "user"} token`, title: "Check an access token" });
  const data: Record<string, unknown> = { ...base, type: known.kind === "page" ? "PAGE" : known.kind === "app" ? "APP" : "USER", expires_at: known.expiresAt ? unix(known.expiresAt) : 0, is_valid: true, issued_at: unix(known.issuedAt) };
  if (known.kind === "page") data.profile_id = known.pageId;
  if (known.kind !== "app") {
    data.scopes = known.scopes;
    data.user_id = st.user.id;
  } else data.scopes = [];
  return reply(c, { data });
}

export function mountOauth(app: FakeApp, prefix: string) {
  app.get(`${prefix}/dialog/oauth`, dialog);
  app.post(`${prefix}/dialog/oauth/decision`, decision);
  app.get(`${prefix}/oauth/access_token`, accessToken);
  app.post(`${prefix}/oauth/access_token`, accessToken);
  app.get(`${prefix}/debug_token`, debugToken);
}
