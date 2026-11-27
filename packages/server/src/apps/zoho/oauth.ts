/**
 * Zoho's accounts server, as `ZOHO_ACCOUNTS_URL` points at it (<address>/zoho): the OAuth 2.0 authorization code flow
 * and the self-client / refresh-token style most server apps use.
 *
 *   GET  /oauth/v2/auth             our own sign-in card, plainly labelled as Lookalyke's fake (never Zoho's look)
 *   POST /oauth/v2/auth/decision    the card's form: back to redirect_uri with code, location and accounts-server
 *   POST /oauth/v2/token            authorization_code, refresh_token and client_credentials; parameters in the query
 *                                   string (as Zoho's docs show) or in a form body. Errors are named as in the tables of
 *                                   Zoho's accounts docs (zoho.com/accounts/protocol/oauth/web-apps/access-token.html)
 *   POST /oauth/v2/token/revoke     revoke a refresh or access token
 *
 * The client secret is the sandbox's secret key. The client id is not checked (Connect shows none): any id works, and
 * the sign-in page belongs to the sandbox whose client id it is (`1000.` + 28 hex from the public key), or else to the
 * main sandbox. A token request carries no key, so it is matched by the secret it sends.
 */
import { json, lkOf, readBody, type AppDefinition, type FakeApp, type FakeContext, type Lk } from "../../define-app.js";
import { deriveHex } from "../../ids.js";
import { consentError, consentPage, esc, htmlResponse, safeRedirect } from "../kit.js";
import { COMPANY } from "./seed-data.js";
import { CONNECT_LINK, same, randomToken, type ZohoState } from "./state.js";

const ACCESS_SECONDS = 3600;
const CODE_MS = 2 * 60 * 1000;
const FULL = "ZohoBooks.fullaccess.all";

/** The client id the sign-in page recognises for this sandbox. Any other id still works; this one picks the sandbox. */
export const zohoClientId = (publicKey: string) => `1000.${deriveHex(`${publicKey}:zoho-client`, 28).toUpperCase()}`;

export const zohoOpen: NonNullable<AppDefinition["open"]> = {
  match(method, path) {
    if (method === "GET" && path === "/oauth/v2/auth") return true;
    if (method === "POST" && path === "/oauth/v2/auth/decision") return true;
    if (method === "POST" && (path === "/oauth/v2/token" || path === "/oauth/v2/token/revoke")) return true;
    return false;
  },
  sandboxId({ path, query, form, sandboxes }) {
    const field = (k: string): string => {
      const v = query.get(k) ?? form[k];
      return typeof v === "string" ? v : "";
    };
    const sb = field("sb");
    if (sb && sandboxes.some((s) => s.id === sb)) return sb;
    const secret = field("client_secret");
    if (secret) {
      const hit = sandboxes.find((s) => s.secretKey === secret);
      if (hit) return hit.id;
    }
    for (const k of ["code", "refresh_token", "token"]) {
      const m = /lkt_([a-z0-9][a-z0-9-]*)_[0-9A-Za-z]{8,}/.exec(field(k));
      if (m && sandboxes.some((s) => s.id === m[1])) return m[1]!;
    }
    const cid = field("client_id");
    if (cid) {
      // The public key is the client id (it is meant to be seen); the Zoho-looking id made from it works too.
      const hit = sandboxes.find((s) => s.publicKey === cid || zohoClientId(s.publicKey) === cid);
      if (hit) return hit.id;
    }
    // The sign-in page has no key and Connect shows no client id: it belongs to the main sandbox.
    if (path === "/oauth/v2/auth") return (sandboxes.find((s) => s.id === "main") ?? sandboxes[0])?.id ?? null;
    return null;
  },
};

const st = (lk: Lk<any>) => lk.state as ZohoState;

/** Zoho's token errors: a JSON `{ error }`. HTTP 400 here (the real one sometimes answers 200 with the same body). */
const tokenError = (lk: Lk<any>, error: string, why: string, sentence: string) => {
  lk.note({ sentence, title: "Get access token", why: { text: why, linkLabel: "See Connect", to: CONNECT_LINK }, attention: true });
  return json({ error }, 400, { "cache-control": "no-store", pragma: "no-cache" });
};

function prune(s: ZohoState, now: number) {
  for (const [k, v] of Object.entries(s.oauth.codes)) if (v.issuedAt + CODE_MS < now - 3600_000) delete s.oauth.codes[k];
  for (const [k, v] of Object.entries(s.oauth.access)) if (v.expiresAt < now - 24 * 3600_000) delete s.oauth.access[k];
}

const mint = (lk: Lk<any>) => `${lk.token("1000.")}.${randomToken(16)}`;

