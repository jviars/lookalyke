import crypto from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { PhoneDto, PhonePanel } from "../../src/define-app.js";
import type { RunningServer } from "../../src/index.js";
import { receiver, startTestServer, waitFor } from "../helpers.js";

let srv: RunningServer;
let prevScale: string | undefined;
let numberId: string;

const BUSINESS = "+15550100100";
const DANA = "+15550104471";

beforeAll(async () => {
  prevScale = process.env.LOOKALYKE_TEXT_DELAY_SCALE;
  process.env.LOOKALYKE_TEXT_DELAY_SCALE = "0.05"; // a text finishes in ~50 ms instead of ~1 s
  srv = await startTestServer();
  numberId = ((await (await q("/v1/phone-numbers")).json()) as any).data[0].id;
});
afterAll(async () => {
  if (prevScale === undefined) delete process.env.LOOKALYKE_TEXT_DELAY_SCALE;
  else process.env.LOOKALYKE_TEXT_DELAY_SCALE = prevScale;
  await srv.stop();
});

/** Quo carries the key bare in the Authorization header. */
const q = (path: string, init: RequestInit & { json?: unknown; key?: string } = {}) => {
  const headers = new Headers(init.headers);
  if (!headers.has("authorization")) headers.set("authorization", init.key ?? srv.sandbox.secretKey);
  let body = init.body;
  if (init.json !== undefined) {
    body = JSON.stringify(init.json);
    headers.set("content-type", "application/json");
  }
  return fetch(`${srv.url}/quo${path}`, { ...init, headers, body });
};
const send = (to: string[] | string, content: string, extra: Record<string, unknown> = {}) => q("/v1/messages", { method: "POST", json: { content, from: BUSINESS, to, ...extra } });
const rows = () => srv.core.activity(srv.sandbox.id, { appId: "quo" });
const panel = (): PhonePanel => srv.core.apps.get("quo")!.phone!;
const phones = (sb = srv.sandbox.id) => srv.core.withLk(sb, "quo", (lk) => panel().list(lk));
const phoneAt = (display: string, sb = srv.sandbox.id) => phones(sb).find((p) => p.number === display)!;
const display = (e164: string) => e164.replace(/^\+1(\d{3})(\d{3})(\d{4})$/, "($1) $2-$3");
const reply = (id: string, input: { text?: string; attachment?: { name: string; size: string } }) => srv.core.withLkAsync(srv.sandbox.id, "quo", async (lk) => panel().send(lk, id, input));
const setPhone = (id: string, patch: Parameters<PhonePanel["update"]>[2]) => srv.core.withLk(srv.sandbox.id, "quo", (lk) => panel().update(lk, id, patch));
const addPhone = (number: string, name?: string) => srv.core.withLk(srv.sandbox.id, "quo", (lk) => panel().add(lk, { number, name }));
/** Webhooks your app registered stay until deleted, so tests that register one clean up. */
const clearWebhooks = async () => {
  for (const w of ((await (await q("/v1/webhooks")).json()) as any).data) await q(`/v1/webhooks/${w.id}`, { method: "DELETE" });
};
const eventOf = (h: { body: string }) => JSON.parse(h.body) as any;
const aboutMessage = (rx: Awaited<ReturnType<typeof receiver>>, id: string, path?: string) => rx.hits.filter((h) => eventOf(h).data?.object?.id === id && (!path || h.url === path));
const setTarget = (url: string | null) => srv.core.store.setWebhookTarget(srv.sandbox.id, "quo", url);
const eventually = async <T>(fn: () => Promise<T | null | undefined | false>, ms = 4000): Promise<T> => {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error("eventually timed out");
    await new Promise((r) => setTimeout(r, 20));
  }
};
const statusIs = (id: string, status: string) => async () => (((await (await q(`/v1/messages/${id}`)).json()) as any).data.status as string) === status;

/** Quo's check: openphone-signature = hmac;1;<ms>;base64(HMAC-SHA256("<ms>.<body>")) with the base64-decoded key. */
function signatureOk(hit: { headers: Record<string, string | string[] | undefined>; body: string }, key: string, now = Date.now()) {
  const [scheme, version, ts, digest] = String(hit.headers["openphone-signature"]).split(";");
  if (scheme !== "hmac" || version !== "1" || !ts || !digest) return false;
  if (Math.abs(now - Number(ts)) > 5 * 60_000) return false;
  const expected = crypto.createHmac("sha256", Buffer.from(key, "base64")).update(`${ts}.${hit.body}`).digest("base64");
  return expected === digest;
}
const sandboxKey = () => srv.core.store.webhookConfig(srv.sandbox.id, "quo").secret.replace(/^whsec_/, "");

