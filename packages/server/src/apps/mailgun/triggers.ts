/**
 * Things that happen to a message without your app asking: it bounces, the recipient marks it as spam, opens it, clicks a
 * link, unsubscribes, or delivery is delayed. Each lands on the last message sent (or the last one to an address you
 * name), adds the event to the log, updates the suppression lists as Mailgun would, and sends the webhook.
 */
import { DOT, lkOf, type FakeApp, type Lk, type Trigger } from "../../define-app.js";
import { internalCall, isInternal, plural } from "../kit.js";
import { recordEvent } from "./messages.js";
import { lastRecipient } from "./panels.js";
import { bareEmail, people, shortSubject, type MailgunState } from "./state.js";
import { problemBody } from "./util.js";

let router: FakeApp | null = null;

const sentTo = (n: number) => (n ? ` Sent to ${plural(n, "address", "addresses")}.` : " Nothing was sent: no webhook was created for this event and no address is set in Webhooks.");
const hint = (lk: Lk<MailgunState>) => `Mailgun${DOT}${lastRecipient(lk) ?? "no emails sent yet"}`;

type Kind = "bounced" | "complained" | "opened" | "clicked" | "unsubscribed" | "delayed";

const VERBS: Record<Kind, string> = {
  bounced: "bounced",
  complained: "was marked as spam",
  opened: "was opened",
  clicked: "had a link clicked",
  unsubscribed: "was answered with an unsubscribe",
  delayed: "was delayed on its way",
};

function make(kind: Kind, label: string): Trigger<MailgunState> {
  return {
    id: `email.${kind}`,
    label,
    hint,
    async run(lk, params) {
      const r = await internalCall(router!, lk, "POST", "/__lookalyke/event", { json: { kind, to: params.to, url: params.url } });
      if (r.status !== 200) throw new Error(r.json?.message ?? `Mailgun answered ${r.status}`);
      const { subject, to } = r.json as { subject: string; to: string[] };
      return { message: `The email "${shortSubject(subject)}" to ${people(to)} ${VERBS[kind]}.${sentTo(r.sent)}` };
    },
  };
}

export const mailgunTriggers = {
  attach(app: FakeApp) {
    router = app;
  },
  /** The route the triggers call. It is reachable only from inside Lookalyke. */
  extend(app: FakeApp) {
    app.post("/__lookalyke/event", async (c) => {
      const lk = lkOf<MailgunState>(c);
      if (!isInternal(lk)) return problemBody(c, 404, "Not found");
      const body = await c.req.json();
      const want = typeof body.to === "string" && body.to ? bareEmail(body.to).toLowerCase() : null;
      const msg = [...lk.state.messages].reverse().find((m) => !m.testmode && (!want || m.recipients.some((r) => r.address.toLowerCase() === want)));
      if (!msg) return problemBody(c, 404, want ? `No email was sent to ${want}.` : "No email has been sent yet. Send one first, then try again.");
      const recipients = want ? msg.recipients.filter((r) => r.address.toLowerCase() === want) : msg.recipients.slice(0, Math.max(1, msg.to.length));
      const kind = body.kind as Kind;
      let sent = 0;
      for (const r of recipients) {
        const at = lk.now();
        if (kind === "bounced") {
          if (r.status === "failed") return problemBody(c, 422, `The email "${shortSubject(msg.subject)}" to ${people(msg.to)} already bounced.`);
          sent += recordEvent(lk, lk.state, msg, r.address, "failed", { at, severity: "permanent", reason: "bounce", code: 550, message: "5.1.1 The email account that you tried to reach does not exist. Please try double-checking the recipient's email address for typos or unnecessary spaces." });
        } else if (kind === "delayed") sent += recordEvent(lk, lk.state, msg, r.address, "failed", { at, severity: "temporary", reason: "generic", code: 452, message: "4.2.2 The email account that you tried to reach is over quota." });
        else if (kind === "clicked") sent += recordEvent(lk, lk.state, msg, r.address, "clicked", { at, url: typeof body.url === "string" && body.url ? body.url : (/href=["'](https?:\/\/[^"']+)["']/i.exec(msg.html ?? "")?.[1] ?? "https://example.com") });
        else sent += recordEvent(lk, lk.state, msg, r.address, kind, { at });
      }
      return c.json({ subject: msg.subject, to: recipients.map((r) => r.address), sent });
    });
  },
  list: [
    make("bounced", "An email bounces"),
    make("complained", "A recipient marks an email as spam"),
    make("opened", "A recipient opens an email"),
    make("clicked", "A recipient clicks a link"),
    make("unsubscribed", "A recipient unsubscribes"),
    make("delayed", "An email's delivery is delayed"),
  ] satisfies Trigger<MailgunState>[],
};
