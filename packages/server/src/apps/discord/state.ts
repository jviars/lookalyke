/**
 * What the Discord fake keeps for a sandbox (plain JSON, saved after every request), the server it starts with, and
 * how each record is drawn in Discord's shapes (the v10 objects in Discord's OpenAPI description, discord-api-spec).
 *
 * The bot user is saved as BOT ("@app") wherever a user id goes, and drawn with the application id, which follows the
 * sandbox's public key: rotating the keys gives the app a new id without rewriting every record.
 */
import { json, type Lk } from "../../define-app.js";
import {
  attachmentSig,
  BOT,
  CH_CATEGORY,
  CH_CREW_NORTH,
  CH_GENERAL,
  CH_JOBS,
  CH_OFFICE,
  CH_OTHER_GENERAL,
  CH_YARD,
  cmpSnow,
  COMMAND_JOB,
  discordApplicationId,
  GUILD_ID,
  OTHER_GUILD_ID,
  ROLE_BOT,
  ROLE_CREW_LEAD,
  ROLE_OFFICE,
  seededWebhookToken,
  snowflakeAt,
  snowflakeTime,
  USER_DANA,
  USER_MARCUS,
  USER_PRIYA,
  USER_TOMAS,
  WEBHOOK_ID,
} from "./ids.js";
import { ALL, basePermissions, BOT_ROLE_PERMS, EVERYONE_DEFAULT, P, withOverwrites, type Overwrite } from "./perms.js";

export const APP_NAME = "Maple Ridge Dispatch";
export const BOT_DISCRIMINATOR = "4821";

/* ------------------------------------------------------------------ */
/* Records                                                             */
/* ------------------------------------------------------------------ */

export interface DUser {
  id: string;
  username: string;
  global_name: string | null;
  email: string;
  locale: string;
}

export interface DRole {
  id: string;
  name: string;
  color: number;
  permissions: string;
  position: number;
  hoist: boolean;
  managed: boolean;
  mentionable: boolean;
  /** For the bot's own role: Discord tags it with the bot's id. */
  bot?: boolean;
}

export interface DGuild {
  id: string;
  name: string;
  owner_id: string;
  description: string | null;
  system_channel_id: string | null;
  roles: DRole[];
}

export interface DMember {
  guild_id: string;
  user_id: string;
  nick: string | null;
  roles: string[];
  joined_at: number;
}

export interface DThreadMeta {
  archived: boolean;
  archive_timestamp: number;
  auto_archive_duration: number;
  locked: boolean;
  invitable?: boolean;
  create_timestamp: number;
}

export interface DChannel {
  id: string;
  type: number;
  guild_id?: string;
  name?: string;
  topic?: string | null;
  position?: number;
  parent_id?: string | null;
  nsfw?: boolean;
  rate_limit_per_user?: number;
  permission_overwrites?: Overwrite[];
  bitrate?: number;
  user_limit?: number;
  /** A DM: the other person. */
  recipients?: string[];
  last_message_id: string | null;
  last_pin_timestamp: number | null;
  flags: number;
  owner_id?: string;
  thread_metadata?: DThreadMeta;
  message_count?: number;
  total_message_sent?: number;
  members?: Array<{ user_id: string; join_timestamp: number }>;
}

export interface DAttachment {
  id: string;
  filename: string;
  size: number;
  content_type?: string;
  description?: string;
  /** The bytes, base64, when they are small enough to keep (see MAX_KEPT_BYTES). */
  data?: string;
}

export interface DReaction {
  emoji: { id: string | null; name: string; animated?: boolean };
  users: string[];
}

export interface DMessage {
  id: string;
  channel_id: string;
  /** A user id, BOT, or `webhook:<id>`. */
  author: string;
  /** For a webhook's message: what it was posted as. */
  webhook?: { id: string; name: string; avatar: string | null; application: boolean };
  type: number;
  content: string;
  embeds: any[];
  components: any[];
  attachments: DAttachment[];
  mentions: string[];
  mention_roles: string[];
  mention_everyone: boolean;
  timestamp: number;
  edited: number | null;
  flags: number;
  pinned: boolean;
  pinned_at?: number;
  reactions: DReaction[];
  tts: boolean;
  nonce?: string | number;
  message_reference?: { type: number; message_id: string; channel_id: string; guild_id?: string };
  /** For an interaction's response: which interaction, for `interaction_metadata`. */
  interaction?: { id: string; type: number; name?: string; user: string; original?: string; interacted?: string };
  /** Only this person sees it (an ephemeral interaction response). */
  ephemeral_for?: string;
  position?: number;
}

export interface DOption {
  type: number;
  name: string;
  description: string;
  required?: boolean;
  choices?: Array<{ name: string; value: string | number }>;
  options?: DOption[];
  autocomplete?: boolean;
  min_value?: number;
  max_value?: number;
  min_length?: number;
  max_length?: number;
  channel_types?: number[];
  name_localizations?: Record<string, string> | null;
  description_localizations?: Record<string, string> | null;
}

