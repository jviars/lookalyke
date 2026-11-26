/**
 * Webhooks out, the way Lob sends them: an Event object (`postcard.in_transit`), signed with the
 * `Lob-Signature` header (hex HMAC-SHA256 of "<timestamp>.<raw body>" with the webhook's secret) and
 * `Lob-Signature-Timestamp`.
 *
 * Lob has no webhooks API: you add an address in its dashboard. Here that address is the sandbox's "webhooks go to"
 * (Setup), and the secret is the sandbox's signing secret for Lob.
 */
import { createHmac } from "node:crypto";
import type { Lk, WebhookEvent } from "../../define-app.js";
import { STEPS, type LobState, type MailRec } from "./state.js";
import { iso, newId } from "./util.js";

/** The events this fake sends. `enabled_for_test` is Lob's own table. */
const ENABLED_FOR_TEST: Record<string, boolean> = {
  created: true,
  deleted: true,
  ...Object.fromEntries(STEPS.map((s) => [s.event, s.enabledForTest])),
};

export const EVENT_NAMES = ["created", "deleted", ...STEPS.map((s) => s.event)];

/** Every event type this fake can send, for the Webhooks tab: postcard.created ... letter.delivered. */
export const EVENT_TYPES = ["postcard", "letter"].flatMap((k) => EVENT_NAMES.map((e) => `${k}.${e}`));

/** Lob-Signature and Lob-Signature-Timestamp. The timestamp is in milliseconds, as a string, and is part of what is signed. */
export function signLob({ secret, body, timestamp }: { secret: string; body: string; timestamp: number }): Record<string, string> {
  const ts = String(timestamp * 1000);
  return { "lob-signature": createHmac("sha256", secret).update(`${ts}.${body}`).digest("hex"), "lob-signature-timestamp": ts };
}

/**
 * Send `postcard.<event>` / `letter.<event>` with the resource as it is right now. For `deleted` the body is the
 * answer the cancel endpoint gave ({ id, deleted: true }).
 */
export function emitMailEvent(lk: Lk<LobState>, m: MailRec, event: string, body: unknown, sentence: string) {
  const type = `${m.kind}.${event}`;
  const payload = {
    id: newId("evt"),
    body,
    reference_id: m.id,
    event_type: { id: type, enabled_for_test: ENABLED_FOR_TEST[event] ?? false, resource: `${m.kind}s`, object: "event_type" },
    date_created: iso(lk.now()),
    object: "event",
  };
  const e: WebhookEvent = { type, payload, sentence };
  return lk.emit(e);
}
