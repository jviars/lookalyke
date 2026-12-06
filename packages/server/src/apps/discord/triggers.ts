/**
 * What happens in the server without your app asking: someone runs a slash command, clicks a button or picks from a
 * menu on the bot's message, submits a modal, types in an autocomplete option, mentions the bot; and Discord checking
 * the Interactions Endpoint URL when it is saved.
 *
 * Interactions go to "Webhooks go to" (your Interactions Endpoint URL) through the webhook engine, signed with the
 * application's Ed25519 key, and the answer is applied as Discord would (interactions.ts).
 */
import crypto from "node:crypto";
import type { Trigger } from "../../define-app.js";
import { quote } from "../kit.js";
import { BOT, CH_JOBS } from "./ids.js";
import { callbackPhrase, deliver, makeInteraction, type Outcome } from "./interactions.js";
import { postMessage } from "./messages.js";
import { P } from "./perms.js";
import { appId, channelName, channelObj, channelPerms, ensureSeeded, findChannel, findMember, isThread, memberObj, personName, roleObj, userObj, type DChannel, type DCommand, type DLk, type DMessage, type DOption, type DiscordState } from "./state.js";
import { interactiveParts } from "./validate.js";

const needTarget = (lk: DLk) => {
  if (!lk.webhookTarget()) throw new Error("Set where Discord's interactions go first (Webhooks go to): that is your app's Interactions Endpoint URL.");
};

