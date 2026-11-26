import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Resend } from "resend";
import { Webhook } from "svix";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import resendApp from "../../src/apps/resend/index.js";
import { dropEmulators } from "../../src/emulate-adapter.js";
import { receiver, startTestServer, waitFor } from "../helpers.js";
import type { RunningServer } from "../../src/index.js";

let srv: RunningServer;
let resend: Resend;
const base = () => `${srv.url}/resend`;
const key = () => srv.sandbox.secretKey;
const rows = () => srv.core.activity(srv.sandbox.id, { appId: "resend" });
const sentences = () => rows().map((r) => r.sentence);
const secret = () => srv.core.store.webhookConfig(srv.sandbox.id, "resend").secret;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const call = (p: string, init: RequestInit & { json?: unknown; token?: string; noAuth?: boolean } = {}) => {
  const headers = new Headers(init.headers);
  if (!init.noAuth) headers.set("authorization", `Bearer ${init.token ?? key()}`);
  if (init.json !== undefined) headers.set("content-type", "application/json");
  return fetch(`${base()}${p}`, { ...init, headers, body: init.json !== undefined ? JSON.stringify(init.json) : init.body });
};
const jcall = async (p: string, init: Parameters<typeof call>[1] = {}) => {
  const r = await call(p, init);
  const text = await r.text();
  return { status: r.status, headers: r.headers, json: text ? JSON.parse(text) : null };
};

/** The test inbox, as the dashboard reads it. */
const inbox = () => srv.core.withLk(srv.sandbox.id, "resend", (lk) => resendApp.inbox!.list(lk));
const data = () => srv.core.withLk(srv.sandbox.id, "resend", (lk) => resendApp.data!.collections(lk));
const trigger = (id: string) => resendApp.triggers!.find((t) => t.id === id)!.run;
const runTrigger = (id: string, params: Record<string, string | undefined> = {}) => srv.core.withLkAsync(srv.sandbox.id, "resend", async (lk) => trigger(id)(lk, params));
const hint = (id: string) => srv.core.withLk(srv.sandbox.id, "resend", (lk) => resendApp.triggers!.find((t) => t.id === id)!.hint(lk));

/** Webhooks outlive a test (they live in the sandbox) and their receivers do not: delete them so nothing retries into a closed port. */
async function clearHooks() {
  const all = await jcall("/webhooks?limit=100");
  for (const h of all.json?.data ?? []) await call(`/webhooks/${h.id}`, { method: "DELETE" });
  srv.core.store.setWebhookTarget(srv.sandbox.id, "resend", null);
}

beforeAll(async () => {
  srv = await startTestServer({ apps: ["resend"] });
  resend = new Resend(key(), { baseUrl: base() });
});
afterEach(async () => {
  await clearHooks();
});
afterAll(async () => {
  await waitFor(() => srv.core.store.listDeliveries(srv.sandbox.id, { limit: 500 }).every((d) => d.state !== "pending"), 3000).catch(() => {});
  await srv.stop();
});

describe("Resend: keys and errors in Resend's own shape", () => {
  it("no key at all is a 401 missing_api_key", async () => {
    const r = await jcall("/emails", { noAuth: true });
    expect(r.status).toBe(401);
    expect(r.json).toEqual({ statusCode: 401, name: "missing_api_key", message: expect.stringContaining("Missing API key") });
  });

  it("a wrong key is a validation error in both raw responses and the SDK", async () => {
    const r = await jcall("/emails", { token: "lk_secret_deadbeefdeadbeef" });
    expect(r.status).toBe(400);
    expect(r.json).toEqual({ statusCode: 400, name: "validation_error", message: expect.stringContaining("API key is invalid") });
    const bad = new Resend("re_nope", { baseUrl: base() });
    const { data: none, error } = await bad.emails.send({ from: "a@b.co", to: "c@d.co", subject: "x", text: "x" });
    expect(none).toBeNull();
    expect(error).toMatchObject({ name: "validation_error", statusCode: 400 });
  });

  it("answers rate-limit headers in Resend's shape (shown, not enforced)", async () => {
    const r = await jcall("/emails");
    expect(r.headers.get("ratelimit-limit")).toBe("10");
    expect(r.headers.get("ratelimit-remaining")).toBe("9");
    expect(r.headers.get("ratelimit-reset")).toBe("1");
  });

  it("an unknown route is Resend's not_found, and Activity marks it", async () => {
    const r = await jcall("/templates");
    expect(r.status).toBe(404);
    expect(r.json).toEqual({ statusCode: 404, name: "not_found", message: "The requested endpoint does not exist." });
    const row = rows()[0]!;
    expect(row.attention).toBe(true);
    expect(row.sentence).toBe("Your app asked Resend for something this fake does not have");
  });

  it("Break things: Errors answers the chosen status in Resend's shape; Down drops the connection", async () => {
    srv.core.setBehavior(srv.sandbox.id, "resend", { mode: "errors", errorStatus: 429 });
    try {
      const r = await jcall("/emails");
      expect(r.status).toBe(429);
      expect(r.json).toMatchObject({ statusCode: 429, name: "rate_limit_exceeded" });
      expect(r.headers.get("retry-after")).toBe("1");
      const { error } = await resend.emails.send({ from: "a@b.co", to: "c@d.co", subject: "x", text: "x" });
      expect(error).toMatchObject({ name: "rate_limit_exceeded", statusCode: 429 });
      srv.core.setBehavior(srv.sandbox.id, "resend", { mode: "errors", errorStatus: 500 });
      expect((await jcall("/emails")).json).toMatchObject({ statusCode: 500, name: "application_error" });
      srv.core.setBehavior(srv.sandbox.id, "resend", { mode: "errors", errorStatus: 401 });
      expect((await jcall("/emails")).json).toMatchObject({ statusCode: 401, name: "validation_error" });
      srv.core.setBehavior(srv.sandbox.id, "resend", { mode: "down" });
      await expect(call("/emails")).rejects.toThrow();
      const refused = rows().find((r) => r.status.text === "Refused");
      expect(refused?.sentence).toBe("Resend is set to Down, so a request was turned away");
    } finally {
      srv.core.setBehavior(srv.sandbox.id, "resend", { mode: "normal" });
    }
    expect((await call("/emails")).status).toBe(200);
  });
});

