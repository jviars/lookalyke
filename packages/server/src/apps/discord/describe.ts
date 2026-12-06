/**
 * Plain-English Activity sentences for the Discord calls that didn't say what they did themselves (reads, mostly), and
 * for every failure: "Couldn't post in #office: Missing Access (Discord error 50001, HTTP 403)".
 */
import type { Note } from "../../define-app.js";
import { describer, parseJson, plural, quote, type DescribeCtx } from "../kit.js";
import { channelName, findGuild, personName, refIn, type DLk } from "./state.js";

const len = (v: unknown) => (Array.isArray(v) ? v.length : 0);
const ch = (c: DescribeCtx) => channelName(c.lk as DLk, c.params.channel);
const guild = (c: DescribeCtx) => findGuild(c.lk as DLk, c.params.guild ?? "")?.name ?? "a server";
const cmdScope = (c: DescribeCtx) => (c.params.guild ? `in ${guild(c)}` : "globally");

const inner = describer("Discord", [
  ["GET /users/@me", (c) => ({ title: "Who am I", ok: c.res?.bot ? `Read the bot's own user, ${c.res.username}` : `Read who is signed in: ${c.res?.global_name ?? c.res?.username ?? "someone"}${c.res?.email ? ` (${c.res.email})` : ""}`, cant: "read the current user" })],
  ["GET /users/@me/guilds", (c) => ({ title: "List servers", ok: `Listed ${plural(len(c.res), "server")}`, cant: "list servers" })],
  ["GET /users/@me/guilds/:guild/member", (c) => ({ title: "Read membership", ok: `Read the signed-in person's membership in ${guild(c)}`, cant: "read a membership" })],
  ["POST /users/@me/channels", () => ({ title: "Open DM", ok: "Opened a DM", cant: "open a DM" })],
  ["DELETE /users/@me/guilds/:guild", (c) => ({ title: "Leave server", ok: `Left ${guild(c)}`, cant: `leave ${guild(c)}` })],
  ["GET /users/:user", (c) => ({ title: "Look up user", ok: `Looked up ${personName(c.lk as DLk, refIn(c.lk as DLk, c.params.user!))}`, cant: `look up user ${c.params.user}` })],
  ["GET /applications/@me", () => ({ title: "Read application", ok: "Read the application", cant: "read the application" })],
  ["PATCH /applications/@me", () => ({ title: "Edit application", ok: "Changed the application", cant: "change the application" })],
  ["GET /oauth2/applications/@me", () => ({ title: "Read application", ok: "Read the application", cant: "read the application" })],
  ["GET /oauth2/@me", (c) => ({ title: "Read authorization", ok: `Read the current authorization (${(c.res?.scopes ?? []).join(" ") || "no scopes"})`, cant: "read the current authorization" })],
  ["POST /oauth2/token", (c) => ({ title: "Token", ok: "Exchanged for an access token", cant: `get a token (${c.body.grant_type ?? "no grant_type"})` })],
  ["POST /oauth2/token/revoke", () => ({ title: "Revoke token", ok: "Revoked a token", cant: "revoke a token" })],
  ["GET /oauth2/authorize", () => ({ title: "Sign-in page", ok: "Showed the Discord authorization page", cant: "show the authorization page" })],
  ["POST /oauth2/authorize", () => ({ title: "Authorize", ok: "Someone authorized the app", cant: "authorize the app" })],

  ["GET /guilds/:guild", (c) => ({ title: "Read server", ok: `Read the server ${c.res?.name ?? guild(c)}`, cant: `read server ${c.params.guild}` })],
  ["GET /guilds/:guild/channels", (c) => ({ title: "List channels", ok: `Listed ${plural(len(c.res), "channel")} in ${guild(c)}`, cant: `list the channels of ${guild(c)}` })],
  ["GET /guilds/:guild/threads/active", (c) => ({ title: "Active threads", ok: `Listed ${plural(len(c.res?.threads), "active thread")} in ${guild(c)}`, cant: `list threads in ${guild(c)}` })],
  ["GET /guilds/:guild/members", (c) => ({ title: "List members", ok: `Listed ${plural(len(c.res), "member")} of ${guild(c)}`, cant: `list the members of ${guild(c)}` })],
  ["GET /guilds/:guild/members/search", (c) => ({ title: "Search members", ok: `Found ${plural(len(c.res), "member")} matching ${quote(c.query.get("query") ?? "", 30)} in ${guild(c)}`, cant: `search the members of ${guild(c)}` })],
  ["GET /guilds/:guild/members/:user", (c) => ({ title: "Read member", ok: `Looked up ${personName(c.lk as DLk, refIn(c.lk as DLk, c.params.user!))} in ${guild(c)}`, cant: `look up member ${c.params.user} in ${guild(c)}` })],
  ["PUT /guilds/:guild/members/:user/roles/:role", (c) => ({ title: "Add role", ok: "Gave a role", cant: `give ${personName(c.lk as DLk, refIn(c.lk as DLk, c.params.user!))} a role` })],
  ["DELETE /guilds/:guild/members/:user/roles/:role", (c) => ({ title: "Remove role", ok: "Took a role away", cant: `take a role from ${personName(c.lk as DLk, refIn(c.lk as DLk, c.params.user!))}` })],
  ["GET /guilds/:guild/roles", (c) => ({ title: "List roles", ok: `Listed ${plural(len(c.res), "role")} in ${guild(c)}`, cant: `list the roles of ${guild(c)}` })],
  ["GET /guilds/:guild/roles/:role", (c) => ({ title: "Read role", ok: `Read the role ${c.res?.name ?? c.params.role}`, cant: `read role ${c.params.role}` })],
  ["GET /guilds/:guild/webhooks", (c) => ({ title: "List webhooks", ok: `Listed ${plural(len(c.res), "webhook")} in ${guild(c)}`, cant: `list the webhooks of ${guild(c)}` })],

  ["GET /channels/:channel", (c) => ({ title: "Read channel", ok: `Read ${ch(c)}`, cant: `read ${ch(c)}` })],
  ["PATCH /channels/:channel", (c) => ({ title: "Edit channel", ok: `Changed ${ch(c)}`, cant: `change ${ch(c)}` })],
  ["POST /channels/:channel/typing", (c) => ({ title: "Typing", ok: `Showed “Maple Ridge Dispatch is typing…” in ${ch(c)}`, cant: `show typing in ${ch(c)}` })],
  ["GET /channels/:channel/messages", (c) => ({ title: "Read messages", ok: `Read ${plural(len(c.res), "message")} in ${ch(c)}`, cant: `read the messages in ${ch(c)}` })],
  ["POST /channels/:channel/messages", (c) => ({ title: "Post message", ok: `Posted in ${ch(c)}`, cant: `post in ${ch(c)}` })],
  ["POST /channels/:channel/messages/bulk-delete", (c) => ({ title: "Bulk delete", ok: `Deleted messages in ${ch(c)}`, cant: `delete messages in ${ch(c)}` })],
  ["GET /channels/:channel/messages/pins", (c) => ({ title: "List pins", ok: `Listed ${plural(len(c.res?.items), "pinned message")} in ${ch(c)}`, cant: `list the pins in ${ch(c)}` })],
  ["GET /channels/:channel/pins", (c) => ({ title: "List pins", ok: `Listed ${plural(len(c.res), "pinned message")} in ${ch(c)}`, cant: `list the pins in ${ch(c)}` })],
  ["PUT /channels/:channel/messages/pins/:message", (c) => ({ title: "Pin", ok: `Pinned a message in ${ch(c)}`, cant: `pin a message in ${ch(c)}` })],
  ["DELETE /channels/:channel/messages/pins/:message", (c) => ({ title: "Unpin", ok: `Unpinned a message in ${ch(c)}`, cant: `unpin a message in ${ch(c)}` })],
  ["PUT /channels/:channel/pins/:message", (c) => ({ title: "Pin", ok: `Pinned a message in ${ch(c)}`, cant: `pin a message in ${ch(c)}` })],
  ["DELETE /channels/:channel/pins/:message", (c) => ({ title: "Unpin", ok: `Unpinned a message in ${ch(c)}`, cant: `unpin a message in ${ch(c)}` })],
  ["GET /channels/:channel/messages/:message", (c) => ({ title: "Read message", ok: `Read ${c.res?.content ? quote(c.res.content, 50) : "a message"} in ${ch(c)}`, cant: `read message ${c.params.message} in ${ch(c)}` })],
  ["PATCH /channels/:channel/messages/:message", (c) => ({ title: "Edit message", ok: `Edited a message in ${ch(c)}`, cant: `edit a message in ${ch(c)}` })],
  ["DELETE /channels/:channel/messages/:message", (c) => ({ title: "Delete message", ok: `Deleted a message in ${ch(c)}`, cant: `delete a message in ${ch(c)}` })],
  ["PUT /channels/:channel/messages/:message/reactions/:emoji/@me", (c) => ({ title: "React", ok: `Reacted ${c.params.emoji} in ${ch(c)}`, cant: `react ${c.params.emoji} in ${ch(c)}` })],
  ["DELETE /channels/:channel/messages/:message/reactions/:emoji/:user", (c) => ({ title: "Remove reaction", ok: `Removed a reaction in ${ch(c)}`, cant: `remove a reaction in ${ch(c)}` })],
  ["GET /channels/:channel/messages/:message/reactions/:emoji", (c) => ({ title: "Reactions", ok: `Listed ${plural(len(c.res), "person", "people")} who reacted ${c.params.emoji} in ${ch(c)}`, cant: `list reactions in ${ch(c)}` })],
  ["DELETE /channels/:channel/messages/:message/reactions/:emoji", (c) => ({ title: "Clear reaction", ok: `Cleared every ${c.params.emoji} on a message in ${ch(c)}`, cant: `clear reactions in ${ch(c)}` })],
  ["DELETE /channels/:channel/messages/:message/reactions", (c) => ({ title: "Clear reactions", ok: `Cleared all reactions on a message in ${ch(c)}`, cant: `clear reactions in ${ch(c)}` })],
  ["POST /channels/:channel/messages/:message/threads", (c) => ({ title: "Start thread", ok: `Started a thread in ${ch(c)}`, cant: `start a thread from a message in ${ch(c)}` })],
  ["POST /channels/:channel/threads", (c) => ({ title: "Start thread", ok: `Started a thread in ${ch(c)}`, cant: `start a thread in ${ch(c)}` })],
  ["GET /channels/:channel/thread-members", (c) => ({ title: "Thread members", ok: `Listed ${plural(len(c.res), "member")} of ${ch(c)}`, cant: `list the members of ${ch(c)}` })],
  ["GET /channels/:channel/thread-members/:user", (c) => ({ title: "Thread member", ok: `Looked up a member of ${ch(c)}`, cant: `look up a member of ${ch(c)}` })],
  ["PUT /channels/:channel/thread-members/:user", (c) => ({ title: "Join thread", ok: `Joined ${ch(c)}`, cant: `join ${ch(c)}` })],
  ["DELETE /channels/:channel/thread-members/:user", (c) => ({ title: "Leave thread", ok: `Left ${ch(c)}`, cant: `leave ${ch(c)}` })],
  ["POST /channels/:channel/webhooks", (c) => ({ title: "Create webhook", ok: `Created a webhook in ${ch(c)}`, cant: `create a webhook in ${ch(c)}` })],
  ["GET /channels/:channel/webhooks", (c) => ({ title: "List webhooks", ok: `Listed ${plural(len(c.res), "webhook")} in ${ch(c)}`, cant: `list the webhooks in ${ch(c)}` })],

  ["GET /webhooks/:webhook/:token/messages/:message", (c) => ({ title: "Read response", ok: c.params.message === "@original" ? "Read an interaction's original response" : "Read a webhook's message", cant: c.params.message === "@original" ? "read an interaction's original response" : "read a webhook's message" })],
  ["PATCH /webhooks/:webhook/:token/messages/:message", (c) => ({ title: "Edit response", ok: "Edited a webhook's message", cant: c.params.message === "@original" ? "edit an interaction's original response" : "edit a webhook's message" })],
  ["DELETE /webhooks/:webhook/:token/messages/:message", (c) => ({ title: "Delete response", ok: "Deleted a webhook's message", cant: c.params.message === "@original" ? "delete an interaction's original response" : "delete a webhook's message" })],
  ["POST /webhooks/:webhook/:token", () => ({ title: "Execute webhook", ok: "Posted with a webhook", cant: "post with a webhook (or send an interaction followup)" })],
  ["GET /webhooks/:webhook/:token", (c) => ({ title: "Read webhook", ok: `Read the webhook ${quote(c.res?.name ?? "", 40)} with its token`, cant: "read a webhook with its token" })],
  ["PATCH /webhooks/:webhook/:token", () => ({ title: "Edit webhook", ok: "Changed a webhook", cant: "change a webhook with its token" })],
  ["DELETE /webhooks/:webhook/:token", () => ({ title: "Delete webhook", ok: "Deleted a webhook", cant: "delete a webhook with its token" })],
  ["GET /webhooks/:webhook", (c) => ({ title: "Read webhook", ok: `Read the webhook ${quote(c.res?.name ?? "", 40)}`, cant: `read webhook ${c.params.webhook}` })],
  ["PATCH /webhooks/:webhook", () => ({ title: "Edit webhook", ok: "Changed a webhook", cant: "change a webhook" })],
  ["DELETE /webhooks/:webhook", () => ({ title: "Delete webhook", ok: "Deleted a webhook", cant: "delete a webhook" })],
  ["POST /interactions/:id/:token/callback", () => ({ title: "Answer interaction", ok: "Answered an interaction", cant: "answer an interaction" })],

  ["GET /applications/:app/commands", (c) => ({ title: "List commands", ok: `Listed ${plural(len(c.res), "global command")}`, cant: "list the global commands" })],
  ["GET /applications/:app/guilds/:guild/commands", (c) => ({ title: "List commands", ok: `Listed ${plural(len(c.res), "command")} in ${guild(c)}`, cant: `list the commands in ${guild(c)}` })],
  ["POST /applications/:app/commands", (c) => ({ title: "Register command", ok: `Registered /${c.body.name}`, cant: `register /${c.body.name ?? "a command"} ${cmdScope(c)}` })],
  ["POST /applications/:app/guilds/:guild/commands", (c) => ({ title: "Register command", ok: `Registered /${c.body.name}`, cant: `register /${c.body.name ?? "a command"} ${cmdScope(c)}` })],
  ["PUT /applications/:app/commands", (c) => ({ title: "Register commands", ok: "Replaced the global commands", cant: `replace the commands ${cmdScope(c)}` })],
  ["PUT /applications/:app/guilds/:guild/commands", (c) => ({ title: "Register commands", ok: "Replaced the server's commands", cant: `replace the commands ${cmdScope(c)}` })],
  ["GET /applications/:app/commands/:command", (c) => ({ title: "Read command", ok: `Read /${c.res?.name ?? c.params.command}`, cant: `read command ${c.params.command}` })],
  ["GET /applications/:app/guilds/:guild/commands/:command", (c) => ({ title: "Read command", ok: `Read /${c.res?.name ?? c.params.command}`, cant: `read command ${c.params.command}` })],
  ["PATCH /applications/:app/commands/:command", (c) => ({ title: "Edit command", ok: "Changed a command", cant: `change command ${c.params.command}` })],
  ["PATCH /applications/:app/guilds/:guild/commands/:command", (c) => ({ title: "Edit command", ok: "Changed a command", cant: `change command ${c.params.command}` })],
  ["DELETE /applications/:app/commands/:command", (c) => ({ title: "Remove command", ok: "Removed a command", cant: `remove command ${c.params.command}` })],
  ["DELETE /applications/:app/guilds/:guild/commands/:command", (c) => ({ title: "Remove command", ok: "Removed a command", cant: `remove command ${c.params.command}` })],
  ["GET /attachments/:sandbox/:channel/:id/:name", (c) => ({ title: "Download file", ok: `Downloaded ${quote(decodeURIComponent(c.params.name ?? "a file"), 50)}`, cant: "download a file" })],
]);

