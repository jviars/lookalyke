/**
 * Square webhooks.
 *
 * The subscriptions API (`/v2/webhooks/subscriptions`) keeps each subscription in the app's state with its own
 * signature key, shown when it is made (and when it is rotated), like Square. An event goes to every enabled
 * subscription that asked for it, and to the sandbox's own "webhooks go to" address (signed with the sandbox's webhook
 * signature key).
 *
 * The signature is Square's: the header `x-square-hmacsha256-signature` is the base64 HMAC-SHA256, keyed with the
 * signature key, over the notification URL followed by the raw body.
 */
import { createHmac, randomUUID } from "node:crypto";
import type { DeliveryRef, FakeApp, SignArgs } from "../../define-app.js";
import { json, readBody } from "../../define-app.js";
import type { Lks } from "./state.js";
import { clone, compact, E, iso, listBody, mixedId, need, paginate, route, DEFAULT_VERSION, type J } from "./util.js";

export const SQUARE_EVENTS = [
  "payment.created",
  "payment.updated",
  "refund.created",
  "refund.updated",
  "customer.created",
  "customer.updated",
  "customer.deleted",
  "catalog.version.updated",
  "order.created",
  "order.updated",
  "card.created",
  "card.updated",
  "card.disabled",
];

/** `x-square-hmacsha256-signature`: base64(HMAC-SHA256(signature key, notification URL + raw body)). */
export function signSquare({ secret, url, body }: SignArgs): Record<string, string> {
  return {
    "x-square-hmacsha256-signature": createHmac("sha256", secret).update(url + body, "utf8").digest("base64"),
    "user-agent": "Square Connect v2",
  };
}

const matches = (types: string[], type: string) => types.some((t) => t === "*" || t === type);

/** Send a Square event the way Square does: `{ merchant_id, type, event_id, created_at, data: { type, id, object } }`. */
export function emitSquare(lk: Lks, type: string, dataType: string, id: string, object: unknown, sentence?: string): DeliveryRef[] {
  const payload = { merchant_id: lk.state.merchant.id, type, event_id: randomUUID(), created_at: iso(lk.now()), data: { type: dataType, id, object: clone(object) } };
  const subs = lk.state.subscriptions.filter((s) => s.enabled && matches(s.event_types ?? [], type));
  const target = lk.webhookTarget();
  return lk.emit({
    type,
    payload,
    sentence: sentence ?? `Sent ${type}`,
    targets: subs.map((s) => ({ url: s.notification_url as string, secret: s.signature_key as string })),
    // A subscription for the very address the sandbox sends to is signed with that subscription's own key.
    onlyTargets: !!target && subs.some((s) => s.notification_url === target),
  });
}

/** How many addresses an event of this type goes to right now (for trigger messages). */
export function addressCount(lk: Lks, type: string): number {
  const urls = new Set<string>(lk.state.subscriptions.filter((s) => s.enabled && matches(s.event_types ?? [], type)).map((s) => s.notification_url as string));
  const target = lk.webhookTarget();
  if (target) urls.add(target);
  return urls.size;
}

const publicSub = (s: J, withKey = false): J => {
  const { signature_key, ...rest } = s;
  return withKey ? { ...rest, signature_key } : rest;
};

/** Square's webhook subscription checks: a name is optional, a URL and at least one event are not. */
function checkSubscription(sub: J, partial = false) {
  if (!partial || sub.notification_url !== undefined) {
    if (typeof sub.notification_url !== "string" || !sub.notification_url) throw E.missing("subscription.notification_url");
    if (!/^https?:\/\/[^\s]+$/i.test(sub.notification_url)) throw E.invalid("subscription.notification_url", "The notification URL must be a valid web address.");
  }
  if (!partial || sub.event_types !== undefined) {
    if (!Array.isArray(sub.event_types) || !sub.event_types.length) throw E.missing("subscription.event_types");
    for (const t of sub.event_types) if (typeof t !== "string" || !/^(\*|[a-z0-9_]+(\.[a-z0-9_]+)*)$/.test(t)) throw E.invalid("subscription.event_types", `Unknown event type: ${String(t)}`);
  }
}

