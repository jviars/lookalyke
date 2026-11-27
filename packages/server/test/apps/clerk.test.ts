import { createClerkClient, verifyToken } from "@clerk/backend";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Webhook } from "svix";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { lkClientId } from "../../src/apps/kit.js";
import clerkApp from "../../src/apps/clerk/index.js";
import { dropEmulators } from "../../src/emulate-adapter.js";
import { receiver, startTestServer, waitFor } from "../helpers.js";
import type { RunningServer } from "../../src/index.js";

let srv: RunningServer;
let clerk: ReturnType<typeof createClerkClient>;
const base = () => `${srv.url}/clerk`;
const key = () => srv.sandbox.secretKey;
const rows = () => srv.core.activity(srv.sandbox.id, { appId: "clerk" });
const sentences = () => rows().map((r) => r.sentence);
const webhookSecret = () => srv.core.store.webhookConfig(srv.sandbox.id, "clerk").secret;
const call = (p: string, init: RequestInit & { json?: unknown; token?: string } = {}) => {
  const headers = new Headers(init.headers);
  if (init.token !== "") headers.set("authorization", `Bearer ${init.token ?? key()}`);
  if (init.json !== undefined) headers.set("content-type", "application/json");
  return fetch(`${base()}${p}`, { ...init, headers, body: init.json !== undefined ? JSON.stringify(init.json) : init.body });
};

beforeAll(async () => {
  srv = await startTestServer({ apps: ["clerk"] });
  clerk = createClerkClient({ secretKey: key(), apiUrl: base() });
});
afterEach(() => {
  srv.core.store.setWebhookTarget(srv.sandbox.id, "clerk", null);
});
afterAll(async () => {
  await waitFor(() => srv.core.store.listDeliveries(srv.sandbox.id, { limit: 500 }).every((d) => d.state !== "pending"), 3000).catch(() => {});
  await srv.stop();
});

describe("Clerk: keys and reads", () => {
  it("@clerk/backend lists users and counts them with the sandbox's key as its secretKey", async () => {
    const list = await clerk.users.getUserList();
    expect(list.totalCount).toBe(1);
    expect(list.data[0]!.emailAddresses[0]!.emailAddress).toBe("test@example.com");
    expect(await clerk.users.getCount()).toBe(1);
    expect(sentences()).toContain("Listed 1 user in Clerk");
    expect(sentences()).toContain("Counted 1 user in Clerk");
  });
});

