/**
 * Linear webhooks, the way Linear sends them, through Lookalyke's engine.
 *
 * The plugin delivers webhooks itself with `fetch(webhook.url)`. Left alone that would skip the engine (no retries, no
 * Activity, no "allowed addresses" check, so a webhook created through the API could point the server at any machine).
 * While the plugin answers a request, this catches those `fetch` calls (see `interceptFetch` in the GitHub folder's kit),
 * and queues each one with `lk.emit`, aimed at that webhook's own URL and signed with its own secret.
 *
 * Linear gives every webhook a secret when it is created; the plugin leaves it empty unless the app sends one, so the
 * insert is wrapped to make one (`lin_wh_...`), shown by `webhookCreate` like Linear does.
 */
import type { Store } from "@emulators/core";
import { getLinearStore } from "@emulators/linear";
import type { SignArgs } from "../../define-app.js";
import { randomBase62 } from "../../ids.js";
import { currentLk, hmac, interceptFetch, quote, uuidFrom } from "../kit.js";

export function giveWebhooksSecrets(store: Store) {
  const col = getLinearStore(store).webhooks;
  const insert = col.insert.bind(col);
  col.insert = (data) => insert({ ...data, secret: data.secret ?? `lin_wh_${randomBase62(36)}` });
}

/** The plugin keeps every delivery it makes (payload and headers) in its store, which is saved after every request. Keep the last few. */
export function pruneDeliveries(store: Store, keep = 25) {
  const col = getLinearStore(store).webhookDeliveries;
  const all = col.all();
  for (const old of all.slice(0, Math.max(0, all.length - keep))) col.delete(old.id);
}

/** Runs at the start of every request the plugin answers. */
export function captureWebhooks(store: Store) {
  const ls = getLinearStore(store);
  interceptFetch((url, init) => {
    const lk = currentLk();
    const ua = new Headers(init.headers as any).get("user-agent");
    if (!lk || ua !== "Linear-Webhook" || typeof init.body !== "string") return undefined;
    let payload: any;
    try {
      payload = JSON.parse(init.body);
    } catch {
      return undefined;
    }
    const hook = ls.webhooks.findOneBy("linear_id", String(payload?.webhookId ?? ""));
    const what = payload?.data?.identifier ? `${payload.data.identifier} ${quote(payload.data.title ?? "", 50)}` : payload?.data?.body ? quote(payload.data.body, 50) : "";
    lk.emit({
      type: `${payload.type}.${payload.action}`,
      payload,
      targets: [{ url: hook?.url ?? url, secret: hook?.secret ?? undefined }],
      onlyTargets: true,
      sentence: `Sent Linear ${payload.type} ${payload.action}${what ? `: ${what}` : ""}`,
    });
    return new Response("queued by Lookalyke", { status: 200 });
  });
}

/** Linear's headers: the event's type, a delivery id, and `Linear-Signature`, the hex HMAC-SHA256 of the raw body. */
export function signLinear({ secret, body, event, deliveryId, payload, timestamp }: SignArgs): Record<string, string> {
  const at = (payload as any)?.webhookTimestamp;
  return {
    "user-agent": "Linear-Webhook",
    "Linear-Delivery": uuidFrom(deliveryId),
    "Linear-Event": event.split(".")[0]!,
    "Linear-Timestamp": String(typeof at === "number" ? at : timestamp * 1000),
    "Linear-Signature": hmac("sha256", secret, body),
  };
}
