import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { runCli } from "../src/cli/main.js";
import type { Io } from "../src/cli/io.js";
import { start, type RunningServer } from "../src/index.js";
import acme from "./fixtures/acme-app.js";
import { receiver, waitFor } from "./helpers.js";

/** The app docs/writing-an-app.md builds, run the way a community app is: through `extraApps`. */
let srv: RunningServer;
let hook: Awaited<ReturnType<typeof receiver>>;

beforeAll(async () => {
  srv = await start({ memory: true, port: 0, quiet: true, retryScale: 0.0005, extraApps: [acme], apps: ["acme"] });
  hook = await receiver();
});
afterAll(async () => {
  await srv.stop();
  await hook.close();
});

const call = (path: string, init: RequestInit = {}) => fetch(`${srv.url}/acme${path}`, { ...init, headers: { authorization: `Bearer ${srv.sandbox.secretKey}`, "content-type": "application/json", ...(init.headers as Record<string, string>) } });
const lookalyke = async (...argv: string[]) => {
  const out: string[] = [];
  const err: string[] = [];
  const io: Io = { out: (t) => out.push(t), err: (t) => err.push(t), env: {}, cwd: process.cwd(), columns: 120 };
  const code = await runCli([...argv, "--url", srv.url], io);
  return { code, out: out.join("\n"), err: err.join("\n") };
};

describe("the example app from the docs", () => {
  it("is turned on by `apps`, appears as a community app, and answers with the sandbox's key", async () => {
    expect(srv.core.store.isAppEnabled(srv.sandbox.id, "acme")).toBe(true);
    const apps = await lookalyke("apps", "--json");
    // category and summary are what the dashboard draws its card from
    expect(JSON.parse(apps.out).find((a: any) => a.id === "acme")).toMatchObject({ on: true, community: true, category: "Work tools", summary: "Support tickets, with a webhook when one closes." });

    const made = await call("/v1/tickets", { method: "POST", body: JSON.stringify({ subject: "Broken hinge" }) });
    expect(made.status).toBe(201);
    const ticket = (await made.json()) as any;
    expect(ticket).toMatchObject({ subject: "Broken hinge", status: "open" });
    expect(((await (await call("/v1/tickets")).json()) as any).data).toHaveLength(1);
    // The service's own error format, for a bad body and for a bad key.
    expect(((await (await call("/v1/tickets", { method: "POST", body: "{}" })).json()) as any).error.code).toBe("http_400");
    const refused = await fetch(`${srv.url}/acme/v1/tickets`, { headers: { authorization: "Bearer lk_secret_deadbeefdeadbeef" } });
    expect(refused.status).toBe(401);
    expect(((await refused.json()) as any).error.code).toBe("http_401");
  });

  it("says what happened in plain words, and shows up in Activity", async () => {
    const rows = srv.core.activity(srv.sandbox.id, { appId: "acme" });
    expect(rows.some((r) => r.sentence === "Opened ticket \u201cBroken hinge\u201d" && r.title === "Open a ticket")).toBe(true);
    expect(rows.some((r) => /Acme turned down a request/.test(r.sentence) || r.tag === "other")).toBe(true);
  });

  it("sends the webhook, signed, to the address set for the app", async () => {
    srv.core.store.setWebhookTarget(srv.sandbox.id, "acme", `${hook.url}/hooks/acme`);
    const made = await call("/v1/tickets", { method: "POST", body: JSON.stringify({ subject: "Leaky tap" }) });
    const ticket = (await made.json()) as any;
    const hit = await waitFor(() => hook.hits.find((h) => h.url === "/hooks/acme" && h.body.includes(ticket.id)));
    expect(JSON.parse(hit.body)).toEqual({ id: ticket.id, subject: "Leaky tap" });
    expect(hit.headers["acme-signature"]).toMatch(/^t=\d+,v1=[0-9a-f]{64}$/);
  });

  it("has a trigger the command line can run, with parameters", async () => {
    const list = await lookalyke("trigger", "acme");
    expect(list.out).toMatch(/^ticket\.closed\s+A ticket is closed/m);
    const closed = await lookalyke("trigger", "acme", "ticket.closed");
    expect(closed.code).toBe(0);
    expect(closed.out).toMatch(/Closed \u201cBroken hinge\u201d and sent ticket\.closed/);
    const none = await lookalyke("trigger", "acme", "ticket.closed", "--id", "tkt_nope");
    expect(none.code).toBe(1);
    expect(none.err).toContain("There is no ticket tkt_nope in this sandbox.");
  });

  it("takes part in starting data and in the Saved data tab", async () => {
    expect((await lookalyke("seed", "load", "busy-spring-week")).code).toBe(0);
    const tickets = (((await (await call("/v1/tickets")).json()) as any).data as any[]).map((t) => t.subject);
    expect(tickets).toEqual(["Roof leak at 14 Orchard Lane", "Gutter quote for Maple Ridge HOA"]);
    const saved = (await (await fetch(`${srv.url}/_lookalyke/api/apps/acme/data`)).json()) as any[];
    expect(saved[0]).toMatchObject({ id: "tickets", label: "Tickets" });
    expect(saved[0].records[0]).toMatchObject({ primary: "Roof leak at 14 Orchard Lane", secondary: "open", tone: "warn" });
  });

  it("gets the generic Connect lines: an address and the key", async () => {
    const env = await lookalyke("env", "acme");
    expect(env.out).toContain(`ACME_TICKETS_API_KEY=${srv.sandbox.secretKey}`);
    expect(env.out).toContain("LOOKALYKE_URL=");
  });
});
