/**
 * Okta's webhooks are Event Hooks (developer.okta.com/docs/concepts/event-hooks):
 *
 *   - registered with the Event Hooks API (`/api/v1/eventHooks`): a name, the event types, and an HTTP channel with the
 *     address, extra headers and an `authScheme` (`{ type: "HEADER", key: "Authorization", value: "<secret>" }`);
 *   - verified once (`POST /api/v1/eventHooks/{id}/lifecycle/verify`): Okta sends a GET carrying
 *     `X-Okta-Verification-Challenge` and expects `{ "verification": "<that value>" }` back;
 *   - then each event is POSTed as `{ eventType: "com.okta.event_hook", eventTypeVersion: "1.0",
 *     cloudEventsVersion: "0.1", source, eventId, eventTime, contentType: "application/json", data: { events: [...] } }`,
 *     each event a System Log event, with the configured Authorization header.
 *
 * Lookalyke sends the same events to the sandbox's "webhooks go to" address too, with the sandbox's signing secret as
 * the Authorization header (there is no verification step for that address: it is set in the dashboard, not in Okta).
 * Every POST goes through Lookalyke's webhook engine (retried, shown in Activity). The verification GET is made here,
 * and only to an address on this machine or the sandbox's "webhooks go to" host (see the app's notes).
 */
import crypto from "node:crypto";
import type { Store } from "@emulators/core";
import { getOktaStore } from "@emulators/okta";
import type { Lk, SignArgs } from "../../define-app.js";
import { deriveHex, randomBase62 } from "../../ids.js";
import { currentLk, isInternal, type EmulatorParts } from "../kit.js";
import { VERSION } from "../../version.js";
import { oktaError, type EventHook, type OktaState } from "./shared.js";

/** The event types this fake sends (Okta's names, from its Event Types catalog). */
export const OKTA_EVENTS = [
  "user.lifecycle.create",
  "user.lifecycle.activate",
  "user.lifecycle.deactivate",
  "user.lifecycle.suspend",
  "user.lifecycle.unsuspend",
  "user.lifecycle.reactivate",
  "user.lifecycle.delete.initiated",
  "user.account.update_profile",
  "user.session.start",
  "group.user_membership.add",
  "group.user_membership.remove",
  "group.lifecycle.create",
  "group.lifecycle.delete",
  "group.profile.update",
  "application.lifecycle.create",
  "application.lifecycle.update",
  "application.lifecycle.activate",
  "application.lifecycle.deactivate",
  "application.lifecycle.delete",
  "application.user_membership.add",
  "application.user_membership.remove",
];

const MESSAGES: Record<string, string> = {
  "user.lifecycle.create": "Create Okta user",
  "user.lifecycle.activate": "Activate Okta user",
  "user.lifecycle.deactivate": "Deactivate Okta user",
  "user.lifecycle.suspend": "Suspend Okta user",
  "user.lifecycle.unsuspend": "Unsuspend Okta user",
  "user.lifecycle.reactivate": "Reactivate Okta user",
  "user.lifecycle.delete.initiated": "Delete Okta user",
  "user.account.update_profile": "Update user profile for Okta",
  "user.session.start": "User login to Okta",
  "group.user_membership.add": "Add user to group membership",
  "group.user_membership.remove": "Remove user from group membership",
  "group.lifecycle.create": "Create okta group",
  "group.lifecycle.delete": "Delete okta group",
  "group.profile.update": "Update group profile",
  "application.lifecycle.create": "Create application",
  "application.lifecycle.update": "Update application",
  "application.lifecycle.activate": "Activate application",
  "application.lifecycle.deactivate": "Deactivate application",
  "application.lifecycle.delete": "Delete application",
  "application.user_membership.add": "Add user to application membership",
  "application.user_membership.remove": "Remove user from application membership",
};

/** The value Okta puts in the hook's configured header: the hook's secret (the sandbox's signing secret for "webhooks go to"). */
export const signOkta = ({ secret }: SignArgs): Record<string, string> => (secret ? { authorization: secret } : {});

/* ------------------------------------------------------------------ */
/* System Log events                                                   */
/* ------------------------------------------------------------------ */

type Actor = { kind: "user"; user: any } | { kind: "client"; clientId: string; label: string } | { kind: "admin" };
type Target = { kind: "user"; user: any } | { kind: "group"; group: any } | { kind: "app"; app: any };

export const ADMIN_LOGIN_KEY = "lk.okta.adminLogin";

const userTarget = (u: any) => ({ id: u.okta_id, type: "User", alternateId: u.login, displayName: u.display_name || `${u.first_name} ${u.last_name}`.trim(), detailEntry: null });

