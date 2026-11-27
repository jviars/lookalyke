import applePlugin from "@emulators/apple";
import { defineApp, json, lkOf, type AppDefinition } from "../../define-app.js";
import { emulateState } from "../../emulate-adapter.js";
import { dataPanel, mountPlugin } from "../kit.js";
import { allSandboxes, noteSandboxes } from "../microsoft/oidc-kit.js";
import { appleServicesId, appleSigningKey, appleTeamId } from "./keys.js";
import { APPLE_EVENTS, appleTriggers, extendNotify } from "./notify.js";
import { appleError, applePage, extendApple } from "./oauth.js";
import { seedAppleUsers } from "./seed.js";

export { appleKeyId, appleP8, appleServicesId, appleTeamId } from "./keys.js";

const state = () => ({ ...emulateState() });
export type AppleState = ReturnType<typeof state>;

const BROWSER = /^\/auth\/authorize(\/callback)?$/;
const subPath = (url: string) => new URL(url).pathname.replace(/^\/apple(?=\/|$)/, "") || "/";

const open: NonNullable<AppDefinition["open"]> = {
  match: (method, path) => (method === "GET" && (path === "/auth/authorize" || path === "/auth/keys" || path === "/.well-known/openid-configuration")) || (method === "POST" && (path === "/auth/authorize/callback" || path === "/auth/token" || path === "/auth/revoke")),
  sandboxId({ path, query, form, sandboxes }) {
    noteSandboxes(sandboxes);
    const cid = query.get("client_id") ?? form.client_id;
    if (cid) return sandboxes.find((s) => appleServicesId(s.publicKey) === cid)?.id ?? null;
    // Apple's keys and discovery documents are one for everybody; the main sandbox answers them (the keys list every sandbox's).
    if (path === "/auth/keys" || path === "/.well-known/openid-configuration") return (sandboxes.find((s) => s.id === "main") ?? sandboxes[0])?.id ?? null;
    return null;
  },
};

/**
 * Apple: Sign in with Apple for the web and other platforms (the REST API at appleid.apple.com): the authorization page
 * with form_post, code and hybrid (code id_token) flows, the token endpoint with the ES256 client_secret Apple requires,
 * refresh, revoke, keys and discovery, and the server-to-server notifications. Built on emulate's Apple plugin; see
 * oauth.ts for what Lookalyke adds.
 */
