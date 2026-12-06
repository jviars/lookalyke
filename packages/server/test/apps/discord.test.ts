import { API } from "@discordjs/core";
import { DiscordAPIError, REST } from "@discordjs/rest";
import { ButtonStyle, ComponentType, InteractionResponseType, InteractionType, MessageFlags } from "discord-api-types/v10";
import { verifyKey } from "discord-interactions";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import discordApp from "../../src/apps/discord/index.js";
import { CH_CREW_NORTH, CH_JOBS, CH_OFFICE, discordApplicationId, discordPublicKey, discordWebhookUrl, GUILD_ID, OTHER_GUILD_ID, ROLE_CREW_LEAD, ROLE_OFFICE, snowflakeTime, USER_DANA, USER_MARCUS, USER_PRIYA, USER_TOMAS, WEBHOOK_ID } from "../../src/apps/discord/ids.js";
import { connectFor } from "../../src/connect.js";
import type { RunningServer } from "../../src/index.js";
import { startTestServer, waitFor } from "../helpers.js";

let srv: RunningServer;
let rest: REST;
let api: API;
const appUrl = () => `${srv.url}/discord`;
const key = () => srv.sandbox.secretKey;
const whsec = () => srv.core.store.webhookConfig(srv.sandbox.id, "discord").secret;
const publicKey = () => discordPublicKey(whsec());
const appId = () => discordApplicationId(srv.sandbox.publicKey);
const sentences = () => srv.core.activity(srv.sandbox.id, { appId: "discord" }).map((r) => r.sentence);
const runTrigger = (id: string, params: Record<string, string> = {}) => srv.core.withLkAsync(srv.sandbox.id, "discord", async (lk) => discordApp.triggers!.find((t) => t.id === id)!.run(lk, params));
const target = (url: string | null) => srv.core.store.setWebhookTarget(srv.sandbox.id, "discord", url);

/** A call with the bot token (or another Authorization), answering status, JSON and headers. */
async function call(method: string, p: string, o: { json?: unknown; auth?: string | null; body?: RequestInit["body"]; headers?: Record<string, string>; base?: string } = {}) {
  const headers: Record<string, string> = { ...(o.headers ?? {}) };
  if (o.auth !== null) headers.authorization = o.auth ?? `Bot ${key()}`;
  if (o.json !== undefined) headers["content-type"] = "application/json";
  const r = await fetch(`${o.base ?? `${appUrl()}/api/v10`}${p}`, { method, headers, body: o.json !== undefined ? JSON.stringify(o.json) : o.body, redirect: "manual" });
  const text = await r.text();
  let json: any = null;
  try {
    json = JSON.parse(text);
  } catch {
    /* not JSON */
  }
  return { status: r.status, json, text, headers: r.headers };
}

/**
 * A bot's Interactions Endpoint: checks Discord's signature with discord-interactions' verifyKey and the public key
 * Connect shows, answers 401 to a bad one (as Discord asks), and otherwise lets the test answer.
 */
