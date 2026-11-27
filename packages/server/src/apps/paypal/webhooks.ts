/**
 * PayPal webhooks.
 *
 * The management API (`/v1/notifications/webhooks`) keeps registered webhooks in the app's state. An event goes to every
 * registered webhook that asked for it, and to the sandbox's own "webhooks go to" address. Each delivery carries
 * PayPal's five headers (PAYPAL-TRANSMISSION-ID, -TIME, -SIG, PAYPAL-CERT-URL, PAYPAL-AUTH-ALGO) and is signed for the
 * webhook id it was sent for (the registered webhook's id; for the sandbox's own address, the id shown in `notes`).
 *
 * `POST /v1/notifications/verify-webhook-signature` checks the signature with the same key, so an app that asks PayPal
 * to verify gets SUCCESS for a real delivery and FAILURE for anything else.
 */
import { createHash } from "node:crypto";
import { json, readBody, type DeliveryRef, type FakeApp, type SignArgs } from "../../define-app.js";
import { certificatePem, signedText, signText, verifyText } from "./pki.js";
import { virtualWebhookId, type Lks } from "./state.js";
import { clone, iso, issue, link, missing, notFound, ppId, route, upper, type J } from "./util.js";

/**
 * The event names a webhook can ask for, worded as on developer.paypal.com/api/rest/webhooks/event-names (the Orders
 * V2 and Payments V2 tables). Two of them are never sent to an ordinary merchant app:
 *   CHECKOUT.ORDER.COMPLETED  "For use by marketplaces and platforms only": sent only with the platformEvents setting on.
 *   PAYMENT.CAPTURE.DENIED    the Payments V1 name; Payments V2 sends PAYMENT.CAPTURE.DECLINED, and so does this fake.
 */
export const PAYPAL_EVENTS = ["CHECKOUT.ORDER.APPROVED", "CHECKOUT.ORDER.COMPLETED", "PAYMENT.AUTHORIZATION.CREATED", "PAYMENT.AUTHORIZATION.VOIDED", "PAYMENT.CAPTURE.COMPLETED", "PAYMENT.CAPTURE.DECLINED", "PAYMENT.CAPTURE.DENIED", "PAYMENT.CAPTURE.REFUNDED"];

const EVENT_DESCRIPTIONS: Record<string, string> = {
  "CHECKOUT.ORDER.APPROVED": "A buyer approved a checkout order.",
  "CHECKOUT.ORDER.COMPLETED": "A checkout order is processed.",
  "PAYMENT.AUTHORIZATION.CREATED": "A payment authorization is created, approved, executed, or a future payment authorization is created.",
  "PAYMENT.AUTHORIZATION.VOIDED": "A payment authorization is voided either due to authorization reaching its 30 day validity period or authorization was manually voided using the Void Authorized Payment API.",
  "PAYMENT.CAPTURE.COMPLETED": "A payment capture completes.",
  "PAYMENT.CAPTURE.DECLINED": "A payment capture is declined.",
  "PAYMENT.CAPTURE.DENIED": "A payment capture is denied.",
  "PAYMENT.CAPTURE.REFUNDED": "A merchant refunds a payment capture.",
};

