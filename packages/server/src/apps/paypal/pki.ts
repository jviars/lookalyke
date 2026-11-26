/**
 * How PayPal signs a webhook, for real. PayPal sends `PAYPAL-TRANSMISSION-SIG`, an RSA-SHA256 signature (base64) over
 *
 *     <transmission id>|<transmission time>|<webhook id>|<crc32 of the raw body>
 *
 * made with the key in the certificate at `PAYPAL-CERT-URL`. An app can check it offline (download the certificate,
 * verify the signature) or ask `POST /v1/notifications/verify-webhook-signature`.
 *
 * Lookalyke signs with its own key, made once when it is first needed and kept for as long as the server runs, and
 * serves a self-signed X.509 certificate for it at `/v1/notifications/certs/<sandbox>`. It is not chained to PayPal's
 * authority, so a library that insists on that chain has to be told to trust this one.
 */
import { createSign, createVerify, generateKeyPairSync, randomBytes, X509Certificate, type KeyObject } from "node:crypto";
import { crc32 } from "node:zlib";

let keys: { privateKey: KeyObject; publicKey: KeyObject; pem: string } | null = null;

const der = (tag: number, ...parts: Buffer[]) => {
  const body = Buffer.concat(parts);
  const n = body.length;
  const len = n < 128 ? Buffer.from([n]) : n < 256 ? Buffer.from([0x81, n]) : Buffer.from([0x82, n >> 8, n & 255]);
  return Buffer.concat([Buffer.from([tag]), len, body]);
};
const seq = (...p: Buffer[]) => der(0x30, ...p);
const oid = (s: string) => {
  const [a, b, ...rest] = s.split(".").map(Number);
  const bytes = [a! * 40 + b!];
  for (const n of rest) {
    const chunk = [n! & 0x7f];
    for (let v = n! >> 7; v > 0; v >>= 7) chunk.unshift((v & 0x7f) | 0x80);
    bytes.push(...chunk);
  }
  return der(0x06, Buffer.from(bytes));
};
const name = (cn: string) => seq(der(0x31, seq(oid("2.5.4.3"), der(0x0c, Buffer.from(cn)))));
const utc = (d: Date) => der(0x17, Buffer.from(`${d.toISOString().slice(2, 19).replace(/[-:T]/g, "")}Z`));
const SHA256_RSA = () => seq(oid("1.2.840.113549.1.1.11"), der(0x05));

function build() {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const serial = randomBytes(12);
  serial[0] = serial[0]! & 0x7f || 1;
  const cn = "Lookalyke PayPal sandbox webhooks";
  const from = new Date(Date.now() - 86_400_000);
  const to = new Date(from.getTime() + 10 * 365 * 86_400_000);
  const tbs = seq(der(0xa0, der(0x02, Buffer.from([2]))), der(0x02, serial), SHA256_RSA(), name(cn), seq(utc(from), utc(to)), name(cn), publicKey.export({ type: "spki", format: "der" }) as Buffer);
  const signature = createSign("RSA-SHA256").update(tbs).sign(privateKey);
  const cert = seq(tbs, SHA256_RSA(), der(0x03, Buffer.concat([Buffer.from([0]), signature])));
  const b64 = cert.toString("base64").match(/.{1,64}/g)!.join("\n");
  return { privateKey, publicKey, pem: `-----BEGIN CERTIFICATE-----\n${b64}\n-----END CERTIFICATE-----\n` };
}

const ensure = () => (keys ??= build());

/** The certificate (PEM) that `PAYPAL-CERT-URL` points at. */
export const certificatePem = () => ensure().pem;
export const certificate = () => new X509Certificate(ensure().pem);

/** crc32 of the raw body, as an unsigned decimal (what PayPal puts in the signed text). */
export const crc = (body: string) => String(crc32(body) >>> 0);

export const signedText = (transmissionId: string, transmissionTime: string, webhookId: string, body: string) => `${transmissionId}|${transmissionTime}|${webhookId}|${crc(body)}`;

export const signText = (text: string) => createSign("RSA-SHA256").update(text).sign(ensure().privateKey, "base64");
export const verifyText = (text: string, signatureB64: string) => {
  try {
    return createVerify("RSA-SHA256").update(text).verify(ensure().publicKey, Buffer.from(signatureB64, "base64"));
  } catch {
    return false;
  }
};
