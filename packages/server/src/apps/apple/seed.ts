/**
 * Who a fresh sandbox can sign in as with Apple. Dana shares her own address; Alex chose "Hide My Email", so apps get a
 * private relay address (…@privaterelay.appleid.com) for him; Sam is a homeowner who books the crew. Each person's
 * `sub` is in Apple's shape (six digits, 32 hex, four digits), stable for the sandbox's Team ID, as Apple's are per team.
 */
import crypto from "node:crypto";
import { getAppleStore } from "@emulators/apple";
import type { Store } from "@emulators/core";

export interface AppleUserExtra {
  /** For a Hide My Email address: whether mail to it is forwarded (email-disabled / email-enabled). */
  forwarding: boolean;
}

/** Apple's user identifier: "001234.0123456789abcdef0123456789abcdef.1234", unique and static per developer team. */
export function appleSub(teamId: string, who: string): string {
  const h = crypto.createHash("sha256").update(`apple-user:${teamId}:${who}`).digest();
  const digits = (b: Buffer, n: number) => Array.from(b.subarray(0, n), (x) => String(x % 10)).join("");
  return `${digits(h.subarray(0, 6), 6)}.${h.subarray(6, 22).toString("hex")}.${digits(h.subarray(22, 26), 4)}`;
}

const relay = (teamId: string, who: string) => `${Array.from(crypto.createHash("sha256").update(`relay:${teamId}:${who}`).digest().subarray(0, 10), (b) => "abcdefghijklmnopqrstuvwxyz0123456789"[b % 36]).join("")}@privaterelay.appleid.com`;

const PEOPLE = [
  { first: "Dana", last: "Whitfield", email: "dana@example.com", hide: false },
  { first: "Alex", last: "Morgan", email: "alex@example.com", hide: true },
  { first: "Sam", last: "Okafor", email: "sam.okafor@example.com", hide: false },
];

export function seedAppleUsers(store: Store, teamId: string) {
  const as = getAppleStore(store);
  // emulate's own "testuser@icloud.com" is replaced by the sandbox's people
  for (const u of as.users.all()) as.users.delete(u.id);
  for (const p of PEOPLE) {
    as.users.insert({
      uid: appleSub(teamId, p.email),
      email: p.email,
      name: `${p.first} ${p.last}`,
      given_name: p.first,
      family_name: p.last,
      email_verified: true,
      is_private_email: p.hide,
      private_relay_email: p.hide ? relay(teamId, p.email) : null,
      real_user_status: 2,
      forwarding: true,
    } as any);
  }
}