describe("Resend: sending through the official SDK", () => {
  it("sends an email and Resend answers with just an id", async () => {
    const { data: sent, error } = await resend.emails.send({ from: "Maple Crew <hello@maplecrew.example>", to: ["dana@example.com"], subject: "Your invoice is ready", html: "<p>Hi Dana, invoice <b>#1043</b> is ready.</p>", text: "Hi Dana, invoice #1043 is ready." });
    expect(error).toBeNull();
    expect(sent).toEqual({ id: expect.stringMatching(UUID) });
    expect(sentences()).toContain('Sent "Your invoice is ready" to dana@example.com');
    const row = rows().find((r) => r.sentence === 'Sent "Your invoice is ready" to dana@example.com')!;
    expect(row.title).toBe("Send email");
    expect(row.tag).toBe("email");
    expect(row.status.text).toBe("200");
  });

  it("any from-address works, and the email reads back with its last_event", async () => {
    const { data: sent } = await resend.emails.send({
      from: "Whoever <nobody@never-verified.example>",
      to: "ortega@example.com",
      cc: ["dana@example.com"],
      bcc: "audit@example.com",
      replyTo: "support@maplecrew.example",
      subject: "Visit confirmed",
      html: "<p>Tuesday, 9 to 11.</p>",
      tags: [{ name: "category", value: "confirm_email" }],
      headers: { "X-Entity-Ref-ID": "123" },
    });
    const { data: got } = await resend.emails.get(sent!.id);
    expect(got).toMatchObject({
      object: "email",
      id: sent!.id,
      from: "Whoever <nobody@never-verified.example>",
      to: ["ortega@example.com"],
      cc: ["dana@example.com"],
      bcc: ["audit@example.com"],
      reply_to: ["support@maplecrew.example"],
      subject: "Visit confirmed",
      html: "<p>Tuesday, 9 to 11.</p>",
      text: null,
      last_event: "delivered",
      scheduled_at: null,
      tags: [{ name: "category", value: "confirm_email" }],
    });
    expect((got as any).created_at).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\.\d+\+00$/);
    expect((got as any).message_id).toMatch(/^<.+@.+>$/);
  });

  it("lists emails newest first, with pages by id", async () => {
    const ids: string[] = [];
    for (const n of [1, 2, 3]) ids.push((await resend.emails.send({ from: "a@b.co", to: `page${n}@example.com`, subject: `Page ${n}`, text: "x" })).data!.id);
    const { data: first } = await resend.emails.list({ limit: 2 });
    expect(first).toMatchObject({ object: "list", has_more: true });
    expect(first!.data.map((e) => e.id)).toEqual([ids[2], ids[1]]);
    expect(first!.data[0]).toMatchObject({ subject: "Page 3", last_event: "delivered", to: ["page3@example.com"] });
    const { data: next } = await resend.emails.list({ limit: 2, after: ids[1]! });
    expect(next!.data[0]!.id).toBe(ids[0]);
    const { data: back } = await resend.emails.list({ limit: 1, before: ids[0]! });
    expect(back!.data.map((e) => e.id)).toEqual([ids[1]]);
    expect(sentences()).toContain("Listed 2 sent emails (more on the next page)");
  });

  it("refuses a bad send in Resend's words", async () => {
    const send = (body: Record<string, unknown>) => jcall("/emails", { method: "POST", json: body });
    expect((await send({ from: "a@b.co", subject: "x", text: "x" })).json).toEqual({ statusCode: 422, name: "missing_required_field", message: "Missing `to` field." });
    expect((await send({ to: "a@b.co", subject: "x", text: "x" })).json).toMatchObject({ name: "missing_required_field", message: "Missing `from` field." });
    expect((await send({ from: "a@b.co", to: "c@d.co", text: "x" })).json).toMatchObject({ name: "missing_required_field", message: "Missing `subject` field." });
    const badFrom = await send({ from: "not an address", to: "c@d.co", subject: "x", text: "x" });
    expect(badFrom.status).toBe(422);
    expect(badFrom.json).toMatchObject({ name: "validation_error", message: expect.stringContaining("Invalid `from` field") });
    const badTo = await send({ from: "a@b.co", to: ["fine@d.co", "broken"], subject: "x", text: "x" });
    expect(badTo.json).toMatchObject({ statusCode: 422, name: "validation_error", message: expect.stringContaining("Invalid `to` field") });
    expect((await send({ from: "a@b.co", to: "c@d.co", subject: "x" })).json).toMatchObject({ name: "missing_required_field", message: "Missing `html` or `text` field." });
    expect((await send({ from: "a@b.co", to: "c@d.co", subject: "x", text: "x", tags: [{ name: "bad name", value: "v" }] })).json.name).toBe("validation_error");
    expect((await send({ from: "a@b.co", to: "c@d.co", subject: "x", text: "x", attachments: [{ filename: "a.txt" }] })).json.name).toBe("invalid_attachment");
    const { error } = await resend.emails.send({ from: "a@b.co", to: [], subject: "x", text: "x" });
    expect(error).toMatchObject({ name: "missing_required_field", statusCode: 422 });
    expect(sentences()[0]).toMatch(/^Couldn't send "x": Missing `to` field\. \(Resend answered 422\)$/);
  });

  it("an unknown id is a 404; a badly formed one is invalid_parameter", async () => {
    const missing = await resend.emails.get("11111111-2222-4333-8444-555555555555");
    expect(missing.error).toMatchObject({ name: "not_found", statusCode: 404, message: "Email not found" });
    const bad = await resend.emails.get("not-a-uuid");
    expect(bad.error).toMatchObject({ name: "invalid_parameter", statusCode: 422 });
  });

  it("keeps attachments and lists them", async () => {
    const pdf = Buffer.from("%PDF-1.4 invoice").toString("base64");
    const { data: sent } = await resend.emails.send({
      from: "a@b.co",
      to: "dana@example.com",
      subject: "With a file",
      html: '<p>See attached. <img src="cid:logo"></p>',
      attachments: [
        { filename: "invoice-1043.pdf", content: Buffer.from("%PDF-1.4 invoice") },
        { filename: "logo.png", content: pdf, contentId: "logo" },
      ],
    });
    const { data: list } = await resend.emails.attachments.list({ emailId: sent!.id });
    expect(list!.data).toHaveLength(2);
    expect(list!.data[0]).toMatchObject({ filename: "invoice-1043.pdf", content_type: "application/pdf", content_disposition: "attachment", size: 16 });
    expect(list!.data[1]).toMatchObject({ filename: "logo.png", content_type: "image/png", content_disposition: "inline", content_id: "logo" });
    const { data: one } = await resend.emails.attachments.get({ emailId: sent!.id, id: list!.data[0]!.id });
    expect(one).toMatchObject({ object: "attachment", id: list!.data[0]!.id });
    const file = await call(new URL((one as any).download_url).pathname.replace("/resend", ""));
    expect(await file.text()).toBe("%PDF-1.4 invoice");
  });
});

