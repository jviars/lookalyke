/**
 * Marketing side: segments (and `audiences`, their old name), contacts, and broadcasts.
 *
 * Contacts belong to your account and sit in any number of segments; the old audience routes
 * (`/audiences/:id/contacts`) put a contact in that one segment. A broadcast sends one email per subscribed contact in
 * its segment, and each of those shows up in the test inbox like any other email.
 */
import type { Lk } from "../../define-app.js";
import { currentLk, type EmulatorParts } from "../kit.js";
import { emitEvent } from "./events.js";
import { sendMail } from "./emails.js";
import { db, type Broadcast, type Contact, type Db, type Segment } from "./store.js";
import { badJson, fail, invalidId, isUuid, iso, jsonBody, list, notFound, paginate, parseAddress, parseWhen, pg, problem, shortSubject, uuid, validation, type Problem } from "./util.js";

/* ---------- segments ---------- */

export function registerSegments({ app, store }: EmulatorParts) {
  const here = () => ({ lk: currentLk()!, d: db(store) });

  for (const [base, object] of [["/segments", "segment"], ["/audiences", "audience"]] as const) {
    const find = (c: any, d: Db): { s?: Segment; err?: Response } => {
      const id = c.req.param("id");
      if (!isUuid(id)) return { err: fail(c, invalidId("id")) };
      const s = d.segments.findOneBy("uuid", id.toLowerCase());
      return s ? { s } : { err: fail(c, notFound(object === "segment" ? "Segment" : "Audience")) };
    };

    app.post(base, async (c: any) => {
      const { lk, d } = here();
      const body = await jsonBody(c);
      if (!body) return fail(c, badJson());
      if (!body.name || typeof body.name !== "string") return fail(c, problem(422, "missing_required_field", "Missing `name` field."));
      const made = d.segments.insert({ uuid: uuid(), name: body.name });
      d.segments.update(made.id, { created_at: iso(lk.now()) });
      lk.note({ sentence: `Made the ${object} "${body.name}" on Resend`, title: object === "segment" ? "Create segment" : "Create audience" });
      return c.json({ object, id: made.uuid, name: made.name }, object === "segment" ? 201 : 200);
    });

    app.get(base, (c: any) => {
      const { d } = here();
      const page = paginate([...d.segments.all()].reverse(), new URL(c.req.url).searchParams, "all");
      return c.json(list(page.data.map((s) => ({ id: s.uuid, name: s.name, created_at: pg(s.created_at) })), page.has_more));
    });

    app.get(`${base}/:id`, (c: any) => {
      const f = find(c, here().d);
      return f.err ?? c.json({ object, id: f.s!.uuid, name: f.s!.name, created_at: pg(f.s!.created_at) });
    });

    app.patch(`${base}/:id`, async (c: any) => {
      const { d } = here();
      const f = find(c, d);
      if (f.err) return f.err;
      const body = await jsonBody(c);
      if (!body) return fail(c, badJson());
      if (typeof body.name === "string" && body.name) d.segments.update(f.s!.id, { name: body.name });
      return c.json({ object, id: f.s!.uuid, name: d.segments.get(f.s!.id)!.name });
    });

    app.delete(`${base}/:id`, (c: any) => {
      const { lk, d } = here();
      const f = find(c, d);
      if (f.err) return f.err;
      d.segments.delete(f.s!.id);
      for (const ct of d.contacts.all()) if (ct.segment_ids?.includes(f.s!.uuid)) d.contacts.update(ct.id, { segment_ids: ct.segment_ids.filter((x) => x !== f.s!.uuid) });
      lk.note({ sentence: `Deleted the ${object} "${f.s!.name}" from Resend`, title: object === "segment" ? "Delete segment" : "Delete audience" });
      return c.json({ object, id: f.s!.uuid, deleted: true });
    });

    app.get(`${base}/:id/contacts`, (c: any) => {
      const { d } = here();
      const f = find(c, d);
      if (f.err) return f.err;
      const members = [...d.contacts.all()].reverse().filter((ct) => ct.segment_ids?.includes(f.s!.uuid));
      const page = paginate(members, new URL(c.req.url).searchParams, "all");
      return c.json(list(page.data.map(contactRow), page.has_more));
    });
  }
}

