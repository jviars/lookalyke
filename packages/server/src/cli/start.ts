/** `lookalyke` / `lookalyke start`: run the server in this terminal until Ctrl-C. */
import path from "node:path";
import { isLoopback, resolveConfig } from "../config.js";
import { BUILTIN_SEEDS } from "../core.js";
import { resolveDashboardDir } from "../dashboard-dir.js";
import { start, type RunningServer, type StartOptions } from "../index.js";
import { BUILTIN_APPS } from "../registry.js";
import { VERSION } from "../version.js";
import { flagString, splitList, UsageError, type Parsed } from "./args.js";
import { CliError } from "./client.js";
import type { Io } from "./io.js";

function isLoopbackUrl(u: string): boolean {
  try {
    return isLoopback(new URL(u).hostname.replace(/^\[|\]$/g, ""));
  } catch {
    return false;
  }
}

/** Flags first, then the environment (the server's own `resolveConfig` reads that), then the defaults. */
export function buildStartOptions(p: Parsed, io: Pick<Io, "env" | "cwd">): StartOptions {
  const f = p.flags;
  const opts: StartOptions = {};

  const port = flagString(f, "port");
  if (port !== undefined) {
    const n = Number(port);
    if (!/^\d+$/.test(port) || n > 65535) throw new UsageError(`--port wants a number from 0 to 65535, not "${port}".`);
    opts.port = n;
  }
  const host = flagString(f, "host");
  if (host !== undefined) opts.host = host;
  const publicUrl = flagString(f, "public-url");
  if (publicUrl !== undefined) {
    let u: URL | null = null;
    try {
      u = new URL(publicUrl);
    } catch {
      /* reported below */
    }
    if (!u || !/^https?:$/.test(u.protocol)) throw new UsageError(`--public-url wants an address like https://lookalyke.example.com, not "${publicUrl}".`);
    opts.publicUrl = publicUrl;
  }

  if (f.memory === true) {
    if (f.data !== undefined) throw new UsageError("--memory saves nothing, so --data has no folder to use. Pick one.");
    opts.memory = true;
  }
  const data = flagString(f, "data");
  if (data !== undefined) opts.dataDir = path.resolve(io.cwd, data);

  const apps = splitList(flagString(f, "apps") ?? io.env.LOOKALYKE_APPS);
  if (apps) {
    const known = BUILTIN_APPS.map((a) => a.id);
    const bad = apps.filter((a) => !known.includes(a));
    if (bad.length) throw new UsageError(`No app called ${bad.map((b) => `"${b}"`).join(", ")}. The apps are: ${known.join(", ")}.`);
    if (!apps.length) throw new UsageError("--apps needs at least one app.");
    opts.apps = apps;
  }

  const seed = flagString(f, "seed") ?? io.env.LOOKALYKE_SEED;
  if (seed && !BUILTIN_SEEDS.some((s) => s.id === seed) && !seed.startsWith("saved-")) {
    throw new UsageError(`No starting data called "${seed}". The built-in ones are: ${BUILTIN_SEEDS.map((s) => s.id).join(", ")}.`);
  }
  if (seed !== undefined) opts.seed = seed;

  if (f.demo === true) opts.demo = true;
  const hooks = splitList(flagString(f, "allowed-webhook-hosts"));
  if (hooks) opts.allowedWebhookHosts = hooks;
  if (f["require-sign-in"] === true && f["no-sign-in"] === true) throw new UsageError("--require-sign-in and --no-sign-in say opposite things. Pick one.");
  if (f["require-sign-in"] === true) opts.requireSignIn = true;
  if (f["no-sign-in"] === true) opts.requireSignIn = false;
  // A proxy in front (tailscale serve, a reverse proxy) reaches this copy from 127.0.0.1, so every visitor would look
  // like someone on this machine. When the address people use isn't this machine's, sign-in is on unless you say not.
  const railwayUrl = io.env.RAILWAY_PUBLIC_DOMAIN ? `https://${io.env.RAILWAY_PUBLIC_DOMAIN}` : undefined;
  const shared = opts.publicUrl ?? io.env.LOOKALYKE_PUBLIC_URL ?? railwayUrl;
  if (opts.requireSignIn === undefined && io.env.LOOKALYKE_REQUIRE_SIGN_IN === undefined && shared && !isLoopbackUrl(shared)) opts.requireSignIn = true;
  if (f["auto-sandboxes"] === true) opts.autoCreateSandboxes = true;
  if (f.quiet === true) opts.quiet = true;

  try {
    opts.dashboardDir = resolveDashboardDir({ flag: flagString(f, "dashboard-dir"), env: io.env });
  } catch (err) {
    throw new UsageError((err as Error).message);
  }

  // The environment can hold a bad value too (LOOKALYKE_PORT=abc); say so before binding anything.
  const cfg = resolveConfig(opts);
  if (!Number.isInteger(cfg.port) || cfg.port < 0 || cfg.port > 65535) throw new UsageError(`The port isn't a number from 0 to 65535 (check LOOKALYKE_PORT and PORT).`);
  return opts;
}

