import resendPlugin from "@emulators/resend";
import { defineApp, type Lk } from "../../define-app.js";
import { emulateState } from "../../emulate-adapter.js";
import { mountPlugin, currentLk } from "../kit.js";
import { registerDomains, registerGate, registerKeys, registerWebhooks } from "./account.js";
import { registerBroadcasts, registerContacts, registerSegments } from "./audience.js";
import { describeResend } from "./describe.js";
import { registerEmails } from "./emails.js";
import { RESEND_EVENTS, signResend } from "./events.js";
import { resendData, resendInbox, savedEmails } from "./panels.js";
import { busySpringWeek, cardTrouble } from "./seed.js";
import { resendTriggers } from "./triggers.js";
import { errorBody, fail, notFound, pipelineError, RATE_HEADERS } from "./util.js";

const state = () => ({ ...emulateState() });
export type ResendState = ReturnType<typeof state>;

/** What the plugin calls its own errors (an unknown path, a crash), in Resend's format. */
function formatError(err: unknown, _c: unknown, status: number): Response {
  const lk = currentLk();
  if (status === 404) {
    lk?.note({ sentence: "Your app asked Resend for something this fake does not have", title: "Unknown Resend request", attention: true, why: { text: "This route is not part of the Resend fake yet, so it answered 404.", linkLabel: "See what is covered", to: "/services/resend" } });
    return Response.json(errorBody({ status: 404, name: "not_found", message: "The requested endpoint does not exist." }), { status: 404, headers: RATE_HEADERS });
  }
  const message = err instanceof Error ? err.message : "An unexpected error occurred.";
  return Response.json(errorBody({ status: status >= 400 ? status : 500, name: status === 405 ? "method_not_allowed" : status < 500 ? "validation_error" : "application_error", message }), { status: status >= 400 ? status : 500, headers: RATE_HEADERS });
}

const day = (ms: number) => new Date(ms).toISOString().slice(0, 10);

/**
 * Resend: sending (single and batch, scheduled, with attachments, tags and idempotency keys), email status and events,
 * domains, API keys, segments and contacts, broadcasts, and webhooks, answered by emulate's Resend plugin and kept per
 * sandbox. Use the `resend` SDK with `RESEND_BASE_URL=<address>/resend` (or `new Resend(key, { baseUrl })`) and the
 * sandbox's key as the API key.
 *
 * What Lookalyke adds: the email timeline and Resend's test addresses, webhooks (created with `POST /webhooks`, signed
 * like Svix), scheduled emails, broadcasts, working API keys, the test inbox, and the "An email bounces" trigger.
 */
export default defineApp<ResendState>({
  id: "resend",
  name: "Resend",
  path: "/resend",
  category: "Email",
  auth: [{ kind: "bearer" }],
  error: (status, message, c) => pipelineError(status, message, c),
  state,
  sign: signResend,
  describe: describeResend,
  events: RESEND_EVENTS,
  routes(app) {
    mountPlugin(app, {
      plugin: { ...resendPlugin, formatError },
      rateLimit: false,
      extend: (parts) => {
        // Order matters: what is registered first answers first, so these take the place of the plugin's own routes.
        registerGate(parts);
        resendTriggers.extend(parts);
        registerEmails(parts);
        registerDomains(parts);
        registerKeys(parts);
        registerWebhooks(parts);
        registerSegments(parts);
        registerContacts(parts);
        registerBroadcasts(parts);
        // The plugin's own HTML inbox pages are not part of Resend's API.
        const gone = (c: any) => fail(c, notFound("Endpoint"));
        parts.app.get("/inbox", gone);
        parts.app.get("/inbox/:id", gone);
      },
      around: async (req, lk: Lk<any>, run) => {
        const res = await run(req);
        const out = new Response(res.body, res);
        for (const [k, v] of Object.entries(RATE_HEADERS)) if (!out.headers.has(k)) out.headers.set(k, v);
        const path = new URL(req.url).pathname;
        if (req.method === "POST" && (path === "/emails" || path === "/emails/batch")) {
          // How many emails this sandbox sent today and this month, the way Resend's quota headers show it.
          const now = lk.now();
          const mine = savedEmails(lk);
          out.headers.set("x-resend-daily-quota", String(mine.filter((m) => day(Date.parse(m.created_at)) === day(now)).length));
          out.headers.set("x-resend-monthly-quota", String(mine.filter((m) => Date.parse(m.created_at) > now - 30 * 86_400_000).length));
        }
        return out;
      },
    });
    resendTriggers.attach(app);
  },
  triggers: resendTriggers.list,
  seeds: {
    "busy-spring-week": busySpringWeek,
    "card-trouble": cardTrouble,
  },
  inbox: resendInbox,
  data: resendData,
  notes: [
    "Point the `resend` SDK at this fake with the environment variable `RESEND_BASE_URL=<address>/resend` (the SDK reads it), or `new Resend(key, { baseUrl: \"<address>/resend\" })`. The API key is the sandbox's secret key. Any `from` address works: nothing has to be verified first.",
    "Every email lands in the test inbox with its rendered HTML and text, and gets a timeline: sent, then delivered. Resend's test addresses decide how one ends: `delivered@resend.dev`, `bounced@resend.dev` (email.bounced), `complained@resend.dev` (email.complained), `suppressed@resend.dev` (email.suppressed); a `+label` after the name is fine. Use Triggers for the rest (opened, clicked, delayed, failed).",
    "Webhooks: create them with `POST /webhooks` (each has its own `whsec_` signing secret), or set Webhooks in Lookalyke to get every event. They are signed like Svix (`svix-id`, `svix-timestamp`, `svix-signature`): `new Webhook(secret).verify(rawBody, headers)` or `resend.webhooks.verify` accepts them.",
    "Scheduled emails (`scheduled_at`, ISO or `in 1 hour`) go out when their time comes, checked on your next request to Resend; nothing runs on a timer. Broadcasts scheduled for later work the same way.",
    "Domains are created as `not_started` with DNS records; `POST /domains/:id/verify` verifies them at once. Sending is not checked against your domains. API keys made with `POST /api-keys` work against this sandbox until deleted; a `sending_access` key can only send email.",
    "Rate-limit headers (`ratelimit-limit`, `ratelimit-remaining`, `ratelimit-reset`) and the quota headers show Resend's shape but are never enforced: use Break things for a 429.",
    "Not covered: templates, topics, suppressions, automations and events, inboxes, received email, logs, and email metrics. They answer 404 `not_found`, and Activity marks the request. Attachments keep their contents only when small.",
  ],
});