export default defineApp<AppleState>({
  id: "apple",
  name: "Apple",
  path: "/apple",
  category: "Sign-in",
  // Sign in with Apple carries no API key: every call is found from its client_id (or is a public document).
  auth: [],
  error(status, message, c) {
    const path = subPath(c.req.url);
    const refusal = /^(Invalid API key|No API key)/.test(message);
    if (BROWSER.test(path)) return refusal ? applePage(400, "invalid_client", "Invalid client id or web redirect url. Copy the Services ID from this sandbox's Connect panel.") : applePage(status, "Your request could not be completed", message);
    if (refusal) return appleError("invalid_client");
    // Apple documents only these codes; a 5xx body is not documented, so `server_error` is a stand-in.
    return appleError(status === 401 ? "invalid_client" : status === 403 ? "unauthorized_client" : status === 400 ? "invalid_request" : status === 404 ? "invalid_request" : "server_error", status);
  },
  state,
  open,
  events: [...APPLE_EVENTS],
  describe: ({ method, path }) => {
    if (method === "GET" && path === "/.well-known/openid-configuration") return { title: "Discovery", sentence: "Sent Sign in with Apple's settings (the OpenID discovery document)" };
    return undefined;
  },
  routes(app) {
    // Every sandbox's id-token key, as Apple lists all of its keys at one address.
    app.get("/auth/keys", (c) => {
      const lk = lkOf(c);
      lk.note({ sentence: "Sent Apple's public keys for id tokens and notifications", title: "Signing keys" });
      return json({ keys: allSandboxes(lk.sandbox).map((s) => ({ kty: "RSA", kid: appleSigningKey(s.secretKey).kid, use: "sig", alg: "RS256", n: appleSigningKey(s.secretKey).publicJwk.n, e: "AQAB" })) });
    });
    mountPlugin(app, {
      plugin: applePlugin,
      rateLimit: false,
      seed: (store, _baseUrl, lk) => seedAppleUsers(store, appleTeamId(lk.sandbox.publicKey)),
      persistTokens: true,
      extend: (parts) => {
        extendApple(parts);
        extendNotify(parts);
      },
      around: async (req, _lk, run) => {
        const path = new URL(req.url).pathname;
        if (path.startsWith("/_emulate")) return json({ error: "invalid_request" }, 404);
        return run(req);
      },
    });
    appleTriggers.attach(app);
  },
  triggers: appleTriggers.list,
  data: dataPanel([
    {
      id: "people",
      label: "Apple IDs",
      key: "apple.users",
      map: (u) => ({ id: u.uid, primary: u.name, secondary: u.is_private_email ? `${u.private_relay_email} (hides ${u.email})` : u.email, meta: u.is_private_email ? (u.forwarding === false ? "forwarding off" : "Hide My Email") : "shares email", tone: u.forwarding === false ? "warn" : "ok" }),
    },
  ]),
  notes: [
    "Needs HTTPS.",
    "Connect gives the Services ID (the client_id), the Team ID, the Key ID and the private key (.p8, PKCS#8 PEM). Sign your client_secret with it exactly as for Apple: ES256, header `kid` = Key ID, claims `iss` = Team ID, `iat`, `exp` (at most six months away), `aud` = `https://appleid.apple.com`, `sub` = the Services ID. Only the sandbox's Services ID is accepted as client_id.",
    "The private key is made from the sandbox's secret key, so it never changes unless the secret key does; the Team ID, Key ID and Services ID are made from the public key.",
    "`response_mode` must be `form_post` when `name` or `email` is asked for (as Apple requires); the card then posts `code`, `state`, `id_token` (with `response_type=code id_token`) and, on a person's first authorization of the app, `user` (their name and email, only what was asked). Any http(s) redirect_uri is accepted, where Apple requires https on a registered domain (never localhost).",
    "Id tokens: `iss` is the fake's own address (`<address>/apple`, as its discovery document says) rather than `https://appleid.apple.com`, so point your library's issuer and keys address at it; a library that hard-codes appleid.apple.com cannot be pointed at the fake. Claims: `aud`, `sub` (Apple's `000000.<hex>.0000` shape, per team), `email`, `email_verified`, `is_private_email` (only when true), `nonce`, `nonce_supported`, `auth_time`, `at_hash` from the token endpoint, `c_hash` in the hybrid flow, and `real_user_status` only on the first authorization. Booleans are JSON booleans (Apple's docs allow strings too).",
    "Signed RS256 with a key made from the sandbox's secret key (stable across restarts); /auth/keys lists every sandbox's key, as Apple lists all of its keys at one address.",
    "Errors are Apple's `{ \"error\": \"...\" }` with status 400: `invalid_client` (bad client_id or client_secret, or a redirect_uri that is not the one in the sign-in link, as Apple documents), `invalid_grant` (unknown, used or expired code; a wrong PKCE verifier), `invalid_request` (a missing parameter), `unsupported_grant_type`, `invalid_scope` (client_credentials without scope=user.migration). Codes last five minutes and work once.",
    "PKCE: Apple does not document it; when the sign-in link carries `code_challenge`, the exchange must bring the matching `code_verifier` here.",
    "Server-to-server notifications (`email-disabled`, `email-enabled`, `consent-revoked`, `account-deleted`, the names in Apple's current docs) are triggers. They go to Apple's \"Webhooks go to\" address as `{ \"payload\": \"<JWS>\" }`, the JWS signed with the same key as id tokens, its `events` claim an object as Apple's current docs show it (older notifications carried a JSON string). Revoking a refresh token or `consent-revoked` ends the person's authorization: their next sign-in sends `user` again.",
    "Not covered: Sign in with Apple JS's popup mode, native (on-device) sign-in, the team-transfer API (client_credentials only gives a token), choosing to hide or share an email on the card (each fake person has a fixed choice), private email relay sending.",
  ],
});

