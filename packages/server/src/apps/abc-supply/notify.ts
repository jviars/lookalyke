/**
 * The Notification API: register a webhook and ABC posts the order to it every time something on the order changes.
 *
 *   POST   /api/notification/v2/webhooks        { name, type: "ORDER", events: ["ORDER_UPDATE"], url }
 *                                               -> { id, name, secret, status: "REGISTERED", links: { self } }
 *   GET    /api/notification/v2/webhooks        every webhook (404 when there are none)
 *   GET    /api/notification/v2/webhooks/:id
 *   PATCH  /api/notification/v2/webhooks/:id    change name, events or url
 *   DELETE /api/notification/v2/webhooks/:id    -> { message: "Webhook id: ... is successfully Un-registered from the Partner Registry" }
 *
 * (apidocs.abcsupply.com/register-webhook, /get-webhooks, /get-webhook, /update-webhook, /unregister-webhook.)
 *
 * ABC does not sign its webhooks. Registering gives back a `secret`, and "this secret appears in the Authorization
 * header of every Order Update Event sent to the webhook endpoint": the app compares the header with what it stored.
 * "A maximum of five webhooks can be registered with an application."
 *
 * The event itself is built in orders.ts (it is the order, as Get Order shows it). ORDER_INVOICED can be registered
 * for but is never sent: the fake has no invoices.
 */
import { randomUUID } from "node:crypto";
import { json, lkOf, type FakeApp, type FakeContext, type Lk } from "../../define-app.js";
import { need } from "./oauth.js";
import type { AbcState, WebhookRec } from "./state.js";
import { abcError, isObj, iso, jsonBody, Problems, str, say } from "./util.js";

const MAX_WEBHOOKS = 5;
/** ORDER_STATUS is not in ABC's field tables, but its own Get Webhooks example lists it ("ORDER_STATUS,ORDER_UPDATE"); it is taken as the same thing. */
export const WEBHOOK_EVENTS = ["ORDER_UPDATE", "ORDER_INVOICED", "ORDER_STATUS"];
const BASE = "/api/notification/v2/webhooks";

/** The secret ABC hands back: base64 of an id, the time and a number. */
const newSecret = (now: number) => Buffer.from(`${randomUUID()}-${iso(now)}-${String(100000 + Math.floor(Math.random() * 900000))}`).toString("base64");
const hostOf = (url: string) => {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
};

const registered = (lk: Lk<AbcState>, w: WebhookRec) => ({ id: w.id, name: w.name, secret: w.secret, status: "REGISTERED", links: { self: `${lk.appUrl}${BASE}/${w.id}` } });
/** Reading one back: the events come as one comma-joined string named `event`. */
const shown = (w: WebhookRec) => ({ id: w.id, name: w.name, secret: w.secret, type: w.type, event: w.events.join(","), url: w.url, status: "REGISTERED", activeSince: iso(w.activeSince) });

/** Reads name, type, events and url. For a PATCH only what was sent is checked. */
function readWebhook(body: Record<string, any>, partial: boolean): { fields: Partial<Pick<WebhookRec, "name" | "type" | "events" | "url">> } | { error: Response } {
  const problems = new Problems();
  const out: Partial<Pick<WebhookRec, "name" | "type" | "events" | "url">> = {};
  if (body.name !== undefined || !partial) {
    out.name = str(body.name);
    if (!out.name) problems.add("name", "is required");
  }
  if (body.type !== undefined || !partial) {
    out.type = str(body.type);
    if (out.type !== "ORDER") problems.add("type", "must be ORDER, the only webhook type there is");
  }
  if (body.events !== undefined || !partial) {
    const events = Array.isArray(body.events) ? body.events.map((e: unknown) => str(e)) : [];
    if (!events.length) problems.add("events", "must list at least one event, like [\"ORDER_UPDATE\"]");
    else if (events.some((e: string) => !WEBHOOK_EVENTS.includes(e))) problems.add("events", "may hold ORDER_UPDATE and ORDER_INVOICED");
    out.events = [...new Set<string>(events)];
  }
  if (body.url !== undefined || !partial) {
    out.url = str(body.url);
    let ok = false;
    try {
      ok = /^https?:$/.test(new URL(out.url).protocol);
    } catch {
      /* not an address */
    }
    if (!ok) problems.add("url", "must be a web address your app answers at");
  }
  return problems.any ? { error: problems.response() } : { fields: out };
}

const missing = (id: string) => abcError(404, `The webhook with the ID ${id} was not found.`, [{ field: "webhookId", message: "not found" }]);

