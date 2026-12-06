import path from "node:path";

export interface ServerConfig {
  /** Where the SQLite file lives. */
  dataDir: string;
  /** Nothing saved; for CI. */
  memory: boolean;
  host: string;
  port: number;
  /** The address people reach this copy at (Railway, Tailscale). Defaults to http://<host>:<port>. */
  publicUrl: string | null;
  /** Sign-in is required whenever the server is reachable from anywhere but this machine. */
  requireSignIn: boolean;
  /** Webhooks go only to these. "host:port" matches exactly; a bare "host" matches any port. */
  allowedWebhookHosts: string[];
  /** Create a sandbox the first time a correctly shaped new key appears. */
  autoCreateSandboxes: boolean;
  /** Seed for a new sandbox: "empty" or the id of a named seed. */
  seed: string;
  /** Load the busy-spring-week data and replay a day of sample activity. */
  demo: boolean;
  /** Which apps are on in a new sandbox. */
  apps: string[] | "default";
  /** 1 = real retry timing (1 min, 5 min, ...). Tests set 0.001. */
  retryScale: number;
  /** Days of request log to keep. */
  keepDays: number;
  /** Folder with the built dashboard, or null to serve only the API and the fakes. */
  dashboardDir: string | null;
  /** Extra host names the dashboard answers to (reverse proxies, Tailscale names). */
  allowedHosts: string[];
  /** Print what it is doing. */
  quiet: boolean;
}

const LOOPBACK = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);
// Whole IPv4 addresses only: "127.example.com" is a name anyone can register, not this machine.
export const isLoopback = (host: string) => LOOPBACK.has(host) || /^127(\.\d{1,3}){3}$/.test(host);
/** Loopback or a private network (10/8, 172.16/12, 192.168/16, *.local): what a hosted copy can't reach, and `lookalyke listen` can. */
export const isPrivateHost = (host: string) => {
  const h = host.toLowerCase().replace(/^\[|\]$/g, "");
  return isLoopback(h) || h === "::1" || /^10(\.\d{1,3}){3}$/.test(h) || /^172\.(1[6-9]|2\d|3[01])(\.\d{1,3}){2}$/.test(h) || /^192\.168(\.\d{1,3}){2}$/.test(h) || /\.local\.?$/.test(h) || /\.localhost\.?$/.test(h);
};

export const DEFAULT_APPS = ["stripe", "twilio", "quo", "resend", "openai", "anthropic", "cloudflare", "fal", "abc-supply", "google"];

export function resolveConfig(input: Partial<ServerConfig> = {}): ServerConfig {
  const env = process.env;
  const host = input.host ?? env.LOOKALYKE_HOST ?? "127.0.0.1";
  const port = input.port ?? Number(env.LOOKALYKE_PORT ?? env.PORT ?? 4100);
  const loopback = isLoopback(host);
  const requireSignIn = input.requireSignIn ?? (env.LOOKALYKE_REQUIRE_SIGN_IN ? env.LOOKALYKE_REQUIRE_SIGN_IN !== "0" : !loopback);
  const memory = input.memory ?? false;
  const list = (v: string | undefined) => (v ? v.split(",").map((s) => s.trim()).filter(Boolean) : []);
  const railwayUrl = env.RAILWAY_PUBLIC_DOMAIN ? `https://${env.RAILWAY_PUBLIC_DOMAIN}` : null;
  return {
    dataDir: memory ? ":memory:" : path.resolve(input.dataDir ?? env.LOOKALYKE_DATA ?? (env.RAILWAY_VOLUME_MOUNT_PATH ?? "./.lookalyke")),
    memory,
    host,
    port,
    publicUrl: (input.publicUrl ?? env.LOOKALYKE_PUBLIC_URL ?? railwayUrl)?.replace(/\/+$/, "") ?? null,
    requireSignIn,
    allowedWebhookHosts: input.allowedWebhookHosts ?? list(env.LOOKALYKE_ALLOWED_WEBHOOK_HOSTS),
    autoCreateSandboxes: input.autoCreateSandboxes ?? env.LOOKALYKE_AUTO_SANDBOXES === "1",
    seed: input.seed ?? env.LOOKALYKE_SEED ?? "empty",
    demo: input.demo ?? false,
    apps: input.apps ?? "default",
    retryScale: input.retryScale ?? Number(env.LOOKALYKE_RETRY_SCALE ?? 1),
    keepDays: input.keepDays ?? Number(env.LOOKALYKE_KEEP_DAYS ?? 14),
    dashboardDir: input.dashboardDir === undefined ? null : input.dashboardDir,
    allowedHosts: input.allowedHosts ?? list(env.LOOKALYKE_ALLOWED_HOSTS),
    quiet: input.quiet ?? false,
  };
}

/** The address clients use to reach this copy, no trailing slash. */
export const publicUrlOf = (c: ServerConfig, boundPort = c.port) => c.publicUrl ?? `http://${c.host === "0.0.0.0" || c.host === "::" ? "127.0.0.1" : c.host.includes(":") ? `[${c.host}]` : c.host}:${boundPort}`;