export interface DCommand {
  id: string;
  guild_id: string | null;
  type: number;
  name: string;
  description: string;
  options: DOption[];
  default_member_permissions: string | null;
  contexts: number[] | null;
  integration_types: number[];
  nsfw: boolean;
  version: string;
  name_localizations: Record<string, string> | null;
  description_localizations: Record<string, string> | null;
}

export interface DWebhook {
  id: string;
  type: 1 | 3;
  guild_id: string;
  channel_id: string;
  name: string;
  avatar: string | null;
  /** Null for the seeded webhook: its token is made from the sandbox's secret key, never saved. */
  token: string | null;
  /** Who made it (a user id or BOT). Made by the bot means the application owns it. */
  creator: string;
}

export interface DInteraction {
  id: string;
  /** Only a hash: the token itself is in the delivery your app got. */
  token_hash: string;
  type: number;
  /** For the sentences: "/job", "the “Mark done” button", "the modal “Job notes”". */
  label: string;
  user: string;
  channel_id: string | null;
  guild_id: string | null;
  created: number;
  /** When it was sent, by the real clock: Discord's 3-second deadline runs on it even when the sandbox's clock is moved. */
  sent_at: number;
  /** The message a component was on (also what UPDATE_MESSAGE edits). */
  message_id?: string;
  /** The modal this interaction was a submission of came from a component. */
  from_component?: boolean;
  data?: any;
  /** The initial response: its callback type and when. */
  responded?: { type: number; at: number; via: "http" | "callback" };
  /** No answer within 3 seconds: Discord showed "This interaction failed" and the token stopped working. */
  failed?: boolean;
  original_message_id?: string;
  followups: string[];
  modal?: { custom_id: string; title: string; components: any[]; submitted?: boolean };
  choices?: Array<{ name: string; value: unknown }>;
}

export interface DToken {
  hash: string;
  refresh_hash: string | null;
  /** The person, or the app's owner for a client-credentials token. */
  user_id: string;
  scopes: string[];
  expires: number;
  client_credentials: boolean;
}

export interface DCode {
  code_hash: string;
  user_id: string;
  scopes: string[];
  redirect_uri: string;
  challenge: string;
  method: string;
  expires: number;
  guild_id?: string;
  permissions?: string;
  webhook_id?: string;
}

export interface DiscordState {
  seeded: boolean;
  seq: number;
  users: DUser[];
  guilds: DGuild[];
  members: DMember[];
  channels: DChannel[];
  messages: DMessage[];
  commands: DCommand[];
  webhooks: DWebhook[];
  interactions: DInteraction[];
  oauth: { codes: DCode[]; tokens: DToken[] };
  app: { description: string; event_webhooks_url: string | null; event_webhooks_status: number; event_webhooks_types: string[] };
}

export const freshState = (): DiscordState => ({
  seeded: false,
  seq: 0,
  users: [],
  guilds: [],
  members: [],
  channels: [],
  messages: [],
  commands: [],
  webhooks: [],
  interactions: [],
  oauth: { codes: [], tokens: [] },
  app: { description: "Dispatch for Maple Ridge Roofing: jobs, crews and reminders.", event_webhooks_url: null, event_webhooks_status: 1, event_webhooks_types: [] },
});

export type DLk = Lk<DiscordState>;

/** Messages kept per sandbox (the oldest go first). */
const KEEP_MESSAGES = 2000;
const KEEP_INTERACTIONS = 200;
/** An attachment's bytes are kept up to this size, so they can be downloaded again; bigger files keep only their details. */
export const MAX_KEPT_BYTES = 512 * 1024;

/* ------------------------------------------------------------------ */
/* Ids                                                                 */
/* ------------------------------------------------------------------ */

export const appId = (lk: Lk<any>) => discordApplicationId(lk.sandbox.publicKey);
/** A saved user reference as Discord shows it. */
export const idOut = (lk: Lk<any>, ref: string) => (ref === BOT ? appId(lk) : ref);
/** An id from a request as it is saved. */
export const refIn = (lk: Lk<any>, id: string) => (id === appId(lk) ? BOT : id);

/** A new snowflake: now, worker 1, and the sandbox's own increment. */
export function newId(lk: DLk): string {
  const s = lk.state;
  s.seq = ((s.seq ?? 0) + 1) % 4096;
  return snowflakeAt(lk.now(), (1 << 17) | s.seq);
}

/** Discord's timestamps: ISO 8601 with microseconds and +00:00 ("2021-01-23T02:33:17.017000+00:00"). */
export const iso = (ms: number) => {
  // Python's isoformat, which Discord's API uses: microseconds only when there are any.
  const s = new Date(ms).toISOString();
  return ms % 1000 === 0 ? s.replace(/\.000Z$/, "+00:00") : s.replace(/Z$/, "000+00:00");
};

/* ------------------------------------------------------------------ */
/* Errors, in Discord's shape                                          */
/* ------------------------------------------------------------------ */

