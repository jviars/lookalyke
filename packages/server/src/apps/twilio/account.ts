/** The account itself, the phone numbers on it, and calls (kept small: a call is queued, rings, and completes). */
import { json, lkOf, readBody, type FakeApp, type Lk } from "../../define-app.js";
import { magicCallFrom, magicCallTo, magicPurchase, MAGIC_SENDER } from "./magic.js";
import { displayNumber, toE164 } from "./phones.js";
import { newNumber, type CallRec, type NumRec, type TwilioState } from "./state.js";
import { accountSid, API_VERSION, isHttpUrl, listPage, newSid, notFound, param, rfc2822, twilioError } from "./util.js";
import { prep } from "./messages.js";

const ACCT = `/${API_VERSION}/Accounts/:sid`;
const stripJson = (s: string) => s.replace(/\.json$/i, "");
const base = (lk: Lk<TwilioState>) => `/${API_VERSION}/Accounts/${accountSid(lk)}`;

/* ---------- the account ---------- */

function formatAccount(lk: Lk<TwilioState>) {
  const acct = accountSid(lk);
  const b = base(lk);
  const sub = (name: string) => `${b}/${name}.json`;
  return {
    // The real account shows its auth token here. A sandbox never repeats its secret key in an answer.
    auth_token: null,
    date_created: rfc2822(lk.state.createdAt),
    date_updated: rfc2822(lk.state.createdAt),
    friendly_name: `Lookalyke ${lk.sandbox.name}`,
    owner_account_sid: acct,
    sid: acct,
    status: "active",
    subresource_uris: {
      addresses: sub("Addresses"),
      applications: sub("Applications"),
      available_phone_numbers: sub("AvailablePhoneNumbers"),
      balance: sub("Balance"),
      calls: sub("Calls"),
      incoming_phone_numbers: sub("IncomingPhoneNumbers"),
      keys: sub("Keys"),
      messages: sub("Messages"),
      notifications: sub("Notifications"),
      outgoing_caller_ids: sub("OutgoingCallerIds"),
      recordings: sub("Recordings"),
      usage: `${b}/Usage.json`,
    },
    type: "Full",
    uri: `${b}.json`,
  };
}

/* ---------- phone numbers ---------- */

function formatNumber(lk: Lk<TwilioState>, n: NumRec) {
  return {
    account_sid: accountSid(lk),
    address_requirements: "none",
    address_sid: null,
    api_version: API_VERSION,
    beta: false,
    bundle_sid: null,
    capabilities: { fax: false, mms: true, sms: true, voice: true },
    date_created: rfc2822(n.createdAt),
    date_updated: rfc2822(n.updatedAt),
    emergency_address_sid: null,
    emergency_address_status: "unregistered",
    emergency_status: "Inactive",
    friendly_name: n.friendlyName,
    identity_sid: null,
    origin: "twilio",
    phone_number: n.phoneNumber,
    sid: n.sid,
    sms_application_sid: "",
    sms_fallback_method: "POST",
    sms_fallback_url: "",
    sms_method: n.smsMethod,
    sms_url: n.smsUrl,
    status: "in-use",
    status_callback: n.statusCallback,
    status_callback_method: "POST",
    trunk_sid: null,
    type: "local",
    uri: `${base(lk)}/IncomingPhoneNumbers/${n.sid}.json`,
    voice_application_sid: null,
    voice_caller_id_lookup: false,
    voice_fallback_method: "POST",
    voice_fallback_url: null,
    voice_method: n.voiceMethod,
    voice_receive_mode: "voice",
    voice_url: n.voiceUrl,
  };
}

function applyNumberFields(n: NumRec, b: Record<string, any>, now: number) {
  const set = (name: string, apply: (v: string) => void) => {
    const v = param(b, name);
    if (v !== undefined) apply(v);
  };
  set("FriendlyName", (v) => (n.friendlyName = v));
  set("SmsUrl", (v) => (n.smsUrl = v));
  set("SmsMethod", (v) => (n.smsMethod = v.toUpperCase()));
  set("VoiceUrl", (v) => (n.voiceUrl = v || null));
  set("VoiceMethod", (v) => (n.voiceMethod = v.toUpperCase()));
  set("StatusCallback", (v) => (n.statusCallback = v));
  n.updatedAt = now;
}