async function register(c: FakeContext): Promise<Response> {
  const lk = lkOf<AbcState>(c);
  const denied = need(c, "notification.write");
  if (denied) return denied;
  const read = await jsonBody(c);
  if ("error" in read) return read.error;
  const got = readWebhook(read.body, false);
  if ("error" in got) return got.error;
  const st = lk.state;
  if (st.webhooks.length >= MAX_WEBHOOKS) {
    say(lk, { sentence: "ABC Supply turned down a sixth webhook", title: "Register a webhook", attention: true, why: { text: "An application can have five webhooks. Unregister one first (DELETE /api/notification/v2/webhooks/{id}).", linkLabel: "See Saved data", to: "/services/abc-supply" } });
    return abcError(400, "A maximum of five webhooks can be registered with an application.", [{ field: "webhooks", message: "five are registered already" }]);
  }
  const now = lk.now();
  const w: WebhookRec = { id: randomUUID(), name: got.fields.name!, type: got.fields.type!, events: got.fields.events!, url: got.fields.url!, secret: newSecret(now), activeSince: now };
  st.webhooks.push(w);
  say(lk, { sentence: `Registered ${hostOf(w.url)} for ABC Supply ${w.events.join(", ")} webhooks`, title: "Register a webhook" });
  return json(registered(lk, w));
}

function list(c: FakeContext): Response {
  const lk = lkOf<AbcState>(c);
  const denied = need(c, "notification.read");
  if (denied) return denied;
  const hooks = lk.state.webhooks;
  say(lk, { sentence: `Listed the ABC Supply webhooks (${hooks.length})`, title: "List webhooks" });
  // 404: "No webhooks are registered for the application."
  if (!hooks.length) return abcError(404, "No webhooks are registered for the application.");
  return json(hooks.map(shown));
}

function getOne(c: FakeContext): Response {
  const lk = lkOf<AbcState>(c);
  const denied = need(c, "notification.read");
  if (denied) return denied;
  const id = c.req.param("id") ?? "";
  const w = lk.state.webhooks.find((x) => x.id === id);
  if (!w) return missing(id);
  say(lk, { sentence: `Read the ABC Supply webhook “${w.name}”`, title: "Read a webhook" });
  return json(shown(w));
}

async function update(c: FakeContext): Promise<Response> {
  const lk = lkOf<AbcState>(c);
  const denied = need(c, "notification.write");
  if (denied) return denied;
  const id = c.req.param("id") ?? "";
  const w = lk.state.webhooks.find((x) => x.id === id);
  if (!w) return missing(id);
  const read = await jsonBody(c);
  if ("error" in read) return read.error;
  const got = readWebhook(isObj(read.body) ? read.body : {}, true);
  if ("error" in got) return got.error;
  Object.assign(w, got.fields);
  say(lk, { sentence: `Changed the ABC Supply webhook “${w.name}” (${hostOf(w.url)}, ${w.events.join(", ")})`, title: "Change a webhook" });
  return json(registered(lk, w));
}

function unregister(c: FakeContext): Response {
  const lk = lkOf<AbcState>(c);
  const denied = need(c, "notification.write");
  if (denied) return denied;
  const id = c.req.param("id") ?? "";
  const st = lk.state;
  const w = st.webhooks.find((x) => x.id === id);
  if (!w) return missing(id);
  st.webhooks = st.webhooks.filter((x) => x.id !== id);
  say(lk, { sentence: `Unregistered the ABC Supply webhook “${w.name}”`, title: "Unregister a webhook" });
  return json({ message: `Webhook id: ${id} is successfully Un-registered from the Partner Registry` });
}

export function mountNotify(app: FakeApp) {
  app.post(BASE, register);
  app.get(BASE, list);
  app.get(`${BASE}/:id`, getOne);
  app.patch(`${BASE}/:id`, update);
  app.delete(`${BASE}/:id`, unregister);
}

/**
 * Posts an Order Update Event to every webhook registered for it, each with its own secret in the Authorization header
 * (the app's `sign`), and to the sandbox's "Webhooks go to" address if one is set and isn't registered already (there
 * the header is the sandbox's signing secret for ABC Supply). Returns how many were queued.
 */
export function sendOrderUpdate(lk: Lk<AbcState>, payload: unknown, sentence: string): number {
  const hooks = (lk.state.webhooks ?? []).filter((w) => w.events.includes("ORDER_UPDATE") || w.events.includes("ORDER_STATUS"));
  let sent = 0;
  if (hooks.length) sent += lk.emit({ type: "ORDER_UPDATE", payload, targets: hooks.map((w) => ({ url: w.url, secret: w.secret })), onlyTargets: true, sentence }).length;
  const target = lk.webhookTarget();
  if (target && !hooks.some((w) => w.url === target)) sent += lk.emit({ type: "ORDER_UPDATE", payload, sentence }).length;
  return sent;
}
