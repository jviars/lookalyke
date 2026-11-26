import { useMemo } from "react";
import { APP_BY_ID } from "./catalog";
import { buildEnv, connectScope, resolveConnect, type ResolvedConnect } from "./connect";
import { selectors, useStore } from "./store";
import type { AppDef, Sandbox } from "./types";

/** The sandbox every Connect surface reads. Rotate its keys and they all change at once. */
export function useActiveSandbox(): Sandbox {
  return useStore((s) => s.sandboxes.find((b) => b.id === s.activeSandbox) ?? s.sandboxes[0]!);
}

/** One app's Connect fields, resolved against the active sandbox (what GET /_lookalyke/api/connect/:app answers). */
export function useConnect(app: AppDef): ResolvedConnect {
  const sandbox = useActiveSandbox();
  const baseUrl = useStore(selectors.baseUrl);
  const partsOff = useStore((s) => s.partsOff);
  return useMemo(() => {
    const partsOn = app.parts?.filter((p) => !partsOff.includes(`${app.id}:${p.id}`)).map((p) => p.id);
    return resolveConnect(app, connectScope(baseUrl, app, sandbox), partsOn);
  }, [app, sandbox, baseUrl, partsOff]);
}

/** Every turned-on app's Connect fields, in sidebar order (Setup, and Activity's .dev.vars lines). */
export function useConnectAll(): { connects: ResolvedConnect[]; baseUrl: string; envText: (mask?: (v: string) => string) => string } {
  const sandbox = useActiveSandbox();
  const baseUrl = useStore(selectors.baseUrl);
  const enabled = useStore((s) => s.enabled);
  const partsOff = useStore((s) => s.partsOff);
  return useMemo(() => {
    const connects = enabled.flatMap((id) => {
      const app = APP_BY_ID[id];
      const partsOn = app?.parts?.filter((p) => !partsOff.includes(`${id}:${p.id}`)).map((p) => p.id);
      return app ? [resolveConnect(app, connectScope(baseUrl, app, sandbox), partsOn)] : [];
    });
    return { connects, baseUrl, envText: (mask) => buildEnv(connects, baseUrl, mask) };
  }, [enabled, sandbox, baseUrl, partsOff]);
}