async function endpoint(answer: (i: any) => Promise<{ status?: number; body?: unknown; delayMs?: number }> | { status?: number; body?: unknown; delayMs?: number }, o: { verify?: boolean } = {}) {
  const hits: Array<{ body: string; headers: http.IncomingHttpHeaders; valid: boolean; json: any }> = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (d) => chunks.push(d));
    req.on("end", async () => {
      const body = Buffer.concat(chunks).toString("utf8");
      const valid = await verifyKey(body, String(req.headers["x-signature-ed25519"] ?? ""), String(req.headers["x-signature-timestamp"] ?? ""), publicKey());
      const json = JSON.parse(body);
      hits.push({ body, headers: req.headers, valid, json });
      if (o.verify !== false && !valid) {
        res.statusCode = 401;
        return res.end("invalid request signature");
      }
      const a = json.type === 1 ? { body: { type: 1 } } : await answer(json);
      if (a.delayMs) await new Promise((r) => setTimeout(r, a.delayMs));
      res.statusCode = a.status ?? 200;
      if (a.body !== undefined) res.setHeader("content-type", "application/json");
      res.end(a.body === undefined ? "" : JSON.stringify(a.body));
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  const url = `http://127.0.0.1:${(server.address() as any).port}/interactions`;
  target(url);
  return { hits, url, close: () => new Promise<void>((r) => server.close(() => r())) };
}

beforeAll(async () => {
  srv = await startTestServer({ apps: ["discord"] });
  rest = new REST({ api: `${appUrl()}/api`, version: "10", retries: 0 }).setToken(key());
  api = new API(rest);
});
afterEach(() => {
  target(null);
  srv.core.setBehavior(srv.sandbox.id, "discord", { mode: "normal" });
});
afterAll(async () => {
  await waitFor(() => srv.core.store.listDeliveries(srv.sandbox.id, { limit: 500 }).every((d) => d.state !== "pending"), 3000).catch(() => {});
  await srv.stop();
});

describe("Discord: the bot, with @discordjs/core", () => {
  it("the sandbox's key is the bot token; the bot user has the application's id", async () => {
    const me = await api.users.getCurrent();
    expect(me).toMatchObject({ id: appId(), username: "Maple Ridge Dispatch", bot: true, discriminator: "4821" });
    const app = await api.applications.getCurrent();
    expect(app.id).toBe(appId());
    expect(app.verify_key).toBe(publicKey());
    expect(app.verify_key).toMatch(/^[0-9a-f]{64}$/);
    expect(app.bot?.id).toBe(appId());
    expect(sentences()).toContain("Read the bot's own user, Maple Ridge Dispatch");
  });

  it("lists the server's channels, roles and members", async () => {
    const channels = await api.guilds.getChannels(GUILD_ID);
    expect(channels.map((c) => [c.name, c.type])).toEqual([
      ["general", 0],
      ["Jobs", 4],
      ["jobs", 0],
      ["crew-north", 0],
      ["office", 0],
      ["Yard", 2],
    ]);
    expect(channels.find((c) => c.name === "jobs")).toMatchObject({ id: CH_JOBS, guild_id: GUILD_ID, parent_id: channels[1]!.id });
    const roles = await api.guilds.getRoles(GUILD_ID);
    expect(roles.map((r) => r.name)).toEqual(["@everyone", "Crew lead", "Maple Ridge Dispatch", "Office"]);
    expect(roles[0]!.id).toBe(GUILD_ID);
    expect(roles.find((r) => r.managed)!.tags).toEqual({ bot_id: appId() });
    const members = await api.guilds.getMembers(GUILD_ID, { limit: 10 });
    expect(members.map((m) => m.user.global_name ?? m.user.username)).toEqual(expect.arrayContaining(["Dana Whitfield", "Marcus Lee", "Priya Shah", "Tomás Rivera", "Maple Ridge Dispatch"]));
    expect((await api.guilds.getMembers(GUILD_ID)).length).toBe(1); // Discord's default limit is 1
    const marcus = await api.guilds.getMember(GUILD_ID, USER_MARCUS);
    expect(marcus).toMatchObject({ nick: "Marcus (north)", roles: [ROLE_CREW_LEAD], user: { username: "marcus.lee", discriminator: "0" } });
    const guild = await api.guilds.get(GUILD_ID, { with_counts: true });
    expect(guild).toMatchObject({ name: "Maple Ridge Roofing", owner_id: USER_DANA, approximate_member_count: 5 });
  });

  it("sends a message with an embed and buttons, edits it, replies to it and reacts to it", async () => {
    const sent = await api.channels.createMessage(CH_JOBS, {
      content: "New job booked: 22 Cedar Court",
      embeds: [{ title: "22 Cedar Court", description: "Full re-roof", color: 0xb4531a, fields: [{ name: "Crew", value: "North", inline: true }], footer: { text: "Maple Ridge Dispatch" }, timestamp: "2026-12-06T09:00:00.000Z" }],
      components: [{ type: ComponentType.ActionRow, components: [{ type: ComponentType.Button, style: ButtonStyle.Success, label: "Accept", custom_id: "accept:22-cedar" }, { type: ComponentType.Button, style: ButtonStyle.Link, label: "Map", url: "https://maps.example/22-cedar" }] }],
    });
    expect(sent).toMatchObject({ channel_id: CH_JOBS, type: 0, author: { id: appId(), bot: true }, pinned: false, tts: false, edited_timestamp: null });
    expect(sent.embeds[0]).toMatchObject({ type: "rich", title: "22 Cedar Court", fields: [{ name: "Crew", value: "North", inline: true }], footer: { text: "Maple Ridge Dispatch" }, timestamp: "2026-12-06T09:00:00+00:00" });
    // Discord numbers components that came without an id.
    expect(sent.components![0]).toMatchObject({ type: 1, id: 1, components: [{ id: 2, custom_id: "accept:22-cedar" }, { id: 3, url: "https://maps.example/22-cedar" }] });

    const edited = await api.channels.editMessage(CH_JOBS, sent.id, { content: "New job booked: 22 Cedar Court (Monday)" });
    expect(edited.content).toBe("New job booked: 22 Cedar Court (Monday)");
    expect(edited.edited_timestamp).not.toBeNull();
    expect(edited.embeds).toHaveLength(1);

    const reply = await api.channels.createMessage(CH_JOBS, { content: "Materials ordered.", message_reference: { message_id: sent.id } });
    expect(reply).toMatchObject({ type: 19, message_reference: { type: 0, message_id: sent.id, channel_id: CH_JOBS, guild_id: GUILD_ID }, referenced_message: { id: sent.id } });

    await api.channels.addMessageReaction(CH_JOBS, sent.id, "\u2705");
    const who = await api.channels.getMessageReactions(CH_JOBS, sent.id, "\u2705");
    expect(who.map((u) => u.id)).toEqual([appId()]);
    const again = await api.channels.getMessage(CH_JOBS, sent.id);
    expect(again.reactions).toEqual([{ emoji: { id: null, name: "\u2705" }, count: 1, count_details: { burst: 0, normal: 1 }, burst_colors: [], me_burst: false, me: true }]);

    const list = await api.channels.getMessages(CH_JOBS, { limit: 2 });
    expect(list.map((m) => m.id)).toEqual([reply.id, sent.id]);
    expect(sentences()).toEqual(expect.arrayContaining([`Reacted \u2705 to \u201cNew job booked: 22 Cedar Court (Monday)\u201d in #jobs`, "Replied \u201cMaterials ordered.\u201d in #jobs", "Posted \u201cNew job booked: 22 Cedar Court\u201d in #jobs"]));
  });

  it("starts a thread from a message and one without, joins and lists members", async () => {
    const m = await api.channels.createMessage(CH_CREW_NORTH, { content: "Truck 2 tire: who's on it?" });
    const thread = await api.channels.createThread(CH_CREW_NORTH, { name: "Truck 2 tire", auto_archive_duration: 1440 }, m.id);
    expect(thread).toMatchObject({ id: m.id, type: 11, parent_id: CH_CREW_NORTH, owner_id: appId(), thread_metadata: { archived: false, auto_archive_duration: 1440, locked: false } });
    const inThread = await api.channels.createMessage(thread.id, { content: "Tomás has it." });
    expect(inThread.channel_id).toBe(thread.id);
    expect((await api.channels.getMessage(CH_CREW_NORTH, m.id)).thread?.id).toBe(thread.id);

    const priv = await api.channels.createThread(CH_JOBS, { name: "Quote review" });
    expect(priv.type).toBe(12); // without a message, v10 makes a private thread
    await api.threads.addMember(priv.id, USER_MARCUS);
    const members = await api.threads.getAllMembers(priv.id);
    expect(members.map((x) => x.user_id).sort()).toEqual([appId(), USER_MARCUS].sort());
    await api.threads.leave(priv.id);
    expect((await api.threads.getAllMembers(priv.id)).map((x) => x.user_id)).toEqual([USER_MARCUS]);
    await api.threads.join(priv.id);
  });

  it("opens a DM and sends in it, pins, shows typing", async () => {
    const dm = await api.users.createDM(USER_TOMAS);
    expect(dm).toMatchObject({ type: 1, recipients: [{ id: USER_TOMAS }] });
    const msg = await api.channels.createMessage(dm.id, { content: "Your shift starts at 7 tomorrow." });
    expect(msg.channel_id).toBe(dm.id);
    expect((await api.users.createDM(USER_TOMAS)).id).toBe(dm.id);
    await api.channels.pinMessage(CH_JOBS, (await api.channels.getMessages(CH_JOBS, { limit: 1 }))[0]!.id);
    const pins = await call("GET", `/channels/${CH_JOBS}/messages/pins`);
    expect(pins.json).toMatchObject({ has_more: false, items: [{ pinned_at: expect.any(String), message: { pinned: true } }] });
    await api.channels.showTyping(CH_JOBS);
  });

  it("registers slash commands with a bulk overwrite, and keeps ids for names it already had", async () => {
    const before = await api.applicationCommands.getGuildCommands(appId(), GUILD_ID);
    expect(before.map((c) => c.name)).toEqual(["job"]);
    const after = await api.applicationCommands.bulkOverwriteGuildCommands(appId(), GUILD_ID, [
      { name: "job", description: "Book a new roofing job", options: [{ type: 3, name: "address", description: "Where the job is", required: true, autocomplete: true }, { type: 3, name: "crew", description: "Which crew takes it", choices: [{ name: "North", value: "north" }, { name: "South", value: "south" }] }, { type: 5, name: "urgent", description: "Start this week" }] },
      { name: "crew", description: "Who is where today" },
    ]);
    expect(after.map((c) => c.name)).toEqual(["job", "crew"]);
    expect(after[0]!.id).toBe(before[0]!.id);
    expect(after[0]!.version).toBe(before[0]!.version); // unchanged, so the same version
    expect(after[0]).toMatchObject({ application_id: appId(), guild_id: GUILD_ID, type: 1, default_member_permissions: null });
    const global = await api.applicationCommands.createGlobalCommand(appId(), { name: "status", description: "Is dispatch up?" });
    expect(global).toMatchObject({ name: "status", dm_permission: true });
    expect(sentences()).toContain("Registered /status globally");
    const r = await call("POST", `/applications/${appId()}/commands`, { json: { name: "status", description: "Is dispatch up? (v2)" } });
    expect(r.status).toBe(200); // same name: overwritten, 200 not 201
    expect(r.json.id).toBe(global.id);
  });

  it("creates a webhook and executes it with wait=true", async () => {
    const hook = await api.channels.createWebhook(CH_JOBS, { name: "Quote alerts" });
    expect(hook).toMatchObject({ type: 1, channel_id: CH_JOBS, guild_id: GUILD_ID, name: "Quote alerts", application_id: appId(), user: { id: appId() } });
    expect(hook.token).toMatch(/^[0-9A-Za-z]{40}[0-9a-f]{28}$/);
    expect((hook as any).url).toBe(`${appUrl()}/api/webhooks/${hook.id}/${hook.token}`);
    const msg = await api.webhooks.execute(hook.id, hook.token!, { wait: true, content: "Quote sent to 9 Birch Court", username: "Quotes bot", embeds: [{ title: "$4,200" }] });
    expect(msg).toMatchObject({ webhook_id: hook.id, application_id: appId(), author: { id: hook.id, username: "Quotes bot", bot: true, discriminator: "0000" }, embeds: [{ title: "$4,200" }] });
    const noWait = await call("POST", `/webhooks/${hook.id}/${hook.token}`, { auth: null, json: { content: "fire and forget" } });
    expect(noWait.status).toBe(204);
    const edited = await api.webhooks.editMessage(hook.id, hook.token!, msg.id, { content: "Quote sent to 9 Birch Court (signed)" });
    expect(edited.content).toBe("Quote sent to 9 Birch Court (signed)");
    const bad = await call("POST", `/webhooks/${hook.id}/${"x".repeat(68)}`, { auth: null, json: { content: "nope" } });
    expect(bad).toMatchObject({ status: 401, json: { message: "Invalid Webhook Token", code: 50027 } });
  });

  it("the server's own webhook from Connect posts to #jobs", async () => {
    const url = connectFor({ id: "discord", name: "Discord", path: "/discord" }, srv.core.store.getSandbox(srv.sandbox.id)!, srv.url, { webhookSecrets: { discord: whsec() }, webhookTargets: {} }).fields.find((f) => f.id === "incoming-webhook")!.value;
    expect(url).toBe(discordWebhookUrl(appUrl(), key()));
    expect(url).not.toContain(key());
    const r = await fetch(`${url}?wait=true`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ content: "Lead: 3 Elm Street" }) });
    const m: any = await r.json();
    expect(r.status).toBe(200);
    expect(m).toMatchObject({ channel_id: CH_JOBS, webhook_id: WEBHOOK_ID, author: { username: "Job board" } });
    expect(m.application_id).toBeUndefined();
  });

  it("gives a role below its own, and is refused one above (Missing Permissions)", async () => {
    await api.guilds.addRoleToMember(GUILD_ID, USER_TOMAS, ROLE_CREW_LEAD);
    expect((await api.guilds.getMember(GUILD_ID, USER_TOMAS)).roles).toEqual([ROLE_CREW_LEAD]);
    await api.guilds.removeRoleFromMember(GUILD_ID, USER_TOMAS, ROLE_CREW_LEAD);
    const err = await api.guilds.addRoleToMember(GUILD_ID, USER_TOMAS, ROLE_OFFICE).catch((e) => e);
    expect(err).toBeInstanceOf(DiscordAPIError);
    expect(err).toMatchObject({ code: 50013, status: 403, message: "Missing Permissions" });
  });

  it("deletes one message and several at once", async () => {
    const a = await api.channels.createMessage(CH_CREW_NORTH, { content: "one" });
    const b = await api.channels.createMessage(CH_CREW_NORTH, { content: "two" });
    const c = await api.channels.createMessage(CH_CREW_NORTH, { content: "three" });
    await api.channels.deleteMessage(CH_CREW_NORTH, a.id);
    await api.channels.bulkDeleteMessages(CH_CREW_NORTH, [b.id, c.id]);
    const err = await api.channels.getMessage(CH_CREW_NORTH, b.id).catch((e) => e);
    expect(err).toMatchObject({ code: 10008, status: 404 });
  });
});

