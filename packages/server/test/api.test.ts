import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { RunningServer } from "../src/index.js";
import { api } from "./helpers.js";
import { startTestServer } from "./helpers.js";
import { dash, type Dash } from "./dash.js";

let srv: RunningServer;
let d: Dash;
let stripe: ReturnType<typeof api>;
let google: ReturnType<typeof api>;

beforeAll(async () => {
  srv = await startTestServer();
  d = dash(srv, { token: srv.adminToken });
  stripe = api(srv, "/stripe");
  google = api(srv, "/google");
});
afterAll(() => srv.stop());

const DEFAULT_TEN = ["stripe", "twilio", "quo", "resend", "openai", "anthropic", "cloudflare", "fal", "abc-supply", "google"];

describe("bootstrap", () => {
  it("has everything the dashboard draws its first screen from", async () => {
    const r = await d.get("/bootstrap");
    expect(r.status).toBe(200);
    const b = r.body;
    expect(Object.keys(b).sort()).toEqual(["activeSandbox", "activeSeed", "address", "appsKnown", "behavior", "connected", "counts", "enabled", "events", "partsOff", "publicUrl", "sandboxes", "seeds", "session", "settings", "webhookHosts"]);
    expect(b.session).toMatchObject({ mode: "admin", person: null });
    expect(b.address).toBe(new URL(srv.url).host);
    expect(b.publicUrl).toBe(srv.url);
    expect(b.activeSandbox).toBe("main");
    expect(b.enabled).toEqual(DEFAULT_TEN);
    expect(b.partsOff).toEqual([]);
    expect(b.seeds.map((s: any) => s.id)).toEqual(["empty", "busy-spring-week", "card-trouble"]);
    expect(b.activeSeed).toBe("empty");
    expect(b.connected).toBeNull();
    expect(b.events).toEqual([]);
    expect(b.counts).toEqual({});
    expect(Array.isArray(b.webhookHosts)).toBe(true);
    // The sandbox, as the dashboard's Sandbox type has it.
    expect(b.sandboxes).toHaveLength(1);
    expect(b.sandboxes[0]).toMatchObject({ id: "main", name: "main", usedBy: "this computer", appsOn: 10, active: false, secretKey: srv.sandbox.secretKey, publicKey: srv.sandbox.publicKey });
    expect(b.sandboxes[0].webhookSecrets.stripe).toMatch(/^whsec_[0-9a-f]{32}$/);
    expect(b.sandboxes[0].webhookTargets).toEqual({});
  });

  it("lists every app with its triggers, and Break things for every app and part", async () => {
    const b = (await d.get("/bootstrap")).body;
    expect(b.appsKnown).toHaveLength(28);
    const stripe = b.appsKnown.find((a: any) => a.id === "stripe");
    expect(stripe).toMatchObject({ name: "Stripe", path: "/stripe", community: false });
    expect(stripe.triggers.map((t: any) => t.id)).toEqual(["payment.succeeded", "payment.declined", "payout.paid"]);
    expect(stripe.triggers[0]).toMatchObject({ label: "A card payment goes through" });
    expect(typeof stripe.triggers[0].hint).toBe("string");
    expect(stripe.triggers[0].hint).toMatch(/^Stripe/);
    // Every built-in app is Lookalyke's own; only one added through `extraApps` is a community app.
    expect(b.appsKnown.filter((a: any) => a.community)).toEqual([]);
    // An app that is off has labels but no hints (nothing is made for it).
    const off = b.appsKnown.find((a: any) => a.id === "square");
    expect(off.triggers.every((t: any) => t.hint === "")).toBe(true);
    expect(b.behavior.stripe).toEqual({ mode: "normal", delaySec: 3, errorStatus: 500 });
    expect(b.behavior["google:gemini"]).toEqual({ mode: "normal", delaySec: 3, errorStatus: 500 });
    expect(Object.keys(b.behavior)).toHaveLength(28 + 6);
    expect(b.settings.stripe).toEqual({ cardOutcome: "success", cardScope: "next" });
  });

  it("counts requests, tells when the app last called, and lists them newest first", async () => {
    await stripe("/v1/customers");
    await stripe("/v1/customers");
    const b = (await d.get("/bootstrap")).body;
    expect(b.counts.stripe).toBe(2);
    expect(b.connected).toMatchObject({ from: "127.0.0.1" });
    expect(b.connected.at).toBeGreaterThan(Date.now() - 5000);
    expect(b.events).toHaveLength(2);
    expect(b.events[0].at).toBeGreaterThanOrEqual(b.events[1].at);
    expect(b.sandboxes[0].active).toBe(true);
    const slim = (await d.get("/activity?limit=1")).body;
    expect(slim).toHaveLength(1);
    expect(slim[0]).toMatchObject({ appId: "stripe", kind: "request", tag: "payments" });
  });
});

