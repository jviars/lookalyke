/**
 * Plain-English Activity sentences for Slack: "Posted “Crew north is on it” in #jobs".
 *
 * Slack answers almost every failure with HTTP 200 and `{ ok: false, error }`, so a row is a failure when either the
 * status is 400+ or `ok` is false; that row is flagged to look at, and names Slack's error code.
 */
import type { Lk, Note } from "../../define-app.js";
import { parseBodyText, parseJson, plural, quote, type Described } from "../kit.js";
import { channelName, personName } from "./hooks.js";

interface Ctx {
  body: Record<string, any>;
  res: any;
  lk: Lk<any>;
  method: string;
  query: URLSearchParams;
}
type Make = (c: Ctx) => Described;

const arg = (c: Ctx, k: string) => c.body[k] ?? c.query.get(k) ?? undefined;
const where = (c: Ctx, k = "channel") => channelName(c.lk, c.res?.channel?.id ?? c.res?.channel ?? arg(c, k));
const who = (c: Ctx, k = "user") => personName(c.lk, arg(c, k));
const len = (v: unknown) => (Array.isArray(v) ? v.length : 0);
const textOf = (c: Ctx) => {
  const t = c.res?.message?.text ?? arg(c, "text") ?? arg(c, "markdown_text");
  if (t) return quote(t, 60);
  const blocks = parseJson(typeof c.body.blocks === "string" ? c.body.blocks : null) ?? c.body.blocks;
  return Array.isArray(blocks) ? `a message of ${plural(blocks.length, "block")}` : "a message";
};
const fileName = (c: Ctx) => {
  const f = c.res?.files?.[0] ?? c.res?.file;
  return f?.title || f?.name ? quote(f.title || f.name, 50) : "a file";
};

