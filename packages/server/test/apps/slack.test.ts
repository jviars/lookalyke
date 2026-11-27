import { WebClient, type WebAPIPlatformError } from "@slack/web-api";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createLocalJWKSet, jwtVerify } from "jose";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import slackApp from "../../src/apps/slack/index.js";
import { slackClientId, slackWebhookUrl } from "../../src/apps/slack/ids.js";
import { dropEmulators } from "../../src/emulate-adapter.js";
import { receiver, startTestServer, waitFor } from "../helpers.js";
import type { RunningServer } from "../../src/index.js";

let srv: RunningServer;
let slack: WebClient;
const base = () => `${srv.url}/slack`;
const key = () => srv.sandbox.secretKey;
const rows = () => srv.core.activity(srv.sandbox.id, { appId: "slack" });
const sentences = () => rows().map((r) => r.sentence);
const secret = () => srv.core.store.webhookConfig(srv.sandbox.id, "slack").secret;
const client = (token: string, extra: Record<string, unknown> = {}) => new WebClient(token, { slackApiUrl: `${base()}/api/`, retryConfig: { retries: 0 }, rejectRateLimitedCalls: true, ...extra });
const form = (o: Record<string, string>) => new URLSearchParams(o).toString();
const post = async (p: string, body: string | Record<string, unknown>, headers: Record<string, string> = {}) => {
  const isJson = typeof body !== "string";
  const r = await fetch(`${base()}${p}`, { method: "POST", headers: { "content-type": isJson ? "application/json" : "application/x-www-form-urlencoded", ...headers }, body: isJson ? JSON.stringify(body) : body });
  const t = await r.text();
  let json: any = null;
  try {
    json = JSON.parse(t);
  } catch {
    /* text */
  }
  return { status: r.status, text: t, json, headers: r.headers };
};
const runTrigger = (id: string, params: Record<string, string> = {}) => srv.core.withLkAsync(srv.sandbox.id, "slack", async (lk) => slackApp.triggers!.find((t) => t.id === id)!.run(lk, params));

