import { createHmac } from "node:crypto";
import { defineApp, DOT, lkOf } from "../../define-app.js";
import { createPhonePanel, ensurePhone, findPhone, seedBusySpringWeek, toE164 } from "../twilio/phones.js";
import { hasListener, mountMessages, prep, receiveReply, recordSeeded } from "./messages.js";
import { mountMisc } from "./misc.js";
import { BUSINESS_DISPLAY, boot, freshState, type QuoState } from "./state.js";
import { clip, pipelineError, quoError } from "./util.js";

const DEFAULT_REPLY = "Running 10 minutes late";

const phones = createPhonePanel<QuoState>({ businessNumber: BUSINESS_DISPLAY, prep, receive: receiveReply });

/**
 * Quo (formerly OpenPhone), API v1: texts with their life (queued, sent, delivered or undelivered), the customer's
 * replies as message.received webhooks, contacts, phone numbers, and the webhooks your app registers. The customer's
 * phone is the dashboard panel.
 *
 * Auth is Quo's own: the key goes in the Authorization header, bare. Webhooks carry an `openphone-signature` header:
 * hmac;1;<timestamp ms>;<base64 HMAC-SHA256 of "<timestamp>.<body>">, keyed with the base64-decoded signing key.
 */
export default defineApp<QuoState>({
  id: "quo",
  name: "Quo",
  path: "/quo",
  category: "Texting and calls",
  auth: [{ kind: "raw-authorization" }],
  error: (status, message) => pipelineError(status, message),
  state: freshState,
  events: ["message.received", "message.delivered"],

  // A customer's photo has a public address, like Quo's media links: the sandbox is named in the address itself.
  open: {
    match: (method, path) => method === "GET" && /^\/media\/[^/]+\/[^/]+\/[^/]+$/.test(path),
    sandboxId: ({ path, sandboxes }) => sandboxes.find((s) => s.id === path.split("/")[2])?.id ?? null,
  },

  routes(app) {
    mountMessages(app);
    mountMisc(app);
    app.all("*", (c) => {
      const lk = lkOf<QuoState>(c);
      lk.note({ sentence: `Your app asked Quo for something this fake doesn't have (${c.req.method} ${new URL(c.req.url).pathname})`, title: "Unknown Quo request", attention: true });
      return quoError(404, `Route ${c.req.method}:${new URL(c.req.url).pathname} not found`);
    });
  },

  /** openphone-signature: hmac;1;<ms>;<base64 HMAC-SHA256("<ms>.<body>") with the base64-decoded signing key>. */
  sign({ secret, body }) {
    const key = Buffer.from(secret.replace(/^whsec_/, ""), "base64");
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
        const where = hasListener(lk, "message.received") ? "Sent message.received to your app." : "No webhook address is set, so your app was not told. Set \u201cWebhooks go to\u201d in Connect, or register one with POST /v1/webhooks/messages.";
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
    "Errors use Quo's format: message, code, status, docs and title. Texting someone who replied STOP is 400 with code 0201400 (User Opted Out); a number outside the US and Canada is 403 with code 0203403.",
    "A text answers 202 queued, then moves to sent and delivered a moment later (set LOOKALYKE_TEXT_DELAY_SCALE=0 to make it instant). Quo announces the outcome with a single message.delivered event; an undelivered text sends it too, with status undelivered.",
    "The sandbox's \u201cWebhooks go to\u201d address and every webhook your app registers with POST /v1/webhooks/messages each get the event, signed with their own key (openphone-signature; the key is base64). This fake signs the legacy way; the newer webhook-id / webhook-timestamp / webhook-signature headers are not sent.",
    "The phone's \u201cnext text\u201d setting decides how ONE text ends: delivered, undelivered, or stuck as queued. A text to a number nobody has added puts that number on the customer's-phone panel, so you can see it arrive.",
    "Sending media is not part of Quo's API, so only a customer's photo has media. Its address needs no key, like Quo's media links.",
    "Calls are not simulated: the call list is empty and the call webhooks you register never fire. Conversations, tasks, call summaries and transcripts are not built.",
  ],
});