/* ---------- contacts ---------- */

const contactRow = (ct: Contact) => ({ id: ct.uuid, email: ct.email, first_name: ct.first_name, last_name: ct.last_name, created_at: pg(ct.created_at), unsubscribed: ct.unsubscribed });
const contactFull = (ct: Contact) => ({ object: "contact", ...contactRow(ct), properties: ct.properties ?? {} });
// audience_id is optional in the webhook: a contact in no segment has none, so the field is left out.
const contactEvent = (ct: Contact) => ({ id: ct.uuid, ...(ct.segment_ids?.[0] ? { audience_id: ct.segment_ids[0] } : {}), segment_ids: ct.segment_ids ?? [], created_at: ct.created_at, updated_at: ct.updated_at, email: ct.email, first_name: ct.first_name, last_name: ct.last_name, unsubscribed: ct.unsubscribed });

function readProperties(v: unknown, base: Contact["properties"] = {}): { value: Contact["properties"] } | { problem: Problem } {
  if (v === undefined || v === null) return { value: base };
  if (typeof v !== "object" || Array.isArray(v)) return { problem: validation("Invalid `properties` field. It must be an object of property names and values.") };
  const out = { ...base };
  for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
    if (val === null) delete out[k];
    else out[k] = { value: val, type: typeof val === "number" ? "number" : "string" };
  }
  return { value: out };
}

