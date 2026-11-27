/**
 * Where Clerk's Backend API and the plugin differ in ways an app (or `@clerk/backend`) notices. Each piece names the
 * operation in Clerk's Backend API description (github.com/clerk/openapi-specs, bapi/2026-08-20.yml) or the page on
 * clerk.com/docs it follows.
 *
 *   session tokens     signed here, so they carry the header and claims `@clerk/backend` checks (see `tokenFor`)
 *   metadata           PATCH deep-merges and a null removes a key; PUT replaces; organizations have a PUT too
 *   bulk invitations   CreateOrganizationInvitationBulk takes an array and answers { data, total_count }
 *   user list filters  GetUserList's user_id, external_id, username, organization_id and banned
 *   milliseconds       every `*_at` Clerk sends is "Unix timestamp in milliseconds"; the plugin keeps seconds
 */
import crypto from "node:crypto";
import { getClerkStore } from "@emulators/clerk";
import { json } from "../../define-app.js";
import { randomHex } from "../../ids.js";
import { parseBodyText, parseJson, type EmulatorParts } from "../kit.js";
import { traceId } from "./hooks.js";

/** One Clerk error body. */
export const clerkFail = (status: number, code: string, message: string, long = message, meta: Record<string, unknown> = {}) => json({ errors: [{ message, long_message: long, code, meta }], clerk_trace_id: traceId() }, status);

const unauthorized = () => clerkFail(401, "clerk_key_invalid", "The provided Clerk Secret Key is invalid. Make sure that your Clerk Secret Key is correct.");

/* ------------------------------------------------------------------ */
/* Session tokens                                                      */
/* ------------------------------------------------------------------ */

/**
 * The key session tokens are signed with: made when the server starts (so are the plugin's), and published at
 * `/v1/jwks` beside the plugin's own key, which still signs the OAuth ID tokens.
 */
const keys = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
const KID = "lookalyke-clerk-1";
export const sessionJwk = () => ({ ...(keys.publicKey.export({ format: "jwk" }) as Record<string, unknown>), kid: KID, use: "sig", alg: "RS256" });

/**
 * What `@clerk/backend` reads in a token's header to tell a session token from a JWT-template token (its
 * tokens/jwtCategories.ts). `verifyToken` and `authenticateRequest` refuse a token without one ("Invalid session token
 * category."), which is why the plugin's own tokens could not be verified with the SDK.
 */
const CATEGORY = { session: "cl_B7d4PD111AAA", template: "cl_B7d4PD222AAA" };

const b64 = (v: unknown) => Buffer.from(JSON.stringify(v)).toString("base64url");

function sign(category: string, claims: Record<string, unknown>): string {
  const head = `${b64({ alg: "RS256", cat: category, kid: KID, typ: "JWT" })}.${b64(claims)}`;
  return `${head}.${crypto.sign("RSA-SHA256", Buffer.from(head), keys.privateKey).toString("base64url")}`;
}

/**
 * The organization claims of a version 2 session token (clerk.com/docs/guides/sessions/session-tokens, "Version 2";
 * version 1's org_id / org_role / org_slug / org_permissions were deprecated on April 14, 2025):
 *
 *   o.id, o.slg   the organization's id and slug
 *   o.rol         the role "without the `org:` prefix"
 *   fea           the features, each with its scope: "o:<feature>,..."
 *   o.per         the permission names
 *   o.fpm         one integer per feature: a bitmask over o.per, first permission in the lowest bit
 *
 * A permission is `org:<feature>:<permission>`, so the member's permissions are written the way that page describes,
 * and `@clerk/backend` reads them back as the same list. (Whether Clerk's own tokens list its built-in `sys_`
 * permissions this way is not something that page says; they are what this fake's members have.)
 */
export function orgClaims(org: { clerk_id: string; slug: string }, role: string, permissions: string[]): Record<string, unknown> {
  const features: string[] = [];
  const names: string[] = [];
  const pairs: Array<[number, number]> = [];
  for (const p of permissions) {
    const m = /^org:([^:]+):(.+)$/.exec(p);
    if (!m) continue;
    if (!features.includes(m[1]!)) features.push(m[1]!);
    if (!names.includes(m[2]!)) names.push(m[2]!);
    pairs.push([features.indexOf(m[1]!), names.indexOf(m[2]!)]);
  }
  const o: Record<string, unknown> = { id: org.clerk_id, slg: org.slug, rol: role.replace(/^org:/, "") };
  if (!features.length) return { o };
  o.per = names.join(",");
  o.fpm = features.map((_f, i) => pairs.filter(([f]) => f === i).reduce((bits, [, n]) => bits | (1 << n), 0)).join(",");
  return { o, fea: features.map((f) => `o:${f}`).join(",") };
}

/* ------------------------------------------------------------------ */
/* Metadata                                                            */
/* ------------------------------------------------------------------ */

const isPlain = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

/** "Deep-merges the provided values into the existing metadata. Any key set to `null` is removed." */
export function deepMerge(base: unknown, patch: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = isPlain(base) ? { ...base } : {};
  for (const [k, v] of Object.entries(patch)) {
    if (v === null) delete out[k];
    else out[k] = isPlain(v) ? deepMerge(out[k], v) : v;
  }
  return out;
}

