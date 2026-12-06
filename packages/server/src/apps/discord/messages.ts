/**
 * Messages as records: posting (from the bot, a webhook, an interaction's response, or a person in a trigger),
 * editing, and who may see or send in a channel. The routes (routes.ts, webhooks.ts, interactions.ts) and the
 * triggers all post through here, so a message looks the same whichever way it arrived.
 */
import { BOT, cmpSnow } from "./ids.js";
import { P } from "./perms.js";
import {
  attachmentObj,
  channelPerms,
  E,
  findChannel,
  findGuild,
  findMember,
  findMessage,
  findUser,
  isTextLike,
  isThread,
  MAX_KEPT_BYTES,
  newId,
  refIn,
  trim,
  type DAttachment,
  type DChannel,
  type DLk,
  type DMessage,
} from "./state.js";
import { embedShows, EPHEMERAL, mentionsIn, shapeEmbed, type CheckedMessage, type Upload } from "./validate.js";

/**
 * Can `who` reach this channel, and do the things in `need`? Discord answers 404 Unknown Channel for a channel that
 * doesn't exist, 403 Missing Access (50001) for one it can't see (another server, a channel hidden from it), and 403
 * Missing Permissions (50013) for one it can see but not act in that way.
 */
export function access(lk: DLk, channelId: string, need: bigint[] = [], who: string = BOT): { ch: DChannel } | { res: Response } {
  const ch = findChannel(lk, channelId);
  if (!ch) return { res: E.unknownChannel() };
  if (ch.type === 1) {
    if (who !== BOT && !ch.recipients?.includes(who)) return { res: E.missingAccess() };
    return { ch };
  }
  if (!ch.guild_id || !findMember(lk, ch.guild_id, who)) return { res: E.missingAccess() };
  const perms = channelPerms(lk, ch, who);
  if (!(perms & P.VIEW_CHANNEL)) return { res: E.missingAccess() };
  if (ch.type === 12 && who !== BOT && !(perms & P.MANAGE_THREADS) && !ch.members?.some((m) => m.user_id === who)) return { res: E.missingAccess() };
  for (const n of need) if (!(perms & n)) return { res: E.missingPermissions() };
  return { ch };
}

/** What sending in this channel needs: SEND_MESSAGES, or SEND_MESSAGES_IN_THREADS in a thread. */
export const sendPerm = (ch: DChannel) => (isThread(ch) ? P.SEND_MESSAGES_IN_THREADS : P.SEND_MESSAGES);

export interface PostOptions {
  webhook?: DMessage["webhook"];
  reference?: DMessage["message_reference"];
  interaction?: DMessage["interaction"];
  ephemeralFor?: string;
  type?: number;
  nonce?: string | number;
  flags?: number;
}

/** Make the attachments for uploaded files: `attachments[]` names which upload is which (its `id` is the n of files[n]). */
export function attachmentsFor(lk: DLk, m: CheckedMessage, files: Upload[]): DAttachment[] {
  return files.map((f) => {
    const meta = m.attachments?.find((a) => a.id === f.index);
    return {
      id: newId(lk),
      filename: meta?.filename ?? f.filename,
      size: f.bytes.length,
      content_type: f.contentType,
      ...(meta?.description ? { description: meta.description } : {}),
      ...(f.bytes.length <= MAX_KEPT_BYTES ? { data: f.bytes.toString("base64") } : {}),
    };
  });
}

function mentionFields(lk: DLk, ch: DChannel, author: string, m: CheckedMessage, content: string) {
  const guildId = ch.guild_id;
  const g = guildId ? findGuild(lk, guildId) : undefined;
  const mayEveryone = author === BOT ? !!(channelPerms(lk, ch, BOT) & P.MENTION_EVERYONE) : author.startsWith("webhook:") || !!(guildId && channelPerms(lk, ch, author) & P.MENTION_EVERYONE);
  const found = mentionsIn(content, m.mentions, {
    knownUser: (id) => !!findUser(lk, id) || refIn(lk, id) === BOT,
    knownRole: (id) => !!g?.roles.some((r) => r.id === id && r.id !== g.id),
    mayEveryone,
  });
  return { mentions: found.users.map((id) => refIn(lk, id)), mention_roles: found.roles, mention_everyone: found.everyone };
}

