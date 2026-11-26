/**
 * What a Resend sandbox starts with when it loads a named seed.
 *
 * The records are written straight into a fresh emulator store and saved as the app's snapshot, so the test inbox shows
 * them the moment the seed loads (before your app has called Resend at all).
 */
import { Store } from "@emulators/core";
import type { Lk } from "../../define-app.js";
import { randomBase62 } from "../../ids.js";
import { db, type Db } from "./store.js";
import { htmlToText, iso, uuid } from "./util.js";

const FROM = "Maple Crew <hello@maplecrew.example>";
const MIN = 60_000;

const page = (body: string, cta?: string) =>
  `<!doctype html><html><body style="margin:0;padding:32px 28px;background:#ffffff;color:#1a1a17;font:15px/1.55 -apple-system,'Helvetica Neue',Arial,sans-serif"><div style="max-width:520px;margin:0 auto"><div style="font-weight:700;font-size:15px;margin-bottom:22px">Maple Crew</div>${body}${cta ? `<p style="margin:26px 0 8px"><a href="https://maplecrew.example/pay" style="display:inline-block;background:#1a1a17;color:#fff;text-decoration:none;padding:11px 18px;border-radius:8px;font-weight:600">${cta}</a></p>` : ""}<p style="margin:30px 0 0;color:#8a867d;font-size:12.5px">Maple Crew \u00b7 14 Orchard Lane</p></div></body></html>`;

interface SeedMail {
  to: string;
  subject: string;
  body: string;
  cta?: string;
  /** Minutes ago. */
  ago: number;
  outcome?: "delivered" | "bounced" | "opened" | "clicked";
}

/** Mail is written oldest first, so "the last email" is the newest, as it would be after real use. */
function addAll(d: Db, now: number, mails: SeedMail[]) {
  for (const m of [...mails].sort((a, b) => b.ago - a.ago)) add(d, now, m);
}

function add(d: Db, now: number, m: SeedMail) {
  const at = now - m.ago * MIN;
  const html = page(m.body, m.cta);
  const outcome = m.outcome ?? "delivered";
  const events = [
    { type: "sent", at },
    ...(outcome === "bounced" ? [{ type: "bounced", at: at + 2000 }] : [{ type: "delivered", at: at + 2000 }, ...(outcome === "opened" || outcome === "clicked" ? [{ type: "opened", at: at + 90_000 }] : []), ...(outcome === "clicked" ? [{ type: "clicked", at: at + 120_000 }] : [])]),
  ];
  const made = d.emails.insert({
    uuid: uuid(),
    message_id: `<${randomBase62(22).toLowerCase()}@email.lookalyke.local>`,
    from: FROM,
    to: [m.to],
    subject: m.subject,
    html,
    text: `${htmlToText(m.body)}${m.cta ? `\n\n${m.cta}: https://maplecrew.example/pay` : ""}`,
    cc: [],
    bcc: [],
    reply_to: [],
    headers: {},
    tags: [{ name: "kind", value: m.subject.toLowerCase().includes("invoice") ? "invoice" : "notice" }],
    status: outcome === "bounced" ? "bounced" : "delivered",
    scheduled_at: null,
    last_event: events[events.length - 1]!.type,
    attachments: [],
    events,
    sent_ms: at,
    broadcast_id: null,
    topic_id: null,
  } as any);
  d.emails.update(made.id, { created_at: iso(at) });
}

function addDomain(d: Db, now: number, name: string) {
  const records = [
    { record: "SPF", name: "send", type: "MX", ttl: "Auto", status: "verified", value: "feedback-smtp.us-east-1.amazonses.com", priority: 10 },
    { record: "SPF", name: "send", value: "v=spf1 include:amazonses.com ~all", type: "TXT", ttl: "Auto", status: "verified" },
    { record: "DKIM", name: "resend._domainkey", value: `p=MIGfMA0GCSqGSIb3DQEBAQUAA4GNADCBiQKBgQ${randomBase62(100)}QAB`, type: "TXT", status: "verified", ttl: "Auto" },
  ];
  const made = d.domains.insert({ uuid: uuid(), name, status: "verified", region: "us-east-1", records, open_tracking: true, click_tracking: false, tracking_subdomain: null, tls: "opportunistic", capabilities: { sending: "enabled", receiving: "disabled" } } as any);
  d.domains.update(made.id, { created_at: iso(now - 21 * 24 * 60 * MIN) });
}

function addSegment(d: Db, now: number, name: string, people: Array<[email: string, first: string, last: string, unsubscribed?: boolean]>): string {
  const seg = d.segments.insert({ uuid: uuid(), name });
  d.segments.update(seg.id, { created_at: iso(now - 14 * 24 * 60 * MIN) });
  for (const [email, first, last, unsubscribed] of people) {
    const ct = d.contacts.insert({ uuid: uuid(), email, first_name: first, last_name: last, unsubscribed: !!unsubscribed, audience_id: seg.uuid, segment_ids: [seg.uuid], properties: {} } as any);
    d.contacts.update(ct.id, { created_at: iso(now - 14 * 24 * 60 * MIN) });
  }
  return seg.uuid;
}

/** Write the records into a store of their own and keep its snapshot as the app's saved state. */
function load(lk: Lk<any>, fill: (d: Db, now: number) => void) {
  const store = new Store();
  fill(db(store), lk.now());
  lk.state.emulate = { rev: randomBase62(8), snapshot: store.snapshot() };
}

