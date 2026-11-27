/**
 * "Sign in with Linear" / Linear OAuth against the sandbox's fake Linear.
 *
 *   GET  /oauth/authorize            our own sign-in card (plainly labelled): pick which person authorizes
 *   POST /oauth/authorize/callback   the plugin's, behind a client check: makes the code, sends the browser back
 *   POST /oauth/token                the plugin's, behind a client check: client_id is `lookalyke-<hex>` (Connect) and
 *                                    client_secret is the sandbox's secret key (body or Basic); a PKCE app may send
 *                                    no secret but must send its code_verifier
 *   POST /oauth/revoke               the plugin's, told which token in either of the two ways Linear accepts
 *
 * The plugin keeps tokens in its store, so they already survive a restart; the answer is wrapped by the adapter so the
 * token carries the sandbox. The plugin's built-in example client is removed from the seed, so only the sandbox's own
 * client id works and any http(s) or app-scheme redirect address is accepted.
 *
 * What is matched to Linear here (linear.app/developers/oauth-2-0-authentication, and api.linear.app's own answers to
 * requests with made-up values):
 *
 *   - the token endpoint takes a form only ("content must be application/x-www-form-urlencoded") and refuses a client
 *     it does not know with HTTP 400 `invalid_client`, "Invalid client: client is invalid";
 *   - an access token lasts 24 hours (`expires_in: 86399`); the plugin's own last one;
 *   - "client_secret is also optional for PKCE-generated tokens": a token first issued to a PKCE exchange can be
 *     refreshed without the secret, and so can the tokens that refresh gives;
 *   - `client_credentials` needs the grant turned on for the OAuth app in Linear's settings and gives an app-actor
 *     token; this fake has the user actor only, so it answers what Linear answers when the grant is off;
 *   - revocation takes the token as the form field `token` (or the older `access_token` / `refresh_token`), or as the
 *     Bearer token in `Authorization`, and answers 401 "Token not found" for one it does not know.
 */
import { getLinearStore } from "@emulators/linear";
import type { AppDefinition } from "../../define-app.js";
import { consentError, consentPage, currentLk, htmlResponse, lkClientId, oauthOpen, parseBodyText, safeRedirect, same, withBody, type EmulatorParts } from "../kit.js";

const byClient = oauthOpen([
  ["GET", "/oauth/authorize"],
  ["POST", "/oauth/authorize/callback"],
  ["POST", "/oauth/token"],
]);

/** A token this fake issued says which sandbox it is for: lkt_<sandbox>_<random>. */
const sandboxOfToken = (token: unknown) => /^lkt_([a-z0-9][a-z0-9-]*)_[0-9A-Za-z]{8,}$/.exec(typeof token === "string" ? token : "")?.[1];

/** The browser pages and the token exchange are found by their client id; a revocation, by the token it names. */
export const linearOpen: NonNullable<AppDefinition<any>["open"]> = {
  match: (method, path) => byClient.match(method, path) || (method === "POST" && path === "/oauth/revoke"),
  sandboxId: (info) => {
    if (info.path !== "/oauth/revoke") return byClient.sandboxId(info);
    const id = sandboxOfToken(info.form.token ?? info.form.access_token ?? info.form.refresh_token);
    return info.sandboxes.find((s) => s.id === id)?.id ?? null;
  },
};

const jsonAnswer = (body: unknown, status: number) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "private, no-cache, no-store, must-revalidate" } });

export const oauthError = (error: string, description: string, status = 400) => jsonAnswer({ error, error_description: description }, status);

/** Linear's words for a client it does not know (HTTP 400), with where to find the right one. */
export const invalidClient = (hint: string) => oauthError("invalid_client", `Invalid client: client is invalid. ${hint}`);

export const TOKEN_NOT_FOUND = { error: "Token not found" };
export const TOKEN_UNREADABLE = { error: "Unable to read token. Please supply the `token` field (optionally with `token_type_hint`) or use the Bearer or DPoP token in the `authorization` header." };

/** Linear's access tokens last 24 hours; the token answer says 86399. */
const ACCESS_TOKEN_SECONDS = 24 * 60 * 60;
const PKCE_KEY = "lk.linear.pkce_refresh";

const clientOf = (form: Record<string, any>) => ({ id: String(form.client_id ?? ""), secret: String(form.client_secret ?? "") });

