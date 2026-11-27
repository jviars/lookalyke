import { createHmac } from "node:crypto";
import { defineApp, DOT, lkOf, type FakeContext } from "../../define-app.js";
import { mountAccount } from "./account.js";
import { failLastText, lastOutbound, mountMessages, prep, receiveReply, recordSeeded } from "./messages.js";
import { createPhonePanel, displayNumber, seedBusySpringWeek } from "./phones.js";
import { BUSINESS_DISPLAY, boot, freshState, type TwilioState } from "./state.js";
import { accountSid, API_VERSION, authError, notFound, pipelineError, twilioError } from "./util.js";
import { mountVerify } from "./verify.js";

/**
 * Twilio: text messages with their whole life (queued, sent, delivered or failed, status callbacks), the customer's
 * replies, STOP and START, Verify, Lookups, phone numbers, calls. The customer's phone is the dashboard panel.
 *
 * Auth is Twilio's own: HTTP Basic, the Account SID as the user name and the Auth Token (the sandbox's secret key) as
 * the password. Webhooks are signed the way Twilio does it (X-Twilio-Signature), so `twilio.validateRequest` accepts
 * them.
 */
export default defineApp<TwilioState>({
  id: "twilio",
  name: "Twilio",
  path: "/twilio",
  category: "Texting and calls",
  auth: [{ kind: "basic-pass" }],
  error: (status, message, c) => pipelineError(status, message, c),
  state: freshState,
  settings: () => ({ verifyCode: "123456" }),
  events: ["message.queued", "message.sent", "message.delivered", "message.failed", "message.undelivered", "message.received"],

  routes(app) {
    // Twilio's user name is the Account SID, and the account in the URL has to be that same account.
    app.use("*", async (c, next) => {
      const denied = checkCaller(c);
      if (denied) return denied;
      await next();
    });
    mountMessages(app);
    mountAccount(app);
    mountVerify(app);
    app.all("*", (c) => {
      const lk = lkOf<TwilioState>(c);
      lk.note({ sentence: `Your app asked Twilio for something this fake doesn't have (${c.req.method} ${new URL(c.req.url).pathname})`, title: "Unknown Twilio request", attention: true });
      return notFound(c);
    });
  },

  /**
   * X-Twilio-Signature: base64(HMAC-SHA1(auth token, full URL + each form field as name+value, names in order)).
   * The URL is signed without its #fragment: that is where Twilio's connection overrides travel (#rc=2&rp=all), it is
   * never sent to the app, and "Twilio doesn't include the fragment in the signature computation"
   * (twilio.com/docs/usage/webhooks/webhooks-connection-overrides).
   */
  sign({ secret, url, body, deliveryId }) {
    const fields = new Map<string, string[]>();
    for (const [k, v] of new URLSearchParams(body)) fields.set(k, [...(fields.get(k) ?? []), v]);
    const hash = url.indexOf("#");
    let data = hash < 0 ? url : url.slice(0, hash);
    for (const k of [...fields.keys()].sort()) data += [...new Set(fields.get(k))].sort().map((v) => k + v).join("");
    return {
      "X-Twilio-Signature": createHmac("sha1", secret).update(data, "utf8").digest("base64"),
      "I-Twilio-Idempotency-Token": deliveryId,
    };
  },

  phone: createPhonePanel<TwilioState>({ businessNumber: BUSINESS_DISPLAY, prep, receive: receiveReply }),

  triggers: [
    {
      id: "text.failed",
      label: "A text fails to deliver",
      hint: (lk) => {
        const last = lastOutbound(lk.state);
        return last ? `Twilio${DOT}the last text sent, to ${displayNumber(last.to)}` : `Twilio${DOT}the last text sent`;
      },
      run: (lk) => failLastText(lk),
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
    const about = /Messages/.test(path) ? "texts" : /Calls/.test(path) ? "calls" : /IncomingPhoneNumbers/.test(path) ? "phone numbers" : /Verif|Services/.test(path) ? "phone verification" : /PhoneNumbers/.test(path) ? "a phone lookup" : /Accounts/.test(path) ? "the account" : "Twilio";
    const last = (path.split("/").filter(Boolean).pop() ?? "").replace(/\.json$/i, "");
    return {
      sentence: status >= 400 ? `Twilio turned down a request about ${about} (${status})` : `Your app asked Twilio about ${about}`,
      title: `${method === "GET" ? "Read" : method === "POST" ? "Change" : method === "DELETE" ? "Delete" : method} ${last || about}`.slice(0, 60),
    };
  },

  notes: [
    "Twilio's SDKs have no base-URL setting. Point them at this fake with a small httpClient that rewrites api.twilio.com, verify.twilio.com and lookups.twilio.com to <address>/twilio (the tests show one).",
    "The Auth Token is the sandbox's secret key. The Account SID is AC plus 32 characters worked out from the public key (Connect shows it). A different Account SID in the URL answers 404 with error 20404.",
    "An outbound text starts queued, or accepted if a Messaging Service must pick its sender. Later status changes send signed callbacks to the request's StatusCallback and to the sandbox's address.",
    "The phone's \u201cnext text\u201d setting decides how one text ends: delivered, undelivered (error 30003), or stuck as queued. A number that replied STOP (or UNSUBSCRIBE, END, QUIT, STOPALL, REVOKE, OPTOUT or CANCEL, Twilio's default opt-out words) gets error 21610 until it replies START. The reply's webhook carries OptOutType only when the text it answers went through a Messaging Service: Twilio sends that field with Advanced Opt-Out, a Messaging Service feature.",
    "Twilio's magic test numbers answer here as they do with test credentials, for texts, calls and buying a number (+15005550006 is always a valid sender and can always be bought; buying it keeps nothing, +15005550000 is never available, area code 533 has no numbers).",
    "Webhooks are signed with the Auth Token over the URL without its #fragment (where Twilio's connection overrides go) plus the sorted form fields, so twilio.validateRequest accepts them with the URL your app was called at.",
    "A text to a number nobody has added puts that number on the customer's-phone panel, so you can see it arrive.",
    "Verify codes are 123456 (the verifyCode setting changes it). A code sent by text shows up on the customer's phone. A verification that is approved, canceled or 10 minutes old is gone, as on Twilio: fetching or changing it answers 404 with error 20404.",
    "The Account resource shows auth_token as null: a sandbox never repeats its secret key in an answer. Pricing is made up. Messaging Services are accepted by SID but not managed.",
  ],
});

/** The user name must be the Account SID (or an API key's SK sid), and an /Accounts/<sid> URL has to name this account. */
function checkCaller(c: FakeContext): Response | null {
  const lk = lkOf<TwilioState>(c);
  const acct = accountSid(lk);
  const m = /^Basic\s+(.+)$/i.exec(c.req.header("authorization") ?? "");
  let user = "";
  if (m) {
    const decoded = Buffer.from(m[1]!, "base64").toString("utf8");
    user = decoded.slice(0, Math.max(0, decoded.indexOf(":")));
  }
  if (user !== acct && !/^SK[0-9a-f]{32}$/i.test(user)) {
    lk.note({ sentence: "Twilio turned away a request: its user name wasn't this account's SID", why: { text: `Twilio's user name is the Account SID (${acct}), not the Auth Token.`, linkLabel: "See Connect", to: "/services/twilio" }, attention: true });
    return authError("user", user);
  }
  const inUrl = new RegExp(`^/${API_VERSION}/Accounts/([^/]+)`).exec(new URL(c.req.url).pathname)?.[1]?.replace(/\.json$/i, "");
  if (inUrl && inUrl !== acct) {
    lk.note({ sentence: `Twilio turned away a request for another account (${inUrl.slice(0, 10)}\u2026)`, why: { text: `The URL names account ${inUrl.slice(0, 10)}\u2026 but this sandbox's account is ${acct}.`, linkLabel: "See Connect", to: "/services/twilio" }, attention: true });
    return twilioError(404, `The requested resource ${new URL(c.req.url).pathname} was not found`, 20404);
  }
  return null;
}
