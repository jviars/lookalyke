/** The dashboard's own shapes, built from what the server keeps. */
import type { ConnectApp, ConnectInfo } from "../connect.js";
import { SIGNING_APPS } from "../connect.js";
import type { Core } from "../core.js";
import type { AppDefinition } from "../define-app.js";
import { BUILTIN_APPS, COMMUNITY_APP_IDS } from "../registry.js";
import type { SandboxRow } from "../store.js";

export interface ServiceBehaviorDto {
  mode: "normal" | "slow" | "errors" | "down";
  delaySec: number;
  errorStatus: number;
}

export interface TriggerDto {
  id: string;
  label: string;
  hint: string;
}

const ACTIVE_MS = 5 * 60_000;

/** Webhook secrets for every app that signs (made on first look), and the addresses that are set. */
export function webhookMaps(core: Core, sb: SandboxRow): { webhookSecrets: Record<string, string>; webhookTargets: Record<string, string> } {
  const config = core.store.allWebhookConfig(sb.id);
  const webhookSecrets: Record<string, string> = {};
  const webhookTargets: Record<string, string> = {};
  for (const [id, def] of core.apps) {
    if (def.sign || SIGNING_APPS.has(id)) webhookSecrets[id] = (config[id] ?? core.store.webhookConfig(sb.id, id)).secret;
    const target = config[id]?.target;
    if (target) webhookTargets[id] = target;
  }
  return { webhookSecrets, webhookTargets };
}

export function sandboxDto(core: Core, sb: SandboxRow) {
  return {
    id: sb.id,
    name: sb.name,
    usedBy: sb.usedBy,
    ...(sb.empties ? { empties: true } : {}),
    appsOn: core.store.enabledApps(sb.id).length,
    active: sb.lastUsed !== null && Date.now() - sb.lastUsed < ACTIVE_MS,
    secretKey: sb.secretKey,
    publicKey: sb.publicKey,
    ...webhookMaps(core, sb),
    // The machines running `lookalyke listen` for this sandbox; left out when there are none.
    ...(core.relay.connected(sb.id) ? { listening: core.relay.machines(sb.id) } : {}),
  };
}

/** Every app and part, with its Break things setting (Normal where nothing was changed). */
export function behaviorMap(core: Core, sandboxId: string): Record<string, ServiceBehaviorDto> {
  const rows = core.store.allBehavior(sandboxId);
  const out: Record<string, ServiceBehaviorDto> = {};
  const one = (key: string) => (out[key] = rows[key] ?? { mode: "normal", delaySec: 3, errorStatus: 500 });
  for (const id of core.apps.keys()) {
    one(id);
    for (const p of core.partsOf(id)) one(`${id}:${p}`);
  }
  return out;
}

export function partsOffList(core: Core, sandboxId: string): string[] {
  const out: string[] = [];
  for (const id of core.apps.keys()) for (const p of core.store.partsOff(sandboxId, id)) out.push(`${id}:${p}`);
  return out;
}

/** The settings each app lets the dashboard change. Apps that are off show their defaults; nothing is made for them. */
export function settingsMap(core: Core, sb: SandboxRow): Record<string, Record<string, unknown>> {
  const on = new Set(core.store.enabledApps(sb.id));
  const out: Record<string, Record<string, unknown>> = {};
  for (const [id, def] of core.apps) {
    const s = on.has(id) ? core.doc(sb, def).settings : (def.settings?.() ?? {});
    if (s && Object.keys(s).length) out[id] = { ...s };
  }
  return out;
}

/** What an app can make happen, with each hint read from its real records. Off apps get plain labels. */
export function triggersOf(core: Core, sb: SandboxRow, def: AppDefinition<any>): TriggerDto[] {
  const list = def.triggers ?? [];
  if (!list.length) return [];
  if (!core.store.isAppEnabled(sb.id, def.id)) return list.map((t) => ({ id: t.id, label: t.label, hint: "" }));
  return core.withLk(sb.id, def.id, (lk) =>
    list.map((t) => {
      let hint = "";
      try {
        hint = t.hint(lk);
      } catch {
        /* a hint is only a hint */
      }
      return { id: t.id, label: t.label, hint };
    }),
  );
}

export function connectApp(core: Core, def: AppDefinition<any>): ConnectApp {
  const parts = core.partsOf(def.id);
  return { id: def.id, name: def.name, path: def.path, ...(parts.length ? { parts } : {}) };
}

export function connectInfo(core: Core, sb: SandboxRow): ConnectInfo {
  const maps = webhookMaps(core, sb);
  return { ...maps, partsOff: partsOffList(core, sb.id) };
}

const BUILTIN_IDS = new Set(BUILTIN_APPS.map((a) => a.id));
/** Community apps: the four the dashboard marks, and anything added through `extraApps`. */
export const isCommunity = (id: string) => COMMUNITY_APP_IDS.has(id) || !BUILTIN_IDS.has(id);