export function registerContacts({ app, store }: EmulatorParts) {
  const here = () => ({ lk: currentLk()!, d: db(store) });

  /** The segments a request names: `segments: [{ id }]`, or the audience in the path. */
  const segmentIds = (d: Db, body: any, audienceId?: string): { ids: string[] } | { err: Problem } => {
    const wanted: string[] = [];
    if (audienceId) wanted.push(audienceId);
    if (body.segments !== undefined && body.segments !== null) {
      if (!Array.isArray(body.segments)) return { err: validation("Invalid `segments` field. It must be a list of `{ id }`.") };
      for (const s of body.segments) wanted.push(typeof s === "string" ? s : String(s?.id ?? ""));
    }
    for (const id of wanted) if (!d.segments.findOneBy("uuid", id)) return { err: notFound("Segment") };
    return { ids: [...new Set(wanted)] };
  };

  const create = async (c: any, audienceId?: string) => {
    const { lk, d } = here();
    if (audienceId && !d.segments.findOneBy("uuid", audienceId)) return fail(c, notFound("Audience"));
    const body = await jsonBody(c);
    if (!body) return fail(c, badJson());
    if (!body.email) return fail(c, problem(422, "missing_required_field", "Missing `email` field."));
    if (typeof body.email !== "string" || !parseAddress(body.email) || body.email.length > 320) return fail(c, validation("Invalid `email` field. It must be an email address."));
    const segs = segmentIds(d, body, audienceId);
    if ("err" in segs) return fail(c, segs.err);
    const read = readProperties(body.properties);
    if ("problem" in read) return fail(c, read.problem);
    const props = read.value;
    const email = body.email.trim();
    const existing = d.contacts.all().find((x) => x.email.toLowerCase() === email.toLowerCase());
    let ct: Contact;
    if (existing) {
      d.contacts.update(existing.id, {
        segment_ids: [...new Set([...(existing.segment_ids ?? []), ...segs.ids])],
        ...(body.first_name !== undefined ? { first_name: body.first_name } : {}),
        ...(body.last_name !== undefined ? { last_name: body.last_name } : {}),
        ...(body.unsubscribed !== undefined ? { unsubscribed: !!body.unsubscribed } : {}),
        properties: props,
      });
      ct = d.contacts.get(existing.id)!;
      emitEvent(lk, d, "contact.updated", contactEvent(ct), `Sent contact.updated to your app for ${ct.email}`);
      lk.note({ sentence: `Updated ${ct.email}, who was already a contact on Resend`, title: "Add contact" });
    } else {
      const made = d.contacts.insert({
        uuid: uuid(),
        email,
        first_name: body.first_name ?? null,
        last_name: body.last_name ?? null,
        unsubscribed: !!body.unsubscribed,
        audience_id: segs.ids[0] ?? null,
        segment_ids: segs.ids,
        properties: props,
      } as any);
      d.contacts.update(made.id, { created_at: iso(lk.now()) });
      ct = d.contacts.get(made.id)!;
      emitEvent(lk, d, "contact.created", contactEvent(ct), `Sent contact.created to your app for ${ct.email}`);
      const where = segs.ids.length ? ` in ${segs.ids.map((id) => `"${d.segments.findOneBy("uuid", id)?.name ?? id}"`).join(", ")}` : "";
      lk.note({ sentence: `Added ${ct.email} as a contact on Resend${where}`, title: "Add contact" });
    }
    return c.json({ object: "contact", id: ct.uuid }, audienceId ? 200 : 201);
  };

  const findContact = (c: any, d: Db, audienceId?: string): { ct?: Contact; err?: Response } => {
    const raw = decodeURIComponent(c.req.param("id"));
    const ct = isUuid(raw) ? d.contacts.findOneBy("uuid", raw.toLowerCase()) : d.contacts.all().find((x) => x.email.toLowerCase() === raw.toLowerCase());
    if (!ct || (audienceId && !ct.segment_ids?.includes(audienceId))) return { err: fail(c, notFound("Contact")) };
    return { ct };
  };

  const update = async (c: any, audienceId?: string) => {
    const { lk, d } = here();
    const f = findContact(c, d, audienceId);
    if (f.err) return f.err;
    const body = await jsonBody(c);
    if (!body) return fail(c, badJson());
    const read = readProperties(body.properties, f.ct!.properties ?? {});
    if ("problem" in read) return fail(c, read.problem);
    const props = read.value;
    d.contacts.update(f.ct!.id, {
      ...(body.first_name !== undefined ? { first_name: body.first_name } : {}),
      ...(body.last_name !== undefined ? { last_name: body.last_name } : {}),
      ...(body.unsubscribed !== undefined ? { unsubscribed: !!body.unsubscribed } : {}),
      properties: props,
    });
    const ct = d.contacts.get(f.ct!.id)!;
    emitEvent(lk, d, "contact.updated", contactEvent(ct), `Sent contact.updated to your app for ${ct.email}`);
    lk.note({ sentence: `Updated the contact ${ct.email} on Resend${body.unsubscribed === true ? " (unsubscribed)" : ""}`, title: "Update contact" });
    return c.json({ object: "contact", id: ct.uuid });
  };

  const remove = (c: any, audienceId?: string) => {
    const { lk, d } = here();
    const f = findContact(c, d, audienceId);
    if (f.err) return f.err;
    d.contacts.delete(f.ct!.id);
    emitEvent(lk, d, "contact.deleted", { ...contactEvent(f.ct!), deleted_at: iso(lk.now()) }, `Sent contact.deleted to your app for ${f.ct!.email}`);
    lk.note({ sentence: `Removed the contact ${f.ct!.email} from Resend`, title: "Delete contact" });
    return c.json({ object: "contact", contact: audienceId ? f.ct!.uuid : f.ct!.uuid, deleted: true });
  };

  const index = (c: any, audienceId?: string) => {
    const { d } = here();
    if (audienceId && !d.segments.findOneBy("uuid", audienceId)) return fail(c, notFound("Audience"));
    const q = new URL(c.req.url).searchParams;
    const seg = audienceId ?? q.get("segment_id") ?? q.get("audience_id");
    const all = [...d.contacts.all()].reverse().filter((ct) => !seg || ct.segment_ids?.includes(seg));
    const page = paginate(all, q, audienceId ? "all" : 20);
    return c.json(list(page.data.map(contactRow), page.has_more));
  };

  app.post("/contacts", (c: any) => create(c));
  app.get("/contacts", (c: any) => index(c));
  app.get("/contacts/:id", (c: any) => {
    const f = findContact(c, here().d);
    return f.err ?? c.json(contactFull(f.ct!));
  });
  app.patch("/contacts/:id", (c: any) => update(c));
  app.delete("/contacts/:id", (c: any) => remove(c));

  app.post("/audiences/:aid/contacts", (c: any) => create(c, c.req.param("aid")));
  app.get("/audiences/:aid/contacts/:id", (c: any) => {
    const f = findContact(c, here().d, c.req.param("aid"));
    return f.err ?? c.json(contactFull(f.ct!));
  });
  app.patch("/audiences/:aid/contacts/:id", (c: any) => update(c, c.req.param("aid")));
  app.delete("/audiences/:aid/contacts/:id", (c: any) => remove(c, c.req.param("aid")));

  // A contact's segments.
  app.get("/contacts/:id/segments", (c: any) => {
    const { d } = here();
    const f = findContact(c, d);
    if (f.err) return f.err;
    const segs = (f.ct!.segment_ids ?? []).map((id) => d.segments.findOneBy("uuid", id)).filter((s): s is Segment => !!s);
    const page = paginate(segs, new URL(c.req.url).searchParams, 20);
    return c.json(list(page.data.map((s) => ({ id: s.uuid, name: s.name, created_at: pg(s.created_at) })), page.has_more));
  });
  app.post("/contacts/:id/segments/:sid", (c: any) => {
    const { lk, d } = here();
    const f = findContact(c, d);
    if (f.err) return f.err;
    const seg = d.segments.findOneBy("uuid", c.req.param("sid"));
    if (!seg) return fail(c, notFound("Segment"));
    d.contacts.update(f.ct!.id, { segment_ids: [...new Set([...(f.ct!.segment_ids ?? []), seg.uuid])] });
    lk.note({ sentence: `Put ${f.ct!.email} in the segment "${seg.name}" on Resend`, title: "Add contact to segment" });
    return c.json({ id: seg.uuid });
  });
  app.delete("/contacts/:id/segments/:sid", (c: any) => {
    const { lk, d } = here();
    const f = findContact(c, d);
    if (f.err) return f.err;
    const seg = d.segments.findOneBy("uuid", c.req.param("sid"));
    if (!seg) return fail(c, notFound("Segment"));
    d.contacts.update(f.ct!.id, { segment_ids: (f.ct!.segment_ids ?? []).filter((x) => x !== seg.uuid) });
    lk.note({ sentence: `Took ${f.ct!.email} out of the segment "${seg.name}" on Resend`, title: "Remove contact from segment" });
    return c.json({ id: seg.uuid, deleted: true });
  });
}

