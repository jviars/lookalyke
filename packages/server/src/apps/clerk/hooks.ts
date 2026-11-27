/**
 * Clerk webhooks. Clerk sends them through Svix: three headers (`svix-id`, `svix-timestamp`, `svix-signature`) and a
 * signature that is the base64 HMAC-SHA256 of "<id>.<timestamp>.<body>", keyed with the base64-decoded part of the
 * signing secret after `whsec_`. The plugin sends none, so the events are made here from what the Backend API did: a
 * user created through `POST /v1/users` is a `user.created` event whose data is the same user object the call returned.
 *
 * Clerk has no API for registering a webhook endpoint (it is done in its dashboard), so the sandbox's own "webhooks go
 * to" address, set in Lookalyke, is where these go, signed with the sandbox's webhook secret.
 */
import type { Lk, SignArgs } from "../../define-app.js";
import { deriveHex, randomHex } from "../../ids.js";
import { hmac, parseJson } from "../kit.js";

/** The signing key Svix uses: the secret without `whsec_`, base64-decoded. */
export const svixKey = (secret: string) => Buffer.from(secret.replace(/^whsec_/, ""), "base64");

export function signSvix({ secret, body, deliveryId, timestamp }: SignArgs): Record<string, string> {
  const id = `msg_${deliveryId.replace(/^whd_/, "")}`;
  return {
    "user-agent": "Svix-Webhooks/1.0 (Lookalyke)",
    "svix-id": id,
    "svix-timestamp": String(timestamp),
    "svix-signature": `v1,${hmac("sha256", svixKey(secret), `${id}.${timestamp}.${body}`, "base64")}`,
  };
}

const emailOf = (u: any): string => u?.email_addresses?.find((e: any) => e.id === u.primary_email_address_id)?.email_address ?? u?.email_addresses?.[0]?.email_address ?? u?.username ?? u?.id ?? "a user";

interface Made {
  type: string;
  data: unknown;
  about: string;
}

/** What a successful Backend API call means as a Clerk event, or nothing if it is not one. */
export function eventsFor(method: string, path: string, res: any): Made[] {
  if (!res || typeof res !== "object") return [];
  const at = (re: RegExp) => re.test(path);
  const user = (type: string): Made => ({ type, data: res, about: emailOf(res) });
  if (method === "POST" && at(/^\/v1\/users$/)) return [user("user.created")];
  if ((method === "PATCH" && at(/^\/v1\/users\/[^/]+(\/metadata)?$/)) || (method === "PUT" && at(/^\/v1\/users\/[^/]+\/metadata$/))) return [user("user.updated")];
  if (method === "POST" && at(/^\/v1\/users\/[^/]+\/(ban|unban|lock|unlock)$/)) return [user("user.updated")];
  if (method === "DELETE" && at(/^\/v1\/users\/[^/]+$/)) return [{ type: "user.deleted", data: { deleted: true, id: res.id, object: "user" }, about: res.id }];
  if (method === "POST" && at(/^\/v1\/organizations$/)) return [{ type: "organization.created", data: res, about: res.name }];
  if ((method === "PATCH" && at(/^\/v1\/organizations\/[^/]+(\/metadata)?$/)) || (method === "PUT" && at(/^\/v1\/organizations\/[^/]+\/metadata$/))) return [{ type: "organization.updated", data: res, about: res.name }];
  if (method === "DELETE" && at(/^\/v1\/organizations\/[^/]+$/)) return [{ type: "organization.deleted", data: { deleted: true, id: res.id, object: "organization" }, about: res.id }];
  if (method === "POST" && at(/^\/v1\/organizations\/[^/]+\/memberships$/)) return [{ type: "organizationMembership.created", data: res, about: `${emailOf(res.public_user_data) === "a user" ? res.public_user_data?.identifier : emailOf(res.public_user_data)} in ${res.organization?.name ?? "an organization"}` }];
  if (method === "PATCH" && at(/^\/v1\/organizations\/[^/]+\/memberships\/[^/]+$/)) return [{ type: "organizationMembership.updated", data: res, about: `${res.public_user_data?.identifier ?? "a member"} in ${res.organization?.name ?? "an organization"}` }];
  if (method === "DELETE" && at(/^\/v1\/organizations\/[^/]+\/memberships\/[^/]+$/)) return [{ type: "organizationMembership.deleted", data: res, about: `${res.public_user_data?.identifier ?? "a member"} in ${res.organization?.name ?? "an organization"}` }];
  if (method === "POST" && at(/^\/v1\/organizations\/[^/]+\/invitations$/)) return [{ type: "organizationInvitation.created", data: res, about: res.email_address }];
  if (method === "POST" && at(/^\/v1\/organizations\/[^/]+\/invitations\/bulk$/)) return (Array.isArray(res.data) ? res.data : []).map((i: any) => ({ type: "organizationInvitation.created", data: i, about: i?.email_address }));
  if (method === "POST" && at(/^\/v1\/organizations\/[^/]+\/invitations\/[^/]+\/revoke$/)) return [{ type: "organizationInvitation.revoked", data: res, about: res.email_address }];
  if (method === "POST" && at(/^\/v1\/sessions$/)) return [{ type: "session.created", data: res, about: res.user_id }];
  if (method === "POST" && at(/^\/v1\/sessions\/[^/]+\/revoke$/)) return [{ type: "session.revoked", data: res, about: res.user_id }];
  return [];
}

/** The envelope every Clerk webhook has. */
export function envelope(lk: Lk<any>, type: string, data: unknown, userAgent: string | null) {
  return {
    data,
    event_attributes: { http_request: { client_ip: "127.0.0.1", user_agent: userAgent ?? "" } },
    instance_id: `ins_${deriveHex(lk.sandbox.publicKey, 27)}`,
    object: "event",
    timestamp: lk.now(),
    type,
  };
}

/** Queue the events a successful call made. Returns how many went out. */
export function emitFor(lk: Lk<any>, method: string, path: string, resText: string, userAgent: string | null): number {
  let sent = 0;
  for (const e of eventsFor(method, path, parseJson(resText))) {
    sent += lk.emit({ type: e.type, payload: envelope(lk, e.type, e.data, userAgent), sentence: `Sent Clerk ${e.type} for ${e.about}` }).length;
  }
  return sent;
}

export const traceId = () => randomHex(32);
