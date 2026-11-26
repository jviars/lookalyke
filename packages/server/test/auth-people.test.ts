import crypto from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { RunningServer } from "../src/index.js";
import { dash, PASSWORD, withOwner, type Dash } from "./dash.js";

const sha256 = (s: string) => crypto.createHash("sha256").update(s).digest("hex");

describe("invites and people", () => {
  let srv: RunningServer;
  let owner: Dash;
  beforeAll(async () => {
    ({ srv, owner } = await withOwner());
  });
  afterAll(() => srv.stop());

  it("an invite works once, lasts 7 days, and only its hash is stored", async () => {
    const made = await owner.post("/invites");
    expect(made.status).toBe(201);
    const { id, token, createdBy, expiresAt } = made.body;
    expect(token.length).toBeGreaterThan(20);
    expect(createdBy).toBe("Alex Morgan");
    expect(Math.round((expiresAt - Date.now()) / 86_400_000)).toBe(7);
    const rows = srv.core.store.db.prepare("select token_hash from invites where id = ?").all(id) as Array<{ token_hash: string }>;
    expect(rows[0]!.token_hash).toBe(sha256(token));
    expect(JSON.stringify(srv.core.store.db.prepare("select * from invites").all())).not.toContain(token);

    // Anyone with the link can look at it.
    const anon = dash(srv, { origin: srv.url });
    expect((await anon.get(`/auth/invite/${token}`)).body).toMatchObject({ valid: true, createdBy: "Alex Morgan", expiresAt });
    expect((await anon.get("/auth/invite/not-a-real-token")).status).toBe(404);
    expect((await anon.get("/auth/invite/not-a-real-token")).body.valid).toBe(false);

    // Later lists show the invite but cannot show its link.
    const list = (await owner.get("/invites")).body;
    expect(list).toEqual([{ id, token: "", createdBy: "Alex Morgan", expiresAt }]);

    // Joining: needs a real email and a long enough password, then signs the person in.
    expect((await anon.post(`/auth/invite/${token}/accept`, { name: "Sam", email: "sam@example.com", password: "short" })).status).toBe(400);
    expect((await anon.post(`/auth/invite/${token}/accept`, { name: "Sam", email: "alex@example.com", password: PASSWORD })).status).toBe(409);
    const joined = await anon.post(`/auth/invite/${token}/accept`, { name: "Sam Rivera", email: "sam@example.com", password: PASSWORD });
    expect(joined.status).toBe(200);
    expect(joined.body.person).toMatchObject({ name: "Sam Rivera", email: "sam@example.com" });
    expect(joined.body.person.owner).toBeUndefined();
    expect((await anon.get("/bootstrap")).status).toBe(200);

    // Single use.
    expect((await dash(srv).get(`/auth/invite/${token}`)).status).toBe(404);
    const again = await dash(srv, { origin: srv.url }).post(`/auth/invite/${token}/accept`, { name: "Eve", email: "eve@example.com", password: PASSWORD });
    expect(again.status).toBe(404);
    expect((await owner.get("/invites")).body).toEqual([]);
  });

  it("an expired invite is refused, and a revoked one is gone", async () => {
    const old = (await owner.post("/invites")).body;
    srv.core.store.db.prepare("update invites set expires_at = ? where id = ?").run(Date.now() - 1000, old.id);
    expect((await dash(srv).get(`/auth/invite/${old.token}`)).status).toBe(404);
    expect((await dash(srv, { origin: srv.url }).post(`/auth/invite/${old.token}/accept`, { name: "L", email: "late@example.com", password: PASSWORD })).status).toBe(404);

    const fresh = (await owner.post("/invites")).body;
    expect((await owner.del(`/invites/${fresh.id}`)).body).toEqual({ ok: true });
    expect((await dash(srv).get(`/auth/invite/${fresh.token}`)).status).toBe(404);
    expect((await owner.del(`/invites/${fresh.id}`)).status).toBe(404);
  });

  it("lists people, and removing one ends their sessions", async () => {
    const link = (await owner.post("/invites")).body;
    const jo = dash(srv, { origin: srv.url });
    const joined = await jo.post(`/auth/invite/${link.token}/accept`, { name: "Jo Park", email: "jo@example.com", password: PASSWORD });
    const joId = joined.body.person.id as string;

    const people = (await owner.get("/people")).body as Array<{ id: string; name: string; owner?: boolean }>;
    expect(people.map((p) => p.name)).toEqual(expect.arrayContaining(["Alex Morgan", "Jo Park", "Sam Rivera"]));
    expect(people[0]!.owner).toBe(true);
    const ownerId = people.find((p) => p.owner)!.id;

    // Nobody removes the owner or themselves.
    expect((await jo.del(`/people/${ownerId}`)).status).toBe(400);
    expect((await jo.del(`/people/${joId}`)).status).toBe(400);
    expect((await owner.del(`/people/${ownerId}`)).status).toBe(400);
    expect((await owner.del("/people/acct_nobody")).status).toBe(404);

    expect((await jo.get("/bootstrap")).status).toBe(200);
    expect((await owner.del(`/people/${joId}`)).body).toEqual({ ok: true });
    expect((await jo.get("/bootstrap")).status).toBe(401); // the session went with the account
    expect(srv.core.store.db.prepare("select count(*) c from sessions where account_id = ?").get(joId)).toEqual({ c: 0 });
    expect((await dash(srv, { origin: srv.url }).post("/auth/sign-in", { email: "jo@example.com", password: PASSWORD })).status).toBe(401);
  });

  it("bootstrap carries people and invites for accounts", async () => {
    const b = (await owner.get("/bootstrap")).body;
    expect(Array.isArray(b.people)).toBe(true);
    expect(Array.isArray(b.invites)).toBe(true);
    expect(b.session.mode).toBe("account");
  });
});

