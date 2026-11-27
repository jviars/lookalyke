/**
 * What a fresh Slack sandbox holds: the workspace of a small roofing business.
 *
 * The plugin's own default seed makes one team (T000000001 "Emulate"), one admin, #general and #random, and an incoming
 * webhook. That is reshaped here into Maple Ridge Roofing: four people, the app's bot user (`dispatch`), #general, #jobs
 * and #crew-north, a few messages with a thread and reactions, the app itself (so installs, interactivity and App Home
 * have an owner) and the incoming webhook that posts to #jobs.
 *
 * The sandbox's key never goes in here: the bot token record holds BOT_STANDIN, which only this app swaps in.
 */
import type { Store } from "@emulators/core";
import { getSlackStore } from "@emulators/slack";
import { randomBase62 } from "../../ids.js";
import { APP_ID, APP_NAME, BOT_ID, BOT_NAME, BOT_STANDIN, BOT_USER_ID, CLIENT_SECRET_STANDIN, INTERACTIVITY_URL, TEAM_DOMAIN, TEAM_ID, TEAM_NAME, WEBHOOK_STANDIN } from "./ids.js";

/** The scopes the sandbox's bot token has (what a typical bot asks for at install). */
export const BOT_SCOPES = [
  "app_mentions:read",
  "channels:history",
  "channels:join",
  "channels:manage",
  "channels:read",
  "chat:write",
  "commands",
  "files:read",
  "files:write",
  "groups:history",
  "groups:read",
  "im:history",
  "im:read",
  "im:write",
  "pins:read",
  "pins:write",
  "bookmarks:read",
  "bookmarks:write",
  "reactions:read",
  "reactions:write",
  "team:read",
  "users:read",
  "users:read.email",
  "users.profile:read",
];

interface Person {
  id: string;
  name: string;
  real: string;
  email: string;
  title: string;
  admin?: boolean;
  tz?: string;
}

export const PEOPLE: Person[] = [
  { id: "U07DANA0001", name: "dana", real: "Dana Whitfield", email: "dana@mapleridgeroofing.example", title: "Owner", admin: true },
  { id: "U07PRIYA001", name: "priya", real: "Priya Shah", email: "priya@mapleridgeroofing.example", title: "Office manager", admin: true },
  { id: "U07MARCUS01", name: "marcus", real: "Marcus Lee", email: "marcus@mapleridgeroofing.example", title: "Crew lead, north" },
  { id: "U07TOMAS001", name: "tomas", real: "Tomás Rivera", email: "tomas@mapleridgeroofing.example", title: "Roofer" },
];
export const OWNER_ID = PEOPLE[0]!.id;

const profile = (p: { name: string; real: string; email: string; title?: string }) => ({
  display_name: p.name,
  real_name: p.real,
  email: p.email,
  title: p.title ?? "",
  first_name: p.real.split(" ")[0] ?? p.real,
  last_name: p.real.split(" ").slice(1).join(" "),
  image_48: "",
  image_192: "",
  real_name_normalized: p.real.normalize("NFD").replace(/[̀-ͯ]/g, ""),
  display_name_normalized: p.name,
  status_text: "",
  status_emoji: "",
  status_emoji_display_info: [],
  status_expiration: 0,
});