describe("keys and Quo's error format", () => {
  it("the bare key in the Authorization header works; a missing or wrong key is 401 in Quo's own format", async () => {
    expect((await q("/v1/phone-numbers")).status).toBe(200);
    expect((await q("/v1/phone-numbers", { headers: { authorization: `Bearer ${srv.sandbox.secretKey}` } })).status).toBe(200);
    // v1 answers a refused key with { error: { message, key, trace } }, as api.quo.com does, not with v1's usual error body.
    const none = await fetch(`${srv.url}/quo/v1/phone-numbers`);
    expect(none.status).toBe(401);
    const noneBody = (await none.json()) as any;
    expect(Object.keys(noneBody)).toEqual(["error"]);
    expect(noneBody.error).toMatchObject({ key: "Unauthorized" });
    expect(typeof noneBody.error.message).toBe("string");
    expect(noneBody.error.trace).toMatch(/^\d{19}$/);
    const wrong = await q("/v1/phone-numbers", { key: "lk_secret_0000000000000000" });
    expect(wrong.status).toBe(401);
    const j = (await wrong.json()) as any;
    expect(j.error.key).toBe("Unauthorized");
    expect(typeof j.error.message).toBe("string");
    expect(JSON.stringify(j)).not.toContain(srv.sandbox.secretKey);
  });

  it("an unknown route is 404 with the page api.quo.com answers, and Activity says so", async () => {
    const res = await q("/v1/nothing");
    expect(res.status).toBe(404);
    expect(res.headers.get("content-type")).toBe("text/html; charset=utf-8");
    expect(await res.text()).toContain("<pre>Cannot GET /v1/nothing</pre>");
    expect(rows().find((r) => r.path === "/v1/nothing")!.sentence).toBe("Your app asked Quo for something this fake doesn't have (GET /v1/nothing)");
    const post = await q("/nothing/<here>", { method: "POST", json: {} });
    expect(post.status).toBe(404);
    expect(await post.text()).toContain("<pre>Cannot POST /nothing/%3Chere%3E</pre>");
  });

  it("a v1 error code starts with the part of the API that answered", async () => {
    const code = async (path: string) => ((await (await q(path)).json()) as any).code as string;
    expect(await code("/v1/calls/AC123")).toBe("0100404");
    expect(await code(`/v1/messages/AC${"0".repeat(32)}`)).toBe("0200404");
    expect(await code("/v1/webhooks/WHnope")).toBe("0300404");
    expect(await code("/v1/webhooks/nope")).toBe("0300400");
    expect(await code("/v1/phone-numbers/PN0000000000")).toBe("0400404");
    expect(await code("/v1/phone-numbers/xyz")).toBe("0400400");
    expect(await code("/v1/contacts/nope")).toBe("0800404");
    expect(await code("/v1/users/USnope")).toBe("1100404");
    expect(await code("/v1/calls")).toBe("0100400");
    const many = await q(`/v1/calls?phoneNumberId=${numberId}&participants=%2B15550000001&participants=%2B15550000002`);
    expect(await many.json()).toMatchObject({ code: "0101400", status: 400, title: "Too Many Participants" });
    // Break things answers in the family of the path that was asked, too.
    srv.core.setBehavior(srv.sandbox.id, "quo", { mode: "errors", errorStatus: 500 });
    const broken = await q("/v1/contacts");
    srv.core.setBehavior(srv.sandbox.id, "quo", { mode: "normal" });
    expect(await broken.json()).toMatchObject({ code: "0800500", status: 500, title: "Unexpected" });
  });

  it("Break things: Errors answers Quo's format", async () => {
    srv.core.setBehavior(srv.sandbox.id, "quo", { mode: "errors", errorStatus: 500 });
    const res = await send(DANA, "hello");
    srv.core.setBehavior(srv.sandbox.id, "quo", { mode: "normal" });
    expect(res.status).toBe(500);
    expect(await res.json()).toMatchObject({ code: "0200500", status: 500, title: "Unexpected" });
    srv.core.setBehavior(srv.sandbox.id, "quo", { mode: "errors", errorStatus: 429 });
    const slow = await send(DANA, "hello");
    srv.core.setBehavior(srv.sandbox.id, "quo", { mode: "normal" });
    expect(slow.status).toBe(429);
    expect(((await slow.json()) as any).title).toBe("Too Many Requests");
  });
});

describe("phone numbers", () => {
  it("the business number exists, with an id that starts PN", async () => {
    const res = await q("/v1/phone-numbers");
    const j = (await res.json()) as any;
    expect(j.data).toHaveLength(1);
    expect(j.data[0]).toMatchObject({ number: BUSINESS, formattedNumber: "(555) 010-0100", name: "Maple Crew" });
    expect(j.data[0].id).toMatch(/^PN[0-9a-f]{10}$/);
    expect(Object.keys(j.data[0]).sort()).toEqual(["createdAt", "formattedNumber", "forward", "groupId", "id", "name", "number", "portRequestId", "portingStatus", "restrictions", "symbol", "updatedAt", "users"]);
    // Each person on the number carries the number's group, as v1's schema requires.
    expect(Object.keys(j.data[0].users[0]).sort()).toEqual(["email", "firstName", "groupId", "id", "lastName", "role"]);
    expect(j.data[0].users[0].groupId).toBe(j.data[0].groupId);
    const one = await q(`/v1/phone-numbers/${numberId}`);
    expect(((await one.json()) as any).data.id).toBe(numberId);
    expect((await q("/v1/phone-numbers/PN0000000000")).status).toBe(404);
    expect((await q("/v1/phone-numbers/xyz")).status).toBe(400);
  });
});