describe("Resend: idempotency, batches and scheduling", () => {
  it("the same Idempotency-Key replays the same id and sends once; a changed body is a 409", async () => {
    const payload = { from: "a@b.co", to: "idem@example.com", subject: "Once only", text: "x" };
    const first = await resend.emails.send(payload, { idempotencyKey: "order-1043-receipt" });
    const again = await resend.emails.send(payload, { idempotencyKey: "order-1043-receipt" });
    expect(again.data!.id).toBe(first.data!.id);
    expect(inbox().filter((m) => m.subject === "Once only")).toHaveLength(1);
    const changed = await resend.emails.send({ ...payload, subject: "Different" }, { idempotencyKey: "order-1043-receipt" });
    expect(changed.error).toMatchObject({ name: "invalid_idempotent_request", statusCode: 409 });
    const tooLong = await jcall("/emails", { method: "POST", json: payload, headers: { "idempotency-key": "k".repeat(257) } });
    expect(tooLong.json).toMatchObject({ statusCode: 400, name: "invalid_idempotency_key" });
    const repeat = rows().find((r) => r.sentence.startsWith('Skipped a repeat of "Once only"'))!;
    expect(repeat.detail.idempotencyKey).toBe("order-1043-receipt");
  });

  it("sends a batch and answers a list of ids in order", async () => {
    const { data: batch, error } = await resend.batch.send([
      { from: "a@b.co", to: "b1@example.com", subject: "Batch 1", text: "one" },
      { from: "a@b.co", to: "b2@example.com", subject: "Batch 2", html: "<p>two</p>" },
      { from: "a@b.co", to: "bounced@resend.dev", subject: "Batch 3", text: "three" },
    ]);
    expect(error).toBeNull();
    expect(batch!.data.map((d) => d.id)).toHaveLength(3);
    const { data: third } = await resend.emails.get(batch!.data[2]!.id);
    expect(third).toMatchObject({ subject: "Batch 3", last_event: "bounced" });
    expect(sentences()).toContain('Sent 3 emails in one batch, starting with "Batch 1" to b1@example.com. 1 bounced');
    expect(rows().find((r) => r.title === "Send batch")!.attention).toBe(true);
  });

  it("a batch with one bad email fails whole in strict mode and skips it in permissive mode", async () => {
    const mails = [
      { from: "a@b.co", to: "ok@example.com", subject: "Fine", text: "x" },
      { from: "a@b.co", subject: "No recipient", text: "x" },
    ];
    const strict = await resend.batch.send(mails as any);
    expect(strict.error).toMatchObject({ name: "missing_required_field", message: "Missing `to` field." });
    const loose = await jcall("/emails/batch", { method: "POST", json: mails, headers: { "x-batch-validation": "permissive" } });
    expect(loose.status).toBe(200);
    expect(loose.json.data).toHaveLength(1);
    expect(loose.json.errors).toEqual([{ index: 1, message: "Missing `to` field." }]);
    expect((await jcall("/emails/batch", { method: "POST", json: { not: "an array" } })).status).toBe(422);
  });

  it("scheduled emails wait, can be moved and canceled, and go out when their time comes", async () => {
    const soon = new Date(Date.now() + 3_600_000).toISOString();
    const { data: waiting } = await resend.emails.send({ from: "a@b.co", to: "later@example.com", subject: "Scheduled one", text: "x", scheduledAt: soon });
    const { data: got } = await resend.emails.get(waiting!.id);
    expect(got).toMatchObject({ last_event: "scheduled", scheduled_at: soon });
    expect(inbox().some((m) => m.subject === "Scheduled one")).toBe(false);
    expect(sentences()).toContain(`Scheduled "Scheduled one" to later@example.com for ${soon}`);

    const later = new Date(Date.now() + 7_200_000).toISOString();
    expect((await resend.emails.update({ id: waiting!.id, scheduledAt: later })).data).toEqual({ object: "email", id: waiting!.id });
    expect((await resend.emails.get(waiting!.id)).data!.scheduled_at).toBe(later);

    const { data: doomed } = await resend.emails.send({ from: "a@b.co", to: "never@example.com", subject: "Canceled one", text: "x", scheduledAt: "in 1 hour" });
    expect((await resend.emails.cancel(doomed!.id)).data).toEqual({ object: "email", id: doomed!.id });
    expect((await resend.emails.get(doomed!.id)).data!.last_event).toBe("canceled");
    expect((await resend.emails.cancel(doomed!.id)).error).toMatchObject({ name: "validation_error", statusCode: 422 });
    expect((await resend.emails.send({ from: "a@b.co", to: "c@d.co", subject: "x", text: "x", scheduledAt: "whenever" })).error).toMatchObject({ name: "validation_error" });

    // time moves on: the next request to Resend sends what is due
    const real = srv.core.clock;
    srv.core.clock = () => Date.now() + 3 * 3_600_000;
    try {
      const after = await resend.emails.get(waiting!.id);
      expect(after.data!.last_event).toBe("delivered");
      expect(inbox().some((m) => m.subject === "Scheduled one")).toBe(true);
      expect((await resend.emails.get(doomed!.id)).data!.last_event).toBe("canceled");
    } finally {
      srv.core.clock = real;
    }
  });
});

