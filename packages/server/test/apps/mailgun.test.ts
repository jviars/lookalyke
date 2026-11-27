import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Mailgun from "mailgun.js";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import mailgunApp from "../../src/apps/mailgun/index.js";
import { receiver, startTestServer, waitFor } from "../helpers.js";
import type { RunningServer } from "../../src/index.js";

let srv: RunningServer;
let mg: ReturnType<InstanceType<typeof Mailgun>["client"]>;
const base = () => `${srv.url}/mailgun`;
const key = () => srv.sandbox.secretKey;
const DOMAIN = "mg.maplecrew.example";
const rows = () => srv.core.activity(srv.sandbox.id, { appId: "mailgun" });
const sentences = () => rows().map((r) => r.sentence);
const signingKey = () => srv.core.store.webhookConfig(srv.sandbox.id, "mailgun").secret;
const basic = (user = "api", pass = key()) => `Basic ${Buffer.from(`${user}:${pass}`).toString("base64")}`;

const call = (p: string, init: RequestInit & { json?: unknown; form?: Record<string, string | string[]>; auth?: string } = {}) => {
  const headers = new Headers(init.headers);
  if (init.auth !== "none") headers.set("authorization", init.auth ?? basic());
  let body = init.body;
  if (init.json !== undefined) {
    headers.set("content-type", "application/json");
    body = JSON.stringify(init.json);
  } else if (init.form) {
    headers.set("content-type", "application/x-www-form-urlencoded");
    const p2 = new URLSearchParams();
    for (const [k, v] of Object.entries(init.form)) for (const x of Array.isArray(v) ? v : [v]) p2.append(k, x);
    body = p2;
  }
  return fetch(`${base()}${p}`, { ...init, headers, body });
};
const jcall = async (p: string, init: Parameters<typeof call>[1] = {}) => {
  const r = await call(p, init);
  const text = await r.text();
  let json: any = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    /* plain text */
  }
  return { status: r.status, text, json };
};

const inbox = () => srv.core.withLk(srv.sandbox.id, "mailgun", (lk) => mailgunApp.inbox!.list(lk));
const data = () => srv.core.withLk(srv.sandbox.id, "mailgun", (lk) => mailgunApp.data!.collections(lk));
const runTrigger = (id: string, params: Record<string, string | undefined> = {}) => srv.core.withLkAsync(srv.sandbox.id, "mailgun", async (lk) => mailgunApp.triggers!.find((t) => t.id === id)!.run(lk, params));
const hint = (id: string) => srv.core.withLk(srv.sandbox.id, "mailgun", (lk) => mailgunApp.triggers!.find((t) => t.id === id)!.hint(lk));
const events = async (domain: string, query: Record<string, string> = {}) => (await jcall(`/v3/${domain}/events?${new URLSearchParams(query)}`)).json;

/** Webhooks outlive a test (they live in the sandbox) and their receivers do not: drop them so nothing retries into a closed port. */
function clearHooks() {
  srv.core.withLk(srv.sandbox.id, "mailgun", (lk) => {
    lk.state.hooks = [];
  });
  srv.core.store.setWebhookTarget(srv.sandbox.id, "mailgun", null);
}

beforeAll(async () => {
  srv = await startTestServer({ apps: ["mailgun"] });
  mg = new Mailgun(FormData).client({ username: "api", key: key(), url: base() });
});
afterEach(() => clearHooks());
afterAll(async () => {
  await waitFor(() => srv.core.store.listDeliveries(srv.sandbox.id, { limit: 500 }).every((d) => d.state !== "pending"), 3000).catch(() => {});
  await srv.stop();
});

describe("Mailgun: keys and errors in Mailgun's own shape", () => {
  it("a wrong key, no key, or a user name other than api is 401, with the body Mailgun gives on that path", async () => {
    const wrongKey = basic("api", "lk_secret_deadbeefdeadbeef");
    const refused = async (p: string, auth: string, init: Parameters<typeof call>[1] = {}) => {
      const r = await call(p, { ...init, auth });
      expect(r.status, p).toBe(401);
      expect(r.headers.get("www-authenticate")).toBe('Basic realm="MG API"');
      return [r.headers.get("content-type"), await r.text()];
    };
    // Domains, webhooks, routes, account stats, validation and logs: { message: "Invalid private key" }.
    for (const p of ["/v3/domains", "/v4/domains", `/v3/domains/${DOMAIN}/webhooks`, "/v3/routes", "/v3/stats/total?event=accepted", "/v4/address/validate?address=a@b.co"]) expect(await refused(p, wrongKey), p).toEqual(["application/json", '{"message":"Invalid private key"}']);
    expect(await refused("/v1/analytics/logs", wrongKey, { method: "POST", json: {} })).toEqual(["application/json", '{"message":"Invalid private key"}']);
    // A domain's events, stats and suppression lists: { Error: "unauthorized" }.
    for (const p of [`/v3/${DOMAIN}/events`, `/v3/${DOMAIN}/bounces`, `/v3/${DOMAIN}/complaints`, `/v3/${DOMAIN}/unsubscribes`, `/v3/${DOMAIN}/stats/total?event=accepted`]) expect(await refused(p, wrongKey), p).toEqual(["application/json", '{"Error":"unauthorized"}']);
    // Sending, and reading a stored message: the plain word.
    for (const p of [`/v3/${DOMAIN}/messages`, `/v3/${DOMAIN}/messages.mime`]) expect(await refused(p, wrongKey, { method: "POST", form: { to: "a@b.co" } }), p).toEqual(["text/plain; charset=utf-8", "Forbidden"]);
    expect(await refused(`/v3/domains/${DOMAIN}/messages/abc`, wrongKey)).toEqual(["text/plain; charset=utf-8", "Forbidden"]);
    // No Authorization header at all: { Error: "unauthorized" }, except when sending.
    expect(await refused("/v3/domains", "none")).toEqual(["application/json", '{"Error":"unauthorized"}']);
    expect(await refused(`/v3/${DOMAIN}/bounces`, "none")).toEqual(["application/json", '{"Error":"unauthorized"}']);
    expect(await refused(`/v3/${DOMAIN}/messages`, "none", { method: "POST", form: { to: "a@b.co" } })).toEqual(["text/plain; charset=utf-8", "Forbidden"]);

    const user = await jcall(`/v3/domains`, { auth: basic("someone") });
    expect([user.status, user.json]).toEqual([401, { message: "Invalid private key" }]);
    expect(rows()[0]!.sentence).toBe("Mailgun turned away a request: its user name was not `api`");
    const bad = new Mailgun(FormData).client({ username: "api", key: "nope", url: base() });
    await expect(bad.domains.list()).rejects.toMatchObject({ status: 401, details: "Invalid private key" });
    await expect(bad.messages.create(DOMAIN, { from: "a@b.co", to: ["a@b.co"], subject: "x", text: "x" })).rejects.toMatchObject({ status: 401, details: "Forbidden" });
  });

  it("a path the fake does not have is a 404 in Mailgun's plain text, and Activity marks it", async () => {
    const r = await call("/v3/lists/pages");
    expect(r.status).toBe(404);
    expect(r.headers.get("content-type")).toBe("text/plain; charset=utf-8");
    expect(await r.text()).toBe("404 page not found\n");
    expect(rows()[0]).toMatchObject({ attention: true, sentence: "Your app asked Mailgun for something this fake does not have (GET /v3/lists/pages)" });
    // The Metrics API is not built.
    expect((await call("/v1/analytics/metrics", { method: "POST", json: {} })).status).toBe(404);
  });

  it("Break things: Errors answers the chosen status in Mailgun's shape; Down drops the connection", async () => {
    srv.core.setBehavior(srv.sandbox.id, "mailgun", { mode: "errors", errorStatus: 500 });
    try {
      const r = await jcall("/v3/domains");
      expect(r.status).toBe(500);
      expect(r.json).toEqual({ message: expect.stringContaining("Break things") });
      srv.core.setBehavior(srv.sandbox.id, "mailgun", { mode: "errors", errorStatus: 401 });
      const forbidden = await jcall("/v3/domains");
      expect([forbidden.status, forbidden.json]).toEqual([401, { message: "Invalid private key" }]);
      await expect(mg.domains.list()).rejects.toMatchObject({ status: 401 });
      srv.core.setBehavior(srv.sandbox.id, "mailgun", { mode: "down" });
      await expect(call("/v3/domains")).rejects.toThrow();
    } finally {
      srv.core.setBehavior(srv.sandbox.id, "mailgun", { mode: "normal" });
    }
    expect((await call("/v3/domains")).status).toBe(200);
  });
});

