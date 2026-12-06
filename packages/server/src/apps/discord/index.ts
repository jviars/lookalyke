import type { Context } from "hono";
import { defineApp, DOT, json, lkOf, type SignArgs } from "../../define-app.js";
import { deriveHex } from "../../ids.js";
import { consentError, htmlResponse, quote, same } from "../kit.js";
import { identify, setWho } from "./auth.js";
import { describeDiscord, plainPath } from "./describe.js";
import { attachmentSig, discordApplicationId, interactionOfToken, signEd25519, webhookTokenOk } from "./ids.js";
import { mountInteractions } from "./interactions.js";
import { mountOAuth, oauthError, sandboxByClient } from "./oauth.js";
import { mountRoutes, V } from "./routes.js";
import { channelName, E, ensureSeeded, freshState, personName, type DiscordState, type DLk } from "./state.js";
import { discordTriggers } from "./triggers.js";
import { mountWebhooks } from "./webhooks.js";

const STATUS_TEXT: Record<number, string> = { 400: "Bad Request", 401: "Unauthorized", 403: "Forbidden", 404: "Not Found", 405: "Method Not Allowed", 429: "Too Many Requests", 500: "Internal Server Error", 502: "Bad Gateway", 503: "Service Unavailable", 504: "Gateway Timeout" };

/**
 * Rate-limit headers on every API answer (topics/rate-limits, "Header Format"). Lookalyke doesn't meter Discord's
 * buckets: it always says there is room (4 of 5 left, resetting in a second), so @discordjs/rest never waits.
 */
function rateHeaders(h: Headers, method: string, path: string, remaining = 4) {
  const now = Date.now() / 1000;
  h.set("x-ratelimit-limit", "5");
  h.set("x-ratelimit-remaining", String(remaining));
  h.set("x-ratelimit-reset", (now + 1).toFixed(3));
  h.set("x-ratelimit-reset-after", "1.000");
  // The bucket ignores top-level ids (channel, guild, webhook), as Discord's does.
  h.set("x-ratelimit-bucket", deriveHex(`${method} ${plainPath(path).replace(/\/\d{5,}/g, "/:id")}`, 32));
}

/**
 * Lookalyke's own refusals (an unknown key, the app turned off, Break things), the way Discord answers: `{ message, code }`
 * (topics/opcodes-and-status-codes). A refused token is `401: Unauthorized`; a rate limit is 429 with `retry_after`,
 * `global` and `Retry-After` (topics/rate-limits); the OAuth2 token URL answers `{ error }` (RFC 6749), the authorization
 * page our sign-in card's error, and webhook and interaction paths what Discord says for a token it doesn't know.
 */