describe("Resend: domains, API keys, segments, contacts, broadcasts", () => {
  it("adds a domain with DNS records and verifies it", async () => {
    const { data: made } = await resend.domains.create({ name: "maplecrew.example", region: "eu-west-1" });
    expect(made).toMatchObject({ id: expect.stringMatching(UUID), name: "maplecrew.example", status: "not_started", region: "eu-west-1" });
    const records = (made as any).records as any[];
    expect(records.map((r) => r.record)).toEqual(["SPF", "SPF", "DKIM"]);
    expect(records[0]).toMatchObject({ type: "MX", value: "feedback-smtp.eu-west-1.amazonses.com", priority: 10, status: "not_started" });
    expect((await resend.domains.create({ name: "maplecrew.example" })).error).toMatchObject({ statusCode: 403, name: "validation_error", message: "The `maplecrew.example` domain has been registered already." });
    expect((await resend.domains.create({ name: "not a domain" })).error).toMatchObject({ name: "validation_error" });
    expect((await resend.domains.verify(made!.id)).data).toEqual({ object: "domain", id: made!.id });
    const { data: got } = await resend.domains.get(made!.id);
    expect(got).toMatchObject({ object: "domain", status: "verified" });
    expect((got as any).records.every((r: any) => r.status === "verified")).toBe(true);
    const { data: all } = await resend.domains.list();
    expect(all!.data.map((d) => d.name)).toContain("maplecrew.example");
    expect((await resend.domains.remove(made!.id)).data).toEqual({ object: "domain", id: made!.id, deleted: true });
    expect((await resend.domains.get(made!.id)).error).toMatchObject({ name: "not_found" });
    expect(sentences()).toContain("Verified the domain maplecrew.example on Resend (the fake checks DNS for you: it is verified at once)");
  });

  it("API keys made here work against the sandbox until they are deleted, and sending keys only send", async () => {
    const { data: full } = await resend.apiKeys.create({ name: "Production" });
    expect(full).toMatchObject({ id: expect.stringMatching(UUID), token: expect.stringMatching(/^re_/) });
    const { data: sendOnly } = await resend.apiKeys.create({ name: "Mailer", permission: "sending_access" });
    expect(JSON.stringify((await resend.apiKeys.list()).data)).not.toContain(full!.token);

    const asFull = new Resend(full!.token, { baseUrl: base() });
    expect((await asFull.emails.send({ from: "a@b.co", to: "c@d.co", subject: "From a made key", text: "x" })).data!.id).toMatch(UUID);
    expect((await asFull.domains.list()).error).toBeNull();

    const asSender = new Resend(sendOnly!.token, { baseUrl: base() });
    expect((await asSender.emails.send({ from: "a@b.co", to: "c@d.co", subject: "Sending only", text: "x" })).data!.id).toMatch(UUID);
    expect((await asSender.domains.list()).error).toMatchObject({ statusCode: 401, name: "restricted_api_key", message: "This API key is restricted to only send emails." });
    expect(sentences()).toContain('Resend turned away a request: the API key "Mailer" can only send email');

    const listed = (await resend.apiKeys.list()).data!.data;
    expect(listed.map((k) => k.name)).toEqual(expect.arrayContaining(["Production", "Mailer"]));
    expect(listed.find((k) => k.name === "Production")).toMatchObject({ created_at: expect.any(String), last_used_at: expect.any(String) });
    await resend.apiKeys.remove(full!.id);
    expect((await asFull.domains.list()).error).toMatchObject({ statusCode: 400, name: "validation_error" });
    expect((await asFull.emails.send({ from: "a@b.co", to: "c@d.co", subject: "Deleted key", text: "x" })).error).toMatchObject({ statusCode: 401, name: "validation_error" });
    const turnedAway = rows().find((r) => r.sentence === "Resend turned away a request: its API key was deleted, or never made in this sandbox")!;
    expect(turnedAway.attention).toBe(true);
    expect(turnedAway.detail.whyFailed?.linkLabel).toBe("See Connect");
    expect((await resend.apiKeys.remove(full!.id)).error).toMatchObject({ name: "not_found" });
    expect(JSON.stringify(srv.core.store.loadDoc(srv.sandbox.id, "resend"))).not.toContain(full!.token);
  });

  it("segments, contacts and a broadcast to them (each email lands in the inbox)", async () => {
    const { data: seg } = await resend.segments.create({ name: "Spring clients" });
    expect(seg).toMatchObject({ object: "segment", name: "Spring clients" });
    const dana = await resend.contacts.create({ email: "dana@example.com", firstName: "Dana", segments: [{ id: seg!.id }] });
    const ortega = await resend.contacts.create({ email: "ortega@example.com", segments: [{ id: seg!.id }] });
    const gone = await resend.contacts.create({ email: "gone@example.com", unsubscribed: true, segments: [{ id: seg!.id }] });
    expect(dana.data).toEqual({ object: "contact", id: expect.stringMatching(UUID) });
    expect((await resend.contacts.get({ email: "dana@example.com" })).data).toMatchObject({ object: "contact", first_name: "Dana", unsubscribed: false });
    expect((await resend.contacts.update({ id: ortega.data!.id, lastName: "Landscaping" })).data).toEqual({ object: "contact", id: ortega.data!.id });
    const { data: members } = await resend.contacts.list({ segmentId: seg!.id });
    expect(members!.data.map((c) => c.email).sort()).toEqual(["dana@example.com", "gone@example.com", "ortega@example.com"]);
    expect((await resend.contacts.create({ email: "nope" })).error).toMatchObject({ name: "validation_error" });

    const { data: b } = await resend.broadcasts.create({ segmentId: seg!.id, from: "Maple Crew <hello@maplecrew.example>", subject: "Spring schedule", html: "<p>Hi {{{FIRST_NAME|there}}}, mowing starts April 1.</p>", name: "Spring" });
    expect((await resend.broadcasts.get(b!.id)).data).toMatchObject({ object: "broadcast", status: "draft", segment_id: seg!.id });
    expect((await resend.broadcasts.send(b!.id)).data).toEqual({ id: b!.id });
    expect((await resend.broadcasts.get(b!.id)).data).toMatchObject({ status: "sent" });
    const mail = inbox().filter((m) => m.subject === "Spring schedule");
    expect(mail.map((m) => m.to).sort()).toEqual(["dana@example.com", "ortega@example.com"]);
    expect(mail.find((m) => m.to === "dana@example.com")!.html).toContain("Hi Dana, mowing");
    expect(mail.find((m) => m.to === "ortega@example.com")!.html).toContain("Hi there, mowing");
    expect(sentences()).toContain('Sent the broadcast "Spring" to 2 contacts in Spring clients');

    expect((await resend.contacts.remove({ email: "gone@example.com" })).data).toMatchObject({ object: "contact", deleted: true });
    expect((await resend.segments.remove(seg!.id)).data).toEqual({ object: "segment", id: seg!.id, deleted: true });
    expect((await resend.segments.get(seg!.id)).error).toMatchObject({ name: "not_found" });
    void gone;
  });

  it("the older audiences routes still work", async () => {
    const { data: aud } = await resend.audiences.create({ name: "Legacy" });
    expect(aud!.id).toMatch(UUID);
    const r = await jcall(`/audiences/${aud!.id}/contacts`, { method: "POST", json: { email: "legacy@example.com", first_name: "Lee" } });
    expect(r.json).toEqual({ object: "contact", id: expect.stringMatching(UUID) });
    expect((await jcall(`/audiences/${aud!.id}/contacts`)).json.data.map((c: any) => c.email)).toEqual(["legacy@example.com"]);
  });
});