const METADATA = ["public_metadata", "private_metadata", "unsafe_metadata"] as const;

/**
 * Clerk's API version 2026-05-12 changed how metadata is written (clerk.com/docs, "Upgrading to API version
 * 2026-05-12"). A request that names an older version in `Clerk-API-Version` gets the plugin's older behaviour; one
 * that names none gets the current one, which is what `@clerk/backend` 3 asks for.
 */
export const beforeMetadataChange = (version: string | null | undefined) => !!version && /^\d{4}-\d{2}-\d{2}$/.test(version) && version < "2026-05-12";

/* ------------------------------------------------------------------ */
/* Inside the emulator                                                 */
/* ------------------------------------------------------------------ */

type Next = () => Promise<void>;

/** A marker on the wrapper's own calls into the plugin, so they pass straight through the wrapper's routes. */
const INNER = "x-lookalyke-inner";

export function extendBackend(parts: EmulatorParts) {
  const { app, store, baseUrl } = parts;
  const cs = getClerkStore(store);
  const inner = (c: any, path: string, init: { method?: string; body?: string; search?: string } = {}) => {
    const url = new URL(c.req.url);
    url.pathname = path;
    url.search = init.search ?? "";
    const headers = new Headers(c.req.raw.headers);
    headers.set(INNER, "1");
    headers.delete("content-length");
    return app.fetch(new Request(url, { method: init.method ?? "GET", headers, body: init.body }));
  };

  /**
   * CreateSessionToken and CreateSessionTokenFromTemplate. The claims are the session token's default ones (iss, sub,
   * sid, iat, nbf, exp, jti, `v: 2`) and, when the user belongs to an organization, that organization as the active
   * one. `metadata` is the user's public metadata, as the plugin put it: the claim most apps add to their session
   * token in Clerk's dashboard. `expires_in_seconds` (30 to 315360000) overrides the lifetime; the plugin's hour is
   * the default.
   */
  const tokenFor = (template: boolean) => async (c: any) => {
    if (!c.get("authUser")) return unauthorized();
    const session = cs.sessions.findOneBy("clerk_id", c.req.param("sessionId"));
    if (!session) return clerkFail(404, "resource_not_found", "Resource not found", "Session not found");
    if (session.status !== "active") return clerkFail(422, "session_not_active", "Session is not active");
    const user = cs.users.findOneBy("clerk_id", session.user_id);
    if (!user) return clerkFail(404, "resource_not_found", "Resource not found", "User not found");
    const asked = Number(parseBodyText(await c.req.raw.text()).expires_in_seconds);
    const lifetime = Number.isFinite(asked) && asked > 0 ? Math.min(Math.max(Math.floor(asked), 30), 315_360_000) : 3600;
    const now = Math.floor(Date.now() / 1000);
    const claims: Record<string, unknown> = { exp: now + lifetime, iat: now, iss: baseUrl, jti: randomHex(20), nbf: now, sid: session.clerk_id, sub: user.clerk_id };
    if (!template) {
      claims.v = 2;
      const membership = cs.memberships.findBy("user_id", user.clerk_id)[0];
      const org = membership ? cs.organizations.findOneBy("clerk_id", membership.org_id) : undefined;
      if (membership && org) Object.assign(claims, orgClaims(org, membership.role, membership.permissions ?? []));
    }
    if (isPlain(user.public_metadata) && Object.keys(user.public_metadata).length) claims.metadata = user.public_metadata;
    cs.sessions.update(session.id, { last_active_at: now });
    return json({ object: "token", jwt: sign(template ? CATEGORY.template : CATEGORY.session, claims) });
  };
  app.post("/v1/sessions/:sessionId/tokens", tokenFor(false));
  app.post("/v1/sessions/:sessionId/tokens/:template", tokenFor(true));

  /** UpdateUserMetadata / ReplaceUserMetadata and the same two for organizations. */
  const metadata = (kind: "users" | "organizations") => async (c: any, next: Next) => {
    const method = c.req.method;
    if (method !== "PATCH" && method !== "PUT") return next();
    if (method === "PATCH" && beforeMetadataChange(c.req.header("clerk-api-version"))) return next();
    if (!c.get("authUser")) return unauthorized();
    const id = c.req.param("id");
    const col = kind === "users" ? cs.users : cs.organizations;
    const row: any = col.findOneBy("clerk_id", id);
    if (!row) return clerkFail(404, "resource_not_found", "Resource not found", kind === "users" ? "User not found" : "Organization not found");
    const body = parseBodyText(await c.req.raw.text());
    const patch: Record<string, unknown> = { updated_at_unix: Math.floor(Date.now() / 1000) };
    for (const k of METADATA) {
      if (body[k] === undefined || (kind === "organizations" && k === "unsafe_metadata")) continue;
      // PUT: "Replaces each provided top-level metadata field in full... Send {} to clear a field, or null to store a JSON null value."
      if (method === "PUT") patch[k] = body[k];
      else if (isPlain(body[k])) patch[k] = deepMerge(row[k], body[k]);
    }
    (col as any).update(row.id, patch);
    return inner(c, `/v1/${kind}/${id}`);
  };
  app.use("/v1/users/:id/metadata", metadata("users"));
  app.use("/v1/organizations/:id/metadata", metadata("organizations"));

  /**
   * CreateOrganizationInvitationBulk: the body is an array of 1 to 10 invitations ({ email_address, role, ... }), each
   * made the way a single one is, and the answer is the list shape { data, total_count }. (The plugin reads
   * `{ email_addresses: [...] }` and answers a bare array; a body that is not an array still goes to it.)
   */
  app.use("/v1/organizations/:orgId/invitations/bulk", async (c: any, next: Next) => {
    if (c.req.method !== "POST") return next();
    const items = parseJson(await c.req.raw.clone().text());
    if (!Array.isArray(items)) return next();
    if (!c.get("authUser")) return unauthorized();
    if (items.length < 1 || items.length > 10) return clerkFail(422, "form_param_format_invalid", "is invalid", "Between 1 and 10 invitations can be created in one request.");
    const made: unknown[] = [];
    for (const item of items) {
      const res = await inner(c, `/v1/organizations/${c.req.param("orgId")}/invitations`, { method: "POST", body: JSON.stringify(item ?? {}) });
      if (res.status !== 200) return res;
      made.push(await res.json());
    }
    return json({ data: made, total_count: made.length });
  });

  /**
   * GetUserList's filters the plugin does not read: `user_id`, `external_id` and `organization_id` (each id may have a
   * `+` or `-` in front, "which denote whether the respective ... should be included or excluded from the result
   * set"), `username`, and `banned`. The plugin lists everyone its own filters allow (`query`, `email_address`); the
   * rest is narrowed here, and the count (`/v1/users/count`, which asks this list) follows.
   */
  app.use("/v1/users", async (c: any, next: Next) => {
    if (c.req.method !== "GET" || c.req.header(INNER)) return next();
    const q = new URL(c.req.url).searchParams;
    const lists = { user_id: q.getAll("user_id"), external_id: q.getAll("external_id"), username: q.getAll("username"), organization_id: q.getAll("organization_id") };
    const banned = q.get("banned");
    if (!Object.values(lists).some((l) => l.length) && banned === null) return next();
    const limit = Math.min(Math.max(Number.parseInt(q.get("limit") ?? "10", 10) || 10, 1), 500);
    const offset = Math.max(Number.parseInt(q.get("offset") ?? "0", 10) || 0, 0);
    const all = new URLSearchParams(q);
    for (const k of [...Object.keys(lists), "banned"]) all.delete(k);
    all.set("limit", "500");
    all.set("offset", "0");
    const res = await inner(c, "/v1/users", { search: `?${all}` });
    if (res.status !== 200) return res;
    const split = (ids: string[]) => ({ only: ids.filter((i) => !i.startsWith("-")).map((i) => i.replace(/^\+/, "")), not: ids.filter((i) => i.startsWith("-")).map((i) => i.slice(1)) });
    const pick = (ids: string[], of: (u: any) => string[]) => {
      const { only, not } = split(ids);
      return (u: any) => (!only.length || of(u).some((v) => only.includes(v))) && !of(u).some((v) => not.includes(v));
    };
    const orgsOf = (u: any) => cs.memberships.findBy("user_id", u.id).map((m) => m.org_id);
    const tests: Array<(u: any) => boolean> = [];
    if (lists.user_id.length) tests.push(pick(lists.user_id, (u) => [u.id]));
    if (lists.external_id.length) tests.push(pick(lists.external_id, (u) => (u.external_id ? [u.external_id] : [])));
    if (lists.organization_id.length) tests.push(pick(lists.organization_id, orgsOf));
    if (lists.username.length) tests.push((u) => lists.username.includes(u.username));
    if (banned !== null) tests.push((u) => !!u.banned === (banned === "true"));
    const users = (((await res.json()) as any).data as any[]).filter((u) => tests.every((t) => t(u)));
    return json({ data: users.slice(offset, offset + limit), total_count: users.length, has_more: offset + limit < users.length });
  });
}

/* ------------------------------------------------------------------ */
/* On the way out                                                      */
/* ------------------------------------------------------------------ */

/**
 * Clerk's timestamps are milliseconds ("Unix timestamp in milliseconds of expiration", and every `created_at` in its
 * examples: 1654012591514). The plugin keeps and answers seconds, which a `new Date(user.createdAt)` reads as January
 * 1970. Every `*_at` number that is still in seconds is multiplied on the way out; one already in milliseconds is not.
 */
export function toMillis<T>(value: T): T {
  if (Array.isArray(value)) return value.map(toMillis) as T;
  if (!value || typeof value !== "object") return value;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value)) out[k] = typeof v === "number" && k.endsWith("_at") && v > 0 && v < 1e11 ? v * 1000 : toMillis(v);
  return out as T;
}
