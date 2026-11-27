/**
 * Sending: `POST /v3/:domain/messages` (multipart or urlencoded), `POST /v3/:domain/messages.mime`, and reading a stored
 * message back. Every recipient gets its own events: accepted, then delivered or failed. Mailgun has no test addresses,
 * so this fake offers three: a recipient named `bounced` bounces, `complained` complains, `delayed` is delayed
 * (a temporary failure). An address on the domain's bounce, complaint or unsubscribe list is not delivered to, as on Mailgun.
 */
import type { FakeApp, Lk } from "../../define-app.js";
import { lkOf } from "../../define-app.js";
import { emitEvent, makeEvent, type EventKind, type EventOptions } from "./events.js";
import { MAX_MESSAGES, bareEmail, ensureDomain, isDomainName, newKey, newMessageId, parseAddress, people, shortSubject, splitAddresses, stripHtml, type MailgunState, type MgAttachment, type MgMessage } from "./state.js";
import { problemBody } from "./util.js";

export interface SendFields {
  from: string;
  to: string[];
  cc: string[];
  bcc: string[];
  subject: string;
  text: string | null;
  html: string | null;
  headers: Record<string, string>;
  tags: string[];
  vars: Record<string, string>;
  attachments: MgAttachment[];
  testmode: boolean;
  recipientVars: Record<string, Record<string, unknown>> | null;
  mime?: boolean;
}

