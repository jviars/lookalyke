/** Zone settings: the common ones, with the values a new Free zone starts with, and what each one accepts. */
import { bad } from "./dns.js";

const onOff = ["on", "off"];

/** name -> default value */
export const defaultSettings: Record<string, unknown> = {
  "0rtt": "on",
  always_online: "off",
  always_use_https: "off",
  automatic_https_rewrites: "on",
  brotli: "on",
  browser_cache_ttl: 14400,
  browser_check: "on",
  cache_level: "aggressive",
  challenge_ttl: 1800,
  development_mode: "off",
  early_hints: "off",
  email_obfuscation: "on",
  hotlink_protection: "off",
  http2: "on",
  http3: "on",
  ip_geolocation: "on",
  ipv6: "on",
  min_tls_version: "1.0",
  opportunistic_encryption: "on",
  opportunistic_onion: "on",
  polish: "off",
  prefetch_preload: "off",
  privacy_pass: "on",
  response_buffering: "off",
  rocket_loader: "off",
  security_level: "medium",
  server_side_exclude: "on",
  sort_query_string_for_cache: "off",
  ssl: "full",
  tls_1_3: "on",
  tls_client_auth: "off",
  true_client_ip_header: "off",
  webp: "off",
  websockets: "on",
};

export const SETTING_NAMES = Object.keys(defaultSettings);

const enums: Record<string, string[]> = {
  cache_level: ["aggressive", "basic", "simplified"],
  min_tls_version: ["1.0", "1.1", "1.2", "1.3"],
  polish: ["off", "lossless", "lossy"],
  security_level: ["off", "essentially_off", "low", "medium", "high", "under_attack"],
  ssl: ["off", "flexible", "full", "strict"],
  tls_1_3: ["on", "off", "zrt"],
};
const numbers: Record<string, [number, number]> = { browser_cache_ttl: [0, 31536000], challenge_ttl: [300, 31536000] };

/** Throws Cloudflare's 400 when the setting is unknown or the value isn't one it takes. */
export function validSetting(name: string, value: unknown) {
  if (!Object.hasOwn(defaultSettings, name)) throw bad(1006, `Unknown zone setting: ${name}`);
  const fine = enums[name] ? enums[name]!.includes(String(value)) : numbers[name] ? typeof value === "number" && value >= numbers[name]![0] && value <= numbers[name]![1] : onOff.includes(String(value));
  if (!fine) throw bad(1007, `Invalid value for zone setting ${name}`);
}
