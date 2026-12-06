/** The commands that talk to a running server. Each reads its words from `Parsed`, calls the API, and prints. */
import { flagString, splitList, UsageError, type CommandName, type Parsed } from "./args.js";
import { CliError, type Client } from "./client.js";
import { slugify } from "../ids.js";
import { table, type Io } from "./io.js";

export interface Ctx {
  client: Client;
  io: Io;
  p: Parsed;
  json: boolean;
}

interface SandboxDto {
  id: string;
  name: string;
  usedBy?: string;
  appsOn?: number;
  active?: boolean;
  secretKey: string;
  publicKey: string;
}
interface Bootstrap {
  activeSandbox: string;
  sandboxes: SandboxDto[];
  enabled: string[];
  appsKnown: Array<{ id: string; name: string; community?: boolean }>;
}
interface ActivityDto {
  id: string;
  appId: string;
  part?: string;
  at: number;
  sentence: string;
  status: { text: string };
}
interface PhoneDto {
  id: string;
  name: string;
  number: string;
}

/** A path segment, with the colon of "google:gemini" left alone. */
const seg = (s: string) => encodeURIComponent(s).replace(/%3A/gi, ":");
const printJson = (ctx: Ctx, data: unknown) => ctx.io.out(JSON.stringify(data, null, 2));
const want = (ctx: Ctx, n: number, usage: string) => {
  if (ctx.p.args.length < n) throw new UsageError(`Usage: ${usage}`);
};
const noExtra = (ctx: Ctx, n: number, usage: string) => {
  if (ctx.p.args.length > n) throw new UsageError(`Too many words. Usage: ${usage}`);
};

/* ---------------------------------------------------------------------- */

async function status(ctx: Ctx) {
  const session = await ctx.client.call<{ version?: string; address?: string; publicUrl?: string; mode?: string; requireSignIn?: boolean; firstRun?: boolean; apiKey?: { name: string; sandbox: string | null } }>("GET", "/session");
  let enabled: string[] | null = null;
  let sandbox: string | null = null;
  try {
    const b = await ctx.client.get<Bootstrap>("/bootstrap");
    enabled = b.enabled;
    sandbox = b.activeSandbox;
  } catch (err) {
    if (!(err instanceof CliError)) throw err;
  }
  if (ctx.json) return printJson(ctx, { up: true, url: ctx.client.url, ...session, sandbox, apps: enabled });
  const lines = [`Lookalyke${session.version ? ` ${session.version}` : ""} is running at ${session.publicUrl ?? ctx.client.url}`];
  if (session.firstRun && session.requireSignIn) lines.push("No owner account yet: the first visit to the dashboard creates it.");
  else if (session.requireSignIn) lines.push(session.mode === "admin" ? "Sign-in is required; the admin token was accepted." : session.apiKey ? `Sign-in is required; the API key \u201c${session.apiKey.name}\u201d was accepted.` : "Sign-in is required.");
  else lines.push("Sign-in is off (this machine only).");
  if (session.apiKey) lines.push(session.apiKey.sandbox ? `The key is for the sandbox ${session.apiKey.sandbox} only.` : "The key works in every sandbox.");
  if (sandbox) lines.push(`Sandbox: ${sandbox}`);
  lines.push(enabled ? `Apps on: ${enabled.length ? enabled.join(", ") : "none"}` : "Apps on: not shown without an API key or the admin token (pass --token).");
  for (const l of lines) ctx.io.out(l);
}

async function apps(ctx: Ctx) {
  const [sub, ...rest] = ctx.p.args;
  if (!sub || sub === "list") {
    const b = await ctx.client.get<Bootstrap>("/bootstrap");
    if (ctx.json) return printJson(ctx, b.appsKnown.map((a) => ({ ...a, on: b.enabled.includes(a.id) })));
    const rows = b.appsKnown.map((a) => [b.enabled.includes(a.id) ? "on" : "off", a.id, a.name + (a.community ? " (community)" : "")]);
    for (const l of table(rows, ctx.io.columns)) ctx.io.out(l);
    return;
  }
  if (sub !== "on" && sub !== "off") throw new UsageError("Usage: lookalyke apps [on|off <app...>]");
  const ids = rest.flatMap((r) => splitList(r) ?? []);
  if (!ids.length) throw new UsageError(`Say which app: lookalyke apps ${sub} <app>`);
  const out: unknown[] = [];
  for (const id of ids) {
    const r = await ctx.client.put<{ enabled?: string[]; message?: string }>(`/apps/${seg(id)}`, { on: sub === "on" });
    out.push({ id, on: sub === "on", ...r });
    if (!ctx.json) ctx.io.out(r.message ?? `Turned ${id} ${sub}.`);
  }
  if (ctx.json) printJson(ctx, out);
}