describe("Resend: webhooks, signed like Svix", () => {
  it("a webhook made through the API gets email.sent and email.delivered, and the svix library verifies them", async () => {
    const rx = await receiver();
    try {
      const { data: hook } = await resend.webhooks.create({ endpoint: `${rx.url}/hooks/resend`, events: ["email.sent", "email.delivered", "email.bounced"] });
      expect(hook).toMatchObject({ object: "webhook", id: expect.stringMatching(UUID), signing_secret: expect.stringMatching(/^whsec_/) });
      const { data: sent } = await resend.emails.send({ from: "Maple Crew <hello@maplecrew.example>", to: ["dana@example.com"], subject: "Webhook me", html: "<p>hi</p>", tags: [{ name: "category", value: "welcome" }] });
      await waitFor(() => rx.hits.length >= 2);
      const types = rx.hits.map((h) => JSON.parse(h.body).type);
      expect(types.sort()).toEqual(["email.delivered", "email.sent"]);
      for (const hit of rx.hits) {
        const headers = { "svix-id": String(hit.headers["svix-id"]), "svix-timestamp": String(hit.headers["svix-timestamp"]), "svix-signature": String(hit.headers["svix-signature"]) };
        expect(headers["svix-id"]).toMatch(/^msg_/);
        expect(headers["svix-signature"]).toMatch(/^v1,/);
        new Webhook(hook!.signing_secret!).verify(hit.body, headers);
        expect(JSON.parse(hit.body)).toMatchObject({
          type: expect.stringMatching(/^email\./),
          created_at: expect.stringMatching(/Z$/),
          data: { email_id: sent!.id, from: "Maple Crew <hello@maplecrew.example>", to: ["dana@example.com"], subject: "Webhook me", created_at: expect.stringMatching(/Z$/), tags: { category: "welcome" } },
        });
        // a different secret does not verify
        expect(() => new Webhook(secret()).verify(hit.body, headers)).toThrow();
      }
      // the SDK's own verify accepts them too
      const first = rx.hits[0]!;
      expect(() => resend.webhooks.verify({ payload: first.body, headers: { id: String(first.headers["svix-id"]), timestamp: String(first.headers["svix-timestamp"]), signature: String(first.headers["svix-signature"]) }, webhookSecret: hook!.signing_secret! })).not.toThrow();
      // the webhook did not ask for email.opened and nothing else was sent
      await new Promise((r) => setTimeout(r, 100));
      expect(rx.hits).toHaveLength(2);
      await waitFor(() => srv.core.activity(srv.sandbox.id).find((e) => e.kind === "webhook" && e.sentence.includes('Sent email.delivered to your app for "Webhook me" to dana@example.com') && e.sentence.includes("It answered 200")));
    } finally {
      await rx.close();
    }
  });

  it("the sandbox's own address gets every event, signed with the sandbox's whsec_ secret", async () => {
    const rx = await receiver();
    try {
      srv.core.store.setWebhookTarget(srv.sandbox.id, "resend", `${rx.url}/sandbox`);
      await resend.emails.send({ from: "a@b.co", to: "complained@resend.dev", subject: "Spam test", text: "x" });
      await waitFor(() => rx.hits.length >= 3);
      expect(rx.hits.map((h) => JSON.parse(h.body).type)).toEqual(["email.sent", "email.delivered", "email.complained"]);
      for (const hit of rx.hits) {
        const headers = { "svix-id": String(hit.headers["svix-id"]), "svix-timestamp": String(hit.headers["svix-timestamp"]), "svix-signature": String(hit.headers["svix-signature"]) };
        expect(() => new Webhook(secret()).verify(hit.body, headers)).not.toThrow();
      }
    } finally {
      await rx.close();
    }
  });

  it("a magic bounce address sends email.bounced with the bounce details, and the email shows as bounced", async () => {
    const rx = await receiver();
    try {
      srv.core.store.setWebhookTarget(srv.sandbox.id, "resend", `${rx.url}/b`);
      const { data: sent } = await resend.emails.send({ from: "a@b.co", to: "bounced+signup@resend.dev", subject: "Bounce me", text: "x" });
      const hit = await waitFor(() => rx.hits.find((h) => JSON.parse(h.body).type === "email.bounced"));
      const body = JSON.parse(hit.body);
      expect(body.data).toMatchObject({ email_id: sent!.id, to: ["bounced+signup@resend.dev"], bounce: { type: "Permanent", subType: "General", message: expect.stringContaining("550 5.1.1"), diagnosticCode: [expect.stringContaining("550 5.1.1")] } });
      expect(rx.hits.map((h) => JSON.parse(h.body).type)).not.toContain("email.delivered");
      expect((await resend.emails.get(sent!.id)).data!.last_event).toBe("bounced");
      expect(inbox().find((m) => m.id === sent!.id)!.status).toBe("bounced");
      const row = rows().find((r) => r.sentence === 'Sent "Bounce me" to bounced+signup@resend.dev, but it bounced')!;
      expect(row.attention).toBe(true);
      expect(row.detail.whyFailed?.linkLabel).toBe("Open the test inbox");
    } finally {
      await rx.close();
    }
  });

  it("suppressed@resend.dev sends email.suppressed and the email never arrives; scheduling sends email.scheduled first", async () => {
    const rx = await receiver();
    try {
      srv.core.store.setWebhookTarget(srv.sandbox.id, "resend", `${rx.url}/s`);
      const { data: sup } = await resend.emails.send({ from: "a@b.co", to: "suppressed@resend.dev", subject: "Suppress me", text: "x" });
      await waitFor(() => rx.hits.length >= 2);
      expect(rx.hits.map((h) => JSON.parse(h.body).type)).toEqual(["email.sent", "email.suppressed"]);
      expect(JSON.parse(rx.hits[1]!.body).data).toMatchObject({ email_id: sup!.id, suppressed: { type: "OnAccountSuppressionList", reason: "previous_bounce", diagnosticCode: [], message: expect.any(String) } });
      expect((await resend.emails.get(sup!.id)).data!.last_event).toBe("suppressed");
      expect(inbox().find((m) => m.id === sup!.id)!.status).toBe("bounced");

      const when = new Date(Date.now() + 3_600_000).toISOString();
      const { data: later } = await resend.emails.send({ from: "a@b.co", to: "later2@example.com", subject: "Wait for it", text: "x", scheduledAt: when });
      await waitFor(() => rx.hits.length >= 3);
      expect(JSON.parse(rx.hits[2]!.body)).toMatchObject({ type: "email.scheduled", data: { email_id: later!.id, subject: "Wait for it" } });
      expect(rx.hits).toHaveLength(3);
    } finally {
      await rx.close();
    }
  });

  it("domain and contact changes send their events too", async () => {
    const rx = await receiver();
    try {
      srv.core.store.setWebhookTarget(srv.sandbox.id, "resend", `${rx.url}/dc`);
      const { data: domain } = await resend.domains.create({ name: "events.maplecrew.example" });
      await resend.domains.verify(domain!.id);
      const { data: contact } = await resend.contacts.create({ email: "evented@example.com", firstName: "Eve" });
      await resend.contacts.remove({ id: contact!.id });
      await resend.domains.remove(domain!.id);
      await waitFor(() => rx.hits.length >= 5);
      const types = rx.hits.map((h) => JSON.parse(h.body).type);
      expect(types).toEqual(["domain.created", "domain.updated", "contact.created", "contact.deleted", "domain.deleted"]);
      expect(JSON.parse(rx.hits[0]!.body).data).toMatchObject({ id: domain!.id, name: "events.maplecrew.example", status: "not_started", records: expect.any(Array) });
      expect(JSON.parse(rx.hits[1]!.body).data.status).toBe("verified");
      expect(JSON.parse(rx.hits[2]!.body).data).toMatchObject({ id: contact!.id, email: "evented@example.com", first_name: "Eve", unsubscribed: false });
    } finally {
      await rx.close();
    }
  });

  it("shows Resend's quota headers on a send", async () => {
    const r = await call("/emails", { method: "POST", json: { from: "a@b.co", to: "quota@example.com", subject: "Quota", text: "x" } });
    expect(Number(r.headers.get("x-resend-daily-quota"))).toBeGreaterThanOrEqual(1);
    expect(Number(r.headers.get("x-resend-monthly-quota"))).toBeGreaterThanOrEqual(1);
    expect(r.headers.get("ratelimit-remaining")).toBe("9");
  });

  it("webhooks are managed through the API: list, read, change, delete; bad input is refused", async () => {
    const { data: hook } = await resend.webhooks.create({ endpoint: "https://example.com/a", events: ["email.sent"] });
    expect((await resend.webhooks.list()).data!.data.map((h) => h.id)).toContain(hook!.id);
    const listed = (await resend.webhooks.list()).data!.data.find((h) => h.id === hook!.id)!;
    expect((listed as any).signing_secret).toBeUndefined();
    expect((await resend.webhooks.get(hook!.id)).data).toMatchObject({ object: "webhook", status: "enabled", endpoint: "https://example.com/a", events: ["email.sent"], signing_secret: hook!.signing_secret });
    expect((await resend.webhooks.update(hook!.id, { status: "disabled", events: ["email.sent", "email.opened"] })).data).toEqual({ object: "webhook", id: hook!.id });
    expect((await resend.webhooks.get(hook!.id)).data).toMatchObject({ status: "disabled", events: ["email.sent", "email.opened"] });
    expect((await resend.webhooks.create({ endpoint: "https://example.com/b", events: ["email.exploded"] as any })).error).toMatchObject({ name: "validation_error" });
    expect((await resend.webhooks.create({ endpoint: "nope", events: ["email.sent"] })).error).toMatchObject({ name: "validation_error" });
    expect((await resend.webhooks.remove(hook!.id)).data).toEqual({ object: "webhook", id: hook!.id, deleted: true });
    expect((await resend.webhooks.get(hook!.id)).error).toMatchObject({ name: "not_found" });
  });

  it("signs exactly like Svix (the app's own sign function)", () => {
    const secretKey = Buffer.from("0123456789abcdef0123456789abcdef").toString("base64");
    const out = resendApp.sign!({ secret: `whsec_${secretKey}`, url: "http://x", body: '{"a":1}', payload: {}, contentType: "application/json", event: "email.sent", deliveryId: "whd_abc", timestamp: 1700000000 });
    const expected = crypto.createHmac("sha256", Buffer.from(secretKey, "base64")).update(`msg_abc.1700000000.{"a":1}`).digest("base64");
    expect(out).toEqual({ "svix-id": "msg_abc", "svix-timestamp": "1700000000", "svix-signature": `v1,${expected}` });
  });
});

