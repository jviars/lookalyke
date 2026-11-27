import crypto from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { RunningServer } from "../src/index.js";
import { dash, type Dash } from "./dash.js";
import { api, receiver, startTestServer, waitFor } from "./helpers.js";

let srv: RunningServer;
let d: Dash;
let stripe: ReturnType<typeof api>;

beforeAll(async () => {
  // Retries are pushed far away, so every try is one the test makes happen.
  srv = await startTestServer({ retryScale: 100000 });
  // Bound to loopback, but acting as a hosted copy: a private address is something it can't reach by itself.
  srv.core.config.host = "0.0.0.0";
  d = dash(srv, { token: srv.adminToken });
  stripe = api(srv, "/stripe");
});
afterAll(() => srv.stop());

interface Delivery {
  id: string;
  url: string;
  method: string;
  headers: Record<string, string>;
  body: string;
}

/** What `lookalyke listen` does, minus the printing: keeps the relay open, posts each delivery and reports the answer. */
async function listen(key: string, machine: string, o: { answer?: boolean } = {}) {
  const abort = new AbortController();
  const res = await fetch(`${srv.url}/_lookalyke/relay`, { headers: { authorization: `Bearer ${key}`, "x-lookalyke-machine": machine }, signal: abort.signal });
  const frames: Array<{ event: string; data: any }> = [];
  const reports: Array<Promise<Response>> = [];
  const report = (body: unknown) => fetch(`${srv.url}/_lookalyke/relay/result`, { method: "POST", headers: { authorization: `Bearer ${key}`, "content-type": "application/json" }, body: JSON.stringify(body) });
  const pump = (async () => {
    if (!res.body) return;
    const reader = res.body.getReader();
    const dec = new TextDecoder();
    let buf = "";
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        let i: number;
        while ((i = buf.indexOf("\n\n")) >= 0) {
          const block = buf.slice(0, i);
          buf = buf.slice(i + 2);
          const event = /^event: (.+)$/m.exec(block)?.[1];
          const data = /^data: (.+)$/m.exec(block)?.[1];
          if (!event || !data) continue;
          const f = { event, data: JSON.parse(data) };
          frames.push(f);
          if (f.event === "delivery" && o.answer !== false) {
            const dl = f.data as Delivery;
            const started = Date.now();
            reports.push(
              fetch(dl.url, { method: dl.method, headers: dl.headers, body: dl.body })
                .then(async (r) => report({ id: dl.id, status: r.status, body: await r.text(), tookMs: Date.now() - started }))
                .catch((e) => report({ id: dl.id, status: null, body: "", tookMs: Date.now() - started, error: String(e) })),
            );
          }
        }
      }
    } catch {
      /* closed */
    }
  })();
  return {
    res,
    frames,
    report,
    deliveries: () => frames.filter((f) => f.event === "delivery").map((f) => f.data as Delivery),
    close: async () => {
      abort.abort();
      await pump;
      await Promise.allSettled(reports);
    },
  };
}

const deliveriesTo = (url: string) => srv.core.store.listDeliveries("main", { limit: 100 }).filter((x) => x.url.startsWith(url));
const customerCreated = (name = "Relay Test") => stripe("/v1/customers", { method: "POST", json: { name } });
const listening = async (id = "main") => (await d.get("/sandboxes")).body.find((s: any) => s.id === id)?.listening;

