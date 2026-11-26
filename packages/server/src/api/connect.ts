/** Connect: what to paste into an app. The values come from src/connect.ts, the same ones `lookalyke env` prints. */
import type { Hono } from "hono";
import { connectAll, connectFor } from "../connect.js";
import { connectApp, connectInfo } from "./dto.js";
import { appOf, sandboxOf, type Deps } from "./util.js";

export function mountConnect(api: Hono, deps: Deps) {
  const { core } = deps;

  api.get("/connect/:app", (c) => {
    const sb = sandboxOf(c, deps);
    const def = appOf(c, deps, "app");
    return c.json(connectFor(connectApp(core, def), sb, core.publicUrl, connectInfo(core, sb)));
  });

  // Every app that is on, in sidebar order, and one .env text for all of them.
  api.get("/connect", (c) => {
    const sb = sandboxOf(c, deps);
    const apps = core.store
      .enabledApps(sb.id)
      .map((id) => core.apps.get(id))
      .filter((d): d is NonNullable<typeof d> => !!d)
      .map((d) => connectApp(core, d));
    return c.json(connectAll(apps, sb, core.publicUrl, connectInfo(core, sb)));
  });
}