describe("Resend: triggers and the test inbox", () => {
  it("An email bounces: the last email bounces, its status changes and the bounce webhook arrives", async () => {
    const rx = await receiver();
    try {
      srv.core.store.setWebhookTarget(srv.sandbox.id, "resend", `${rx.url}/t`);
      const { data: sent } = await resend.emails.send({ from: "a@b.co", to: "dana@example.com", subject: "Trigger target", text: "x" });
      await waitFor(() => rx.hits.length >= 2);
      expect(hint("email.bounced")).toBe("Resend\u2009\u00b7\u2009dana@example.com");
      const out = await runTrigger("email.bounced");
      expect(out.message).toBe('The email "Trigger target" to dana@example.com bounced. Sent to 1 address.');
      const hit = await waitFor(() => rx.hits.find((h) => JSON.parse(h.body).type === "email.bounced"));
      expect(JSON.parse(hit.body).data).toMatchObject({ email_id: sent!.id, bounce: { type: "Permanent" } });
      expect((await resend.emails.get(sent!.id)).data!.last_event).toBe("bounced");
      expect(inbox().find((m) => m.id === sent!.id)).toMatchObject({ id: sent!.id, status: "bounced" });
      await expect(runTrigger("email.bounced")).rejects.toThrow(/already bounced/);
      // the internal route is not reachable from outside
      expect((await jcall("/__lookalyke/event", { method: "POST", json: { type: "bounced" } })).status).toBe(404);
    } finally {
      await rx.close();
    }
  });

  it("opened, clicked, delayed and failed events can be triggered too, for a named address", async () => {
    const rx = await receiver();
    try {
      await resend.emails.send({ from: "a@b.co", to: "kenji@example.com", subject: "Click me", html: '<a href="https://maplecrew.example/pay">Pay</a>' });
      await resend.emails.send({ from: "a@b.co", to: "someone-else@example.com", subject: "Not this one", text: "x" });
      srv.core.store.setWebhookTarget(srv.sandbox.id, "resend", `${rx.url}/t`);
      expect((await runTrigger("email.clicked", { to: "kenji@example.com" })).message).toBe('The email "Click me" to kenji@example.com had a link clicked. Sent to 1 address.');
      const click = await waitFor(() => rx.hits.find((h) => JSON.parse(h.body).type === "email.clicked"));
      expect(JSON.parse(click.body).data.click).toMatchObject({ link: "https://maplecrew.example/pay", ipAddress: expect.any(String), userAgent: expect.any(String), timestamp: expect.stringMatching(/Z$/) });
      await runTrigger("email.opened", { to: "kenji@example.com" });
      await runTrigger("email.delivery_delayed", { to: "kenji@example.com" });
      await runTrigger("email.failed", { to: "kenji@example.com" });
      await waitFor(() => rx.hits.length >= 4);
      expect(rx.hits.map((h) => JSON.parse(h.body).type).sort()).toEqual(["email.clicked", "email.delivery_delayed", "email.failed", "email.opened"]);
      expect(JSON.parse(rx.hits.find((h) => JSON.parse(h.body).type === "email.failed")!.body).data.failed.reason).toEqual(expect.any(String));
      await expect(runTrigger("email.opened", { to: "nobody@example.com" })).rejects.toThrow(/No email was sent to nobody@example.com/);
    } finally {
      await rx.close();
    }
  });

  it("the test inbox holds every email, newest first, rendered, with its status", async () => {
    await resend.emails.send({ from: "Maple Crew <hello@maplecrew.example>", to: "inbox-check@example.com", subject: "Inbox check", html: "<h1>Hello</h1><p>Plain <b>words</b></p>" });
    await resend.emails.send({ from: "a@b.co", to: "text-only@example.com", subject: "Text only", text: "Just text" });
    const mail = inbox();
    const plain = mail.find((m) => m.subject === "Text only")!;
    expect(plain).toMatchObject({ to: "text-only@example.com", from: "a@b.co", text: "Just text", status: "delivered" });
    expect(plain.html).toContain("Just text");
    expect(mail.map((m) => m.at)).toEqual([...mail.map((m) => m.at)].sort((a, b) => b - a));
    const html = mail.find((m) => m.subject === "Inbox check")!;
    expect(html).toMatchObject({ from: "Maple Crew <hello@maplecrew.example>", html: "<h1>Hello</h1><p>Plain <b>words</b></p>", text: "Hello\nPlain words" });
    expect(typeof html.at).toBe("number");
    expect(mail.some((m) => m.subject === "Scheduled one" && m.status === "delivered")).toBe(true);
    expect(mail.every((m) => m.status === "delivered" || m.status === "bounced")).toBe(true);
  });

  it("Saved data lists emails, domains, contacts, webhooks and keys from the snapshot", () => {
    const groups = data();
    expect(groups.map((g) => g.id)).toEqual(["emails", "domains", "segments", "contacts", "broadcasts", "webhooks", "keys"]);
    expect(groups[0]!.records.map((r) => r.primary)).toContain("Inbox check");
    expect(groups[0]!.records.some((r) => r.tone === "error")).toBe(true);
  });
});