describe("sandbox resolution", () => {
  it("reads the header and the query, and 404s on an unknown sandbox", async () => {
    const other = (await d.post("/sandboxes", { name: "feature-x" })).body;
    expect((await dash(srv, { token: srv.adminToken, sandbox: "feature-x" }).get("/bootstrap")).body.activeSandbox).toBe("feature-x");
    expect((await d.get("/bootstrap?sandbox=feature-x")).body.activeSandbox).toBe("feature-x");
    const missing = await dash(srv, { token: srv.adminToken, sandbox: "nope" }).get("/bootstrap");
    expect(missing.status).toBe(404);
    expect(missing.body.error).toMatch(/no sandbox called "nope"/);
    // Without either, the person's last choice wins, then main.
    expect((await d.get("/bootstrap")).body.activeSandbox).toBe("main");
    await d.patch("/account/prefs", { lastSandbox: other.id });
    expect((await d.get("/bootstrap")).body.activeSandbox).toBe("feature-x");
    await d.patch("/account/prefs", { lastSandbox: "main" });
    await d.del("/sandboxes/feature-x");
  });
});

describe("apps and their parts", () => {
  it("turns an app on and off, and the fake follows", async () => {
    const gh = api(srv, "/github");
    expect((await gh("/user")).status).toBe(404); // off: turned away
    const on = await d.put("/apps/github", { on: true });
    expect(on.body.message).toBe("GitHub turned on at /github");
    expect(on.body.enabled).toEqual([...DEFAULT_TEN, "github"]);
    expect((await gh("/user")).status).toBeLessThan(400);
    const off = await d.put("/apps/github", { on: false });
    expect(off.body).toEqual({ enabled: DEFAULT_TEN, message: "GitHub turned off" });
    expect((await gh("/user")).status).toBe(404);
    expect((await d.put("/apps/github", {})).status).toBe(400);
    expect((await d.put("/apps/github", { on: "yes" })).status).toBe(400);
    expect((await d.put("/apps/nothing", { on: true })).status).toBe(404);
  });

  it("a request that was turned away asks for the app to be turned on, until it is", async () => {
    const gh = api(srv, "/github");
    await gh("/user");
    const row = (await d.get("/activity")).body.find((e: any) => e.appId === "github");
    expect(row).toMatchObject({ attention: true, action: { kind: "turnOn", label: "Turn on" } });
    await d.put("/apps/github", { on: true });
    const after = (await d.get("/activity")).body.find((e: any) => e.id === row.id);
    expect(after.attention).toBeUndefined();
    expect(after.action).toBeUndefined();
    await d.put("/apps/github", { on: false });
  });

  it("turns one part of Google off and on, and Connect follows", async () => {
    const calendar = () => google("/calendar/v3/users/me/calendarList");
    expect((await calendar()).status).toBe(200);
    const off = await d.put("/apps/google/parts/calendar", { on: false });
    expect(off.body).toEqual({ partsOff: ["google:calendar"], message: "Google Calendar turned off" });
    expect((await calendar()).status).toBe(404);
    expect((await d.get("/bootstrap")).body.partsOff).toEqual(["google:calendar"]);
    expect((await d.get("/activity")).body[0].sentence).toMatch(/Google Calendar is turned off/);
    expect((await d.put("/apps/google/parts/calendar", { on: true })).body).toEqual({ partsOff: [], message: "Google Calendar turned on" });
    expect((await calendar()).status).toBe(200);

    // Connect leaves out the fields of a part that is off.
    expect((await d.get("/connect/google")).body.fields.map((f: any) => f.id)).toContain("secret-maps");
    await d.put("/apps/google/parts/maps", { on: false });
    const fields = (await d.get("/connect/google")).body.fields.map((f: any) => f.id);
    expect(fields).not.toContain("secret-maps");
    expect(fields).toContain("secret-gemini");
    expect((await d.put("/apps/google/parts/maps", { on: true })).body.partsOff).toEqual([]);
    expect((await d.get("/connect/google")).body.fields.map((f: any) => f.id)).toContain("secret-maps");
    expect((await d.put("/apps/google/parts/nope", { on: false })).status).toBe(404);
    expect((await d.put("/apps/stripe/parts/maps", { on: false })).status).toBe(404);
  });
});