describe("Clerk: writes", () => {
  it("creates a user, looks one up by email, and says so in plain words", async () => {
    const dana = await clerk.users.createUser({ emailAddress: ["dana@example.com"], firstName: "Dana", lastName: "Whitfield", password: "correct-horse-battery" });
    expect(dana.id).toMatch(/^user_/);
    expect(dana.primaryEmailAddress?.emailAddress).toBe("dana@example.com");
    const found = await clerk.users.getUserList({ emailAddress: ["dana@example.com"] });
    expect(found.data.map((u) => u.id)).toEqual([dana.id]);
    const one = await clerk.users.getUser(dana.id);
    expect(one.firstName).toBe("Dana");
    const s = sentences();
    expect(s).toContain("Created user dana@example.com in Clerk");
    expect(s).toContain("Looked up user dana@example.com in Clerk");
    expect(rows().find((r) => r.sentence === "Created user dana@example.com in Clerk")!.title).toBe("Create user");
    const updated = await clerk.users.updateUser(dana.id, { firstName: "Danielle", publicMetadata: { plan: "pro" } });
    expect(updated.publicMetadata).toEqual({ plan: "pro" });
    expect(sentences()).toContain("Updated user dana@example.com in Clerk");
    expect(sentences()[0]).toBe("Replaced the metadata of dana@example.com in Clerk");
  });

  it("refuses a second user with the same email in Clerk's shape", async () => {
    const r = await call("/v1/users", { method: "POST", json: { email_address: ["dana@example.com"] } });
    expect(r.status).toBe(422);
    expect(await r.json()).toMatchObject({ errors: [{ code: "form_identifier_exists", message: "That email address is taken. Please try another.", meta: { param_name: "email_address" } }], clerk_trace_id: expect.any(String) });
    await expect(clerk.users.createUser({ emailAddress: ["dana@example.com"] })).rejects.toMatchObject({ status: 422, errors: [{ code: "form_identifier_exists" }] });
  });

  it("makes an organization and adds a member", async () => {
    const dana = (await clerk.users.getUserList({ emailAddress: ["dana@example.com"] })).data[0]!;
    const org = await clerk.organizations.createOrganization({ name: "Maple Crew", createdBy: dana.id });
    expect(org.slug).toBe("maple-crew");
    const sam = await clerk.users.createUser({ emailAddress: ["sam@example.com"], firstName: "Sam" });
    const m = await clerk.organizations.createOrganizationMembership({ organizationId: org.id, userId: sam.id, role: "org:member" });
    expect(m.role).toBe("org:member");
    expect(sentences()).toContain("Created organization \u201cMaple Crew\u201d in Clerk");
    expect(sentences()).toContain("Added sam@example.com to \u201cMaple Crew\u201d in Clerk as member");
    const members = await clerk.organizations.getOrganizationMembershipList({ organizationId: org.id });
    expect(members.totalCount).toBe(2);
  });

  it("makes a session and a session token that verifies against Clerk's own JWKS endpoint", async () => {
    const dana = (await clerk.users.getUserList({ emailAddress: ["dana@example.com"] })).data[0]!;
    const session = await clerk.sessions.createSession({ userId: dana.id });
    const token = await clerk.sessions.getToken(session.id, "");
    expect(token.jwt.split(".")).toHaveLength(3);
    // verify it the way a server does: fetch the JWKS with the secret key and check the RS256 signature
    const [h, p, sig] = token.jwt.split(".") as [string, string, string];
    const header = JSON.parse(Buffer.from(h, "base64url").toString());
    const jwks = (await (await call("/v1/jwks")).json()) as { keys: Array<Record<string, string>> };
    const jwk = jwks.keys.find((k) => k.kid === header.kid)!;
    expect(crypto.verify("RSA-SHA256", Buffer.from(`${h}.${p}`), crypto.createPublicKey({ key: jwk as any, format: "jwk" }), Buffer.from(sig, "base64url"))).toBe(true);
    const claims = JSON.parse(Buffer.from(p, "base64url").toString());
    expect(claims).toMatchObject({ sub: dana.id, sid: session.id, iss: base() });
  });

  it("@clerk/backend's verifyToken accepts a session token, which is version 2 with the organization in `o`", async () => {
    const dana = (await clerk.users.getUserList({ emailAddress: ["dana@example.com"] })).data[0]!;
    const session = await clerk.sessions.createSession({ userId: dana.id });
    const token = await clerk.sessions.getToken(session.id, "");
    // the header says which kind of token it is; the SDK refuses one that does not
    expect(JSON.parse(Buffer.from(token.jwt.split(".")[0]!, "base64url").toString())).toMatchObject({ alg: "RS256", typ: "JWT", cat: "cl_B7d4PD111AAA" });
    const claims = (await verifyToken(token.jwt, { secretKey: key(), apiUrl: base() })) as any;
    expect(claims).toMatchObject({ sub: dana.id, sid: session.id, iss: base(), v: 2, jti: expect.any(String) });
    expect(claims.exp - claims.iat).toBe(3600);
    // dana made Maple Crew, so she is its admin: the role has no `org:` prefix, the permissions are fea / per / fpm
    expect(claims.o).toMatchObject({ id: expect.stringMatching(/^org_/), slg: "maple-crew", rol: "admin" });
    expect(claims.fea.split(",")).toContain("o:sys_memberships");
    expect(claims.o.per.split(",")).toEqual(expect.arrayContaining(["manage", "read"]));
    expect(claims.o.fpm.split(",")).toHaveLength(claims.fea.split(",").length);
    expect(claims.org_id).toBeUndefined();
    // a lifetime the app asks for, and a token from a JWT template (its own kind, which verifyToken also accepts)
    const short = (await verifyToken((await clerk.sessions.getToken(session.id, "", 120)).jwt, { secretKey: key(), apiUrl: base() })) as any;
    expect(short.exp - short.iat).toBe(120);
    const templated = await clerk.sessions.getToken(session.id, "supabase");
    expect(JSON.parse(Buffer.from(templated.jwt.split(".")[0]!, "base64url").toString()).cat).toBe("cl_B7d4PD222AAA");
    expect(await verifyToken(templated.jwt, { secretKey: key(), apiUrl: base() })).toMatchObject({ sub: dana.id });
  });

  it("authenticateRequest signs in a Bearer session token, given a publishable key in Clerk's own format", async () => {
    // pk_test_ + base64("<Frontend API host>$"): the sandbox's public key is not one, so make one from this server's host
    const publishableKey = `pk_test_${Buffer.from(`${new URL(srv.url).host}$`).toString("base64")}`;
    const withKey = createClerkClient({ secretKey: key(), publishableKey, apiUrl: base() });
    const dana = (await clerk.users.getUserList({ emailAddress: ["dana@example.com"] })).data[0]!;
    const session = await clerk.sessions.createSession({ userId: dana.id });
    const token = await clerk.sessions.getToken(session.id, "");
    const state = await withKey.authenticateRequest(new Request("http://app.local/api/me", { headers: { authorization: `Bearer ${token.jwt}` } }));
    expect(state.status).toBe("signed-in");
    expect(state.toAuth()).toMatchObject({ userId: dana.id, sessionId: session.id, orgSlug: "maple-crew", orgRole: "org:admin" });
    expect((state.toAuth() as any).orgPermissions).toEqual(expect.arrayContaining(["org:sys_memberships:manage", "org:sys_profile:delete"]));
    const notKey = createClerkClient({ secretKey: key(), publishableKey: srv.sandbox.publicKey, apiUrl: base() });
    await expect(notKey.authenticateRequest(new Request("http://app.local/api/me", { headers: { authorization: `Bearer ${token.jwt}` } }))).rejects.toThrow(/Publishable key not valid/);
  });

  it("timestamps are milliseconds, as Clerk's are", async () => {
    const dana = (await clerk.users.getUserList({ emailAddress: ["dana@example.com"] })).data[0]!;
    expect(Math.abs(dana.createdAt - Date.now())).toBeLessThan(120_000);
    const raw = (await (await call(`/v1/users/${dana.id}`)).json()) as any;
    expect(raw.created_at).toBeGreaterThan(1e12);
    expect(raw.email_addresses[0].created_at).toBeGreaterThan(1e12);
    const session = await clerk.sessions.createSession({ userId: dana.id });
    expect(session.expireAt).toBeGreaterThan(Date.now());
    expect(session.expireAt).toBeLessThan(Date.now() + 400 * 86_400_000);
  });

  it("metadata: PATCH deep-merges and null removes a key, PUT replaces, and plain PATCH leaves metadata alone (API version 2026-05-12)", async () => {
    const u = await clerk.users.createUser({ emailAddress: ["meta@example.com"], publicMetadata: { plan: { name: "pro", seats: 3 }, keep: true } });
    const merged = await clerk.users.updateUserMetadata(u.id, { publicMetadata: { plan: { seats: 5 }, keep: null } as any });
    expect(merged.publicMetadata).toEqual({ plan: { name: "pro", seats: 5 } });
    const replaced = await clerk.users.replaceUserMetadata(u.id, { publicMetadata: { only: "this" } });
    expect(replaced.publicMetadata).toEqual({ only: "this" });
    // the general update no longer takes metadata...
    const plain = (await (await call(`/v1/users/${u.id}`, { method: "PATCH", json: { first_name: "Meta", public_metadata: { ignored: true } } })).json()) as any;
    expect(plain).toMatchObject({ first_name: "Meta", public_metadata: { only: "this" } });
    // ...unless the request asks for the API as it was before
    const old = (await (await call(`/v1/users/${u.id}`, { method: "PATCH", headers: { "clerk-api-version": "2025-11-10" }, json: { public_metadata: { old: true } } })).json()) as any;
    expect(old.public_metadata).toEqual({ old: true });
    // organizations have the same pair of endpoints
    const dana = (await clerk.users.getUserList({ emailAddress: ["dana@example.com"] })).data[0]!;
    const org = await clerk.organizations.createOrganization({ name: "Meta Crew", createdBy: dana.id });
    expect((await clerk.organizations.replaceOrganizationMetadata(org.id, { publicMetadata: { tier: { name: "gold", perks: 2 } } })).publicMetadata).toEqual({ tier: { name: "gold", perks: 2 } });
    expect((await clerk.organizations.updateOrganizationMetadata(org.id, { publicMetadata: { tier: { perks: 3 } } })).publicMetadata).toEqual({ tier: { name: "gold", perks: 3 } });
    expect((await clerk.organizations.updateOrganization(org.id, { name: "Meta Crew 2" })).name).toBe("Meta Crew 2");
    await clerk.users.deleteUser(u.id);
  });

  it("invites several people to an organization in one call, and removing a member answers the membership", async () => {
    const dana = (await clerk.users.getUserList({ emailAddress: ["dana@example.com"] })).data[0]!;
    const org = await clerk.organizations.createOrganization({ name: "Bulk Crew", createdBy: dana.id });
    const invited = await clerk.organizations.createOrganizationInvitationBulk(org.id, [
      { emailAddress: "one@example.com", role: "org:member", inviterUserId: dana.id },
      { emailAddress: "two@example.com", role: "org:admin", inviterUserId: dana.id },
    ]);
    expect(invited.totalCount).toBe(2);
    expect(invited.data.map((i) => [i.emailAddress, i.role])).toEqual([["one@example.com", "org:member"], ["two@example.com", "org:admin"]]);
    const sam = (await clerk.users.getUserList({ emailAddress: ["sam@example.com"] })).data[0]!;
    await clerk.organizations.createOrganizationMembership({ organizationId: org.id, userId: sam.id, role: "org:member" });
    // adding the same person again is Clerk's 400
    const again = await call(`/v1/organizations/${org.id}/memberships`, { method: "POST", json: { user_id: sam.id, role: "org:member" } });
    expect(again.status).toBe(400);
    expect(((await again.json()) as any).errors[0]).toMatchObject({ code: "already_a_member_in_organization", message: "already a member" });
    const gone = await clerk.organizations.deleteOrganizationMembership({ organizationId: org.id, userId: sam.id });
    expect(gone).toMatchObject({ role: "org:member", organization: { id: org.id }, publicUserData: { userId: sam.id } });
    expect((await clerk.organizations.getOrganizationMembershipList({ organizationId: org.id })).totalCount).toBe(1);
  });

  it("filters the user list by id, external id, username, organization and banned, and counts the same way", async () => {
    const ext = await clerk.users.createUser({ emailAddress: ["ext@example.com"], externalId: "crm_42", username: "ext_user" });
    const dana = (await clerk.users.getUserList({ emailAddress: ["dana@example.com"] })).data[0]!;
    expect((await clerk.users.getUserList({ externalId: ["crm_42"] })).data.map((u) => u.id)).toEqual([ext.id]);
    expect(await clerk.users.getCount({ externalId: ["crm_42"] })).toBe(1);
    expect((await clerk.users.getUserList({ userId: [dana.id, ext.id] })).data.map((u) => u.id).sort()).toEqual([dana.id, ext.id].sort());
    expect((await clerk.users.getUserList({ userId: [`-${ext.id}`] })).data.map((u) => u.id)).not.toContain(ext.id);
    expect((await clerk.users.getUserList({ username: ["ext_user"] })).data.map((u) => u.id)).toEqual([ext.id]);
    const org = (await clerk.organizations.getOrganizationList({ query: "Maple Crew" })).data[0]!;
    const inOrg = (await clerk.users.getUserList({ organizationId: [org.id] })).data.map((u) => u.id);
    expect(inOrg).toContain(dana.id);
    expect(inOrg).not.toContain(ext.id);
    await clerk.users.banUser(ext.id);
    expect((await clerk.users.getUserList({ banned: true } as any)).data.map((u) => u.id)).toEqual([ext.id]);
    await clerk.users.deleteUser(ext.id);
  });

  it("checks a password: right is { verified: true }, wrong is Clerk's 422 incorrect_password", async () => {
    const u = await clerk.users.createUser({ emailAddress: ["pw@example.com"], password: "correct-horse-battery" });
    expect(await clerk.users.verifyPassword({ userId: u.id, password: "correct-horse-battery" })).toEqual({ verified: true });
    await expect(clerk.users.verifyPassword({ userId: u.id, password: "nope" })).rejects.toMatchObject({ status: 422, errors: [{ code: "incorrect_password" }] });
    await clerk.users.deleteUser(u.id);
  });

  it("lists sessions as a bare array, or wrapped when paginated=true is sent (as the SDK does)", async () => {
    const dana = (await clerk.users.getUserList({ emailAddress: ["dana@example.com"] })).data[0]!;
    const bare = (await (await call(`/v1/sessions?user_id=${dana.id}`)).json()) as any;
    expect(Array.isArray(bare)).toBe(true);
    expect(bare[0]).toMatchObject({ object: "session", user_id: dana.id });
    const wrapped = (await (await call(`/v1/sessions?user_id=${dana.id}&paginated=true`)).json()) as any;
    expect(wrapped.total_count).toBe(bare.length);
    expect((await clerk.sessions.getSessionList({ userId: dana.id })).totalCount).toBe(bare.length);
  });
});