function issue(lk: Lk<any>, scope: string, refresh: string | null): string {
  const s = st(lk);
  const now = lk.now();
  prune(s, now);
  const token = mint(lk);
  s.oauth.access[token] = { issuedAt: now, expiresAt: now + ACCESS_SECONDS * 1000, scope, refresh };
  return token;
}

/** Everything a token request can carry: the query string (Zoho's docs put it there) and the form body. */
async function params(c: FakeContext): Promise<Record<string, string>> {
  const out: Record<string, string> = Object.fromEntries(new URL(c.req.url).searchParams);
  const body = await readBody(c);
  for (const [k, v] of Object.entries(body)) if (typeof v === "string") out[k] = v;
  return out;
}

export function oauthRoutes(app: FakeApp) {
  app.get("/oauth/v2/auth", (c) => {
    const lk = lkOf<ZohoState>(c);
    const q = c.req.query();
    const redirect = q.redirect_uri ?? "";
    if (!redirect || !safeRedirect(redirect)) return htmlResponse(consentError("Zoho", "invalid_redirect_uri", "The sign-in link needs a redirect_uri that is a web address."), 400);
    if (q.response_type && q.response_type !== "code") return htmlResponse(consentError("Zoho", "unsupported_response_type", "Zoho signs in with response_type=code."), 400);
    const scope = q.scope || FULL;
    let page = consentPage({
      service: "Zoho",
      clientName: undefined,
      action: `${lk.appUrl}/oauth/v2/auth/decision?sb=${encodeURIComponent(lk.sandbox.id)}`,
      userField: "user",
      fields: { client_id: q.client_id ?? "", redirect_uri: redirect, scope, state: q.state ?? "", access_type: q.access_type ?? "online", response_type: "code" },
      users: [{ value: "owner", name: COMPANY.owner, detail: `${COMPANY.email} \u00b7 ${COMPANY.name}`, tag: "fake Zoho account" }],
      scopes: scope.split(/[\s,]+/).filter(Boolean),
      note: "The account is this sandbox's fake Zoho Books owner.",
    });
    const back = new URL(redirect);
    back.searchParams.set("error", "access_denied");
    if (q.state) back.searchParams.set("state", q.state);
    page = page.replace("</main>", `<div class="foot"><a href="${esc(back.toString())}">Cancel and go back to your app</a> (sends error=access_denied)</div></main>`);
    return htmlResponse(page);
  });

  app.post("/oauth/v2/auth/decision", async (c) => {
    const lk = lkOf<ZohoState>(c);
    const f = await readBody(c);
    const redirect = String(f.redirect_uri ?? "");
    if (!redirect || !safeRedirect(redirect)) return htmlResponse(consentError("Zoho", "invalid_redirect_uri", "The redirect_uri is not a web address."), 400);
    if (f.user !== "owner") return htmlResponse(consentError("Zoho", "Unknown account", "That account is not in this sandbox."), 400);
    const code = mint(lk);
    st(lk).oauth.codes[code] = { redirectUri: redirect, scope: String(f.scope || FULL), offline: f.access_type === "offline", issuedAt: lk.now() };
    const to = new URL(redirect);
    if (f.state) to.searchParams.set("state", String(f.state));
    to.searchParams.set("code", code);
    to.searchParams.set("location", "us");
    to.searchParams.set("accounts-server", lk.appUrl);
    lk.note({ sentence: `Signed in to ${COMPANY.name} on the fake Zoho sign-in page`, title: "Connect to Zoho Books" });
    return new Response(null, { status: 302, headers: { location: to.toString(), "cache-control": "no-store" } });
  });

  app.post("/oauth/v2/token", async (c) => {
    const lk = lkOf<ZohoState>(c);
    const s = st(lk);
    const p = await params(c);
    // Zoho: invalid_client is "the parameter client_id is missing or its value is invalid"; invalid_client_secret is "the
    // parameter client_secret is missing or its value is invalid".
    if (!p.client_id) return tokenError(lk, "invalid_client", "The token request has to carry a client_id (any value works here).", "Zoho turned down a token request: no client_id was sent");
    if (!p.client_secret || !same(p.client_secret, lk.sandbox.secretKey))
      return tokenError(lk, "invalid_client_secret", "Zoho's client_secret is the sandbox's secret key (Connect shows it).", "Zoho turned down a token request: the client secret was wrong");

    const now = lk.now();
    const answer = (access: string, scope: string, refresh?: string) =>
      json({ access_token: access, ...(refresh ? { refresh_token: refresh } : {}), scope, api_domain: lk.appUrl, token_type: "Bearer", expires_in: ACCESS_SECONDS }, 200, { "cache-control": "no-store", pragma: "no-cache" });

    switch (p.grant_type) {
      case "authorization_code": {
        const rec = s.oauth.codes[p.code ?? ""];
        if (!rec || rec.used || rec.issuedAt + CODE_MS < now)
          return tokenError(lk, "invalid_code", rec?.used ? "That code was already used. A code works once." : rec ? "That code expired (Zoho's last two minutes)." : "That code was not issued by this sandbox's sign-in page.", "Zoho turned down a token request: the code was not valid");
        // Zoho: invalid_redirect_uri is "the parameter redirect_uri is either missing or the entered URI doesn't match".
        if (!p.redirect_uri || p.redirect_uri !== rec.redirectUri)
          return tokenError(lk, "invalid_redirect_uri", p.redirect_uri ? "The redirect_uri has to be the same one the sign-in link used." : "The token request needs redirect_uri, the same one the sign-in link used.", p.redirect_uri ? "Zoho turned down a token request: redirect_uri did not match the sign-in link" : "Zoho turned down a token request: no redirect_uri was sent");
        rec.used = true;
        let refresh: string | undefined;
        if (rec.offline) {
          refresh = mint(lk);
          s.oauth.refresh[refresh] = { issuedAt: now, scope: rec.scope };
        }
        const access = issue(lk, rec.scope, refresh ?? null);
        lk.note({ sentence: "Your app swapped a sign-in code for a Zoho access token", title: "Get access token" });
        return answer(access, rec.scope, refresh);
      }
      case "refresh_token": {
        const token = p.refresh_token ?? "";
        if (!token) return tokenError(lk, "invalid_code", "The refresh_token field is empty.", "Zoho turned down a token request: no refresh_token was sent");
        const rec = s.oauth.refresh[token];
        if (rec?.revoked) return tokenError(lk, "invalid_code", "That refresh token was revoked.", "Zoho turned down a token request: the refresh token was revoked");
        // A refresh token this sandbox issued is held to its rules; any other value is accepted, so an app can start from a
        // refresh token it already keeps in its settings without going through the sign-in page first.
        if (!rec && /lkt_/.test(token)) return tokenError(lk, "invalid_code", "That refresh token looks like one of this sandbox's but it is not in its records (the sandbox was reset?).", "Zoho turned down a token request: unknown refresh token");
        const scope = rec?.scope ?? FULL;
        const access = issue(lk, scope, token);
        lk.note({ sentence: "Your app refreshed its Zoho access token", title: "Refresh access token" });
        return answer(access, scope);
      }
      case "client_credentials": {
        const scope = p.scope || FULL;
        const access = issue(lk, scope, null);
        lk.note({ sentence: "Your app got a Zoho access token with its client credentials", title: "Get access token" });
        return answer(access, scope);
      }
      default:
        // Zoho files a grant_type it does not know under invalid_client ("the value of the parameter grant_type is invalid"),
        // and a missing one under a plain "400 Bad Request" whose body it does not describe (this fake's says invalid_request).
        return tokenError(lk, p.grant_type ? "invalid_client" : "invalid_request", "Zoho supports grant_type authorization_code, refresh_token and client_credentials.", `Zoho turned down a token request: grant_type ${p.grant_type || "(none)"} is not supported`);
    }
  });

  app.post("/oauth/v2/token/revoke", async (c) => {
    const lk = lkOf<ZohoState>(c);
    const s = st(lk);
    const p = await params(c);
    const token = p.token ?? "";
    if (s.oauth.refresh[token]) {
      s.oauth.refresh[token]!.revoked = true;
      for (const rec of Object.values(s.oauth.access)) if (rec.refresh === token) rec.revoked = true;
    } else if (s.oauth.access[token]) {
      s.oauth.access[token]!.revoked = true;
    } else {
      return tokenError(lk, "invalid_token", "That token was not issued by this sandbox.", "Zoho turned down a revoke request: unknown token");
    }
    lk.note({ sentence: "Your app disconnected from Zoho (revoked a token)", title: "Revoke token" });
    return json({ status: "success" }, 200, { "cache-control": "no-store" });
  });
}

/** Whether an access token this sandbox issued still works, and if not, why (for Activity). */
export function checkIssuedToken(lk: Lk<any>, token: string): { ok: true; scope: string } | { ok: false; why: string } {
  const rec = st(lk).oauth.access[token];
  if (!rec) return { ok: false, why: "That access token is not one this sandbox issued. Use the secret key from Connect, or get one from /oauth/v2/token." };
  if (rec.revoked) return { ok: false, why: "The access token was revoked." };
  if (rec.expiresAt <= lk.now()) return { ok: false, why: "The access token expired (they last one hour). Ask for a new one with the refresh token." };
  return { ok: true, scope: rec.scope };
}
