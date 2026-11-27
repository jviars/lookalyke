/** Quo's phone numbers, users, contacts, calls, and the webhooks your app registers. */
import { randomBytes } from "node:crypto";
import { json, lkOf, readBody, type FakeApp, type Lk } from "../../define-app.js";
import { randomHex } from "../../ids.js";
import { displayNumber } from "../twilio/phones.js";
import { BUSINESS_DISPLAY, BUSINESS_E164, groupId, numberId, orgId, userId, type QContact, type QWebhook, type QuoState } from "./state.js";
import { badRequest, E164, fieldError, isHttpUrl, iso, listParam, pageOf, quoError, type FieldError } from "./util.js";
import { prep } from "./messages.js";

export const NUMBER_NAME = "Maple Crew";

/* ---------- the account's user and number ---------- */

export function formatUser(lk: Lk<QuoState>) {
  return {
    id: userId(lk),
    email: "crew@example.com",
    firstName: "Maple",
    lastName: "Crew",
    pictureUrl: null,
    role: "owner",
    createdAt: iso(lk.state.createdAt),
    updatedAt: iso(lk.state.createdAt),
  };
}

function formatNumber(lk: Lk<QuoState>) {
  const u = formatUser(lk);
  const open = { CA: "unrestricted", Intl: "restricted", US: "unrestricted" };
  return {
    id: numberId(lk),
    groupId: groupId(lk),
    portRequestId: null,
    formattedNumber: BUSINESS_DISPLAY,
    forward: null,
    name: NUMBER_NAME,
    number: BUSINESS_E164,
    portingStatus: null,
    symbol: null,
    users: [{ id: u.id, email: u.email, firstName: u.firstName, lastName: u.lastName, role: u.role, groupId: groupId(lk) }],
    createdAt: iso(lk.state.createdAt),
    updatedAt: iso(lk.state.createdAt),
    restrictions: { calling: open, messaging: open },
  };
}

/* ---------- contacts ---------- */

const contactName = (c: QContact) => [c.defaultFields.firstName, c.defaultFields.lastName].filter(Boolean).join(" ") || c.defaultFields.company || "a contact";

/** Validate a list of { name, value } the way Quo does (phoneNumbers and emails). */
function entries(path: string, v: unknown, errors: FieldError[]): Array<{ name: string; value: string | null; id: string }> {
  if (v === undefined) return [];
  if (!Array.isArray(v)) {
    errors.push(fieldError(path, "Expected array", "array", v));
    return [];
  }
  const out: Array<{ name: string; value: string | null; id: string }> = [];
  v.forEach((x, i) => {
    if (!x || typeof x !== "object" || typeof (x as any).name !== "string") errors.push(fieldError(`${path}/${i}/name`, "Expected string", "string", (x as any)?.name));
    else if ((x as any).value !== null && typeof (x as any).value !== "string") errors.push(fieldError(`${path}/${i}/value`, "Expected string or null", "string", (x as any).value));
    else out.push({ name: (x as any).name, value: (x as any).value ?? null, id: typeof (x as any).id === "string" ? (x as any).id : randomHex(24) });
  });
  return out;
}

const nullableString = (path: string, v: unknown, errors: FieldError[], max?: number): string | null | undefined => {
  if (v === undefined) return undefined;
  if (v === null) return null;
  if (typeof v !== "string") {
    errors.push(fieldError(path, "Expected string or null", "string", v));
    return undefined;
  }
  if (max !== undefined && (v.length < 1 || v.length > max)) errors.push(fieldError(path, `Expected string length between 1 and ${max}`, "string", v));
  return v;
};

interface ContactInput {
  externalId?: string | null;
  source?: string | null;
  sourceUrl?: string | null;
  customFields?: unknown[];
  createdByUserId?: string;
  defaultFields?: Partial<QContact["defaultFields"]>;
}

