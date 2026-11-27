/**
 * Mailgun's records for one sandbox, kept in the app's state as plain JSON, and the small helpers that read them.
 */
import crypto from "node:crypto";
import type { Lk } from "../../define-app.js";
import { deriveHex, randomBase62, randomHex } from "../../ids.js";

export interface MgDomain {
  name: string;
  id: string;
  /** active | unverified | disabled */
  state: string;
  type: "custom" | "sandbox";
  created_at: number;
  smtp_login: string;
  spam_action: string;
  wildcard: boolean;
  require_tls: boolean;
  skip_verification: boolean;
  web_prefix: string;
  web_scheme: string;
  use_automatic_sender_security: boolean;
  /** Has `PUT .../verify` (or a first send) made the DNS records valid? */
  verified: boolean;
  dkim: string;
  /** Seconds Mailgun keeps a stored message of this domain (three days unless set). Absent on a domain saved before this was kept. */
  message_ttl?: number;
  encrypt_incoming_message?: boolean;
}

export interface MgAttachment {
  filename: string;
  "content-type": string;
  size: number;
}

export interface MgRecipient {
  address: string;
  /** The last thing that happened: accepted | delivered | failed | complained | unsubscribed */
  status: string;
}

export interface MgMessage {
  /** The storage key (what `storage.key` and `/messages/:key` use). */
  key: string;
  /** "<20240115103000.1.4F9A8B7C6D5E4F3A@example.com>" */
  id: string;
  domain: string;
  from: string;
  to: string[];
  cc: string[];
  bcc: string[];
  subject: string;
  text: string | null;
  html: string | null;
  headers: Record<string, string>;
  tags: string[];
  vars: Record<string, string>;
  attachments: MgAttachment[];
  recipients: MgRecipient[];
  at: number;
  testmode: boolean;
  /** The raw MIME, when it came from messages.mime. */
  mime?: boolean;
}

/** One entry of the events log, as Mailgun's events API shows it, plus which domain and message it belongs to. */
export type MgEvent = Record<string, any> & { _d: string; _m: string };

export interface MgSuppression {
  domain: string;
  address: string;
  created_at: number;
  code?: number;
  error?: string;
  tags?: string[];
}

export interface MgRoute {
  id: string;
  priority: number;
  description: string;
  expression: string;
  actions: string[];
  created_at: number;
}

export interface MgHook {
  domain: string;
  /** accepted | delivered | opened | clicked | unsubscribed | complained | permanent_fail | temporary_fail */
  id: string;
  urls: string[];
}

export interface MailgunState {
  domains: MgDomain[];
  messages: MgMessage[];
  events: MgEvent[];
  bounces: MgSuppression[];
  complaints: MgSuppression[];
  unsubscribes: MgSuppression[];
  routes: MgRoute[];
  hooks: MgHook[];
  /** Counts messages, for the number in message ids. */
  seq: number;
}

export const freshState = (): MailgunState => ({ domains: [], messages: [], events: [], bounces: [], complaints: [], unsubscribes: [], routes: [], hooks: [], seq: 0 });

/** What the log keeps: old history falls off the back so a long-lived sandbox does not grow forever. */
export const MAX_EVENTS = 4000;
export const MAX_MESSAGES = 600;

export const WEBHOOK_IDS = ["accepted", "clicked", "complained", "delivered", "opened", "permanent_fail", "temporary_fail", "unsubscribed"];

/** "Wed, 10 Jul 2013 19:26:52 GMT": the date format of Mailgun's resources. */
export const rfc = (ms: number) => new Date(ms).toUTCString();
/** Seconds as a decimal number, with microseconds: how events carry their time. */
export const secs = (ms: number) => Math.round(ms * 1000) / 1_000_000;

export const findDomain = (st: MailgunState, name: string) => st.domains.find((d) => d.name.toLowerCase() === name.toLowerCase());

const DNS_NAME = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/i;
export const isDomainName = (s: string) => DNS_NAME.test(s);

export function makeDomain(lk: Lk<any>, name: string, o: Partial<MgDomain> = {}): MgDomain {
  const lower = name.toLowerCase();
  return {
    name: lower,
    id: randomHex(24),
    state: "active",
    type: /^sandbox[0-9a-f]+\.mailgun\.org$/.test(lower) ? "sandbox" : "custom",
    created_at: lk.now(),
    smtp_login: `postmaster@${lower}`,
    spam_action: "disabled",
    wildcard: false,
    require_tls: false,
    skip_verification: false,
    web_prefix: "email",
    web_scheme: "http",
    use_automatic_sender_security: true,
    verified: true,
    dkim: `k=rsa; p=MIGfMA0GCSqGSIb3DQEBAQUAA4GNADCBiQKBgQ${crypto.randomBytes(96).toString("base64")}IDAQAB`,
    ...o,
  };
}

/** A domain you send through exists from the first send: the fake makes it, as Lookalyke's notes say. Returns whether it just did. */
export function ensureDomain(lk: Lk<any>, st: MailgunState, name: string): { domain: MgDomain; created: boolean } {
  const have = findDomain(st, name);
  if (have) return { domain: have, created: false };
  const domain = makeDomain(lk, name);
  st.domains.push(domain);
  return { domain, created: true };
}