describe("Resend: the Busy spring week data", () => {
  it("fills the test inbox with past mail at once, before the app has called Resend", () => {
    srv.core.loadSeed(srv.sandbox.id, "busy-spring-week");
    const mail = inbox();
    expect(mail.length).toBeGreaterThanOrEqual(8);
    expect(mail.map((m) => m.subject)).toEqual(expect.arrayContaining(["Invoice #1043 from Maple Crew", "Reminder: invoice #1039 is 7 days past due", "Invoice #1041 is due"]));
    expect(mail.find((m) => m.subject === "Invoice #1041 is due")).toMatchObject({ status: "bounced", to: "billing@pinecourt.example", from: "Maple Crew <hello@maplecrew.example>" });
    expect(mail.find((m) => m.subject === "Invoice #1043 from Maple Crew")!.html).toContain("$1,240.00");
    expect(mail.find((m) => m.subject === "Invoice #1043 from Maple Crew")!.text).toContain("$1,240.00");
    // newest first
    expect(mail.map((m) => m.at)).toEqual([...mail.map((m) => m.at)].sort((a, b) => b - a));
    expect(hint("email.bounced")).toBe("Resend\u2009\u00b7\u2009ortega@example.com");
    const groups = data();
    expect(groups.find((g) => g.id === "domains")!.records[0]).toMatchObject({ primary: "maplecrew.example", meta: "verified" });
    expect(groups.find((g) => g.id === "contacts")!.records).toHaveLength(7);
  });

  it("is readable through the API, and new mail joins it", async () => {
    const { data: list } = await resend.emails.list({ limit: 100 });
    expect(list!.data.length).toBeGreaterThanOrEqual(8);
    expect(list!.data.some((e) => e.subject === "Invoice #1043 from Maple Crew" && e.last_event === "opened")).toBe(true);
    const { data: seg } = await resend.segments.list();
    expect(seg!.data.map((s) => s.name)).toEqual(["Spring clients"]);
    const before = inbox().length;
    await resend.emails.send({ from: "a@b.co", to: "dana@example.com", subject: "After the seed", text: "x" });
    expect(inbox()).toHaveLength(before + 1);
    expect(inbox().find((m) => m.subject === "After the seed")).toBeTruthy();
    const kept = await resend.emails.list({ limit: 100 });
    expect(kept.data!.data.some((e) => e.subject === "Invoice #1041 is due")).toBe(true);
  });

  it("the Card trouble data has its own mail, and Empty clears it", () => {
    srv.core.loadSeed(srv.sandbox.id, "card-trouble");
    expect(inbox().map((m) => m.subject)).toContain("Your card on file didn't go through");
    srv.core.loadSeed(srv.sandbox.id, "empty");
    expect(inbox()).toEqual([]);
  });
});