/** Slack's documented check: v0=<hex HMAC-SHA256 of "v0:<ts>:<body>">, compared in constant time, within 5 minutes. */
function verifySlack(signingSecret: string, headers: Record<string, any>, body: string): boolean {
  const ts = String(headers["x-slack-request-timestamp"] ?? "");
  const sig = String(headers["x-slack-signature"] ?? "");
  if (!ts || Math.abs(Date.now() / 1000 - Number(ts)) > 300) return false;
  const want = `v0=${crypto.createHmac("sha256", signingSecret).update(`v0:${ts}:${body}`).digest("hex")}`;
  const a = Buffer.from(want);
  const b = Buffer.from(sig);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

beforeAll(async () => {
  srv = await startTestServer({ apps: ["slack"] });
  slack = client(key());
});
afterEach(() => {
  srv.core.store.setWebhookTarget(srv.sandbox.id, "slack", null);
});
afterAll(async () => {
  await waitFor(() => srv.core.store.listDeliveries(srv.sandbox.id, { limit: 500 }).every((d) => d.state !== "pending"), 3000).catch(() => {});
  await srv.stop();
});

describe("Slack: the bot token", () => {
  it("auth.test with @slack/web-api: the sandbox's key is the bot @dispatch in Maple Ridge Roofing", async () => {
    const me = await slack.auth.test();
    expect(me).toMatchObject({ ok: true, team: "Maple Ridge Roofing", team_id: "T07MAPLE01", user: "dispatch", user_id: "U07MRBOT001", bot_id: "B07MRBOT001", is_enterprise_install: false, url: "https://maple-ridge-roofing.slack.com/" });
    expect(sentences()[0]).toBe("Checked the Slack token: it is the bot @dispatch in Maple Ridge Roofing");
  });

  it("takes the token as a form field too, as Slack does", async () => {
    const r = await post("/api/auth.test", form({ token: key() }));
    expect(r.status).toBe(200);
    expect(r.json).toMatchObject({ ok: true, user_id: "U07MRBOT001" });
  });

  it("a wrong token is invalid_auth and no token is not_authed, both at HTTP 200; the SDK throws a platform error", async () => {
    const wrong = await post("/api/auth.test", "", { authorization: "Bearer xoxb-not-a-real-token" });
    expect(wrong.status).toBe(200);
    expect(wrong.json).toMatchObject({ ok: false, error: "invalid_auth" });
    const none = await post("/api/auth.test", "");
    expect(none.status).toBe(200);
    expect(none.json).toMatchObject({ ok: false, error: "not_authed" });
    const badForm = await post("/api/chat.postMessage", form({ token: "lk_secret_deadbeefdeadbeef", channel: "C07JOBS0001", text: "x" }));
    expect(badForm.json).toMatchObject({ ok: false, error: "invalid_auth" });
    const err = (await client("xoxb-nope").auth.test().catch((e) => e)) as WebAPIPlatformError;
    expect(err.code).toBe("slack_webapi_platform_error");
    expect(err.data.error).toBe("invalid_auth");
    // the public key is not a Slack token
    expect((await post("/api/auth.test", "", { authorization: `Bearer ${srv.sandbox.publicKey}` })).json.error).toBe("invalid_auth");
  });

  it("the snapshot never holds the sandbox's key", () => {
    expect(JSON.stringify(srv.core.store.loadDoc(srv.sandbox.id, "slack"))).not.toContain(key());
  });
});

describe("Slack: messages and threads", () => {
  it("posts, updates and deletes a message; reads a thread", async () => {
    const posted = await slack.chat.postMessage({ channel: "C07JOBS0001", text: "Crew north is on it" });
    expect(posted).toMatchObject({ ok: true, channel: "C07JOBS0001", message: { text: "Crew north is on it", bot_id: "B07MRBOT001", app_id: "A07LKMAPLE1", user: "U07MRBOT001", team: "T07MAPLE01" } });
    expect(sentences()[0]).toBe("Posted “Crew north is on it” in #jobs");
    const reply = await slack.chat.postMessage({ channel: "C07JOBS0001", text: "Starting at 7", thread_ts: posted.ts! });
    expect(reply.message?.thread_ts).toBe(posted.ts);
    expect(sentences()[0]).toBe("Posted “Starting at 7” in a thread in #jobs");
    const thread = await slack.conversations.replies({ channel: "C07JOBS0001", ts: posted.ts! });
    expect(thread.messages?.map((m) => m.text)).toEqual(["Crew north is on it", "Starting at 7"]);
    expect(thread.messages?.[0]).toMatchObject({ reply_count: 1, reply_users: ["U07MRBOT001"] });
    const edited = await slack.chat.update({ channel: "C07JOBS0001", ts: posted.ts!, text: "Crew north is on it (Monday)" });
    expect(edited).toMatchObject({ ok: true, text: "Crew north is on it (Monday)" });
    expect(sentences()[0]).toBe("Edited a message in #jobs to “Crew north is on it (Monday)”");
    await slack.chat.delete({ channel: "C07JOBS0001", ts: reply.ts! });
    expect(sentences()[0]).toBe("Deleted a message in #jobs");
    const history = await slack.conversations.history({ channel: "C07JOBS0001" });
    expect(history.messages?.[0]?.text).toBe("Crew north is on it (Monday)");
  });

  it("an unknown channel is Slack's channel_not_found, and Activity says so", async () => {
    const err = (await slack.chat.postMessage({ channel: "C0NOPE", text: "hi" }).catch((e) => e)) as WebAPIPlatformError;
    expect(err.data).toMatchObject({ ok: false, error: "channel_not_found" });
    expect(rows()[0]).toMatchObject({ sentence: "Couldn't post in C0NOPE: Slack answered channel_not_found", attention: true });
  });

  it("the seeded workspace has #general, #jobs and #crew-north, with a thread", async () => {
    const list = await slack.conversations.list({});
    expect(list.channels?.map((c) => c.name)).toEqual(["general", "jobs", "crew-north"]);
    expect(list.channels?.[0]).toMatchObject({ is_general: true, is_member: true });
    const jobs = await slack.conversations.history({ channel: "C07JOBS0001" });
    const seeded = jobs.messages?.find((m) => m.text?.startsWith("New job: 14 Orchard Lane"));
    expect(seeded).toMatchObject({ user: "U07PRIYA001", reply_count: 2, reactions: [{ name: "white_check_mark", count: 1 }] });
    const info = await slack.conversations.info({ channel: "C07CREWN001" });
    expect(info.channel).toMatchObject({ name: "crew-north", num_members: 4 });
    expect(sentences()[0]).toBe("Looked up #crew-north");
  });
});

describe("Slack: people and reactions", () => {
  it("lists and looks up people", async () => {
    const users = await slack.users.list({});
    expect(users.members?.map((u) => u.name)).toEqual(["dana", "priya", "marcus", "tomas", "dispatch"]);
    expect(sentences()[0]).toBe("Listed 5 people in the workspace");
    const marcus = await slack.users.info({ user: "U07MARCUS01" });
    expect(marcus.user).toMatchObject({ real_name: "Marcus Lee", profile: { title: "Crew lead, north", email: "marcus@mapleridgeroofing.example" }, tz: "America/Los_Angeles", is_owner: false });
    const byEmail = await slack.users.lookupByEmail({ email: "dana@mapleridgeroofing.example" });
    expect(byEmail.user).toMatchObject({ id: "U07DANA0001", is_owner: true, is_admin: true });
    expect(sentences()[0]).toBe("Found Dana Whitfield by email dana@mapleridgeroofing.example");
  });

  it("adds and removes a reaction", async () => {
    const m = await slack.chat.postMessage({ channel: "C07CREWN001", text: "Tire is fixed" });
    await slack.reactions.add({ channel: "C07CREWN001", timestamp: m.ts!, name: "tada" });
    expect(sentences()[0]).toBe("Reacted :tada: to a message in #crew-north");
    const got = await slack.reactions.get({ channel: "C07CREWN001", timestamp: m.ts! });
    expect((got as any).message.reactions).toEqual([{ name: "tada", users: ["U07MRBOT001"], count: 1 }]);
    await slack.reactions.remove({ channel: "C07CREWN001", timestamp: m.ts!, name: "tada" });
    const again = (await slack.reactions.remove({ channel: "C07CREWN001", timestamp: m.ts!, name: "tada" }).catch((e) => e)) as WebAPIPlatformError;
    expect(again.data.error).toBe("no_reaction");
  });
});

describe("Slack: files (the external upload flow)", () => {
  it("filesUploadV2 gets an upload URL, sends the bytes, completes and shares, and the file downloads", async () => {
    const out: any = await slack.filesUploadV2({ channel_id: "C07JOBS0001", filename: "orchard-estimate.txt", title: "Orchard Lane estimate", content: "Tear-off and re-roof: $14,200", initial_comment: "Estimate attached" });
    expect(out.ok).toBe(true);
    const file = out.files[0].files[0];
    expect(file).toMatchObject({ name: "orchard-estimate.txt", title: "Orchard Lane estimate", channels: ["C07JOBS0001"], size: 29 });
    const s = sentences();
    expect(s).toContain("Got an upload address for “orchard-estimate.txt”");
    expect(s).toContain("Shared “Orchard Lane estimate” in #jobs");
    const dl = await fetch(file.url_private, { headers: { authorization: `Bearer ${key()}` } });
    expect(await dl.text()).toBe("Tear-off and re-roof: $14,200");
    const info = await slack.files.info({ file: file.id });
    expect(info.file?.title).toBe("Orchard Lane estimate");
  });

  it("the upload URL takes the bytes with no token, as Slack's does", async () => {
    const got = await slack.files.getUploadURLExternal({ filename: "photo.txt", length: 5 });
    expect(got.upload_url).toMatch(new RegExp(`^${base()}/upload/v1/${srv.sandbox.id}/F`));
    const up = await fetch(got.upload_url!, { method: "POST", body: "hello" });
    expect(up.status).toBe(200);
    const done = await slack.files.completeUploadExternal({ files: [{ id: got.file_id!, title: "Photo" }] });
    expect(done.files?.[0]).toMatchObject({ id: got.file_id, title: "Photo", size: 5 });
  });

  it("files.upload is retired: method_deprecated", async () => {
    const r = await post("/api/files.upload", form({ channels: "C07JOBS0001", content: "x" }), { authorization: `Bearer ${key()}` });
    expect(r.json).toMatchObject({ ok: false, error: "method_deprecated" });
    expect(sentences()[0]).toMatch(/^Couldn't upload with files.upload, which Slack retired on 12 November 2025/);
    expect((await post("/api/rtm.connect", "", { authorization: `Bearer ${key()}` })).json.error).toBe("not_allowed_token_type");
    expect((await post("/api/nothing.here", "", { authorization: `Bearer ${key()}` })).json).toEqual({ ok: false, error: "unknown_method", req_method: "nothing.here" });
  });
});

describe("Slack: views", () => {
  it("publishes an App Home", async () => {
    const r = await slack.views.publish({ user_id: "U07DANA0001", view: { type: "home", blocks: [{ type: "section", text: { type: "mrkdwn", text: "*Today:* 3 jobs" } }] } });
    expect(r.view).toMatchObject({ type: "home", app_id: "A07LKMAPLE1", bot_id: "B07MRBOT001" });
    expect(sentences()[0]).toBe("Published the App Home for Dana Whitfield");
  });

  it("hides the plugin's helpers: inspector, simulators, generateTriggerId", async () => {
    expect((await fetch(`${base()}/`, { headers: { authorization: `Bearer ${key()}` } })).status).toBe(404);
    expect((await post("/_slack/simulate/block-actions", { channel: "C07JOBS0001" }, { authorization: `Bearer ${key()}` })).status).toBe(404);
    expect((await post("/api/views.generateTriggerId", {}, { authorization: `Bearer ${key()}` })).json.error).toBe("unknown_method");
  });
});

describe("Slack: Events API", () => {
  it("a message is delivered as event_callback, signed the way Slack documents", async () => {
    const rx = await receiver();
    try {
      srv.core.store.setWebhookTarget(srv.sandbox.id, "slack", `${rx.url}/slack/events`);
      await slack.chat.postMessage({ channel: "C07JOBS0001", text: "Event please" });
      const hit = await waitFor(() => rx.hits.find((h) => JSON.parse(h.body).event?.text === "Event please"));
      expect(verifySlack(secret(), hit.headers, hit.body)).toBe(true);
      expect(verifySlack("wrong-secret", hit.headers, hit.body)).toBe(false);
      expect(hit.headers["content-type"]).toBe("application/json");
      expect(hit.headers["x-slack-retry-num"]).toBeUndefined();
      const env = JSON.parse(hit.body);
      expect(env).toMatchObject({ type: "event_callback", token: expect.any(String), team_id: "T07MAPLE01", api_app_id: "A07LKMAPLE1", event_id: expect.stringMatching(/^Ev/), event_time: expect.any(Number), event_context: expect.stringMatching(/^4-/), authorizations: [{ team_id: "T07MAPLE01", user_id: "U07MRBOT001", is_bot: true }], event: { type: "message", channel: "C07JOBS0001", channel_type: "channel", text: "Event please", bot_id: "B07MRBOT001" } });
      await waitFor(() => srv.core.activity(srv.sandbox.id).find((e) => e.kind === "webhook" && e.sentence.startsWith("Sent Slack message event in #jobs: “Event please”") && e.sentence.includes("It answered 200")));
    } finally {
      await rx.close();
    }
  });

  it("a failed delivery is retried with X-Slack-Retry-Num and X-Slack-Retry-Reason, signed afresh", async () => {
    let n = 0;
    const rx = await receiver(() => (++n === 1 ? 500 : 200));
    try {
      srv.core.store.setWebhookTarget(srv.sandbox.id, "slack", `${rx.url}/events`);
      await slack.reactions.add({ channel: "C07JOBS0001", timestamp: (await slack.chat.postMessage({ channel: "C07JOBS0001", text: "react to me" })).ts!, name: "eyes" });
      const retry = await waitFor(() => rx.hits.find((h) => h.headers["x-slack-retry-num"] && JSON.parse(h.body).event?.type === "message" && JSON.parse(h.body).event?.text === "react to me"), 5000);
      expect(retry.headers["x-slack-retry-num"]).toBe("1");
      expect(retry.headers["x-slack-retry-reason"]).toBe("http_error");
      expect(verifySlack(secret(), retry.headers, retry.body)).toBe(true);
      const first = rx.hits.find((h) => !h.headers["x-slack-retry-num"] && h.body === retry.body);
      expect(first).toBeDefined();
      const reaction = await waitFor(() => rx.hits.find((h) => JSON.parse(h.body).event?.type === "reaction_added"));
      expect(JSON.parse(reaction.body).event).toMatchObject({ type: "reaction_added", user: "U07MRBOT001", reaction: "eyes", item: { type: "message", channel: "C07JOBS0001" } });
    } finally {
      await rx.close();
    }
  });

  it("the trigger sends an event again as Slack's retry, same event_id", async () => {
    const rx = await receiver();
    try {
      srv.core.store.setWebhookTarget(srv.sandbox.id, "slack", `${rx.url}/events`);
      const out = await runTrigger("message-posted", { by: "marcus", channel: "jobs", text: "Truck 2 is back" });
      expect(out.message).toMatch(/^Marcus Lee posted “Truck 2 is back” in #jobs \(ts \d+\.\d+\)\. Sent to 1 address\.$/);
      const first = await waitFor(() => rx.hits.find((h) => JSON.parse(h.body).event?.text === "Truck 2 is back"));
      expect(JSON.parse(first.body).event.user).toBe("U07MARCUS01");
      const again = await runTrigger("event-retried", { reason: "http_timeout" });
      expect(again.message).toContain("as Slack's retry 1 (http_timeout)");
      const retry = await waitFor(() => rx.hits.find((h) => h.headers["x-slack-retry-num"] === "1" && h.headers["x-slack-retry-reason"] === "http_timeout"));
      expect(JSON.parse(retry.body).event_id).toBe(JSON.parse(first.body).event_id);
      expect(verifySlack(secret(), retry.headers, retry.body)).toBe(true);
    } finally {
      await rx.close();
    }
  });

  it("a mention of the bot sends app_mention", async () => {
    const rx = await receiver();
    try {
      srv.core.store.setWebhookTarget(srv.sandbox.id, "slack", `${rx.url}/events`);
      await runTrigger("app-mention", { by: "priya" });
      const hit = await waitFor(() => rx.hits.find((h) => JSON.parse(h.body).event?.type === "app_mention"));
      expect(JSON.parse(hit.body).event).toMatchObject({ user: "U07PRIYA001", text: expect.stringContaining("<@U07MRBOT001>") });
    } finally {
      await rx.close();
    }
  });

  it("url_verification is offered as a trigger, and reports what the app answered", async () => {
    const rx = await receiver();
    try {
      srv.core.store.setWebhookTarget(srv.sandbox.id, "slack", `${rx.url}/events`);
      const out = await runTrigger("url-verification");
      expect(out.message).toMatch(/your app answered 200/);
      const hit = rx.hits.find((h) => JSON.parse(h.body).type === "url_verification")!;
      expect(JSON.parse(hit.body)).toEqual({ token: expect.any(String), challenge: expect.any(String), type: "url_verification" });
      expect(verifySlack(secret(), hit.headers, hit.body)).toBe(true);
    } finally {
      await rx.close();
    }
  });
});

describe("Slack: interactivity and slash commands", () => {
  it("a button click is block_actions, form-encoded and signed; its trigger_id opens a modal; the modal's submission arrives", async () => {
    // An app acknowledges an interaction with an empty 200 (Bolt's ack()); a body that is not JSON is refused for a modal.
    const rx = await receiver(() => ({ status: 200, body: "" }));
    try {
      srv.core.store.setWebhookTarget(srv.sandbox.id, "slack", `${rx.url}/slack/events`);
      const m = await slack.chat.postMessage({ channel: "C07JOBS0001", text: "New job: 9 Birch Court", blocks: [{ type: "section", text: { type: "mrkdwn", text: "New job: 9 Birch Court" } }, { type: "actions", block_id: "job", elements: [{ type: "button", action_id: "accept_job", text: { type: "plain_text", text: "Accept job" }, value: "birch-9" }] }] });
      const out = await runTrigger("button-clicked", { by: "marcus" });
      expect(out.message).toMatch(/^Marcus Lee clicked “Accept job” in #jobs\. Your app got block_actions/);
      const hit = rx.hits.find((h) => h.headers["content-type"] === "application/x-www-form-urlencoded")!;
      expect(verifySlack(secret(), hit.headers, hit.body)).toBe(true);
      const payload = JSON.parse(new URLSearchParams(hit.body).get("payload")!);
      expect(payload).toMatchObject({ type: "block_actions", api_app_id: "A07LKMAPLE1", team: { id: "T07MAPLE01" }, user: { id: "U07MARCUS01" }, channel: { id: "C07JOBS0001", name: "jobs" }, container: { message_ts: m.ts }, actions: [{ action_id: "accept_job", block_id: "job", value: "birch-9" }] });
      expect(payload.response_url).toMatch(new RegExp(`^${base()}/actions/${srv.sandbox.id}/`));

      // The response_url takes a reply with no token.
      const reply = await post(new URL(payload.response_url).pathname.replace(/^\/slack/, ""), { text: "Marcus took it", response_type: "in_channel" });
      expect(reply.json).toEqual({ ok: true });
      const history = await slack.conversations.history({ channel: "C07JOBS0001", limit: 1 });
      expect(history.messages?.[0]?.text).toBe("Marcus took it");

      const modal = await slack.views.open({ trigger_id: payload.trigger_id, view: { type: "modal", callback_id: "job_notes", title: { type: "plain_text", text: "Job notes" }, submit: { type: "plain_text", text: "Save" }, blocks: [{ type: "input", block_id: "notes", label: { type: "plain_text", text: "Notes" }, element: { type: "plain_text_input", action_id: "text" } }] } });
      expect(modal.view).toMatchObject({ type: "modal", callback_id: "job_notes" });
      const sub = await runTrigger("modal-submitted", { values: JSON.stringify({ notes: "Bring the long ladder" }) });
      expect(sub.message).toBe("Marcus Lee submitted “Job notes”. Your app answered; the modal closed.");
      const subHit = await waitFor(() => rx.hits.find((h) => h.body.includes("view_submission")));
      const sp = JSON.parse(new URLSearchParams(subHit.body).get("payload")!);
      expect(sp).toMatchObject({ type: "view_submission", user: { id: "U07MARCUS01" }, view: { callback_id: "job_notes", state: { values: { notes: { text: { type: "plain_text_input", value: "Bring the long ladder" } } } } } });
      expect(verifySlack(secret(), subHit.headers, subHit.body)).toBe(true);
    } finally {
      await rx.close();
    }
  });

  it("a slash command posts Slack's form fields", async () => {
    const rx = await receiver();
    try {
      srv.core.store.setWebhookTarget(srv.sandbox.id, "slack", `${rx.url}/commands`);
      const out = await runTrigger("slash-command", { command: "job", text: "9 Birch Court", by: "priya" });
      expect(out.message).toBe("Priya Shah ran /job 9 Birch Court in #jobs. Your app answered 200.");
      const hit = rx.hits[0]!;
      expect(verifySlack(secret(), hit.headers, hit.body)).toBe(true);
      const f = Object.fromEntries(new URLSearchParams(hit.body));
      expect(f).toMatchObject({ command: "/job", text: "9 Birch Court", user_id: "U07PRIYA001", user_name: "priya", channel_id: "C07JOBS0001", channel_name: "jobs", team_id: "T07MAPLE01", team_domain: "maple-ridge-roofing", api_app_id: "A07LKMAPLE1" });
      expect(f.trigger_id).toBeTruthy();
      const reply = await post(new URL(f.response_url!).pathname.replace(/^\/slack/, ""), { text: "Only you can see this" });
      expect(reply.json).toEqual({ ok: true });
    } finally {
      await rx.close();
    }
  });

  it("interactivity triggers say what to set when Webhooks go to is empty", async () => {
    await expect(runTrigger("button-clicked")).rejects.toThrow(/Webhooks go to/);
  });
});

describe("Slack: incoming webhook", () => {
  it("posts to #jobs as the app's bot, ignores a channel override, and answers plain text", async () => {
    const url = slackWebhookUrl(base(), key());
    const r = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text: "Storm warning Thursday: tarp the Orchard Lane roof", channel: "#general" }) });
    expect(r.status).toBe(200);
    expect(await r.text()).toBe("ok");
    expect(sentences()[0]).toBe("An incoming webhook posted “Storm warning Thursday: tarp the Orchard Lane roof” in #jobs");
    const h = await slack.conversations.history({ channel: "C07JOBS0001", limit: 1 });
    expect(h.messages?.[0]).toMatchObject({ text: "Storm warning Thursday: tarp the Orchard Lane roof", subtype: "bot_message", bot_id: "B07MRBOT001" });
    // curl -d with no content type works too
    const curl = await fetch(url, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: '{"text":"from curl"}' });
    expect(await curl.text()).toBe("ok");
    const bad = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: "{nope" });
    expect([bad.status, await bad.text()]).toEqual([400, "invalid_payload"]);
    const empty = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
    expect([empty.status, await empty.text()]).toEqual([400, "no_text"]);
    const wrong = await fetch(`${base()}/services/T07MAPLE01/B07MRBOT001/000000000000000000000000`, { method: "POST", headers: { "content-type": "application/json" }, body: '{"text":"x"}' });
    expect([wrong.status, await wrong.text()]).toEqual([403, "invalid_token"]);
  });
});

