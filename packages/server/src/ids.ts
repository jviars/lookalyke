import crypto from "node:crypto";

const B62 = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
const HEX = "0123456789abcdef";

const fromAlphabet = (alphabet: string, n: number) => {
  const bytes = crypto.randomBytes(n);
  let out = "";
  for (let i = 0; i < n; i++) out += alphabet[bytes[i]! % alphabet.length];
  return out;
};

export const randomHex = (n: number) => fromAlphabet(HEX, n);
export const randomBase62 = (n: number) => fromAlphabet(B62, n);

/** A short, readable id: `evt_8Kd2f1Qa`. */
export const makeId = (prefix: string, len = 12) => `${prefix}_${randomBase62(len)}`;

/** Keys, in the shapes the handoff gives: lk_secret_ + 16 hex, lk_public_ + 12 base62, whsec_ + 14 hex. */
export const newSecretKey = () => `lk_secret_${randomHex(16)}`;
export const newPublicKey = () => `lk_public_${randomBase62(12)}`;
export const newSigningSecret = () => `whsec_${randomHex(32)}`;
/** A control-API key for scripts and AI agents: lk_api_ + 32 base62. Shown once; only its hash is kept. */
export const newApiKey = () => `lk_api_${randomBase62(32)}`;
export const API_KEY_SHAPE = /^lk_api_[0-9A-Za-z]{32}$/;

export const SECRET_KEY_SHAPE = /^lk_secret_[0-9a-f]{8,64}$/;
export const PUBLIC_KEY_SHAPE = /^lk_public_[0-9A-Za-z]{8,64}$/;

/** Deterministic hex from a seed (the Twilio account SID is derived from the public key, never from the secret). */
export function deriveHex(seed: string, n: number): string {
  let out = "";
  let i = 0;
  while (out.length < n) out += crypto.createHash("sha256").update(`${seed}:${i++}`).digest("hex");
  return out.slice(0, n);
}

export const slugify = (s: string) => s.trim().toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
