import { createHmac } from "node:crypto";
import { defineApp, DOT, lkOf } from "../../define-app.js";
import { createPhonePanel, ensurePhone, findPhone, seedBusySpringWeek, toE164 } from "../twilio/phones.js";
import { mountCurrent } from "./current.js";
import { hasListener, mountMessages, prep, QUO_VERSION, receiveReply, recordSeeded } from "./messages.js";
import { mountMisc } from "./misc.js";
import { BUSINESS_DISPLAY, boot, freshState, type QuoState } from "./state.js";
import { clip, currentError, noSuchRoute, pipelineError, versionMessage } from "./util.js";

const DEFAULT_REPLY = "Running 10 minutes late";

const phones = createPhonePanel<QuoState>({ businessNumber: BUSINESS_DISPLAY, prep, receive: receiveReply });

/**
 * Quo (formerly OpenPhone), both APIs on one account: the current one (Quo-Api-Version 2026-03-30, paths without /v1,
 * current.ts) and the legacy v1 (paths under /v1). Texts with their life (queued, sent, delivered or undelivered), the customer's
 * replies as message.received webhooks, contacts, phone numbers, and the webhooks your app registers. The customer's
 * phone is the dashboard panel.
 *
 * Auth is Quo's own: the key goes in the Authorization header, bare. Webhooks made with the current API's POST /webhooks
 * are signed the Standard Webhooks way (webhook-id, webhook-timestamp, webhook-signature). Legacy ones, and the
 * sandbox's own address unless the `currentWebhooks` setting is on, carry `openphone-signature`:
 * hmac;1;<timestamp ms>;<base64 HMAC-SHA256 of "<timestamp>.<body>">, keyed with the base64-decoded signing key.
 * Quo is retiring legacy webhooks (quo.com/docs/webhooks/legacy-signature-validation), so the setting is the way forward; it is
 * off by default only so a sandbox that already checks openphone-signature keeps working.
 */
