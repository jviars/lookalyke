import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRemoteJWKSet, decodeJwt, decodeProtectedHeader, importPKCS8, jwtVerify, SignJWT } from "jose";
import * as oidc from "openid-client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import appleApp from "../../src/apps/apple/index.js";
import { appleClientSecretFor, appleKeyId, appleP8, appleServicesId, appleTeamId } from "../../src/apps/apple/keys.js";
import { dropEmulators } from "../../src/emulate-adapter.js";
import { receiver, startTestServer, waitFor } from "../helpers.js";
import type { RunningServer } from "../../src/index.js";

let srv: RunningServer;
const base = () => `${srv.url}/apple`;
const sid = () => appleServicesId(srv.sandbox.publicKey);
const rows = () => srv.core.activity(srv.sandbox.id, { appId: "apple" });
const sentences = () => rows().map((r) => r.sentence);
const REDIRECT = "https://maplecrew.example/auth/apple/callback";

function forms(html: string): Array<{ action: string; fields: Record<string, string> }> {
  const dec = (s: string) => s.replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
  return [...html.matchAll(/<form method="post" action="([^"]*)">([\s\S]*?)<\/form>/g)].map((m) => ({
    action: dec(m[1]!),
    fields: Object.fromEntries([...m[2]!.matchAll(/<input type="hidden" name="([^"]*)" value="([^"]*)">/g)].map((x) => [dec(x[1]!), dec(x[2]!)])),
  }));
}
const form = (o: Record<string, string>) => ({ method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(o).toString() });

/** The client_secret a developer makes from Connect's .p8 key, Team ID and Key ID, as Apple's docs show. */
async function clientSecret(o: { srv?: RunningServer; sub?: string; iss?: string; kid?: string; aud?: string; exp?: number; iat?: number } = {}) {
  const s = o.srv ?? srv;
  const key = await importPKCS8(appleP8(s.sandbox.secretKey), "ES256");
  const now = Math.floor(Date.now() / 1000);
  return new SignJWT({})
    .setProtectedHeader({ alg: "ES256", kid: o.kid ?? appleKeyId(s.sandbox.publicKey) })
    .setIssuer(o.iss ?? appleTeamId(s.sandbox.publicKey))
    .setIssuedAt(o.iat ?? now)
    .setExpirationTime(o.exp ?? now + 3600)
    .setAudience(o.aud ?? "https://appleid.apple.com")
    .setSubject(o.sub ?? appleServicesId(s.sandbox.publicKey))
    .sign(key);
}

interface SignIn {
  email?: string;
  scope?: string;
  mode?: string;
  responseType?: string;
  nonce?: string;
  challenge?: string;
}
async function signIn(o: SignIn = {}, b = base(), clientId = sid()): Promise<Record<string, string>> {
  const q = new URLSearchParams({ client_id: clientId, redirect_uri: REDIRECT, response_type: o.responseType ?? "code", state: "st-apple" });
  const scope = o.scope ?? "name email";
  if (scope) q.set("scope", scope);
  q.set("response_mode", o.mode ?? (scope ? "form_post" : "query"));
  if (o.nonce) q.set("nonce", o.nonce);
  if (o.challenge) {
    q.set("code_challenge", o.challenge);
    q.set("code_challenge_method", "S256");
  }
  const page = await fetch(`${b}/auth/authorize?${q}`);
  const html = await page.text();
  expect(page.status).toBe(200);
  const card = forms(html).find((f) => f.fields.email === (o.email ?? "dana@example.com"))!;
  const back = await fetch(card.action, { ...form(card.fields), redirect: "manual" });
  if (back.status === 302) {
    const loc = new URL(back.headers.get("location")!);
    return Object.fromEntries(loc.hash ? new URLSearchParams(loc.hash.slice(1)) : loc.searchParams);
  }
  const page2 = await back.text();
  expect(page2).toContain("fake Apple sign-in");
  const posted = forms(page2);
  expect(posted[0]!.action).toBe(REDIRECT);
  return posted[0]!.fields;
}