describe("Slack: OAuth v2 install", () => {
  const clientId = () => slackClientId(srv.sandbox.publicKey);

  async function approve(params: Record<string, string>, user = "U07MARCUS01") {
    const page = await fetch(`${base()}/oauth/v2/authorize?${new URLSearchParams({ client_id: clientId(), redirect_uri: "http://localhost:3000/slack/oauth_redirect", state: "s1", ...params })}`);
    expect(page.status).toBe(200);
    const html = await page.text();
    expect(html).toContain("Lookalyke");
    expect(html).toContain("Marcus Lee");
    expect(html).not.toContain(key());
    const fields = Object.fromEntries([...html.matchAll(/<input type="hidden" name="([^"]+)" value="([^"]*)">/g)].map((m) => [m[1]!, m[2]!.replace(/&amp;/g, "&")]));
    const res = await fetch(`${base()}/oauth/v2/authorize/callback`, { method: "POST", redirect: "manual", headers: { "content-type": "application/x-www-form-urlencoded" }, body: form({ ...fields, user_id: user }) });
    expect(res.status).toBe(302);
    const loc = new URL(res.headers.get("location")!);
    expect(loc.searchParams.get("state")).toBe("s1");
    return loc.searchParams.get("code")!;
  }

  it("authorize -> card -> code -> oauth.v2.access (Basic) -> a bot and a user token that work", async () => {
    const code = await approve({ scope: "chat:write,channels:read,incoming-webhook", user_scope: "users:read" });
    const r = await post("/api/oauth.v2.access", form({ code, redirect_uri: "http://localhost:3000/slack/oauth_redirect" }), { authorization: `Basic ${Buffer.from(`${clientId()}:${key()}`).toString("base64")}` });
    expect(r.json).toMatchObject({ ok: true, token_type: "bot", scope: "chat:write,channels:read,incoming-webhook", bot_user_id: "U07MRBOT001", app_id: "A07LKMAPLE1", team: { id: "T07MAPLE01", name: "Maple Ridge Roofing" }, enterprise: null, is_enterprise_install: false, authed_user: { id: "U07MARCUS01", scope: "users:read", token_type: "user" }, incoming_webhook: { channel: "#jobs", channel_id: "C07JOBS0001", url: slackWebhookUrl(base(), key()) } });
    expect(r.json.access_token).toMatch(/^xoxb-lkt_/);
    expect(r.json.authed_user.access_token).toMatch(/^xoxp-lkt_/);
    expect(sentences()[0]).toBe("Installed the app in Maple Ridge Roofing for Marcus Lee (bot token and user token issued)");
    const bot = await client(r.json.access_token).auth.test();
    expect(bot).toMatchObject({ user_id: "U07MRBOT001", bot_id: "B07MRBOT001" });
    const user = await client(r.json.authed_user.access_token).auth.test();
    expect(user).toMatchObject({ user_id: "U07MARCUS01", user: "marcus" });
    // a code is good once
    const again = await post("/api/oauth.v2.access", form({ code, client_id: clientId(), client_secret: key() }));
    expect(again.json).toMatchObject({ ok: false, error: "invalid_code" });
  });

  it("with the SDK's oauth.v2.access and form credentials; wrong client id and secret are Slack's errors", async () => {
    const code = await approve({ scope: "chat:write" });
    const anon = client("");
    const bad = (await anon.oauth.v2.access({ client_id: clientId(), client_secret: "lk_secret_0000000000000000", code }).catch((e) => e)) as WebAPIPlatformError;
    expect(bad.data.error).toBe("bad_client_secret");
    const badId = (await anon.oauth.v2.access({ client_id: "1.2", client_secret: key(), code }).catch((e) => e)) as WebAPIPlatformError;
    expect(badId.data.error).toBe("invalid_client_id");
    const ok = await anon.oauth.v2.access({ client_id: clientId(), client_secret: key(), code });
    expect(ok).toMatchObject({ ok: true, access_token: expect.stringMatching(/^xoxb-lkt_/), authed_user: { id: "U07MARCUS01" } });
    const posted = await client(ok.access_token!).chat.postMessage({ channel: "C07JOBS0001", text: "Installed" });
    expect(posted.message?.bot_id).toBe("B07MRBOT001");
  });

  it("PKCE: the verifier is required, and then no secret is", async () => {
    const verifier = crypto.randomBytes(32).toString("base64url");
    const challenge = crypto.createHash("sha256").update(verifier).digest("base64url");
    const code = await approve({ scope: "chat:write", code_challenge: challenge, code_challenge_method: "S256" });
    const wrong = await post("/api/oauth.v2.access", form({ code, client_id: clientId(), code_verifier: "nope" }));
    expect(wrong.json.error).toBe("invalid_code_verifier");
    const code2 = await approve({ scope: "chat:write", code_challenge: challenge, code_challenge_method: "S256" });
    const ok = await post("/api/oauth.v2.access", form({ code: code2, client_id: clientId(), code_verifier: verifier }));
    expect(ok.json).toMatchObject({ ok: true, token_type: "bot" });
  });

  it("refuses a client id that is not this sandbox's, on our own card", async () => {
    const page = await fetch(`${base()}/oauth/v2/authorize?client_id=123.456&scope=chat:write&redirect_uri=http://localhost/cb`);
    expect(page.status).toBe(400);
    expect(await page.text()).toContain("Unknown client");
  });
});

