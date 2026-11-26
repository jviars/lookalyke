import { CATALOG } from "../../src/data/catalog";
import type { AppId, Sandbox } from "../../src/data/types";
import { deriveBase62, deriveHex, randomBase62, randomHex } from "../../src/lib/ids";

/** Your app's own server in development (Crewtavo's API listens on 8787). */
export const DEFAULT_WEBHOOK_BASE = "http://127.0.0.1:8787";

/** Webhooks go to /api/webhooks/<app>; Google's sign-in redirect lands on its callback. */
export const defaultTarget = (appId: AppId, base = DEFAULT_WEBHOOK_BASE) => (appId === "google" ? `${base}/api/auth/google/callback` : `${base}/api/webhooks/${appId}`);

export const newSecretKey = () => `lk_secret_${randomHex(16)}`;
export const newPublicKey = () => `lk_public_${randomBase62(12)}`;
export const newSigningSecret = () => `whsec_${randomHex(14)}`;

/** Everything a sandbox owns: fake data is elsewhere; its keys, signing secrets and webhook addresses are here. */
export function makeSandbox(name: string, o: { secretKey?: string; publicKey?: string; webhookSecrets?: Record<AppId, string>; stable?: boolean; usedBy?: string; empties?: boolean; appsOn?: number; active?: boolean } = {}): Sandbox {
  const stable = o.stable ?? false;
  const signing = (appId: AppId) => (stable ? `whsec_${deriveHex(`${name}:${appId}`, 14)}` : newSigningSecret());
  return {
    id: name,
    name,
    usedBy: o.usedBy ?? "this computer",
    empties: o.empties,
    appsOn: o.appsOn ?? 10,
    active: o.active ?? true,
    secretKey: o.secretKey ?? (stable ? `lk_secret_${deriveHex(`${name}:secret`, 16)}` : newSecretKey()),
    publicKey: o.publicKey ?? (stable ? `lk_public_${deriveBase62(`${name}:public`, 12)}` : newPublicKey()),
    webhookSecrets: { ...Object.fromEntries(CATALOG.map((a) => [a.id, signing(a.id)])), ...o.webhookSecrets },
    webhookTargets: Object.fromEntries(CATALOG.map((a) => [a.id, defaultTarget(a.id)])),
  };
}