export function extendOAuth({ app, store }: EmulatorParts) {
  const ls = getLinearStore(store);
  /** Refresh tokens that came from a PKCE exchange (kept in the saved snapshot with the tokens themselves). */
  const pkceTokens = () => new Set(store.getData<string[]>(PKCE_KEY) ?? []);

  app.get("/oauth/authorize", (c: any) => {
    const lk = currentLk()!;
    const q = (n: string) => c.req.query(n) ?? "";
    const redirectUri = q("redirect_uri");
    if (q("client_id") !== lkClientId(lk.sandbox.publicKey)) return htmlResponse(consentError("Linear", "Unknown client", "That client_id does not belong to this sandbox. Copy it from Connect."), 400);
    if (!redirectUri || !safeRedirect(redirectUri)) return htmlResponse(consentError("Linear", "No place to send you back to", "The sign-in link needs a redirect_uri that is a web address."), 400);
    if ((q("response_type") || "code") !== "code") return htmlResponse(consentError("Linear", "Unsupported response_type", "Only response_type=code is supported."), 400);
    if (q("actor") === "app") return htmlResponse(consentError("Linear", "App installs are not part of the fake", "Use actor=user (the default), or call the API with the sandbox's key."), 400);
    const scope = (q("scope") || "read").split(/[\s,]+/).filter(Boolean);
    const users = ls.users.all().filter((u) => !u.app && u.active);
    return htmlResponse(
      consentPage({
        service: "Linear",
        action: `${lk.appUrl}/oauth/authorize/callback`,
        userField: "user_ref",
        fields: { actor: "user", redirect_uri: redirectUri, scope: scope.join(" "), state: q("state"), client_id: q("client_id"), code_challenge: q("code_challenge"), code_challenge_method: q("code_challenge_method") },
        users: users.map((u) => ({ value: u.linear_id, name: u.name, detail: u.email, tag: u.admin ? "admin" : undefined })),
        scopes: scope,
        note: "The people are this sandbox's fake Linear users.",
      }),
    );
  });

  app.use("/oauth/authorize/callback", async (c: any, next: () => Promise<void>) => {
    if (c.req.method !== "POST") return next();
    const lk = currentLk()!;
    const f = parseBodyText(await c.req.raw.clone().text());
    if (f.client_id !== lkClientId(lk.sandbox.publicKey)) return htmlResponse(consentError("Linear", "Unknown client", "That client_id does not belong to this sandbox."), 400);
    if (!safeRedirect(String(f.redirect_uri ?? ""))) return htmlResponse(consentError("Linear", "No place to send you back to", "The redirect_uri is not a web address."), 400);
    if (!ls.users.findOneBy("linear_id", String(f.user_ref ?? ""))) return htmlResponse(consentError("Linear", "Unknown person", "That person is not in this sandbox."), 400);
    return next();
  });

  app.use("/oauth/token", async (c: any, next: () => Promise<void>) => {
    if (c.req.method !== "POST") return next();
    const lk = currentLk()!;
    const f = parseBodyText(await c.req.raw.clone().text());
    const client = clientOf(f);
    if (client.id !== lkClientId(lk.sandbox.publicKey)) return invalidClient("The client_id is not this sandbox's. Copy it from Connect.");
    // Linear's answer when the grant is not turned on for the OAuth app; this fake has the user actor only.
    if (f.grant_type === "client_credentials") return oauthError("Error", "Client does not support the client_credentials grant type");
    const noSecret = client.secret === "";
    // A PKCE app proves itself with its code_verifier, and may refresh the tokens it got that way without a secret.
    const pkce = noSecret && ((f.grant_type === "authorization_code" && typeof f.code_verifier === "string" && f.code_verifier !== "") || (f.grant_type === "refresh_token" && pkceTokens().has(String(f.refresh_token ?? ""))));
    if (!pkce && !same(client.secret, lk.sandbox.secretKey)) return invalidClient("The client secret is the sandbox's secret key.");
    const before = new Set(ls.tokens.all().map((t) => t.id));
    await next();
    // What the plugin just issued: the access token lasts Linear's 24 hours, and a PKCE app's refresh token is remembered.
    const issued = ls.tokens.all().filter((t) => !before.has(t.id));
    for (const t of issued) if (t.type === "oauth_access") ls.tokens.update(t.id, { expires_at: new Date(Date.now() + ACCESS_TOKEN_SECONDS * 1000).toISOString() });
    if (pkce) store.setData(PKCE_KEY, [...pkceTokens(), ...issued.filter((t) => t.type === "oauth_refresh").map((t) => t.token)].slice(-500));
  });

  app.use("/oauth/revoke", async (c: any, next: () => Promise<void>) => {
    if (c.req.method !== "POST") return next();
    const f = parseBodyText(await c.req.raw.clone().text());
    const token = String(f.token ?? "");
    if (!token) return jsonAnswer(TOKEN_UNREADABLE, 401);
    if (!ls.tokens.findOneBy("token", token)) return jsonAnswer(TOKEN_NOT_FOUND, 401);
    return next();
  });
}

/** `expires_in` as Linear gives it for an access token ("expires_in": 86399). */
export async function tokenAnswer(res: Response): Promise<Response> {
  if (!res.ok || !(res.headers.get("content-type") ?? "").includes("json")) return res;
  const j = parseBodyText(await res.clone().text());
  if (typeof j.expires_in !== "number") return res;
  const h = new Headers(res.headers);
  h.delete("content-length");
  return new Response(JSON.stringify({ ...j, expires_in: ACCESS_TOKEN_SECONDS - 1 }), { status: res.status, headers: h });
}

/** Linear's token endpoint reads a form and nothing else. */
export function tokenRequestProblem(req: Request): Response | null {
  const type = (req.headers.get("content-type") ?? "").toLowerCase();
  return type.includes("application/x-www-form-urlencoded") ? null : oauthError("invalid_request", "Invalid request: content must be application/x-www-form-urlencoded");
}

/**
 * A revocation as the plugin reads it: the token in the form field `token`, wherever the app put it. Linear takes
 * `token` (with an optional `token_type_hint`), still takes the older `access_token` / `refresh_token` fields, and
 * takes the Bearer token of the `Authorization` header. The header is then dropped: it has said which token is meant,
 * and the plugin would refuse a refresh token as a way of signing in.
 */
export async function revokeRequest(req: Request): Promise<Request | Response> {
  const f = parseBodyText(await req.text());
  const bearer = /^Bearer\s+(lkt_\S+)$/i.exec(req.headers.get("authorization") ?? "")?.[1];
  const token = [f.token, f.access_token, f.refresh_token, bearer].find((t) => typeof t === "string" && t !== "");
  if (!token) return jsonAnswer(TOKEN_UNREADABLE, 401);
  return withBody(req, new URLSearchParams({ token }).toString(), { "content-type": "application/x-www-form-urlencoded" }, ["authorization"]);
}