/** `{ message, code }` (topics/opcodes-and-status-codes, JSON error codes), and `errors` for 50035. */
export const dErr = (status: number, code: number, message: string, errors?: unknown) => json(errors ? { message, code, errors } : { message, code }, status);

export const E = {
  unauthorized: () => dErr(401, 0, "401: Unauthorized"),
  notFound: () => dErr(404, 0, "404: Not Found"),
  unknownChannel: () => dErr(404, 10003, "Unknown Channel"),
  unknownGuild: () => dErr(404, 10004, "Unknown Guild"),
  unknownMember: () => dErr(404, 10007, "Unknown Member"),
  unknownMessage: () => dErr(404, 10008, "Unknown Message"),
  unknownRole: () => dErr(404, 10011, "Unknown Role"),
  unknownUser: () => dErr(404, 10013, "Unknown User"),
  unknownEmoji: () => dErr(400, 10014, "Unknown Emoji"),
  unknownWebhook: () => dErr(404, 10015, "Unknown Webhook"),
  unknownApplication: () => dErr(404, 10002, "Unknown Application"),
  unknownInteraction: () => dErr(404, 10062, "Unknown interaction"),
  unknownCommand: () => dErr(404, 10063, "Unknown application command"),
  missingAccess: () => dErr(403, 50001, "Missing Access"),
  missingPermissions: () => dErr(403, 50013, "Missing Permissions"),
  emptyMessage: () => dErr(400, 50006, "Cannot send an empty message"),
  cannotDm: () => dErr(403, 50007, "Cannot send messages to this user"),
  nonText: () => dErr(400, 50008, "Cannot send messages in a non-text channel"),
  notAuthor: () => dErr(403, 50005, "Cannot edit a message authored by another user"),
  wrongChannelType: () => dErr(400, 50024, "Cannot execute action on this channel type"),
  invalidWebhookToken: () => dErr(401, 50027, "Invalid Webhook Token"),
  acknowledged: () => dErr(400, 40060, "Interaction has already been acknowledged."),
  archived: () => dErr(400, 50083, "Thread is archived"),
};

/** One field error, nested the way Discord nests them: path ["embeds", 0, "title"]. */
export function formError(path: Array<string | number>, code: string, message: string) {
  const errors: any = {};
  let cur = errors;
  for (const p of path) cur = cur[String(p)] = {};
  cur._errors = [{ code, message }];
  return errors;
}
/** Merge field errors into one `errors` object. */
export function mergeErrors(list: any[]): any {
  const out: any = {};
  const merge = (a: any, b: any) => {
    for (const [k, v] of Object.entries(b)) {
      if (k === "_errors") a._errors = [...(a._errors ?? []), ...(v as any[])];
      else merge((a[k] ??= {}), v);
    }
  };
  for (const e of list) merge(out, e);
  return out;
}
export const invalidForm = (errors: any) => dErr(400, 50035, "Invalid Form Body", errors);
export const fieldError = (path: Array<string | number>, code: string, message: string) => invalidForm(formError(path, code, message));

/* ------------------------------------------------------------------ */
/* The server every sandbox starts with                                */
/* ------------------------------------------------------------------ */

const PEOPLE: DUser[] = [
  { id: USER_DANA, username: "dana.whitfield", global_name: "Dana Whitfield", email: "dana@mapleridgeroofing.example", locale: "en-US" },
  { id: USER_PRIYA, username: "priya.shah", global_name: "Priya Shah", email: "priya@mapleridgeroofing.example", locale: "en-GB" },
  { id: USER_MARCUS, username: "marcus.lee", global_name: "Marcus Lee", email: "marcus@mapleridgeroofing.example", locale: "en-US" },
  { id: USER_TOMAS, username: "tomas.rivera", global_name: "Tomás Rivera", email: "tomas@mapleridgeroofing.example", locale: "es-ES" },
];
export const OWNER_ID = USER_DANA;

const text = (id: string, guild: string, name: string, position: number, parent: string | null, topic: string | null, overwrites: Overwrite[] = []): DChannel => ({
  id,
  type: 0,
  guild_id: guild,
  name,
  topic,
  position,
  parent_id: parent,
  nsfw: false,
  rate_limit_per_user: 0,
  permission_overwrites: overwrites,
  last_message_id: null,
  last_pin_timestamp: null,
  flags: 0,
});

/** Make sure the sandbox has its server. Everything that reads the records calls this first. */
export function ensureSeeded(lk: DLk) {
  const s = lk.state;
  if (s.seeded) return;
  Object.assign(s, freshState());
  seed(lk);
  s.seeded = true;
}

