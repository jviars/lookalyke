import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import okta from "@okta/okta-sdk-nodejs";
import { createRemoteJWKSet, jwtVerify } from "jose";
import * as oidc from "openid-client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import oktaApp from "../../src/apps/okta/index.js";
import { clientIdFor } from "../../src/apps/okta/shared.js";
import { dropEmulators } from "../../src/emulate-adapter.js";
import type { RunningServer } from "../../src/index.js";
import { receiver, startTestServer, waitFor } from "../helpers.js";

let srv: RunningServer;
let client: okta.Client;
const base = () => `${srv.url}/okta`;
const key = () => srv.sandbox.secretKey;
const clientId = () => clientIdFor(srv.sandbox.publicKey);
const rows = () => srv.core.activity(srv.sandbox.id, { appId: "okta" });
const sentences = () => rows().map((r) => r.sentence);
const call = async (p: string, init: RequestInit & { json?: unknown; auth?: string | null } = {}) => {
  const headers = new Headers(init.headers);
  if (init.auth !== null) headers.set("authorization", init.auth ?? `SSWS ${key()}`);
  headers.set("accept", "application/json");
  if (init.json !== undefined) headers.set("content-type", "application/json");
  const r = await fetch(`${base()}${p}`, { ...init, headers, body: init.json !== undefined ? JSON.stringify(init.json) : init.body });
  const text = await r.text();
  let json: any = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = text;
  }
  return { status: r.status, json, headers: r.headers };
};
const all = async <T>(c: any): Promise<T[]> => {
  const out: T[] = [];
  for await (const x of c) out.push(x as T);
  return out;
};

/** A tiny endpoint that answers Okta's verification GET and records the event POSTs. */
async function hookEndpoint() {
  const hits: Array<{ method: string; headers: http.IncomingHttpHeaders; body: string }> = [];
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (d) => (body += d));
    req.on("end", () => {
      hits.push({ method: req.method ?? "", headers: req.headers, body });
      if (req.method === "GET") {
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ verification: req.headers["x-okta-verification-challenge"] }));
      } else {
        res.statusCode = 200;
        res.end();
      }
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  const url = `http://127.0.0.1:${(server.address() as any).port}/okta-events`;
  return { hits, url, close: () => new Promise<void>((r) => server.close(() => r())) };
}

beforeAll(async () => {
  srv = await startTestServer({ apps: ["okta"] });
  client = new okta.Client({ orgUrl: base(), token: key() });
});
afterAll(async () => {
  await waitFor(() => srv.core.store.listDeliveries(srv.sandbox.id, { limit: 500 }).every((d) => d.state !== "pending"), 3000).catch(() => {});
  await srv.stop();
});

describe("Okta: API tokens (SSWS)", () => {
  it("@okta/okta-sdk-nodejs reads the org with the sandbox's key as its API token, on an http org URL with a path", async () => {
    const users = await all<any>(await client.userApi.listUsers({}));
    expect(users.map((u) => u.profile.login)).toContain("dana.whitfield@mapleridge.example");
    expect(users.find((u) => u.profile.login === "lee.tran@mapleridge.example")?.status).toBe("SUSPENDED");
    const me = await client.userApi.getUser({ userId: "me" });
    expect(me.profile?.login).toBe("dana.whitfield@mapleridge.example");
    expect(sentences()).toContain(`Listed ${users.length} Okta users`);
  });

  it("refuses a wrong token, a missing one, and the API token sent as a Bearer token, in Okta's error shape", async () => {
    const wrong = await call("/api/v1/users", { auth: "SSWS 00notTheRightToken" });
    expect(wrong.status).toBe(401);
    expect(wrong.json).toEqual({ errorCode: "E0000011", errorSummary: "Invalid token provided", errorLink: "E0000011", errorId: expect.stringMatching(/^oae\w+$/), errorCauses: [] });
    const none = await call("/api/v1/users", { auth: null });
    expect(none.status).toBe(403);
    expect(none.json.errorCode).toBe("E0000005");
    const bearer = await call("/api/v1/users", { auth: `Bearer ${key()}` });
    expect(bearer.status).toBe(401);
    expect(bearer.json.errorCode).toBe("E0000011");
    const sdk = new okta.Client({ orgUrl: base(), token: "00wrongwrongwrong" });
    await expect(all(await sdk.userApi.listUsers({}))).rejects.toMatchObject({ status: 401, errorCode: "E0000011" });
  });

  it("answers a missing record with E0000007 naming the id", async () => {
    const r = await call("/api/v1/users/00uNOPE");
    expect(r.status).toBe(404);
    expect(r.json).toMatchObject({ errorCode: "E0000007", errorSummary: "Not found: Resource not found: 00uNOPE (User)", errorCauses: [] });
    expect(r.json.status).toBeUndefined();
  });

  it("Break things answers in Okta's shape, with Okta's rate-limit headers on a 429", async () => {
    srv.core.setBehavior(srv.sandbox.id, "okta", { mode: "errors", errorStatus: 429 });
    try {
      const r = await call("/api/v1/users");
      expect(r.status).toBe(429);
      expect(r.json).toMatchObject({ errorCode: "E0000047", errorSummary: "API call exceeded rate limit due to too many requests." });
      expect(r.headers.get("x-rate-limit-limit")).toBe("600");
      expect(r.headers.get("x-rate-limit-remaining")).toBe("0");
      expect(Number(r.headers.get("x-rate-limit-reset"))).toBeGreaterThan(Date.now() / 1000);
      srv.core.setBehavior(srv.sandbox.id, "okta", { mode: "errors", errorStatus: 500 });
      expect((await call("/api/v1/users")).json.errorCode).toBe("E0000009");
    } finally {
      srv.core.setBehavior(srv.sandbox.id, "okta", { mode: "normal" });
    }
  });
});