const METHODS: Record<string, Make> = {
  "auth.test": (c) => ({ title: "Check token", ok: `Checked the Slack token: it is ${c.res?.bot_id ? "the bot" : ""} @${c.res?.user ?? "?"} in ${c.res?.team ?? "the workspace"}`.replace("  ", " "), cant: "check the token" }),
  "auth.revoke": (c) => ({ title: "Revoke token", ok: c.res?.revoked ? "Revoked a Slack token" : "Asked to revoke a Slack token; it was kept", cant: "revoke a token" }),
  "chat.postMessage": (c) => ({ title: "Post message", ok: `Posted ${textOf(c)} ${arg(c, "thread_ts") ? "in a thread in" : "in"} ${where(c)}`, cant: `post in ${where(c)}` }),
  "chat.postEphemeral": (c) => ({ title: "Post ephemeral", ok: `Showed ${who(c)} a message only they can see in ${where(c)}: ${textOf(c)}`, cant: `show ${who(c)} a message in ${where(c)}` }),
  "chat.update": (c) => ({ title: "Edit message", ok: `Edited a message in ${where(c)} to ${textOf(c)}`, cant: `edit a message in ${where(c)}` }),
  "chat.delete": (c) => ({ title: "Delete message", ok: `Deleted a message in ${where(c)}`, cant: `delete a message in ${where(c)}` }),
  "chat.getPermalink": (c) => ({ title: "Permalink", ok: `Got the link to a message in ${where(c)}`, cant: "get a message link" }),
  "chat.scheduleMessage": (c) => ({ title: "Schedule message", ok: `Scheduled ${textOf(c)} for ${where(c)} at ${new Date(Number(arg(c, "post_at")) * 1000).toISOString().replace(".000Z", "Z")}`, cant: `schedule a message for ${where(c)}` }),
  "chat.deleteScheduledMessage": (c) => ({ title: "Unschedule message", ok: `Cancelled a scheduled message for ${where(c)}`, cant: "cancel a scheduled message" }),
  "chat.scheduledMessages.list": (c) => ({ title: "List scheduled", ok: `Listed ${plural(len(c.res?.scheduled_messages), "scheduled message")}`, cant: "list scheduled messages" }),
  "chat.meMessage": (c) => ({ title: "Post /me", ok: `Posted a /me message ${textOf(c)} in ${where(c)}`, cant: `post in ${where(c)}` }),

  "conversations.list": (c) => ({ title: "List channels", ok: `Listed ${plural(len(c.res?.channels), "channel")}`, cant: "list channels" }),
  "conversations.info": (c) => ({ title: "Read channel", ok: `Looked up ${where(c)}`, cant: `look up ${where(c)}` }),
  "conversations.create": (c) => ({ title: "Create channel", ok: `Created channel #${c.res?.channel?.name ?? arg(c, "name")}`, cant: `create channel #${arg(c, "name") ?? ""}` }),
  "conversations.history": (c) => ({ title: "Read history", ok: `Read ${plural(len(c.res?.messages), "message")} in ${where(c)}`, cant: `read ${where(c)}` }),
  "conversations.replies": (c) => ({ title: "Read thread", ok: `Read a thread of ${plural(len(c.res?.messages), "message")} in ${where(c)}`, cant: `read a thread in ${where(c)}` }),
  "conversations.join": (c) => ({ title: "Join channel", ok: `Joined ${where(c)}`, cant: `join ${where(c)}` }),
  "conversations.leave": (c) => ({ title: "Leave channel", ok: `Left ${where(c)}`, cant: `leave ${where(c)}` }),
  "conversations.invite": (c) => ({ title: "Invite to channel", ok: `Added ${String(arg(c, "users") ?? "").split(",").filter(Boolean).map((u) => personName(c.lk, u.trim())).join(", ")} to ${where(c)}`, cant: `add people to ${where(c)}` }),
  "conversations.kick": (c) => ({ title: "Remove from channel", ok: `Removed ${who(c)} from ${where(c)}`, cant: `remove ${who(c)} from ${where(c)}` }),
  "conversations.archive": (c) => ({ title: "Archive channel", ok: `Archived ${where(c)}`, cant: `archive ${where(c)}` }),
  "conversations.unarchive": (c) => ({ title: "Unarchive channel", ok: `Unarchived ${where(c)}`, cant: `unarchive ${where(c)}` }),
  "conversations.rename": (c) => ({ title: "Rename channel", ok: `Renamed a channel to #${c.res?.channel?.name ?? arg(c, "name")}`, cant: "rename a channel" }),
  "conversations.setTopic": (c) => ({ title: "Set topic", ok: `Set the topic of ${where(c)} to ${quote(arg(c, "topic") ?? "", 60)}`, cant: `set the topic of ${where(c)}` }),
  "conversations.setPurpose": (c) => ({ title: "Set purpose", ok: `Set the purpose of ${where(c)}`, cant: `set the purpose of ${where(c)}` }),
  "conversations.open": (c) => ({ title: "Open DM", ok: `Opened ${where(c)}`, cant: "open a direct message" }),
  "conversations.close": (c) => ({ title: "Close DM", ok: `Closed ${where(c)}`, cant: "close a direct message" }),
  "conversations.mark": (c) => ({ title: "Mark read", ok: `Marked ${where(c)} read`, cant: `mark ${where(c)} read` }),
  "conversations.members": (c) => ({ title: "List members", ok: `Listed ${plural(len(c.res?.members), "member")} of ${where(c)}`, cant: `list the members of ${where(c)}` }),

  "users.list": (c) => ({ title: "List people", ok: `Listed ${plural(len(c.res?.members), "person", "people")} in the workspace`, cant: "list people" }),
  "users.info": (c) => ({ title: "Look up person", ok: `Looked up ${c.res?.user?.real_name ?? who(c)}`, cant: `look up ${arg(c, "user") ?? "a person"}` }),
  "users.lookupByEmail": (c) => ({ title: "Find by email", ok: `Found ${c.res?.user?.real_name ?? "someone"} by email ${arg(c, "email")}`, cant: `find ${arg(c, "email") ?? "an email"}` }),
  "users.profile.get": (c) => ({ title: "Read profile", ok: `Read the profile of ${c.res?.profile?.real_name ?? "the signed-in person"}`, cant: "read a profile" }),
  "users.profile.set": (c) => ({ title: "Change profile", ok: `Changed the profile of ${c.res?.profile?.real_name ?? "the signed-in person"}`, cant: "change a profile" }),
  "users.getPresence": (c) => ({ title: "Presence", ok: `${arg(c, "user") ? who(c) : "The signed-in person"} is ${c.res?.presence ?? "?"}`, cant: "read presence" }),
  "users.setPresence": (c) => ({ title: "Set presence", ok: `Set presence to ${arg(c, "presence")}`, cant: "set presence" }),

  "reactions.add": (c) => ({ title: "Add reaction", ok: `Reacted :${arg(c, "name")}: to a message in ${where(c)}`, cant: `react to a message in ${where(c)}` }),
  "reactions.remove": (c) => ({ title: "Remove reaction", ok: `Took back :${arg(c, "name")}: on a message in ${where(c)}`, cant: `remove a reaction in ${where(c)}` }),
  "reactions.get": (c) => ({ title: "Read reactions", ok: `Read the reactions on a message in ${where(c)}`, cant: "read reactions" }),

  "files.getUploadURLExternal": (c) => ({ title: "Start upload", ok: `Got an upload address for ${quote(arg(c, "filename") ?? "a file", 50)}`, cant: `start uploading ${quote(arg(c, "filename") ?? "a file", 50)}` }),
  "files.completeUploadExternal": (c) => {
    const to = arg(c, "channel_id") ?? arg(c, "channels");
    return { title: "Finish upload", ok: to ? `Shared ${fileName(c)} in ${channelName(c.lk, String(to).split(",")[0])}` : `Finished uploading ${fileName(c)}`, cant: "finish an upload" };
  },
  "files.info": (c) => ({ title: "Read file", ok: `Read file ${fileName(c)}`, cant: `read file ${arg(c, "file") ?? ""}` }),
  "files.list": (c) => ({ title: "List files", ok: `Listed ${plural(len(c.res?.files), "file")}`, cant: "list files" }),
  "files.delete": (c) => ({ title: "Delete file", ok: `Deleted file ${arg(c, "file")}`, cant: `delete file ${arg(c, "file") ?? ""}` }),
  "files.upload": () => ({ title: "Old upload", ok: "files.upload", cant: "upload with files.upload, which Slack retired on 12 November 2025; use files.getUploadURLExternal and files.completeUploadExternal (the SDK's uploadV2)" }),

  "pins.add": (c) => ({ title: "Pin", ok: `Pinned a message in ${where(c)}`, cant: `pin a message in ${where(c)}` }),
  "pins.remove": (c) => ({ title: "Unpin", ok: `Unpinned a message in ${where(c)}`, cant: `unpin a message in ${where(c)}` }),
  "pins.list": (c) => ({ title: "List pins", ok: `Listed ${plural(len(c.res?.items), "pinned message")} in ${where(c)}`, cant: `list pins in ${where(c)}` }),
  "bookmarks.add": (c) => ({ title: "Add bookmark", ok: `Bookmarked ${quote(arg(c, "title") ?? arg(c, "link") ?? "", 50)} in ${where(c, "channel_id")}`, cant: `add a bookmark in ${where(c, "channel_id")}` }),
  "bookmarks.edit": (c) => ({ title: "Edit bookmark", ok: `Changed a bookmark in ${where(c, "channel_id")}`, cant: "change a bookmark" }),
  "bookmarks.list": (c) => ({ title: "List bookmarks", ok: `Listed ${plural(len(c.res?.bookmarks), "bookmark")} in ${where(c, "channel_id")}`, cant: "list bookmarks" }),
  "bookmarks.remove": (c) => ({ title: "Remove bookmark", ok: `Removed a bookmark from ${where(c, "channel_id")}`, cant: "remove a bookmark" }),

  "views.publish": (c) => ({ title: "Publish App Home", ok: `Published the App Home for ${personName(c.lk, arg(c, "user_id"))}`, cant: `publish the App Home for ${personName(c.lk, arg(c, "user_id"))}` }),
  "views.open": (c) => ({ title: "Open modal", ok: `Opened the modal ${quote(c.res?.view?.title?.text ?? "", 40)}`, cant: "open a modal" }),
  "views.update": (c) => ({ title: "Update view", ok: `Updated the ${c.res?.view?.type === "home" ? "App Home" : "modal"} ${quote(c.res?.view?.title?.text ?? "", 40)}`.replace(" “”", ""), cant: "update a view" }),
  "views.push": (c) => ({ title: "Push modal", ok: `Pushed the modal ${quote(c.res?.view?.title?.text ?? "", 40)}`, cant: "push a modal" }),

  "team.info": (c) => ({ title: "Workspace", ok: `Looked up the workspace ${c.res?.team?.name ?? ""}`.trim(), cant: "look up the workspace" }),
  "bots.info": (c) => ({ title: "Bot", ok: `Looked up the bot ${c.res?.bot?.name ?? arg(c, "bot")}`, cant: "look up a bot" }),
  "apps.uninstall": () => ({ title: "Uninstall", ok: "Uninstalled the app from the workspace", cant: "uninstall the app" }),
  "oauth.v2.access": (c) => ({ title: "Install app", ok: `Installed the app in ${c.res?.team?.name ?? "the workspace"} for ${personName(c.lk, c.res?.authed_user?.id)} (bot token${c.res?.authed_user?.access_token ? " and user token" : ""} issued)`, cant: "exchange the install code" }),
  "openid.connect.token": () => ({ title: "Sign in with Slack", ok: "Signed someone in with Slack", cant: "sign someone in with Slack" }),
  "openid.connect.userInfo": () => ({ title: "Sign in with Slack", ok: "Read who is signed in with Slack", cant: "read who is signed in" }),
};

