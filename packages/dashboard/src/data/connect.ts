/**
 * Connect: what to paste into an app to use a fake.
 *
 * Each app declares its own Connect fields (handoff, section 3: "Each app declares its Connect fields in its own
 * package, so the panel is right for every service. The dashboard draws whatever the app declares."). Everything
 * that shows them reads `resolveConnect`, which resolves them against the active sandbox the server sent
 * (its keys, `webhookSecrets` and `webhookTargets`) and the address it answers on, the same values as
 * `GET /_lookalyke/api/connect/:app`:
 *
 *   - the Connect panel on an app's page, and on its card in Apps
 *   - Setup (every turned-on app's fields on one page, with one Copy all)
 *   - Activity's "Copy the lines for .dev.vars"
 *
 * so none of them can disagree. Values are always the real ones; masking is only ever done at display time.
 */
import type { AppDef, Sandbox } from "./types";
import { deriveHex } from "../lib/ids";

/** What a field's `value` function can read: the address Lookalyke is on, and the active sandbox. */
export interface ConnectScope {
  /** e.g. http://127.0.0.1:4100 (no path) */
  baseUrl: string;
  /** e.g. http://127.0.0.1:4100/stripe */
  appUrl: string;
  sandbox: Sandbox;
}

export interface ConnectField {
  id: string;
  label: string;
  /** Short line at the right of the label: "Server only", "Safe in the browser". */
  hint?: string;
  /** The service's usual setting name. A field with one goes into the .env lines; without one it does not. */
  env?: string;
  /** Masked (lk_secret_••••4f2a) until Show. Copy still copies the real value. */
  secret?: boolean;
  /** Read-only here and changed in Setup (webhook addresses). */
  changeInSetup?: boolean;
  /** Only shown while this part of the app is turned on (Google: "gemini"). */
  part?: string;
  value: (s: ConnectScope) => string;
}

export interface ConnectDef {
  fields: ConnectField[];
  /** One command that makes a harmless read with the real key, to confirm the address and key work. */
  tryIt: (s: ConnectScope) => string;
  /** Shown under the command. */
  tryNote?: string;
}

/* ------------------------------------------------------------------ */
/* Field builders: small, so each app's declaration reads like a list  */
/* ------------------------------------------------------------------ */

export const F = {
  /** Where the app sends this service's calls. With `env`, it gets its own .env line; without, LOOKALYKE_URL covers it. */
  address: (hint: string, o: { env?: string; suffix?: string } = {}): ConnectField => ({
    id: "address",
    label: "Address",
    hint,
    env: o.env,
    value: (s) => s.appUrl + (o.suffix ?? ""),
  }),

  secretKey: (label: string, env: string, hint = "Server only", part?: string): ConnectField => ({
    id: part ? `secret-${part}` : "secret",
    part,
    label,
    hint,
    env,
    secret: true,
    value: (s) => s.sandbox.secretKey,
  }),

  publicKey: (label: string, env: string, hint = "Safe in the browser"): ConnectField => ({
    id: "public",
    label,
    hint,
    env,
    value: (s) => s.sandbox.publicKey,
  }),

  /** Proves a webhook came from here. Per sandbox and app. */
  signing: (appId: string, env: string, label = "Webhook signing secret"): ConnectField => ({
    id: "whsec",
    label,
    hint: "Proves a webhook came from here",
    env,
    secret: true,
    value: (s) => s.sandbox.webhookSecrets[appId] ?? "",
  }),

  /** Where this app's webhooks are sent. Read-only here; changed in Setup. */
  webhooks: (appId: string, label = "Webhooks go to", hint?: string, part?: string): ConnectField => ({
    id: "webhooks",
    part,
    label,
    hint,
    changeInSetup: true,
    value: (s) => s.sandbox.webhookTargets[appId] ?? "",
  }),

  text: (id: string, label: string, o: { env?: string; hint?: string; value: (s: ConnectScope) => string; secret?: boolean; part?: string }): ConnectField => ({
    id,
    part: o.part,
    label,
    hint: o.hint,
    env: o.env,
    secret: o.secret,
    value: o.value,
  }),
};

