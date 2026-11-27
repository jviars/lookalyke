/**
 * Quo's current API (Quo-Api-Version 2026-03-30): the same account, number and texts as v1, at paths without /v1.
 * Built from Quo's published OpenAPI spec for 2026-03-30 and its webhook docs:
 *   - every request needs the Quo-Api-Version header (there is no default); without it, or with another version, the
 *     answer is 400 "Unsupported or missing Quo-Api-Version header. Supported versions: 2026-03-30", with no errors[];
 *   - errors are { title, message, docs, trace?, errors? }, with Quo's named refusals in `title` ("User Opted Out");
 *   - lists page with `limit` (1 to 50) and `after`, and answer { data, nextCursor };
 *   - webhooks are made with POST /webhooks, have numeric ids and a `whsec_` key, and are signed the Standard Webhooks
 *     way (webhook-id, webhook-timestamp, webhook-signature: v1,<base64 HMAC-SHA256 of "<id>.<timestamp>.<body>">).
 */
import { randomBytes, randomInt } from "node:crypto";
import type { Context } from "hono";
import { json, lkOf, readBody, type FakeApp, type FakeEnv, type Lk } from "../../define-app.js";
import { displayNumber } from "../twilio/phones.js";
import { prep, QUO_VERSION, refuse, sendText } from "./messages.js";
import { formatUser, NUMBER_NAME } from "./misc.js";
import { BUSINESS_DISPLAY, BUSINESS_E164, groupId, numberId, orgId, userId, type QHook, type QMsg, type QuoState } from "./state.js";
import { currentError, cursorPage, E164, fieldError, isHttpUrl, iso, versionMessage, type FieldError } from "./util.js";

type C = Context<FakeEnv>;

/**
 * Every event POST /webhooks takes: the spec's list, and contact.note.created / contact.note.updated, which Quo's
 * changelog (November 19, 2026) and its payload docs add though the spec's enum doesn't have them yet. Only the
 * message.* ones ever fire here: calls, contacts, tasks and the rest aren't simulated.
 */
const EVENTS = [
  "message.received", "message.delivered", "message.failed", "message.undelivered",
  "call.ringing", "call.answered", "call.completed", "call.missed", "call.forwarded", "call.menu.selected", "call.recording.completed", "call.transcript.completed", "call.summary.completed", "call.voicemail.completed", "call.ended",
  "contact.created", "contact.updated", "contact.deleted", "contact.note.created", "contact.note.updated",
  "integration.created", "integration.updated", "integration.deleted",
  "task.assigned", "task.created", "task.completed", "task.updated", "task.deleted", "task.unassigned", "task.reopened", "task.duedate.removed", "task.duedate.updated", "task.overdue", "task.linked", "task.unlinked",
  "a2p.registration.updated",
];
const MAX_TEXT = 1600;
const MAX_HOOKS = 50;
const SHORT_CODE = /^[0-9]{3,8}$/;

const invalid = (errors: FieldError[]) => currentError(400, `Validation failed for ${errors.length} field${errors.length === 1 ? "" : "s"}.`, { errors });
const notFound = (what: string) => currentError(404, `${what} was not found.`);

/** The header every request needs. Missing or another version is 400 in the one sentence api.quo.com uses, and Activity says why. */
function versionError(lk: Lk<QuoState>, c: C): Response | null {
  const v = c.req.header("quo-api-version");
  if (v === QUO_VERSION) return null;
  lk.note({ sentence: v ? `Quo refused a request for API version ${v}: this fake has ${QUO_VERSION}` : "Quo refused a request without the Quo-Api-Version header (send 2026-03-30)", title: "Missing API version", attention: true });
  return currentError(400, versionMessage(QUO_VERSION), { trace: true });
}

/** A route of the current API: the version check, then the handler with the sandbox's Quo ready. */
function route(app: FakeApp, method: "get" | "post" | "patch" | "delete", path: string, handler: (lk: Lk<QuoState>, c: C) => Response | Promise<Response>) {
  app[method](path, (c) => {
    const lk = lkOf<QuoState>(c);
    prep(lk);
    return versionError(lk, c) ?? handler(lk, c);
  });
}

/* ---------- how things look ---------- */

