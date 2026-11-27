/**
 * The slice of Microsoft Graph sign-in apps call: `GET /v1.0/me`, `GET /v1.0/users/{id | userPrincipalName}`,
 * `GET /v1.0/users`, and `POST .../revokeSignInSessions`. Graph's address here is `<address>/microsoft/v1.0`
 * (real: https://graph.microsoft.com/v1.0), so a Graph client's base URL is `<address>/microsoft`.
 *
 * The plugin answers /me and /users/{object id}; this fills in the rest of Graph's default user properties
 * (learn.microsoft.com/graph/api/user-get: businessPhones, displayName, givenName, jobTitle, mail, mobilePhone,
 * officeLocation, preferredLanguage, surname, userPrincipalName, id), `$select`, lookups by userPrincipalName, and
 * Graph's error body: { error: { code, message, innerError: { date, request-id, client-request-id } } }.
 */
import crypto from "node:crypto";
import { json } from "../../define-app.js";
import { currentLk, type EmulatorParts } from "../kit.js";
import { isInner, revokeSessions, through, userByOid, users, type MsUser } from "./entra.js";

const now = () => new Date().toISOString().replace(/\.\d+Z$/, "");

/** Graph's error answer, with the request ids Graph puts in it and in its headers. */
export function graphError(status: number, code: string, message: string, clientRequestId?: string | null): Response {
  const rid = crypto.randomUUID();
  const crid = clientRequestId && /^[\w-]{1,64}$/.test(clientRequestId) ? clientRequestId : rid;
  return json({ error: { code, message, innerError: { date: now(), "request-id": rid, "client-request-id": crid } } }, status, { "request-id": rid, "client-request-id": crid });
}

export const graphCode = (status: number) =>
  ({ 400: "BadRequest", 401: "InvalidAuthenticationToken", 403: "Authorization_RequestDenied", 404: "Request_ResourceNotFound", 409: "Conflict", 429: "TooManyRequests", 503: "serviceNotAvailable" })[status] ?? (status >= 500 ? "generalException" : "BadRequest");

const DEFAULT_PROPS = ["businessPhones", "displayName", "givenName", "jobTitle", "mail", "mobilePhone", "officeLocation", "preferredLanguage", "surname", "userPrincipalName", "id"];

export function graphUser(u: MsUser): Record<string, unknown> {
  return {
    businessPhones: u.business_phones ?? [],
    displayName: u.name,
    givenName: u.given_name || null,
    jobTitle: u.job_title ?? null,
    mail: u.email ?? null,
    mobilePhone: u.mobile_phone ?? null,
    officeLocation: u.office_location ?? null,
    preferredLanguage: u.preferred_language ?? null,
    surname: u.family_name || null,
    userPrincipalName: u.preferred_username,
    id: u.oid,
  };
}

/** `$select=displayName,mail`: only those properties (and the id is not added back, as Graph does not). */
function selected(base: string, body: Record<string, unknown>, select: string | null, entity = true): Record<string, unknown> {
  if (!select) return { "@odata.context": `${base}/v1.0/$metadata#users${entity ? "/$entity" : ""}`, ...body };
  const keys = select.split(",").map((s) => s.trim()).filter(Boolean);
  const out: Record<string, unknown> = { "@odata.context": `${base}/v1.0/$metadata#users(${keys.join(",")})${entity ? "/$entity" : ""}` };
  for (const k of keys) out[k] = k in body ? body[k] : null;
  return out;
}