const TYPES: Record<string, string> = { pdf: "application/pdf", png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", txt: "text/plain", csv: "text/csv", html: "text/html", json: "application/json", zip: "application/zip", ics: "text/calendar" };
const yes = (v: string | undefined) => /^(yes|true|1)$/i.test(v ?? "");
const MAX_RECIPIENTS = 1000;

/* ---------- reading the request ---------- */

async function readForm(c: any): Promise<FormData> {
  try {
    return await c.req.formData();
  } catch {
    return new FormData();
  }
}

const strings = (f: FormData, name: string): string[] => f.getAll(name).filter((v): v is string => typeof v === "string");
const first = (f: FormData, name: string): string | undefined => strings(f, name)[0];
const files = (f: FormData, name: string): File[] => f.getAll(name).filter((v): v is File => typeof v !== "string");

/** What a send request holds. Returns the fields, or the sentence Mailgun answers a bad request with. */
export async function readSend(c: any, mime: boolean): Promise<{ fields: SendFields } | { error: string }> {
  const f = await readForm(c);
  const tags = [...strings(f, "o:tag"), ...strings(f, "o:tag[]")].filter(Boolean);
  const headers: Record<string, string> = {};
  const vars: Record<string, string> = {};
  for (const [k, v] of f.entries()) {
    if (typeof v !== "string") continue;
    if (k.startsWith("h:")) headers[k.slice(2)] = v;
    else if (k.startsWith("v:")) vars[k.slice(2)] = v;
  }
  const attachments: MgAttachment[] = [...files(f, "attachment"), ...files(f, "inline")].map((file) => ({ filename: file.name || "file", "content-type": (file.type && file.type !== "application/octet-stream" ? file.type : TYPES[file.name.split(".").pop()?.toLowerCase() ?? ""]) || file.type || "application/octet-stream", size: file.size }));
  let rv: SendFields["recipientVars"] = null;
  const rvRaw = first(f, "recipient-variables");
  if (rvRaw) {
    try {
      const parsed = JSON.parse(rvRaw);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("not an object");
      rv = parsed;
    } catch {
      return { error: "recipient-variables parameter is not valid JSON" };
    }
  }

  let from = first(f, "from");
  let to = splitAddresses(strings(f, "to"));
  let cc = splitAddresses(strings(f, "cc"));
  let bcc = splitAddresses(strings(f, "bcc"));
  let subject = first(f, "subject") ?? "";
  let text = first(f, "text") ?? null;
  let html = first(f, "html") ?? null;

  if (mime) {
    const part = f.get("message");
    if (part === null) return { error: "'message' parameter is missing" };
    const raw = typeof part === "string" ? part : await part.text();
    const parsed = parseMime(raw);
    from = parsed.from ?? from;
    if (!to.length) to = parsed.to;
    if (!cc.length) cc = parsed.cc;
    subject = parsed.subject ?? subject;
    text = parsed.text;
    html = parsed.html;
    for (const [k, v] of Object.entries(parsed.headers)) if (/^x-/i.test(k)) headers[k] = v;
  }

  if (!from) return { error: "'from' parameter is missing" };
  if (!to.length) return { error: "'to' parameter is missing" };
  if (!parseAddress(from)) return { error: "'from' parameter is not a valid address. please check documentation" };
  if (to.some((a) => !parseAddress(a))) return { error: "'to' parameter is not a valid address. please check documentation" };
  if (cc.some((a) => !parseAddress(a))) return { error: "'cc' parameter is not a valid address. please check documentation" };
  if (bcc.some((a) => !parseAddress(a))) return { error: "'bcc' parameter is not a valid address. please check documentation" };
  // "The maximum number of recipients allowed for batch is 1,000" (Mailgun's batch sending guide). The wording of the refusal is this fake's.
  if (to.length + cc.length + bcc.length > MAX_RECIPIENTS) return { error: `Too many recipients: a message can go to at most ${MAX_RECIPIENTS.toLocaleString("en-US")} (this one has ${(to.length + cc.length + bcc.length).toLocaleString("en-US")})` };
  if (first(f, "template")) return { error: `template '${first(f, "template")}' not found` };
  if (!text && !html && !first(f, "amp-html")) return { error: "Need at least one of 'text', 'html', 'amp-html' or 'template' parameters specified" };

  return { fields: { from, to, cc, bcc, subject, text, html, headers, tags, vars, attachments, testmode: yes(first(f, "o:testmode")), recipientVars: rv, mime } };
}

/* ---------- a small MIME reader (for messages.mime) ---------- */

function unfold(head: string): Record<string, string> {
  const out: Record<string, string> = {};
  const lines = head.split(/\r?\n/);
  let name = "";
  for (const line of lines) {
    if (/^[ \t]/.test(line) && name) out[name] += ` ${line.trim()}`;
    else {
      const i = line.indexOf(":");
      if (i < 0) continue;
      name = line.slice(0, i).trim().toLowerCase();
      out[name] = line.slice(i + 1).trim();
    }
  }
  return out;
}

function decodeWords(s: string): string {
  return s.replace(/=\?([^?]+)\?([bBqQ])\?([^?]*)\?=/g, (_m, _cs: string, enc: string, body: string) => {
    if (enc.toLowerCase() === "b") return Buffer.from(body, "base64").toString("utf8");
    return Buffer.from(body.replace(/_/g, " ").replace(/=([0-9A-F]{2})/gi, (_x, h: string) => String.fromCharCode(Number.parseInt(h, 16))), "latin1").toString("utf8");
  });
}

function decodeBody(body: string, encoding: string | undefined): string {
  const e = (encoding ?? "").toLowerCase();
  if (e === "base64") return Buffer.from(body.replace(/\s+/g, ""), "base64").toString("utf8");
  if (e === "quoted-printable") return Buffer.from(body.replace(/=\r?\n/g, "").replace(/=([0-9A-F]{2})/gi, (_m, h: string) => String.fromCharCode(Number.parseInt(h, 16))), "latin1").toString("utf8");
  return body;
}

function walk(raw: string, into: { text: string | null; html: string | null }): Record<string, string> {
  const split = /\r?\n\r?\n/.exec(raw);
  const head = split ? raw.slice(0, split.index) : raw;
  const body = split ? raw.slice(split.index + split[0].length) : "";
  const headers = unfold(head);
  const type = (headers["content-type"] ?? "text/plain").toLowerCase();
  const boundary = /boundary="?([^";\s]+)"?/i.exec(headers["content-type"] ?? "")?.[1];
  if (type.startsWith("multipart/") && boundary) {
    for (const part of body.split(`--${boundary}`).slice(1)) {
      if (part.startsWith("--")) break;
      walk(part.replace(/^\r?\n/, ""), into);
    }
  } else if (type.startsWith("text/html") && into.html === null) into.html = decodeBody(body, headers["content-transfer-encoding"]).trim();
  else if (type.startsWith("text/plain") && into.text === null) into.text = decodeBody(body, headers["content-transfer-encoding"]).trim();
  return headers;
}

