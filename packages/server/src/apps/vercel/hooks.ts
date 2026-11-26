/**
 * Vercel webhooks.
 *
 * The plugin has none, so this adds both halves. The management API: `POST /v1/webhooks` (answers the signing secret
 * once, like Vercel), `GET /v1/webhooks`, `GET /v1/webhooks/:id`, `DELETE /v1/webhooks/:id`, kept in the app's saved
 * state. And the events: what the plugin did for a call becomes a Vercel event (`deployment.created`,
 * `deployment.succeeded`, `deployment.ready`, `deployment.canceled`, `deployment.error`, `project.created`,
 * `project.removed`, `domain.created`) sent to every hook that asked for it, signed like Vercel: the
 * `x-vercel-signature` header is the hex HMAC-SHA1 of the raw body, keyed with that hook's secret. The sandbox's own
 * "webhooks go to" address also gets every event, signed with the sandbox's webhook secret.
 */
import { getVercelStore } from "@emulators/vercel";
import type { Lk, SignArgs } from "../../define-app.js";
import { randomBase62 } from "../../ids.js";
import { currentLk, hmac, parseJson, type EmulatorParts } from "../kit.js";

export interface VercelHook {
  id: string;
  url: string;
  events: string[];
  projectIds: string[];
  ownerId: string;
  secret: string;
  createdAt: number;
  updatedAt: number;
}

/** Events a webhook may ask for. */
export const VERCEL_EVENTS = [
  "deployment.created",
  "deployment.succeeded",
  "deployment.ready",
  "deployment.error",
  "deployment.canceled",
  "deployment.promoted",
  "deployment.check-rerequested",
  "domain.created",
  "project.created",
  "project.removed",
  "project.renamed",
  "budget.reached",
  "budget.reset",
  "integration-configuration.removed",
  "integration-configuration.permission-upgraded",
  "integration-configuration.scope-change-confirmed",
  "attack.detected",
  "firewall.attack",
];

/** `x-vercel-signature`: the hex HMAC-SHA1 of the raw body. */
export function signVercel({ secret, body }: SignArgs): Record<string, string> {
  return { "user-agent": "Vercel Webhooks (Lookalyke)", "x-vercel-signature": hmac("sha1", secret, body) };
}

const badRequest = (c: any, message: string) => c.json({ error: { code: "bad_request", message } }, 400);
const publicHook = ({ secret: _s, ...rest }: VercelHook) => rest;