function printKeys(ctx: Ctx, sb: SandboxDto) {
  if (ctx.json) return printJson(ctx, { sandbox: sb.id, secretKey: sb.secretKey, publicKey: sb.publicKey });
  for (const l of table([["Sandbox", sb.id], ["Secret key", sb.secretKey], ["Public key", sb.publicKey]], 200)) ctx.io.out(l);
}

async function keys(ctx: Ctx) {
  noExtra(ctx, 0, "lookalyke keys");
  printKeys(ctx, await currentSandbox(ctx));
}

/** The sandbox the server would use for this caller (--sandbox, else its own default). */
async function currentSandbox(ctx: Ctx): Promise<SandboxDto> {
  const b = await ctx.client.get<Bootstrap>("/bootstrap");
  const sb = b.sandboxes.find((s) => s.id === b.activeSandbox) ?? b.sandboxes[0];
  if (!sb) throw new CliError("There are no sandboxes.");
  return sb;
}

async function env(ctx: Ctx) {
  const all = ctx.p.flags.all === true;
  const [app] = ctx.p.args;
  if (!all && !app) throw new UsageError("Usage: lookalyke env <app>   or   lookalyke env --all");
  if (all && app) throw new UsageError("Use either an app or --all, not both.");
  noExtra(ctx, 1, "lookalyke env <app>");
  const r = await ctx.client.get<{ env: string }>(all ? "/connect" : `/connect/${seg(app!)}`);
  if (ctx.json) return printJson(ctx, r);
  ctx.io.out((r.env ?? "").replace(/\n+$/, ""));
}

async function findSandbox(ctx: Ctx, nameOrId: string): Promise<SandboxDto> {
  const all = await ctx.client.get<SandboxDto[]>("/sandboxes");
  // `sandbox new "Feature X"` makes the id feature-x, so "Feature X" finds it too.
  const slug = slugify(nameOrId);
  const hit = all.find((s) => s.id === nameOrId) ?? all.find((s) => s.id === slug || slugify(s.name) === slug);
  if (!hit) throw new CliError(`No sandbox called "${nameOrId}". Sandboxes: ${all.map((s) => s.id).join(", ") || "none"}.`);
  return hit;
}

async function sandbox(ctx: Ctx) {
  const [sub, name] = ctx.p.args;
  switch (sub) {
    case "new": {
      want(ctx, 2, "lookalyke sandbox new <name>");
      const sb = await ctx.client.post<SandboxDto>("/sandboxes", { name });
      if (ctx.json) return printJson(ctx, sb);
      ctx.io.out(`Made sandbox ${sb.id}.`);
      printKeys(ctx, sb);
      ctx.io.out(`Use it from this command with --sandbox ${sb.id} (or LOOKALYKE_SANDBOX=${sb.id}).`);
      return;
    }
    case "list":
    case undefined: {
      const all = await ctx.client.get<SandboxDto[]>("/sandboxes");
      if (ctx.json) return printJson(ctx, all);
      const rows = all.map((s) => [s.id, `${s.appsOn ?? 0} apps on`, s.usedBy ?? "", s.active ? "in use now" : ""]);
      for (const l of table(rows, ctx.io.columns)) ctx.io.out(l);
      return;
    }
    case "delete": {
      want(ctx, 2, "lookalyke sandbox delete <name>");
      const sb = await findSandbox(ctx, name!);
      await ctx.client.del(`/sandboxes/${seg(sb.id)}`);
      if (ctx.json) return printJson(ctx, { ok: true, deleted: sb.id });
      ctx.io.out(`Deleted sandbox ${sb.id}.`);
      return;
    }
    case "keys": {
      printKeys(ctx, name ? await findSandbox(ctx, name) : await currentSandbox(ctx));
      return;
    }
    default:
      throw new UsageError("Usage: lookalyke sandbox new|list|delete|keys [name]");
  }
}