export function parseMime(raw: string) {
  const into = { text: null as string | null, html: null as string | null };
  const headers = walk(raw, into);
  const list = (v: string | undefined) => splitAddresses(v ? [decodeWords(v)] : []);
  return { from: headers.from ? decodeWords(headers.from) : null, to: list(headers.to), cc: list(headers.cc), subject: headers.subject ? decodeWords(headers.subject) : null, text: into.text, html: into.html, headers };
}

/* ---------- what happens to a message ---------- */

type Suppressed = { reason: "suppress-bounce" | "suppress-complaint" | "suppress-unsubscribe"; message: string };

function suppressionOf(st: MailgunState, domain: string, address: string, tags: string[]): Suppressed | null {
  const a = address.toLowerCase();
  if (st.bounces.some((b) => b.domain === domain && b.address.toLowerCase() === a)) return { reason: "suppress-bounce", message: "Not delivering to previously bounced address" };
  if (st.complaints.some((b) => b.domain === domain && b.address.toLowerCase() === a)) return { reason: "suppress-complaint", message: "Not delivering to a user who marked your messages as spam" };
  if (st.unsubscribes.some((u) => u.domain === domain && u.address.toLowerCase() === a && (!u.tags?.length || u.tags.includes("*") || u.tags.some((t) => tags.includes(t))))) return { reason: "suppress-unsubscribe", message: "Not delivering to unsubscribed address" };
  return null;
}

/** Make an event for one recipient, update what the message knows, keep the suppression lists as Mailgun does, and send the webhook. */
export function recordEvent(lk: Lk<any>, st: MailgunState, msg: MgMessage, recipient: string, kind: EventKind, o: EventOptions, send = true): number {
  const ev = makeEvent(lk, st, msg, recipient, kind, o);
  const email = bareEmail(recipient);
  const r = msg.recipients.find((x) => x.address.toLowerCase() === email.toLowerCase());
  if (r) r.status = kind;
  const has = (list: { domain: string; address: string }[]) => list.some((x) => x.domain === msg.domain && x.address.toLowerCase() === email.toLowerCase());
  if (kind === "failed" && o.severity !== "temporary" && (o.reason ?? "bounce") === "bounce" && !has(st.bounces)) st.bounces.push({ domain: msg.domain, address: email, created_at: lk.now(), code: o.code ?? 550, error: o.message ?? "5.1.1 The email account that you tried to reach does not exist." });
  if (kind === "complained" && !has(st.complaints)) st.complaints.push({ domain: msg.domain, address: email, created_at: lk.now() });
  if (kind === "unsubscribed" && !has(st.unsubscribes)) st.unsubscribes.push({ domain: msg.domain, address: email, created_at: lk.now(), tags: ["*"] });
  return send ? emitEvent(lk, st, ev, msg) : 0;
}