describe("Okta: users", () => {
  it("creates, reads, updates, suspends, deactivates and deletes a user with the SDK", async () => {
    const made = await client.userApi.createUser({ body: { profile: { firstName: "Jordan", lastName: "Reyes", email: "jordan.reyes@mapleridge.example", login: "jordan.reyes@mapleridge.example" }, credentials: { password: { value: "Tr0ub4dor&3-gutters" } } } as any });
    expect(made.id).toMatch(/^00u/);
    expect(made.status).toBe("ACTIVE");
    expect((made as any).credentials.provider).toEqual({ type: "OKTA", name: "OKTA" });
    expect(sentences()).toContain("Created Okta user Jordan Reyes (jordan.reyes@mapleridge.example), active");
    // Everyone is everyone.
    const groups = await all<any>(await client.userApi.listUserGroups({ userId: made.id! }));
    expect(groups.map((g) => g.profile.name)).toEqual(["Everyone"]);

    const updated = await client.userApi.updateUser({ userId: made.id!, user: { profile: { nickName: "JR", mobilePhone: "555-0100" } } as any });
    expect(updated.profile?.login).toBe("jordan.reyes@mapleridge.example");
    const got = await client.userApi.getUser({ userId: "jordan.reyes@mapleridge.example" });
    expect(got.id).toBe(made.id);

    await client.userApi.suspendUser({ userId: made.id! });
    expect((await client.userApi.getUser({ userId: made.id! })).status).toBe("SUSPENDED");
    const again = await call(`/api/v1/users/${made.id}/lifecycle/suspend`, { method: "POST" });
    expect(again.status).toBe(400);
    expect(again.json.errorCauses[0].errorSummary).toBe("status: Cannot suspend a user that is not active");
    await client.userApi.unsuspendUser({ userId: made.id! });
    await client.userApi.deactivateUser({ userId: made.id! });
    expect((await client.userApi.getUser({ userId: made.id! })).status).toBe("DEPROVISIONED");
    await client.userApi.deleteUser({ userId: made.id! });
    expect((await call(`/api/v1/users/${made.id}`)).status).toBe(404);
    expect(sentences()).toContain("Suspended Okta user Jordan Reyes (jordan.reyes@mapleridge.example)");
  });

  it("validates as Okta does: required profile fields, a login already taken, PROVISIONED without a password", async () => {
    const missing = await call("/api/v1/users", { method: "POST", json: { profile: { firstName: "No", email: "no@x.example", login: "no@x.example" } } });
    expect(missing.status).toBe(400);
    expect(missing.json).toMatchObject({ errorCode: "E0000001", errorSummary: "Api validation failed: lastName", errorCauses: [{ errorSummary: "lastName: The field cannot be left blank" }] });
    const dup = await call("/api/v1/users", { method: "POST", json: { profile: { firstName: "Dana", lastName: "W", email: "d2@x.example", login: "dana.whitfield@mapleridge.example" } } });
    expect(dup.json.errorCauses).toEqual([{ errorSummary: "login: An object with this field already exists in the current organization" }]);
    const noPassword = await call("/api/v1/users?activate=true", { method: "POST", json: { profile: { firstName: "Ana", lastName: "Silva", email: "ana.silva@mapleridge.example", login: "ana.silva@mapleridge.example" } } });
    expect(noPassword.status).toBe(200);
    expect(noPassword.json.status).toBe("PROVISIONED");
    const staged = await call("/api/v1/users?activate=false", { method: "POST", json: { profile: { firstName: "Bo", lastName: "Lind", email: "bo.lind@mapleridge.example", login: "bo.lind@mapleridge.example" } } });
    expect(staged.json.status).toBe("STAGED");
    const act = await call(`/api/v1/users/${staged.json.id}/lifecycle/activate?sendEmail=false`, { method: "POST" });
    expect(act.json).toEqual({ activationUrl: expect.stringContaining("/okta/welcome/"), activationToken: expect.any(String) });
  });

  it("pages with limit and after, with Okta's Link header, and the SDK follows it", async () => {
    const first = await call("/api/v1/users?limit=2");
    expect(first.json).toHaveLength(2);
    const link = first.headers.get("link")!;
    expect(link).toContain(`<${base()}/api/v1/users?limit=2>; rel="self"`);
    const next = /<([^>]+)>; rel="next"/.exec(link)![1]!;
    expect(new URL(next).searchParams.get("after")).toBe(first.json[1].id);
    const second = await fetch(next, { headers: { authorization: `SSWS ${key()}` } });
    const page2 = (await second.json()) as any[];
    expect(page2[0].id).not.toBe(first.json[0].id);
    const everyone = await all<any>(await client.userApi.listUsers({ limit: 2 }));
    const total = (await call("/api/v1/users")).json.length;
    expect(everyone).toHaveLength(total);
    expect(new Set(everyone.map((u) => u.id)).size).toBe(total);
  });

  it("filters with Okta's search and filter expressions, and q", async () => {
    const s = await all<any>(await client.userApi.listUsers({ search: 'profile.lastName eq "Oyelaran"' }));
    expect(s.map((u) => u.profile.firstName)).toEqual(["Marcus"]);
    const f = await call(`/api/v1/users?filter=${encodeURIComponent('status eq "SUSPENDED"')}`);
    expect(f.json.map((u: any) => u.profile.login)).toEqual(["lee.tran@mapleridge.example"]);
    const both = await call(`/api/v1/users?search=${encodeURIComponent('status eq "ACTIVE" and (profile.firstName sw "pr" or profile.firstName sw "da")')}`);
    expect(both.json.map((u: any) => u.profile.firstName).sort()).toEqual(["Dana", "Priya"]);
    const q = await call("/api/v1/users?q=sam");
    expect(q.json.map((u: any) => u.profile.firstName)).toEqual(["Sam"]);
    const bad = await call(`/api/v1/users?search=${encodeURIComponent("status eq ACTIVE")}`);
    expect(bad.status).toBe(400);
  });
});

