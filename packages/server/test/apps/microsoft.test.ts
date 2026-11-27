import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ConfidentialClientApplication, type INetworkModule } from "@azure/msal-node";
import { createRemoteJWKSet, decodeJwt, decodeProtectedHeader, jwtVerify } from "jose";
import * as oidc from "openid-client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import msApp from "../../src/apps/microsoft/index.js";
import { microsoftClientId, microsoftTenantId } from "../../src/apps/microsoft/ids.js";
import { dropEmulators } from "../../src/emulate-adapter.js";
import { startTestServer } from "../helpers.js";
import type { RunningServer } from "../../src/index.js";

let srv: RunningServer;
const base = () => `${srv.url}/microsoft`;
const clientId = () => microsoftClientId(srv.sandbox.publicKey);
const tenantId = () => microsoftTenantId(srv.sandbox.publicKey);
const secret = () => srv.sandbox.secretKey;
const rows = () => srv.core.activity(srv.sandbox.id, { appId: "microsoft" });
const sentences = () => rows().map((r) => r.sentence);
const REDIRECT = "http://localhost:3000/api/auth/callback/microsoft-entra-id";
const CONSUMERS = "9188040d-6c67-4c5b-b112-36a304b66dad";

/** Every form on a page: where it posts and its hidden fields. */
function forms(html: string): Array<{ action: string; fields: Record<string, string> }> {
  const dec = (s: string) => s.replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
  return [...html.matchAll(/<form method="post" action="([^"]*)">([\s\S]*?)<\/form>/g)].map((m) => ({
    action: dec(m[1]!),
    fields: Object.fromEntries([...m[2]!.matchAll(/<input type="hidden" name="([^"]*)" value="([^"]*)">/g)].map((x) => [dec(x[1]!), dec(x[2]!)])),
  }));
}

const form = (o: Record<string, string>) => ({ method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(o).toString() });
const pkce = () => {
  const verifier = crypto.randomBytes(32).toString("base64url");
  return { verifier, challenge: crypto.createHash("sha256").update(verifier).digest("base64url") };
};

interface SignIn {
  tenant?: string;
  email?: string;
  scope?: string;
  challenge?: string;
  mode?: string;
  responseType?: string;
  nonce?: string;
  state?: string;
}

/** The whole browser part: the sign-in link, the card, the card's form, and what comes back to the app. */
async function signIn(o: SignIn = {}): Promise<Record<string, string>> {
  const q = new URLSearchParams({ client_id: clientId(), response_type: o.responseType ?? "code", redirect_uri: REDIRECT, scope: o.scope ?? "openid profile email offline_access User.Read", state: o.state ?? "st-1" });
  if (o.mode) q.set("response_mode", o.mode);
  if (o.nonce) q.set("nonce", o.nonce);
  if (o.challenge) {
    q.set("code_challenge", o.challenge);
    q.set("code_challenge_method", "S256");
  }
  const page = await fetch(`${base()}/${o.tenant ?? tenantId()}/oauth2/v2.0/authorize?${q}`);
  expect(page.status).toBe(200);
  const html = await page.text();
  const card = forms(html).find((f) => f.fields.email === (o.email ?? "dana@maplecrew.example"));
  if (!card) throw new Error(`no card for ${o.email}: ${html.slice(0, 300)}`);
  const back = await fetch(card.action, { ...form(card.fields), redirect: "manual" });
  if (back.status === 302) {
    const loc = new URL(back.headers.get("location")!);
    return Object.fromEntries(loc.hash ? new URLSearchParams(loc.hash.slice(1)) : loc.searchParams);
  }
  const posted = forms(await back.text());
  expect(posted[0]!.action).toBe(REDIRECT);
  return posted[0]!.fields;
}