function seed(lk: DLk) {
  const s = lk.state;
  const now = lk.now();
  const daysAgo = (d: number) => now - d * 86_400_000;
  s.users = PEOPLE.map((p) => ({ ...p }));
  s.guilds = [
    {
      id: GUILD_ID,
      name: "Maple Ridge Roofing",
      owner_id: USER_DANA,
      description: "Jobs, crews and the office.",
      system_channel_id: CH_GENERAL,
      roles: [
        { id: GUILD_ID, name: "@everyone", color: 0, permissions: EVERYONE_DEFAULT.toString(), position: 0, hoist: false, managed: false, mentionable: false },
        { id: ROLE_CREW_LEAD, name: "Crew lead", color: 0x2e8b57, permissions: (EVERYONE_DEFAULT | P.MANAGE_THREADS | P.MANAGE_MESSAGES).toString(), position: 1, hoist: true, managed: false, mentionable: true },
        { id: ROLE_BOT, name: APP_NAME, color: 0, permissions: BOT_ROLE_PERMS.toString(), position: 2, hoist: false, managed: true, mentionable: false, bot: true },
        { id: ROLE_OFFICE, name: "Office", color: 0xb4531a, permissions: (EVERYONE_DEFAULT | P.MANAGE_GUILD | P.MANAGE_ROLES | P.MANAGE_CHANNELS | P.MANAGE_MESSAGES | P.KICK_MEMBERS | P.MENTION_EVERYONE).toString(), position: 3, hoist: true, managed: false, mentionable: true },
      ],
    },
    {
      id: OTHER_GUILD_ID,
      name: "Cedar Point Gutters",
      owner_id: USER_DANA,
      description: null,
      system_channel_id: CH_OTHER_GENERAL,
      roles: [{ id: OTHER_GUILD_ID, name: "@everyone", color: 0, permissions: EVERYONE_DEFAULT.toString(), position: 0, hoist: false, managed: false, mentionable: false }],
    },
  ];
  s.members = [
    { guild_id: GUILD_ID, user_id: USER_DANA, nick: null, roles: [ROLE_OFFICE], joined_at: daysAgo(640) },
    { guild_id: GUILD_ID, user_id: USER_PRIYA, nick: null, roles: [ROLE_OFFICE], joined_at: daysAgo(600) },
    { guild_id: GUILD_ID, user_id: USER_MARCUS, nick: "Marcus (north)", roles: [ROLE_CREW_LEAD], joined_at: daysAgo(590) },
    { guild_id: GUILD_ID, user_id: USER_TOMAS, nick: null, roles: [], joined_at: daysAgo(400) },
    { guild_id: GUILD_ID, user_id: BOT, nick: null, roles: [ROLE_BOT], joined_at: daysAgo(633) },
    { guild_id: OTHER_GUILD_ID, user_id: USER_DANA, nick: null, roles: [], joined_at: daysAgo(80) },
    { guild_id: OTHER_GUILD_ID, user_id: USER_PRIYA, nick: null, roles: [], joined_at: daysAgo(79) },
  ];
  const officeOnly: Overwrite[] = [
    { id: GUILD_ID, type: 0, allow: "0", deny: P.VIEW_CHANNEL.toString() },
    { id: ROLE_OFFICE, type: 0, allow: P.VIEW_CHANNEL.toString(), deny: "0" },
  ];
  s.channels = [
    text(CH_GENERAL, GUILD_ID, "general", 0, null, "Company news"),
    { id: CH_CATEGORY, type: 4, guild_id: GUILD_ID, name: "Jobs", position: 1, parent_id: null, nsfw: false, permission_overwrites: [], last_message_id: null, last_pin_timestamp: null, flags: 0 },
    text(CH_JOBS, GUILD_ID, "jobs", 2, CH_CATEGORY, "Every job, from the first call to the final invoice"),
    text(CH_CREW_NORTH, GUILD_ID, "crew-north", 3, CH_CATEGORY, "Crew north: trucks, materials, who is where"),
    text(CH_OFFICE, GUILD_ID, "office", 4, null, "Quotes, invoices and payroll", officeOnly),
    { id: CH_YARD, type: 2, guild_id: GUILD_ID, name: "Yard", position: 5, parent_id: null, nsfw: false, permission_overwrites: [], bitrate: 64000, user_limit: 0, rate_limit_per_user: 0, last_message_id: null, last_pin_timestamp: null, flags: 0 },
    text(CH_OTHER_GENERAL, OTHER_GUILD_ID, "general", 0, null, null),
  ];

  // Messages, oldest first. Their ids carry the moment they were posted.
  let n = 0;
  const post = (channel: string, author: string, content: string, minutesAgo: number, extra: Partial<DMessage> = {}): DMessage => {
    const at = now - minutesAgo * 60_000;
    const m: DMessage = { id: snowflakeAt(at, (1 << 17) | (2048 + ++n)), channel_id: channel, author, type: 0, content, embeds: [], components: [], attachments: [], mentions: [], mention_roles: [], mention_everyone: false, timestamp: at, edited: null, flags: 0, pinned: false, reactions: [], tts: false, ...extra };
    s.messages.push(m);
    const ch = s.channels.find((c) => c.id === channel)!;
    ch.last_message_id = m.id;
    if (ch.message_count !== undefined) {
      ch.message_count++;
      ch.total_message_sent = (ch.total_message_sent ?? 0) + 1;
    }
    return m;
  };
  const welcome = post(CH_GENERAL, USER_DANA, "Welcome to the Maple Ridge server. Jobs go in #jobs, crew talk in your crew's channel.", 60 * 24 * 6);
  welcome.pinned = true;
  welcome.pinned_at = now - 60 * 24 * 6 * 60_000 + 60_000;
  s.channels.find((c) => c.id === CH_GENERAL)!.last_pin_timestamp = welcome.pinned_at;
  const job = post(CH_JOBS, USER_PRIYA, "New job: 14 Orchard Lane, full tear-off and re-roof. Homeowner wants to start Monday.", 60 * 5);
  job.reactions = [{ emoji: { id: null, name: "✅" }, users: [USER_DANA] }];
  // A thread started from that message shares its id.
  job.flags |= 1 << 5; // HAS_THREAD
  s.channels.push({ id: job.id, type: 11, guild_id: GUILD_ID, name: "14 Orchard Lane", parent_id: CH_JOBS, owner_id: USER_PRIYA, rate_limit_per_user: 0, last_message_id: null, last_pin_timestamp: null, flags: 0, thread_metadata: { archived: false, archive_timestamp: job.timestamp, auto_archive_duration: 1440, locked: false, create_timestamp: job.timestamp }, message_count: 0, total_message_sent: 0, members: [{ user_id: USER_PRIYA, join_timestamp: job.timestamp }, { user_id: USER_MARCUS, join_timestamp: job.timestamp + 1_800_000 }, { user_id: USER_DANA, join_timestamp: job.timestamp + 3_600_000 }] });
  post(job.id, USER_MARCUS, "Crew north can take it. We're free from Monday.", 60 * 4 + 30, { position: 0 });
  post(job.id, USER_DANA, "Booked. I'll send the materials order to ABC today.", 60 * 4, { position: 1 });
  post(CH_JOBS, "webhook:" + WEBHOOK_ID, "New lead from the website: gutter cleaning at 9 Birch Court.", 60 * 3, { webhook: { id: WEBHOOK_ID, name: "Job board", avatar: null, application: false } });
  post(CH_JOBS, BOT, "Reminder: the gutter quote for Maple Ridge HOA is due Friday.", 60 * 2, {
    components: [
      {
        type: 1,
        id: 1,
        components: [
          { type: 2, id: 2, style: 3, label: "Mark done", custom_id: "quote_done:hoa" },
          { type: 2, id: 3, style: 2, label: "Snooze a day", custom_id: "quote_snooze:hoa" },
        ],
      },
    ],
  });
  const truck = post(CH_CREW_NORTH, USER_MARCUS, "Truck 2 needs a new tire before Thursday.", 45);
  truck.reactions = [{ emoji: { id: null, name: "\u{1F440}" }, users: [USER_TOMAS] }];
  post(CH_OFFICE, USER_PRIYA, "Payroll goes out Friday. Timesheets by Thursday noon, please.", 30);

  s.commands = [
    {
      id: COMMAND_JOB,
      guild_id: GUILD_ID,
      type: 1,
      name: "job",
      description: "Book a new roofing job",
      options: [
        { type: 3, name: "address", description: "Where the job is", required: true, autocomplete: true },
        { type: 3, name: "crew", description: "Which crew takes it", choices: [{ name: "North", value: "north" }, { name: "South", value: "south" }] },
        { type: 5, name: "urgent", description: "Start this week" },
      ],
      default_member_permissions: null,
      contexts: null,
      integration_types: [0],
      nsfw: false,
      version: COMMAND_JOB,
      name_localizations: null,
      description_localizations: null,
    },
  ];
  s.webhooks = [{ id: WEBHOOK_ID, type: 1, guild_id: GUILD_ID, channel_id: CH_JOBS, name: "Job board", avatar: null, token: null, creator: USER_DANA }];
}

