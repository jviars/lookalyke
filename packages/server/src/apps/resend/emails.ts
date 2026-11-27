/**
 * Sending email, and everything that happens to an email afterwards.
 *
 * `POST /emails`, `POST /emails/batch`, `GET /emails`, `GET /emails/:id`, `PATCH /emails/:id`, `POST /emails/:id/cancel`
 * and the attachment lookups. Every email gets a timeline (sent, then delivered, bounced, ...) and sends the matching
 * webhooks. Resend's test addresses decide how an email ends: `delivered@resend.dev`, `bounced@resend.dev`,
 * `complained@resend.dev` and `suppressed@resend.dev` (a `+label` after the name is fine).
 */
import path from "node:path";
import type { Lk } from "../../define-app.js";
import { randomBase62 } from "../../ids.js";
import type { EmulatorParts } from "../kit.js";
import { currentLk } from "../kit.js";
import { emailData, emitEvent } from "./events.js";
import { db, type Attachment, type Db, type Mail } from "./store.js";
import { addressMessage, asList, badJson, bareEmail, fail, htmlToText, invalidId, isUuid, iso, jsonBody, list, notFound, paginate, parseAddress, parseWhen, people, pg, problem, shortSubject, uuid, validation, type Problem } from "./util.js";

/* ---------- reading what the app sent ---------- */

export interface EmailInput {
  from: string;
  to: string[];
  subject: string;
  html: string | null;
  text: string | null;
  cc: string[];
  bcc: string[];
  reply_to: string[];
  headers: Record<string, string>;
  tags: Array<{ name: string; value: string }>;
  attachments: Attachment[];
  scheduled_ms: number | null;
  topic_id: string | null;
}