describe("Okta: groups", () => {
  it("creates a group and adds and removes members", async () => {
    const g = await client.groupApi.createGroup({ group: { profile: { name: "Roofing", description: "Roof crews" } } as any });
    expect(g.id).toMatch(/^00g/);
    const marcus = (await call(`/api/v1/users?search=${encodeURIComponent('profile.firstName eq "Marcus"')}`)).json[0];
    await client.groupApi.assignUserToGroup({ groupId: g.id!, userId: marcus.id });
    const members = await all<any>(await client.groupApi.listGroupUsers({ groupId: g.id! }));
    expect(members.map((m) => m.profile.firstName)).toEqual(["Marcus"]);
    expect(sentences()).toContain("Added Marcus Oyelaran (marcus.oyelaran@mapleridge.example) to the Okta group Roofing");
    await client.groupApi.unassignUserFromGroup({ groupId: g.id!, userId: marcus.id });
    expect(await all(await client.groupApi.listGroupUsers({ groupId: g.id! }))).toHaveLength(0);
    const dup = await call("/api/v1/groups", { method: "POST", json: { profile: { name: "Roofing" } } });
    expect(dup.json.errorCauses).toEqual([{ errorSummary: "name: An object with this field already exists in the current organization" }]);
    const crew = await all<any>(await client.groupApi.listGroups({ search: 'type eq "OKTA_GROUP"' }));
    expect(crew.map((x) => x.profile.name).sort()).toEqual(["Crew leads", "Office", "Roofing"]);
  });
});