describe("Break things", () => {
  afterAll(async () => {
    await d.post("/apps/stripe/bring-up");
    await d.post("/apps/google/bring-up");
  });

  it("an app set to Errors answers with the status, and the log says why", async () => {
    const set = await d.put("/behavior/stripe", { mode: "errors", errorStatus: 429 });
    expect(set.status).toBe(200);
    expect(set.body.behavior.stripe).toEqual({ mode: "errors", delaySec: 3, errorStatus: 429 });
    expect((await stripe("/v1/customers")).status).toBe(429);
    const row = (await d.get("/activity")).body[0];
    expect(row).toMatchObject({ appId: "stripe", sentence: "Stripe is set to answer 429, so your app got an error", attention: true });
    expect(row.detail.whyFailed.to).toBe("/break");
  });

  it("Down turns requests away, and Bring back up answers again", async () => {
    await d.put("/behavior/stripe", { mode: "down" });
    // Down drops the connection: the caller sees no answer at all.
    for (let i = 0; i < 2; i++) await expect(stripe("/v1/customers")).rejects.toThrow();
    const folded = (await d.get("/activity")).body.filter((e: any) => e.appId === "stripe" && /turned away/.test(e.sentence));
    expect(folded).toHaveLength(1);
    expect(folded[0]).toMatchObject({ sentence: "Stripe is set to Down, so 2 requests were turned away", attention: true, action: { kind: "bringUp", label: "Bring back up" } });
    const up = await d.post("/apps/stripe/bring-up");
    expect(up.body).toEqual({ message: "Stripe is answering again" });
    expect((await d.get("/bootstrap")).body.behavior.stripe.mode).toBe("normal");
    expect((await stripe("/v1/customers")).status).toBe(200);
    const after = (await d.get("/activity")).body.find((e: any) => e.id === folded[0].id);
    expect(after.action).toBeUndefined();
    expect(after.attention).toBeUndefined();
  });

  it("setting Google sets its parts, and one part can differ", async () => {
    await d.put("/behavior/google", { mode: "slow", delaySec: 5 });
    let b = (await d.get("/bootstrap")).body.behavior;
    for (const key of ["google", "google:signin", "google:calendar", "google:drive", "google:gmail", "google:gemini", "google:maps"]) expect(b[key]).toMatchObject({ mode: "slow", delaySec: 5 });
    await d.put("/behavior/google:gemini", { mode: "errors", errorStatus: 401 });
    b = (await d.get("/bootstrap")).body.behavior;
    expect(b["google:gemini"]).toMatchObject({ mode: "errors", errorStatus: 401 });
    expect(b["google:maps"].mode).toBe("slow");
    expect(b.google.mode).toBe("slow");
  });

  it("checks what it is given", async () => {
    expect((await d.put("/behavior/stripe", { mode: "broken" })).status).toBe(400);
    expect((await d.put("/behavior/stripe", { delaySec: 99 })).status).toBe(400);
    expect((await d.put("/behavior/stripe", { delaySec: "slow" })).status).toBe(400);
    expect((await d.put("/behavior/stripe", { errorStatus: 200 })).status).toBe(400);
    expect((await d.put("/behavior/nothing", { mode: "down" })).status).toBe(404);
    expect((await d.put("/behavior/google:nope", { mode: "down" })).status).toBe(404);
    expect((await d.put("/behavior/stripe:extra:more", { mode: "down" })).status).toBe(404);
  });
});

