/**
 * "Busy spring week" for Cloudflare: the Maple Crew's one domain, active, with the records a small business has:
 * the site, www, an app, mail, and the email sender's verification records.
 */
import type { Lk } from "../../define-app.js";
import { randomHex } from "../../ids.js";
import { addRecord, type RecordInput } from "./dns.js";
import { makeZone, type CfState } from "./state.js";

export const SEED_ZONE = "maplecrew.example";

const RECORDS: RecordInput[] = [
  { type: "A", name: "@", content: "203.0.113.10", proxied: true, comment: "Marketing site" },
  { type: "CNAME", name: "www", content: SEED_ZONE, proxied: true },
  { type: "A", name: "crew", content: "203.0.113.24", proxied: false, ttl: 300, comment: "Crew scheduling app" },
  { type: "CNAME", name: "api", content: "cname.vercel-dns.com", proxied: false },
  { type: "MX", name: "@", content: "mail.maplecrew.example", priority: 10 },
  { type: "MX", name: "@", content: "mail-backup.maplecrew.example", priority: 20 },
  { type: "A", name: "mail", content: "203.0.113.31", proxied: false },
  { type: "TXT", name: "@", content: "v=spf1 include:_spf.resend.com ~all" },
  { type: "TXT", name: "_dmarc", content: "v=DMARC1; p=none; rua=mailto:dmarc@maplecrew.example" },
  { type: "TXT", name: "resend._domainkey", content: "p=MIGfMA0GCSqGSIb3DQEBAQUAA4GNADCBiQKBgQDmaple0crew0dkim0key0for0tests" },
  { type: "CAA", name: "@", data: { flags: 0, tag: "issue", value: "letsencrypt.org" } },
];

export function busySpringWeek(lk: Lk<CfState>) {
  const st = lk.state;
  st.zones = [];
  st.records = [];
  st.purges = [];
  const DAY = 86_400_000;
  const zone = makeZone(st, SEED_ZONE, lk.now() - 40 * DAY, { status: "active" });
  zone.activatedOn = lk.now() - 39 * DAY;
  zone.originalRegistrar = "Namecheap, Inc.";
  zone.originalDnshost = "Namecheap";
  zone.originalNameServers = ["dns1.registrar-servers.com", "dns2.registrar-servers.com"];
  RECORDS.forEach((r, i) => {
    const rec = addRecord(st, zone, r, lk.now() - (39 - i) * DAY);
    rec.modifiedOn = rec.createdOn;
  });
  st.purges.push({ id: randomHex(32), zoneId: zone.id, at: lk.now() - 2 * DAY, what: "everything" });
}
