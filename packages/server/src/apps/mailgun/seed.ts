/**
 * What a Mailgun sandbox starts with when it loads a named seed: Maple Crew's sending domain and a few weeks of the mail
 * that went through it, with the events that followed (delivered, opened, one bounce that put its address on the
 * bounce list). No webhooks are sent for any of it.
 */
import type { Lk } from "../../define-app.js";
import { randomHex } from "../../ids.js";
import { recordEvent, sendCore, type SendFields } from "./messages.js";
import { freshState, makeDomain, type MailgunState } from "./state.js";

const DOMAIN = "mg.maplecrew.example";
const FROM = "Maple Crew <hello@mg.maplecrew.example>";
const MIN = 60_000;

const page = (body: string, cta?: string) =>
  `<!doctype html><html><body style="margin:0;padding:32px 28px;background:#ffffff;color:#1a1a17;font:15px/1.55 -apple-system,'Helvetica Neue',Arial,sans-serif"><div style="max-width:520px;margin:0 auto"><div style="font-weight:700;font-size:15px;margin-bottom:22px">Maple Crew</div>${body}${cta ? `<p style="margin:26px 0 8px"><a href="https://maplecrew.example/pay" style="display:inline-block;background:#1a1a17;color:#fff;text-decoration:none;padding:11px 18px;border-radius:8px;font-weight:600">${cta}</a></p>` : ""}<p style="margin:30px 0 0;color:#8a867d;font-size:12.5px">Maple Crew \u00b7 14 Orchard Lane</p></div></body></html>`;

const plain = (body: string, cta?: string) =>
  `${body.replace(/<\/p>/g, "\n\n").replace(/<[^>]+>/g, "").trim()}${cta ? `\n\n${cta}: https://maplecrew.example/pay` : ""}`;

interface SeedMail {
  to: string;
  subject: string;
  body: string;
  cta?: string;
  /** Minutes ago. */
  ago: number;
  tag?: string;
  then?: "opened" | "clicked" | "bounced";
}

function seedDomain(lk: Lk<MailgunState>, st: MailgunState) {
  st.domains.push(makeDomain(lk, DOMAIN, { created_at: lk.now() - 21 * 24 * 60 * MIN }));
}

/** Oldest first, so "the last message" is the newest. */
function sendAll(lk: Lk<MailgunState>, st: MailgunState, mails: SeedMail[]) {
  const now = lk.now();
  for (const m of [...mails].sort((a, b) => b.ago - a.ago)) {
    const at = now - m.ago * MIN;
    const fields: SendFields = { from: FROM, to: [m.to], cc: [], bcc: [], subject: m.subject, text: plain(m.body, m.cta), html: page(m.body, m.cta), headers: {}, tags: m.tag ? [m.tag] : [], vars: {}, attachments: [], testmode: false, recipientVars: null };
    const out = sendCore(lk, st, DOMAIN, fields, { at, send: false, force: m.then === "bounced" ? { [m.to.toLowerCase()]: "bounced" } : undefined });
    const msg = out.messages[0]!;
    if (m.then === "opened" || m.then === "clicked") recordEvent(lk, st, msg, m.to, "opened", { at: at + 90_000 }, false);
    if (m.then === "clicked") recordEvent(lk, st, msg, m.to, "clicked", { at: at + 120_000, url: "https://maplecrew.example/pay" }, false);
  }
}

export function busySpringWeek(lk: Lk<MailgunState>) {
  const st = freshState();
  lk.state = st;
  seedDomain(lk, st);
  sendAll(lk, st, [
    { to: "dana@example.com", subject: "Invoice #1043 from Maple Crew", ago: 80, tag: "invoice", then: "opened", body: "<p>Hi Dana,</p><p>Here is invoice <b>#1043</b> for <b>$1,240.00</b>. It covers the spring cleanup at Maple Ridge HOA, due Friday.</p>", cta: "View and pay invoice" },
    { to: "ortega@example.com", subject: "Your visit is confirmed for Tuesday", ago: 32, body: "<p>Hi Ortega Landscaping,</p><p>Your visit is booked for <b>Tuesday between 9 and 11 AM</b>. Reply to this email if anything changes.</p>" },
    { to: "board@mapleridge.example", subject: "The spring schedule", ago: 90, then: "clicked", body: "<p>Hello,</p><p>The spring schedule is below. Crews start at the north gate and work south.</p><p>Mon: front entrance. Tue: pool area. Wed: north gate.</p>" },
    { to: "k.nakamura@example.com", subject: "Reset your password", ago: 150, body: "<p>Someone asked to reset the password on your Maple Crew account. If that was you, use the button below. It works for 30 minutes.</p>", cta: "Choose a new password" },
    { to: "billing@pinecourt.example", subject: "Invoice #1041 is due", ago: 220, tag: "invoice", then: "bounced", body: "<p>Hi Pine Court Dental,</p><p>Invoice <b>#1041</b> for <b>$690.00</b> is due today.</p>", cta: "Pay now" },
    { to: "ortega@example.com", subject: "Reminder: invoice #1039 is 7 days past due", ago: 60 * 26, tag: "invoice", body: "<p>Hi Ortega Landscaping,</p><p>A reminder that invoice <b>#1039</b> for <b>$430.00</b> was due 7 days ago. If you have already paid, thank you, and please ignore this.</p>", cta: "Pay invoice #1039" },
    { to: "hello@birchlane.example", subject: "Reminder: invoice #1037 is due Friday", ago: 60 * 28, tag: "invoice", then: "opened", body: "<p>Hi Birch Lane Caf\u00e9,</p><p>Invoice <b>#1037</b> is due Friday. You can pay it from the link below.</p>", cta: "Pay invoice #1037" },
    { to: "dana@example.com", subject: "Invoice #1036 receipt", ago: 60 * 24 * 6, tag: "invoice", body: "<p>Hi Dana,</p><p>Thanks. We received <b>$980.00</b> for invoice <b>#1036</b>.</p>" },
  ]);
  st.unsubscribes.push({ domain: DOMAIN, address: "old.client@example.com", created_at: lk.now() - 9 * 24 * 60 * MIN, tags: ["*"] });
  st.routes.push({ id: randomHex(24), priority: 0, description: "Replies go to the crew's inbox", expression: `match_recipient("replies@${DOMAIN}")`, actions: [`forward("https://hooks.maplecrew.example/inbound")`, "stop()"], created_at: lk.now() - 14 * 24 * 60 * MIN });
}

export function cardTrouble(lk: Lk<MailgunState>) {
  const st = freshState();
  lk.state = st;
  seedDomain(lk, st);
  sendAll(lk, st, [
    { to: "dana@example.com", subject: "Your card on file didn't go through", ago: 45, body: "<p>Hi Dana,</p><p>We couldn't charge the card ending <b>0341</b> for invoice <b>#1043</b>. It looks like it has expired.</p>", cta: "Update your card" },
    { to: "ortega@example.com", subject: "Your card on file didn't go through", ago: 130, body: "<p>Hi Ortega Landscaping,</p><p>The card ending <b>4242</b> was declined for invoice <b>#1039</b>.</p>", cta: "Update your card" },
    { to: "billing@pinecourt.example", subject: "Your card on file is about to expire", ago: 60 * 26, then: "bounced", body: "<p>Hi Pine Court Dental,</p><p>The card ending <b>1881</b> expires this month.</p>", cta: "Update your card" },
  ]);
}