describe("Mailgun: sending through the official SDK", () => {
  it("sends a message (multipart) and answers Queued with a message id", async () => {
    const res = await mg.messages.create(DOMAIN, { from: "Maple Crew <hello@mg.maplecrew.example>", to: ["dana@example.com"], subject: "Your invoice is ready", text: "Hi Dana, invoice #1043 is ready.", html: "<p>Hi Dana, invoice <b>#1043</b> is ready.</p>" });
    expect(res).toMatchObject({ status: 200, message: "Queued. Thank you." });
    expect(res.id).toMatch(new RegExp(`^<\\d{14}\\.\\d+\\.[0-9A-F]{16}@${DOMAIN.replace(/\./g, "\\.")}>$`));
    expect(sentences()).toContain(`Sent "Your invoice is ready" to dana@example.com (and made the sending domain ${DOMAIN}, which this fake does on first use)`);
    const row = rows().find((r) => r.sentence.startsWith('Sent "Your invoice is ready"'))!;
    expect(row.title).toBe("Send email");
    expect(row.tag).toBe("email");
    // the domain is there now, and a second send does not make it again
    await mg.messages.create(DOMAIN, { from: "hello@mg.maplecrew.example", to: "ortega@example.com", subject: "Second", text: "x" });
    expect(sentences()).toContain('Sent "Second" to ortega@example.com');
    expect((await mg.domains.list()).map((d) => d.name)).toEqual([DOMAIN]);
  });

  it("sends urlencoded too, with several recipients, cc, bcc, tags, headers and variables", async () => {
    const r = await jcall("/v3/example.org/messages", {
      method: "POST",
      form: { from: "a@example.org", to: ["b1@example.com", "b2@example.com"], cc: "c@example.com", bcc: "d@example.com", subject: "Urlencoded", text: "hello", "o:tag": ["welcome", "spring"], "h:X-Entity-Ref": "123", "v:order_id": "1043" },
    });
    expect(r.status).toBe(200);
    expect(r.json).toEqual({ id: expect.stringMatching(/^<.+@example\.org>$/), message: "Queued. Thank you." });
    const ev = (await events("example.org", { event: "accepted" })).items;
    expect(ev.map((e: any) => e.recipient).sort()).toEqual(["b1@example.com", "b2@example.com", "c@example.com", "d@example.com"]);
    expect(ev[0]).toMatchObject({ tags: ["welcome", "spring"], "user-variables": { order_id: "1043" } });
    const comma = await jcall("/v3/example.org/messages", { method: "POST", form: { from: "a@example.org", to: "x1@example.com, Y Two <y2@example.com>", subject: "Commas", text: "x" } });
    expect(comma.status).toBe(200);
    expect(inbox().find((m) => m.subject === "Commas")!.to).toBe("x1@example.com, Y Two <y2@example.com>");
  });

  it("keeps attachment names, and sends batches with recipient-variables as one message each", async () => {
    await mg.messages.create(DOMAIN, { from: "a@b.co", to: ["file@example.com"], subject: "With a file", text: "see attached", attachment: [{ filename: "invoice-1043.pdf", data: Buffer.from("%PDF-1.4 invoice") }] });
    const accepted = (await events(DOMAIN, { event: "accepted", recipient: "file@example.com" })).items[0];
    expect(accepted.message.attachments).toEqual([{ filename: "invoice-1043.pdf", "content-type": "application/pdf", size: 16 }]);
    const batch = await mg.messages.create(DOMAIN, { from: "a@b.co", to: ["p1@example.com", "p2@example.com"], subject: "Hello %recipient.name%", text: "Dear %recipient.name%, balance %recipient.balance%", "recipient-variables": JSON.stringify({ "p1@example.com": { name: "Dana", balance: "$12" }, "p2@example.com": { name: "Ortega", balance: "$40" } }) });
    expect(batch.message).toBe("Queued. Thank you.");
    const mine = inbox().filter((m) => m.subject.startsWith("Hello "));
    expect(mine.map((m) => [m.to, m.subject, m.text]).sort()).toEqual([
      ["p1@example.com", "Hello Dana", "Dear Dana, balance $12"],
      ["p2@example.com", "Hello Ortega", "Dear Ortega, balance $40"],
    ]);
  });

  it("refuses a bad send in Mailgun's words", async () => {
    const send = (form: Record<string, string>) => jcall(`/v3/${DOMAIN}/messages`, { method: "POST", form });
    expect((await send({ to: "a@b.co", subject: "x", text: "x" })).json).toEqual({ message: "'from' parameter is missing" });
    expect((await send({ from: "a@b.co", subject: "x", text: "x" })).json).toEqual({ message: "'to' parameter is missing" });
    expect((await send({ from: "a@b.co", to: "a@b.co", subject: "x" })).json).toEqual({ message: "Need at least one of 'text', 'html', 'amp-html' or 'template' parameters specified" });
    expect((await send({ from: "nonsense", to: "a@b.co", subject: "x", text: "x" })).json).toEqual({ message: "'from' parameter is not a valid address. please check documentation" });
    expect((await send({ from: "a@b.co", to: "nope", subject: "x", text: "x" })).json).toEqual({ message: "'to' parameter is not a valid address. please check documentation" });
    expect((await send({ from: "a@b.co", to: "a@b.co", subject: "x", text: "x" })).status).toBe(200);
    await expect(mg.messages.create(DOMAIN, { from: "a@b.co", subject: "x", text: "x" } as any)).rejects.toMatchObject({ status: 400, details: "'to' parameter is missing" });
    expect(sentences()[0]).toBe("Mailgun turned down a send: 'to' parameter is missing");
    expect((await jcall("/v3/not_a_domain/messages", { method: "POST", form: { from: "a@b.co", to: "a@b.co", text: "x" } })).json).toEqual({ message: "Domain not found" });
  });

  it("a message goes to at most 1,000 recipients, to, cc and bcc together", async () => {
    const people = (n: number, at: string) => Array.from({ length: n }, (_, i) => `r${i}@${at}`);
    const send = (to: string[], cc: string[] = []) => jcall("/v3/batch.example.com/messages", { method: "POST", form: { from: "a@batch.example.com", to, cc, subject: "Batch", text: "x", "o:testmode": "yes" } });
    expect((await send(people(1000, "a.example.com"))).status).toBe(200);
    const over = await send(people(1000, "a.example.com"), ["one-more@example.com"]);
    expect(over.status).toBe(400);
    expect(over.json.message).toMatch(/^Too many recipients: a message can go to at most 1,000/);
    expect(sentences()[0]).toMatch(/^Mailgun turned down a send: Too many recipients/);
  });

  it("test mode accepts the message and delivers nothing", async () => {
    const r = await jcall(`/v3/${DOMAIN}/messages`, { method: "POST", form: { from: "a@b.co", to: "ghost@example.com", subject: "Test mode", text: "x", "o:testmode": "yes" } });
    expect(r.status).toBe(200);
    const evs = (await events(DOMAIN, { recipient: "ghost@example.com" })).items;
    expect(evs.map((e: any) => e.event)).toEqual(["accepted"]);
    expect(evs[0].flags["is-test-mode"]).toBe(true);
    expect(sentences()).toContain('Accepted "Test mode" to ghost@example.com in test mode: Mailgun does not deliver those');
  });

  it("reads a raw MIME message (messages.mime) into subject, recipients and both bodies", async () => {
    const mime = ["From: Dana <dana@mg.maplecrew.example>", "To: Kenji <kenji@example.com>", "Subject: =?UTF-8?B?Q2Fmw6kgbWVudQ==?=", "MIME-Version: 1.0", 'Content-Type: multipart/alternative; boundary="b1"', "", "--b1", "Content-Type: text/plain; charset=utf-8", "", "Plain menu", "--b1", "Content-Type: text/html; charset=utf-8", "Content-Transfer-Encoding: quoted-printable", "", "<p>HTML menu =E2=80=94 yes</p>", "--b1--", ""].join("\r\n");
    const form = new FormData();
    form.append("to", "kenji@example.com");
    form.append("message", new Blob([mime], { type: "message/rfc822" }), "message.mime");
    const r = await fetch(`${base()}/v3/${DOMAIN}/messages.mime`, { method: "POST", headers: { authorization: basic() }, body: form });
    expect(r.status).toBe(200);
    expect(((await r.json()) as any).message).toBe("Queued. Thank you.");
    const mail = inbox().find((m) => m.to === "kenji@example.com")!;
    expect(mail).toMatchObject({ subject: "Caf\u00e9 menu", from: "Dana <dana@mg.maplecrew.example>", text: "Plain menu", html: "<p>HTML menu \u2014 yes</p>" });
    expect(sentences()).toContain('Sent "Caf\u00e9 menu" to kenji@example.com');
    expect(rows().find((r) => r.sentence === 'Sent "Caf\u00e9 menu" to kenji@example.com')!.title).toBe("Send MIME email");
    const bad = new FormData();
    bad.append("to", "kenji@example.com");
    expect((await fetch(`${base()}/v3/${DOMAIN}/messages.mime`, { method: "POST", headers: { authorization: basic() }, body: bad })).status).toBe(400);
  });
});

