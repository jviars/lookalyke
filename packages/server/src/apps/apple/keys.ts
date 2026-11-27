/**
 * What a sandbox shows in Connect for Sign in with Apple, and how each is made.
 *
 * Real Sign in with Apple has the developer sign their own `client_secret`: an ES256 JWT, signed with a private key
 * downloaded once from the developer account as a `.p8` file, whose header names the key (`kid` = the 10-character Key
 * ID) and whose claims say whose it is (`iss` = the 10-character Team ID), what for (`sub` = the client id) and for whom
 * (`aud` = https://appleid.apple.com). developer.apple.com/documentation/accountorganizationaldatasharing/creating-a-client-secret
 *
 * So each sandbox has:
 *   Services ID (client_id)  com.lookalyke.web-<10 hex>            from the PUBLIC key
 *   Team ID                  10 characters A-Z 0-9                 from the PUBLIC key
 *   Key ID                   10 characters A-Z 0-9                 from the PUBLIC key
 *   Private key (.p8)        a P-256 key, PKCS#8 PEM               from the SECRET key (deriveHex, then mod n)
 *
 * The .p8 key is made from the secret key so that it is stable (a restart, a reset or a seed load changes nothing),
 * needs no storage, and cannot be made by anyone who has only the public key. The fake checks a client_secret with the
 * public half of the same key. This is sound as long as the secret key is secret: whoever has it can already do
 * anything the sandbox can. (What it does not give: a way to have several keys or revoke one; rotating the sandbox's
 * secret key makes a new .p8.)
 */
import crypto from "node:crypto";
import { deriveHex } from "../../ids.js";
import { rsaKeyFor, type SigningKey } from "../microsoft/oidc-kit.js";

const B36 = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ";
const code10 = (seed: string) => Array.from(crypto.createHash("sha256").update(seed).digest().subarray(0, 10), (b) => B36[b % 36]).join("");

export const appleServicesId = (publicKey: string) => `com.lookalyke.web-${deriveHex(publicKey, 10)}`;
export const appleTeamId = (publicKey: string) => code10(`apple-team:${publicKey}`);
export const appleKeyId = (publicKey: string) => code10(`apple-key:${publicKey}`);

/** The order of P-256's base point. */
const P256_N = 0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551n;
/**
 * PKCS#8 for a P-256 key with only its private scalar: the optional public key is left out of the inner ECPrivateKey
 * (RFC 5915 allows it), so the file is this fixed prefix and 32 bytes. That lets the dashboard, which has only SHA-256,
 * show the very same .p8 (packages/dashboard/src/data/connect.ts `appleP8`). Node and jose read it as usual.
 */
const P8_PREFIX = "3041020100301306072a8648ce3d020106082a8648ce3d030107042730250201010420";

/** The sandbox's .p8: d = deriveHex(`apple-p8:<secret key>`, 96) mod (n - 1) + 1. */
export function appleP8(secretKey: string): string {
  const d = (BigInt(`0x${deriveHex(`apple-p8:${secretKey}`, 96)}`) % (P256_N - 1n)) + 1n;
  const der = Buffer.from(P8_PREFIX + d.toString(16).padStart(64, "0"), "hex");
  return `-----BEGIN PRIVATE KEY-----\n${der.toString("base64").match(/.{1,64}/g)!.join("\n")}\n-----END PRIVATE KEY-----\n`;
}
const p8Keys = new Map<string, { privateKey: crypto.KeyObject; publicKey: crypto.KeyObject }>();
function p8Key(secretKey: string) {
  let k = p8Keys.get(secretKey);
  if (!k) {
    const privateKey = crypto.createPrivateKey(appleP8(secretKey));
    k = { privateKey, publicKey: crypto.createPublicKey(privateKey) };
    p8Keys.set(secretKey, k);
  }
  return k;
}
export const appleClientPublicKey = (secretKey: string) => p8Key(secretKey).publicKey;

const B62 = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
/** The key the fake signs id tokens and server-to-server notifications with; its kid is 10 characters, like Apple's. */
export const appleSigningKey = (secretKey: string): SigningKey =>
  rsaKeyFor(secretKey, "apple", (jwk) => Array.from(crypto.createHash("sha256").update(jwk.n).digest().subarray(0, 10), (b) => B62[b % 62]).join(""));

/**
 * A client_secret signed with the sandbox's .p8 key, made the way Apple's docs say (for Connect's "try it" command and
 * for tools): ES256, kid = Key ID, iss = Team ID, aud = https://appleid.apple.com, sub = the Services ID.
 */
export function appleClientSecretFor(secretKey: string, publicKey: string, o: { nowSec?: number; lifetimeSec?: number } = {}): string {
  const now = o.nowSec ?? Math.floor(Date.now() / 1000);
  const enc = (v: unknown) => Buffer.from(JSON.stringify(v)).toString("base64url");
  const input = `${enc({ alg: "ES256", kid: appleKeyId(publicKey) })}.${enc({ iss: appleTeamId(publicKey), iat: now, exp: now + Math.min(o.lifetimeSec ?? 86400 * 180, 15777000), aud: "https://appleid.apple.com", sub: appleServicesId(publicKey) })}`;
  const sig = crypto.sign("sha256", Buffer.from(input), { key: p8Key(secretKey).privateKey, dsaEncoding: "ieee-p1363" });
  return `${input}.${sig.toString("base64url")}`;
}