/* ------------------------------------------------------------------ */
/* Finding things                                                      */
/* ------------------------------------------------------------------ */

export const findUser = (lk: DLk, ref: string) => lk.state.users.find((u) => u.id === ref);
export const findGuild = (lk: DLk, id: string) => lk.state.guilds.find((g) => g.id === id);
export const findChannel = (lk: DLk, id: string) => lk.state.channels.find((c) => c.id === id);
export const findMember = (lk: DLk, guildId: string, ref: string) => lk.state.members.find((m) => m.guild_id === guildId && m.user_id === ref);
export const findMessage = (lk: DLk, channelId: string, id: string) => lk.state.messages.find((m) => m.id === id && m.channel_id === channelId);
export const isThread = (c: DChannel) => c.type === 10 || c.type === 11 || c.type === 12;
export const isTextLike = (c: DChannel) => c.type === 0 || c.type === 5 || c.type === 1 || isThread(c);

/** The person's name as people read it. */
export function personName(lk: DLk, ref: string): string {
  if (ref === BOT) return APP_NAME;
  if (ref.startsWith("webhook:")) return lk.state.webhooks.find((w) => `webhook:${w.id}` === ref)?.name ?? "a webhook";
  const u = findUser(lk, ref);
  return u ? (u.global_name ?? u.username) : ref === appId(lk) ? APP_NAME : "someone";
}

