/**
 * What Slack sends your app, sent through Lookalyke's webhook engine.
 *
 *   Events API     the plugin builds each `event_callback` envelope and hands it to its webhook dispatcher. That
 *                  dispatcher is swapped (see `slackDispatcher`) for one that queues the envelope with `lk.emit`, to the
 *                  sandbox's "webhooks go to" address (Slack's Request URL), signed the way Slack signs.
 *   Interactivity  the plugin posts `block_actions` and `view_submission` with its own `fetch` to the app's Interactivity
 *                  URL. Those posts are caught (`catchInteractivity`) and queued with `lk.emit` to the same address, as
 *                  `payload=<json>`, form-encoded. Bolt and most apps take events and interactivity on one URL.
 *
 * Signing (docs.slack.dev/authentication/verifying-requests-from-slack): `X-Slack-Request-Timestamp` and
 * `X-Slack-Signature: v0=` + hex HMAC-SHA256 of `v0:<timestamp>:<raw body>`, keyed with the Signing Secret (here the
 * sandbox's signing secret for Slack). Each try is signed afresh, so a retry is inside the five-minute replay window.
 *
 * Retries (docs.slack.dev/apis/events-api): Slack retries an event up to 3 times (nearly at once, after 1 minute, after
 * 5 minutes), each with `X-Slack-Retry-Num` (1, 2, 3) and `X-Slack-Retry-Reason` (http_timeout, too_many_redirects,
 * connection_failed, ssl_error, http_error, unknown_error). Lookalyke's engine has its own schedule (1, 5, 30 minutes and
 * 2 hours, so up to 4 retries); each retry carries the headers, numbered from 1, with the reason from the try before.
 */
import type { WebhookDispatcher } from "@emulators/core";
import type { Lk, SignArgs } from "../../define-app.js";
import { currentLk, hmac, interceptFetch, parseJson, quote } from "../kit.js";
import { INTERACTIVITY_URL } from "./ids.js";

/** The events this fake sends (the Webhooks tab's filter). */
export const SLACK_EVENTS = [
  "message",
  "app_mention",
  "reaction_added",
  "reaction_removed",
  "channel_created",
  "channel_archive",
  "channel_unarchive",
  "channel_rename",
  "member_joined_channel",
  "member_left_channel",
  "pin_added",
  "pin_removed",
  "file_created",
  "file_shared",
  "file_deleted",
  "user_change",
  "app_uninstalled",
  "tokens_revoked",
  "block_actions",
  "view_submission",
  "slash_command",
  "url_verification",
];

interface RecordedEvent {
  event_id: string;
  type: string;
  at: number;
  payload: any;
}
const KEEP_EVENTS = 50;

/** The channel names the sentences use, from the plugin's snapshot. */
export function channelName(lk: Lk<any>, id: unknown): string {
  const items: any[] = lk.state?.emulate?.snapshot?.collections?.["slack.channels"]?.items ?? [];
  const ch = items.find((c) => c.channel_id === id);
  if (!ch) return typeof id === "string" && id ? id : "a channel";
  if (ch.is_im) return `a direct message with ${personName(lk, ch.members.find((m: string) => !m.startsWith("U07MRBOT")) ?? ch.user)}`;
  return `#${ch.name}`;
}
export function personName(lk: Lk<any>, id: unknown): string {
  const items: any[] = lk.state?.emulate?.snapshot?.collections?.["slack.users"]?.items ?? [];
  const u = items.find((x) => x.user_id === id || x.name === id);
  return u ? u.real_name || u.name : typeof id === "string" && id ? id : "someone";
}

/** One line for the Activity row of an event. */
function eventSentence(lk: Lk<any>, e: any): string {
  const where = e?.channel ? ` in ${channelName(lk, typeof e.channel === "string" ? e.channel : e.channel?.id)}` : e?.item?.channel ? ` in ${channelName(lk, e.item.channel)}` : "";
  switch (e?.type) {
    case "message":
      if (e.subtype === "message_changed") return `Sent Slack message_changed${where}: ${quote(e.message?.text ?? "")}`;
      if (e.subtype === "message_deleted") return `Sent Slack message_deleted${where}`;
      return `Sent Slack message event${where}: ${quote(e.text ?? "")}`;
    case "app_mention":
      return `Sent Slack app_mention${where}: ${personName(lk, e.user)} said ${quote(e.text ?? "")}`;
    case "reaction_added":
    case "reaction_removed":
      return `Sent Slack ${e.type} (:${e.reaction}: by ${personName(lk, e.user)})${where}`;
    default:
      return `Sent Slack ${e?.type ?? "event"}${where}`;
  }
}

/** Keep the newest envelopes, so the "Slack retries an event" trigger can send one again. */
function remember(lk: Lk<any>, envelope: any) {
  const list: RecordedEvent[] = (lk.state.events ??= []);
  list.push({ event_id: envelope.event_id, type: envelope.event?.type, at: lk.now(), payload: envelope });
  if (list.length > KEEP_EVENTS) list.splice(0, list.length - KEEP_EVENTS);
}

export const recentEvents = (lk: Lk<any>): RecordedEvent[] => lk.state.events ?? [];

/**
 * The envelope as Slack sends it today: the plugin's fields, plus `event_context` (an opaque id Slack adds for
 * apps.event.authorizations.list). Its value here is made from the event id; apps only pass it back.
 */
function complete(envelope: any): any {
  if (!envelope || envelope.type !== "event_callback") return envelope;
  return { ...envelope, event_context: envelope.event_context ?? `4-${Buffer.from(JSON.stringify({ et: envelope.event?.type, tid: envelope.team_id, aid: envelope.api_app_id, eid: envelope.event_id })).toString("base64url")}` };
}