/* ---------- broadcasts ---------- */

const broadcastRow = (b: Broadcast) => ({ id: b.uuid, name: b.name, audience_id: b.segment_id, segment_id: b.segment_id, status: b.status, created_at: pg(b.created_at), scheduled_at: pg(b.scheduled_at), sent_at: pg(b.sent_at) });
const broadcastFull = (b: Broadcast) => ({
  object: "broadcast",
  id: b.uuid,
  name: b.name,
  audience_id: b.segment_id,
  segment_id: b.segment_id,
  from: b.from,
  subject: b.subject,
  reply_to: b.reply_to.length ? b.reply_to : null,
  preview_text: b.preview_text,
  html: b.html,
  text: b.text,
  status: b.status,
  created_at: pg(b.created_at),
  scheduled_at: pg(b.scheduled_at),
  sent_at: pg(b.sent_at),
  topic_id: b.topic_id,
});

/** `{{{contact.first_name|there}}}` and `{{{FIRST_NAME|there}}}`: the contact's value, or the fallback after the bar. */
export function fillPlaceholders(text: string | null, ct: Contact, unsubscribeUrl: string): string | null {
  if (text === null) return null;
  return text.replace(/\{\{\{\s*([A-Za-z_.]+)\s*(?:\|\s*([^}]*?))?\s*\}\}\}/g, (_m, name: string, fallback?: string) => {
    const key = name.replace(/^contact\./i, "").toUpperCase();
    const v = key === "FIRST_NAME" ? ct.first_name : key === "LAST_NAME" ? ct.last_name : key === "EMAIL" ? ct.email : key === "RESEND_UNSUBSCRIBE_URL" || key === "UNSUBSCRIBE_URL" ? unsubscribeUrl : (ct.properties?.[name.replace(/^contact\./i, "")]?.value as string | undefined);
    return v === undefined || v === null || v === "" ? (fallback ?? "") : String(v);
  });
}