export function extendWebhookApi({ app, store }: EmulatorParts) {
  const vs = getVercelStore(store);
  const hooks = (lk: Lk<any>): VercelHook[] => (lk.state.hooks ??= []);
  const owner = (c: any): string | undefined => {
    const team = c.req.query("teamId") ?? (c.req.query("slug") ? vs.teams.findOneBy("slug", c.req.query("slug"))?.uid : undefined);
    if (team) return team;
    const who = c.get("authUser");
    return who ? vs.users.findOneBy("username", who.login)?.uid : undefined;
  };
  const gate = (c: any) => (c.get("authUser") ? null : c.json({ error: { code: "not_authenticated", message: "Authentication required" } }, 401));
  const notFound = (c: any) => c.json({ error: { code: "not_found", message: "Webhook not found" } }, 404);

  app.post("/v1/webhooks", async (c: any) => {
    const denied = gate(c);
    if (denied) return denied;
    const lk = currentLk()!;
    let body: any;
    try {
      body = await c.req.json();
    } catch {
      return badRequest(c, "Invalid JSON body");
    }
    if (typeof body?.url !== "string" || !/^https?:\/\//i.test(body.url)) return badRequest(c, "Invalid request: `url` should be a valid URL");
    if (!Array.isArray(body.events) || body.events.length === 0) return badRequest(c, "Invalid request: `events` should NOT have fewer than 1 items");
    const bad = body.events.findIndex((e: unknown) => typeof e !== "string" || !VERCEL_EVENTS.includes(e));
    if (bad >= 0) return badRequest(c, `Invalid request: \`events[${bad}]\` should be equal to one of the allowed values: ${VERCEL_EVENTS.slice(0, 8).join(", ")}...`);
    const now = lk.now();
    const hook: VercelHook = { id: lk.id("account_hook", 24), url: body.url, events: body.events, projectIds: Array.isArray(body.projectIds) ? body.projectIds.map(String) : [], ownerId: owner(c) ?? "unknown", secret: randomBase62(32), createdAt: now, updatedAt: now };
    hooks(lk).push(hook);
    return c.json({ secret: hook.secret, ...publicHook(hook) });
  });
  app.get("/v1/webhooks", (c: any) => {
    const denied = gate(c);
    if (denied) return denied;
    const o = owner(c);
    return c.json(hooks(currentLk()!).filter((h) => h.ownerId === o).map(publicHook));
  });
  app.get("/v1/webhooks/:id", (c: any) => {
    const denied = gate(c);
    if (denied) return denied;
    const h = hooks(currentLk()!).find((x) => x.id === c.req.param("id") && x.ownerId === owner(c));
    return h ? c.json(publicHook(h)) : notFound(c);
  });
  app.delete("/v1/webhooks/:id", (c: any) => {
    const denied = gate(c);
    if (denied) return denied;
    const lk = currentLk()!;
    const list = hooks(lk);
    const i = list.findIndex((x) => x.id === c.req.param("id") && x.ownerId === owner(c));
    if (i < 0) return notFound(c);
    list.splice(i, 1);
    return c.body(null, 204);
  });
}

/* ------------------------------------------------------------------ */
/* Events                                                              */
/* ------------------------------------------------------------------ */

const host = (u: unknown) => {
  try {
    return new URL(String(u)).host;
  } catch {
    return String(u ?? "an address");
  }
};

/** Queue one Vercel event: to each hook that asked for it (for this project), and to the sandbox's own address. Returns how many went out. */
export function emitVercel(lk: Lk<any>, type: string, projectId: string | undefined, payload: Record<string, unknown>, about: string): number {
  const envelope = { id: randomBase62(25), type, createdAt: lk.now(), region: "iad1", payload };
  const mine: VercelHook[] = ((lk.state as any).hooks ?? []).filter((h: VercelHook) => h.events.includes(type) && (h.projectIds.length === 0 || (projectId && h.projectIds.includes(projectId))));
  let sent = 0;
  for (const h of mine) sent += lk.emit({ type, payload: envelope, targets: [{ url: h.url, secret: h.secret }], onlyTargets: true, sentence: `Sent Vercel ${type} for ${about} to ${host(h.url)}` }).length;
  const target = lk.webhookTarget();
  if (target && !mine.some((h) => h.url === target)) sent += lk.emit({ type, payload: envelope, sentence: `Sent Vercel ${type} for ${about}` }).length;
  return sent;
}

/** The payload Vercel sends for a deployment event. */
export function deploymentPayload(lk: Lk<any>, d: any, teamId?: string | null) {
  return {
    user: { id: d.creator?.uid ?? null },
    team: { id: teamId ?? null },
    deployment: { id: d.id ?? d.uid, meta: d.meta ?? {}, url: d.url, name: d.name, inspectorUrl: d.inspectorUrl },
    links: { deployment: d.inspectorUrl, project: `${lk.appUrl}/projects/${d.name}` },
    name: d.name,
    plan: d.plan ?? "hobby",
    project: { id: d.projectId },
    regions: d.regions ?? [],
    target: d.target ?? null,
    type: "LAMBDAS",
    url: d.url,
  };
}

const deploymentAbout = (d: any) => `${d.name} (${d.target ?? "preview"})`;

/** What a successful call means as Vercel events, queued. Returns how many went out. */
export function emitFor(lk: Lk<any>, method: string, path: string, query: URLSearchParams, resText: string): number {
  const teamId = query.get("teamId");
  let sent = 0;
  if (method === "DELETE" && /^\/v9\/projects\/[^/]+$/.test(path)) {
    const id = decodeURIComponent(path.split("/")[3]!);
    return emitVercel(lk, "project.removed", id, { user: { id: null }, team: { id: teamId }, project: { id } }, id);
  }
  const res = parseJson(resText);
  if (!res || typeof res !== "object") return 0;
  if (method === "POST" && /^\/v13\/deployments$/.test(path)) {
    const p = deploymentPayload(lk, res, teamId);
    sent += emitVercel(lk, "deployment.created", res.projectId, p, deploymentAbout(res));
    if (res.state === "READY" || res.readyState === "READY") {
      sent += emitVercel(lk, "deployment.succeeded", res.projectId, p, deploymentAbout(res));
      sent += emitVercel(lk, "deployment.ready", res.projectId, p, deploymentAbout(res));
    }
  } else if (method === "PATCH" && /^\/v12\/deployments\/[^/]+\/cancel$/.test(path)) {
    sent += emitVercel(lk, "deployment.canceled", res.projectId, deploymentPayload(lk, res, teamId), deploymentAbout(res));
  } else if (method === "POST" && /^\/v11\/projects$/.test(path)) {
    sent += emitVercel(lk, "project.created", res.id, { user: { id: null }, team: { id: teamId }, project: { id: res.id, name: res.name } }, res.name);
  } else if (method === "POST" && /^\/v10\/projects\/[^/]+\/domains$/.test(path)) {
    sent += emitVercel(lk, "domain.created", res.projectId, { user: { id: null }, team: { id: teamId }, project: { id: res.projectId }, domain: { name: res.name, delegated: false } }, res.name);
  }
  return sent;
}
