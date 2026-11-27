import { defineApp, lkOf, type SignArgs } from "../../define-app.js";
import { registerDomains } from "./domains.js";
import { describeMailgun } from "./describe.js";
import { MG_EVENTS } from "./events.js";
import { registerLogs } from "./logs.js";
import { registerMessages } from "./messages.js";
import { mailgunData, mailgunInbox } from "./panels.js";
import { registerReading } from "./reading.js";
import { registerRoutes } from "./routing.js";
import { busySpringWeek, cardTrouble } from "./seed.js";
import { freshState, type MailgunState } from "./state.js";
import { registerSuppressions } from "./suppressions.js";
import { mailgunTriggers } from "./triggers.js";
import { noSuchPath, pathOf, pipelineError, unauthorized } from "./util.js";
import { registerWebhooks } from "./webhooks.js";

/**
 * Mailgun does not put its webhook signature in a header: it goes inside the JSON body, as
 * `signature: { timestamp, token, signature }` where `signature` is the hex HMAC-SHA256 of `timestamp + token` keyed with
 * the account's webhook signing key (events.ts makes it when the event is queued). So there is nothing for a header to carry.
 */
function signMailgun(_args: SignArgs): Record<string, string> {
  return {};
}

/**
 * Mailgun: sending (form-encoded or multipart, and raw MIME), the Logs API, domains, bounce, complaint and unsubscribe
 * lists, routes, webhooks and address validation, plus the events log and statistics, which Mailgun has deprecated (in
 * favour of Logs and Metrics) but still serves. Use `mailgun.js` with `url: "<address>/mailgun"`, the user name `api` and
 * the sandbox's key.
 *
 * Records are plain JSON in the app's state. A domain you send through is made the first time you use it.
 */
export default defineApp<MailgunState>({
  id: "mailgun",
  name: "Mailgun",
  path: "/mailgun",
  category: "Email",
  auth: [{ kind: "basic-pass" }],
  // A refused key has a different body on different paths (util.ts), so the answer needs the request.
  error: (status, message, c) => pipelineError(status, message, c),
  state: freshState,
  sign: signMailgun,
  describe: describeMailgun,
  events: MG_EVENTS,
  routes(app) {
    // Mailgun's user name is always `api`; the password is the key.
    app.use("*", async (c, next) => {
      const m = /^Basic\s+(.+)$/i.exec(c.req.header("authorization") ?? "");
      if (m) {
        const decoded = Buffer.from(m[1]!, "base64").toString("utf8");
        const user = decoded.slice(0, Math.max(0, decoded.indexOf(":")));
        if (user !== "api") {
          lkOf<MailgunState>(c).note({ sentence: "Mailgun turned away a request: its user name was not `api`", why: { text: `Mailgun's user name is always api (not "${user.slice(0, 20)}"); the password is the sandbox's key.`, linkLabel: "See Connect", to: "/services/mailgun" }, attention: true });
          return unauthorized(pathOf(c), true);
        }
      }
      await next();
    });
    mailgunTriggers.extend(app);
    registerMessages(app);
    registerDomains(app);
    registerReading(app);
    registerLogs(app);
    registerSuppressions(app);
    registerRoutes(app);
    registerWebhooks(app);
    app.all("*", (c) => {
      lkOf<MailgunState>(c).note({ sentence: `Your app asked Mailgun for something this fake does not have (${c.req.method} ${new URL(c.req.url).pathname})`, title: "Unknown Mailgun request", attention: true, why: { text: "This route is not part of the Mailgun fake yet, so it answered 404.", linkLabel: "See what is covered", to: "/services/mailgun" } });
      // Mailgun answers a path it doesn't have with its router's plain "404 page not found", not a JSON error.
      return noSuchPath();
    });
    mailgunTriggers.attach(app);
  },
  triggers: mailgunTriggers.list,
  seeds: {
    "busy-spring-week": busySpringWeek,
    "card-trouble": cardTrouble,
  },
  inbox: mailgunInbox,
  data: mailgunData,
  notes: [
    "Point mailgun.js at this fake with `new Mailgun(FormData).client({ username: \"api\", key: <the sandbox's key>, url: \"<address>/mailgun\" })`. The user name must be `api`. A wrong key, or no key, answers 401, with the body Mailgun gives on that path: the plain word `Forbidden` when sending (and reading a stored message), `{\"Error\":\"unauthorized\"}` on a domain's events, stats and bounce, complaint and unsubscribe lists (and anywhere, when there is no Authorization header at all), and `{\"message\":\"Invalid private key\"}` on the rest.",
    "A sending domain is made the first time you send through it (any domain name works: nothing has to be created or verified first). Domains you create with `POST /v4/domains` start `unverified` until `PUT /v4/domains/:name/verify`, which verifies them at once. Both `/v3/domains` and `/v4/domains` answer.",
    "Every message lands in the test inbox with its rendered HTML and text, and each recipient gets events: `accepted`, then `delivered`. Mailgun has no test addresses, so this fake adds three: a recipient named `bounced` bounces (a permanent failure), `complained` is delivered and then marked as spam, `delayed` fails temporarily. Use Triggers for opened, clicked and unsubscribed.",
    "Bounces, complaints and unsubscribes put the address on the domain's suppression list, and Mailgun does not deliver to an address on a list (a `failed` event with reason `suppress-bounce`, `suppress-complaint` or `suppress-unsubscribe`). Sending with `o:testmode=yes` accepts the message and delivers nothing.",
    "Webhooks: `POST /v3/domains/:domain/webhooks` with an id (delivered, permanent_fail, ...) and a url, or set Webhooks in Lookalyke to get every event. The body is `{ signature: { timestamp, token, signature }, \"event-data\": {...} }`, and `event-data` carries `account.id` and `domain.name` beside the event; `signature` is the hex HMAC-SHA256 of `timestamp + token`, keyed with the webhook signing key shown in Connect.",
    "Reading what happened: `POST /v1/analytics/logs` (mailgun.js `mg.logs.list`) reads every domain's events, with `start`, `end` or `duration`, `events`, `filter` (by domain, event, recipient, recipient_domain, from, to, subject, message_id, tag, severity and a few more; `=`, `!=`, `contains`, `not contains`), and `pagination` (sort, limit up to 100, and the page tokens it hands back). `metric_events` is ignored. Mailgun has deprecated the older `GET /v3/:domain/events` (in favour of Logs) and `GET /v3/[:domain/]stats/total` (in favour of Metrics); both still answer here, as they do at Mailgun. The Metrics API (`/v1/analytics/metrics`) is not built.",
    "Routes (inbound mail rules) are stored and matched (`/v3/routes/match`) but never fire: this fake does not receive mail. Statistics are counted from the events log. Address validation judges the address by how it looks and never looks anything up (a mistyped well-known domain gets `did_you_mean`).",
    "A message can go to at most 1,000 recipients (to, cc and bcc together), as with Mailgun's batch sending; more is 400. A domain's `message_ttl` (three days unless you set it) and `encrypt_incoming_message` are kept and shown but change nothing.",
    "Not covered: templates, mailing lists, tags, credentials, IPs and IP pools, subaccounts, the Metrics API, account-level webhooks (`/v1/webhooks`) and v4 webhooks. They answer 404 (the plain text `404 page not found`, as Mailgun does for a path it doesn't have) and Activity marks the request. `o:deliverytime` is accepted but the message goes out at once.",
  ],
});
