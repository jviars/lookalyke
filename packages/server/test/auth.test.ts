import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { start, type RunningServer } from "../src/index.js";
import { cookieLine, dash, PASSWORD, withOwner, type Dash } from "./dash.js";
import { startTestServer } from "./helpers.js";

const sha256 = (s: string) => crypto.createHash("sha256").update(s).digest("hex");

describe("local mode", () => {
  let srv: RunningServer;
  beforeAll(async () => {
    srv = await startTestServer();
  });
  afterAll(() => srv.stop());

  it("needs no credentials on a loopback copy with sign-in off", async () => {
    const d = dash(srv);
    const s = await d.get("/session");
    expect(s.body).toMatchObject({ mode: "local", person: null, hasPassword: false, passkeys: [], requireSignIn: false, firstRun: false });
    expect((await d.get("/bootstrap")).status).toBe(200);
  });

  it("is not local when a proxy has put its own address on the request", async () => {
    const r = await dash(srv).get("/bootstrap", { "x-forwarded-for": "203.0.113.9" });
    expect(r.status).toBe(401);
  });

  it("keeps this computer's preferences in the meta table", async () => {
    const d = dash(srv);
    const r = await d.patch("/account/prefs", { sidebarCollapsed: true });
    expect(r.body).toEqual({ sidebarCollapsed: true });
    expect(JSON.parse(srv.core.store.meta("local_prefs")!)).toMatchObject({ sidebarCollapsed: true });
    expect((await d.get("/session")).body.prefs.sidebarCollapsed).toBe(true);
    expect((await d.patch("/account/prefs", { sidebarCollapsed: null })).body.sidebarCollapsed).toBeNull();
  });

  it("has no account to change", async () => {
    const r = await dash(srv).patch("/account", { name: "Someone" });
    expect(r.status).toBe(403);
    expect(r.body.error).toMatch(/account/);
  });
});

