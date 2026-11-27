/**
 * The fixed and derived names a sandbox's fake Slack workspace goes by.
 *
 *   team, app, bot      fixed ids in Slack's shapes (T..., A..., B..., U...): every sandbox's workspace is "Maple Ridge
 *                       Roofing" with the same ids, so seeds, tests and Connect agree.
 *   client id           Slack's `<digits>.<digits>` shape, made from the sandbox's PUBLIC key: it travels in the browser.
 *   client secret       the sandbox's secret key (Connect shows it; it is checked here, never stored in the snapshot).
 *   bot token           the sandbox's secret key.
 *   incoming webhook    `/services/<team>/<bot>/<24 hex>`: the last part is made one-way (SHA-256) from the SECRET key,
 *                       because Slack treats a webhook URL as a secret ("contains a secret and should not be shared"); made
 *                       from the public key, anybody holding that key could post. It never reveals the secret key.
 *
 * Connect (src/connect.ts) needs only `deriveHex` to make the same values: see `slackClientId` and `slackWebhookUrl`.
 */
import { deriveHex } from "../../ids.js";

export const TEAM_ID = "T07MAPLE01";
export const TEAM_NAME = "Maple Ridge Roofing";
export const TEAM_DOMAIN = "maple-ridge-roofing";
export const APP_ID = "A07LKMAPLE1";
export const APP_NAME = "Maple Ridge Dispatch";
export const BOT_ID = "B07MRBOT001";
export const BOT_USER_ID = "U07MRBOT001";
export const BOT_NAME = "dispatch";

/**
 * What the plugin's records hold where the sandbox's own credentials would go. None of these is a key: the pipeline
 * never accepts them from outside (they are not a sandbox key, and carry no `lkt_` sandbox id), so they only work after
 * this app has checked the real one and swapped it in.
 */
export const BOT_STANDIN = "lookalyke-sandbox-bot-token";
export const CLIENT_SECRET_STANDIN = "lookalyke-checked-before-the-plugin";
export const WEBHOOK_STANDIN = "lookalyke-sandbox-incoming-webhook";
/** Where the plugin "sends" interactivity payloads; caught before it leaves (hooks.ts) and sent with lk.emit instead. */
export const INTERACTIVITY_URL = "http://lookalyke.invalid/slack/interactivity";

/** Two 13-digit numbers from 40 bits each: `1000000000000 + (n mod 9000000000000)`. */
const digits13 = (hex10: string) => String(1_000_000_000_000 + (parseInt(hex10, 16) % 9_000_000_000_000));

/** The app's client id, as Connect shows it: `<13 digits>.<13 digits>` from deriveHex(`slack-client:<public key>`, 20). */
export function slackClientId(publicKey: string): string {
  const h = deriveHex(`slack-client:${publicKey}`, 20);
  return `${digits13(h.slice(0, 10))}.${digits13(h.slice(10, 20))}`;
}

/** The last part of the sandbox's incoming webhook URL: deriveHex(`slack-webhook:<secret key>`, 24). */
export const slackWebhookToken = (secretKey: string) => deriveHex(`slack-webhook:${secretKey}`, 24);

/** The incoming webhook URL Connect shows: `<address>/slack/services/T07MAPLE01/B07MRBOT001/<token>`. */
export const slackWebhookUrl = (appUrl: string, secretKey: string) => `${appUrl}/services/${TEAM_ID}/${BOT_ID}/${slackWebhookToken(secretKey)}`;
