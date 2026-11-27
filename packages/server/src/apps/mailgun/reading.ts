/**
 * What your app reads from Mailgun: the events log and delivery statistics (both deprecated by Mailgun, in favour of the
 * Logs API in logs.ts and the Metrics API, which this fake doesn't have), and address validation.
 */
import type { FakeApp } from "../../define-app.js";
import { lkOf } from "../../define-app.js";
import { listEvents, totals } from "./events.js";
import type { MailgunState } from "./state.js";
import { bareEmail } from "./state.js";
import { domainOr404, problemBody } from "./util.js";

const ROLES = new Set(["admin", "administrator", "info", "support", "sales", "contact", "help", "hello", "postmaster", "abuse", "webmaster", "noreply", "no-reply", "billing", "office", "team"]);
const DISPOSABLE = new Set(["mailinator.com", "guerrillamail.com", "10minutemail.com", "yopmail.com", "trashmail.com", "tempmail.com"]);
const TYPOS: Record<string, string> = { "gmial.com": "gmail.com", "gmai.com": "gmail.com", "gamil.com": "gmail.com", "gmail.con": "gmail.com", "yaho.com": "yahoo.com", "yahooo.com": "yahoo.com", "hotmial.com": "hotmail.com", "outlok.com": "outlook.com" };

/** A guess at deliverability from the address alone (this fake never looks anything up). */
function validate(raw: string) {
  const address = raw.trim();
  const m = /^([^\s@<>]+)@([^\s@<>]+\.[^\s@<>]{2,})$/.exec(bareEmail(address));
  if (!m) return { address, valid: false, result: "undeliverable", risk: "high", reasons: ["invalid_syntax"], role: false, disposable: false, local: null as string | null, domain: null as string | null, didYouMean: null as string | null };
  const local = m[1]!;
  const domain = m[2]!.toLowerCase();
  const role = ROLES.has(local.toLowerCase());
  const disposable = DISPOSABLE.has(domain);
  const didYouMean = TYPOS[domain] ? `${local}@${TYPOS[domain]}` : null;
  const undeliverable = !!didYouMean || /\.(invalid|test|example)$/.test(domain) || local.toLowerCase() === "bounced" || local.toLowerCase() === "nobody-home";
  const reasons = [...(didYouMean ? ["mailbox_does_not_exist"] : []), ...(disposable ? ["disposable"] : []), ...(role ? ["role"] : []), ...(/\.(invalid|test|example)$/.test(domain) ? ["no_mx"] : [])];
  return { address, valid: !undeliverable, result: undeliverable ? "undeliverable" : disposable || role ? "risky" : "deliverable", risk: undeliverable ? "high" : disposable ? "high" : role ? "medium" : "low", reasons, role, disposable, local, domain, didYouMean };
}

export function registerReading(app: FakeApp) {
  const eventsRoute = (c: any, token: string | null) => {
    const lk = lkOf<MailgunState>(c);
    const found = domainOr404(c, c.req.param("domain"));
    if ("response" in found) return found.response;
    return c.json(listEvents(lk, lk.state, found.domain.name, new URL(c.req.url).searchParams, token));
  };
  app.get("/v3/:domain/events", (c) => eventsRoute(c, new URL(c.req.url).searchParams.get("page")));
  app.get("/v3/:domain/events/:page", (c) => eventsRoute(c, c.req.param("page")));

  const statsRoute = (domain: string | null) => (c: any) => {
    const lk = lkOf<MailgunState>(c);
    let name: string | null = null;
    if (domain !== null) {
      const found = domainOr404(c, c.req.param("domain"));
      if ("response" in found) return found.response;
      name = found.domain.name;
    }
    const out = totals(lk, lk.state, name, new URL(c.req.url).searchParams);
    return "error" in out ? problemBody(c, 400, out.error) : c.json(out.body);
  };
  app.get("/v3/:domain/stats/total", statsRoute(":domain"));
  app.get("/v3/stats/total", statsRoute(null));

  app.get("/v4/address/validate", (c) => {
    const address = new URL(c.req.url).searchParams.get("address");
    if (!address) return problemBody(c, 400, "Missing required parameter: address");
    const v = validate(address);
    // `did_you_mean` is there only when Mailgun has a suggestion (a mistyped well-known domain).
    return c.json({ address: v.address, ...(v.didYouMean ? { did_you_mean: v.didYouMean } : {}), is_disposable_address: v.disposable, is_role_address: v.role, reason: v.reasons, result: v.result, risk: v.risk, ...(v.didYouMean ? { engagement: { engaging: false, behavior: "disengaged", is_bot: false } } : {}) });
  });

  // The older public validation: `is_valid`, the parts of the address, and a suggestion.
  app.get("/v3/address/validate", (c) => {
    const address = new URL(c.req.url).searchParams.get("address");
    if (!address) return problemBody(c, 400, "'address' parameter is missing");
    const v = validate(address);
    return c.json({ address: v.address, did_you_mean: v.didYouMean, is_disposable_address: v.disposable, is_role_address: v.role, is_valid: v.valid, mailbox_verification: v.valid ? "true" : "false", parts: { display_name: null, domain: v.domain, local_part: v.local }, reason: v.valid ? null : (v.reasons[0] ?? "unknown") });
  });
}
