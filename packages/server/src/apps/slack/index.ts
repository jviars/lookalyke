import crypto from "node:crypto";
import slackPlugin, { getSlackStore } from "@emulators/slack";
import type { Context } from "hono";
import { defineApp, type Lk } from "../../define-app.js";
import { emulateState } from "../../emulate-adapter.js";
import { consentError, currentLk, dataPanel, foldBasicClient, htmlResponse, isInternal, mountPlugin, parseBodyText, same, withResponseBody } from "../kit.js";
import { describeSlack } from "./describe.js";
import { answerOf, catchInteractivity, signSlack, SLACK_EVENTS, slackDispatcher } from "./hooks.js";
import { APP_ID, BOT_ID, BOT_STANDIN, BOT_USER_ID, slackClientId, slackWebhookToken, TEAM_ID, WEBHOOK_STANDIN } from "./ids.js";
import { aroundAccess, extendOAuth, originalToken, slackOpen } from "./oauth.js";
import { seedWorkspace } from "./seed.js";
import { slackTriggers, slashPayload } from "./triggers.js";

const state = () => ({ ...emulateState(), events: [] as unknown[], issued: {} as Record<string, string> });
export type SlackState = ReturnType<typeof state>;

const JSON_HEADERS = { "content-type": "application/json; charset=utf-8" };
const slackJson = (body: Record<string, unknown>, status = 200, headers: Record<string, string> = {}) => new Response(JSON.stringify(body), { status, headers: { ...JSON_HEADERS, ...headers } });
const text = (body: string, status: number, headers: Record<string, string> = {}) => new Response(body, { status, headers: { "content-type": "text/plain; charset=utf-8", ...headers } });

/** Did the request carry a token at all (header or `token` field)? Slack tells "none" (not_authed) from "wrong" (invalid_auth). */
async function carriedToken(c: Context): Promise<boolean> {
  if (/^(Bearer|Basic)\s+\S/i.test(c.req.header("authorization") ?? "")) return true;
  const body = await c.req.text().catch(() => "");
  return typeof parseBodyText(body).token === "string" && parseBodyText(body).token !== "";
}

/**
 * Lookalyke's own refusals (no sandbox for the key, the app turned off, Break things), the way Slack answers.
 *
 * The Web API answers HTTP 200 with `{ ok: false, error }` (the SDK's own comment: "Slack's Web API doesn't use meaningful
 * status codes besides 429 and 200"): `not_authed` when no token came, `invalid_auth` for one Slack does not know (also a
 * public key, which Slack has no notion of), `account_inactive` while the app is turned off (Slack's word for a token
 * whose workspace is gone; a stand-in). A rate limit is HTTP 429 with `Retry-After` (docs.slack.dev, Rate limits) and
 * `ratelimited`; a server error keeps its status, with `internal_error` or `service_unavailable`. Lookalyke's sentence
 * rides along in `response_metadata.messages`, where Slack puts its own explanations. Incoming webhooks answer in plain
 * text, and the browser pages with the sign-in card's error.
 */
async function slackError(status: number, message: string, c: Context): Promise<Response> {
  const path = new URL(c.req.url).pathname.replace(/^\/slack/, "");
  const retry = status === 429 ? { "retry-after": "1" } : undefined;
  if (path.startsWith("/services/")) {
    const word = status === 401 ? "invalid_token" : status === 404 ? "no_service" : status === 429 ? "rate_limited" : status >= 500 ? "internal_error" : "invalid_payload";
    return text(word, status === 401 ? 403 : status, retry);
  }
  if (/^\/(oauth\/v2|openid\/connect)\/authorize/.test(path)) {
    return htmlResponse(consentError("Slack", status === 401 ? "Unknown client" : "Slack can't sign you in right now", status === 401 ? "That client_id does not belong to any sandbox here. Copy it from Connect." : message), status === 401 ? 400 : status);
  }
  const extra = { response_metadata: { messages: [`[ERROR] ${message}`] } };
  if (status === 401) {
    if (/^\/api\/(oauth\.v2\.access|openid\.connect\.token)$/.test(path)) return slackJson({ ok: false, error: (await carriedToken(c)) ? "bad_client_secret" : "invalid_client_id", ...extra });
    return slackJson({ ok: false, error: (await carriedToken(c)) ? "invalid_auth" : "not_authed", ...extra });
  }
  if (status === 403) return slackJson({ ok: false, error: "invalid_auth", ...extra });
  if (status === 404) return slackJson({ ok: false, error: /turned off/.test(message) ? "account_inactive" : "unknown_method", ...extra });
  if (status === 429) return slackJson({ ok: false, error: "ratelimited", ...extra }, 429, retry);
  if (status >= 500) return slackJson({ ok: false, error: status === 503 ? "service_unavailable" : "internal_error", ...extra }, status);
  return slackJson({ ok: false, error: "invalid_arguments", ...extra });
}