/** `include` adds the opt-in sections. Business hours aren't kept here, so they are what Quo shows for a number with none stored. */
function formatNumber(lk: Lk<QuoState>, restrictions: boolean, businessHours = false) {
  const open = { CA: "unrestricted", Intl: "restricted", US: "unrestricted" };
  return {
    id: numberId(lk),
    groupId: groupId(lk),
    name: NUMBER_NAME,
    phoneNumber: BUSINESS_E164,
    formattedNumber: BUSINESS_DISPLAY,
    forward: null,
    portRequestId: null,
    portingStatus: null,
    symbol: null,
    createdAt: iso(lk.state.createdAt),
    updatedAt: iso(lk.state.createdAt),
    ...(restrictions ? { restrictions: { calling: open, messaging: open } } : {}),
    ...(businessHours ? { businessHours: { enabled: false, timezone: "America/Los_Angeles", schedule: null } } : {}),
  };
}

const formatMessage = (m: QMsg) => ({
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
  media: m.media.map((x) => ({ url: x.url, type: x.type })),
});

const formatHook = (lk: Lk<QuoState>, w: QHook) => ({
  id: w.id,
  orgId: orgId(lk),
  label: w.label,
  status: w.status,
  url: w.url,
  createdAt: iso(w.createdAt),
  updatedAt: iso(w.updatedAt),
  apiVersion: QUO_VERSION,
  events: w.events,
  resourceIds: w.resourceIds,
});

/** Quo's canonical sample for a test delivery: fixed ids, not this account's (so your app can tell it isn't real). */
function sampleData(type: string) {
  if (!type.startsWith("message.")) return { resource: {}, context: { orgId: "OR123" }, links: { quo: null } };
  const outgoing = type !== "message.received";
  const failed = type === "message.failed" || type === "message.undelivered";
  return {
    resource: {
      id: "AC-message",
      direction: outgoing ? "outgoing" : "incoming",
      text: "hello",
      // Quo's samples: message.failed has an errorCode (30006) and no media; message.undelivered has both (30007).
      ...(type === "message.failed" ? {} : { media: [] }),
      ...(failed ? { errorCode: type === "message.failed" ? "30006" : "30007" } : {}),
      status: type.slice("message.".length),
      createdAt: "2026-04-13T12:00:00.000Z",
    },
    context: {
      orgId: "OR123",
      phoneNumberId: "PN123",
      conversationId: "CN123",
      userId: "US123",
      contacts: { ids: ["CT123"], lookupStatus: "matched" },
      senderIdentifier: outgoing ? "+15550002222" : "+15550001111",
      recipientIdentifiers: [outgoing ? "+15550001111" : "+15550002222"],
    },
    links: { quo: "https://my.quo.com/inbox/..." },
  };
}

/* ---------- checking what a request sends ---------- */

/** `include` as Quo takes it: include=a,b or include[]=a. */
const includes = (q: URLSearchParams) => [...q.getAll("include"), ...q.getAll("include[]")].flatMap((x) => x.split(",")).filter(Boolean);

function checkIncludes(q: URLSearchParams, allowed: string[], errors: FieldError[]) {
  const got = includes(q);
  got.forEach((x, i) => {
    if (!allowed.includes(x)) errors.push(fieldError(`/query/include/${i}`, `must be one of: ${allowed.join(", ")}`, "string", x));
  });
  return got;
}

/** A date filter like createdAt[gt]: null when absent, NaN pushes an error. */
function dateParam(q: URLSearchParams, name: string, errors: FieldError[]): number | null {
  const raw = q.get(name);
  if (raw === null || raw === "") return null;
  const t = Date.parse(raw);
  if (Number.isNaN(t)) errors.push(fieldError(`/query/${name}`, "must be a date-time", "string", raw));
  return t;
}

/**
 * `resourceIds` narrows a webhook to some phone numbers. Making one, it is a non-empty list of PN ids or ["*"] (left out
 * means every number). Changing one, null, [] and ["*"] all clear the filter (Quo: "Pass null, [], or ["*"] to clear
 * phone number filtering").
 */
const everyNumber = (ids: unknown): boolean => !Array.isArray(ids) || ids.length === 0 || (ids.length === 1 && ids[0] === "*");

