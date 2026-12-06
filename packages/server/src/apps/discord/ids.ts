/**
 * The names a sandbox's fake Discord goes by, and the keys made from the sandbox's own.
 *
 *   snowflakes        Discord's 64-bit ids (docs: reference#snowflakes): milliseconds since the Discord epoch
 *                     (1420070400000) in the top 42 bits, then worker, process and an increment. Always strings in JSON.
 *   seeded ids        fixed: every sandbox's server is "Maple Ridge Roofing" with the same ids, so seeds, tests and
 *                     Connect agree (Slack does the same with its T.../C... ids).
 *   application id    the client id, and the bot user's id (Discord gives an app's bot user the application's id): a
 *                     snowflake made from the sandbox's PUBLIC key, since it travels in the browser.
 *   bot token         the sandbox's secret key (`Authorization: Bot <key>`). Client secret: the secret key too.
 *   Ed25519 key       the key interactions are signed with. Its 32-byte seed is SHA-256 of `discord-ed25519:` + the
 *                     sandbox's Discord webhook signing secret (whsec_...), so regenerating that secret changes the public
 *                     key, as "Reset" does in the developer portal. Connect shows the public key as 64 hex characters.
 *   webhook tokens    68 characters: 40 of them, then 28 hex of SHA-256 over the secret key, the webhook id and those
 *                     40. A token proves which sandbox it belongs to without a lookup, and never reveals the key. The
 *                     seeded incoming webhook's 40 are themselves made one-way from the secret key, so its URL is fixed
 *                     per sandbox (Discord treats a webhook URL as a secret).
 *   interaction tokens `base64url("interaction:<id>:" + 24 + 28 hex)`, checked the same way.
 *
 * The dashboard computes the application id, the public key and the seeded webhook URL itself
 * (packages/dashboard/src/data/connect.ts); test/connect.test.ts checks both sides agree.
 */
import crypto from "node:crypto";
import { deriveHex, randomBase62 } from "../../ids.js";
import { same } from "../kit.js";

export const DISCORD_EPOCH = 1420070400000n;

/** A snowflake for a moment, with the low 22 bits given. */
export const snowflakeAt = (ms: number, low = 0): string => (((BigInt(ms) - DISCORD_EPOCH) << 22n) | BigInt(low & 0x3fffff)).toString();
/** When a snowflake was made, in milliseconds. */
export const snowflakeTime = (id: string): number => {
  try {
    return Number((BigInt(id) >> 22n) + DISCORD_EPOCH);
  } catch {
    return 0;
  }
};
export const SNOWFLAKE = /^(0|[1-9][0-9]{0,19})$/;
export const isSnowflake = (v: unknown): v is string => typeof v === "string" && SNOWFLAKE.test(v) && BigInt(v) < 1n << 64n;
/** Compare two snowflakes in time order. */
export const cmpSnow = (a: string, b: string) => {
  const x = BigInt(a);
  const y = BigInt(b);
  return x < y ? -1 : x > y ? 1 : 0;
};

/* ---------- the seeded server, the same in every sandbox ---------- */

const T = (iso: string) => Date.parse(iso);
export const GUILD_ID = snowflakeAt(T("2024-03-04T15:00:00Z"), 0x10001);
export const OTHER_GUILD_ID = snowflakeAt(T("2024-09-18T13:30:00Z"), 0x10002);

export const ROLE_OFFICE = snowflakeAt(T("2024-03-04T15:05:00Z"), 0x20001);
export const ROLE_CREW_LEAD = snowflakeAt(T("2024-03-04T15:06:00Z"), 0x20002);
export const ROLE_BOT = snowflakeAt(T("2024-03-11T16:21:00Z"), 0x20003);

export const USER_DANA = snowflakeAt(T("2016-05-02T18:12:00Z"), 0x30001);
export const USER_PRIYA = snowflakeAt(T("2017-08-21T09:40:00Z"), 0x30002);
export const USER_MARCUS = snowflakeAt(T("2018-02-11T20:03:00Z"), 0x30003);
export const USER_TOMAS = snowflakeAt(T("2020-11-30T14:55:00Z"), 0x30004);

export const CH_CATEGORY = snowflakeAt(T("2024-03-04T15:01:00Z"), 0x40001);
export const CH_GENERAL = GUILD_ID; // a server's first text channel shares its id, as on Discord
export const CH_JOBS = snowflakeAt(T("2024-03-04T15:02:00Z"), 0x40002);
export const CH_CREW_NORTH = snowflakeAt(T("2024-03-04T15:03:00Z"), 0x40003);
export const CH_OFFICE = snowflakeAt(T("2024-03-04T15:04:00Z"), 0x40004);
export const CH_YARD = snowflakeAt(T("2024-03-04T15:04:30Z"), 0x40005);
export const CH_OTHER_GENERAL = OTHER_GUILD_ID;

