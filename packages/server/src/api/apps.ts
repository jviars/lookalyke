/** One app at a time: on/off, its parts, Break things, triggers, settings, saved data, reset. */
import type { Hono } from "hono";
import { PART_NAMES } from "../core.js";
import type { AppDefinition } from "../define-app.js";
import { HttpError, conflict, notFound } from "../errors.js";
import type { SandboxRow } from "../store.js";
import { behaviorMap, partsOffList, triggersOf } from "./dto.js";
import { appOf, bodyOf, plain, reqBool, sandboxOf, type Deps } from "./util.js";

const MODES = ["normal", "slow", "errors", "down"] as const;

/** Stripe's "next card payment" setting takes the dashboard's spellings and keeps the server's. */
const OUTCOMES: Record<string, string> = { success: "success", "goes-through": "success", declined: "declined", insufficient_funds: "insufficient_funds", insufficient: "insufficient_funds", expired: "expired" };
const RULES: Record<string, Record<string, (v: unknown) => unknown>> = {
  stripe: {
    cardOutcome: (v) => OUTCOMES[String(v)] ?? bad("cardOutcome has to be success, declined, insufficient_funds or expired."),
    cardScope: (v) => (v === "next" || v === "every" ? v : bad("cardScope has to be next or every.")),
  },
};
const bad = (m: string): never => {
  throw new HttpError(400, m);
};

/** A setting the app does not have is refused; one it has must be the same kind of value as its default. */
function checkSetting(def: AppDefinition<any>, key: string, value: unknown): unknown {
  const defaults = def.settings?.() ?? {};
  if (!(key in defaults)) throw new HttpError(400, `${def.name} has no setting called "${key.slice(0, 40)}".`);
  const rule = RULES[def.id]?.[key];
  if (rule) return rule(value);
  const want = typeof defaults[key];
  if (value !== null && typeof value !== want) throw new HttpError(400, `${key} has to be ${want === "boolean" ? "true or false" : want === "number" ? "a number" : "text"}.`);
  return value;
}

/** Whether to look inside an app: it is on, or it has records saved from when it was. A fresh, off app has nothing to show. */
export function hasRecords(deps: Deps, sb: SandboxRow, def: AppDefinition<any>): boolean {
  return deps.core.store.isAppEnabled(sb.id, def.id) || deps.core.store.hasDoc(sb.id, def.id);
}

