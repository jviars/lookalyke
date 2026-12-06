/**
 * The REST API a bot uses most (API v10): the current user and application, servers (guilds), their channels,
 * members and roles, messages with embeds, components, replies and attachments, reactions, pins, threads, DMs, the
 * typing indicator, application commands and channel webhooks. Shapes follow Discord's OpenAPI description
 * (github.com/discord/discord-api-spec) and the resources/* pages of discord.com/developers/docs.
 *
 * Every route here acts as the bot, except the few a user's OAuth2 token may call (/users/@me, /users/@me/guilds,
 * /oauth2/@me, and commands with a client-credentials token's applications.commands.update).
 */
import type { Context } from "hono";
import { json, lkOf, type FakeApp } from "../../define-app.js";
import { quote } from "../kit.js";
import { who, type Who } from "./auth.js";
import { BOT, cmpSnow, discordPublicKey, isSnowflake, newWebhookToken, snowflakeTime } from "./ids.js";
import { access, canPost, deleteMessage, editMessage, emptyAfterEdit, page, postMessage, sendPerm } from "./messages.js";
import { P } from "./perms.js";
import {
  appId,
  APP_NAME,
  channelMessages,
  channelName,
  channelObj,
  commandObj,
  dErr,
  E,
  fieldError,
  findChannel,
  findGuild,
  findMember,
  findMessage,
  findUser,
  formError,
  guildObj,
  guildPerms,
  idOut,
  invalidForm,
  isThread,
  iso,
  memberObj,
  mergeErrors,
  messageObj,
  newId,
  OWNER_ID,
  personName,
  refIn,
  roleObj,
  topRole,
  userObj,
  userPii,
  webhookObj,
  type DChannel,
  type DCommand,
  type DLk,
  type DiscordState,
  type DMessage,
} from "./state.js";
import { checkCommand, checkMessage, isEmpty, readMessageBody, SUPPRESS_EMBEDS } from "./validate.js";

export const V = "/api/v10";
const L = (c: Context) => lkOf<DiscordState>(c as any) as DLk;
const noContent = () => new Response(null, { status: 204 });
const bool = (v: string | undefined) => v === "true" || v === "True" || v === "1";

/** A JSON body, or a Discord answer for one that isn't JSON (50109). */
export async function readJson(c: Context): Promise<Record<string, any> | Response> {
  const raw = await c.req.text();
  if (!raw.trim()) return {};
  try {
    const v = JSON.parse(raw);
    return v && typeof v === "object" ? v : {};
  } catch {
    return dErr(400, 50109, "The request body contains invalid JSON.");
  }
}

/** Only the bot may call this route; a user's OAuth2 token gets 401, as on Discord. */
const botOnly = (c: Context): Response | null => (who(L(c))?.kind === "bot" ? null : E.unauthorized());

function limitOf(c: Context, max: number, dflt: number): number | Response {
  const raw = c.req.query("limit");
  if (raw === undefined) return dflt;
  const n = Number(raw);
  if (!Number.isInteger(n)) return fieldError(["limit"], "NUMBER_TYPE_COERCE", `Value "${raw}" is not int.`);
  if (n < 1 || n > max) return fieldError(["limit"], n < 1 ? "NUMBER_TYPE_MIN" : "NUMBER_TYPE_MAX", n < 1 ? "int value should be greater than or equal to 1." : `int value should be less than or equal to ${max}.`);
  return n;
}

/** A snowflake cursor from the query (`before`, `after`): the id, undefined when it isn't there, or Discord's 400. */
function snowflakeQ(c: Context, name: string): string | undefined | Response {
  const raw = c.req.query(name);
  if (raw === undefined) return undefined;
  return isSnowflake(raw) ? raw : fieldError([name], "NUMBER_TYPE_COERCE", `Value "${raw}" is not snowflake.`);
}

const guildAccess = (lk: DLk, id: string): Response | null => (!findGuild(lk, id) ? E.unknownGuild() : !findMember(lk, id, BOT) ? E.missingAccess() : null);

/** Does the bot share a server with this person? A bot can only DM people it shares a server with. */
const sharesGuild = (lk: DLk, ref: string) => lk.state.members.some((m) => m.user_id === ref && findMember(lk, m.guild_id, BOT));

