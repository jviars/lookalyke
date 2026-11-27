/** Quo's current API (Quo-Api-Version 2026-03-30), next to the legacy v1 that quo.test.ts covers. */
import { Webhook } from "svix";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { PhonePanel } from "../../src/define-app.js";
import type { RunningServer } from "../../src/index.js";
import { receiver, startTestServer, waitFor } from "../helpers.js";

let srv: RunningServer;
let prevScale: string | undefined;
let numberId: string;

const DANA = "+15550104471";

beforeAll(async () => {
  prevScale = process.env.LOOKALYKE_TEXT_DELAY_SCALE;
  process.env.LOOKALYKE_TEXT_DELAY_SCALE = "0.05";
  srv = await startTestServer();
  numberId = ((await (await q("/phone-numbers")).json()) as any).data[0].id;
});
afterAll(async () => {
  if (prevScale === undefined) delete process.env.LOOKALYKE_TEXT_DELAY_SCALE;
  else process.env.LOOKALYKE_TEXT_DELAY_SCALE = prevScale;
  await srv.stop();
});

/** The key bare in Authorization, and the version header the current API needs on every request. */
const q = (path: string, init: RequestInit & { json?: unknown; version?: string | null } = {}) => {
  const headers = new Headers(init.headers);
  headers.set("authorization", srv.sandbox.secretKey);
  if (init.version !== null) headers.set("quo-api-version", init.version ?? "2026-03-30");
  let body = init.body;
  if (init.json !== undefined) {
    body = JSON.stringify(init.json);
    headers.set("content-type", "application/json");
  }
  return fetch(`${srv.url}/quo${path}`, { ...init, headers, body });
};
const body = async (res: Response) => (await res.json()) as any;
const send = (to: string[], content: string, extra: Record<string, unknown> = {}) => q("/messages", { method: "POST", json: { content, from: numberId, to, ...extra } });
const panel = (): PhonePanel => srv.core.apps.get("quo")!.phone!;
const phoneAt = (display: string) => srv.core.withLk(srv.sandbox.id, "quo", (lk) => panel().list(lk)).find((p) => p.number === display)!;
const addPhone = (number: string, name?: string) => srv.core.withLk(srv.sandbox.id, "quo", (lk) => panel().add(lk, { number, name }));
const setPhone = (id: string, patch: Parameters<PhonePanel["update"]>[2]) => srv.core.withLk(srv.sandbox.id, "quo", (lk) => panel().update(lk, id, patch));
const reply = (id: string, input: { text?: string }) => srv.core.withLkAsync(srv.sandbox.id, "quo", async (lk) => panel().send(lk, id, input));
const rows = () => srv.core.activity(srv.sandbox.id, { appId: "quo" });
type Hit = { headers: Record<string, string | string[] | undefined>; body: string; url: string };
const eventOf = (h: Hit) => JSON.parse(h.body) as any;
/** Quo's recommended check: the svix library with the whsec_ key, over the raw body. */
const verified = (h: Hit, key: string) => {
  try {
    new Webhook(key).verify(h.body, { "webhook-id": String(h.headers["webhook-id"]), "webhook-timestamp": String(h.headers["webhook-timestamp"]), "webhook-signature": String(h.headers["webhook-signature"]) });
    return true;
  } catch {
    return false;
  }
};
const makeHook = async (url: string, events = ["message.received", "message.delivered", "message.failed", "message.undelivered"]) => {
  const res = await q("/webhooks", { method: "POST", json: { url, events, resourceIds: [numberId], label: "my app" } });
  expect(res.status).toBe(201);
  return (await body(res)).data as { id: string; key: string };
};

describe("the version header and the current error format", () => {
  it("every request needs Quo-Api-Version 2026-03-30; without it Quo answers 400 and Activity says why", async () => {
    const none = await q("/phone-numbers", { version: null });
    expect(none.status).toBe(400);
    const err = await body(none);
    expect(err).toMatchObject({ title: "Bad Request", docs: "https://quo.com/docs", errors: [{ path: "/header/Quo-Api-Version" }] });
    expect(err.code).toBeUndefined(); // the current API has no code or status in its errors
    expect((await q("/phone-numbers", { version: "2025-01-01" })).status).toBe(400);
    expect(rows().some((r) => r.sentence === "Quo refused a request without the Quo-Api-Version header (send 2026-03-30)" && r.attention)).toBe(true);
    // v1 needs no header
    expect((await q("/v1/phone-numbers", { version: null })).status).toBe(200);
  });

  it("a missing or wrong key is still 401", async () => {
    expect((await fetch(`${srv.url}/quo/phone-numbers`, { headers: { "quo-api-version": "2026-03-30" } })).status).toBe(401);
  });
});