/** Make exactly these apps the ones that are on in the first sandbox. Others are turned off, not deleted. */
export function applyApps(srv: RunningServer, ids: string[]): void {
  const { store, hub } = srv.core;
  const on = new Set(store.enabledApps(srv.sandbox.id));
  for (const id of ids) if (!on.has(id)) store.setAppEnabled(srv.sandbox.id, id, true);
  for (const id of on) if (!ids.includes(id)) store.setAppEnabled(srv.sandbox.id, id, false);
  hub.changed(srv.sandbox.id, "apps");
}

/** Load a seed into the first sandbox unless it is the one already loaded, so a restart keeps your changes. */
export function applySeed(srv: RunningServer, seed: string): boolean {
  const sb = srv.core.store.getSandbox(srv.sandbox.id);
  if (!sb || sb.activeSeed === seed) return false;
  return srv.core.loadSeed(sb.id, seed);
}

export function bannerLines(srv: RunningServer, extra: { seedLoaded?: string | null } = {}): string[] {
  const { config } = srv.core;
  const url = srv.url;
  const enabled = srv.core.store.enabledApps(srv.sandbox.id);
  const rows: Array<[string, string]> = [];
  rows.push(config.dashboardDir ? ["Dashboard", url] : ["Address", `${url}  (no dashboard is built here: run pnpm build)`]);
  rows.push(["Sandbox", srv.sandbox.id]);
  if (config.requireSignIn) {
    rows.push(["Sign-in", "required. The first visit creates the owner account."]);
    rows.push(["Keys", "shown in the dashboard once you are in, or: lookalyke keys"]);
  } else {
    rows.push(["Sign-in", "off (this machine only)"]);
    rows.push(["Secret key", srv.sandbox.secretKey]);
    rows.push(["Public key", srv.sandbox.publicKey]);
  }
  rows.push(["Apps on", enabled.length ? enabled.join(", ") : "none"]);
  rows.push(["Data", config.memory ? "nothing is saved (--memory)" : config.dataDir]);
  if (extra.seedLoaded) rows.push(["Starting data", extra.seedLoaded]);
  if (config.demo) rows.push(["Demo", "sample data and a day of sample activity"]);
  const width = Math.max(...rows.map(([k]) => k.length));
  const lines = [`Lookalyke ${VERSION} is running.`, "", ...rows.map(([k, v]) => `  ${k.padEnd(width + 2)}${v}`), ""];
  if (!config.requireSignIn && !isLoopback(config.host)) lines.push(`Warning: sign-in is off but this is bound to ${config.host}, which other machines can reach.`);
  lines.push("Never point a live app at Lookalyke, and don't load real customer data.", "Press Ctrl-C to stop.");
  return lines;
}

export async function runStart(p: Parsed, io: Io): Promise<number> {
  const opts = buildStartOptions(p, io);
  let srv: RunningServer;
  try {
    srv = await start(opts);
  } catch (err) {
    const e = err as NodeJS.ErrnoException;
    const port = resolveConfig(opts).port;
    if (e.code === "EADDRINUSE") throw new CliError(`Port ${port} is already in use. If Lookalyke is already running, use it (lookalyke status), or start another with --port <number>.`);
    if (e.code === "EACCES") throw new CliError(`Not allowed to use port ${port}. Try a port above 1024 with --port.`);
    if (e.code === "EADDRNOTAVAIL") throw new CliError(`This machine has no address ${resolveConfig(opts).host}. Check --host.`);
    throw err;
  }

  if (opts.apps) applyApps(srv, opts.apps);
  const seedLoaded = opts.seed && applySeed(srv, opts.seed) ? opts.seed : null;
  if (!srv.core.config.quiet) for (const l of bannerLines(srv, { seedLoaded })) io.out(l);

  return new Promise<number>((resolve) => {
    let stopping = false;
    const onSignal = (signal: NodeJS.Signals) => {
      if (stopping) {
        io.err("Stopping now.");
        process.exit(1);
      }
      stopping = true;
      if (!srv.core.config.quiet) io.out(`\nStopping (${signal})...`);
      // An open dashboard keeps its live stream connected, which can hold the server open: don't wait forever.
      const giveUp = setTimeout(() => resolve(0), 5000);
      srv.stop().then(
        () => {
          clearTimeout(giveUp);
          resolve(0);
        },
        (err) => {
          clearTimeout(giveUp);
          io.err(`Stopped, with a problem: ${(err as Error).message}`);
          resolve(1);
        },
      );
    };
    process.on("SIGINT", onSignal);
    process.on("SIGTERM", onSignal);
  });
}