describe("texts", () => {
  it("sends a text: 202 with the message exactly as Quo shapes it, and Activity says it in words", async () => {
    const res = await send([DANA], "Hi Dana, your crew is about 15 minutes away.");
    expect(res.status).toBe(202);
    expect(res.headers.get("content-type")).toContain("application/json");
    const { data } = (await res.json()) as any;
    expect(data.id).toMatch(/^AC[0-9a-f]{32}$/);
    expect(data).toMatchObject({ to: [DANA], from: BUSINESS, text: "Hi Dana, your crew is about 15 minutes away.", phoneNumberId: numberId, direction: "outgoing", status: "queued" });
    expect(data.userId).toMatch(/^US/);
    expect(data.conversationId).toMatch(/^CN/);
    expect(data.createdAt).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
    expect(data.updatedAt).toBe(data.createdAt);
    expect(Object.keys(data).sort()).toEqual(["conversationId", "createdAt", "direction", "from", "id", "phoneNumberId", "status", "text", "to", "updatedAt", "userId"]);
    const row = rows().find((r) => r.path === "/v1/messages" && r.method === "POST")!;
    expect(row.sentence).toBe("Texted (555) 010-4471: \u201cHi Dana, your crew is about 15 minutes away.\u201d");
    expect(row.title).toBe("Text (555) 010-4471");
    expect(row.tag).toBe("texts");
    expect(row.httpStatus).toBe(202);
    expect(JSON.stringify(row)).not.toContain(srv.sandbox.secretKey);
    await eventually(statusIs(data.id, "delivered"));
    const done = ((await (await q(`/v1/messages/${data.id}`)).json()) as any).data;
    expect(done.status).toBe("delivered");
    expect(done.updatedAt > done.createdAt).toBe(true);
  });

  it("the text appears on the customer's phone, unread, and ends Delivered; the phone is made if it didn't exist", async () => {
    const dana = phoneAt("(555) 010-4471");
    expect(dana).toMatchObject({ name: "(555) 010-4471", unread: true, optedOut: false, nextOutcome: "delivered", tint: "teal", repliesSent: 0 });
    expect(dana.messages.at(-1)).toMatchObject({ from: "app", text: "Hi Dana, your crew is about 15 minutes away." });
    await waitFor(() => phoneAt("(555) 010-4471").messages.at(-1)!.status === "Delivered", 4000);
    srv.core.withLk(srv.sandbox.id, "quo", (lk) => panel().markRead(lk, dana.id));
    expect(phoneAt("(555) 010-4471").unread).toBe(false);
  });

  it("accepts the sender as a phone number id, and a text to several people", async () => {
    const byId = await q("/v1/messages", { method: "POST", json: { content: "Using the id", from: numberId, to: ["+15550102290"] } });
    expect(byId.status).toBe(202);
    expect(((await byId.json()) as any).data.from).toBe(BUSINESS);
    const group = await send(["+15550106001", "+15550106002"], "Crew meeting at 7");
    expect(group.status).toBe(202);
    const g = ((await group.json()) as any).data;
    expect(g.to).toEqual(["+15550106001", "+15550106002"]);
    expect(phoneAt("(555) 010-6001").messages.at(-1)!.text).toBe("Crew meeting at 7");
    expect(phoneAt("(555) 010-6002").messages.at(-1)!.text).toBe("Crew meeting at 7");
    expect(rows().find((r) => r.sentence.startsWith("Texted (555) 010-6001, (555) 010-6002"))!.title).toBe("Text (555) 010-6001 and 1 more");
  });

  it("refuses the common mistakes in Quo's format, with the field that was wrong", async () => {
    const cases: Array<[unknown, string]> = [
      [{ from: BUSINESS, to: [DANA] }, "/content"],
      [{ content: "   ", from: BUSINESS, to: [DANA] }, "/content"],
      [{ content: "x".repeat(1601), from: BUSINESS, to: [DANA] }, "/content"],
      [{ content: "hi", to: [DANA] }, "/from"],
      [{ content: "hi", from: BUSINESS }, "/to"],
      [{ content: "hi", from: BUSINESS, to: DANA }, "/to"],
      [{ content: "hi", from: BUSINESS, to: [] }, "/to"],
      [{ content: "hi", from: BUSINESS, to: ["(555) 010-4471"] }, "/to/0"],
    ];
    for (const [body, path] of cases) {
      const res = await q("/v1/messages", { method: "POST", json: body });
      const j = (await res.json()) as any;
      expect(res.status, JSON.stringify(body)).toBe(400);
      expect(j).toMatchObject({ code: "0200400", status: 400, title: "Bad Request", docs: "https://quo.com/docs" });
      expect(j.errors[0].path, JSON.stringify(body)).toBe(path);
      expect(j.errors[0].schema.type).toBeTruthy();
    }
    const invalid = await send(["+1555"], "hi");
    expect(invalid.status).toBe(400);
    expect(await invalid.json()).toMatchObject({ code: "0202400", title: "Invalid `to` Phone Number" });
    const abroad = await send(["+442071234567"], "hi");
    expect(abroad.status).toBe(403);
    expect(await abroad.json()).toMatchObject({ code: "0203403", title: "International Messaging Not Allowed" });
    const unknownFrom = await q("/v1/messages", { method: "POST", json: { content: "hi", from: "+15550999999", to: [DANA] } });
    expect(unknownFrom.status).toBe(404);
    expect(await unknownFrom.json()).toMatchObject({ code: "0200404" });
    const notJson = await q("/v1/messages", { method: "POST", body: "nope", headers: { "content-type": "text/plain" } });
    expect(notJson.status).toBe(400);
  });

  it("lists the texts with someone, newest first, with pages and totals", async () => {
    const who = "+15550105000";
    for (const n of [1, 2, 3, 4, 5]) await send([who], `Reminder ${n}`);
    const first = (await (await q(`/v1/messages?phoneNumberId=${numberId}&participants=${encodeURIComponent(who)}&maxResults=2`)).json()) as any;
    expect(first.totalItems).toBe(5);
    expect(first.data.map((m: any) => m.text)).toEqual(["Reminder 5", "Reminder 4"]);
    expect(typeof first.nextPageToken).toBe("string");
    const second = (await (await q(`/v1/messages?phoneNumberId=${numberId}&participants=${encodeURIComponent(who)}&maxResults=2&pageToken=${first.nextPageToken}`)).json()) as any;
    expect(second.data.map((m: any) => m.text)).toEqual(["Reminder 3", "Reminder 2"]);
    const last = (await (await q(`/v1/messages?phoneNumberId=${numberId}&participants[]=${encodeURIComponent(who)}&maxResults=2&pageToken=${second.nextPageToken}`)).json()) as any;
    expect(last.data.map((m: any) => m.text)).toEqual(["Reminder 1"]);
    expect(last.nextPageToken).toBeNull();
    const none = (await (await q(`/v1/messages?phoneNumberId=${numberId}&participants=${encodeURIComponent("+15550105999")}`)).json()) as any;
    expect(none).toEqual({ data: [], totalItems: 0, nextPageToken: null });
    const future = (await (await q(`/v1/messages?phoneNumberId=${numberId}&participants=${encodeURIComponent(who)}&createdAfter=2999-01-01T00:00:00Z`)).json()) as any;
    expect(future.totalItems).toBe(0);
    // `since` is deprecated and behaves as createdBefore at Quo: a date in the past finds nothing, one in the future everything.
    const since = async (when: string) => ((await (await q(`/v1/messages?phoneNumberId=${numberId}&participants=${encodeURIComponent(who)}&since=${when}`)).json()) as any).totalItems;
    expect(await since("2000-01-01T00:00:00Z")).toBe(0);
    expect(await since("2999-01-01T00:00:00Z")).toBe(5);
    // the questions Quo insists on
    for (const bad of ["", `?phoneNumberId=${numberId}`, `?participants=${encodeURIComponent(who)}`, `?phoneNumberId=${numberId}&participants=nope`, `?phoneNumberId=${numberId}&participants=${encodeURIComponent(who)}&maxResults=500`, `?phoneNumberId=${numberId}&participants=${encodeURIComponent(who)}&pageToken=garbage`]) {
      const res = await q(`/v1/messages${bad}`);
      expect(res.status, bad).toBe(400);
      expect(((await res.json()) as any).code).toBe("0200400");
    }
    expect((await q(`/v1/messages?phoneNumberId=PN0000000000&participants=${encodeURIComponent(who)}`)).status).toBe(404);
  });

  it("fetches one text, and says 404 or 400 in Quo's format", async () => {
    const created = ((await (await send([DANA], "Checking")).json()) as any).data;
    const got = (await (await q(`/v1/messages/${created.id}`)).json()) as any;
    expect(got.data.id).toBe(created.id);
    expect(got.data.text).toBe("Checking");
    const missing = await q(`/v1/messages/AC${"0".repeat(32)}`);
    expect(missing.status).toBe(404);
    expect(await missing.json()).toMatchObject({ code: "0200404", title: "Not Found" });
    const malformed = await q("/v1/messages/xyz");
    expect(malformed.status).toBe(400);
    expect(((await malformed.json()) as any).errors[0].path).toBe("/id");
  });
});

