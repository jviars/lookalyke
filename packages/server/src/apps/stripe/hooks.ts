/**
 * Events and webhooks. Every change a real Stripe account would announce is an event here: it is saved (so
 * `GET /v1/events` lists it), sent to each webhook endpoint that asked for it, signed with that endpoint's own secret,
 * and sent to the sandbox's "webhooks go to" address, signed with the sandbox's signing secret.
 *
 * `Stripe-Signature: t=<seconds>,v1=<hex HMAC-SHA256 of "<t>.<body>">`, so `stripe.webhooks.constructEvent` accepts them.
 */
import crypto from "node:crypto";
import type { FakeApp, Lk, SignArgs } from "../../define-app.js";
import { accountName, invNo, show, showList, who } from "./render.js";
import { route } from "./routes.js";
import type { Rec, StripeState } from "./state.js";
import { API_VERSION, arr, atVersion, bad, bool, byId, clean, expandOf, listOf, meta, money, need, newId, noSuch, params, pid, reqInfo, secs, signingSecret, stamp, str } from "./util.js";

/** The events this fake sends (the Webhooks tab's filter). */
export const STRIPE_EVENTS = [
  "customer.created",
  "customer.updated",
  "customer.deleted",
  "payment_method.attached",
  "payment_method.detached",
  "setup_intent.created",
  "setup_intent.succeeded",
  "setup_intent.setup_failed",
  "setup_intent.canceled",
  "payment_intent.created",
  "payment_intent.succeeded",
  "payment_intent.payment_failed",
  "payment_intent.amount_capturable_updated",
  "payment_intent.canceled",
  "charge.succeeded",
  "charge.failed",
  "charge.captured",
  "charge.refunded",
  "charge.updated",
  "refund.created",
  "product.created",
  "product.updated",
  "product.deleted",
  "price.created",
  "price.updated",
  "invoice.created",
  "invoice.finalized",
  "invoice.updated",
  "invoice.sent",
  "invoice.paid",
  "invoice.payment_succeeded",
  "invoice.payment_failed",
  "invoice.voided",
  "invoice.marked_uncollectible",
  "invoice.deleted",
  "invoiceitem.created",
  "invoiceitem.updated",
  "invoiceitem.deleted",
  "customer.subscription.created",
  "customer.subscription.updated",
  "customer.subscription.deleted",
  "checkout.session.completed",
  "checkout.session.expired",
  "payout.created",
  "payout.paid",
  "payout.canceled",
  "transfer.created",
  "transfer.updated",
  "transfer.reversed",
  "account.updated",
];

const MAX_EVENTS = 300;

let mutedDepth = 0;
/** Seeds build history with the normal flows; nothing they do is announced, saved as an event, or sent. */
export function muted<T>(fn: () => T): T {
  mutedDepth++;
  try {
    return fn();
  } finally {
    mutedDepth--;
  }
}

/** What changed, for `data.previous_attributes` on an `.updated` event: the old value of every top-level field that differs. */
export function changed(before: Rec, after: Rec): Rec {
  const prev: Rec = {};
  for (const k of Object.keys(after)) {
    if (k.startsWith("_")) continue;
    if (JSON.stringify(before[k]) !== JSON.stringify(after[k])) prev[k] = before[k] === undefined ? null : before[k];
  }
  return prev;
}

function aboutEvent(lk: Lk<StripeState>, type: string, o: Rec): string {
  const st = lk.state;
  const amount = (a: number, c: string) => money(a, c);
  switch (o.object) {
    case "invoice":
      return `${type} for invoice ${invNo(o)}, ${who(st, o.customer)}, ${amount(o.amount_due ?? o.total ?? 0, o.currency)}`;
    case "payment_intent":
      return `${type} for a ${amount(o.amount, o.currency)} payment${o.customer ? `, ${who(st, o.customer)}` : ""}`;
    case "charge":
      return `${type} for a ${amount(o.amount, o.currency)} charge${o.customer ? `, ${who(st, o.customer)}` : ""}`;
    case "customer":
      return `${type} for ${o.name || o.email || o.id}`;
    case "payout":
      return `${type} for ${amount(o.amount, o.currency)} to the bank ending ${st.account.bank.last4}`;
    case "refund":
      return `${type} for ${amount(o.amount, o.currency)}`;
    case "subscription":
      return `${type} for ${who(st, o.customer)}`;
    case "payment_method":
      return `${type} for card ending ${o.card?.last4 ?? "?"}${o.customer ? `, ${who(st, o.customer)}` : ""}`;
    case "setup_intent":
      return `${type}${o.customer ? ` for ${who(st, o.customer)}` : ""}`;
    case "product":
      return `${type} for ${o.name}`;
    case "transfer":
      return `${type} for ${amount(o.amount, o.currency)} to ${accountName(byId(st.accounts, o.destination), o.destination)}`;
    case "account":
      return `${type} for ${accountName(o)}`;
    case "checkout.session":
      return `${type} for ${money(o.amount_total ?? 0, o.currency ?? "usd")}${o.customer ? `, ${who(st, o.customer)}` : ""}`;
    default:
      return type;
  }
}