function checkHookBody(lk: Lk<QuoState>, b: Record<string, any>, partial: boolean, errors: FieldError[]) {
  if (b.url !== undefined || !partial) {
    if (typeof b.url !== "string") errors.push(fieldError("/body/url", b.url === undefined ? "is required" : "must be a string", "string", b.url));
    else if (!isHttpUrl(b.url)) errors.push(fieldError("/body/url", "must be a uri", "string", b.url));
  }
  if (b.events !== undefined || !partial) {
    if (!Array.isArray(b.events) || !b.events.length) errors.push(fieldError("/body/events", b.events === undefined ? "is required" : "must be a non-empty array", "array", b.events));
    else b.events.forEach((e: unknown, i: number) => {
      if (typeof e !== "string" || !EVENTS.includes(e)) errors.push(fieldError(`/body/events/${i}`, "is not an event Quo sends", "string", e));
    });
  }
  if (b.resourceIds !== undefined && b.resourceIds !== null) {
    const ids = b.resourceIds;
    const star = Array.isArray(ids) && ids.length === 1 && ids[0] === "*";
    if (Array.isArray(ids) && !ids.length && !partial) errors.push(fieldError("/body/resourceIds", "must have at least 1 item: phone number ids (PN...) or [\"*\"]", "array", ids));
    else if (!Array.isArray(ids) || (!star && !ids.every((x: unknown) => typeof x === "string" && /^PN/.test(x)))) errors.push(fieldError("/body/resourceIds", "must be [\"*\"] or phone number ids (PN...)", "array", ids));
    else if (!star && ids.some((x: string) => x !== numberId(lk))) errors.push(fieldError("/body/resourceIds", "names a phone number that isn't in this workspace", "array", ids));
  }
  if (b.status !== undefined && b.status !== "enabled" && b.status !== "disabled") errors.push(fieldError("/body/status", "must be enabled or disabled", "string", b.status));
  if (b.label !== undefined && b.label !== null && typeof b.label !== "string") errors.push(fieldError("/body/label", "must be a string", "string", b.label));
}

/** The webhook named in the path: 400 for an id that isn't one, 404 for one that doesn't exist. */
function hookAt(lk: Lk<QuoState>, c: C, title: string): QHook | Response {
  const id = c.req.param("id") ?? "";
  if (!/^[0-9]+$/.test(id)) {
    lk.note({ sentence: `Quo refused a webhook request: ${id} isn't a webhook id (they are numbers)`, title, attention: true });
    return invalid([fieldError("/path/webhookId", "must match ^[0-9]+$", "string", id)]);
  }
  const w = lk.state.hooks.find((x) => x.id === id);
  if (!w) {
    lk.note({ sentence: "Asked about a webhook that doesn't exist", title, attention: true });
    return notFound(`Webhook ${id}`);
  }
  return w;
}

const hookSentence = (w: QHook) => `the webhook for ${w.events.length > 2 ? `${w.events.length} events` : w.events.join(" and ")}`;

/* ---------- routes ---------- */