function actorOf(store: any, a: Actor) {
  if (a.kind === "user") return userTarget(a.user);
  if (a.kind === "client") return { id: a.clientId, type: "PublicClientApp", alternateId: a.clientId, displayName: a.label, detailEntry: null };
  const login = store.getData(ADMIN_LOGIN_KEY);
  const admin = login ? getOktaStore(store).users.findOneBy("login", login) : null;
  return admin ? userTarget(admin) : { id: "0oa0000000000000000", type: "SystemPrincipal", alternateId: "system@okta.com", displayName: "Okta System", detailEntry: null };
}

function targetOf(t: Target) {
  if (t.kind === "user") return userTarget(t.user);
  if (t.kind === "group") return { id: t.group.okta_id, type: "UserGroup", alternateId: "unknown", displayName: t.group.name, detailEntry: null };
  return { id: t.app.okta_id, type: "AppInstance", alternateId: t.app.label, displayName: t.app.label, detailEntry: null };
}

export interface SystemEvent {
  event: Record<string, unknown>;
  /** For the Activity sentence: "Jordan Reyes", "Crew leads". */
  about: string;
}

export function systemEvent(lk: Lk<any>, store: any, eventType: string, o: { actor: Actor; targets: Target[]; displayMessage?: string }): SystemEvent {
  const now = new Date(lk.now()).toISOString();
  const targets = o.targets.map(targetOf);
  const tx = lk.requestId ?? randomBase62(24);
  return {
    about: targets.map((t) => t.displayName).filter(Boolean).join(" in ") || (o.actor.kind === "user" ? o.actor.user.login : ""),
    event: {
      uuid: crypto.randomUUID(),
      published: now,
      eventType,
      version: "0",
      displayMessage: o.displayMessage ?? MESSAGES[eventType] ?? eventType,
      severity: "INFO",
      client: { userAgent: { rawUserAgent: "Lookalyke", os: "Unknown", browser: "UNKNOWN" }, zone: "null", device: "Unknown", id: null, ipAddress: "127.0.0.1", geographicalContext: null },
      device: null,
      actor: actorOf(store, o.actor),
      outcome: { result: "SUCCESS", reason: null },
      target: targets,
      transaction: { type: "WEB", id: tx, detail: {} },
      debugContext: { debugData: { requestId: tx } },
      legacyEventType: null,
      authenticationContext: { authenticationProvider: null, credentialProvider: null, credentialType: null, issuer: null, interface: null, authenticationStep: 0, externalSessionId: tx },
      securityContext: { asNumber: null, asOrg: null, isp: null, domain: null, isProxy: null },
      insertionTimestamp: null,
    },
  };
}

const sandboxHookId = (lk: Lk<any>) => `who${deriveHex(`okta-hook:${lk.sandbox.publicKey}`, 17)}`;

function envelope(lk: Lk<any>, hookId: string, ev: SystemEvent) {
  return {
    eventType: "com.okta.event_hook",
    eventTypeVersion: "1.0",
    cloudEventsVersion: "0.1",
    source: `${lk.appUrl}/api/v1/eventHooks/${hookId}`,
    eventId: randomBase62(22),
    data: { events: [ev.event] },
    eventTime: new Date(lk.now()).toISOString(),
    contentType: "application/json",
  };
}

/** Send each event to the verified, active hooks that asked for it, and to the sandbox's "webhooks go to" address. */
export function emitOkta(lk: Lk<OktaState>, events: SystemEvent[]) {
  for (const ev of events) {
    const type = String(ev.event.eventType);
    const what = `${type}${ev.about ? ` for ${ev.about}` : ""}`;
    for (const h of lk.state.eventHooks ?? []) {
      if (h.status !== "ACTIVE" || h.verificationStatus !== "VERIFIED" || !h.events.includes(type)) continue;
      const headers: Record<string, string> = {};
      for (const x of h.headers) headers[x.key.toLowerCase()] = x.value;
      if (h.authKey && h.authValue && h.authKey.toLowerCase() !== "authorization") headers[h.authKey.toLowerCase()] = h.authValue;
      const secret = h.authValue && (!h.authKey || h.authKey.toLowerCase() === "authorization") ? h.authValue : "";
      lk.emit({ type, payload: envelope(lk, h.id, ev), targets: [{ url: h.uri, secret }], onlyTargets: true, headers, sentence: `Okta sent ${what} to the event hook “${h.name}”` });
    }
    if (lk.webhookTarget()) lk.emit({ type, payload: envelope(lk, sandboxHookId(lk), ev), sentence: `Okta sent ${what}` });
  }
}

