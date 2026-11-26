import { defineApp, DOT, lkOf, type Lk, type Note, type Trigger } from "../../define-app.js";
import { mountAddresses } from "./addresses.js";
import { EVENT_TYPES, emitMailEvent, signLob } from "./hooks.js";
import { advance, formatMail, mailLabel, mountMail, nextStep } from "./mail.js";
import { lobData, seedBusySpringWeek } from "./seed.js";
import { freshState, type LobState, type MailRec } from "./state.js";
import { lobError, pipelineError, rateHeaders } from "./util.js";
import { mountVerify } from "./verify.js";

/**
 * Lob: print and mail. Addresses (an address book), US address verification (Lob's test-mode magic values), postcards
 * and letters with Lob's validation, cancellation window, idempotency keys, and tracking events that arrive one scan
 * at a time (a trigger) with signed webhooks.
 *
 * Auth is Lob's own: HTTP Basic, the API key as the user name and an empty password. The official TypeScript SDK
 * (`@lob/lob-typescript-sdk`) works with only a base path and the key changed:
 *
 *   new PostcardsApi(new Configuration({ username: "<the key>", basePath: "<address>/lob/v1" }))
 */

/** The postcard or letter a trigger acts on: the one asked for, or the newest one still on its way. */
function waiting(lk: Lk<LobState>, kind: MailRec["kind"], id?: string): MailRec | undefined {
  const pool = lk.state.mail.filter((m) => m.kind === kind && !m.deleted && (id ? m.id === id : nextStep(m) !== null));
  return pool.sort((a, b) => b.createdAt - a.createdAt)[0];
}

function deliverTrigger(kind: MailRec["kind"]): Trigger<LobState> {
  const noun = kind;
  return {
    id: `${kind}.advance`,
    label: kind === "postcard" ? "A postcard is delivered" : "A letter is delivered",
    hint: (lk) => {
      const m = waiting(lk, kind);
      const step = m ? nextStep(m) : null;
      return m && step ? `Lob${DOT}${mailLabel(lk, m)}, next scan: ${step.name}` : `Lob${DOT}no ${noun} is waiting for a scan`;
    },
    run: (lk, params) => {
      const m = waiting(lk, kind, params.id);
      if (!m) return { message: params.id ? `There is no ${noun} ${params.id}.` : `Your app hasn't mailed any ${noun}s that are still on their way, so there is nothing to deliver.` };
      const label = mailLabel(lk, m);
      const done = advance(lk, m);
      if (!done) return { message: `The ${label} has already been delivered.` };
      const left = 4 - m.events.length;
      const sent = emitMailEvent(lk, m, done.step.event, formatMail(lk, m), `Told your app the ${label} is ${done.step.name.toLowerCase()}`);
      const where = sent.length ? `Sent ${m.kind}.${done.step.event} to your app.` : "No webhook address is set, so your app was not told. Set \u201cWebhooks go to\u201d in Setup.";
      return { message: `The ${label} now shows \u201c${done.step.name}\u201d (scan ${m.events.length} of 4${left ? `, ${left} more to go` : ", delivered"}). ${where}` };
    },
  };
}

export default defineApp<LobState>({
  id: "lob",
  name: "Lob",
  path: "/lob",
  category: "Print and mail",
  auth: [{ kind: "basic-user" }],
  error: (status, message) => pipelineError(status, message),
  state: freshState,
  settings: () => ({ cancellationWindowMinutes: 5, defaultUseType: null }),
  events: EVENT_TYPES,

  routes(app) {
    app.use("*", async (c, next) => {
      await next();
      for (const [k, v] of Object.entries(rateHeaders(lkOf<LobState>(c)))) c.res.headers.set(k, v);
    });
    mountAddresses(app);
    mountVerify(app);
    mountMail(app, "postcard");
    mountMail(app, "letter");
    app.all("*", (c) => {
      const lk = lkOf<LobState>(c);
      const path = new URL(c.req.url).pathname;
      lk.note({ sentence: `Your app asked Lob for something this fake doesn't have (${c.req.method} ${path})`, title: "Unknown Lob request", attention: true });
      return lobError(404, "Unrecognized request URL. Please see https://lob.com/docs or email us at support@lob.com.", "unrecognized_endpoint");
    });
  },

  /** Lob-Signature: hex HMAC-SHA256("<timestamp>.<body>", secret), with the timestamp in Lob-Signature-Timestamp. */
  sign: ({ secret, body, timestamp }) => signLob({ secret, body, timestamp }),

  triggers: [deliverTrigger("postcard"), deliverTrigger("letter")],

  seeds: { "busy-spring-week": seedBusySpringWeek },

  data: lobData,

  describe({ method, path, status }): Note | void {
    const about = /postcards/.test(path) ? "postcards" : /letters/.test(path) ? "letters" : /addresses/.test(path) ? "addresses" : /verifications/.test(path) ? "address checks" : "Lob";
    return {
      sentence: status >= 400 ? `Lob turned down a request about ${about} (${status})` : `Your app asked Lob about ${about}`,
      title: `${method === "GET" ? "Read" : method === "POST" ? "Make" : method === "DELETE" ? "Remove" : "Change"} ${about}`.slice(0, 60),
    };
  },

  notes: [
    "The official SDK takes a base path: new Configuration({ username: <key>, basePath: \"<address>/lob/v1\" }). With curl: curl <address>/lob/v1/addresses -u <key>: (the address you copy from Connect already ends in /lob; add /v1 for the SDK and curl).",
    "Every fake key behaves like a Lob test key. Like Lob's test mode, a new postcard or letter has NO tracking events: \u201cA postcard is delivered\u201d adds them one scan at a time (In Transit, In Local Area, Processed for Delivery, Delivered) and sends each one's webhook.",
    "US verification copies test mode: primary_line \"deliverable\", \"residential house\", \"po box\", \"missing unit\", \"undeliverable no match\" and the other documented values give Lob's canned answers. Any other street answers undeliverable with a line telling you which values to use, exactly as Lob's test keys do. Addresses are upper-cased but not corrected (no ZIP+4).",
    "Webhooks: Lob-Signature is hex HMAC-SHA256 of \"<timestamp>.<raw body>\" with the sandbox's signing secret; Lob-Signature-Timestamp is in milliseconds. Lob has no webhooks API, so events go to the sandbox's \u201cWebhooks go to\u201d address. postcard.created and postcard.deleted are sent as they happen; scans are sent by the trigger.",
    "Asset links (url, thumbnails) have Lob's exact shape on lob-assets.com because the SDK refuses any other host, but no file lives there: the fake does not render your HTML. Merge variables and artwork are stored, not rendered. Template ids are accepted without being checked.",
    "A piece can be canceled for 5 minutes after it is made, or until its send_date if you scheduled it (setting: cancellationWindowMinutes); after that, or once it has a scan, cancel answers 422 not_deletable. use_type is required, as on a fresh Lob account (setting defaultUseType supplies one).",
    "Not built: self mailers, checks, templates, campaigns, international verification, autocomplete, billing groups.",
  ],
});