/** Twilio's code library checks that the account ID starts with AC. Derived from the public key, so it never leaks the secret. */
export const twilioSid = (s: ConnectScope) => `AC${deriveHex(s.sandbox.publicKey, 32)}`;

/** Google OAuth client IDs look like 123-abc.apps.googleusercontent.com. */
export const googleClientId = (s: ConnectScope) => `lookalyke-${deriveHex(s.sandbox.publicKey, 12)}.apps.googleusercontent.com`;

/** A numeric company ID in QuickBooks' shape. */
export const quickbooksRealm = (s: ConnectScope) => String(parseInt(deriveHex(s.sandbox.publicKey, 8), 16)).padEnd(16, "0").slice(0, 16);

/* ------------------------------------------------------------------ */
/* Resolving: what the dashboard (and later the CLI) actually draws    */
/* ------------------------------------------------------------------ */

export interface ResolvedField {
  id: string;
  part?: string;
  label: string;
  hint?: string;
  env?: string;
  secret: boolean;
  changeInSetup: boolean;
  value: string;
}

export interface ResolvedConnect {
  appId: string;
  appName: string;
  appPath: string;
  fields: ResolvedField[];
  tryIt: string;
  tryNote: string;
  /** True when the app takes its address from LOOKALYKE_URL (no setting of its own). */
  usesSharedUrl: boolean;
}

/** `baseUrl` is the address people reach this Lookalyke at (http://127.0.0.1:4100, or the https address of a public copy). */
export function connectScope(baseUrl: string, app: AppDef, sandbox: Sandbox): ConnectScope {
  const base = baseUrl.replace(/\/+$/, "");
  return { baseUrl: base, appUrl: `${base}${app.path}`, sandbox };
}

export function resolveConnect(app: AppDef, scope: ConnectScope, partsOn?: string[]): ResolvedConnect {
  const fields = app.connect.fields
    .filter((f) => !f.part || !partsOn || partsOn.includes(f.part))
    .map<ResolvedField>((f) => ({
    id: f.id,
    part: f.part,
    label: f.label,
    hint: f.hint,
    env: f.env,
    secret: !!f.secret,
    changeInSetup: !!f.changeInSetup,
    value: f.value(scope),
  }));
  const address = app.connect.fields.find((f) => f.id === "address");
  return {
    appId: app.id,
    appName: app.name,
    appPath: app.path,
    fields,
    tryIt: app.connect.tryIt(scope),
    tryNote: app.connect.tryNote ?? "Run this from where your app runs. A good answer back means the address and key work.",
    usesSharedUrl: !address?.env,
  };
}

/** The lookalyke env text for one app, or for several (`lookalyke env --all`). `mask` hides secrets for display only. */
export function buildEnv(connects: ResolvedConnect[], baseUrl: string, mask: (v: string) => string = (v) => v): string {
  const line = (f: ResolvedField) => `${f.env}=${f.secret ? mask(f.value) : f.value}`;
  const envFields = (c: ResolvedConnect) => c.fields.filter((f) => f.env);

  if (connects.length === 1) {
    const c = connects[0]!;
    const out: string[] = [];
    if (c.usesSharedUrl) out.push(`# One address for every app. Your code adds ${c.appPath}.`, `LOOKALYKE_URL=${baseUrl}`);
    out.push(...envFields(c).map(line));
    return out.join("\n");
  }

  const out: string[] = [];
  if (connects.some((c) => c.usesSharedUrl)) out.push("# One address for every app. Your code adds each app's path.", `LOOKALYKE_URL=${baseUrl}`);
  for (const c of connects) {
    const lines = envFields(c).map(line);
    if (!lines.length) continue;
    if (out.length) out.push("");
    out.push(`# ${c.appName}${c.usesSharedUrl ? ` (your code adds ${c.appPath})` : ""}`, ...lines);
  }
  return out.join("\n");
}
