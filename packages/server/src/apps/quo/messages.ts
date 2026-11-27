/**
 * Quo's Messages API, the life of a text (queued, sent, delivered or undelivered), and the customer's replies coming
 * back as message.received webhooks.
 *
 * A text's later steps are timed: a timer moves each one along, and every request also catches up anything already
 * due, so a text never stays stuck if a timer was lost. Quo tells your app a text's outcome with ONE event,
 * message.delivered, when it is delivered (or turns out undelivered); it does not announce "sent".
 */
import { json, lkOf, readBody, type FakeApp, type Lk, type Note } from "../../define-app.js";
import { randomHex } from "../../ids.js";
import { contentTypeOf, fileNameOf, placeholderFor } from "../twilio/media.js";
import {
  addAppText,
  displayNumber,
  ensurePhone,
  later,
  shortName,
  syncStatus,
  takeOutcome,
  textDelay,
  toE164,
  worstOutcome,
  type ConvMessage,
  type PhoneRec,
  type Step,
  type TextStatus,
} from "../twilio/phones.js";
import { BUSINESS_E164, boot, conversationId, numberId, orgId, userId, type QHook, type QMedia, type QMsg, type QuoState, type QWebhook } from "./state.js";
import { badRequest, clip, E164, fieldError, iso, listParam, pageOf, quoError, stableId, type FieldError } from "./util.js";

/** The current API version (Quo-Api-Version), and the one its webhooks are pinned to. */
export const QUO_VERSION = "2026-03-30";

const WHERE_TO_CHANGE = { linkLabel: "Change on the customer's phone", to: "/services/quo" };
const MAX_TEXT = 1600;

/* ---------------------------------------------------------------------------------------------------------------- */
/* how a message looks                                                                                              */
/* ---------------------------------------------------------------------------------------------------------------- */

const media = (m: QMedia) => ({ url: m.url, type: m.type });

/** The message as the API shows it (create, fetch and list). */
export function formatMessage(m: QMsg) {
  return {
    id: m.id,
    to: m.to,
    from: m.from,
    text: m.text,
    phoneNumberId: m.phoneNumberId,
    conversationId: m.conversationId,
    direction: m.direction,
    userId: m.userId,
    status: m.status,
    createdAt: iso(m.createdAt),
    updatedAt: iso(m.updatedAt),
    ...(m.media.length ? { media: m.media.map(media) } : {}),
  };
}

/** The webhook payload: Quo's event envelope around the message. `to` is one number for a one-person text. */
function eventBody(lk: Lk<QuoState>, type: string, m: QMsg) {
  return {
    id: `EV${randomHex(32)}`,
    object: "event",
    apiVersion: "v3",
    createdAt: iso(lk.now()),
    type,
    data: {
      object: {
        id: m.id,
        object: "message",
        from: m.from,
        to: m.to.length === 1 ? m.to[0] : m.to,
        direction: m.direction,
        text: m.text,
        media: m.media.map(media),
        status: m.status,
        createdAt: iso(m.createdAt),
        userId: m.userId ?? userId(lk),
        phoneNumberId: m.phoneNumberId,
        conversationId: m.conversationId,
      },
    },
  };
}

/** The webhooks your app registered with POST /v1/webhooks/messages that want this event. */
export function registeredFor(lk: Lk<QuoState>, type: string, phoneNumberId: string): QWebhook[] {
  return lk.state.webhooks.filter((w) => w.kind === "messages" && w.status === "enabled" && w.events.includes(type) && (w.resourceIds.includes("*") || w.resourceIds.includes(phoneNumberId)));
}

/** The webhooks your app made with the current API's POST /webhooks that want this event. */
export function hooksFor(lk: Lk<QuoState>, type: string, phoneNumberId: string): QHook[] {
  return lk.state.hooks.filter((w) => w.status === "enabled" && w.events.includes(type) && (!w.resourceIds.length || w.resourceIds.includes("*") || w.resourceIds.includes(phoneNumberId)));
}