/* ---------- calls ---------- */

/** A call is queued, rings, is answered, and completes within a couple of seconds of being placed. */
function formatCall(lk: Lk<TwilioState>, c: CallRec) {
  const age = lk.now() - c.createdAt;
  const status = age < 700 ? "queued" : age < 1500 ? "ringing" : age < 2500 ? "in-progress" : "completed";
  const started = age >= 1500 ? c.createdAt + 1500 : null;
  const ended = age >= 2500 ? c.createdAt + 2500 : null;
  const n = lk.state.numbers.find((x) => x.phoneNumber === c.from);
  return {
    account_sid: accountSid(lk),
    answered_by: null,
    api_version: API_VERSION,
    caller_name: null,
    date_created: rfc2822(c.createdAt),
    date_updated: rfc2822(ended ?? started ?? c.createdAt),
    direction: "outbound-api",
    duration: ended ? "1" : null,
    end_time: ended ? rfc2822(ended) : null,
    forwarded_from: null,
    from: c.from,
    from_formatted: displayNumber(c.from),
    group_sid: null,
    parent_call_sid: null,
    phone_number_sid: n?.sid ?? null,
    price: ended ? "-0.01300" : null,
    price_unit: "USD",
    queue_time: "0",
    sid: c.sid,
    start_time: started ? rfc2822(started) : null,
    status,
    stir_verstat: null,
    subresource_uris: {
      notifications: `${base(lk)}/Calls/${c.sid}/Notifications.json`,
      recordings: `${base(lk)}/Calls/${c.sid}/Recordings.json`,
    },
    to: c.to,
    to_formatted: displayNumber(c.to),
    trunk_sid: null,
    uri: `${base(lk)}/Calls/${c.sid}.json`,
  };
}

