/**
 * ABC Supply's partner API signs in with OAuth 2.0 client credentials: POST a client id and secret to the token
 * endpoint, get a Bearer token, send it on every call.
 *
 *   POST /oauth2/token   grant_type=client_credentials (also /oauth2/v1/token, /oauth2/<server>/v1/token)
 *                        client_id + client_secret in the form body, or in an HTTP Basic header
 *                        -> { token_type: "Bearer", expires_in: 3600, access_token, scope }
 *
 * The secret is the sandbox's secret key; the client id is accepted as it comes (Connect shows none). The secret key
 * is also accepted straight away as the Bearer token (what Connect's curl does). A token this sandbox issued carries
 * the scopes it asked for, and a call that needs one it lacks is a 403.
 */
import type { AppDefinition, FakeApp, FakeContext } from "../../define-app.js";
import { lkOf, readBody } from "../../define-app.js";
import { SCOPES, type AbcState } from "./state.js";
import { abcError, oauthError, say } from "./util.js";

const TOKEN_LIFETIME_SEC = 3600;
const TOKEN_PATH = /^\/oauth2(\/[^/]+)*\/token\/?$/;
export const isTokenPath = (path: string) => TOKEN_PATH.test(path);

/** A keyless request to the token endpoint belongs to the sandbox whose secret (or, failing that, client id) it carries. */
export const abcOpen: NonNullable<AppDefinition["open"]> = {
  match: (method, path) => method === "POST" && isTokenPath(path),
  sandboxId({ form, sandboxes }) {
    const secret = typeof form.client_secret === "string" ? form.client_secret : "";
    const bySecret = secret ? sandboxes.find((s) => s.secretKey === secret) : undefined;
    if (bySecret) return bySecret.id;
    const id = typeof form.client_id === "string" ? form.client_id : "";
    return (id ? sandboxes.find((s) => s.publicKey === id) : undefined)?.id ?? null;
  },
};

const granted = new WeakMap<Request, string[]>();

/** The scopes the caller's token carries. */
export const scopesOf = (c: FakeContext): string[] => granted.get(c.req.raw) ?? [];

/** Null if the token may do this; otherwise the 403 to send. */
export function need(c: FakeContext, scope: string): Response | null {
  if (scopesOf(c).includes(scope)) return null;
  return abcError(403, `The access token does not have the ${scope} scope.`, [{ field: "scope", message: `${scope} is required` }]);
}

/** Every route but the token endpoint needs `Authorization: Bearer <token>`: the secret key, or a token this sandbox issued. */
export async function authenticate(c: FakeContext, next: () => Promise<void>): Promise<Response | void> {
  const lk = lkOf<AbcState>(c);
  const path = new URL(c.req.url).pathname;
  if (isTokenPath(path)) return next();
  const m = /^Bearer\s+(.+)$/i.exec(c.req.header("authorization") ?? "");
  const unauthorized = (message: string, error?: string) => abcError(401, message, [], { "www-authenticate": `Bearer realm="abc-supply"${error ? `, error="${error}"` : ""}` });
  if (!m) return unauthorized("The request has no access token. Send Authorization: Bearer <token>.");
  const token = m[1]!.trim();
  if (token === lk.sandbox.secretKey) {
    granted.set(c.req.raw, SCOPES);
    return next();
  }
  const rec = lk.state.tokens[token];
  if (!rec) return unauthorized("The access token is not valid.", "invalid_token");
  if (rec.expiresAt <= lk.now()) return unauthorized("The access token has expired. Ask the token endpoint for a new one.", "invalid_token");
  granted.set(c.req.raw, rec.scope.split(" "));
  return next();
}

async function token(c: FakeContext): Promise<Response> {
  const lk = lkOf<AbcState>(c);
  const st = lk.state;
  const form = await readBody(c);
  const basic = /^Basic\s+(.+)$/i.exec(c.req.header("authorization") ?? "");
  let clientId = typeof form.client_id === "string" ? form.client_id : "";
  let secret = typeof form.client_secret === "string" ? form.client_secret : "";
  if (basic) {
    const dec = Buffer.from(basic[1]!, "base64").toString("utf8");
    const i = dec.indexOf(":");
    clientId ||= decodeURIComponent(i < 0 ? dec : dec.slice(0, i));
    secret ||= decodeURIComponent(i < 0 ? "" : dec.slice(i + 1));
  }
  const refuse = (res: Response, why: string, sentence: string) => {
    say(lk, { sentence, title: "Get an access token", attention: true, why: { text: why, linkLabel: "See Connect", to: "/services/abc-supply" } });
    return res;
  };
  const grant = typeof form.grant_type === "string" ? form.grant_type : "";
  if (!grant) return refuse(oauthError(400, "invalid_request", "The grant_type parameter is required."), "The request has no grant_type. Send grant_type=client_credentials.", "ABC Supply turned down a token request with no grant_type");
  if (grant !== "client_credentials") {
    return refuse(oauthError(400, "unsupported_grant_type", "The authorization grant type is not supported by the authorization server. Configured grant types: [client_credentials]."), `ABC Supply's partner API only does client_credentials, not ${grant}.`, `ABC Supply turned down a token request (grant type ${grant})`);
  }
  if (secret !== lk.sandbox.secretKey) {
    return refuse(oauthError(401, "invalid_client", "Client authentication failed. Either the client or the client credentials are invalid."), "The client_secret isn't this sandbox's key. Use the API key from Connect.", "ABC Supply refused a token request: the client secret was wrong");
  }
  const asked = typeof form.scope === "string" && form.scope.trim() ? form.scope.trim().split(/\s+/) : SCOPES;
  const unknown = asked.filter((s) => !SCOPES.includes(s));
  if (unknown.length) return refuse(oauthError(400, "invalid_scope", `The authorization server rejected the scope: ${unknown.join(" ")}.`), `These scopes don't exist: ${unknown.join(", ")}.`, "ABC Supply turned down a token request with an unknown scope");

  const now = lk.now();
  for (const [k, v] of Object.entries(st.tokens)) if (v.expiresAt < now - 3600_000) delete st.tokens[k];
  const access = lk.token("abc.");
  st.tokens[access] = { scope: asked.join(" "), issuedAt: now, expiresAt: now + TOKEN_LIFETIME_SEC * 1000 };
  say(lk, { sentence: "Gave your app an ABC Supply access token (good for 1 hour)", title: "Get an access token" });
  return new Response(JSON.stringify({ token_type: "Bearer", expires_in: TOKEN_LIFETIME_SEC, access_token: access, scope: asked.join(" ") }), { status: 200, headers: { "content-type": "application/json", "cache-control": "no-store", pragma: "no-cache" } });
}

export function mountOauth(app: FakeApp) {
  app.post("/oauth2/*", async (c) => (isTokenPath(new URL(c.req.url).pathname) ? token(c) : abcError(404, "Not found")));
}