/**
 * The current API's event (2026-03-30): { id, apiVersion, createdAt, type, data: { resource, context, links } }.
 * message.undelivered carries the text's media AND an errorCode; only message.failed (never sent here) has no media.
 */
export function currentEventBody(lk: Lk<QuoState>, type: string, m: QMsg) {
  const failed = m.status === "undelivered";
  return {
    id: `EV${randomHex(32)}`,
    apiVersion: QUO_VERSION,
    createdAt: iso(lk.now()),
    type,
    data: {
      resource: {
        id: m.id,
        direction: m.direction,
        text: m.text,
        media: m.media.map(media),
        status: m.status,
        ...(failed ? { errorCode: "30003" } : {}),
        createdAt: iso(m.createdAt),
      },
      context: {
        orgId: orgId(lk),
        phoneNumberId: m.phoneNumberId,
        conversationId: m.conversationId,
        userId: m.userId ?? userId(lk),
        contacts: { ids: [], lookupStatus: "none" },
        senderIdentifier: m.from,
        recipientIdentifiers: m.to,
      },
      links: { quo: null },
    },
  };
}

/** Is anyone listening for this event: the sandbox's address, or a webhook your app registered (either API)? */
export const hasListener = (lk: Lk<QuoState>, type: string) => !!lk.webhookTarget() || registeredFor(lk, type, numberId(lk)).length > 0 || hooksFor(lk, type, numberId(lk)).length > 0;

/**
 * Send the event to every legacy webhook that asked for it (v1 shape, openphone-signature) and to every current-API
 * webhook that asked for it (2026-03-30 shape, Standard Webhooks signature), each with its own key. The sandbox's own
 * "Webhooks go to" address gets the legacy one, or the current one when the `currentWebhooks` setting is on (signed with
 * the sandbox's signing secret either way). The current API names an undelivered text message.undelivered; v1 tells it
 * with message.delivered. One current event has one id, whoever it goes to.
 */
function fire(lk: Lk<QuoState>, type: "message.received" | "message.delivered", m: QMsg, sentence: string) {
  const current = lk.settings.currentWebhooks === true;
  const targets = registeredFor(lk, type, m.phoneNumberId).map((w) => ({ url: w.url, secret: w.key }));
  const refs = lk.emit({ type, payload: eventBody(lk, type, m), sentence, targets, onlyTargets: current });
  const now = type === "message.delivered" && m.status === "undelivered" ? "message.undelivered" : type;
  const hooks = hooksFor(lk, now, m.phoneNumberId).map((w) => ({ url: w.url, secret: w.key }));
  if (!hooks.length && !current) return refs;
  const payload = currentEventBody(lk, now, m);
  // Apart from the hooks, so a hook at the same address as the sandbox's still gets its own delivery, with its own key.
  if (current) refs.push(...lk.emit({ type: now, payload, sentence }));
  if (hooks.length) refs.push(...lk.emit({ type: now, payload, sentence, targets: hooks, onlyTargets: true }));
  return refs;
}

/* ---------------------------------------------------------------------------------------------------------------- */
/* the life of a text                                                                                               */
/* ---------------------------------------------------------------------------------------------------------------- */

function planFor(outcome: "delivered" | "fails" | "never", at: number): Step[] {
  if (outcome === "delivered") return [{ status: "sent", due: at + textDelay(400) }, { status: "delivered", due: at + textDelay(1000) }];
  if (outcome === "fails") return [{ status: "sent", due: at + textDelay(400) }, { status: "undelivered", due: at + textDelay(900) }];
  return []; // "never": it is queued and stays queued
}

function schedule(lk: Lk<QuoState>, m: QMsg) {
  for (const s of m.steps) {
    const status = s.status;
    later(lk, Math.max(0, s.due - m.createdAt), (l) => advance(l, m.id, status));
  }
}