describe("lookalyke listen: the relay", () => {
  it("holds a delivery to a private address until a listener connects, then sends it through the listener", async () => {
    const hook = await receiver();
    try {
      await d.put("/apps/stripe/webhook-target", { url: `${hook.url}/stripe` });
      await customerCreated();
      const waiting = await waitFor(() => deliveriesTo(hook.url).find((x) => x.state === "waiting"));
      expect(waiting.attempts).toBe(0);
      expect(hook.hits).toHaveLength(0);
      const row = (await d.get("/activity")).body.find((e: any) => e.id === waiting.id);
      expect(row.status).toEqual({ text: "Waiting", tone: "warn" });
      expect(row.sentence).toBe("Waiting for your app: start `npx lookalyke listen` where it runs");
      expect(row.attention).toBe(true);
      expect(await listening()).toBeUndefined();

      const l = await listen(srv.sandbox.secretKey, "joshs-mac");
      try {
        expect(l.res.status).toBe(200);
        expect(l.res.headers.get("content-type")).toMatch(/text\/event-stream/);
        await waitFor(() => hook.hits.some((h) => /customer\.created/.test(h.body)));
        const done = await waitFor(() => srv.core.store.getDelivery(waiting.id)?.state === "delivered" && srv.core.store.getDelivery(waiting.id));
        expect(done).toMatchObject({ statusCode: 200, attempts: 1, via: "joshs-mac", responseBody: "ok" });
        const after = (await d.get("/activity")).body.find((e: any) => e.id === waiting.id);
        expect(after.sentence).toMatch(/It answered 200 \(through lookalyke listen\)\.$/);
        expect(after.detail.from).toMatch(/through lookalyke listen on joshs-mac$/);
        expect(l.frames[0]).toMatchObject({ event: "hello", data: { sandbox: "main", listener: expect.stringMatching(/^lsn_/) } });
        expect(await listening()).toEqual(["joshs-mac"]);
      } finally {
        await l.close();
      }
      await waitFor(() => !srv.core.relay.connected("main"));
    } finally {
      await d.put("/apps/stripe/webhook-target", { url: "" });
      await hook.close();
    }
  });

  it("passes the body and the signature headers on unchanged", async () => {
    const hook = await receiver();
    const l = await listen(srv.sandbox.secretKey, "joshs-mac");
    try {
      await d.put("/apps/stripe/webhook-target", { url: `${hook.url}/stripe` });
      await customerCreated("Signed");
      const hit = await waitFor(() => hook.hits.find((h) => /Signed/.test(h.body)));
      const sent = l.deliveries().find((x) => /Signed/.test(x.body))!;
      const row = srv.core.store.getDelivery(sent.id)!;
      expect(hit.body).toBe(row.payload);
      expect(hit.headers["x-lookalyke-delivery"]).toBe(sent.id);
      const sentHeaders = Object.fromEntries(Object.entries(sent.headers).map(([k, v]) => [k.toLowerCase(), v]));
      for (const [k, v] of Object.entries(sentHeaders)) expect(hit.headers[k], k).toBe(v);
      expect(sentHeaders["stripe-signature"]).toMatch(/^t=\d+,v1=/);
      const header = String(hit.headers["stripe-signature"]);
      const t = /t=(\d+)/.exec(header)![1]!;
      const secret = (await d.get("/sandboxes")).body[0].webhookSecrets.stripe;
      expect(/v1=([0-9a-f]+)/.exec(header)![1]).toBe(crypto.createHmac("sha256", secret).update(`${t}.${hit.body}`).digest("hex"));
    } finally {
      await l.close();
      await d.put("/apps/stripe/webhook-target", { url: "" });
      await hook.close();
    }
  });

  it("records the app's error as a normal try", async () => {
    const hook = await receiver(() => 500);
    const l = await listen(srv.sandbox.secretKey, "joshs-mac");
    try {
      await d.put("/apps/stripe/webhook-target", { url: `${hook.url}/stripe` });
      await customerCreated();
      const row = await waitFor(() => deliveriesTo(hook.url).find((x) => x.state === "retrying"));
      expect(row).toMatchObject({ statusCode: 500, attempts: 1, via: "joshs-mac", responseBody: "nope" });
    } finally {
      await l.close();
      await d.put("/apps/stripe/webhook-target", { url: "" });
      await hook.close();
    }
  });

  it("gives a listener only its own sandbox's deliveries", async () => {
    const other = (await d.post("/sandboxes", { name: "other" })).body;
    const hook = await receiver();
    const theirs = await listen(other.secretKey, "someone-else", { answer: false });
    try {
      expect(theirs.res.status).toBe(200);
      await d.put("/apps/stripe/webhook-target", { url: `${hook.url}/stripe` });
      await customerCreated("Not yours");
      const mine = await waitFor(() => deliveriesTo(hook.url).find((x) => x.state === "waiting"));
      await new Promise((r) => setTimeout(r, 100));
      expect(theirs.deliveries()).toHaveLength(0);
      expect(await listening("other")).toEqual(["someone-else"]);
      expect(await listening("main")).toBeUndefined();
      // It can't answer for a delivery that isn't its sandbox's either.
      expect((await theirs.report({ id: mine.id, status: 200, body: "", tookMs: 1 })).status).toBe(404);
      expect(srv.core.store.getDelivery(mine.id)?.state).toBe("waiting");
    } finally {
      await theirs.close();
      await d.put("/apps/stripe/webhook-target", { url: "" });
      await hook.close();
      await d.del("/sandboxes/other");
    }
  });

  it("turns away a public key, an unknown key and no key", async () => {
    for (const authorization of [`Bearer ${srv.sandbox.publicKey}`, "Bearer lk_secret_0000000000000000", ""]) {
      const res = await fetch(`${srv.url}/_lookalyke/relay`, { headers: authorization ? { authorization } : {} });
      expect(res.status, authorization).toBe(401);
      expect(((await res.json()) as { error: string }).error).toMatch(/secret key/);
      const post = await fetch(`${srv.url}/_lookalyke/relay/result`, { method: "POST", headers: { authorization, "content-type": "application/json" }, body: "{}" });
      expect(post.status).toBe(401);
    }
    const bad = await fetch(`${srv.url}/_lookalyke/relay/result`, { method: "POST", headers: { authorization: `Bearer ${srv.sandbox.secretKey}`, "content-type": "application/json" }, body: JSON.stringify({ id: "x", status: 42, tookMs: 1 }) });
    expect(bad.status).toBe(400);
  });

  it("puts a dropped listener's delivery back to waiting, and the next listener takes it", async () => {
    const hook = await receiver();
    const first = await listen(srv.sandbox.secretKey, "laptop", { answer: false });
    try {
      await d.put("/apps/stripe/webhook-target", { url: `${hook.url}/stripe` });
      await customerCreated("Dropped");
      const taken = await waitFor(() => first.deliveries().find((x) => /Dropped/.test(x.body)));
      expect(srv.core.store.getDelivery(taken.id)?.state).toBe("pending");
      await first.close();
      await waitFor(() => srv.core.store.getDelivery(taken.id)?.state === "waiting");
      expect(srv.core.store.getDelivery(taken.id)?.attempts).toBe(0);

      const second = await listen(srv.sandbox.secretKey, "desktop");
      try {
        await waitFor(() => hook.hits.some((h) => /Dropped/.test(h.body)));
        await waitFor(() => srv.core.store.getDelivery(taken.id)?.state === "delivered");
        expect(srv.core.store.getDelivery(taken.id)?.via).toBe("desktop");
      } finally {
        await second.close();
      }
    } finally {
      await first.close();
      await d.put("/apps/stripe/webhook-target", { url: "" });
      await hook.close();
    }
  });

  it("lets several listeners share a sandbox, each delivery going to one of them", async () => {
    const hook = await receiver();
    const a = await listen(srv.sandbox.secretKey, "mac-a");
    const b = await listen(srv.sandbox.secretKey, "mac-b");
    try {
      expect((await listening())?.sort()).toEqual(["mac-a", "mac-b"]);
      await d.put("/apps/stripe/webhook-target", { url: `${hook.url}/stripe` });
      for (const n of [1, 2, 3, 4]) await customerCreated(`Shared ${n}`);
      await waitFor(() => deliveriesTo(hook.url).filter((x) => x.state === "delivered").length === 4);
      expect(hook.hits).toHaveLength(4);
      const ids = deliveriesTo(hook.url).map((x) => x.id);
      const carried = [...a.deliveries(), ...b.deliveries()].filter((x) => ids.includes(x.id));
      expect(carried).toHaveLength(4);
      expect(new Set(carried.map((x) => x.id)).size).toBe(4);
    } finally {
      await a.close();
      await b.close();
      await d.put("/apps/stripe/webhook-target", { url: "" });
      await hook.close();
    }
  });

  it("lets a listener go when the sandbox's keys are rotated", async () => {
    const box = (await d.post("/sandboxes", { name: "rotating" })).body;
    const l = await listen(box.secretKey, "laptop", { answer: false });
    try {
      expect(await listening("rotating")).toEqual(["laptop"]);
      await d.post("/sandboxes/rotating/rotate-keys");
      expect(await listening("rotating")).toBeUndefined();
      expect((await fetch(`${srv.url}/_lookalyke/relay`, { headers: { authorization: `Bearer ${box.secretKey}` } })).status).toBe(401);
    } finally {
      await l.close();
      await d.del("/sandboxes/rotating");
    }
  });
});