/** Send a broadcast: one email to each subscribed contact in its segment. Returns how many. */
export function sendBroadcast(lk: Lk<any>, d: Db, b: Broadcast, baseUrl: string): number {
  const contacts = d.contacts.all().filter((ct) => ct.segment_ids?.includes(b.segment_id) && !ct.unsubscribed);
  for (const ct of contacts) {
    const unsub = `${baseUrl}/unsubscribe/${ct.uuid}`;
    sendMail(
      lk,
      d,
      { from: b.from, to: [ct.email], subject: fillPlaceholders(b.subject, ct, unsub) ?? b.subject, html: fillPlaceholders(b.html, ct, unsub), text: fillPlaceholders(b.text, ct, unsub), cc: [], bcc: [], reply_to: b.reply_to, headers: {}, tags: [], attachments: [], scheduled_ms: null, topic_id: b.topic_id },
      { broadcast_id: b.uuid },
    );
  }
  d.broadcasts.update(b.id, { status: "sent", sent_at: iso(lk.now()) });
  return contacts.length;
}

/** Scheduled broadcasts whose time has come go out. Runs at the start of each request. */
export function releaseDueBroadcasts(lk: Lk<any>, d: Db, baseUrl: string) {
  for (const b of d.broadcasts.all()) if (b.status === "queued" && b.scheduled_at && Date.parse(b.scheduled_at) <= lk.now()) sendBroadcast(lk, d, b, baseUrl);
}