/** A person by id, username, display name or first name ("marcus"). */
function person(lk: DLk, v: string | undefined, fallback: string) {
  const want = (v ?? fallback).replace(/^@/, "").toLowerCase();
  return lk.state.users.find((u) => u.id === want || u.username.toLowerCase() === want || (u.global_name ?? "").toLowerCase() === want || (u.global_name ?? "").toLowerCase().split(" ")[0] === want || u.username.split(".")[0] === want);
}
function channel(lk: DLk, v: string | undefined, fallback: string): DChannel | undefined {
  const want = (v ?? fallback).replace(/^#/, "");
  return lk.state.channels.find((c) => c.id === want || (c.name === want && c.type !== 1 && !isThread(c))) ?? lk.state.channels.find((c) => c.name === want);
}

function outcomeText(lk: DLk, o: Outcome, made: { rec: { id: string } }, who: string): string {
  if (o.kind === "none") return `Nothing was sent: ${o.reason}`;
  if (o.kind === "failed") return `${o.reason}, so Discord shows ${who} \u201cThis interaction failed\u201d and the token no longer works.`;
  const rec = lk.state.interactions.find((i) => i.id === made.rec.id)!;
  return `Your app answered ${o.via === "callback" ? "with the callback endpoint" : "in its HTTP answer"} ${callbackPhrase(lk, rec, o.callbackType!, o.message)}.`;
}

/* ----- slash commands ----- */

/** A value for one option: from the params by name, else a sensible sample (the first choice, a crew member, #jobs). */
function optionValue(lk: DLk, o: DOption, raw: string | undefined, resolved: Record<string, Record<string, unknown>>, ch: DChannel): unknown {
  const sample = raw === undefined;
  if (sample && !o.required) return undefined;
  if (o.choices?.length) {
    if (sample) return o.choices[0]!.value;
    const hit = o.choices.find((c) => String(c.value) === raw || c.name.toLowerCase() === raw.toLowerCase());
    if (!hit) throw new Error(`${o.name} must be one of ${o.choices.map((c) => c.value).join(", ")}.`);
    return hit.value;
  }
  switch (o.type) {
    case 3:
      return sample ? (o.name.includes("address") ? "14 Orchard Lane" : `sample ${o.name}`) : raw;
    case 4: {
      const n = sample ? (o.min_value ?? 1) : Number(raw);
      if (!Number.isInteger(n)) throw new Error(`${o.name} must be a whole number.`);
      return n;
    }
    case 10: {
      const n = sample ? (o.min_value ?? 1.5) : Number(raw);
      if (!Number.isFinite(n)) throw new Error(`${o.name} must be a number.`);
      return n;
    }
    case 5:
      return sample ? true : /^(true|yes|1|on)$/i.test(raw);
    case 6:
    case 9: {
      const u = person(lk, raw, "tomas");
      if (!u) throw new Error(`There is nobody called ${raw} in this server.`);
      (resolved.users ??= {})[u.id] = userObj(lk, u.id);
      const m = ch.guild_id ? findMember(lk, ch.guild_id, u.id) : undefined;
      if (m) {
        const { user: _u, mute: _m, deaf: _d, ...partial } = memberObj(lk, m) as any;
        (resolved.members ??= {})[u.id] = { ...partial, permissions: channelPerms(lk, ch, u.id).toString() };
      }
      return u.id;
    }
    case 7: {
      const c = channel(lk, raw, "crew-north");
      if (!c) throw new Error(`There is no channel ${raw} in this server.`);
      const full = channelObj(lk, c) as any;
      (resolved.channels ??= {})[c.id] = { id: c.id, name: c.name, type: c.type, ...(full.parent_id !== undefined ? { parent_id: full.parent_id } : {}), permissions: channelPerms(lk, c, BOT).toString(), ...(full.thread_metadata ? { thread_metadata: full.thread_metadata } : {}) };
      return c.id;
    }
    case 8: {
      const g = lk.state.guilds.find((x) => x.id === ch.guild_id);
      const r = g?.roles.find((x) => x.id === raw || x.name.toLowerCase() === (raw ?? "crew lead").toLowerCase());
      if (!r) throw new Error(`There is no role ${raw} in this server.`);
      (resolved.roles ??= {})[r.id] = roleObj(lk, r);
      return r.id;
    }
    default:
      throw new Error(`Lookalyke can't fill in ${o.name} (option type ${o.type}, attachments aren't simulated).`);
  }
}

function buildOptions(lk: DLk, cmd: DCommand, p: Record<string, string | undefined>, ch: DChannel, focus?: string) {
  const resolved: Record<string, Record<string, unknown>> = {};
  let opts: DOption[] = cmd.options;
  const wrap: Array<{ type: number; name: string }> = [];
  // Sub-commands: --subcommand (and --group for a group).
  if (opts.some((o) => o.type === 1 || o.type === 2)) {
    if (p.group) {
      const g = opts.find((o) => o.type === 2 && o.name === p.group);
      if (!g) throw new Error(`/${cmd.name} has no group ${p.group}.`);
      wrap.push({ type: 2, name: g.name });
      opts = g.options ?? [];
    }
    const s = opts.find((o) => o.type === 1 && o.name === (p.subcommand ?? opts.find((x) => x.type === 1)?.name));
    if (!s) throw new Error(`/${cmd.name} needs --subcommand (${opts.filter((o) => o.type === 1).map((o) => o.name).join(", ")}).`);
    wrap.push({ type: 1, name: s.name });
    opts = s.options ?? [];
  }
  const values: any[] = [];
  for (const o of opts) {
    if (focus === o.name) {
      values.push({ type: o.type, name: o.name, value: p[o.name] ?? p.text ?? "", focused: true });
      continue;
    }
    const v = optionValue(lk, o, p[o.name], resolved, ch);
    if (v !== undefined) values.push({ type: o.type, name: o.name, value: v });
  }
  let options = values;
  for (const w of [...wrap].reverse()) options = [{ type: w.type, name: w.name, options }];
  const shown = [...wrap.map((w) => w.name), ...values.map((v) => `${v.name}:${v.value}`)].join(" ");
  return { options, resolved, shown };
}

function pickCommand(lk: DLk, name: string | undefined, guildId: string | undefined) {
  const want = (name ?? "job").replace(/^\//, "");
  const cmd = lk.state.commands.find((c) => c.type === 1 && c.name === want && (c.guild_id === guildId || c.guild_id === null));
  if (!cmd) throw new Error(`There is no /${want} registered for this server. Register it first (PUT /applications/<id>/guilds/<guild>/commands), or run one of: ${lk.state.commands.filter((c) => c.type === 1).map((c) => `/${c.name}`).join(", ") || "no commands yet"}.`);
  return cmd;
}

/* ----- components ----- */

/** The newest message from the app (the bot, an interaction's response, or its own webhook) with something to click. */
function clickable(lk: DLk, messageId?: string): DMessage | undefined {
  const fromApp = (m: DMessage) => m.author === BOT || !!m.webhook?.application;
  const list = lk.state.messages.filter((m) => fromApp(m) && interactiveParts(m.components).some((c) => !c.disabled && !(c.type === 2 && (c.style === 5 || c.style === 6))));
  return messageId ? list.find((m) => m.id === messageId) : list.sort((a, b) => (BigInt(a.id) < BigInt(b.id) ? 1 : -1))[0];
}

export const discordTriggers: Trigger<DiscordState>[] = [
  {
    id: "slash-command",
    label: "Someone runs a slash command",
    hint: (lk) => {
      ensureSeeded(lk as DLk);
      const cmd = lk.state.commands.find((c) => c.type === 1);
      return cmd ? `Discord · Marcus runs /${cmd.name} in #jobs` : "Discord · register a command first";
    },
    async run(lk0, p) {
      const lk = lk0 as DLk;
      ensureSeeded(lk);
      needTarget(lk);
      const who = person(lk, p.by, "marcus");
      if (!who) throw new Error(`There is nobody called ${p.by} in this server.`);
      const ch = channel(lk, p.channel, "jobs");
      if (!ch) throw new Error(`There is no channel ${p.channel} in this server.`);
      if (ch.guild_id && !findMember(lk, ch.guild_id, who.id)) throw new Error(`${who.global_name} isn't in that channel's server.`);
      const cmd = pickCommand(lk, p.command, ch.guild_id);
      const { options, resolved, shown } = buildOptions(lk, cmd, p, ch);
      const label = `/${cmd.name}`;
      const data = { id: cmd.id, name: cmd.name, type: 1, ...(options.length ? { options } : {}), ...(Object.keys(resolved).length ? { resolved } : {}), ...(cmd.guild_id ? { guild_id: cmd.guild_id } : {}) };
      const made = makeInteraction(lk, { type: 2, user: who.id, channelId: ch.id, label, data });
      const o = await deliver(lk, made, `Sent APPLICATION_COMMAND: ${who.global_name} ran /${cmd.name}${shown ? ` ${shown}` : ""} in ${channelName(lk, ch.id)}`);
      return { message: `${who.global_name} ran /${cmd.name}${shown ? ` ${shown}` : ""} in ${channelName(lk, ch.id)}. ${outcomeText(lk, o, made, who.global_name ?? who.username)}` };
    },
  },
  {
    id: "button-clicked",
    label: "Someone clicks a button on your bot's message",
    hint: (lk) => {
      ensureSeeded(lk as DLk);
      const m = clickable(lk as DLk);
      const part = m ? interactiveParts(m.components).find((c) => !c.disabled) : undefined;
      return m ? `Discord · ${part?.label ? quote(part.label, 30) : part?.custom_id} in ${channelName(lk as DLk, m.channel_id)}` : "Discord · post a message with a button first";
    },
    async run(lk0, p) {
      const lk = lk0 as DLk;
      ensureSeeded(lk);
      needTarget(lk);
      const msg = clickable(lk, p.message);
      if (!msg) throw new Error(p.message ? `Message ${p.message} isn't one of your app's messages with a button or menu.` : "None of your app's messages has a button or menu yet. Post one with components (an action row with a button).");
      const parts = interactiveParts(msg.components).filter((c) => !c.disabled && !(c.type === 2 && (c.style === 5 || c.style === 6)));
      const part = p.custom_id ? parts.find((c) => c.custom_id === p.custom_id) : parts[0];
      if (!part) throw new Error(`That message has no enabled component with custom_id ${p.custom_id} (it has ${parts.map((c) => c.custom_id).join(", ")}).`);
      const who = person(lk, p.by, "dana");
      if (!who) throw new Error(`There is nobody called ${p.by} in this server.`);
      const ch = findChannel(lk, msg.channel_id)!;
      let values: string[] | undefined;
      const resolved: Record<string, Record<string, unknown>> = {};
      if (part.type !== 2) {
        const given = p.values ? p.values.split(",").map((s) => s.trim()).filter(Boolean) : undefined;
        if (part.type === 3) {
          values = given ?? [String(part.options?.[0]?.value ?? "")];
          const bad = values.find((v) => !part.options?.some((o: any) => o.value === v));
          if (bad) throw new Error(`${bad} isn't one of the menu's options (${part.options.map((o: any) => o.value).join(", ")}).`);
        } else {
          const u = person(lk, given?.[0], "tomas")!;
          values = [u.id];
          resolved.users = { [u.id]: userObj(lk, u.id) };
        }
      }
      const label = part.type === 2 ? `the “${part.label ?? part.custom_id}” button` : `the menu ${part.custom_id}`;
      const data = { custom_id: part.custom_id, component_type: part.type, id: part.id, ...(values ? { values } : {}), ...(Object.keys(resolved).length ? { resolved } : {}) };
      const made = makeInteraction(lk, { type: 3, user: who.id, channelId: ch.id, label, data, message: msg });
      const did = part.type === 2 ? `clicked ${label}` : `picked ${values!.join(", ")} from ${label}`;
      const o = await deliver(lk, made, `Sent MESSAGE_COMPONENT: ${who.global_name} ${did} in ${channelName(lk, ch.id)}`);
      return { message: `${who.global_name} ${did} in ${channelName(lk, ch.id)}. ${outcomeText(lk, o, made, who.global_name ?? who.username)}` };
    },
  },
  {
    id: "modal-submitted",
    label: "Someone submits your app's modal",
    hint: (lk) => {
      const i = [...(lk.state.interactions ?? [])].reverse().find((x) => x.modal && !x.modal.submitted);
      return i ? `Discord · ${quote(i.modal!.title, 40)}` : "Discord · answer an interaction with a modal (type 9) first";
    },
    async run(lk0, p) {
      const lk = lk0 as DLk;
      ensureSeeded(lk);
      needTarget(lk);
      const src = [...lk.state.interactions].reverse().find((x) => x.modal && !x.modal.submitted && (!p.custom_id || x.modal.custom_id === p.custom_id));
      if (!src?.modal) throw new Error("There is no open modal. Your app opens one by answering an interaction with type 9 (MODAL).");
      let given: Record<string, string> = {};
      if (p.values) {
        try {
          given = JSON.parse(p.values);
        } catch {
          throw new Error('values must be JSON keyed by each text input\'s custom_id, for example {"notes":"Bring the long ladder"}.');
        }
      }
      // Each text input comes back as { type: 4, id, custom_id, value }, inside its action row or label.
      const answer = (input: any) => ({ type: input.type, id: input.id, custom_id: input.custom_id, value: given[input.custom_id] ?? p[input.custom_id] ?? (input.value || (input.required === false ? "" : "Sample answer")) });
      const components = src.modal.components.map((row: any) => (row.type === 18 ? { type: 18, id: row.id, component: answer(row.component) } : row.type === 1 ? { type: 1, id: row.id, components: (row.components ?? []).map(answer) } : { type: row.type, id: row.id }));
      const msg = src.message_id ? lk.state.messages.find((m) => m.id === src.message_id) : undefined;
      const label = `the modal “${src.modal.title}”`;
      const made = makeInteraction(lk, { type: 5, user: src.user, channelId: src.channel_id, label, data: { custom_id: src.modal.custom_id, components }, ...(msg && src.type === 3 ? { message: msg, fromComponent: true } : {}) });
      src.modal.submitted = true;
      const who = personName(lk, src.user);
      const o = await deliver(lk, made, `Sent MODAL_SUBMIT: ${who} submitted ${label}`);
      return { message: `${who} submitted ${label}. ${outcomeText(lk, o, made, who)}` };
    },
  },
  {
    id: "autocomplete",
    label: "Someone types in an autocomplete option",
    hint: (lk) => {
      const cmd = (lk.state.commands ?? []).find((c) => JSON.stringify(c.options).includes('"autocomplete":true'));
      return cmd ? `Discord · /${cmd.name} in #jobs` : "Discord · register a command with an autocomplete option first";
    },
    async run(lk0, p) {
      const lk = lk0 as DLk;
      ensureSeeded(lk);
      needTarget(lk);
      const who = person(lk, p.by, "priya");
      if (!who) throw new Error(`There is nobody called ${p.by} in this server.`);
      const ch = channel(lk, p.channel, "jobs");
      if (!ch) throw new Error(`There is no channel ${p.channel} in this server.`);
      const cmd = pickCommand(lk, p.command, ch.guild_id);
      const flat = (list: DOption[]): DOption[] => list.flatMap((o) => (o.options ? flat(o.options) : [o]));
      const focus = flat(cmd.options).find((o) => o.autocomplete && (!p.option || o.name === p.option));
      if (!focus) throw new Error(`/${cmd.name} has no autocomplete option${p.option ? ` called ${p.option}` : ""}.`);
      const { options } = buildOptions(lk, cmd, { ...p, [focus.name]: p.text ?? p[focus.name] ?? "14 Orch" }, ch, focus.name);
      const label = `/${cmd.name}`;
      const made = makeInteraction(lk, { type: 4, user: who.id, channelId: ch.id, label, data: { id: cmd.id, name: cmd.name, type: 1, options, ...(cmd.guild_id ? { guild_id: cmd.guild_id } : {}) } });
      const typed = p.text ?? p[focus.name] ?? "14 Orch";
      const o = await deliver(lk, made, `Sent APPLICATION_COMMAND_AUTOCOMPLETE: ${who.global_name} typed ${quote(typed, 30)} in /${cmd.name} ${focus.name}`);
      const rec = lk.state.interactions.find((i) => i.id === made.rec.id)!;
      if (o.kind === "answered" && rec.choices) return { message: `${who.global_name} typed ${quote(typed, 30)} in /${cmd.name} ${focus.name}. Your app suggested ${rec.choices.length ? rec.choices.map((c) => quote(c.name, 30)).join(", ") : "nothing"}.` };
      return { message: `${who.global_name} typed ${quote(typed, 30)} in /${cmd.name} ${focus.name}. ${o.kind === "none" ? `Nothing was sent: ${o.reason}` : `${o.reason ?? "No suggestions came back"}; Discord shows no suggestions.`}` };
    },
  },
  {
    id: "endpoint-check",
    label: "Discord verifies your Interactions Endpoint URL",
    hint: (lk) => `Discord · ${lk.webhookTarget() ?? "set Webhooks go to first"}`,
    async run(lk0) {
      const lk = lk0 as DLk;
      ensureSeeded(lk);
      needTarget(lk);
      // 1. A correctly signed PING: the app must answer 200 with {"type": 1} (interactions/overview, "Acknowledging PING requests").
      const ping = makeInteraction(lk, { type: 1, user: lk.state.users[0]!.id, channelId: null, label: "PING" });
      const [ref] = lk.emit({ type: "PING", payload: ping.payload, sentence: "Sent PING (Discord checks an Interactions Endpoint URL when it is saved)" });
      if (!ref) throw new Error("Couldn't send: check Webhooks go to.");
      const first = await waitAnswer(lk, ref.id);
      let pong = false;
      try {
        pong = JSON.parse(first.body)?.type === 1;
      } catch {
        pong = false;
      }
      const pingOk = first.status === 200 && pong;
      // 2. The same PING with a wrong signature: Discord expects 401 ("If the signature fails validation, your app should respond with a 401").
      const wrong = crypto.sign(null, Buffer.from("not this request"), crypto.generateKeyPairSync("ed25519").privateKey).toString("hex");
      const bad = makeInteraction(lk, { type: 1, user: lk.state.users[0]!.id, channelId: null, label: "PING" });
      const [ref2] = lk.emit({ type: "PING", payload: bad.payload, headers: { "x-signature-ed25519": wrong }, sentence: "Sent PING with a wrong signature (Discord's check that your app verifies signatures; 401 is the right answer)" });
      const second = ref2 ? await waitAnswer(lk, ref2.id) : { status: null, body: "", error: "not sent" };
      for (const r of [ping.rec, bad.rec]) r.responded = { type: 1, at: lk.now(), via: "http" };
      const refused = second.status === 401;
      const one = first.status === null ? `didn't answer the PING (${first.error})` : pingOk ? "answered the PING with PONG" : `answered the PING with ${first.status}${first.body ? ` ${quote(first.body, 40)}` : ""} instead of 200 {"type":1}`;
      const two = second.status === null ? `didn't answer the badly signed PING (${second.error})` : refused ? "refused the badly signed one with 401" : `answered the badly signed one with ${second.status}, not 401`;
      const verdict = pingOk && refused ? "Discord would save this Interactions Endpoint URL." : "Discord would refuse this Interactions Endpoint URL: it must answer PINGs and reject requests whose signature doesn't check out with your app's public key.";
      return { message: `Your app ${one} and ${two}. ${verdict}` };
    },
  },
  {
    id: "mention-bot",
    label: "Someone mentions your bot in a channel",
    hint: () => "Discord \u00b7 @Maple Ridge Dispatch in #jobs",
    run(lk0, p) {
      const lk = lk0 as DLk;
      ensureSeeded(lk);
      const who = person(lk, p.by, "priya");
      if (!who) throw new Error(`There is nobody called ${p.by} in this server.`);
      const ch = channel(lk, p.channel, "jobs") ?? findChannel(lk, CH_JOBS)!;
      if (ch.guild_id && !(channelPerms(lk, ch, who.id) & P.SEND_MESSAGES)) throw new Error(`${who.global_name} can't post in ${channelName(lk, ch.id)}.`);
      const text = `<@${appId(lk)}> ${p.text || "what's on for crew north tomorrow?"}`;
      const msg = postMessage(lk, ch, who.id, { content: text, mentions: { parse: new Set(["users", "roles", "everyone"]), users: null, roles: null, replied_user: false } }, []);
      return { message: `${who.global_name} posted ${quote(text, 60)} in ${channelName(lk, ch.id)} (message ${msg.id}). Bots hear about new messages over the Gateway (the MESSAGE_CREATE event), which Lookalyke doesn't simulate, so nothing was sent; your bot sees it with GET /channels/${ch.id}/messages.` };
    },
  },
];

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function waitAnswer(lk: DLk, id: string, ms = 5000) {
  const end = Date.now() + ms;
  for (;;) {
    const s = lk.deliveryStatus(id);
    if (s && s.state === "waiting") return { status: null as number | null, body: "", error: "waiting for lookalyke listen" };
    if (s && s.state !== "pending" && (s.statusCode !== null || s.error)) return { status: s.statusCode, body: s.responseBody ?? "", error: s.error };
    if (Date.now() > end) return { status: null, body: "", error: "no answer within 5 seconds" };
    await sleep(15);
  }
}