describe("Mailgun: the events log", () => {
  it("every recipient has accepted then delivered, in Mailgun's event shape", async () => {
    await mg.messages.create(DOMAIN, { from: "Maple Crew <hello@mg.maplecrew.example>", to: ["events@example.com"], subject: "Event shapes", text: "x", "o:tag": ["shapes"] });
    const { items, paging } = await events(DOMAIN, { recipient: "events@example.com", ascending: "yes" });
    expect(items.map((e: any) => e.event)).toEqual(["accepted", "delivered"]);
    const delivered = items[1];
    expect(delivered).toMatchObject({
      id: expect.stringMatching(/^[0-9A-Za-z]{22}$/),
      "log-level": "info",
      event: "delivered",
      recipient: "events@example.com",
      "recipient-domain": "example.com",
      tags: ["shapes"],
      flags: { "is-authenticated": true, "is-test-mode": false },
      envelope: { sender: "hello@mg.maplecrew.example", targets: "events@example.com" },
      message: { headers: { to: "events@example.com", from: "Maple Crew <hello@mg.maplecrew.example>", subject: "Event shapes", "message-id": expect.stringMatching(/^\d{14}\.\d+\.[0-9A-F]{16}@mg\.maplecrew\.example$/) } },
      "delivery-status": { code: 250, "attempt-no": 1, message: "OK", tls: true },
      storage: { key: expect.any(String), url: expect.stringContaining(`/v3/domains/${DOMAIN}/messages/`) },
    });
    expect(typeof delivered.timestamp).toBe("number");
    expect(items[0].timestamp).toBeLessThan(delivered.timestamp);
    expect(Object.keys(delivered).some((k) => k.startsWith("_"))).toBe(false);
    expect(paging).toMatchObject({ first: expect.stringContaining(`/v3/${DOMAIN}/events/`), next: expect.any(String), previous: expect.any(String), last: expect.any(String) });
    const stored = await jcall(new URL(delivered.storage.url).pathname.replace("/mailgun", ""));
    expect(stored.json).toMatchObject({ subject: "Event shapes", "body-plain": "x", sender: "hello@mg.maplecrew.example" });
    expect((await jcall(`/v3/domains/${DOMAIN}/messages/nope`)).status).toBe(404);
  });

  it("filters by event and recipient, orders newest first, and pages with the links Mailgun gives", async () => {
    for (const n of [1, 2, 3]) await mg.messages.create("pages.example.com", { from: "a@pages.example.com", to: [`page${n}@example.com`], subject: `Page ${n}`, text: "x" });
    const all = (await events("pages.example.com")).items;
    expect(all).toHaveLength(6);
    expect(all.map((e: any) => e.timestamp)).toEqual([...all.map((e: any) => e.timestamp)].sort((a: number, b: number) => b - a));
    expect((await events("pages.example.com", { event: "delivered" })).items).toHaveLength(3);
    expect((await events("pages.example.com", { event: "accepted OR delivered", recipient: "page2@example.com" })).items).toHaveLength(2);
    expect((await events("pages.example.com", { event: "failed" })).items).toEqual([]);
    const page1 = await events("pages.example.com", { limit: "4" });
    expect(page1.items).toHaveLength(4);
    const next = await jcall(new URL(page1.paging.next).pathname.replace("/mailgun", ""));
    expect(next.json.items).toHaveLength(2);
    expect(next.json.items[0].id).not.toBe(page1.items[3].id);
    expect((await jcall(new URL(next.json.paging.next).pathname.replace("/mailgun", ""))).json.items).toEqual([]);
    // the SDK follows the same links
    const viaSdk = await mg.events.get("pages.example.com", { limit: 4 });
    expect(viaSdk.items).toHaveLength(4);
    const sdkNext = await mg.events.get("pages.example.com", { page: viaSdk.pages.next.page });
    expect(sdkNext.items).toHaveLength(2);
    // another domain's events are not here
    expect((await events(DOMAIN, { recipient: "page1@example.com" })).items).toEqual([]);
    expect((await jcall("/v3/unknown.example.com/events")).json).toEqual({ message: "Domain not found" });
    expect(sentences()).toContain("Read 4 events of pages.example.com");
  });
});