/** "#jobs", "a thread “14 Orchard Lane”", "a DM with Marcus Lee". */
export function channelName(lk: DLk, id: string | null | undefined): string {
  if (!id) return "a channel";
  const c = findChannel(lk, id);
  if (!c) return `channel ${id}`;
  if (c.type === 1) return `a DM with ${personName(lk, c.recipients?.[0] ?? "")}`;
  if (isThread(c)) return `the thread “${c.name}”`;
  return c.type === 2 ? `the voice channel ${c.name}` : `#${c.name}`;
}

/* ------------------------------------------------------------------ */
/* Permissions                                                         */
/* ------------------------------------------------------------------ */

export function guildPerms(lk: DLk, guildId: string, ref: string): bigint {
  const g = findGuild(lk, guildId);
  const m = findMember(lk, guildId, ref);
  if (!g || !m) return 0n;
  const everyone = BigInt(g.roles.find((r) => r.id === g.id)?.permissions ?? "0");
  return basePermissions({ ownerId: g.owner_id, userId: ref, everyone, roles: g.roles.filter((r) => m.roles.includes(r.id)).map((r) => BigInt(r.permissions)) });
}

/** What `ref` may do in a channel. A DM: the two people in it may read and write; nobody else anything. */
export function channelPerms(lk: DLk, ch: DChannel, ref: string): bigint {
  if (ch.type === 1) return ref === BOT || ch.recipients?.includes(ref) ? P.VIEW_CHANNEL | P.SEND_MESSAGES | P.READ_MESSAGE_HISTORY | P.ADD_REACTIONS | P.EMBED_LINKS | P.ATTACH_FILES | P.PIN_MESSAGES : 0n;
  if (!ch.guild_id) return 0n;
  const base = guildPerms(lk, ch.guild_id, ref);
  if (base === ALL) return ALL;
  const source = isThread(ch) && ch.parent_id ? (findChannel(lk, ch.parent_id) ?? ch) : ch;
  const m = findMember(lk, ch.guild_id, ref);
  return withOverwrites(base, { guildId: ch.guild_id, userId: idOut(lk, ref), roleIds: m?.roles ?? [], overwrites: source.permission_overwrites ?? [] });
}

/** The highest role position a member has (for "can the bot manage this role"). */
export function topRole(lk: DLk, guildId: string, ref: string): number {
  const g = findGuild(lk, guildId);
  const m = findMember(lk, guildId, ref);
  if (!g || !m) return -1;
  if (g.owner_id === ref) return Infinity;
  return Math.max(0, ...g.roles.filter((r) => m.roles.includes(r.id)).map((r) => r.position));
}

/* ------------------------------------------------------------------ */
/* Drawing records in Discord's shapes                                 */
/* ------------------------------------------------------------------ */

const USER_COMMON = { avatar: null, public_flags: 0, flags: 0, banner: null, accent_color: null, avatar_decoration_data: null, collectibles: null, primary_guild: null };

/** UserResponse. */
export function userObj(lk: DLk, ref: string): Record<string, unknown> {
  if (ref === BOT) return { id: appId(lk), username: APP_NAME, discriminator: BOT_DISCRIMINATOR, global_name: null, ...USER_COMMON, bot: true };
  if (ref.startsWith("webhook:")) {
    const w = lk.state.webhooks.find((x) => `webhook:${x.id}` === ref);
    return { id: ref.slice(8), username: w?.name ?? "Webhook", discriminator: "0000", global_name: null, ...USER_COMMON, bot: true };
  }
  const u = findUser(lk, ref);
  if (!u) return { id: ref, username: "deleted_user", discriminator: "0", global_name: null, ...USER_COMMON };
  return { id: u.id, username: u.username, discriminator: "0", global_name: u.global_name, ...USER_COMMON };
}

/** UserPIIResponse: /users/@me. `email` only with the email scope (or never, for the bot). */
export function userPii(lk: DLk, ref: string, withEmail: boolean) {
  const u = ref === BOT ? undefined : findUser(lk, ref);
  return { ...userObj(lk, ref), mfa_enabled: ref !== BOT, locale: u?.locale ?? "en-US", premium_type: 0, ...(withEmail || ref === BOT ? { email: u?.email ?? null, verified: true } : {}) };
}

export function roleObj(lk: DLk, r: DRole) {
  return {
    id: r.id,
    name: r.name,
    description: null,
    permissions: r.permissions,
    position: r.position,
    color: r.color,
    colors: { primary_color: r.color, secondary_color: null, tertiary_color: null },
    hoist: r.hoist,
    managed: r.managed,
    mentionable: r.mentionable,
    icon: null,
    unicode_emoji: null,
    flags: 0,
    ...(r.bot ? { tags: { bot_id: appId(lk) } } : {}),
  };
}

export function memberObj(lk: DLk, m: DMember, withUser = true) {
  return {
    avatar: null,
    banner: null,
    communication_disabled_until: null,
    flags: 0,
    joined_at: iso(m.joined_at),
    nick: m.nick,
    pending: false,
    premium_since: null,
    roles: m.roles,
    ...(withUser ? { user: userObj(lk, m.user_id) } : {}),
    mute: false,
    deaf: false,
  };
}

