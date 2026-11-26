/**
 * Things that happen to an email without your app asking: it bounces, the recipient marks it as spam, opens it, clicks
 * a link. Each one lands on a real email in the fake (the last one sent, or the last one to an address you name), moves
 * its status along, and sends the Resend webhook for it.
 */
import { DOT, type FakeApp, type Lk, type Trigger } from "../../define-app.js";
import { internalCall, isInternal, plural, currentLk, type EmulatorParts } from "../kit.js";
import { fire, type EmailEvent } from "./emails.js";
import { lastRecipient } from "./panels.js";
import { db } from "./store.js";
import { bareEmail, fail, notFound, people, problem, shortSubject } from "./util.js";

let router: FakeApp | null = null;

const sentTo = (n: number) => (n ? ` Sent to ${plural(n, "address", "addresses")}.` : " Nothing was sent: no webhook was created with POST /webhooks and no address is set in Webhooks.");

const hint = (lk: Lk<any>) => `Resend${DOT}${lastRecipient(lk) ?? "no emails sent yet"}`;

const VERBS: Record<string, string> = {
  bounced: "bounced",
  complained: "was marked as spam",
  opened: "was opened",
  clicked: "had a link clicked",
  delivery_delayed: "was delayed on its way",
  failed: "failed to send",
};

function make(type: Exclude<EmailEvent, "sent" | "delivered" | "scheduled" | "suppressed">, label: string): Trigger<any> {
  return {
    id: `email.${type}`,
    label,
    hint,
    async run(lk, params) {
      const r = await internalCall(router!, lk, "POST", "/__lookalyke/event", { json: { type, to: params.to, link: params.link } });
      if (r.status !== 200) throw new Error(r.json?.message ?? `Resend answered ${r.status}`);
      const { subject, to } = r.json as { subject: string; to: string[] };
      return { message: `The email "${shortSubject(subject)}" to ${people(to)} ${VERBS[type]}.${sentTo(r.sent)}` };
    },
  };
}

export const resendTriggers = {
  attach(app: FakeApp) {
    router = app;
  },
  /** The route the triggers call. It is reachable only from inside Lookalyke. */
  extend({ app, store }: EmulatorParts) {
    app.post("/__lookalyke/event", async (c: any) => {
      const lk = currentLk();
      if (!lk || !isInternal(lk)) return fail(c, notFound("Endpoint"));
      const body = await c.req.json();
      const d = db(store);
      const want = typeof body.to === "string" && body.to ? bareEmail(body.to).toLowerCase() : null;
      const candidates = [...d.emails.all()].reverse().filter((m) => m.status !== "scheduled" && m.status !== "canceled" && (!want || [...m.to, ...m.cc, ...m.bcc].some((a) => bareEmail(a).toLowerCase() === want)));
      const m = candidates[0];
      if (!m) return fail(c, problem(404, "not_found", want ? `No email was sent to ${want}.` : "No email has been sent yet. Send one first, then try again."));
      if (body.type === "bounced" && m.status === "bounced") return fail(c, problem(422, "validation_error", `The email "${shortSubject(m.subject)}" to ${people(m.to)} already bounced.`));
      fire(lk, d, m.id, body.type as EmailEvent, { link: typeof body.link === "string" ? body.link : undefined });
      return c.json({ id: m.uuid, subject: m.subject, to: m.to });
    });
  },
  list: [
    make("bounced", "An email bounces"),
    make("complained", "A recipient marks an email as spam"),
    make("opened", "A recipient opens an email"),
    make("clicked", "A recipient clicks a link"),
    make("delivery_delayed", "An email's delivery is delayed"),
    make("failed", "An email fails to send"),
  ] satisfies Trigger<any>[],
};
