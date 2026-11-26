/**
 * What the dashboard shows for Mailgun: the test inbox (every message, rendered) and the Saved data tab.
 */
import type { DataPanel, EmailDto, InboxPanel, Lk } from "../../define-app.js";
import { bareEmail, rfc, stripHtml, type MailgunState } from "./state.js";

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/** The address of the last message sent (not one made in test mode), for the trigger hint. */
export const lastRecipient = (lk: Lk<MailgunState>): string | null => {
  const last = [...(lk.state.messages ?? [])].reverse().find((m) => !m.testmode);
  return last?.to[0] ? bareEmail(last.to[0]) : null;
};

export const mailgunInbox: InboxPanel<MailgunState> = {
  list(lk): EmailDto[] {
    return [...lk.state.messages]
      .sort((a, b) => b.at - a.at)
      .map((m) => ({
        id: m.key,
        from: m.from,
        to: m.to.join(", "),
        subject: m.subject,
        at: m.at,
        html: m.html ?? `<pre style="font:14px/1.5 ui-monospace,Menlo,monospace;white-space:pre-wrap">${esc(m.text ?? "")}</pre>`,
        text: m.text ?? stripHtml(m.html ?? ""),
        status: m.recipients.some((r) => r.status === "failed") ? ("bounced" as const) : ("delivered" as const),
      }));
  },
};

export const mailgunData: DataPanel<MailgunState> = {
  collections(lk) {
    const st = lk.state;
    return [
      { id: "messages", label: "Messages", records: [...st.messages].reverse().slice(0, 200).map((m) => ({ id: m.key, primary: m.subject, secondary: m.to.join(", "), meta: m.testmode ? "test mode" : (m.recipients[m.recipients.length - 1]?.status ?? "accepted"), tone: m.recipients.some((r) => r.status === "failed") ? ("error" as const) : m.testmode ? ("muted" as const) : ("ok" as const) })) },
      { id: "domains", label: "Domains", records: st.domains.map((d) => ({ id: d.id, primary: d.name, secondary: d.type === "sandbox" ? "sandbox" : "custom domain", meta: d.state, tone: d.state === "active" ? ("ok" as const) : ("warn" as const) })) },
      { id: "events", label: "Recent events", records: [...st.events].reverse().slice(0, 100).map((e) => ({ id: e.id, primary: `${e.event}${e.severity ? ` (${e.severity})` : ""}`, secondary: e.recipient, meta: `${e._d} \u00b7 ${rfc(Math.round(e.timestamp * 1000))}`, tone: e.event === "failed" || e.event === "complained" ? ("error" as const) : ("ok" as const) })) },
      { id: "bounces", label: "Bounces", records: st.bounces.map((b) => ({ id: `${b.domain}:${b.address}`, primary: b.address, secondary: b.error ?? "", meta: `${b.code ?? 550} \u00b7 ${b.domain}`, tone: "error" as const })) },
      { id: "complaints", label: "Complaints", records: st.complaints.map((b) => ({ id: `${b.domain}:${b.address}`, primary: b.address, secondary: "", meta: b.domain, tone: "warn" as const })) },
      { id: "unsubscribes", label: "Unsubscribes", records: st.unsubscribes.map((b) => ({ id: `${b.domain}:${b.address}`, primary: b.address, secondary: (b.tags ?? ["*"]).join(", "), meta: b.domain, tone: "muted" as const })) },
      { id: "routes", label: "Routes", records: st.routes.map((r) => ({ id: r.id, primary: r.expression, secondary: r.actions.join(", "), meta: `priority ${r.priority}` })) },
      { id: "webhooks", label: "Webhooks", records: st.hooks.filter((h) => h.urls.length).map((h) => ({ id: `${h.domain}:${h.id}`, primary: h.urls.join(", "), secondary: h.id, meta: h.domain })) },
    ];
  },
};