describe("Slack: Sign in with Slack (OpenID Connect)", () => {
  it("authorize -> card -> code -> openid.connect.token -> id_token verified against the JWKS; userInfo", async () => {
    const clientId = slackClientId(srv.sandbox.publicKey);
    const disco = (await (await fetch(`${base()}/.well-known/openid-configuration`)).json()) as any;
    expect(disco).toMatchObject({ issuer: "https://slack.com", token_endpoint: `${base()}/api/openid.connect.token`, jwks_uri: `${base()}/openid/connect/keys`, id_token_signing_alg_values_supported: ["RS256"] });
    const page = await fetch(`${disco.authorization_endpoint}?${new URLSearchParams({ response_type: "code", client_id: clientId, scope: "openid email profile", redirect_uri: "http://localhost:3000/api/auth/callback/slack", state: "st", nonce: "n-123" })}`);
    const html = await page.text();
    const fields = Object.fromEntries([...html.matchAll(/<input type="hidden" name="([^"]+)" value="([^"]*)">/g)].map((m) => [m[1]!, m[2]!]));
    const res = await fetch(`${base()}/openid/connect/authorize/callback`, { method: "POST", redirect: "manual", headers: { "content-type": "application/x-www-form-urlencoded" }, body: form({ ...fields, user_id: "U07DANA0001" }) });
    const code = new URL(res.headers.get("location")!).searchParams.get("code")!;
    const tok = await post("/api/openid.connect.token", form({ code, redirect_uri: "http://localhost:3000/api/auth/callback/slack" }), { authorization: `Basic ${Buffer.from(`${clientId}:${key()}`).toString("base64")}` });
    expect(tok.json).toMatchObject({ ok: true, access_token: expect.stringMatching(/^xoxp-lkt_/), token_type: "Bearer", id_token: expect.any(String) });
    const jwks = (await (await fetch(disco.jwks_uri)).json()) as any;
    const { payload, protectedHeader } = await jwtVerify(tok.json.id_token, createLocalJWKSet(jwks), { issuer: "https://slack.com", audience: clientId });
    expect(protectedHeader.alg).toBe("RS256");
    expect(payload).toMatchObject({ sub: "U07DANA0001", nonce: "n-123", email: "dana@mapleridgeroofing.example", email_verified: true, name: "Dana Whitfield", "https://slack.com/team_id": "T07MAPLE01", "https://slack.com/user_id": "U07DANA0001" });
    const info = await client(tok.json.access_token).openid.connect.userInfo();
    expect(info).toMatchObject({ ok: true, sub: "U07DANA0001", email: "dana@mapleridgeroofing.example", "https://slack.com/team_name": "Maple Ridge Roofing" });
    expect(sentences()[0]).toBe("Read who is signed in with Slack: Dana Whitfield");
  });
});

