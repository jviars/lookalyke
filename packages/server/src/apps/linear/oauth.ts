/**
 * "Sign in with Linear" / Linear OAuth against the sandbox's fake Linear.
 *
 *   GET  /oauth/authorize            our own sign-in card (plainly labelled): pick which person authorizes
 *   POST /oauth/authorize/callback   the plugin's, behind a client check: makes the code, sends the browser back
 *   POST /oauth/token                the plugin's, behind a client check: client_id is `lookalyke-<hex>` (Connect) and
 *                                    client_secret is the sandbox's secret key (body or Basic); a PKCE app may send
 *                                    no secret but must send its code_verifier
 *
 * The plugin keeps tokens in its store, so they already survive a restart; the answer is wrapped by the adapter so the
 * token carries the sandbox. The plugin's built-in example client is removed from the seed, so only the sandbox's own
 * client id works and any http(s) or app-scheme redirect address is accepted.
 */
import { getLinearStore } from "@emulators/linear";
import { consentError, consentPage, currentLk, htmlResponse, lkClientId, oauthOpen, parseBodyText, safeRedirect, same, type EmulatorParts } from "../kit.js";

export const linearOpen = oauthOpen([
  ["GET", "/oauth/authorize"],
  ["POST", "/oauth/authorize/callback"],
  ["POST", "/oauth/token"],
]);

const oauthError = (error: string, description: string, status = 400) => new Response(JSON.stringify({ error, error_description: description }), { status, headers: { "content-type": "application/json" } });

const clientOf = (form: Record<string, any>) => ({ id: String(form.client_id ?? ""), secret: String(form.client_secret ?? "") });

export function extendOAuth({ app, store }: EmulatorParts) {
  const ls = getLinearStore(store);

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
    if (client.id !== lkClientId(lk.sandbox.publicKey)) return oauthError("invalid_client", "The client_id is not this sandbox's. Copy it from Connect.", 401);
    const pkce = f.grant_type === "authorization_code" && typeof f.code_verifier === "string" && f.code_verifier !== "" && client.secret === "";
    if (!pkce && !same(client.secret, lk.sandbox.secretKey)) return oauthError("invalid_client", "Invalid client credentials. The client secret is the sandbox's secret key.", 401);
    return next();
  });
}