describe("Okta: Sign in with Okta (OIDC)", () => {
  const redirect = "http://localhost:3000/api/auth/callback/okta";
  const issuer = () => `${base()}/oauth2/default`;

  /** The browser part: open the card, pick a person, follow the form post back to the app. */
  async function signIn(authUrl: URL, login = "priya.nandakumar@mapleridge.example") {
    const page = await (await fetch(authUrl)).text();
    expect(page).toContain("fake Okta sign-in");
    expect(page).not.toContain(key());
    const fields = Object.fromEntries([...page.matchAll(/<input type="hidden" name="([^"]+)" value="([^"]*)">/g)].map((m) => [m[1], m[2]!.replace(/&amp;/g, "&").replace(/&quot;/g, '"')]));
    const action = /<form method="post" action="([^"]+)"/.exec(page)![1]!;
    const users = (await call(`/api/v1/users?search=${encodeURIComponent(`profile.login eq "${login}"`)}`)).json;
    const res = await fetch(action, { method: "POST", redirect: "manual", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ ...fields, user_ref: users[0].id }) });
    expect(res.status).toBe(302);
    return new URL(res.headers.get("location")!);
  }

  it("discovery names the issuer its paths are under, for the default server and the org server", async () => {
    const d = (await (await fetch(`${issuer()}/.well-known/openid-configuration`)).json()) as any;
    expect(d.issuer).toBe(issuer());
    expect(d.authorization_endpoint).toBe(`${issuer()}/v1/authorize`);
    expect(d.jwks_uri).toBe(`${issuer()}/v1/keys`);
    expect(d.registration_endpoint).toBeUndefined();
    const org = (await (await fetch(`${base()}/.well-known/openid-configuration`)).json()) as any;
    expect(org.issuer).toBe(base());
    expect(org.token_endpoint).toBe(`${base()}/oauth2/v1/token`);
    const as = (await (await fetch(`${issuer()}/.well-known/oauth-authorization-server`)).json()) as any;
    expect(as.issuer).toBe(issuer());
  });

  it("openid-client with client_secret_basic: the secret percent-encoded inside Basic (RFC 6749 2.3.1) is still recognized", async () => {
    const config = await oidc.discovery(new URL(base()), clientId(), undefined, oidc.ClientSecretBasic(key()), { execute: [oidc.allowInsecureRequests] });
    const tokens = await oidc.clientCredentialsGrant(config, { scope: "okta.users.read" });
    expect(tokens.access_token).toMatch(/^lkt_main_/);
  });

  it("openid-client: discovery, the card, code + PKCE, id token verified with jose against the JWKS, userinfo, refresh with offline_access, introspect, revoke", async () => {
    const config = await oidc.discovery(new URL(issuer()), clientId(), key(), undefined, { execute: [oidc.allowInsecureRequests] });
    const verifier = oidc.randomPKCECodeVerifier();
    const state = oidc.randomState();
    const nonce = oidc.randomNonce();
    const url = oidc.buildAuthorizationUrl(config, { redirect_uri: redirect, scope: "openid profile email offline_access groups", code_challenge: await oidc.calculatePKCECodeChallenge(verifier), code_challenge_method: "S256", state, nonce });
    const back = await signIn(url);
    expect(back.searchParams.get("state")).toBe(state);
    const tokens = await oidc.authorizationCodeGrant(config, back, { pkceCodeVerifier: verifier, expectedState: state, expectedNonce: nonce });
    expect(tokens.access_token).toMatch(/^lkt_main_/);
    expect(tokens.refresh_token).toMatch(/^lkt_main_/);
    const claims = tokens.claims()!;
    expect(claims).toMatchObject({ iss: issuer(), aud: clientId(), email: "priya.nandakumar@mapleridge.example", preferred_username: "priya.nandakumar@mapleridge.example", ver: 1, amr: ["pwd"], nonce });
    expect(claims.groups).toEqual(expect.arrayContaining(["Everyone", "Crew leads"]));
    const { payload, protectedHeader } = await jwtVerify(tokens.id_token!, createRemoteJWKSet(new URL(`${issuer()}/v1/keys`)), { issuer: issuer(), audience: clientId() });
    expect(protectedHeader.alg).toBe("RS256");
    expect(payload.at_hash).toBe(crypto.createHash("sha256").update(tokens.access_token).digest().subarray(0, 16).toString("base64url"));

    const info = (await oidc.fetchUserInfo(config, tokens.access_token, claims.sub)) as any;
    expect(info.preferred_username).toBe("priya.nandakumar@mapleridge.example");

    const intro = await oidc.tokenIntrospection(config, tokens.access_token);
    expect(intro).toMatchObject({ active: true, sub: "priya.nandakumar@mapleridge.example", uid: claims.sub, aud: "api://default", client_id: clientId(), iss: issuer() });

    const fresh = await oidc.refreshTokenGrant(config, tokens.refresh_token!);
    expect(fresh.access_token).not.toBe(tokens.access_token);
    expect(fresh.claims()?.sub).toBe(claims.sub);
    // The refresh token rotates: the old one is spent.
    await expect(oidc.refreshTokenGrant(config, tokens.refresh_token!)).rejects.toMatchObject({ error: "invalid_grant" });

    await oidc.tokenRevocation(config, fresh.access_token);
    expect((await oidc.tokenIntrospection(config, fresh.access_token)).active).toBe(false);
    const s = sentences();
    expect(s).toContain("Signed in as Priya Nandakumar (priya.nandakumar@mapleridge.example) on the fake Okta sign-in page");
    expect(s).toContain("Swapped a sign-in code for Okta tokens on the default authorization server, with a refresh token");
    expect(s).toContain("Checked an Okta token: active, for priya.nandakumar@mapleridge.example");
  });

  it("no refresh token without offline_access; a wrong verifier, a wrong secret and a public client without PKCE are refused", async () => {
    const config = await oidc.discovery(new URL(issuer()), clientId(), key(), undefined, { execute: [oidc.allowInsecureRequests] });
    const verifier = oidc.randomPKCECodeVerifier();
    const challenge = await oidc.calculatePKCECodeChallenge(verifier);
    const url = () => oidc.buildAuthorizationUrl(config, { redirect_uri: redirect, scope: "openid email", code_challenge: challenge, code_challenge_method: "S256" });
    const ok = await oidc.authorizationCodeGrant(config, await signIn(url()), { pkceCodeVerifier: verifier, idTokenExpected: true });
    expect(ok.refresh_token).toBeUndefined();
    expect(ok.claims()?.name).toBeUndefined();
    await expect(oidc.authorizationCodeGrant(config, await signIn(url()), { pkceCodeVerifier: oidc.randomPKCECodeVerifier() })).rejects.toMatchObject({ error: "invalid_grant" });

    const code = (await signIn(url())).searchParams.get("code")!;
    const wrong = await fetch(`${issuer()}/v1/token`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", authorization: `Basic ${Buffer.from(`${clientId()}:lk_secret_0000000000000000`).toString("base64")}` }, body: new URLSearchParams({ grant_type: "authorization_code", code, redirect_uri: redirect, code_verifier: verifier }) });
    expect(wrong.status).toBe(401);
    expect(await wrong.json()).toEqual({ error: "invalid_client", error_description: "Client authentication failed. Either the client or the client credentials are invalid." });

    const noPkce = oidc.buildAuthorizationUrl(config, { redirect_uri: redirect, scope: "openid" });
    const c2 = (await signIn(noPkce)).searchParams.get("code")!;
    const pub = await fetch(`${issuer()}/v1/token`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ grant_type: "authorization_code", code: c2, redirect_uri: redirect, client_id: clientId() }) });
    expect(pub.status).toBe(400);
    expect(((await pub.json()) as any).error_description).toBe("PKCE code verifier is required when the token endpoint authentication method is 'NONE'.");
  });

  it("turns away someone suspended or not assigned to the app, and an unknown client", async () => {
    const config = await oidc.discovery(new URL(issuer()), clientId(), key(), undefined, { execute: [oidc.allowInsecureRequests] });
    const url = oidc.buildAuthorizationUrl(config, { redirect_uri: redirect, scope: "openid", state: "s1" });
    const lee = await signIn(url, "lee.tran@mapleridge.example");
    expect(lee.searchParams.get("error")).toBe("access_denied");
    const ana = (await call(`/api/v1/users?q=ana`)).json[0] ?? (await call("/api/v1/users", { method: "POST", json: { profile: { firstName: "Ana", lastName: "Silva", email: "ana.silva@mapleridge.example", login: "ana.silva@mapleridge.example" }, credentials: { password: { value: "a-Long-pass-123" } } } })).json;
    await call(`/api/v1/users/${ana.id}/lifecycle/activate?sendEmail=false`, { method: "POST" });
    const notAssigned = await signIn(url, "ana.silva@mapleridge.example");
    expect(notAssigned.searchParams.get("error")).toBe("access_denied");
    expect(notAssigned.searchParams.get("error_description")).toBe("User is not assigned to the client application.");
    const unknown = await fetch(`${issuer()}/v1/authorize?client_id=0oaNOTMINE0000000000&redirect_uri=${encodeURIComponent(redirect)}&response_type=code&scope=openid`);
    expect(unknown.status).toBe(400);
  });
});

