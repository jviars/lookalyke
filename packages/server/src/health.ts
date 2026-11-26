/**
 * A health check for Docker, Railway and `lookalyke status`. Public: it answers without a session or a token, and it
 * reads no state, so a load balancer can hit it as often as it likes.
 */
import type { Hono } from "hono";
import { VERSION } from "./version.js";

export const HEALTH_PATH = "/_lookalyke/health";

export function mountHealth(app: Hono) {
  app.get(HEALTH_PATH, (c) => {
    c.header("cache-control", "no-store");
    return c.json({ ok: true, version: VERSION });
  });
}