function discordError(status: number, message: string, c: Context): Response {
  const path = plainPath(new URL(c.req.url).pathname.replace(/^\/discord/, ""));
  if (path === "/oauth2/authorize") {
    return htmlResponse(consentError("Discord", status === 401 ? "Unknown application" : "Discord can't sign you in right now", status === 401 ? "That client_id isn't any sandbox's application here. Copy the Application ID from Connect." : message), status === 401 ? 400 : status);
  }
  if (/^\/oauth2\/token(\/revoke)?$/.test(path)) {
    if (status === 401 || status === 403) return oauthError("invalid_client", undefined, 401);
    if (status === 429) return json({ error: "rate_limited", error_description: "You are being rate limited." }, 429, { "retry-after": "1" });
    if (status >= 500) return json({ error: "server_error" }, status);
  }
  let res: Response;
  if (status === 401 || status === 403) {
    if (/^\/webhooks\/\d+\/[^/]+/.test(path)) res = E.invalidWebhookToken();
    else if (/^\/interactions\//.test(path)) res = E.unknownInteraction();
    else res = E.unauthorized();
  } else if (status === 429) {
    res = json({ message: "You are being rate limited.", retry_after: 1, global: false }, 429, { "retry-after": "1", "x-ratelimit-scope": "user" });
    rateHeaders(res.headers, c.req.method, path, 0);
    return res;
  } else if (status === 413) res = json({ message: "Request entity too large", code: 40005 }, 413);
  else res = json({ message: `${status}: ${STATUS_TEXT[status] ?? "Error"}`, code: 0 }, status);
  rateHeaders(res.headers, c.req.method, path);
  return res;
}

/** Paths under /api that take no Authorization header of the bot's: the token is in the address, or it is OAuth2's own. */
const openApi = (method: string, p: string) => /^\/webhooks\/\d+\/[^/]+(\/messages\/[^/]+)?$/.test(p) || (method === "POST" && /^\/interactions\/\d+\/[^/]+\/callback$/.test(p)) || (method === "POST" && /^\/oauth2\/token(\/revoke)?$/.test(p)) || (method === "GET" && p === "/oauth2/@me");

/** The Ed25519 signature Discord puts on every interaction and webhook event (interactions/overview, "Validating Security Request Headers"). */
function signDiscord(a: SignArgs): Record<string, string> {
  return {
    "x-signature-ed25519": signEd25519(a.secret, `${a.timestamp}${a.body}`),
    "x-signature-timestamp": String(a.timestamp),
    "user-agent": "Discord-Interactions/1.0 (+https://discord.com)",
  };
}

/**
 * Discord: the REST API v10 a bot uses (users, the application, servers with channels, members and roles, messages
 * with embeds, components, replies, attachments and reactions, pins, threads, DMs, typing, application commands and
 * webhooks), interactions over HTTP signed with Ed25519, OAuth2 (sign-in and adding the bot to a server), and the
 * Maple Ridge Roofing server. Use @discordjs/rest with `api: "<address>/discord/api"` and the sandbox's key as the bot
 * token. The Gateway (WebSocket) isn't simulated.
 */
export default defineApp<DiscordState>({
  id: "discord",
  name: "Discord",
  path: "/discord",
  category: "Social",
  summary: "Bots: messages, slash commands, buttons and modals over HTTP, webhooks and OAuth2.",
  // `Bot <key>` for the bot; `Bearer` for the OAuth2 tokens this fake issues; Basic for the token endpoint's client.
  auth: [{ kind: "authorization-prefix", prefix: "Bot " }, { kind: "bearer" }, { kind: "basic-pass" }],
  error: discordError,
  state: freshState,
  sign: signDiscord,
  events: ["PING", "APPLICATION_COMMAND", "MESSAGE_COMPONENT", "APPLICATION_COMMAND_AUTOCOMPLETE", "MODAL_SUBMIT", "APPLICATION_AUTHORIZED"],
  open: {
    match(method, path) {
      const p = plainPath(path);
      if (/^\/oauth2\/authorize$/.test(p)) return method === "GET" || method === "POST";
      if (method === "GET" && /^\/attachments\/[^/]+\/\d+\/\d+\/[^/]+$/.test(path)) return true;
      return path.startsWith("/api") && openApi(method, p) && p !== "/oauth2/@me";
    },
    sandboxId({ path, query, form, sandboxes }) {
      const p = plainPath(path);
      const seg = p.split("/");
      if (p.startsWith("/attachments/")) {
        const [, , sb, , id] = path.split("/");
        const s = sandboxes.find((x) => x.id === sb);
        return s && same(query.get("hm") ?? "", attachmentSig(s.secretKey, id ?? "")) ? s.id : null;
      }
      if (p.startsWith("/interactions/")) return sandboxes.find((s) => interactionOfToken(s.secretKey, seg[3] ?? "") === seg[2])?.id ?? null;
      if (p.startsWith("/webhooks/")) {
        const [, , id, token] = seg;
        // An interaction's followups use the application id; an incoming webhook's token proves its sandbox.
        const byApp = sandboxes.find((s) => discordApplicationId(s.publicKey) === id);
        if (byApp) return interactionOfToken(byApp.secretKey, token ?? "") ? byApp.id : null;
        return sandboxes.find((s) => webhookTokenOk(s.secretKey, id ?? "", token ?? ""))?.id ?? null;
      }
      return sandboxByClient(query.get("client_id") ?? form.client_id, sandboxes);
    },
  },
  routes(app) {
    // Some clients send `@me` and `@original` percent-encoded (%40me); Discord reads them the same.
    app.use("*", async (c, next) => {
      const url = new URL(c.req.url);
      if (!/%40/i.test(url.pathname)) return next();
      url.pathname = url.pathname.replace(/%40/gi, "@");
      return app.fetch(new Request(url, c.req.raw), c.env);
    });
    app.use("*", async (c, next) => {
      const lk = lkOf<DiscordState>(c) as DLk;
      ensureSeeded(lk);
      await next();
      if (c.req.path.startsWith("/api") && c.res) {
        try {
          rateHeaders(c.res.headers, c.req.method, c.req.path);
        } catch {
          /* a response whose headers can't change */
        }
      }
    });
    // Who is calling: `Bot <key>` or `Bearer <token>`, except on the paths that carry their own proof.
    app.use(`${V}/*`, async (c, next) => {
      const lk = lkOf<DiscordState>(c) as DLk;
      const p = c.req.path.slice(V.length);
      if (openApi(c.req.method, p)) return next();
      const w = identify(lk, c.req.header("authorization"));
      if (!w) return E.unauthorized();
      setWho(lk, w);
      return next();
    });
    mountOAuth(app);
    mountInteractions(app);
    mountWebhooks(app);
    mountRoutes(app);

    // An attachment's bytes, at a signed address like Discord's CDN (the sandbox was found from `hm`).
    app.get("/attachments/:sandbox/:channel/:id/:name", (c) => {
      const lk = lkOf<DiscordState>(c) as DLk;
      const m = lk.state.messages.find((x) => x.channel_id === c.req.param("channel") && x.attachments.some((a) => a.id === c.req.param("id")));
      const a = m?.attachments.find((x) => x.id === c.req.param("id"));
      if (!a?.data) return new Response("Not Found", { status: 404, headers: { "content-type": "text/plain" } });
      return new Response(Buffer.from(a.data, "base64"), { headers: { "content-type": a.content_type ?? "application/octet-stream", "content-disposition": `inline; filename="${a.filename.replace(/"/g, "")}"` } });
    });

    // API v9 and an unversioned path answer as v10 (Discord's unversioned default is v6, which Lookalyke doesn't keep).
    app.all("/api/*", async (c) => {
      const url = new URL(c.req.url);
      const m = /^\/api(?:\/v(\d+))?(\/.*)?$/.exec(url.pathname)!;
      const version = m[1];
      if (version === "10") return E.notFound();
      if (version && version !== "9") return json({ message: `Lookalyke's Discord answers API v10 and v9 (it got v${version})`, code: 0 }, 400);
      url.pathname = `${V}${m[2] ?? ""}`;
      return app.fetch(new Request(url, c.req.raw), c.env);
    });
    app.all("*", () => E.notFound());
  },
  describe: describeDiscord,
  triggers: discordTriggers,
  data: {
    collections(lk0) {
      const lk = lk0 as DLk;
      ensureSeeded(lk);
      const s = lk.state;
      const when = (ms: number) => new Date(ms).toISOString().slice(0, 16).replace("T", " ");
      return [
        {
          id: "channels",
          label: "Channels",
          records: s.channels
            .filter((c) => c.type !== 4)
            .map((c) => ({ id: c.id, primary: channelName(lk, c.id), secondary: c.type === 1 ? "direct message" : c.topic || (c.parent_id ? `in ${channelName(lk, c.parent_id)}` : (s.guilds.find((g) => g.id === c.guild_id)?.name ?? "")), meta: c.type === 2 ? "voice" : c.type === 11 || c.type === 12 ? `${c.type === 12 ? "private " : ""}thread${DOT}${c.message_count ?? 0} messages${c.thread_metadata?.archived ? `${DOT}archived` : ""}` : c.type === 1 ? "" : `text${c.permission_overwrites?.length ? `${DOT}private` : ""}`, tone: c.thread_metadata?.archived ? ("muted" as const) : undefined })),
        },
        {
          id: "messages",
          label: "Messages",
          records: [...s.messages]
            .reverse()
            .slice(0, 200)
            .map((m) => ({ id: m.id, primary: m.content || (m.embeds.length ? `(embed${m.embeds[0]?.title ? ` ${quote(m.embeds[0].title, 40)}` : ""})` : m.attachments.length ? `(${m.attachments.map((a) => a.filename).join(", ")})` : m.flags & (1 << 7) ? "(thinking…)" : "(components)"), secondary: `${channelName(lk, m.channel_id)}${DOT}${m.webhook ? m.webhook.name : personName(lk, m.author)}`, meta: `${m.ephemeral_for ? `only ${personName(lk, m.ephemeral_for)} sees it${DOT}` : ""}${m.components.length ? `buttons${DOT}` : ""}${when(m.timestamp)}`, tone: m.ephemeral_for ? ("muted" as const) : undefined })),
        },
        {
          id: "members",
          label: "Members",
          records: s.members.map((m) => {
            const g = s.guilds.find((x) => x.id === m.guild_id);
            return { id: `${m.guild_id}-${m.user_id}`, primary: m.nick ?? personName(lk, m.user_id), secondary: g?.name ?? m.guild_id, meta: m.roles.map((r) => g?.roles.find((x) => x.id === r)?.name ?? r).join(", ") || "no roles" };
          }),
        },
        {
          id: "commands",
          label: "Commands",
          records: s.commands.map((c) => ({ id: c.id, primary: `${c.type === 1 ? "/" : ""}${c.name}`, secondary: c.description || (c.type === 2 ? "user command" : c.type === 3 ? "message command" : ""), meta: `${c.guild_id ? (s.guilds.find((g) => g.id === c.guild_id)?.name ?? "a server") : "global"}${c.options.length ? `${DOT}${c.options.length} ${c.options.length === 1 ? "option" : "options"}` : ""}` })),
        },
        {
          id: "webhooks",
          label: "Webhooks",
          records: s.webhooks.map((w) => ({ id: w.id, primary: w.name, secondary: channelName(lk, w.channel_id), meta: w.creator === "@app" ? "made by the bot" : `made by ${personName(lk, w.creator)}` })),
        },
      ];
    },
  },
  notes: [
    "The sandbox's secret key is the bot token of the application Maple Ridge Dispatch, whose bot is in the server Maple Ridge Roofing. Send it as `Authorization: Bot <key>`. With @discordjs/rest: `new REST({ api: \"<address>/discord/api\", version: \"10\" }).setToken(key)` (the address in Connect is that `api`). Paths answer under /api/v10, /api/v9 and /api (unversioned, answered as v10; Discord's own unversioned default is v6, and v6 to v8 aren't kept here).",
    "The application (client) id is a snowflake made from the sandbox's public key, and the bot user has the same id, as on Discord. The client secret is the sandbox's secret key. Rotating the sandbox's keys gives the app a new id and the bot a new token; the saved records follow.",
    "Refusals are Discord's JSON: `{ \"message\": \"401: Unauthorized\", \"code\": 0 }` for a token Discord wouldn't take (a wrong one, the public key, a Bearer token on a bot-only route, an OAuth2 token without the scope), and the codes from Discord's JSON error table: 10003 Unknown Channel, 10004 Unknown Guild, 10007 Unknown Member, 10008 Unknown Message, 10011 Unknown Role, 10013 Unknown User, 10014 Unknown Emoji, 10015 Unknown Webhook, 10062 Unknown interaction, 10063 Unknown application command, 20012, 30003, 30007, 30010, 30032, 40060, 50001 Missing Access, 50005, 50006, 50007, 50008, 50013 Missing Permissions, 50016, 50024, 50027 Invalid Webhook Token, 50034, 50035 Invalid Form Body, 50083, 50109, 160002, 160004, 160005. App turned off: `404: Not Found`. Break things' 429 is `{ message, retry_after: 1, global: false }` with `Retry-After: 1` and `X-RateLimit-Scope: user` (@discordjs/rest waits and retries a 429, so test it with fetch); a 5xx is `{ message: \"500: Internal Server Error\", code: 0 }` (@discordjs/rest retries 5xx `retries` times).",
    "Validation follows Discord's documented limits: content 2000 characters; up to 10 embeds, title 256, description 4096, 25 fields (name 256, value 1024), footer 2048, author 256, 6000 characters across a message's embeds; up to 5 action rows of 5 buttons or one select (25 options), custom_id up to 100 and unique, link buttons need a url and no custom_id; allowed_mentions `parse` with `users`/`roles` lists is refused; slash command names `^[-_\\p{L}\\p{N}...]{1,32}$` in lowercase, descriptions 1 to 100, up to 25 options and 25 choices, required options first, no choices with autocomplete. Beyond the limits: content that is only whitespace is an empty message (50006), and so is an edit that would leave a message with nothing in it; an embed with nothing to show (`{}`, or only a color, url or timestamp) is refused at `embeds.N.description`; embed and link-button URLs must be well formed and http or https (`attachment://` for embed images, `discord://` for link buttons); a color is 0 to 16777215; `tts` is a boolean and `flags` an integer; an `attachments` entry must match an uploaded `files[n]` or, on an edit, an attachment the message has; cursors (`before`, `after`, `around`) and bulk-delete ids must be snowflakes; autocomplete choices need a name of 1 to 100 and a value. On someone else's message the bot can only set or clear SUPPRESS_EMBEDS (with Manage Messages); anything else is 50005. A broken rule is 400 with 50035 `Invalid Form Body` and the field's path in `errors`; the inner `code` strings Discord doesn't document (MAX_EMBED_SIZE_EXCEEDED, COMPONENT_LAYOUT_WIDTH_EXCEEDED, APPLICATION_COMMAND_INVALID_NAME and the like) are Lookalyke's best match. Components v2 (flag IS_COMPONENTS_V2) are accepted with only their interactive parts checked. Every component gets a numeric `id` when it has none.",
    "Permissions are computed as Discord documents (owner and ADMINISTRATOR first, @everyone and role permissions, then channel overwrites; threads use their parent's). The bot's role has View, Send, threads, Embed, Attach, Read history, Reactions, Manage Messages, Pin, Manage Webhooks, Manage Roles (below Office) and Manage Channels, but not Mention Everyone or Administrator; it can't see #office (Missing Access) or give anyone the Office role (Missing Permissions). Privileged intents are taken as granted (member lists work), and message content is always included.",
    "Snowflakes are real 64-bit ids (timestamp since 2015-01-01 in the top 42 bits). The server's ids are the same in every sandbox; new ids use the sandbox's clock. Timestamps are ISO 8601 with microseconds and +00:00, as Discord writes them.",
    "Rate limits: every API answer has X-RateLimit-Limit 5, Remaining 4, Reset, Reset-After 1 and a Bucket made from the route, so clients never wait; Discord's real per-route buckets and the global limit aren't simulated.",
    "Interactions over HTTP: set Webhooks go to to your Interactions Endpoint URL. The triggers “Someone runs a slash command”, “Someone clicks a button on your bot's message” (buttons and select menus), “Someone submits your app's modal” and “Someone types in an autocomplete option” send APPLICATION_COMMAND, MESSAGE_COMPONENT, MODAL_SUBMIT and APPLICATION_COMMAND_AUTOCOMPLETE, signed with `X-Signature-Ed25519` (hex Ed25519 over `X-Signature-Timestamp` + body) and `X-Signature-Timestamp`; discord-interactions' verifyKey with the Connect public key accepts them. The answer is read from your HTTP response (200 with `{ type, data }`) or from POST /interactions/:id/:token/callback (then answer the POST 202, as Discord asks: after a 2xx with no response in it, the trigger waits out the rest of the 3 seconds for the callback); types 1, 4, 5, 6, 7, 8 and 9 are applied as Discord does, `?with_response=true` answers the interaction callback response, and PREMIUM_REQUIRED (10) and LAUNCH_ACTIVITY (12) are refused with a sentence saying they aren't simulated. No valid answer within 3 seconds is Discord's “This interaction failed”: the trigger says so and the token stops working (a later callback is 10062 Unknown interaction, with a row in Activity; a late HTTP answer is ignored). Tokens last 15 minutes for followups (POST /webhooks/:app/:token, which edits the “thinking” message after a deferral) and GET/PATCH/DELETE /webhooks/:app/:token/messages/@original or /:id. Lookalyke's engine retries an interaction your app answered with an error, as it does every webhook (Discord never retries one); the retry's token is already dead.",
    "The application's public key (Connect, and `verify_key` on /applications/@me) is the Ed25519 key made from the sandbox's Discord signing secret, so regenerating that secret changes the public key, as resetting it in Discord's developer portal does. The trigger “Discord verifies your Interactions Endpoint URL” sends a PING and then a PING with a wrong signature, and says whether your app answered PONG (200 `{\"type\":1}`) and refused the second with 401, as Discord's check expects. Saving Webhooks go to doesn't send the PING by itself, and the Content-Type of your PONG isn't checked.",
    "Webhooks: POST /channels/:id/webhooks makes a webhook (name 1 to 80, no “clyde” or “discord”, 15 per channel) with a token; execute it at POST /webhooks/:id/:token (`?wait=true` answers the message, otherwise 204; `thread_id`; `username` and `avatar_url`; embeds; files), and read, edit or delete it and its messages with the token. Components follow Discord's rule: a webhook your app made always sends them, buttons and select menus included; any other webhook (the seeded “Job board”) has them dropped unless `?with_components=true`, and then may only send ones nobody clicks (link buttons, display components). Sending interactive ones there is a 400 whose inner code, INTERACTIVE_COMPONENTS_NOT_ALLOWED, is Lookalyke's own: Discord documents the rule, not the error. Moving a webhook needs Manage Webhooks in the channel it goes to. The server's own webhook “Job board” posts to #jobs: its URL is in Connect (a secret: its token is made one-way from the secret key). Tokens made here carry a proof of their sandbox, so rotating the keys ends them.",
    "OAuth2: `<address>/discord/oauth2/authorize` (our own card: pick who signs in; with `bot`, which server they can manage gets the bot, with a role carrying the `permissions` asked for) returns `code`, `state` and `iss=https://discord.com` (plus `guild_id` and `permissions` for a bot install); `response_type=token` (implicit) works too. POST /api/v10/oauth2/token takes form bodies only: authorization_code (redirect_uri must match; PKCE with S256, and then no client secret is needed), refresh_token (a new pair each time) and client_credentials (a token for the app's owner, Dana; scopes identify, email, guilds, connections, applications.commands.update). Client auth by HTTP Basic or client_id/client_secret in the form. Access tokens last 604800 seconds. /oauth2/token/revoke ends the authorization, /oauth2/@me reads it, and Bearer tokens work on /users/@me (identify; email with the email scope), /users/@me/guilds (guilds), /users/@me/guilds/:id/member (guilds.members.read) and, for a client-credentials token with applications.commands.update, the command routes. Errors are `{ error, error_description }`. The scopes Discord keeps for approved partners (rpc, voice, messages.read, ...), webhook.incoming and the OpenID Connect id token aren't simulated.",
    "Webhook events (events/webhook-events): APPLICATION_AUTHORIZED is sent when someone authorizes the app or adds the bot, to the Webhook Events URL set with PATCH /applications/@me (`event_webhooks_url`, `event_webhooks_status: 2`, `event_webhooks_types: [\"APPLICATION_AUTHORIZED\"]`), not to Webhooks go to: its body (`{ version: 1, application_id, type: 1, event }`) would otherwise look like an interaction. It is signed the same way. Discord's PING to a new Webhook Events URL isn't sent, and APPLICATION_DEAUTHORIZED, entitlements and lobby events aren't simulated. `interactions_endpoint_url` on /applications/@me shows Webhooks go to and can't be changed through the API.",
    "Attachments: multipart with `payload_json` and `files[n]` (or plain form fields), `attachments: [{ id: n, description }]`; `attachment://name` in an embed's image points at the upload. Files up to 512 KB keep their bytes and can be downloaded from the attachment's url (signed, no key needed); larger ones keep only their details.",
    "Not covered: the Gateway (WebSocket), so discord.js Client events (ready, messageCreate, interactionCreate) never fire: use @discordjs/rest or @discordjs/core's API, and HTTP interactions; voice; stickers, custom emoji and their uploads; polls; forwarding; scheduled events; monetization (SKUs, entitlements); auto moderation; audit logs; invites; bans and kicks; role and channel creation and deletion; forum and media channels; user-installed apps' contexts beyond the payload fields; message content intent rules; slowmode; Discord's exact rate-limit buckets.",
  ],
});
