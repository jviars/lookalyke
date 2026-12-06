/**
 * Interactions over HTTP (interactions/receiving-and-responding): Discord POSTs an interaction to the app's
 * Interactions Endpoint URL (here the sandbox's "Webhooks go to" for Discord), signed with Ed25519, and the app answers
 * within 3 seconds, either in the HTTP answer itself or with POST /interactions/:id/:token/callback (and then a 202 to
 * the POST). The token then works for 15 minutes for followups and the original response, under
 * /webhooks/:application_id/:token.
 *
 * Lookalyke sends interactions through its webhook engine (so they are signed, visible in Activity, and can be sent
 * again), waits up to 3 seconds for the answer, and applies it the way Discord would: a message (4), a deferred "thinking"
 * message (5), an acknowledged component (6), an edited message (7), autocomplete choices (8) or a modal (9). No answer
 * in time is Discord's "This interaction failed": the token stops working.
 */
import type { Context } from "hono";
import { json, lkOf, type FakeApp } from "../../define-app.js";
import { quote } from "../kit.js";
import { hashToken } from "./auth.js";
import { BOT, interactionOfToken, newInteractionToken } from "./ids.js";
import { deleteMessage, editMessage, emptyAfterEdit, postMessage } from "./messages.js";
import {
  appId,
  channelName,
  channelObj,
  channelPerms,
  dErr,
  E,
  findChannel,
  findMember,
  findMessage,
  findUser,
  formError,
  invalidForm,
  memberObj,
  mergeErrors,
  messageObj,
  newId,
  personName,
  trim,
  userObj,
  type DChannel,
  type DInteraction,
  type DiscordState,
  type DLk,
  type DMessage,
} from "./state.js";
import { checkComponents, checkMessage, EPHEMERAL, isEmpty, LOADING, readMessageBody, type Upload } from "./validate.js";
import { describeContent, V } from "./routes.js";

/** Discord's 3-second deadline for the initial response, and the token's 15 minutes. */
export const DEADLINE_MS = 3000;
export const TOKEN_TTL_MS = 15 * 60_000;

export const TYPE_NAMES: Record<number, string> = { 1: "PING", 2: "APPLICATION_COMMAND", 3: "MESSAGE_COMPONENT", 4: "APPLICATION_COMMAND_AUTOCOMPLETE", 5: "MODAL_SUBMIT" };
/** Answers Discord has that this fake doesn't act out: 10 (PREMIUM_REQUIRED, deprecated) and 12 (LAUNCH_ACTIVITY). */
const NOT_SIMULATED: Record<number, string> = { 10: "PREMIUM_REQUIRED", 12: "LAUNCH_ACTIVITY" };
const CALLBACK_NAMES: Record<number, string> = { 1: "PONG", 4: "CHANNEL_MESSAGE_WITH_SOURCE", 5: "DEFERRED_CHANNEL_MESSAGE_WITH_SOURCE", 6: "DEFERRED_UPDATE_MESSAGE", 7: "UPDATE_MESSAGE", 8: "APPLICATION_COMMAND_AUTOCOMPLETE_RESULT", 9: "MODAL" };
/** Which answers each interaction type takes (the footnotes of "Interaction Callback Type"). */
const ALLOWED: Record<number, number[]> = { 1: [1], 2: [4, 5, 9], 3: [4, 5, 6, 7, 9], 4: [8], 5: [4, 5, 6, 7] };

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const findInteraction = (lk: DLk, id: string) => lk.state.interactions.find((i) => i.id === id);

/* ------------------------------------------------------------------ */
/* Making one                                                          */
/* ------------------------------------------------------------------ */

/** The partial channel an interaction carries (resolved-data rules: id, name, type, permissions, ...). */
function partialChannel(lk: DLk, ch: DChannel, viewer: string) {
  const full = channelObj(lk, ch, viewer) as Record<string, unknown>;
  const keep = ["id", "name", "type", "last_message_id", "last_pin_timestamp", "nsfw", "parent_id", "guild_id", "flags", "rate_limit_per_user", "topic", "position", "thread_metadata"];
  const out: Record<string, unknown> = Object.fromEntries(Object.entries(full).filter(([k]) => keep.includes(k)));
  if (ch.type === 1) return { id: ch.id, type: 1, last_message_id: ch.last_message_id, flags: 0, recipients: (ch.recipients ?? []).map((r) => userObj(lk, r)) };
  out.permissions = channelPerms(lk, ch, viewer).toString();
  return out;
}

