import microsoftPlugin from "@emulators/microsoft";
import { defineApp, json, lkOf, type AppDefinition, type Lk } from "../../define-app.js";
import { emulateState } from "../../emulate-adapter.js";
import { dataPanel, foldBasicClient, mountPlugin, withBody } from "../kit.js";
import { aadError, aadPage, discoveryRoutes, extendEntra, MSG, resolveTenant, TENANT_HEADER } from "./entra.js";
import { extendGraph, graphCode, graphError } from "./graph.js";
import { CONSUMERS_TENANT, microsoftClientId, microsoftTenantId, TENANT_DOMAIN, TENANT_NAME } from "./ids.js";
import { knownSandboxes, noteSandboxes } from "./oidc-kit.js";
import { DEFAULT_LOGIN, seedUsers } from "./seed.js";

export { microsoftClientId, microsoftTenantId } from "./ids.js";

const state = () => ({ ...emulateState() });
export type MicrosoftState = ReturnType<typeof state>;

/** Login addresses that may carry a tenant first: /{tenant}/oauth2/v2.0/token. */
const TENANTED = /^\/([^/]+)\/(oauth2\/v2\.0\/(?:authorize(?:\/callback)?|token|logout))$/;
const LOGIN = /^\/oauth2\/v2\.0\/(authorize(\/callback)?|token|logout)$/;
const BROWSER = /^(\/[^/]+)?\/oauth2\/v2\.0\/(authorize(\/callback)?|logout)$/;
const PUBLIC_DOC = /^(\/[^/]+)?(\/v2\.0\/\.well-known\/openid-configuration|\/discovery\/v2\.0\/keys)$|^\/\.well-known\/openid-configuration$/;

const subPath = (url: string) => new URL(url).pathname.replace(/^\/microsoft(?=\/|$)/, "") || "/";

const open: NonNullable<AppDefinition["open"]> = {
  match(method, path) {
    if ((method === "GET" || method === "POST") && BROWSER.test(path)) return true;
    if (method === "POST" && (/^(\/[^/]+)?\/oauth2\/v2\.0\/token$/.test(path) || /^\/[^/]+\/oauth2\/token$/.test(path))) return true;
    return method === "GET" && PUBLIC_DOC.test(path);
  },
  sandboxId({ path, query, form, sandboxes }) {
    noteSandboxes(sandboxes);
    const cid = query.get("client_id") ?? form.client_id;
    if (cid) {
      const hit = sandboxes.find((s) => microsoftClientId(s.publicKey) === cid);
      if (hit) return hit.id;
    }
    // a tenant id in the address names the sandbox
    const seg = path.split("/")[1]?.toLowerCase() ?? "";
    const byTenant = sandboxes.find((s) => microsoftTenantId(s.publicKey) === seg);
    if (byTenant) return byTenant.id;
    // The discovery and keys documents, the logout page and `common`'s addresses say nothing about which sandbox; they
    // are the same for every sandbox (the keys document lists every sandbox's key), so the main one answers.
    if (!cid && (PUBLIC_DOC.test(path) || /\/logout$/.test(path))) return (sandboxes.find((s) => s.id === "main") ?? sandboxes[0])?.id ?? null;
    return null;
  },
};

const isLookalykeRefusal = (m: string) => /^(Invalid API key|No API key)/.test(m);

/**
 * Microsoft: "Sign in with Microsoft" through Microsoft Entra ID's v2.0 endpoints (OAuth 2.0 / OpenID Connect: the
 * authorization code flow with PKCE, the hybrid flow, client credentials, refresh tokens, discovery and keys) and the
 * part of Microsoft Graph sign-in apps read (/me, /users). Built on emulate's Microsoft plugin; see entra.ts for what
 * Lookalyke adds and why.
 *
 * For MSAL: authority `<address>/microsoft/<tenant>` (needs HTTPS), `knownAuthorities:
 * [<host>]`, client id and secret from Connect. Graph: `<address>/microsoft/v1.0`.
 */