describe("Clerk: errors", () => {
  it("a wrong key is refused in Clerk's shape, and the SDK raises it", async () => {
    const r = await call("/v1/users", { token: "lk_secret_deadbeefdeadbeef" });
    expect(r.status).toBe(401);
    // Clerk's code and words for a key it does not know; the long message is Lookalyke's hint
    expect(await r.json()).toMatchObject({ errors: [{ message: "The provided Clerk Secret Key is invalid. Make sure that your Clerk Secret Key is correct.", long_message: expect.stringContaining("Invalid API key"), code: "clerk_key_invalid", meta: {} }], clerk_trace_id: expect.any(String) });
    const bad = createClerkClient({ secretKey: "sk_test_nope", apiUrl: base() });
    await expect(bad.users.getUserList()).rejects.toMatchObject({ status: 401, errors: [{ code: "clerk_key_invalid" }] });
    const none = await call("/v1/users", { token: "" });
    expect(none.status).toBe(401);
    expect(((await none.json()) as any).errors[0]).toMatchObject({ code: "authorization_header_format_invalid", message: "Invalid Authorization header format" });
  });

  it("a path nothing answers is Clerk's 404, not the plugin's", async () => {
    const r = await call("/v1/nothing_here");
    expect(r.status).toBe(404);
    expect(await r.json()).toEqual({ errors: [{ message: "not found", long_message: "Resource not found", code: "resource_not_found", meta: {} }], clerk_trace_id: expect.any(String) });
  });

  it("a missing user is Clerk's 404 with a snake_case code and a trace id", async () => {
    const r = await call("/v1/users/user_nope");
    expect(r.status).toBe(404);
    expect(await r.json()).toMatchObject({ errors: [{ code: "resource_not_found", message: "User not found" }], clerk_trace_id: expect.any(String) });
    expect(sentences()[0]).toBe("Couldn't look up user user_nope in Clerk: User not found (Clerk answered 404)");
  });

  it("Break things: Errors answers the chosen status in Clerk's shape", async () => {
    srv.core.setBehavior(srv.sandbox.id, "clerk", { mode: "errors", errorStatus: 500 });
    try {
      const r = await call("/v1/users");
      expect(r.status).toBe(500);
      expect(await r.json()).toMatchObject({ errors: [{ code: "internal_server_error", message: "Internal server error", long_message: expect.stringContaining("Break things") }], clerk_trace_id: expect.any(String) });
      srv.core.setBehavior(srv.sandbox.id, "clerk", { mode: "errors", errorStatus: 429 });
      const limited = await call("/v1/users");
      expect(limited.status).toBe(429);
      expect(((await limited.json()) as any).errors[0].code).toBe("too_many_requests");
    } finally {
      srv.core.setBehavior(srv.sandbox.id, "clerk", { mode: "normal" });
    }
    expect((await call("/v1/users")).status).toBe(200);
  });
});

