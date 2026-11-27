/**
 * The Logs API: `POST /v1/analytics/logs`, Mailgun's replacement for the deprecated Events API (mailgun.js: `mg.logs.list`;
 * its `events.get` now warns to use this instead). It reads the same event log, for the whole account rather than one
 * domain, and shapes each entry a little differently: the time is `@timestamp` (ISO 8601), the domain is `domain.name`,
 * the account is `account.id`, `storage.url` is a list, and `user-variables` is a JSON string.
 *
 * The request is JSON: `start` and `end` (RFC 2822; the last day by default), `duration` ("1d", "2h": counted back from
 * `end`, and it wins over `start`), `events`, `filter: { AND: [{ attribute, comparator, values: [{ label, value }] }] }`,
 * `include_totals`, and `pagination: { sort: "timestamp:asc" | "timestamp:desc", token, limit }` (100 at most).
 * The answer is `{ start, end, items, pagination: { previous, next, first, last, total }, aggregates }`, where the
 * pagination values are tokens to send back as `pagination.token` with the same query.
 *
 * Not here: `metric_events` (ignored) and filters on things this fake doesn't record (ip pool, country, device, bot, ...).
 */
import type { FakeApp, Lk } from "../../define-app.js";
import { lkOf } from "../../define-app.js";
import { accountId, type MailgunState, type MgEvent } from "./state.js";
import { problemBody } from "./util.js";

/** The events the Logs API takes in `events` (Mailgun's list). */
const LOG_EVENTS = ["accepted", "delivered", "failed", "opened", "unique_opened", "clicked", "unique_clicked", "unsubscribed", "complained", "rejected", "stored", "email_validation", "list_uploaded", "list_member_uploaded", "list_member_upload_error", "trapped"];

/** The filter attributes Mailgun takes. The ones with a reader are the ones this fake can answer. */
const ATTRIBUTES = ["id", "domain", "ip", "ip_pool", "recipient_domain", "recipient_provider", "country", "bot", "device", "subaccount", "event", "attachment_filename", "from", "message_id", "subject", "mailing_list_address", "to", "size", "recipient", "tag", "severity", "user_variables", "delivered_at", "delivery_status_code", "delivery_status_bounce_type", "delivery_status_message", "is_routed", "i_classification_rule_id", "i_classification_group_id", "recipients"];

const READERS: Record<string, (ev: MgEvent) => unknown[]> = {
  id: (ev) => [ev.id],
  domain: (ev) => [ev._d],
  event: (ev) => [ev.event],
  recipient: (ev) => [ev.recipient],
  recipient_domain: (ev) => [ev["recipient-domain"]],
  from: (ev) => [ev.message?.headers?.from],
  to: (ev) => [ev.message?.headers?.to],
  subject: (ev) => [ev.message?.headers?.subject],
  message_id: (ev) => [ev.message?.headers?.["message-id"]],
  attachment_filename: (ev) => (ev.message?.attachments ?? []).map((a: { filename?: string }) => a.filename),
  tag: (ev) => ev.tags ?? [],
  severity: (ev) => [ev.severity],
  delivery_status_code: (ev) => [ev["delivery-status"]?.code],
  delivery_status_message: (ev) => [ev["delivery-status"]?.message],
  is_routed: (ev) => [ev.flags?.["is-routed"]],
};

const COMPARATORS = ["=", "!=", "contains", "not contains"];

interface Predicate {
  attribute: string;
  comparator: string;
  values: string[];
}

interface LogsQuery {
  start: number;
  end: number;
  events: string[] | null;
  predicates: Predicate[];
  ascending: boolean;
  limit: number;
  offset: number;
  totals: boolean;
}

const DAY = 86_400_000;
const MAX_LIMIT = 100;

/** "Mon, 08 Jul 2024 00:00:00 -0000": how the Logs API writes `start` and `end`. */
const rfc2822 = (ms: number) => `${new Date(ms).toUTCString().slice(0, 25)} -0000`;

