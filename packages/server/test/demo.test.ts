import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { startDemo } from "../src/demo.js";
import type { RunningServer } from "../src/index.js";
import { dash } from "./dash.js";
import { startTestServer, waitFor } from "./helpers.js";

const NOW_ISO = "2026-03-10T15:30:00Z";
const NOW = Date.parse(NOW_ISO);

const ENV = ["LOOKALYKE_DEMO_NOW", "LOOKALYKE_DEMO_LIVE", "LOOKALYKE_DEMO_TICK_MS", "LOOKALYKE_DELAY_SCALE"];
const saved: Record<string, string | undefined> = {};
beforeEach(() => {
  for (const k of ENV) saved[k] = process.env[k];
  process.env.LOOKALYKE_DEMO_NOW = NOW_ISO;
});
afterEach(() => {
  for (const k of ENV) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
});

const events = async (srv: RunningServer) => (await dash(srv, { token: srv.adminToken }).get("/activity")).body as any[];

describe("demo mode: the day of Activity", () => {
  it("has the counts the mockups show", async () => {
    const srv = await startTestServer({ demo: true });
    try {
      const ev = await events(srv);
      const count = (f: (e: any) => boolean) => ev.filter(f).length;
      expect(ev).toHaveLength(96);
      expect(count((e) => e.attention)).toBe(3);
      expect(count((e) => e.tag === "webhook")).toBe(18);
      expect(count((e) => e.tag === "texts" || e.tag === "email")).toBe(20);
      expect(count((e) => e.tag === "ai")).toBe(22);
      expect(count((e) => e.kind === "webhook")).toBe(18);
    } finally {
      await srv.stop();
    }
  });

  it("Needs a look has the declined card, the failed webhook and the turned-away Cloudflare requests", async () => {
    const srv = await startTestServer({ demo: true });
    try {
      const need = (await events(srv)).filter((e) => e.attention);
      expect(need.map((e) => e.id).sort()).toHaveLength(3);
      const pay = need.find((e) => e.id === "evt_pay_1043")!;
      expect(pay).toMatchObject({
        appId: "stripe",
        kind: "request",
        sentence: "Card ending 0341 was declined for invoice #1043, Maple Ridge HOA, $1,240.00",
        title: "Pay invoice #1043",
        method: "POST",
        path: "/v1/invoices/in_1043/pay",
        status: { text: "402 card_declined", tone: "error" },
        httpStatus: 402,
        tag: "payments",
      });
      expect(pay.detail).toMatchObject({ tookMs: 38, from: "Your app \u00b7 127.0.0.1:8787", idempotencyKey: "pay-in_1043-3", whyFailed: { text: "The next card payment was set to Declined.", linkLabel: "Change in Break things", to: "/break" } });
      expect(pay.detail.sent).toBe("payment_method=pm_0341\noff_session=true");
      expect(JSON.parse(pay.detail.answered).error).toMatchObject({ code: "card_declined", decline_code: "generic_decline" });
      expect(pay.detail.webhooks.map((w: any) => [w.name, w.answered, w.retryInMin])).toEqual([
        ["invoice.payment_failed", 500, 1],
        ["payment_intent.payment_failed", 200, undefined],
      ]);

      const hook = need.find((e) => e.kind === "webhook")!;
      expect(hook).toMatchObject({
        appId: "stripe",
        sentence: "Your app answered a webhook with an error. Tries again in 1 min.",
        title: "invoice.payment_failed",
        method: "POST",
        path: "/api/webhooks/stripe",
        lineOverride: "Stripe webhook \u00b7 \u2192 localhost:8787/api/webhooks/stripe invoice.payment_failed",
        status: { text: "500 from your app", tone: "error" },
        httpStatus: 500,
        action: { kind: "resend", label: "Send again" },
        tag: "webhook",
      });
      expect(JSON.parse(hook.detail.sent)).toMatchObject({ id: "evt_1Pf0341", type: "invoice.payment_failed" });
      expect(hook.detail.answered).toContain("Internal Server Error");

      const cf = need.find((e) => e.appId === "cloudflare")!;
      expect(cf).toMatchObject({
        sentence: "Cloudflare is set to Down, so 2 requests were turned away",
        title: "Add DNS record",
        method: "POST",
        path: "/client/v4/zones/z_51a/dns_records",
        status: { text: "Refused", tone: "error" },
        httpStatus: null,
        action: { kind: "bringUp", label: "Bring back up" },
      });
      expect(cf.detail.whyFailed).toMatchObject({ text: "Cloudflare is set to Down.", to: "/break" });
    } finally {
      await srv.stop();
    }
  });

  it("keeps the rows of the mockups word for word", async () => {
    const srv = await startTestServer({ demo: true });
    try {
      const ev = await events(srv);
      const sentence = (id: string) => ev.find((e) => e.id === id)?.sentence;
      expect(sentence("evt_quo_text")).toBe("Texted (555) 010-4471: \u201cHi Dana, your crew is about 15 minutes away.\u201d");
      expect(sentence("evt_anth_1")).toBe("Assistant answered in 1.2 s and asked to run find_client");
      expect(sentence("evt_resend_1")).toBe("Emailed invoice #1043 to dana@example.com");
      expect(sentence("evt_draft_1043")).toBe("Made draft invoice #1043 for $1,240.00");
      expect(ev.find((e) => e.id === "evt_abc_prices")).toMatchObject({ sentence: "Looked up prices for 3 shingle bundles", status: { text: "200 \u00b7 3.1 s", tone: "warn" } });
      expect(ev.find((e) => e.id === "evt_fal_1")).toMatchObject({ tag: "other", path: "/fal-ai/sam-3" });
      expect(ev.find((e) => e.id === "evt_google_1")).toMatchObject({ part: "calendar", sentence: "Read 14 events from the office calendar" });
      expect(ev.find((e) => /in_0999/.test(e.sentence))).toMatchObject({ sentence: "Looked for invoice in_0999, which doesn't exist", status: { text: "404", tone: "error" } });
      // Newest first, nothing from the future, a day's worth of history.
      for (let i = 1; i < ev.length; i++) expect(ev[i - 1].at).toBeGreaterThanOrEqual(ev[i].at);
      expect(ev[0].at).toBeLessThanOrEqual(NOW);
      expect(NOW - ev.at(-1)!.at).toBeLessThan(10 * 3600_000);
      expect(NOW - ev.find((e) => e.id === "evt_quo_text").at).toBe(3000);
    } finally {
      await srv.stop();
    }
  });

  it("is the same every time for the same moment", async () => {
    const run = async () => {
      const srv = await startTestServer({ demo: true });
      try {
        // Only the port in "Stripe fake \u00b7 127.0.0.1:<port>" differs between two servers.
        return JSON.stringify(await events(srv), (k, v) => (k === "from" && /fake/.test(String(v)) ? "fake" : v));
      } finally {
        await srv.stop();
      }
    };
    const a = await run();
    await new Promise((r) => setTimeout(r, 30));
    expect(await run()).toBe(a);
  });

  it("uses the real clock when no moment is given", async () => {
    delete process.env.LOOKALYKE_DEMO_NOW;
    process.env.LOOKALYKE_DEMO_TICK_MS = "3600000";
    const srv = await startTestServer({ demo: true });
    try {
      const ev = await events(srv);
      expect(ev).toHaveLength(96);
      expect(Date.now() - ev.find((e) => e.id === "evt_quo_text").at).toBeLessThan(5000);
      expect((await dash(srv, { token: srv.adminToken }).get("/bootstrap")).body.counts.stripe).toBe(42);
    } finally {
      await srv.stop();
    }
  });

  it("is never on by default", async () => {
    const srv = await startTestServer();
    try {
      expect(await events(srv)).toEqual([]);
      expect((await dash(srv, { token: srv.adminToken }).get("/bootstrap")).body.activeSeed).toBe("empty");
    } finally {
      await srv.stop();
    }
  });
});