/* ------------------------------------------------------------------ */
/* What a management call changed                                      */
/* ------------------------------------------------------------------ */

/** What a call is about to change, read before it runs: a DELETE removes the record the event has to name. */
export function captureBefore(store: Store, path: string) {
  const os = getOktaStore(store);
  const seg = path.split("/").slice(3).map((s: string) => decodeURIComponent(s));
  const findUser = (ref: string) => os.users.findOneBy("okta_id", ref) ?? os.users.findOneBy("login", ref) ?? os.users.findOneBy("email", ref);
  const user = seg[0] === "users" && seg[1] ? findUser(seg[1]) : null;
  return {
    user: user ? { ...user } : null,
    group: seg[0] === "groups" && seg[1] ? (os.groups.findOneBy("okta_id", seg[1]) ?? null) : null,
    app: seg[0] === "apps" && seg[1] ? (os.apps.findOneBy("okta_id", seg[1]) ?? null) : null,
  };
}

/** The events Okta's System Log records for a successful management call (and so what event hooks get). */
export function eventsAfter(lk: Lk<OktaState>, store: Store, o: { method: string; path: string; token: string | undefined; before: ReturnType<typeof captureBefore>; body: any }): SystemEvent[] {
  const os = getOktaStore(store);
  const { method, before, body } = o;
  if (method === "GET" || method === "HEAD") return [];
  const seg = o.path.split("/").slice(3).map((s: string) => decodeURIComponent(s));
  const findUser = (ref: string) => os.users.findOneBy("okta_id", ref) ?? os.users.findOneBy("login", ref) ?? os.users.findOneBy("email", ref);
  const access = o.token ? (store.getData("okta.oauth.accessTokens") as Map<string, any> | undefined)?.get(o.token) : null;
  const actor: Actor = isInternal(lk) || !access ? { kind: "admin" } : access.userOktaId ? { kind: "user", user: os.users.findOneBy("okta_id", access.userOktaId) ?? { okta_id: access.userOktaId, login: access.username } } : { kind: "client", clientId: access.clientId, label: os.apps.findOneBy("okta_id", access.clientId)?.label ?? access.clientId };
  const out: SystemEvent[] = [];
  const ev = (type: string, targets: Target[]) => out.push(systemEvent(lk, store, type, { actor, targets }));
  const [res, id, sub, subId] = seg;
  if (res === "users") {
    if (!id && method === "POST" && body?.id) {
      const u = os.users.findOneBy("okta_id", body.id);
      if (u) {
        ev("user.lifecycle.create", [{ kind: "user", user: u }]);
        if (u.status === "ACTIVE") ev("user.lifecycle.activate", [{ kind: "user", user: u }]);
      }
    } else if (id && !sub && (method === "POST" || method === "PUT")) {
      const u = findUser(id);
      if (u) ev("user.account.update_profile", [{ kind: "user", user: u }]);
    } else if (id && sub === "lifecycle" && subId) {
      const u = findUser(id);
      const map: Record<string, string> = { activate: "user.lifecycle.activate", deactivate: "user.lifecycle.deactivate", suspend: "user.lifecycle.suspend", unsuspend: "user.lifecycle.unsuspend", reactivate: "user.lifecycle.reactivate" };
      if (u && map[subId]) ev(map[subId]!, [{ kind: "user", user: u }]);
    } else if (id && !sub && method === "DELETE" && before.user) {
      ev(before.user.status === "DEPROVISIONED" ? "user.lifecycle.delete.initiated" : "user.lifecycle.deactivate", [{ kind: "user", user: before.user }]);
    }
  } else if (res === "groups") {
    if (!id && method === "POST" && body?.id) {
      const g = os.groups.findOneBy("okta_id", body.id);
      if (g) ev("group.lifecycle.create", [{ kind: "group", group: g }]);
    } else if (id && sub === "users" && subId) {
      const g = os.groups.findOneBy("okta_id", id);
      const u = findUser(subId);
      if (g && u) ev(method === "PUT" ? "group.user_membership.add" : "group.user_membership.remove", [{ kind: "user", user: u }, { kind: "group", group: g }]);
    } else if (id && !sub && method === "PUT") {
      const g = os.groups.findOneBy("okta_id", id);
      if (g) ev("group.profile.update", [{ kind: "group", group: g }]);
    } else if (id && !sub && method === "DELETE" && before.group) ev("group.lifecycle.delete", [{ kind: "group", group: before.group }]);
  } else if (res === "apps") {
    if (!id && method === "POST" && body?.id) {
      const a = os.apps.findOneBy("okta_id", body.id);
      if (a) ev("application.lifecycle.create", [{ kind: "app", app: a }]);
    } else if (id && sub === "users" && subId) {
      const a = os.apps.findOneBy("okta_id", id);
      const u = findUser(subId);
      if (a && u) ev(method === "PUT" ? "application.user_membership.add" : "application.user_membership.remove", [{ kind: "user", user: u }, { kind: "app", app: a }]);
    } else if (id && sub === "lifecycle" && (subId === "activate" || subId === "deactivate")) {
      const a = os.apps.findOneBy("okta_id", id);
      if (a) ev(`application.lifecycle.${subId}`, [{ kind: "app", app: a }]);
    } else if (id && !sub && method === "PUT") {
      const a = os.apps.findOneBy("okta_id", id);
      if (a) ev("application.lifecycle.update", [{ kind: "app", app: a }]);
    } else if (id && !sub && method === "DELETE" && before.app) ev("application.lifecycle.delete", [{ kind: "app", app: before.app }]);
  }
  return out;
}