/** A copy of a request at another path (the body read once). */
async function moved(req: Request, path: string, body?: string | ArrayBuffer | null, headers?: Headers): Promise<Request> {
  const u = new URL(req.url);
  const h = headers ?? new Headers(req.headers);
  h.delete("content-length");
  const b = body !== undefined ? body : ["GET", "HEAD"].includes(req.method) ? null : await req.arrayBuffer();
  return new Request(new URL(path + u.search, u.origin), { method: req.method, headers: h, body: b ?? undefined });
}

/**
 * An incoming webhook post. Slack's rules (docs.slack.dev, Sending messages using incoming webhooks): JSON (or a
 * `payload=` form field) with `text` or blocks; the channel, username and icon can't be overridden ("these values will
 * always inherit from the associated Slack app configuration"), so they are dropped; success is `ok` in plain text.
 * Errors are plain text too: invalid_payload (400), no_text (400), too_many_attachments (400, over 100),
 * channel_is_archived (410), invalid_token (403, a URL that is not this sandbox's).
 */
async function incomingWebhook(req: Request, lk: Lk<any>, run: (req: Request) => Promise<Response>): Promise<Response> {
  const token = new URL(req.url).pathname.split("/")[4] ?? "";
  if (!same(token, slackWebhookToken(lk.sandbox.secretKey))) return text("invalid_token", 403);
  const raw = await req.text();
  const ct = (req.headers.get("content-type") ?? "").toLowerCase();
  let body: any;
  try {
    if (ct.includes("json") || /^\s*\{/.test(raw)) body = JSON.parse(raw || "{}");
    else {
      const p = new URLSearchParams(raw).get("payload");
      body = p ? JSON.parse(p) : {};
    }
  } catch {
    return text("invalid_payload", 400);
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) return text("invalid_payload", 400);
  for (const k of ["channel", "username", "icon_emoji", "icon_url"]) delete body[k];
  if (Array.isArray(body.attachments) && body.attachments.length > 100) return text("too_many_attachments", 400);
  const snap = lk.state?.emulate?.snapshot?.collections;
  const hook = snap?.["slack.incoming_webhooks"]?.items?.[0];
  const ch = (snap?.["slack.channels"]?.items ?? []).find((x: any) => x.name === (hook?.default_channel ?? "general"));
  if (ch?.is_archived) return text("channel_is_archived", 410);
  const h = new Headers(req.headers);
  h.set("content-type", "application/json");
  return run(await moved(req, `/services/${TEAM_ID}/${BOT_ID}/${WEBHOOK_STANDIN}`, JSON.stringify(body), h));
}

/** Fields Slack's user object has that the plugin leaves out (docs.slack.dev, users.info): time zone and roles. */
function fillUser(u: any): any {
  if (!u || typeof u !== "object" || typeof u.id !== "string") return u;
  return {
    color: "9f69e7",
    tz: "America/Los_Angeles",
    tz_label: "Pacific Standard Time",
    tz_offset: -28800,
    is_owner: u.id === "U07DANA0001",
    is_primary_owner: u.id === "U07DANA0001",
    is_restricted: false,
    is_ultra_restricted: false,
    is_app_user: false,
    is_email_confirmed: !u.is_bot,
    who_can_share_contact_card: "EVERYONE",
    updated: Math.floor(Date.now() / 1000),
    ...u,
  };
}

/** Same for a conversation (conversations.info): which is #general, and the sharing flags Slack always sends. */
function fillChannel(ch: any): any {
  if (!ch || typeof ch !== "object" || typeof ch.id !== "string") return ch;
  return { is_general: ch.name === "general" && ch.is_channel === true, is_shared: false, is_ext_shared: false, is_org_shared: false, is_pending_ext_shared: false, pending_shared: [], context_team_id: TEAM_ID, parent_conversation: null, shared_team_ids: [TEAM_ID], previous_names: [], unlinked: 0, updated: (ch.created ?? 0) * 1000, ...ch };
}

/** A message as Slack lists it carries the team it was posted in. */
const fillMessage = (m: any) => (m && typeof m === "object" && typeof m.ts === "string" && !m.team ? { ...m, team: TEAM_ID } : m);

async function shape(res: Response, method: string, lk: Lk<any>, hadToken: boolean): Promise<Response> {
  if (!(res.headers.get("content-type") ?? "").includes("json")) return res;
  let j: any;
  try {
    j = JSON.parse(await res.clone().text());
  } catch {
    return res;
  }
  if (!j || typeof j !== "object") return res;
  // A method the plugin does not have: Slack's unknown_method, at 200 like every Web API refusal.
  if (res.status === 404 && j.ok === undefined) return slackJson({ ok: false, error: "unknown_method", req_method: method });
  if (j.ok === false) {
    if (j.error === "not_authed" && hadToken) return withResponseBody(res, JSON.stringify({ ...j, error: "invalid_auth" }));
    return res;
  }
  if (method === "auth.test") j = { ...j, is_enterprise_install: false };
  else if (method === "files.getUploadURLExternal" && typeof j.upload_url === "string") j.upload_url = j.upload_url.replace(`${lk.appUrl}/upload/v1/`, `${lk.appUrl}/upload/v1/${lk.sandbox.id}/`);
  else if (/^users\.(info|lookupByEmail)$/.test(method)) j.user = fillUser(j.user);
  else if (method === "users.list" && Array.isArray(j.members)) j.members = j.members.map(fillUser);
  else if (/^conversations\.(info|create|rename|setPurpose|setTopic|join|open|invite|unarchive)$/.test(method) && j.channel && typeof j.channel === "object") j.channel = fillChannel(j.channel);
  else if (method === "conversations.list" && Array.isArray(j.channels)) j.channels = j.channels.map(fillChannel);
  else if (/^conversations\.(history|replies)$/.test(method) && Array.isArray(j.messages)) j.messages = j.messages.map(fillMessage);
  else if (/^chat\.(postMessage|update)$/.test(method) && j.message) j.message = fillMessage(j.message);
  else return res;
  return withResponseBody(res, JSON.stringify(j));
}

/** Everything that reaches the plugin passes here first. */
async function around(req: Request, lk: Lk<any>, run: (req: Request) => Promise<Response>): Promise<Response> {
  const url = new URL(req.url);
  const path = url.pathname;
  const inside = isInternal(lk);

  // The plugin's helpers a real Slack does not have: its inspector page, simulators and test-only trigger ids.
  if (!inside && (path === "/" || path.startsWith("/_slack/") || path.startsWith("/__lookalyke/") || path === "/api/views.generateTriggerId")) {
    return path.startsWith("/api/") ? slackJson({ ok: false, error: "unknown_method", req_method: path.slice(5) }) : text("Not found", 404);
  }
  // A response_url: <address>/slack/actions/<sandbox>/<id>, posted with no token, as hooks.slack.com/actions is.
  if (path.startsWith("/actions/")) {
    const [, , sb, id] = path.split("/");
    if (sb !== lk.sandbox.id || !id) return slackJson({ ok: false, error: "invalid_response_url" }, 404);
    return run(await moved(req, `/_slack/response/${id}`));
  }
  // An upload URL from files.getUploadURLExternal: it names the sandbox, so it works with or without a token.
  const up = /^\/upload\/v1\/([^/]+)\/([^/]+)$/.exec(path);
  if (up) {
    if (up[1] !== lk.sandbox.id) return text("file_not_found", 404);
    return run(await moved(req, `/upload/v1/${up[2]}`));
  }
  if (path.startsWith("/services/")) return incomingWebhook(req, lk, run);
  if (!path.startsWith("/api/")) return run(req);

  const method = path.slice(5);
  // Retired by Slack: files.upload stopped working on 12 November 2025 (docs.slack.dev/reference/methods/files.upload);
  // the RTM API only ever worked with classic apps' tokens, which can no longer be made, so a bot token is refused.
  if (method === "files.upload") return slackJson({ ok: false, error: "method_deprecated", response_metadata: { messages: ["[ERROR] files.upload was retired on 12 November 2025. Use files.getUploadURLExternal and files.completeUploadExternal (filesUploadV2 in the SDKs)."] } });
  if (/^rtm\./.test(method)) return slackJson({ ok: false, error: "not_allowed_token_type" });
  if (method === "oauth.v2.access" && req.method === "POST") return aroundAccess(req, lk, run);
  // The OIDC token call reads the client from the form, like oauth.v2.access.
  if (method === "openid.connect.token" && req.method === "POST") req = await foldBasicClient(req);

  // The token: `Authorization: Bearer`, or the `token` field of a form body (docs.slack.dev, changelog 2020-11: no tokens in
  // query strings for apps made after 24 February 2021, "Authorization header or as a URL-encoded POST body parameter").
  // Every Web API method takes GET with its arguments in the query string too; the plugin has POST for most of them,
  // so a GET is answered as the same POST with a form body.
  const headers = new Headers(req.headers);
  if (req.method === "GET") {
    headers.set("content-type", "application/x-www-form-urlencoded");
    const args = new URLSearchParams(url.searchParams);
    args.delete("token"); // not taken from a query string (see below)
    req = new Request(`${url.origin}${url.pathname}`, { method: "POST", headers, body: args.toString() });
  }
  const hasBody = !["GET", "HEAD"].includes(req.method);
  let raw = hasBody ? await req.text() : "";
  const auth = headers.get("authorization") ?? "";
  if (/^Basic\s/i.test(auth)) headers.delete("authorization");
  const body = raw ? parseBodyText(raw) : {};
  const fromHeader = /^Bearer\s+(.+)$/i.exec(auth)?.[1]?.trim();
  // Slack takes `token` from a form body only: "you must pass your token as a bearer token" when the body is JSON.
  const isJson = (headers.get("content-type") ?? "").includes("json");
  const fromBody = !isJson && typeof body.token === "string" && body.token ? body.token : undefined;
  const token = fromHeader ?? fromBody;
  // A trigger acting as a teammate: leave the sandbox's key in place so the person it names stays the author.
  const acting = inside && typeof body._lookalyke_as === "string";
  if (acting) {
    delete body._lookalyke_as;
    raw = JSON.stringify(body);
  }
  if (token && !acting) headers.set("authorization", `Bearer ${same(token, lk.sandbox.secretKey) ? BOT_STANDIN : originalToken(lk, token)}`);
  // auth.revoke on the sandbox's own key: it is the sandbox's, so it is kept (and Slack's answer for a kept token is revoked: false).
  if (method === "auth.revoke" && token && same(token, lk.sandbox.secretKey)) return slackJson({ ok: true, revoked: false });
  let res = await run(new Request(req.url, { method: req.method, headers: (headers.delete("content-length"), headers), body: hasBody ? raw : undefined }));
  res = await shape(res, method, lk, !!token);
  return res;
}

/**
 * Slack: the Web API (auth, chat, conversations, users, reactions, files with the external upload flow, pins, bookmarks,
 * views, team and bots), the Events API, interactivity (buttons and modals), incoming webhooks, installing the app with
 * OAuth v2, and Sign in with Slack, answered by emulate's Slack plugin and kept per sandbox. Use `@slack/web-api` with
 * `slackApiUrl: "<address>/slack/api/"` and the sandbox's key as the bot token.
 *
 * What Lookalyke adds: the sandbox's key as the bot token (header or `token` field), Slack's 200-with-`ok:false`
 * refusals, events and interactivity through the webhook engine signed with `X-Slack-Signature`, a sign-in card of our
 * own, Sign in with Slack (OIDC), triggers for what teammates and Slack do, and the Maple Ridge Roofing workspace.
 */
export default defineApp<SlackState>({
  id: "slack",
  name: "Slack",
  path: "/slack",
  category: "Work tools",
  // Bearer (the Web API, the OAuth and OIDC token calls), and Basic for oauth.v2.access's client id and secret.
  auth: [{ kind: "bearer" }, { kind: "basic-pass" }],
  error: slackError,
  state,
  open: slackOpen,
  sign: signSlack,
  describe: describeSlack,
  events: SLACK_EVENTS,
  routes(app) {
    mountPlugin(app, {
      plugin: slackPlugin,
      rateLimit: false,
      user: { login: BOT_USER_ID, id: 0, scopes: ["*"] },
      seed: (store, _baseUrl, lk) => seedWorkspace(store, lk.now()),
      actAs: (store, who) => {
        const u = getSlackStore(store).users.all().find((x) => x.user_id === who || x.name === who);
        return u ? { login: u.user_id, id: u.id, scopes: ["*"] } : undefined;
      },
      webhooks: (real) => slackDispatcher(real),
      extend: (parts) => {
        const ss = getSlackStore(parts.store);
        parts.app.use("*", async (_c: any, next: () => Promise<void>) => {
          const lk = currentLk();
          if (lk) {
            // The app's client id follows the sandbox's public key (keys can be rotated).
            const want = slackClientId(lk.sandbox.publicKey);
            for (const a of ss.oauthApps.all()) if (a.app_id === APP_ID && a.client_id !== want) ss.oauthApps.update(a.id, { client_id: want });
            for (const i of ss.installations.all()) if (i.app_id === APP_ID && i.client_id !== want) ss.installations.update(i.id, { client_id: want });
          }
          catchInteractivity();
          await next();
        });
        extendOAuth(parts);
        // Reachable only from a trigger: a slash command, posted to the app the way Slack posts one.
        parts.app.post("/__lookalyke/slash-command", async (c: any) => {
          const lk = currentLk();
          if (!lk || !isInternal(lk)) return text("Not found", 404);
          const b = await c.req.json();
          const user = ss.users.findOneBy("user_id", b.user);
          const ch = ss.channels.findOneBy("channel_id", b.channel);
          if (!user || !ch) return c.json({ ok: false, error: !user ? "user_not_found" : "channel_not_found" });
          const resp = ss.responseUrls.insert({ response_id: crypto.randomUUID(), app_id: APP_ID, bot_id: BOT_ID, bot_user_id: BOT_USER_ID, channel_id: ch.channel_id, message_ts: "", user_id: user.user_id, is_ephemeral: false, expires_at: Date.now() + 30 * 60 * 1000, uses: 0 });
          const ttl = parts.store.getData<number>("slack.view_trigger_ttl_seconds") ?? 3;
          const trig = ss.viewTriggers.insert({ trigger_id: `${Math.floor(Date.now() / 1000)}.${crypto.randomInt(1e6)}.${crypto.randomBytes(16).toString("hex")}`, team_id: TEAM_ID, user_id: user.user_id, app_id: APP_ID, expires_at: Date.now() / 1000 + ttl, used: false });
          const payload = slashPayload({ token: parts.store.getData<string>("slack.verification_token") ?? "", appId: APP_ID, user, channel: ch, command: String(b.command), text: String(b.text ?? ""), responseUrl: `${lk.appUrl}/actions/${lk.sandbox.id}/${resp.response_id}`, triggerId: trig.trigger_id });
          const [ref] = lk.emit({ type: "slash_command", payload, form: true, sentence: `Sent Slack slash command ${b.command}${b.text ? ` ${b.text}` : ""} from ${user.real_name} in #${ch.name}` });
          const answer = ref ? await answerOf(lk, ref.id) : { status: null, body: "", error: "No address is set in Webhooks go to." };
          return c.json({ ok: true, payload, answer: { status: answer.status, error: answer.error } });
        });
      },
      around,
    });
    slackTriggers.attach(app);
  },
  triggers: slackTriggers.list,
  data: dataPanel([
    {
      id: "channels",
      label: "Channels",
      key: "slack.channels",
      skip: (c) => c.is_im || c.is_mpim,
      map: (c) => ({ id: c.channel_id, primary: `#${c.name}`, secondary: c.topic?.value ?? "", meta: `${c.num_members} ${c.num_members === 1 ? "member" : "members"}${c.is_private ? " · private" : ""}${c.is_archived ? " · archived" : ""}`, tone: c.is_archived ? "muted" : undefined }),
    },
    {
      id: "messages",
      label: "Messages",
      key: "slack.messages",
      map: (m, all) => {
        const ch = all("slack.channels").find((x) => x.channel_id === m.channel_id);
        const u = all("slack.users").find((x) => x.user_id === m.user);
        const by = u ? u.real_name || u.name : m.bot_id ? "a bot" : m.user;
        return { id: `${m.channel_id}-${m.ts}`, primary: m.text || (m.files?.length ? `(${m.files.length} file${m.files.length === 1 ? "" : "s"})` : "(blocks)"), secondary: `${ch ? (ch.is_im ? "direct message" : `#${ch.name}`) : m.channel_id} · ${by}`, meta: `${m.thread_ts && m.thread_ts !== m.ts ? "reply in thread · " : m.reply_count ? `${m.reply_count} ${m.reply_count === 1 ? "reply" : "replies"} · ` : ""}${new Date(Number(m.ts.split(".")[0]) * 1000).toISOString().slice(0, 16).replace("T", " ")}` };
      },
    },
    {
      id: "people",
      label: "People",
      key: "slack.users",
      skip: (u) => u.deleted,
      map: (u) => ({ id: u.user_id, primary: u.real_name || u.name, secondary: `@${u.name}${u.email ? ` · ${u.email}` : ""}`, meta: u.is_bot ? "bot" : u.is_admin ? "admin" : u.profile?.title ?? "" }),
    },
    {
      id: "files",
      label: "Files",
      key: "slack.files",
      skip: (f) => f.deleted,
      map: (f, all) => ({ id: f.file_id, primary: f.title || f.name, secondary: [...f.channels, ...f.groups, ...f.ims].map((id: string) => { const ch = all("slack.channels").find((x) => x.channel_id === id); return ch ? (ch.is_im ? "direct message" : `#${ch.name}`) : id; }).join(", ") || "not shared", meta: `${f.pretty_type} · ${f.size} bytes` }),
    },
  ]),
  notes: [
    "The sandbox's secret key is the bot token of the app Maple Ridge Dispatch (bot user @dispatch) in the workspace Maple Ridge Roofing. Send it as `Authorization: Bearer <key>` or as the `token` field of a form-encoded body (a JSON body needs the header, as on Slack); a token in the query string is not taken (Slack stopped allowing that for apps made after February 2021). With @slack/web-api: `new WebClient(key, { slackApiUrl: \"<address>/slack/api/\" })` (the SDK adds the trailing slash if you leave it off).",
    "Refusals are Slack's: HTTP 200 with `{ ok: false, error }`: `not_authed` (no token), `invalid_auth` (a token this sandbox did not issue, or the public key), `account_inactive` while Slack is turned off in the sandbox (a stand-in: Slack has no such state). Break things' 429 is HTTP 429 with `Retry-After: 1` and `ratelimited` (real Slack names however long the window has left); a 5xx keeps its status with `internal_error` or `service_unavailable`, which the SDK retries, so set `retryConfig: { retries: 0 }` in tests. Lookalyke's explanation is in `response_metadata.messages`. A method the fake does not have is `unknown_method`.",
    "Retired methods answer as Slack does today: `files.upload` (retired 12 November 2025) is `method_deprecated`; use `files.getUploadURLExternal`, a POST of the bytes to its `upload_url` (no token needed), and `files.completeUploadExternal` (the SDK's `filesUploadV2`). The RTM API (`rtm.connect`, `rtm.start`) is `not_allowed_token_type`, as it is for every bot token of a non-classic app.",
    "Events API: every event the fake makes is sent to Webhooks go to (your Request URL) as an `event_callback` with `token`, `team_id`, `api_app_id`, `event`, `event_id`, `event_time`, `event_context`, `authorizations`, signed with `X-Slack-Signature: v0=<hex HMAC-SHA256 of v0:<timestamp>:<body>>` and `X-Slack-Request-Timestamp`, keyed with the sandbox's Slack signing secret (your app's Signing Secret). Every event is sent: there are no per-app event subscriptions here, and message events are sent for channels the bot is not in too. The `token` field is a per-sandbox legacy verification token; check the signature instead.",
    "Retries: Lookalyke's own schedule (about 1 minute, 5, 30 minutes and 2 hours, so up to 4 retries), not Slack's (at once, 1 minute, 5 minutes: 3 retries). Each retry of an event carries `X-Slack-Retry-Num` (1, 2...) and `X-Slack-Retry-Reason` (`http_error` for an answer that wasn't 2xx, `http_timeout`, `connection_failed`, `unknown_error`). Lookalyke waits 10 seconds for an answer where Slack waits 3, and does not honour `X-Slack-No-Retry`. The trigger “Slack retries an event” sends one of the last 50 events again with those headers, the same body and event_id.",
    "`url_verification` is not sent when Webhooks go to is saved (Lookalyke has no hook there): run the trigger “Slack checks your Request URL” to send one, and it says whether your app answered.",
    "Interactivity: `block_actions` (trigger “Someone clicks a button in your app's message”) and `view_submission` (“Someone submits your app's modal”) go to the same Webhooks go to address as events, form-encoded `payload=<json>` and signed the same way (Bolt takes both on one URL). Their `response_url` is `<address>/slack/actions/<sandbox>/<id>` and their `trigger_id` opens a modal with `views.open` within 3 seconds. A modal's acknowledgement is read from your app's answer: an empty 200 closes it, and `response_action` (`errors`, `update`, `push`, `clear`) works as on Slack; a body that is not JSON is refused with `invalid_interaction_response`. Lookalyke retries an interactivity post that failed; Slack does not. Shortcuts, `view_closed` and `block_suggestion` are not simulated.",
    "Slash commands: the trigger “Someone runs your slash command” posts Slack's form fields (`command`, `text`, `user_id`, `channel_id`, `response_url`, `trigger_id`, ...). An immediate reply in the HTTP answer is not posted; use the `response_url`.",
    "Incoming webhook: `<address>/slack/services/T07MAPLE01/B07MRBOT001/<token>` (in Connect; the token is made from the secret key and is itself a secret). It posts as the app's bot to #jobs; `channel`, `username` and icon in the body are ignored, as Slack ignores them for an app's webhook. Answers are plain text: `ok`, `invalid_payload`, `no_text`, `too_many_attachments`, `channel_is_archived` (410), `invalid_token` (403, a URL that is not this sandbox's; Slack's exact status for that is a stand-in).",
    "Installing the app (OAuth v2): `<address>/slack/oauth/v2/authorize` with the client id from Connect (`<digits>.<digits>`, made from the public key), then `oauth.v2.access` with the client secret (= the sandbox's secret key) by HTTP Basic or the form. Our own card picks who installs it; any http(s) or app-scheme redirect_uri is accepted and has to be sent (a sandbox has no registered Redirect URLs). The answer has the bot token (`xoxb-...`), `authed_user` with a user token (`xoxp-...`) when `user_scope` was asked, `team`, `scope`, `app_id`, and `incoming_webhook` when `incoming-webhook` was asked (the sandbox's webhook; there is no channel picker). PKCE (`code_challenge`, S256 or plain) makes `code_verifier` required and the secret optional. No token rotation: tokens don't expire and `refresh_token` is `invalid_refresh_token`. Connect shows no user token: get one by installing with `user_scope`.",
    "Sign in with Slack (OpenID Connect) is written by Lookalyke (the plugin has none): `/slack/openid/connect/authorize`, `openid.connect.token` (`{ ok, access_token, token_type: \"Bearer\", id_token }`), `openid.connect.userInfo`, keys at `/slack/openid/connect/keys` and discovery at `/slack/.well-known/openid-configuration`. id tokens are RS256 with `iss: \"https://slack.com\"` and Slack's `https://slack.com/team_id` and `https://slack.com/user_id` claims; the keys and discovery document without a client id are the main sandbox's.",
    "Not covered: Socket Mode, shortcuts, workflows and functions, canvases and lists, user groups, reminders, search, Enterprise Grid, `apps.event.authorizations.list`, scope checks (every token may call every method), exact rate limits, and Slack's three-second deadline for events.",
  ],
});

export { slackClientId, slackWebhookToken } from "./ids.js";