async function trigger(ctx: Ctx) {
  const [app, id] = ctx.p.args;
  if (!app) throw new UsageError("Usage: lookalyke trigger <app> [<trigger> [--key value ...]]");
  noExtra(ctx, 2, "lookalyke trigger <app> <trigger> [--key value ...]");
  if (!id) {
    const list = await ctx.client.get<Array<{ id: string; label: string; hint?: string }>>(`/apps/${seg(app)}/triggers`);
    if (ctx.json) return printJson(ctx, list);
    if (!list.length) return ctx.io.out(`${app} has nothing to trigger.`);
    for (const l of table(list.map((t) => [t.id, t.label, t.hint ?? ""]), ctx.io.columns)) ctx.io.out(l);
    ctx.io.out(`Run one: lookalyke trigger ${app} <trigger>`);
    return;
  }
  const r = await ctx.client.post<{ message?: string }>(`/apps/${seg(app)}/triggers/${seg(id)}`, { params: ctx.p.params });
  if (ctx.json) return printJson(ctx, r);
  ctx.io.out(r.message ?? "Done.");
}

const digits = (s: string) => s.replace(/\D/g, "");
const samePhone = (a: string, b: string) => {
  const x = digits(a);
  const y = digits(b);
  if (!x || !y) return false;
  return x === y || (x.length >= 10 && y.length >= 10 && x.slice(-10) === y.slice(-10));
};

async function text(ctx: Ctx) {
  const [app, ...words] = ctx.p.args;
  const from = flagString(ctx.p.flags, "from");
  const message = words.join(" ");
  if (!app || !from || !message) throw new UsageError('Usage: lookalyke text <app> --from <number> "<text>"');
  const found = await ctx.client.get<{ phones: PhoneDto[] }>(`/apps/${seg(app)}/phones`);
  let phone = found.phones.find((p) => samePhone(p.number, from));
  let added = false;
  if (!phone) {
    const name = flagString(ctx.p.flags, "name");
    phone = await ctx.client.post<PhoneDto>(`/apps/${seg(app)}/phones`, { ...(name ? { name } : {}), number: from });
    added = true;
  }
  const sent = await ctx.client.post<{ id?: string; text?: string; status?: string }>(`/apps/${seg(app)}/phones/${seg(phone.id)}/messages`, { text: message });
  if (ctx.json) return printJson(ctx, { phone, added, message: sent });
  if (added) ctx.io.out(`Added ${phone.number} as a customer's phone.`);
  ctx.io.out(`${phone.name || phone.number} texted ${app}: \u201c${message}\u201d`);
  if (sent.status) ctx.io.out(sent.status);
}

/** "3s", "500ms" or "3" -> seconds. */
export function parseDelay(v: string): number {
  const m = /^(\d+(?:\.\d+)?)(ms|s)?$/i.exec(v.trim());
  if (!m) throw new UsageError(`"${v}" isn't a delay. Use something like 3s or 500ms.`);
  const sec = m[2]?.toLowerCase() === "ms" ? Number(m[1]) / 1000 : Number(m[1]);
  if (sec > 60) throw new UsageError("Slow can delay for up to 60s.");
  return sec;
}

const MODES = ["normal", "slow", "errors", "down"] as const;

async function breakIt(ctx: Ctx) {
  const usage = "lookalyke break <app> <normal|slow|errors|down> [3s|500|429|401]";
  const [app, mode, arg] = ctx.p.args;
  if (!app || !mode) throw new UsageError(`Usage: ${usage}`);
  noExtra(ctx, 3, usage);
  if (!(MODES as readonly string[]).includes(mode)) throw new UsageError(`"${mode}" isn't a mode. Use normal, slow, errors or down.`);
  const body: { mode: string; delaySec?: number; errorStatus?: number } = { mode };
  let how: string;
  if (mode === "slow") {
    if (arg !== undefined) body.delaySec = parseDelay(arg);
    how = body.delaySec !== undefined ? `now answers after ${body.delaySec}s` : "now answers slowly";
  } else if (mode === "errors") {
    if (arg !== undefined) {
      if (!/^[45]\d\d$/.test(arg)) throw new UsageError(`"${arg}" isn't an error status. Use something like 500, 429 or 401.`);
      body.errorStatus = Number(arg);
    }
    how = body.errorStatus !== undefined ? `now answers every call with ${body.errorStatus}` : "now answers every call with an error";
  } else {
    if (arg !== undefined) throw new UsageError(`${mode} takes no extra word.`);
    how = mode === "down" ? "is down" : "answers normally";
  }
  const r = await ctx.client.put<{ behavior?: unknown }>(`/behavior/${seg(app)}`, body);
  if (ctx.json) return printJson(ctx, r);
  ctx.io.out(`${app} ${how}.`);
}

