/**
 * The events log (`GET /v3/:domain/events`), the webhooks Mailgun sends for each event, and delivery statistics.
 *
 * Mailgun has deprecated both reading APIs here: Events "in favor of our Logs API" (`POST /v1/analytics/logs`, in
 * logs.ts) and Stats "in favor of our Metrics API". They still answer at Mailgun, so they still answer here.
 *
 * Mailgun signs a webhook by putting a `signature` block INSIDE the JSON body: `{ timestamp, token, signature }`, where
 * `signature` is the hex HMAC-SHA256 of `timestamp + token`, keyed with the account's webhook signing key (here, the
 * sandbox's signing secret). The block is made when the event is queued, so a retry sends the same body.
 */
import type { Lk } from "../../define-app.js";
import { randomHex } from "../../ids.js";
import { MAX_EVENTS, accountId, bareEmail, eventId, hmacHex, people, rfc, secs, shortSubject, type MailgunState, type MgEvent, type MgMessage } from "./state.js";

export const MG_EVENTS = ["accepted", "delivered", "failed", "opened", "clicked", "unsubscribed", "complained"];

export type EventKind = "accepted" | "delivered" | "failed" | "opened" | "clicked" | "unsubscribed" | "complained";

export interface EventOptions {
  at: number;
  severity?: "permanent" | "temporary";
  reason?: string;
  code?: number;
  message?: string;
  url?: string;
}

const UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Safari/605.1.15";

/** Make one event in Mailgun's shape and put it on the log. */
export function makeEvent(lk: Lk<any>, st: MailgunState, msg: MgMessage, recipient: string, kind: EventKind, o: EventOptions): MgEvent {
  const email = bareEmail(recipient);
  const domainOf = email.split("@")[1] ?? msg.domain;
  const failed = kind === "failed";
  const ev: MgEvent = {
    _d: msg.domain,
    _m: msg.key,
    id: eventId(),
    timestamp: secs(o.at),
    "log-level": failed ? (o.severity === "temporary" ? "warn" : "error") : "info",
    event: kind,
    ...(failed ? { severity: o.severity ?? "permanent", reason: o.reason ?? "bounce" } : {}),
    ...(kind === "accepted" ? { method: "http" } : {}),
    envelope: { transport: kind === "accepted" ? "http" : "smtp", sender: bareEmail(msg.from), "sending-ip": "209.61.154.250", targets: email },
    flags: { "is-routed": false, "is-authenticated": true, "is-system-test": false, "is-test-mode": msg.testmode },
    message: {
      headers: { to: recipient, "message-id": msg.id.replace(/^<|>$/g, ""), from: msg.from, subject: msg.subject },
      attachments: msg.attachments,
      size: Math.max(300, (msg.text?.length ?? 0) + (msg.html?.length ?? 0) + 300),
    },
    recipient: email,
    "recipient-domain": domainOf,
    storage: { url: `${lk.appUrl}/v3/domains/${msg.domain}/messages/${msg.key}`, key: msg.key },
    campaigns: [],
    tags: msg.tags,
    "user-variables": msg.vars,
  };
  if (kind === "delivered") {
    ev["delivery-status"] = { tls: true, "mx-host": `mx.${domainOf}`, code: 250, description: "", "session-seconds": 0.43, utf8: true, "attempt-no": 1, message: "OK", "certificate-verified": true };
  } else if (failed) {
    const temp = o.severity === "temporary";
    ev["delivery-status"] = {
      "attempt-no": 1,
      code: o.code ?? (temp ? 452 : 550),
      description: !temp && (o.code ?? 550) >= 600 ? (o.message ?? "") : "",
      message: o.message ?? (temp ? "4.2.2 The email account that you tried to reach is over quota." : "5.1.1 The email account that you tried to reach does not exist."),
      "session-seconds": temp ? 0.31 : 0.12,
      ...(temp ? { "retry-seconds": 600 } : {}),
    };
  } else if (kind === "opened" || kind === "clicked" || kind === "unsubscribed") {
    ev.ip = "203.0.113.24";
    ev.geolocation = { country: "US", region: "CA", city: "San Francisco" };
    ev["client-info"] = { "client-type": "browser", "client-os": "OS X", "device-type": "desktop", "client-name": "Safari", "user-agent": UA };
    if (kind === "clicked") ev.url = o.url ?? "https://example.com";
  }
  st.events.push(ev);
  if (st.events.length > MAX_EVENTS) st.events.splice(0, st.events.length - MAX_EVENTS);
  return ev;
}

/** The event as Mailgun shows it (without Lookalyke's bookkeeping). */
export const clean = (ev: MgEvent): Record<string, any> => {
  const { _d: _a, _m: _b, ...rest } = ev;
  return rest;
};

/** The `signature` block of a webhook body. */
export function signature(secret: string, at: number) {
  const timestamp = String(Math.floor(at / 1000));
  const token = randomHex(50);
  return { timestamp, token, signature: hmacHex(secret, timestamp + token) };
}