/** A few weeks of Maple Crew's mail: invoices, reminders, a confirmation, a bounce, and the clients they went to. */
export function busySpringWeek(lk: Lk<any>) {
  load(lk, (d, now) => {
    addDomain(d, now, "maplecrew.example");
    const seg = addSegment(d, now, "Spring clients", [
      ["dana@example.com", "Dana", "Whitfield"],
      ["ortega@example.com", "Ortega", "Landscaping"],
      ["board@mapleridge.example", "Maple Ridge", "HOA"],
      ["billing@pinecourt.example", "Pine Court", "Dental"],
      ["k.nakamura@example.com", "Kenji", "Nakamura"],
      ["hello@birchlane.example", "Birch Lane", "Caf\u00e9"],
      ["old.client@example.com", "Riley", "Stone", true],
    ]);
    const b = d.broadcasts.insert({ uuid: uuid(), name: "Spring newsletter", segment_id: seg, from: FROM, subject: "What's on the spring schedule", reply_to: [], preview_text: "Mowing starts April 1", html: page("<p>Hi {{{FIRST_NAME|there}}},</p><p>Mowing starts April 1. Reply to this email to pick your day.</p>"), text: "Hi {{{FIRST_NAME|there}}}, mowing starts April 1.", topic_id: null, status: "draft", scheduled_at: null, sent_at: null });
    d.broadcasts.update(b.id, { created_at: iso(now - 3 * 24 * 60 * MIN) });

    addAll(d, now, [
    { to: "dana@example.com", subject: "Invoice #1043 from Maple Crew", ago: 80, outcome: "opened", body: "<p>Hi Dana,</p><p>Here is invoice <b>#1043</b> for <b>$1,240.00</b>. It covers the spring cleanup at Maple Ridge HOA, due Friday.</p>", cta: "View and pay invoice" },
    { to: "ortega@example.com", subject: "Your visit is confirmed for Tuesday", ago: 32, body: "<p>Hi Ortega Landscaping,</p><p>Your visit is booked for <b>Tuesday between 9 and 11 AM</b>. Reply to this email if anything changes.</p>" },
    { to: "board@mapleridge.example", subject: "The spring schedule", ago: 90, outcome: "clicked", body: "<p>Hello,</p><p>The spring schedule is below. Crews start at the north gate and work south.</p><ul><li>Mon: front entrance</li><li>Tue: pool area</li><li>Wed: north gate</li></ul>" },
    { to: "k.nakamura@example.com", subject: "Reset your password", ago: 150, body: "<p>Someone asked to reset the password on your Maple Crew account. If that was you, use the button below. It works for 30 minutes.</p>", cta: "Choose a new password" },
    { to: "billing@pinecourt.example", subject: "Invoice #1041 is due", ago: 220, outcome: "bounced", body: "<p>Hi Pine Court Dental,</p><p>Invoice <b>#1041</b> for <b>$690.00</b> is due today.</p>", cta: "Pay now" },
    { to: "ortega@example.com", subject: "Reminder: invoice #1039 is 7 days past due", ago: 60 * 26, body: "<p>Hi Ortega Landscaping,</p><p>A reminder that invoice <b>#1039</b> for <b>$430.00</b> was due 7 days ago. If you have already paid, thank you, and please ignore this.</p>", cta: "Pay invoice #1039" },
    { to: "hello@birchlane.example", subject: "Invoice #1037 from Maple Crew", ago: 60 * 52, outcome: "opened", body: "<p>Hi Birch Lane Caf\u00e9,</p><p>Invoice <b>#1037</b> for <b>$310.00</b> covers the March gutter cleaning.</p>", cta: "View and pay invoice" },
    { to: "hello@birchlane.example", subject: "Reminder: invoice #1037 is due Friday", ago: 60 * 28, body: "<p>Hi Birch Lane Caf\u00e9,</p><p>Invoice <b>#1037</b> is due Friday. You can pay it from the link below.</p>", cta: "Pay invoice #1037" },
    { to: "dana@example.com", subject: "Invoice #1036 receipt", ago: 60 * 24 * 6, body: "<p>Hi Dana,</p><p>Thanks. We received <b>$980.00</b> for invoice <b>#1036</b>. Your receipt is attached to your account.</p>" },
    ]);
  });
}

/** Mail about cards that did not go through, to the clients whose saved cards are expired or declining. */
export function cardTrouble(lk: Lk<any>) {
  load(lk, (d, now) => {
    addDomain(d, now, "maplecrew.example");
    addAll(d, now, [
    { to: "dana@example.com", subject: "Your card on file didn't go through", ago: 45, body: "<p>Hi Dana,</p><p>We couldn't charge the card ending <b>0341</b> for invoice <b>#1043</b>. It looks like it has expired.</p>", cta: "Update your card" },
    { to: "ortega@example.com", subject: "Your card on file didn't go through", ago: 130, body: "<p>Hi Ortega Landscaping,</p><p>The card ending <b>4242</b> was declined for invoice <b>#1039</b>.</p>", cta: "Update your card" },
    { to: "billing@pinecourt.example", subject: "Your card on file is about to expire", ago: 60 * 26, outcome: "bounced", body: "<p>Hi Pine Court Dental,</p><p>The card ending <b>1881</b> expires this month.</p>", cta: "Update your card" },
    ]);
  });
}