describe("Mailgun: the Logs API, which replaces the deprecated events log", () => {
  const logs = (json: Record<string, unknown>) => jcall("/v1/analytics/logs", { method: "POST", json });

  it("mg.logs.list reads every domain's events in the Logs shape, with events, filters, sorting and page tokens", async () => {
    const before = new Date(Date.now() - 60_000);
    for (const n of [1, 2, 3]) await mg.messages.create("logs.example.com", { from: "Maple Crew <hello@logs.example.com>", to: [`log${n}@example.com`], subject: `Log ${n}`, text: "x", "o:tag": ["logs"], "v:order": String(n) });
    await mg.messages.create("logs.example.com", { from: "hello@logs.example.com", to: ["bounced@example.org"], subject: "Log bounce", text: "x" });
    const onDomain = { AND: [{ attribute: "domain", comparator: "=", values: [{ label: "logs.example.com", value: "logs.example.com" }] }] };

    const all = await mg.logs.list({ start: before, filter: onDomain, include_totals: true });
    expect(all.status).toBe(200);
    expect(all.start).toBeInstanceOf(Date);
    expect(all.end.getTime()).toBeGreaterThan(all.start.getTime());
    expect(all.items).toHaveLength(8); // four accepted, three delivered, one failed
    expect(all.pagination.total).toBe(8);
    expect(all.aggregates).toEqual({});
    // newest first unless asked otherwise
    const times = all.items.map((i) => (i["@timestamp"] as unknown as Date).getTime());
    expect(times).toEqual([...times].sort((a, b) => b - a));

    const delivered: any = (await mg.logs.list({ start: before, events: ["delivered"], filter: { AND: [...onDomain.AND, { attribute: "recipient", comparator: "=", values: [{ label: "x", value: "log2@example.com" }] }] } })).items;
    expect(delivered).toHaveLength(1);
    expect(delivered[0]).toMatchObject({
      id: expect.stringMatching(/^[0-9A-Za-z]{22}$/),
      event: "delivered",
      account: { id: expect.stringMatching(/^[0-9a-f]{24}$/) },
      domain: { name: "logs.example.com" },
      recipient: "log2@example.com",
      "recipient-domain": "example.com",
      "log-level": "info",
      tags: ["logs"],
      "user-variables": '{"order":"2"}',
      envelope: { sender: "hello@logs.example.com", transport: "smtp", targets: "log2@example.com" },
      message: { headers: { to: "log2@example.com", from: "Maple Crew <hello@logs.example.com>", subject: "Log 2" } },
      "delivery-status": { code: 250, message: "OK", "attempt-no": 1, "mx-host": "mx.example.com", tls: true },
      flags: { "is-authenticated": true, "is-system-test": false, "is-routed": false, "is-test-mode": false, "is-delayed-bounce": false, "is-callback": false, "is-webhook": false },
      storage: { key: expect.any(String), url: [expect.stringContaining("/v3/domains/logs.example.com/messages/")] },
    });
    expect(delivered[0]["@timestamp"]).toBeInstanceOf(Date);
    expect(delivered[0].timestamp).toBeUndefined();
    expect(Object.keys(delivered[0]).some((k) => k.startsWith("_"))).toBe(false);

    const failed: any = (await mg.logs.list({ start: before, events: ["failed"], filter: onDomain })).items;
    expect(failed).toMatchObject([{ event: "failed", severity: "permanent", reason: "bounce", recipient: "bounced@example.org", "delivery-status": { code: 550 } }]);

    // filters: != and contains, tags, and several values in one condition
    const count = async (and: Array<{ attribute: string; comparator: string; values: string[] }>) =>
      (await mg.logs.list({ start: before, filter: { AND: [...onDomain.AND, ...and.map((p) => ({ ...p, values: p.values.map((v) => ({ label: v, value: v })) }))] } })).items.length;
    expect(await count([{ attribute: "event", comparator: "!=", values: ["accepted"] }])).toBe(4);
    expect(await count([{ attribute: "recipient_domain", comparator: "=", values: ["example.org"] }])).toBe(2);
    expect(await count([{ attribute: "subject", comparator: "contains", values: ["bounce"] }])).toBe(2);
    expect(await count([{ attribute: "subject", comparator: "not contains", values: ["bounce"] }])).toBe(6);
    expect(await count([{ attribute: "tag", comparator: "=", values: ["logs"] }])).toBe(6);
    expect(await count([{ attribute: "recipient", comparator: "=", values: ["log1@example.com", "log3@example.com"] }])).toBe(4);
    expect(await count([{ attribute: "severity", comparator: "=", values: ["permanent"] }])).toBe(1);
    // another domain's events are in the account's log too, and not behind this domain's filter
    expect((await mg.logs.list({ start: before })).items.length).toBeGreaterThan(8);

    // pages: oldest first, three at a time, following the tokens
    const page1 = await mg.logs.list({ start: before, filter: onDomain, pagination: { sort: "timestamp:asc", limit: 3 } });
    expect(page1.items).toHaveLength(3);
    expect(page1.items[0]!.event).toBe("accepted");
    expect(page1.pagination.previous).toBeUndefined();
    const page2 = await mg.logs.list({ start: before, filter: onDomain, pagination: { sort: "timestamp:asc", limit: 3, token: page1.pagination.next } });
    const page3 = await mg.logs.list({ start: before, filter: onDomain, pagination: { sort: "timestamp:asc", limit: 3, token: page2.pagination.next } });
    expect(page3.items).toHaveLength(2);
    expect(page3.pagination.next).toBeUndefined();
    expect(new Set([...page1.items, ...page2.items, ...page3.items].map((i) => i.id)).size).toBe(8);
    const last = await mg.logs.list({ start: before, filter: onDomain, pagination: { sort: "timestamp:asc", limit: 3, token: page1.pagination.last } });
    expect(last.items.map((i) => i.id)).toEqual(page3.items.map((i) => i.id));
    const back = await mg.logs.list({ start: before, filter: onDomain, pagination: { sort: "timestamp:asc", limit: 3, token: page2.pagination.previous } });
    expect(back.items.map((i) => i.id)).toEqual(page1.items.map((i) => i.id));
    expect(sentences()).toContain("Read 3 of 8 log entries");
  });

  it("takes start, end and duration as Mailgun does, and says what is wrong with a query", async () => {
    await mg.messages.create("window.example.com", { from: "a@window.example.com", to: ["w@example.com"], subject: "Window", text: "x" });
    const mine = { AND: [{ attribute: "domain", comparator: "=", values: [{ label: "d", value: "window.example.com" }] }] };
    // the last day by default; dates come back in the Logs API's RFC 2822 form
    const day = await logs({ filter: mine });
    expect(day.status).toBe(200);
    expect(day.json.items).toHaveLength(2);
    expect(day.json.start).toMatch(/^[A-Z][a-z]{2}, \d{2} [A-Z][a-z]{2} \d{4} \d{2}:\d{2}:\d{2} -0000$/);
    expect(Date.parse(day.json.end) - Date.parse(day.json.start)).toBe(86_400_000);
    expect(day.json.items[0]["@timestamp"]).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
    expect(day.json.pagination).toEqual({ first: expect.any(String), last: expect.any(String) });
    // a window that ended before the message was sent has nothing; duration counts back from end and wins over start
    expect((await logs({ filter: mine, start: "Mon, 08 Jul 2024 00:00:00 -0000", end: "Fri, 12 Jul 2024 00:00:00 -0000" })).json.items).toEqual([]);
    const twoHours = await logs({ filter: mine, start: "Mon, 08 Jul 2024 00:00:00 -0000", duration: "2h" });
    expect(twoHours.json.items).toHaveLength(2);
    expect(Date.parse(twoHours.json.end) - Date.parse(twoHours.json.start)).toBe(7_200_000);
    // a limit over 100 is 100
    expect((await logs({ filter: mine, pagination: { limit: 500 } })).status).toBe(200);

    const refused = async (json: Record<string, unknown>) => {
      const r = await logs(json);
      expect(r.status, JSON.stringify(json)).toBe(400);
      return r.json.message as string;
    };
    expect(await refused({ start: "yesterday-ish" })).toMatch(/^start:/);
    expect(await refused({ duration: "soon" })).toMatch(/^duration:/);
    expect(await refused({ events: ["bounced"] })).toMatch(/^events: bounced is not an event/);
    expect(await refused({ filter: { OR: [] } })).toMatch(/^filter:/);
    expect(await refused({ filter: { AND: [{ attribute: "mood", comparator: "=", values: [{ label: "x", value: "x" }] }] } })).toBe("filter: mood is not an attribute");
    expect(await refused({ filter: { AND: [{ attribute: "domain", comparator: "~", values: [{ label: "x", value: "x" }] }] } })).toMatch(/is not a comparator/);
    expect(await refused({ pagination: { sort: "size:asc" } })).toMatch(/^pagination\.sort:/);
    expect(await refused({ pagination: { token: "nope" } })).toMatch(/^pagination\.token:/);
    // a real Mailgun attribute this fake keeps nothing about: refused, and Activity marks it
    expect(await refused({ filter: { AND: [{ attribute: "country", comparator: "=", values: [{ label: "US", value: "US" }] }] } })).toMatch(/^filter: this fake can't filter logs by country/);
    expect(rows()[0]).toMatchObject({ attention: true, sentence: expect.stringContaining("Mailgun turned down a logs query: filter: this fake can't filter logs by country") });
  });
});

describe("Mailgun: domains", () => {
  it("lists, adds, reads, verifies and deletes a domain through the SDK, with DNS records", async () => {
    const made = await mg.domains.create({ name: "news.maplecrew.example" });
    expect(made).toMatchObject({ name: "news.maplecrew.example", state: "unverified", type: "custom" });
    expect(made.sending_dns_records!.map((r: any) => [r.record_type, r.valid])).toEqual([["TXT", "unknown"], ["TXT", "unknown"], ["CNAME", "unknown"]]);
    expect(made.receiving_dns_records!.map((r: any) => r.value)).toEqual(["mxa.mailgun.org", "mxb.mailgun.org"]);
    expect(made.sending_dns_records![1]!.name).toBe("smtp._domainkey.news.maplecrew.example");
    await expect(mg.domains.create({ name: "news.maplecrew.example" })).rejects.toMatchObject({ status: 400 });
    await expect(mg.domains.create({ name: "not a domain" })).rejects.toMatchObject({ status: 400 });

    const verified = await mg.domains.verify("news.maplecrew.example");
    expect(verified.state).toBe("active");
    expect(verified.sending_dns_records!.every((r: any) => r.valid === "valid")).toBe(true);
    const got = await mg.domains.get("news.maplecrew.example");
    expect(got).toMatchObject({ name: "news.maplecrew.example", state: "active", created_at: expect.any(Date), is_disabled: false, require_tls: false, wildcard: false, web_prefix: "email" });
    // The v4 domain object always carries these two; a new domain keeps messages three days and doesn't encrypt incoming mail.
    expect((await jcall("/v4/domains/news.maplecrew.example")).json.domain).toMatchObject({ encrypt_incoming_message: false, message_ttl: 259200 });
    expect((await jcall("/v4/domains")).json.items.every((d: any) => typeof d.message_ttl === "number" && typeof d.encrypt_incoming_message === "boolean")).toBe(true);
    expect((await jcall("/v4/domains/news.maplecrew.example", { method: "PUT", form: { message_ttl: "86400" } })).json.domain.message_ttl).toBe(86400);
    expect((await mg.domains.list()).map((d) => d.name)).toContain("news.maplecrew.example");
    expect(sentences()).toContain("Verified the domain news.maplecrew.example on Mailgun (the fake checks DNS for you: it is verified at once)");

    // v3 shapes, as raw calls
    const v3 = await jcall("/v3/domains");
    expect(v3.json).toMatchObject({ total_count: expect.any(Number), items: expect.any(Array) });
    expect((await jcall("/v3/domains/news.maplecrew.example")).json).toMatchObject({ domain: { name: "news.maplecrew.example" }, receiving_dns_records: expect.any(Array), sending_dns_records: expect.any(Array) });
    expect(await mg.domains.destroy("news.maplecrew.example")).toMatchObject({ message: "Domain will be deleted in the background" });
    await expect(mg.domains.get("news.maplecrew.example")).rejects.toMatchObject({ status: 404, details: "Domain not found" });
    expect((await jcall("/v3/domains/news.maplecrew.example")).json).toEqual({ message: "Domain not found" });
  });
});

describe("Mailgun: bounces, complaints and unsubscribes", () => {
  it("manages the bounce list through the SDK, and a bounced address is not delivered to", async () => {
    const created = await mg.suppressions.create(DOMAIN, "bounces", [{ address: "gone@example.com", code: 550, error: "Mailbox full" }]);
    expect(created.message).toMatch(/added/i);
    const list = await mg.suppressions.list(DOMAIN, "bounces");
    expect(list.items.map((b: any) => b.address)).toEqual(["gone@example.com"]);
    const one: any = await mg.suppressions.get(DOMAIN, "bounces", "gone@example.com");
    expect(one).toMatchObject({ address: "gone@example.com", error: "Mailbox full" });
    expect(String(one.code)).toBe("550");
    expect((await jcall(`/v3/${DOMAIN}/bounces/gone@example.com`)).json).toEqual({ address: "gone@example.com", code: "550", error: "Mailbox full", created_at: expect.stringMatching(/GMT$/) });
    expect((await jcall(`/v3/${DOMAIN}/bounces/never@example.com`)).json).toEqual({ message: "Address not found in bounces table" });

    await mg.messages.create(DOMAIN, { from: "a@b.co", to: ["gone@example.com"], subject: "Will not arrive", text: "x" });
    const failed = (await events(DOMAIN, { recipient: "gone@example.com", event: "failed" })).items[0];
    expect(failed).toMatchObject({ event: "failed", severity: "permanent", reason: "suppress-bounce", "delivery-status": { code: 605, message: "Not delivering to previously bounced address" } });
    expect(inbox().find((m) => m.subject === "Will not arrive")!.status).toBe("bounced");
    const row = rows().find((r) => r.sentence.startsWith('Sent "Will not arrive"'))!;
    expect(row.attention).toBe(true);
    expect(row.detail.whyFailed?.text).toContain("gone@example.com");

    await mg.suppressions.destroy(DOMAIN, "bounces", "gone@example.com");
    await mg.messages.create(DOMAIN, { from: "a@b.co", to: ["gone@example.com"], subject: "Arrives now", text: "x" });
    expect((await events(DOMAIN, { recipient: "gone@example.com", event: "delivered" })).items).toHaveLength(1);
    await expect(mg.suppressions.get(DOMAIN, "bounces", "gone@example.com")).rejects.toMatchObject({ status: 404 });
  });

  it("complaints and unsubscribes keep their own shapes; an unsubscribe can be limited to a tag", async () => {
    await mg.suppressions.create(DOMAIN, "complaints", [{ address: "angry@example.com" }]);
    expect((await jcall(`/v3/${DOMAIN}/complaints`)).json.items).toEqual([{ address: "angry@example.com", created_at: expect.stringMatching(/GMT$/) }]);
    await mg.suppressions.create(DOMAIN, "unsubscribes", [{ address: "tagged@example.com", tags: ["newsletter"] }]);
    expect((await jcall(`/v3/${DOMAIN}/unsubscribes/tagged@example.com`)).json).toEqual({ address: "tagged@example.com", tags: ["newsletter"], created_at: expect.stringMatching(/GMT$/) });
    await mg.messages.create(DOMAIN, { from: "a@b.co", to: ["angry@example.com"], subject: "To a complainer", text: "x" });
    expect((await events(DOMAIN, { recipient: "angry@example.com", event: "failed" })).items[0]).toMatchObject({ reason: "suppress-complaint" });
    // a message with another tag still reaches the tagged unsubscribe; the newsletter one does not
    await mg.messages.create(DOMAIN, { from: "a@b.co", to: ["tagged@example.com"], subject: "Receipt", text: "x", "o:tag": ["receipt"] });
    await mg.messages.create(DOMAIN, { from: "a@b.co", to: ["tagged@example.com"], subject: "Newsletter", text: "x", "o:tag": ["newsletter"] });
    const forTagged = (await events(DOMAIN, { recipient: "tagged@example.com" })).items;
    expect(forTagged.filter((e: any) => e.event === "delivered")).toHaveLength(1);
    expect(forTagged.find((e: any) => e.event === "failed")).toMatchObject({ reason: "suppress-unsubscribe" });
    expect((await jcall(`/v3/${DOMAIN}/complaints`, { method: "DELETE" })).json).toMatchObject({ message: expect.any(String) });
    expect((await jcall(`/v3/${DOMAIN}/complaints`)).json.items).toEqual([]);
    expect((await jcall("/v3/nodomain.example.com/bounces")).status).toBe(404);
  });

  it("a recipient named bounced bounces, and the address lands on the bounce list by itself", async () => {
    await mg.messages.create(DOMAIN, { from: "a@b.co", to: ["bounced@example.com"], subject: "Bounce me", text: "x" });
    const failed = (await events(DOMAIN, { recipient: "bounced@example.com", event: "failed" })).items[0];
    expect(failed).toMatchObject({ severity: "permanent", reason: "bounce", "delivery-status": { code: 550, message: expect.stringContaining("5.1.1") } });
    expect((await mg.suppressions.list(DOMAIN, "bounces")).items.map((b: any) => b.address)).toContain("bounced@example.com");
    const row = rows().find((r) => r.sentence.startsWith('Sent "Bounce me"'))!;
    expect(row.sentence).toBe('Sent "Bounce me" to bounced@example.com, but bounced@example.com was not delivered');
    await mg.suppressions.destroy(DOMAIN, "bounces", "bounced@example.com");
  });
});

describe("Mailgun: routes, statistics and address validation", () => {
  it("creates, lists, reads, changes and deletes a route through the SDK", async () => {
    const made = await mg.routes.create({ priority: "1" as any, description: "Forward replies", expression: 'match_recipient("replies@mg.maplecrew.example")', action: ['forward("https://example.com/inbound")'] } as any);
    expect(made).toMatchObject({ description: "Forward replies", priority: 1, id: expect.stringMatching(/^[0-9a-f]{24}$/), actions: ['forward("https://example.com/inbound")'] });
    const list = await mg.routes.list({});
    expect(list.map((r: any) => r.id)).toContain(made.id);
    expect(await mg.routes.get(made.id)).toMatchObject({ id: made.id, expression: 'match_recipient("replies@mg.maplecrew.example")' });
    expect(await mg.routes.update(made.id, { description: "Forward replies to the app" } as any)).toMatchObject({ id: made.id, description: "Forward replies to the app" });
    expect((await jcall("/v3/routes/match?address=replies@mg.maplecrew.example")).json.route.id).toBe(made.id);
    expect((await jcall("/v3/routes/match?address=other@example.com")).status).toBe(404);
    expect((await jcall("/v3/routes", { method: "POST", form: { description: "no expression" } })).json).toEqual({ message: "Missing required parameter: expression" });
    expect(await mg.routes.destroy(made.id)).toMatchObject({ id: made.id, message: "Route has been deleted" });
    await expect(mg.routes.get(made.id)).rejects.toMatchObject({ status: 404 });
    expect(sentences()).toContain("Made a Mailgun route for match_recipient(\"replies@mg.maplecrew.example\") (Forward replies)");
  });

  it("counts events into statistics, for a domain and for the account", async () => {
    const stats: any = await mg.stats.getDomain("pages.example.com", { event: ["accepted", "delivered", "failed"], duration: "1d" });
    expect(stats.resolution).toBe("day");
    const total = (key: string, pick: (s: any) => number) => stats.stats.reduce((n: number, s: any) => n + pick(s[key]), 0);
    expect(total("accepted", (a) => a.total)).toBe(3);
    expect(total("delivered", (a) => a.total)).toBe(3);
    expect(total("failed", (a) => a.permanent.total + a.temporary.total)).toBe(0);
    expect(stats.stats[0].time).toBeInstanceOf(Date);
    const raw = await jcall(`/v3/${DOMAIN}/stats/total?event=failed&event=opened&duration=1d`);
    expect(raw.json.stats.at(-1)).toMatchObject({ failed: { permanent: { "suppress-bounce": expect.any(Number), bounce: expect.any(Number), total: expect.any(Number) }, temporary: { total: expect.any(Number) } }, opened: { total: 0 } });
    expect((await jcall(`/v3/${DOMAIN}/stats/total`)).status).toBe(400);
    const account: any = await mg.stats.getAccount({ event: ["accepted"], duration: "1d" });
    expect(account.stats.reduce((n: number, s: any) => n + s.accepted.total, 0)).toBeGreaterThanOrEqual(3);
  });

  it("validates addresses, in the v4 and the older v3 shape", async () => {
    const ok: any = await mg.validate.get("dana@example.com");
    expect(ok).toMatchObject({ address: "dana@example.com", is_disposable_address: false, is_role_address: false, result: "deliverable", risk: "low", reason: [] });
    expect((await jcall("/v4/address/validate?address=info@example.com")).json).toMatchObject({ is_role_address: true, result: "risky" });
    expect((await jcall("/v4/address/validate?address=nope")).json).toMatchObject({ result: "undeliverable", reason: ["invalid_syntax"] });
    // v4 suggests the address it thinks was meant, and only then
    expect((await jcall("/v4/address/validate?address=sam@gmial.com")).json).toMatchObject({ address: "sam@gmial.com", did_you_mean: "sam@gmail.com", result: "undeliverable" });
    expect("did_you_mean" in ok).toBe(false);
    const v3 = await jcall("/v3/address/validate?address=sam@gmial.com");
    expect(v3.json).toMatchObject({ is_valid: false, did_you_mean: "sam@gmail.com", parts: { domain: "gmial.com", local_part: "sam" } });
    expect((await jcall("/v3/address/validate?address=dana@example.com")).json).toMatchObject({ is_valid: true, mailbox_verification: "true", reason: null });
    expect((await jcall("/v4/address/validate")).status).toBe(400);
  });
});

describe("Mailgun: webhooks, signed in the body", () => {
  const verify = (hit: { body: string }, secret = signingKey()) => {
    const body = JSON.parse(hit.body);
    const { timestamp, token, signature } = body.signature;
    return { body, ok: crypto.createHmac("sha256", secret).update(timestamp + token).digest("hex") === signature };
  };

  it("manages a domain's webhooks through the SDK", async () => {
    const made: any = await mg.webhooks.create(DOMAIN, "delivered", "https://example.com/hooks/delivered", false);
    expect(made).toMatchObject({ id: "delivered", urls: ["https://example.com/hooks/delivered"] });
    await mg.webhooks.create(DOMAIN, "permanent_fail", "https://example.com/hooks/failed", false);
    const list: any = await mg.webhooks.list(DOMAIN, {});
    expect(Object.keys(list).sort()).toEqual(["delivered", "permanent_fail"]);
    expect((await mg.webhooks.get(DOMAIN, "delivered" as any)).urls).toEqual(["https://example.com/hooks/delivered"]);
    expect((await mg.webhooks.update(DOMAIN, "delivered", "https://example.com/hooks/delivered-2")).urls).toEqual(["https://example.com/hooks/delivered-2"]);
    expect((await jcall(`/v3/domains/${DOMAIN}/webhooks/delivered`)).json).toEqual({ webhook: { urls: ["https://example.com/hooks/delivered-2"] } });
    expect((await jcall(`/v3/domains/${DOMAIN}/webhooks`, { method: "POST", form: { id: "exploded", url: "https://example.com/x" } })).status).toBe(400);
    expect((await jcall(`/v3/domains/${DOMAIN}/webhooks`, { method: "POST", form: { id: "opened", url: "not a url" } })).status).toBe(400);
    await mg.webhooks.destroy(DOMAIN, "delivered");
    await mg.webhooks.destroy(DOMAIN, "permanent_fail");
    await expect(mg.webhooks.get(DOMAIN, "delivered" as any)).rejects.toMatchObject({ status: 404 });
  });

  it("sends signed delivered events to the URL a webhook was created for, and not to ones it was not", async () => {
    const delivered = await receiver();
    const failed = await receiver();
    try {
      await mg.webhooks.create(DOMAIN, "delivered", `${delivered.url}/d`, false);
      await mg.webhooks.create(DOMAIN, "permanent_fail", `${failed.url}/f`, false);
      const { id } = await mg.messages.create(DOMAIN, { from: "Maple Crew <hello@mg.maplecrew.example>", to: ["hook@example.com"], subject: "Hook me", text: "x", "o:tag": ["hooks"] });
      const hit = await waitFor(() => delivered.hits[0]);
      const { body, ok } = verify(hit);
      expect(ok).toBe(true);
      expect(body.signature).toMatchObject({ timestamp: expect.stringMatching(/^\d{10}$/), token: expect.stringMatching(/^[0-9a-f]{50}$/), signature: expect.stringMatching(/^[0-9a-f]{64}$/) });
      expect(body["event-data"]).toMatchObject({ event: "delivered", recipient: "hook@example.com", tags: ["hooks"], message: { headers: { "message-id": id!.replace(/^<|>$/g, ""), subject: "Hook me" } }, "delivery-status": { code: 250 } });
      // A webhook says whose event it is: the account's id and the domain's name (the events log itself has neither).
      expect(body["event-data"]).toMatchObject({ account: { id: expect.stringMatching(/^[0-9a-f]{24}$/) }, domain: { name: DOMAIN } });
      const logged = (await events(DOMAIN, { recipient: "hook@example.com", event: "delivered" })).items[0];
      expect(logged.account).toBeUndefined();
      expect(logged.domain).toBeUndefined();
      // a different key does not verify
      expect(verify(hit, "wrong-key").ok).toBe(false);
      expect(String(hit.headers["content-type"])).toContain("application/json");
      expect(failed.hits).toHaveLength(0);
      // a failure goes to the permanent_fail URL
      await mg.messages.create(DOMAIN, { from: "a@b.co", to: ["bounced+x@example.com"], subject: "Fail me", text: "x" });
      const fail = await waitFor(() => failed.hits[0]);
      expect(verify(fail).ok).toBe(true);
      expect(verify(fail).body["event-data"]).toMatchObject({ event: "failed", severity: "permanent", reason: "bounce" });
      expect(delivered.hits.map((h) => JSON.parse(h.body)["event-data"].event)).not.toContain("failed");
      await waitFor(() => srv.core.activity(srv.sandbox.id).find((e) => e.kind === "webhook" && e.sentence.includes('Sent the delivered event to your app for "Hook me" to hook@example.com') && e.sentence.includes("It answered 200")));
    } finally {
      await delivered.close();
      await failed.close();
    }
  });

  it("the sandbox's own address gets every event, signed with the sandbox's webhook signing key", async () => {
    const rx = await receiver();
    try {
      srv.core.store.setWebhookTarget(srv.sandbox.id, "mailgun", `${rx.url}/sandbox`);
      await mg.messages.create(DOMAIN, { from: "a@b.co", to: ["complained@example.com"], subject: "Spam me", text: "x" });
      await waitFor(() => rx.hits.length >= 3);
      expect(rx.hits.map((h) => JSON.parse(h.body)["event-data"].event)).toEqual(["accepted", "delivered", "complained"]);
      for (const hit of rx.hits) expect(verify(hit).ok).toBe(true);
      expect((await mg.suppressions.list(DOMAIN, "complaints")).items.map((c: any) => c.address)).toContain("complained@example.com");
    } finally {
      await rx.close();
    }
  });

  it("signs with the app's own signer too: nothing goes in a header", () => {
    expect(mailgunApp.sign!({ secret: "k", url: "http://x", body: "{}", payload: {}, contentType: "application/json", event: "delivered", deliveryId: "whd_1", timestamp: 1 })).toEqual({});
  });
});

describe("Mailgun: triggers and the test inbox", () => {
  it("An email bounces: the last message bounces, the address joins the bounce list and the webhook arrives", async () => {
    const rx = await receiver();
    try {
      await mg.messages.create(DOMAIN, { from: "a@b.co", to: ["kenji@example.com"], subject: "Trigger target", text: "x" });
      srv.core.store.setWebhookTarget(srv.sandbox.id, "mailgun", `${rx.url}/t`);
      expect(hint("email.bounced")).toBe("Mailgun\u2009\u00b7\u2009kenji@example.com");
      const out = await runTrigger("email.bounced");
      expect(out.message).toBe('The email "Trigger target" to kenji@example.com bounced. Sent to 1 address.');
      const hit = await waitFor(() => rx.hits.find((h) => JSON.parse(h.body)["event-data"].event === "failed"));
      expect(JSON.parse(hit.body)["event-data"]).toMatchObject({ severity: "permanent", reason: "bounce", recipient: "kenji@example.com" });
      expect((await mg.suppressions.list(DOMAIN, "bounces")).items.map((b: any) => b.address)).toContain("kenji@example.com");
      expect(inbox().find((m) => m.subject === "Trigger target")!.status).toBe("bounced");
      await expect(runTrigger("email.bounced")).rejects.toThrow(/already bounced/);
      expect((await jcall("/__lookalyke/event", { method: "POST", json: { kind: "bounced" } })).status).toBe(404);
      await mg.suppressions.destroy(DOMAIN, "bounces", "kenji@example.com");
    } finally {
      await rx.close();
    }
  });

  it("opened, clicked, unsubscribed and delayed can be triggered for a named address", async () => {
    const rx = await receiver();
    try {
      await mg.messages.create(DOMAIN, { from: "a@b.co", to: ["sam@example.com"], subject: "Click me", html: '<a href="https://maplecrew.example/pay">Pay</a>', text: "pay" });
      await mg.messages.create(DOMAIN, { from: "a@b.co", to: ["other@example.com"], subject: "Not this one", text: "x" });
      srv.core.store.setWebhookTarget(srv.sandbox.id, "mailgun", `${rx.url}/t`);
      expect((await runTrigger("email.clicked", { to: "sam@example.com" })).message).toBe('The email "Click me" to sam@example.com had a link clicked. Sent to 1 address.');
      const click = await waitFor(() => rx.hits.find((h) => JSON.parse(h.body)["event-data"].event === "clicked"));
      expect(JSON.parse(click.body)["event-data"]).toMatchObject({ url: "https://maplecrew.example/pay", ip: expect.any(String), "client-info": expect.any(Object), geolocation: expect.any(Object) });
      await runTrigger("email.opened", { to: "sam@example.com" });
      await runTrigger("email.delayed", { to: "sam@example.com" });
      await runTrigger("email.unsubscribed", { to: "sam@example.com" });
      await waitFor(() => rx.hits.length >= 4);
      const seen = rx.hits.map((h) => JSON.parse(h.body)["event-data"]);
      expect(seen.map((e) => e.event).sort()).toEqual(["clicked", "failed", "opened", "unsubscribed"]);
      expect(seen.find((e) => e.event === "failed")).toMatchObject({ severity: "temporary", reason: "generic" });
      expect((await mg.suppressions.list(DOMAIN, "unsubscribes")).items.map((u: any) => u.address)).toContain("sam@example.com");
      await expect(runTrigger("email.opened", { to: "nobody@example.com" })).rejects.toThrow(/No email was sent to nobody@example.com/);
      await mg.suppressions.destroy(DOMAIN, "unsubscribes", "sam@example.com");
    } finally {
      await rx.close();
    }
  });

  it("the test inbox holds every message, newest first, rendered, with its status", async () => {
    await mg.messages.create(DOMAIN, { from: "Maple Crew <hello@mg.maplecrew.example>", to: ["inbox-check@example.com"], subject: "Inbox check", html: "<h1>Hello</h1><p>Plain <b>words</b></p>" });
    await mg.messages.create(DOMAIN, { from: "a@b.co", to: ["text-only@example.com"], subject: "Text only", text: "Just text" });
    const mail = inbox();
    const html = mail.find((m) => m.subject === "Inbox check")!;
    expect(html).toMatchObject({ from: "Maple Crew <hello@mg.maplecrew.example>", to: "inbox-check@example.com", html: "<h1>Hello</h1><p>Plain <b>words</b></p>", text: "Hello\nPlain words", status: "delivered" });
    expect(typeof html.at).toBe("number");
    const plain = mail.find((m) => m.subject === "Text only")!;
    expect(plain.html).toContain("Just text");
    expect(mail.map((m) => m.at)).toEqual([...mail.map((m) => m.at)].sort((a, b) => b - a));
    expect(mail.every((m) => m.status === "delivered" || m.status === "bounced")).toBe(true);
    expect(mail.some((m) => m.status === "bounced")).toBe(true);
  });

  it("Saved data lists messages, domains, events, bounces and routes", () => {
    const groups = data();
    expect(groups.map((g) => g.id)).toEqual(["messages", "domains", "events", "bounces", "complaints", "unsubscribes", "routes", "webhooks"]);
    expect(groups[0]!.records.map((r) => r.primary)).toContain("Inbox check");
    expect(groups.find((g) => g.id === "domains")!.records.map((r) => r.primary)).toContain(DOMAIN);
    expect(groups.find((g) => g.id === "events")!.records.length).toBeGreaterThan(5);
  });
});

describe("Mailgun: the Busy spring week data", () => {
  it("fills the test inbox, the events log, the bounce list and a route at once", async () => {
    srv.core.loadSeed(srv.sandbox.id, "busy-spring-week");
    const mail = inbox();
    expect(mail.length).toBeGreaterThanOrEqual(8);
    expect(mail.map((m) => m.subject)).toEqual(expect.arrayContaining(["Invoice #1043 from Maple Crew", "Reminder: invoice #1039 is 7 days past due", "Invoice #1041 is due"]));
    expect(mail.find((m) => m.subject === "Invoice #1041 is due")).toMatchObject({ status: "bounced", to: "billing@pinecourt.example" });
    expect(mail.find((m) => m.subject === "Invoice #1043 from Maple Crew")!.html).toContain("$1,240.00");
    expect(mail.map((m) => m.at)).toEqual([...mail.map((m) => m.at)].sort((a, b) => b - a));
    expect(hint("email.bounced")).toBe("Mailgun\u2009\u00b7\u2009ortega@example.com");
    expect((await mg.domains.list()).map((d) => d.name)).toEqual([DOMAIN]);
    expect((await mg.suppressions.list(DOMAIN, "bounces")).items.map((b: any) => b.address)).toEqual(["billing@pinecourt.example"]);
    expect((await mg.suppressions.list(DOMAIN, "unsubscribes")).items.map((b: any) => b.address)).toEqual(["old.client@example.com"]);
    expect((await mg.routes.list({})).map((r: any) => r.description)).toEqual(["Replies go to the crew's inbox"]);
    const failed = (await events(DOMAIN, { event: "failed" })).items;
    expect(failed).toHaveLength(1);
    expect(failed[0]).toMatchObject({ recipient: "billing@pinecourt.example", reason: "bounce" });
    expect((await events(DOMAIN, { event: "opened" })).items.length).toBeGreaterThanOrEqual(2);
    expect((await events(DOMAIN, { event: "clicked" })).items).toHaveLength(1);
  });

  it("new mail joins the seeded mail, and the other seeds work too", async () => {
    const before = inbox().length;
    await mg.messages.create(DOMAIN, { from: FROM_OK, to: ["dana@example.com"], subject: "After the seed", text: "x" });
    expect(inbox()).toHaveLength(before + 1);
    expect(inbox().find((m) => m.subject === "After the seed")).toBeTruthy();
    srv.core.loadSeed(srv.sandbox.id, "card-trouble");
    expect(inbox().map((m) => m.subject)).toContain("Your card on file didn't go through");
    srv.core.loadSeed(srv.sandbox.id, "empty");
    expect(inbox()).toEqual([]);
    expect(await mg.domains.list()).toEqual([]);
  });
});

const FROM_OK = "hello@mg.maplecrew.example";

describe("Mailgun: records and the log", () => {
  it("messages, events, suppressions and webhooks survive a real restart of the server (same data folder)", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lk-mailgun-"));
    const first = await startTestServer({ memory: false, dataDir: dir, apps: ["mailgun"] });
    const k = first.sandbox.secretKey;
    const client = new Mailgun(FormData).client({ username: "api", key: k, url: `${first.url}/mailgun` });
    await client.messages.create("restart.example.com", { from: "a@restart.example.com", to: ["bounced@example.com"], subject: "Before the restart", text: "x" });
    await client.webhooks.create("restart.example.com", "delivered", "http://127.0.0.1:9/never", false);
    await first.stop();
    const second = await startTestServer({ memory: false, dataDir: dir, apps: ["mailgun"] });
    try {
      const again = new Mailgun(FormData).client({ username: "api", key: k, url: `${second.url}/mailgun` });
      expect((await again.suppressions.list("restart.example.com", "bounces")).items.map((b: any) => b.address)).toEqual(["bounced@example.com"]);
      expect((await again.webhooks.get("restart.example.com", "delivered" as any)).urls).toEqual(["http://127.0.0.1:9/never"]);
      const evs = await again.events.get("restart.example.com", {});
      expect(evs.items.map((e: any) => e.event).sort()).toEqual(["accepted", "failed"]);
      expect(second.core.withLk(second.sandbox.id, "mailgun", (lk) => mailgunApp.inbox!.list(lk))).toMatchObject([{ subject: "Before the restart", status: "bounced" }]);
    } finally {
      await second.stop();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("never writes the sandbox's key into the log, the records or the webhooks", async () => {
    const rx = await receiver();
    try {
      srv.core.store.setWebhookTarget(srv.sandbox.id, "mailgun", `${rx.url}/k`);
      await mg.messages.create(DOMAIN, { from: "a@b.co", to: ["leak@example.com"], subject: "Leak check", text: "x" });
      await waitFor(() => rx.hits.length >= 2);
      const log = JSON.stringify(rows());
      expect(log).not.toContain(key());
      expect(log).not.toContain(srv.sandbox.publicKey);
      expect(log).not.toContain(Buffer.from(`api:${key()}`).toString("base64"));
      expect(JSON.stringify(srv.core.store.loadDoc(srv.sandbox.id, "mailgun"))).not.toContain(key());
      expect(rx.hits.map((h) => h.body).join("")).not.toContain(key());
    } finally {
      await rx.close();
    }
  });

  it("describes what each kind of request did, in plain words", async () => {
    await mg.domains.list();
    await mg.suppressions.list(DOMAIN, "bounces");
    await mg.routes.list({});
    const s = sentences();
    expect(s.some((x) => /^Listed \d+ domains?$/.test(x))).toBe(true);
    expect(s.some((x) => /^Listed \d+ bounced addresses?/.test(x))).toBe(true);
    expect(s.some((x) => /^Listed \d+ routes?$/.test(x))).toBe(true);
    expect(rows().every((r) => r.tag === "email" || r.tag === "webhook")).toBe(true);
  });

  it("names its events and notes for the docs", () => {
    expect(mailgunApp.events).toEqual(["accepted", "delivered", "failed", "opened", "clicked", "unsubscribed", "complained"]);
    expect(mailgunApp.notes!.join(" ")).toMatch(/first time you send through it/);
    expect(mailgunApp.triggers![0]).toMatchObject({ id: "email.bounced", label: "An email bounces" });
  });
});