export function mountApps(api: Hono, deps: Deps) {
  const { core } = deps;
  const store = core.store;

  /* ----- what each app is (for scripts and agents; the dashboard has its own catalog) ----- */

  const about = (sb: SandboxRow, def: AppDefinition<any>) => {
    const parts = core.partsOf(def.id);
    const off = store.partsOff(sb.id, def.id);
    return {
      id: def.id,
      name: def.name,
      path: def.path,
      url: `${core.publicUrl.replace(/\/+$/, "")}${def.path}`,
      category: def.category,
      ...(def.summary ? { summary: def.summary } : {}),
      on: store.isAppEnabled(sb.id, def.id),
      ...(parts.length ? { parts: parts.map((p) => ({ id: p, name: PART_NAMES[p] ?? p, on: !off.includes(p) })) } : {}),
      ...(def.phone ? { panel: "phone" as const } : def.inbox ? { panel: "inbox" as const } : {}),
      triggers: triggersOf(core, sb, def),
    };
  };

  api.get("/apps", (c) => {
    const sb = sandboxOf(c, deps);
    return c.json([...core.apps.values()].map((def) => about(sb, def)));
  });

  api.get("/apps/:id", (c) => {
    const sb = sandboxOf(c, deps);
    const def = appOf(c, deps);
    return c.json({ ...about(sb, def), events: def.events ?? [], notes: def.notes ?? [] });
  });

  api.put("/apps/:id", async (c) => {
    const sb = sandboxOf(c, deps);
    const def = appOf(c, deps);
    const on = reqBool(await bodyOf(c), "on");
    core.setAppEnabled(sb.id, def.id, on);
    if (on) {
      store.dismissTurnedAway(sb.id, def.id);
      core.hub.changed(sb.id, "activity");
    }
    return c.json({ enabled: store.enabledApps(sb.id), message: on ? `${def.name} turned on at ${def.path}` : `${def.name} turned off` });
  });

  api.put("/apps/:id/parts/:part", async (c) => {
    const sb = sandboxOf(c, deps);
    const def = appOf(c, deps);
    const part = c.req.param("part");
    if (!core.partsOf(def.id).includes(part)) throw notFound(`${def.name} has no part called "${part.slice(0, 40)}".`);
    const on = reqBool(await bodyOf(c), "on");
    core.setPartOn(sb.id, def.id, part, on);
    return c.json({ partsOff: partsOffList(core, sb.id), message: `${def.name} ${PART_NAMES[part] ?? part} turned ${on ? "on" : "off"}` });
  });

  /* ----- Break things ----- */

  api.put("/behavior/:key", async (c) => {
    const sb = sandboxOf(c, deps);
    const key = c.req.param("key");
    const [appId, part] = key.split(":");
    const def = core.apps.get(appId ?? "");
    if (!def || key.split(":").length > 2) throw notFound(`There's no app called "${key.slice(0, 40)}".`);
    if (part !== undefined && !core.partsOf(def.id).includes(part)) throw notFound(`${def.name} has no part called "${part.slice(0, 40)}".`);
    const b = await bodyOf(c);
    const patch: { mode?: (typeof MODES)[number]; delaySec?: number; errorStatus?: number } = {};
    if (b.mode !== undefined) {
      if (!MODES.includes(b.mode as any)) throw new HttpError(400, "mode has to be normal, slow, errors or down.");
      patch.mode = b.mode as (typeof MODES)[number];
    }
    if (b.delaySec !== undefined) {
      if (typeof b.delaySec !== "number" || !Number.isFinite(b.delaySec) || b.delaySec < 0 || b.delaySec > 60) throw new HttpError(400, "delaySec has to be a number from 0 to 60.");
      patch.delaySec = b.delaySec;
    }
    if (b.errorStatus !== undefined) {
      if (typeof b.errorStatus !== "number" || !Number.isInteger(b.errorStatus) || b.errorStatus < 400 || b.errorStatus > 599) throw new HttpError(400, "errorStatus has to be a whole number from 400 to 599.");
      patch.errorStatus = b.errorStatus;
    }
    core.setBehavior(sb.id, key, patch);
    return c.json({ behavior: behaviorMap(core, sb.id) });
  });

  api.post("/apps/:id/bring-up", (c) => {
    const sb = sandboxOf(c, deps);
    const def = appOf(c, deps);
    core.setBehavior(sb.id, def.id, { mode: "normal" });
    store.dismissRefused(sb.id, def.id);
    core.hub.changed(sb.id, "activity");
    return c.json({ message: `${def.name} is answering again` });
  });

  /* ----- make something happen ----- */

  api.get("/apps/:id/triggers", (c) => c.json(triggersOf(core, sandboxOf(c, deps), appOf(c, deps))));

  api.post("/apps/:id/triggers/:trigger", async (c) => {
    const sb = sandboxOf(c, deps);
    const def = appOf(c, deps);
    const trigger = def.triggers?.find((t) => t.id === c.req.param("trigger"));
    if (!trigger) throw notFound(`${def.name} has no trigger called "${c.req.param("trigger").slice(0, 40)}".`);
    if (!store.isAppEnabled(sb.id, def.id)) throw conflict(`${def.name} is turned off. Turn it on in Apps first.`);
    const b = await bodyOf(c);
    const params: Record<string, string> = {};
    if (b.params !== undefined) {
      if (!b.params || typeof b.params !== "object" || Array.isArray(b.params)) throw new HttpError(400, "params has to be an object of text values.");
      for (const [k, v] of Object.entries(b.params)) {
        if (v === null || typeof v === "object") throw new HttpError(400, `params.${k.slice(0, 40)} has to be text.`);
        params[k] = String(v);
      }
    }
    const out = await plain(() => core.withLkAsync(sb.id, def.id, async (lk) => trigger.run(lk, params)));
    return c.json({ message: out.message });
  });

  /* ----- settings and saved data ----- */

  api.get("/apps/:id/settings", (c) => {
    const sb = sandboxOf(c, deps);
    const def = appOf(c, deps);
    if (!hasRecords(deps, sb, def)) return c.json(def.settings?.() ?? {});
    return c.json(core.withLk(sb.id, def.id, (lk) => ({ ...lk.settings })));
  });

  api.put("/apps/:id/settings", async (c) => {
    const sb = sandboxOf(c, deps);
    const def = appOf(c, deps);
    const patch = (await bodyOf(c)).patch;
    if (!patch || typeof patch !== "object" || Array.isArray(patch)) throw new HttpError(400, "Send { \"patch\": { ... } } with the settings to change.");
    const checked = Object.entries(patch).map(([k, v]) => [k, checkSetting(def, k, v)] as const);
    return c.json(
      core.withLk(sb.id, def.id, (lk) => {
        for (const [k, v] of checked) lk.settings[k] = v;
        return { ...lk.settings };
      }),
    );
  });

  api.get("/apps/:id/data", (c) => {
    const sb = sandboxOf(c, deps);
    const def = appOf(c, deps);
    if (!def.data || !hasRecords(deps, sb, def)) return c.json([]);
    return c.json(core.withLk(sb.id, def.id, (lk) => def.data!.collections(lk)));
  });
}