describe("Resend: records and the log", () => {
  it("emails survive a rebuild of the emulator (and everything in the snapshot is plain JSON)", async () => {
    const { data: sent } = await resend.emails.send({ from: "a@b.co", to: "keep@example.com", subject: "Keep me", text: "x" });
    dropEmulators(srv.sandbox.id);
    expect((await resend.emails.get(sent!.id)).data).toMatchObject({ subject: "Keep me", last_event: "delivered" });
    expect(inbox().some((m) => m.id === sent!.id)).toBe(true);
  });

  it("emails, webhooks and API keys survive a real restart of the server (same data folder)", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lk-resend-"));
    const first = await startTestServer({ memory: false, dataDir: dir, apps: ["resend"] });
    const k = first.sandbox.secretKey;
    const client = new Resend(k, { baseUrl: `${first.url}/resend` });
    const { data: sent } = await client.emails.send({ from: "a@b.co", to: "restart@example.com", subject: "Before the restart", text: "x" });
    const { data: hook } = await client.webhooks.create({ endpoint: "http://127.0.0.1:9/never", events: ["email.sent"] });
    const { data: made } = await client.apiKeys.create({ name: "Survivor" });
    await first.stop();
    dropEmulators(first.sandbox.id); // a new process has no emulators in memory: everything comes back from the saved snapshot
    const second = await startTestServer({ memory: false, dataDir: dir, apps: ["resend"] });
    try {
      const again = new Resend(k, { baseUrl: `${second.url}/resend` });
      expect((await again.emails.get(sent!.id)).data).toMatchObject({ subject: "Before the restart", last_event: "delivered" });
      expect((await again.webhooks.get(hook!.id)).data).toMatchObject({ endpoint: "http://127.0.0.1:9/never", signing_secret: hook!.signing_secret });
      expect((await new Resend(made!.token, { baseUrl: `${second.url}/resend` }).emails.list()).error).toBeNull();
      const lkInbox = second.core.withLk(second.sandbox.id, "resend", (lk) => resendApp.inbox!.list(lk));
      expect(lkInbox.map((m) => m.subject)).toEqual(["Before the restart"]);
    } finally {
      await second.stop();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("never writes the sandbox's key (or a made API key's token) into the log, the records or the webhooks", async () => {
    const rx = await receiver();
    try {
      srv.core.store.setWebhookTarget(srv.sandbox.id, "resend", `${rx.url}/k`);
      const { data: made } = await resend.apiKeys.create({ name: "Leak check" });
      await resend.emails.send({ from: "a@b.co", to: "leak@example.com", subject: "Leak check", text: "x" });
      await waitFor(() => rx.hits.length >= 2);
      const log = JSON.stringify(rows());
      expect(log).not.toContain(key());
      expect(log).not.toContain(made!.token);
      expect(log).not.toContain(srv.sandbox.publicKey);
      expect(JSON.stringify(srv.core.store.loadDoc(srv.sandbox.id, "resend"))).not.toContain(key());
      expect(rx.hits.map((h) => h.body).join("")).not.toContain(key());
      const apiKeyRow = rows().find((r) => r.title === "Create API key")!;
      expect(apiKeyRow.detail.answered).not.toContain(made!.token);
    } finally {
      await rx.close();
    }
  });

  it("describes what each kind of request did, in plain words", async () => {
    await resend.emails.list();
    await resend.domains.list();
    await resend.apiKeys.list();
    const s = sentences();
    expect(s.some((x) => /^Listed \d+ sent emails?/.test(x))).toBe(true);
    expect(s.some((x) => /^Listed \d+ domains?$/.test(x))).toBe(true);
    expect(s.some((x) => /^Listed \d+ API keys?$/.test(x))).toBe(true);
    expect(rows().every((r) => r.tag === "email" || r.tag === "webhook")).toBe(true);
  });

  it("names its events and notes for the docs", () => {
    expect(resendApp.events).toEqual(expect.arrayContaining(["email.sent", "email.delivered", "email.delivery_delayed", "email.bounced", "email.complained", "email.opened", "email.clicked", "email.failed"]));
    expect(resendApp.notes!.join(" ")).toMatch(/RESEND_BASE_URL/);
    expect(resendApp.triggers![0]).toMatchObject({ id: "email.bounced", label: "An email bounces" });
  });
});