/**
 * Announce something. `object` is the stored record (it is shown as the API shows it, as of now). The event is saved
 * and sent; the delivery's own signing secret comes from the endpoint it goes to.
 *
 * Which API version an event is written in (docs.stripe.com/webhooks, "API versioning"): the account's, whatever
 * `Stripe-Version` the request that caused it named ("the Event object generated and sent to your destination is still
 * based on the [account's] API version"); and for a webhook endpoint made with an `api_version` of its own, that one
 * ("The Event sent to the destination is structured for the event destination's specified version"). The account here
 * is on the newest version.
 */
export function emitEvent(lk: Lk<StripeState>, type: string, object: Rec, o: { previous?: Rec } = {}): Rec {
  const st = lk.state;
  if (mutedDepth) return { id: "", type } as Rec;
  const info = reqInfo(lk);
  const targets = st.endpoints.filter((e) => e.status === "enabled" && ((e.enabled_events as string[]).includes("*") || (e.enabled_events as string[]).includes(type)));
  const pending = targets.length + (lk.webhookTarget() ? 1 : 0);
  const dataAt = (version: string): Rec => {
    const data: Rec = { object: atVersion(lk, version, () => show(lk, object)) };
    if (o.previous && Object.keys(o.previous).length) data.previous_attributes = o.previous;
    return data;
  };
  const data = dataAt(API_VERSION);
  const event: Rec = stamp(st, {
    id: newId("evt"),
    object: "event",
    api_version: API_VERSION,
    created: secs(lk.now()),
    data,
    livemode: false,
    pending_webhooks: pending,
    request: { id: info.requestId || null, idempotency_key: info.idempotencyKey },
    type,
  });
  st.events.push(event);
  if (st.events.length > MAX_EVENTS) st.events.splice(0, st.events.length - MAX_EVENTS);
  const sentence = `Sent ${aboutEvent(lk, type, data.object)}`;
  const versionOf = (e: Rec): string => (typeof e.api_version === "string" && e.api_version ? e.api_version : API_VERSION);
  const to = (list: Rec[]) => list.map((e) => ({ url: e.url as string, secret: e._secret as string }));
  // The sandbox's own address and the endpoints on the account's version get the event as it was saved...
  lk.emit({ type, payload: clean(event), targets: to(targets.filter((e) => versionOf(e) === API_VERSION)), sentence });
  // ...and an endpoint pinned to another version gets the same event written in that version.
  for (const version of new Set(targets.map(versionOf))) {
    if (version === API_VERSION) continue;
    lk.emit({ type, payload: { ...clean(event), api_version: version, data: dataAt(version) }, targets: to(targets.filter((e) => versionOf(e) === version)), onlyTargets: true, sentence });
  }
  return event;
}

/** `Stripe-Signature`, as Stripe computes it. */
export function signStripe({ secret, body, timestamp }: SignArgs): Record<string, string> {
  const v1 = crypto.createHmac("sha256", secret).update(`${timestamp}.${body}`, "utf8").digest("hex");
  return { "Stripe-Signature": `t=${timestamp},v1=${v1}`, "X-Stripe-Event-Delivery": "1" };
}

/* ------------------------------------------------------------------ */
/* Routes: webhook endpoints and events                                */
/* ------------------------------------------------------------------ */

function checkUrl(v: unknown): string {
  const url = need(str(v, "url"), "url") as string;
  try {
    const u = new URL(url);
    if (u.protocol !== "http:" && u.protocol !== "https:") throw new Error("scheme");
    return url;
  } catch {
    return bad(`Invalid URL: ${url}`, "url", "url_invalid");
  }
}