describe("Clerk: the publishable key", () => {
  it("the sandbox's public key reads the Frontend API paths a browser needs, and nothing else", async () => {
    const pk = srv.sandbox.publicKey;
    const env = await call("/v1/environment", { token: pk });
    expect(env.status).toBe(200);
    expect(await env.json()).toMatchObject({ object: "environment", auth_config: { object: "auth_config" }, display_config: { instance_environment_type: "development", application_name: "main" } });
    const client = await call("/v1/client", { token: pk });
    expect(client.status).toBe(200);
    expect(((await client.json()) as any).response).toMatchObject({ object: "client", sessions: [] });
    // the key can also ride in a query parameter, as a browser sends it
    const viaQuery = await fetch(`${base()}/v1/environment?__clerk_publishable_key=${pk}`);
    expect(viaQuery.status).toBe(200);
    const denied = await call("/v1/users", { token: pk });
    expect(denied.status).toBe(403);
    expect(await denied.json()).toMatchObject({ errors: [{ code: "forbidden" }], clerk_trace_id: expect.any(String) });
    expect(sentences()).toContain("A browser read the Clerk environment with the publishable key");
  });
});

describe("Clerk: records survive a rebuild", () => {
  it("users are still there after the emulator is dropped and rebuilt from the saved snapshot", async () => {
    const made = await clerk.users.createUser({ emailAddress: ["keep.me@example.com"] });
    dropEmulators(srv.sandbox.id);
    const again = await clerk.users.getUser(made.id);
    expect(again.primaryEmailAddress?.emailAddress).toBe("keep.me@example.com");
  });

  it("and across a real restart of the server (same data folder)", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lk-clerk-"));
    const first = await startTestServer({ memory: false, dataDir: dir, apps: ["clerk"] });
    const k = first.sandbox.secretKey;
    const made = await createClerkClient({ secretKey: k, apiUrl: `${first.url}/clerk` }).users.createUser({ emailAddress: ["before.restart@example.com"] });
    await first.stop();
    dropEmulators(first.sandbox.id); // a new process has no emulators in memory: everything comes back from the saved snapshot
    const second = await startTestServer({ memory: false, dataDir: dir, apps: ["clerk"] });
    try {
      const again = await createClerkClient({ secretKey: k, apiUrl: `${second.url}/clerk` }).users.getUser(made.id);
      expect(again.primaryEmailAddress?.emailAddress).toBe("before.restart@example.com");
    } finally {
      await second.stop();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("the snapshot never holds the sandbox's keys", () => {
    const text = JSON.stringify(srv.core.store.loadDoc(srv.sandbox.id, "clerk"));
    expect(text).not.toContain(key());
    expect(text).not.toContain(srv.sandbox.publicKey);
  });
});

describe("Clerk: webhooks", () => {
  it("creating, updating and deleting a user send Svix-signed events that the svix library accepts", async () => {
    const rx = await receiver();
    try {
      srv.core.store.setWebhookTarget(srv.sandbox.id, "clerk", `${rx.url}/clerk`);
      const wh = new Webhook(webhookSecret());
      const verify = (hit: { headers: Record<string, any>; body: string }) => {
        wh.verify(hit.body, { "svix-id": hit.headers["svix-id"], "svix-timestamp": hit.headers["svix-timestamp"], "svix-signature": hit.headers["svix-signature"] }); // throws if the signature is wrong
        return JSON.parse(hit.body);
      };

      const user = await clerk.users.createUser({ emailAddress: ["hook.me@example.com"], firstName: "Hook" });
      const created = await waitFor(() => rx.hits.find((h) => JSON.parse(h.body).type === "user.created"));
      const event = verify(created);
      expect(event).toMatchObject({ object: "event", type: "user.created", data: { id: user.id, email_addresses: [{ email_address: "hook.me@example.com" }] }, instance_id: expect.stringMatching(/^ins_/), timestamp: expect.any(Number), event_attributes: { http_request: expect.any(Object) } });
      expect(String(created.headers["svix-id"])).toMatch(/^msg_/);
      expect(String(created.headers["user-agent"])).toMatch(/^Svix-Webhooks/);
      // the same header set signed with another secret does not verify
      expect(() => new Webhook(`whsec_${Buffer.from("another secret").toString("base64")}`).verify(created.body, { "svix-id": created.headers["svix-id"] as string, "svix-timestamp": created.headers["svix-timestamp"] as string, "svix-signature": created.headers["svix-signature"] as string })).toThrow();

      await clerk.users.updateUser(user.id, { firstName: "Hooked" });
      const updated = await waitFor(() => rx.hits.find((h) => JSON.parse(h.body).type === "user.updated"));
      expect(verify(updated).data.first_name).toBe("Hooked");

      await clerk.users.deleteUser(user.id);
      const deleted = await waitFor(() => rx.hits.find((h) => JSON.parse(h.body).type === "user.deleted"));
      expect(verify(deleted).data).toEqual({ deleted: true, id: user.id, object: "user" });

      await waitFor(() => srv.core.activity(srv.sandbox.id).find((e) => e.kind === "webhook" && e.sentence.startsWith("Sent Clerk user.created for hook.me@example.com") && e.sentence.includes("It answered 200")));
    } finally {
      await rx.close();
    }
  });

  it("a failed delivery is retried with the same svix-id, and every attempt is signed", async () => {
    let fail = true;
    const rx = await receiver(() => (fail ? 500 : 200));
    try {
      srv.core.store.setWebhookTarget(srv.sandbox.id, "clerk", `${rx.url}/retry`);
      await clerk.users.createUser({ emailAddress: ["retry.me@example.com"] });
      await waitFor(() => rx.hits.length >= 2, 5000);
      fail = false;
      const [a, b] = rx.hits;
      expect(a!.headers["svix-id"]).toBe(b!.headers["svix-id"]);
      const wh = new Webhook(webhookSecret());
      for (const h of [a!, b!]) wh.verify(h.body, { "svix-id": h.headers["svix-id"] as string, "svix-timestamp": h.headers["svix-timestamp"] as string, "svix-signature": h.headers["svix-signature"] as string });
    } finally {
      await new Promise((r) => setTimeout(r, 300));
      await rx.close();
    }
  });

  it("organization and membership events go out too", async () => {
    const rx = await receiver();
    try {
      srv.core.store.setWebhookTarget(srv.sandbox.id, "clerk", `${rx.url}/org`);
      const dana = (await clerk.users.getUserList({ emailAddress: ["dana@example.com"] })).data[0]!;
      const org = await clerk.organizations.createOrganization({ name: "Hooked Crew", createdBy: dana.id });
      await waitFor(() => rx.hits.find((h) => JSON.parse(h.body).type === "organization.created"));
      const sam = (await clerk.users.getUserList({ emailAddress: ["sam@example.com"] })).data[0]!;
      await clerk.organizations.createOrganizationMembership({ organizationId: org.id, userId: sam.id, role: "org:member" });
      const m = await waitFor(() => rx.hits.find((h) => JSON.parse(h.body).type === "organizationMembership.created"));
      expect(JSON.parse(m.body).data).toMatchObject({ role: "org:member", organization: { name: "Hooked Crew" } });
      expect(JSON.parse(m.body).data.created_at).toBeGreaterThan(1e12); // milliseconds, like the API's answers
      // removing the member sends the membership itself, not a "deleted object" stub
      await clerk.organizations.deleteOrganizationMembership({ organizationId: org.id, userId: sam.id });
      const gone = await waitFor(() => rx.hits.find((h) => JSON.parse(h.body).type === "organizationMembership.deleted"));
      expect(JSON.parse(gone.body).data).toMatchObject({ object: "organization_membership", role: "org:member", organization: { name: "Hooked Crew" }, public_user_data: { user_id: sam.id } });
    } finally {
      await new Promise((r) => setTimeout(r, 100));
      await rx.close();
    }
  });

  it("signs exactly like Svix (the app's own sign function)", () => {
    const secret = `whsec_${Buffer.from("k".repeat(24)).toString("base64")}`;
    const out = clerkApp.sign!({ secret, url: "http://x", body: '{"a":1}', payload: {}, contentType: "application/json", event: "user.created", deliveryId: "whd_abc", timestamp: 1700000000 });
    expect(out["svix-id"]).toBe("msg_abc");
    expect(out["svix-timestamp"]).toBe("1700000000");
    const expected = crypto.createHmac("sha256", Buffer.from("k".repeat(24))).update('msg_abc.1700000000.{"a":1}').digest("base64");
    expect(out["svix-signature"]).toBe(`v1,${expected}`);
  });
});

describe("Clerk: the Busy spring week data", () => {
  it("has the crew, including dana@example.com, and the Maple Crew organization", async () => {
    srv.core.loadSeed(srv.sandbox.id, "busy-spring-week");
    const users = await clerk.users.getUserList({ limit: 20 });
    const emails = users.data.flatMap((u) => u.emailAddresses.map((e) => e.emailAddress));
    expect(emails).toEqual(expect.arrayContaining(["dana@example.com", "sam@example.com", "priya@example.com", "leo@example.com", "leo.martin@example.org"]));
    const dana = users.data.find((u) => u.username === "dana")!;
    expect(dana.publicMetadata).toEqual({ role: "scheduler" });
    const orgs = await clerk.organizations.getOrganizationList();
    expect(orgs.data.map((o) => o.slug)).toEqual(["maple-crew"]);
    const members = await clerk.organizations.getOrganizationMembershipList({ organizationId: orgs.data[0]!.id });
    expect(members.totalCount).toBe(3);
    const lookup = await clerk.users.getUserList({ emailAddress: ["dana@example.com"] });
    expect(lookup.data).toHaveLength(1);
  });
});

describe("Clerk: Clerk as an OAuth provider", () => {
  const redirect = "http://localhost:3000/api/auth/callback/clerk";
  const clientId = () => lkClientId(srv.sandbox.publicKey);
  const authorize = (extra = "") => fetch(`${base()}/oauth/authorize?client_id=${clientId()}&redirect_uri=${encodeURIComponent(redirect)}&response_type=code&scope=openid%20profile%20email&state=zz9${extra}`);

  async function code(email: string, extra: Record<string, string> = {}) {
    const list = await clerk.users.getUserList({ emailAddress: [email] });
    const id = list.data[0]!.id;
    const page = await (await authorize()).text();
    expect([...page.matchAll(/name="user_ref" value="([^"]+)"/g)].map((m) => m[1])).toContain(id);
    const cb = await fetch(`${base()}/oauth/authorize/callback`, {
      method: "POST",
      redirect: "manual",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ user_ref: id, redirect_uri: redirect, scope: "openid profile email", state: "zz9", nonce: "n1", client_id: clientId(), ...extra }),
    });
    expect(cb.status).toBe(302);
    const loc = new URL(cb.headers.get("location")!);
    expect(loc.searchParams.get("state")).toBe("zz9");
    return { code: loc.searchParams.get("code")!, userId: id };
  }

  it("the sign-in page is plainly labelled as Lookalyke's fake and lists the sandbox's users", async () => {
    const r = await authorize();
    expect(r.status).toBe(200);
    const html = await r.text();
    expect(html).toContain("Lookalyke \u00b7 <b>fake Clerk sign-in</b>");
    expect(html).toContain('<meta name="robots" content="noindex, nofollow">');
    expect(html).toContain("dana@example.com");
    expect(html).not.toMatch(/emulate/i);
    expect(sentences()).toContain("Showed the fake Clerk sign-in page");
  });

  it("a client id from another sandbox cannot reach this one", async () => {
    const r = await fetch(`${base()}/oauth/authorize?client_id=lookalyke-000000000000&redirect_uri=${encodeURIComponent(redirect)}`);
    expect(r.status).toBe(401);
    expect(((await r.json()) as any).errors[0].code).toBe("authorization_header_format_invalid");
  });

  it("signs in end to end: code, token (secret in the body), the userinfo of that person, and it survives a rebuild", async () => {
    const { code: c, userId } = await code("dana@example.com");
    const tok = await fetch(`${base()}/oauth/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "authorization_code", code: c, redirect_uri: redirect, client_id: clientId(), client_secret: key() }),
    });
    expect(tok.status).toBe(200);
    const t = (await tok.json()) as any;
    expect(t).toMatchObject({ token_type: "Bearer", scope: "openid profile email" });
    expect(t.access_token).toMatch(/^lkt_main_/);
    expect(JSON.parse(Buffer.from(t.id_token.split(".")[1], "base64url").toString())).toMatchObject({ sub: userId, email: "dana@example.com", aud: clientId() });
    const me = await call("/oauth/userinfo", { token: t.access_token });
    expect(await me.json()).toMatchObject({ sub: userId, email: "dana@example.com" });
    expect(sentences()).toContain("Looked up who signed in: dana@example.com");
    expect(sentences()).toContain("Swapped a sign-in code for a Clerk access token");
    expect(JSON.stringify(rows())).not.toContain(t.access_token);
    expect(JSON.stringify(rows())).not.toContain(key());
    dropEmulators(srv.sandbox.id);
    expect(((await (await call("/oauth/userinfo", { token: t.access_token })).json()) as any).sub).toBe(userId);
  });

  it("accepts the client secret as a Basic header (client_secret_basic), and a PKCE app with no secret", async () => {
    const { code: c } = await code("sam@example.com");
    const basic = await fetch(`${base()}/oauth/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", authorization: `Basic ${Buffer.from(`${clientId()}:${key()}`).toString("base64")}` },
      body: new URLSearchParams({ grant_type: "authorization_code", code: c, redirect_uri: redirect }),
    });
    expect(basic.status).toBe(200);
    expect(((await basic.json()) as any).access_token).toMatch(/^lkt_main_/);

    const verifier = "another-long-random-verifier-0987654321-zyxwvutsrq";
    const challenge = crypto.createHash("sha256").update(verifier).digest("base64url");
    const { code: p } = await code("sam@example.com", { code_challenge: challenge, code_challenge_method: "S256" });
    const pkce = await fetch(`${base()}/oauth/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "authorization_code", code: p, redirect_uri: redirect, client_id: clientId(), code_verifier: verifier }),
    });
    expect(pkce.status).toBe(200);
  });

  it("refuses a wrong client secret", async () => {
    const { code: c } = await code("dana@example.com");
    const bad = await fetch(`${base()}/oauth/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "authorization_code", code: c, redirect_uri: redirect, client_id: clientId(), client_secret: "nope" }),
    });
    expect(bad.status).toBe(401);
    expect(await bad.json()).toMatchObject({ error: "invalid_client" });
  });

  it("refuses a redirect address that is not an address", async () => {
    const r = await fetch(`${base()}/oauth/authorize?client_id=${clientId()}&redirect_uri=javascript:alert(1)`);
    expect(r.status).toBe(400);
  });
});