describe("numbers and people", () => {
  it("lists the business number in the current shape, pages with limit and after, and filters by phoneNumber", async () => {
    const page = await body(await q("/phone-numbers?limit=50"));
    expect(page.nextCursor).toBeNull();
    expect(page.data).toHaveLength(1);
    expect(page.data[0]).toMatchObject({ id: numberId, name: "Maple Crew", phoneNumber: "+15550100100", formattedNumber: "(555) 010-0100" });
    expect(page.data[0].number).toBeUndefined();
    expect(page.data[0].restrictions).toBeUndefined();
    expect((await body(await q("/phone-numbers?include=restrictions"))).data[0].restrictions.messaging.US).toBe("unrestricted");
    expect((await body(await q("/phone-numbers?phoneNumber=%2B15550109999"))).data).toEqual([]);
    const tooMany = await q("/phone-numbers?limit=51");
    expect(tooMany.status).toBe(400);
    expect((await body(tooMany)).errors[0].path).toBe("/query/limit");
    expect((await q(`/phone-numbers/${numberId}`)).status).toBe(200);
    expect((await q("/phone-numbers/PNnope")).status).toBe(404);
  });

  it("lists the people on the number and in the workspace", async () => {
    const members = await body(await q(`/phone-numbers/${numberId}/users?limit=50`));
    expect(members.data).toEqual([expect.objectContaining({ email: "crew@example.com", firstName: "Maple", lastName: "Crew", role: "owner" })]);
    expect(members.data[0].id).toMatch(/^US/);
    expect((await q("/phone-numbers/PNnope/users")).status).toBe(404);
    const users = await body(await q("/users"));
    expect(users.data[0]).toMatchObject({ id: members.data[0].id, email: "crew@example.com" });
    expect((await q(`/users/${members.data[0].id}`)).status).toBe(200);
  });
});

describe("texts", () => {
  it("sends a text from the number's id: 202 queued, then delivered, and the same text shows in v1 too", async () => {
    const res = await send([DANA], "Crew is on the way", { inboxStatus: "done" });
    expect(res.status).toBe(202);
    const m = (await body(res)).data;
    expect(m).toMatchObject({ to: [DANA], from: "+15550100100", text: "Crew is on the way", phoneNumberId: numberId, direction: "outgoing", status: "queued", media: [] });
    expect(m.id).toMatch(/^AC/);
    const done = async () => (await body(await q(`/messages/${m.id}`))).data.status === "delivered";
    const end = Date.now() + 4000;
    while (!(await done())) {
      if (Date.now() > end) throw new Error("never delivered");
      await new Promise((r) => setTimeout(r, 20));
    }
    expect((await q(`/v1/messages/${m.id}`, { version: null })).status).toBe(200);
  });

  it("lists texts newest first with filters, and pages through them", async () => {
    const start = new Date().toISOString();
    await new Promise((r) => setTimeout(r, 5));
    for (const n of ["one", "two", "three"]) await send(["+15550107001"], `Page ${n}`);
    const since = encodeURIComponent(start);
    const first = await body(await q(`/messages?phoneNumberId=${numberId}&createdAt%5Bgt%5D=${since}&limit=2`));
    expect(first.data.map((x: any) => x.text)).toEqual(["Page three", "Page two"]);
    expect(first.nextCursor).toBeTruthy();
    const second = await body(await q(`/messages?phoneNumberId=${numberId}&createdAt%5Bgt%5D=${since}&limit=2&after=${first.nextCursor}`));
    expect(second.data.map((x: any) => x.text)).toEqual(["Page one"]);
    expect(second.nextCursor).toBeNull();
    expect((await body(await q(`/messages?to=%2B15550107001&direction=outgoing`))).data).toHaveLength(3);
    expect((await q("/messages?phoneNumberId=PNnope")).status).toBe(404);
    expect((await q("/messages?after=garbage")).status).toBe(400);
  });

  it("refuses in the current format: the field at fault, and Quo's named refusals in the title", async () => {
    const missing = await q("/messages", { method: "POST", json: { from: numberId, to: [DANA] } });
    expect(missing.status).toBe(400);
    expect(await body(missing)).toMatchObject({ title: "Bad Request", errors: [{ path: "/body/content" }] });
    const e164 = await q("/messages", { method: "POST", json: { content: "hi", from: "+15550100100", to: [DANA] } });
    expect((await body(e164)).errors[0].path).toBe("/body/from"); // the current API takes the number's id only
    expect(await body(await send(["+15550100100"], "to myself"))).toMatchObject({ title: "Invalid `to` Phone Number", message: "At least one recipient in `to` is invalid" });
    expect(await body(await send(["+442071838750"], "abroad"))).toMatchObject({ title: "International Messaging Not Allowed" });
    const stranger = await send([DANA], "as someone else", { senderUserId: "USsomeoneelse" });
    expect(stranger.status).toBe(403);
    expect(await body(stranger)).toMatchObject({ title: "Not Phone Number User" });

    const number = "+15550108812";
    await send([number], "Reply STOP to opt out.");
    await reply(phoneAt("(555) 010-8812").id, { text: "STOP" });
    const opted = await send([number], "Still there?");
    expect(opted.status).toBe(400);
    expect(await body(opted)).toEqual({ title: "User Opted Out", message: "User has opted out of receiving messages", docs: "https://quo.com/docs" });
  });

  it("calls are not simulated: an empty list in the current shape, and 404 for a call id", async () => {
    expect(await body(await q(`/calls?phoneNumberId=${numberId}&createdAt%5Bgte%5D=2026-01-01T00:00:00.000Z&include=summary,voicemail&limit=50`))).toEqual({ data: [], nextCursor: null });
    expect((await q("/calls/ACabc?include=summary,voicemail")).status).toBe(404);
    expect((await q("/calls?include=transcript")).status).toBe(400);
  });
});

