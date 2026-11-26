import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { RunningServer } from "../src/index.js";
import { dash, type Dash } from "./dash.js";
import { api, receiver, startTestServer, waitFor } from "./helpers.js";

interface Frame {
  event?: string;
  data?: any;
  comment?: string;
}

/** A live stream read with a real fetch, as the browser's EventSource would. */
async function open(srv: RunningServer, query = "", headers: Record<string, string> = {}) {
  const abort = new AbortController();
  const res = await fetch(`${srv.url}/_lookalyke/events${query}`, { headers: { authorization: `Bearer ${srv.adminToken}`, ...headers }, signal: abort.signal });
  const frames: Frame[] = [];
  let done = false;
  const reader = res.body?.getReader();
  const pump = (async () => {
    if (!reader) return;
    const dec = new TextDecoder();
    let buf = "";
    try {
      for (;;) {
        const { value, done: finished } = await reader.read();
        if (finished) break;
        buf += dec.decode(value, { stream: true });
        let i: number;
        while ((i = buf.indexOf("\n\n")) >= 0) {
          const block = buf.slice(0, i);
          buf = buf.slice(i + 2);
          const f: Frame = {};
          for (const line of block.split("\n")) {
            if (line.startsWith(":")) f.comment = line.slice(1).trim();
            else if (line.startsWith("event: ")) f.event = line.slice(7);
            else if (line.startsWith("data: ")) f.data = JSON.parse(line.slice(6));
          }
          if (f.event || f.comment) frames.push(f);
        }
      }
    } catch {
      /* closed */
    }
    done = true;
  })();
  return {
    res,
    frames,
    isDone: () => done,
    of: (event: string) => frames.filter((f) => f.event === event),
    close: async () => {
      abort.abort();
      await pump;
    },
  };
}

let srv: RunningServer;
let d: Dash;
beforeAll(async () => {
  process.env.LOOKALYKE_SSE_PING_MS = "120";
  srv = await startTestServer();
  d = dash(srv, { token: srv.adminToken });
});
afterAll(async () => {
  delete process.env.LOOKALYKE_SSE_PING_MS;
  await srv.stop();
});

