import { createClerkClient } from "@clerk/backend";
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
});

describe("Clerk: errors", () => {
  it("a wrong key is refused in Clerk's shape, and the SDK raises it", async () => {
    const r = await call("/v1/users", { token: "lk_secret_deadbeefdeadbeef" });
    expect(r.status).toBe(401);
    expect(await r.json()).toMatchObject({ errors: [{ message: "Invalid authentication", long_message: expect.stringContaining("Invalid API key"), code: "authentication_invalid", meta: {} }], clerk_trace_id: expect.any(String) });
    const bad = createClerkClient({ secretKey: "sk_test_nope", apiUrl: base() });
    await expect(bad.users.getUserList()).rejects.toMatchObject({ status: 401, errors: [{ code: "authentication_invalid" }] });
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
    expect(((await r.json()) as any).errors[0].code).toBe("authentication_invalid");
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
