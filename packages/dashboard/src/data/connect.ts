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
import * as ed from "@noble/ed25519";
import { sha512 } from "@noble/hashes/sha2.js";
import type { AppDef, Sandbox } from "./types";
import { deriveHex, sha256Hex } from "../lib/ids";

// Connect is drawn synchronously, so Ed25519 gets a synchronous SHA-512 (@noble/ed25519 v3 asks for one).
ed.hashes.sha512 = sha512;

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

/** kit.ts `uuidFrom`: SHA-256 of the seed laid out as a version-4 UUID. */
function uuidFrom(seed: string): string {
  const h = sha256Hex(seed);
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-${"89ab"[parseInt(h[16]!, 16) % 4]}${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

/** Microsoft Entra ids for the sandbox (packages/server/src/apps/microsoft/ids.ts). */
export const microsoftClientId = (s: ConnectScope) => uuidFrom(`microsoft-client:${s.sandbox.publicKey}`);
export const microsoftTenantId = (s: ConnectScope) => uuidFrom(`microsoft-tenant:${s.sandbox.publicKey}`);

/** Sign in with Apple ids (packages/server/src/apps/apple/keys.ts): Services ID, and 10-character Team and Key IDs. */
export const appleServicesId = (s: ConnectScope) => `com.lookalyke.web-${deriveHex(s.sandbox.publicKey, 10)}`;
const B36 = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ";
const code10 = (seed: string) => {
  const h = sha256Hex(seed);
  let out = "";
  for (let i = 0; i < 10; i++) out += B36[parseInt(h.slice(i * 2, i * 2 + 2), 16) % 36];
  return out;
};
export const appleTeamId = (s: ConnectScope) => code10(`apple-team:${s.sandbox.publicKey}`);
export const appleKeyId = (s: ConnectScope) => code10(`apple-key:${s.sandbox.publicKey}`);

/** The sandbox's .p8 (apple/keys.ts `appleP8`): PKCS#8 for P-256 with only the private scalar, so a fixed prefix and 32 bytes. */
export function appleP8(s: ConnectScope): string {
  const n = BigInt("0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551");
  const d = (BigInt(`0x${deriveHex(`apple-p8:${s.sandbox.secretKey}`, 96)}`) % (n - BigInt(1))) + BigInt(1);
  const hex = "3041020100301306072a8648ce3d020106082a8648ce3d030107042730250201010420" + d.toString(16).padStart(64, "0");
  let bin = "";
  for (let i = 0; i < hex.length; i += 2) bin += String.fromCharCode(parseInt(hex.slice(i, i + 2), 16));
  return `-----BEGIN PRIVATE KEY-----\n${btoa(bin).match(/.{1,64}/g)!.join("\n")}\n-----END PRIVATE KEY-----\n`;
}

/** Okta's client id for the seeded app: `0oa` and 17 hex (packages/server/src/apps/okta). */
export const oktaClientId = (s: ConnectScope) => `0oa${deriveHex(`okta-client:${s.sandbox.publicKey}`, 17)}`;

/** MongoDB Atlas service account client id and organization id (packages/server/src/apps/mongodb-atlas). */
export const atlasClientId = (s: ConnectScope) => `mdb_sa_id_${deriveHex(`atlas-sa:${s.sandbox.publicKey}`, 24)}`;
export const atlasOrgId = (s: ConnectScope) => deriveHex(`atlas-org:${s.sandbox.publicKey}`, 24);

/** Slack's app client id, `<13 digits>.<13 digits>` (packages/server/src/apps/slack/ids.ts `slackClientId`). */
export function slackClientId(s: ConnectScope): string {
  const h = deriveHex(`slack-client:${s.sandbox.publicKey}`, 20);
  const d = (x: string) => String(1_000_000_000_000 + (parseInt(x, 16) % 9_000_000_000_000));
  return `${d(h.slice(0, 10))}.${d(h.slice(10, 20))}`;
}

/** The sandbox's incoming webhook URL; its last part is made one-way from the SECRET key, as Slack treats the URL as a secret. */
export const slackWebhookUrl = (s: ConnectScope) => `${s.appUrl}/services/T07MAPLE01/B07MRBOT001/${deriveHex(`slack-webhook:${s.sandbox.secretKey}`, 24)}`;

/**
 * Discord (packages/server/src/apps/discord/ids.ts). The application id is a snowflake from 2024-03-11T16:20:00Z whose
 * low 22 bits come from the public key; the public key is the Ed25519 key whose 32-byte seed is SHA-256 of
 * `discord-ed25519:` + the sandbox's Discord signing secret; the server's webhook URL ends in a token made one-way
 * from the secret key.
 */
const DISCORD_EPOCH = BigInt(1420070400000);
export const discordApplicationId = (s: ConnectScope) => (((BigInt(Date.parse("2024-03-11T16:20:00Z")) - DISCORD_EPOCH) << BigInt(22)) | BigInt(parseInt(deriveHex(`discord-app:${s.sandbox.publicKey}`, 6), 16) & 0x3fffff)).toString();
export const DISCORD_GUILD_ID = ((BigInt(Date.parse("2024-03-04T15:00:00Z")) - DISCORD_EPOCH) << BigInt(22) | BigInt(0x10001)).toString();
const DISCORD_WEBHOOK_ID = ((BigInt(Date.parse("2024-06-03T12:00:00Z")) - DISCORD_EPOCH) << BigInt(22) | BigInt(0x50001)).toString();
const hexBytes = (hex: string) => Uint8Array.from(hex.match(/../g)!.map((b) => parseInt(b, 16)));
export function discordPublicKey(s: ConnectScope): string {
  const whsec = s.sandbox.webhookSecrets.discord ?? "";
  if (!whsec) return "";
  const pub = ed.getPublicKey(hexBytes(sha256Hex(`discord-ed25519:${whsec}`)));
  return Array.from(pub, (b) => b.toString(16).padStart(2, "0")).join("");
}
export function discordWebhookUrl(s: ConnectScope): string {
  const r = deriveHex(`discord-webhook-seed:${s.sandbox.secretKey}`, 40);
  return `${s.appUrl}/api/webhooks/${DISCORD_WEBHOOK_ID}/${r}${deriveHex(`discord-token:${s.sandbox.secretKey}:${DISCORD_WEBHOOK_ID}:${r}`, 28)}`;
}

/** The sandbox's 12-digit AWS account id (packages/server/src/apps/aws/util.ts `accountId`). */
export const awsAccountId = (s: ConnectScope) => (BigInt(`0x${deriveHex(`aws-account:${s.sandbox.publicKey}`, 16)}`) % BigInt(10) ** BigInt(12)).toString().padStart(12, "0");

const pick = (seed: string, alphabet: string, n: number) => {
  const hex = deriveHex(seed, n * 4);
  let out = "";
  for (let i = 0; i < n; i++) out += alphabet[parseInt(hex.slice(i * 4, i * 4 + 4), 16) % alphabet.length];
  return out;
};

/** Cognito ids, the same as the fake AWS makes them (aws/util.ts `userPoolId`, `appClientId`, `identityPoolId`). */
export const cognitoPoolId = (s: ConnectScope) => `us-east-1_${pick(`aws-user-pool:${s.sandbox.publicKey}`, "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789", 9)}`;
export const cognitoClientId = (s: ConnectScope) => pick(`aws-app-client:${s.sandbox.publicKey}`, "abcdefghijklmnopqrstuvwxyz0123456789", 26);
export function cognitoIdentityPoolId(s: ConnectScope): string {
  const h = deriveHex(`aws-identity-pool:${s.sandbox.publicKey}`, 32);
  return `us-east-1:${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-${"89ab"[parseInt(h[16]!, 16) % 4]}${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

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

/** A value as one .env line: one with line breaks (Apple's .p8 key) goes in double quotes with `\n`, which dotenv and Node's --env-file turn back into line breaks. */
export const envValue = (v: string) => (v.includes("\n") ? `"${v.replace(/\n/g, "\\n")}"` : v);

/** The lookalyke env text for one app, or for several (`lookalyke env --all`). `mask` hides secrets for display only. */
export function buildEnv(connects: ResolvedConnect[], baseUrl: string, mask: (v: string) => string = (v) => v): string {
  const line = (f: ResolvedField) => `${f.env}=${envValue(f.secret ? mask(f.value) : f.value)}`;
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
