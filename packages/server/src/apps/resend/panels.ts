/**
 * What the dashboard shows for Resend: the test inbox (every email, rendered) and the Saved data tab.
 * Both read the snapshot of the app's records, so they work before the emulator has started.
 */
import type { EmailDto, InboxPanel, Lk } from "../../define-app.js";
import { dataPanel } from "../kit.js";
import type { Mail } from "./store.js";
import { bareEmail, htmlToText } from "./util.js";

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/** The emails in the saved records, oldest first. */
export const savedEmails = (lk: Lk<any>): Mail[] => ((lk.state as any)?.emulate?.snapshot?.collections?.["resend.emails"]?.items ?? []) as Mail[];

/** The address of the last email that went out (not one still waiting, not a canceled one). */
export const lastRecipient = (lk: Lk<any>): string | null => {
  const sent = savedEmails(lk).filter((m) => m.status !== "scheduled" && m.status !== "canceled");
  const last = sent[sent.length - 1];
  return last?.to?.[0] ? bareEmail(last.to[0]) : null;
};

export const resendInbox: InboxPanel<any> = {
  list(lk): EmailDto[] {
    return savedEmails(lk)
      .filter((m) => m.status !== "scheduled" && m.status !== "canceled")
      .map((m) => ({
        id: m.uuid,
        from: m.from,
        to: m.to.join(", "),
        subject: m.subject,
        at: m.sent_ms ?? Date.parse(m.created_at),
        html: m.html ?? `<pre style="font:14px/1.5 ui-monospace,Menlo,monospace;white-space:pre-wrap">${esc(m.text ?? "")}</pre>`,
        text: m.text ?? htmlToText(m.html ?? ""),
        // Anything that did not arrive (bounced, suppressed, failed) shows as bounced: the inbox only knows two states.
        status: ["bounced", "suppressed", "failed"].includes(m.status) || ["bounced", "suppressed", "failed"].includes(m.last_event) ? ("bounced" as const) : ("delivered" as const),
      }))
      .sort((a, b) => b.at - a.at);
  },
};

const tone = (m: Mail) => (["bounced", "suppressed", "failed"].includes(m.status) || ["bounced", "suppressed", "failed"].includes(m.last_event) ? "error" : m.status === "scheduled" ? "warn" : m.last_event === "complained" ? "warn" : "ok");

export const resendData = dataPanel([
  { id: "emails", label: "Emails", key: "resend.emails", limit: 200, map: (m: Mail) => ({ id: m.uuid, primary: m.subject, secondary: m.to.join(", "), meta: m.last_event, tone: tone(m) }) },
  { id: "domains", label: "Domains", key: "resend.domains", map: (x) => ({ id: x.uuid, primary: x.name, secondary: x.region, meta: x.status, tone: x.status === "verified" ? "ok" : "warn" }) },
  { id: "segments", label: "Segments", key: "resend.audiences", map: (s, all) => ({ id: s.uuid, primary: s.name, secondary: `${all("resend.contacts").filter((c) => (c.segment_ids ?? []).includes(s.uuid)).length} contacts`, meta: "" }) },
  { id: "contacts", label: "Contacts", key: "resend.contacts", map: (c) => ({ id: c.uuid, primary: c.email, secondary: [c.first_name, c.last_name].filter(Boolean).join(" "), meta: c.unsubscribed ? "unsubscribed" : "subscribed", tone: c.unsubscribed ? "muted" : "ok" }) },
  { id: "broadcasts", label: "Broadcasts", key: "resend.broadcasts", map: (b) => ({ id: b.uuid, primary: b.name ?? b.subject, secondary: b.subject, meta: b.status, tone: b.status === "sent" ? "ok" : "muted" }) },
  { id: "webhooks", label: "Webhooks", key: "resend.webhooks", map: (h) => ({ id: h.uuid, primary: h.endpoint, secondary: (h.events ?? []).join(", "), meta: h.status, tone: h.status === "enabled" ? "ok" : "muted" }) },
  { id: "keys", label: "API keys", key: "resend.api_keys", map: (k) => ({ id: k.uuid, primary: k.name, secondary: k.permission === "sending_access" ? "sending only" : "full access", meta: k.last_used_at ? "used" : "never used" }) },
]);