describe("Slack: Break things", () => {
  it("Errors: 500 keeps its status with internal_error; 429 has Retry-After and ratelimited; 401 is invalid_auth at 200", async () => {
    try {
      srv.core.setBehavior(srv.sandbox.id, "slack", { mode: "errors", errorStatus: 500 });
      const r = await post("/api/auth.test", "", { authorization: `Bearer ${key()}` });
      expect(r.status).toBe(500);
      expect(r.json).toMatchObject({ ok: false, error: "internal_error", response_metadata: { messages: [expect.stringContaining("Break things")] } });
      srv.core.setBehavior(srv.sandbox.id, "slack", { mode: "errors", errorStatus: 429 });
      const limited = await post("/api/auth.test", "", { authorization: `Bearer ${key()}` });
      expect([limited.status, limited.headers.get("retry-after"), limited.json.error]).toEqual([429, "1", "ratelimited"]);
      const sdkErr: any = await slack.auth.test().catch((e) => e);
      expect(sdkErr.code).toBe("slack_webapi_rate_limited_error");
      srv.core.setBehavior(srv.sandbox.id, "slack", { mode: "errors", errorStatus: 401 });
      const unauth = await post("/api/auth.test", "", { authorization: `Bearer ${key()}` });
      expect([unauth.status, unauth.json.error]).toEqual([200, "invalid_auth"]);
    } finally {
      srv.core.setBehavior(srv.sandbox.id, "slack", { mode: "normal" });
    }
    expect((await slack.auth.test()).ok).toBe(true);
  });
});

