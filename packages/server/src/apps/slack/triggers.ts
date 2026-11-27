/**
 * Things that happen in the workspace without your app asking: a teammate posts or reacts, someone clicks your app's
 * button, submits its modal or runs its slash command, Slack retries an event or checks your Request URL.
 *
 * Posts and reactions are real Web API calls to the fake as that teammate, so records change and the events go out as
 * they would. Clicks and submissions are the plugin's own simulators (reachable only from here), whose posts are sent
 * through the webhook engine (hooks.ts).
 */
import crypto from "node:crypto";
import type { FakeApp, Lk, Trigger } from "../../define-app.js";
import { internalCall, plural, quote } from "../kit.js";
import { answerOf, channelName, emitEvent, personName, recentEvents } from "./hooks.js";
import { BOT_USER_ID, TEAM_DOMAIN, TEAM_ID } from "./ids.js";

let router: FakeApp | null = null;

const items = (lk: Lk<any>, key: string): any[] => lk.state?.emulate?.snapshot?.collections?.[`slack.${key}`]?.items ?? [];
const humans = (lk: Lk<any>) => items(lk, "users").filter((u) => !u.is_bot && !u.deleted);
const findPerson = (lk: Lk<any>, v: string | undefined, fallback: string) => {
  const all = humans(lk);
  const want = (v ?? fallback).replace(/^@/, "").toLowerCase();
  return all.find((u) => u.user_id.toLowerCase() === want || u.name.toLowerCase() === want || u.email.toLowerCase() === want || u.real_name.toLowerCase() === want) ?? (v ? undefined : all[0]);
};
const findChannel = (lk: Lk<any>, v: string | undefined, fallback: string) => {
  const want = (v ?? fallback).replace(/^#/, "");
  return items(lk, "channels").find((c) => c.channel_id === want || (!c.is_im && c.name === want));
};

const sentTo = (lk: Lk<any>, n: number) => (n ? ` Sent to ${plural(n, "address", "addresses")}.` : lk.webhookTarget() ? "" : " Nothing was sent: no address is set in Webhooks go to.");
const needTarget = (lk: Lk<any>) => {
  if (!lk.webhookTarget()) throw new Error("Set where Slack's webhooks go first (Webhooks go to): that is your app's Request URL, which gets events, button clicks, modal submissions and slash commands.");
};

async function call(lk: Lk<any>, path: string, json: Record<string, unknown>, as?: string) {
  const r = await internalCall(router!, lk, "POST", path, { json: as ? { ...json, _lookalyke_as: as } : json, as });
  if (r.json?.ok === false) throw new Error(`Slack answered ${r.json.error}${r.json.error === "interactivity_delivery_failed" ? ": your app did not answer the post with a 2xx" : ""}.`);
  if (r.status >= 400) throw new Error(`Slack answered ${r.status}.`);
  return r;
}

/** The newest message from the app's bot with a button in it. */
function messageWithButton(lk: Lk<any>, channelId?: string) {
  const hasButton = (m: any) => (m.blocks ?? []).some((b: any) => (b.type === "actions" && (b.elements ?? []).some((e: any) => e?.type === "button")) || (b.type === "section" && b.accessory?.type === "button"));
  return [...items(lk, "messages"), ...items(lk, "ephemeral_messages")]
    .filter((m) => (!channelId || m.channel_id === channelId) && hasButton(m))
    .sort((a, b) => (a.ts < b.ts ? 1 : -1))[0];
}

export const slackTriggers = {
  attach(app: FakeApp) {
    router = app;
  },
  list: [
    {
      id: "message-posted",
      label: "A teammate posts in a channel",
      hint: (lk) => `Slack · ${findPerson(lk, undefined, "marcus")?.real_name ?? "a teammate"} in #jobs`,
      async run(lk, p) {
        const who = findPerson(lk, p.by, "marcus");
        if (!who) throw new Error(`There is nobody called ${p.by} in this workspace.`);
        const ch = findChannel(lk, p.channel, "jobs");
        if (!ch) throw new Error(`There is no channel ${p.channel} in this workspace.`);
        const text = p.text || "Materials for 14 Orchard Lane are on site.";
        const r = await call(lk, "/api/chat.postMessage", { channel: ch.channel_id, text, ...(p.thread_ts ? { thread_ts: p.thread_ts } : {}) }, who.user_id);
        return { message: `${who.real_name} posted ${quote(text)} in #${ch.name} (ts ${r.json.ts}).${sentTo(lk, r.sent)}` };
      },
    },
    {
      id: "app-mention",
      label: "A teammate mentions your bot",
      hint: (lk) => `Slack · @${items(lk, "users").find((u) => u.user_id === BOT_USER_ID)?.name ?? "dispatch"} in #jobs`,
      async run(lk, p) {
        const who = findPerson(lk, p.by, "priya");
        if (!who) throw new Error(`There is nobody called ${p.by} in this workspace.`);
        const ch = findChannel(lk, p.channel, "jobs");
        if (!ch) throw new Error(`There is no channel ${p.channel} in this workspace.`);
        const text = `<@${BOT_USER_ID}> ${p.text || "what's on for crew north tomorrow?"}`;
        const r = await call(lk, "/api/chat.postMessage", { channel: ch.channel_id, text }, who.user_id);
        return { message: `${who.real_name} mentioned your bot in #${ch.name}: ${quote(text)}. Slack sends both a message event and an app_mention.${sentTo(lk, r.sent)}` };
      },
    },
    {
      id: "reaction-added",
      label: "A teammate reacts to a message",
      hint: () => "Slack · :white_check_mark: on the newest message in #jobs",
      async run(lk, p) {
        const who = findPerson(lk, p.by, "dana");
        if (!who) throw new Error(`There is nobody called ${p.by} in this workspace.`);
        const ch = findChannel(lk, p.channel, "jobs");
        if (!ch) throw new Error(`There is no channel ${p.channel} in this workspace.`);
        const msg = p.ts ? items(lk, "messages").find((m) => m.channel_id === ch.channel_id && m.ts === p.ts) : items(lk, "messages").filter((m) => m.channel_id === ch.channel_id).sort((a, b) => (a.ts < b.ts ? 1 : -1))[0];
        if (!msg) throw new Error(`There is no message to react to in #${ch.name}.`);
        const name = (p.emoji || "white_check_mark").replace(/:/g, "");
        const r = await call(lk, "/api/reactions.add", { channel: ch.channel_id, timestamp: msg.ts, name }, who.user_id);
        return { message: `${who.real_name} reacted :${name}: to ${quote(msg.text, 50)} in #${ch.name}.${sentTo(lk, r.sent)}` };
      },
    },
    {
      id: "button-clicked",
      label: "Someone clicks a button in your app's message",
      hint: (lk) => {
        const m = messageWithButton(lk);
        return m ? `Slack · a button in ${channelName(lk, m.channel_id)}` : "Slack · post a message with a button first";
      },
      async run(lk, p) {
        needTarget(lk);
        const ch = p.channel ? findChannel(lk, p.channel, "") : undefined;
        if (p.channel && !ch) throw new Error(`There is no channel ${p.channel} in this workspace.`);
        const msg = p.ts ? [...items(lk, "messages"), ...items(lk, "ephemeral_messages")].find((m) => m.ts === p.ts && (!ch || m.channel_id === ch.channel_id)) : messageWithButton(lk, ch?.channel_id);
        if (!msg) throw new Error("There is no message with a button yet. Post one with blocks that hold a button (an actions block, or a section's accessory).");
        const who = findPerson(lk, p.by, msg.target_user ?? "dana");
        if (!who) throw new Error(`There is nobody called ${p.by} in this workspace.`);
        const select: Record<string, string> = p.action_id ? { action_id: p.action_id } : p.text ? { text: p.text } : {};
        if (!select.action_id && !select.text) {
          const first = (msg.blocks ?? []).flatMap((b: any) => (b.type === "actions" ? b.elements ?? [] : b.type === "section" ? [b.accessory] : [])).find((e: any) => e?.type === "button");
          if (first?.action_id) select.action_id = first.action_id;
          else select.text = first?.text?.text ?? "";
        }
        const r = await call(lk, "/_slack/simulate/block-actions", { channel: msg.channel_id, message_ts: msg.ts, user: who.user_id, ...select });
        const a = r.json.payload?.actions?.[0];
        return { message: `${who.real_name} clicked ${quote(a?.text?.text ?? a?.action_id ?? "the button")} in ${channelName(lk, msg.channel_id)}. Your app got block_actions (trigger_id ${r.json.payload?.trigger_id}) and answered with a 2xx.` };
      },
    },
    {
      id: "modal-submitted",
      label: "Someone submits your app's modal",
      hint: (lk) => {
        const v = items(lk, "views").filter((x) => x.type === "modal").pop();
        return v ? `Slack · ${quote(v.title?.text ?? v.callback_id ?? v.view_id, 40)}` : "Slack · open a modal first (views.open)";
      },
      async run(lk, p) {
        needTarget(lk);
        const v = p.view_id ? items(lk, "views").find((x) => x.view_id === p.view_id) : items(lk, "views").filter((x) => x.type === "modal").pop();
        if (!v) throw new Error("There is no open modal. Your app opens one with views.open and a trigger_id (from a button click or a slash command).");
        let values: unknown = {};
        if (p.values) {
          try {
            values = JSON.parse(p.values);
          } catch {
            throw new Error('values must be JSON keyed by block_id, for example {"job_address":"14 Orchard Lane"}.');
          }
        }
        const r = await call(lk, "/_slack/simulate/view-submission", { view_id: v.view_id, user: v.user_id, values });
        return { message: `${personName(lk, v.user_id)} submitted ${quote(v.title?.text ?? v.callback_id ?? v.view_id, 40)}. Your app answered; the modal ${r.json.response_action === "close" ? "closed" : `got response_action ${r.json.response_action}`}.` };
      },
    },
    {
      id: "slash-command",
      label: "Someone runs your slash command",
      hint: () => "Slack · /job 14 Orchard Lane in #jobs",
      async run(lk, p) {
        needTarget(lk);
        const who = findPerson(lk, p.by, "priya");
        if (!who) throw new Error(`There is nobody called ${p.by} in this workspace.`);
        const ch = findChannel(lk, p.channel, "jobs");
        if (!ch) throw new Error(`There is no channel ${p.channel} in this workspace.`);
        const command = `/${(p.command || "job").replace(/^\//, "")}`;
        const r = await call(lk, "/__lookalyke/slash-command", { command, text: p.text ?? "14 Orchard Lane", user: who.user_id, channel: ch.channel_id });
        const a = r.json.answer as { status: number | null; error: string | null };
        return { message: `${who.real_name} ran ${command}${p.text === "" ? "" : ` ${p.text ?? "14 Orchard Lane"}`} in #${ch.name}. ${a.status === null ? `Your app didn't answer: ${a.error}` : `Your app answered ${a.status}`}.` };
      },
    },
    {
      id: "event-retried",
      label: "Slack retries an event",
      hint: (lk) => {
        const e = recentEvents(lk).at(-1);
        return e ? `Slack · ${e.type} ${e.event_id}` : "Slack · no event sent yet";
      },
      run(lk, p) {
        needTarget(lk);
        const list = recentEvents(lk);
        const e = p.event_id ? list.find((x) => x.event_id === p.event_id) : list.at(-1);
        if (!e) throw new Error(p.event_id ? `No recent event ${p.event_id}: only the newest 50 are kept.` : "No event has been sent yet. Post a message first.");
        const reasons = ["http_timeout", "too_many_redirects", "connection_failed", "ssl_error", "http_error", "unknown_error"];
        const reason = p.reason || "http_timeout";
        if (!reasons.includes(reason)) throw new Error(`reason must be one of ${reasons.join(", ")}.`);
        const num = Math.min(3, Math.max(1, Number(p.retry_num) || 1));
        const refs = lk.emit({ type: e.type, payload: e.payload, sentence: `Sent Slack ${e.type} again (retry ${num}, ${reason})`, headers: { "x-slack-retry-num": String(num), "x-slack-retry-reason": reason } });
        return { message: `Sent ${e.type} ${e.event_id} again, as Slack's retry ${num} (${reason}): the same body and event_id, signed afresh.${sentTo(lk, refs.length)}` };
      },
    },
    {
      id: "url-verification",
      label: "Slack checks your Request URL",
      hint: (lk) => `Slack · ${lk.webhookTarget() ?? "set Webhooks go to first"}`,
      async run(lk) {
        needTarget(lk);
        const challenge = crypto.randomBytes(30).toString("base64url");
        const token = (lk.state?.emulate?.snapshot?.data?.["slack.verification_token"] as string | undefined) ?? "";
        const [ref] = lk.emit({ type: "url_verification", payload: { token, challenge, type: "url_verification" }, sentence: "Sent Slack url_verification (Slack checks a Request URL when it is saved)" });
        if (!ref) throw new Error("Couldn't send: check Webhooks go to.");
        const a = await answerOf(lk, ref.id, 5000);
        if (a.status === null) return { message: `Sent url_verification with challenge ${challenge}. Your app didn't answer: ${a.error}` };
        if (a.status < 200 || a.status >= 300) return { message: `Sent url_verification; your app answered ${a.status}. Slack wants 200 with the challenge.` };
        const echoed = a.body ? a.body.includes(challenge) : null;
        return { message: `Sent url_verification with challenge ${challenge}; your app answered ${a.status}${echoed === null ? ". Check that it sends the challenge back (as text, JSON {\"challenge\":...} or a form)" : echoed ? " with the challenge. Slack would accept this Request URL" : " without the challenge. Slack would refuse this Request URL"}.` };
      },
    },
  ] satisfies Trigger<any>[],
};

/** The slash command post: form-encoded, the fields Slack's docs list (docs.slack.dev, Implementing slash commands). */
export function slashPayload(o: { token: string; appId: string; user: { user_id: string; name: string }; channel: { channel_id: string; name: string }; command: string; text: string; responseUrl: string; triggerId: string }) {
  return {
    token: o.token,
    team_id: TEAM_ID,
    team_domain: TEAM_DOMAIN,
    channel_id: o.channel.channel_id,
    channel_name: o.channel.name,
    user_id: o.user.user_id,
    user_name: o.user.name,
    command: o.command,
    text: o.text,
    api_app_id: o.appId,
    is_enterprise_install: "false",
    response_url: o.responseUrl,
    trigger_id: o.triggerId,
  };
}
export { emitEvent };
