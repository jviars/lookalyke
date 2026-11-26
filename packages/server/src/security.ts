/**
 * Safety on a public address (handoff, section 4):
 *   - the dashboard only answers requests addressed to its own host names (stops DNS rebinding)
 *   - state-changing dashboard requests from other web pages are refused (Origin checks), which also protects a
 *     copy running on a laptop
 *   - rate limits on sign-in
 *   - noindex everywhere, and a robots.txt that disallows everything
 */
import type { Context, MiddlewareHandler } from "hono";
import { isLoopback, type ServerConfig } from "./config.js";

export function allowedHostNames(config: ServerConfig, port: number): Set<string> {
  const names = new Set<string>();
  const add = (h: string | undefined | null) => {
    if (!h) return;
    names.add(h.toLowerCase());
  };
  const hostOf = (u: string) => {
    try {
      return new URL(u).host;
    } catch {
      return null;
    }
  };
  add(hostOf(config.publicUrl ?? ""));
  for (const h of config.allowedHosts) add(h);
  if (isLoopback(config.host) || config.host === "0.0.0.0" || config.host === "::") {
    for (const h of ["127.0.0.1", "localhost", "[::1]"]) {
      add(`${h}:${port}`);
      add(h); // a proxy on :80 or :443 sends the bare name
    }
  }
  if (!isLoopback(config.host) && config.host !== "0.0.0.0" && config.host !== "::") add(`${config.host}:${port}`);
  return names;
}

/** Host names without the port: what matters against DNS rebinding is the name, not the port. */
const bare = (h: string) => h.toLowerCase().replace(/:\d+$/, "");

export function hostGuard(config: ServerConfig, getPort: () => number): MiddlewareHandler {
  return async (c, next) => {
    const host = (c.req.header("host") ?? "").toLowerCase();
    const names = new Set([...allowedHostNames(config, getPort())].map(bare));
    if (!host || !names.has(bare(host))) {
      return c.json({ error: `This Lookalyke answers to ${[...names].join(", ")}, not "${host}". Set LOOKALYKE_PUBLIC_URL (or LOOKALYKE_ALLOWED_HOSTS) to the address you use.` }, 421);
    }
    return next();
  };
}

/** Refuses state-changing requests that come from another web page. Requests with no Origin (curl, the CLI) pass: they carry a key or a session. */
export function originGuard(config: ServerConfig, getPort: () => number): MiddlewareHandler {
  const SAFE = new Set(["GET", "HEAD", "OPTIONS"]);
  return async (c, next) => {
    if (SAFE.has(c.req.method)) return next();
    const origin = c.req.header("origin");
    const site = c.req.header("sec-fetch-site");
    if (!origin) {
      if (site && site !== "same-origin" && site !== "none") return c.json({ error: "Cross-site request refused." }, 403);
      return next();
    }
    let originHost = "";
    try {
      originHost = new URL(origin).host.toLowerCase();
    } catch {
      return c.json({ error: "Bad Origin." }, 403);
    }
    const allowed = allowedHostNames(config, getPort());
    const host = (c.req.header("host") ?? "").toLowerCase();
    if (originHost === host || allowed.has(originHost)) return next();
    return c.json({ error: "This request came from another web page, so Lookalyke refused it." }, 403);
  };
}

export const noindex: MiddlewareHandler = async (c, next) => {
  await next();
  c.res.headers.set("x-robots-tag", "noindex, nofollow");
  if (!c.res.headers.has("x-content-type-options")) c.res.headers.set("x-content-type-options", "nosniff");
};

/** Counts attempts per key in a window. Used for sign-in. */
export class AttemptLimiter {
  private hits = new Map<string, number[]>();
  constructor(private max: number, private windowMs: number) {}
  /** Records an attempt; false when over the limit. */
  hit(key: string): boolean {
    const t = Date.now();
    // Keys come from strangers (a made-up email each time), so forget the ones whose window has passed.
    if (this.hits.size > 5000) for (const [k, v] of this.hits) if (!v.some((x) => t - x < this.windowMs)) this.hits.delete(k);
    const arr = (this.hits.get(key) ?? []).filter((x) => t - x < this.windowMs);
    arr.push(t);
    this.hits.set(key, arr);
    return arr.length <= this.max;
  }
  reset(key: string) {
    this.hits.delete(key);
  }
}

export const clientIp = (c: Context): string => ((c.env as any)?.incoming?.socket?.remoteAddress as string | undefined)?.replace(/^::ffff:/, "") ?? "local";