/** Which of Mailgun's webhook ids an event goes to. */
export const hookIdOf = (ev: MgEvent) => (ev.event === "failed" ? (ev.severity === "temporary" ? "temporary_fail" : "permanent_fail") : String(ev.event));

/**
 * Send one event as a webhook: to the URLs set up for it on its domain, and to the sandbox's own address. A webhook's
 * `event-data` is the event plus `account.id` and `domain.name`, which Mailgun adds so one address can tell whose it is.
 */
export function emitEvent(lk: Lk<any>, st: MailgunState, ev: MgEvent, msg: MgMessage): number {
  const id = hookIdOf(ev);
  const urls = st.hooks.filter((h) => h.domain === ev._d && h.id === id).flatMap((h) => h.urls);
  const payload = { signature: signature(lk.webhookSecret(), lk.now()), "event-data": { ...clean(ev), account: { id: accountId(lk) }, domain: { name: ev._d } } };
  const what = ev.event === "failed" ? `${ev.severity} failure` : String(ev.event);
  return lk.emit({ type: String(ev.event), payload, targets: urls.map((url) => ({ url })), sentence: `Sent the ${what} event to your app for "${shortSubject(msg.subject)}" to ${people(msg.to)}` }).length;
}

/* ---------- listing ---------- */

interface Query {
  filters: Record<string, string>;
  begin?: number;
  end?: number;
  ascending: boolean;
  limit: number;
  offset: number;
}

const FILTERS = ["event", "recipient", "from", "to", "subject", "message-id", "tags", "severity", "list", "attachment", "size", "recipients"];

function toSeconds(v: string | null | undefined): number | undefined {
  if (!v) return undefined;
  if (/^\d+(\.\d+)?$/.test(v)) return Number(v);
  const t = Date.parse(v);
  return Number.isNaN(t) ? undefined : t / 1000;
}

const encodeToken = (o: { o: number; f: Record<string, string>; b?: number; e?: number; a: boolean; l: number }) => Buffer.from(JSON.stringify(o)).toString("base64url");
const decodeToken = (s: string): { o: number; f: Record<string, string>; b?: number; e?: number; a: boolean; l: number } | null => {
  try {
    const v = JSON.parse(Buffer.from(s, "base64url").toString("utf8"));
    return v && typeof v === "object" && typeof v.o === "number" ? v : null;
  } catch {
    return null;
  }
};

function matches(ev: MgEvent, q: Query): boolean {
  const t = ev.timestamp as number;
  if (q.begin !== undefined && (q.ascending ? t < q.begin : t > q.begin)) return false;
  if (q.end !== undefined && (q.ascending ? t > q.end : t < q.end)) return false;
  for (const [k, want] of Object.entries(q.filters)) {
    if (k === "event") {
      const ok = want.split(/\s+OR\s+/i).map((x) => x.trim().toLowerCase());
      if (!ok.includes(String(ev.event).toLowerCase())) return false;
    } else if (k === "recipient") {
      if (String(ev.recipient).toLowerCase() !== want.toLowerCase()) return false;
    } else if (k === "from") {
      if (!String(ev.message?.headers?.from ?? "").toLowerCase().includes(want.toLowerCase())) return false;
    } else if (k === "to") {
      if (!String(ev.message?.headers?.to ?? ev.recipient).toLowerCase().includes(want.toLowerCase())) return false;
    } else if (k === "subject") {
      if (String(ev.message?.headers?.subject ?? "") !== want) return false;
    } else if (k === "message-id") {
      if (String(ev.message?.headers?.["message-id"] ?? "") !== want.replace(/^<|>$/g, "")) return false;
    } else if (k === "tags") {
      if (!(ev.tags ?? []).includes(want)) return false;
    } else if (k === "severity") {
      if (ev.severity !== want) return false;
    }
  }
  return true;
}

/** One page of a domain's events, in Mailgun's `{ items, paging }` shape. `token` is the opaque page id from an earlier `paging` link. */
export function listEvents(lk: Lk<any>, st: MailgunState, domain: string, params: URLSearchParams, token?: string | null) {
  let q: Query;
  const decoded = token ? decodeToken(token) : null;
  if (decoded) q = { filters: decoded.f, begin: decoded.b, end: decoded.e, ascending: decoded.a, limit: decoded.l, offset: decoded.o };
  else {
    const filters: Record<string, string> = {};
    for (const k of FILTERS) if (params.get(k)) filters[k] = params.get(k)!;
    const limit = Math.min(300, Math.max(1, Number.parseInt(params.get("limit") ?? "100", 10) || 100));
    q = { filters, begin: toSeconds(params.get("begin")), end: toSeconds(params.get("end")), ascending: /^(yes|true)$/i.test(params.get("ascending") ?? ""), limit, offset: 0 };
  }
  const all = st.events.filter((e) => e._d === domain && matches(e, q)).sort((a, b) => (q.ascending ? 1 : -1) * ((a.timestamp as number) - (b.timestamp as number)));
  const items = all.slice(q.offset, q.offset + q.limit).map(clean);
  const link = (offset: number) => `${lk.appUrl}/v3/${domain}/events/${encodeToken({ o: Math.max(0, offset), f: q.filters, b: q.begin, e: q.end, a: q.ascending, l: q.limit })}`;
  const lastOffset = Math.max(0, Math.floor((all.length - 1) / q.limit) * q.limit);
  return { items, paging: { next: link(q.offset + q.limit), previous: link(q.offset - q.limit), first: link(0), last: link(lastOffset) } };
}