export function mountAccount(app: FakeApp) {
  /* ---- accounts ---- */
  app.get(`/${API_VERSION}/Accounts.json`, (c) => {
    const lk = lkOf<TwilioState>(c);
    prep(lk);
    lk.note({ sentence: "Looked up the Twilio account", title: "List accounts" });
    return listPage(c, "accounts", [lk], `/${API_VERSION}/Accounts.json`, (x) => formatAccount(x));
  });

  app.get(`${ACCT}`, (c) => {
    const lk = lkOf<TwilioState>(c);
    prep(lk);
    lk.note({ sentence: "Looked up the Twilio account", title: "Check account" });
    return json(formatAccount(lk));
  });

  /* ---- phone numbers ---- */
  app.get(`${ACCT}/IncomingPhoneNumbers.json`, (c) => {
    const lk = lkOf<TwilioState>(c);
    prep(lk);
    const q = new URL(c.req.url).searchParams;
    const want = q.get("PhoneNumber");
    const wantE164 = want ? toE164(want) ?? want : null;
    const name = q.get("FriendlyName");
    const rows = lk.state.numbers.filter((n) => (!wantE164 || n.phoneNumber === wantE164) && (!name || n.friendlyName === name));
    lk.note({ sentence: `Listed the phone numbers on the account (${rows.length})`, title: "List phone numbers" });
    return listPage(c, "incoming_phone_numbers", rows, `${base(lk)}/IncomingPhoneNumbers.json`, (n) => formatNumber(lk, n));
  });

  app.post(`${ACCT}/IncomingPhoneNumbers.json`, async (c) => {
    const lk = lkOf<TwilioState>(c);
    prep(lk);
    const st = lk.state;
    const b = await readBody(c);
    const raw = param(b, "PhoneNumber");
    const area = param(b, "AreaCode");
    // Twilio's magic values for buying a number answer the same way every time (twilio.com/docs/iam/test-credentials).
    const magic = magicPurchase(raw ? (toE164(raw) ?? raw.trim()) : null, area?.trim() ?? null);
    if (magic === "ok") {
      // +15005550006 is always available. As with test credentials, nothing is kept: it can be bought again and again.
      const now = lk.now();
      const n: NumRec = { ...newNumber(lk, MAGIC_SENDER, displayNumber(MAGIC_SENDER), `bought:${MAGIC_SENDER}`, now), sid: newSid("PN") };
      applyNumberFields(n, b, now);
      lk.note({ sentence: `Bought Twilio's test number ${MAGIC_SENDER} (it is always available, and is not kept on the account)`, title: "Add test phone number" });
      return json(formatNumber(lk, n), 201);
    }
    if (magic) {
      lk.note({ sentence: `Twilio refused to add ${raw ?? `a number in area code ${area}`}: it ${magic.why}`, title: "Add phone number" });
      return twilioError(400, magic.message, magic.code);
    }
    let e164: string | null = null;
    if (raw) {
      e164 = toE164(raw);
      if (!e164) {
        lk.note({ sentence: `Twilio refused to add ${raw}: that is not a valid phone number`, title: "Add phone number" });
        return twilioError(400, `PhoneNumber ${raw} is invalid`, 21421);
      }
    } else if (area && /^\d{3}$/.test(area)) {
      // 555-01xx numbers are the fictional ones, so a bought number can never be someone's real phone.
      for (let k = 0; k < 100 && !e164; k++) {
        const candidate = `+1${area}555${String(100 + k).padStart(4, "0")}`;
        if (!st.numbers.some((n) => n.phoneNumber === candidate)) e164 = candidate;
      }
    } else {
      lk.note({ sentence: "Twilio refused to add a phone number because no PhoneNumber or AreaCode was given", title: "Add phone number" });
      return twilioError(400, "A PhoneNumber or an AreaCode is required to buy a phone number.", 21421);
    }
    if (!e164 || st.numbers.some((n) => n.phoneNumber === e164)) {
      lk.note({ sentence: `Twilio refused to add ${raw ?? area}: it is not available`, title: "Add phone number" });
      return twilioError(400, `Phone number ${raw ?? ""} is not available.`.replace("  ", " "), 21422);
    }
    const now = lk.now();
    const n: NumRec = { ...newNumber(lk, e164, displayNumber(e164), `bought:${e164}`, now), sid: newSid("PN") };
    applyNumberFields(n, b, now);
    st.numbers.push(n);
    lk.note({ sentence: `Added the phone number ${displayNumber(e164)} to the account`, title: `Add ${displayNumber(e164)}` });
    return json(formatNumber(lk, n), 201);
  });

  const numberOf = (lk: Lk<TwilioState>, file: string) => lk.state.numbers.find((n) => n.sid === stripJson(file));

  app.get(`${ACCT}/IncomingPhoneNumbers/:file`, (c) => {
    const lk = lkOf<TwilioState>(c);
    prep(lk);
    const n = numberOf(lk, c.req.param("file") ?? "");
    if (!n) {
      lk.note({ sentence: "Looked up a phone number that isn't on the account", title: "Check phone number", attention: true });
      return notFound(c);
    }
    lk.note({ sentence: `Looked at the phone number ${displayNumber(n.phoneNumber)}`, title: `Check ${displayNumber(n.phoneNumber)}` });
    return json(formatNumber(lk, n));
  });

  app.post(`${ACCT}/IncomingPhoneNumbers/:file`, async (c) => {
    const lk = lkOf<TwilioState>(c);
    prep(lk);
    const n = numberOf(lk, c.req.param("file") ?? "");
    if (!n) {
      lk.note({ sentence: "Tried to change a phone number that isn't on the account", title: "Change phone number", attention: true });
      return notFound(c);
    }
    applyNumberFields(n, await readBody(c), lk.now());
    lk.note({ sentence: `Changed the settings of ${displayNumber(n.phoneNumber)}`, title: `Change ${displayNumber(n.phoneNumber)}` });
    return json(formatNumber(lk, n));
  });

  app.delete(`${ACCT}/IncomingPhoneNumbers/:file`, (c) => {
    const lk = lkOf<TwilioState>(c);
    prep(lk);
    const n = numberOf(lk, c.req.param("file") ?? "");
    if (!n) {
      lk.note({ sentence: "Tried to release a phone number that isn't on the account", title: "Release phone number", attention: true });
      return notFound(c);
    }
    lk.state.numbers = lk.state.numbers.filter((x) => x !== n);
    lk.note({ sentence: `Released the phone number ${displayNumber(n.phoneNumber)}`, title: `Release ${displayNumber(n.phoneNumber)}` });
    return new Response(null, { status: 204 });
  });

  /* ---- calls ---- */
  app.post(`${ACCT}/Calls.json`, async (c) => {
    const lk = lkOf<TwilioState>(c);
    prep(lk);
    const st = lk.state;
    const b = await readBody(c);
    const toRaw = param(b, "To")?.trim();
    const fromRaw = param(b, "From")?.trim();
    const refuse = (code: number, message: string, sentence: string) => {
      lk.note({ sentence, title: "Call refused", attention: true });
      return twilioError(400, message, code);
    };
    if (!toRaw) return refuse(21201, "No 'To' number is specified", "Twilio refused a call because no 'To' number was given");
    const to = toE164(toRaw);
    if (!to) return refuse(21211, `The 'To' number ${toRaw} is not a valid phone number.`, `Twilio refused a call to ${toRaw}: that is not a valid phone number`);
    if (!fromRaw) return refuse(21213, "No 'From' number is specified", `Twilio refused a call to ${displayNumber(to)} because no 'From' number was given`);
    const from = toE164(fromRaw);
    // Twilio's magic numbers for calls (twilio.com/docs/iam/test-credentials): +15005550006 is a valid caller for any account.
    const magicFrom = from ? magicCallFrom(from) : null;
    if (magicFrom) return refuse(magicFrom.code, magicFrom.message, `Twilio refused a call from ${from}: it ${magicFrom.why}`);
    if (!from || (from !== MAGIC_SENDER && !st.numbers.some((n) => n.phoneNumber === from))) {
      return refuse(21210, `The source phone number provided, ${fromRaw}, is not yet verified for your account. You may only make calls from verified numbers or Twilio numbers that you own.`, `Twilio refused a call from ${fromRaw}: that number isn't on this account`);
    }
    const magicTo = magicCallTo(to);
    if (magicTo) return refuse(magicTo.code, magicTo.message, `Twilio refused a call to ${to}: it ${magicTo.why}`);
    if (!param(b, "Url") && !param(b, "Twiml") && !param(b, "ApplicationSid")) return refuse(21205, "Url parameter is required.", `Twilio refused a call to ${displayNumber(to)} because it said nothing about what to do when answered`);
    const call: CallRec = { sid: newSid("CA"), to, from, url: param(b, "Url") ?? null, statusCallback: isHttpUrl(param(b, "StatusCallback") ?? "") ? param(b, "StatusCallback")! : null, createdAt: lk.now() };
    st.calls.push(call);
    lk.note({ sentence: `Called ${displayNumber(to)}`, title: `Call ${displayNumber(to)}` });
    return json(formatCall(lk, call), 201);
  });

  app.get(`${ACCT}/Calls.json`, (c) => {
    const lk = lkOf<TwilioState>(c);
    prep(lk);
    const q = new URL(c.req.url).searchParams;
    const to = q.get("To");
    const from = q.get("From");
    const rows = lk.state.calls
      .map((x, i) => ({ x, i }))
      .filter(({ x }) => (!to || x.to === (toE164(to) ?? to)) && (!from || x.from === (toE164(from) ?? from)))
      .sort((a, b) => b.x.createdAt - a.x.createdAt || b.i - a.i)
      .map(({ x }) => x);
    lk.note({ sentence: `Listed the calls on the account (${rows.length})`, title: "List calls" });
    return listPage(c, "calls", rows, `${base(lk)}/Calls.json`, (x) => formatCall(lk, x));
  });

  app.get(`${ACCT}/Calls/:file`, (c) => {
    const lk = lkOf<TwilioState>(c);
    prep(lk);
    const call = lk.state.calls.find((x) => x.sid === stripJson(c.req.param("file") ?? ""));
    if (!call) {
      lk.note({ sentence: "Looked up a call that doesn't exist", title: "Check call", attention: true });
      return notFound(c);
    }
    const view = formatCall(lk, call);
    lk.note({ sentence: `Checked on the call to ${displayNumber(call.to)}: ${view.status}`, title: `Check call ${displayNumber(call.to)}` });
    return json(view);
  });
}
