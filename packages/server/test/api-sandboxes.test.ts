import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { RunningServer } from "../src/index.js";
import { dash, type Dash } from "./dash.js";
import { api, startTestServer } from "./helpers.js";

let srv: RunningServer;
let d: Dash;
const stripeWith = (key: string) => api(srv, "/stripe")("/v1/customers", { key });
const customersOf = async (id: string) => (await dash(srv, { token: srv.adminToken, sandbox: id }).get("/apps/stripe/data")).body.find((c: any) => c.id === "customers")?.records ?? [];

beforeAll(async () => {
  srv = await startTestServer();
  d = dash(srv, { token: srv.adminToken });
});
afterAll(() => srv.stop());

describe("sandboxes", () => {
  it("lists them with keys, apps on and webhook details", async () => {
    const list = (await d.get("/sandboxes")).body;
    expect(list).toHaveLength(1);
    expect(list[0]).toEqual({
      id: "main",
      name: "main",
      usedBy: "this computer",
      appsOn: 10,
      active: false,
      secretKey: srv.sandbox.secretKey,
      publicKey: srv.sandbox.publicKey,
      webhookSecrets: expect.objectContaining({ stripe: expect.stringMatching(/^whsec_/) }),
      webhookTargets: {},
    });
  });

  it("makes one from a name, with its own keys, and its id is the name as a slug", async () => {
    const r = await d.post("/sandboxes", { name: "Feature Branch 7!", usedBy: "worktree" });
    expect(r.status).toBe(201);
    expect(r.body).toMatchObject({ id: "feature-branch-7", name: "feature-branch-7", usedBy: "worktree", appsOn: 10, active: false });
    expect(r.body.empties).toBeUndefined();
    expect(r.body.secretKey).toMatch(/^lk_secret_[0-9a-f]{16}$/);
    expect(r.body.publicKey).toMatch(/^lk_public_[0-9A-Za-z]{12}$/);
    expect(r.body.secretKey).not.toBe(srv.sandbox.secretKey);
    expect(r.body.webhookSecrets.stripe).not.toBe((await d.get("/sandboxes")).body[0].webhookSecrets.stripe);
    expect((await stripeWith(r.body.secretKey)).status).toBe(200);

    const ci = await d.post("/sandboxes", { name: "ci", usedBy: "empties every run", empties: true });
    expect(ci.body).toMatchObject({ id: "ci", empties: true, usedBy: "empties every run" });
    expect((await d.get("/sandboxes")).body.map((s: any) => s.id)).toEqual(["main", "feature-branch-7", "ci"]);
    await d.del("/sandboxes/feature-branch-7");
    await d.del("/sandboxes/ci");
  });

  it("refuses a name that is taken or that makes no id", async () => {
    await d.post("/sandboxes", { name: "taken-one" });
    for (const name of ["taken-one", "Taken One", "  TAKEN--one "]) {
      const r = await d.post("/sandboxes", { name });
      expect(r.status, name).toBe(409);
      expect(r.body.error).toBe('There\'s already a sandbox called "taken-one".');
    }
    for (const body of [{}, { name: "" }, { name: "!!!" }, { name: 7 }, { name: "x".repeat(41) }]) expect((await d.post("/sandboxes", body)).status, JSON.stringify(body)).toBe(400);
    await d.del("/sandboxes/taken-one");
  });

  it("renaming changes the id and keeps everything that was in it", async () => {
    const made = (await d.post("/sandboxes", { name: "rename-me" })).body;
    const mine = dash(srv, { token: srv.adminToken, sandbox: "rename-me" });
    await mine.post("/seeds/busy-spring-week/load");
    await api(srv, "/stripe")("/v1/customers", { key: made.secretKey, method: "POST", json: { name: "Kept Co" } });
    await mine.put("/behavior/openai", { mode: "slow", delaySec: 9 });
    await mine.put("/apps/stripe/settings", { patch: { cardOutcome: "declined" } });
    await mine.put("/apps/github", { on: true });
    await mine.put("/apps/stripe/webhook-target", { url: "http://localhost:9/hook" });
    const secret = (await mine.get("/sandboxes")).body.find((s: any) => s.id === "rename-me").webhookSecrets.stripe;
    const customers = (await customersOf("rename-me")).length;
    expect(customers).toBeGreaterThan(10);

    const r = await d.patch("/sandboxes/rename-me", { name: "Renamed Box" });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ id: "renamed-box", name: "renamed-box", secretKey: made.secretKey, publicKey: made.publicKey, appsOn: 11, webhookTargets: { stripe: "http://localhost:9/hook" } });
    expect(r.body.webhookSecrets.stripe).toBe(secret);

    expect((await dash(srv, { token: srv.adminToken, sandbox: "rename-me" }).get("/bootstrap")).status).toBe(404);
    const b = (await dash(srv, { token: srv.adminToken, sandbox: "renamed-box" }).get("/bootstrap")).body;
    expect(b.activeSandbox).toBe("renamed-box");
    expect(b.activeSeed).toBe("busy-spring-week");
    expect(b.behavior.openai).toMatchObject({ mode: "slow", delaySec: 9 });
    expect(b.settings.stripe.cardOutcome).toBe("declined");
    expect(b.enabled).toContain("github");
    expect(b.events.some((e: any) => e.appId === "stripe")).toBe(true);
    expect(await customersOf("renamed-box")).toHaveLength(customers);
    // The same keys still reach the same data.
    const call = await api(srv, "/stripe")("/v1/customers?limit=100", { key: made.secretKey });
    expect(JSON.stringify(await call.json())).toContain("Kept Co");
    await d.del("/sandboxes/renamed-box");
  });

  it("refuses a rename to a name that is taken, and changes where it is used", async () => {
    await d.post("/sandboxes", { name: "one" });
    await d.post("/sandboxes", { name: "two" });
    const clash = await d.patch("/sandboxes/one", { name: "Two" });
    expect(clash.status).toBe(409);
    expect((await d.patch("/sandboxes/one", { name: "***" })).status).toBe(400);
    expect((await d.patch("/sandboxes/nope", { name: "x" })).status).toBe(404);
    // The same name is not a clash with itself, and usedBy changes on its own.
    const same = await d.patch("/sandboxes/one", { name: "ONE", usedBy: "CI" });
    expect(same.body).toMatchObject({ id: "one", usedBy: "CI" });
    expect((await d.patch("/sandboxes/one", { usedBy: "" })).body.usedBy).toBe("this computer");
    await d.del("/sandboxes/one");
    await d.del("/sandboxes/two");
  });

  it("rotating keys stops the old ones at once", async () => {
    const made = (await d.post("/sandboxes", { name: "rotate-me" })).body;
    const bystander = (await d.post("/sandboxes", { name: "bystander" })).body;
    expect((await stripeWith(made.secretKey)).status).toBe(200);
    const r = await d.post("/sandboxes/rotate-me/rotate-keys");
    expect(r.status).toBe(200);
    expect(r.body.id).toBe("rotate-me");
    expect(r.body.secretKey).not.toBe(made.secretKey);
    expect(r.body.publicKey).not.toBe(made.publicKey);
    expect(r.body.secretKey).toMatch(/^lk_secret_[0-9a-f]{16}$/);
    const old = await stripeWith(made.secretKey);
    expect(old.status).toBe(401);
    expect(((await old.json()) as any).error.message).toMatch(/Invalid API Key/i);
    expect((await api(srv, "/stripe")("/v1/customers", { key: made.publicKey })).status).toBe(401); // the old public key too
    expect((await stripeWith(r.body.secretKey)).status).toBe(200);
    expect((await d.get("/sandboxes")).body.find((s: any) => s.id === "rotate-me").secretKey).toBe(r.body.secretKey);
    expect((await stripeWith(bystander.secretKey)).status).toBe(200); // others keep theirs
    expect((await d.post("/sandboxes/nope/rotate-keys")).status).toBe(404);
    await d.del("/sandboxes/rotate-me");
    await d.del("/sandboxes/bystander");
  });

  it("deleting one takes its data and log with it, and the last one stays", async () => {
    const made = (await d.post("/sandboxes", { name: "doomed" })).body;
    await stripeWith(made.secretKey);
    expect(srv.core.store.listRequests("doomed")).toHaveLength(1);
    expect((await d.del("/sandboxes/doomed")).body).toEqual({ ok: true });
    expect(srv.core.store.listRequests("doomed")).toHaveLength(0);
    expect((await stripeWith(made.secretKey)).status).toBe(401);
    expect((await d.del("/sandboxes/doomed")).status).toBe(404);
    const last = await d.del("/sandboxes/main");
    expect(last.status).toBe(400);
    expect(last.body.error).toMatch(/only sandbox/);
    expect((await d.get("/sandboxes")).body).toHaveLength(1);
  });
});