const token = (body: Record<string, string>, headers: Record<string, string> = {}) => fetch(`${base()}/${tenantId()}/oauth2/v2.0/token`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", ...headers }, body: new URLSearchParams(body).toString() });
const exchange = (code: string, extra: Record<string, string> = {}) => token({ client_id: clientId(), client_secret: secret(), grant_type: "authorization_code", code, redirect_uri: REDIRECT, ...extra });

beforeAll(async () => {
  srv = await startTestServer({ apps: ["microsoft"] });
});
afterAll(async () => {
  await srv.stop();
});

describe("Microsoft: discovery and keys", () => {
  it("a tenant's discovery document names the fake's own issuer and tenant-scoped endpoints", async () => {
    const r = await fetch(`${base()}/${tenantId()}/v2.0/.well-known/openid-configuration`);
    expect(r.status).toBe(200);
    const d = (await r.json()) as any;
    expect(d.issuer).toBe(`${base()}/${tenantId()}/v2.0`);
    expect(d.authorization_endpoint).toBe(`${base()}/${tenantId()}/oauth2/v2.0/authorize`);
    expect(d.token_endpoint).toBe(`${base()}/${tenantId()}/oauth2/v2.0/token`);
    expect(d.jwks_uri).toBe(`${base()}/${tenantId()}/discovery/v2.0/keys`);
    expect(d.end_session_endpoint).toBe(`${base()}/${tenantId()}/oauth2/v2.0/logout`);
    expect(d.subject_types_supported).toEqual(["pairwise"]);
    expect(d.tenant_region_scope).toBe("NA");
    // the verified domain names the same tenant
    const byDomain = (await (await fetch(`${base()}/maplecrew.example/v2.0/.well-known/openid-configuration`)).json()) as any;
    expect(byDomain.issuer).toBe(d.issuer);
  });

  it("common and organizations carry the {tenantid} placeholder, consumers Microsoft's own tenant, as Microsoft's do", async () => {
    for (const t of ["common", "organizations"]) {
      const d = (await (await fetch(`${base()}/${t}/v2.0/.well-known/openid-configuration`)).json()) as any;
      expect(d.issuer).toBe(`${base()}/{tenantid}/v2.0`);
      expect(d.token_endpoint).toBe(`${base()}/${t}/oauth2/v2.0/token`);
      expect(d.tenant_region_scope).toBeNull();
    }
    const c = (await (await fetch(`${base()}/consumers/v2.0/.well-known/openid-configuration`)).json()) as any;
    expect(c.issuer).toBe(`${base()}/${CONSUMERS}/v2.0`);
    // what the plugin served without a tenant still answers (as common)
    const plain = (await (await fetch(`${base()}/.well-known/openid-configuration`)).json()) as any;
    expect(plain.issuer).toBe(`${base()}/{tenantid}/v2.0`);
  });

  it("a tenant nobody has is AADSTS90002, in Entra's error shape", async () => {
    const r = await fetch(`${base()}/11111111-2222-4333-8444-555555555555/v2.0/.well-known/openid-configuration`, { headers: { "client-request-id": "0b0c0d0e-1111-4222-8333-944445555666" } });
    expect(r.status).toBe(400);
    const j = (await r.json()) as any;
    expect(j).toMatchObject({ error: "invalid_tenant", error_codes: [90002], correlation_id: "0b0c0d0e-1111-4222-8333-944445555666", trace_id: expect.stringMatching(/^[0-9a-f-]{36}$/), timestamp: expect.stringMatching(/^\d{4}-\d\d-\d\d \d\d:\d\d:\d\dZ$/), error_uri: "https://login.microsoftonline.com/error?code=90002" });
    expect(j.error_description).toMatch(/^AADSTS90002: Tenant '11111111-2222-4333-8444-555555555555' not found/);
  });

  it("the keys document is RS256 keys shaped like Entra's, the same on every call", async () => {
    const a = (await (await fetch(`${base()}/${tenantId()}/discovery/v2.0/keys`)).json()) as any;
    expect(a.keys).toHaveLength(1);
    expect(a.keys[0]).toMatchObject({ kty: "RSA", use: "sig", kid: expect.stringMatching(/^[\w-]{27}$/), e: "AQAB", issuer: `${base()}/${tenantId()}/v2.0` });
    expect(a.keys[0].x5t).toBe(a.keys[0].kid);
    expect(Buffer.from(a.keys[0].n, "base64url").length).toBe(256);
    const b = (await (await fetch(`${base()}/${tenantId()}/discovery/v2.0/keys`)).json()) as any;
    expect(b.keys[0].n).toBe(a.keys[0].n);
    const common = (await (await fetch(`${base()}/common/discovery/v2.0/keys`)).json()) as any;
    expect(common.keys.map((k: any) => k.kid)).toContain(a.keys[0].kid);
    expect(sentences()).toContain("Sent Microsoft's public signing keys for id tokens");
  });
});

describe("Microsoft: signing in through the browser", () => {
  it("authorize -> Lookalyke's card -> code -> tokens; the id token verifies against the keys document", async () => {
    const { verifier, challenge } = pkce();
    const page = await (await fetch(`${base()}/${tenantId()}/oauth2/v2.0/authorize?${new URLSearchParams({ client_id: clientId(), response_type: "code", redirect_uri: REDIRECT, scope: "openid profile email offline_access User.Read", state: "s" })}`)).text();
    expect(page).toContain("fake Microsoft sign-in");
    expect(page).toContain("Not the real thing");
    expect(page).not.toContain("emulate");
    expect(page).not.toContain(secret());
    // only the tenant's work accounts
    expect(forms(page).map((f) => f.fields.email)).toEqual(["dana@maplecrew.example", "alex@maplecrew.example", "priya@maplecrew.example"]);

    const back = await signIn({ challenge, nonce: "n-0S6_WzA2Mj", state: "xyz" });
    expect(back.state).toBe("xyz");
    expect(back.code).toBeTruthy();
    expect(back.session_state).toMatch(/^[0-9a-f-]{36}$/);
    const r = await exchange(back.code!, { code_verifier: verifier });
    expect(r.status).toBe(200);
    expect(r.headers.get("cache-control")).toContain("no-store");
    const t = (await r.json()) as any;
    expect(Object.keys(t).sort()).toEqual(["access_token", "expires_in", "ext_expires_in", "id_token", "refresh_token", "scope", "token_type"]);
    expect(t).toMatchObject({ token_type: "Bearer", expires_in: 3599, ext_expires_in: 3599 });
    expect(t.access_token).toMatch(/^lkt_main_/);
    expect(t.refresh_token).toMatch(/^lkt_main_/);

    const doc = (await (await fetch(`${base()}/${tenantId()}/v2.0/.well-known/openid-configuration`)).json()) as any;
    const { payload, protectedHeader } = await jwtVerify(t.id_token, createRemoteJWKSet(new URL(doc.jwks_uri)), { issuer: doc.issuer, audience: clientId() });
    expect(protectedHeader).toMatchObject({ alg: "RS256", typ: "JWT" });
    expect(payload).toMatchObject({ ver: "2.0", iss: `${base()}/${tenantId()}/v2.0`, aud: clientId(), tid: tenantId(), name: "Dana Whitfield", preferred_username: "dana@maplecrew.example", email: "dana@maplecrew.example", nonce: "n-0S6_WzA2Mj" });
    expect(payload.oid).toMatch(/^[0-9a-f-]{36}$/);
    expect(payload.sub).toMatch(/^[\w-]{43}$/);
    expect(payload.nbf).toBe(payload.iat);
    expect(payload.exp! - payload.iat!).toBe(3600);
    expect(sentences()).toContain("dana@maplecrew.example signed in on the fake Microsoft card");
    expect(sentences().some((s) => s.startsWith("Signed in dana@maplecrew.example with Microsoft (Graph token, refresh token)"))).toBe(true);
  });

  it("form_post and the hybrid flow (code id_token): the card posts code, id_token and state to the app, with c_hash", async () => {
    const back = await signIn({ mode: "form_post", responseType: "code id_token", nonce: "abc", email: "alex@maplecrew.example" });
    expect(Object.keys(back).sort()).toEqual(["code", "id_token", "session_state", "state"]);
    const claims = decodeJwt(back.id_token!);
    expect(claims).toMatchObject({ nonce: "abc", preferred_username: "alex@maplecrew.example", c_hash: crypto.createHash("sha256").update(back.code!).digest().subarray(0, 16).toString("base64url") });
    // the hybrid flow defaults to the fragment
    const frag = await signIn({ responseType: "code id_token", nonce: "n2" });
    expect(frag.id_token).toBeTruthy();
  });

  it("only what was asked for: no refresh token without offline_access, no id token without openid, email only with email", async () => {
    const back = await signIn({ scope: "openid profile User.Read" });
    const t = (await (await exchange(back.code!)).json()) as any;
    expect(t.refresh_token).toBeUndefined();
    expect(decodeJwt(t.id_token).email).toBeUndefined();
    const bare = await signIn({ scope: "User.Read" });
    const t2 = (await (await exchange(bare.code!)).json()) as any;
    expect(t2.id_token).toBeUndefined();
    expect(t2.access_token).toBeTruthy();
  });

  it("tenants decide who may sign in: consumers shows only the personal account, organizations only work accounts", async () => {
    const card = async (t: string) => forms(await (await fetch(`${base()}/${t}/oauth2/v2.0/authorize?${new URLSearchParams({ client_id: clientId(), response_type: "code", redirect_uri: REDIRECT, scope: "openid profile" })}`)).text()).map((f) => f.fields.email);
    expect(await card("consumers")).toEqual(["sam.okafor@example.com"]);
    expect(await card("organizations")).not.toContain("sam.okafor@example.com");
    expect((await card("common")).length).toBe(4);
    const back = await signIn({ tenant: "common", email: "sam.okafor@example.com", scope: "openid profile email" });
    const t = (await (await exchange(back.code!)).json()) as any;
    const claims = decodeJwt(t.id_token);
    expect(claims).toMatchObject({ tid: CONSUMERS, iss: `${base()}/${CONSUMERS}/v2.0`, preferred_username: "sam.okafor@example.com" });
    expect(String(claims.oid)).toMatch(/^00000000-0000-0000-/);
    // the consumers keys document verifies it too
    await jwtVerify(t.id_token, createRemoteJWKSet(new URL(`${base()}/consumers/discovery/v2.0/keys`)), { issuer: `${base()}/${CONSUMERS}/v2.0`, audience: clientId() });
  });

  it("the card refuses an unknown client, no redirect address, a bad one, and a tenant that doesn't exist", async () => {
    const q = (o: Record<string, string>) => new URLSearchParams({ response_type: "code", scope: "openid", ...o });
    const unknown = await fetch(`${base()}/common/oauth2/v2.0/authorize?${q({ client_id: "00000000-1111-4222-8333-444444444444", redirect_uri: REDIRECT })}`);
    expect(unknown.status).toBe(400);
    expect(await unknown.text()).toContain("AADSTS700016: Application with identifier &#39;00000000-1111-4222-8333-444444444444&#39; was not found");
    const none = await fetch(`${base()}/${tenantId()}/oauth2/v2.0/authorize?${q({ client_id: clientId() })}`);
    expect(await none.text()).toContain("AADSTS900971");
    const js = await fetch(`${base()}/${tenantId()}/oauth2/v2.0/authorize?${q({ client_id: clientId(), redirect_uri: "javascript:alert(1)" })}`);
    expect(await js.text()).toContain("AADSTS50011");
    const t = await fetch(`${base()}/contoso.example/oauth2/v2.0/authorize?${q({ client_id: clientId(), redirect_uri: REDIRECT })}`);
    expect(t.status).toBe(400);
    expect(await t.text()).toContain("AADSTS90002");
    // a response type Lookalyke doesn't answer goes back to the app as an error
    const implicit = await fetch(`${base()}/${tenantId()}/oauth2/v2.0/authorize?${q({ client_id: clientId(), redirect_uri: REDIRECT, response_type: "token", state: "q" })}`, { redirect: "manual" });
    const loc = new URL(implicit.headers.get("location")!);
    expect(loc.searchParams.get("error")).toBe("unsupported_response_type");
    expect(loc.searchParams.get("state")).toBe("q");
    // prompt=none: nobody is signed in
    const silent = await fetch(`${base()}/${tenantId()}/oauth2/v2.0/authorize?${q({ client_id: clientId(), redirect_uri: REDIRECT, prompt: "none" })}`, { redirect: "manual" });
    expect(new URL(silent.headers.get("location")!).searchParams.get("error")).toBe("login_required");
  });
  it("signing out sends the browser back to a safe post_logout_redirect_uri, with its state", async () => {
    const r = await fetch(`${base()}/${tenantId()}/oauth2/v2.0/logout?post_logout_redirect_uri=${encodeURIComponent("http://localhost:3000/bye")}&state=z`, { redirect: "manual" });
    expect(r.status).toBe(302);
    expect(r.headers.get("location")).toBe("http://localhost:3000/bye?state=z");
    const unsafe = await fetch(`${base()}/common/oauth2/v2.0/logout?post_logout_redirect_uri=javascript:alert(1)`, { redirect: "manual" });
    expect(unsafe.status).toBe(200);
    expect(await unsafe.text()).toContain("You signed out of your account");
  });
});

describe("Microsoft: the token endpoint refuses in Entra's shape", () => {
  const expectAad = async (r: Response, status: number, error: string, code: number) => {
    expect(r.status).toBe(status);
    const j = (await r.json()) as any;
    expect(j.error).toBe(error);
    expect(j.error_codes).toEqual([code]);
    expect(j.error_description).toMatch(new RegExp(`^AADSTS${code}: `));
    expect(Object.keys(j).sort()).toEqual(["correlation_id", "error", "error_codes", "error_description", "error_uri", "timestamp", "trace_id"]);
    return j;
  };

  it("a wrong client secret is AADSTS7000215 (401 invalid_client), body or Basic", async () => {
    const back = await signIn();
    const j = await expectAad(await exchange(back.code!, { client_secret: "not-the-secret" }), 401, "invalid_client", 7000215);
    expect(j.error_description).toContain(`for a secret added to app '${clientId()}'`);
    expect(sentences()).toContain("Refused a Microsoft token request: the client secret is not this sandbox's secret key");
    // client_secret_basic with the right secret works; with a wrong one it is the same refusal
    const ok = await token({ grant_type: "authorization_code", code: back.code!, redirect_uri: REDIRECT }, { authorization: `Basic ${Buffer.from(`${clientId()}:${secret()}`).toString("base64")}` });
    expect(ok.status).toBe(200);
    await expectAad(await token({ grant_type: "client_credentials", scope: "https://graph.microsoft.com/.default" }, { authorization: `Basic ${Buffer.from(`${clientId()}:lk_secret_ffffffffffffffff`).toString("base64")}` }), 401, "invalid_client", 7000215);
  });

  it("an unknown client is AADSTS700016; no secret AADSTS7000218; an unknown grant AADSTS70003", async () => {
    await expectAad(await token({ client_id: "00000000-1111-4222-8333-444444444444", client_secret: secret(), grant_type: "client_credentials", scope: "https://graph.microsoft.com/.default" }), 400, "unauthorized_client", 700016);
    const back = await signIn();
    await expectAad(await token({ client_id: clientId(), grant_type: "authorization_code", code: back.code!, redirect_uri: REDIRECT }), 401, "invalid_client", 7000218);
    await expectAad(await token({ client_id: clientId(), client_secret: secret(), grant_type: "password" }), 400, "unsupported_grant_type", 70003);
    await expectAad(await token({ client_id: clientId(), client_secret: secret() }), 400, "invalid_request", 900144);
    // through `common`, a client id no sandbox has is refused before any sandbox is found: still AADSTS700016
    await expectAad(await fetch(`${base()}/common/oauth2/v2.0/token`, form({ client_id: "00000000-1111-4222-8333-444444444444", client_secret: "x", grant_type: "client_credentials", scope: "https://graph.microsoft.com/.default" })), 400, "unauthorized_client", 700016);
    // the v1.0 endpoint (resource=) goes through the same checks
    const v1 = await fetch(`${base()}/${tenantId()}/oauth2/token`, form({ client_id: clientId(), client_secret: secret(), grant_type: "client_credentials", resource: "https://graph.microsoft.com" }));
    expect(v1.status).toBe(200);
    expect(((await v1.json()) as any).access_token).toMatch(/^lkt_main_/);
  });

  it("codes: used (AADSTS54005), never issued (AADSTS9002313), redirect mismatch (AADSTS50011)", async () => {
    const back = await signIn();
    expect((await exchange(back.code!)).status).toBe(200);
    await expectAad(await exchange(back.code!), 400, "invalid_grant", 54005);
    await expectAad(await exchange("not-a-code"), 400, "invalid_grant", 9002313);
    const again = await signIn();
    await expectAad(await exchange(again.code!, { redirect_uri: "http://localhost:3000/elsewhere" }), 400, "invalid_grant", 50011);
  });

  it("PKCE: a wrong verifier is AADSTS501481, a missing one AADSTS900144; a public client may redeem with PKCE and no secret", async () => {
    const { verifier, challenge } = pkce();
    const back = await signIn({ challenge });
    await expectAad(await exchange(back.code!, { code_verifier: "x".repeat(43) }), 400, "invalid_grant", 501481);
    await expectAad(await exchange(back.code!), 400, "invalid_request", 900144);
    const r = await token({ client_id: clientId(), grant_type: "authorization_code", code: back.code!, redirect_uri: REDIRECT, code_verifier: verifier });
    expect(r.status).toBe(200);
    const t = (await r.json()) as any;
    // ...and its refresh token works without a secret too
    const refreshed = await token({ client_id: clientId(), grant_type: "refresh_token", refresh_token: t.refresh_token });
    expect(refreshed.status).toBe(200);
    expect(sentences()).toContain("Refused a Microsoft token request: the PKCE code verifier is wrong");
  });
});

describe("Microsoft: refresh tokens and revoking", () => {
  it("a refresh token gives new tokens and stays usable (Entra does not revoke it on use); revokeSignInSessions ends it with AADSTS50173", async () => {
    const back = await signIn();
    const t = (await (await exchange(back.code!)).json()) as any;
    const r1 = (await (await token({ client_id: clientId(), client_secret: secret(), grant_type: "refresh_token", refresh_token: t.refresh_token })).json()) as any;
    expect(r1.access_token).toMatch(/^lkt_main_/);
    expect(r1.refresh_token).not.toBe(t.refresh_token);
    expect(decodeJwt(r1.id_token).preferred_username).toBe("dana@maplecrew.example");
    expect((await token({ client_id: clientId(), client_secret: secret(), grant_type: "refresh_token", refresh_token: t.refresh_token })).status).toBe(200);
    // the new access token reads Graph
    expect((await fetch(`${base()}/v1.0/me`, { headers: { authorization: `Bearer ${r1.access_token}` } })).status).toBe(200);

    const rev = await fetch(`${base()}/v1.0/me/revokeSignInSessions`, { method: "POST", headers: { authorization: `Bearer ${r1.access_token}` } });
    expect(rev.status).toBe(200);
    expect(await rev.json()).toEqual({ "@odata.context": `${base()}/v1.0/$metadata#Edm.Boolean`, value: true });
    const dead = await token({ client_id: clientId(), client_secret: secret(), grant_type: "refresh_token", refresh_token: r1.refresh_token });
    expect(dead.status).toBe(400);
    expect(((await dead.json()) as any).error_codes).toEqual([50173]);
    const junk = await token({ client_id: clientId(), client_secret: secret(), grant_type: "refresh_token", refresh_token: "junk-token" });
    expect(((await junk.json()) as any).error_codes).toEqual([9002313]);
    expect(sentences().some((s) => /^Revoked dana@maplecrew\.example's Microsoft sign-in sessions \(\d+ refresh tokens?\)$/.test(s))).toBe(true);
  });

  it("emulate's own revoke endpoint, which Entra doesn't have, is not served", async () => {
    expect((await fetch(`${base()}/oauth2/v2.0/revoke`, { method: "POST", body: "token=x", headers: { authorization: `Bearer ${secret()}` } })).status).toBe(404);
  });
});

describe("Microsoft: client credentials", () => {
  it("a Graph token for the app, and a JWT for the app's own API that verifies against the keys document", async () => {
    const g = await token({ client_id: clientId(), client_secret: secret(), grant_type: "client_credentials", scope: "https://graph.microsoft.com/.default" });
    expect(g.status).toBe(200);
    const gj = (await g.json()) as any;
    expect(Object.keys(gj).sort()).toEqual(["access_token", "expires_in", "ext_expires_in", "token_type"]);
    // an app-only token reads /users but not /me
    expect((await fetch(`${base()}/v1.0/users`, { headers: { authorization: `Bearer ${gj.access_token}` } })).status).toBe(200);
    const me = await fetch(`${base()}/v1.0/me`, { headers: { authorization: `Bearer ${gj.access_token}` } });
    expect(me.status).toBe(400);
    expect(((await me.json()) as any).error.message).toBe("/me request is only valid with delegated authentication flow.");

    const own = (await (await token({ client_id: clientId(), client_secret: secret(), grant_type: "client_credentials", scope: `api://${clientId()}/.default` })).json()) as any;
    const { payload } = await jwtVerify(own.access_token, createRemoteJWKSet(new URL(`${base()}/${tenantId()}/discovery/v2.0/keys`)), { issuer: `${base()}/${tenantId()}/v2.0`, audience: clientId() });
    expect(payload).toMatchObject({ ver: "2.0", idtyp: "app", azp: clientId(), azpacr: "1", tid: tenantId() });
    expect(payload.oid).toBe(payload.sub);
    expect(sentences()).toContain("Gave the app a Microsoft token of its own (client credentials) for your own API");
  });

  it("a scope without /.default is AADSTS70011; an API nobody has AADSTS500011", async () => {
    const a = await token({ client_id: clientId(), client_secret: secret(), grant_type: "client_credentials", scope: "User.Read" });
    expect(((await a.json()) as any)).toMatchObject({ error: "invalid_scope", error_codes: [70011] });
    const b = await token({ client_id: clientId(), client_secret: secret(), grant_type: "client_credentials", scope: "api://someone-else/.default" });
    expect(((await b.json()) as any)).toMatchObject({ error: "invalid_resource", error_codes: [500011] });
  });

  it("a delegated token for the app's own API carries scp", async () => {
    const back = await signIn({ scope: `openid profile api://${clientId()}/access_as_user` });
    const t = (await (await exchange(back.code!)).json()) as any;
    const claims = decodeJwt(t.access_token);
    expect(claims).toMatchObject({ aud: clientId(), scp: "access_as_user", preferred_username: "dana@maplecrew.example", ver: "2.0" });
  });
});

describe("Microsoft Graph", () => {
  const graph = (p: string, tok = secret(), init: RequestInit = {}) => fetch(`${base()}${p}`, { ...init, headers: { authorization: `Bearer ${tok}`, ...(init.headers as any) } });

  it("/me has Graph's default properties in Graph's order", async () => {
    const back = await signIn({ email: "priya@maplecrew.example" });
    const t = (await (await exchange(back.code!)).json()) as any;
    const r = await graph("/v1.0/me", t.access_token);
    expect(r.status).toBe(200);
    const me = (await r.json()) as any;
    expect(Object.keys(me)).toEqual(["@odata.context", "businessPhones", "displayName", "givenName", "jobTitle", "mail", "mobilePhone", "officeLocation", "preferredLanguage", "surname", "userPrincipalName", "id"]);
    expect(me).toMatchObject({ "@odata.context": `${base()}/v1.0/$metadata#users/$entity`, displayName: "Priya Nair", givenName: "Priya", surname: "Nair", jobTitle: "Estimator", mail: "priya@maplecrew.example", mobilePhone: null, userPrincipalName: "priya@maplecrew.example", businessPhones: ["+1 555 010 0100"], preferredLanguage: "en-US" });
    expect(me.id).toBe(decodeJwt(t.id_token).oid);
    expect(sentences()).toContain("Read priya@maplecrew.example's Microsoft profile (Graph /me)");
  });

  it("$select, /users/{userPrincipalName}, /users/{id}, and the sandbox's key as Dana", async () => {
    const sel = (await (await graph("/v1.0/me?$select=displayName,mail")).json()) as any;
    expect(sel).toEqual({ "@odata.context": `${base()}/v1.0/$metadata#users(displayName,mail)/$entity`, displayName: "Dana Whitfield", mail: "dana@maplecrew.example" });
    const alex = (await (await graph("/v1.0/users/alex@maplecrew.example")).json()) as any;
    expect(alex.displayName).toBe("Alex Morgan");
    const byId = (await (await graph(`/v1.0/users/${alex.id}`)).json()) as any;
    expect(byId.userPrincipalName).toBe("alex@maplecrew.example");
    const list = (await (await graph("/v1.0/users")).json()) as any;
    expect(list["@odata.context"]).toBe(`${base()}/v1.0/$metadata#users`);
    expect(list.value.map((u: any) => u.userPrincipalName)).toEqual(["dana@maplecrew.example", "alex@maplecrew.example", "priya@maplecrew.example"]);
  });

  it("errors are Graph's: a bad token, nobody by that id, a path the fake lacks", async () => {
    const bad = await graph("/v1.0/me", "eyJhbGciOiJub25lIn0.e30.");
    expect(bad.status).toBe(401);
    const b = (await bad.json()) as any;
    expect(b).toEqual({ error: { code: "InvalidAuthenticationToken", message: expect.any(String), innerError: { date: expect.stringMatching(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d$/), "request-id": expect.stringMatching(/^[0-9a-f-]{36}$/), "client-request-id": expect.any(String) } } });
    const empty = await fetch(`${base()}/v1.0/me`);
    expect(((await empty.json()) as any).error).toMatchObject({ code: "InvalidAuthenticationToken", message: "Access token is empty." });
    const nobody = await graph("/v1.0/users/nobody@maplecrew.example", secret(), { headers: { "client-request-id": "abc-123" } });
    expect(nobody.status).toBe(404);
    const n = (await nobody.json()) as any;
    expect(n.error.code).toBe("Request_ResourceNotFound");
    expect(n.error.innerError["client-request-id"]).toBe("abc-123");
    const mail = await graph("/v1.0/me/messages");
    expect(mail.status).toBe(400);
    expect(((await mail.json()) as any).error.code).toBe("BadRequest");
  });
});

describe("Microsoft: Break things answers in each part's own format", () => {
  it("Errors on the token endpoint is Entra's shape; on Graph, Graph's", async () => {
    srv.core.setBehavior(srv.sandbox.id, "microsoft", { mode: "errors", errorStatus: 503 });
    try {
      const t = await token({ client_id: clientId(), client_secret: secret(), grant_type: "client_credentials", scope: "https://graph.microsoft.com/.default" });
      expect(t.status).toBe(503);
      expect((await t.json()) as any).toMatchObject({ error: "temporarily_unavailable", error_codes: [90006] });
      const g = await fetch(`${base()}/v1.0/me`, { headers: { authorization: `Bearer ${secret()}` } });
      expect(g.status).toBe(503);
      expect(((await g.json()) as any).error).toMatchObject({ code: "serviceNotAvailable", innerError: expect.any(Object) });
      srv.core.setBehavior(srv.sandbox.id, "microsoft", { mode: "errors", errorStatus: 429 });
      const l = await token({ client_id: clientId(), client_secret: secret(), grant_type: "client_credentials", scope: "https://graph.microsoft.com/.default" });
      expect(l.status).toBe(429);
      expect(((await l.json()) as any).error_codes).toEqual([90055]);
    } finally {
      srv.core.setBehavior(srv.sandbox.id, "microsoft", { mode: "normal" });
    }
  });
});

describe("Microsoft: openid-client (discovery, code flow with PKCE, refresh, userinfo)", () => {
  it("discovers the tenant, signs in, verifies the id token and refreshes", async () => {
    const config = await oidc.discovery(new URL(`${base()}/${tenantId()}/v2.0`), clientId(), secret(), undefined, { execute: [oidc.allowInsecureRequests] });
    expect(config.serverMetadata().issuer).toBe(`${base()}/${tenantId()}/v2.0`);
    const verifier = oidc.randomPKCECodeVerifier();
    const url = oidc.buildAuthorizationUrl(config, { redirect_uri: REDIRECT, scope: "openid profile email offline_access User.Read", code_challenge: await oidc.calculatePKCECodeChallenge(verifier), code_challenge_method: "S256", state: "oc-state", nonce: "oc-nonce" });
    const card = forms(await (await fetch(url)).text()).find((f) => f.fields.email === "alex@maplecrew.example")!;
    const back = await fetch(card.action, { ...form(card.fields), redirect: "manual" });
    const tokens = await oidc.authorizationCodeGrant(config, new URL(back.headers.get("location")!), { pkceCodeVerifier: verifier, expectedState: "oc-state", expectedNonce: "oc-nonce" });
    expect(tokens.claims()).toMatchObject({ preferred_username: "alex@maplecrew.example", tid: tenantId(), ver: "2.0" });
    const info = await oidc.fetchUserInfo(config, tokens.access_token, oidc.skipSubjectCheck);
    expect(info).toMatchObject({ email: "alex@maplecrew.example", name: "Alex Morgan" });
    const again = await oidc.refreshTokenGrant(config, tokens.refresh_token!);
    expect(again.claims()?.preferred_username).toBe("alex@maplecrew.example");
    // an id token from the common endpoint fails openid-client's issuer check, exactly as Microsoft's does
    await expect(oidc.discovery(new URL(`${base()}/common/v2.0`), clientId(), secret(), undefined, { execute: [oidc.allowInsecureRequests] })).rejects.toThrow();
  });
});

describe("Microsoft: MSAL Node (ConfidentialClientApplication)", () => {
  let https: RunningServer;
  const HOST = "lookalyke.test";
  /** MSAL insists on an https authority. The test server says it lives at https://lookalyke.test; this carries MSAL's calls to its real port. */
  const network = (port: number): INetworkModule => {
    const send = async (url: string, method: string, options?: { headers?: Record<string, string>; body?: string }) => {
      const u = new URL(url);
      if (u.host !== HOST) throw new Error(`MSAL tried to reach ${u.host}`);
      const r = await fetch(`http://127.0.0.1:${port}${u.pathname}${u.search}`, { method, headers: options?.headers, body: options?.body });
      const text = await r.text();
      return { status: r.status, headers: Object.fromEntries(r.headers), body: text ? JSON.parse(text) : {} } as any;
    };
    return { sendGetRequestAsync: (url, options) => send(url, "GET", options), sendPostRequestAsync: (url, options) => send(url, "POST", options) };
  };
  beforeAll(async () => {
    https = await startTestServer({ apps: ["microsoft"], publicUrl: `https://${HOST}` });
  });
  afterAll(async () => {
    await https.stop();
  });
  const cca = (tenant: string) =>
    new ConfidentialClientApplication({
      auth: { clientId: microsoftClientId(https.sandbox.publicKey), clientSecret: https.sandbox.secretKey, authority: `https://${HOST}/microsoft/${tenant}`, knownAuthorities: [HOST] },
      system: { networkClient: network(https.port) },
    });

  it("client credentials with the .default scope", async () => {
    const r = await cca(microsoftTenantId(https.sandbox.publicKey)).acquireTokenByClientCredential({ scopes: ["https://graph.microsoft.com/.default"] });
    expect(r?.accessToken).toMatch(/^lkt_main_/);
    expect(r?.tokenType).toBe("Bearer");
  });

  it("a wrong secret surfaces as MSAL's error with Entra's code", async () => {
    const bad = new ConfidentialClientApplication({ auth: { clientId: microsoftClientId(https.sandbox.publicKey), clientSecret: "wrong", authority: `https://${HOST}/microsoft/organizations`, knownAuthorities: [HOST] }, system: { networkClient: network(https.port) } });
    await expect(bad.acquireTokenByClientCredential({ scopes: ["https://graph.microsoft.com/.default"] })).rejects.toMatchObject({ errorCode: "invalid_client", errorMessage: expect.stringContaining("AADSTS7000215") });
  });

  it("auth code with PKCE: getAuthCodeUrl -> the card -> acquireTokenByCode -> a silent refresh", async () => {
    const app = cca(microsoftTenantId(https.sandbox.publicKey));
    const verifier = crypto.randomBytes(32).toString("base64url");
    const challenge = crypto.createHash("sha256").update(verifier).digest("base64url");
    const url = await app.getAuthCodeUrl({ scopes: ["User.Read"], redirectUri: REDIRECT, codeChallenge: challenge, codeChallengeMethod: "S256", state: "msal-state" });
    expect(url.startsWith(`https://${HOST}/microsoft/${microsoftTenantId(https.sandbox.publicKey)}/oauth2/v2.0/authorize?`)).toBe(true);
    const local = (u: string) => u.replace(`https://${HOST}`, `http://127.0.0.1:${https.port}`);
    const card = forms(await (await fetch(local(url))).text()).find((f) => f.fields.email === "dana@maplecrew.example")!;
    const back = await fetch(local(card.action), { ...form(card.fields), redirect: "manual" });
    const code = new URL(back.headers.get("location")!).searchParams.get("code")!;
    const result = await app.acquireTokenByCode({ code, scopes: ["User.Read"], redirectUri: REDIRECT, codeVerifier: verifier });
    expect(result.account?.username).toBe("dana@maplecrew.example");
    expect(result.account?.tenantId).toBe(microsoftTenantId(https.sandbox.publicKey));
    expect(result.idTokenClaims).toMatchObject({ ver: "2.0", iss: `https://${HOST}/microsoft/${microsoftTenantId(https.sandbox.publicKey)}/v2.0` });
    expect(result.account?.homeAccountId).toBe(`${(result.idTokenClaims as any).oid}.${microsoftTenantId(https.sandbox.publicKey)}`);
    const silent = await app.acquireTokenSilent({ account: result.account!, scopes: ["User.Read"], forceRefresh: true });
    expect(silent.accessToken).not.toBe(result.accessToken);
    const me = await fetch(`http://127.0.0.1:${https.port}/microsoft/v1.0/me`, { headers: { authorization: `Bearer ${silent.accessToken}` } });
    expect(((await me.json()) as any).userPrincipalName).toBe("dana@maplecrew.example");
  });
});

describe("Microsoft: records and keys survive a restart", () => {
  it("the signing key, the people, a refresh token and a Graph token are all still good after the server restarts", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lk-ms-"));
    const first = await startTestServer({ memory: false, dataDir: dir, apps: ["microsoft"] });
    try {
      const cid = microsoftClientId(first.sandbox.publicKey);
      const tid = microsoftTenantId(first.sandbox.publicKey);
      const b = `${first.url}/microsoft`;
      const q = new URLSearchParams({ client_id: cid, response_type: "code", redirect_uri: REDIRECT, scope: "openid profile offline_access User.Read" });
      const card = forms(await (await fetch(`${b}/${tid}/oauth2/v2.0/authorize?${q}`)).text())[0]!;
      const back = await fetch(card.action, { ...form(card.fields), redirect: "manual" });
      const code = new URL(back.headers.get("location")!).searchParams.get("code")!;
      const t = (await (await fetch(`${b}/${tid}/oauth2/v2.0/token`, form({ client_id: cid, client_secret: first.sandbox.secretKey, grant_type: "authorization_code", code, redirect_uri: REDIRECT }))).json()) as any;
      const kid = decodeProtectedHeader(t.id_token).kid;
      await first.stop();
      dropEmulators(first.sandbox.id);
      const second = await startTestServer({ memory: false, dataDir: dir, apps: ["microsoft"] });
      try {
        const b2 = `${second.url}/microsoft`;
        await jwtVerify(t.id_token, createRemoteJWKSet(new URL(`${b2}/${tid}/discovery/v2.0/keys`)), { audience: cid });
        const keys = (await (await fetch(`${b2}/${tid}/discovery/v2.0/keys`)).json()) as any;
        expect(keys.keys[0].kid).toBe(kid);
        const me = await fetch(`${b2}/v1.0/me`, { headers: { authorization: `Bearer ${t.access_token}` } });
        expect(((await me.json()) as any).userPrincipalName).toBe("dana@maplecrew.example");
        const r = await fetch(`${b2}/${tid}/oauth2/v2.0/token`, form({ client_id: cid, client_secret: second.sandbox.secretKey, grant_type: "refresh_token", refresh_token: t.refresh_token }));
        expect(r.status).toBe(200);
      } finally {
        await second.stop();
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("the saved state never holds the sandbox's secret key, and Saved data lists the people", () => {
    expect(JSON.stringify(srv.core.store.loadDoc(srv.sandbox.id, "microsoft"))).not.toContain(secret());
    const lk = srv.core.withLk(srv.sandbox.id, "microsoft", (l) => l);
    const groups = msApp.data!.collections(lk);
    expect(groups[0]!.records.map((r) => r.secondary)).toEqual(expect.arrayContaining(["dana@maplecrew.example", "sam.okafor@example.com"]));
  });
});