export default defineApp<QuoState>({
  id: "quo",
  name: "Quo",
  path: "/quo",
  category: "Texting and calls",
  auth: [{ kind: "raw-authorization" }],
  /**
   * A refusal before the fake runs (a wrong key, a turned-off app, Break things), in the body of the API that was asked.
   * api.quo.com checks the version header before the key on the current API: a request with neither is 400 about the
   * version, not 401. So a refused key on a current path that also lacks the version gets the version's answer.
   */
  error: (status, message, c) => {
    const path = new URL(c.req.url).pathname.replace(/^\/quo(?=\/|$)/, "") || "/";
    const current = !/^\/(v1|media)(\/|$)/.test(path);
    if (status === 401 && current && c.req.header("quo-api-version") !== QUO_VERSION) return currentError(400, versionMessage(QUO_VERSION), { trace: true });
    return pipelineError(status, message, path);
  },
  state: freshState,
  // Off: the sandbox's "Webhooks go to" address gets the legacy v1 event (openphone-signature). On: the 2026-03-30 event,
  // signed the Standard Webhooks way with the sandbox's signing secret, as a webhook made with POST /webhooks is.
  settings: () => ({ currentWebhooks: false }),
  events: ["message.received", "message.delivered", "message.undelivered"],

  // A customer's photo has a public address, like Quo's media links: the sandbox is named in the address itself.
  open: {
    match: (method, path) => method === "GET" && /^\/media\/[^/]+\/[^/]+\/[^/]+$/.test(path),
    sandboxId: ({ path, sandboxes }) => sandboxes.find((s) => s.id === path.split("/")[2])?.id ?? null,
  },

  routes(app) {
    mountMessages(app);
    mountMisc(app);
    mountCurrent(app);
    app.all("*", (c) => {
      const lk = lkOf<QuoState>(c);
      lk.note({ sentence: `Your app asked Quo for something this fake doesn't have (${c.req.method} ${new URL(c.req.url).pathname})`, title: "Unknown Quo request", attention: true });
      // api.quo.com answers an unknown path with its web server's page, not a JSON error.
      return noSuchRoute(c.req.method, new URL(c.req.url).pathname);
    });
  },

  /**
   * A current-API event (its apiVersion says so) is signed the Standard Webhooks way: webhook-signature is
   * v1,<base64 HMAC-SHA256("<webhook-id>.<webhook-timestamp>.<body>")> with the base64 key after `whsec_`; the
   * delivery's id is the webhook-id, the same on every retry. Anything else gets the legacy openphone-signature:
   * hmac;1;<ms>;<base64 HMAC-SHA256("<ms>.<body>") with the base64-decoded signing key>.
   */
  sign({ secret, body, payload, deliveryId, timestamp }): Record<string, string> {
    const key = Buffer.from(secret.replace(/^whsec_/, ""), "base64");
    if ((payload as { apiVersion?: unknown } | null)?.apiVersion === QUO_VERSION) {
      const signature = createHmac("sha256", key).update(`${deliveryId}.${timestamp}.${body}`).digest("base64");
      return { "webhook-id": deliveryId, "webhook-timestamp": String(timestamp), "webhook-signature": `v1,${signature}` };
    }
    const at = Date.now();
    return { "openphone-signature": `hmac;1;${at};${createHmac("sha256", key).update(`${at}.${body}`).digest("base64")}` };
  },

  phone: phones,

  triggers: [
    {
      id: "text.inbound",
      label: "A customer texts back",
      hint: (lk) => {
        const first = lk.state.phones?.[0];
        return first ? `Quo${DOT}to your business number, from ${first.name}` : `Quo${DOT}to your business number`;
      },
      async run(lk, params) {
        prep(lk);
        const st = lk.state;
        const wanted = params.from?.trim();
        const text = params.text?.trim() || DEFAULT_REPLY;
        let phone = wanted ? findPhone(st, wanted) : st.phones[0];
        if (!phone && wanted) {
          const e164 = toE164(wanted);
          if (e164) phone = ensurePhone(st, e164);
        }
        if (!phone) {
          return { message: wanted ? `No customer's phone matches \u201c${wanted}\u201d. Add it on the Quo page, or give a phone number.` : "There is no customer's phone yet. Add one on the Quo page, or pass --from <phone number>." };
        }
        const sent = await phones.send(lk, phone.id, { text });
        if (!sent) return { message: "Nothing was sent." };
        const where = hasListener(lk, "message.received") ? "Sent message.received to your app." : "No webhook address is set, so your app was not told. Set \u201cWebhooks go to\u201d in Connect, or make one with POST /webhooks.";
        return { message: `${phone.name} texted your business number: \u201c${clip(text, 60)}\u201d. ${where}` };
      },
    },
  ],

  seeds: {
    "busy-spring-week": (lk) => {
      boot(lk);
      lk.state.messages = [];
      seedBusySpringWeek(lk, lk.state, (phone, conv) => recordSeeded(lk, phone, conv));
      lk.state.messages.sort((a, b) => a.createdAt - b.createdAt);
    },
  },

  describe({ method, path, status }) {
    const about = /\/messages/.test(path) ? "texts" : /\/contacts/.test(path) ? "contacts" : /\/webhooks/.test(path) ? "webhooks" : /\/phone-numbers/.test(path) ? "phone numbers" : /\/calls/.test(path) ? "calls" : /\/users/.test(path) ? "people" : /^\/media\//.test(path) ? "a picture" : "Quo";
    const last = path.split("/").filter(Boolean).pop() ?? "";
    return {
      sentence: status >= 400 ? `Quo turned down a request about ${about} (${status})` : `Your app asked Quo about ${about}`,
      title: `${method === "GET" ? "Read" : method === "POST" ? "Create" : method === "DELETE" ? "Delete" : "Change"} ${last || about}`.slice(0, 60),
    };
  },

  notes: [
    "The key goes in the Authorization header with nothing in front of it. Quo's API lives at api.quo.com (formerly api.openphone.com): point your base URL at <address>/quo.",
    "Both of Quo's APIs answer, on the same account and texts. The current one (send Quo-Api-Version: 2026-03-30; there is no default) has paths without /v1: /phone-numbers, /phone-numbers/{id}/users, /users, /messages, /calls and /webhooks (with PATCH, /rotate and /events/test). It pages with limit (1 to 50) and after, and its errors are { title, message, docs, trace?, errors? }. A request without the version header, or with another version, is 400 \u201cUnsupported or missing Quo-Api-Version header. Supported versions: 2026-03-30\u201d, and Quo checks that before the key. GET /phone-numbers/{id} takes include=restrictions and include=businessHours (no hours are kept: enabled false, America/Los_Angeles, no schedule). The legacy v1 is everything under /v1.",
    "Webhooks made with POST /webhooks get the 2026-03-30 events ({ id, apiVersion, createdAt, type, data: { resource, context, links } }), signed the Standard Webhooks way (webhook-id, webhook-timestamp, webhook-signature; the svix library verifies them with the whsec_ key). An undelivered text is message.undelivered there, with its media and an errorCode. resourceIds narrows a webhook to some numbers; changing it to null, [] or [\"*\"] clears that. A test event (POST /webhooks/{id}/events/test) carries Quo's fixed sample ids (PN123, AC-message), not this account's.",
    "v1 errors use Quo's format: message, code, status, docs and title. The code's first two digits say which part of v1 answered (01 calls, 02 messages, 03 webhooks, 04 phone numbers, 08 contacts, 11 users): a missing contact is 0800404. Texting someone who replied STOP is 400 with code 0201400 (User Opted Out); a number outside the US and Canada is 403 with code 0203403. A refused key is 401: { error: { message, key: \"Unauthorized\", trace } } under /v1, and { title, message, docs, trace } on the current API. A path Quo doesn't have answers 404 with a small HTML page (\u201cCannot GET /nope\u201d), as api.quo.com does, not a JSON error.",
    "v1 details that are easy to miss: PATCH /v1/contacts/{id} replaces the contact (emails, phone numbers and custom fields you leave out are removed); `since` on GET /v1/messages is deprecated and behaves as createdBefore; /v1/users and /v1/contacts take maxResults up to 50 (messages and calls up to 100).",
    "A text answers 202 queued, then moves to sent and delivered a moment later (set LOOKALYKE_TEXT_DELAY_SCALE=0 to make it instant). Quo announces the outcome with a single message.delivered event; an undelivered text sends it too, with status undelivered.",
    "The sandbox's \u201cWebhooks go to\u201d address and every legacy webhook your app registers with POST /v1/webhooks/messages get the v1 event, signed with their own key (openphone-signature; the key is base64). Quo is retiring legacy webhooks. To have the sandbox's address get the 2026-03-30 event instead (signed the Standard Webhooks way with the sandbox's signing secret, whsec_ and all), turn on Quo's `currentWebhooks` setting: PUT /_lookalyke/api/apps/quo/settings with { \"patch\": { \"currentWebhooks\": true } }. It is off by default so an app that checks openphone-signature keeps working.",
    "The phone's \u201cnext text\u201d setting decides how ONE text ends: delivered, undelivered, or stuck as queued. A text to a number nobody has added puts that number on the customer's-phone panel, so you can see it arrive.",
    "Sending media is not part of Quo's API, so only a customer's photo has media. Its address needs no key, like Quo's media links.",
    "Calls are not simulated: the call list is empty, a call id is 404, and the call, contact (contact.note.created and contact.note.updated included), task and other webhooks you register never fire (except as test events). Conversations, tasks, contacts in the current API, call summaries and transcripts are not built.",
  ],
});
