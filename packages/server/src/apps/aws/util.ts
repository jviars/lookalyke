/** Small things the AWS app's files share. */
import crypto from "node:crypto";
import zlib from "node:zlib";
import { deriveHex } from "../../ids.js";

export const escapeXml = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&apos;");

/** The account id emulate's plugin writes into every ARN and queue URL. Lookalyke shows each sandbox its own instead. */
export const PLUGIN_ACCOUNT = "123456789012";
export const REGION = "us-east-1";

/** A 12-digit account id, the same every time for a sandbox, made from its PUBLIC key. */
export function accountId(publicKey: string): string {
  const n = BigInt(`0x${deriveHex(`aws-account:${publicKey}`, 16)}`) % 10n ** 12n;
  return n.toString().padStart(12, "0");
}

const pick = (seed: string, alphabet: string, n: number) => {
  const hex = deriveHex(seed, n * 4);
  let out = "";
  for (let i = 0; i < n; i++) out += alphabet[parseInt(hex.slice(i * 4, i * 4 + 4), 16) % alphabet.length];
  return out;
};

/** The sandbox's user pool: `us-east-1_` and 9 letters and digits, like Cognito's own (pattern `[\w-]+_[0-9a-zA-Z]+`). */
export const userPoolId = (publicKey: string) => `${REGION}_${pick(`aws-user-pool:${publicKey}`, "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789", 9)}`;
/** Its app client: 26 lowercase letters and digits, the shape Cognito gives app client ids. */
export const appClientId = (publicKey: string) => pick(`aws-app-client:${publicKey}`, "abcdefghijklmnopqrstuvwxyz0123456789", 26);
/** Its identity pool: `us-east-1:` and a GUID (pattern `[\w-]+:[0-9a-f-]+`). */
export function identityPoolId(publicKey: string): string {
  const h = deriveHex(`aws-identity-pool:${publicKey}`, 32);
  return `${REGION}:${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-${"89ab"[parseInt(h[16]!, 16) % 4]}${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

/** Decode a JWT's claims without checking it (only to find whose it is; the plugin checks it). */
export function jwtClaims(token: unknown): Record<string, any> | null {
  if (typeof token !== "string") return null;
  const p = token.split(".");
  if (p.length !== 3) return null;
  try {
    const c = JSON.parse(Buffer.from(p[1]!, "base64url").toString("utf8"));
    return c && typeof c === "object" ? c : null;
  } catch {
    return null;
  }
}

/* ---------- checksums S3 accepts ---------- */

let crc32cTable: Uint32Array | null = null;
function crc32c(buf: Buffer): number {
  if (!crc32cTable) {
    crc32cTable = new Uint32Array(256);
    for (let i = 0; i < 256; i++) {
      let c = i;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0x82f63b78 ^ (c >>> 1) : c >>> 1;
      crc32cTable[i] = c >>> 0;
    }
  }
  let crc = 0xffffffff;
  for (const b of buf) crc = crc32cTable[(crc ^ b) & 0xff]! ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

const u32 = (n: number) => {
  const b = Buffer.alloc(4);
  b.writeUInt32BE(n >>> 0);
  return b.toString("base64");
};

export const CHECKSUMS = ["crc32", "crc32c", "crc64nvme", "sha1", "sha256"] as const;
export type ChecksumAlg = (typeof CHECKSUMS)[number];

/** The base64 checksum S3 would compute, or null for one we do not compute (CRC64NVME: stored as sent). */
export function checksum(alg: ChecksumAlg, body: Buffer): string | null {
  if (alg === "crc32") return u32(zlib.crc32(body));
  if (alg === "crc32c") return u32(crc32c(body));
  if (alg === "sha1" || alg === "sha256") return crypto.createHash(alg).update(body).digest("base64");
  return null;
}

/** A tiny PNG (solid colour), for the seeded job photos. */
export function png(w: number, h: number, rgb: [number, number, number]): Buffer {
  const chunk = (type: string, data: Buffer) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const td = Buffer.concat([Buffer.from(type, "latin1"), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(zlib.crc32(td) >>> 0);
    return Buffer.concat([len, td, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const rows: Buffer[] = [];
  for (let y = 0; y < h; y++) {
    const row = Buffer.alloc(1 + w * 3);
    for (let x = 0; x < w; x++) row.set(rgb, 1 + x * 3);
    rows.push(row);
  }
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", ihdr), chunk("IDAT", zlib.deflateSync(Buffer.concat(rows))), chunk("IEND", Buffer.alloc(0))]);
}

export const fmtBytes = (n: number) => (n < 1024 ? `${n} bytes` : n < 1024 * 1024 ? `${(n / 1024).toFixed(1)} KB` : `${(n / 1024 / 1024).toFixed(1)} MB`);