/** Say how one recipient's copy ends. `at` moves along by fractions of a millisecond, so the log reads in order and no event is dated later than the moment it was made. */
function settle(lk: Lk<any>, st: MailgunState, msg: MgMessage, address: string, at: number, send: boolean, force?: string): number {
  let n = 0;
  const local = force ?? address.split("@")[0]?.toLowerCase().split("+")[0] ?? "";
  const sup = suppressionOf(st, msg.domain, address, msg.tags);
  if (sup) return n + recordEvent(lk, st, msg, address, "failed", { at: at + 0.1, severity: "permanent", reason: sup.reason, code: 605, message: sup.message }, send);
  if (local === "bounced" || local === "bounce") return n + recordEvent(lk, st, msg, address, "failed", { at: at + 0.3, severity: "permanent", reason: "bounce", code: 550, message: "5.1.1 The email account that you tried to reach does not exist. Please try double-checking the recipient's email address for typos or unnecessary spaces." }, send);
  if (local === "delayed" || local === "deferred") return n + recordEvent(lk, st, msg, address, "failed", { at: at + 0.3, severity: "temporary", reason: "generic", code: 452, message: "4.2.2 The email account that you tried to reach is over quota." }, send);
  n += recordEvent(lk, st, msg, address, "delivered", { at: at + 0.3 }, send);
  if (local === "complained") n += recordEvent(lk, st, msg, address, "complained", { at: at + 0.6 }, send);
  return n;
}

export interface SendOutcome {
  messages: MgMessage[];
  createdDomain: boolean;
  webhooks: number;
}

/** Make the message (one per recipient when recipient-variables are given) and run it through its recipients' events. */
export function sendCore(lk: Lk<any>, st: MailgunState, domainName: string, f: SendFields, o: { at?: number; send?: boolean; force?: Record<string, "bounced" | "complained" | "delayed"> } = {}): SendOutcome {
  const at = o.at ?? lk.now();
  const send = o.send ?? true;
  const { domain: made, created } = ensureDomain(lk, st, domainName);
  const domain = made.name;
  const units: Array<{ to: string[]; subject: string; text: string | null; html: string | null }> = [];
  const rv = f.recipientVars;
  const fill = (s: string | null, who: string): string | null => {
    if (s === null || !rv) return s;
    const vars = rv[who] ?? rv[bareEmail(who)] ?? {};
    return s.replace(/%recipient(?:\.([A-Za-z0-9_.-]+)|_email)?%/g, (m, key?: string) => (key ? String(vars[key] ?? m) : bareEmail(who)));
  };
  if (rv && f.to.length > 1) for (const who of f.to) units.push({ to: [who], subject: fill(f.subject, who) ?? f.subject, text: fill(f.text, who), html: fill(f.html, who) });
  else units.push({ to: f.to, subject: rv ? fill(f.subject, f.to[0]!) ?? f.subject : f.subject, text: rv ? fill(f.text, f.to[0]!) : f.text, html: rv ? fill(f.html, f.to[0]!) : f.html });

  const messages: MgMessage[] = [];
  let webhooks = 0;
  for (const u of units) {
    const everyone = [...new Set([...u.to, ...(u === units[0] || units.length === 1 ? [...f.cc, ...f.bcc] : [])].map(bareEmail))];
    const msg: MgMessage = {
      key: newKey(),
      id: newMessageId(st, domain, at),
      domain,
      from: f.from,
      to: u.to,
      cc: f.cc,
      bcc: f.bcc,
      subject: u.subject,
      text: u.text,
      html: u.html,
      headers: f.headers,
      tags: f.tags,
      vars: f.vars,
      attachments: f.attachments,
      recipients: everyone.map((address) => ({ address, status: "accepted" })),
      at,
      testmode: f.testmode,
      ...(f.mime ? { mime: true } : {}),
    };
    st.messages.push(msg);
    messages.push(msg);
    everyone.forEach((address, i) => {
      webhooks += recordEvent(lk, st, msg, address, "accepted", { at: at + i * 0.001 }, send);
      if (!f.testmode) webhooks += settle(lk, st, msg, address, at + i * 0.001, send, o.force?.[address.toLowerCase()]);
    });
  }
  if (st.messages.length > MAX_MESSAGES) st.messages.splice(0, st.messages.length - MAX_MESSAGES);
  return { messages, createdDomain: created, webhooks };
}