describe("starting data, saved data, triggers and settings", () => {
  it("loads a seed, shows the saved data, and says what is saved", async () => {
    expect((await d.post("/seeds/nope/load")).status).toBe(404);
    const load = await d.post("/seeds/busy-spring-week/load");
    expect(load.body).toEqual({ activeSeed: "busy-spring-week", message: "Loaded \u201cBusy spring week\u201d" });
    expect((await d.get("/bootstrap")).body.activeSeed).toBe("busy-spring-week");
    const data = (await d.get("/apps/stripe/data")).body;
    expect(data.map((c: any) => c.id)).toEqual(expect.arrayContaining(["customers", "invoices"]));
    const customers = data.find((c: any) => c.id === "customers");
    expect(customers.records.length).toBeGreaterThan(10);
    expect(customers.records[0]).toEqual(expect.objectContaining({ id: expect.any(String), primary: expect.any(String), secondary: expect.any(String), meta: expect.any(String) }));
    expect((await d.get("/apps/openai/data")).body).toEqual([]); // an app with no saved-data panel
  });

  it("makes things happen from a trigger, using the app's own state for the hint", async () => {
    const list = (await d.get("/apps/stripe/triggers")).body;
    expect(list.map((t: any) => t.id)).toEqual(["payment.succeeded", "payment.declined", "payout.paid"]);
    expect(list[0].hint).toMatch(/^Stripe.*invoice/);
    const r = await d.post("/apps/stripe/triggers/payout.paid");
    expect(r.status).toBe(200);
    expect(typeof r.body.message).toBe("string");
    expect(r.body.message.length).toBeGreaterThan(5);
    expect((await d.post("/apps/stripe/triggers/nope")).status).toBe(404);
    expect((await d.post("/apps/stripe/triggers/payout.paid", { params: { a: { b: 1 } } })).status).toBe(400);
  });

  it("answers a trigger that cannot run with the app's own sentence", async () => {
    const empty = (await d.post("/sandboxes", { name: "empty-one" })).body;
    const e = dash(srv, { token: srv.adminToken, sandbox: empty.id });
    const r = await e.post("/apps/stripe/triggers/payment.succeeded");
    expect(r.status).toBe(400);
    expect(r.body.error).toMatch(/no open invoice/i);
    srv.core.store.setAppEnabled(empty.id, "stripe", false);
    expect((await e.post("/apps/stripe/triggers/payout.paid")).status).toBe(409);
    await d.del(`/sandboxes/${empty.id}`);
  });

  it("reads and changes an app's settings, with the dashboard's spellings", async () => {
    expect((await d.get("/apps/stripe/settings")).body).toEqual({ cardOutcome: "success", cardScope: "next" });
    const put = await d.put("/apps/stripe/settings", { patch: { cardOutcome: "declined", cardScope: "every" } });
    expect(put.body).toEqual({ cardOutcome: "declined", cardScope: "every" });
    expect((await d.get("/bootstrap")).body.settings.stripe).toEqual({ cardOutcome: "declined", cardScope: "every" });
    expect((await d.put("/apps/stripe/settings", { patch: { cardOutcome: "insufficient" } })).body.cardOutcome).toBe("insufficient_funds");
    expect((await d.put("/apps/stripe/settings", { patch: { cardOutcome: "goes-through" } })).body.cardOutcome).toBe("success");
    expect((await d.put("/apps/stripe/settings", { patch: { cardOutcome: "melted" } })).status).toBe(400);
    expect((await d.put("/apps/stripe/settings", { patch: { cardScope: "sometimes" } })).status).toBe(400);
    expect((await d.put("/apps/stripe/settings", { patch: { nonsense: 1 } })).body.error).toMatch(/no setting called "nonsense"/);
    expect((await d.put("/apps/stripe/settings", {})).status).toBe(400);
    expect((await d.put("/apps/twilio/settings", { patch: { verifyCode: 42 } })).status).toBe(400);
    expect((await d.put("/apps/twilio/settings", { patch: { verifyCode: "654321" } })).body.verifyCode).toBe("654321");
    await d.put("/apps/stripe/settings", { patch: { cardScope: "next" } });
  });

  it("a payment follows the setting the dashboard changed", async () => {
    await d.put("/apps/stripe/settings", { patch: { cardOutcome: "declined", cardScope: "next" } });
    const open = (await d.get("/apps/stripe/data")).body.find((c: any) => c.id === "invoices").records.find((r: any) => /Open/.test(r.meta));
    expect(open).toBeTruthy();
    const r = await stripe(`/v1/invoices/${open.id}/pay`, { method: "POST" });
    expect(r.status).toBe(402);
    expect((await d.get("/apps/stripe/settings")).body.cardOutcome).toBe("success"); // "next" is used up
  });
});