export function mountWebhooks(app: FakeApp) {
  app.post("/v2/webhooks/subscriptions", route(async (c, lk: Lks) => {
    const body = await readBody(c);
    need(body, "idempotency_key");
    const sub = body.subscription;
    if (!sub || typeof sub !== "object") throw E.missing("subscription");
    const replay = lk.state.idem[`subscription:${body.idempotency_key}`];
    if (replay?.id) {
      const found = lk.state.subscriptions.find((s) => s.id === replay.id);
      if (found) return json({ subscription: publicSub(found, true) });
    }
    checkSubscription(sub);
    const now = iso(lk.now());
    const made: J = {
      id: `wbhk_${mixedId(32).toLowerCase()}`,
      name: typeof sub.name === "string" && sub.name ? sub.name : "Webhook Subscription",
      enabled: sub.enabled === undefined ? true : !!sub.enabled,
      event_types: sub.event_types,
      notification_url: sub.notification_url,
      api_version: sub.api_version ?? DEFAULT_VERSION,
      signature_key: mixedId(22),
      created_at: now,
      updated_at: now,
    };
    lk.state.subscriptions.push(made);
    lk.state.idem[`subscription:${body.idempotency_key}`] = { fp: "", id: made.id };
    lk.note({ sentence: `Subscribed ${made.notification_url} to ${made.event_types.length === 1 ? made.event_types[0] : `${made.event_types.length} Square events`}`, title: "Subscribe to webhooks", tag: "webhook" });
    return json({ subscription: publicSub(made, true) });
  }));

  app.get("/v2/webhooks/subscriptions", route((c, lk: Lks) => {
    const q = new URL(c.req.url).searchParams;
    let all = lk.state.subscriptions;
    if (q.get("include_disabled") !== "true") all = all.filter((s) => s.enabled);
    if (q.get("sort_order") === "DESC") all = [...all].reverse();
    const { items, cursor } = paginate(all, q.get("cursor"), q.get("limit"), 100);
    return json(listBody("subscriptions", items.map((s) => publicSub(s)), cursor));
  }));

  app.get("/v2/webhooks/subscriptions/:id", route((c, lk: Lks) => {
    const s = lk.state.subscriptions.find((x) => x.id === c.req.param("id"));
    if (!s) throw E.notFound("Webhook subscription not found.");
    return json({ subscription: publicSub(s) });
  }));

  app.put("/v2/webhooks/subscriptions/:id", route(async (c, lk: Lks) => {
    const s = lk.state.subscriptions.find((x) => x.id === c.req.param("id"));
    if (!s) throw E.notFound("Webhook subscription not found.");
    const body = await readBody(c);
    const patch = body.subscription;
    if (!patch || typeof patch !== "object") throw E.missing("subscription");
    checkSubscription(patch, true);
    for (const k of ["name", "enabled", "event_types", "notification_url", "api_version"]) if (patch[k] !== undefined) s[k] = patch[k];
    s.updated_at = iso(lk.now());
    lk.note({ sentence: `Updated webhook subscription ${s.name}`, title: "Update webhook subscription", tag: "webhook" });
    return json({ subscription: publicSub(s) });
  }));

  app.delete("/v2/webhooks/subscriptions/:id", route((c, lk: Lks) => {
    const i = lk.state.subscriptions.findIndex((x) => x.id === c.req.param("id"));
    if (i < 0) throw E.notFound("Webhook subscription not found.");
    const [gone] = lk.state.subscriptions.splice(i, 1);
    lk.note({ sentence: `Deleted webhook subscription ${gone!.name}`, title: "Delete webhook subscription", tag: "webhook" });
    return json({});
  }));

  app.post("/v2/webhooks/subscriptions/:id/signature-key", route(async (c, lk: Lks) => {
    const s = lk.state.subscriptions.find((x) => x.id === c.req.param("id"));
    if (!s) throw E.notFound("Webhook subscription not found.");
    await readBody(c);
    s.signature_key = mixedId(22);
    s.updated_at = iso(lk.now());
    lk.note({ sentence: `Made a new signature key for webhook subscription ${s.name}`, title: "Rotate signature key", tag: "webhook" });
    return json({ signature_key: s.signature_key });
  }));

  /** Square sends a sample event to the subscription and reports what the address answered. */
  app.post("/v2/webhooks/subscriptions/:id/test", route(async (c, lk: Lks) => {
    const s = lk.state.subscriptions.find((x) => x.id === c.req.param("id"));
    if (!s) throw E.notFound("Webhook subscription not found.");
    const body = await readBody(c);
    const type = typeof body.event_type === "string" && body.event_type ? body.event_type : s.event_types[0];
    const now = iso(lk.now());
    const payload = { merchant_id: lk.state.merchant.id, type, event_id: randomUUID(), created_at: now, data: { type: String(type).split(".")[0], id: mixedId(24), object: {} } };
    const passes = matches(s.event_types, type);
    let statusCode = 0;
    if (passes) {
      const [ref] = lk.emit({ type, payload, targets: [{ url: s.notification_url, secret: s.signature_key }], onlyTargets: true, sentence: `Sent a test ${type} to ${s.notification_url}` });
      for (let i = 0; ref && i < 120; i++) {
        const d = lk.deliveryStatus(ref.id);
        if (d && d.state !== "pending") {
          statusCode = d.statusCode ?? 0;
          break;
        }
        await new Promise((r) => setTimeout(r, 25));
      }
    }
    lk.note({ sentence: `Sent a test ${type} event to ${s.notification_url}`, title: "Test webhook subscription", tag: "webhook" });
    return json({ subscription_test_result: { id: randomUUID(), status_code: statusCode, payload: JSON.stringify(payload), notification_url: s.notification_url, passes_filter: passes, created_at: now, updated_at: iso(lk.now()) } });
  }));

  app.get("/v2/webhooks/event-types", route(() =>
    json({ event_types: SQUARE_EVENTS, metadata: SQUARE_EVENTS.map((e) => compact({ event_type: e, api_version_introduced: "2018-07-12", release_status: "PUBLIC" })) }),
  ));
}