const TAG_OK = /^[A-Za-z0-9_-]{1,256}$/;
const TYPES: Record<string, string> = { pdf: "application/pdf", png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", txt: "text/plain", csv: "text/csv", html: "text/html", json: "application/json", zip: "application/zip", ics: "text/calendar" };
const KEEP_BASE64 = 90_000;

function attachmentFrom(a: any): Attachment | Problem {
  if (!a || typeof a !== "object") return problem(422, "invalid_attachment", "Each attachment must be an object with a `filename` and either `content` or `path`.");
  const hasContent = typeof a.content === "string" && a.content.length > 0;
  const hasPath = typeof a.path === "string" && a.path.length > 0;
  if (!hasContent && !hasPath) return problem(422, "invalid_attachment", "Attachment must have either a `content` or `path`.");
  let filename = typeof a.filename === "string" && a.filename ? a.filename : "attachment";
  if (filename === "attachment" && hasPath) {
    try {
      filename = path.basename(new URL(a.path, "http://x").pathname) || "attachment";
    } catch {
      /* keep the default */
    }
  }
  const ext = filename.split(".").pop()?.toLowerCase() ?? "";
  const contentId = typeof a.content_id === "string" && a.content_id ? a.content_id : null;
  return {
    id: uuid(),
    filename,
    size: hasContent ? Buffer.byteLength(a.content, "base64") : 0,
    content_type: typeof a.content_type === "string" && a.content_type ? a.content_type : (TYPES[ext] ?? "application/octet-stream"),
    content_disposition: contentId ? "inline" : "attachment",
    content_id: contentId,
    ...(hasContent && a.content.length <= KEEP_BASE64 ? { content: a.content } : {}),
  };
}

/** Check one email the way Resend does, and say what is wrong in Resend's words. */
export function readEmail(body: any, now: number, o: { batch?: boolean } = {}): { input: EmailInput } | { problem: Problem } {
  const bad = (p: Problem) => ({ problem: p });
  if (!body || typeof body !== "object" || Array.isArray(body)) return bad(validation("Each email must be an object."));
  if (body.from === undefined || body.from === null || body.from === "") return bad(problem(422, "missing_required_field", "Missing `from` field."));
  if (body.to === undefined || body.to === null || (Array.isArray(body.to) && body.to.length === 0) || body.to === "") return bad(problem(422, "missing_required_field", "Missing `to` field."));
  if (body.subject === undefined || body.subject === null || body.subject === "") return bad(problem(422, "missing_required_field", "Missing `subject` field."));
  if (typeof body.from !== "string" || !parseAddress(body.from)) return bad(validation(addressMessage("from")));
  if (typeof body.subject !== "string") return bad(validation("Invalid `subject` field. It must be a string."));

  const lists: Record<string, string[]> = {};
  for (const field of ["to", "cc", "bcc", "reply_to"]) {
    const l = asList(body[field]);
    if (!l || l.some((a) => !parseAddress(a))) return bad(validation(addressMessage(field)));
    lists[field] = l;
  }
  if (lists.to!.length > 50) return bad(validation("Invalid `to` field. A single email can have at most 50 recipients."));

  for (const field of ["html", "text"]) if (body[field] !== undefined && body[field] !== null && typeof body[field] !== "string") return bad(validation(`Invalid \`${field}\` field. It must be a string.`));
  if (body.template !== undefined && body.template !== null) return bad(validation("This fake does not have templates yet. Send `html` or `text` instead of `template`."));
  const html: string | null = typeof body.html === "string" ? body.html : null;
  const text: string | null = typeof body.text === "string" ? body.text : null;
  if (html === null && text === null) return bad(problem(422, "missing_required_field", "Missing `html` or `text` field."));

  let headers: Record<string, string> = {};
  if (body.headers !== undefined && body.headers !== null) {
    if (typeof body.headers !== "object" || Array.isArray(body.headers)) return bad(validation("Invalid `headers` field. It must be an object of header names and values."));
    headers = Object.fromEntries(Object.entries(body.headers).map(([k, v]) => [k, String(v)]));
  }

  let tags: Array<{ name: string; value: string }> = [];
  if (body.tags !== undefined && body.tags !== null) {
    if (!Array.isArray(body.tags)) return bad(validation("Invalid `tags` field. It must be an array of `{ name, value }`."));
    for (const t of body.tags) {
      if (!t || typeof t.name !== "string" || typeof t.value !== "string" || !TAG_OK.test(t.name) || !TAG_OK.test(t.value)) {
        return bad(validation("Invalid `tags` field. Tag names and values can only contain ASCII letters, numbers, underscores or dashes (up to 256 characters)."));
      }
    }
    tags = body.tags.map((t: any) => ({ name: t.name, value: t.value }));
  }

  const attachments: Attachment[] = [];
  if (body.attachments !== undefined && body.attachments !== null) {
    if (o.batch) return bad(validation("The `attachments` field is not supported in batch sending yet."));
    if (!Array.isArray(body.attachments)) return bad(validation("Invalid `attachments` field. It must be an array."));
    for (const a of body.attachments) {
      const made = attachmentFrom(a);
      if ("status" in made) return bad(made);
      attachments.push(made);
    }
  }

  let scheduled: number | null = null;
  if (body.scheduled_at !== undefined && body.scheduled_at !== null && body.scheduled_at !== "") {
    if (o.batch) return bad(validation("The `scheduled_at` field is not supported in batch sending yet."));
    scheduled = parseWhen(body.scheduled_at, now);
    if (scheduled === null) return bad(validation("Invalid `scheduled_at` field. Use natural language (for example `in 1 hour`) or an ISO 8601 date."));
  }

  return {
    input: {
      from: body.from,
      to: lists.to!,
      subject: body.subject,
      html,
      text,
      cc: lists.cc!,
      bcc: lists.bcc!,
      reply_to: lists.reply_to!,
      headers,
      tags,
      attachments,
      scheduled_ms: scheduled,
      topic_id: typeof body.topic_id === "string" ? body.topic_id : null,
    },
  };
}

/* ---------- how an email ends ---------- */

export type Outcome = "delivered" | "bounced" | "complained" | "suppressed";

/** Resend's test addresses decide it: bounced@, suppressed@, complained@, delivered@ resend.dev (with or without +label). */
export function outcomeOf(m: Pick<Mail, "to" | "cc" | "bcc">): Outcome {
  let found: Outcome = "delivered";
  const rank: Record<Outcome, number> = { delivered: 0, complained: 1, suppressed: 2, bounced: 3 };
  for (const a of [...m.to, ...m.cc, ...m.bcc]) {
    const [local, domain] = bareEmail(a).toLowerCase().split("@");
    if (domain !== "resend.dev" || !local) continue;
    const base = local.split("+")[0] as string;
    const o: Outcome | null = base === "bounced" ? "bounced" : base === "suppressed" ? "suppressed" : base === "complained" ? "complained" : null;
    if (o && rank[o] > rank[found]) found = o;
  }
  return found;
}

export type EmailEvent = "sent" | "delivered" | "bounced" | "complained" | "opened" | "clicked" | "delivery_delayed" | "failed" | "scheduled" | "suppressed";

const STATUS_AFTER: Partial<Record<EmailEvent, string>> = { sent: "sent", delivered: "delivered", bounced: "bounced", failed: "failed", suppressed: "suppressed" };

function firstLink(html: string | null): string {
  return /href=["'](https?:\/\/[^"']+)["']/i.exec(html ?? "")?.[1] ?? "https://example.com";
}

/** Add an event to an email's timeline and send its webhook. Returns how many webhooks went out. */
export function fire(lk: Lk<any>, d: Db, id: number, type: EmailEvent, opts: { link?: string; reason?: string } = {}): number {
  const m = d.emails.get(id);
  if (!m) return 0;
  const now = lk.now();
  d.emails.update(id, { events: [...m.events, { type, at: now }], last_event: type, ...(STATUS_AFTER[type] ? { status: STATUS_AFTER[type]! } : {}) } as Partial<Mail>);
  let extra: Record<string, unknown> = {};
  if (type === "bounced") {
    const diagnostic = "smtp; 550 5.1.1 Requested action not taken: mailbox unavailable (unknown user).";
    extra = { bounce: { type: "Permanent", subType: "General", message: `The recipient's mail server rejected the message: ${diagnostic}`, diagnosticCode: [diagnostic] } };
  }
  else if (type === "clicked") extra = { click: { ipAddress: "203.0.113.24", link: opts.link ?? firstLink(m.html), timestamp: iso(now), userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Safari/605.1.15" } };
  else if (type === "failed") extra = { failed: { reason: opts.reason ?? "reached_daily_quota" } };
  else if (type === "suppressed") extra = { suppressed: { type: "OnAccountSuppressionList", reason: "previous_bounce", diagnosticCode: [], message: "Resend suppressed this email because the recipient is on your suppression list." } };
  const fresh = d.emails.get(id)!;
  return emitEvent(lk, d, `email.${type}`, emailData(fresh, extra), `Sent email.${type} to your app for "${shortSubject(m.subject)}" to ${people(m.to)}`);
}

/** An email goes out: sent, then however its recipients' test addresses say it ends. */
export function release(lk: Lk<any>, d: Db, id: number): number {
  const m = d.emails.get(id);
  if (!m) return 0;
  // A scheduled email counts as sent at the time it was set for, even if nobody asked Resend anything until later.
  d.emails.update(id, { sent_ms: m.scheduled_at ? Math.min(lk.now(), Date.parse(m.scheduled_at)) : lk.now() } as Partial<Mail>);
  let sent = fire(lk, d, id, "sent");
  const outcome = outcomeOf(m);
  if (outcome === "bounced") sent += fire(lk, d, id, "bounced");
  else if (outcome === "suppressed") sent += fire(lk, d, id, "suppressed");
  else {
    sent += fire(lk, d, id, "delivered");
    if (outcome === "complained") sent += fire(lk, d, id, "complained");
  }
  return sent;
}

/** Make the record for a new email (not yet sent). */
export function insertMail(lk: Lk<any>, d: Db, input: EmailInput, extra: Partial<Mail> = {}): Mail {
  const now = lk.now();
  const scheduled = input.scheduled_ms !== null;
  const made = d.emails.insert({
    uuid: uuid(),
    message_id: `<${randomBase62(22).toLowerCase()}@email.lookalyke.local>`,
    from: input.from,
    to: input.to,
    subject: input.subject,
    html: input.html,
    text: input.text,
    cc: input.cc,
    bcc: input.bcc,
    reply_to: input.reply_to,
    headers: input.headers,
    tags: input.tags,
    status: scheduled ? "scheduled" : "sent",
    scheduled_at: scheduled ? iso(input.scheduled_ms!) : null,
    last_event: scheduled ? "scheduled" : "queued",
    attachments: input.attachments,
    events: [],
    sent_ms: now,
    broadcast_id: null,
    topic_id: input.topic_id,
    ...extra,
  } as any);
  d.emails.update(made.id, { created_at: iso(now) } as Partial<Mail>);
  return d.emails.get(made.id)!;
}

/** Make an email and put it on its way (or on the shelf, if it is scheduled). Returns the record and how many webhooks went out. */
export function sendMail(lk: Lk<any>, d: Db, input: EmailInput, extra: Partial<Mail> = {}): { mail: Mail; webhooks: number } {
  const made = insertMail(lk, d, input, extra);
  if (input.scheduled_ms !== null) {
    const n = fire(lk, d, made.id, "scheduled");
    return { mail: d.emails.get(made.id)!, webhooks: n };
  }
  const n = release(lk, d, made.id);
  return { mail: d.emails.get(made.id)!, webhooks: n };
}

/** Send every email whose time has come. Runs at the start of each request: nothing here runs on a timer. */
export function releaseDue(lk: Lk<any>, d: Db) {
  const now = lk.now();
  for (const m of d.emails.all()) if (m.status === "scheduled" && m.scheduled_at && Date.parse(m.scheduled_at) <= now) release(lk, d, m.id);
}

/* ---------- what Resend answers ---------- */

const full = (m: Mail) => ({
  object: "email",
  id: m.uuid,
  message_id: m.message_id,
  to: m.to,
  from: m.from,
  created_at: pg(m.created_at),
  subject: m.subject,
  html: m.html,
  text: m.text,
  bcc: m.bcc,
  cc: m.cc,
  reply_to: m.reply_to,
  last_event: m.last_event,
  scheduled_at: m.scheduled_at,
  tags: m.tags,
});

const row = (m: Mail) => ({
  id: m.uuid,
  message_id: m.message_id,
  to: m.to,
  from: m.from,
  created_at: pg(m.created_at),
  subject: m.subject,
  bcc: m.bcc.length ? m.bcc : null,
  cc: m.cc.length ? m.cc : null,
  reply_to: m.reply_to.length ? m.reply_to : null,
  last_event: m.last_event,
  scheduled_at: m.scheduled_at,
});

const attachmentView = (m: Mail, a: Attachment, baseUrl: string, now: number) => ({
  id: a.id,
  filename: a.filename,
  size: a.size,
  content_type: a.content_type,
  content_disposition: a.content_disposition,
  // A sent email's attachment has a content_id only when it was sent inline (the SDK's `content_id?: string`).
  ...(a.content_id ? { content_id: a.content_id } : {}),
  download_url: `${baseUrl}/emails/${m.uuid}/attachments/${a.id}/download`,
  expires_at: iso(now + 3_600_000),
});

/** Newest first, as Resend lists them. */
export const newestFirst = (d: Db): Mail[] => [...d.emails.all()].reverse();

/* ---------- idempotency ---------- */

const IDEM_DAY = 24 * 60 * 60 * 1000;

function stable(v: unknown): string {
  if (v === undefined) return "null";
  if (v === null || typeof v !== "object") return JSON.stringify(v) ?? "null";
  if (Array.isArray(v)) return `[${v.map(stable).join(",")}]`;
  return `{${Object.entries(v as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b)).map(([k, x]) => `${JSON.stringify(k)}:${stable(x)}`).join(",")}}`;
}

/** An Idempotency-Key that was used before: the same request replays its answer; a different one is a 409. */
function idempotencyCheck(lk: Lk<any>, d: Db, key: string | undefined, endpoint: "emails" | "emails/batch", fingerprint: string): { replay: string[] } | { problem: Problem } | null {
  if (key === undefined) return null;
  if (key.length < 1 || key.length > 256) return { problem: problem(400, "invalid_idempotency_key", "Idempotency keys, if present, must have between 1 and 256 characters.") };
  const cutoff = lk.now() - IDEM_DAY;
  for (const r of d.idempotency.all()) if (Date.parse(r.created_at) < cutoff) d.idempotency.delete(r.id);
  const rec = d.idempotency.findOneBy("idempotency_key", key);
  if (!rec) return null;
  if (rec.endpoint !== endpoint || rec.request_fingerprint !== fingerprint) {
    return { problem: problem(409, "invalid_idempotent_request", "This idempotency key has been used with this HTTP method and endpoint within the last 24 hours, but the request body was modified and doesn't match the original request.") };
  }
  return { replay: rec.response_email_ids };
}

function remember(d: Db, key: string | undefined, endpoint: "emails" | "emails/batch", fingerprint: string, ids: string[]) {
  if (key !== undefined) d.idempotency.insert({ idempotency_key: key, endpoint, request_fingerprint: fingerprint, response_email_ids: ids } as any);
}

/* ---------- routes ---------- */

export function registerEmails({ app, store, baseUrl }: EmulatorParts) {
  const here = () => ({ lk: currentLk()!, d: db(store) });

  app.post("/emails", async (c: any) => {
    const { lk, d } = here();
    const body = await jsonBody(c);
    if (!body) return fail(c, badJson());
    const read = readEmail(body, lk.now());
    if ("problem" in read) return fail(c, read.problem);
    const input = read.input;
    const key: string | undefined = c.req.header("idempotency-key");
    const fingerprint = stable(body);
    const idem = idempotencyCheck(lk, d, key, "emails", fingerprint);
    if (idem && "problem" in idem) return fail(c, idem.problem);
    if (idem) {
      const again = d.emails.findOneBy("uuid", idem.replay[0] ?? "");
      lk.note({ sentence: `Skipped a repeat of "${shortSubject(again?.subject ?? input.subject)}" to ${people(input.to)}: the Idempotency-Key was already used, so the first email's id came back`, title: "Send email (repeat)", idempotencyKey: key });
      return c.json({ id: idem.replay[0] });
    }
    const { mail } = sendMail(lk, d, input);
    remember(d, key, "emails", fingerprint, [mail.uuid]);
    lk.note(sendNote(mail));
    return c.json({ id: mail.uuid });
  });

  app.post("/emails/batch", async (c: any) => {
    const { lk, d } = here();
    const text = await c.req.text();
    let raw: unknown;
    try {
      raw = JSON.parse(text);
    } catch {
      raw = null;
    }
    if (!Array.isArray(raw)) return fail(c, validation("Request body must be an array of emails."));
    if (raw.length === 0) return fail(c, validation("Request body must contain at least one email."));
    if (raw.length > 100) return fail(c, validation("Batch size cannot exceed 100 emails."));
    const permissive = (c.req.header("x-batch-validation") ?? "strict").toLowerCase() === "permissive";
    const reads = raw.map((e) => readEmail(e, lk.now(), { batch: true }));
    const errors: Array<{ index: number; message: string }> = [];
    reads.forEach((r, index) => {
      if ("problem" in r) errors.push({ index, message: r.problem.message });
    });
    if (errors.length && !permissive) {
      const first = reads.find((r) => "problem" in r) as { problem: Problem };
      return fail(c, first.problem);
    }
    const key: string | undefined = c.req.header("idempotency-key");
    const fingerprint = stable(raw);
    const idem = idempotencyCheck(lk, d, key, "emails/batch", fingerprint);
    if (idem && "problem" in idem) return fail(c, idem.problem);
    if (idem) {
      lk.note({ sentence: `Skipped a repeat of a batch of ${idem.replay.length} emails: the Idempotency-Key was already used, so the first ids came back`, title: "Send batch (repeat)", idempotencyKey: key });
      return c.json({ data: idem.replay.map((id) => ({ id })) });
    }
    const made: Mail[] = [];
    for (const r of reads) if ("input" in r) made.push(sendMail(lk, d, r.input).mail);
    remember(d, key, "emails/batch", fingerprint, made.map((m) => m.uuid));
    const bounced = made.filter((m) => m.last_event === "bounced");
    lk.note({
      sentence: `Sent ${made.length} email${made.length === 1 ? "" : "s"} in one batch${made[0] ? `, starting with "${shortSubject(made[0].subject)}" to ${people(made[0].to)}` : ""}${errors.length ? `. ${errors.length} ${errors.length === 1 ? "was" : "were"} left out` : ""}${bounced.length ? `. ${bounced.length} bounced` : ""}`,
      title: "Send batch",
      idempotencyKey: key,
      attention: bounced.length > 0 || errors.length > 0 || undefined,
    });
    return c.json(permissive ? { data: made.map((m) => ({ id: m.uuid })), errors } : { data: made.map((m) => ({ id: m.uuid })) });
  });

  // Received mail and account metrics are not part of this fake; answering an empty list keeps SDK code that asks working.
  app.get("/emails/receiving", (c: any) => c.json(list([])));

  app.get("/emails", (c: any) => {
    const { d } = here();
    const page = paginate(newestFirst(d), new URL(c.req.url).searchParams, 20);
    return c.json(list(page.data.map(row), page.has_more));
  });

  const find = (c: any): { mail?: Mail; err?: Response } => {
    const id = c.req.param("id");
    if (!isUuid(id)) return { err: fail(c, invalidId("id")) };
    const mail = db(store).emails.findOneBy("uuid", id.toLowerCase());
    return mail ? { mail } : { err: fail(c, notFound("Email")) };
  };

  app.get("/emails/:id", (c: any) => {
    const f = find(c);
    return f.err ?? c.json(full(f.mail!));
  });

  app.patch("/emails/:id", async (c: any) => {
    const { lk, d } = here();
    const f = find(c);
    if (f.err) return f.err;
    const body = await jsonBody(c);
    if (!body) return fail(c, badJson());
    if (body.scheduled_at === undefined) return fail(c, problem(422, "missing_required_field", "Missing `scheduled_at` field."));
    const ms = parseWhen(body.scheduled_at, lk.now());
    if (ms === null) return fail(c, validation("Invalid `scheduled_at` field. Use natural language (for example `in 1 hour`) or an ISO 8601 date."));
    if (f.mail!.status !== "scheduled") return fail(c, validation("Only scheduled emails can be updated."));
    d.emails.update(f.mail!.id, { scheduled_at: iso(ms) } as Partial<Mail>);
    lk.note({ sentence: `Moved "${shortSubject(f.mail!.subject)}" to ${people(f.mail!.to)} to go out at ${iso(ms)}`, title: "Reschedule email" });
    return c.json({ object: "email", id: f.mail!.uuid });
  });

  app.post("/emails/:id/cancel", (c: any) => {
    const { lk, d } = here();
    const f = find(c);
    if (f.err) return f.err;
    if (f.mail!.status !== "scheduled") return fail(c, validation("Only scheduled emails can be canceled."));
    d.emails.update(f.mail!.id, { status: "canceled", last_event: "canceled", events: [...f.mail!.events, { type: "canceled", at: lk.now() }] } as Partial<Mail>);
    lk.note({ sentence: `Canceled the scheduled email "${shortSubject(f.mail!.subject)}" to ${people(f.mail!.to)}`, title: "Cancel email" });
    return c.json({ object: "email", id: f.mail!.uuid });
  });

  app.get("/emails/:id/attachments", (c: any) => {
    const { lk } = here();
    const f = find(c);
    if (f.err) return f.err;
    const asc = f.mail!.attachments.map((a) => ({ uuid: a.id, a }));
    const page = paginate(asc, new URL(c.req.url).searchParams, 20);
    return c.json(list(page.data.map((x) => attachmentView(f.mail!, x.a, baseUrl, lk.now())), page.has_more));
  });

  app.get("/emails/:id/attachments/:att", (c: any) => {
    const { lk } = here();
    const f = find(c);
    if (f.err) return f.err;
    const a = f.mail!.attachments.find((x) => x.id === c.req.param("att"));
    if (!a) return fail(c, notFound("Attachment"));
    return c.json({ object: "attachment", ...attachmentView(f.mail!, a, baseUrl, lk.now()) });
  });

  app.get("/emails/:id/attachments/:att/download", (c: any) => {
    const f = find(c);
    if (f.err) return f.err;
    const a = f.mail!.attachments.find((x) => x.id === c.req.param("att"));
    if (!a) return fail(c, notFound("Attachment"));
    if (a.content === undefined) return fail(c, problem(404, "not_found", "This fake only keeps the contents of small attachments."));
    return new Response(Buffer.from(a.content, "base64"), { headers: { "content-type": a.content_type, "content-disposition": `${a.content_disposition}; filename="${a.filename}"` } });
  });
}

/** The Activity line for a send: what went out, and how it ended. */
export function sendNote(m: Mail) {
  const to = people(m.to);
  const subject = `"${shortSubject(m.subject)}"`;
  if (m.status === "scheduled") return { sentence: `Scheduled ${subject} to ${to} for ${m.scheduled_at}`, title: "Schedule email" };
  if (m.last_event === "bounced") {
    return {
      sentence: `Sent ${subject} to ${to}, but it bounced`,
      title: "Send email",
      attention: true,
      why: { text: `${to} is Resend's test address for a hard bounce: mail to it always bounces. Use delivered@resend.dev to see an email arrive.`, linkLabel: "Open the test inbox", to: "/services/resend" },
    };
  }
  if (m.last_event === "suppressed") {
    return { sentence: `Sent ${subject} to ${to}, but Resend suppressed it`, title: "Send email", attention: true, why: { text: `${to} is on the suppression list, so nothing was delivered.`, linkLabel: "Open the test inbox", to: "/services/resend" } };
  }
  if (m.last_event === "complained") {
    return { sentence: `Sent ${subject} to ${to}, and the recipient marked it as spam`, title: "Send email", attention: true, why: { text: `${to} is Resend's test address for spam complaints.`, linkLabel: "Open the test inbox", to: "/services/resend" } };
  }
  return { sentence: `Sent ${subject} to ${to}`, title: "Send email" };
}

/** The plain-text view of an email for the test inbox. */
export const textOf = (m: Mail) => m.text ?? htmlToText(m.html ?? "");