export interface Made {
  rec: DInteraction;
  payload: Record<string, unknown>;
}

/** Build an interaction from `user` in `channelId` and keep it (with only a hash of its token). */
export function makeInteraction(lk: DLk, o: { type: number; user: string; channelId: string | null; label: string; data?: unknown; message?: DMessage; fromComponent?: boolean }): Made {
  const id = newId(lk);
  const token = newInteractionToken(lk.sandbox.secretKey, id);
  const ch = o.channelId ? findChannel(lk, o.channelId) : undefined;
  const guildId = ch?.guild_id ?? null;
  const rec: DInteraction = { id, token_hash: hashToken(token), type: o.type, label: o.label, user: o.user, channel_id: ch?.id ?? null, guild_id: guildId, created: lk.now(), sent_at: Date.now(), followups: [], ...(o.message ? { message_id: o.message.id } : {}), ...(o.fromComponent ? { from_component: true } : {}), ...(o.data !== undefined ? { data: o.data } : {}) };
  lk.state.interactions.push(rec);
  trim(lk);
  if (o.type === 1) return { rec, payload: { application_id: appId(lk), entitlements: [], id, token, type: 1, user: userObj(lk, o.user), version: 1 } };
  const u = findUser(lk, o.user);
  const payload: Record<string, unknown> = {
    app_permissions: ch ? channelPerms(lk, ch, BOT).toString() : "0",
    application_id: appId(lk),
    attachment_size_limit: 20 * 1024 * 1024,
    authorizing_integration_owners: { "0": guildId ?? "0" },
    ...(ch ? { channel: partialChannel(lk, ch, o.user), channel_id: ch.id } : {}),
    context: guildId ? 0 : 1,
    data: o.data,
    entitlement_sku_ids: [],
    entitlements: [],
    ...(guildId ? { guild: { features: [], id: guildId, locale: "en-US" }, guild_id: guildId, guild_locale: "en-US" } : {}),
    id,
    locale: u?.locale ?? "en-US",
  };
  const member = guildId ? findMember(lk, guildId, o.user) : undefined;
  if (member && ch) payload.member = { ...memberObj(lk, member), permissions: channelPerms(lk, ch, o.user).toString() };
  else payload.user = userObj(lk, o.user);
  if (o.message) payload.message = messageObj(lk, o.message);
  payload.token = token;
  payload.type = o.type;
  payload.version = 1;
  return { rec, payload };
}

/* ------------------------------------------------------------------ */
/* Sending one and applying the answer                                 */
/* ------------------------------------------------------------------ */

export interface Outcome {
  /** "none": nothing to send to; "answered": a valid initial response; "failed": Discord shows "This interaction failed". */
  kind: "none" | "answered" | "failed";
  callbackType?: number;
  via?: "http" | "callback";
  status?: number | null;
  reason?: string;
  message?: DMessage;
}

/** The interaction response in an HTTP answer's body, if it is one: JSON with an integer `type`. */
function typedAnswer(body: string): any | null {
  try {
    const answer = JSON.parse(body);
    return answer && typeof answer === "object" && Number.isInteger(answer.type) ? answer : null;
  } catch {
    return null;
  }
}

/**
 * Send the interaction to the Interactions Endpoint URL and wait (up to 3 s) for the initial response: the HTTP
 * answer's body, or a call to the callback endpoint. An app may answer the POST with a 2xx and no response in it (the
 * documented 202) and call the callback afterwards, so that answer doesn't end the wait: the 3 seconds do. An answer
 * after the deadline is too late, as on Discord.
 */
