import crypto from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { defineApp, json, lkOf, readBody } from "../src/index.js";
import { startTestServer, api, receiver, waitFor } from "./helpers.js";
import type { RunningServer } from "../src/index.js";

/** A throwaway app that exercises everything the pipeline does. */
const demo = defineApp<{ things: Array<{ id: string; name: string }> }>({
  id: "demo",
  name: "Demo",
  path: "/demo",
  category: "Work tools",
  auth: [{ kind: "bearer" }, { kind: "header", name: "x-demo-key" }],
  error: (status, message) => json({ error: { code: `e${status}`, message } }, status),
  state: () => ({ things: [] }),
  publicKeyAllows: (m, p) => m === "GET" && p === "/public",
  sign: ({ secret, body, timestamp }) => ({ "x-demo-signature": `t=${timestamp},v1=${crypto.createHmac("sha256", secret).update(`${timestamp}.${body}`).digest("hex")}` }),
  routes(app) {
    app.post("/things", async (c) => {
      const lk = lkOf(c);
      const b = await readBody(c);
      const thing = { id: lk.id("th"), name: String(b.name ?? "unnamed") };
      lk.state.things.push(thing);
      lk.note({ sentence: `Made ${thing.name}`, title: "Make a thing" });
      lk.emit({ type: "thing.created", payload: { id: thing.id, name: thing.name }, sentence: `Sent thing.created` });
      return json(thing, 201);
    });
    app.get("/things", (c) => json({ data: lkOf(c).state.things }));
    app.get("/public", () => json({ ok: true }));
    app.get("/boom", () => {
      throw new Error("kaboom");
    });
    app.post("/login", async (c) => json({ got: await readBody(c) }));
  },
});

let srv: RunningServer;
let call: ReturnType<typeof api>;
beforeAll(async () => {
  srv = await startTestServer({ extraApps: [demo], apps: ["demo"] });
  srv.core.store.setAppEnabled(srv.sandbox.id, "demo", true);
  call = api(srv, "/demo");
});
afterAll(() => srv.stop());

const log = () => srv.core.activity(srv.sandbox.id, { appId: "demo" });

describe("keys and sandboxes", () => {
  it("answers with a valid key and keeps state per sandbox", async () => {
    const r = await call("/things", { method: "POST", json: { name: "anvil" } });
    expect(r.status).toBe(201);
    const list = (await (await call("/things")).json()) as any;
    expect(list.data.map((t: any) => t.name)).toContain("anvil");
  });

  it("refuses an unknown key, in the service's own error format", async () => {
    const r = await call("/things", { key: "lk_secret_deadbeefdeadbeef" });
    expect(r.status).toBe(401);
    expect(((await r.json()) as any).error.code).toBe("e401");
  });

  it("stops reading a body at 25 MB and answers 413 in the service's format", async () => {
    const big = await srv.fetch(new Request(`${srv.url}/demo/things`, { method: "POST", headers: { authorization: `Bearer ${srv.sandbox.secretKey}` }, body: Buffer.alloc(25 * 1024 * 1024 + 1) }));
    expect(big.status).toBe(413);
    expect(((await big.json()) as any).error.code).toBe("e413");
    const told = await srv.fetch(new Request(`${srv.url}/demo/things`, { method: "POST", headers: { authorization: `Bearer ${srv.sandbox.secretKey}`, "content-length": String(1e9) }, body: "{}" }));
    expect(told.status).toBe(413);
    expect((await call("/things", { method: "POST", json: { name: "small" } })).status).toBe(201);
  });

  it("takes a token an app issued, and refuses one made up to name a sandbox", async () => {
    const issued = srv.core.withLk(srv.sandbox.id, "demo", (lk) => lk.token("tok."));
    expect((await call("/things", { key: issued })).status).toBe(200);
    for (const forged of [`lkt_${srv.sandbox.id}_aaaaaaaa`, `lkt_${srv.sandbox.id}_${"a".repeat(30)}`, issued.replace(/.$/, (ch) => (ch === "0" ? "1" : "0"))]) {
      expect((await call("/things", { key: forged })).status, forged).toBe(401);
    }
  });

  it("refuses a request with no key", async () => {
    const r = await fetch(`${srv.url}/demo/things`);
    expect(r.status).toBe(401);
    expect(((await r.json()) as any).error.message).toMatch(/No API key/);
  });

  it("reads the key where the service carries it (a custom header)", async () => {
    const r = await fetch(`${srv.url}/demo/things`, { headers: { "x-demo-key": srv.sandbox.secretKey } });
    expect(r.status).toBe(200);
  });

  it("a second sandbox has its own data", async () => {
    const other = srv.core.createSandbox({ name: "other" });
    srv.core.store.setAppEnabled(other.id, "demo", true);
    const r = await fetch(`${srv.url}/demo/things`, { headers: { authorization: `Bearer ${other.secretKey}` } });
    expect(((await r.json()) as any).data).toEqual([]);
  });

  it("a public key may only do what the app allows", async () => {
    const pub = srv.sandbox.publicKey;
    expect((await call("/public", { key: pub })).status).toBe(200);
    const denied = await call("/things", { key: pub });
    expect(denied.status).toBe(403);
  });

  it("an app that is not on answers 404 with a hint, and says so in Activity", async () => {
    const r = await fetch(`${srv.url}/square/v2/locations`, { headers: { authorization: `Bearer ${srv.sandbox.secretKey}` } });
    expect(r.status).toBe(404);
    expect(JSON.stringify(await r.json())).toMatch(/turned off/);
    const row = srv.core.activity(srv.sandbox.id, { appId: "square" })[0]!;
    expect(row.sentence).toMatch(/turned off/);
    expect(row.action?.kind).toBe("turnOn");
  });

  it("creates a sandbox from a new key when that setting is on", async () => {
    const auto = await startTestServer({ autoCreateSandboxes: true, extraApps: [demo], apps: ["demo"] });
    try {
      const key = "lk_secret_" + "ab12cd34ef56ab78";
      const r = await fetch(`${auto.url}/demo/things`, { headers: { authorization: `Bearer ${key}` } });
      expect(r.status).toBe(200);
      expect(auto.core.store.findByKey(key)?.sandbox.usedBy).toBe("created from its key");
      const refused = await fetch(`${auto.url}/demo/things`, { headers: { authorization: "Bearer not-a-key" } });
      expect(refused.status).toBe(401);
    } finally {
      await auto.stop();
    }
  });
});