/** Post a message. Checks are the caller's; this only records it. */
export function postMessage(lk: DLk, ch: DChannel, author: string, m: CheckedMessage, files: Upload[], o: PostOptions = {}): DMessage {
  const attachments = attachmentsFor(lk, m, files);
  const content = m.content ?? "";
  const ment = mentionFields(lk, ch, author, m, content);
  const id = newId(lk);
  const resolve = (name: string) => {
    const a = attachments.find((x) => x.filename === name);
    return a ? attachmentUrl(lk, ch.id, a) : null;
  };
  const msg: DMessage = {
    id,
    channel_id: ch.id,
    author,
    ...(o.webhook ? { webhook: o.webhook } : {}),
    type: o.type ?? (o.reference ? 19 : 0),
    content,
    embeds: (m.embeds ?? []).map((e) => shapeEmbed(e, resolve)),
    components: m.components ?? [],
    attachments,
    ...ment,
    timestamp: lk.now(),
    edited: null,
    flags: (m.flags ?? 0) | (o.flags ?? 0) | (o.ephemeralFor ? EPHEMERAL : 0),
    pinned: false,
    reactions: [],
    tts: !!m.tts,
    ...(o.nonce !== undefined ? { nonce: o.nonce } : {}),
    ...(o.reference ? { message_reference: o.reference } : {}),
    ...(o.interaction ? { interaction: o.interaction } : {}),
    ...(o.ephemeralFor ? { ephemeral_for: o.ephemeralFor } : {}),
  };
  // A reply mentions the person replied to only when allowed_mentions.replied_user says so.
  if (o.reference && m.mentions.replied_user) {
    const ref = findMessage(lk, o.reference.channel_id, o.reference.message_id);
    if (ref && !ref.author.startsWith("webhook:") && !msg.mentions.includes(ref.author)) msg.mentions.push(ref.author);
  }
  if (isThread(ch)) {
    msg.position = ch.total_message_sent ?? 0;
    ch.message_count = (ch.message_count ?? 0) + 1;
    ch.total_message_sent = (ch.total_message_sent ?? 0) + 1;
    // Sending in an archived (unlocked) thread brings it back (topics/threads).
    if (ch.thread_metadata?.archived) {
      ch.thread_metadata.archived = false;
      ch.thread_metadata.archive_timestamp = lk.now();
    }
    if (!ch.members?.some((x) => x.user_id === author) && !author.startsWith("webhook:")) (ch.members ??= []).push({ user_id: author, join_timestamp: lk.now() });
  }
  if (!msg.ephemeral_for) ch.last_message_id = id;
  lk.state.messages.push(msg);
  trim(lk);
  return msg;
}

/**
 * Would this edit leave the message with nothing in it? Discord refuses that one (50006) and changes nothing, so the
 * routes ask before they call editMessage.
 */
export function emptyAfterEdit(msg: DMessage, body: Record<string, unknown>, m: CheckedMessage, files: Upload[]): boolean {
  const content = body.content !== undefined ? (m.content ?? "") : msg.content;
  const embeds = body.embeds !== undefined ? (m.embeds ?? []) : msg.embeds;
  const components = body.components !== undefined ? (m.components ?? []) : msg.components;
  const kept = m.attachments ? msg.attachments.filter((a) => m.attachments!.some((x) => x.id === a.id)).length : msg.attachments.length;
  return !content.trim() && !embeds.some(embedShows) && !components.length && kept + files.length === 0;
}

/** Edit a message's content, embeds, components, flags and attachments (resources/message "Edit Message"). */
export function editMessage(lk: DLk, msg: DMessage, body: Record<string, unknown>, m: CheckedMessage, files: Upload[]) {
  const ch = findChannel(lk, msg.channel_id)!;
  if (body.content !== undefined) {
    msg.content = m.content ?? "";
    Object.assign(msg, mentionFields(lk, ch, msg.author, m, msg.content));
  }
  // On v10 `attachments` lists every attachment to keep, old and new; without it, new files are added to the old ones.
  if (m.attachments) {
    const keep = msg.attachments.filter((a) => m.attachments!.some((x) => x.id === a.id));
    for (const a of keep) {
      const d = m.attachments.find((x) => x.id === a.id)?.description;
      if (d !== undefined) a.description = d;
    }
    msg.attachments = [...keep, ...attachmentsFor(lk, m, files)];
  } else if (files.length) msg.attachments = [...msg.attachments, ...attachmentsFor(lk, m, files)];
  const resolve = (name: string) => {
    const a = msg.attachments.find((x) => x.filename === name);
    return a ? attachmentUrl(lk, ch.id, a) : null;
  };
  if (body.embeds !== undefined) msg.embeds = (m.embeds ?? []).map((e) => shapeEmbed(e, resolve));
  if (body.components !== undefined) msg.components = m.components ?? [];
  if (m.flags !== undefined) msg.flags = (msg.flags & ~(1 << 2)) | (m.flags & (1 << 2));
  msg.edited = lk.now();
}

const attachmentUrl = (lk: DLk, channelId: string, a: DAttachment) => attachmentObj(lk, channelId, a).url;

/** Delete a message (and a thread started from it keeps going, as on Discord). */
export function deleteMessage(lk: DLk, msg: DMessage) {
  lk.state.messages = lk.state.messages.filter((x) => x !== msg);
  const ch = findChannel(lk, msg.channel_id);
  if (ch && isThread(ch) && ch.message_count) ch.message_count--;
}

/** GET /channels/:id/messages paging: before, after or around, newest first, limit 1-100 (default 50). */
export function page(list: DMessage[], q: { before?: string; after?: string; around?: string; limit: number }): DMessage[] {
  const asc = [...list].sort((a, b) => cmpSnow(a.id, b.id));
  if (q.around) {
    const half = Math.floor(q.limit / 2);
    const older = asc.filter((m) => cmpSnow(m.id, q.around!) < 0).slice(-half);
    const newer = asc.filter((m) => cmpSnow(m.id, q.around!) >= 0).slice(0, q.limit - older.length);
    return [...older, ...newer].reverse();
  }
  if (q.after) return asc.filter((m) => cmpSnow(m.id, q.after!) > 0).slice(0, q.limit).reverse();
  const older = q.before ? asc.filter((m) => cmpSnow(m.id, q.before!) < 0) : asc;
  return older.slice(-q.limit).reverse();
}

export const canPost = (ch: DChannel) => isTextLike(ch);