const token = async (body: Record<string, string>, b = base()) => fetch(`${b}/auth/token`, form(body));
const exchange = async (code: string, extra: Record<string, string> = {}) => token({ client_id: sid(), client_secret: await clientSecret(), grant_type: "authorization_code", code, redirect_uri: REDIRECT, ...extra });
const expectApple = async (r: Response, error: string) => {
  expect(r.status).toBe(400);
  expect(await r.json()).toEqual({ error });
};

beforeAll(async () => {
  srv = await startTestServer({ apps: ["apple"] });
});
afterAll(async () => {
  await srv.stop();
});

describe("Apple: discovery and keys", () => {
  it("the discovery document and the keys, which stay the same", async () => {
    const d = (await (await fetch(`${base()}/.well-known/openid-configuration`)).json()) as any;
    expect(d).toMatchObject({ issuer: base(), authorization_endpoint: `${base()}/auth/authorize`, token_endpoint: `${base()}/auth/token`, revocation_endpoint: `${base()}/auth/revoke`, jwks_uri: `${base()}/auth/keys`, response_modes_supported: ["query", "fragment", "form_post"], scopes_supported: ["openid", "email", "name"], token_endpoint_auth_methods_supported: ["client_secret_post"] });
    const k = (await (await fetch(d.jwks_uri)).json()) as any;
    expect(k.keys[0]).toEqual({ kty: "RSA", kid: expect.stringMatching(/^[0-9A-Za-z]{10}$/), use: "sig", alg: "RS256", n: expect.any(String), e: "AQAB" });
    const again = (await (await fetch(d.jwks_uri)).json()) as any;
    expect(again).toEqual(k);
    expect(sentences()).toContain("Sent Apple's public keys for id tokens and notifications");
  });
});