describe("your account", () => {
  let srv: RunningServer;
  let owner: Dash;
  beforeAll(async () => {
    ({ srv, owner } = await withOwner());
  });
  afterAll(() => srv.stop());

  it("changes the password, signing out the person's other sessions", async () => {
    const other = dash(srv, { origin: srv.url });
    await other.post("/auth/sign-in", { email: "alex@example.com", password: PASSWORD });
    expect((await other.get("/bootstrap")).status).toBe(200);

    expect((await owner.post("/account/password", { current: "wrong wrong wrong", next: "a brand new password" })).status).toBe(400);
    expect((await owner.post("/account/password", { current: PASSWORD, next: "short" })).status).toBe(400);
    expect((await owner.post("/account/password", { next: "a brand new password" })).status).toBe(400); // current is required
    const ok = await owner.post("/account/password", { current: PASSWORD, next: "a brand new password" });
    expect(ok.body).toEqual({ ok: true });

    expect((await owner.get("/bootstrap")).status).toBe(200); // this session stays
    expect((await other.get("/bootstrap")).status).toBe(401); // the other one does not
    const fresh = dash(srv, { origin: srv.url });
    expect((await fresh.post("/auth/sign-in", { email: "alex@example.com", password: PASSWORD })).status).toBe(401);
    expect((await fresh.post("/auth/sign-in", { email: "alex@example.com", password: "a brand new password" })).status).toBe(200);
  });

  it("changes name and email, and refuses an email someone else has", async () => {
    const link = (await owner.post("/invites")).body;
    await dash(srv, { origin: srv.url }).post(`/auth/invite/${link.token}/accept`, { name: "Taken", email: "taken@example.com", password: PASSWORD });
    expect((await owner.patch("/account", { email: "taken@example.com" })).status).toBe(409);
    expect((await owner.patch("/account", { email: "nonsense" })).status).toBe(400);
    expect((await owner.patch("/account", { name: "" })).status).toBe(400);
    const r = await owner.patch("/account", { name: "Alex M.", email: "alex.m@example.com" });
    expect(r.body).toMatchObject({ name: "Alex M.", email: "alex.m@example.com", owner: true });
  });

  it("keeps the person's preferences with their account", async () => {
    expect((await owner.patch("/account/prefs", { sidebarCollapsed: true })).body).toEqual({ sidebarCollapsed: true });
    expect((await owner.patch("/account/prefs", { lastSandbox: "main" })).body).toEqual({ sidebarCollapsed: true, lastSandbox: "main" });
    expect((await owner.patch("/account/prefs", { lastSandbox: "nope" })).status).toBe(404);
    expect((await owner.patch("/account/prefs", { sidebarCollapsed: "yes" })).status).toBe(400);
    const s = (await owner.get("/session")).body;
    expect(s.prefs).toEqual({ sidebarCollapsed: true, lastSandbox: "main" });
  });
});