function readContact(b: Record<string, any>, errors: FieldError[], partial: boolean): ContactInput {
  const out: ContactInput = {};
  const df = b.defaultFields;
  if (df === undefined) {
    if (!partial) errors.push(fieldError("/defaultFields", "Expected required property", "object"));
  } else if (!df || typeof df !== "object" || Array.isArray(df)) errors.push(fieldError("/defaultFields", "Expected object", "object", df));
  else {
    if (!partial && !("firstName" in df)) errors.push(fieldError("/defaultFields/firstName", "Expected required property"));
    const fields: Partial<QContact["defaultFields"]> = {};
    const company = nullableString("/defaultFields/company", df.company, errors);
    const first = nullableString("/defaultFields/firstName", df.firstName, errors);
    const last = nullableString("/defaultFields/lastName", df.lastName, errors);
    const role = nullableString("/defaultFields/role", df.role, errors);
    if (company !== undefined) fields.company = company;
    if (first !== undefined) fields.firstName = first;
    if (last !== undefined) fields.lastName = last;
    if (role !== undefined) fields.role = role;
    if (df.emails !== undefined) fields.emails = entries("/defaultFields/emails", df.emails, errors);
    if (df.phoneNumbers !== undefined) fields.phoneNumbers = entries("/defaultFields/phoneNumbers", df.phoneNumbers, errors);
    out.defaultFields = fields;
  }
  const externalId = nullableString("/externalId", b.externalId, errors, 75);
  const source = nullableString("/source", b.source, errors, 75);
  const sourceUrl = nullableString("/sourceUrl", b.sourceUrl, errors, 200);
  if (typeof sourceUrl === "string" && !isHttpUrl(sourceUrl)) errors.push(fieldError("/sourceUrl", "Expected string to be a uri", "string", sourceUrl));
  if (externalId !== undefined) out.externalId = externalId;
  if (source !== undefined) out.source = source;
  if (sourceUrl !== undefined) out.sourceUrl = sourceUrl;
  if (b.customFields !== undefined) {
    if (Array.isArray(b.customFields)) out.customFields = b.customFields;
    else errors.push(fieldError("/customFields", "Expected array", "array", b.customFields));
  }
  if (b.createdByUserId !== undefined) {
    if (typeof b.createdByUserId === "string" && /^US/.test(b.createdByUserId)) out.createdByUserId = b.createdByUserId;
    else errors.push(fieldError("/createdByUserId", "Expected string to match '^US(.*)$'", "string", b.createdByUserId));
  }
  return out;
}

const formatContact = (c: QContact) => ({
  id: c.id,
  externalId: c.externalId,
  source: c.source,
  sourceUrl: c.sourceUrl,
  defaultFields: c.defaultFields,
  customFields: c.customFields,
  createdAt: iso(c.createdAt),
  updatedAt: iso(c.updatedAt),
  createdByUserId: c.createdByUserId,
});

/* ---------- webhooks your app registers ---------- */

const WEBHOOK_EVENTS: Record<QWebhook["kind"], string[]> = {
  messages: ["message.received", "message.delivered"],
  calls: ["call.completed", "call.ringing", "call.recording.completed"],
  "call-summaries": ["call.summary.completed"],
  "call-transcripts": ["call.transcript.completed"],
};

function formatWebhook(lk: Lk<QuoState>, w: QWebhook) {
  return {
    id: w.id,
    userId: userId(lk),
    orgId: orgId(lk),
    label: w.label,
    status: w.status,
    url: w.url,
    key: w.key,
    createdAt: iso(w.createdAt),
    updatedAt: iso(w.updatedAt),
    deletedAt: null,
    events: w.events,
    resourceIds: w.resourceIds,
  };
}

