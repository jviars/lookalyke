/**
 * Linear webhooks, the way Linear sends them, through Lookalyke's engine.
 *
 * The plugin delivers webhooks itself with `fetch(webhook.url)`. Left alone that would skip the engine (no retries, no
 * Activity, no "allowed addresses" check, so a webhook created through the API could point the server at any machine).
 * While the plugin answers a request, this catches those `fetch` calls (see `interceptFetch` in the GitHub folder's kit),
 * and queues each one with `lk.emit`, aimed at that webhook's own URL and signed with its own secret.
 *
 * Linear gives every webhook a secret when it is created; the plugin leaves it empty unless the app sends one, so the
 * insert is wrapped to make one (`lin_wh_...`), shown by `webhookCreate` like Linear does.
 *
 * The plugin's payloads leave out fields Linear's schema marks as always present (`actor.type`, an issue's `number` and
 * `priorityLabel`, a comment's `reactionData`...), which Linear's typed webhook payloads promise to an app. `complete`
 * fills them in from the plugin's own records before the webhook is queued.
 */
import type { Store } from "@emulators/core";
import { getLinearStore } from "@emulators/linear";
import type { SignArgs } from "../../define-app.js";
import { randomBase62 } from "../../ids.js";
import { currentLk, hmac, interceptFetch, quote, uuidFrom } from "../kit.js";

/** The same words the GraphQL API gives for `priorityLabel`. */
const PRIORITY_LABELS = ["No priority", "Urgent", "High", "Medium", "Low"];

type Ls = ReturnType<typeof getLinearStore>;

/** A person as a child of another payload (Linear's UserChildWebhookPayload: id, name, email, url). */
function person(ls: Ls, id: unknown) {
  const u = typeof id === "string" ? ls.users.findOneBy("linear_id", id) : undefined;
  if (!u) return undefined;
  const org = ls.organizations.all()[0];
  return { id: u.linear_id, name: u.name, email: u.email, ...(u.avatar_url ? { avatarUrl: u.avatar_url } : {}), url: `${org?.url ?? "https://linear.app"}/profiles/${encodeURIComponent(u.display_name || u.name)}` };
}

/**
 * The payload as Linear's schema describes it (the `*WebhookPayload` types in Linear's public schema.graphql, which
 * `@linear/sdk/webhooks` types an app's handler with): every field those types mark as required is there.
 *
 *   actor     UserActorWebhookPayload requires id, name, email, url and type ("user"); it has no displayName.
 *   Issue     requires number, priorityLabel, sortOrder, prioritySortOrder, previousIdentifiers, reactionData,
 *             subscriberIds and releases beside what the plugin sends; labels are { id, name, color }; team, creatorId
 *             and assignee are there when known.
 *   Comment   requires reactionData; `issue` and `user` are there when known; the webhook's url ends in
 *             `#comment-<id>` like the example on linear.app/developers/webhooks.
 *   IssueLabel requires isGroup.
 *
 * Linear documents three actions for a data change, "create, update or remove". The plugin sends "archive" and
 * "unarchive" when an issue is archived or brought back; here that is an "update" whose `updatedFrom` holds the
 * `archivedAt` it had before (an inference: the page lists no other action, and archiving changes `archivedAt`).
 */
export function complete(ls: Ls, payload: any): any {
  if (!payload || typeof payload !== "object" || !payload.data || typeof payload.data !== "object") return payload;
  const out = { ...payload, data: { ...payload.data } };
  const d = out.data;
  const actor = payload.actor?.id ? ls.users.findOneBy("linear_id", payload.actor.id) : undefined;
  // An app user (an agent) is not a "user" actor; only people are re-shaped.
  if (actor && !actor.app) out.actor = { ...person(ls, actor.linear_id), type: "user" };
  if (payload.type === "Issue") {
    const issue = ls.issues.findOneBy("linear_id", d.id);
    const team = ls.teams.findOneBy("linear_id", d.teamId);
    const number = issue?.number ?? (Number(String(d.identifier ?? "").split("-").pop()) || 0);
    d.number = number;
    d.priorityLabel = PRIORITY_LABELS[Math.round(Number(d.priority))] ?? PRIORITY_LABELS[0];
    d.sortOrder = -number;
    d.prioritySortOrder = -number;
    d.previousIdentifiers = [];
    d.reactionData = [];
    d.subscriberIds = [...new Set([issue?.creator_id, d.assigneeId].filter((x): x is string => typeof x === "string"))];
    d.releases = [];
    if (issue?.creator_id) d.creatorId = issue.creator_id;
    if (team) d.team = { id: team.linear_id, key: team.key, name: team.name };
    const assignee = person(ls, d.assigneeId);
    if (assignee) d.assignee = assignee;
    d.labels = (Array.isArray(d.labelIds) ? d.labelIds : []).flatMap((id: string) => {
      const l = ls.issueLabels.findOneBy("linear_id", id);
      return l ? [{ id: l.linear_id, name: l.name, color: l.color }] : [];
    });
    if (payload.action === "archive" || payload.action === "unarchive") {
      const was = beforeArchive.get(d.id);
      out.action = "update";
      out.updatedFrom = { archivedAt: was ? was.archivedAt : payload.action === "archive" ? null : (d.updatedAt ?? null), updatedAt: was?.updatedAt ?? d.updatedAt ?? null };
    }
  } else if (payload.type === "Comment") {
    d.reactionData = [];
    const issue = ls.issues.findOneBy("linear_id", d.issueId);
    const team = issue ? ls.teams.findOneBy("linear_id", issue.team_id) : undefined;
    if (issue && team) d.issue = { id: issue.linear_id, identifier: issue.identifier, title: issue.title, description: issue.description, teamId: issue.team_id, team: { id: team.linear_id, key: team.key, name: team.name }, url: issue.url };
    const user = person(ls, d.userId);
    if (user) d.user = user;
    if (issue && d.id) out.url = `${issue.url}#comment-${d.id}`;
  } else if (payload.type === "IssueLabel") {
    d.isGroup = false;
  }
  return out;
}