export function registerBroadcasts({ app, store, baseUrl }: EmulatorParts) {
  const here = () => ({ lk: currentLk()!, d: db(store) });
  const find = (c: any, d: Db): { b?: Broadcast; err?: Response } => {
    const id = c.req.param("id");
    if (!isUuid(id)) return { err: fail(c, invalidId("id")) };
    const b = d.broadcasts.findOneBy("uuid", id.toLowerCase());
    return b ? { b } : { err: fail(c, notFound("Broadcast")) };
  };
  const segmentName = (d: Db, id: string) => d.segments.findOneBy("uuid", id)?.name ?? "a segment";

  /** Send now, or queue for later. */
  const dispatch = (lk: Lk<any>, d: Db, b: Broadcast, scheduledAt: unknown): { ok: true; message: string } | { problem: Problem } => {
    let at: number | null = null;
    if (scheduledAt !== undefined && scheduledAt !== null && scheduledAt !== "") {
      at = parseWhen(scheduledAt, lk.now());
      if (at === null) return { problem: validation("Invalid `scheduled_at` field. Use natural language (for example `in 1 hour`) or an ISO 8601 date.") };
    }
    if (at !== null && at > lk.now()) {
      d.broadcasts.update(b.id, { status: "queued", scheduled_at: iso(at) });
      return { ok: true, message: `Scheduled the broadcast "${b.name ?? b.subject}" to ${segmentName(d, b.segment_id)} for ${iso(at)}` };
    }
    const n = sendBroadcast(lk, d, b, baseUrl);
    return { ok: true, message: `Sent the broadcast "${b.name ?? b.subject}" to ${n} contact${n === 1 ? "" : "s"} in ${segmentName(d, b.segment_id)}` };
  };

  app.post("/broadcasts", async (c: any) => {
    const { lk, d } = here();
    const body = await jsonBody(c);
    if (!body) return fail(c, badJson());
    const segment = body.segment_id ?? body.audience_id;
    if (!segment) return fail(c, problem(422, "missing_required_field", "Missing `segment_id` field."));
    if (!body.from) return fail(c, problem(422, "missing_required_field", "Missing `from` field."));
    if (!body.subject) return fail(c, problem(422, "missing_required_field", "Missing `subject` field."));
    if (typeof body.from !== "string" || !parseAddress(body.from)) return fail(c, validation("Invalid `from` field. The email address needs to follow the `email@example.com` or `Name <email@example.com>` format."));
    if (typeof body.html !== "string" && typeof body.text !== "string") return fail(c, problem(422, "missing_required_field", "Missing `html` or `text` field."));
    if (!d.segments.findOneBy("uuid", String(segment))) return fail(c, notFound("Segment"));
    const made = d.broadcasts.insert({
      uuid: uuid(),
      name: typeof body.name === "string" ? body.name : null,
      segment_id: String(segment),
      from: body.from,
      subject: String(body.subject),
      reply_to: Array.isArray(body.reply_to) ? body.reply_to.map(String) : typeof body.reply_to === "string" ? [body.reply_to] : [],
      preview_text: typeof body.preview_text === "string" ? body.preview_text : null,
      html: typeof body.html === "string" ? body.html : null,
      text: typeof body.text === "string" ? body.text : null,
      topic_id: typeof body.topic_id === "string" ? body.topic_id : null,
      status: "draft",
      scheduled_at: null,
      sent_at: null,
    });
    d.broadcasts.update(made.id, { created_at: iso(lk.now()) });
    if (body.send === true) {
      const r = dispatch(lk, d, d.broadcasts.get(made.id)!, body.scheduled_at);
      if ("problem" in r) return fail(c, r.problem);
      lk.note({ sentence: r.message, title: "Send broadcast" });
    } else {
      lk.note({ sentence: `Drafted the broadcast "${body.name ?? body.subject}" for ${segmentName(d, String(segment))}`, title: "Create broadcast" });
    }
    return c.json({ object: "broadcast", id: made.uuid }, 201);
  });

  app.get("/broadcasts", (c: any) => {
    const { d } = here();
    const page = paginate([...d.broadcasts.all()].reverse(), new URL(c.req.url).searchParams, "all");
    return c.json(list(page.data.map(broadcastRow), page.has_more));
  });

  app.get("/broadcasts/:id", (c: any) => {
    const f = find(c, here().d);
    return f.err ?? c.json(broadcastFull(f.b!));
  });

  app.patch("/broadcasts/:id", async (c: any) => {
    const { lk, d } = here();
    const f = find(c, d);
    if (f.err) return f.err;
    if (f.b!.status !== "draft") return fail(c, validation("Only draft broadcasts can be updated."));
    const body = await jsonBody(c);
    if (!body) return fail(c, badJson());
    const patch: Partial<Broadcast> = {};
    for (const k of ["name", "from", "subject", "html", "text", "preview_text", "topic_id"] as const) if (typeof body[k] === "string") (patch as any)[k] = body[k];
    const seg = body.segment_id ?? body.audience_id;
    if (typeof seg === "string") patch.segment_id = seg;
    d.broadcasts.update(f.b!.id, patch);
    lk.note({ sentence: `Changed the draft broadcast "${f.b!.name ?? f.b!.subject}"`, title: "Update broadcast" });
    return c.json({ object: "broadcast", id: f.b!.uuid });
  });

  app.post("/broadcasts/:id/send", async (c: any) => {
    const { lk, d } = here();
    const f = find(c, d);
    if (f.err) return f.err;
    if (f.b!.status !== "draft") return fail(c, validation("This broadcast has already been sent or queued."));
    const body = await jsonBody(c);
    const r = dispatch(lk, d, f.b!, body?.scheduled_at);
    if ("problem" in r) return fail(c, r.problem);
    lk.note({ sentence: r.message, title: "Send broadcast" });
    return c.json({ id: f.b!.uuid });
  });

  app.delete("/broadcasts/:id", (c: any) => {
    const { lk, d } = here();
    const f = find(c, d);
    if (f.err) return f.err;
    if (f.b!.status === "sent") return fail(c, validation("A broadcast that was already sent cannot be deleted."));
    d.broadcasts.delete(f.b!.id);
    lk.note({ sentence: `Deleted the broadcast "${f.b!.name ?? shortSubject(f.b!.subject)}"`, title: "Delete broadcast" });
    return c.json({ object: "broadcast", id: f.b!.uuid, deleted: true });
  });
}