/** A uuid made from a delivery id: a retry keeps its PAYPAL-TRANSMISSION-ID. */
const uuidFrom = (seed: string) => {
  const h = createHash("sha256").update(seed).digest("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-${"89ab"[parseInt(h[16]!, 16) % 4]}${h.slice(17, 20)}-${h.slice(20, 32)}`;
};

/** PAYPAL-TRANSMISSION-* and AUTH headers. `secret` is the id of the webhook the delivery is for. */
export function signPayPal({ secret, body, deliveryId, timestamp }: SignArgs): Record<string, string> {
  const id = uuidFrom(deliveryId);
  const time = iso(timestamp * 1000);
  return {
    "PAYPAL-TRANSMISSION-ID": id,
    "PAYPAL-TRANSMISSION-TIME": time,
    "PAYPAL-TRANSMISSION-SIG": signText(signedText(id, time, secret, body)),
    "PAYPAL-AUTH-ALGO": "SHA256withRSA",
    "PAYPAL-AUTH-VERSION": "v2",
    "user-agent": "PayPal/AUHD-214.0-lookalyke",
  };
}

const matches = (types: string[], t: string) => types.some((x) => x === "*" || x === t);

export function addressCount(lk: Lks, type: string): number {
  const urls = new Set<string>(lk.state.webhooks.filter((w) => matches(w.event_types, type)).map((w) => w.url));
  const target = lk.webhookTarget();
  if (target) urls.add(target);
  return urls.size;
}

/** Send an event the way PayPal does: `{ id: "WH-...", event_version, create_time, resource_type, event_type, summary, resource, links }`. */
export function emitPayPal(lk: Lks, eventType: string, resourceType: string, resource: J, summary: string, resourceVersion = "2.0"): DeliveryRef[] {
  const id = `WH-${upper(17)}-${upper(17)}`;
  const base = `${lk.appUrl}/v1/notifications/webhooks-events/${id}`;
  const payload = {
    id,
    event_version: "1.0",
    create_time: new Date(lk.now()).toISOString(),
    resource_type: resourceType,
    resource_version: resourceVersion,
    event_type: eventType,
    summary,
    resource: clone(resource),
    links: [{ ...link(base, "self"), encType: "application/json" }, { ...link(`${base}/resend`, "resend", "POST"), encType: "application/json" }],
  };
  lk.state.events.push(payload);
  if (lk.state.events.length > 50) lk.state.events.splice(0, lk.state.events.length - 50);
  const hooks = lk.state.webhooks.filter((w) => matches(w.event_types, eventType));
  const target = lk.webhookTarget();
  return lk.emit({
    type: eventType,
    payload,
    sentence: `Sent ${eventType} (${summary})`,
    secret: virtualWebhookId(lk),
    targets: hooks.map((w) => ({ url: w.url, secret: w.id })),
    onlyTargets: !!target && hooks.some((w) => w.url === target),
    headers: { "PAYPAL-CERT-URL": `${lk.appUrl}/v1/notifications/certs/CERT-LK-${lk.sandbox.id}` },
  });
}

/** The URL path a keyless certificate download uses. */
export const CERT_PATH = /^\/v1\/notifications\/certs\/CERT-LK-([a-z0-9][a-z0-9-]*)$/;

const webhookView = (lk: Lks, w: Lks["state"]["webhooks"][number]): J => {
  const base = `${lk.appUrl}/v1/notifications/webhooks/${w.id}`;
  return { id: w.id, url: w.url, event_types: w.event_types.map((name) => ({ name, description: EVENT_DESCRIPTIONS[name] ?? "", status: "ENABLED" })), links: [link(base, "self"), link(base, "update", "PATCH"), link(base, "delete", "DELETE")] };
};

function parseTypes(body: J, path = "/event_types"): string[] {
  if (!Array.isArray(body.event_types) || !body.event_types.length) throw missing(path);
  return body.event_types.map((t: J, i: number) => {
    const n = typeof t === "string" ? t : t?.name;
    if (typeof n !== "string" || !n.trim()) throw missing(`${path}/${i}/name`);
    return n;
  });
}

function checkUrl(url: unknown, path = "/url"): string {
  if (typeof url !== "string" || !url.trim()) throw missing(path);
  if (!/^https?:\/\/[^\s]+$/i.test(url)) throw issue("INVALID_PARAMETER_SYNTAX", { field: path, value: url });
  return url;
}

export function mountWebhooks(app: FakeApp) {
  app.post("/v1/notifications/webhooks", route(async (c, lk: Lks) => {
    const body = await readBody(c);
    const url = checkUrl(body.url);
    const types = parseTypes(body);
    if (lk.state.webhooks.some((w) => w.url === url)) throw issue("WEBHOOK_URL_ALREADY_EXISTS", { field: "/url", value: url });
    const made = { id: ppId(), url, event_types: types, created_at: lk.now() };
    lk.state.webhooks.push(made);
    lk.note({ sentence: `Registered ${url} for ${types.length === 1 ? types[0] : `${types.length} PayPal events`}`, title: "Register webhook", tag: "webhook" });
    return json(webhookView(lk, made), 201);
  }));

  app.get("/v1/notifications/webhooks", route((_c, lk: Lks) => {
    lk.note({ sentence: `Listed PayPal webhooks (${lk.state.webhooks.length})`, title: "List webhooks", tag: "webhook" });
    return json({ webhooks: lk.state.webhooks.map((w) => webhookView(lk, w)) });
  }));

  app.get("/v1/notifications/webhooks/:id", route((c, lk: Lks) => {
    const w = lk.state.webhooks.find((x) => x.id === c.req.param("id"));
    if (!w) throw notFound();
    return json(webhookView(lk, w));
  }));

  app.patch("/v1/notifications/webhooks/:id", route(async (c, lk: Lks) => {
    const w = lk.state.webhooks.find((x) => x.id === c.req.param("id"));
    if (!w) throw notFound();
    const ops = await readBody(c);
    const list: J[] = Array.isArray(ops) ? ops : [];
    if (!list.length) throw missing("/");
    for (const op of list) {
      if (op.op !== "replace" && op.op !== "add") throw issue("INVALID_PATCH_OPERATION", { field: "/op", value: String(op.op) });
      if (op.path === "/url") w.url = checkUrl(op.value, "/value");
      else if (op.path === "/event_types") w.event_types = parseTypes({ event_types: op.value }, "/value");
      else throw issue("INVALID_PARAMETER_VALUE", { field: "/path", value: String(op.path) });
    }
    lk.note({ sentence: `Changed the PayPal webhook for ${w.url}`, title: "Update webhook", tag: "webhook" });
    return json(webhookView(lk, w));
  }));

  app.delete("/v1/notifications/webhooks/:id", route((c, lk: Lks) => {
    const i = lk.state.webhooks.findIndex((x) => x.id === c.req.param("id"));
    if (i < 0) throw notFound();
    const [gone] = lk.state.webhooks.splice(i, 1);
    lk.note({ sentence: `Deleted the PayPal webhook for ${gone!.url}`, title: "Delete webhook", tag: "webhook" });
    return new Response(null, { status: 204 });
  }));

  app.get("/v1/notifications/webhooks-event-types", route(() =>
    json({ event_types: PAYPAL_EVENTS.map((name) => ({ name, description: EVENT_DESCRIPTIONS[name] ?? "", status: "ENABLED", resource_versions: ["1.0", "2.0"] })) }),
  ));

  app.get("/v1/notifications/webhooks-events", route((c, lk: Lks) => {
    const q = new URL(c.req.url).searchParams;
    const type = q.get("event_type");
    const size = Math.min(100, Math.max(1, Number(q.get("page_size") ?? 10) || 10));
    const all = [...lk.state.events].reverse().filter((e) => !type || e.event_type === type);
    return json({ events: all.slice(0, size), count: Math.min(size, all.length), links: [link(`${lk.appUrl}/v1/notifications/webhooks-events`, "self")] });
  }));

  app.get("/v1/notifications/webhooks-events/:id", route((c, lk: Lks) => {
    const e = lk.state.events.find((x) => x.id === c.req.param("id"));
    if (!e) throw notFound();
    return json(e);
  }));

  /**
   * Is this a delivery PayPal (here, Lookalyke) really signed? The signature has to be valid for the transmission id,
   * time, webhook id and the event's exact JSON, and the webhook id has to be one of this sandbox's.
   */
  app.post("/v1/notifications/verify-webhook-signature", route(async (c, lk: Lks) => {
    const b = await readBody(c);
    for (const f of ["auth_algo", "cert_url", "transmission_id", "transmission_sig", "transmission_time", "webhook_id", "webhook_event"]) {
      if (b[f] === undefined || b[f] === null || b[f] === "") throw missing(`/${f}`);
    }
    const body = typeof b.webhook_event === "string" ? b.webhook_event : JSON.stringify(b.webhook_event);
    const known = b.webhook_id === virtualWebhookId(lk) || lk.state.webhooks.some((w) => w.id === b.webhook_id);
    const ok = known && b.auth_algo === "SHA256withRSA" && verifyText(signedText(String(b.transmission_id), String(b.transmission_time), String(b.webhook_id), body), String(b.transmission_sig));
    lk.note({
      sentence: ok ? `Checked a webhook signature: it is genuine (${b.webhook_event?.event_type ?? "event"})` : `Checked a webhook signature: it does not match (${known ? "the body or headers were changed" : "that webhook id isn't one of this sandbox's"})`,
      title: "Verify webhook signature",
      attention: !ok || undefined,
      tag: "webhook",
      why: ok ? undefined : { text: known ? "The signature doesn't match the transmission id, time, webhook id and exact body that were sent. Pass the event exactly as it arrived." : `The webhook_id doesn't belong to this sandbox. Use the id from POST /v1/notifications/webhooks, or ${virtualWebhookId(lk)} for events sent to the address in Webhooks.`, linkLabel: "See PayPal's webhook notes", to: "/services/paypal" },
    });
    return json({ verification_status: ok ? "SUCCESS" : "FAILURE" });
  }));
}

/** The certificate PAYPAL-CERT-URL points at. */
export const certResponse = () => new Response(certificatePem(), { headers: { "content-type": "application/x-pem-file" } });