const encodeToken = (offset: number) => Buffer.from(JSON.stringify({ o: Math.max(0, offset) })).toString("base64url");
const decodeToken = (token: string): number | null => {
  try {
    const v = JSON.parse(Buffer.from(token, "base64url").toString("utf8"));
    return v && typeof v.o === "number" && Number.isInteger(v.o) && v.o >= 0 ? v.o : null;
  } catch {
    return null;
  }
};

/** A date the request gave: nothing (not given, or the empty string mailgun.js sends for a missing `end`), a time, or NaN. */
const dateOf = (v: unknown): number | undefined => (v === undefined || v === null || v === "" ? undefined : typeof v === "string" ? Date.parse(v) : Number.NaN);

/** Read the request, or say what is wrong with it. */
function readQuery(b: Record<string, any>, now: number): LogsQuery | { error: string } {
  const endGiven = dateOf(b.end);
  const startGiven = dateOf(b.start);
  if (Number.isNaN(endGiven)) return { error: "end: must be a date in RFC 2822 format" };
  if (Number.isNaN(startGiven)) return { error: "start: must be a date in RFC 2822 format" };
  const end = endGiven ?? now;
  let start = startGiven ?? end - DAY;
  if (b.duration !== undefined && b.duration !== null && b.duration !== "") {
    const m = /^(\d+)([hd])$/.exec(String(b.duration));
    if (!m) return { error: "duration: must look like '1d' or '2h'" };
    start = end - Number(m[1]) * (m[2] === "h" ? 3_600_000 : DAY);
  }
  if (start > end) return { error: "start: must be before end" };

  let events: string[] | null = null;
  if (b.events !== undefined && b.events !== null) {
    if (!Array.isArray(b.events) || b.events.some((e: unknown) => typeof e !== "string")) return { error: "events: must be a list of event names" };
    const unknown = (b.events as string[]).find((e) => !LOG_EVENTS.includes(e));
    if (unknown) return { error: `events: ${unknown} is not an event. Use ${LOG_EVENTS.slice(0, 8).join(", ")}, ...` };
    if (b.events.length) events = b.events;
  }

  const predicates: Predicate[] = [];
  if (b.filter !== undefined && b.filter !== null) {
    if (!b.filter || typeof b.filter !== "object" || !Array.isArray(b.filter.AND)) return { error: "filter: must be { AND: [...] }" };
    for (const p of b.filter.AND as any[]) {
      if (!p || typeof p !== "object" || typeof p.attribute !== "string" || typeof p.comparator !== "string" || !Array.isArray(p.values)) return { error: "filter: each condition needs attribute, comparator and values" };
      if (!ATTRIBUTES.includes(p.attribute)) return { error: `filter: ${p.attribute} is not an attribute` };
      if (!READERS[p.attribute]) return { error: `filter: this fake can't filter logs by ${p.attribute} (it can by ${Object.keys(READERS).join(", ")})` };
      if (!COMPARATORS.includes(p.comparator)) return { error: `filter: ${p.comparator} is not a comparator. Use ${COMPARATORS.join(", ")}` };
      predicates.push({ attribute: p.attribute, comparator: p.comparator, values: p.values.map((v: any) => String(v?.value ?? v ?? "").toLowerCase()) });
    }
  }

  const page = b.pagination && typeof b.pagination === "object" ? b.pagination : {};
  const sort = page.sort === undefined || page.sort === null || page.sort === "" ? "timestamp:desc" : String(page.sort);
  if (!/^timestamp(:(asc|desc))?$/.test(sort)) return { error: "pagination.sort: must be timestamp:asc or timestamp:desc" };
  let limit = MAX_LIMIT;
  if (page.limit !== undefined && page.limit !== null) {
    if (!Number.isInteger(page.limit) || page.limit < 1) return { error: "pagination.limit: must be a whole number, 1 or more" };
    limit = Math.min(MAX_LIMIT, page.limit); // "100 max"
  }
  let offset = 0;
  if (page.token !== undefined && page.token !== null && page.token !== "") {
    const o = typeof page.token === "string" ? decodeToken(page.token) : null;
    if (o === null) return { error: "pagination.token: not a token this list gave out" };
    offset = o;
  }
  return { start, end, events, predicates, ascending: sort === "timestamp:asc", limit, offset, totals: b.include_totals === true };
}