function advance(lk: Lk<QuoState>, id: string, status: string) {
  const m = lk.state.messages.find((x) => x.id === id);
  if (!m || m.steps[0]?.status !== status) return;
  applyStep(lk, m, m.steps.shift()!);
}

/** Everything that is already due happens now (called at the start of each request and each panel read). */
export function settle(lk: Lk<QuoState>) {
  const now = lk.now();
  for (const m of lk.state.messages) while (m.steps[0] && m.steps[0].due <= now) applyStep(lk, m, m.steps.shift()!);
}

/** First-use setup and anything due. Every handler and every panel call starts here. */
export function prep(lk: Lk<QuoState>) {
  boot(lk);
  settle(lk);
}

const convStatusOf = (s: QMsg["status"]): TextStatus => (s === "delivered" ? "delivered" : s === "undelivered" ? "failed" : s === "sent" ? "sent" : "queued");

function applyStep(lk: Lk<QuoState>, m: QMsg, step: Step) {
  m.updatedAt = lk.now();
  if (step.status === "sent" || step.status === "delivered" || step.status === "undelivered") m.status = step.status;
  syncStatus(lk.state, m.id, convStatusOf(m.status));
  if (m.status === "delivered" || m.status === "undelivered") {
    const who = m.to.map(displayNumber).join(", ");
    fire(lk, "message.delivered", m, m.status === "delivered" ? `Told your app the text to ${who} was delivered` : `Told your app the text to ${who} could not be delivered`);
  }
}

/* ---------------------------------------------------------------------------------------------------------------- */
/* the customer replies                                                                                             */
/* ---------------------------------------------------------------------------------------------------------------- */

export function receiveReply(lk: Lk<QuoState>, phone: PhoneRec, reply: ConvMessage): string[] {
  const id = `AC${randomHex(32)}`;
  const attachments: QMedia[] = reply.attachment
    ? [{ url: `${lk.appUrl}/media/${lk.sandbox.id}/${id}/${encodeURIComponent(reply.attachment.name)}`, type: contentTypeOf(reply.attachment.name), name: reply.attachment.name }]
    : [];
  const m: QMsg = {
    id,
    to: [BUSINESS_E164],
    from: phone.number,
    text: reply.text ?? "",
    phoneNumberId: numberId(lk),
    conversationId: conversationId(lk, [phone.number]),
    direction: "incoming",
    userId: null,
    status: "received",
    createdAt: reply.at,
    updatedAt: reply.at,
    media: attachments,
    steps: [],
    plan: "delivered",
  };
  lk.state.messages.push(m);
  reply.ref = id;
  const said = reply.text ? `texted: \u201c${clip(reply.text, 60)}\u201d` : "sent a photo";
  return fire(lk, "message.received", m, `Told your app that ${phone.name} ${said}`).map((r) => r.id);
}

/** A seeded conversation message, as the account's log would show it (delivered long ago, answered long ago). */
export function recordSeeded(lk: Lk<QuoState>, phone: PhoneRec, conv: ConvMessage) {
  const outgoing = conv.from === "app";
  const id = `AC${stableId(lk, "", `seed:${conv.id}`, 32)}`;
  const attachments: QMedia[] = conv.attachment ? [{ url: `${lk.appUrl}/media/${lk.sandbox.id}/${id}/${encodeURIComponent(conv.attachment.name)}`, type: contentTypeOf(conv.attachment.name), name: conv.attachment.name }] : [];
  lk.state.messages.push({
    id,
    to: outgoing ? [phone.number] : [BUSINESS_E164],
    from: outgoing ? BUSINESS_E164 : phone.number,
    text: conv.text ?? "",
    phoneNumberId: numberId(lk),
    conversationId: conversationId(lk, [phone.number]),
    direction: outgoing ? "outgoing" : "incoming",
    userId: outgoing ? userId(lk) : null,
    status: outgoing ? "delivered" : "received",
    createdAt: conv.at,
    updatedAt: conv.at + 2000,
    media: attachments,
    steps: [],
    plan: "delivered",
  });
  conv.ref = id;
}