describe("Okta: service apps and OAuth access tokens for the management API", () => {
  it("client credentials on the org server: okta.* scopes only, and the token works only for what its scopes allow", async () => {
    const token = async (scope: string, path = "/oauth2/v1/token") =>
      fetch(`${base()}${path}`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", authorization: `Basic ${Buffer.from(`${clientId()}:${key()}`).toString("base64")}` }, body: new URLSearchParams({ grant_type: "client_credentials", scope }) });
    const bad = await token("openid");
    expect(((await bad.json()) as any).error).toBe("invalid_scope");
    const custom = await token("api.read", "/oauth2/v1/token");
    expect(((await custom.json()) as any).error_description).toBe("One or more scopes are not configured for the authorization server resource.");
    const r = (await (await token("okta.users.read")).json()) as any;
    expect(r).toMatchObject({ token_type: "Bearer", expires_in: 3600, scope: "okta.users.read" });
    const list = await call("/api/v1/users", { auth: `Bearer ${r.access_token}` });
    expect(list.status).toBe(200);
    const write = await call("/api/v1/groups", { method: "POST", auth: `Bearer ${r.access_token}`, json: { profile: { name: "Nope" } } });
    expect(write.status).toBe(403);
    expect(write.json.errorCode).toBe("E0000006");
    expect(write.headers.get("www-authenticate")).toContain('error="insufficient_scope"');
    const groups = await call("/api/v1/groups", { auth: `Bearer ${r.access_token}` });
    expect(groups.status).toBe(403);
    // A token from a custom authorization server is for your own API, not Okta's.
    const def = (await (await token("api.read", "/oauth2/default/v1/token")).json()) as any;
    expect((await call("/api/v1/users", { auth: `Bearer ${def.access_token}` })).json.errorCode).toBe("E0000011");
    expect(sentences()).toContain("Issued an Okta access token for okta.users.read to a service app (client credentials, the org authorization server)");
  });

  it("@okta/okta-sdk-nodejs with authorizationMode PrivateKey (private_key_jwt) once the app has the public key", async () => {
    const { privateKey, publicKey } = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
    const kid = "maple-sa-1";
    const pub = { ...(publicKey.export({ format: "jwk" }) as any), kid };
    const priv = { ...(privateKey.export({ format: "jwk" }) as any), kid };
    const service = await client.applicationApi.createApplication({ application: { name: "oidc_client", label: "Maple payroll sync", signOnMode: "OPENID_CONNECT", credentials: { oauthClient: { token_endpoint_auth_method: "private_key_jwt" } }, settings: { oauthClient: { application_type: "service", grant_types: ["client_credentials"], response_types: ["token"], jwks: { keys: [pub] } } } } as any });
    expect(service.id).toMatch(/^0oa\w{17}$/);
    expect((service as any).credentials.oauthClient.client_id).toBe(service.id);
    const sa = new okta.Client({ orgUrl: base(), authorizationMode: "PrivateKey", clientId: service.id, scopes: ["okta.users.read", "okta.groups.read"], privateKey: priv, keyId: kid });
    const users = await all<any>(await sa.userApi.listUsers({ limit: 3 }));
    expect(users.length).toBeGreaterThan(3);
    // A different key's signature is refused.
    const other = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ format: "jwk" }) as any;
    const forged = new okta.Client({ orgUrl: base(), authorizationMode: "PrivateKey", clientId: service.id, scopes: ["okta.users.read"], privateKey: { ...other, kid }, keyId: kid });
    await expect(all(await forged.userApi.listUsers({}))).rejects.toThrow();
  });
});