function eventTypes(v: unknown): string[] {
  const list = arr(v).map(String);
  if (!list.length) return bad("Missing required param: enabled_events.", "enabled_events", "parameter_missing");
  for (const t of list) if (t !== "*" && !/^[a-z0-9_.]+$/.test(t)) bad(`Invalid event type: ${t}`, "enabled_events");
  return [...new Set(list)];
}

function endpointOut(rec: Rec, withSecret: boolean): Rec {
  const o = clean(rec);
  if (withSecret) o.secret = rec._secret;
  return o;
}

export function mountWebhookRoutes(app: FakeApp) {
  const r = route(app);

  r.post("/v1/webhook_endpoints", async (c, lk) => {
    const p = await params(c);
    const url = checkUrl(p.url);
    const events = eventTypes(p.enabled_events);
    const st = lk.state;
    const ep: Rec = stamp(st, {
      id: newId("we"),
      object: "webhook_endpoint",
      api_version: str(p.api_version, "api_version") ?? null,
      application: null,
      created: secs(lk.now()),
      description: str(p.description, "description") ?? null,
      enabled_events: events,
      livemode: false,
      metadata: meta(p.metadata) ?? {},
      status: "enabled",
      url,
      _secret: signingSecret(),
    });
    st.endpoints.push(ep);
    lk.note({ sentence: `Added a webhook endpoint for ${events.length === 1 && events[0] === "*" ? "every event" : `${events.length} ${events.length === 1 ? "event" : "events"}`} sending to ${hostOf(url)}`, title: "Add webhook endpoint" });
    return Response.json(endpointOut(ep, true));
  });

  r.get("/v1/webhook_endpoints/:id", async (c, lk) => {
    const ep = byId(lk.state.endpoints, pid(c)) ?? noSuch("webhook endpoint", pid(c));
    return Response.json(endpointOut(ep, false));
  });

  r.post("/v1/webhook_endpoints/:id", async (c, lk) => {
    const ep = byId(lk.state.endpoints, pid(c)) ?? noSuch("webhook endpoint", pid(c));
    const p = await params(c);
    const url = p.url !== undefined ? checkUrl(p.url) : undefined;
    const events = p.enabled_events !== undefined ? eventTypes(p.enabled_events) : undefined;
    if (url) ep.url = url;
    if (events) ep.enabled_events = events;
    if (p.description !== undefined) ep.description = str(p.description, "description") ?? null;
    if (p.metadata !== undefined) ep.metadata = meta(p.metadata, ep.metadata) ?? ep.metadata;
    const disabled = bool(p.disabled);
    if (disabled !== undefined) ep.status = disabled ? "disabled" : "enabled";
    lk.note({ sentence: `Changed the webhook endpoint sending to ${hostOf(ep.url)}`, title: "Change webhook endpoint" });
    return Response.json(endpointOut(ep, false));
  });

  r.delete("/v1/webhook_endpoints/:id", async (c, lk) => {
    const st = lk.state;
    const ep = byId(st.endpoints, pid(c)) ?? noSuch("webhook endpoint", pid(c));
    st.endpoints = st.endpoints.filter((e) => e.id !== ep.id);
    lk.note({ sentence: `Removed the webhook endpoint sending to ${hostOf(ep.url)}`, title: "Remove webhook endpoint" });
    return Response.json({ id: ep.id, object: "webhook_endpoint", deleted: true });
  });

  r.get("/v1/webhook_endpoints", async (c, lk) => {
    const p = await params(c);
    const list = listOf(lk.state.endpoints, p, { url: "/v1/webhook_endpoints", resource: "webhook endpoint" }, (e) => endpointOut(e, false));
    return Response.json(list);
  });

  /* ----- events ----- */

  r.get("/v1/events/:id", async (c, lk) => {
    const id = pid(c);
    const e = byId(lk.state.events, id) ?? noSuch("event", id);
    const p = await params(c);
    return Response.json(show(lk, e, expandOf(p)));
  });

  r.get("/v1/events", async (c, lk) => {
    const p = await params(c);
    const types = [...arr(p.types), ...(typeof p.type === "string" ? [p.type] : [])].map(String);
    const match = (t: string) => !types.length || types.some((x) => (x.endsWith(".*") ? t.startsWith(x.slice(0, -1)) : x === t));
    const rows = lk.state.events.filter((e) => match(e.type));
    const list = listOf(rows, p, { url: "/v1/events", resource: "event" });
    return Response.json(showList(lk, list, expandOf(p)));
  });
}

const hostOf = (u: string) => {
  try {
    return new URL(u).host;
  } catch {
    return u;
  }
};

