/**
 * `lookalyke listen`'s two routes (see src/relay.ts). Both take the sandbox's secret key as `Authorization: Bearer`,
 * not a dashboard sign-in: the key says which sandbox's webhooks the listener gets, and it gets only those.
 */
import type { Context, Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import type { SandboxRow } from "../store.js";
import { frame, pingMs, sse } from "./stream.js";
import { bodyOf, onError, type Deps } from "./util.js";

export function mountRelay(app: Hono, { core }: Deps) {
  const sandboxOfKey = (c: Context): SandboxRow | null => {
    const m = /^Bearer\s+(\S+)$/i.exec(c.req.header("authorization") ?? "");
    const found = m ? core.store.findByKey(m[1]!) : null;
    return found?.kind === "secret" ? found.sandbox : null;
  };
  const refuse = (c: Context) => c.json({ error: "Send the sandbox's secret key as Authorization: Bearer <key>. Connect shows it." }, 401);

  app.get("/_lookalyke/relay", (c) => {
    const sb = sandboxOfKey(c);
    if (!sb) return refuse(c);
    const machine = (c.req.header("x-lookalyke-machine") ?? "").trim().slice(0, 80) || "a computer";
    return sse(c, (send, close) => {
      const l = core.relay.add(sb.id, machine, (event, data) => send(frame(event, data)), close);
      send(frame("hello", { sandbox: sb.id, listener: l.id, pingMs: pingMs() }));
      return () => core.relay.remove(l);
    });
  });

  app.post("/_lookalyke/relay/result", bodyLimit({ maxSize: 1024 * 1024, onError: (c) => c.json({ error: "That request is too large." }, 413) }), async (c) => {
    const sb = sandboxOfKey(c);
    if (!sb) return refuse(c);
    let b: Record<string, unknown>;
    try {
      b = await bodyOf(c);
    } catch (e) {
      return onError(e as Error, c);
    }
    const status = b.status === null || (Number.isInteger(b.status) && (b.status as number) >= 100 && (b.status as number) <= 599) ? (b.status as number | null) : undefined;
    if (typeof b.id !== "string" || status === undefined || typeof b.tookMs !== "number" || b.tookMs < 0) {
      return c.json({ error: "Send { id, status (100-599, or null when the app couldn't be reached), body, tookMs, error }." }, 400);
    }
    const outcome = {
      status,
      body: typeof b.body === "string" ? b.body.slice(0, 4000) : "",
      tookMs: Math.round(b.tookMs),
      error: status === null ? (typeof b.error === "string" && b.error ? b.error.slice(0, 300) : "Couldn't reach your app.") : null,
    };
    if (!core.relay.report(sb.id, b.id, outcome)) return c.json({ error: "That delivery isn't out with a listener of this sandbox (it may have timed out)." }, 404);
    return c.json({ ok: true });
  });
}