describe("reset, saving data and the log", () => {
  it("puts one app, or everything, back to its starting data", async () => {
    const before = (await d.get("/apps/stripe/data")).body.find((c: any) => c.id === "customers").records.length;
    const made = await stripe("/v1/customers", { method: "POST", json: { name: "Temp Co" } });
    expect(made.status).toBe(200);
    expect((await d.get("/apps/stripe/data")).body.find((c: any) => c.id === "customers").records.length).toBe(before + 1);
    await d.put("/behavior/stripe", { mode: "slow" });
    const r = await d.post("/apps/stripe/reset");
    expect(r.body).toEqual({ message: "Stripe is back to its starting data" });
    expect((await d.get("/apps/stripe/data")).body.find((c: any) => c.id === "customers").records.length).toBe(before);
    expect((await d.get("/bootstrap")).body.behavior.stripe.mode).toBe("normal");
    expect((await d.get("/activity")).body.filter((e: any) => e.appId === "stripe")).toEqual([]); // its log went too

    await stripe("/v1/customers", { method: "POST", json: { name: "Temp Two" } });
    await d.put("/behavior/google", { mode: "down" });
    const all = await d.post("/reset", { keepLog: true });
    expect(all.body).toEqual({ message: "Everything is back to normal" });
    const b = (await d.get("/bootstrap")).body;
    expect(b.behavior.google.mode).toBe("normal");
    expect(b.events.some((e: any) => e.appId === "stripe")).toBe(true); // keepLog
    expect((await d.get("/apps/stripe/data")).body.find((c: any) => c.id === "customers").records.length).toBe(before);
    await d.post("/reset");
    expect((await d.get("/activity")).body).toEqual([]);
  });

  it("saves what is there as starting data, and loads it again", async () => {
    await stripe("/v1/customers", { method: "POST", json: { name: "Saved Co" } });
    const count = () => d.get("/apps/stripe/data").then((r) => r.body.find((c: any) => c.id === "customers").records.length);
    const n = await count();
    const saved = await d.post("/seeds", { name: "Before the demo" });
    expect(saved.body).toEqual({ id: "saved-before-the-demo", name: "Before the demo", blurb: expect.any(String), short: expect.any(String), builtin: false });
    expect((await d.get("/seeds")).body.map((s: any) => s.id)).toContain("saved-before-the-demo");
    expect((await d.get("/bootstrap")).body.activeSeed).toBe("saved-before-the-demo");
    await d.post("/seeds/empty/load");
    expect(await count()).toBe(0);
    const load = await d.post("/seeds/saved-before-the-demo/load");
    expect(load.body.message).toBe("Loaded \u201cBefore the demo\u201d");
    expect(await count()).toBe(n);
    // With no name it makes one the way the dashboard does.
    expect((await d.post("/seeds")).body.name).toBe("My data 2");
    expect((await d.post("/seeds", { name: "  " })).status).toBe(400);
  });

  it("clears the log, and not another sandbox's", async () => {
    const other = (await d.post("/sandboxes", { name: "log-test" })).body;
    await api(srv, "/stripe")("/v1/customers", { key: other.secretKey });
    await stripe("/v1/customers");
    expect((await d.get("/activity")).body.length).toBeGreaterThan(0);
    expect((await d.del("/activity")).body).toMatchObject({ ok: true });
    expect((await d.get("/activity")).body).toEqual([]);
    expect((await dash(srv, { token: srv.adminToken, sandbox: other.id }).get("/activity")).body).toHaveLength(1);
    await d.del(`/sandboxes/${other.id}`);
  });
});