/* ---------------------------------------------------------------------------------------------------------------- */
/* routes                                                                                                           */
/* ---------------------------------------------------------------------------------------------------------------- */

/** A text Quo turned down, said once: each API version turns it into its own error body (`current` is the 2026-03-30 wording). */
export interface Refusal {
  status: number;
  message: string;
  current: string;
  code?: string;
  title?: string;
  sentence: string;
  why?: { text: string };
}

/** Everything after the body checks, for both API versions: Quo's refusals, then the text itself (queued, on its way). */
export function sendText(lk: Lk<QuoState>, input: { from: string; to: string[]; text: string; userId?: unknown }): { refusal: Refusal } | { m: QMsg } {
  const st = lk.state;
  // The number it comes from has to be this account's business number.
  const from = input.from;
  if (from !== numberId(lk) && from !== BUSINESS_E164) {
    return { refusal: { status: 404, message: `Phone number ${from} was not found.`, current: `Phone number ${from} was not found.`, sentence: `Quo refused a text from ${from}: that isn't a number on this account` } };
  }
  const list = [...new Set(input.to)];
  const shown = list.map(displayNumber).join(", ");
  const bad = list.find((x) => toE164(x) !== x || x === BUSINESS_E164);
  if (bad) return { refusal: { status: 400, message: `The phone number ${bad} is not a valid recipient.`, current: "At least one recipient in `to` is invalid", code: "0202400", title: "Invalid `to` Phone Number", sentence: `Quo refused a text to ${bad}: that is not a number it can text` } };
  const abroad = list.find((x) => !x.startsWith("+1"));
  if (abroad) return { refusal: { status: 403, message: `Messaging ${abroad} is not allowed: this workspace can only text numbers in the US and Canada.`, current: "International messaging is not enabled for the sender phone number", code: "0203403", title: "International Messaging Not Allowed", sentence: `Quo refused a text to ${abroad}: it is outside the US and Canada` } };

  const phones = list.map((n) => ensurePhone(st, n));
  const blocked = phones.find((p) => p.optedOut);
  if (blocked) {
    return {
      refusal: {
        status: 400,
        message: `${displayNumber(blocked.number)} has opted out of receiving messages.`,
        current: "User has opted out of receiving messages",
        code: "0201400",
        title: "User Opted Out",
        sentence: `Quo refused a text to ${displayNumber(blocked.number)}: that person replied STOP`,
        why: { text: `${displayNumber(blocked.number)} replied STOP, so Quo won't text that number until they reply START.` },
      },
    };
  }

  const outcomes = phones.map(takeOutcome);
  const outcome = worstOutcome(outcomes);
  const now = lk.now();
  const text = input.text;
  const m: QMsg = {
    id: `AC${randomHex(32)}`,
    to: list,
    from: BUSINESS_E164,
    text,
    phoneNumberId: numberId(lk),
    conversationId: conversationId(lk, list),
    direction: "outgoing",
    userId: typeof input.userId === "string" && /^US/.test(input.userId) ? input.userId : userId(lk),
    status: "queued",
    createdAt: now,
    updatedAt: now,
    media: [],
    steps: planFor(outcome, now),
    plan: outcome,
  };
  st.messages.push(m);
  for (const p of phones) addAppText(st, p, { text, at: now, status: "queued", ref: m.id });
  schedule(lk, m);

  const note: Note = { sentence: `Texted ${shown}: \u201c${clip(text)}\u201d`, title: list.length === 1 ? `Text ${shown}` : `Text ${displayNumber(list[0]!)} and ${list.length - 1} more`, tag: "texts" };
  if (outcome !== "delivered") {
    const culprit = phones[outcomes.indexOf(outcome)]!;
    note.why = { text: `${shortName(culprit)}'s phone was set so the next text ${outcome === "fails" ? "fails" : "never arrives"}.`, ...WHERE_TO_CHANGE };
    note.attention = true;
  }
  lk.note(note);
  return { m };
}