describe("demo mode: what is behind the log", () => {
  it("loads busy-spring-week into the first sandbox and shows what Break things shows in the mockups", async () => {
    const srv = await startTestServer({ demo: true });
    try {
      const d = dash(srv, { token: srv.adminToken });
      const b = (await d.get("/bootstrap")).body;
      expect(b.activeSandbox).toBe("main");
      expect(b.activeSeed).toBe("busy-spring-week");
      expect(b.behavior.cloudflare.mode).toBe("down");
      expect(b.behavior["abc-supply"]).toMatchObject({ mode: "slow", delaySec: 3 });
      expect(Object.entries(b.behavior).filter(([, v]: any) => v.mode !== "normal").map(([k]) => k).sort()).toEqual(["abc-supply", "cloudflare"]);
      expect(b.counts).toMatchObject({ stripe: 42, twilio: 6, quo: 3, resend: 11, openai: 8, anthropic: 14, google: 5, "google:gemini": 1, cloudflare: 4, "abc-supply": 3, fal: 1 });
      expect(b.connected).toEqual({ at: NOW - 3000, from: "127.0.0.1:8787" });

      const customers = (await d.get("/apps/stripe/data")).body.find((c: any) => c.id === "customers");
      expect(customers.records.length).toBeGreaterThanOrEqual(10);
      for (const app of ["twilio", "quo"]) {
        const dana = (await d.get(`/apps/${app}/phones`)).body.phones.find((p: any) => p.number === "(555) 010-4471");
        expect(dana, app).toMatchObject({ name: "Dana Whitfield" });
        expect(dana.messages.length).toBeGreaterThan(3);
        // The conversation is relative to the demo's moment, not to the day it is run.
        expect(Math.abs(dana.messages.at(-1).at - NOW)).toBeLessThan(60 * 60_000);
      }
      const inbox = (await d.get("/apps/resend/inbox")).body;
      expect(inbox.length).toBeGreaterThanOrEqual(3);
      expect(inbox.some((m: any) => m.to === "dana@example.com")).toBe(true);
    } finally {
      await srv.stop();
    }
  });

  it("keeps the failed webhook as it is shown (it is not retried behind the screenshot's back)", async () => {
    const srv = await startTestServer({ demo: true, retryScale: 0.0001 });
    try {
      await new Promise((r) => setTimeout(r, 700));
      const hook = (await events(srv)).find((e) => e.kind === "webhook" && e.attention)!;
      expect(hook.sentence).toBe("Your app answered a webhook with an error. Tries again in 1 min.");
      expect(srv.core.store.getDelivery(hook.id)!.attempts).toBe(1);
    } finally {
      await srv.stop();
    }
  });
});

