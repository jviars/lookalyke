/**
 * Who is calling. Discord takes three kinds of `Authorization` (reference "Authentication"): `Bot <token>` (here the
 * sandbox's secret key), `Bearer <token>` (an OAuth2 access token this sandbox issued), and `Basic` client credentials,
 * which only the OAuth2 token endpoints take. The pipeline has already found the sandbox from the header; this decides
 * whether the header is one Discord would take for the route, and as whom.
 */
import crypto from "node:crypto";
import type { Lk } from "../../define-app.js";
import { same } from "../kit.js";
import { BOT } from "./ids.js";
import type { DLk, DToken } from "./state.js";

export type Who = { kind: "bot"; ref: typeof BOT } | { kind: "user"; ref: string; scopes: string[]; clientCredentials: boolean; token: DToken };

const whoOf = new WeakMap<object, Who>();
export const who = (lk: Lk<any>): Who | undefined => whoOf.get(lk);
export const setWho = (lk: Lk<any>, w: Who) => whoOf.set(lk, w);

export const hashToken = (t: string) => crypto.createHash("sha256").update(`discord-token:${t}`).digest("hex");

/** Read the Authorization header. Null: Discord would answer 401. */
export function identify(lk: DLk, header: string | undefined): Who | null {
  const h = header ?? "";
  const bot = /^Bot\s+(\S+)\s*$/i.exec(h);
  if (bot) return same(bot[1]!, lk.sandbox.secretKey) ? { kind: "bot", ref: BOT } : null;
  const bearer = /^Bearer\s+(\S+)\s*$/i.exec(h);
  if (bearer) {
    const hash = hashToken(bearer[1]!);
    const t = lk.state.oauth.tokens.find((x) => x.hash === hash);
    if (!t || t.expires <= lk.now()) return null;
    return { kind: "user", ref: t.user_id, scopes: t.scopes, clientCredentials: t.client_credentials, token: t };
  }
  return null;
}