describe("sign-in required", () => {
  let srv: RunningServer;
  let owner: Dash;
  beforeAll(async () => {
    ({ srv, owner } = await withOwner());
  });
  afterAll(() => srv.stop());

  it("turns away callers with no credentials, with the same shape every time", async () => {
    const anon = dash(srv);
    for (const p of ["/bootstrap", "/people", "/sandboxes", "/connect", "/activity"]) {
      const r = await anon.get(p);
      expect(r.status, p).toBe(401);
      expect(r.body).toEqual({ error: "Sign in first." });
    }
    expect((await anon.post("/reset")).status).toBe(401);
  });

  it("created the owner on first run, and says so", async () => {
    const s = await owner.get("/session");
    expect(s.body.mode).toBe("account");
    expect(s.body.person).toMatchObject({ name: "Alex Morgan", email: "alex@example.com", owner: true, lastSeen: "just now" });
    expect(s.body.hasPassword).toBe(true);
    expect(s.body.firstRun).toBe(false);
    expect(s.body.requireSignIn).toBe(true);
  });

  it("never puts a secret in /session", async () => {
    const text = JSON.stringify((await owner.get("/session")).body);
    for (const secret of [srv.sandbox.secretKey, srv.sandbox.publicKey, srv.adminToken, "scrypt$", "password_hash", "passwordHash", PASSWORD]) expect(text).not.toContain(secret);
    const anon = JSON.stringify((await dash(srv).get("/session")).body);
    expect(anon).toContain('"mode":"anonymous"');
    expect(JSON.parse(anon).prefs).toEqual({ sidebarCollapsed: null });
    for (const secret of [srv.sandbox.secretKey, srv.adminToken]) expect(anon).not.toContain(secret);
  });

  it("sets a session cookie that is HttpOnly, SameSite=Lax and kept only as a hash", async () => {
    const d = dash(srv, { origin: srv.url });
    const r = await d.post("/auth/sign-in", { email: "alex@example.com", password: PASSWORD });
    expect(r.status).toBe(200);
    const line = cookieLine(r, "lk_session");
    expect(line).toMatch(/HttpOnly/i);
    expect(line).toMatch(/SameSite=Lax/i);
    expect(line).toMatch(/Path=\/_lookalyke/);
    expect(line).not.toMatch(/Secure/i); // this copy is on http
    expect(Number(/Max-Age=(\d+)/i.exec(line)![1])).toBe(30 * 24 * 3600);
    const token = d.jar.get("lk_session")!;
    expect(token.length).toBeGreaterThan(30);
    const stored = srv.core.store.db.prepare("select token_hash from sessions").all() as Array<{ token_hash: string }>;
    expect(stored.map((s) => s.token_hash)).toContain(sha256(token));
    expect(stored.map((s) => s.token_hash)).not.toContain(token);
  });

  it("slides the session forward as it is used", async () => {
    const d = dash(srv, { origin: srv.url });
    await d.post("/auth/sign-in", { email: "alex@example.com", password: PASSWORD });
    const hash = sha256(d.jar.get("lk_session")!);
    srv.core.store.db.prepare("update sessions set expires_at = ? where token_hash = ?").run(Date.now() + 10 * 24 * 3600_000, hash);
    const r = await d.get("/session");
    expect(r.body.mode).toBe("account");
    const row = srv.core.store.db.prepare("select expires_at from sessions where token_hash = ?").get(hash) as { expires_at: number };
    expect(row.expires_at).toBeGreaterThan(Date.now() + 29 * 24 * 3600_000);
    expect(cookieLine(r, "lk_session")).toMatch(/Max-Age=/);
  });

  it("ends a session that has run out", async () => {
    const d = dash(srv, { origin: srv.url });
    await d.post("/auth/sign-in", { email: "alex@example.com", password: PASSWORD });
    srv.core.store.db.prepare("update sessions set expires_at = ? where token_hash = ?").run(Date.now() - 1000, sha256(d.jar.get("lk_session")!));
    expect((await d.get("/bootstrap")).status).toBe(401);
  });

  it("signs out: the cookie goes and so does the session", async () => {
    const d = dash(srv, { origin: srv.url });
    await d.post("/auth/sign-in", { email: "alex@example.com", password: PASSWORD });
    const token = d.jar.get("lk_session")!;
    const out = await d.post("/auth/sign-out");
    expect(out.body).toEqual({ ok: true });
    expect(cookieLine(out, "lk_session")).toMatch(/Max-Age=0/i);
    // Even if someone kept the old cookie, it is dead.
    const kept = dash(srv);
    kept.jar.set("lk_session", token);
    expect((await kept.get("/bootstrap")).status).toBe(401);
    expect((await d.post("/auth/sign-out")).body).toEqual({ ok: true }); // signing out twice is fine
  });

  it("answers a wrong password and an unknown email with the same words", async () => {
    const d = dash(srv, { origin: srv.url });
    const wrong = await d.post("/auth/sign-in", { email: "alex@example.com", password: "not the one" });
    const unknown = await d.post("/auth/sign-in", { email: "nobody@example.com", password: "not the one" });
    expect(wrong.status).toBe(401);
    expect(unknown.status).toBe(401);
    expect(wrong.body).toEqual(unknown.body);
    expect((await d.post("/auth/sign-in", { email: "", password: "" })).status).toBe(401);
  });

  it("limits sign-in attempts per address and email", async () => {
    const d = dash(srv, { origin: srv.url });
    const results: number[] = [];
    for (let i = 0; i < 10; i++) results.push((await d.post("/auth/sign-in", { email: "limited@example.com", password: "nope" })).status);
    expect(results.slice(0, 8)).toEqual(Array(8).fill(401));
    expect(results.slice(8)).toEqual([429, 429]);
    const blocked = await d.post("/auth/sign-in", { email: "limited@example.com", password: "nope" });
    expect(blocked.headers.get("retry-after")).toBe("600");
    expect(blocked.body.error).toMatch(/Too many/);
    // Another email is not affected.
    expect((await d.post("/auth/sign-in", { email: "alex@example.com", password: PASSWORD })).status).toBe(200);
  });

  it("behind a proxy, counts tries by the address the proxy names, so one person can't lock out the rest", async () => {
    const d = dash(srv, { origin: srv.url });
    const from = (ip: string) => ({ "x-forwarded-for": `198.51.100.250, ${ip}` });
    let last = 0;
    for (let i = 0; i < 61; i++) last = (await d.post("/auth/sign-in", { email: `spray${i}@example.com`, password: "nope" }, from("203.0.113.7"))).status;
    expect(last).toBe(429);
    expect((await d.post("/auth/sign-in", { email: "alex@example.com", password: PASSWORD }, from("203.0.113.8"))).status).toBe(200);
  }, 30_000); // 61 password checks, each slow on purpose

  it("refuses a second first run", async () => {
    const r = await dash(srv, { origin: srv.url }).post("/auth/first-run", { name: "Mallory", email: "m@example.com", password: PASSWORD });
    expect(r.status).toBe(409);
    expect(srv.core.store.countAccounts()).toBe(1);
  });

  it("refuses requests that come from another web page", async () => {
    const r = await dash(srv, { origin: "https://evil.example" }).post("/auth/sign-in", { email: "alex@example.com", password: PASSWORD });
    expect(r.status).toBe(403);
  });
});