export function seedWorkspace(store: Store, nowMs: number) {
  const ss = getSlackStore(store);
  const sec = Math.floor(nowMs / 1000);

  // The team: the plugin's T000000001 becomes Maple Ridge Roofing.
  for (const t of ss.teams.all()) ss.teams.delete(t.id);
  ss.teams.insert({ team_id: TEAM_ID, name: TEAM_NAME, domain: TEAM_DOMAIN });

  // People: the plugin's admin is replaced by the crew.
  for (const u of ss.users.all()) ss.users.delete(u.id);
  for (const p of PEOPLE) {
    ss.users.insert({
      user_id: p.id,
      team_id: TEAM_ID,
      is_stranger: false,
      name: p.name,
      real_name: p.real,
      email: p.email,
      is_admin: !!p.admin,
      is_bot: false,
      deleted: false,
      profile: profile(p),
      presence: p.name === "tomas" ? "away" : "active",
      manual_presence: p.name === "tomas" ? "away" : "auto",
      connection_count: p.name === "tomas" ? 0 : 1,
      last_activity: sec,
    });
  }

  // The app and its bot user: the sandbox's key is this bot's token.
  for (const b of ss.bots.all()) ss.bots.delete(b.id);
  ss.bots.insert({ bot_id: BOT_ID, app_id: APP_ID, user_id: BOT_USER_ID, name: BOT_NAME, deleted: false, icons: { image_48: "" } });
  ss.users.insert({
    user_id: BOT_USER_ID,
    team_id: TEAM_ID,
    name: BOT_NAME,
    real_name: APP_NAME,
    email: "",
    is_admin: false,
    is_bot: true,
    deleted: false,
    profile: { ...profile({ name: BOT_NAME, real: APP_NAME, email: "" }), bot_id: BOT_ID, always_active: true } as any,
    presence: "active",
    manual_presence: "auto",
    connection_count: 1,
    last_activity: sec,
  });
  ss.oauthApps.insert({
    app_id: APP_ID,
    // Kept in step with the sandbox's public key on every request (index.ts): the client id Connect shows.
    client_id: "",
    client_secret: CLIENT_SECRET_STANDIN,
    name: APP_NAME,
    redirect_uris: [],
    scopes: BOT_SCOPES,
    user_scopes: [],
    bot_id: BOT_ID,
    bot_user_id: BOT_USER_ID,
    bot_name: BOT_NAME,
    interactivity_url: INTERACTIVITY_URL,
  });
  const inst = ss.installations.insert({ installation_id: "I07MAPLE001", app_id: APP_ID, client_id: "", team_id: TEAM_ID, app_name: APP_NAME, installer_user_id: OWNER_ID, bot_id: BOT_ID, bot_user_id: BOT_USER_ID, scopes: BOT_SCOPES, user_scopes: [] });
  ss.tokens.insert({ token: BOT_STANDIN, token_type: "bot", team_id: TEAM_ID, user_id: BOT_USER_ID, scopes: BOT_SCOPES, app_id: APP_ID, installation_id: inst.installation_id, bot_id: BOT_ID, bot_user_id: BOT_USER_ID, authed_user_id: OWNER_ID });

  // Channels.
  for (const c of ss.channels.all()) ss.channels.delete(c.id);
  const everyone = [...PEOPLE.map((p) => p.id), BOT_USER_ID];
  const channel = (channel_id: string, name: string, topic: string, purpose: string, members: string[], daysAgo: number) => {
    const ch = ss.channels.insert({
      channel_id,
      team_id: TEAM_ID,
      name,
      is_ext_shared: false,
      is_channel: true,
      is_private: false,
      is_archived: false,
      topic: { value: topic, creator: OWNER_ID, last_set: sec - daysAgo * 86400 },
      purpose: { value: purpose, creator: OWNER_ID, last_set: sec - daysAgo * 86400 },
      members,
      creator: OWNER_ID,
      num_members: members.length,
      last_read: {},
    });
    ss.channels.update(ch.id, { created_at: new Date(nowMs - daysAgo * 86_400_000).toISOString() } as any);
  };
  channel("C07GENERAL1", "general", "Company news", "Everyone at Maple Ridge Roofing", everyone, 400);
  channel("C07JOBS0001", "jobs", "New jobs and schedule changes", "Every job, from the first call to the final invoice", everyone, 380);
  channel("C07CREWN001", "crew-north", "Crew north: trucks, materials, who is where", "Marcus's crew", [OWNER_ID, "U07MARCUS01", "U07TOMAS001", BOT_USER_ID], 200);

  // A few messages, oldest first, with a thread in #jobs.
  for (const m of ss.messages.all()) ss.messages.delete(m.id);
  let n = 0;
  const ts = (minutesAgo: number) => `${sec - minutesAgo * 60}.${String(++n * 100).padStart(6, "0")}`;
  const post = (channel_id: string, user: string, text: string, minutesAgo: number, extra: Record<string, unknown> = {}) =>
    ss.messages.insert({ ts: ts(minutesAgo), channel_id, user, text, type: "message", reply_count: 0, reply_users: [], reactions: [], ...extra } as any);
  post("C07GENERAL1", OWNER_ID, "Welcome to the Maple Ridge workspace. Jobs go in #jobs, crew talk in your crew's channel.", 60 * 24 * 6);
  const job = post("C07JOBS0001", "U07PRIYA001", "New job: 14 Orchard Lane, full tear-off and re-roof. Homeowner wants to start Monday.", 60 * 5);
  const r1 = post("C07JOBS0001", "U07MARCUS01", "Crew north can take it. We're free from Monday.", 60 * 4 + 30, { thread_ts: job.ts });
  post("C07JOBS0001", OWNER_ID, "Booked. I'll send the materials order to ABC today.", 60 * 4, { thread_ts: job.ts });
  ss.messages.update(job.id, { reply_count: 2, reply_users: ["U07MARCUS01", OWNER_ID], reactions: [{ name: "white_check_mark", users: [OWNER_ID], count: 1 }] });
  void r1;
  post("C07JOBS0001", BOT_USER_ID, "Reminder: gutter quote for Maple Ridge HOA is due Friday.", 60 * 2, { bot_id: BOT_ID, app_id: APP_ID, interaction_app_id: APP_ID, bot_profile: { id: BOT_ID, app_id: APP_ID, name: BOT_NAME, deleted: false, updated: sec, team_id: TEAM_ID, icons: { image_36: "", image_48: "", image_72: "" } } });
  const truck = post("C07CREWN001", "U07MARCUS01", "Truck 2 needs a new tire before Thursday.", 45);
  ss.messages.update(truck.id, { reactions: [{ name: "eyes", users: ["U07TOMAS001"], count: 1 }] });

  // The incoming webhook: posts to #jobs as the app's bot. Its URL is the sandbox's (ids.ts); this record holds a stand-in.
  for (const w of ss.incomingWebhooks.all()) ss.incomingWebhooks.delete(w.id);
  ss.incomingWebhooks.insert({ token: WEBHOOK_STANDIN, team_id: TEAM_ID, bot_id: BOT_ID, default_channel: "jobs", label: "Job alerts", url: `/services/${TEAM_ID}/${BOT_ID}/${WEBHOOK_STANDIN}` });

  // The legacy verification token Slack still puts in every payload (`token`); not a key, just a per-sandbox value.
  store.setData("slack.verification_token", randomBase62(24));
}
