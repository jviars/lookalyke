/**
 * Clerk as an OAuth provider ("Clerk OAuth apps") against the sandbox's fake Clerk.
 *
 *   GET  /oauth/authorize            our own sign-in card (plainly labelled): pick which user signs in
 *   POST /oauth/authorize/callback   the plugin's, behind a client check: makes the code, sends the browser back
 *   POST /oauth/token                the plugin's, behind a client check: client_id is `lookalyke-<hex>` (Connect) and
 *                                    client_secret is the sandbox's secret key (body or Basic); a PKCE app may send no
 *                                    secret but must send its code_verifier
 *   GET  /oauth/userinfo             the plugin's, with the access token
 *
 * The plugin's built-in example client is removed from the seed, so only the sandbox's own client id works, and any
 * http(s) or app-scheme redirect address is accepted. The access token is wrapped so it carries the sandbox; the
 * plugin's copy of it is kept in the saved snapshot, so it survives a restart.
 *
 * OIDC discovery (`/.well-known/openid-configuration`) is the plugin's and is only reached by a request that carries
 * the sandbox's key: an OIDC client sends neither a key nor a client id there, so its request cannot be tied to a
 * sandbox and is refused. Set the authorize, token and userinfo addresses by hand. (What the plugin's document says
 * also differs from Clerk's: it lists `plain` PKCE and `client_secret_post`, where Clerk's lists S256 and
 * `client_secret_basic` / `none`.)
 */
import { getClerkStore } from "@emulators/clerk";
import { consentError, consentPage, currentLk, htmlResponse, lkClientId, oauthOpen, parseBodyText, safeRedirect, same, type EmulatorParts } from "../kit.js";

export const clerkOpen = oauthOpen([
  ["GET", "/oauth/authorize"],
  ["POST", "/oauth/authorize/callback"],
  ["POST", "/oauth/token"],
]);

const oauthError = (error: string, description: string, status = 400) => new Response(JSON.stringify({ error, error_description: description }), { status, headers: { "content-type": "application/json" } });

export function extendOAuth({ app, store }: EmulatorParts) {
  const cs = getClerkStore(store);
  const nameOf = (u: { first_name: string | null; last_name: string | null; username: string | null; clerk_id: string }) => [u.first_name, u.last_name].filter(Boolean).join(" ") || u.username || u.clerk_id;
  const emailOf = (u: { clerk_id: string }) => {
    const e = cs.emailAddresses.findBy("user_id", u.clerk_id);
    return (e.find((x) => x.is_primary) ?? e[0])?.email_address;
  };

  app.get("/oauth/authorize", (c: any) => {
    const lk = currentLk()!;
    const q = (n: string) => c.req.query(n) ?? "";
    const redirectUri = q("redirect_uri");
    if (q("client_id") !== lkClientId(lk.sandbox.publicKey)) return htmlResponse(consentError("Clerk", "Unknown client", "That client_id does not belong to this sandbox. Copy it from Connect."), 400);
    if (!redirectUri || !safeRedirect(redirectUri)) return htmlResponse(consentError("Clerk", "No place to send you back to", "The sign-in link needs a redirect_uri that is a web address."), 400);
    if ((q("response_type") || "code") !== "code") return htmlResponse(consentError("Clerk", "Unsupported response_type", "Only response_type=code is supported."), 400);
    const scope = q("scope") || "openid profile email";
    return htmlResponse(
      consentPage({
        service: "Clerk",
        action: `${lk.appUrl}/oauth/authorize/callback`,
        userField: "user_ref",
        fields: { redirect_uri: redirectUri, scope, state: q("state"), nonce: q("nonce"), client_id: q("client_id"), code_challenge: q("code_challenge"), code_challenge_method: q("code_challenge_method") },
        users: cs.users.all().map((u) => ({ value: u.clerk_id, name: nameOf(u), detail: emailOf(u) ?? u.clerk_id })),
        scopes: scope.split(/\s+/).filter(Boolean),
        note: "The users are this sandbox's fake Clerk users.",
      }),
    );
  });

  app.use("/oauth/authorize/callback", async (c: any, next: () => Promise<void>) => {
    if (c.req.method !== "POST") return next();
    const lk = currentLk()!;
    const f = parseBodyText(await c.req.raw.clone().text());
    if (f.client_id !== lkClientId(lk.sandbox.publicKey)) return htmlResponse(consentError("Clerk", "Unknown client", "That client_id does not belong to this sandbox."), 400);
    if (!safeRedirect(String(f.redirect_uri ?? ""))) return htmlResponse(consentError("Clerk", "No place to send you back to", "The redirect_uri is not a web address."), 400);
    if (!cs.users.findOneBy("clerk_id", String(f.user_ref ?? ""))) return htmlResponse(consentError("Clerk", "Unknown user", "That user is not in this sandbox."), 400);
    return next();
  });

  app.use("/oauth/token", async (c: any, next: () => Promise<void>) => {
    if (c.req.method !== "POST") return next();
    const lk = currentLk()!;
    const f = parseBodyText(await c.req.raw.clone().text());
    const id = String(f.client_id ?? "");
    const secret = String(f.client_secret ?? "");
    if (id !== lkClientId(lk.sandbox.publicKey)) return oauthError("invalid_client", "The client_id is not this sandbox's. Copy it from Connect.", 401);
    const pkce = typeof f.code_verifier === "string" && f.code_verifier !== "" && secret === "";
    if (!pkce && !same(secret, lk.sandbox.secretKey)) return oauthError("invalid_client", "Invalid client credentials. The client secret is the sandbox's secret key.", 401);
    return next();
  });
}