describe("Clerk: things that happen from outside (triggers) and Saved data", () => {
  it("someone signs up: the user exists and a signed webhook arrives", async () => {
    const rx = await receiver();
    try {
      srv.core.store.setWebhookTarget(srv.sandbox.id, "clerk", `${rx.url}/t`);
      const trigger = clerkApp.triggers!.find((t) => t.id === "user-signs-up")!;
      const out = await srv.core.withLkAsync(srv.sandbox.id, "clerk", async (lk) => trigger.run(lk, { email: "new.signup@example.com" }));
      expect(out.message).toMatch(/^new\.signup@example\.com signed up \(user_[0-9a-f]+\)\. Sent to 1 address\.$/);
      const hit = await waitFor(() => rx.hits.find((h) => JSON.parse(h.body).type === "user.created"));
      new Webhook(webhookSecret()).verify(hit.body, { "svix-id": hit.headers["svix-id"] as string, "svix-timestamp": hit.headers["svix-timestamp"] as string, "svix-signature": hit.headers["svix-signature"] as string });
      expect((await clerk.users.getUserList({ emailAddress: ["new.signup@example.com"] })).data).toHaveLength(1);
      const upd = clerkApp.triggers!.find((t) => t.id === "user-updates-profile")!;
      await srv.core.withLkAsync(srv.sandbox.id, "clerk", async (lk) => upd.run(lk, { first_name: "Renamed" }));
      expect((await waitFor(() => rx.hits.find((h) => JSON.parse(h.body).type === "user.updated" && JSON.parse(h.body).data.first_name === "Renamed")))).toBeTruthy();
    } finally {
      await new Promise((r) => setTimeout(r, 100));
      await rx.close();
    }
  });

  it("lists users, organizations and sessions from the snapshot", () => {
    const lk = srv.core.withLk(srv.sandbox.id, "clerk", (l) => l);
    const groups = clerkApp.data!.collections(lk);
    expect(groups.map((g) => g.id)).toEqual(["users", "orgs", "sessions"]);
    expect(groups[0]!.records.map((r) => r.primary)).toContain("dana@example.com");
    expect(groups[1]!.records.map((r) => r.primary)).toContain("Maple Crew");
  });
});
