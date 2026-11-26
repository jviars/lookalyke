/** Where webhooks go (per app and sandbox), the signing secret, and the hosts they may be sent to. */
import type { Hono } from "hono";
import { HttpError } from "../errors.js";
import { appOf, bodyOf, optStr, sandboxOf, webAddress, type Deps } from "./util.js";

const HOST = /^(?:[a-z0-9]([a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*|\[[0-9a-f:]+\])(?::\d{1,5})?$/;

/** "localhost:8787", or a pasted address, to the host part. */
function hostOf(raw: string): string {
  let h = raw.trim().toLowerCase();
  if (/^[a-z]+:\/\//.test(h)) {
    try {
      h = new URL(h).host;
    } catch {
      /* falls through to the check below */
    }
  }
  if (!h || h.length > 253 || !HOST.test(h)) throw new HttpError(400, "That isn't a host name. Use something like localhost:8787 or my-app.example.com.");
  return h;
}

export function mountWebhooks(api: Hono, deps: Deps) {
  const { core } = deps;

  api.put("/apps/:id/webhook-target", async (c) => {
    const sb = sandboxOf(c, deps);
    const def = appOf(c, deps);
    const b = await bodyOf(c);
    const url = webAddress(optStr(b, "url", { max: 2000, label: "The address" }) ?? "");
    core.store.setWebhookTarget(sb.id, def.id, url || null);
    core.hub.changed(sb.id, "webhooks", "sandboxes", `app:${def.id}`);
    return c.json({ target: url });
  });

  api.post("/apps/:id/webhook-secret/rotate", (c) => {
    const sb = sandboxOf(c, deps);
    const def = appOf(c, deps);
    return c.json({ secret: core.rotateWebhookSecret(sb.id, def.id) });
  });

  api.get("/webhook-hosts", (c) => c.json(core.engine.allowedHosts()));

  api.post("/webhook-hosts", async (c) => {
    const host = hostOf(String((await bodyOf(c)).host ?? ""));
    const list = core.engine.allowedHosts();
    if (!list.includes(host)) core.engine.setAllowedHosts([...list, host]);
    core.hub.changedAll("webhooks");
    return c.json(core.engine.allowedHosts());
  });

  api.delete("/webhook-hosts/:host", (c) => {
    const host = c.req.param("host").toLowerCase();
    core.engine.setAllowedHosts(core.engine.allowedHosts().filter((h) => h.toLowerCase() !== host));
    core.hub.changedAll("webhooks");
    return c.json(core.engine.allowedHosts());
  });
}