describe("the log", () => {
  it("keeps the plain sentence, the technical line, bodies, and how long it took", async () => {
    await call("/things", { method: "POST", json: { name: "rocket" } });
    const row = log().find((e) => e.sentence === "Made rocket")!;
    expect(row.title).toBe("Make a thing");
    expect(row.method).toBe("POST");
    expect(row.path).toBe("/things");
    expect(row.httpStatus).toBe(201);
    expect(row.status).toEqual({ text: "201", tone: "ok" });
    expect(row.detail.sent).toContain("rocket");
    expect(row.detail.answered).toContain('"name": "rocket"');
    expect(row.detail.tookMs).toBeGreaterThanOrEqual(0);
  });

  it("hides secrets in bodies and never stores the key", async () => {
    await call("/login", { method: "POST", json: { user: "dana", password: "hunter2hunter2", client_secret: "abc", note: `my key is ${srv.sandbox.secretKey}` } });
    const row = log().find((e) => e.path === "/login")!;
    expect(row.detail.sent).not.toContain("hunter2");
    expect(row.detail.sent).not.toContain(srv.sandbox.secretKey);
    expect(row.detail.sent).toContain("dana");
    expect(JSON.stringify(row)).not.toContain(srv.sandbox.secretKey);
  });

  it("an error the fake threw is a 500 in the service's format, and needs a look", async () => {
    const r = await call("/boom");
    expect(r.status).toBe(500);
    const row = log().find((e) => e.path === "/boom")!;
    expect(row.attention).toBe(true);
    expect(row.status.text).toBe("500 e500");
  });

  it("puts a request id on the response", async () => {
    const r = await call("/things");
    expect(r.headers.get("x-lookalyke-request")).toMatch(/^req_/);
  });

  it("keeps keepDays of it, and lets run-out sign-ins go", async () => {
    const store = srv.core.store;
    const old = (await call("/things")).headers.get("x-lookalyke-request")!;
    const recent = (await call("/things")).headers.get("x-lookalyke-request")!;
    store.db.prepare("update requests set at = ? where id = ?").run(srv.core.clock() - 15 * 24 * 3600_000, old);
    const person = store.createAccount({ email: "pruned@example.com", name: "Pruned", passwordHash: null, owner: false });
    store.createSession(person.id, "expired-hash", Date.now() - 1000);
    store.createSession(person.id, "live-hash", Date.now() + 60_000);
    srv.core.prune();
    expect(store.getRequest(old)).toBeNull();
    expect(store.getRequest(recent)).not.toBeNull();
    const left = (store.db.prepare("select token_hash from sessions where account_id = ?").all(person.id) as Array<{ token_hash: string }>).map((s) => s.token_hash);
    expect(left).toEqual(["live-hash"]);
  });
});