/** The first field error inside a 50035 answer: "embeds.0.title: Must be 256 or fewer in length." */
function firstFieldError(errors: any, path: string[] = []): string | null {
  if (!errors || typeof errors !== "object") return null;
  if (Array.isArray(errors._errors) && errors._errors[0]?.message) return `${path.length ? `${path.join(".")}: ` : ""}${errors._errors[0].message}`;
  for (const [k, v] of Object.entries(errors)) {
    if (k === "_errors") continue;
    const hit = firstFieldError(v, [...path, k]);
    if (hit) return hit;
  }
  return null;
}

/** The path a describer reads: the version prefix taken off. */
export const plainPath = (path: string) => path.replace(/%40/gi, "@").replace(/^\/api(\/v\d+)?(?=\/|$)/, "") || "/";

export function describeDiscord(req: { method: string; path: string; status: number; query: URLSearchParams; body: string | null; response: string | null; lk: any }): Note | void {
  const path = plainPath(req.path);
  const res = parseJson(req.response);
  const note = inner({ ...req, path }) ?? (req.status >= 400 ? { title: `${req.method} ${path}`.slice(0, 60), sentence: `Couldn't call Discord ${req.method} ${path}` } : undefined);
  if (!note || req.status < 400) return note;
  // Name Discord's own code, and the field a 50035 is about.
  const code = typeof res?.code === "number" ? res.code : null;
  const field = code === 50035 ? firstFieldError(res?.errors) : null;
  const what = typeof res?.message === "string" ? res.message : typeof res?.error === "string" ? `${res.error}${res.error_description ? ` (${res.error_description})` : ""}` : "";
  const cant = (note.sentence ?? "").replace(/^Couldn't /, "").replace(/(: .*)? \(Discord answered \d+\)$/, "");
  return { title: note.title, sentence: `Couldn't ${cant}${what ? `: ${what}` : ""}${field ? ` — ${field}` : ""} (${code !== null ? `Discord error ${code}, ` : ""}HTTP ${req.status})`, attention: true };
}