describe("webhooks", () => {
  it("message.delivered goes to the sandbox's address AND to a registered webhook, each signed with its own key", async () => {
    const rx = await receiver();
    setTarget(`${rx.url}/sandbox`);
    try {
      const reg = await q("/v1/webhooks/messages", { method: "POST", json: { url: `${rx.url}/registered`, events: ["message.delivered", "message.received"], label: "my app" } });
      expect(reg.status).toBe(201);
      const wh = ((await reg.json()) as any).data;
      expect(wh.id).toMatch(/^WH/);
      expect(wh).toMatchObject({ url: `${rx.url}/registered`, label: "my app", status: "enabled", events: ["message.delivered", "message.received"], resourceIds: ["*"], deletedAt: null });
      expect(Buffer.from(wh.key, "base64").length).toBe(32);
      expect(wh.orgId).toMatch(/^OR/);
      expect(wh.userId).toMatch(/^US/);

      const created = ((await (await send([DANA], "Crew is on the way")).json()) as any).data;
      await waitFor(() => aboutMessage(rx, created.id).length >= 2, 5000);
      expect(aboutMessage(rx, created.id, "/sandbox")).toHaveLength(1);
      expect(aboutMessage(rx, created.id, "/registered")).toHaveLength(1);
      const hook = aboutMessage(rx, created.id, "/sandbox")[0]!;
      expect(hook.headers["content-type"]).toBe("application/json");
      const event = eventOf(hook);
      expect(event.id).toMatch(/^EV[0-9a-f]{32}$/);
      expect(event).toMatchObject({ object: "event", apiVersion: "v3", type: "message.delivered" });
      expect(event.createdAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
      expect(event.data.object).toMatchObject({ id: created.id, object: "message", from: BUSINESS, to: DANA, direction: "outgoing", text: "Crew is on the way", status: "delivered", phoneNumberId: numberId, conversationId: created.conversationId });
      // signed the way Quo does it: the sandbox key for the sandbox's address, the webhook's own key for its address
      expect(hook.headers["openphone-signature"]).toMatch(/^hmac;1;\d{13};[A-Za-z0-9+/]+=*$/);
      expect(signatureOk(hook, sandboxKey())).toBe(true);
      expect(signatureOk(hook, wh.key)).toBe(false);
      const registered = aboutMessage(rx, created.id, "/registered")[0]!;
      expect(signatureOk(registered, wh.key)).toBe(true);
      expect(signatureOk(registered, sandboxKey())).toBe(false);
      // and a tampered body or a stale timestamp fails the documented checks
      expect(signatureOk({ headers: hook.headers, body: hook.body.replace("Crew", "Boss") }, sandboxKey())).toBe(false);
      expect(signatureOk(hook, sandboxKey(), Date.now() + 10 * 60_000)).toBe(false);
      // Activity ties them to the request that caused them
      const req = rows().find((r) => r.sentence === "Texted (555) 010-4471: \u201cCrew is on the way\u201d")!;
      await waitFor(() => rows().find((r) => r.id === req.id)!.detail.webhooks.filter((w) => w.answered === 200).length >= 2, 4000);
      expect(rows().find((r) => r.kind === "webhook" && r.sentence.startsWith("Told your app the text to (555) 010-4471 was delivered"))).toBeTruthy();

      await q(`/v1/webhooks/${wh.id}`, { method: "DELETE" });
    } finally {
      setTarget(null);
      await rx.close();
    }
  });

  it("registers, lists, fetches and deletes webhooks, and checks what it is given", async () => {
    const make = (json: unknown) => q("/v1/webhooks/messages", { method: "POST", json });
    const one = ((await (await make({ url: "https://example.com/hook", events: ["message.received"], resourceIds: [numberId], status: "disabled" })).json()) as any).data;
    expect(one).toMatchObject({ status: "disabled", events: ["message.received"], resourceIds: [numberId] });
    const list = (await (await q("/v1/webhooks")).json()) as any;
    expect(list.data.map((w: any) => w.id)).toContain(one.id);
    const fetched = (await (await q(`/v1/webhooks/${one.id}`)).json()) as any;
    expect(fetched.data.id).toBe(one.id);
    expect((await q(`/v1/webhooks/${one.id}`, { method: "DELETE" })).status).toBe(204);
    expect((await q(`/v1/webhooks/${one.id}`)).status).toBe(404);
    expect((await q(`/v1/webhooks/${one.id}`, { method: "DELETE" })).status).toBe(404);
    expect((await q("/v1/webhooks/nope")).status).toBe(400);
    for (const bad of [{}, { url: "https://example.com", events: [] }, { url: "not a url", events: ["message.received"] }, { url: "https://example.com", events: ["call.completed"] }, { url: "https://example.com", events: ["message.received"], resourceIds: ["PN0000000000"] }]) {
      const res = await make(bad);
      expect(res.status, JSON.stringify(bad)).toBe(400);
    }
    // the other three kinds are accepted, and only a message webhook ever fires
    const call = await q("/v1/webhooks/calls", { method: "POST", json: { url: "https://example.com/calls", events: ["call.completed"] } });
    expect(call.status).toBe(201);
  });

  it("a disabled webhook, or one for other events, gets nothing", async () => {
    const rx = await receiver();
    try {
      await q("/v1/webhooks/messages", { method: "POST", json: { url: `${rx.url}/off`, events: ["message.delivered"], status: "disabled" } });
      await q("/v1/webhooks/messages", { method: "POST", json: { url: `${rx.url}/other`, events: ["message.received"] } });
      const created = ((await (await send([DANA], "Nobody listens")).json()) as any).data;
      await eventually(statusIs(created.id, "delivered"));
      await new Promise((r) => setTimeout(r, 150));
      expect(rx.hits.filter((h) => h.url === "/off" || h.url === "/other")).toHaveLength(0);
    } finally {
      await clearWebhooks();
      await rx.close();
    }
  });
});

describe("the customer's phone", () => {
  it("a reply posts message.received, signed, and the phone says how your app answered", async () => {
    const rx = await receiver();
    setTarget(`${rx.url}/inbound`);
    try {
      const phone = phoneAt("(555) 010-4471");
      const sent = await reply(phone.id, { text: "Running late, sorry" });
      expect(sent).toMatchObject({ from: "you", text: "Running late, sorry" });
      expect(sent!.status).toBe("Sending\u2026");
      const hit = await waitFor(() => rx.hits.find((h) => h.url === "/inbound" && eventOf(h).data.object.text === "Running late, sorry"), 4000);
      const event = eventOf(hit);
      expect(event).toMatchObject({ object: "event", apiVersion: "v3", type: "message.received" });
      expect(event.id).toMatch(/^EV/);
      expect(event.data.object).toMatchObject({ object: "message", from: DANA, to: BUSINESS, direction: "incoming", text: "Running late, sorry", status: "received", phoneNumberId: numberId });
      expect(event.data.object.id).toMatch(/^AC[0-9a-f]{32}$/);
      expect(event.data.object.conversationId).toMatch(/^CN/);
      expect(signatureOk(hit, sandboxKey())).toBe(true);
      await waitFor(() => phoneAt("(555) 010-4471").messages.at(-1)!.status === "Sent \u00b7 your app answered 200", 4000);
      expect(phoneAt("(555) 010-4471").repliesSent).toBe(1);
      expect(phoneAt("(555) 010-4471").unread).toBe(false);
      // it is in the account's log as an incoming message
      const list = (await (await q(`/v1/messages?phoneNumberId=${numberId}&participants=${encodeURIComponent(DANA)}&maxResults=100`)).json()) as any;
      const stored = list.data.find((m: any) => m.id === event.data.object.id);
      expect(stored).toMatchObject({ direction: "incoming", status: "received", from: DANA, to: [BUSINESS], text: "Running late, sorry", userId: null });
    } finally {
      setTarget(null);
      await rx.close();
    }
  });

  it("when your app answers 500 the phone says so; with no address, or nobody listening, it says that", async () => {
    const rx = await receiver(() => 500);
    setTarget(`${rx.url}/broken`);
    const phone = phoneAt("(555) 010-4471");
    await reply(phone.id, { text: "Hello?" });
    await waitFor(() => phoneAt("(555) 010-4471").messages.at(-1)!.status === "Sent \u00b7 your app answered 500", 4000);
    setTarget(null);
    await rx.close();
    await reply(phone.id, { text: "Anyone there?" });
    expect(phoneAt("(555) 010-4471").messages.at(-1)!.status).toBe("Sent \u00b7 no webhook address set");
    const gone = await receiver();
    setTarget(`${gone.url}/x`);
    await gone.close();
    await reply(phone.id, { text: "Hello again" });
    await waitFor(() => phoneAt("(555) 010-4471").messages.at(-1)!.status === "Sent \u00b7 no answer", 4000);
    setTarget(null);
  });

  it("a photo reply has media with an address that needs no key", async () => {
    const rx = await receiver();
    setTarget(`${rx.url}/photo`);
    try {
      await reply(phoneAt("(555) 010-4471").id, { attachment: { name: "gate.jpg", size: "1.2 MB" } });
      const hit = await waitFor(() => rx.hits.find((h) => h.url === "/photo"), 4000);
      const obj = eventOf(hit).data.object;
      expect(obj.text).toBe("");
      expect(obj.media).toHaveLength(1);
      expect(obj.media[0].type).toBe("image/jpeg");
      expect(obj.media[0].url).toContain(`/quo/media/${srv.sandbox.id}/${obj.id}/gate.jpg`);
      const pic = await fetch(obj.media[0].url); // no key
      expect(pic.status).toBe(200);
      expect(pic.headers.get("content-type")).toBe("image/jpeg");
      expect(new Uint8Array(await pic.arrayBuffer()).slice(0, 2)).toEqual(new Uint8Array([0xff, 0xd8]));
      expect((await fetch(`${srv.url}/quo/media/${srv.sandbox.id}/AC${"0".repeat(32)}/x.jpg`)).status).toBe(404);
      expect((await fetch(`${srv.url}/quo/media/nobody/${obj.id}/gate.jpg`)).status).toBe(401);
      const stored = ((await (await q(`/v1/messages/${obj.id}`)).json()) as any).data;
      expect(stored.media).toEqual([{ url: obj.media[0].url, type: "image/jpeg" }]);
      expect(phoneAt("(555) 010-4471").messages.at(-1)!.attachment).toEqual({ name: "gate.jpg", size: "1.2 MB" });
    } finally {
      setTarget(null);
      await rx.close();
    }
  });

  it("STOP opts out: the next text is 400 User Opted Out with the reason, and START opts back in", async () => {
    const number = "+15550108812";
    await send([number], "Maple Crew: your estimate is ready. Reply STOP to opt out.");
    const phone = phoneAt("(555) 010-8812");
    await reply(phone.id, { text: "STOP" });
    expect(phoneAt("(555) 010-8812").optedOut).toBe(true);
    const refused = await send([number], "Still there?");
    expect(refused.status).toBe(400);
    expect(await refused.json()).toMatchObject({ code: "0201400", title: "User Opted Out", status: 400, docs: "https://quo.com/docs" });
    const row = rows().find((r) => r.sentence === "Quo refused a text to (555) 010-8812: that person replied STOP")!;
    expect(row.detail.whyFailed).toMatchObject({ linkLabel: "Change on the customer's phone", to: "/services/quo" });
    expect(row.attention).toBe(true);
    expect(phoneAt("(555) 010-8812").textsFromApp).toBe(1); // the refused text never reached the phone
    await reply(phone.id, { text: "start" });
    expect(phoneAt("(555) 010-8812").optedOut).toBe(false);
    expect((await send([number], "Welcome back.")).status).toBe(202);
    // every STOP word, and the dashboard's own switch
    const id = addPhone("(555) 010-7001", "Pat").id;
    for (const word of ["STOP", "STOPALL", "UNSUBSCRIBE", "CANCEL", "END", "QUIT"]) {
      setPhone(id, { optedOut: false });
      await reply(id, { text: word });
      expect(phoneAt("(555) 010-7001").optedOut, word).toBe(true);
    }
    for (const word of ["START", "YES", "UNSTOP"]) {
      setPhone(id, { optedOut: true });
      await reply(id, { text: word });
      expect(phoneAt("(555) 010-7001").optedOut, word).toBe(false);
    }
    setPhone(id, { optedOut: true });
    expect((await send(["+15550107001"], "hi")).status).toBe(400);
  });

  it("the next text's outcome: fails is undelivered, says why, tells your app, and then goes back to delivered", async () => {
    const rx = await receiver();
    setTarget(`${rx.url}/hook`);
    try {
      const id = addPhone("+15550104499", "Dana Whitfield").id;
      setPhone(id, { nextOutcome: "fails" });
      const created = ((await (await send(["+15550104499"], "Will this arrive?")).json()) as any).data;
      await eventually(statusIs(created.id, "undelivered"));
      const hit = await waitFor(() => aboutMessage(rx, created.id)[0], 4000);
      expect(eventOf(hit)).toMatchObject({ type: "message.delivered" });
      expect(eventOf(hit).data.object.status).toBe("undelivered");
      await waitFor(() => phoneAt("(555) 010-4499").messages.at(-1)!.status === "Failed", 4000);
      const row = rows().find((r) => r.sentence.startsWith("Texted (555) 010-4499"))!;
      expect(row.detail.whyFailed).toEqual({ text: "Dana's phone was set so the next text fails.", linkLabel: "Change on the customer's phone", to: "/services/quo" });
      expect(row.attention).toBe(true);
      expect(phoneAt("(555) 010-4499").nextOutcome).toBe("delivered");
      const next = ((await (await send(["+15550104499"], "And this one?")).json()) as any).data;
      await eventually(statusIs(next.id, "delivered"));
    } finally {
      setTarget(null);
      await rx.close();
    }
  });

  it("the next text's outcome: never stays queued, shows Sending\u2026, and nothing more is sent", async () => {
    const rx = await receiver();
    setTarget(`${rx.url}/hook`);
    try {
      const id = addPhone("+15550104488").id;
      setPhone(id, { nextOutcome: "never" });
      const created = ((await (await send(["+15550104488"], "Lost in the mail")).json()) as any).data;
      await new Promise((r) => setTimeout(r, 400)); // long past when a delivered text would have finished
      expect(aboutMessage(rx, created.id)).toHaveLength(0);
      expect(((await (await q(`/v1/messages/${created.id}`)).json()) as any).data.status).toBe("queued");
      expect(phoneAt("(555) 010-4488").messages.at(-1)!.status).toBe("Sending\u2026");
      expect(rows().find((r) => r.sentence.startsWith("Texted (555) 010-4488"))!.detail.whyFailed!.text).toBe("(555) 010-4488's phone was set so the next text never arrives.");
    } finally {
      setTarget(null);
      await rx.close();
    }
  });

  it("a text still catches up if its timers were lost (a request settles whatever is due)", async () => {
    const saved = process.env.LOOKALYKE_TEXT_DELAY_SCALE;
    process.env.LOOKALYKE_TEXT_DELAY_SCALE = "1";
    const rx = await receiver();
    setTarget(`${rx.url}/late`);
    try {
      const created = ((await (await send([DANA], "Slow lane")).json()) as any).data;
      expect(created.status).toBe("queued");
      const real = srv.core.clock;
      srv.core.clock = () => Date.now() + 60_000; // a minute passes
      try {
        const got = ((await (await q(`/v1/messages/${created.id}`)).json()) as any).data;
        expect(got.status).toBe("delivered");
      } finally {
        srv.core.clock = real;
      }
      await waitFor(() => aboutMessage(rx, created.id).length >= 1, 3000);
      await new Promise((r) => setTimeout(r, 1200)); // the original timers fire and find nothing left to do
      expect(aboutMessage(rx, created.id)).toHaveLength(1);
    } finally {
      process.env.LOOKALYKE_TEXT_DELAY_SCALE = saved;
      setTarget(null);
      await rx.close();
    }
  });
});

describe("Make something happen: A customer texts back", () => {
  const trigger = () => srv.core.apps.get("quo")!.triggers!.find((t) => t.id === "text.inbound")!;

  it("is named exactly, and its hint starts with the app's name", () => {
    expect(trigger().label).toBe("A customer texts back");
    const hint = srv.core.withLk(srv.sandbox.id, "quo", (lk) => trigger().hint(lk));
    expect(hint.startsWith("Quo\u2009\u00b7\u2009to your business number")).toBe(true);
    const empty = srv.core.createSandbox({ name: "none" });
    expect(srv.core.withLk(empty.id, "quo", (lk) => trigger().hint(lk))).toBe("Quo\u2009\u00b7\u2009to your business number");
  });

  it("the first phone texts back 'Running 10 minutes late' through the same inbound path as the panel", async () => {
    const rx = await receiver();
    setTarget(`${rx.url}/trigger`);
    try {
      const first = phones()[0]!;
      const result = await srv.core.withLkAsync(srv.sandbox.id, "quo", async (lk) => trigger().run(lk, {}));
      expect(result.message).toContain("Running 10 minutes late");
      expect(result.message).toContain("Sent message.received to your app");
      const hit = await waitFor(() => rx.hits.find((h) => h.url === "/trigger"), 4000);
      expect(eventOf(hit).data.object).toMatchObject({ text: "Running 10 minutes late", from: `+1${first.number.replace(/\D/g, "")}`, direction: "incoming" });
      expect(signatureOk(hit, sandboxKey())).toBe(true);
      await waitFor(() => phoneAt(first.number).messages.at(-1)!.status === "Sent \u00b7 your app answered 200", 4000);
      expect(phoneAt(first.number).messages.at(-1)).toMatchObject({ from: "you", text: "Running 10 minutes late" });
    } finally {
      setTarget(null);
      await rx.close();
    }
  });

  it("takes a given phone and text, and says so when there is no webhook address", async () => {
    const result = await srv.core.withLkAsync(srv.sandbox.id, "quo", async (lk) => trigger().run(lk, { from: "(555) 010-2290", text: "On my way" }));
    expect(result.message).toContain("(555) 010-2290");
    expect(result.message).toContain("On my way");
    expect(result.message).toMatch(/No webhook address is set/);
    expect(phoneAt("(555) 010-2290").messages.at(-1)).toMatchObject({ from: "you", text: "On my way" });
    // a name works too, and an unknown number makes a phone
    const byName = await srv.core.withLkAsync(srv.sandbox.id, "quo", async (lk) => trigger().run(lk, { from: "pat" }));
    expect(byName.message).toContain("Pat");
    const fresh = await srv.core.withLkAsync(srv.sandbox.id, "quo", async (lk) => trigger().run(lk, { from: "+15550109090" }));
    expect(fresh.message).toContain("(555) 010-9090");
    const nobody = await srv.core.withLkAsync(srv.sandbox.id, "quo", async (lk) => trigger().run(lk, { from: "not a phone" }));
    expect(nobody.message).toMatch(/No customer's phone matches/);
    const empty = srv.core.createSandbox({ name: "none2" });
    const none = await srv.core.withLkAsync(empty.id, "quo", async (lk) => trigger().run(lk, {}));
    expect(none.message).toMatch(/no customer's phone yet/);
  });

  it("a webhook your app registered is enough to count as an address", async () => {
    const rx = await receiver();
    const reg = ((await (await q("/v1/webhooks/messages", { method: "POST", json: { url: `${rx.url}/reg`, events: ["message.received"] } })).json()) as any).data;
    try {
      const result = await srv.core.withLkAsync(srv.sandbox.id, "quo", async (lk) => trigger().run(lk, { text: "Hi from the trigger" }));
      expect(result.message).toContain("Sent message.received to your app");
      const hit = await waitFor(() => rx.hits.find((h) => h.url === "/reg"), 4000);
      expect(signatureOk(hit, reg.key)).toBe(true);
    } finally {
      await q(`/v1/webhooks/${reg.id}`, { method: "DELETE" });
      await rx.close();
    }
  });
});

describe("contacts", () => {
  it("creates, lists, fetches, changes and deletes contacts in Quo's shape", async () => {
    const res = await q("/v1/contacts", { method: "POST", json: { defaultFields: { firstName: "Dana", lastName: "Whitfield", company: "Whitfield Home", role: "Owner", phoneNumbers: [{ name: "Mobile", value: DANA }], emails: [{ name: "Home", value: "dana@example.com" }] }, externalId: "crm-1043", source: "crm" } });
    expect(res.status).toBe(201);
    const { data } = (await res.json()) as any;
    expect(data.id).toMatch(/^[0-9a-f]{24}$/);
    expect(data).toMatchObject({ externalId: "crm-1043", source: "crm", sourceUrl: null, customFields: [] });
    expect(data.defaultFields).toMatchObject({ firstName: "Dana", lastName: "Whitfield", company: "Whitfield Home", role: "Owner" });
    expect(data.defaultFields.phoneNumbers).toMatchObject([{ name: "Mobile", value: DANA }]);
    expect(data.defaultFields.phoneNumbers[0].id).toBeTruthy();
    expect(data.createdByUserId).toMatch(/^US/);
    expect(rows().find((r) => r.sentence === "Saved Dana Whitfield as a contact")).toBeTruthy();

    const defaults = ((await (await q("/v1/contacts", { method: "POST", json: { defaultFields: { firstName: "Ortega" } } })).json()) as any).data;
    expect(defaults.source).toBe("public-api");
    expect(defaults.defaultFields).toMatchObject({ lastName: null, company: null, role: null, emails: [], phoneNumbers: [] });

    const page = (await (await q("/v1/contacts?maxResults=1")).json()) as any;
    expect(page.totalItems).toBe(2);
    expect(page.data).toHaveLength(1);
    expect(typeof page.nextPageToken).toBe("string");
    const filtered = (await (await q("/v1/contacts?externalIds=crm-1043&sources[]=crm")).json()) as any;
    expect(filtered.data.map((c: any) => c.id)).toEqual([data.id]);

    expect(((await (await q(`/v1/contacts/${data.id}`)).json()) as any).data.id).toBe(data.id);
    // PATCH replaces: the emails, phone numbers and custom fields a request leaves out are removed from the contact.
    const kept = ((await (await q(`/v1/contacts/${data.id}`, { method: "PATCH", json: { defaultFields: { role: "Manager", phoneNumbers: [{ name: "Mobile", value: DANA }] } } })).json()) as any).data;
    expect(kept.defaultFields).toMatchObject({ role: "Manager", firstName: "Dana", company: "Whitfield Home", emails: [] });
    expect(kept.defaultFields.phoneNumbers).toMatchObject([{ name: "Mobile", value: DANA }]);
    const patched = ((await (await q(`/v1/contacts/${data.id}`, { method: "PATCH", json: { defaultFields: { role: "Owner" } } })).json()) as any).data;
    expect(patched.defaultFields).toMatchObject({ role: "Owner", firstName: "Dana", company: "Whitfield Home", emails: [], phoneNumbers: [] });
    expect(patched.customFields).toEqual([]);
    expect(patched.updatedAt >= patched.createdAt).toBe(true);
    expect(((await (await q(`/v1/contacts/${data.id}`)).json()) as any).data.defaultFields.phoneNumbers).toEqual([]);

    expect((await q(`/v1/contacts/${data.id}`, { method: "DELETE" })).status).toBe(204);
    const gone = await q(`/v1/contacts/${data.id}`);
    expect(gone.status).toBe(404);
    expect(await gone.json()).toMatchObject({ code: "0800404" });
    // Contacts and users page up to 50 at a time; messages and calls up to 100.
    const tooMany = await q("/v1/contacts?maxResults=51");
    expect(tooMany.status).toBe(400);
    expect(await tooMany.json()).toMatchObject({ code: "0800400", errors: [{ path: "/maxResults" }] });
    expect((await q("/v1/contacts?maxResults=50")).status).toBe(200);
    expect((await q(`/v1/contacts/${data.id}`, { method: "PATCH", json: {} })).status).toBe(404);
  });

  it("refuses a contact without defaultFields.firstName, a duplicate externalId, and bad fields", async () => {
    const missing = await q("/v1/contacts", { method: "POST", json: {} });
    expect(missing.status).toBe(400);
    expect(((await missing.json()) as any).errors[0].path).toBe("/defaultFields");
    const noFirst = await q("/v1/contacts", { method: "POST", json: { defaultFields: { lastName: "X" } } });
    expect(((await noFirst.json()) as any).errors[0].path).toBe("/defaultFields/firstName");
    const bad = await q("/v1/contacts", { method: "POST", json: { defaultFields: { firstName: "A", phoneNumbers: [{ value: "1" }] }, sourceUrl: "nope" } });
    expect(bad.status).toBe(400);
    expect(((await bad.json()) as any).errors.map((e: any) => e.path)).toEqual(expect.arrayContaining(["/defaultFields/phoneNumbers/0/name", "/sourceUrl"]));
    await q("/v1/contacts", { method: "POST", json: { defaultFields: { firstName: "One" }, externalId: "dup" } });
    const dup = await q("/v1/contacts", { method: "POST", json: { defaultFields: { firstName: "Two" }, externalId: "dup" } });
    expect(dup.status).toBe(409);
    expect(await dup.json()).toMatchObject({ code: "0800409", title: "Conflict" });
  });
});

describe("calls and users", () => {
  it("the call list is empty and asks for what Quo asks for; users list the owner", async () => {
    const list = (await (await q(`/v1/calls?phoneNumberId=${numberId}&participants=${encodeURIComponent(DANA)}`)).json()) as any;
    expect(list).toEqual({ data: [], totalItems: 0, nextPageToken: null });
    expect((await q("/v1/calls")).status).toBe(400);
    expect((await q(`/v1/calls?phoneNumberId=${numberId}&participants=%2B15550000001&participants=%2B15550000002`)).status).toBe(400);
    expect((await q("/v1/calls/AC123")).status).toBe(404);
    const users = (await (await q("/v1/users")).json()) as any;
    expect(users.totalItems).toBe(1);
    expect(users.data[0]).toMatchObject({ role: "owner" });
    expect((await q("/v1/users?maxResults=50")).status).toBe(200);
    const tooMany = await q("/v1/users?maxResults=100");
    expect(tooMany.status).toBe(400);
    expect(await tooMany.json()).toMatchObject({ code: "1100400" });
    expect((await q(`/v1/calls?phoneNumberId=${numberId}&participants=${encodeURIComponent(DANA)}&maxResults=100`)).status).toBe(200);
    expect(((await (await q(`/v1/users/${users.data[0].id}`)).json()) as any).data.id).toBe(users.data[0].id);
  });
});

describe("busy spring week, and the two phones", () => {
  it("fills the phone, and Quo and Twilio together have 6 texts waiting for a reply", async () => {
    const sb = srv.core.createSandbox({ name: "busy" });
    srv.core.store.setActiveSeed(sb.id, "busy-spring-week");
    const list = phones(sb.id);
    expect(list.map((p) => p.number)).toEqual(["(555) 010-4471", "(555) 010-2290", "(555) 010-8812", "(555) 010-3367"]);
    expect(list.map((p) => p.name)).toEqual(["Dana Whitfield", "Ortega Landscaping", "(555) 010-8812", "Maple Ridge HOA"]);
    const [dana, ortega, nobody, hoa] = list as [PhoneDto, PhoneDto, PhoneDto, PhoneDto];
    expect(dana.messages.map((m) => [m.from, m.text ?? m.attachment?.name])).toEqual([
      ["app", "Hi Dana, thanks for booking with Maple Crew!"],
      ["app", "Reply YES to confirm Tuesday at 9 AM."],
      ["you", "YES"],
      ["app", "Great, you are confirmed for Tuesday at 9 AM. See you then!"],
      ["you", "gate.jpg"],
      ["you", "Gate code is 4512. The dog is friendly."],
      ["app", "Thanks! Your crew is about 15 minutes away."],
    ]);
    expect(dana.messages[4]!.attachment).toEqual({ name: "gate.jpg", size: "1.2 MB" });
    expect(dana.messages.filter((m) => m.from === "app").every((m) => m.status === "Delivered")).toBe(true);
    expect(dana.messages.filter((m) => m.from === "you").every((m) => m.status === "Sent \u00b7 your app answered 200")).toBe(true);
    expect(nobody.optedOut).toBe(true);
    expect(nobody.messages.map((m) => m.text)).toEqual(["Maple Crew: your estimate is ready. Reply STOP to opt out.", "STOP"]);
    expect(ortega.unread && hoa.unread && dana.unread && !nobody.unread).toBe(true);

    const waiting = (appId: "quo" | "twilio") => srv.core.withLk(sb.id, appId, (lk) => (srv.core.apps.get(appId)!.phone as PhonePanel).list(lk)).filter((p) => p.unread && p.messages.at(-1)!.from === "app").length;
    expect(waiting("quo") + waiting("twilio")).toBe(6);

    // the texts are in the account's log, newest first, and the phone is opted out for real
    const key = sb.secretKey;
    const get = async (path: string) => (await fetch(`${srv.url}/quo${path}`, { headers: { authorization: key } })).json() as Promise<any>;
    const nums = (await get("/v1/phone-numbers")).data;
    expect(nums[0].id).not.toBe(numberId); // each sandbox has its own ids
    const log = await get(`/v1/messages?phoneNumberId=${nums[0].id}&participants=${encodeURIComponent(DANA)}&maxResults=100`);
    expect(log.totalItems).toBe(7);
    expect(log.data[0].text).toBe("Thanks! Your crew is about 15 minutes away.");
    expect(log.data[0]).toMatchObject({ direction: "outgoing", status: "delivered" });
    expect(log.data.at(-1).text).toBe("Hi Dana, thanks for booking with Maple Crew!");
    expect(log.data.find((m: any) => m.text === "")?.media[0]).toMatchObject({ type: "image/jpeg" });
    const refused = await fetch(`${srv.url}/quo/v1/messages`, { method: "POST", headers: { authorization: key, "content-type": "application/json" }, body: JSON.stringify({ content: "ping", from: BUSINESS, to: ["+15550108812"] }) });
    expect(refused.status).toBe(400);

    // repeatable
    const again = srv.core.createSandbox({ name: "busy again" });
    srv.core.store.setActiveSeed(again.id, "busy-spring-week");
    expect(phones(again.id).map((p) => p.messages.map((m) => m.text ?? m.attachment?.name))).toEqual(list.map((p) => p.messages.map((m) => m.text ?? m.attachment?.name)));
  });

  it("each app keeps its own phones in its own state", () => {
    const sb = srv.core.createSandbox({ name: "split" });
    srv.core.withLk(sb.id, "twilio", (lk) => (srv.core.apps.get("twilio")!.phone as PhonePanel).add(lk, { number: "(555) 010-5151", name: "Only on Twilio" }));
    expect(phones(sb.id)).toEqual([]);
    expect(srv.core.withLk(sb.id, "twilio", (lk) => (srv.core.apps.get("twilio")!.phone as PhonePanel).list(lk)).map((p) => p.name)).toEqual(["Only on Twilio"]);
    expect(srv.core.apps.get("quo")!.phone!.businessNumber).toBe("(555) 010-0100");
    expect(srv.core.apps.get("twilio")!.phone!.businessNumber).toBe("(555) 010-0199");
    expect(display(BUSINESS)).toBe("(555) 010-0100");
  });

  it("falls back to a sentence for a request nobody described", () => {
    const def = srv.core.apps.get("quo")!;
    const lk = {} as any;
    const base = { query: new URLSearchParams(), body: null, response: null, tookMs: 1, lk };
    expect(def.describe!({ ...base, method: "GET", path: "/v1/messages", status: 200 })).toMatchObject({ sentence: "Your app asked Quo about texts" });
    expect(def.describe!({ ...base, method: "POST", path: "/v1/contacts", status: 400 })).toMatchObject({ sentence: "Quo turned down a request about contacts (400)" });
  });
});
