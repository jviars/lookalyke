/** Everything the dashboard needs to draw its first screen, for one sandbox. */
import type { Hono } from "hono";
import { behaviorMap, isCommunity, partsOffList, sandboxDto, settingsMap, triggersOf } from "./dto.js";
import { sessionBody } from "./session.js";
import { sandboxOf, seedsFor, type Deps } from "./util.js";

export function mountBootstrap(api: Hono, deps: Deps) {
  const { core, auth } = deps;
  const store = core.store;

  api.get("/bootstrap", (c) => {
    const sb = sandboxOf(c, deps);
    const caller = auth.resolve(c);
    const newest = store.listRequests(sb.id, { limit: 1 })[0];
    return c.json({
      session: sessionBody(deps, caller),
      address: new URL(core.publicUrl).host,
      publicUrl: core.publicUrl,
      // A key for one sandbox is told about that one only (other sandboxes' keys are not its business).
      sandboxes: (caller.apiKey?.sandboxId ? [sb] : store.listSandboxes()).map((s) => sandboxDto(core, s)),
      activeSandbox: sb.id,
      enabled: store.enabledApps(sb.id).filter((id) => core.apps.has(id)),
      partsOff: partsOffList(core, sb.id),
      behavior: behaviorMap(core, sb.id),
      settings: settingsMap(core, sb),
      seeds: seedsFor(c, deps),
      activeSeed: sb.activeSeed,
      webhookHosts: core.engine.allowedHosts(),
      connected: newest ? { at: newest.at, from: newest.fromAddr ?? "127.0.0.1" } : null,
      counts: core.requestCounts(sb.id),
      events: core.activity(sb.id, { limit: 500 }),
      // The dashboard has its own catalog of the built-in apps. For one added through `extraApps` (community: true),
      // category, summary and panel are all it knows.
      appsKnown: [...core.apps.values()].map((def) => ({
        id: def.id,
        name: def.name,
        path: def.path,
        category: def.category,
        ...(def.summary ? { summary: def.summary } : {}),
        ...(def.phone ? { panel: "phone" } : def.inbox ? { panel: "inbox" } : {}),
        community: isCommunity(def.id),
        triggers: triggersOf(core, sb, def),
      })),
      ...(caller.mode === "account"
        ? {
            people: store.listAccounts().map((a) => auth.person(a)),
            invites: store.listInvites().map((i) => ({ id: i.id, token: "", createdBy: auth.creatorLabel(i.createdBy), expiresAt: i.expiresAt })),
          }
        : {}),
    });
  });
}