export function mountMisc(app: FakeApp) {
  /* ---- phone numbers ---- */
  app.get("/v1/phone-numbers", (c) => {
    const lk = lkOf<QuoState>(c);
    prep(lk);
    const u = new URL(c.req.url).searchParams.get("userId");
    const mine = !u || u === userId(lk);
    lk.note({ sentence: `Listed the business phone numbers (${mine ? 1 : 0})`, title: "List phone numbers" });
    return json({ data: mine ? [formatNumber(lk)] : [] });
  });

  app.get("/v1/phone-numbers/:id", (c) => {
    const lk = lkOf<QuoState>(c);
    prep(lk);
    const id = c.req.param("id") ?? "";
    if (!/^PN/.test(id)) {
      lk.note({ sentence: "Quo refused to look up a phone number: that isn't a phone number id", title: "Check phone number" });
      return badRequest("Invalid params", [fieldError("/phoneNumberId", "Expected string to match '^PN(.*)$'", "string", id)], "phone-numbers");
    }
    if (id !== numberId(lk)) {
      lk.note({ sentence: "Looked up a phone number that isn't on the account", title: "Check phone number", attention: true });
      return quoError(404, `Phone number ${id} was not found.`, { family: "phone-numbers" });
    }
    lk.note({ sentence: `Looked at the business number ${BUSINESS_DISPLAY}`, title: `Check ${BUSINESS_DISPLAY}` });
    return json({ data: formatNumber(lk) });
  });

  /* ---- users ---- */
  app.get("/v1/users", (c) => {
    const lk = lkOf<QuoState>(c);
    prep(lk);
    const page = pageOf([formatUser(lk)], new URL(c.req.url).searchParams, (x) => x, { family: "users", most: 50 });
    if (!page.ok) return page.res;
    lk.note({ sentence: "Listed the people on the Quo account", title: "List users" });
    return json(page.body);
  });

  app.get("/v1/users/:id", (c) => {
    const lk = lkOf<QuoState>(c);
    prep(lk);
    if (c.req.param("id") !== userId(lk)) {
      lk.note({ sentence: "Looked up a person who isn't on the Quo account", title: "Check user", attention: true });
      return quoError(404, `User ${c.req.param("id")} was not found.`, { family: "users" });
    }
    lk.note({ sentence: "Looked at the owner of the Quo account", title: "Check user" });
    return json({ data: formatUser(lk) });
  });

  /* ---- contacts ---- */
  app.post("/v1/contacts", async (c) => {
    const lk = lkOf<QuoState>(c);
    prep(lk);
    const errors: FieldError[] = [];
    const input = readContact(await readBody(c), errors, false);
    if (errors.length) {
      lk.note({ sentence: `Quo refused to save a contact: ${errors[0]!.path.slice(1)} was missing or wrong`, title: "Save contact", attention: true });
      return badRequest("Invalid body", errors, "contacts");
    }
    const source = input.source === undefined ? "public-api" : input.source;
    if (input.externalId && lk.state.contacts.some((x) => x.externalId === input.externalId && x.source === source)) {
      lk.note({ sentence: `Quo refused to save a contact: one with that externalId already exists`, title: "Save contact", attention: true });
      return quoError(409, "A contact with this externalId and source already exists.", { family: "contacts" });
    }
    const now = lk.now();
    const df = input.defaultFields ?? {};
    const contact: QContact = {
      id: randomHex(24),
      externalId: input.externalId ?? null,
      source,
      sourceUrl: input.sourceUrl ?? null,
      defaultFields: { company: df.company ?? null, emails: df.emails ?? [], firstName: df.firstName ?? null, lastName: df.lastName ?? null, phoneNumbers: df.phoneNumbers ?? [], role: df.role ?? null },
      customFields: input.customFields ?? [],
      createdAt: now,
      updatedAt: now,
      createdByUserId: input.createdByUserId ?? userId(lk),
    };
    lk.state.contacts.push(contact);
    lk.note({ sentence: `Saved ${contactName(contact)} as a contact`, title: `Save ${contactName(contact)}` });
    return json({ data: formatContact(contact) }, 201);
  });

  app.get("/v1/contacts", (c) => {
    const lk = lkOf<QuoState>(c);
    prep(lk);
    const q = new URL(c.req.url).searchParams;
    const ids = listParam(q, "externalIds");
    const sources = listParam(q, "sources");
    const rows = lk.state.contacts
      .map((x, i) => ({ x, i }))
      .filter(({ x }) => (!ids.length || (x.externalId !== null && ids.includes(x.externalId))) && (!sources.length || (x.source !== null && sources.includes(x.source))))
      .sort((a, b) => b.x.createdAt - a.x.createdAt || b.i - a.i)
      .map(({ x }) => x);
    const page = pageOf(rows, q, formatContact, { family: "contacts", most: 50 });
    if (!page.ok) return page.res;
    lk.note({ sentence: `Listed the contacts (${rows.length})`, title: "List contacts" });
    return json(page.body);
  });

  const contactOf = (lk: Lk<QuoState>, id: string | undefined) => lk.state.contacts.find((x) => x.id === id);

  app.get("/v1/contacts/:id", (c) => {
    const lk = lkOf<QuoState>(c);
    prep(lk);
    const found = contactOf(lk, c.req.param("id"));
    if (!found) {
      lk.note({ sentence: "Looked up a contact that doesn't exist", title: "Check contact", attention: true });
      return quoError(404, `Contact ${c.req.param("id")} was not found.`, { family: "contacts" });
    }
    lk.note({ sentence: `Looked at the contact ${contactName(found)}`, title: `Check ${contactName(found)}` });
    return json({ data: formatContact(found) });
  });

  app.patch("/v1/contacts/:id", async (c) => {
    const lk = lkOf<QuoState>(c);
    prep(lk);
    const found = contactOf(lk, c.req.param("id"));
    if (!found) {
      lk.note({ sentence: "Tried to change a contact that doesn't exist", title: "Change contact", attention: true });
      return quoError(404, `Contact ${c.req.param("id")} was not found.`, { family: "contacts" });
    }
    const errors: FieldError[] = [];
    const input = readContact(await readBody(c), errors, true);
    if (errors.length) {
      lk.note({ sentence: `Quo refused to change ${contactName(found)}: ${errors[0]!.path.slice(1)} was wrong`, title: "Change contact", attention: true });
      return badRequest("Invalid body", errors, "contacts");
    }
    if (input.externalId !== undefined) found.externalId = input.externalId;
    if (input.source !== undefined) found.source = input.source;
    if (input.sourceUrl !== undefined) found.sourceUrl = input.sourceUrl;
    // Quo: "This endpoint replaces the contact rather than merging into it: any defaultFields.emails,
    // defaultFields.phoneNumbers or customFields you omit from the request body is deleted on the contact."
    found.customFields = input.customFields ?? [];
    const given = Object.fromEntries(Object.entries(input.defaultFields ?? {}).filter(([, v]) => v !== undefined));
    found.defaultFields = { ...found.defaultFields, emails: [], phoneNumbers: [], ...given } as QContact["defaultFields"];
    found.updatedAt = lk.now();
    lk.note({ sentence: `Changed the contact ${contactName(found)}`, title: `Change ${contactName(found)}` });
    return json({ data: formatContact(found) });
  });

  app.delete("/v1/contacts/:id", (c) => {
    const lk = lkOf<QuoState>(c);
    prep(lk);
    const found = contactOf(lk, c.req.param("id"));
    if (!found) {
      lk.note({ sentence: "Tried to delete a contact that doesn't exist", title: "Delete contact", attention: true });
      return quoError(404, `Contact ${c.req.param("id")} was not found.`, { family: "contacts" });
    }
    lk.state.contacts = lk.state.contacts.filter((x) => x !== found);
    lk.note({ sentence: `Deleted the contact ${contactName(found)}`, title: `Delete ${contactName(found)}` });
    return new Response(null, { status: 204 });
  });

  /* ---- calls (the fake keeps none: a list is empty and a call is not found) ---- */
  app.get("/v1/calls", (c) => {
    const lk = lkOf<QuoState>(c);
    prep(lk);
    const q = new URL(c.req.url).searchParams;
    const errors: FieldError[] = [];
    const pn = q.get("phoneNumberId");
    if (!pn) errors.push(fieldError("/phoneNumberId", "Expected required property"));
    else if (!/^PN/.test(pn)) errors.push(fieldError("/phoneNumberId", "Expected string to match '^PN(.*)$'", "string", pn));
    const who = listParam(q, "participants");
    if (!who.length) errors.push(fieldError("/participants", "Expected required property", "array"));
    else if (who.length > 1) return quoError(400, "Too many participants: a call list takes one.", { code: "0101400", title: "Too Many Participants" });
    else if (!E164.test(who[0]!)) errors.push(fieldError("/participants/0", "Expected string to match '^\\+[1-9]\\d{1,14}$'", "string", who[0]));
    if (errors.length) return badRequest("Invalid query", errors, "calls");
    if (pn !== numberId(lk)) return quoError(404, `Phone number ${pn} was not found.`, { family: "calls" });
    const page = pageOf([], q, (x) => x, { family: "calls" });
    if (!page.ok) return page.res;
    lk.note({ sentence: `Looked through the calls with ${displayNumber(who[0]!)} (0 found)`, title: "List calls" });
    return json(page.body);
  });

  app.get("/v1/calls/:id", (c) => {
    const lk = lkOf<QuoState>(c);
    prep(lk);
    lk.note({ sentence: "Looked up a call that doesn't exist", title: "Check call", attention: true });
    return quoError(404, `Call ${c.req.param("id")} was not found.`, { family: "calls" });
  });

  /* ---- webhooks ---- */
  const create = (kind: QWebhook["kind"]) =>
    app.post(`/v1/webhooks/${kind}`, async (c) => {
      const lk = lkOf<QuoState>(c);
      prep(lk);
      const b = await readBody(c);
      const errors: FieldError[] = [];
      const allowed = WEBHOOK_EVENTS[kind];
      if (typeof b.url !== "string") errors.push(fieldError("/url", b.url === undefined ? "Expected required property" : "Expected string", "string", b.url));
      else if (!isHttpUrl(b.url)) errors.push(fieldError("/url", "Expected string to be a uri", "string", b.url));
      if (!Array.isArray(b.events) || !b.events.length) errors.push(fieldError("/events", b.events === undefined ? "Expected required property" : "Expected a non-empty array", "array", b.events));
      else
        b.events.forEach((e: unknown, i: number) => {
          if (typeof e !== "string" || !allowed.includes(e)) errors.push(fieldError(`/events/${i}`, `Expected one of: ${allowed.join(", ")}`, "string", e));
        });
      if (b.status !== undefined && b.status !== "enabled" && b.status !== "disabled") errors.push(fieldError("/status", "Expected 'enabled' or 'disabled'", "string", b.status));
      if (b.label !== undefined && typeof b.label !== "string") errors.push(fieldError("/label", "Expected string", "string", b.label));
      let resourceIds: string[] = ["*"];
      if (b.resourceIds !== undefined) {
        if (!Array.isArray(b.resourceIds)) errors.push(fieldError("/resourceIds", "Expected array", "array", b.resourceIds));
        else if (!(b.resourceIds.length === 1 && b.resourceIds[0] === "*") && !b.resourceIds.every((x: unknown) => typeof x === "string" && /^PN/.test(x))) errors.push(fieldError("/resourceIds", "Expected ['*'] or phone number ids (PN...)", "array", b.resourceIds));
        else resourceIds = b.resourceIds;
      }
      if (errors.length) {
        lk.note({ sentence: `Quo refused to register a webhook: ${errors[0]!.path.slice(1)} was missing or wrong`, title: "Register webhook", attention: true });
        return badRequest("Invalid body", errors, "webhooks");
      }
      const unknown = resourceIds.find((x) => x !== "*" && x !== numberId(lk));
      if (unknown) {
        lk.note({ sentence: `Quo refused to register a webhook for ${unknown}: that isn't a number on this account`, title: "Register webhook", attention: true });
        return quoError(400, `Resource id ${unknown} is not a phone number on this account.`, { family: "webhooks" });
      }
      const now = lk.now();
      const w: QWebhook = {
        id: `WH${randomHex(10)}`,
        kind,
        label: typeof b.label === "string" ? b.label : null,
        status: b.status === "disabled" ? "disabled" : "enabled",
        url: b.url,
        key: randomBytes(32).toString("base64"),
        events: [...new Set<string>(b.events)],
        resourceIds,
        createdAt: now,
        updatedAt: now,
      };
      lk.state.webhooks.push(w);
      lk.note({ sentence: `Registered a webhook for ${w.events.join(" and ")}`, title: "Register webhook" });
      return json({ data: formatWebhook(lk, w) }, 201);
    });
  for (const kind of Object.keys(WEBHOOK_EVENTS) as QWebhook["kind"][]) create(kind);

  app.get("/v1/webhooks", (c) => {
    const lk = lkOf<QuoState>(c);
    prep(lk);
    const u = new URL(c.req.url).searchParams.get("userId");
    const rows = !u || u === userId(lk) ? lk.state.webhooks : [];
    lk.note({ sentence: `Listed the registered webhooks (${rows.length})`, title: "List webhooks" });
    return json({ data: rows.map((w) => formatWebhook(lk, w)) });
  });

  app.get("/v1/webhooks/:id", (c) => {
    const lk = lkOf<QuoState>(c);
    prep(lk);
    const id = c.req.param("id") ?? "";
    if (!/^WH/.test(id)) {
      lk.note({ sentence: "Quo refused to look up a webhook: that isn't a webhook id", title: "Check webhook" });
      return badRequest("Invalid params", [fieldError("/id", "Expected string to match '^WH(.*)$'", "string", id)], "webhooks");
    }
    const w = lk.state.webhooks.find((x) => x.id === id);
    if (!w) {
      lk.note({ sentence: "Looked up a webhook that doesn't exist", title: "Check webhook", attention: true });
      return quoError(404, `Webhook ${id} was not found.`, { family: "webhooks" });
    }
    lk.note({ sentence: `Looked at the webhook for ${w.events.join(" and ")}`, title: "Check webhook" });
    return json({ data: formatWebhook(lk, w) });
  });

  app.delete("/v1/webhooks/:id", (c) => {
    const lk = lkOf<QuoState>(c);
    prep(lk);
    const id = c.req.param("id") ?? "";
    if (!/^WH/.test(id)) {
      lk.note({ sentence: "Quo refused to delete a webhook: that isn't a webhook id", title: "Delete webhook" });
      return badRequest("Invalid params", [fieldError("/id", "Expected string to match '^WH(.*)$'", "string", id)], "webhooks");
    }
    const w = lk.state.webhooks.find((x) => x.id === id);
    if (!w) {
      lk.note({ sentence: "Tried to delete a webhook that doesn't exist", title: "Delete webhook", attention: true });
      return quoError(404, `Webhook ${id} was not found.`, { family: "webhooks" });
    }
    lk.state.webhooks = lk.state.webhooks.filter((x) => x !== w);
    lk.note({ sentence: `Deleted the webhook for ${w.events.join(" and ")}`, title: "Delete webhook" });
    return new Response(null, { status: 204 });
  });
}