/** GuildResponse. */
export function guildObj(lk: DLk, g: DGuild, counts = false) {
  const members = lk.state.members.filter((m) => m.guild_id === g.id).length;
  return {
    id: g.id,
    name: g.name,
    icon: null,
    description: g.description,
    home_header: null,
    splash: null,
    discovery_splash: null,
    features: [],
    banner: null,
    owner_id: g.owner_id,
    application_id: null,
    region: "us-west",
    afk_channel_id: null,
    afk_timeout: 300,
    system_channel_id: g.system_channel_id,
    system_channel_flags: 0,
    widget_enabled: false,
    widget_channel_id: null,
    verification_level: 1,
    roles: [...g.roles].sort((a, b) => a.position - b.position).map((r) => roleObj(lk, r)),
    default_message_notifications: 1,
    mfa_level: 0,
    explicit_content_filter: 2,
    max_presences: null,
    max_members: 25000000,
    max_stage_video_channel_users: 50,
    max_video_channel_users: 25,
    vanity_url_code: null,
    premium_tier: 0,
    premium_subscription_count: 0,
    preferred_locale: "en-US",
    rules_channel_id: null,
    safety_alerts_channel_id: null,
    public_updates_channel_id: null,
    premium_progress_bar_enabled: false,
    nsfw: false,
    nsfw_level: 0,
    emojis: [],
    stickers: [],
    incidents_data: null,
    ...(counts ? { approximate_member_count: members, approximate_presence_count: Math.max(1, members - 1) } : {}),
  };
}

/** A channel as Discord draws it for `ref` (GuildChannelResponse, ThreadResponse or PrivateChannelResponse). */
export function channelObj(lk: DLk, c: DChannel, viewer: string = BOT): Record<string, unknown> {
  const common = { id: c.id, type: c.type, last_message_id: c.last_message_id, flags: c.flags, last_pin_timestamp: c.last_pin_timestamp === null ? null : iso(c.last_pin_timestamp) };
  if (c.type === 1) return { ...common, recipients: (c.recipients ?? []).map((r) => userObj(lk, r)) };
  if (isThread(c)) {
    const t = c.thread_metadata!;
    const me = c.members?.find((m) => m.user_id === viewer);
    return {
      ...common,
      guild_id: c.guild_id,
      name: c.name,
      parent_id: c.parent_id,
      rate_limit_per_user: c.rate_limit_per_user ?? 0,
      owner_id: idOut(lk, c.owner_id ?? BOT),
      thread_metadata: { archived: t.archived, archive_timestamp: iso(t.archive_timestamp), auto_archive_duration: t.auto_archive_duration, locked: t.locked, create_timestamp: iso(t.create_timestamp), ...(c.type === 12 ? { invitable: t.invitable ?? true } : {}) },
      message_count: c.message_count ?? 0,
      member_count: Math.min(50, c.members?.length ?? 0),
      total_message_sent: c.total_message_sent ?? 0,
      applied_tags: [],
      ...(me ? { member: { id: c.id, user_id: idOut(lk, viewer), join_timestamp: iso(me.join_timestamp), flags: 1 } } : {}),
    };
  }
  const voice = c.type === 2 ? { bitrate: c.bitrate ?? 64000, user_limit: c.user_limit ?? 0, rtc_region: null, video_quality_mode: 1 } : {};
  const textish = c.type === 0 || c.type === 5 ? { topic: c.topic ?? null, default_auto_archive_duration: 1440, default_thread_rate_limit_per_user: 0 } : {};
  return {
    ...common,
    guild_id: c.guild_id,
    name: c.name,
    parent_id: c.parent_id ?? null,
    rate_limit_per_user: c.rate_limit_per_user ?? 0,
    ...voice,
    ...textish,
    position: c.position ?? 0,
    permission_overwrites: c.permission_overwrites ?? [],
    nsfw: c.nsfw ?? false,
  };
}

export function attachmentObj(lk: DLk, channelId: string, a: DAttachment) {
  const sig = attachmentSig(lk.sandbox.secretKey, a.id);
  const url = `${lk.appUrl}/attachments/${lk.sandbox.id}/${channelId}/${a.id}/${encodeURIComponent(a.filename)}?hm=${sig}`;
  return { id: a.id, filename: a.filename, size: a.size, url, proxy_url: url, ...(a.content_type ? { content_type: a.content_type } : {}), ...(a.description ? { description: a.description } : {}) };
}