describe("first run", () => {
  it("shows firstRun until the owner exists, and checks what it is given", async () => {
    const srv = await startTestServer({ requireSignIn: true });
    try {
      const d = dash(srv, { origin: srv.url });
      const s = await d.get("/session");
      expect(s.body).toMatchObject({ mode: "anonymous", person: null, firstRun: true });
      expect((await d.get("/bootstrap")).body).toEqual({ error: "Sign in first.", firstRun: true });
      expect((await d.post("/auth/first-run", { name: "A", email: "a@example.com", password: "short" })).status).toBe(400);
      expect((await d.post("/auth/first-run", { name: "A", email: "not-an-email", password: PASSWORD })).body.error).toMatch(/email/);
      expect(srv.core.store.countAccounts()).toBe(0);
      // The name is optional: it falls back to the part of the email before the @.
      const ok = await d.post("/auth/first-run", { email: "sam@example.com", password: PASSWORD });
      expect(ok.status).toBe(200);
      expect(ok.body.person.name).toBe("sam");
      expect((await d.get("/bootstrap")).status).toBe(200);
    } finally {
      await srv.stop();
    }
  });

  it("marks the cookie Secure when the public address is https", async () => {
    const srv = await startTestServer({ requireSignIn: true, publicUrl: "https://lookalyke.example.com", listen: false });
    try {
      const req = new Request("http://lookalyke.example.com/_lookalyke/api/auth/first-run", {
        method: "POST",
        headers: { host: "lookalyke.example.com", "content-type": "application/json", origin: "https://lookalyke.example.com" },
        body: JSON.stringify({ name: "A", email: "a@example.com", password: PASSWORD }),
      });
      const res = await srv.fetch(req);
      expect(res.status).toBe(200);
      const line = res.headers.getSetCookie().find((l) => l.startsWith("lk_session="))!;
      expect(line).toMatch(/; Secure/i);
      expect(line).toMatch(/HttpOnly/i);
    } finally {
      await srv.stop();
    }
  });
});

describe("the admin token", () => {
  it("lets the CLI in as the owner, with no person", async () => {
    const { srv } = await withOwner();
    try {
      const admin = dash(srv, { token: srv.adminToken });
      const s = await admin.get("/session");
      expect(s.body).toMatchObject({ mode: "admin", person: null, hasPassword: false, passkeys: [] });
      expect((await admin.get("/bootstrap")).status).toBe(200);
      expect((await admin.get("/people")).body).toHaveLength(1); // may list, but there is nobody to remove as
      expect((await admin.del("/people/acct_nobody")).status).toBe(404);
      const made = await admin.post("/invites");
      expect(made.body.createdBy).toBe("The command line");
      expect((await dash(srv, { token: `${srv.adminToken}x` }).get("/bootstrap")).status).toBe(401);
      expect((await dash(srv, { token: "lk_admin_wrong" }).get("/bootstrap")).status).toBe(401);
      // A token is never taken from the address.
      const viaUrl = await fetch(`${srv.url}/_lookalyke/api/bootstrap?token=${srv.adminToken}&admin_token=${srv.adminToken}`);
      expect(viaUrl.status).toBe(401);
      // The sandbox's own keys are not the admin token.
      expect((await dash(srv, { token: srv.sandbox.secretKey }).get("/bootstrap")).status).toBe(401);
      expect(srv.adminToken).toMatch(/^lk_admin_[A-Za-z0-9_-]{30,}$/);
    } finally {
      await srv.stop();
    }
  });

  it("memory mode keeps it in the temp folder, by port, until the server stops", async () => {
    const srv = await startTestServer();
    const file = path.join(os.tmpdir(), `lookalyke-${srv.port}.admin-token`);
    expect(fs.readFileSync(file, "utf8").trim()).toBe(srv.adminToken);
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    await srv.stop();
    expect(fs.existsSync(file)).toBe(false);
  });

  it("is kept in the data folder (mode 0600) and is the same after a restart", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lk-auth-"));
    try {
      const a = await start({ dataDir: dir, port: 0, quiet: true });
      const token = a.adminToken;
      const file = path.join(dir, "admin-token");
      expect(fs.readFileSync(file, "utf8").trim()).toBe(token);
      expect(fs.statSync(file).mode & 0o777).toBe(0o600);
      await a.stop();
      const b = await start({ dataDir: dir, port: 0, quiet: true });
      expect(b.adminToken).toBe(token);
      await b.stop();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("can be set with LOOKALYKE_ADMIN_TOKEN", async () => {
    const was = process.env.LOOKALYKE_ADMIN_TOKEN;
    process.env.LOOKALYKE_ADMIN_TOKEN = "lk_admin_chosen_by_the_owner_0123456789";
    try {
      const srv = await startTestServer({ requireSignIn: true });
      try {
        expect(srv.adminToken).toBe("lk_admin_chosen_by_the_owner_0123456789");
        expect((await dash(srv, { token: srv.adminToken }).get("/bootstrap")).status).toBe(200);
        // A token you chose is not copied into a file.
        expect(fs.existsSync(path.join(os.tmpdir(), `lookalyke-${srv.port}.admin-token`))).toBe(false);
      } finally {
        await srv.stop();
      }
      process.env.LOOKALYKE_ADMIN_TOKEN = "short";
      await expect(startTestServer()).rejects.toThrow(/at least 16/);
    } finally {
      if (was === undefined) delete process.env.LOOKALYKE_ADMIN_TOKEN;
      else process.env.LOOKALYKE_ADMIN_TOKEN = was;
    }
  });
});
