import crypto from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { RunningServer } from "../src/index.js";
import { dash, type Dash } from "./dash.js";
import { api, receiver, startTestServer, waitFor } from "./helpers.js";

let srv: RunningServer;
let d: Dash;
let stripe: ReturnType<typeof api>;

beforeAll(async () => {
  // Retries are pushed far away so the only tries are the first one and the ones the test asks for.
  srv = await startTestServer({ retryScale: 100000 });
  d = dash(srv, { token: srv.adminToken });
  stripe = api(srv, "/stripe");
});
afterAll(() => srv.stop());

const customerCreated = () => stripe("/v1/customers", { method: "POST", json: { name: "Hook Test" } });
const webhookRows = async () => (await d.get("/activity")).body.filter((e: any) => e.kind === "webhook");

describe("where webhooks go", () => {
  it("sets, shows and clears an app's webhook address", async () => {
    const set = await d.put("/apps/stripe/webhook-target", { url: "http://127.0.0.1:8787/api/webhooks/stripe" });
    expect(set.body).toEqual({ target: "http://127.0.0.1:8787/api/webhooks/stripe" });
    const sb = (await d.get("/sandboxes")).body[0];
    expect(sb.webhookTargets).toEqual({ stripe: "http://127.0.0.1:8787/api/webhooks/stripe" });
    expect((await d.get("/connect/stripe")).body.fields.find((f: any) => f.id === "webhooks").value).toBe("http://127.0.0.1:8787/api/webhooks/stripe");
    expect((await d.put("/apps/stripe/webhook-target", { url: "" })).body).toEqual({ target: "" });
    expect((await d.get("/sandboxes")).body[0].webhookTargets).toEqual({});
  });

  it("only takes web addresses", async () => {
    for (const url of ["not a url", "ftp://example.com/hook", "javascript:alert(1)"]) expect((await d.put("/apps/stripe/webhook-target", { url })).status, url).toBe(400);
    expect((await d.put("/apps/stripe/webhook-target", { url: 5 })).status).toBe(400);
    expect((await d.put("/apps/nothing/webhook-target", { url: "http://x.test" })).status).toBe(404);
  });

  it("rotates a signing secret, and the next webhook is signed with the new one", async () => {
    const hook = await receiver();
    try {
      await d.put("/apps/stripe/webhook-target", { url: `${hook.url}/stripe` });
      const before = (await d.get("/sandboxes")).body[0].webhookSecrets.stripe;
      const rotated = await d.post("/apps/stripe/webhook-secret/rotate");
      expect(rotated.body.secret).toMatch(/^whsec_[0-9a-f]{32}$/);
      expect(rotated.body.secret).not.toBe(before);
      expect((await d.get("/sandboxes")).body[0].webhookSecrets.stripe).toBe(rotated.body.secret);
      expect((await d.get("/connect/stripe")).body.fields.find((f: any) => f.id === "whsec").value).toBe(rotated.body.secret);

      await customerCreated();
      const hit = await waitFor(() => hook.hits.find((h) => /customer\.created/.test(h.body)));
      const header = String(hit.headers["stripe-signature"]);
      const t = /t=(\d+)/.exec(header)![1]!;
      const v1 = /v1=([0-9a-f]+)/.exec(header)![1]!;
      const expected = (secret: string) => crypto.createHmac("sha256", secret).update(`${t}.${hit.body}`).digest("hex");
      expect(v1).toBe(expected(rotated.body.secret));
      expect(v1).not.toBe(expected(before));
    } finally {
      await d.put("/apps/stripe/webhook-target", { url: "" });
      await hook.close();
    }
  });
});

