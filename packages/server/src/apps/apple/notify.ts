/**
 * Sign in with Apple's server-to-server notifications, as triggers.
 *
 * Apple POSTs `{ "payload": "<JWS>" }` to the endpoint registered for the app when a person changes their account:
 * `email-disabled` / `email-enabled` (Hide My Email forwarding off / on), `consent-revoked` (they stopped using Sign in
 * with Apple with the app), `account-deleted` (they deleted their Apple Account). The JWS is signed with the same keys
 * as id tokens, so an app checks it against /auth/keys. Decoded, its claims are { iss, aud, iat, jti, events: { type,
 * sub, email?, is_private_email?, event_time } } (developer.apple.com/documentation/signinwithapple/
 * processing-changes-for-sign-in-with-apple-accounts). Here they go to the sandbox's "Webhooks go to" for Apple.
 *
 * Each also changes the fake the way Apple would: forwarding is switched, a revoked consent ends the person's tokens
 * (and their next sign-in is a first one again), a deleted account is gone.
 */
import crypto from "node:crypto";
import type { FakeApp, Lk, Trigger } from "../../define-app.js";
import { currentLk, internalCall, isInternal, type EmulatorParts } from "../kit.js";
import { signRs256 } from "../microsoft/oidc-kit.js";
import { appleServicesId, appleSigningKey } from "./keys.js";
import { forget, sharedEmail, users, type AUser } from "./oauth.js";
import { getAppleStore } from "@emulators/apple";

export const APPLE_EVENTS = ["email-disabled", "email-enabled", "consent-revoked", "account-deleted"] as const;
type EventType = (typeof APPLE_EVENTS)[number];

let router: FakeApp | null = null;

const snapshotUsers = (lk: Lk<any>): AUser[] => (lk.state as any).emulate?.snapshot?.collections?.["apple.users"]?.items ?? [];

/** The notification's JWS: RS256 with the sandbox's Apple key, whose public half is in /auth/keys. */
export function notificationJws(lk: Lk<any>, type: EventType, user: AUser): string {
  const now = Math.floor(lk.now() / 1000);
  const events: Record<string, unknown> = { type, sub: user.uid };
  if (type === "email-disabled" || type === "email-enabled") {
    events.email = sharedEmail(user);
    events.is_private_email = String(!!user.is_private_email);
  }
  events.event_time = now;
  return signRs256(appleSigningKey(lk.sandbox.secretKey), { iss: lk.appUrl, aud: appleServicesId(lk.sandbox.publicKey), iat: now, jti: crypto.randomBytes(16).toString("hex"), events }, { typ: undefined });
}

const WORDS: Record<EventType, (name: string, email: string) => string> = {
  "email-disabled": (n, e) => `${n} turned off email forwarding to ${e}`,
  "email-enabled": (n, e) => `${n} turned email forwarding to ${e} back on`,
  "consent-revoked": (n) => `${n} stopped using Sign in with Apple with the app`,
  "account-deleted": (n) => `${n} deleted their Apple Account`,
};

/** The internal route a trigger calls: change the store, then send the notification. */
export function extendNotify({ app, store }: EmulatorParts) {
  app.post("/__lookalyke/notify", async (c: any) => {
    const lk = currentLk();
    if (!lk || !isInternal(lk)) return c.json({ error: "invalid_request" }, 404);
    const { type, user: who } = (await c.req.json()) as { type: EventType; user?: string };
    const all = users(store);
    const pick = (u: AUser) => !who || u.email === who || u.uid === who || u.private_relay_email === who;
    const user = (type.startsWith("email-") ? all.filter((u) => u.is_private_email).find(pick) : undefined) ?? all.find(pick);
    if (!user) return c.json({ error: who ? `There is no Apple ID ${who} in this sandbox.` : "There are no Apple IDs in this sandbox." }, 404);
    if (type.startsWith("email-") && !user.is_private_email) return c.json({ error: `${user.name} shares their own address, so there is no Hide My Email forwarding to change. Pick someone who hides their email (${all.find((u) => u.is_private_email)?.email ?? "nobody does"}).` }, 400);
    const clientId = appleServicesId(lk.sandbox.publicKey);
    const as = getAppleStore(store);
    if (type === "email-disabled" || type === "email-enabled") as.users.update(user.id, { forwarding: type === "email-enabled" } as any);
    else forget(store, user.email, clientId);
    const jws = notificationJws(lk, type, user);
    if (type === "account-deleted") as.users.delete(user.id);
    const sentence = `Sent Apple's ${type} notification: ${WORDS[type](user.name, sharedEmail(user))}`;
    lk.emit({ type, payload: { payload: jws }, sentence });
    return c.json({ name: user.name, email: sharedEmail(user), sub: user.uid });
  });
}

const sentTo = (n: number) => (n ? " Sent to your app." : " Nothing was sent: set where Apple's notifications go in Webhooks.");

const trigger = (type: EventType, label: string): Trigger<any> => ({
  id: type,
  label,
  hint: (lk) => {
    const people = snapshotUsers(lk);
    const u = type.startsWith("email-") ? people.find((p) => p.is_private_email) : people[0];
    return `Apple · ${u ? `${u.name}${type.startsWith("email-") ? ` (${u.private_relay_email})` : ""}` : "no Apple IDs"}`;
  },
  async run(lk, params) {
    const r = await internalCall(router!, lk, "POST", "/__lookalyke/notify", { json: { type, user: params.user } });
    if (r.status !== 200) throw new Error(r.json?.error ?? `Apple answered ${r.status}`);
    return { message: `${WORDS[type](r.json.name, r.json.email)}.${sentTo(r.sent)}` };
  },
});

export const appleTriggers = {
  attach(app: FakeApp) {
    router = app;
  },
  list: [
    trigger("email-disabled", "Someone turns off Hide My Email forwarding"),
    trigger("email-enabled", "Someone turns Hide My Email forwarding back on"),
    trigger("consent-revoked", "Someone stops using Sign in with Apple with your app"),
    trigger("account-deleted", "Someone deletes their Apple Account"),
  ],
};