/** The Activity line for a send: what went out, and how it ended. */
export function sendNote(out: SendOutcome, domain: string, kind: "message" | "mime") {
  const m = out.messages[0]!;
  const to = people(out.messages.length > 1 ? out.messages.flatMap((x) => x.to) : m.to);
  const subject = `"${shortSubject(m.subject)}"`;
  const made = out.createdDomain ? ` (and made the sending domain ${domain}, which this fake does on first use)` : "";
  const failed = out.messages.flatMap((x) => x.recipients.filter((r) => r.status === "failed").map((r) => r.address));
  const title = kind === "mime" ? "Send MIME email" : "Send email";
  if (failed.length) {
    return { sentence: `Sent ${subject} to ${to}${made}, but ${people(failed)} ${failed.length === 1 ? "was" : "were"} not delivered`, title, attention: true, why: { text: `${people(failed)} bounced or is on ${domain}'s bounce, complaint or unsubscribe list, so Mailgun reported a failed delivery.`, linkLabel: "Open the test inbox", to: "/services/mailgun" } };
  }
  if (m.testmode) return { sentence: `Accepted ${subject} to ${to} in test mode${made}: Mailgun does not deliver those`, title };
  const spam = out.messages.some((x) => x.recipients.some((r) => r.status === "complained"));
  if (spam) return { sentence: `Sent ${subject} to ${to}${made}, and the recipient marked it as spam`, title, attention: true, why: { text: "A recipient named `complained` is this fake's way to test spam complaints.", linkLabel: "Open the test inbox", to: "/services/mailgun" } };
  return { sentence: `Sent ${subject} to ${to}${made}`, title };
}

/* ---------- routes ---------- */

export function registerMessages(app: FakeApp) {
  const handler = (kind: "message" | "mime") => async (c: any) => {
    const lk = lkOf<MailgunState>(c);
    const domain = decodeURIComponent(c.req.param("domain"));
    const read = await readSend(c, kind === "mime");
    if ("error" in read) {
      lk.note({ sentence: `Mailgun turned down a send: ${read.error}`, title: kind === "mime" ? "Send MIME email" : "Send email" });
      return problemBody(c, 400, read.error);
    }
    if (!isDomainName(domain)) {
      lk.note({ sentence: `Mailgun turned down a send: "${domain}" is not a domain name`, title: "Send email" });
      return problemBody(c, 404, "Domain not found");
    }
    const out = sendCore(lk, lk.state, domain, read.fields);
    lk.note(sendNote(out, domain, kind));
    return c.json({ id: out.messages[0]!.id, message: "Queued. Thank you." });
  };
  app.post("/v3/:domain/messages", handler("message"));
  app.post("/v3/:domain/messages.mime", handler("mime"));

  // A stored message, by the key in an event's `storage`.
  app.get("/v3/domains/:domain/messages/:key", (c) => {
    const lk = lkOf<MailgunState>(c);
    const domain = c.req.param("domain");
    const msg = lk.state.messages.find((m) => m.domain === domain.toLowerCase() && m.key === c.req.param("key"));
    if (!msg) return problemBody(c, 404, "Message not found");
    const sender = bareEmail(msg.from);
    return c.json({
      "Content-Transfer-Encoding": "7bit",
      "Content-Type": msg.html ? 'multipart/alternative; boundary="lookalyke"' : 'text/plain; charset="utf-8"',
      From: msg.from,
      "Message-Id": msg.id,
      "Mime-Version": "1.0",
      Subject: msg.subject,
      To: msg.to.join(", "),
      "X-Mailgun-Variables": JSON.stringify(msg.vars),
      "body-html": msg.html ?? "",
      "body-plain": msg.text ?? stripHtml(msg.html ?? ""),
      from: msg.from,
      "message-headers": [["Message-Id", msg.id], ["From", msg.from], ["To", msg.to.join(", ")], ["Subject", msg.subject], ...Object.entries(msg.headers)],
      recipients: msg.recipients.map((r) => r.address).join(", "),
      sender,
      signature: "",
      "stripped-html": msg.html ?? "",
      "stripped-signature": "",
      "stripped-text": msg.text ?? stripHtml(msg.html ?? ""),
      subject: msg.subject,
    });
  });
}