describe("which hosts webhooks may go to", () => {
  it("adds and removes hosts, taking a pasted address too", async () => {
    const start = (await d.get("/webhook-hosts")).body as string[];
    expect(Array.isArray(start)).toBe(true);
    expect((await d.post("/webhook-hosts", { host: "My-App.example.com:8787" })).body).toEqual([...start, "my-app.example.com:8787"]);
    expect((await d.post("/webhook-hosts", { host: "https://hooks.example.com/api/webhooks" })).body).toContain("hooks.example.com");
    expect((await d.post("/webhook-hosts", { host: "hooks.example.com" })).body.filter((h: string) => h === "hooks.example.com")).toHaveLength(1);
    expect((await d.get("/bootstrap")).body.webhookHosts).toEqual((await d.get("/webhook-hosts")).body);
    const left = await d.del(`/webhook-hosts/${encodeURIComponent("my-app.example.com:8787")}`);
    expect(left.body).not.toContain("my-app.example.com:8787");
    expect(left.body).toContain("hooks.example.com");
    await d.del("/webhook-hosts/hooks.example.com");
    expect((await d.get("/webhook-hosts")).body).toEqual(start);
    for (const host of ["", "bad host", "a/b", "http://", "x".repeat(300)]) expect((await d.post("/webhook-hosts", { host })).status, host).toBe(400);
  });

  it("a host that is not on the list is not sent to, and the row says so", async () => {
    await d.put("/apps/stripe/webhook-target", { url: "http://never-added.invalid:9999/hook" });
    try {
      await customerCreated();
      const rows = await waitFor(() => srv.core.store.listDeliveries(srv.sandbox.id).filter((x) => /never-added/.test(x.url)));
      const found = (await webhookRows()).find((r: any) => /never-added/.test(r.lineOverride));
      expect(found).toMatchObject({ status: { text: "Not sent", tone: "error" }, attention: true, action: { kind: "resend", label: "Send again" } });
      expect(found.sentence).toMatch(/isn't on the allowed list/);
      expect(rows[0]!.state).toBe("failed");

      // Send again still says no, in the dashboard's words; add the host and it is tried (and nothing is listening).
      const again = await d.post(`/deliveries/${found.id}/resend`);
      expect(again.body.message).toBe("Didn't send it. never-added.invalid:9999 isn't on the allowed list.");
      await d.post("/webhook-hosts", { host: "never-added.invalid:9999" });
      expect((await d.post(`/deliveries/${found.id}/resend`)).body).toEqual({ message: "Couldn't reach your app" });
    } finally {
      await d.del("/webhook-hosts/never-added.invalid:9999");
      await d.put("/apps/stripe/webhook-target", { url: "" });
    }
  });
});

describe("sending a delivery again", () => {
  it("tells what the app answered: 500, then 200, then nothing at all", async () => {
    let answer = 500;
    const hook = await receiver(() => answer);
    try {
      await d.put("/apps/stripe/webhook-target", { url: `${hook.url}/stripe` });
      await customerCreated();
      await waitFor(() => hook.hits.length > 0);
      const failedRow = await waitFor(() => srv.core.store.listDeliveries(srv.sandbox.id).find((x) => x.url.startsWith(hook.url) && x.state === "retrying"));
      expect(failedRow.statusCode).toBe(500);
      const activityRow = (await webhookRows()).find((r: any) => r.id === failedRow.id);
      expect(activityRow).toMatchObject({ attention: true, status: { text: "500 from your app", tone: "error" }, action: { kind: "resend", label: "Send again" } });
      expect(activityRow.sentence).toMatch(/^Your app answered a webhook with an error\. Tries again in \d+ min\.$/);

      const hits = hook.hits.length;
      expect((await d.post(`/deliveries/${failedRow.id}/resend`)).body).toEqual({ message: "Your app answered 500" });
      expect(hook.hits.length).toBe(hits + 1);

      answer = 200;
      expect((await d.post(`/activity/${failedRow.id}/resend`)).body).toEqual({ message: "Your app answered 200" });
      const done = (await webhookRows()).find((r: any) => r.id === failedRow.id);
      expect(done.status).toEqual({ text: "200", tone: "ok" });
      expect(done.attention).toBeUndefined();
      expect(done.action).toBeUndefined();
      expect(done.sentence).toMatch(/It answered 200\.$/);

      await hook.close();
      expect((await d.post(`/deliveries/${failedRow.id}/resend`)).body).toEqual({ message: "Couldn't reach your app" });
    } finally {
      await d.put("/apps/stripe/webhook-target", { url: "" });
      await hook.close().catch(() => undefined);
    }
  });

  it("only sends a delivery that is in this sandbox, and only webhook rows", async () => {
    const delivery = srv.core.store.listDeliveries(srv.sandbox.id)[0]!;
    const other = (await d.post("/sandboxes", { name: "elsewhere" })).body;
    const o = dash(srv, { token: srv.adminToken, sandbox: other.id });
    expect((await o.post(`/deliveries/${delivery.id}/resend`)).status).toBe(404);
    expect((await d.post("/deliveries/whd_nope/resend")).status).toBe(404);
    const req = (await d.get("/activity")).body.find((e: any) => e.kind === "request");
    const r = await d.post(`/activity/${req.id}/resend`);
    expect(r.status).toBe(400);
    expect(r.body.error).toMatch(/Only webhook rows/);
    await d.del(`/sandboxes/${other.id}`);
  });
});