describe("Discord: the wire", () => {
  it("refuses a missing or wrong token in Discord's shape", async () => {
    for (const auth of [null, "Bot nope", `Bearer ${key()}`, `Bot ${srv.sandbox.publicKey}`, key()]) {
      const r = await call("GET", "/users/@me", { auth });
      expect(r.status, String(auth)).toBe(401);
      expect(r.json).toEqual({ message: "401: Unauthorized", code: 0 });
    }
  });

  it("puts rate-limit headers on answers", async () => {
    const r = await call("GET", `/channels/${CH_JOBS}`);
    expect(r.headers.get("x-ratelimit-limit")).toBe("5");
    expect(r.headers.get("x-ratelimit-remaining")).toBe("4");
    expect(Number(r.headers.get("x-ratelimit-reset"))).toBeGreaterThan(Date.now() / 1000);
    expect(r.headers.get("x-ratelimit-reset-after")).toBe("1.000");
    expect(r.headers.get("x-ratelimit-bucket")).toMatch(/^[0-9a-f]{32}$/);
    // The bucket leaves out the channel id, as Discord's does.
    expect((await call("GET", `/channels/${CH_CREW_NORTH}`)).headers.get("x-ratelimit-bucket")).toBe(r.headers.get("x-ratelimit-bucket"));
  });

  it("makes real snowflakes, as strings", async () => {
    const t0 = Date.now();
    const r = await call("POST", `/channels/${CH_JOBS}/messages`, { json: { content: "snowflake" } });
    expect(typeof r.json.id).toBe("string");
    expect(r.json.id).toMatch(/^\d{17,20}$/);
    expect(Math.abs(snowflakeTime(r.json.id) - t0)).toBeLessThan(5000);
    expect(Date.parse(r.json.timestamp)).toBe(snowflakeTime(r.json.id));
    expect(r.json.timestamp).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d{6})?\+00:00$/);
  });

  it("answers Discord's error codes", async () => {
    expect((await call("GET", "/channels/1")).json).toEqual({ message: "Unknown Channel", code: 10003 });
    expect((await call("GET", `/channels/${CH_JOBS}/messages/1`)).json).toEqual({ message: "Unknown Message", code: 10008 });
    const office = await call("POST", `/channels/${CH_OFFICE}/messages`, { json: { content: "can the bot see this?" } });
    expect(office).toMatchObject({ status: 403, json: { message: "Missing Access", code: 50001 } });
    expect((await call("GET", `/guilds/${OTHER_GUILD_ID}`)).json).toEqual({ message: "Missing Access", code: 50001 });
    expect((await call("POST", `/channels/${CH_JOBS}/messages`, { json: {} })).json).toEqual({ message: "Cannot send an empty message", code: 50006 });
    expect((await call("GET", `/guilds/${GUILD_ID}/members/1`)).json).toEqual({ message: "Unknown Member", code: 10007 });
    expect((await call("PUT", `/channels/${CH_JOBS}/messages/1/reactions/%F0%9F%91%8D/@me`)).json.code).toBe(10008);
    expect((await call("POST", `/channels/${CH_JOBS}/messages`, { body: "{nope", headers: { "content-type": "application/json" } })).json).toEqual({ message: "The request body contains invalid JSON.", code: 50109 });
    expect(sentences()).toContain("Couldn't post in #office: Missing Access (Discord error 50001, HTTP 403)");
  });

  it("checks embeds, components and allowed_mentions with 50035 and the field's path", async () => {
    const tooMany = await call("POST", `/channels/${CH_JOBS}/messages`, { json: { embeds: Array.from({ length: 11 }, (_, i) => ({ title: `e${i}` })) } });
    expect(tooMany.json).toEqual({ message: "Invalid Form Body", code: 50035, errors: { embeds: { _errors: [{ code: "BASE_TYPE_MAX_LENGTH", message: "Must be 10 or fewer in length." }] } } });
    const big = await call("POST", `/channels/${CH_JOBS}/messages`, { json: { embeds: [{ description: "a".repeat(4000) }, { description: "b".repeat(2001) }] } });
    expect(big.json.errors.embeds._errors[0].code).toBe("MAX_EMBED_SIZE_EXCEEDED");
    const field = await call("POST", `/channels/${CH_JOBS}/messages`, { json: { embeds: [{ title: "t", fields: [{ name: "n" }] }] } });
    expect(field.json.errors).toEqual({ embeds: { "0": { fields: { "0": { value: { _errors: [{ code: "BASE_TYPE_REQUIRED", message: "This field is required" }] } } } } } });
    const wide = await call("POST", `/channels/${CH_JOBS}/messages`, { json: { content: "x", components: [{ type: 1, components: Array.from({ length: 6 }, (_, i) => ({ type: 2, style: 1, label: `b${i}`, custom_id: `b${i}` })) }] } });
    expect(wide.json.errors.components["0"].components._errors[0].code).toBe("COMPONENT_LAYOUT_WIDTH_EXCEEDED");
    const noId = await call("POST", `/channels/${CH_JOBS}/messages`, { json: { content: "x", components: [{ type: 1, components: [{ type: 2, style: 1, label: "Go" }] }] } });
    expect(noId.json.errors.components["0"].components["0"].custom_id._errors[0].code).toBe("BASE_TYPE_REQUIRED");
    const notRow = await call("POST", `/channels/${CH_JOBS}/messages`, { json: { content: "x", components: [{ type: 2, style: 1, label: "Go", custom_id: "go" }] } });
    expect(notRow.status).toBe(400);
    const am = await call("POST", `/channels/${CH_JOBS}/messages`, { json: { content: "hi", allowed_mentions: { parse: ["users"], users: [USER_DANA] } } });
    expect(am.json.errors.allowed_mentions._errors[0].code).toBe("MESSAGE_ALLOWED_MENTIONS_PARSE_EXCLUSIVE");
    const cmd = await call("POST", `/applications/${appId()}/guilds/${GUILD_ID}/commands`, { json: { name: "Bad Name", description: "x", options: [{ type: 3, name: "a", description: "a" }, { type: 3, name: "b", description: "b", required: true }] } });
    expect(Object.keys(cmd.json.errors)).toEqual(["name", "options"]);
    expect(cmd.json.errors.options["1"].required._errors[0].message).toBe("Required options must be placed before non-required options");
    expect(sentences().some((s) => s.startsWith("Couldn't post in #jobs: Invalid Form Body \u2014 embeds: Must be 10 or fewer in length. (Discord error 50035, HTTP 400)"))).toBe(true);
  });

  it("mentions follow allowed_mentions; the bot can't ping @everyone without the permission", async () => {
    const all = await call("POST", `/channels/${CH_JOBS}/messages`, { json: { content: `<@${USER_MARCUS}> and <@&${ROLE_CREW_LEAD}>, @everyone` } });
    expect(all.json.mentions.map((u: any) => u.id)).toEqual([USER_MARCUS]);
    expect(all.json.mention_roles).toEqual([ROLE_CREW_LEAD]);
    expect(all.json.mention_everyone).toBe(false);
    const none = await call("POST", `/channels/${CH_JOBS}/messages`, { json: { content: `<@${USER_MARCUS}>`, allowed_mentions: { parse: [] } } });
    expect(none.json.mentions).toEqual([]);
  });

  it("takes files as multipart with payload_json and files[n], and serves them back", async () => {
    const fd = new FormData();
    fd.set("payload_json", JSON.stringify({ content: "Photos from the roof", attachments: [{ id: 0, description: "North slope" }], embeds: [{ title: "Roof", image: { url: "attachment://roof.txt" } }] }));
    fd.set("files[0]", new Blob(["shingles everywhere"], { type: "text/plain" }), "roof.txt");
    const r = await call("POST", `/channels/${CH_JOBS}/messages`, { body: fd });
    expect(r.status).toBe(200);
    const a = r.json.attachments[0];
    expect(a).toMatchObject({ filename: "roof.txt", size: 19, content_type: "text/plain", description: "North slope" });
    expect(a.id).toMatch(/^\d{17,20}$/);
    expect(r.json.embeds[0].image.url).toBe(a.url);
    const dl = await fetch(a.url);
    expect(await dl.text()).toBe("shingles everywhere");
    expect((await fetch(a.url.replace(/hm=[0-9a-f]+/, "hm=0"))).status).toBe(401);
    // With @discordjs/core's `files`.
    const m = await api.channels.createMessage(CH_JOBS, { content: "Invoice", files: [{ name: "invoice.csv", data: Buffer.from("a,b\n1,2\n") }] });
    expect(m.attachments[0]).toMatchObject({ filename: "invoice.csv", size: 8 });
  });

  it("answers API v9 and unversioned paths like v10, and refuses the versions it doesn't keep", async () => {
    expect((await call("GET", "/users/@me", { base: `${appUrl()}/api/v9` })).json.id).toBe(appId());
    expect((await call("GET", "/users/@me", { base: `${appUrl()}/api` })).json.id).toBe(appId());
    expect((await call("GET", "/users/@me", { base: `${appUrl()}/api/v8` })).status).toBe(400);
    expect((await call("GET", "/nothing/here")).json).toEqual({ message: "404: Not Found", code: 0 });
  });

  it("Break things answers in Discord's shape: 429 with retry_after, 500, turned off", async () => {
    srv.core.setBehavior(srv.sandbox.id, "discord", { mode: "errors", errorStatus: 429 });
    const r = await call("GET", "/users/@me");
    expect(r.status).toBe(429);
    expect(r.json).toEqual({ message: "You are being rate limited.", retry_after: 1, global: false });
    expect(r.headers.get("retry-after")).toBe("1");
    expect(r.headers.get("x-ratelimit-remaining")).toBe("0");
    expect(r.headers.get("x-ratelimit-scope")).toBe("user");
    srv.core.setBehavior(srv.sandbox.id, "discord", { mode: "errors", errorStatus: 500 });
    expect((await call("GET", "/users/@me")).json).toEqual({ message: "500: Internal Server Error", code: 0 });
    const err = await api.users.getCurrent().catch((e) => e);
    expect(err.status).toBe(500);
    srv.core.setBehavior(srv.sandbox.id, "discord", { mode: "normal" });
    srv.core.setAppEnabled(srv.sandbox.id, "discord", false);
    try {
      expect(await call("GET", "/users/@me")).toMatchObject({ status: 404, json: { message: "404: Not Found", code: 0 } });
    } finally {
      srv.core.setAppEnabled(srv.sandbox.id, "discord", true);
    }
  });
});

