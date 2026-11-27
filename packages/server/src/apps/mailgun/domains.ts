/**
 * Domains: `GET/POST /v3/domains` (and `/v4/domains`, which the current SDK uses), `GET/PUT/DELETE` of one, and
 * `PUT .../verify`. A domain you send through is made on first use; a domain made here starts `unverified` until you
 * verify it, and either way messages are accepted.
 */
import type { FakeApp } from "../../define-app.js";
import { lkOf } from "../../define-app.js";
import { randomBase62 } from "../../ids.js";
import { MailgunState, dnsRecords, domainView, findDomain, isDomainName, makeDomain } from "./state.js";
import { domainOr404, fieldsOf, problemBody } from "./util.js";

const flag = (v: string | undefined, fallback: boolean) => (v === undefined ? fallback : /^(yes|true|1)$/i.test(v));
/** `message_ttl` in seconds, or nothing if it wasn't given as a whole number. */
const ttl = (v: string | undefined): number | undefined => (v !== undefined && /^\d+$/.test(v) ? Number(v) : undefined);

export function registerDomains(app: FakeApp) {
  for (const v of ["v3", "v4"]) {
    app.get(`/${v}/domains`, (c) => {
      const lk = lkOf<MailgunState>(c);
      const q = new URL(c.req.url).searchParams;
      const limit = Math.min(1000, Math.max(1, Number.parseInt(q.get("limit") ?? "100", 10) || 100));
      const skip = Math.max(0, Number.parseInt(q.get("skip") ?? "0", 10) || 0);
      const state = q.get("state");
      const all = [...lk.state.domains].sort((a, b) => b.created_at - a.created_at).filter((d) => !state || d.state === state);
      return c.json({ total_count: all.length, items: all.slice(skip, skip + limit).map(domainView) });
    });

    app.get(`/${v}/domains/:name`, (c) => {
      const found = domainOr404(c, c.req.param("name"));
      if ("response" in found) return found.response;
      return c.json({ domain: domainView(found.domain), ...dnsRecords(found.domain) });
    });

    app.post(`/${v}/domains`, async (c) => {
      const lk = lkOf<MailgunState>(c);
      const f = await fieldsOf(c);
      const name = (f.name?.[0] ?? "").trim().toLowerCase();
      if (!name) {
        lk.note({ sentence: "Mailgun turned down a new domain: 'name' parameter is missing", title: "Add domain" });
        return problemBody(c, 400, "name parameter is missing");
      }
      if (!isDomainName(name)) {
        lk.note({ sentence: `Mailgun turned down the domain ${name}: that is not a domain name`, title: "Add domain" });
        return problemBody(c, 400, "Domain name format is not valid");
      }
      if (findDomain(lk.state, name)) {
        lk.note({ sentence: `Mailgun turned down the domain ${name}: it already exists`, title: "Add domain" });
        return problemBody(c, 400, "This domain name is already taken");
      }
      const domain = makeDomain(lk, name, {
        state: "unverified",
        verified: false,
        spam_action: f.spam_action?.[0] ?? "disabled",
        wildcard: flag(f.wildcard?.[0], false),
        web_scheme: f.web_scheme?.[0] === "https" ? "https" : "http",
        require_tls: flag(f["require_tls"]?.[0], false),
        skip_verification: flag(f["skip_verification"]?.[0], false),
        encrypt_incoming_message: flag(f.encrypt_incoming_message?.[0], false),
        ...(ttl(f.message_ttl?.[0]) !== undefined ? { message_ttl: ttl(f.message_ttl?.[0]) } : {}),
      });
      lk.state.domains.push(domain);
      lk.note({ sentence: `Added the domain ${name} to Mailgun. Its DNS records are waiting to be verified`, title: "Add domain" });
      return c.json({ domain: { ...domainView(domain), smtp_password: f.smtp_password?.[0] ?? randomBase62(24) }, message: "Domain DNS records have been created", ...dnsRecords(domain) });
    });

    app.put(`/${v}/domains/:name`, async (c) => {
      const lk = lkOf<MailgunState>(c);
      const found = domainOr404(c, c.req.param("name"));
      if ("response" in found) return found.response;
      const d = found.domain;
      const f = await fieldsOf(c);
      if (f.spam_action?.[0]) d.spam_action = f.spam_action[0];
      if (f.wildcard?.[0] !== undefined) d.wildcard = flag(f.wildcard[0], d.wildcard);
      if (f.web_scheme?.[0]) d.web_scheme = f.web_scheme[0] === "https" ? "https" : "http";
      if (f.web_prefix?.[0]) d.web_prefix = f.web_prefix[0];
      if (f.require_tls?.[0] !== undefined) d.require_tls = flag(f.require_tls[0], d.require_tls);
      if (f.skip_verification?.[0] !== undefined) d.skip_verification = flag(f.skip_verification[0], d.skip_verification);
      if (ttl(f.message_ttl?.[0]) !== undefined) d.message_ttl = ttl(f.message_ttl?.[0]);
      lk.note({ sentence: `Changed the settings of the domain ${d.name} on Mailgun`, title: "Update domain" });
      return c.json({ message: "Domain has been updated", domain: domainView(d) });
    });

    app.put(`/${v}/domains/:name/verify`, (c) => {
      const lk = lkOf<MailgunState>(c);
      const found = domainOr404(c, c.req.param("name"));
      if ("response" in found) return found.response;
      const d = found.domain;
      d.verified = true;
      if (d.state === "unverified") d.state = "active";
      lk.note({ sentence: `Verified the domain ${d.name} on Mailgun (the fake checks DNS for you: it is verified at once)`, title: "Verify domain" });
      return c.json({ message: "Domain DNS records have been updated", domain: domainView(d), ...dnsRecords(d) });
    });
  }

  app.delete("/v3/domains/:name", (c) => {
    const lk = lkOf<MailgunState>(c);
    const found = domainOr404(c, c.req.param("name"));
    if ("response" in found) return found.response;
    const name = found.domain.name;
    const st = lk.state;
    st.domains = st.domains.filter((d) => d.name !== name);
    st.hooks = st.hooks.filter((h) => h.domain !== name);
    st.bounces = st.bounces.filter((x) => x.domain !== name);
    st.complaints = st.complaints.filter((x) => x.domain !== name);
    st.unsubscribes = st.unsubscribes.filter((x) => x.domain !== name);
    lk.note({ sentence: `Deleted the domain ${name} from Mailgun, with its webhooks and suppression lists`, title: "Delete domain" });
    // Mailgun's own words: it deletes in the background. Here the domain is gone by the time this answers.
    return c.json({ message: "Domain will be deleted in the background" });
  });
}
