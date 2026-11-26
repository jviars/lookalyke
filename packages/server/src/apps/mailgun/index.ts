import { defineApp, lkOf, type SignArgs } from "../../define-app.js";
import { registerDomains } from "./domains.js";
import { describeMailgun } from "./describe.js";
import { MG_EVENTS } from "./events.js";
import { registerMessages } from "./messages.js";
import { mailgunData, mailgunInbox } from "./panels.js";
import { registerReading } from "./reading.js";
import { registerRoutes } from "./routing.js";
import { busySpringWeek, cardTrouble } from "./seed.js";
import { freshState, type MailgunState } from "./state.js";
import { registerSuppressions } from "./suppressions.js";
import { mailgunTriggers } from "./triggers.js";
import { pipelineError, problemBody } from "./util.js";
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
 * Mailgun: sending (form-encoded or multipart, and raw MIME), the events log, domains, bounce, complaint and unsubscribe
 * lists, routes, webhooks, statistics and address validation. Use `mailgun.js` with `url: "<address>/mailgun"`, the user
 * name `api` and the sandbox's key.
 *
 * Records are plain JSON in the app's state. A domain you send through is made the first time you use it.
 */
export default defineApp<MailgunState>({
  id: "mailgun",
  name: "Mailgun",
  path: "/mailgun",
  category: "Email",
  auth: [{ kind: "basic-pass" }],
  error: (status, message) => pipelineError(status, message),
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
          return pipelineError(401, "Forbidden");
        }
      }
      await next();
    });
    mailgunTriggers.extend(app);
    registerMessages(app);
    registerDomains(app);
    registerReading(app);
    registerSuppressions(app);
    registerRoutes(app);
    registerWebhooks(app);
    app.all("*", (c) => {
      lkOf<MailgunState>(c).note({ sentence: `Your app asked Mailgun for something this fake does not have (${c.req.method} ${new URL(c.req.url).pathname})`, title: "Unknown Mailgun request", attention: true, why: { text: "This route is not part of the Mailgun fake yet, so it answered 404.", linkLabel: "See what is covered", to: "/services/mailgun" } });
      return problemBody(c, 404, "Not Found");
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
    "Point mailgun.js at this fake with `new Mailgun(FormData).client({ username: \"api\", key: <the sandbox's key>, url: \"<address>/mailgun\" })`. The user name must be `api`; a wrong key, or no key, answers 401 with the body `Forbidden`, as Mailgun does.",
    "A sending domain is made the first time you send through it (any domain name works: nothing has to be created or verified first). Domains you create with `POST /v4/domains` start `unverified` until `PUT /v4/domains/:name/verify`, which verifies them at once. Both `/v3/domains` and `/v4/domains` answer.",
    "Every message lands in the test inbox with its rendered HTML and text, and each recipient gets events: `accepted`, then `delivered`. Mailgun has no test addresses, so this fake adds three: a recipient named `bounced` bounces (a permanent failure), `complained` is delivered and then marked as spam, `delayed` fails temporarily. Use Triggers for opened, clicked and unsubscribed.",
    "Bounces, complaints and unsubscribes put the address on the domain's suppression list, and Mailgun does not deliver to an address on a list (a `failed` event with reason `suppress-bounce`, `suppress-complaint` or `suppress-unsubscribe`). Sending with `o:testmode=yes` accepts the message and delivers nothing.",
    "Webhooks: `POST /v3/domains/:domain/webhooks` with an id (delivered, permanent_fail, ...) and a url, or set Webhooks in Lookalyke to get every event. The body is `{ signature: { timestamp, token, signature }, \"event-data\": {...} }`; `signature` is the hex HMAC-SHA256 of `timestamp + token`, keyed with the webhook signing key shown in Connect.",
    "Routes (inbound mail rules) are stored and matched (`/v3/routes/match`) but never fire: this fake does not receive mail. Statistics are counted from the events log. Address validation judges the address by how it looks and never looks anything up.",
    "Not covered: templates, mailing lists, tags, credentials, IPs and IP pools, subaccounts, the Logs and Metrics APIs, and v4 webhooks. They answer 404 and Activity marks the request. `o:deliverytime` is accepted but the message goes out at once.",
  ],
});