/** Queue one event_callback for the sandbox's Request URL. */
export function emitEvent(lk: Lk<any>, envelope: any, headers?: Record<string, string>) {
  const payload = complete(envelope);
  remember(lk, payload);
  return lk.emit({ type: String(payload?.event?.type ?? "event_callback"), payload, sentence: eventSentence(lk, payload?.event), headers });
}

/** The plugin's dispatcher with `dispatch` replaced: every event goes through Lookalyke's engine. */
export function slackDispatcher(real: WebhookDispatcher): WebhookDispatcher {
  const w = Object.create(real) as WebhookDispatcher;
  (w as any).dispatch = async (_event: string, _action: string | undefined, payload: unknown) => {
    const lk = currentLk();
    if (lk) emitEvent(lk, payload);
  };
  return w;
}

/** The reason Slack would give for a retry, from what the try before got. */
export function retryReason(lastStatus: number | null | undefined, lastError: string | null | undefined): string {
  if (typeof lastStatus === "number") return lastStatus >= 300 && lastStatus < 400 ? "too_many_redirects" : "http_error";
  const e = String(lastError ?? "");
  if (/within \d+ seconds|timed? ?out/i.test(e)) return "http_timeout";
  if (/refused|doesn't exist|dropped|ENOTFOUND|ECONNREFUSED/i.test(e)) return "connection_failed";
  if (/certificate|ssl|tls/i.test(e)) return "ssl_error";
  return "unknown_error";
}

export function signSlack(a: SignArgs): Record<string, string> {
  const out: Record<string, string> = {
    "x-slack-request-timestamp": String(a.timestamp),
    "x-slack-signature": `v0=${hmac("sha256", a.secret, `v0:${a.timestamp}:${a.body}`)}`,
  };
  // Only Events API deliveries are retried by Slack, so only they say which retry this is.
  const attempt = a.attempt ?? 1;
  if (attempt > 1 && a.contentType.includes("json") && (a.payload as any)?.type === "event_callback") {
    out["x-slack-retry-num"] = String(attempt - 1);
    out["x-slack-retry-reason"] = retryReason(a.lastStatus, a.lastError);
  }
  return out;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Wait (up to Slack's 3 seconds, and a little) for what the app answered a delivery: interactivity is a conversation,
 * and a modal's submission is acknowledged in the answer's body (`response_action`). The body is read from
 * `deliveryStatus(id).responseBody`.
 */
export async function answerOf(lk: Lk<any>, id: string, ms = 3500): Promise<{ status: number | null; body: string; error: string | null }> {
  const end = Date.now() + ms;
  for (;;) {
    const s = lk.deliveryStatus(id);
    if (s && s.state !== "pending" && (s.statusCode !== null || s.error)) return { status: s.statusCode, body: s.responseBody ?? "", error: s.error };
    if (s && s.state === "waiting") return { status: null, body: "", error: "Waiting for lookalyke listen" };
    if (Date.now() > end) return { status: null, body: "", error: s?.error ?? "Your app didn't answer within 3 seconds." };
    await sleep(20);
  }
}

/** response_url as the app sees it: `<address>/slack/actions/<sandbox>/<id>` (no key needed, like hooks.slack.com/actions). */
export const responseUrlFor = (lk: Lk<any>, id: string) => `${lk.appUrl}/actions/${lk.sandbox.id}/${id}`;

function interactionSentence(lk: Lk<any>, p: any): string {
  const who = p?.user?.id ? personName(lk, p.user.id) : "Someone";
  if (p?.type === "block_actions") {
    const a = p.actions?.[0];
    const label = a?.text?.text ?? a?.action_id ?? "a button";
    return `Sent Slack block_actions: ${who} clicked ${quote(label)}${p.channel?.id ? ` in ${channelName(lk, p.channel.id)}` : ""}`;
  }
  if (p?.type === "view_submission") return `Sent Slack view_submission: ${who} submitted ${quote(p.view?.title?.text ?? p.view?.callback_id ?? "a modal")}`;
  return `Sent Slack ${p?.type ?? "interaction"}`;
}

/**
 * While the plugin answers a request, its interactivity posts are queued with `lk.emit` instead of leaving with its own
 * `fetch`. The plugin waits for the answer (a modal's acknowledgement), so this waits for the engine's first try.
 */
export function catchInteractivity() {
  interceptFetch((url, init) => {
    if (url !== INTERACTIVITY_URL) return undefined;
    const lk = currentLk();
    if (!lk) return new Response("", { status: 502 });
    const form = new URLSearchParams(String(init.body ?? ""));
    const payload = parseJson(form.get("payload")) ?? {};
    // The plugin's response_url points at its own path; the app gets the sandbox's.
    if (typeof payload.response_url === "string") {
      const id = payload.response_url.split("/").pop()!;
      payload.response_url = responseUrlFor(lk, id);
    }
    const refs = lk.emit({ type: String(payload.type ?? "interaction"), payload: { payload: JSON.stringify(payload) }, form: true, sentence: interactionSentence(lk, payload) });
    const ref = refs[0];
    if (!ref) return new Response("", { status: 404 }) as Response;
    // The interceptor may answer later: the plugin awaits whatever fetch gives back.
    return answerOf(lk, ref.id).then((a) => (a.status === null ? Promise.reject(new Error(a.error ?? "no answer")) : new Response(a.body, { status: a.status }))) as unknown as Response;
  });
}

/** For tests and the retry trigger: the envelope an event delivery carried. */
export const envelopeOf = (body: string) => parseJson(body);