/** Three days: how long Mailgun keeps a stored message unless the domain says otherwise. */
export const DEFAULT_MESSAGE_TTL = 259_200;

/** The account's id, as webhooks and the Logs API carry it (`account.id`). Worked out from the PUBLIC key so it repeats. */
export const accountId = (lk: Lk<any>) => deriveHex(`${lk.sandbox.publicKey}:mailgun:account`, 24);

/** How a domain looks in lists and answers (the v4 domain object, which requires `encrypt_incoming_message` and `message_ttl`). */
export const domainView = (d: MgDomain) => ({
  created_at: rfc(d.created_at),
  id: d.id,
  is_disabled: d.state === "disabled",
  name: d.name,
  require_tls: d.require_tls,
  skip_verification: d.skip_verification,
  smtp_login: d.smtp_login,
  spam_action: d.spam_action,
  state: d.state,
  type: d.type,
  web_prefix: d.web_prefix,
  web_scheme: d.web_scheme,
  wildcard: d.wildcard,
  use_automatic_sender_security: d.use_automatic_sender_security,
  encrypt_incoming_message: d.encrypt_incoming_message ?? false,
  message_ttl: d.message_ttl ?? DEFAULT_MESSAGE_TTL,
});

export function dnsRecords(d: MgDomain) {
  const valid = d.verified ? "valid" : "unknown";
  return {
    receiving_dns_records: [
      { cached: [] as string[], is_active: true, priority: "10", record_type: "MX", valid, value: "mxa.mailgun.org" },
      { cached: [] as string[], is_active: true, priority: "10", record_type: "MX", valid, value: "mxb.mailgun.org" },
    ],
    sending_dns_records: [
      { cached: [] as string[], is_active: true, name: d.name, record_type: "TXT", valid, value: "v=spf1 include:mailgun.org ~all" },
      { cached: [] as string[], is_active: true, name: `smtp._domainkey.${d.name}`, record_type: "TXT", valid, value: d.dkim },
      { cached: [] as string[], is_active: true, name: `${d.web_prefix}.${d.name}`, record_type: "CNAME", valid, value: "mailgun.org" },
    ],
  };
}

/** Message ids look like `<20240115103000.1.4F9A8B7C6D5E4F3A@example.com>`. */
export function newMessageId(st: MailgunState, domain: string, at: number): string {
  st.seq += 1;
  const stamp = new Date(at).toISOString().replace(/[-:T]/g, "").slice(0, 14);
  return `<${stamp}.${st.seq}.${randomHex(16).toUpperCase()}@${domain}>`;
}

export const newKey = () => randomBase62(40);
export const eventId = () => randomBase62(22);

export const bareEmail = (s: string) => /<([^<>]+)>/.exec(s)?.[1]?.trim() ?? s.trim();

/** "Dana <dana@example.com>" or "dana@example.com": null if it is neither. */
export function parseAddress(raw: string): { name: string | null; email: string } | null {
  const s = raw.trim();
  if (!s) return null;
  const angle = /^(.*?)\s*<([^<>\s]+)>$/.exec(s);
  const email = angle ? angle[2]! : s;
  if (!/^[^\s@<>,;:"()[\]\\]+@[^\s@<>,;:"()[\]\\]+\.[^\s@<>,;:"()[\]\\]+$/.test(email)) return null;
  const name = angle ? angle[1]!.replace(/^"|"$/g, "").trim() : "";
  return { name: name || null, email };
}

/** Some clients send several addresses in one field, separated by commas. Commas inside quotes or <> stay put. */
export function splitAddresses(values: string[]): string[] {
  const out: string[] = [];
  for (const v of values) {
    let depth = 0;
    let quoted = false;
    let cur = "";
    for (const ch of v) {
      if (ch === '"') quoted = !quoted;
      if (!quoted && ch === "<") depth++;
      if (!quoted && ch === ">") depth = Math.max(0, depth - 1);
      if (ch === "," && !quoted && depth === 0) {
        if (cur.trim()) out.push(cur.trim());
        cur = "";
      } else cur += ch;
    }
    if (cur.trim()) out.push(cur.trim());
  }
  return out;
}

export const hmacHex = (key: string, data: string) => crypto.createHmac("sha256", key).update(data).digest("hex");

/** "dana@example.com", "dana@example.com and 2 others". */
export function people(list: string[]): string {
  const first = list[0] ? bareEmail(list[0]) : "nobody";
  return list.length <= 1 ? first : `${first} and ${list.length - 1} other${list.length === 2 ? "" : "s"}`;
}

export const shortSubject = (s: unknown, max = 60) => {
  const t = String(s ?? "").replace(/\s+/g, " ").trim();
  return t.length > max ? `${t.slice(0, max - 1)}\u2026` : t;
};

export const stripHtml = (html: string): string =>
  html
    .replace(/<(script|style)[\s\S]*?<\/\1>/gi, "")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|h[1-6]|li|tr)>/gi, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