describe("Apple: signing in", () => {
  it("authorize -> the card -> form_post with code and user (first time) -> token with an ES256 client_secret -> id token verified", async () => {
    const page = await (await fetch(`${base()}/auth/authorize?${new URLSearchParams({ client_id: sid(), redirect_uri: REDIRECT, response_type: "code", scope: "name email", response_mode: "form_post", state: "s" })}`)).text();
    expect(page).toContain("fake Apple sign-in");
    expect(page).not.toContain("emulate");
    expect(page).not.toContain(srv.sandbox.secretKey);
    expect(forms(page).map((f) => f.fields.email)).toEqual(["dana@example.com", "alex@example.com", "sam.okafor@example.com"]);

    const back = await signIn({ nonce: "nonce-1" });
    expect(Object.keys(back).sort()).toEqual(["code", "state", "user"]);
    expect(back.state).toBe("st-apple");
    expect(JSON.parse(back.user!)).toEqual({ name: { firstName: "Dana", lastName: "Whitfield" }, email: "dana@example.com" });
    const r = await exchange(back.code!);
    expect(r.status).toBe(200);
    const t = (await r.json()) as any;
    expect(Object.keys(t).sort()).toEqual(["access_token", "expires_in", "id_token", "refresh_token", "token_type"]);
    expect(t).toMatchObject({ token_type: "Bearer", expires_in: 3600 });
    const { payload, protectedHeader } = await jwtVerify(t.id_token, createRemoteJWKSet(new URL(`${base()}/auth/keys`)), { issuer: base(), audience: sid() });
    expect(protectedHeader.alg).toBe("RS256");
    expect(payload).toMatchObject({ email: "dana@example.com", email_verified: true, nonce: "nonce-1", nonce_supported: true, real_user_status: 2, at_hash: crypto.createHash("sha256").update(t.access_token).digest().subarray(0, 16).toString("base64url") });
    expect(payload.sub).toMatch(/^\d{6}\.[0-9a-f]{32}\.\d{4}$/);
    expect(payload.is_private_email).toBeUndefined();
    expect(payload.exp! - payload.iat!).toBe(86400);
    expect(sentences()).toContain("Dana Whitfield signed in with Apple on the fake card for the first time (name and email go with the answer)");
    expect(sentences()).toContain("Signed in Dana Whitfield with Apple (dana@example.com)");

    // the second time: no user JSON, no real_user_status, but the email is still in the id token
    const second = await signIn();
    expect(second.user).toBeUndefined();
    const t2 = (await (await exchange(second.code!)).json()) as any;
    const c2 = decodeJwt(t2.id_token);
    expect(c2.email).toBe("dana@example.com");
    expect(c2.real_user_status).toBeUndefined();
    expect(c2.sub).toBe(payload.sub);
  });

  it("Hide My Email: the app gets the private relay address", async () => {
    const back = await signIn({ email: "alex@example.com" });
    const user = JSON.parse(back.user!);
    expect(user.email).toMatch(/^[a-z0-9]{10}@privaterelay\.appleid\.com$/);
    const claims = decodeJwt(((await (await exchange(back.code!)).json()) as any).id_token);
    expect(claims).toMatchObject({ email: user.email, is_private_email: true, email_verified: true });
  });

  it("only name: user has only the name; no scope: query mode, no user", async () => {
    const back = await signIn({ email: "sam.okafor@example.com", scope: "name" });
    expect(JSON.parse(back.user!)).toEqual({ name: { firstName: "Sam", lastName: "Okafor" } });
    const plain = await signIn({ email: "sam.okafor@example.com", scope: "" });
    expect(Object.keys(plain).sort()).toEqual(["code", "state"]);
  });

  it("code id_token: the id token comes back with c_hash, in the fragment when no scope was asked for", async () => {
    const back = await signIn({ scope: "", responseType: "code id_token", mode: "fragment", nonce: "n-h" });
    const c = decodeJwt(back.id_token!);
    expect(c).toMatchObject({ nonce: "n-h", aud: sid(), c_hash: crypto.createHash("sha256").update(back.code!).digest().subarray(0, 16).toString("base64url") });
    const fp = await signIn({ responseType: "code id_token", email: "sam.okafor@example.com" });
    expect(fp.id_token).toBeTruthy();
  });

  it("the card refuses what Apple refuses: scopes without form_post, id_token alone, an unknown client", async () => {
    const q = (o: Record<string, string>) => `${base()}/auth/authorize?${new URLSearchParams({ client_id: sid(), redirect_uri: REDIRECT, response_type: "code", ...o })}`;
    const noForm = await fetch(q({ scope: "name email", response_mode: "query" }));
    expect(noForm.status).toBe(400);
    expect(await noForm.text()).toContain("response_mode must be form_post when name or email scope is requested.");
    const idOnly = await fetch(q({ response_type: "id_token", response_mode: "fragment" }));
    expect(await idOnly.text()).toContain("unsupported_response_type");
    const queryHybrid = await fetch(q({ response_type: "code id_token", response_mode: "query" }));
    expect(await queryHybrid.text()).toContain("must be fragment or form_post");
    const badScope = await fetch(q({ scope: "phone", response_mode: "form_post" }));
    expect(await badScope.text()).toContain("invalid_scope");
    const unknown = await fetch(q({ client_id: "com.someone.else" }));
    expect(unknown.status).toBe(400);
    expect(await unknown.text()).toContain("invalid_client");
  });
});

describe("Apple: the client_secret", () => {
  it("one signed with Connect's .p8 key is accepted; a tampered or wrong one is Apple's invalid_client", async () => {
    const back = await signIn({ scope: "" });
    const good = await clientSecret();
    const [h, p, s] = good.split(".");
    const claims = JSON.parse(Buffer.from(p!, "base64url").toString());
    const tampered = `${h}.${Buffer.from(JSON.stringify({ ...claims, exp: claims.exp + 60 })).toString("base64url")}.${s}`;
    const ex = (secret: string) => token({ client_id: sid(), client_secret: secret, grant_type: "authorization_code", code: back.code!, redirect_uri: REDIRECT });
    await expectApple(await ex(tampered), "invalid_client");
    expect(sentences()).toContain("Refused a Sign in with Apple token request: the client_secret's signature does not match this sandbox's key");
    await expectApple(await ex(await clientSecret({ kid: "ABCDEFGHIJ" })), "invalid_client");
    await expectApple(await ex(await clientSecret({ iss: "ABCDEFGHIJ" })), "invalid_client");
    await expectApple(await ex(await clientSecret({ sub: "com.other.app" })), "invalid_client");
    await expectApple(await ex(await clientSecret({ aud: "https://example.com" })), "invalid_client");
    await expectApple(await ex(await clientSecret({ exp: Math.floor(Date.now() / 1000) + 15777000 + 3600 })), "invalid_client");
    await expectApple(await ex(await clientSecret({ iat: Math.floor(Date.now() / 1000) - 7200, exp: Math.floor(Date.now() / 1000) - 60 })), "invalid_client");
    // HS256 with the secret key is not what Apple takes
    const hs = await new SignJWT({}).setProtectedHeader({ alg: "HS256", kid: appleKeyId(srv.sandbox.publicKey) }).setIssuer(appleTeamId(srv.sandbox.publicKey)).setIssuedAt().setExpirationTime("1h").setAudience("https://appleid.apple.com").setSubject(sid()).sign(new TextEncoder().encode(srv.sandbox.secretKey));
    await expectApple(await ex(hs), "invalid_client");
    await expectApple(await token({ client_id: sid(), grant_type: "authorization_code", code: back.code!, redirect_uri: REDIRECT }), "invalid_client");
    // ...and the code is still good for the right secret
    expect((await ex(good)).status).toBe(200);
    // a client_id that belongs to no sandbox
    await expectApple(await token({ client_id: "com.someone.else", client_secret: good, grant_type: "authorization_code", code: "x" }), "invalid_client");
  });
});