describe("the live stream", () => {
  it("says hello first, as event-stream, and keeps the connection alive with pings", async () => {
    const s = await open(srv, "?sandbox=main");
    try {
      expect(s.res.status).toBe(200);
      expect(s.res.headers.get("content-type")).toMatch(/^text\/event-stream/);
      expect(s.res.headers.get("cache-control")).toMatch(/no-cache/);
      await waitFor(() => s.of("hello")[0]);
      expect(s.of("hello")[0]!.data).toMatchObject({ sandbox: "main", at: expect.any(Number) });
      await waitFor(() => s.frames.find((f) => f.comment === "ping"));
      expect(srv.core.hub.size).toBe(1);
    } finally {
      await s.close();
    }
  });

  it("sends an activity event when a fake request is made, and again when it changes", async () => {
    const s = await open(srv, "?sandbox=main");
    try {
      await waitFor(() => s.of("hello")[0]);
      await api(srv, "/stripe")("/v1/customers");
      const first = await waitFor(() => s.of("activity").find((f) => f.data.appId === "stripe"));
      expect(first.data).toMatchObject({ kind: "request", appId: "stripe", tag: "payments", method: "GET", path: "/v1/customers", status: { text: "200", tone: "ok" } });
      expect(first.data.sentence).toBeTruthy();
      expect(first.data.detail.from).toMatch(/^Your app/);
      // A request is the same Activity row the REST list shows.
      const listed = (await d.get("/activity")).body.find((e: any) => e.id === first.data.id);
      expect(listed.sentence).toBe(first.data.sentence);
    } finally {
      await s.close();
    }
  });

  it("sends a webhook delivery as it is sent and as it ends", async () => {
    const rx = await receiver();
    const s = await open(srv, "?sandbox=main");
    try {
      await d.put("/apps/stripe/webhook-target", { url: `${rx.url}/hook` });
      await waitFor(() => s.of("hello")[0]);
      await api(srv, "/stripe")("/v1/customers", { method: "POST", json: { name: "Stream Co" } });
      const rows = await waitFor(() => {
        const mine = s.of("activity").filter((f) => f.data.kind === "webhook");
        return mine.some((f) => f.data.status.text === "200") ? mine : null;
      });
      const id = rows[0]!.data.id;
      expect(rows.every((f) => f.data.id === id)).toBe(true); // the same row, replaced as it changes
      expect(rows.map((f) => f.data.status.text)).toContain("Sending");
      expect(rows.at(-1)!.data.sentence).toMatch(/It answered 200\.$/);
    } finally {
      await d.put("/apps/stripe/webhook-target", { url: "" });
      await s.close();
      await rx.close();
    }
  });

  it("sends state slices when something changes", async () => {
    const s = await open(srv, "?sandbox=main");
    try {
      await waitFor(() => s.of("hello")[0]);
      const slices = () => s.of("state").flatMap((f) => f.data.slices as string[]);
      await d.put("/apps/github", { on: true });
      await waitFor(() => slices().includes("apps"));
      await d.put("/behavior/stripe", { mode: "slow" });
      await waitFor(() => slices().includes("behavior"));
      await d.put("/behavior/stripe", { mode: "normal" });
      await d.post("/seeds/busy-spring-week/load");
      await waitFor(() => slices().includes("seeds") && slices().includes("app:stripe"));
      await d.del("/activity");
      await waitFor(() => slices().includes("activity"));
      await d.put("/apps/stripe/webhook-target", { url: "http://localhost:9/x" });
      await waitFor(() => slices().includes("webhooks"));
      await d.post("/sandboxes", { name: "stream-new" });
      await waitFor(() => slices().includes("sandboxes"));
      await d.put("/apps/stripe/settings", { patch: { cardScope: "every" } });
      await waitFor(() => slices().includes("app:stripe"));
      await d.put("/apps/stripe/webhook-target", { url: "" });
      await d.put("/apps/github", { on: false });
      await d.del("/sandboxes/stream-new");
    } finally {
      await s.close();
    }
  });

  it("is per sandbox: another sandbox's requests are not sent", async () => {
    const other = (await d.post("/sandboxes", { name: "quiet" })).body;
    const s = await open(srv, "?sandbox=main");
    const q = await open(srv, `?sandbox=${other.id}`);
    try {
      await waitFor(() => s.of("hello")[0] && q.of("hello")[0]);
      await api(srv, "/stripe")("/v1/customers", { key: other.secretKey });
      await waitFor(() => q.of("activity")[0]);
      expect(s.of("activity").filter((f) => f.data.sandbox === other.id)).toEqual([]);
      const before = s.of("activity").length;
      await new Promise((r) => setTimeout(r, 50));
      expect(s.of("activity").length).toBe(before);
    } finally {
      await s.close();
      await q.close();
      await d.del(`/sandboxes/${other.id}`);
    }
  });

  it("stops listening when the client goes away", async () => {
    await waitFor(() => srv.core.hub.size === 0);
    const a = await open(srv, "?sandbox=main");
    const b = await open(srv, "?sandbox=main");
    await waitFor(() => srv.core.hub.size === 2);
    await a.close();
    await waitFor(() => srv.core.hub.size === 1);
    await b.close();
    await waitFor(() => srv.core.hub.size === 0);
  });

  it("follows a sandbox that is renamed", async () => {
    await d.post("/sandboxes", { name: "before-name" });
    const s = await open(srv, "?sandbox=before-name");
    try {
      await waitFor(() => s.of("hello")[0]);
      await d.patch("/sandboxes/before-name", { name: "after-name" });
      await waitFor(() => s.of("state").some((f) => f.data.slices.includes("sandboxes")));
      const key = srv.core.store.getSandbox("after-name")!.secretKey;
      await api(srv, "/stripe")("/v1/customers", { key });
      await waitFor(() => s.of("activity")[0]);
    } finally {
      await s.close();
      await d.del("/sandboxes/after-name");
    }
  });

  it("takes the same sign-in as the API, and the sandbox from ?sandbox=", async () => {
    const strict = await startTestServer({ requireSignIn: true });
    try {
      const anon = await fetch(`${strict.url}/_lookalyke/events`);
      expect(anon.status).toBe(401);
      expect(await anon.json()).toEqual({ error: "Sign in first.", firstRun: true });
      const owner = dash(strict, { origin: strict.url });
      await owner.post("/auth/first-run", { email: "o@example.com", password: "a long enough password" });
      // A browser's EventSource sends the cookie by itself.
      const cookie = `lk_session=${owner.jar.get("lk_session")}`;
      const ok = await open(strict, "", { authorization: "", cookie });
      await waitFor(() => ok.of("hello")[0]);
      expect(ok.of("hello")[0]!.data.sandbox).toBe("main");
      await ok.close();
      const missing = await fetch(`${strict.url}/_lookalyke/events?sandbox=nope`, { headers: { cookie } });
      expect(missing.status).toBe(404);
      await missing.arrayBuffer();
    } finally {
      await strict.stop();
    }
  });

  it("does not hold the port open when the server stops with a stream still connected", async () => {
    const own = await startTestServer();
    const s = await open(own, "");
    await waitFor(() => s.of("hello")[0]);
    await own.stop();
    await waitFor(() => s.isDone());
    await s.close();
  });
});
