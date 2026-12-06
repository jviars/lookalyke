/**
 * API keys (lk_api_...): made in the dashboard, shown once, kept only as a hash, revoked at once, and allowed only the
 * routes on their allowlist (src/api/keys.ts). Run against a copy that requires sign-in, as a public one does.
 */
import crypto from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ALL_SANDBOXES_KEY_ROUTES, SANDBOX_KEY_ROUTES } from "../src/api/keys.js";
import type { RunningServer } from "../src/index.js";
import { redactString } from "../src/redact.js";
import { createApp } from "../src/server.js";
import { dash, PASSWORD, withOwner, type Dash } from "./dash.js";
import { startTestServer } from "./helpers.js";

const sha256 = (s: string) => crypto.createHash("sha256").update(s).digest("hex");
const KEY_SHAPE = /^lk_api_[0-9A-Za-z]{32}$/;

/** A key made by `by`, for `sandbox` (null: every sandbox). */
async function makeKey(by: Dash, sandbox: string | null, name = "Agent") {
  const r = await by.post("/api-keys", { name, sandbox });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return r.body as { id: string; key: string; name: string; sandbox: string | null; hint: string; createdBy: string };
}

describe("making, listing and revoking keys", () => {
  let srv: RunningServer;
  let owner: Dash;
  beforeAll(async () => {
    ({ srv, owner } = await withOwner());
  });
  afterAll(() => srv.stop());

  it("shows the key once, at creation, and keeps only its hash", async () => {
    const made = await makeKey(owner, "main", "Claude on my laptop");
    expect(made.key).toMatch(KEY_SHAPE);
    const random = made.key.slice("lk_api_".length);
    expect(made).toMatchObject({ name: "Claude on my laptop", sandbox: "main", hint: `lk_api_${random.slice(0, 4)}…${random.slice(-4)}`, createdBy: "Alex Morgan", lastUsedAt: null });

    const rows = srv.core.store.db.prepare("select * from api_keys").all() as Array<Record<string, unknown>>;
    const row = rows.find((r) => r.id === made.id)!;
    expect(row.key_hash).toBe(sha256(made.key));
    for (const v of Object.values(row)) if (typeof v === "string") expect(v).not.toContain(random);
    // Nowhere else in the database either.
    for (const t of ["meta", "sessions", "invites", "requests", "deliveries", "app_state"]) {
      expect(JSON.stringify(srv.core.store.db.prepare(`select * from ${t}`).all())).not.toContain(random);
    }

    const list = await owner.get("/api-keys");
    expect(list.status).toBe(200);
    expect(JSON.stringify(list.body)).not.toContain(random);
    expect(list.body.find((k: any) => k.id === made.id)).toEqual({ id: made.id, name: "Claude on my laptop", sandbox: "main", hint: made.hint, createdAt: expect.any(Number), createdBy: "Alex Morgan", lastUsedAt: null });
  });

  it("checks what it is given", async () => {
    expect((await owner.post("/api-keys", { sandbox: "main" })).body.error).toMatch(/Give the key a name/);
    expect((await owner.post("/api-keys", { name: "  ", sandbox: "main" })).status).toBe(400);
    expect((await owner.post("/api-keys", { name: "x".repeat(61), sandbox: "main" })).body.error).toMatch(/too long/);
    expect((await owner.post("/api-keys", { name: "No scope" })).body.error).toMatch(/Say which sandbox/);
    expect((await owner.post("/api-keys", { name: "Bad", sandbox: 3 })).status).toBe(400);
    const missing = await owner.post("/api-keys", { name: "Nowhere", sandbox: "nope" });
    expect(missing.status).toBe(404);
    expect(missing.body.error).toMatch(/no sandbox called "nope"/);
  });

  it("works with no cookie, records when it was used (at most once a minute), and stops at once when revoked", async () => {
    const made = await makeKey(owner, "main");
    const agent = dash(srv, { token: made.key });
    expect((await agent.get("/connect")).status).toBe(200);
    const first = srv.core.store.getApiKey(made.id)!.lastUsedAt;
    expect(first).toEqual(expect.any(Number));
    expect((await agent.get("/activity")).status).toBe(200);
    expect(srv.core.store.getApiKey(made.id)!.lastUsedAt).toBe(first);

    expect((await owner.del(`/api-keys/${made.id}`)).body).toEqual({ ok: true });
    const after = await agent.get("/connect");
    expect(after.status).toBe(401);
    expect(after.body).toEqual({ error: "That API key doesn't work. It may have been revoked. Make a new one in the dashboard, under API keys." });
    expect((await owner.del(`/api-keys/${made.id}`)).status).toBe(404);
  });

  it("is never read from the address, only the Authorization header", async () => {
    const made = await makeKey(owner, "main");
    const r = await fetch(`${srv.url}/_lookalyke/api/connect?token=${made.key}&api_key=${made.key}&key=${made.key}`);
    expect(r.status).toBe(401);
  });

  it("a made-up key is turned away like a revoked one, and an unknown bearer like no sign-in", async () => {
    const r = await dash(srv, { token: `lk_api_${"a".repeat(32)}` }).get("/bootstrap");
    expect(r.status).toBe(401);
    expect(r.body.error).toMatch(/That API key doesn't work/);
    expect((await dash(srv, { token: "something-else-entirely" }).get("/bootstrap")).body).toEqual({ error: "Sign in first." });
  });

  it("goes with its sandbox, and follows it when it is renamed", async () => {
    expect((await owner.post("/sandboxes", { name: "doomed" })).status).toBe(201);
    const made = await makeKey(owner, "doomed");
    const agent = dash(srv, { token: made.key });
    expect((await owner.patch("/sandboxes/doomed", { name: "renamed" })).status).toBe(200);
    const b = await agent.get("/bootstrap");
    expect(b.status).toBe(200);
    expect(b.body.activeSandbox).toBe("renamed");
    expect((await owner.get("/api-keys")).body.find((k: any) => k.id === made.id).sandbox).toBe("renamed");

    expect((await owner.del("/sandboxes/renamed")).status).toBe(200);
    expect(srv.core.store.getApiKey(made.id)).toBeNull();
    expect((await agent.get("/connect")).status).toBe(401);
  });

  it("goes with the person who made it when they are removed", async () => {
    const inv = await owner.post("/invites");
    const guest = dash(srv, { origin: srv.url });
    expect((await guest.post(`/auth/invite/${inv.body.token}/accept`, { email: "guest@example.com", password: "a guest password" })).status).toBe(200);
    const made = await makeKey(guest, null, "Guest's agent");
    expect((await owner.get("/api-keys")).body.find((k: any) => k.id === made.id).createdBy).toBe("guest");
    const id = (await owner.get("/people")).body.find((p: any) => p.email === "guest@example.com").id;
    expect((await owner.del(`/people/${id}`)).status).toBe(200);
    expect((await dash(srv, { token: made.key }).get("/connect")).status).toBe(401);
  });

  it("says who made it: a person, the command line, or this computer", async () => {
    const admin = dash(srv, { token: srv.adminToken });
    const made = await makeKey(admin, null, "From a script");
    expect(made).toMatchObject({ createdBy: "The command line", sandbox: null });
    const local = await startTestServer();
    try {
      expect((await makeKey(dash(local), "main")).createdBy).toBe("This computer");
    } finally {
      await local.stop();
    }
  });

  it("stops at 100 keys", async () => {
    const n = srv.core.store.countApiKeys();
    for (let i = n; i < 100; i++) srv.core.store.createApiKey({ name: `k${i}`, keyHash: sha256(`k${i}`), hint: "aaaabbbb", sandboxId: null, createdBy: null });
    const r = await owner.post("/api-keys", { name: "One more", sandbox: null });
    expect(r.status).toBe(400);
    expect(r.body.error).toMatch(/already 100 API keys/);
    srv.core.store.db.prepare("delete from api_keys where name like 'k%'").run();
  });

  it("is masked if it ever reaches a log", () => {
    const key = `lk_api_${"Ab3".repeat(10)}xy`;
    expect(redactString(`sent ${key} by mistake`)).toBe("sent •••• by mistake");
  });
});

describe("a key for one sandbox", () => {
  let srv: RunningServer;
  let owner: Dash;
  let agent: Dash;
  let key: string;
  beforeAll(async () => {
    ({ srv, owner } = await withOwner());
    expect((await owner.post("/sandboxes", { name: "other" })).status).toBe(201);
    key = (await makeKey(owner, "main")).key;
    agent = dash(srv, { token: key });
  });
  afterAll(() => srv.stop());

  it("says who it is, and is told about its own sandbox only", async () => {
    const s = await agent.get("/session");
    expect(s.body).toMatchObject({ mode: "apikey", person: null, apiKey: { name: "Agent", sandbox: "main" }, prefs: { sidebarCollapsed: null } });
    const b = await agent.get("/bootstrap");
    expect(b.status).toBe(200);
    expect(b.body.activeSandbox).toBe("main");
    expect(b.body.sandboxes.map((x: any) => x.id)).toEqual(["main"]);
    expect(JSON.stringify(b.body)).not.toContain(srv.core.store.getSandbox("other")!.secretKey);
    expect(b.body.people).toBeUndefined();
  });

  it("drives testing in its sandbox: connect, apps, seed, trigger, text, inbox, break, webhooks, activity, reset", async () => {
    const connect = await agent.get("/connect");
    expect(connect.status).toBe(200);
    expect(connect.body.env).toContain(srv.sandbox.secretKey);
    expect((await agent.get("/connect/stripe")).body.appId).toBe("stripe");
    expect((await agent.put("/apps/linear", { on: true })).body.message).toBe("Linear turned on at /linear");
    expect((await agent.get("/apps")).body.find((a: any) => a.id === "linear").on).toBe(true);
    expect((await agent.get("/apps/stripe")).body.notes.length).toBeGreaterThan(0);
    expect((await agent.post("/seeds/busy-spring-week/load")).status).toBe(200);
    const triggers = await agent.get("/apps/stripe/triggers");
    expect(triggers.body.map((t: any) => t.id)).toContain("payment.succeeded");
    const paid = await agent.post("/apps/stripe/triggers/payment.succeeded", { params: {} });
    expect(paid.status).toBe(200);
    expect(paid.body.message).toMatch(/^Paid invoice/);
    const phone = await agent.post("/apps/quo/phones", { number: "+15555550199", name: "Pat Lee" });
    expect(phone.status).toBe(200);
    const sent = await agent.post(`/apps/quo/phones/${phone.body.id}/messages`, { text: "Is Tuesday OK?" });
    expect(sent.status).toBe(200);
    expect((await agent.get("/apps/resend/inbox")).status).toBe(200);
    expect((await agent.put("/behavior/stripe", { mode: "errors", errorStatus: 429 })).body.behavior.stripe.mode).toBe("errors");
    expect((await agent.post("/apps/stripe/bring-up")).status).toBe(200);
    expect((await agent.put("/apps/stripe/webhook-target", { url: "http://127.0.0.1:9/hooks" })).body.target).toBe("http://127.0.0.1:9/hooks");
    expect((await agent.post("/apps/stripe/webhook-secret/rotate")).body.secret).toMatch(/^whsec_/);
    // The app under test calls the fake with the sandbox's key; the agent reads what happened.
    expect((await fetch(`${srv.url}/stripe/v1/customers`, { headers: { authorization: `Bearer ${srv.sandbox.secretKey}` } })).status).toBe(200);
    const activity = await agent.get("/activity?limit=50");
    expect(activity.status).toBe(200);
    expect(activity.body.length).toBeGreaterThan(0);
    expect((await agent.post("/reset", { keepLog: true })).body.message).toBe("Everything is back to normal");
    expect((await agent.del("/activity")).body.ok).toBe(true);
    // All of it happened in main, none in other.
    expect(srv.core.store.isAppEnabled("main", "linear")).toBe(true);
    expect(srv.core.store.isAppEnabled("other", "linear")).toBe(false);
  });

  it("can't see or use another sandbox, by header or by ?sandbox=, whether it exists or not", async () => {
    for (const r of [await dash(srv, { token: key, sandbox: "other" }).get("/connect"), await agent.get("/connect?sandbox=other"), await dash(srv, { token: key, sandbox: "nope" }).put("/apps/stripe", { on: false })]) {
      expect(r.status).toBe(403);
      expect(r.body.error).toMatch(/^This API key is for the sandbox "main" only\./);
    }
    // Naming its own sandbox is fine.
    expect((await dash(srv, { token: key, sandbox: "main" }).get("/connect")).status).toBe(200);
    expect(srv.core.store.isAppEnabled("other", "stripe")).toBe(true);
  });

  it("can't list, make, rename, delete or re-key sandboxes", async () => {
    const tries = [await agent.get("/sandboxes"), await agent.post("/sandboxes", { name: "mine" }), await agent.patch("/sandboxes/main", { name: "x" }), await agent.del("/sandboxes/other"), await agent.post("/sandboxes/main/rotate-keys")];
    for (const r of tries) expect(r.status).toBe(403);
    expect(tries[0]!.body.error).toMatch(/for one sandbox, so it can't list or make sandboxes/);
    expect(tries[3]!.body.error).toMatch(/can't rename or delete a sandbox/);
    expect(srv.core.store.getSandbox("other")).not.toBeNull();
    expect(srv.core.store.getSandbox("mine")).toBeNull();
  });

  it("can't touch people, invites, accounts or API keys", async () => {
    const tries = [
      await agent.get("/people"),
      await agent.get("/invites"),
      await agent.post("/invites"),
      await agent.patch("/account", { name: "Agent" }),
      await agent.patch("/account/prefs", { lastSandbox: "other" }),
      await agent.post("/account/password", { next: "a new long password" }),
      await agent.get("/api-keys"),
      await agent.post("/api-keys", { name: "Another", sandbox: null }),
      await agent.del("/api-keys/key_anything"),
    ];
    for (const r of tries) expect(r.status).toBe(403);
    expect(tries[0]!.body.error).toMatch(/can't see or change people/);
    expect(tries[6]!.body.error).toMatch(/can't see or change API keys/);
    expect(srv.core.store.countApiKeys()).toBe(1);
  });

  it("can't change the server-wide lists (allowed hosts, saved starting data), only read the hosts", async () => {
    expect((await agent.get("/webhook-hosts")).status).toBe(200);
    expect((await agent.post("/webhook-hosts", { host: "evil.example" })).status).toBe(403);
    expect((await agent.del("/webhook-hosts/localhost")).status).toBe(403);
    expect((await agent.post("/seeds", { name: "Mine" })).status).toBe(403);
  });

  it("gets the live stream of its own sandbox only", async () => {
    const open = async (q: string) => {
      const ac = new AbortController();
      const r = await fetch(`${srv.url}/_lookalyke/events${q}`, { headers: { authorization: `Bearer ${key}` }, signal: ac.signal });
      const status = r.status;
      const first = status === 200 ? new TextDecoder().decode((await r.body!.getReader().read()).value) : await r.text();
      ac.abort();
      return { status, first };
    };
    const own = await open("");
    expect(own.status).toBe(200);
    expect(own.first).toContain("retry:");
    const other = await open("?sandbox=other");
    expect(other.status).toBe(403);
  });

  it("is not a key for the fakes: those take the sandbox's own secret key", async () => {
    const r = await fetch(`${srv.url}/stripe/v1/customers`, { headers: { authorization: `Bearer ${key}` } });
    expect(r.status).toBe(401);
  });

  it("leaves the admin token working, and anonymous callers out", async () => {
    expect((await dash(srv, { token: srv.adminToken }).get("/sandboxes")).status).toBe(200);
    expect((await dash(srv).get("/connect")).status).toBe(401);
    expect((await dash(srv).get("/connect")).body).toEqual({ error: "Sign in first." });
  });

  it("a path that is no route at all is the usual 404, not a refusal", async () => {
    const r = await agent.get("/no-such-thing");
    expect(r.status).toBe(404);
  });
});

describe("a key for all sandboxes", () => {
  let srv: RunningServer;
  let owner: Dash;
  let agent: Dash;
  let key: string;
  beforeAll(async () => {
    ({ srv, owner } = await withOwner());
    expect((await owner.post("/sandboxes", { name: "other" })).status).toBe(201);
    key = (await makeKey(owner, null)).key;
    agent = dash(srv, { token: key });
  });
  afterAll(() => srv.stop());

  it("lists and makes sandboxes", async () => {
    const list = await agent.get("/sandboxes");
    expect(list.status).toBe(200);
    expect(list.body.map((s: any) => s.id)).toEqual(["main", "other"]);
    const made = await agent.post("/sandboxes", { name: "agent-run-1" });
    expect(made.status).toBe(201);
    expect(made.body.secretKey).toMatch(/^lk_secret_/);
  });

  it("acts on the sandbox the header names, else main", async () => {
    expect((await agent.get("/session")).body.apiKey).toEqual({ name: "Agent", sandbox: null });
    const b = await agent.get("/bootstrap");
    expect(b.body.activeSandbox).toBe("main");
    expect(b.body.sandboxes.length).toBe(3);
    expect((await dash(srv, { token: key, sandbox: "other" }).put("/apps/linear", { on: true })).status).toBe(200);
    expect(srv.core.store.isAppEnabled("other", "linear")).toBe(true);
    expect(srv.core.store.isAppEnabled("main", "linear")).toBe(false);
    expect((await dash(srv, { token: key, sandbox: "agent-run-1" }).get("/connect")).status).toBe(200);
  });

  it("still can't delete, rename or re-key a sandbox, or touch people, accounts or API keys", async () => {
    const tries = [
      await agent.del("/sandboxes/other"),
      await agent.patch("/sandboxes/other", { name: "y" }),
      await agent.post("/sandboxes/other/rotate-keys"),
      await agent.get("/people"),
      await agent.post("/invites"),
      await agent.patch("/account/prefs", { sidebarCollapsed: true }),
      await agent.get("/api-keys"),
      await agent.post("/api-keys", { name: "x", sandbox: null }),
    ];
    for (const r of tries) expect(r.status).toBe(403);
    expect(tries[0]!.body.error).toMatch(/can't rename or delete a sandbox/);
    expect(srv.core.store.getSandbox("other")).not.toBeNull();
  });
});

describe("the allowlist is deny by default", () => {
  let srv: RunningServer;
  let owner: Dash;
  let scoped: string;
  let all: string;
  let routes: Array<{ method: string; path: string }>;
  beforeAll(async () => {
    ({ srv, owner } = await withOwner());
    scoped = (await makeKey(owner, "main")).key;
    all = (await makeKey(owner, null)).key;
    // Every route the real server has, read from Hono's own router.
    routes = createApp(srv.core)
      .app.routes.filter((r) => r.method !== "ALL" && !r.path.includes("*"))
      .map((r) => ({ method: r.method, path: r.path }));
  });
  afterAll(() => srv.stop());

  const API = "/_lookalyke/api";
  const isPublic = (p: string) => p === `${API}/session` || p.startsWith(`${API}/auth/`);
  const fill = (p: string) => p.replace(/:[A-Za-z_]\w*/g, "x1");
  const apiRoutes = () => routes.filter((r) => r.path.startsWith(`${API}/`) && !isPublic(r.path)).map((r) => ({ ...r, id: `${r.method} ${r.path.slice(API.length)}` }));

  it("names only routes that exist", () => {
    const ids = new Set(apiRoutes().map((r) => r.id));
    for (const allowed of ALL_SANDBOXES_KEY_ROUTES) expect(ids.has(allowed), allowed).toBe(true);
    expect(ids.size).toBeGreaterThan(50);
  });

  it("refuses every other route to a key for one sandbox, and every route outside its longer list to a key for all", async () => {
    const scopedList = new Set<string>(SANDBOX_KEY_ROUTES);
    const allList = new Set<string>(ALL_SANDBOXES_KEY_ROUTES);
    let checked = 0;
    for (const r of apiRoutes()) {
      for (const [token, list] of [[scoped, scopedList], [all, allList]] as const) {
        if (list.has(r.id)) continue;
        const res = await fetch(`${srv.url}${fill(r.path)}`, { method: r.method, headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: r.method === "GET" || r.method === "HEAD" ? undefined : "{}" });
        expect(res.status, `${r.id} with a ${token === scoped ? "one-sandbox" : "all-sandboxes"} key`).toBe(403);
        expect(((await res.json()) as { error: string }).error, r.id).toMatch(/API key/);
        checked++;
      }
    }
    // People, invites, account, API keys, sandbox management and the server-wide lists, at least.
    expect(checked).toBeGreaterThan(20);
  });

  it("lets keys reach the routes on their list (they may still say 404 or 400, never the allowlist's 403)", async () => {
    for (const id of ALL_SANDBOXES_KEY_ROUTES) {
      const [method, p] = id.split(" ") as [string, string];
      if (method !== "GET") continue; // reading is enough to show the gate lets it through
      const res = await fetch(`${srv.url}${API}${fill(p).replace("x1", p.startsWith("/connect/") || p.startsWith("/apps/") ? "stripe" : "x1")}`, { headers: { authorization: `Bearer ${all}` } });
      expect(res.status, id).not.toBe(403);
    }
  });

  it("outside the API: the live stream takes a key, and the relay doesn't (it takes the sandbox's secret key)", async () => {
    const stream = routes.filter((r) => r.path.startsWith("/_lookalyke/events"));
    expect(stream.length).toBeGreaterThan(0);
    const relay = await fetch(`${srv.url}/_lookalyke/relay`, { headers: { authorization: `Bearer ${scoped}` } });
    expect(relay.status).toBe(401);
  });
});

describe("saved starting data and a key for one sandbox", () => {
  let srv: RunningServer;
  let owner: Dash;
  let agent: Dash;
  beforeAll(async () => {
    ({ srv, owner } = await withOwner());
    expect((await owner.post("/sandboxes", { name: "other" })).status).toBe(201);
    agent = dash(srv, { token: (await makeKey(owner, "main")).key });
    // Something only the other sandbox holds, saved from it as starting data.
    const other = srv.core.store.getSandbox("other")!;
    const made = await fetch(`${srv.url}/stripe/v1/customers`, { method: "POST", headers: { authorization: `Bearer ${other.secretKey}`, "content-type": "application/x-www-form-urlencoded" }, body: "name=Only+In+Other&email=secret@other.example" });
    expect(made.status).toBe(200);
    expect((await owner.post("/seeds?sandbox=other", { name: "Other secrets" })).body.id).toBe("saved-other-secrets");
    expect((await owner.post("/seeds?sandbox=main", { name: "Main set" })).body.id).toBe("saved-main-set");
    // And one from before Lookalyke recorded where starting data was saved from.
    srv.core.store.db.prepare("insert into saved_seeds(id,name,blurb,data,created_at) values('saved-old','Old','','{}',1)").run();
  });
  afterAll(() => srv.stop());

  const ids = (list: any[]) => list.filter((s) => !s.builtin).map((s) => s.id);

  it("lists the built-in sets and what was saved from its own sandbox, nothing saved from another", async () => {
    const list = await agent.get("/seeds");
    expect(list.status).toBe(200);
    expect(ids(list.body)).toEqual(["saved-main-set"]);
    expect(list.body.some((s: any) => s.builtin && s.id === "busy-spring-week")).toBe(true);
    expect(ids((await agent.get("/bootstrap")).body.seeds)).toEqual(["saved-main-set"]);
    const guide = await fetch(`${srv.url}/_lookalyke/api/agent`, { headers: { authorization: `Bearer ${(await makeKey(owner, "main", "Guide")).key}` } });
    const text = await guide.text();
    expect(text).toContain("`saved-main-set`");
    expect(text).not.toContain("saved-other-secrets");
    expect(text).not.toContain("saved-old");
  });

  it("can't load another sandbox's saved data into its own (the way to read it)", async () => {
    for (const id of ["saved-other-secrets", "saved-old"]) {
      const r = await agent.post(`/seeds/${id}/load`);
      expect(r.status, id).toBe(404);
      expect(r.body.error).toMatch(/There's no starting data called/);
    }
    const customers = await fetch(`${srv.url}/stripe/v1/customers?limit=100`, { headers: { authorization: `Bearer ${srv.sandbox.secretKey}` } });
    expect(JSON.stringify(await customers.json())).not.toContain("Only In Other");
    expect(srv.core.store.getSandbox("main")!.activeSeed).toBe("saved-main-set");
    // Its own, and the built-in ones, load as before.
    expect((await agent.post("/seeds/saved-main-set/load")).status).toBe(200);
    expect((await agent.post("/seeds/busy-spring-week/load")).status).toBe(200);
  });

  it("people, the admin token and a key for all sandboxes still see and load every one", async () => {
    const all = dash(srv, { token: (await makeKey(owner, null, "All")).key });
    for (const who of [owner, all, dash(srv, { token: srv.adminToken })]) {
      expect(ids((await who.get("/seeds")).body)).toEqual(["saved-old", "saved-other-secrets", "saved-main-set"]);
    }
    expect((await all.post("/seeds/saved-other-secrets/load?sandbox=other")).status).toBe(200);
  });

  it("saved data follows its sandbox through a rename, and belongs to none once the sandbox is deleted", async () => {
    const origin = (id: string) => (srv.core.store.db.prepare("select sandbox_id from saved_seeds where id = ?").get(id) as any).sandbox_id;
    expect(origin("saved-other-secrets")).toBe("other");
    expect((await owner.patch("/sandboxes/other", { name: "renamed" })).status).toBe(200);
    expect(origin("saved-other-secrets")).toBe("renamed");
    const there = dash(srv, { token: (await makeKey(owner, "renamed", "There")).key });
    expect(ids((await there.get("/seeds")).body)).toEqual(["saved-other-secrets"]);
    expect((await owner.del("/sandboxes/renamed")).status).toBe(200);
    expect(origin("saved-other-secrets")).toBeNull();
    // A new sandbox with the old name doesn't inherit it.
    expect((await owner.post("/sandboxes", { name: "renamed" })).status).toBe(201);
    const again = dash(srv, { token: (await makeKey(owner, "renamed", "Again")).key });
    expect(ids((await again.get("/seeds")).body)).toEqual([]);
    expect(ids((await owner.get("/seeds")).body)).toContain("saved-other-secrets");
  });
});

describe("a live stream that is already open", () => {
  let srv: RunningServer;
  let owner: Dash;
  beforeAll(async () => {
    ({ srv, owner } = await withOwner());
  });
  afterAll(() => srv.stop());

  /** Open the stream and read its first frames; `rest()` reads until the server ends it (or gives up after a while). */
  async function openStream(headers: Record<string, string>) {
    const ac = new AbortController();
    const res = await fetch(`${srv.url}/_lookalyke/events?sandbox=main`, { headers, signal: ac.signal });
    expect(res.status).toBe(200);
    const reader = res.body!.getReader();
    const dec = new TextDecoder();
    let seen = "";
    while (!seen.includes("event: hello")) seen += dec.decode((await reader.read()).value);
    const rest = async (giveUpMs = 3000) => {
      let text = "";
      const timeout = setTimeout(() => ac.abort(), giveUpMs);
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) return { ended: true, text };
          text += dec.decode(value);
        }
      } catch {
        return { ended: false, text };
      } finally {
        clearTimeout(timeout);
      }
    };
    return { rest };
  }

  it("is closed when its key is revoked, with nothing more sent", async () => {
    const made = await makeKey(owner, "main", "Watcher");
    const stream = await openStream({ authorization: `Bearer ${made.key}` });
    expect((await owner.del(`/api-keys/${made.id}`)).status).toBe(200);
    // What happens in the sandbox after that is not the revoked key's to see.
    expect((await fetch(`${srv.url}/stripe/v1/customers`, { headers: { authorization: `Bearer ${srv.sandbox.secretKey}` } })).status).toBe(200);
    const after = await stream.rest();
    expect(after.ended).toBe(true);
    expect(after.text).not.toContain("event:");
  });

  it("stays open for a key that is still good, while another is revoked", async () => {
    const keep = await makeKey(owner, "main", "Keeper");
    const drop = await makeKey(owner, "main", "Dropped");
    const stream = await openStream({ authorization: `Bearer ${keep.key}` });
    expect((await owner.del(`/api-keys/${drop.id}`)).status).toBe(200);
    expect((await fetch(`${srv.url}/stripe/v1/customers`, { headers: { authorization: `Bearer ${srv.sandbox.secretKey}` } })).status).toBe(200);
    const after = await stream.rest(400);
    expect(after.ended).toBe(false);
    expect(after.text).toContain("event: activity");
  });

  it("is closed when the sandbox its key is for is deleted", async () => {
    expect((await owner.post("/sandboxes", { name: "short-lived" })).status).toBe(201);
    const made = await makeKey(owner, "short-lived", "Gone soon");
    const ac = new AbortController();
    const res = await fetch(`${srv.url}/_lookalyke/events`, { headers: { authorization: `Bearer ${made.key}` }, signal: ac.signal });
    expect(res.status).toBe(200);
    const reader = res.body!.getReader();
    await reader.read();
    expect((await owner.del("/sandboxes/short-lived")).status).toBe(200);
    srv.core.hub.changed("short-lived", "apps");
    const timeout = setTimeout(() => ac.abort(), 3000);
    let ended = false;
    try {
      for (;;) if ((await reader.read()).done) { ended = true; break; }
    } catch {
      /* gave up */
    }
    clearTimeout(timeout);
    expect(ended).toBe(true);
  });

  it("is closed when the person watching signs out", async () => {
    const person = dash(srv, { origin: srv.url });
    expect((await person.post("/auth/sign-in", { email: "alex@example.com", password: PASSWORD })).status).toBe(200);
    const stream = await openStream({ cookie: [...person.jar].map(([k, v]) => `${k}=${v}`).join("; ") });
    expect((await person.post("/auth/sign-out")).status).toBe(200);
    srv.core.hub.changed("main", "apps");
    const after = await stream.rest();
    expect(after.ended).toBe(true);
    expect(after.text).not.toContain("event:");
  });
});

describe("an existing database", () => {
  it("gets the column that says which sandbox starting data was saved from", async () => {
    const fs = await import("node:fs");
    const os = await import("node:os");
    const path = await import("node:path");
    const { openDb } = await import("../src/db.js");
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lookalyke-upgrade-"));
    try {
      const old = openDb({ dataDir: dir });
      old.exec("alter table saved_seeds drop column sandbox_id");
      old.prepare("insert into saved_seeds(id,name,blurb,data,created_at) values('saved-before','Before','','{}',1)").run();
      old.close();
      const db = openDb({ dataDir: dir });
      expect(db.prepare("select id, sandbox_id from saved_seeds").all()).toEqual([{ id: "saved-before", sandbox_id: null }]);
      db.close();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });


  it("gets the api_keys table on its next start, with its data left alone", async () => {
    const fs = await import("node:fs");
    const os = await import("node:os");
    const path = await import("node:path");
    const { openDb } = await import("../src/db.js");
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lookalyke-upgrade-"));
    try {
      // A database from before API keys: the same file with no api_keys table.
      const old = openDb({ dataDir: dir });
      old.exec("drop table api_keys");
      old.prepare("insert into sandboxes(id,name,secret_key,public_key,created_at) values('main','main','lk_secret_00112233aabbccdd','lk_public_abcdefgh1234',1)").run();
      old.close();
      const db = openDb({ dataDir: dir });
      expect(db.prepare("select count(*) c from api_keys").get()).toEqual({ c: 0 });
      expect(db.prepare("select id from sandboxes").all()).toEqual([{ id: "main" }]);
      db.close();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