describe("Break things", () => {
  it("Slow waits, and the row shows the time", async () => {
    srv.core.setBehavior(srv.sandbox.id, "demo", { mode: "slow", delaySec: 0.25 });
    const t = Date.now();
    const r = await call("/things");
    expect(Date.now() - t).toBeGreaterThanOrEqual(240);
    expect(r.status).toBe(200);
    const row = log()[0]!;
    expect(row.status.tone).toBe("warn");
    expect(row.status.text).toMatch(/^200 \u00b7 0\.\d s$/);
  });

  it("Errors answers the chosen status in the service's format and says why", async () => {
    srv.core.setBehavior(srv.sandbox.id, "demo", { mode: "errors", errorStatus: 429 });
    const r = await call("/things");
    expect(r.status).toBe(429);
    expect(((await r.json()) as any).error.code).toBe("e429");
    const row = log()[0]!;
    expect(row.attention).toBe(true);
    expect(row.detail.whyFailed?.linkLabel).toBe("Change in Break things");
  });

  it("Down drops the connection, and Activity folds the turned-away requests into one row", async () => {
    srv.core.setBehavior(srv.sandbox.id, "demo", { mode: "down" });
    await expect(call("/things")).rejects.toThrow();
    await expect(call("/things")).rejects.toThrow();
    const rows = log().filter((e) => e.status.text === "Refused");
    expect(rows).toHaveLength(1);
    expect(rows[0]!.sentence).toBe("Demo is set to Down, so 2 requests were turned away");
    expect(rows[0]!.action).toEqual({ kind: "bringUp", label: "Bring back up" });
  });

  it("Normal again", async () => {
    srv.core.setBehavior(srv.sandbox.id, "demo", { mode: "normal" });
    expect((await call("/things")).status).toBe(200);
  });
});

describe("webhooks out", () => {
  it("are signed, sent to the sandbox's address, and recorded against the request that caused them", async () => {
    const rx = await receiver();
    srv.core.store.setWebhookTarget(srv.sandbox.id, "demo", `${rx.url}/hook`);
    await call("/things", { method: "POST", json: { name: "bolt" } });
    const hit = await waitFor(() => rx.hits[0]);
    expect(JSON.parse(hit.body)).toMatchObject({ name: "bolt" });
    const secret = srv.core.store.webhookConfig(srv.sandbox.id, "demo").secret;
    const sig = String(hit.headers["x-demo-signature"]);
    const [t, v1] = sig.split(",").map((p) => p.split("=")[1]!);
    expect(v1).toBe(crypto.createHmac("sha256", secret).update(`${t}.${hit.body}`).digest("hex"));
    const req = log().find((e) => e.sentence === "Made bolt")!;
    await waitFor(() => log().find((e) => e.sentence === "Made bolt")!.detail.webhooks[0]?.answered === 200);
    expect(req.detail.webhooks[0]!.name).toBe("thing.created");
    await rx.close();
  });

  it("retry when your app answers an error, then say so, and Send again works", async () => {
    let fail = true;
    const rx = await receiver(() => (fail ? 500 : 200));
    srv.core.store.setWebhookTarget(srv.sandbox.id, "demo", `${rx.url}/hook`);
    await call("/things", { method: "POST", json: { name: "nut" } });
    await waitFor(() => rx.hits.length >= 2, 5000); // the retry came (scaled to milliseconds)
    const hook = await waitFor(() => srv.core.activity(srv.sandbox.id).find((e) => e.kind === "webhook" && e.status.tone === "error"));
    expect(hook.status.text).toBe("500 from your app");
    expect(hook.attention).toBe(true);
    expect(hook.action?.label).toBe("Send again");
    fail = false;
    await srv.core.engine.resend(hook.id);
    const after = srv.core.activity(srv.sandbox.id).find((e) => e.id === hook.id)!;
    expect(after.status.text).toBe("200");
    expect(after.attention).toBeUndefined();
    await rx.close();
  });

  it("go only to addresses the owner allows", async () => {
    const strict = await startTestServer({ extraApps: [demo], host: "127.0.0.1" });
    try {
      // a loopback copy allows its own machine; a public-looking host is refused and recorded
      const check = strict.core.engine.check("http://169.254.169.254/latest/meta-data");
      expect(check.ok).toBe(false);
      expect((check as any).reason).toMatch(/isn't on the allowed list/);
      strict.core.engine.setAllowedHosts(["hooks.example.com"]);
      expect(strict.core.engine.check("https://hooks.example.com/x").ok).toBe(true);
      expect(strict.core.engine.check("https://other.example.com/x").ok).toBe(false);
    } finally {
      await strict.stop();
    }
  });
});