/** What an issue's `archivedAt` and `updatedAt` were just before it was archived or brought back (for `updatedFrom`). */
const beforeArchive = new Map<string, { archivedAt: string | null; updatedAt: string }>();

/** Remember an issue's `archivedAt` each time the plugin is about to change it. */
export function rememberArchive(store: Store) {
  const col = getLinearStore(store).issues;
  const update = col.update.bind(col);
  col.update = (id, data) => {
    const now = "archived_at" in data ? col.get(id) : undefined;
    if (now) beforeArchive.set(now.linear_id, { archivedAt: now.archived_at, updatedAt: now.updated_at });
    return update(id, data);
  };
}

export function giveWebhooksSecrets(store: Store) {
  const col = getLinearStore(store).webhooks;
  const insert = col.insert.bind(col);
  col.insert = (data) => insert({ ...data, secret: data.secret ?? `lin_wh_${randomBase62(36)}` });
}

/** The plugin keeps every delivery it makes (payload and headers) in its store, which is saved after every request. Keep the last few. */
export function pruneDeliveries(store: Store, keep = 25) {
  const col = getLinearStore(store).webhookDeliveries;
  const all = col.all();
  for (const old of all.slice(0, Math.max(0, all.length - keep))) col.delete(old.id);
}

/** Runs at the start of every request the plugin answers. */
export function captureWebhooks(store: Store) {
  const ls = getLinearStore(store);
  interceptFetch((url, init) => {
    const lk = currentLk();
    const ua = new Headers(init.headers as any).get("user-agent");
    if (!lk || ua !== "Linear-Webhook" || typeof init.body !== "string") return undefined;
    let payload: any;
    try {
      payload = JSON.parse(init.body);
    } catch {
      return undefined;
    }
    payload = complete(ls, payload);
    const hook = ls.webhooks.findOneBy("linear_id", String(payload?.webhookId ?? ""));
    const what = payload?.data?.identifier ? `${payload.data.identifier} ${quote(payload.data.title ?? "", 50)}` : payload?.data?.body ? quote(payload.data.body, 50) : "";
    lk.emit({
      type: `${payload.type}.${payload.action}`,
      payload,
      targets: [{ url: hook?.url ?? url, secret: hook?.secret ?? undefined }],
      onlyTargets: true,
      sentence: `Sent Linear ${payload.type} ${payload.action}${what ? `: ${what}` : ""}`,
    });
    return new Response("queued by Lookalyke", { status: 200 });
  });
}

/**
 * The body for this try. Linear's `webhookTimestamp` is the "UNIX timestamp when the webhook was sent"
 * (linear.app/developers/webhooks), and its SDK refuses a payload whose stamp is more than a minute from now
 * (`LinearWebhookClient.verify`, in every verification path since @linear/sdk 95). A retry or "Send again" that
 * repeated the first body would therefore never be accepted, so each try carries the time it is sent. That Linear
 * re-stamps each of its own retries (after 1 minute, 1 hour and 6 hours) is inferred from those two facts; the page
 * does not say so in as many words.
 */
export function restampLinear({ body, payload, nowMs }: { body: string; payload: unknown; nowMs: number }): string {
  if (!payload || typeof payload !== "object" || typeof (payload as any).webhookTimestamp !== "number") return body;
  return JSON.stringify({ ...(payload as object), webhookTimestamp: nowMs });
}

/** Linear's headers: the event's type, a delivery id, and `Linear-Signature`, the hex HMAC-SHA256 of the raw body. */
export function signLinear({ secret, body, event, deliveryId, payload, timestamp }: SignArgs): Record<string, string> {
  const at = (payload as any)?.webhookTimestamp;
  return {
    "user-agent": "Linear-Webhook",
    "Linear-Delivery": uuidFrom(deliveryId),
    "Linear-Event": event.split(".")[0]!,
    "Linear-Timestamp": String(typeof at === "number" ? at : timestamp * 1000),
    "Linear-Signature": hmac("sha256", secret, body),
  };
}