describe("Slack: turned off", () => {
  it("answers account_inactive at 200 and says so in Activity", async () => {
    srv.core.setAppEnabled(srv.sandbox.id, "slack", false);
    try {
      const r = await post("/api/auth.test", "", { authorization: `Bearer ${key()}` });
      expect([r.status, r.json.ok, r.json.error]).toEqual([200, false, "account_inactive"]);
      expect(r.json.response_metadata.messages[0]).toContain("turned off");
      expect(rows()[0]!.sentence).toMatch(/turned off/);
      const hook = await fetch(slackWebhookUrl(base(), key()), { method: "POST", headers: { "content-type": "application/json" }, body: '{"text":"x"}' });
      expect([hook.status, await hook.text()]).toEqual([404, "no_service"]);
    } finally {
      srv.core.setAppEnabled(srv.sandbox.id, "slack", true);
    }
  });
});

describe("Slack: Saved data and restarts", () => {
  it("a token from an install still works after the emulator is rebuilt", async () => {
    const clientId = slackClientId(srv.sandbox.publicKey);
    const page = await (await fetch(`${base()}/oauth/v2/authorize?${new URLSearchParams({ client_id: clientId, scope: "chat:write", redirect_uri: "http://localhost/cb" })}`)).text();
    const fields = Object.fromEntries([...page.matchAll(/<input type="hidden" name="([^"]+)" value="([^"]*)">/g)].map((m) => [m[1]!, m[2]!]));
    const res = await fetch(`${base()}/oauth/v2/authorize/callback`, { method: "POST", redirect: "manual", headers: { "content-type": "application/x-www-form-urlencoded" }, body: form({ ...fields, user_id: "U07TOMAS001" }) });
    const code = new URL(res.headers.get("location")!).searchParams.get("code")!;
    const tok = await post("/api/oauth.v2.access", form({ code, client_id: clientId, client_secret: key() }));
    dropEmulators(srv.sandbox.id);
    expect((await client(tok.json.access_token).auth.test()).user_id).toBe("U07MRBOT001");
  });


  it("lists channels, messages, people and files", () => {
    const lk = srv.core.withLk(srv.sandbox.id, "slack", (l) => l);
    const groups = slackApp.data!.collections(lk);
    expect(groups.map((g) => g.id)).toEqual(["channels", "messages", "people", "files"]);
    expect(groups[0]!.records.map((r) => r.primary)).toEqual(expect.arrayContaining(["#general", "#jobs", "#crew-north"]));
    expect(groups[1]!.records.some((r) => r.primary.startsWith("New job: 14 Orchard Lane") && r.secondary === "#jobs · Priya Shah")).toBe(true);
    expect(groups[2]!.records.find((r) => r.id === "U07MRBOT001")!.meta).toBe("bot");
    expect(groups[3]!.records.map((r) => r.primary)).toContain("Orchard Lane estimate");
  });

  it("records survive the emulator being rebuilt, and a real restart", async () => {
    const m = await slack.chat.postMessage({ channel: "C07GENERAL1", text: "Keep me" });
    dropEmulators(srv.sandbox.id);
    const h = await slack.conversations.history({ channel: "C07GENERAL1", limit: 1 });
    expect(h.messages?.[0]?.ts).toBe(m.ts);

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lk-slack-"));
    const first = await startTestServer({ memory: false, dataDir: dir, apps: ["slack"] });
    const c1 = new WebClient(first.sandbox.secretKey, { slackApiUrl: `${first.url}/slack/api/`, retryConfig: { retries: 0 } });
    await c1.conversations.create({ name: "crew-south" });
    await first.stop();
    dropEmulators(first.sandbox.id);
    const second = await startTestServer({ memory: false, dataDir: dir, apps: ["slack"] });
    try {
      const c2 = new WebClient(first.sandbox.secretKey, { slackApiUrl: `${second.url}/slack/api/`, retryConfig: { retries: 0 } });
      const list = await c2.conversations.list({});
      expect(list.channels?.map((c) => c.name)).toContain("crew-south");
      expect((await c2.auth.test()).user).toBe("dispatch");
    } finally {
      await second.stop();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("Slack: the sandbox's key stays out of things", () => {
  it("is in no saved record and no delivered webhook", () => {
    expect(JSON.stringify(srv.core.store.loadDoc(srv.sandbox.id, "slack"))).not.toContain(key());
    for (const d of srv.core.store.listDeliveries(srv.sandbox.id, { limit: 500 })) expect(d.payload).not.toContain(key());
  });
});

describe("Slack: signing", () => {
  it("signs exactly like Slack (the app's own sign function), with retry headers only on an event's retry", () => {
    const body = '{"type":"event_callback","event":{"type":"message"}}';
    const one = slackApp.sign!({ secret: "8f742231b10e8888abcd99yyyzzz85a5", url: "http://x", body, payload: JSON.parse(body), contentType: "application/json", event: "message", deliveryId: "whd_1", timestamp: 1531420618 });
    expect(one["x-slack-signature"]).toBe(`v0=${crypto.createHmac("sha256", "8f742231b10e8888abcd99yyyzzz85a5").update(`v0:1531420618:${body}`).digest("hex")}`);
    expect(one["x-slack-retry-num"]).toBeUndefined();
    const third = slackApp.sign!({ secret: "s", url: "http://x", body, payload: JSON.parse(body), contentType: "application/json", event: "message", deliveryId: "whd_1", timestamp: 1, attempt: 3, lastStatus: null, lastError: "Your app didn't answer within 10 seconds." });
    expect([third["x-slack-retry-num"], third["x-slack-retry-reason"]]).toEqual(["2", "http_timeout"]);
    const form = slackApp.sign!({ secret: "s", url: "http://x", body: "payload=%7B%7D", payload: { payload: "{}" }, contentType: "application/x-www-form-urlencoded", event: "block_actions", deliveryId: "whd_2", timestamp: 1, attempt: 2, lastStatus: 500 });
    expect(form["x-slack-retry-num"]).toBeUndefined();
  });
});

describe("Slack: GET and the try-it command", () => {
  it("a Web API method takes GET with its arguments in the query string; a token there is not taken", async () => {
    const r = await fetch(`${base()}/api/auth.test`, { headers: { authorization: `Bearer ${key()}` } });
    expect(((await r.json()) as any).user).toBe("dispatch");
    const info = (await (await fetch(`${base()}/api/conversations.info?channel=C07JOBS0001`, { headers: { authorization: `Bearer ${key()}` } })).json()) as any;
    expect(info.channel.name).toBe("jobs");
    const q = (await (await fetch(`${base()}/api/auth.test?token=${key()}`)).json()) as any;
    expect(q).toMatchObject({ ok: false, error: "not_authed" });
  });
});