describe("Apple: the token endpoint's other refusals", () => {
  it("invalid_grant for a used or unknown code, invalid_client for another redirect_uri, invalid_request, unsupported_grant_type, invalid_scope", async () => {
    const back = await signIn({ scope: "" });
    await expectApple(await exchange(back.code!, { redirect_uri: "https://maplecrew.example/elsewhere" }), "invalid_client");
    expect((await exchange(back.code!)).status).toBe(200);
    await expectApple(await exchange(back.code!), "invalid_grant");
    await expectApple(await exchange("c0ffee"), "invalid_grant");
    await expectApple(await token({ client_id: sid(), client_secret: await clientSecret(), code: "x" }), "invalid_request");
    await expectApple(await token({ client_id: sid(), client_secret: await clientSecret(), grant_type: "password" }), "unsupported_grant_type");
    await expectApple(await token({ client_id: sid(), client_secret: await clientSecret(), grant_type: "client_credentials", scope: "openid" }), "invalid_scope");
    // Connect's try-it command: client credentials with a client_secret Lookalyke signs with the same .p8 key
    const mig = await token({ client_id: sid(), client_secret: appleClientSecretFor(srv.sandbox.secretKey, srv.sandbox.publicKey), grant_type: "client_credentials", scope: "user.migration" });
    expect(mig.status).toBe(200);
    expect(((await mig.json()) as any).token_type).toBe("Bearer");
  });

  it("PKCE: a sign-in link with code_challenge needs the matching code_verifier", async () => {
    const verifier = crypto.randomBytes(32).toString("base64url");
    const back = await signIn({ scope: "", challenge: crypto.createHash("sha256").update(verifier).digest("base64url") });
    await expectApple(await exchange(back.code!, { code_verifier: "y".repeat(43) }), "invalid_grant");
    await expectApple(await exchange(back.code!), "invalid_grant");
    expect((await exchange(back.code!, { code_verifier: verifier })).status).toBe(200);
  });
});

describe("Apple: refresh and revoke", () => {
  it("a refresh gives a new access token and id token (no new refresh token); revoking ends it and the next sign-in is a first one", async () => {
    const back = await signIn({ email: "sam.okafor@example.com" });
    const t = (await (await exchange(back.code!)).json()) as any;
    const r = await token({ client_id: sid(), client_secret: await clientSecret(), grant_type: "refresh_token", refresh_token: t.refresh_token });
    expect(r.status).toBe(200);
    const rj = (await r.json()) as any;
    expect(Object.keys(rj).sort()).toEqual(["access_token", "expires_in", "id_token", "token_type"]);
    expect(decodeJwt(rj.id_token).email).toBe("sam.okafor@example.com");

    const bad = await fetch(`${base()}/auth/revoke`, form({ client_id: sid(), client_secret: "nope", token: t.refresh_token, token_type_hint: "refresh_token" }));
    await expectApple(bad, "invalid_client");
    const rev = await fetch(`${base()}/auth/revoke`, form({ client_id: sid(), client_secret: await clientSecret(), token: t.refresh_token, token_type_hint: "refresh_token" }));
    expect(rev.status).toBe(200);
    expect(await rev.text()).toBe("");
    await expectApple(await token({ client_id: sid(), client_secret: await clientSecret(), grant_type: "refresh_token", refresh_token: t.refresh_token }), "invalid_grant");
    // revoking a token that is already gone is still 200
    expect((await fetch(`${base()}/auth/revoke`, form({ client_id: sid(), client_secret: await clientSecret(), token: t.refresh_token }))).status).toBe(200);
    const again = await signIn({ email: "sam.okafor@example.com" });
    expect(JSON.parse(again.user!).email).toBe("sam.okafor@example.com");
    expect(sentences()).toContain("Revoked sam.okafor@example.com's Sign in with Apple authorization for the app");
  });
});

