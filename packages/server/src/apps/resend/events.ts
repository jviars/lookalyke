/**
 * Resend's webhooks: the events, the payload they carry, and how they are signed.
 *
 * Resend signs with Svix. The signing secret is `whsec_` plus a base64 key; the headers are `svix-id`,
 * `svix-timestamp` and `svix-signature: v1,<base64 HMAC-SHA256 of "<id>.<timestamp>.<body>">`. The `svix` library (and
 * `resend.webhooks.verify`) accept what this sends.
 */
import crypto from "node:crypto";
import type { Lk, SignArgs } from "../../define-app.js";
import type { Db, Mail } from "./store.js";
import { iso } from "./util.js";

export const EMAIL_EVENTS = ["email.sent", "email.delivered", "email.delivery_delayed", "email.bounced", "email.complained", "email.opened", "email.clicked", "email.failed", "email.scheduled", "email.suppressed"];
export const OTHER_EVENTS = ["domain.created", "domain.updated", "domain.deleted", "contact.created", "contact.updated", "contact.deleted"];
/** Everything a webhook may ask for. */
export const RESEND_EVENTS = [...EMAIL_EVENTS, ...OTHER_EVENTS];

/** Resend's Svix headers for one delivery. A retry keeps the same `svix-id`; each try has a fresh timestamp and signature. */
export function signResend({ secret, body, deliveryId, timestamp }: SignArgs): Record<string, string> {
  const id = `msg_${deliveryId.replace(/^whd_/, "")}`;
  const key = Buffer.from(secret.replace(/^whsec_/, ""), "base64");
  const signature = crypto.createHmac("sha256", key).update(`${id}.${timestamp}.${body}`).digest("base64");
  return { "svix-id": id, "svix-timestamp": String(timestamp), "svix-signature": `v1,${signature}` };
}

/** A signing secret the way Resend shows them: `whsec_` and 32 random bytes in base64. */
export const newSigningSecret = () => `whsec_${crypto.randomBytes(32).toString("base64")}`;

/**
 * Queue one event: to every webhook created through the API that asked for it (each with its own secret), and to the
 * sandbox's own "webhooks go to" address. Returns how many went out.
 */
export function emitEvent(lk: Lk<any>, db: Db, type: string, data: Record<string, unknown>, sentence: string): number {
  const payload = { type, created_at: iso(lk.now()), data };
  const mine = db.hooks.all().filter((h) => h.status === "enabled" && h.events.includes(type));
  let sent = 0;
  if (mine.length) sent += lk.emit({ type, payload, targets: mine.map((h) => ({ url: h.endpoint, secret: h.secret })), onlyTargets: true, sentence }).length;
  const target = lk.webhookTarget();
  if (target && !mine.some((h) => h.endpoint === target)) sent += lk.emit({ type, payload, sentence }).length;
  return sent;
}

/** `data` for an email event: who it was from and to, which email, and its tags as an object. */
export function emailData(m: Mail, extra: Record<string, unknown> = {}): Record<string, unknown> {
  const tags = Object.fromEntries(m.tags.map((t) => [t.name, t.value]));
  return {
    ...(m.broadcast_id ? { broadcast_id: m.broadcast_id } : {}),
    created_at: m.created_at,
    email_id: m.uuid,
    message_id: m.message_id,
    from: m.from,
    to: m.to,
    subject: m.subject,
    ...(m.tags.length ? { tags } : {}),
    ...extra,
  };
}
