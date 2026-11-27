/**
 * What the Cloudflare fake keeps for a sandbox, and the shapes it answers with. Plain JSON only: it is saved after
 * every request. The sandbox's keys are never kept here or sent back.
 */
import { createHash } from "node:crypto";
import type { Lk } from "../../define-app.js";
import { randomHex } from "../../ids.js";

export interface CfZone {
  id: string;
  name: string;
  status: "pending" | "active";
  paused: boolean;
  type: "full" | "partial" | "secondary" | "internal";
  nameServers: string[];
  originalNameServers: string[] | null;
  originalRegistrar: string | null;
  originalDnshost: string | null;
  createdOn: number;
  modifiedOn: number;
  activatedOn: number | null;
  /** Zone settings that were changed from the default: name -> { value, at } */
  settings: Record<string, { value: unknown; at: number }>;
}

export interface CfRecord {
  id: string;
  zoneId: string;
  type: string;
  /** Fully qualified, lower case. */
  name: string;
  content: string;
  proxied: boolean;
  /** 1 = automatic. */
  ttl: number;
  priority?: number;
  data?: Record<string, unknown>;
  comment: string | null;
  tags: string[];
  createdOn: number;
  modifiedOn: number;
}

export interface CfPurge {
  id: string;
  zoneId: string;
  at: number;
  what: string;
}

export interface CfState {
  accountId: string;
  tokenId: string;
  userId: string;
  zones: CfZone[];
  records: CfRecord[];
  purges: CfPurge[];
}

export const ACCOUNT_NAME = "Maple Crew";
export const USER_EMAIL = "dana@maplecrew.example";

/** The sandbox's own keys, if an app sent them inside a request body, are masked before anything is kept. */
export const maskKeys = (lk: Lk<any>, text: string) => text.split(lk.sandbox.secretKey).join("\u2022\u2022\u2022\u2022").split(lk.sandbox.publicKey).join("\u2022\u2022\u2022\u2022");

export const freshState = (): CfState => ({ accountId: randomHex(32), tokenId: randomHex(32), userId: randomHex(32), zones: [], records: [], purges: [] });

/** "2023-01-17T20:37:05.368097Z": Cloudflare shows microseconds. */
export const stamp = (ms: number) => new Date(ms).toISOString().replace(/Z$/, "000Z");

const NS_NAMES = ["abby", "ada", "adi", "alex", "amy", "anna", "arya", "bob", "carl", "chad", "dara", "dee", "elle", "emma", "ella", "gail", "heidi", "ivan", "jade", "jean", "kara", "lana", "lia", "mia", "nina", "norm", "olga", "pat", "quinn", "rick", "sara", "tess", "tom", "uma", "vera", "wade", "xena", "yolanda", "zara"];

/** Two name servers worked out from the zone id, so a zone always shows the same pair. */
export function nameServersFor(zoneId: string): string[] {
  const h = createHash("sha256").update(zoneId).digest();
  const a = h[0]! % NS_NAMES.length;
  let b = h[1]! % NS_NAMES.length;
  if (b === a) b = (b + 1) % NS_NAMES.length;
  return [`${NS_NAMES[a]}.ns.cloudflare.com`, `${NS_NAMES[b]}.ns.cloudflare.com`];
}

export const FREE_PLAN = {
  id: "0feeeeeeeeeeeeeeeeeeeeeeeeeeeeee",
  name: "Free Website",
  price: 0,
  currency: "USD",
  frequency: "",
  is_subscribed: true,
  can_subscribe: false,
  legacy_id: "free",
  legacy_discount: false,
  externally_managed: false,
};

export function makeZone(state: CfState, name: string, now: number, opts: { status?: CfZone["status"]; type?: CfZone["type"] } = {}): CfZone {
  const id = randomHex(32);
  const status = opts.status ?? "pending";
  const zone: CfZone = {
    id,
    name,
    status,
    paused: false,
    type: opts.type ?? "full",
    nameServers: nameServersFor(id),
    originalNameServers: null,
    originalRegistrar: null,
    originalDnshost: null,
    createdOn: now,
    modifiedOn: now,
    activatedOn: status === "active" ? now : null,
    settings: {},
  };
  state.zones.push(zone);
  return zone;
}

export const zoneView = (state: CfState, z: CfZone) => ({
  id: z.id,
  name: z.name,
  status: z.status,
  paused: z.paused,
  type: z.type,
  development_mode: 0,
  name_servers: z.nameServers,
  original_name_servers: z.originalNameServers,
  original_registrar: z.originalRegistrar,
  original_dnshost: z.originalDnshost,
  modified_on: stamp(z.modifiedOn),
  created_on: stamp(z.createdOn),
  activated_on: z.activatedOn ? stamp(z.activatedOn) : null,
  meta: { step: 2, custom_certificate_quota: 0, page_rule_quota: 3, phishing_detected: false },
  owner: { id: state.userId, type: "user", email: USER_EMAIL },
  account: { id: state.accountId, name: ACCOUNT_NAME },
  permissions: ["#analytics:read", "#cache_purge:edit", "#dns_records:edit", "#dns_records:read", "#zone:edit", "#zone:read", "#zone_settings:edit", "#zone_settings:read"],
  plan: FREE_PLAN,
});

export const PROXIABLE = new Set(["A", "AAAA", "CNAME"]);

/**
 * A DNS record as Cloudflare answers it today. Three things it used to send are gone: `locked` (July 2024), `zone_id`
 * and `zone_name` (November 2024), and the old `meta` flags (auto_added, managed_by_apps, managed_by_argo_tunnel,
 * source), which neither the API description nor the SDK lists any more. See
 * developers.cloudflare.com/fundamentals/api/reference/deprecations.
 */
export const recordView = (r: CfRecord) => ({
  id: r.id,
  name: r.name,
  type: r.type,
  content: r.content,
  proxiable: PROXIABLE.has(r.type),
  proxied: r.proxied,
  ttl: r.ttl,
  ...(r.priority !== undefined ? { priority: r.priority } : {}),
  ...(r.data ? { data: r.data } : {}),
  meta: {},
  comment: r.comment ?? "",
  settings: {},
  tags: r.tags,
  created_on: stamp(r.createdOn),
  modified_on: stamp(r.modifiedOn),
});

export const zoneById = (state: CfState, id: string) => state.zones.find((z) => z.id === id);
export const recordsOf = (state: CfState, zoneId: string) => state.records.filter((r) => r.zoneId === zoneId);

/** "a" or "an" in front of a record type, the way it is said: an A record, an MX record, a CNAME record. */
export const article = (type: string) => (/^[AEFHILMNORSX]/.test(type) ? "an" : "a");