async function reset(ctx: Ctx) {
  const [app] = ctx.p.args;
  noExtra(ctx, 1, "lookalyke reset [<app>] [--keep-log]");
  const keepLog = ctx.p.flags["keep-log"] === true;
  if (app && keepLog) throw new UsageError("--keep-log goes with a full reset; resetting one app clears its own log.");
  const r = app ? await ctx.client.post<{ message?: string }>(`/apps/${seg(app)}/reset`) : await ctx.client.post<{ message?: string }>("/reset", { keepLog });
  if (ctx.json) return printJson(ctx, r);
  ctx.io.out(r.message ?? (app ? `${app} is back to its starting data.` : "Back to the starting data."));
}

async function seed(ctx: Ctx) {
  const [sub, id] = ctx.p.args;
  if (sub === "list" || sub === undefined) {
    const seeds = await ctx.client.get<Array<{ id: string; name: string; short?: string; blurb?: string }>>("/seeds");
    if (ctx.json) return printJson(ctx, seeds);
    for (const l of table(seeds.map((s) => [s.id, s.name, s.short ?? s.blurb ?? ""]), ctx.io.columns)) ctx.io.out(l);
    return;
  }
  if (sub === "load") {
    want(ctx, 2, "lookalyke seed load <id>");
    const r = await ctx.client.post<{ activeSeed?: string; message?: string }>(`/seeds/${seg(id!)}/load`);
    if (ctx.json) return printJson(ctx, r);
    ctx.io.out(r.message ?? `Loaded ${id}.`);
    return;
  }
  throw new UsageError("Usage: lookalyke seed list   or   lookalyke seed load <id>");
}

const pad2 = (n: number) => String(n).padStart(2, "0");
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
/** 14:02:09 today, "Nov 25 14:02" before. */
export function clock(at: number, now = Date.now()): string {
  const d = new Date(at);
  const hms = `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
  return new Date(now).toDateString() === d.toDateString() ? hms : `${MONTHS[d.getMonth()]} ${d.getDate()} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

async function activity(ctx: Ctx) {
  noExtra(ctx, 0, "lookalyke activity [--limit n] [--app id]");
  const raw = flagString(ctx.p.flags, "limit");
  const limit = raw === undefined ? 20 : Number(raw);
  if (!Number.isInteger(limit) || limit < 1 || limit > 500) throw new UsageError("--limit is a number from 1 to 500.");
  const app = flagString(ctx.p.flags, "app");
  // The API filters by sandbox only, so for one app ask for the most it gives and cut here.
  const rows = await ctx.client.get<ActivityDto[]>(`/activity?limit=${app ? 500 : limit}`);
  const shown = (app ? rows.filter((r) => r.appId === app) : rows).slice(0, limit);
  if (ctx.json) return printJson(ctx, shown);
  if (!shown.length) return ctx.io.out(app ? `Nothing yet from ${app}.` : "Nothing has happened yet.");
  // Newest last, so the latest line sits next to the prompt.
  const body = shown.slice().reverse().map((r) => [clock(r.at), r.part ? `${r.appId}:${r.part}` : r.appId, r.status?.text ?? "", r.sentence]);
  for (const l of table([["time", "app", "status", "what happened"], ...body], ctx.io.columns)) ctx.io.out(l);
}

export const CLIENT_COMMANDS: Partial<Record<CommandName, (ctx: Ctx) => Promise<void>>> = {
  status,
  apps,
  keys,
  env,
  sandbox,
  trigger,
  text,
  break: breakIt,
  reset,
  seed,
  activity,
};