function holds(ev: MgEvent, p: Predicate): boolean {
  const have = READERS[p.attribute]!(ev).filter((x) => x !== undefined && x !== null).map((x) => String(x).toLowerCase());
  const equal = p.values.some((v) => have.includes(v));
  const contains = p.values.some((v) => have.some((h) => h.includes(v)));
  return p.comparator === "=" ? equal : p.comparator === "!=" ? !equal : p.comparator === "contains" ? contains : !contains;
}

/** One entry of the event log, as the Logs API shows it. */
export function logItem(lk: Lk<any>, ev: MgEvent): Record<string, unknown> {
  const { _d, _m: _message, id, event, timestamp, flags, storage, "user-variables": vars, ...rest } = ev;
  return {
    id,
    event,
    "@timestamp": new Date(Math.round((timestamp as number) * 1000)).toISOString(),
    account: { id: accountId(lk) },
    domain: { name: _d },
    ...rest,
    ...(flags ? { flags: { "is-authenticated": !!flags["is-authenticated"], "is-system-test": !!flags["is-system-test"], "is-routed": !!flags["is-routed"], "is-test-mode": !!flags["is-test-mode"], "is-delayed-bounce": false, "is-callback": false, "is-webhook": false } } : {}),
    ...(storage ? { storage: { key: storage.key, url: [storage.url] } } : {}),
    "user-variables": JSON.stringify(vars ?? {}),
  };
}

export function registerLogs(app: FakeApp) {
  app.post("/v1/analytics/logs", async (c) => {
    const lk = lkOf<MailgunState>(c);
    let body: unknown = {};
    const raw = await c.req.text();
    if (raw.trim()) {
      try {
        body = JSON.parse(raw);
      } catch {
        body = null;
      }
    }
    const q = body && typeof body === "object" && !Array.isArray(body) ? readQuery(body as Record<string, any>, lk.now()) : { error: "The request body must be a JSON object" };
    if ("error" in q) {
      lk.note({ sentence: `Mailgun turned down a logs query: ${q.error}`, title: "List logs", attention: /this fake can't/.test(q.error) });
      return problemBody(c, 400, q.error);
    }
    const all = lk.state.events
      .filter((ev) => {
        const t = (ev.timestamp as number) * 1000;
        return t >= q.start && t <= q.end && (!q.events || q.events.includes(String(ev.event))) && q.predicates.every((p) => holds(ev, p));
      })
      .map((ev, i) => ({ ev, i }))
      .sort((a, b) => (q.ascending ? 1 : -1) * ((a.ev.timestamp as number) - (b.ev.timestamp as number) || a.i - b.i))
      .map(({ ev }) => ev);
    const items = all.slice(q.offset, q.offset + q.limit).map((ev) => logItem(lk, ev));
    const lastOffset = Math.max(0, Math.floor((all.length - 1) / q.limit) * q.limit);
    const pagination: Record<string, unknown> = {
      ...(q.offset > 0 ? { previous: encodeToken(q.offset - q.limit) } : {}),
      ...(q.offset + q.limit < all.length ? { next: encodeToken(q.offset + q.limit) } : {}),
      first: encodeToken(0),
      last: encodeToken(lastOffset),
      ...(q.totals ? { total: all.length } : {}),
    };
    const what = q.events ? ` (${q.events.join(", ")})` : "";
    lk.note({ sentence: `Read ${items.length} of ${all.length} log ${all.length === 1 ? "entry" : "entries"}${what}`, title: "List logs" });
    return c.json({ start: rfc2822(q.start), end: rfc2822(q.end), items, pagination, aggregates: {} });
  });
}