/* ---------- statistics ---------- */

const DAY = 86_400_000;

/** `duration=7d`, `1m` (a month), `12h`: how far back from `end`. */
function durationMs(v: string | null): number | null {
  const m = /^(\d+)([hdm])$/i.exec(v ?? "");
  if (!m) return null;
  const n = Number(m[1]);
  return m[2]!.toLowerCase() === "h" ? n * 3_600_000 : m[2]!.toLowerCase() === "d" ? n * DAY : n * 30 * DAY;
}

const bucketStart = (ms: number, resolution: string) => {
  const d = new Date(ms);
  if (resolution === "hour") return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), d.getUTCHours());
  if (resolution === "month") return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
};
const nextBucket = (ms: number, resolution: string) => {
  const d = new Date(ms);
  if (resolution === "hour") return ms + 3_600_000;
  if (resolution === "month") return Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1);
  return ms + DAY;
};

const utc = (ms: number) => rfc(ms).replace("GMT", "UTC");

/** `GET /v3/:domain/stats/total` (or the account-wide one with `domain` null). Only the events you asked for are in each bucket. */
export function totals(lk: Lk<any>, st: MailgunState, domain: string | null, params: URLSearchParams): { error: string } | { body: Record<string, unknown> } {
  const wanted = params.getAll("event").flatMap((e) => e.split(",")).map((e) => e.trim()).filter(Boolean);
  if (!wanted.length) return { error: "Missing required parameter: event" };
  const known = ["accepted", "delivered", "failed", "opened", "clicked", "unsubscribed", "complained", "stored"];
  const bad = wanted.find((e) => !known.includes(e));
  if (bad) return { error: `Invalid event type: ${bad}` };
  const resolution = ["hour", "day", "month"].includes(params.get("resolution") ?? "") ? params.get("resolution")! : "day";
  const now = lk.now();
  const end = toSeconds(params.get("end")) !== undefined ? toSeconds(params.get("end"))! * 1000 : now;
  const dur = durationMs(params.get("duration"));
  const start = toSeconds(params.get("start")) !== undefined ? toSeconds(params.get("start"))! * 1000 : dur !== null ? end - dur : end - 7 * DAY;
  const buckets: number[] = [];
  for (let t = bucketStart(start, resolution); t <= end && buckets.length < 1000; t = nextBucket(t, resolution)) buckets.push(t);
  const events = st.events.filter((e) => (domain === null || e._d === domain) && (e.timestamp as number) * 1000 >= start && (e.timestamp as number) * 1000 <= end);
  const stats = buckets.map((b) => {
    const to = nextBucket(b, resolution);
    const inside = events.filter((e) => (e.timestamp as number) * 1000 >= b && (e.timestamp as number) * 1000 < to);
    const count = (kind: string, pick?: (e: MgEvent) => boolean) => inside.filter((e) => e.event === kind && (!pick || pick(e))).length;
    const row: Record<string, unknown> = { time: utc(b) };
    for (const kind of wanted) {
      if (kind === "accepted") row.accepted = { incoming: 0, outgoing: count("accepted"), total: count("accepted") };
      // Mail to a recipient's server goes out over SMTP; `http` counts deliveries to a route's URL and `optimized` ones
      // held for send-time optimization, neither of which this fake does.
      else if (kind === "delivered") row.delivered = { smtp: count("delivered"), http: 0, optimized: 0, total: count("delivered") };
      else if (kind === "failed") {
        const perm = (reason: string) => count("failed", (e) => e.severity === "permanent" && e.reason === reason);
        const permanent = { "suppress-bounce": perm("suppress-bounce"), "suppress-unsubscribe": perm("suppress-unsubscribe"), "suppress-complaint": perm("suppress-complaint"), bounce: perm("bounce"), "delayed-bounce": 0, webhook: 0, optimized: 0, total: count("failed", (e) => e.severity === "permanent") };
        row.failed = { temporary: { espblock: 0, total: count("failed", (e) => e.severity === "temporary") }, permanent };
      } else if (kind === "stored") row.stored = { total: count("accepted") };
      else row[kind] = { total: count(kind) };
    }
    return row;
  });
  return { body: { description: "", end: utc(end), resolution, start: utc(start), stats } };
}
