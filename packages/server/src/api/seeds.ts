/** Starting data, and putting things back to how they started. */
import type { Hono } from "hono";
import { HttpError, notFound } from "../errors.js";
import type { SeedInfo } from "../define-app.js";
import { appOf, bodyOf, optBool, optStr, sandboxOf, seedsFor, type Deps } from "./util.js";

export function mountSeeds(api: Hono, deps: Deps) {
  const { core } = deps;

  api.get("/seeds", (c) => c.json(seedsFor(c, deps)));

  api.post("/seeds/:id/load", (c) => {
    const sb = sandboxOf(c, deps);
    const id = c.req.param("id");
    // From the caller's own list: a key for one sandbox can't load what was saved from another.
    const seed = seedsFor(c, deps).find((s) => s.id === id);
    if (!seed || !core.loadSeed(sb.id, id)) throw notFound(`There's no starting data called "${id.slice(0, 40)}".`);
    return c.json({ activeSeed: id, message: `Loaded \u201c${seed.name}\u201d` });
  });

  api.post("/seeds", async (c) => {
    const sb = sandboxOf(c, deps);
    const b = await bodyOf(c);
    const named = optStr(b, "name", { max: 60, label: "The name" });
    if (named !== undefined && !named) throw new HttpError(400, "Give the starting data a name.");
    const name = named ?? `My data ${core.listSeeds().filter((s) => !s.builtin).length + 1}`;
    const saved = core.saveCurrentAsSeed(sb.id, name);
    const info: SeedInfo = { id: saved.id, name: saved.name, blurb: saved.blurb, short: saved.blurb, builtin: false };
    return c.json(info);
  });

  api.post("/apps/:id/reset", (c) => {
    const sb = sandboxOf(c, deps);
    const def = appOf(c, deps);
    core.resetApp(sb.id, def.id);
    return c.json({ message: `${def.name} is back to its starting data` });
  });

  api.post("/reset", async (c) => {
    const sb = sandboxOf(c, deps);
    core.resetEverything(sb.id, { keepLog: optBool(await bodyOf(c), "keepLog") });
    return c.json({ message: "Everything is back to normal" });
  });
}
