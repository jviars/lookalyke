/** Sandboxes: each has its own keys, apps, data and log. These routes are not scoped to one. */
import type { Hono } from "hono";
import { HttpError, conflict, notFound } from "../errors.js";
import { slugify } from "../ids.js";
import { sandboxDto } from "./dto.js";
import { bodyOf, optBool, optStr, reqStr, type Deps } from "./util.js";

const MAX_SLUG = 40;

/** The id a name makes: lowercase letters, digits and dashes. */
function slugOf(name: string): string {
  const slug = slugify(name);
  if (!slug) throw new HttpError(400, "Use letters, numbers or dashes in the name.");
  if (slug.length > MAX_SLUG) throw new HttpError(400, `Use ${MAX_SLUG} characters or fewer in the name.`);
  return slug;
}

export function mountSandboxes(api: Hono, { core }: Deps) {
  const store = core.store;
  const find = (id: string) => store.getSandbox(id) ?? notFoundSandbox(id);
  const notFoundSandbox = (id: string): never => {
    throw notFound(`There's no sandbox called "${id.slice(0, 40)}".`);
  };

  api.get("/sandboxes", (c) => c.json(store.listSandboxes().map((s) => sandboxDto(core, s))));

  api.post("/sandboxes", async (c) => {
    const b = await bodyOf(c);
    const slug = slugOf(reqStr(b, "name", { max: 80, label: "The name" }));
    if (store.getSandbox(slug)) throw conflict(`There's already a sandbox called "${slug}".`);
    const sb = core.createSandbox({ name: slug, usedBy: optStr(b, "usedBy", { max: 60, label: "Where it's used" }) || undefined, empties: optBool(b, "empties") });
    return c.json(sandboxDto(core, sb), 201);
  });

  api.patch("/sandboxes/:id", async (c) => {
    const sb = find(c.req.param("id"));
    const b = await bodyOf(c);
    const name = optStr(b, "name", { max: 80, label: "The name" });
    const usedBy = optStr(b, "usedBy", { max: 60, label: "Where it's used" });
    const slug = name === undefined ? undefined : slugOf(name);
    if (slug && slug !== sb.id && store.getSandbox(slug)) throw conflict(`There's already a sandbox called "${slug}".`);
    let id = sb.id;
    if (slug && slug !== sb.id) {
      const renamed = core.renameSandbox(sb.id, slug);
      if (!renamed || typeof renamed === "string") throw new HttpError(400, "That name can't be used.");
      id = renamed.id;
    }
    if (usedBy !== undefined) store.setSandboxUsedBy(id, usedBy || "this computer");
    core.hub.changedAll("sandboxes");
    return c.json(sandboxDto(core, store.getSandbox(id)!));
  });

  api.delete("/sandboxes/:id", (c) => {
    const sb = find(c.req.param("id"));
    if (store.listSandboxes().length < 2) throw new HttpError(400, "That's the only sandbox, so it can't be deleted. Make another one first.");
    core.deleteSandbox(sb.id);
    return c.json({ ok: true });
  });

  api.post("/sandboxes/:id/rotate-keys", (c) => {
    const sb = find(c.req.param("id"));
    return c.json(sandboxDto(core, core.rotateKeys(sb.id)!));
  });
}