export function describeSlack(req: { method: string; path: string; status: number; query: URLSearchParams; body: string | null; response: string | null; lk: Lk<any> }): Note | void {
  try {
    return describe(req);
  } catch {
    return undefined;
  }
}

function describe(req: { method: string; path: string; status: number; query: URLSearchParams; body: string | null; response: string | null; lk: Lk<any> }): Note | void {
  const res = parseJson(req.response);
  const body = parseBodyText(req.body);
  const c: Ctx = { body, res, lk: req.lk, method: req.method, query: req.query };
  let d: Described | undefined;
  const m = /^\/api\/([A-Za-z0-9_.]+)$/.exec(req.path);
  if (m) {
    const make = Object.hasOwn(METHODS, m[1]!) ? METHODS[m[1]!] : undefined;
    d = make ? make(c) : { title: m[1]!, ok: `Called Slack ${m[1]}`, cant: `call Slack ${m[1]}` };
  } else if (req.path.startsWith("/services/")) {
    const payload = parseJson(body.payload) ?? (parseJson(req.body) as any) ?? body;
    const hook = (req.lk.state?.emulate?.snapshot?.collections?.["slack.incoming_webhooks"]?.items ?? [])[0];
    d = { title: "Incoming webhook", ok: `An incoming webhook posted ${payload?.text ? quote(payload.text, 60) : "a message"} in #${hook?.default_channel ?? "general"}`, cant: "post with the incoming webhook" };
    if (req.status >= 400) return { title: d.title, sentence: `Couldn't post with the incoming webhook: Slack answered ${req.status} ${String(req.response ?? "").trim()}`, attention: true };
    return { title: d.title, sentence: d.ok };
  } else if (req.path.startsWith("/upload/v1/")) {
    d = { title: "Upload bytes", ok: `Uploaded the file's bytes${req.body ? "" : " (empty)"}`, cant: "upload a file's bytes" };
  } else if (req.path.startsWith("/files-pri/")) {
    d = { title: "Download file", ok: `Downloaded ${quote(decodeURIComponent(req.path.split("/").pop() ?? "a file"), 50)}`, cant: "download a file" };
  } else if (req.path.startsWith("/actions/")) {
    const what = body.delete_original === true || body.delete_original === "true" ? "deleted the original message" : body.replace_original === true || body.replace_original === "true" ? "replaced the original message" : body.response_type === "in_channel" ? `posted ${quote(body.text ?? "a reply", 50)} in the channel` : `answered ${quote(body.text ?? "", 50)} to the person only`;
    d = { title: "response_url", ok: `Your app used a response_url: ${what}`, cant: "use a response_url" };
  } else if (req.path === "/oauth/v2/authorize") {
    d = { title: "Install page", ok: "Showed the page to install the app", cant: "show the install page" };
  } else if (req.path === "/openid/connect/authorize") {
    d = { title: "Sign-in page", ok: "Showed the Sign in with Slack page", cant: "show the sign-in page" };
  } else return undefined;

  const failed = req.status >= 400 || res?.ok === false;
  if (!failed) return { title: d.title, sentence: d.ok };
  const code = typeof res?.error === "string" ? res.error : "";
  return { title: d.title, sentence: `Couldn't ${d.cant}${code ? `: Slack answered ${code}` : ` (Slack answered ${req.status})`}`, attention: true };
}