describe("demo mode: the live script", () => {
  it("stays quiet when the moment is fixed, unless asked", async () => {
    process.env.LOOKALYKE_DEMO_TICK_MS = "40";
    const srv = await startTestServer({ demo: true });
    try {
      await new Promise((r) => setTimeout(r, 250));
      expect(await events(srv)).toHaveLength(96);
    } finally {
      await srv.stop();
    }
  });

  it("makes real requests, and Break things applies to them like it does to your app", async () => {
    delete process.env.LOOKALYKE_DEMO_NOW;
    process.env.LOOKALYKE_DEMO_TICK_MS = "25";
    process.env.LOOKALYKE_DELAY_SCALE = "0.01";
    const srv = await startTestServer({ demo: true });
    try {
      const d = dash(srv, { token: srv.adminToken });
      const fresh = () => events(srv).then((all) => all.filter((e) => !/^(evt_|req_demo_|whd_demo_)/.test(e.id)));
      // One of each, in the order the script goes through them.
      const got = await (async () => {
        // Returns as soon as every app has a request. CI's conformance run checks each answer as well, so it can be slow.
        const end = Date.now() + 30_000;
        for (;;) {
          const rows = await fresh();
          const apps = new Set(rows.map((r) => r.appId));
          if (["anthropic", "stripe", "resend", "openai", "google", "twilio", "abc-supply"].every((a) => apps.has(a))) return rows;
          if (Date.now() > end) throw new Error(`the script only reached ${[...apps].join(", ")}`);
          await new Promise((r) => setTimeout(r, 25));
        }
      })();
      for (const row of got.filter((r) => r.kind === "request" && !/cloudflare/.test(r.appId))) expect(row.status.tone, `${row.appId} ${row.sentence}`).not.toBe("error");
      expect(got.find((r) => r.appId === "abc-supply")!.status.tone).toBe("warn"); // Slow
      // Cloudflare is Down: the request was turned away and the existing row grew.
      const cf = (await events(srv)).find((e) => e.appId === "cloudflare" && e.attention)!;
      expect(cf.sentence).toMatch(/Cloudflare is set to Down, so (\d+) requests were turned away/);
      expect(Number(/so (\d+) requests/.exec(cf.sentence)![1])).toBeGreaterThan(2);
      // The new rows are real requests: they count, and they are in the stream's list too.
      expect((await d.get("/bootstrap")).body.counts.stripe).toBeGreaterThan(24);
    } finally {
      await srv.stop();
    }
  }, 40_000);

  it("stops when told to, and not before", async () => {
    process.env.LOOKALYKE_DEMO_TICK_MS = "20";
    process.env.LOOKALYKE_DELAY_SCALE = "0.01";
    delete process.env.LOOKALYKE_DEMO_NOW;
    const srv = await startTestServer();
    try {
      const n = () => srv.core.store.listRequests("main", { limit: 500 }).length;
      const stop = await startDemo({ core: srv.core, sandbox: srv.core.store.getSandbox("main")!, fetch: srv.fetch });
      const start = n();
      expect(start).toBe(79);
      await waitFor(() => n() >= start + 3);
      stop();
      await new Promise((r) => setTimeout(r, 100)); // anything already on its way finishes
      const settled = n();
      await new Promise((r) => setTimeout(r, 200));
      expect(n()).toBe(settled);
    } finally {
      await srv.stop();
    }
  });

  it("is cleared by the server's stop as well", async () => {
    process.env.LOOKALYKE_DEMO_TICK_MS = "20";
    delete process.env.LOOKALYKE_DEMO_NOW;
    const srv = await startTestServer({ demo: true });
    const db = srv.core.store.db;
    const n = () => (db.prepare("select count(*) c from requests").get() as { c: number }).c;
    await waitFor(() => n() > 79);
    // Stopping closes the database; a timer left running would throw into the test run.
    const errors: unknown[] = [];
    const on = (e: unknown) => errors.push(e);
    process.on("uncaughtException", on);
    await srv.stop();
    await new Promise((r) => setTimeout(r, 150));
    process.off("uncaughtException", on);
    expect(errors).toEqual([]);
  });
});