export default defineApp<MicrosoftState>({
  id: "microsoft",
  name: "Microsoft",
  path: "/microsoft",
  category: "Sign-in",
  // Graph takes the access token as a Bearer token; the token endpoint also takes client_secret_basic.
  auth: [{ kind: "bearer" }, { kind: "basic-pass" }],
  async error(status, message, c) {
    const path = subPath(c.req.url);
    if (/^\/(v1\.0|oidc)\//.test(path)) {
      if (isLookalykeRefusal(message)) return graphError(401, "InvalidAuthenticationToken", message.startsWith("No API key") ? "Access token is empty." : "Access token validation failure. Invalid audience.", c.req.header("client-request-id"));
      return graphError(status, graphCode(status), message, c.req.header("client-request-id"));
    }
    const cid = new URL(c.req.url).searchParams.get("client_id") ?? (await formOf(c)).client_id ?? basicUser(c.req.header("authorization"));
    if (BROWSER.test(path) && c.req.method === "GET") {
      if (isLookalykeRefusal(message)) return aadPage(400, 700016, MSG.unknownClient(cid ?? ""));
      return aadPage(status, status === 404 ? 90002 : 90033, message);
    }
    if (isLookalykeRefusal(message)) {
      // a client id that belongs to a sandbox, with a secret that doesn't: AADSTS7000215; an id nobody has: AADSTS700016
      const known = cid && knownSandboxes().some((s) => microsoftClientId(s.publicKey) === cid);
      return known ? aadError(401, "invalid_client", 7000215, MSG.badSecret(cid!), c.req.header("client-request-id")) : aadError(400, "unauthorized_client", 700016, MSG.unknownClient(cid ?? ""), c.req.header("client-request-id"));
    }
    if (status === 429) return aadError(429, "temporarily_unavailable", 90055, `There are too many incoming requests. (${message})`, c.req.header("client-request-id"));
    if (status >= 500) return aadError(status, status === 503 ? "temporarily_unavailable" : "server_error", status === 503 ? 90006 : 50000, `${status === 503 ? "The service is temporarily unavailable." : "There's an issue with the sign-in service."} (${message})`, c.req.header("client-request-id"));
    if (status === 401) return aadError(401, "invalid_client", 7000215, `Invalid client secret provided. (${message})`, c.req.header("client-request-id"));
    return aadError(status, "invalid_request", 90023, `The authentication service request is not valid. (${message})`, c.req.header("client-request-id"));
  },
  state,
  open,
  publicKeyAllows: () => false,
  describe: ({ method, path, status }) => {
    if (method === "GET" && /^\/oauth2\/v2\.0\/logout$/.test(path)) return { title: "Sign out", sentence: "Signed the browser out of the fake Microsoft sign-in" };
    if (status === 404) return { title: "Not found", sentence: `Microsoft has no ${path} here`, attention: true };
    return undefined;
  },
  routes(app) {
    discoveryRoutes(app, (c) => lkOf(c));
    mountPlugin(app, {
      plugin: microsoftPlugin,
      rateLimit: false,
      // the sandbox's secret key, sent to Graph as a Bearer token, acts as Dana
      user: { login: DEFAULT_LOGIN, id: 1, scopes: ["User.Read"] },
      seed: (store, _baseUrl, lk) => seedUsers(store, microsoftTenantId(lk.sandbox.publicKey)),
      persistTokens: true,
      // Tokens handed out are `lkt_<sandbox>_...` (so Graph finds the sandbox from them); the token route wraps them
      // itself (a JWT for the app's own API is not wrapped), and this swaps them back on the way in.
      wrapTokens: { paths: /^(?!)/ },
      extend: (parts) => {
        extendEntra(parts);
        extendGraph(parts);
      },
      around: async (req, lk: Lk<MicrosoftState>, run) => {
        const url = new URL(req.url);
        let path = url.pathname;
        // What the plugin has that Entra doesn't: a token revocation endpoint (Entra revokes through Graph's
        // revokeSignInSessions) and emulate's own pages.
        if (path === "/oauth2/v2.0/revoke" || path.startsWith("/_emulate") || /^\/[^/]+\/oauth2\/v2\.0\/revoke$/.test(path)) return json({ error: "Not Found" }, 404);
        let tenant = "common";
        const m = TENANTED.exec(path);
        if (m) {
          tenant = m[1]!;
          path = `/${m[2]}`;
        }
        if (m && !resolveTenant(lk.sandbox.publicKey, tenant)) {
          lk.note({ sentence: `Turned away a Microsoft sign-in for tenant ${tenant}: there is no such tenant in this sandbox (use common, organizations, consumers, ${TENANT_DOMAIN} or the tenant id from Connect)`, title: "Sign-in", attention: true });
          return /authorize|logout/.test(path) && req.method === "GET" ? aadPage(400, 90002, MSG.tenant(tenant)) : aadError(400, "invalid_request", 90002, MSG.tenant(tenant), req.headers.get("client-request-id"));
        }
        let next = req;
        // The v1.0 token endpoint (`/{tenant}/oauth2/token` with `resource=`): the plugin turns it into a v2.0 request
        // but sends that to an address that misses the app's path, so it is done here the same way.
        const v1 = req.method === "POST" ? /^\/([^/]+)\/oauth2\/token$/.exec(path) : null;
        if (v1) {
          if (!resolveTenant(lk.sandbox.publicKey, v1[1]!)) return aadError(400, "invalid_request", 90002, MSG.tenant(v1[1]!), req.headers.get("client-request-id"));
          const p = new URLSearchParams(await req.text());
          const resource = p.get("resource");
          if (resource && !p.get("scope")) p.set("scope", `${resource.replace(/\/+$/, "")}/.default`);
          p.delete("resource");
          path = "/oauth2/v2.0/token";
          const h = new Headers(req.headers);
          h.set("content-type", "application/x-www-form-urlencoded");
          h.set(TENANT_HEADER, v1[1]!);
          h.delete("content-length");
          return run(await foldBasicClient(new Request(new URL(path, url).toString(), { method: "POST", headers: h, body: p.toString() })));
        }
        if (m || LOGIN.test(path)) {
          const h = new Headers(req.headers);
          h.set(TENANT_HEADER, tenant);
          const body = req.method === "GET" ? null : await req.text();
          next = new Request(new URL(path + url.search, url).toString(), { method: req.method, headers: h, body });
          if (path === "/oauth2/v2.0/token") next = await foldBasicClient(next);
        } else if (req.headers.has(TENANT_HEADER)) next = withBody(req, req.method === "GET" ? null : await req.text(), undefined, [TENANT_HEADER]);
        return run(next);
      },
    });
  },
  data: dataPanel([
    {
      id: "people",
      label: "People",
      key: "microsoft.users",
      map: (u) => ({ id: u.oid, primary: u.name, secondary: u.preferred_username, meta: u.account === "personal" ? "personal Microsoft account" : `${u.job_title ?? "work account"} · ${TENANT_NAME}`, tone: u.account === "personal" ? "muted" : "ok" }),
    },
  ]),
  notes: [
    "Connect gives a client id (a GUID made from the sandbox's public key), the client secret (the sandbox's secret key) and the tenant id (a GUID made from the public key). The authority is `<address>/microsoft/<tenant>`, tenant = `common`, `organizations`, `consumers`, the tenant id, or `maplecrew.example`; another tenant is AADSTS90002.",
    "Needs HTTPS. Give MSAL `knownAuthorities: [\"<host>\"]` so it skips Microsoft's instance discovery.",
    "The `common` and `organizations` discovery documents have `{tenantid}` in the issuer, as Microsoft's do, so a library that checks the issuer must use the tenant-specific authority (also as with Microsoft). Id tokens carry the user's own tenant in `iss` and `tid`: the fake Maple Crew tenant for work accounts, Microsoft's consumers tenant (9188040d-6c67-4c5b-b112-36a304b66dad) for the personal one.",
    "`organizations` and the tenant itself sign in only the work accounts (dana@, alex@, priya@maplecrew.example); `consumers` only the personal account (sam.okafor@example.com); `common` either.",
    "Id tokens are v2.0 (`ver`, `iss`, `aud`, `tid`, `sub` (pairwise per app), `oid` and `preferred_username` and `name` with `profile`, `email` with `email`, `nonce`, `iat`, `nbf`, `exp`, `c_hash` in the hybrid flow), signed RS256 with a key derived from the sandbox's secret key, so it stays the same across restarts. The keys document of a tenant lists its key; `common`'s lists every sandbox's.",
    "Access tokens for Microsoft Graph are tokens only this fake reads (Microsoft's own Graph tokens are not meant to be read by apps); a token for your own API (`api://<client id>/...` or `<client id>/.default`) is a v2.0 JWT your API can verify against the keys document. A refresh token is given only with `offline_access`, and an old refresh token keeps working after it is used, as Entra documents.",
    "Any http(s) or app-scheme redirect_uri is accepted (a sandbox has no app registration); the exchange must repeat it exactly. A sign-in that used PKCE may be redeemed without the client secret (a public client); every other exchange needs it.",
    "Errors are Entra's shape (`error`, `error_description` starting with the AADSTS code, `error_codes`, `timestamp`, `trace_id`, `correlation_id`, `error_uri`): AADSTS7000215 wrong secret, AADSTS7000218 no secret, AADSTS700016 unknown client, AADSTS54005 code already used, AADSTS9002313 a code or refresh token never issued, AADSTS70008 expired code, AADSTS501481 wrong PKCE verifier, AADSTS50173 revoked refresh token, AADSTS70011 bad client-credentials scope. Stand-ins: AADSTS50011 for a token request whose redirect_uri differs from the sign-in's (Entra does not document which code it uses there), AADSTS90023 for a response_mode that doesn't fit, AADSTS700054 for a response_type other than code or code id_token.",
    "Graph: `<address>/microsoft/v1.0`. GET /me, GET /users, GET /users/{id or userPrincipalName} with Graph's default properties and `$select`, POST /me/revokeSignInSessions and /users/{id}/revokeSignInSessions (which revoke refresh tokens). Graph's errors are `{ error: { code, message, innerError } }`. The sandbox's secret key as a Bearer token reads Graph as Dana. Permissions (scopes, app roles) are not checked on Graph.",
    "Not covered: Outlook mail, calendar, contacts, OneDrive and the rest of Graph; the device code, on-behalf-of, ROPC and certificate (client_assertion) grants; the v1.0 endpoint's own answer shape (`/{tenant}/oauth2/token` with `resource=` is answered as a v2.0 request for `<resource>/.default`); app roles, groups and optional claims; consent prompts and conditional access; the plugin's /oauth2/v2.0/revoke (Entra has none) is not served.",
  ],
});

async function formOf(c: any): Promise<Record<string, string>> {
  if (c.req.method === "GET") return {};
  try {
    const t = await c.req.text();
    return (c.req.header("content-type") ?? "").includes("json") ? JSON.parse(t) : Object.fromEntries(new URLSearchParams(t));
  } catch {
    return {};
  }
}

function basicUser(h: string | undefined): string | undefined {
  const m = /^Basic\s+(.+)$/i.exec(h ?? "");
  if (!m) return undefined;
  const dec = Buffer.from(m[1]!, "base64").toString("utf8");
  const i = dec.indexOf(":");
  return i < 0 ? undefined : decodeURIComponent(dec.slice(0, i));
}

export const CONSUMERS = CONSUMERS_TENANT;