/** MessageResponse. `deep` draws the message a reply points to (Discord sends it one level deep). */
export function messageObj(lk: DLk, m: DMessage, deep = true): Record<string, unknown> {
  const ch = findChannel(lk, m.channel_id);
  const author = m.webhook ? { id: m.webhook.id, username: m.webhook.name, avatar: m.webhook.avatar, discriminator: "0000", public_flags: 0, flags: 0, bot: true, global_name: null, banner: null, accent_color: null, avatar_decoration_data: null, collectibles: null, primary_guild: null } : userObj(lk, m.author);
  const out: Record<string, unknown> = {
    type: m.type,
    content: m.content,
    mentions: m.mentions.map((r) => userObj(lk, r)),
    mention_roles: m.mention_roles,
    attachments: m.attachments.map((a) => attachmentObj(lk, m.channel_id, a)),
    embeds: m.embeds,
    timestamp: iso(m.timestamp),
    edited_timestamp: m.edited === null ? null : iso(m.edited),
    flags: m.flags,
    components: m.components,
    id: m.id,
    channel_id: m.channel_id,
    author,
    pinned: m.pinned,
    mention_everyone: m.mention_everyone,
    tts: m.tts,
  };
  if (m.webhook) {
    out.webhook_id = m.webhook.id;
    if (m.webhook.application) out.application_id = appId(lk);
  }
  if (m.interaction) {
    out.webhook_id = appId(lk);
    out.application_id = appId(lk);
    const i = m.interaction;
    out.interaction_metadata = { id: i.id, type: i.type, user: userObj(lk, i.user), authorizing_integration_owners: ch?.guild_id ? { "0": ch.guild_id } : { "0": "0" }, ...(i.original ? { original_response_message_id: i.original } : {}), ...(i.interacted ? { interacted_message_id: i.interacted } : {}) };
    if (i.type === 2 && i.name) out.interaction = { id: i.id, type: i.type, name: i.name, user: userObj(lk, i.user) };
  }
  if (m.nonce !== undefined) out.nonce = m.nonce;
  if (m.position !== undefined) out.position = m.position;
  if (m.reactions.length) {
    out.reactions = m.reactions.map((r) => ({ emoji: r.emoji.id ? { id: r.emoji.id, name: r.emoji.name, ...(r.emoji.animated ? { animated: true } : {}) } : { id: null, name: r.emoji.name }, count: r.users.length, count_details: { burst: 0, normal: r.users.length }, burst_colors: [], me_burst: false, me: r.users.includes(BOT) }));
  }
  if (m.message_reference) {
    out.message_reference = m.message_reference;
    if (deep && m.type === 19) {
      const ref = findMessage(lk, m.message_reference.channel_id, m.message_reference.message_id);
      out.referenced_message = ref ? messageObj(lk, ref, false) : null;
    }
  }
  if (m.flags & (1 << 5)) {
    const thread = findChannel(lk, m.id);
    if (thread) out.thread = channelObj(lk, thread);
  }
  return out;
}

export function commandObj(lk: DLk, c: DCommand) {
  return {
    id: c.id,
    application_id: appId(lk),
    version: c.version,
    default_member_permissions: c.default_member_permissions,
    type: c.type,
    name: c.name,
    name_localizations: c.name_localizations,
    description: c.description,
    description_localizations: c.description_localizations,
    ...(c.guild_id ? { guild_id: c.guild_id } : { dm_permission: true }),
    contexts: c.contexts,
    integration_types: c.integration_types,
    ...(c.options.length ? { options: c.options } : {}),
    nsfw: c.nsfw,
  };
}

/** A webhook: with its token and URL for whoever may see them (the bot, or a caller who already holds the token). */
export function webhookObj(lk: DLk, w: DWebhook, o: { withToken: boolean; withUser: boolean }) {
  const token = w.token ?? seededWebhookToken(lk.sandbox.secretKey);
  return {
    application_id: w.creator === BOT ? appId(lk) : null,
    avatar: w.avatar,
    channel_id: w.channel_id,
    guild_id: w.guild_id,
    id: w.id,
    name: w.name,
    type: w.type,
    ...(o.withUser ? { user: userObj(lk, w.creator) } : {}),
    ...(o.withToken ? { token, url: `${lk.appUrl}/api/webhooks/${w.id}/${token}` } : {}),
  };
}


/* ------------------------------------------------------------------ */
/* Keeping the lists small                                             */
/* ------------------------------------------------------------------ */

export function trim(lk: DLk) {
  const s = lk.state;
  if (s.messages.length > KEEP_MESSAGES) s.messages.splice(0, s.messages.length - KEEP_MESSAGES);
  if (s.interactions.length > KEEP_INTERACTIONS) s.interactions.splice(0, s.interactions.length - KEEP_INTERACTIONS);
  const now = lk.now();
  s.oauth.codes = s.oauth.codes.filter((c) => c.expires > now);
  s.oauth.tokens = s.oauth.tokens.filter((t) => t.expires > now - 30 * 86_400_000);
}

/** Messages of a channel, newest first, that `viewer` can see (an ephemeral message only for its person). */
export function channelMessages(lk: DLk, channelId: string, viewer: string = BOT) {
  return lk.state.messages.filter((m) => m.channel_id === channelId && (!m.ephemeral_for || m.ephemeral_for === viewer)).sort((a, b) => cmpSnow(b.id, a.id));
}

export { snowflakeTime };