export function extendGraph({ app, store }: EmulatorParts) {
  app.use("/v1.0/*", async (c: any, next: () => Promise<void>) => {
    if (isInner(c)) return next();
    const lk = currentLk()!;
    const send = (r: Response) => r;
    const crid = c.req.header("client-request-id");
    const url = new URL(c.req.url);
    const path = url.pathname;
    const who = c.get("authUser") as { login: string; id: number } | undefined;
    if (!who) {
      lk.note({ sentence: "Refused a Microsoft Graph request: the access token is unknown or was not issued by this sandbox", title: "Graph", attention: true });
      return send(graphError(401, "InvalidAuthenticationToken", "Access token validation failure. Invalid audience.", crid));
    }
    const appOnly = who.id === 0;
    const me = /^\/v1\.0\/me(\/|$)/.test(path);
    if (me && appOnly) {
      lk.note({ sentence: "Refused Graph /me: the token is the app's own (client credentials), so there is no signed-in person", title: "Graph /me", attention: true });
      return send(graphError(400, "BadRequest", "/me request is only valid with delegated authentication flow.", crid));
    }
    const select = url.searchParams.get("$select");
    const caller = users(store).find((u) => u.email === who.login);

    // POST /me/revokeSignInSessions and /users/{id}/revokeSignInSessions
    const revoke = /^\/v1\.0\/(?:me|users\/([^/]+))\/revokeSignInSessions$/.exec(path);
    if (revoke && c.req.method === "POST") {
      const target = revoke[1] ? findUser(decodeURIComponent(revoke[1])) : caller;
      if (!target) return send(graphError(404, "Request_ResourceNotFound", `Resource '${revoke[1]}' does not exist or one of its queried reference-property objects are not present.`, crid));
      const n = revokeSessions(store, target);
      lk.note({ sentence: `Revoked ${target.preferred_username}'s Microsoft sign-in sessions (${n} refresh ${n === 1 ? "token" : "tokens"})`, title: "Revoke sign-in sessions" });
      return send(json({ "@odata.context": `${lk.appUrl}/v1.0/$metadata#Edm.Boolean`, value: true }));
    }

    if (c.req.method === "GET" && path === "/v1.0/users") {
      const all = users(store).filter((u) => u.account === "work");
      lk.note({ sentence: `Listed ${all.length} people in the Maple Crew tenant through Microsoft Graph`, title: "Graph users" });
      const value = all.map((u) => {
        const s = selected(lk.appUrl, graphUser(u), select);
        delete s["@odata.context"];
        return s;
      });
      return send(json({ "@odata.context": select ? `${lk.appUrl}/v1.0/$metadata#users(${select})` : `${lk.appUrl}/v1.0/$metadata#users`, value }));
    }

    const one = /^\/v1\.0\/(?:me|users\/([^/]+))$/.exec(path);
    if (c.req.method === "GET" && one) {
      const id = one[1] ? decodeURIComponent(one[1]) : "me";
      let target: MsUser | undefined;
      if (!one[1] || !id.includes("@")) {
        // the plugin answers /me (whose token this is) and /users/{object id}; its answer says who, and it is filled in below
        const res = await through(app, c);
        target = res.status === 200 ? userByOid(store, String(((await res.json()) as any).id)) : undefined;
      } else target = findUser(id); // Graph also takes the userPrincipalName, which the plugin does not
      if (!target) {
        lk.note({ sentence: `Microsoft Graph has nobody called ${id} in this sandbox`, title: "Graph user", attention: true });
        return send(graphError(404, "Request_ResourceNotFound", `Resource '${id}' does not exist or one of its queried reference-property objects are not present.`, crid));
      }
      lk.note({ sentence: one[1] ? `Looked up ${target.preferred_username} through Microsoft Graph` : `Read ${target.preferred_username}'s Microsoft profile (Graph /me)`, title: one[1] ? "Graph user" : "Graph /me" });
      return send(json(selected(lk.appUrl, graphUser(target), select), 200, { "request-id": crypto.randomUUID(), "client-request-id": crid ?? crypto.randomUUID() }));
    }

    const seg = path.split("/").filter(Boolean)[1] ?? "";
    lk.note({ sentence: `Microsoft Graph ${path} is not part of this fake`, title: "Graph", attention: true });
    return send(graphError(400, "BadRequest", `Resource not found for the segment '${seg}'.`, crid));
  });

  function findUser(id: string): MsUser | undefined {
    const lower = id.toLowerCase();
    return users(store).find((u) => u.oid === id || u.preferred_username.toLowerCase() === lower);
  }

  // OpenID Connect's userinfo (Microsoft serves it from Graph: graph.microsoft.com/oidc/userinfo).
  app.use("/oidc/userinfo", async (c: any, next: () => Promise<void>) => {
    const lk = currentLk()!;
    const who = c.get("authUser") as { login: string; id: number } | undefined;
    const u = who ? users(store).find((x) => x.email === who.login) : undefined;
    if (!u) {
      lk.note({ sentence: "Refused Microsoft's userinfo: the token has no signed-in person", title: "Userinfo", attention: true });
      return graphError(401, "InvalidAuthenticationToken", "Access token validation failure. Invalid audience.", c.req.header("client-request-id"));
    }
    void next;
    lk.note({ sentence: `Read ${u.preferred_username}'s OpenID userinfo from Microsoft`, title: "Userinfo" });
    return json({ sub: u.oid, name: u.name, family_name: u.family_name, given_name: u.given_name, email: u.email });
  });
}

export { DEFAULT_PROPS };