/** A refused text: the error, and a sentence that says why in plain words. */
export function refuse(lk: Lk<QuoState>, res: Response, sentence: string, why?: { text: string }): Response {
  lk.note({ sentence, title: "Text refused", ...(why ? { why: { ...why, ...WHERE_TO_CHANGE }, attention: true } : {}) });
  return res;
}

export function mountMessages(app: FakeApp) {
  /* ---- send a text ---- */
  app.post("/v1/messages", async (c) => {
    const lk = lkOf<QuoState>(c);
    prep(lk);
    const b = await readBody(c);

    const errors: FieldError[] = [];
    const content = b.content;
    if (content === undefined) errors.push(fieldError("/content", "Expected required property"));
    else if (typeof content !== "string") errors.push(fieldError("/content", "Expected string", "string", content));
    else if (!/\S/.test(content)) errors.push(fieldError("/content", "Expected string to match '.*\\S.*'", "string", content));
    else if ([...content].length > MAX_TEXT) errors.push(fieldError("/content", `Expected string length less or equal to ${MAX_TEXT}`, "string", `${content.slice(0, 20)}\u2026`));
    const fromRaw = b.from ?? b.phoneNumberId;
    if (fromRaw === undefined) errors.push(fieldError("/from", "Expected required property"));
    else if (typeof fromRaw !== "string" || !(E164.test(fromRaw) || /^PN/.test(fromRaw))) errors.push(fieldError("/from", "Expected a phone number id (PN...) or a phone number in E.164 format", "string", fromRaw));
    const toRaw = b.to;
    if (toRaw === undefined) errors.push(fieldError("/to", "Expected required property", "array"));
    else if (!Array.isArray(toRaw)) errors.push(fieldError("/to", "Expected array", "array", toRaw));
    else if (toRaw.length < 1) errors.push(fieldError("/to", "Expected array length greater or equal to 1", "array"));
    else if (toRaw.length > 10) errors.push(fieldError("/to", "Expected array length less or equal to 10", "array"));
    else
      toRaw.forEach((x, i) => {
        if (typeof x !== "string" || !E164.test(x)) errors.push(fieldError(`/to/${i}`, "Expected string to match '^\\+[1-9]\\d{1,14}$'", "string", x));
      });
    if (errors.length) return refuse(lk, badRequest("Invalid body", errors), `Quo refused a text because ${errors[0]!.path.slice(1)} was missing or wrong`);

    const sent = sendText(lk, { from: fromRaw as string, to: toRaw as string[], text: content as string, userId: b.userId });
    if ("refusal" in sent) {
      const r = sent.refusal;
      return refuse(lk, quoError(r.status, r.message, { code: r.code, title: r.title }), r.sentence, r.why);
    }
    return json({ data: formatMessage(sent.m) }, 202);
  });

  /* ---- list the texts with someone ---- */
  app.get("/v1/messages", (c) => {
    const lk = lkOf<QuoState>(c);
    prep(lk);
    const q = new URL(c.req.url).searchParams;
    const errors: FieldError[] = [];
    const pn = q.get("phoneNumberId");
    if (!pn) errors.push(fieldError("/phoneNumberId", "Expected required property"));
    else if (!/^PN/.test(pn)) errors.push(fieldError("/phoneNumberId", "Expected string to match '^PN(.*)$'", "string", pn));
    const participants = listParam(q, "participants");
    if (!participants.length) errors.push(fieldError("/participants", "Expected required property", "array"));
    else if (participants.length > 10) errors.push(fieldError("/participants", "Expected array length less or equal to 10", "array"));
    participants.forEach((p, i) => {
      if (!E164.test(p)) errors.push(fieldError(`/participants/${i}`, "Expected string to match '^\\+[1-9]\\d{1,14}$'", "string", p));
    });
    // `since` is deprecated at Quo and "currently behaves as createdBefore" (v1's OpenAPI), so it does here too.
    const dates: Array<[string, number | null]> = ["createdAfter", "createdBefore", "since"].map((k) => [k, q.get(k) ? Date.parse(q.get(k)!) : null]);
    for (const [k, t] of dates) if (t !== null && Number.isNaN(t)) errors.push(fieldError(`/${k}`, "Expected string to be a date-time", "string", q.get(k)));
    if (errors.length) {
      lk.note({ sentence: "Quo refused to list texts because the question was incomplete", title: "List texts", attention: false });
      return badRequest("Invalid query", errors);
    }
    if (pn !== numberId(lk)) {
      lk.note({ sentence: `Quo couldn't list texts for ${pn}: that isn't a number on this account`, title: "List texts" });
      return quoError(404, `Phone number ${pn} was not found.`);
    }
    const [after, before, since] = dates.map(([, t]) => t) as [number | null, number | null, number | null];
    const wantUser = q.get("userId");
    const rows = lk.state.messages
      .map((m, i) => ({ m, i }))
      .filter(({ m }) => m.phoneNumberId === pn && participants.every((p) => m.from === p || m.to.includes(p)))
      .filter(({ m }) => (after === null || m.createdAt >= after) && (before === null || m.createdAt <= before) && (since === null || m.createdAt <= since) && (!wantUser || m.userId === wantUser))
      .sort((a, b) => b.m.createdAt - a.m.createdAt || b.i - a.i)
      .map(({ m }) => m);
    const page = pageOf(rows, q, formatMessage);
    if (!page.ok) return page.res;
    lk.note({ sentence: `Looked through the texts with ${participants.map(displayNumber).join(", ")} (${rows.length} found)`, title: "List texts", tag: "texts" });
    return json(page.body);
  });

  /* ---- one text ---- */
  app.get("/v1/messages/:id", (c) => {
    const lk = lkOf<QuoState>(c);
    prep(lk);
    const id = c.req.param("id") ?? "";
    if (!/^AC/.test(id)) {
      lk.note({ sentence: "Quo refused to look up a text: that isn't a message id", title: "Check text" });
      return badRequest("Invalid params", [fieldError("/id", "Expected string to match '^AC(.*)$'", "string", id)]);
    }
    const m = lk.state.messages.find((x) => x.id === id);
    if (!m) {
      lk.note({ sentence: `Looked up a text that doesn't exist (${id.slice(0, 12)}\u2026)`, title: "Check text", attention: true });
      return quoError(404, `Message ${id} was not found.`);
    }
    const who = m.direction === "incoming" ? `the text from ${displayNumber(m.from)}` : `the text to ${m.to.map(displayNumber).join(", ")}`;
    lk.note({ sentence: `Checked on ${who}: ${m.status}`, title: m.direction === "incoming" ? "Check reply" : `Check text ${displayNumber(m.to[0]!)}`, tag: "texts" });
    return json({ data: formatMessage(m) });
  });

  /* ---- a customer's photo (a public address, like Quo's media links: it has no key) ---- */
  app.get("/media/:sandbox/:id/:name", (c) => {
    const lk = lkOf<QuoState>(c);
    prep(lk);
    const m = lk.state.messages.find((x) => x.id === c.req.param("id"));
    const md = m?.media[0];
    if (!m || !md) {
      lk.note({ sentence: "Looked up a picture that doesn't exist", title: "Get picture", attention: true });
      return quoError(404, "Media was not found.");
    }
    lk.note({ sentence: `Downloaded ${md.name} from the text from ${displayNumber(m.from)}`, title: `Get ${md.name}`, tag: "texts" });
    const pic = placeholderFor(md.name || fileNameOf(md.url));
    return new Response(new Uint8Array(pic.body), { status: 200, headers: { "content-type": pic.type, "content-length": String(pic.body.length) } });
  });
}