export async function deliver(lk: DLk, made: Made, sentence: string): Promise<Outcome> {
  const [ref] = lk.emit({ type: TYPE_NAMES[made.rec.type] ?? "INTERACTION", payload: made.payload, sentence });
  if (!ref) return { kind: "none", reason: "No Interactions Endpoint URL is set (Webhooks go to)." };
  const started = Date.now();
  let status: number | null = null;
  let body = "";
  let error: string | null = null;
  /** The POST came back 2xx with no response in it: the app has the rest of the 3 seconds to call the callback. */
  let accepted = false;
  for (;;) {
    const rec = findInteraction(lk, made.rec.id);
    if (rec?.responded) return { kind: "answered", callbackType: rec.responded.type, via: "callback", message: rec.original_message_id ? lk.state.messages.find((m) => m.id === rec.original_message_id) : undefined };
    const s = accepted ? null : lk.deliveryStatus(ref.id);
    if (s && s.state === "waiting") {
      error = "It is waiting for lookalyke listen to pass it to your app";
      break;
    }
    if (s && (s.statusCode !== null || s.error) && s.state !== "pending") {
      status = s.statusCode;
      body = s.responseBody ?? "";
      error = s.error;
      if (status !== null && status >= 200 && status < 300 && !typedAnswer(body)) accepted = true;
      else break;
    }
    if (Date.now() - started > DEADLINE_MS) break;
    await sleep(15);
  }
  const rec = findInteraction(lk, made.rec.id);
  if (!rec) return { kind: "failed", reason: "The interaction was dropped." };
  if (rec.responded) return { kind: "answered", callbackType: rec.responded.type, via: "callback" };
  const fail = (reason: string): Outcome => {
    rec.failed = true;
    return { kind: "failed", status, reason };
  };
  if (accepted) return fail(`Your app answered ${status} without an interaction response (JSON with a type) and didn't call the callback endpoint within 3 seconds`);
  if (Date.now() - started > DEADLINE_MS || (status === null && !error)) return fail("Your app didn't answer within 3 seconds");
  if (status === null) return fail(`Discord couldn't reach your app: ${error}`);
  if (status < 200 || status >= 300) return fail(`Your app answered ${status}${status === 401 ? " (it refused the signature)" : ""}`);
  const answer = typedAnswer(body);
  const applied = applyResponse(lk, rec, answer, [], "http");
  if ("res" in applied) return fail(`Your app's answer was refused: ${await applied.res.clone().text()}`);
  return { kind: "answered", callbackType: answer.type, via: "http", status, message: applied.message };
}