describe("Apple: openid-client", () => {
  it("discovers, signs in with form_post, and verifies the id token", async () => {
    const config = await oidc.discovery(new URL(base()), sid(), await clientSecret(), undefined, { execute: [oidc.allowInsecureRequests] });
    const url = oidc.buildAuthorizationUrl(config, { redirect_uri: REDIRECT, scope: "openid name email", response_mode: "form_post", state: "oc", nonce: "oc-n" });
    const card = forms(await (await fetch(url)).text()).find((f) => f.fields.email === "alex@example.com")!;
    const posted = forms(await (await fetch(card.action, form(card.fields))).text())[0]!;
    const cb = new Request(REDIRECT, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(posted.fields).toString() });
    const tokens = await oidc.authorizationCodeGrant(config, cb, { expectedState: "oc", expectedNonce: "oc-n" });
    expect(tokens.claims()?.email).toMatch(/@privaterelay\.appleid\.com$/);
  });
});

describe("Apple: server-to-server notifications", () => {
  it("email-disabled, consent-revoked and account-deleted arrive as { payload: JWS } signed with the /auth/keys key", async () => {
    const rx = await receiver();
    const run = (id: string, params: Record<string, string> = {}) => srv.core.withLkAsync(srv.sandbox.id, "apple", async (lk) => appleApp.triggers!.find((t) => t.id === id)!.run(lk, params));
    try {
      srv.core.store.setWebhookTarget(srv.sandbox.id, "apple", `${rx.url}/apple/notifications`);
      const out = await run("email-disabled");
      expect(out.message).toMatch(/^Alex Morgan turned off email forwarding to [a-z0-9]{10}@privaterelay\.appleid\.com\. Sent to your app\.$/);
      const hit = await waitFor(() => rx.hits[0]);
      expect(hit.url).toBe("/apple/notifications");
      const body = JSON.parse(hit.body);
      expect(Object.keys(body)).toEqual(["payload"]);
      const { payload } = await jwtVerify(body.payload, createRemoteJWKSet(new URL(`${base()}/auth/keys`)), { issuer: base(), audience: sid() });
      expect(payload.jti).toMatch(/^[0-9a-f]{32}$/);
      expect(payload.events).toMatchObject({ type: "email-disabled", sub: expect.stringMatching(/^\d{6}\./), email: expect.stringMatching(/@privaterelay\.appleid\.com$/), is_private_email: "true", event_time: expect.any(Number) });
      expect(decodeProtectedHeader(body.payload).kid).toBe(decodeProtectedHeader(((await (await exchange((await signIn({ scope: "" })).code!)).json()) as any).id_token).kid);
      const lk = srv.core.withLk(srv.sandbox.id, "apple", (l) => l);
      expect(appleApp.data!.collections(lk)[0]!.records.find((r) => r.primary === "Alex Morgan")!.meta).toBe("forwarding off");
      await expect(run("email-enabled", { user: "dana@example.com" })).rejects.toThrow(/shares their own address/);

      await run("consent-revoked", { user: "dana@example.com" });
      const revoked = await waitFor(() => rx.hits.find((h) => decodeJwt(JSON.parse(h.body).payload).events && (decodeJwt(JSON.parse(h.body).payload).events as any).type === "consent-revoked"));
      expect((decodeJwt(JSON.parse(revoked.body).payload).events as any)).toEqual({ type: "consent-revoked", sub: expect.any(String), event_time: expect.any(Number) });
      // her next sign-in is a first one again
      expect(JSON.parse((await signIn()).user!).name.firstName).toBe("Dana");

      await run("account-deleted", { user: "sam.okafor@example.com" });
      await waitFor(() => rx.hits.find((h) => (decodeJwt(JSON.parse(h.body).payload).events as any).type === "account-deleted"));
      const card = await (await fetch(`${base()}/auth/authorize?${new URLSearchParams({ client_id: sid(), redirect_uri: REDIRECT, response_type: "code" })}`)).text();
      expect(forms(card).map((f) => f.fields.email)).not.toContain("sam.okafor@example.com");
      await waitFor(() => srv.core.activity(srv.sandbox.id).find((e) => e.kind === "webhook" && e.sentence.startsWith("Sent Apple's account-deleted notification: Sam Okafor deleted their Apple Account")));
      // the internal route is not reachable from outside
      const outside = await fetch(`${base()}/__lookalyke/notify`, { method: "POST", body: "{}" });
      expect(outside.status).toBe(400);
      expect(await outside.json()).toEqual({ error: "invalid_client" });
    } finally {
      srv.core.store.setWebhookTarget(srv.sandbox.id, "apple", null);
      await rx.close();
    }
  });

  it("with no address set, the trigger says nothing was sent", async () => {
    const out = await srv.core.withLkAsync(srv.sandbox.id, "apple", async (lk) => appleApp.triggers!.find((t) => t.id === "email-enabled")!.run(lk, {}));
    expect(out.message).toMatch(/Nothing was sent: set where Apple's notifications go in Webhooks\.$/);
  });
});

describe("Apple: Break things", () => {
  it("Errors answers in Apple's { error } shape", async () => {
    srv.core.setBehavior(srv.sandbox.id, "apple", { mode: "errors", errorStatus: 500 });
    try {
      const r = await token({ client_id: sid(), client_secret: await clientSecret(), grant_type: "refresh_token", refresh_token: "x" });
      expect(r.status).toBe(500);
      expect(await r.json()).toEqual({ error: "server_error" });
      srv.core.setBehavior(srv.sandbox.id, "apple", { mode: "errors", errorStatus: 401 });
      const u = await token({ client_id: sid(), grant_type: "refresh_token", refresh_token: "x" });
      expect(u.status).toBe(401);
      expect(await u.json()).toEqual({ error: "invalid_client" });
    } finally {
      srv.core.setBehavior(srv.sandbox.id, "apple", { mode: "normal" });
    }
  });
});

describe("Apple: keys and people survive a restart", () => {
  it("the same signing key, the same .p8 secret accepted, the refresh token still good", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lk-apple-"));
    const first = await startTestServer({ memory: false, dataDir: dir, apps: ["apple"] });
    try {
      const b = `${first.url}/apple`;
      const cid = appleServicesId(first.sandbox.publicKey);
      const back = await signIn({ scope: "email", email: "dana@example.com" }, b, cid);
      const t = (await (await token({ client_id: cid, client_secret: await clientSecret({ srv: first }), grant_type: "authorization_code", code: back.code!, redirect_uri: REDIRECT }, b)).json()) as any;
      await first.stop();
      dropEmulators(first.sandbox.id);
      const second = await startTestServer({ memory: false, dataDir: dir, apps: ["apple"] });
      try {
        const b2 = `${second.url}/apple`;
        await jwtVerify(t.id_token, createRemoteJWKSet(new URL(`${b2}/auth/keys`)), { audience: cid });
        const r = await token({ client_id: cid, client_secret: await clientSecret({ srv: second }), grant_type: "refresh_token", refresh_token: t.refresh_token }, b2);
        expect(r.status).toBe(200);
        expect(decodeJwt(((await r.json()) as any).id_token).sub).toBe(decodeJwt(t.id_token).sub);
      } finally {
        await second.stop();
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("the saved state never holds the sandbox's secret key or the .p8 key", () => {
    const doc = JSON.stringify(srv.core.store.loadDoc(srv.sandbox.id, "apple"));
    expect(doc).not.toContain(srv.sandbox.secretKey);
    expect(doc).not.toContain(appleP8(srv.sandbox.secretKey).split("\n")[1]!);
  });
});