describe("Discord: interactions over HTTP", { timeout: 15_000 }, () => {
  it("signs every interaction so discord-interactions' verifyKey accepts it, with Connect's public key", async () => {
    const ep = await endpoint(() => ({ body: { type: 4, data: { content: "ok" } } }));
    try {
      await runTrigger("slash-command", { address: "5 Pine Road" });
      const hit = ep.hits[0]!;
      expect(hit.valid).toBe(true);
      expect(hit.headers["x-signature-timestamp"]).toMatch(/^\d{10}$/);
      expect(await verifyKey(hit.body.replace("5 Pine Road", "6 Pine Road"), String(hit.headers["x-signature-ed25519"]), String(hit.headers["x-signature-timestamp"]), publicKey())).toBe(false);
      const fromConnect = connectFor({ id: "discord", name: "Discord", path: "/discord" }, srv.core.store.getSandbox(srv.sandbox.id)!, srv.url, { webhookSecrets: { discord: whsec() }, webhookTargets: {} }).fields.find((f) => f.id === "public-key")!.value;
      expect(fromConnect).toBe(publicKey());
    } finally {
      await ep.close();
    }
  });

  it("Discord's endpoint check: PING answered with PONG, and a bad signature refused with 401", async () => {
    const good = await endpoint(() => ({}));
    try {
      const r = await runTrigger("endpoint-check");
      expect(r.message).toBe("Your app answered the PING with PONG and refused the badly signed one with 401. Discord would save this Interactions Endpoint URL.");
      expect(good.hits[0]!.json).toMatchObject({ type: 1, application_id: appId(), version: 1 });
      expect(good.hits[0]!.valid).toBe(true);
      expect(good.hits[1]!.valid).toBe(false);
    } finally {
      await good.close();
    }
    const careless = await endpoint(() => ({}), { verify: false });
    try {
      const r = await runTrigger("endpoint-check");
      expect(r.message).toContain("answered the badly signed one with 200, not 401. Discord would refuse this Interactions Endpoint URL");
    } finally {
      await careless.close();
    }
  });

  it("a slash command answered with a message (type 4) posts it in the channel", async () => {
    const ep = await endpoint((i) => ({ body: { type: InteractionResponseType.ChannelMessageWithSource, data: { content: `Booked ${i.data.options.find((o: any) => o.name === "address").value} for crew ${i.data.options.find((o: any) => o.name === "crew").value}` } } }));
    try {
      const r = await runTrigger("slash-command", { by: "marcus", address: "14 Orchard Lane", crew: "south", urgent: "yes" });
      expect(r.message).toBe("Marcus Lee ran /job address:14 Orchard Lane crew:south urgent:true in #jobs. Your app answered in its HTTP answer with \u201cBooked 14 Orchard Lane for crew south\u201d in #jobs.");
      const i = ep.hits[0]!.json;
      expect(i).toMatchObject({ type: InteractionType.ApplicationCommand, application_id: appId(), channel_id: CH_JOBS, guild_id: GUILD_ID, version: 1, locale: "en-US", context: 0, authorizing_integration_owners: { "0": GUILD_ID }, member: { user: { id: USER_MARCUS }, roles: [ROLE_CREW_LEAD] }, data: { name: "job", type: 1, guild_id: GUILD_ID } });
      expect(i.member.permissions).toMatch(/^\d+$/);
      expect(i.app_permissions).toMatch(/^\d+$/);
      expect(Buffer.from(i.token, "base64url").toString()).toMatch(/^interaction:/);
      const [m] = await api.channels.getMessages(CH_JOBS, { limit: 1 });
      expect(m).toMatchObject({ type: 20, content: "Booked 14 Orchard Lane for crew south", author: { id: appId() }, webhook_id: appId(), application_id: appId(), interaction_metadata: { id: i.id, type: 2, user: { id: USER_MARCUS } }, interaction: { name: "job" } });
      expect(sentences()).not.toContain(undefined);
    } finally {
      await ep.close();
    }
  });

  it("deferred (type 5), then a followup and an edit of the original response", async () => {
    let seen: any;
    const ep = await endpoint((i) => {
      seen = i;
      return { body: { type: InteractionResponseType.DeferredChannelMessageWithSource } };
    });
    try {
      const r = await runTrigger("slash-command", { command: "job" });
      expect(r.message).toContain("by deferring");
      const loading = await api.interactions.getOriginalReply(appId(), seen.token);
      expect(loading.flags! & MessageFlags.Loading).toBeTruthy();
      // A followup right after a deferral edits the "thinking" message (backwards compatibility).
      const first = await api.interactions.followUp(appId(), seen.token, { content: "Crew north booked for Monday." });
      expect(first.id).toBe(loading.id);
      expect(first.flags! & MessageFlags.Loading).toBe(0);
      const second = await api.interactions.followUp(appId(), seen.token, { content: "Only you see this.", flags: MessageFlags.Ephemeral });
      expect(second.id).not.toBe(loading.id);
      expect(second.flags).toBe(MessageFlags.Ephemeral);
      const edited = await api.interactions.editReply(appId(), seen.token, { content: "Crew north booked for Monday 7am." });
      expect(edited.content).toBe("Crew north booked for Monday 7am.");
      // The ephemeral followup isn't in the channel.
      expect((await api.channels.getMessages(CH_JOBS, { limit: 3 })).map((m) => m.id)).not.toContain(second.id);
      await api.interactions.deleteReply(appId(), seen.token, second.id);
      expect(sentences()).toContain("Edited the original response to /job from Marcus Lee: \u201cCrew north booked for Monday 7am.\u201d");
    } finally {
      await ep.close();
    }
  });

  it("answers through the callback endpoint (and a second answer is 40060)", async () => {
    let second: any;
    const ep = await endpoint(async (i) => {
      const r = await api.interactions.reply(i.id, i.token, { content: "On it.", with_response: true });
      expect(r).toMatchObject({ interaction: { id: i.id, type: 2, response_message_loading: false, response_message_ephemeral: false }, resource: { type: 4, message: { content: "On it." } } });
      second = await call("POST", `/interactions/${i.id}/${i.token}/callback`, { auth: null, json: { type: 4, data: { content: "twice" } } });
      return { status: 202 };
    });
    try {
      const r = await runTrigger("slash-command");
      expect(r.message).toBe("Marcus Lee ran /job address:14 Orchard Lane in #jobs. Your app answered with the callback endpoint with \u201cOn it.\u201d in #jobs.");
      // The app's second try races the trigger's answer: wait for it.
      await waitFor(() => second, 5000);
      expect(second.json).toEqual({ message: "Interaction has already been acknowledged.", code: 40060 });
    } finally {
      await ep.close();
    }
  });

  it("a button click (MESSAGE_COMPONENT) answered with UPDATE_MESSAGE (type 7) edits the message", async () => {
    const msg = await api.channels.createMessage(CH_JOBS, { content: "Gutter quote: approve?", components: [{ type: 1, components: [{ type: 2, style: 3, label: "Approve", custom_id: "approve:quote-9" }, { type: 2, style: 4, label: "Reject", custom_id: "reject:quote-9" }] }] });
    const ep = await endpoint((i) => ({ body: { type: InteractionResponseType.UpdateMessage, data: { content: `${i.data.custom_id === "reject:quote-9" ? "Rejected" : "Approved"} by ${i.member.user.global_name}`, components: [] } } }));
    try {
      const r = await runTrigger("button-clicked", { custom_id: "reject:quote-9", by: "dana" });
      expect(r.message).toBe("Dana Whitfield clicked the \u201cReject\u201d button in #jobs. Your app answered in its HTTP answer by updating the message to \u201cRejected by Dana Whitfield\u201d.");
      const i = ep.hits[0]!.json;
      expect(i).toMatchObject({ type: 3, data: { custom_id: "reject:quote-9", component_type: 2, id: 3 }, message: { id: msg.id } });
      const after = await api.channels.getMessage(CH_JOBS, msg.id);
      expect(after).toMatchObject({ content: "Rejected by Dana Whitfield", components: [] });
    } finally {
      await ep.close();
    }
  });

  it("a modal (type 9), then the modal is submitted (MODAL_SUBMIT) and answered", async () => {
    const ep = await endpoint((i) => {
      if (i.type === 2) return { body: { type: InteractionResponseType.Modal, data: { custom_id: "job_notes", title: "Job notes", components: [{ type: 1, components: [{ type: 4, custom_id: "notes", label: "Notes", style: 2 }] }] } } };
      return { body: { type: 4, data: { content: `Saved: ${i.data.components[0].components[0].value}`, flags: 64 } } };
    });
    try {
      expect((await runTrigger("slash-command")).message).toContain("by opening the modal \u201cJob notes\u201d");
      const r = await runTrigger("modal-submitted", { values: JSON.stringify({ notes: "Bring the long ladder" }) });
      expect(r.message).toBe("Marcus Lee submitted the modal \u201cJob notes\u201d. Your app answered in its HTTP answer with \u201cSaved: Bring the long ladder\u201d that only they see.");
      expect(ep.hits[1]!.json).toMatchObject({ type: 5, data: { custom_id: "job_notes", components: [{ type: 1, components: [{ type: 4, custom_id: "notes", value: "Bring the long ladder" }] }] } });
      await expect(runTrigger("modal-submitted")).rejects.toThrow(/no open modal/);
    } finally {
      await ep.close();
    }
  });

  it("autocomplete: the focused option goes out, the choices come back", async () => {
    const ep = await endpoint(() => ({ body: { type: 8, data: { choices: [{ name: "14 Orchard Lane", value: "14 Orchard Lane" }, { name: "140 Orchard Way", value: "140 Orchard Way" }] } } }));
    try {
      const r = await runTrigger("autocomplete", { text: "14 Orch" });
      expect(r.message).toBe("Priya Shah typed \u201c14 Orch\u201d in /job address. Your app suggested \u201c14 Orchard Lane\u201d, \u201c140 Orchard Way\u201d.");
      expect(ep.hits[0]!.json.data.options).toEqual([{ type: 3, name: "address", value: "14 Orch", focused: true }]);
    } finally {
      await ep.close();
    }
  });

  it("an answer after 3 seconds is too late: Discord's “This interaction failed”, and the token is dead", async () => {
    let tok: any;
    const ep = await endpoint((i) => {
      tok = i;
      return { delayMs: 3300, body: { type: 4, data: { content: "Too late" } } };
    });
    try {
      const r = await runTrigger("slash-command");
      expect(r.message).toBe("Marcus Lee ran /job address:14 Orchard Lane in #jobs. Your app didn't answer within 3 seconds, so Discord shows Marcus Lee \u201cThis interaction failed\u201d and the token no longer works.");
      expect((await api.channels.getMessages(CH_JOBS, { limit: 5 })).some((m) => m.content === "Too late")).toBe(false);
      const late = await call("POST", `/interactions/${tok.id}/${tok.token}/callback`, { auth: null, json: { type: 4, data: { content: "Still too late" } } });
      expect(late.json).toEqual({ message: "Unknown interaction", code: 10062 });
      expect(sentences()[0]).toMatch(/^Couldn't answer \/job from Marcus Lee: more than 3 seconds had passed/);
    } finally {
      await ep.close();
    }
  }, 10_000);

  it("an endpoint that answers 401 to a good signature fails the interaction", async () => {
    const ep = await endpoint(() => ({ status: 401 }));
    try {
      const r = await runTrigger("slash-command");
      expect(r.message).toContain("Your app answered 401 (it refused the signature), so Discord shows");
    } finally {
      await ep.close();
    }
  });

  it("the triggers say what to set when there's no Interactions Endpoint URL, and mentions are stored", async () => {
    await expect(runTrigger("slash-command")).rejects.toThrow(/Interactions Endpoint URL/);
    const r = await runTrigger("mention-bot", { text: "is truck 2 fixed?" });
    expect(r.message).toMatch(/Gateway .* which Lookalyke doesn't simulate/);
    const [m] = await api.channels.getMessages(CH_JOBS, { limit: 1 });
    expect(m).toMatchObject({ content: `<@${appId()}> is truck 2 fixed?`, author: { id: USER_PRIYA }, mentions: [{ id: appId(), bot: true }] });
  });
});

describe("Discord: what Discord refuses, and the answers it waits for", { timeout: 15_000 }, () => {
  const post = (json: unknown, ch = CH_JOBS) => call("POST", `/channels/${ch}/messages`, { json });
  const codeAt = (r: { json: any }, ...at: Array<string | number>) => at.reduce((o: any, k) => o?.[String(k)], r.json?.errors)?._errors?.[0]?.code;
  /** Deny the bot some permissions in a channel for one test (an overwrite on the bot itself). */
  const deny = (ch: string, bits: bigint | null) =>
    srv.core.withLk(srv.sandbox.id, "discord", (lk) => {
      const c = lk.state.channels.find((x: any) => x.id === ch);
      c.permission_overwrites = (c.permission_overwrites ?? []).filter((o: any) => o.id !== appId());
      if (bits !== null) c.permission_overwrites.push({ id: appId(), type: 1, allow: "0", deny: bits.toString() });
    });

  it("a 202 with nothing in it leaves the app the rest of the 3 seconds to call the callback", async () => {
    const ep = await endpoint((i) => {
      setTimeout(() => void api.interactions.reply(i.id, i.token, { content: "Looking it up." }).catch(() => {}), 400);
      return { status: 202 };
    });
    try {
      const r = await runTrigger("slash-command");
      expect(r.message).toBe("Marcus Lee ran /job address:14 Orchard Lane in #jobs. Your app answered with the callback endpoint with “Looking it up.” in #jobs.");
    } finally {
      await ep.close();
    }
    // ...and an app that never calls it has failed the interaction, but only once the 3 seconds are up.
    let tok: any;
    const silent = await endpoint((i) => {
      tok = i;
      return { status: 202 };
    });
    try {
      const started = Date.now();
      const r = await runTrigger("slash-command");
      expect(Date.now() - started).toBeGreaterThanOrEqual(2900);
      expect(r.message).toBe("Marcus Lee ran /job address:14 Orchard Lane in #jobs. Your app answered 202 without an interaction response (JSON with a type) and didn't call the callback endpoint within 3 seconds, so Discord shows Marcus Lee “This interaction failed” and the token no longer works.");
      const late = await call("POST", `/interactions/${tok.id}/${tok.token}/callback`, { auth: null, json: { type: 4, data: { content: "late" } } });
      expect(late.json).toEqual({ message: "Unknown interaction", code: 10062 });
    } finally {
      await silent.close();
    }
  });

  it("someone else's message: the bot can only hide its embeds, and needs Manage Messages for that", async () => {
    const theirs = (await api.channels.getMessages(CH_JOBS, { limit: 100 })).find((m) => m.author.id === USER_PRIYA)!;
    const at = `/channels/${CH_JOBS}/messages/${theirs.id}`;
    expect(await call("PATCH", at, { json: { content: "rewritten" } })).toMatchObject({ status: 403, json: { code: 50005, message: "Cannot edit a message authored by another user" } });
    expect(await call("PATCH", at, { json: { flags: 4, content: "rewritten" } })).toMatchObject({ status: 403, json: { code: 50005 } });
    expect(await call("PATCH", at, { json: {} })).toMatchObject({ status: 403, json: { code: 50005 } });
    const hidden = await call("PATCH", at, { json: { flags: 4 } });
    expect(hidden.status).toBe(200);
    expect(hidden.json.flags & 4).toBe(4);
    expect(hidden.json).toMatchObject({ content: theirs.content, edited_timestamp: null, author: { id: USER_PRIYA } });
    expect(sentences()[0]).toBe("Hid the embeds on Priya Shah's message in #jobs");
    expect((await call("PATCH", at, { json: { flags: 0 } })).json.flags & 4).toBe(0);
    deny(CH_JOBS, 1n << 13n);
    try {
      expect(await call("PATCH", at, { json: { flags: 4 } })).toMatchObject({ status: 403, json: { code: 50013, message: "Missing Permissions" } });
    } finally {
      deny(CH_JOBS, null);
    }
  });

  it("a webhook the app made always sends components; anyone else's only with with_components, and none you can click", async () => {
    const row = [{ type: 1, components: [{ type: 2, style: 1, label: "Take it", custom_id: "take" }] }];
    const link = [{ type: 1, components: [{ type: 2, style: 5, label: "Open", url: "https://jobs.example/9-birch" }] }];
    const mine = await api.channels.createWebhook(CH_JOBS, { name: "Dispatch board" });
    const sent = await call("POST", `/webhooks/${mine.id}/${mine.token}?wait=true`, { auth: null, json: { content: "Who takes 9 Birch Court?", components: row } });
    expect(sent.status).toBe(200);
    expect(sent.json.components[0].components[0]).toMatchObject({ type: 2, custom_id: "take" });
    const theirs = discordWebhookUrl(appUrl(), key());
    const send = async (q: string, components: unknown) => {
      const r = await fetch(`${theirs}?wait=true${q}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ content: "Lead", components }) });
      return { status: r.status, json: (await r.json()) as any };
    };
    expect((await send("", row)).json.components).toEqual([]);
    expect((await send("&with_components=true", link)).json.components[0].components[0]).toMatchObject({ style: 5, url: "https://jobs.example/9-birch" });
    const clickable = await send("&with_components=true", row);
    expect(clickable.status).toBe(400);
    expect(clickable.json).toMatchObject({ code: 50035, errors: { components: { _errors: [{ code: "INTERACTIVE_COMPONENTS_NOT_ALLOWED" }] } } });
  });

  it("a cursor that isn't a snowflake is a 400, not a crash", async () => {
    // The seeded job message: it has a reaction, and the thread started from it shares its id.
    const theirs = (await api.channels.getMessages(CH_JOBS, { limit: 100 })).find((m) => m.content.startsWith("New job: 14 Orchard Lane"))!;
    for (const p of [
      "/users/@me/guilds?after=abc",
      "/users/@me/guilds?before=1.5",
      `/guilds/${GUILD_ID}/members?limit=5&after=abc`,
      `/channels/${CH_JOBS}/messages/${theirs.id}/reactions/${encodeURIComponent("✅")}?after=abc`,
      `/channels/${theirs.id}/thread-members?after=-1`,
    ]) {
      const r = await call("GET", p);
      const name = p.includes("before=") ? "before" : "after";
      expect([p, r.status, r.json?.code, codeAt(r, name)]).toEqual([p, 400, 50035, "NUMBER_TYPE_COERCE"]);
    }
    const pins = await call("GET", `/channels/${CH_JOBS}/messages/pins?before=yesterday`);
    expect([pins.status, codeAt(pins, "before")]).toEqual([400, "DATE_TIME_TYPE_PARSE"]);
    expect((await call("GET", `/channels/${CH_JOBS}/messages/pins?before=2030-01-01T00:00:00Z`)).status).toBe(200);
    expect((await call("GET", `/guilds/${GUILD_ID}/members?limit=5&after=${USER_DANA}`)).status).toBe(200);
    const bulk = await call("POST", `/channels/${CH_CREW_NORTH}/messages/bulk-delete`, { json: { messages: [theirs.id, "not-an-id"] } });
    expect([bulk.status, codeAt(bulk, "messages", 1)]).toEqual([400, "NUMBER_TYPE_COERCE"]);
  });

  it("an edit that would leave a message empty is refused, and changes nothing", async () => {
    const empty = { status: 400, json: { code: 50006, message: "Cannot send an empty message" } };
    const m = await api.channels.createMessage(CH_CREW_NORTH, { content: "Truck 2 is back from the shop" });
    const at = `/channels/${CH_CREW_NORTH}/messages/${m.id}`;
    expect(await call("PATCH", at, { json: { content: "" } })).toMatchObject(empty);
    expect(await call("PATCH", at, { json: { content: "   " } })).toMatchObject(empty);
    expect((await call("GET", at)).json).toMatchObject({ content: "Truck 2 is back from the shop", edited_timestamp: null });
    expect((await call("PATCH", at, { json: { embeds: [] } })).status).toBe(200);
    // A webhook's message, with its token.
    const hook = await api.channels.createWebhook(CH_CREW_NORTH, { name: "Yard notes" });
    const posted = await api.webhooks.execute(hook.id, hook.token!, { wait: true, content: "Shingles delivered" });
    expect(await call("PATCH", `/webhooks/${hook.id}/${hook.token}/messages/${posted.id}`, { auth: null, json: { content: "" } })).toMatchObject(empty);
    expect((await call("GET", `/webhooks/${hook.id}/${hook.token}/messages/${posted.id}`, { auth: null })).json.content).toBe("Shingles delivered");
    // An interaction's original response.
    let tok: any;
    const ep = await endpoint((i) => {
      tok = i;
      return { body: { type: 4, data: { content: "Found it." } } };
    });
    try {
      await runTrigger("slash-command");
      const original = `/webhooks/${appId()}/${tok.token}/messages/@original`;
      expect(await call("PATCH", original, { auth: null, json: { content: "" } })).toMatchObject(empty);
      expect((await call("GET", original, { auth: null })).json.content).toBe("Found it.");
    } finally {
      await ep.close();
    }
    // UPDATE_MESSAGE (type 7) that empties the message the button is on.
    const withButton = await api.channels.createMessage(CH_JOBS, { content: "Close out 14 Orchard Lane?", components: [{ type: 1, components: [{ type: 2, style: 3, label: "Close out", custom_id: "close:14-orchard" }] }] });
    const wipe = await endpoint(() => ({ body: { type: 7, data: { content: "", components: [] } } }));
    try {
      const r = await runTrigger("button-clicked", { custom_id: "close:14-orchard" });
      expect(r.message).toContain("Your app's answer was refused");
      expect(r.message).toContain("Cannot send an empty message");
      expect(await api.channels.getMessage(CH_JOBS, withButton.id)).toMatchObject({ content: "Close out 14 Orchard Lane?", components: [{ components: [{ custom_id: "close:14-orchard" }] }] });
    } finally {
      await wipe.close();
    }
  });

  it("a webhook can't be moved to a channel the bot can't manage webhooks in", async () => {
    const hook = await api.channels.createWebhook(CH_JOBS, { name: "Moves" });
    expect(await call("PATCH", `/webhooks/${hook.id}`, { json: { channel_id: CH_OFFICE } })).toMatchObject({ status: 403, json: { code: 50001, message: "Missing Access" } });
    deny(CH_CREW_NORTH, 1n << 29n);
    try {
      expect(await call("PATCH", `/webhooks/${hook.id}`, { json: { channel_id: CH_CREW_NORTH } })).toMatchObject({ status: 403, json: { code: 50013, message: "Missing Permissions" } });
      expect((await call("GET", `/webhooks/${hook.id}`)).json.channel_id).toBe(CH_JOBS);
    } finally {
      deny(CH_CREW_NORTH, null);
    }
    expect((await call("PATCH", `/webhooks/${hook.id}`, { json: { channel_id: CH_CREW_NORTH } })).json).toMatchObject({ id: hook.id, channel_id: CH_CREW_NORTH });
  });

  it("checks what a message is made of: blank content, empty embeds, URLs, tts, flags, colors and attachments", async () => {
    const empty = { status: 400, json: { code: 50006 } };
    expect(await post({ content: "   " })).toMatchObject(empty);
    expect(await post({ content: " \n\t" })).toMatchObject(empty);
    for (const e of [{}, { color: 0xb4531a }, { url: "https://maple.example" }, { timestamp: "2026-12-06T09:00:00.000Z" }]) {
      const r = await post({ embeds: [e] });
      expect([JSON.stringify(e), r.status, codeAt(r, "embeds", 0, "description")]).toEqual([JSON.stringify(e), 400, "BASE_TYPE_REQUIRED"]);
    }
    expect((await post({ embeds: [{ footer: { text: "only a footer" } }] })).status).toBe(200);
    expect(codeAt(await post({ embeds: [{ title: "t", url: "not a url" }] }), "embeds", 0, "url")).toBe("URL_TYPE_INVALID_URL");
    const ftp = await post({ embeds: [{ title: "t", url: "ftp://files.example/a" }] });
    expect(ftp.json.errors.embeds["0"].url._errors[0]).toEqual({ code: "URL_TYPE_INVALID_SCHEME", message: "Scheme \"ftp\" is not supported. Scheme must be one of ('http', 'https')." });
    expect(codeAt(await post({ embeds: [{ title: "t", image: { url: "data:image/png;base64,AAAA" } }] }), "embeds", 0, "image", "url")).toBe("URL_TYPE_INVALID_SCHEME");
    expect(codeAt(await post({ embeds: [{ title: "t", author: { name: "a", icon_url: "nope" } }] }), "embeds", 0, "author", "icon_url")).toBe("URL_TYPE_INVALID_URL");
    const js = await post({ content: "x", components: [{ type: 1, components: [{ type: 2, style: 5, label: "Go", url: "javascript:alert(1)" }] }] });
    expect(codeAt(js, "components", 0, "components", 0, "url")).toBe("URL_TYPE_INVALID_SCHEME");
    expect((await post({ content: "x", components: [{ type: 1, components: [{ type: 2, style: 5, label: "Open in Discord", url: "discord://-/channels/1/2" }] }] })).status).toBe(200);
    expect((await post({ content: "x", tts: "maybe" })).json.errors).toEqual({ tts: { _errors: [{ code: "BOOLEAN_TYPE_CONVERT", message: "Must be either true or false." }] } });
    expect((await post({ content: "x", tts: false })).status).toBe(200);
    expect((await post({ content: "x", flags: "abc" })).json.errors).toEqual({ flags: { _errors: [{ code: "NUMBER_TYPE_COERCE", message: "Value \"abc\" is not int." }] } });
    expect((await post({ content: "x", flags: "4" })).json.flags).toBe(4);
    expect(codeAt(await post({ embeds: [{ title: "t", color: -1 }] }), "embeds", 0, "color")).toBe("NUMBER_TYPE_MIN");
    expect(codeAt(await post({ embeds: [{ title: "t", color: 0x1000000 }] }), "embeds", 0, "color")).toBe("NUMBER_TYPE_MAX");
    expect(codeAt(await post({ embeds: [{ title: "t", color: "red" }] }), "embeds", 0, "color")).toBe("NUMBER_TYPE_COERCE");
    const noFile = await post({ content: "x", attachments: [{ id: 0, filename: "roof.png" }] });
    expect(noFile.json.errors).toEqual({ attachments: { "0": { _errors: [{ code: "ATTACHMENT_NOT_FOUND", message: "Attachment data not found" }] } } });
    // On an edit, an entry may name an attachment the message already has (to keep it), and nothing else.
    const fd = new FormData();
    fd.set("payload_json", JSON.stringify({ content: "Photo" }));
    fd.set("files[0]", new Blob(["pixels"], { type: "image/png" }), "roof.png");
    const withFile = await call("POST", `/channels/${CH_CREW_NORTH}/messages`, { body: fd });
    const at = `/channels/${CH_CREW_NORTH}/messages/${withFile.json.id}`;
    expect((await call("PATCH", at, { json: { attachments: [{ id: withFile.json.attachments[0].id }] } })).json.attachments).toHaveLength(1);
    expect(codeAt(await call("PATCH", at, { json: { attachments: [{ id: "123456789012345678" }] } }), "attachments", 0)).toBe("ATTACHMENT_NOT_FOUND");
  });

  it("autocomplete choices need a name and a value; answers Lookalyke doesn't act out say so", async () => {
    const bad = await endpoint(() => ({ body: { type: 8, data: { choices: [{ name: "", value: "a" }, { name: "No value" }, "14 Orchard Lane"] } } }));
    try {
      const r = await runTrigger("autocomplete", { text: "14" });
      expect(r.message).toContain("Your app's answer was refused");
      expect(r.message).toContain("Must be between 1 and 100 in length.");
    } finally {
      await bad.close();
    }
    let answer: any;
    const ep = await endpoint(async (i) => {
      answer = await call("POST", `/interactions/${i.id}/${i.token}/callback`, { auth: null, json: { type: 12 } });
      return { body: { type: 4, data: { content: "ok" } } };
    });
    try {
      await runTrigger("slash-command");
      expect(answer.status).toBe(400);
      expect(answer.json.message).toBe("Lookalyke doesn't simulate the LAUNCH_ACTIVITY (12) interaction response. It acts out 1, 4, 5, 6, 7, 8 and 9.");
    } finally {
      await ep.close();
    }
  });
});

describe("Discord: OAuth2", () => {
  const redirect = "http://127.0.0.1:8787/auth/discord/callback";
  const basic = () => `Basic ${Buffer.from(`${appId()}:${key()}`).toString("base64")}`;
  const form = (o: Record<string, string>) => new URLSearchParams(o).toString();
  const token = (body: Record<string, string>, auth?: string) => call("POST", "/oauth2/token", { auth: auth ?? null, body: form(body), headers: { "content-type": "application/x-www-form-urlencoded" } });

  async function authorize(q: Record<string, string>, user: string) {
    const page = await fetch(`${appUrl()}/oauth2/authorize?${new URLSearchParams({ client_id: appId(), ...q })}`);
    const html = await page.text();
    expect(page.status).toBe(200);
    expect(html).toContain("fake Discord sign-in");
    const r = await fetch(`${appUrl()}/oauth2/authorize`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: form({ client_id: appId(), ...q, lookalyke_user: user }), redirect: "manual" });
    return { html, status: r.status, location: r.headers.get("location"), text: await r.text() };
  }

  it("sign in: consent card, code, token with Basic, /users/@me with Bearer", async () => {
    const a = await authorize({ response_type: "code", scope: "identify email guilds", redirect_uri: redirect, state: "xyz" }, USER_PRIYA);
    expect(a.html).toContain("Priya Shah");
    expect(a.status).toBe(302);
    const loc = new URL(a.location!);
    expect(loc.searchParams.get("state")).toBe("xyz");
    expect(loc.searchParams.get("iss")).toBe("https://discord.com");
    const t = await token({ grant_type: "authorization_code", code: loc.searchParams.get("code")!, redirect_uri: redirect }, basic());
    expect(t.status).toBe(200);
    expect(t.json).toMatchObject({ token_type: "Bearer", expires_in: 604800, scope: "identify email guilds", refresh_token: expect.any(String), access_token: expect.any(String) });
    const userRest = new REST({ api: `${appUrl()}/api`, version: "10", authPrefix: "Bearer", retries: 0 }).setToken(t.json.access_token);
    const me: any = await new API(userRest).users.getCurrent();
    expect(me).toMatchObject({ username: "priya.shah", global_name: "Priya Shah", email: "priya@mapleridgeroofing.example", verified: true });
    const guilds = await new API(userRest).users.getGuilds();
    expect(guilds.map((g) => g.name)).toEqual(["Maple Ridge Roofing", "Cedar Point Gutters"]);
    const info = await call("GET", "/oauth2/@me", { auth: `Bearer ${t.json.access_token}` });
    expect(info.json).toMatchObject({ scopes: ["identify", "email", "guilds"], user: { username: "priya.shah" }, application: { id: appId(), verify_key: publicKey() } });
    // A user's token isn't a bot's: bot routes are refused.
    expect((await call("GET", `/channels/${CH_JOBS}`, { auth: `Bearer ${t.json.access_token}` })).status).toBe(401);
    // The code is used up.
    expect((await token({ grant_type: "authorization_code", code: loc.searchParams.get("code")!, redirect_uri: redirect }, basic())).json).toEqual({ error: "invalid_grant", error_description: 'Invalid "code" in request.' });
  });

  it("the client in the form, PKCE without a secret, refresh and revoke", async () => {
    const verifier = crypto.randomBytes(32).toString("base64url");
    const challenge = crypto.createHash("sha256").update(verifier).digest("base64url");
    const a = await authorize({ response_type: "code", scope: "identify", redirect_uri: redirect, code_challenge: challenge, code_challenge_method: "S256" }, USER_MARCUS);
    const code = new URL(a.location!).searchParams.get("code")!;
    expect((await token({ grant_type: "authorization_code", code, redirect_uri: redirect, client_id: appId(), code_verifier: "wrong" })).json.error).toBe("invalid_grant");
    const t = await token({ grant_type: "authorization_code", code, redirect_uri: redirect, client_id: appId(), code_verifier: verifier });
    expect(t.status).toBe(200);
    const r = await token({ grant_type: "refresh_token", refresh_token: t.json.refresh_token, client_id: appId(), client_secret: key() });
    expect(r.status).toBe(200);
    expect(r.json.access_token).not.toBe(t.json.access_token);
    expect((await call("GET", "/users/@me", { auth: `Bearer ${t.json.access_token}` })).status).toBe(401);
    expect((await token({ grant_type: "refresh_token", refresh_token: t.json.refresh_token, client_id: appId(), client_secret: key() })).json.error).toBe("invalid_grant");
    const me = await call("GET", "/users/@me", { auth: `Bearer ${r.json.access_token}` });
    expect(me.json).toMatchObject({ id: USER_MARCUS });
    expect(me.json.email).toBeUndefined(); // no email scope
    const rev = await call("POST", "/oauth2/token/revoke", { auth: basic(), body: form({ token: r.json.access_token, token_type_hint: "access_token" }), headers: { "content-type": "application/x-www-form-urlencoded" } });
    expect(rev.status).toBe(200);
    expect((await call("GET", "/users/@me", { auth: `Bearer ${r.json.access_token}` })).status).toBe(401);
  });

  it("refuses a wrong secret, JSON bodies, and the wrong grant", async () => {
    const wrong = await token({ grant_type: "client_credentials" }, `Basic ${Buffer.from(`${appId()}:lk_secret_0000000000000000`).toString("base64")}`);
    expect(wrong).toMatchObject({ status: 401, json: { error: "invalid_client" } });
    const json = await call("POST", "/oauth2/token", { auth: basic(), json: { grant_type: "client_credentials" } });
    expect(json.json.error).toBe("invalid_request");
    expect((await token({ grant_type: "password" }, basic())).json.error).toBe("unsupported_grant_type");
    // A Basic header whose halves aren't valid form-encoding is a wrong credential, not a crash.
    expect(await token({ grant_type: "client_credentials" }, `Basic ${Buffer.from("%zz:%zz").toString("base64")}`)).toMatchObject({ status: 401, json: { error: "invalid_client" } });
  });

  it("client credentials: a token for the app's owner, which may manage commands", async () => {
    const t = await token({ grant_type: "client_credentials", scope: "identify applications.commands.update" }, basic());
    expect(t.json).toMatchObject({ token_type: "Bearer", scope: "identify applications.commands.update" });
    expect(t.json.refresh_token).toBeUndefined();
    expect((await call("GET", "/users/@me", { auth: `Bearer ${t.json.access_token}` })).json.id).toBe(USER_DANA);
    const list = await call("GET", `/applications/${appId()}/guilds/${GUILD_ID}/commands`, { auth: `Bearer ${t.json.access_token}` });
    expect(list.status).toBe(200);
  });

  it("adding the bot to a server: the bot joins with the permissions asked for, and APPLICATION_AUTHORIZED goes to the Webhook Events URL", async () => {
    const events: any[] = [];
    const rx = http.createServer((req, res) => {
      let b = "";
      req.on("data", (d) => (b += d));
      req.on("end", async () => {
        events.push({ body: b, valid: await verifyKey(b, String(req.headers["x-signature-ed25519"]), String(req.headers["x-signature-timestamp"]), publicKey()) });
        res.statusCode = 204;
        res.end();
      });
    });
    await new Promise<void>((r) => rx.listen(0, "127.0.0.1", () => r()));
    try {
      const url = `http://127.0.0.1:${(rx.address() as any).port}/events`;
      const patched = await call("PATCH", "/applications/@me", { json: { event_webhooks_url: url, event_webhooks_status: 2, event_webhooks_types: ["APPLICATION_AUTHORIZED"] } });
      expect(patched.json).toMatchObject({ event_webhooks_url: url, event_webhooks_status: 2 });
      expect((await call("GET", `/guilds/${OTHER_GUILD_ID}`)).status).toBe(403);
      const page = await fetch(`${appUrl()}/oauth2/authorize?${new URLSearchParams({ client_id: appId(), scope: "bot applications.commands", permissions: "2048" })}`);
      expect(await page.text()).toContain("adds Maple Ridge Dispatch to Cedar Point Gutters");
      const a = await authorize({ scope: "bot applications.commands", permissions: "2048" }, `${USER_DANA}:${OTHER_GUILD_ID}`);
      expect(a.status).toBe(200);
      expect(a.text).toContain("now in Cedar Point Gutters");
      const g = await call("GET", `/guilds/${OTHER_GUILD_ID}`);
      expect(g.status).toBe(200);
      expect(g.json.roles.find((r: any) => r.managed)).toMatchObject({ name: "Maple Ridge Dispatch", permissions: "2048", tags: { bot_id: appId() } });
      await waitFor(() => events.length > 0);
      const e = JSON.parse(events[0].body);
      expect(events[0].valid).toBe(true);
      expect(e).toMatchObject({ version: 1, application_id: appId(), type: 1, event: { type: "APPLICATION_AUTHORIZED", data: { integration_type: 0, scopes: ["bot", "applications.commands"], user: { id: USER_DANA }, guild: { id: OTHER_GUILD_ID } } } });
    } finally {
      await new Promise<void>((r) => rx.close(() => r()));
    }
  });

  it("a bad client id or redirect gets the card's error page", async () => {
    const r = await fetch(`${appUrl()}/oauth2/authorize?client_id=123&scope=identify&redirect_uri=${encodeURIComponent(redirect)}`);
    expect(r.status).toBe(400);
    expect(await r.text()).toContain("Unknown application");
    const js = await fetch(`${appUrl()}/oauth2/authorize?${new URLSearchParams({ client_id: appId(), scope: "identify", redirect_uri: "javascript:alert(1)", response_type: "code" })}`);
    expect(js.status).toBe(400);
  });
});

describe("Discord: Saved data, restarts and the secret key", () => {
  it("the Saved data tab lists channels, messages, members, commands and webhooks", () => {
    const groups = srv.core.withLk(srv.sandbox.id, "discord", (lk) => discordApp.data!.collections(lk));
    expect(groups.map((g) => g.id)).toEqual(["channels", "messages", "members", "commands", "webhooks"]);
    expect(groups[0]!.records.map((r) => r.primary)).toEqual(expect.arrayContaining(["#general", "#jobs", "#crew-north", "the thread \u201c14 Orchard Lane\u201d"]));
    expect(groups[4]!.records.map((r) => r.primary)).toContain("Job board");
  });

  it("records and keys survive a real restart", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lk-discord-"));
    const first = await startTestServer({ memory: false, dataDir: dir, apps: ["discord"] });
    const r1 = new API(new REST({ api: `${first.url}/discord/api`, version: "10", retries: 0 }).setToken(first.sandbox.secretKey));
    const m = await r1.channels.createMessage(CH_JOBS, { content: "Keep me" });
    const hook = await r1.channels.createWebhook(CH_JOBS, { name: "Survivor" });
    const pk1 = (await r1.applications.getCurrent()).verify_key;
    await first.stop();
    const second = await startTestServer({ memory: false, dataDir: dir, apps: ["discord"] });
    try {
      const r2 = new API(new REST({ api: `${second.url}/discord/api`, version: "10", retries: 0 }).setToken(first.sandbox.secretKey));
      expect((await r2.channels.getMessage(CH_JOBS, m.id)).content).toBe("Keep me");
      expect((await r2.applications.getCurrent()).verify_key).toBe(pk1);
      const sent = await r2.webhooks.execute(hook.id, hook.token!, { wait: true, content: "still works" });
      expect(sent.content).toBe("still works");
    } finally {
      await second.stop();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("the secret key is in no saved record and no delivery", () => {
    const saved = JSON.stringify(srv.core.store.loadDoc(srv.sandbox.id, "discord"));
    expect(saved).not.toContain(key());
    expect(saved).not.toContain(whsec());
    const deliveries = srv.core.store.listDeliveries(srv.sandbox.id, { limit: 500 });
    expect(deliveries.length).toBeGreaterThan(5);
    for (const d of deliveries) {
      expect(d.payload).not.toContain(key());
      expect(JSON.stringify(d.headers)).not.toContain(key());
    }
    for (const r of srv.core.activity(srv.sandbox.id, { appId: "discord" })) expect(JSON.stringify(r)).not.toContain(key());
  });
});