/** Apply an initial response (from the HTTP answer or the callback endpoint). */
export function applyResponse(lk: DLk, rec: DInteraction, b: any, files: Upload[], via: "http" | "callback"): { message?: DMessage } | { res: Response } {
  const type = Number(b?.type);
  if (NOT_SIMULATED[type]) return { res: dErr(400, 50035, `Lookalyke doesn't simulate the ${NOT_SIMULATED[type]} (${type}) interaction response. It acts out 1, 4, 5, 6, 7, 8 and 9.`) };
  if (!Number.isInteger(type) || !CALLBACK_NAMES[type]) return { res: invalidForm(formError(["type"], "BASE_TYPE_CHOICES", "Value must be one of (1, 4, 5, 6, 7, 8, 9, 10, 12).")) };
  if (!(ALLOWED[rec.type] ?? []).includes(type) || ((type === 6 || type === 7) && rec.type === 5 && !rec.from_component)) {
    return { res: invalidForm(formError(["type"], "INTERACTION_CALLBACK_TYPE_INVALID", `${TYPE_NAMES[rec.type]} interactions can't be answered with ${CALLBACK_NAMES[type]}`)) };
  }
  const data = b.data && typeof b.data === "object" ? b.data : {};
  const ch = rec.channel_id ? findChannel(lk, rec.channel_id) : undefined;
  const meta = { id: rec.id, type: rec.type, user: rec.user, ...(rec.type === 2 ? { name: String(rec.label).replace(/^\//, "") } : {}) };
  let message: DMessage | undefined;
  if (type === 4 || type === 5) {
    if (!ch) return { res: E.unknownChannel() };
    const errs: any[] = [];
    const m = checkMessage(type === 5 ? { flags: data.flags } : data, files, errs, { allowEphemeral: true });
    if (errs.length) return { res: invalidForm(mergeErrors(errs)) };
    if (type === 4 && isEmpty(m, files)) return { res: E.emptyMessage() };
    const eph = ((m.flags ?? 0) & EPHEMERAL) !== 0;
    const flags = type === 5 ? LOADING : 0;
    const msgType = rec.type === 2 ? 20 : 19;
    const ref = rec.message_id && msgType === 19 && ch ? { type: 0, message_id: rec.message_id, channel_id: ch.id, ...(ch.guild_id ? { guild_id: ch.guild_id } : {}) } : undefined;
    message = postMessage(lk, ch, BOT, type === 5 ? { mentions: m.mentions, flags: m.flags } : m, type === 5 ? [] : files, { type: msgType, interaction: meta, ...(eph ? { ephemeralFor: rec.user } : {}), flags, ...(ref ? { reference: ref } : {}) });
    rec.original_message_id = message.id;
  } else if (type === 7) {
    const target = rec.message_id && ch ? findMessage(lk, ch.id, rec.message_id) : undefined;
    if (!target) return { res: E.unknownMessage() };
    const errs: any[] = [];
    const m = checkMessage(data, files, errs, { existing: target.attachments.map((a) => a.id) });
    if (errs.length) return { res: invalidForm(mergeErrors(errs)) };
    if (emptyAfterEdit(target, data, m, files)) return { res: E.emptyMessage() };
    editMessage(lk, target, data, m, files);
    message = target;
    rec.original_message_id = target.id;
  } else if (type === 6) {
    if (rec.message_id) rec.original_message_id = rec.message_id;
  } else if (type === 8) {
    const choices = Array.isArray(data.choices) ? data.choices : null;
    if (!choices) return { res: invalidForm(formError(["data", "choices"], "BASE_TYPE_REQUIRED", "This field is required")) };
    if (choices.length > 25) return { res: invalidForm(formError(["data", "choices"], "BASE_TYPE_MAX_LENGTH", "Must be 25 or fewer in length.")) };
    // Each choice is a name of 1 to 100 characters and a value (a string of up to 100, or a number).
    const errs: any[] = [];
    choices.forEach((x: any, i: number) => {
      const at = ["data", "choices", i];
      if (!x || typeof x !== "object" || Array.isArray(x)) return void errs.push(formError(at, "DICT_TYPE_CONVERT", "Only dictionaries may be used in a DictType"));
      if (typeof x.name !== "string") errs.push(formError([...at, "name"], "BASE_TYPE_REQUIRED", "This field is required"));
      else if ([...x.name].length < 1 || [...x.name].length > 100) errs.push(formError([...at, "name"], "BASE_TYPE_BAD_LENGTH", "Must be between 1 and 100 in length."));
      if (x.value === undefined || x.value === null || (typeof x.value !== "string" && typeof x.value !== "number")) errs.push(formError([...at, "value"], "BASE_TYPE_REQUIRED", "This field is required"));
      else if (typeof x.value === "string" && [...x.value].length > 100) errs.push(formError([...at, "value"], "BASE_TYPE_MAX_LENGTH", "Must be 100 or fewer in length."));
    });
    if (errs.length) return { res: invalidForm(mergeErrors(errs)) };
    rec.choices = choices.map((x: any) => ({ name: x.name, value: x.value }));
  } else if (type === 9) {
    const errs: any[] = [];
    if (typeof data.custom_id !== "string" || !data.custom_id) errs.push(formError(["data", "custom_id"], "BASE_TYPE_REQUIRED", "This field is required"));
    else if ([...data.custom_id].length > 100) errs.push(formError(["data", "custom_id"], "BASE_TYPE_BAD_LENGTH", "Must be between 1 and 100 in length."));
    if (typeof data.title !== "string" || !data.title) errs.push(formError(["data", "title"], "BASE_TYPE_REQUIRED", "This field is required"));
    else if ([...data.title].length > 45) errs.push(formError(["data", "title"], "BASE_TYPE_MAX_LENGTH", "Must be 45 or fewer in length."));
    if (!Array.isArray(data.components) || data.components.length < 1 || data.components.length > 5) errs.push(formError(["data", "components"], "BASE_TYPE_BAD_LENGTH", "Must be between 1 and 5 in length."));
    else {
      const inner: any[] = [];
      checkComponents(data.components, 0, inner, "modal");
      for (const e of inner) errs.push({ data: e });
    }
    if (errs.length) return { res: invalidForm(mergeErrors(errs)) };
    rec.modal = { custom_id: data.custom_id, title: data.title, components: data.components };
  }
  rec.responded = { type, at: lk.now(), via };
  return { message };
}

/** The callback answer with `?with_response=true` (InteractionCallbackResponse). */
function callbackResponse(lk: DLk, rec: DInteraction, type: number, message?: DMessage) {
  const eph = !!message && (message.flags & EPHEMERAL) !== 0;
  return {
    interaction: {
      id: rec.id,
      type: rec.type,
      ...(message && (type === 4 || type === 5) ? { response_message_id: message.id, response_message_loading: type === 5, response_message_ephemeral: eph } : {}),
      ...(rec.channel_id ? { channel_id: rec.channel_id } : {}),
      ...(rec.guild_id ? { guild_id: rec.guild_id } : {}),
    },
    ...(message && (type === 4 || type === 7) ? { resource: { type, message: messageObj(lk, message) } } : {}),
  };
}

/* ------------------------------------------------------------------ */
/* The REST side: callback, original response, followups              */
/* ------------------------------------------------------------------ */

/** The interaction a token belongs to, if it is still usable. */
function byToken(lk: DLk, token: string, id?: string): { rec: DInteraction } | { res: Response; dead?: DInteraction } {
  const named = interactionOfToken(lk.sandbox.secretKey, token);
  if (!named || (id !== undefined && named !== id)) return { res: E.unknownInteraction() };
  const rec = findInteraction(lk, named);
  if (!rec || rec.token_hash !== hashToken(token)) return { res: E.unknownInteraction() };
  return { rec };
}

export function mountInteractions(app: FakeApp) {
  app.post(`${V}/interactions/:id/:token/callback`, async (c) => {
    const lk = lkOf<DiscordState>(c) as DLk;
    const found = byToken(lk, c.req.param("token"), c.req.param("id"));
    if ("res" in found) return found.res;
    const rec = found.rec;
    if (rec.responded) return E.acknowledged();
    // The initial response must come within 3 seconds; after that the token is invalidated (and Discord says 10062).
    if (rec.failed || Date.now() - rec.sent_at > DEADLINE_MS) {
      rec.failed = true;
      lk.note({ sentence: `Couldn't answer ${rec.label} from ${personName(lk, rec.user)}: more than 3 seconds had passed, so Discord had already shown “This interaction failed” (Unknown interaction, 10062)`, title: "Answer interaction", attention: true });
      return E.unknownInteraction();
    }
    const read = await readMessageBody(c as unknown as Context);
    if ("bad" in read) return read.bad === "json" ? dErr(400, 50109, "The request body contains invalid JSON.") : invalidForm({});
    const r = applyResponse(lk, rec, read.body, read.files, "callback");
    if ("res" in r) return r.res;
    const type = Number(read.body.type);
    lk.note({ sentence: answerSentence(lk, rec, type, r.message), title: "Answer interaction" });
    return c.req.query("with_response") === "true" || c.req.query("with_response") === "True" || c.req.query("with_response") === "1" ? json(callbackResponse(lk, rec, type, r.message)) : new Response(null, { status: 204 });
  });
}

/** For webhooks.ts: `/webhooks/<application id>/<interaction token>/...`. */
export async function followup(c: Context, token: string, rest: string): Promise<Response> {
  const lk = lkOf<DiscordState>(c as any) as DLk;
  const found = byToken(lk, token);
  // Discord answers a webhook call with a token it doesn't know (or one that ran out) as an invalid webhook token.
  if ("res" in found) return E.invalidWebhookToken();
  const rec = found.rec;
  if (rec.failed || lk.now() - rec.created > TOKEN_TTL_MS || rec.type === 1 || rec.type === 4) return E.invalidWebhookToken();
  if (!rec.responded) return E.unknownWebhook();
  const ch = rec.channel_id ? findChannel(lk, rec.channel_id) : undefined;
  const method = c.req.method;
  const ownMessage = (id: string): DMessage | undefined => {
    const mid = id === "@original" ? rec.original_message_id : rec.followups.includes(id) || id === rec.original_message_id ? id : undefined;
    return mid && ch ? lk.state.messages.find((m) => m.id === mid && m.channel_id === ch.id) : undefined;
  };
  if (rest === "" && method === "POST") {
    if (!ch) return E.unknownChannel();
    const read = await readMessageBody(c);
    if ("bad" in read) return read.bad === "json" ? dErr(400, 50109, "The request body contains invalid JSON.") : invalidForm({});
    const errs: any[] = [];
    const m = checkMessage(read.body, read.files, errs, { allowEphemeral: true });
    if (errs.length) return invalidForm(mergeErrors(errs));
    if (isEmpty(m, read.files)) return E.emptyMessage();
    // Right after a deferred answer (5), a followup edits the "thinking" message instead (backwards compatibility).
    const original = rec.original_message_id ? ownMessage("@original") : undefined;
    if (rec.responded.type === 5 && original && original.flags & LOADING) {
      editMessage(lk, original, { ...read.body, content: read.body.content ?? "", embeds: read.body.embeds ?? [], components: read.body.components ?? [] }, m, read.files);
      original.flags &= ~LOADING;
      lk.note({ sentence: `Answered ${rec.label} from ${personName(lk, rec.user)}: ${describeContent(original)} (the followup replaced the “thinking” message)`, title: "Followup" });
      return json(messageObj(lk, original));
    }
    const eph = ((m.flags ?? 0) & EPHEMERAL) !== 0;
    const msg = postMessage(lk, ch, BOT, m, read.files, { type: 0, interaction: { id: rec.id, type: rec.type, user: rec.user, ...(rec.original_message_id ? { original: rec.original_message_id } : {}) }, ...(eph ? { ephemeralFor: rec.user } : {}) });
    rec.followups.push(msg.id);
    lk.note({ sentence: `Sent a followup to ${rec.label} from ${personName(lk, rec.user)}: ${describeContent(msg)}${eph ? " (only they see it)" : ""}`, title: "Followup" });
    return json(messageObj(lk, msg));
  }
  const mm = /^\/messages\/(@original|\d+)$/.exec(rest);
  if (!mm) return E.notFound();
  const msg = ownMessage(mm[1]!);
  if (!msg) return E.unknownMessage();
  if (method === "GET") return json(messageObj(lk, msg));
  if (method === "DELETE") {
    deleteMessage(lk, msg);
    lk.note({ sentence: `Deleted ${mm[1] === "@original" ? "the original response" : "a followup"} to ${rec.label} from ${personName(lk, rec.user)}`, title: "Delete response" });
    return new Response(null, { status: 204 });
  }
  if (method === "PATCH") {
    const read = await readMessageBody(c);
    if ("bad" in read) return read.bad === "json" ? dErr(400, 50109, "The request body contains invalid JSON.") : invalidForm({});
    const errs: any[] = [];
    const m = checkMessage(read.body, read.files, errs, { existing: msg.attachments.map((a) => a.id) });
    if (errs.length) return invalidForm(mergeErrors(errs));
    if (emptyAfterEdit(msg, read.body, m, read.files)) return E.emptyMessage();
    editMessage(lk, msg, read.body, m, read.files);
    const wasLoading = (msg.flags & LOADING) !== 0;
    msg.flags &= ~LOADING;
    lk.note({ sentence: `Edited ${mm[1] === "@original" ? "the original response" : "a followup"} to ${rec.label} from ${personName(lk, rec.user)}${wasLoading ? " (it was “thinking”)" : ""}: ${describeContent(msg)}`, title: "Edit response" });
    return json(messageObj(lk, msg));
  }
  return dErr(405, 0, "405: Method Not Allowed");
}

/** How the app answered, as a phrase: "with a message “…”", "by opening the modal “Job notes”". */
export function callbackPhrase(lk: DLk, rec: DInteraction, type: number, msg?: DMessage): string {
  switch (type) {
    case 1:
      return "with PONG";
    case 4:
      return `with ${msg ? describeContent(msg) : "a message"}${msg && msg.flags & EPHEMERAL ? " that only they see" : ` in ${channelName(lk, rec.channel_id)}`}`;
    case 5:
      return "by deferring (Discord shows \u201cMaple Ridge Dispatch is thinking\u2026\u201d until your app edits the response)";
    case 6:
      return "by acknowledging it (the message stays as it is for now)";
    case 7:
      return `by updating the message to ${msg ? describeContent(msg) : "its new version"}`;
    case 8:
      return `with ${rec.choices?.length ?? 0} autocomplete ${rec.choices?.length === 1 ? "choice" : "choices"}`;
    case 9:
      return `by opening the modal ${quote(rec.modal?.title ?? "", 40)}`;
    default:
      return "";
  }
}

/** "Answered /job from Marcus Lee with a message “…” in #jobs". */
export const answerSentence = (lk: DLk, rec: DInteraction, type: number, msg?: DMessage) => (type === 1 ? "Answered Discord's PING with PONG" : `Answered ${rec.label} from ${personName(lk, rec.user)} ${callbackPhrase(lk, rec, type, msg)}`);