export const WEBHOOK_ID = snowflakeAt(T("2024-06-03T12:00:00Z"), 0x50001);
export const COMMAND_JOB = snowflakeAt(T("2024-03-12T10:00:00Z"), 0x60001);

/** Where the bot user's id appears in saved records: swapped for the application id when an answer is made. */
export const BOT = "@app";

/* ---------- made from the sandbox's keys ---------- */

const APP_CREATED = T("2024-03-11T16:20:00Z");

/** The application (client) id: a snowflake from 2024-03-11 whose low 22 bits come from the PUBLIC key. */
export const discordApplicationId = (publicKey: string) => snowflakeAt(APP_CREATED, parseInt(deriveHex(`discord-app:${publicKey}`, 6), 16));

/** The Ed25519 seed (32 bytes) for a sandbox's Discord signing secret. */
export const ed25519Seed = (whsec: string) => crypto.createHash("sha256").update(`discord-ed25519:${whsec}`).digest();

const PKCS8_PREFIX = Buffer.from("302e020100300506032b657004220420", "hex");
const keyCache = new Map<string, { priv: crypto.KeyObject; pub: string }>();

function keysFor(whsec: string) {
  let k = keyCache.get(whsec);
  if (!k) {
    const priv = crypto.createPrivateKey({ key: Buffer.concat([PKCS8_PREFIX, ed25519Seed(whsec)]), format: "der", type: "pkcs8" });
    const spki = crypto.createPublicKey(priv).export({ format: "der", type: "spki" });
    k = { priv, pub: Buffer.from(spki.subarray(spki.length - 32)).toString("hex") };
    if (keyCache.size > 200) keyCache.clear();
    keyCache.set(whsec, k);
  }
  return k;
}

/** The application's public key, as the developer portal shows it: 64 hex characters. */
export const discordPublicKey = (whsec: string) => (whsec ? keysFor(whsec).pub : "");

/** Discord's interaction signature: hex Ed25519 over `timestamp + body`. */
export const signEd25519 = (whsec: string, message: string) => crypto.sign(null, Buffer.from(message, "utf8"), keysFor(whsec).priv).toString("hex");

/* ---------- tokens that carry their sandbox ---------- */

const mac = (secretKey: string, id: string, r: string) => deriveHex(`discord-token:${secretKey}:${id}:${r}`, 28);

/** A new webhook token for webhook `id`. */
export const newWebhookToken = (secretKey: string, id: string) => {
  const r = randomBase62(40);
  return r + mac(secretKey, id, r);
};
/** The seeded incoming webhook's token: fixed per sandbox, made one-way from the secret key. */
export const seededWebhookToken = (secretKey: string) => {
  const r = deriveHex(`discord-webhook-seed:${secretKey}`, 40);
  return r + mac(secretKey, WEBHOOK_ID, r);
};
export const webhookTokenOk = (secretKey: string, id: string, token: string) => token.length === 68 && same(token.slice(40), mac(secretKey, id, token.slice(0, 40)));

/** The seeded incoming webhook's URL, as Connect shows it: `<address>/discord/api/webhooks/<id>/<token>`. */
export const discordWebhookUrl = (appUrl: string, secretKey: string) => `${appUrl}/api/webhooks/${WEBHOOK_ID}/${seededWebhookToken(secretKey)}`;

/** An interaction token: what Discord's look like (`aW50ZXJhY3Rpb246...`, base64 of "interaction:..."), with its proof. */
export const newInteractionToken = (secretKey: string, id: string) => {
  const r = randomBase62(24);
  return Buffer.from(`interaction:${id}:${r}${mac(secretKey, id, r)}`).toString("base64url");
};
/** The interaction id an interaction token names, if the token is one of this secret key's. */
export function interactionOfToken(secretKey: string, token: string): string | null {
  let text: string;
  try {
    text = Buffer.from(token, "base64url").toString("utf8");
  } catch {
    return null;
  }
  const m = /^interaction:(\d{1,20}):([0-9A-Za-z]{24})([0-9a-f]{28})$/.exec(text);
  if (!m) return null;
  return same(m[3]!, mac(secretKey, m[1]!, m[2]!)) ? m[1]! : null;
}

/** The address of an attachment's bytes, signed like Discord's CDN links (`ex`, `is`, `hm`), so it needs no key. */
export const attachmentSig = (secretKey: string, attachmentId: string) => deriveHex(`discord-cdn:${secretKey}:${attachmentId}`, 32);