describe("webhooks", () => {
  it("makes, lists, changes, rotates and deletes webhooks: numeric ids, a whsec_ key shown once", async () => {
    const made = await q("/webhooks", { method: "POST", json: { url: "https://example.test/hook", events: ["message.received"], resourceIds: [numberId], label: "Crewtavo" } });
    expect(made.status).toBe(201);
    const w = (await body(made)).data;
    expect(w.id).toMatch(/^[0-9]+$/);
    expect(w.key).toMatch(/^whsec_[A-Za-z0-9+/]+=*$/);
    expect(w).toMatchObject({ url: "https://example.test/hook", events: ["message.received"], resourceIds: [numberId], label: "Crewtavo", status: "enabled", apiVersion: "2026-03-30" });
    const listed = (await body(await q("/webhooks"))).data;
    expect(listed.find((x: any) => x.id === w.id)).toMatchObject({ url: "https://example.test/hook" });
    expect(listed.find((x: any) => x.id === w.id).key).toBeUndefined();
    // the legacy list doesn't show it
    expect((await body(await q("/v1/webhooks", { version: null }))).data.some((x: any) => x.url === "https://example.test/hook")).toBe(false);

    const changed = await q(`/webhooks/${w.id}`, { method: "PATCH", json: { url: "https://example.test/moved", events: ["message.received", "call.completed"], status: "enabled" } });
    expect(changed.status).toBe(200);
    expect((await body(changed)).data).toMatchObject({ url: "https://example.test/moved", events: ["message.received", "call.completed"] });
    const rotated = (await body(await q(`/webhooks/${w.id}/rotate`, { method: "POST" }))).data.key;
    expect(rotated).toMatch(/^whsec_/);
    expect(rotated).not.toBe(w.key);

    expect((await q(`/webhooks/${w.id}`, { method: "DELETE" })).status).toBe(204);
    expect((await q(`/webhooks/${w.id}`)).status).toBe(404);
    expect((await q(`/webhooks/${w.id}`, { method: "DELETE" })).status).toBe(404);
    expect((await q("/webhooks/WHabc")).status).toBe(400);
  });

  it("checks what it is given", async () => {
    const bad = async (json: unknown, path: string) => {
      const res = await q("/webhooks", { method: "POST", json });
      expect(res.status).toBe(400);
      expect((await body(res)).errors[0].path).toBe(path);
    };
    await bad({ events: ["message.received"] }, "/body/url");
    await bad({ url: "https://example.test", events: [] }, "/body/events");
    await bad({ url: "https://example.test", events: ["message.sent"] }, "/body/events/0");
    await bad({ url: "https://example.test", events: ["message.received"], resourceIds: ["PNnotours"] }, "/body/resourceIds");
  });

  it("a customer's reply is message.received in the 2026-03-30 shape, signed so svix verifies it", async () => {
    const rx = await receiver();
    try {
      const w = await makeHook(`${rx.url}/quo`);
      const phone = addPhone("+15550104472", "Sam Ortiz");
      await reply(phone.id, { text: "Running 10 minutes late" });
      const hit = (await waitFor(() => rx.hits.find((h) => eventOf(h).type === "message.received"), 4000)) as Hit;
      const event = eventOf(hit);
      expect(event).toMatchObject({ apiVersion: "2026-03-30", type: "message.received", data: { resource: { direction: "incoming", text: "Running 10 minutes late", status: "received", media: [] }, context: { phoneNumberId: numberId, senderIdentifier: "+15550104472", recipientIdentifiers: ["+15550100100"], contacts: { ids: [], lookupStatus: "none" } }, links: { quo: null } } });
      expect(event.data.resource.id).toMatch(/^AC/);
      expect(event.data.context.orgId).toMatch(/^OR/);
      expect(hit.headers["openphone-signature"]).toBeUndefined();
      expect(verified(hit, w.key)).toBe(true);
      expect(verified({ ...hit, body: hit.body.replace("late", "early") }, w.key)).toBe(false);
      await q(`/webhooks/${w.id}`, { method: "DELETE" });
    } finally {
      await rx.close();
    }
  });

  it("a delivered text is message.delivered, and an undelivered one is message.undelivered with an errorCode", async () => {
    const rx = await receiver();
    try {
      const w = await makeHook(`${rx.url}/quo`);
      const ok = (await body(await send([DANA], "Delivered one"))).data;
      const delivered = (await waitFor(() => rx.hits.find((h) => eventOf(h).data.resource.id === ok.id), 4000)) as Hit;
      expect(eventOf(delivered)).toMatchObject({ type: "message.delivered", data: { resource: { status: "delivered", direction: "outgoing" }, context: { recipientIdentifiers: [DANA] } } });
      expect(verified(delivered, w.key)).toBe(true);

      const id = addPhone("+15550104499", "Dana Whitfield").id;
      setPhone(id, { nextOutcome: "fails" });
      const bad = (await body(await send(["+15550104499"], "Will this arrive?"))).data;
      const undelivered = (await waitFor(() => rx.hits.find((h) => eventOf(h).data.resource.id === bad.id), 4000)) as Hit;
      expect(eventOf(undelivered)).toMatchObject({ type: "message.undelivered", data: { resource: { status: "undelivered", errorCode: "30003" } } });
      await q(`/webhooks/${w.id}`, { method: "DELETE" });
    } finally {
      await rx.close();
    }
  });

  it("a disabled webhook, or one for other events, gets nothing", async () => {
    const rx = await receiver();
    try {
      const off = await makeHook(`${rx.url}/off`);
      await q(`/webhooks/${off.id}`, { method: "PATCH", json: { status: "disabled" } });
      const calls = await makeHook(`${rx.url}/calls`, ["call.completed"]);
      const on = await makeHook(`${rx.url}/on`);
      const m = (await body(await send([DANA], "Only one hears this"))).data;
      await waitFor(() => rx.hits.find((h) => h.url === "/on" && eventOf(h).data.resource.id === m.id), 4000);
      await new Promise((r) => setTimeout(r, 100));
      expect(rx.hits.filter((h) => h.url !== "/on")).toEqual([]);
      for (const w of [off, calls, on]) await q(`/webhooks/${w.id}`, { method: "DELETE" });
    } finally {
      await rx.close();
    }
  });

  it("a test event sends Quo's fixed sample, signed, and answers with it", async () => {
    const rx = await receiver();
    try {
      const w = await makeHook(`${rx.url}/quo`);
      const res = await q(`/webhooks/${w.id}/events/test`, { method: "POST", json: { eventType: "message.received" } });
      expect(res.status).toBe(200);
      const event = await body(res);
      expect(event).toMatchObject({ id: "2abcDEFghiJKLmnoPQRstu45", apiVersion: "2026-03-30", type: "message.received", data: { context: { phoneNumberId: "PN123" } } });
      const hit = (await waitFor(() => rx.hits[0], 4000)) as Hit;
      expect(eventOf(hit)).toEqual(event);
      expect(verified(hit, w.key)).toBe(true);
      expect((await q(`/webhooks/${w.id}/events/test`, { method: "POST", json: { eventType: "nope" } })).status).toBe(400);
      await q(`/webhooks/${w.id}`, { method: "DELETE" });
    } finally {
      await rx.close();
    }
  });
});