/* ------------------------------------------------------------------ */
/* The Event Hooks API                                                 */
/* ------------------------------------------------------------------ */

function hookView(lk: Lk<any>, h: EventHook) {
  const href = `${lk.appUrl}/api/v1/eventHooks/${h.id}`;
  return {
    id: h.id,
    status: h.status,
    verificationStatus: h.verificationStatus,
    name: h.name,
    created: h.created,
    createdBy: h.createdBy,
    lastUpdated: h.lastUpdated,
    events: { type: "EVENT_TYPE", items: h.events, filter: null },
    channel: {
      type: "HTTP",
      version: "1.0.0",
      config: { uri: h.uri, headers: h.headers, method: "POST", authScheme: h.authKey ? { type: "HEADER", key: h.authKey } : null },
    },
    _links: {
      self: { href, hints: { allow: ["GET", "PUT", "DELETE"] } },
      verify: { href: `${href}/lifecycle/verify`, hints: { allow: ["POST"] } },
      deactivate: { href: `${href}/lifecycle/deactivate`, hints: { allow: ["POST"] } },
    },
  };
}

function readHook(body: any): { error: Response } | { name: string; events: string[]; uri: string; headers: Array<{ key: string; value: string }>; authKey: string | null; authValue: string | null } {
  const causes: Array<{ errorSummary: string }> = [];
  const name = typeof body?.name === "string" ? body.name.trim() : "";
  if (!name) causes.push({ errorSummary: "name: The field cannot be left blank" });
  const items = body?.events?.items;
  if (!Array.isArray(items) || !items.length || items.some((x: unknown) => typeof x !== "string")) causes.push({ errorSummary: "events.items: The field cannot be left blank" });
  const cfg = body?.channel?.config ?? {};
  let uri = "";
  try {
    const u = new URL(String(cfg.uri ?? ""));
    if (u.protocol === "http:" || u.protocol === "https:") uri = u.toString();
  } catch {
    /* not an address */
  }
  if (!uri) causes.push({ errorSummary: "channel.config.uri: The URI is not valid" });
  if (causes.length) return { error: oktaError(400, "E0000001", `Api validation failed: ${causes[0]!.errorSummary.split(":")[0]}`, causes) };
  const headers = Array.isArray(cfg.headers) ? cfg.headers.filter((h: any) => typeof h?.key === "string" && typeof h?.value === "string").map((h: any) => ({ key: h.key, value: h.value })) : [];
  const auth = cfg.authScheme;
  return { name, events: items, uri, headers, authKey: typeof auth?.key === "string" ? auth.key : null, authValue: typeof auth?.value === "string" ? auth.value : null };
}

/** Where the verification GET may go: this machine, or the host the sandbox's "webhooks go to" address points at. */
function mayVerify(lk: Lk<any>, uri: string): boolean {
  const host = new URL(uri).hostname.replace(/^\[|\]$/g, "");
  if (host === "localhost" || host === "::1" || /^127\./.test(host) || host.endsWith(".localhost")) return true;
  const target = lk.webhookTarget();
  try {
    return !!target && new URL(target).hostname === host;
  } catch {
    return false;
  }
}