export function mountCurrent(app: FakeApp) {
  /* ---- numbers and people ---- */
  route(app, "get", "/phone-numbers", (lk, c) => {
    const q = new URL(c.req.url).searchParams;
    const errors: FieldError[] = [];
    const wanted = q.get("phoneNumber");
    if (wanted && !E164.test(wanted)) errors.push(fieldError("/query/phoneNumber", "must be a phone number in E.164 format", "string", wanted));
    const inc = checkIncludes(q, ["restrictions"], errors);
    if (errors.length) return invalid(errors);
    const rows = !wanted || wanted === BUSINESS_E164 ? [lk] : [];
    const page = cursorPage(rows, q, (l) => formatNumber(l, inc.includes("restrictions")));
    if (!page.ok) return page.res;
    lk.note({ sentence: `Listed the business phone numbers (${rows.length})`, title: "List phone numbers" });
    return json(page.body);
  });

  route(app, "get", "/phone-numbers/:id", (lk, c) => {
    const id = c.req.param("id") ?? "";
    if (!/^PN/.test(id)) return invalid([fieldError("/path/phoneNumberId", "must match ^PN(.*)$", "string", id)]);
    if (id !== numberId(lk)) return notFound(`Phone number ${id}`);
    const errors: FieldError[] = [];
    // `businessHours` is only on this endpoint, not on the list. The people on a number are their own endpoint (.../users), not an include.
    const inc = checkIncludes(new URL(c.req.url).searchParams, ["restrictions", "businessHours"], errors);
    if (errors.length) return invalid(errors);
    lk.note({ sentence: `Looked at the business number ${BUSINESS_DISPLAY}`, title: "Check phone number" });
    return json({ data: formatNumber(lk, inc.includes("restrictions"), inc.includes("businessHours")) });
  });

  route(app, "get", "/phone-numbers/:id/users", (lk, c) => {
    const id = c.req.param("id") ?? "";
    if (!/^PN/.test(id)) return invalid([fieldError("/path/phoneNumberId", "must match ^PN(.*)$", "string", id)]);
    if (id !== numberId(lk)) {
      lk.note({ sentence: `Quo couldn't list the people on ${id}: that isn't a number in this workspace`, title: "List number's people", attention: true });
      return notFound(`Phone number ${id}`);
    }
    const u = formatUser(lk);
    const page = cursorPage([u], new URL(c.req.url).searchParams, (x) => ({ id: x.id, email: x.email, firstName: x.firstName, lastName: x.lastName, role: x.role, groupId: groupId(lk) }));
    if (!page.ok) return page.res;
    lk.note({ sentence: `Listed the people on ${BUSINESS_DISPLAY} (1)`, title: "List number's people" });
    return json(page.body);
  });

  route(app, "get", "/users", (lk, c) => {
    const page = cursorPage([formatUser(lk)], new URL(c.req.url).searchParams, (x) => x);
    if (!page.ok) return page.res;
    lk.note({ sentence: "Listed the workspace's people (1)", title: "List users" });
    return json(page.body);
  });

  route(app, "get", "/users/:id", (lk, c) => {
    const id = c.req.param("id") ?? "";
    if (!/^US/.test(id)) return invalid([fieldError("/path/userId", "must match ^US(.*)$", "string", id)]);
    if (id !== userId(lk)) return notFound(`User ${id}`);
    lk.note({ sentence: "Looked at the workspace's owner", title: "Check user" });
    return json({ data: formatUser(lk) });
  });

  /* ---- texts ---- */
  route(app, "post", "/messages", async (lk, c) => {
    const b = await readBody(c);
    const errors: FieldError[] = [];
    const content = b.content;
    if (content === undefined) errors.push(fieldError("/body/content", "is required"));
    else if (typeof content !== "string") errors.push(fieldError("/body/content", "must be a string", "string", content));
    else if (!/\S/.test(content)) errors.push(fieldError("/body/content", "must not be blank", "string", content));
    else if ([...content].length > MAX_TEXT) errors.push(fieldError("/body/content", `must be at most ${MAX_TEXT} characters`, "string", `${content.slice(0, 20)}…`));
    if (b.from === undefined) errors.push(fieldError("/body/from", "is required"));
    else if (typeof b.from !== "string" || !/^PN/.test(b.from)) errors.push(fieldError("/body/from", "must be a phone number id (PN...)", "string", b.from));
    const to = b.to;
    if (to === undefined) errors.push(fieldError("/body/to", "is required", "array"));
    else if (!Array.isArray(to) || to.length < 1 || to.length > 10) errors.push(fieldError("/body/to", "must be an array of 1 to 10 recipients", "array", to));
    else to.forEach((x: unknown, i: number) => {
      if (typeof x !== "string" || !(E164.test(x) || SHORT_CODE.test(x))) errors.push(fieldError(`/body/to/${i}`, "must be a phone number in E.164 format", "string", x));
    });
    const sender = b.senderUserId;
    if (sender !== undefined && sender !== null && (typeof sender !== "string" || !/^US/.test(sender))) errors.push(fieldError("/body/senderUserId", "must match ^US(.*)$", "string", sender));
    if (b.inboxStatus !== undefined && b.inboxStatus !== null && b.inboxStatus !== "done") errors.push(fieldError("/body/inboxStatus", "must be done or null", "string", b.inboxStatus));
    if (errors.length) return refuse(lk, invalid(errors), `Quo refused a text because ${errors[0]!.path.replace(/^\/body\//, "")} was missing or wrong`);
    if (typeof sender === "string" && sender !== userId(lk)) {
      return refuse(lk, currentError(403, "Sender not authorized to send messages from this phone number.", { title: "Not Phone Number User" }), `Quo refused a text sent as ${sender}: that person isn't on the number`, {
        text: `senderUserId must be someone on the number. This workspace has one: ${userId(lk)} (crew@example.com).`,
      });
    }
    const sent = sendText(lk, { from: b.from, to, text: content, userId: sender });
    if ("refusal" in sent) {
      const r = sent.refusal;
      return refuse(lk, currentError(r.status, r.current, { title: r.title }), r.sentence, r.why);
    }
    return json({ data: formatMessage(sent.m) }, 202);
  });

  route(app, "get", "/messages", (lk, c) => {
    const q = new URL(c.req.url).searchParams;
    const errors: FieldError[] = [];
    const pn = q.get("phoneNumberId");
    if (pn && !/^PN/.test(pn)) errors.push(fieldError("/query/phoneNumberId", "must match ^PN(.*)$", "string", pn));
    const status = q.get("status");
    if (status && !["queued", "sent", "delivered", "undelivered", "received", "failed"].includes(status)) errors.push(fieldError("/query/status", "is not a message status", "string", status));
    const direction = q.get("direction");
    if (direction && direction !== "incoming" && direction !== "outgoing") errors.push(fieldError("/query/direction", "must be incoming or outgoing", "string", direction));
    const gt = dateParam(q, "createdAt[gt]", errors);
    const lt = dateParam(q, "createdAt[lt]", errors);
    if (errors.length) return invalid(errors);
    if (pn && pn !== numberId(lk)) return notFound(`Phone number ${pn}`);
    const from = q.get("from");
    const toAll = q.get("to[all]");
    const toSet = toAll ? toAll.split(",").filter(Boolean) : q.get("to") ? [q.get("to")!] : null;
    const sameSet = (a: string[], b: string[]) => a.length === b.length && a.every((x) => b.includes(x));
    const user = q.get("userId");
    const rows = lk.state.messages
      .map((m, i) => ({ m, i }))
      .filter(({ m }) => (!pn || m.phoneNumberId === pn) && (!from || m.from === from) && (!toSet || sameSet(m.to, toSet)) && (!status || m.status === status) && (!direction || m.direction === direction) && (!user || m.userId === user))
      .filter(({ m }) => (gt === null || m.createdAt > gt) && (lt === null || m.createdAt < lt))
      .sort((a, b) => b.m.createdAt - a.m.createdAt || b.i - a.i)
      .map(({ m }) => m);
    const page = cursorPage(rows, q, formatMessage);
    if (!page.ok) return page.res;
    lk.note({ sentence: `Looked through the texts (${rows.length} found)`, title: "List texts", tag: "texts" });
    return json(page.body);
  });

  route(app, "get", "/messages/:id", (lk, c) => {
    const id = c.req.param("id") ?? "";
    if (!/^AC/.test(id)) return invalid([fieldError("/path/messageId", "must match ^AC(.*)$", "string", id)]);
    const m = lk.state.messages.find((x) => x.id === id);
    if (!m) {
      lk.note({ sentence: `Looked up a text that doesn't exist (${id.slice(0, 12)}…)`, title: "Check text", attention: true });
      return notFound(`Message ${id}`);
    }
    const who = m.direction === "incoming" ? `the text from ${displayNumber(m.from)}` : `the text to ${m.to.map(displayNumber).join(", ")}`;
    lk.note({ sentence: `Checked on ${who}: ${m.status}`, title: "Check text", tag: "texts" });
    return json({ data: formatMessage(m) });
  });

  /* ---- calls (not simulated: the list is empty) ---- */
  route(app, "get", "/calls", (lk, c) => {
    const q = new URL(c.req.url).searchParams;
    const errors: FieldError[] = [];
    const pn = q.get("phoneNumberId");
    if (pn && !/^PN/.test(pn)) errors.push(fieldError("/query/phoneNumberId", "must match ^PN(.*)$", "string", pn));
    checkIncludes(q, ["summary", "voicemail"], errors);
    dateParam(q, "createdAt[gte]", errors);
    dateParam(q, "createdAt[lte]", errors);
    if (errors.length) return invalid(errors);
    const page = cursorPage([], q, (x) => x);
    if (!page.ok) return page.res;
    lk.note({ sentence: "Looked through the calls (0 found: this fake doesn't make calls)", title: "List calls" });
    return json(page.body);
  });

  route(app, "get", "/calls/:id", (lk, c) => {
    const id = c.req.param("id") ?? "";
    if (!/^AC/.test(id)) return invalid([fieldError("/path/callId", "must match ^AC(.*)$", "string", id)]);
    lk.note({ sentence: "Looked up a call that doesn't exist (this fake doesn't make calls)", title: "Check call", attention: true });
    return notFound(`Call ${id}`);
  });

  /* ---- webhooks ---- */
  route(app, "post", "/webhooks", async (lk, c) => {
    const b = await readBody(c);
    const errors: FieldError[] = [];
    checkHookBody(lk, b, false, errors);
    if (errors.length) {
      lk.note({ sentence: `Quo refused to make a webhook: ${errors[0]!.path.replace(/^\/body\//, "")} was missing or wrong`, title: "Make webhook", attention: true });
      return invalid(errors);
    }
    if (lk.state.hooks.length >= MAX_HOOKS) {
      lk.note({ sentence: `Quo refused to make a webhook: the workspace already has ${MAX_HOOKS}`, title: "Make webhook", attention: true });
      return currentError(400, `A workspace can have at most ${MAX_HOOKS} webhooks.`);
    }
    const now = lk.now();
    const w: QHook = {
      id: String(randomInt(100_000_000, 999_999_999)),
      label: typeof b.label === "string" ? b.label : null,
      status: b.status === "disabled" ? "disabled" : "enabled",
      url: b.url,
      key: `whsec_${randomBytes(32).toString("base64")}`,
      events: [...new Set<string>(b.events)],
      resourceIds: everyNumber(b.resourceIds) ? ["*"] : b.resourceIds,
      createdAt: now,
      updatedAt: now,
    };
    lk.state.hooks.push(w);
    lk.note({ sentence: `Made ${hookSentence(w)}, to ${w.url}`, title: "Make webhook" });
    return json({ data: { ...formatHook(lk, w), key: w.key } }, 201);
  });

  route(app, "get", "/webhooks", (lk) => {
    lk.note({ sentence: `Listed the webhooks (${lk.state.hooks.length})`, title: "List webhooks" });
    return json({ data: lk.state.hooks.map((w) => formatHook(lk, w)) });
  });

  route(app, "get", "/webhooks/:id", (lk, c) => {
    const w = hookAt(lk, c, "Check webhook");
    if (w instanceof Response) return w;
    lk.note({ sentence: `Looked at ${hookSentence(w)}`, title: "Check webhook" });
    return json({ data: formatHook(lk, w) });
  });

  route(app, "patch", "/webhooks/:id", async (lk, c) => {
    const w = hookAt(lk, c, "Change webhook");
    if (w instanceof Response) return w;
    const b = await readBody(c);
    const errors: FieldError[] = [];
    checkHookBody(lk, b, true, errors);
    if (errors.length) {
      lk.note({ sentence: `Quo refused to change a webhook: ${errors[0]!.path.replace(/^\/body\//, "")} was wrong`, title: "Change webhook", attention: true });
      return invalid(errors);
    }
    if (b.url !== undefined) w.url = b.url;
    if (b.events !== undefined) w.events = [...new Set<string>(b.events)];
    if (b.resourceIds !== undefined) w.resourceIds = everyNumber(b.resourceIds) ? ["*"] : b.resourceIds;
    if (b.status !== undefined) w.status = b.status;
    if (b.label !== undefined) w.label = b.label;
    w.updatedAt = lk.now();
    lk.note({ sentence: `Changed ${hookSentence(w)} (${w.status}, to ${w.url})`, title: "Change webhook" });
    return json({ data: formatHook(lk, w) });
  });

  route(app, "delete", "/webhooks/:id", (lk, c) => {
    const w = hookAt(lk, c, "Delete webhook");
    if (w instanceof Response) return w;
    lk.state.hooks = lk.state.hooks.filter((x) => x !== w);
    lk.note({ sentence: `Deleted ${hookSentence(w)}`, title: "Delete webhook" });
    return new Response(null, { status: 204 });
  });

  route(app, "post", "/webhooks/:id/rotate", (lk, c) => {
    const w = hookAt(lk, c, "Rotate webhook key");
    if (w instanceof Response) return w;
    w.key = `whsec_${randomBytes(32).toString("base64")}`;
    w.updatedAt = lk.now();
    lk.note({ sentence: `Gave ${hookSentence(w)} a new signing key; the old one stopped working`, title: "Rotate webhook key" });
    return json({ data: { key: w.key } });
  });

  route(app, "post", "/webhooks/:id/events/test", async (lk, c) => {
    const w = hookAt(lk, c, "Test webhook");
    if (w instanceof Response) return w;
    const b = await readBody(c);
    if (typeof b.eventType !== "string" || !EVENTS.includes(b.eventType)) return invalid([fieldError("/body/eventType", b.eventType === undefined ? "is required" : "is not an event Quo sends", "string", b.eventType)]);
    const event = { id: "2abcDEFghiJKLmnoPQRstu45", apiVersion: QUO_VERSION, type: b.eventType, createdAt: iso(lk.now()), data: sampleData(b.eventType) };
    lk.emit({ type: b.eventType, payload: event, sentence: `Sent a sample ${b.eventType} to ${w.url}`, targets: [{ url: w.url, secret: w.key }], onlyTargets: true });
    lk.note({ sentence: `Asked for a test ${b.eventType} on ${hookSentence(w)}`, title: "Test webhook" });
    return json(event);
  });
}