describe("Okta: event hooks", () => {
  it("verifies a hook with the challenge, then POSTs events with its Authorization header", async () => {
    const ep = await hookEndpoint();
    try {
      const hook = await client.eventHookApi.createEventHook({ eventHook: { name: "Crew sync", events: { type: "EVENT_TYPE", items: ["user.lifecycle.create", "group.user_membership.add"] }, channel: { type: "HTTP", version: "1.0.0", config: { uri: ep.url, headers: [{ key: "X-Crew", value: "maple" }], authScheme: { type: "HEADER", key: "Authorization", value: "crew-sync-secret" } } } } as any });
      expect(hook).toMatchObject({ status: "ACTIVE", verificationStatus: "UNVERIFIED" });
      expect(JSON.stringify(hook)).not.toContain("crew-sync-secret");
      const verified = await client.eventHookApi.verifyEventHook({ eventHookId: hook.id! });
      expect(verified.verificationStatus).toBe("VERIFIED");
      const get = ep.hits.find((h) => h.method === "GET")!;
      expect(get.headers["x-okta-verification-challenge"]).toMatch(/^\w{40}$/);
      expect(get.headers.authorization).toBe("crew-sync-secret");

      const made = await call("/api/v1/users", { method: "POST", json: { profile: { firstName: "Tess", lastName: "Moreau", email: "tess.moreau@mapleridge.example", login: "tess.moreau@mapleridge.example" } } });
      const post = await waitFor(() => ep.hits.find((h) => h.method === "POST"));
      expect(post.headers.authorization).toBe("crew-sync-secret");
      expect(post.headers["x-crew"]).toBe("maple");
      const body = JSON.parse(post.body);
      expect(body).toMatchObject({ eventType: "com.okta.event_hook", eventTypeVersion: "1.0", cloudEventsVersion: "0.1", contentType: "application/json", source: `${base()}/api/v1/eventHooks/${hook.id}`, eventId: expect.any(String), eventTime: expect.any(String) });
      const ev = body.data.events[0];
      expect(ev).toMatchObject({ eventType: "user.lifecycle.create", displayMessage: "Create Okta user", severity: "INFO", outcome: { result: "SUCCESS" }, actor: { type: "User", alternateId: "dana.whitfield@mapleridge.example" }, target: [{ id: made.json.id, type: "User", alternateId: "tess.moreau@mapleridge.example", displayName: "Tess Moreau" }] });
      expect(ev.uuid).toMatch(/^[0-9a-f-]{36}$/);
      // Not subscribed: no POST for a profile update.
      await call(`/api/v1/users/${made.json.id}`, { method: "POST", json: { profile: { nickName: "T" } } });
      await new Promise((r) => setTimeout(r, 100));
      expect(ep.hits.filter((h) => h.method === "POST")).toHaveLength(1);
      expect(sentences()).toContainEqual(expect.stringMatching(/^Okta sent user\.lifecycle\.create for Tess Moreau to the event hook “Crew sync”\. It answered 200/));
      // A hook must be deactivated before it is deleted.
      expect((await call(`/api/v1/eventHooks/${hook.id}`, { method: "DELETE" })).status).toBe(403);
      await client.eventHookApi.deactivateEventHook({ eventHookId: hook.id! });
      await client.eventHookApi.deleteEventHook({ eventHookId: hook.id! });
    } finally {
      await ep.close();
    }
  });

  it("an endpoint that does not answer the challenge stays unverified and gets nothing", async () => {
    const rx = await receiver();
    try {
      const h = await call("/api/v1/eventHooks", { method: "POST", json: { name: "Bad", events: { type: "EVENT_TYPE", items: ["user.lifecycle.suspend"] }, channel: { type: "HTTP", version: "1.0.0", config: { uri: `${rx.url}/x`, authScheme: { type: "HEADER", key: "Authorization", value: "s" } } } } });
      const v = await call(`/api/v1/eventHooks/${h.json.id}/lifecycle/verify`, { method: "POST" });
      expect(v.status).toBe(400);
      expect(v.json.errorCode).toBe("E0000001");
      expect((await call(`/api/v1/eventHooks/${h.json.id}`)).json.verificationStatus).toBe("UNVERIFIED");
      await call(`/api/v1/eventHooks/${h.json.id}/lifecycle/deactivate`, { method: "POST" });
      await call(`/api/v1/eventHooks/${h.json.id}`, { method: "DELETE" });
    } finally {
      await rx.close();
    }
  });

  it("the sandbox's webhooks address gets every event, with the signing secret as the Authorization header; a trigger sends one", async () => {
    const rx = await receiver();
    srv.core.store.setWebhookTarget(srv.sandbox.id, "okta", `${rx.url}/okta`);
    try {
      const secret = srv.core.store.webhookConfig(srv.sandbox.id, "okta").secret;
      const trigger = oktaApp.triggers!.find((t) => t.id === "group-member-added")!;
      const out = await srv.core.withLkAsync(srv.sandbox.id, "okta", async (lk) => trigger.run(lk, { group: "Office" }));
      expect(out.message).toMatch(/was added to Office \(group\.user_membership\.add\)\. Sent to 1 address\./);
      const hit = await waitFor(() => rx.hits.find((h) => h.body.includes("group.user_membership.add")));
      expect(hit.headers.authorization).toBe(secret);
      const ev = JSON.parse(hit.body).data.events[0];
      expect(ev.target.map((t: any) => t.type)).toEqual(["User", "UserGroup"]);
      expect(ev.target[1].displayName).toBe("Office");
    } finally {
      srv.core.store.setWebhookTarget(srv.sandbox.id, "okta", null);
      await rx.close();
    }
  });
});