export function mountRoutes(app: FakeApp) {
  /* ------------------------------------------------------------------ */
  /* Users and the application                                           */
  /* ------------------------------------------------------------------ */

  app.get(`${V}/users/@me`, (c) => {
    const lk = L(c);
    const w = who(lk)!;
    if (w.kind === "user" && !w.scopes.includes("identify") && !w.clientCredentials) return E.unauthorized();
    return json(userPii(lk, w.ref, w.kind === "user" && w.scopes.includes("email")));
  });

  app.get(`${V}/users/@me/guilds`, (c) => {
    const lk = L(c);
    const w = who(lk)!;
    if (w.kind === "user" && !w.scopes.includes("guilds")) return E.unauthorized();
    const lim = limitOf(c, 200, 200);
    if (lim instanceof Response) return lim;
    const counts = bool(c.req.query("with_counts"));
    let list = lk.state.guilds.filter((g) => findMember(lk, g.id, w.ref)).sort((a, b) => cmpSnow(a.id, b.id));
    const before = snowflakeQ(c, "before");
    if (before instanceof Response) return before;
    const after = snowflakeQ(c, "after");
    if (after instanceof Response) return after;
    if (before) list = list.filter((g) => cmpSnow(g.id, before) < 0);
    if (after) list = list.filter((g) => cmpSnow(g.id, after) > 0);
    return json(
      list.slice(0, lim).map((g) => {
        const n = lk.state.members.filter((m) => m.guild_id === g.id).length;
        return { id: g.id, name: g.name, icon: null, banner: null, owner: g.owner_id === w.ref, permissions: guildPerms(lk, g.id, w.ref).toString(), features: [], ...(counts ? { approximate_member_count: n, approximate_presence_count: Math.max(1, n - 1) } : {}) };
      }),
    );
  });

  app.get(`${V}/users/@me/guilds/:guild/member`, (c) => {
    const lk = L(c);
    const w = who(lk)!;
    if (w.kind !== "user" || !w.scopes.includes("guilds.members.read")) return E.unauthorized();
    const m = findMember(lk, c.req.param("guild"), w.ref);
    return m ? json(memberObj(lk, m)) : E.unknownGuild();
  });

  app.delete(`${V}/users/@me/guilds/:guild`, (c) => {
    const lk = L(c);
    const no = botOnly(c);
    if (no) return no;
    const id = c.req.param("guild");
    const g = findGuild(lk, id);
    if (!g || !findMember(lk, id, BOT)) return E.unknownGuild();
    lk.state.members = lk.state.members.filter((m) => !(m.guild_id === id && m.user_id === BOT));
    lk.note({ sentence: `The bot left the server ${g.name}`, title: "Leave server" });
    return noContent();
  });

  app.post(`${V}/users/@me/channels`, async (c) => {
    const lk = L(c);
    const no = botOnly(c);
    if (no) return no;
    const b = await readJson(c);
    if (b instanceof Response) return b;
    const rid = b.recipient_id === undefined || b.recipient_id === null ? "" : String(b.recipient_id);
    if (!rid) return fieldError(["recipient_id"], "BASE_TYPE_REQUIRED", "This field is required");
    if (!isSnowflake(rid)) return fieldError(["recipient_id"], "NUMBER_TYPE_COERCE", `Value "${rid}" is not snowflake.`);
    if (!findUser(lk, rid)) return E.unknownUser();
    let dm = lk.state.channels.find((x) => x.type === 1 && x.recipients?.[0] === rid);
    if (!dm) {
      dm = { id: newId(lk), type: 1, recipients: [rid], last_message_id: null, last_pin_timestamp: null, flags: 0 };
      lk.state.channels.push(dm);
    }
    lk.note({ sentence: `Opened a DM with ${personName(lk, rid)}`, title: "Open DM" });
    return json(channelObj(lk, dm));
  });

  app.get(`${V}/users/:user`, (c) => {
    const lk = L(c);
    const no = botOnly(c);
    if (no) return no;
    const id = c.req.param("user");
    if (!isSnowflake(id)) return fieldError(["user_id"], "NUMBER_TYPE_COERCE", `Value "${id}" is not snowflake.`);
    const ref = refIn(lk, id);
    return ref === BOT || findUser(lk, ref) ? json(userObj(lk, ref)) : E.unknownUser();
  });

  const application = (lk: DLk) => ({
    id: appId(lk),
    name: APP_NAME,
    icon: null,
    description: lk.state.app.description,
    type: null,
    bot: userObj(lk, BOT),
    summary: "",
    is_monetized: false,
    is_verified: false,
    is_discoverable: false,
    bot_public: true,
    bot_require_code_grant: false,
    flags: (1 << 15) | (1 << 19),
    flags_new: String((1 << 15) | (1 << 19)),
    verify_key: discordPublicKey(lk.webhookSecret()),
    redirect_uris: [],
    interactions_endpoint_url: lk.webhookTarget(),
    role_connections_verification_url: null,
    event_webhooks_url: lk.state.app.event_webhooks_url,
    event_webhooks_status: lk.state.app.event_webhooks_status,
    event_webhooks_types: lk.state.app.event_webhooks_types,
    owner: userObj(lk, OWNER_ID),
    approximate_guild_count: lk.state.members.filter((m) => m.user_id === BOT).length,
    approximate_user_install_count: 0,
    approximate_user_authorization_count: lk.state.oauth.tokens.filter((t) => !t.client_credentials).length,
    explicit_content_filter: 0,
    team: null,
    integration_types_config: { "0": { oauth2_install_params: { scopes: ["applications.commands", "bot"], permissions: "0" } }, "1": {} },
    install_params: { scopes: ["applications.commands", "bot"], permissions: "0" },
    tags: [],
    eligible_oauth2_scopes: ["identify", "email", "guilds", "guilds.members.read", "applications.commands", "applications.commands.update", "bot", "webhook.incoming"],
    hook: true,
  });

  app.get(`${V}/applications/@me`, (c) => botOnly(c) ?? json(application(L(c))));
  app.get(`${V}/oauth2/applications/@me`, (c) => botOnly(c) ?? json(application(L(c))));
  app.patch(`${V}/applications/@me`, async (c) => {
    const lk = L(c);
    const no = botOnly(c);
    if (no) return no;
    const b = await readJson(c);
    if (b instanceof Response) return b;
    const errs: any[] = [];
    if (b.description !== undefined) {
      if (typeof b.description !== "string" || [...b.description].length > 400) errs.push(formError(["description"], "BASE_TYPE_MAX_LENGTH", "Must be 400 or fewer in length."));
      else lk.state.app.description = b.description;
    }
    if (b.event_webhooks_url !== undefined) {
      if (b.event_webhooks_url !== null && (typeof b.event_webhooks_url !== "string" || !/^https?:\/\//.test(b.event_webhooks_url))) errs.push(formError(["event_webhooks_url"], "URL_TYPE_INVALID_URL", "Not a well formed URL."));
      else lk.state.app.event_webhooks_url = b.event_webhooks_url;
    }
    if (b.event_webhooks_status !== undefined) {
      if (![1, 2].includes(Number(b.event_webhooks_status))) errs.push(formError(["event_webhooks_status"], "BASE_TYPE_CHOICES", "Value must be one of (1, 2)."));
      else lk.state.app.event_webhooks_status = Number(b.event_webhooks_status);
    }
    if (b.event_webhooks_types !== undefined) {
      if (!Array.isArray(b.event_webhooks_types)) errs.push(formError(["event_webhooks_types"], "BASE_TYPE_BAD_TYPE", "Must be an array."));
      else lk.state.app.event_webhooks_types = b.event_webhooks_types.map(String);
    }
    if (errs.length) return invalidForm(mergeErrors(errs));
    lk.note({ sentence: "Changed the application's settings", title: "Edit application" });
    return json(application(lk));
  });

  /* ------------------------------------------------------------------ */
  /* Guilds                                                              */
  /* ------------------------------------------------------------------ */

  app.get(`${V}/guilds/:guild`, (c) => {
    const lk = L(c);
    const no = botOnly(c);
    if (no) return no;
    const id = c.req.param("guild");
    const bad = guildAccess(lk, id);
    return bad ?? json(guildObj(lk, findGuild(lk, id)!, bool(c.req.query("with_counts"))));
  });

  app.get(`${V}/guilds/:guild/channels`, (c) => {
    const lk = L(c);
    const no = botOnly(c);
    if (no) return no;
    const id = c.req.param("guild");
    const bad = guildAccess(lk, id);
    if (bad) return bad;
    return json(lk.state.channels.filter((x) => x.guild_id === id && !isThread(x)).sort((a, b) => (a.position ?? 0) - (b.position ?? 0)).map((x) => channelObj(lk, x)));
  });

  app.get(`${V}/guilds/:guild/threads/active`, (c) => {
    const lk = L(c);
    const no = botOnly(c);
    if (no) return no;
    const id = c.req.param("guild");
    const bad = guildAccess(lk, id);
    if (bad) return bad;
    const threads = lk.state.channels.filter((x) => x.guild_id === id && isThread(x) && !x.thread_metadata?.archived);
    return json({ threads: threads.map((t) => channelObj(lk, t)), members: threads.flatMap((t) => (t.members ?? []).filter((m) => m.user_id === BOT).map((m) => ({ id: t.id, user_id: appId(lk), join_timestamp: iso(m.join_timestamp), flags: 1 }))) });
  });

  app.get(`${V}/guilds/:guild/members`, (c) => {
    const lk = L(c);
    const no = botOnly(c);
    if (no) return no;
    const id = c.req.param("guild");
    const bad = guildAccess(lk, id);
    if (bad) return bad;
    const lim = limitOf(c, 1000, 1);
    if (lim instanceof Response) return lim;
    const after = snowflakeQ(c, "after") ?? "0";
    if (after instanceof Response) return after;
    const list = lk.state.members
      .filter((m) => m.guild_id === id)
      .map((m) => ({ m, id: idOut(lk, m.user_id) }))
      .filter((x) => cmpSnow(x.id, after) > 0)
      .sort((a, b) => cmpSnow(a.id, b.id))
      .slice(0, lim);
    return json(list.map((x) => memberObj(lk, x.m)));
  });

  app.get(`${V}/guilds/:guild/members/search`, (c) => {
    const lk = L(c);
    const no = botOnly(c);
    if (no) return no;
    const id = c.req.param("guild");
    const bad = guildAccess(lk, id);
    if (bad) return bad;
    const qy = (c.req.query("query") ?? "").toLowerCase();
    if (c.req.query("query") === undefined) return fieldError(["query"], "BASE_TYPE_REQUIRED", "This field is required");
    const lim = limitOf(c, 1000, 1);
    if (lim instanceof Response) return lim;
    const hits = lk.state.members.filter((m) => {
      if (m.guild_id !== id) return false;
      const u = userObj(lk, m.user_id) as any;
      return [u.username, u.global_name, m.nick].some((s) => typeof s === "string" && s.toLowerCase().startsWith(qy));
    });
    return json(hits.slice(0, lim).map((m) => memberObj(lk, m)));
  });

  app.get(`${V}/guilds/:guild/members/:user`, (c) => {
    const lk = L(c);
    const no = botOnly(c);
    if (no) return no;
    const id = c.req.param("guild");
    const bad = guildAccess(lk, id);
    if (bad) return bad;
    const m = findMember(lk, id, refIn(lk, c.req.param("user")));
    return m ? json(memberObj(lk, m)) : E.unknownMember();
  });

  const roleChange = (add: boolean) => (c: Context) => {
    const lk = L(c);
    const no = botOnly(c);
    if (no) return no;
    const id = c.req.param("guild")!;
    const bad = guildAccess(lk, id);
    if (bad) return bad;
    const g = findGuild(lk, id)!;
    const m = findMember(lk, id, refIn(lk, c.req.param("user")!));
    if (!m) return E.unknownMember();
    const role = g.roles.find((r) => r.id === c.req.param("role"));
    if (!role || role.id === g.id) return E.unknownRole();
    // MANAGE_ROLES, and only roles below the bot's highest; a managed (integration) role can't be given (topics/permissions, "Permission Hierarchy").
    if (!(guildPerms(lk, id, BOT) & P.MANAGE_ROLES) || role.position >= topRole(lk, id, BOT) || role.managed) return E.missingPermissions();
    if (add && !m.roles.includes(role.id)) m.roles.push(role.id);
    if (!add) m.roles = m.roles.filter((r) => r !== role.id);
    lk.note({ sentence: add ? `Gave ${personName(lk, m.user_id)} the role ${role.name}` : `Took the role ${role.name} from ${personName(lk, m.user_id)}`, title: add ? "Add role" : "Remove role" });
    return noContent();
  };
  app.put(`${V}/guilds/:guild/members/:user/roles/:role`, roleChange(true));
  app.delete(`${V}/guilds/:guild/members/:user/roles/:role`, roleChange(false));

  app.get(`${V}/guilds/:guild/roles`, (c) => {
    const lk = L(c);
    const no = botOnly(c);
    if (no) return no;
    const id = c.req.param("guild");
    const bad = guildAccess(lk, id);
    return bad ?? json([...findGuild(lk, id)!.roles].sort((a, b) => a.position - b.position).map((r) => roleObj(lk, r)));
  });
  app.get(`${V}/guilds/:guild/roles/:role`, (c) => {
    const lk = L(c);
    const no = botOnly(c);
    if (no) return no;
    const id = c.req.param("guild");
    const bad = guildAccess(lk, id);
    if (bad) return bad;
    const r = findGuild(lk, id)!.roles.find((x) => x.id === c.req.param("role"));
    return r ? json(roleObj(lk, r)) : E.unknownRole();
  });

  app.get(`${V}/guilds/:guild/webhooks`, (c) => {
    const lk = L(c);
    const no = botOnly(c);
    if (no) return no;
    const id = c.req.param("guild");
    const bad = guildAccess(lk, id);
    if (bad) return bad;
    if (!(guildPerms(lk, id, BOT) & P.MANAGE_WEBHOOKS)) return E.missingPermissions();
    return json(lk.state.webhooks.filter((w) => w.guild_id === id).map((w) => webhookObj(lk, w, { withToken: true, withUser: true })));
  });

  /* ------------------------------------------------------------------ */
  /* Channels                                                            */
  /* ------------------------------------------------------------------ */

  app.get(`${V}/channels/:channel`, (c) => {
    const lk = L(c);
    const no = botOnly(c);
    if (no) return no;
    const a = access(lk, c.req.param("channel"));
    return "res" in a ? a.res : json(channelObj(lk, a.ch));
  });

  app.patch(`${V}/channels/:channel`, async (c) => {
    const lk = L(c);
    const no = botOnly(c);
    if (no) return no;
    const a0 = access(lk, c.req.param("channel"));
    if ("res" in a0) return a0.res;
    const ch = a0.ch;
    if (ch.type === 1) return E.wrongChannelType();
    const b = await readJson(c);
    if (b instanceof Response) return b;
    const thread = isThread(ch);
    const perms = access(lk, ch.id, [thread ? P.MANAGE_THREADS : P.MANAGE_CHANNELS]);
    // A thread's creator may rename, archive or unarchive it without MANAGE_THREADS (topics/threads).
    if ("res" in perms && !(thread && ch.owner_id === BOT && b.locked === undefined)) return perms.res;
    const errs: any[] = [];
    if (b.name !== undefined && (typeof b.name !== "string" || [...b.name].length < 1 || [...b.name].length > 100)) errs.push(formError(["name"], "BASE_TYPE_BAD_LENGTH", "Must be between 1 and 100 in length."));
    if (b.topic !== undefined && b.topic !== null && (typeof b.topic !== "string" || [...b.topic].length > 1024)) errs.push(formError(["topic"], "BASE_TYPE_MAX_LENGTH", "Must be 1024 or fewer in length."));
    if (b.rate_limit_per_user !== undefined && (!Number.isInteger(b.rate_limit_per_user) || b.rate_limit_per_user < 0 || b.rate_limit_per_user > 21600)) errs.push(formError(["rate_limit_per_user"], "NUMBER_TYPE_MAX", "int value should be less than or equal to 21600."));
    if (b.auto_archive_duration !== undefined && ![60, 1440, 4320, 10080].includes(Number(b.auto_archive_duration))) errs.push(formError(["auto_archive_duration"], "BASE_TYPE_CHOICES", "Value must be one of (60, 1440, 4320, 10080)."));
    if (b.parent_id !== undefined && b.parent_id !== null && !lk.state.channels.some((x) => x.id === String(b.parent_id) && x.type === 4 && x.guild_id === ch.guild_id)) errs.push(formError(["parent_id"], "CHANNEL_PARENT_INVALID_TYPE", "Category does not exist"));
    if (errs.length) return invalidForm(mergeErrors(errs));
    const changed: string[] = [];
    if (b.name !== undefined) (ch.name = b.name), changed.push("name");
    if (!thread) {
      if (b.topic !== undefined) (ch.topic = b.topic), changed.push("topic");
      if (b.nsfw !== undefined) (ch.nsfw = !!b.nsfw), changed.push("nsfw");
      if (b.position !== undefined && Number.isInteger(b.position)) (ch.position = b.position), changed.push("position");
      if (b.parent_id !== undefined) (ch.parent_id = b.parent_id === null ? null : String(b.parent_id)), changed.push("category");
    }
    if (b.rate_limit_per_user !== undefined) (ch.rate_limit_per_user = b.rate_limit_per_user), changed.push("slowmode");
    if (thread && ch.thread_metadata) {
      const t = ch.thread_metadata;
      if (b.archived !== undefined) {
        t.archived = !!b.archived;
        t.archive_timestamp = lk.now();
        changed.push(b.archived ? "archived" : "unarchived");
      }
      if (b.locked !== undefined) (t.locked = !!b.locked), changed.push(b.locked ? "locked" : "unlocked");
      if (b.auto_archive_duration !== undefined) t.auto_archive_duration = Number(b.auto_archive_duration);
      if (b.invitable !== undefined && ch.type === 12) t.invitable = !!b.invitable;
    }
    lk.note({ sentence: `Changed ${channelName(lk, ch.id)}${changed.length ? ` (${changed.join(", ")})` : ""}`, title: "Edit channel" });
    return json(channelObj(lk, ch));
  });

  app.post(`${V}/channels/:channel/typing`, (c) => {
    const lk = L(c);
    const no = botOnly(c);
    if (no) return no;
    const a = access(lk, c.req.param("channel"));
    if ("res" in a) return a.res;
    const b = access(lk, a.ch.id, [sendPerm(a.ch)]);
    if ("res" in b) return b.res;
    return noContent();
  });

  /* ----- messages ----- */

  app.get(`${V}/channels/:channel/messages`, (c) => {
    const lk = L(c);
    const no = botOnly(c);
    if (no) return no;
    const a = access(lk, c.req.param("channel"));
    if ("res" in a) return a.res;
    const lim = limitOf(c, 100, 50);
    if (lim instanceof Response) return lim;
    const q = { before: c.req.query("before"), after: c.req.query("after"), around: c.req.query("around"), limit: lim };
    for (const k of ["before", "after", "around"] as const) if (q[k] !== undefined && !isSnowflake(q[k])) return fieldError([k], "NUMBER_TYPE_COERCE", `Value "${q[k]}" is not snowflake.`);
    // Without READ_MESSAGE_HISTORY the list is empty (resources/message "Get Channel Messages").
    if (!("ch" in access(lk, a.ch.id, [P.READ_MESSAGE_HISTORY]))) return json([]);
    return json(page(channelMessages(lk, a.ch.id), q).map((m) => messageObj(lk, m)));
  });

  app.get(`${V}/channels/:channel/messages/pins`, (c) => {
    const lk = L(c);
    const no = botOnly(c);
    if (no) return no;
    const a = access(lk, c.req.param("channel"), [P.READ_MESSAGE_HISTORY]);
    if ("res" in a) return a.res;
    const lim = limitOf(c, 50, 50);
    if (lim instanceof Response) return lim;
    // `before` is an ISO8601 timestamp here, not a snowflake.
    const raw = c.req.query("before");
    const before = raw === undefined ? null : Date.parse(raw);
    if (before !== null && Number.isNaN(before)) return fieldError(["before"], "DATE_TIME_TYPE_PARSE", `Could not parse ${raw}. Should be ISO8601.`);
    const pins = channelMessages(lk, a.ch.id)
      .filter((m) => m.pinned && (before === null || (m.pinned_at ?? 0) < before))
      .sort((x, y) => (y.pinned_at ?? 0) - (x.pinned_at ?? 0));
    return json({ items: pins.slice(0, lim).map((m) => ({ pinned_at: iso(m.pinned_at ?? m.timestamp), message: messageObj(lk, m) })), has_more: pins.length > lim });
  });

  app.get(`${V}/channels/:channel/pins`, (c) => {
    const lk = L(c);
    const no = botOnly(c);
    if (no) return no;
    const a = access(lk, c.req.param("channel"), [P.READ_MESSAGE_HISTORY]);
    if ("res" in a) return a.res;
    return json(channelMessages(lk, a.ch.id).filter((m) => m.pinned).sort((x, y) => (y.pinned_at ?? 0) - (x.pinned_at ?? 0)).map((m) => messageObj(lk, m)));
  });

  const pin = (on: boolean) => (c: Context) => {
    const lk = L(c);
    const no = botOnly(c);
    if (no) return no;
    const a = access(lk, c.req.param("channel")!, [P.PIN_MESSAGES]);
    if ("res" in a) return a.res;
    const m = findMessage(lk, a.ch.id, c.req.param("message")!);
    if (!m || m.ephemeral_for) return E.unknownMessage();
    if (on && !m.pinned) {
      if (lk.state.messages.filter((x) => x.channel_id === a.ch.id && x.pinned).length >= 250) return dErr(400, 30003, "Maximum number of pins reached (250)");
      m.pinned = true;
      m.pinned_at = lk.now();
      a.ch.last_pin_timestamp = m.pinned_at;
      // Discord posts "<bot> pinned a message to this channel." (type 6, CHANNEL_PINNED_MESSAGE) pointing at it.
      postMessage(lk, a.ch, BOT, { mentions: { parse: new Set(), users: null, roles: null, replied_user: false } }, [], { type: 6, reference: { type: 0, message_id: m.id, channel_id: a.ch.id, ...(a.ch.guild_id ? { guild_id: a.ch.guild_id } : {}) } });
    } else if (!on && m.pinned) {
      m.pinned = false;
      delete m.pinned_at;
    }
    lk.note({ sentence: `${on ? "Pinned" : "Unpinned"} ${quote(m.content || "a message", 50)} in ${channelName(lk, a.ch.id)}`, title: on ? "Pin" : "Unpin" });
    return noContent();
  };
  app.put(`${V}/channels/:channel/messages/pins/:message`, pin(true));
  app.delete(`${V}/channels/:channel/messages/pins/:message`, pin(false));
  app.put(`${V}/channels/:channel/pins/:message`, pin(true));
  app.delete(`${V}/channels/:channel/pins/:message`, pin(false));

  app.post(`${V}/channels/:channel/messages/bulk-delete`, async (c) => {
    const lk = L(c);
    const no = botOnly(c);
    if (no) return no;
    const a = access(lk, c.req.param("channel"), [P.MANAGE_MESSAGES]);
    if ("res" in a) return a.res;
    if (a.ch.type === 1) return E.wrongChannelType();
    const b = await readJson(c);
    if (b instanceof Response) return b;
    const ids: string[] = Array.isArray(b.messages) ? b.messages.map(String) : [];
    if (!Array.isArray(b.messages)) return fieldError(["messages"], "BASE_TYPE_REQUIRED", "This field is required");
    const notId = ids.findIndex((id) => !isSnowflake(id));
    if (notId >= 0) return fieldError(["messages", notId], "NUMBER_TYPE_COERCE", `Value "${ids[notId]}" is not snowflake.`);
    if (ids.length < 2 || ids.length > 100) return dErr(400, 50016, "Provided too few or too many messages to delete. Must provide at least 2 and fewer than 100 messages to delete.");
    if (new Set(ids).size !== ids.length) return fieldError(["messages"], "BASE_TYPE_DUPLICATES", "Duplicate values are not allowed.");
    const twoWeeks = lk.now() - 14 * 86_400_000;
    if (ids.some((id) => snowflakeTime(id) < twoWeeks)) return dErr(400, 50034, "You can only bulk delete messages that are under 14 days old.");
    const gone = lk.state.messages.filter((m) => m.channel_id === a.ch.id && ids.includes(m.id));
    for (const m of gone) deleteMessage(lk, m);
    lk.note({ sentence: `Deleted ${gone.length} ${gone.length === 1 ? "message" : "messages"} at once in ${channelName(lk, a.ch.id)}`, title: "Bulk delete" });
    return noContent();
  });

  app.post(`${V}/channels/:channel/messages`, async (c) => {
    const lk = L(c);
    const no = botOnly(c);
    if (no) return no;
    const a = access(lk, c.req.param("channel"));
    if ("res" in a) return a.res;
    const ch = a.ch;
    if (!canPost(ch)) return E.nonText();
    const read = await readMessageBody(c);
    if ("bad" in read) return read.bad === "json" ? dErr(400, 50109, "The request body contains invalid JSON.") : invalidForm({});
    const { body, files } = read;
    if (ch.type === 1 && !sharesGuild(lk, ch.recipients?.[0] ?? "")) return E.cannotDm();
    const perm = access(lk, ch.id, [sendPerm(ch)]);
    if ("res" in perm) return perm.res;
    if (ch.thread_metadata?.locked && "res" in access(lk, ch.id, [P.MANAGE_THREADS])) return dErr(403, 160005, "Thread is locked");
    if (files.length && "res" in access(lk, ch.id, [P.ATTACH_FILES])) return E.missingPermissions();
    const errs: any[] = [];
    const m = checkMessage(body, files, errs);
    if (body.nonce !== undefined && body.nonce !== null && typeof body.nonce === "string" && [...body.nonce].length > 25) errs.push(formError(["nonce"], "BASE_TYPE_MAX_LENGTH", "Must be 25 or fewer in length."));
    // A reply: message_reference with the message it answers (resources/message "Message Reference").
    let reference: DMessage["message_reference"];
    const r = body.message_reference;
    if (r !== undefined && r !== null) {
      const type = r.type === undefined ? 0 : Number(r.type);
      if (type !== 0) errs.push(formError(["message_reference", "type"], "MESSAGE_REFERENCE_TYPE_UNSUPPORTED", "Forwarding messages isn't simulated by Lookalyke"));
      else if (!r.message_id) errs.push(formError(["message_reference", "message_id"], "BASE_TYPE_REQUIRED", "This field is required"));
      else {
        const target = findMessage(lk, String(r.channel_id ?? ch.id), String(r.message_id));
        if (!("ch" in access(lk, ch.id, [P.READ_MESSAGE_HISTORY]))) return dErr(403, 160002, "Cannot reply without permission to read message history");
        if (target && !target.ephemeral_for && (target.type === 0 || target.type === 19 || target.type === 20)) reference = { type: 0, message_id: target.id, channel_id: target.channel_id, ...(ch.guild_id ? { guild_id: ch.guild_id } : {}) };
        else if (r.fail_if_not_exists !== false) errs.push(formError(["message_reference"], target ? "REPLIES_CANNOT_REPLY_TO_SYSTEM_MESSAGE" : "MESSAGE_REFERENCE_UNKNOWN_MESSAGE", target ? "Cannot reply to a system message" : "Unknown message"));
      }
    }
    if (errs.length) return invalidForm(mergeErrors(errs));
    if (isEmpty(m, files)) return E.emptyMessage();
    // enforce_nonce: the same nonce from the bot in the last few minutes answers that message instead of a new one.
    if (body.enforce_nonce === true && body.nonce !== undefined) {
      const dup = lk.state.messages.find((x) => x.channel_id === ch.id && x.author === BOT && x.nonce === body.nonce && lk.now() - x.timestamp < 5 * 60_000);
      if (dup) return json(messageObj(lk, dup));
    }
    const msg = postMessage(lk, ch, BOT, m, files, { reference, nonce: body.nonce ?? undefined });
    lk.note({ sentence: `${reference ? "Replied" : "Posted"} ${describeContent(msg)} in ${channelName(lk, ch.id)}`, title: reference ? "Reply" : "Post message" });
    return json(messageObj(lk, msg));
  });

  app.get(`${V}/channels/:channel/messages/:message`, (c) => {
    const lk = L(c);
    const no = botOnly(c);
    if (no) return no;
    const a = access(lk, c.req.param("channel"), [P.READ_MESSAGE_HISTORY]);
    if ("res" in a) return a.res;
    const m = findMessage(lk, a.ch.id, c.req.param("message"));
    return m && !m.ephemeral_for ? json(messageObj(lk, m)) : E.unknownMessage();
  });

  app.patch(`${V}/channels/:channel/messages/:message`, async (c) => {
    const lk = L(c);
    const no = botOnly(c);
    if (no) return no;
    const a = access(lk, c.req.param("channel"));
    if ("res" in a) return a.res;
    const m = findMessage(lk, a.ch.id, c.req.param("message"));
    if (!m || m.ephemeral_for) return E.unknownMessage();
    const read = await readMessageBody(c);
    if ("bad" in read) return read.bad === "json" ? dErr(400, 50109, "The request body contains invalid JSON.") : invalidForm({});
    const errs: any[] = [];
    const checked = checkMessage(read.body, read.files, errs, { existing: m.attachments.map((x) => x.id) });
    if (m.author !== BOT) {
      // Someone else's message: only its flags can change (SUPPRESS_EMBEDS), and that takes MANAGE_MESSAGES.
      const others = Object.keys(read.body).filter((k) => k !== "flags" && read.body[k] !== undefined);
      if (others.length || read.files.length || read.body.flags === undefined || read.body.flags === null) return E.notAuthor();
      if (errs.length) return invalidForm(mergeErrors(errs));
      if (!("ch" in access(lk, a.ch.id, [P.MANAGE_MESSAGES]))) return E.missingPermissions();
      const suppress = ((checked.flags ?? 0) & SUPPRESS_EMBEDS) !== 0;
      m.flags = suppress ? m.flags | SUPPRESS_EMBEDS : m.flags & ~SUPPRESS_EMBEDS;
      lk.note({ sentence: `${suppress ? "Hid" : "Showed"} the embeds on ${personName(lk, m.author)}'s message in ${channelName(lk, a.ch.id)}`, title: "Edit message" });
      return json(messageObj(lk, m));
    }
    if (errs.length) return invalidForm(mergeErrors(errs));
    // An edit that would leave nothing is refused, and changes nothing.
    if (emptyAfterEdit(m, read.body, checked, read.files)) return E.emptyMessage();
    editMessage(lk, m, read.body, checked, read.files);
    lk.note({ sentence: `Edited a message in ${channelName(lk, a.ch.id)} to ${describeContent(m)}`, title: "Edit message" });
    return json(messageObj(lk, m));
  });

  app.delete(`${V}/channels/:channel/messages/:message`, (c) => {
    const lk = L(c);
    const no = botOnly(c);
    if (no) return no;
    const a = access(lk, c.req.param("channel"));
    if ("res" in a) return a.res;
    const m = findMessage(lk, a.ch.id, c.req.param("message"));
    if (!m || m.ephemeral_for) return E.unknownMessage();
    if (m.author !== BOT && a.ch.type !== 1 && "res" in access(lk, a.ch.id, [P.MANAGE_MESSAGES])) return E.missingPermissions();
    if (m.author !== BOT && a.ch.type === 1) return E.missingPermissions();
    deleteMessage(lk, m);
    lk.note({ sentence: `Deleted ${personName(lk, m.author) === APP_NAME ? "the bot's" : `${personName(lk, m.author)}'s`} message ${quote(m.content || "(no text)", 50)} in ${channelName(lk, a.ch.id)}`, title: "Delete message" });
    return noContent();
  });

  /* ----- reactions ----- */

  /** A reaction's emoji from the path: a Unicode emoji, or `name:id` for a custom one (this server has none). */
  const emojiOf = (raw: string): { id: string | null; name: string } | null => {
    let s = raw;
    try {
      s = decodeURIComponent(raw);
    } catch {
      /* already decoded */
    }
    if (/^a?:?[\w~-]+:\d+$/.test(s)) return null;
    return /\p{Extended_Pictographic}|\p{Regional_Indicator}|[#*0-9]️?⃣/u.test(s) && [...s].length <= 12 ? { id: null, name: s } : null;
  };
  const reactionTarget = (c: Context, need: bigint[]) => {
    const lk = L(c);
    const a = access(lk, c.req.param("channel")!, need);
    if ("res" in a) return { res: a.res };
    const m = findMessage(lk, a.ch.id, c.req.param("message")!);
    if (!m || m.ephemeral_for) return { res: E.unknownMessage() };
    return { ch: a.ch, m };
  };

  app.put(`${V}/channels/:channel/messages/:message/reactions/:emoji/@me`, (c) => {
    const lk = L(c);
    const no = botOnly(c);
    if (no) return no;
    const t = reactionTarget(c, [P.READ_MESSAGE_HISTORY]);
    if ("res" in t) return t.res!;
    const e = emojiOf(c.req.param("emoji"));
    if (!e) return E.unknownEmoji();
    let r = t.m.reactions.find((x) => x.emoji.name === e.name && x.emoji.id === e.id);
    if (!r) {
      // A new reaction needs ADD_REACTIONS; adding to one already there doesn't.
      if ("res" in access(lk, t.ch.id, [P.ADD_REACTIONS])) return E.missingPermissions();
      if (t.m.reactions.length >= 20) return dErr(400, 30010, "Maximum number of reactions reached (20)");
      r = { emoji: e, users: [] };
      t.m.reactions.push(r);
    }
    if (!r.users.includes(BOT)) r.users.push(BOT);
    lk.note({ sentence: `Reacted ${e.name} to ${quote(t.m.content || "a message", 50)} in ${channelName(lk, t.ch.id)}`, title: "React" });
    return noContent();
  });

  const unreact = (whose: "me" | "user") => (c: Context) => {
    const lk = L(c);
    const no = botOnly(c);
    if (no) return no;
    const t = reactionTarget(c, whose === "user" ? [P.MANAGE_MESSAGES] : []);
    if ("res" in t) return t.res!;
    const e = emojiOf(c.req.param("emoji")!);
    if (!e) return E.unknownEmoji();
    const ref = whose === "me" ? BOT : refIn(lk, c.req.param("user")!);
    const r = t.m.reactions.find((x) => x.emoji.name === e.name && x.emoji.id === e.id);
    if (r) {
      r.users = r.users.filter((u) => u !== ref);
      if (!r.users.length) t.m.reactions = t.m.reactions.filter((x) => x !== r);
    }
    lk.note({ sentence: `Removed ${whose === "me" ? "the bot's" : `${personName(lk, ref)}'s`} ${e.name} from a message in ${channelName(lk, t.ch.id)}`, title: "Remove reaction" });
    return noContent();
  };
  app.delete(`${V}/channels/:channel/messages/:message/reactions/:emoji/@me`, unreact("me"));
  app.delete(`${V}/channels/:channel/messages/:message/reactions/:emoji/:user`, unreact("user"));

  app.get(`${V}/channels/:channel/messages/:message/reactions/:emoji`, (c) => {
    const lk = L(c);
    const no = botOnly(c);
    if (no) return no;
    const t = reactionTarget(c, [P.READ_MESSAGE_HISTORY]);
    if ("res" in t) return t.res!;
    const e = emojiOf(c.req.param("emoji"));
    if (!e) return E.unknownEmoji();
    const lim = limitOf(c, 100, 25);
    if (lim instanceof Response) return lim;
    const after = snowflakeQ(c, "after") ?? "0";
    if (after instanceof Response) return after;
    const r = t.m.reactions.find((x) => x.emoji.name === e.name && x.emoji.id === e.id);
    const users = (r?.users ?? [])
      .map((ref) => ({ ref, id: idOut(lk, ref) }))
      .filter((x) => cmpSnow(x.id, after) > 0)
      .sort((a, b) => cmpSnow(a.id, b.id))
      .slice(0, lim);
    return json(users.map((u) => userObj(lk, u.ref)));
  });

  app.delete(`${V}/channels/:channel/messages/:message/reactions/:emoji`, (c) => {
    const no = botOnly(c);
    if (no) return no;
    const t = reactionTarget(c, [P.MANAGE_MESSAGES]);
    if ("res" in t) return t.res!;
    const e = emojiOf(c.req.param("emoji"));
    if (!e) return E.unknownEmoji();
    t.m.reactions = t.m.reactions.filter((x) => !(x.emoji.name === e.name && x.emoji.id === e.id));
    return noContent();
  });
  app.delete(`${V}/channels/:channel/messages/:message/reactions`, (c) => {
    const no = botOnly(c);
    if (no) return no;
    const t = reactionTarget(c, [P.MANAGE_MESSAGES]);
    if ("res" in t) return t.res!;
    t.m.reactions = [];
    return noContent();
  });

  /* ----- threads (topics/threads, resources/channel) ----- */

  const threadErrors = (b: Record<string, any>) => {
    const errs: any[] = [];
    if (typeof b.name !== "string" || !b.name.trim()) errs.push(formError(["name"], "BASE_TYPE_REQUIRED", "This field is required"));
    else if ([...b.name].length > 100) errs.push(formError(["name"], "BASE_TYPE_BAD_LENGTH", "Must be between 1 and 100 in length."));
    if (b.auto_archive_duration !== undefined && b.auto_archive_duration !== null && ![60, 1440, 4320, 10080].includes(Number(b.auto_archive_duration))) errs.push(formError(["auto_archive_duration"], "BASE_TYPE_CHOICES", "Value must be one of (60, 1440, 4320, 10080)."));
    return errs;
  };
  const newThread = (lk: DLk, parent: DChannel, id: string, type: number, b: Record<string, any>): DChannel => {
    const t: DChannel = {
      id,
      type,
      guild_id: parent.guild_id,
      name: String(b.name).trim(),
      parent_id: parent.id,
      owner_id: BOT,
      rate_limit_per_user: Number(b.rate_limit_per_user) || 0,
      last_message_id: null,
      last_pin_timestamp: null,
      flags: 0,
      thread_metadata: { archived: false, archive_timestamp: lk.now(), auto_archive_duration: Number(b.auto_archive_duration) || 4320, locked: false, create_timestamp: lk.now(), ...(type === 12 ? { invitable: b.invitable !== false } : {}) },
      message_count: 0,
      total_message_sent: 0,
      members: [{ user_id: BOT, join_timestamp: lk.now() }],
    };
    lk.state.channels.push(t);
    return t;
  };

  app.post(`${V}/channels/:channel/messages/:message/threads`, async (c) => {
    const lk = L(c);
    const no = botOnly(c);
    if (no) return no;
    const a = access(lk, c.req.param("channel"));
    if ("res" in a) return a.res;
    if (a.ch.type !== 0 && a.ch.type !== 5) return E.wrongChannelType();
    const p = access(lk, a.ch.id, [P.CREATE_PUBLIC_THREADS, P.READ_MESSAGE_HISTORY]);
    if ("res" in p) return p.res;
    const m = findMessage(lk, a.ch.id, c.req.param("message"));
    if (!m || m.ephemeral_for) return E.unknownMessage();
    const b = await readJson(c);
    if (b instanceof Response) return b;
    const errs = threadErrors(b);
    if (errs.length) return invalidForm(mergeErrors(errs));
    if (findChannel(lk, m.id)) return dErr(400, 160004, "A thread has already been created for this message");
    // A thread started from a message takes the message's id (topics/threads).
    const t = newThread(lk, a.ch, m.id, a.ch.type === 5 ? 10 : 11, b);
    m.flags |= 1 << 5; // HAS_THREAD
    lk.note({ sentence: `Started the thread “${t.name}” from a message in ${channelName(lk, a.ch.id)}`, title: "Start thread" });
    return json(channelObj(lk, t), 201);
  });

  app.post(`${V}/channels/:channel/threads`, async (c) => {
    const lk = L(c);
    const no = botOnly(c);
    if (no) return no;
    const a = access(lk, c.req.param("channel"));
    if ("res" in a) return a.res;
    if (a.ch.type === 15 || a.ch.type === 16) return dErr(400, 50024, "Cannot execute action on this channel type");
    if (a.ch.type !== 0 && a.ch.type !== 5) return E.wrongChannelType();
    const b = await readJson(c);
    if (b instanceof Response) return b;
    // In API v9 and v10 a thread without a message is private unless `type` says otherwise.
    const type = b.type === undefined || b.type === null ? 12 : Number(b.type);
    const errs = threadErrors(b);
    if (![10, 11, 12].includes(type)) errs.push(formError(["type"], "BASE_TYPE_CHOICES", "Value must be one of (10, 11, 12)."));
    if (errs.length) return invalidForm(mergeErrors(errs));
    const p = access(lk, a.ch.id, [type === 12 ? P.CREATE_PRIVATE_THREADS : P.CREATE_PUBLIC_THREADS]);
    if ("res" in p) return p.res;
    const t = newThread(lk, a.ch, newId(lk), type, b);
    if (type !== 12) postMessage(lk, a.ch, BOT, { content: t.name, mentions: { parse: new Set(), users: null, roles: null, replied_user: false } }, [], { type: 18, reference: { type: 0, message_id: t.id, channel_id: t.id, ...(a.ch.guild_id ? { guild_id: a.ch.guild_id } : {}) } } as any);
    lk.note({ sentence: `Started the ${type === 12 ? "private " : ""}thread “${t.name}” in ${channelName(lk, a.ch.id)}`, title: "Start thread" });
    return json(channelObj(lk, t), 201);
  });

  const threadOf = (c: Context): { t: DChannel } | { res: Response } => {
    const lk = L(c);
    const a = access(lk, c.req.param("channel")!);
    if ("res" in a) return a;
    if (!isThread(a.ch)) return { res: E.wrongChannelType() };
    return { t: a.ch };
  };
  const threadMemberObj = (lk: DLk, t: DChannel, m: { user_id: string; join_timestamp: number }, withMember: boolean) => {
    const gm = withMember && t.guild_id ? findMember(lk, t.guild_id, m.user_id) : undefined;
    return { id: t.id, user_id: idOut(lk, m.user_id), join_timestamp: iso(m.join_timestamp), flags: m.user_id === BOT ? 1 : 0, ...(gm ? { member: memberObj(lk, gm) } : {}) };
  };

  const joinLeave = (join: boolean, self: boolean) => (c: Context) => {
    const lk = L(c);
    const no = botOnly(c);
    if (no) return no;
    const r = threadOf(c);
    if ("res" in r) return r.res;
    const t = r.t;
    if (t.thread_metadata?.archived) return E.archived();
    const ref = self ? BOT : refIn(lk, c.req.param("user")!);
    if (!self) {
      if (!t.guild_id || !findMember(lk, t.guild_id, ref)) return E.unknownMember();
      const need = join ? [P.SEND_MESSAGES_IN_THREADS] : [P.MANAGE_THREADS];
      const p = access(lk, t.id, need);
      if ("res" in p && !(!join && t.owner_id === BOT)) return p.res;
    }
    const members = (t.members ??= []);
    if (join && !members.some((m) => m.user_id === ref)) members.push({ user_id: ref, join_timestamp: lk.now() });
    if (!join) t.members = members.filter((m) => m.user_id !== ref);
    const where = channelName(lk, t.id);
    lk.note({ sentence: self ? `The bot ${join ? "joined" : "left"} ${where}` : `${join ? "Added" : "Removed"} ${personName(lk, ref)} ${join ? "to" : "from"} ${where}`, title: join ? "Join thread" : "Leave thread" });
    return noContent();
  };
  app.put(`${V}/channels/:channel/thread-members/@me`, joinLeave(true, true));
  app.delete(`${V}/channels/:channel/thread-members/@me`, joinLeave(false, true));
  app.put(`${V}/channels/:channel/thread-members/:user`, joinLeave(true, false));
  app.delete(`${V}/channels/:channel/thread-members/:user`, joinLeave(false, false));

  app.get(`${V}/channels/:channel/thread-members`, (c) => {
    const lk = L(c);
    const no = botOnly(c);
    if (no) return no;
    const r = threadOf(c);
    if ("res" in r) return r.res;
    const lim = limitOf(c, 100, 100);
    if (lim instanceof Response) return lim;
    const withMember = bool(c.req.query("with_member"));
    const after = snowflakeQ(c, "after") ?? "0";
    if (after instanceof Response) return after;
    const list = (r.t.members ?? []).filter((m) => cmpSnow(idOut(lk, m.user_id), after) > 0).sort((a, b) => cmpSnow(idOut(lk, a.user_id), idOut(lk, b.user_id)));
    return json(list.slice(0, lim).map((m) => threadMemberObj(lk, r.t, m, withMember)));
  });
  app.get(`${V}/channels/:channel/thread-members/:user`, (c) => {
    const lk = L(c);
    const no = botOnly(c);
    if (no) return no;
    const r = threadOf(c);
    if ("res" in r) return r.res;
    const ref = refIn(lk, c.req.param("user"));
    const m = r.t.members?.find((x) => x.user_id === ref);
    return m ? json(threadMemberObj(lk, r.t, m, bool(c.req.query("with_member")))) : E.unknownMember();
  });

  /* ----- channel webhooks ----- */

  app.post(`${V}/channels/:channel/webhooks`, async (c) => {
    const lk = L(c);
    const no = botOnly(c);
    if (no) return no;
    const a = access(lk, c.req.param("channel"), [P.MANAGE_WEBHOOKS]);
    if ("res" in a) return a.res;
    if (a.ch.type !== 0 && a.ch.type !== 5 && a.ch.type !== 2) return E.wrongChannelType();
    const b = await readJson(c);
    if (b instanceof Response) return b;
    const name = typeof b.name === "string" ? b.name : "";
    if (!name) return fieldError(["name"], "BASE_TYPE_REQUIRED", "This field is required");
    if ([...name].length > 80) return fieldError(["name"], "BASE_TYPE_BAD_LENGTH", "Must be between 1 and 80 in length.");
    // resources/webhook: a webhook's name can't contain "clyde" or "discord".
    if (/clyde|discord/i.test(name)) return fieldError(["name"], "USERNAME_INVALID_CONTAINS", `Username cannot contain "${/clyde/i.test(name) ? "clyde" : "discord"}"`);
    if (lk.state.webhooks.filter((w) => w.channel_id === a.ch.id).length >= 15) return dErr(400, 30007, "Maximum number of webhooks reached (15)");
    const id = newId(lk);
    const w = { id, type: 1 as const, guild_id: a.ch.guild_id!, channel_id: a.ch.id, name, avatar: null, token: newWebhookToken(lk.sandbox.secretKey, id), creator: BOT };
    lk.state.webhooks.push(w);
    lk.note({ sentence: `Created the webhook “${name}” in ${channelName(lk, a.ch.id)}`, title: "Create webhook" });
    return json(webhookObj(lk, w, { withToken: true, withUser: true }));
  });

  app.get(`${V}/channels/:channel/webhooks`, (c) => {
    const lk = L(c);
    const no = botOnly(c);
    if (no) return no;
    const a = access(lk, c.req.param("channel"), [P.MANAGE_WEBHOOKS]);
    if ("res" in a) return a.res;
    return json(lk.state.webhooks.filter((w) => w.channel_id === a.ch.id).map((w) => webhookObj(lk, w, { withToken: true, withUser: true })));
  });

  const webhookById = (c: Context) => {
    const lk = L(c);
    const w = lk.state.webhooks.find((x) => x.id === c.req.param("webhook"));
    if (!w) return { res: E.unknownWebhook() };
    const a = access(lk, w.channel_id, [P.MANAGE_WEBHOOKS]);
    if ("res" in a) return { res: a.res };
    return { w };
  };
  app.get(`${V}/webhooks/:webhook`, (c) => {
    const no = botOnly(c);
    if (no) return no;
    const r = webhookById(c);
    return "res" in r ? r.res! : json(webhookObj(L(c), r.w, { withToken: true, withUser: true }));
  });
  app.patch(`${V}/webhooks/:webhook`, async (c) => {
    const lk = L(c);
    const no = botOnly(c);
    if (no) return no;
    const r = webhookById(c);
    if ("res" in r) return r.res!;
    const b = await readJson(c);
    if (b instanceof Response) return b;
    const err = webhookPatch(lk, r.w, b, true);
    if (err) return err;
    lk.note({ sentence: `Changed the webhook “${r.w.name}”`, title: "Edit webhook" });
    return json(webhookObj(lk, r.w, { withToken: true, withUser: true }));
  });
  app.delete(`${V}/webhooks/:webhook`, (c) => {
    const lk = L(c);
    const no = botOnly(c);
    if (no) return no;
    const r = webhookById(c);
    if ("res" in r) return r.res!;
    lk.state.webhooks = lk.state.webhooks.filter((x) => x !== r.w);
    lk.note({ sentence: `Deleted the webhook “${r.w.name}”`, title: "Delete webhook" });
    return noContent();
  });

  /* ------------------------------------------------------------------ */
  /* Application commands (interactions/application-commands)            */
  /* ------------------------------------------------------------------ */

  /** The bot, or a client-credentials token with applications.commands.update. */
  const commandAuth = (c: Context): Response | null => {
    const lk = L(c);
    const w = who(lk) as Who;
    if (w.kind === "user" && !(w.clientCredentials && w.scopes.includes("applications.commands.update"))) return E.unauthorized();
    if (c.req.param("app") !== appId(lk)) return dErr(403, 20012, "You are not authorized to perform this action on this application");
    const g = c.req.param("guild");
    if (g !== undefined) {
      if (!findGuild(lk, g)) return E.unknownGuild();
      if (!findMember(lk, g, BOT)) return E.missingAccess();
    }
    return null;
  };
  const scoped = (lk: DLk, guild: string | undefined) => lk.state.commands.filter((x) => (guild ? x.guild_id === guild : x.guild_id === null));
  const scopeName = (lk: DLk, guild: string | undefined) => (guild ? `in ${findGuild(lk, guild)?.name ?? guild}` : "globally");
  const LIMITS: Record<number, number> = { 1: 100, 2: 15, 3: 15, 4: 1 };

  const listCommands = (c: Context) => {
    const lk = L(c);
    const bad = commandAuth(c);
    if (bad) return bad;
    return json(scoped(lk, c.req.param("guild")).map((x) => commandObj(lk, x)));
  };
  const createCommand = async (c: Context) => {
    const lk = L(c);
    const bad = commandAuth(c);
    if (bad) return bad;
    const b = await readJson(c);
    if (b instanceof Response) return b;
    const r = checkCommand(b);
    if (!r.cmd) return invalidForm(mergeErrors(r.errs));
    const guild = c.req.param("guild") ?? null;
    const list = scoped(lk, guild ?? undefined);
    const old = list.find((x) => x.type === r.cmd!.type && x.name === r.cmd!.name);
    if (old) {
      Object.assign(old, r.cmd, { version: newId(lk) });
      lk.note({ sentence: `Registered /${old.name} again ${scopeName(lk, guild ?? undefined)} (it replaced the one with that name)`, title: "Register command" });
      return json(commandObj(lk, old), 200);
    }
    if (list.filter((x) => x.type === r.cmd!.type).length >= (LIMITS[r.cmd.type] ?? 100)) return dErr(400, 30032, `Maximum number of application commands reached (${LIMITS[r.cmd.type] ?? 100})`);
    const id = newId(lk);
    const cmd: DCommand = { id, guild_id: guild, version: id, ...r.cmd };
    lk.state.commands.push(cmd);
    lk.note({ sentence: `Registered ${cmd.type === 1 ? "/" : ""}${cmd.name} ${scopeName(lk, guild ?? undefined)}`, title: "Register command" });
    return json(commandObj(lk, cmd), 201);
  };
  const bulkCommands = async (c: Context) => {
    const lk = L(c);
    const bad = commandAuth(c);
    if (bad) return bad;
    const b = await readJson(c);
    if (b instanceof Response) return b;
    if (!Array.isArray(b)) return invalidForm(formError([], "BASE_TYPE_BAD_TYPE", "Must be an array."));
    const guild = c.req.param("guild") ?? null;
    const errs: any[] = [];
    const checked = b.map((x: unknown, i: number) => {
      const r = checkCommand(x, [i]);
      errs.push(...r.errs);
      return r.cmd;
    });
    const seen = new Set<string>();
    checked.forEach((x, i) => {
      if (!x) return;
      const k = `${x.type}:${x.name}`;
      if (seen.has(k)) errs.push(formError([i, "name"], "APPLICATION_COMMANDS_DUPLICATE_NAME", `Application command names must be unique`));
      seen.add(k);
    });
    if (errs.length) return invalidForm(mergeErrors(errs));
    const old = scoped(lk, guild ?? undefined);
    const next: DCommand[] = checked.map((x: any, i: number) => {
      const given = (b[i] as any)?.id ? String((b[i] as any).id) : null;
      const prev = old.find((o) => (given ? o.id === given : o.type === x.type && o.name === x.name));
      const same = prev && canonical({ ...prev, id: 0, version: 0, guild_id: 0 }) === canonical({ ...prev, ...x, id: 0, version: 0, guild_id: 0 });
      return prev ? { ...prev, ...x, version: same ? prev.version : newId(lk) } : { id: newId(lk), guild_id: guild, version: "", ...x };
    });
    for (const n of next) if (!n.version) n.version = n.id;
    lk.state.commands = [...lk.state.commands.filter((x) => !old.includes(x)), ...next];
    lk.note({ sentence: next.length ? `Registered ${next.map((x) => `${x.type === 1 ? "/" : ""}${x.name}`).join(", ")} ${scopeName(lk, guild ?? undefined)}, replacing the whole list` : `Removed every command ${scopeName(lk, guild ?? undefined)}`, title: "Register commands" });
    return json(next.map((x) => commandObj(lk, x)));
  };
  const oneCommand = (c: Context) => scoped(L(c), c.req.param("guild")).find((x) => x.id === c.req.param("command"));
  const getCommand = (c: Context) => {
    const bad = commandAuth(c);
    if (bad) return bad;
    const x = oneCommand(c);
    return x ? json(commandObj(L(c), x)) : E.unknownCommand();
  };
  const patchCommand = async (c: Context) => {
    const lk = L(c);
    const bad = commandAuth(c);
    if (bad) return bad;
    const x = oneCommand(c);
    if (!x) return E.unknownCommand();
    const b = await readJson(c);
    if (b instanceof Response) return b;
    const r = checkCommand({ type: x.type, name: x.name, description: x.description, options: x.options, default_member_permissions: x.default_member_permissions, contexts: x.contexts, integration_types: x.integration_types, nsfw: x.nsfw, ...b });
    if (!r.cmd) return invalidForm(mergeErrors(r.errs));
    if (scoped(lk, c.req.param("guild")).some((o) => o !== x && o.type === r.cmd!.type && o.name === r.cmd!.name)) return fieldError(["name"], "APPLICATION_COMMANDS_DUPLICATE_NAME", "Application command names must be unique");
    Object.assign(x, r.cmd, { version: newId(lk) });
    lk.note({ sentence: `Changed ${x.type === 1 ? "/" : ""}${x.name}`, title: "Edit command" });
    return json(commandObj(lk, x));
  };
  const deleteCommand = (c: Context) => {
    const lk = L(c);
    const bad = commandAuth(c);
    if (bad) return bad;
    const x = oneCommand(c);
    if (!x) return E.unknownCommand();
    lk.state.commands = lk.state.commands.filter((o) => o !== x);
    lk.note({ sentence: `Removed ${x.type === 1 ? "/" : ""}${x.name}`, title: "Remove command" });
    return noContent();
  };
  for (const base of [`${V}/applications/:app/commands`, `${V}/applications/:app/guilds/:guild/commands`]) {
    app.get(base, listCommands);
    app.post(base, createCommand);
    app.put(base, bulkCommands);
    app.get(`${base}/:command`, getCommand);
    app.patch(`${base}/:command`, patchCommand);
    app.delete(`${base}/:command`, deleteCommand);
  }
}

/** JSON with sorted keys, to tell whether a command really changed. */
const canonical = (v: unknown): string => (Array.isArray(v) ? `[${v.map(canonical).join(",")}]` : v && typeof v === "object" ? `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonical((v as any)[k])}`).join(",")}}` : JSON.stringify(v ?? null));

/** Change a webhook's name, avatar, or (with the bot's token) channel. */
export function webhookPatch(lk: DLk, w: { name: string; avatar: string | null; channel_id: string; guild_id: string }, b: Record<string, any>, mayMove: boolean): Response | null {
  if (b.name !== undefined) {
    if (typeof b.name !== "string" || !b.name || [...b.name].length > 80) return fieldError(["name"], "BASE_TYPE_BAD_LENGTH", "Must be between 1 and 80 in length.");
    if (/clyde|discord/i.test(b.name)) return fieldError(["name"], "USERNAME_INVALID_CONTAINS", `Username cannot contain "${/clyde/i.test(b.name) ? "clyde" : "discord"}"`);
  }
  if (b.channel_id !== undefined && mayMove) {
    const ch = findChannel(lk, String(b.channel_id));
    if (!ch || ch.guild_id !== w.guild_id || !canPost(ch) || isThread(ch)) return fieldError(["channel_id"], "CHANNEL_INVALID", "Channel is not a text channel in this server");
    // Moving a webhook takes MANAGE_WEBHOOKS in the channel it goes to as well as the one it leaves.
    if (ch.id !== w.channel_id) {
      const dest = access(lk, ch.id, [P.MANAGE_WEBHOOKS]);
      if ("res" in dest) return dest.res;
    }
    w.channel_id = ch.id;
  }
  if (b.name !== undefined) w.name = b.name;
  if (b.avatar !== undefined) w.avatar = b.avatar === null ? null : "a_lookalyke";
  return null;
}

/** "“Crew north is on it”", "an embed “14 Orchard Lane”", "2 files". */
export function describeContent(m: DMessage): string {
  if (m.content) return quote(m.content, 60);
  if (m.embeds.length) return m.embeds[0].title ? `an embed ${quote(m.embeds[0].title, 50)}` : `${m.embeds.length === 1 ? "an embed" : `${m.embeds.length} embeds`}`;
  if (m.attachments.length) return m.attachments.length === 1 ? quote(m.attachments[0]!.filename, 50) : `${m.attachments.length} files`;
  if (m.components.length) return "a message with buttons";
  return "a message";
}
