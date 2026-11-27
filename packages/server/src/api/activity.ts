/** The request log, and sending a webhook delivery again. */
import type { Context, Hono } from "hono";
import { HttpError, notFound } from "../errors.js";
import { WAITING_SENTENCE } from "../activity.js";
import type { DeliveryRow } from "../store.js";
import { sandboxOf, type Deps } from "./util.js";

const WAIT_MS = 10_000;

/** What happened to a delivery, in the words the dashboard shows in its toast. */
export function outcomeText(d: DeliveryRow): string {
  if (d.state === "pending") return "Still sending. Check Activity in a moment.";
  if (d.state === "waiting") return `${WAITING_SENTENCE}.`;
  if (d.statusCode !== null) return `Your app answered ${d.statusCode}`;
  if (d.error && /allowed list/.test(d.error)) return `Didn't send it. ${d.error}`;
  return "Couldn't reach your app";
}

export function mountActivity(api: Hono, deps: Deps) {
  const { core } = deps;

  api.get("/activity", (c) => {
    const sb = sandboxOf(c, deps);
    const asked = Number(c.req.query("limit") ?? 500);
    const limit = Number.isFinite(asked) ? Math.min(500, Math.max(1, Math.floor(asked))) : 500;
    return c.json(core.activity(sb.id, { limit }));
  });

  api.delete("/activity", (c) => {
    const sb = sandboxOf(c, deps);
    core.store.clearRequests(sb.id);
    core.hub.changed(sb.id, "activity");
    return c.json({ ok: true, message: "Activity cleared" });
  });

  const resend = async (c: Context, id: string) => {
    const sb = sandboxOf(c, deps);
    const d = core.store.getDelivery(id);
    if (!d || d.sandboxId !== sb.id) {
      if (core.store.getRequest(id)?.sandboxId === sb.id) throw new HttpError(400, "Only webhook rows can be sent again. This one is a request your app made.");
      throw notFound("There's no webhook delivery like that in this sandbox.");
    }
    const waited = new Promise<null>((r) => setTimeout(() => r(null), WAIT_MS).unref?.());
    const done = await Promise.race([core.engine.resend(id), waited]);
    return c.json({ message: done ? outcomeText(done) : "Still waiting for your app. Check Activity in a moment." });
  };
  api.post("/deliveries/:id/resend", (c) => resend(c, c.req.param("id")));
  api.post("/activity/:id/resend", (c) => resend(c, c.req.param("id")));
}