describe("connect", () => {
  it("gives one app's values, real and ready to paste", async () => {
    const c = (await d.get("/connect/stripe")).body;
    expect(c).toMatchObject({ appId: "stripe", appName: "Stripe", appPath: "/stripe", usesSharedUrl: true });
    expect(c.fields.map((f: any) => f.label)).toEqual(["Address", "Secret key", "Publishable key", "Webhook signing secret", "Webhooks go to"]);
    expect(c.fields.find((f: any) => f.id === "secret")).toMatchObject({ value: srv.sandbox.secretKey, secret: true, env: "STRIPE_SECRET_KEY" });
    expect(c.fields.find((f: any) => f.id === "address").value).toBe(`${srv.url}/stripe`);
    expect(c.fields.find((f: any) => f.id === "whsec").value).toMatch(/^whsec_/);
    expect(c.env).toBe(`# One address for every app. Your code adds /stripe.\nLOOKALYKE_URL=${srv.url}\nSTRIPE_SECRET_KEY=${srv.sandbox.secretKey}\nSTRIPE_PUBLISHABLE_KEY=${srv.sandbox.publicKey}\nSTRIPE_WEBHOOK_SECRET=${c.fields.find((f: any) => f.id === "whsec").value}`);
    expect(c.tryIt).toBe(`curl ${srv.url}/stripe/v1/customers \\\n  -u ${srv.sandbox.secretKey}:`);
    expect(typeof c.tryNote).toBe("string");
    expect((await d.get("/connect/nothing")).status).toBe(404);
  });

  it("the command it gives really works", async () => {
    const c = (await d.get("/connect/stripe")).body;
    const url = /curl (\S+)/.exec(c.tryIt)![1]!;
    const key = /-u (\S+):/.exec(c.tryIt)![1]!;
    const r = await fetch(url, { headers: { authorization: `Basic ${Buffer.from(`${key}:`).toString("base64")}` } });
    expect(r.status).toBe(200);
  });

  it("gives every app that is on, and one .env for all of them", async () => {
    const all = (await d.get("/connect")).body;
    expect(all.apps.map((a: any) => a.appId)).toEqual(DEFAULT_TEN);
    expect(all.env.startsWith("# One address for every app. Your code adds each app's path.\nLOOKALYKE_URL=")).toBe(true);
    expect(all.env).toContain("\n\n# Stripe (your code adds /stripe)\n");
    expect(all.env).toContain("OPENAI_BASE_URL=");
    expect(all.env).not.toContain("SQUARE_ACCESS_TOKEN"); // not on
  });
});