describe("Okta: records survive a restart", () => {
  it("users, event hooks and the signing key are all still there after a real restart", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lk-okta-"));
    const first = await startTestServer({ memory: false, dataDir: dir, apps: ["okta"] });
    const k = first.sandbox.secretKey;
    const h = { authorization: `SSWS ${k}`, "content-type": "application/json", accept: "application/json" };
    const made = (await (await fetch(`${first.url}/okta/api/v1/users`, { method: "POST", headers: h, body: JSON.stringify({ profile: { firstName: "Kept", lastName: "Person", email: "kept@mapleridge.example", login: "kept@mapleridge.example" } }) })).json()) as any;
    await fetch(`${first.url}/okta/api/v1/eventHooks`, { method: "POST", headers: h, body: JSON.stringify({ name: "Survivor", events: { type: "EVENT_TYPE", items: ["user.lifecycle.create"] }, channel: { type: "HTTP", version: "1.0.0", config: { uri: "http://127.0.0.1:9/never" } } }) });
    const keysBefore = (await (await fetch(`${first.url}/okta/oauth2/default/v1/keys`)).json()) as any;
    await first.stop();
    dropEmulators(first.sandbox.id);
    const second = await startTestServer({ memory: false, dataDir: dir, apps: ["okta"] });
    try {
      const got = (await (await fetch(`${second.url}/okta/api/v1/users/${made.id}`, { headers: h })).json()) as any;
      expect(got.profile.login).toBe("kept@mapleridge.example");
      const hooks = (await (await fetch(`${second.url}/okta/api/v1/eventHooks`, { headers: h })).json()) as any[];
      expect(hooks.map((x) => x.name)).toEqual(["Survivor"]);
      const keysAfter = (await (await fetch(`${second.url}/okta/oauth2/default/v1/keys`)).json()) as any;
      expect(keysAfter.keys[0]).toEqual(keysBefore.keys[0]);
    } finally {
      await second.stop();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("the saved state never holds the sandbox's key", () => {
    expect(JSON.stringify(srv.core.store.loadDoc(srv.sandbox.id, "okta"))).not.toContain(key());
  });
});