export function extendEventHooks({ app }: EmulatorParts) {
  const hooks = () => ((currentLk() as Lk<OktaState>).state.eventHooks ??= []);
  const find = (c: any) => hooks().find((h) => h.id === c.req.param("id"));
  const missing = (id: string) => oktaError(404, "E0000007", `Not found: Resource not found: ${id} (EventHook)`);
  const json = async (c: any) => {
    try {
      return await c.req.json();
    } catch {
      return null;
    }
  };

  app.get("/api/v1/eventHooks", (c: any) => c.json(hooks().map((h) => hookView(currentLk()!, h))));
  app.post("/api/v1/eventHooks", async (c: any) => {
    const lk = currentLk() as Lk<OktaState>;
    const r = readHook(await json(c));
    if ("error" in r) return r.error;
    const now = new Date(lk.now()).toISOString();
    const h: EventHook = { id: `who${randomBase62(17)}`, status: "ACTIVE", verificationStatus: "UNVERIFIED", ...r, created: now, lastUpdated: now, createdBy: "00u" + "lookalyke".padEnd(17, "0") };
    hooks().push(h);
    return c.json(hookView(lk, h));
  });
  app.get("/api/v1/eventHooks/:id", (c: any) => {
    const h = find(c);
    return h ? c.json(hookView(currentLk()!, h)) : missing(c.req.param("id"));
  });
  app.put("/api/v1/eventHooks/:id", async (c: any) => {
    const lk = currentLk() as Lk<OktaState>;
    const h = find(c);
    if (!h) return missing(c.req.param("id"));
    const r = readHook(await json(c));
    if ("error" in r) return r.error;
    // Okta: changing the address means verifying again.
    if (r.uri !== h.uri) h.verificationStatus = "UNVERIFIED";
    Object.assign(h, { ...r, authValue: r.authValue ?? (r.authKey === h.authKey ? h.authValue : null), lastUpdated: new Date(lk.now()).toISOString() });
    return c.json(hookView(lk, h));
  });
  app.delete("/api/v1/eventHooks/:id", (c: any) => {
    const list = hooks();
    const h = find(c);
    if (!h) return missing(c.req.param("id"));
    if (h.status === "ACTIVE") return oktaError(403, "E0000006", "You do not have permission to perform the requested action", [{ errorSummary: "Event hook must be deactivated before it can be deleted." }]);
    list.splice(list.indexOf(h), 1);
    return c.body(null, 204);
  });
  for (const [what, status] of [["activate", "ACTIVE"], ["deactivate", "INACTIVE"]] as const) {
    app.post(`/api/v1/eventHooks/:id/lifecycle/${what}`, (c: any) => {
      const lk = currentLk() as Lk<OktaState>;
      const h = find(c);
      if (!h) return missing(c.req.param("id"));
      h.status = status;
      h.lastUpdated = new Date(lk.now()).toISOString();
      return c.json(hookView(lk, h));
    });
  }
  app.post("/api/v1/eventHooks/:id/lifecycle/verify", async (c: any) => {
    const lk = currentLk() as Lk<OktaState>;
    const h = find(c);
    if (!h) return missing(c.req.param("id"));
    const fail = (why: string) => oktaError(400, "E0000001", "Api validation failed: verify", [{ errorSummary: `Verification failed: ${why}` }]);
    if (!mayVerify(lk, h.uri)) return fail(`Lookalyke only sends the verification request to an address on this machine or on the host your "webhooks go to" address points at; ${new URL(h.uri).host} is neither.`);
    const challenge = randomBase62(40);
    const headers: Record<string, string> = { "x-okta-verification-challenge": challenge, "user-agent": `Lookalyke/${VERSION} (+okta event hook verification)` };
    for (const x of h.headers) headers[x.key] = x.value;
    if (h.authKey && h.authValue) headers[h.authKey] = h.authValue;
    try {
      // Okta allows its hooks three seconds to answer.
      const r = await fetch(h.uri, { method: "GET", headers, signal: AbortSignal.timeout(3000), redirect: "manual" });
      const text = await r.text();
      let got: unknown;
      try {
        got = JSON.parse(text)?.verification;
      } catch {
        got = undefined;
      }
      if (!r.ok) return fail(`the endpoint answered ${r.status}.`);
      if (got !== challenge) return fail('the endpoint did not answer { "verification": "<the X-Okta-Verification-Challenge value>" }.');
    } catch (e: any) {
      return fail(`the endpoint could not be reached (${e?.name === "TimeoutError" ? "no answer within 3 seconds" : (e?.message ?? e)}).`);
    }
    h.verificationStatus = "VERIFIED";
    h.lastUpdated = new Date(lk.now()).toISOString();
    lk.note({ sentence: `Verified the Okta event hook “${h.name}” at ${new URL(h.uri).host}: it answered the challenge`, title: "Verify event hook" });
    return c.json(hookView(lk, h));
  });
}
