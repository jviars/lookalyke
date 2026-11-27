/**
 * Twilio Verify v2 (Services, Verifications, VerificationCheck) and Lookups v2 (phone numbers).
 *
 * The code is 123456 unless the sandbox's `verifyCode` setting says otherwise (or a CustomCode is sent). A code sent
 * by text lands on the customer's phone in the dashboard, so you can see it arrive.
 */
import { json, lkOf, readBody, type FakeApp, type Lk } from "../../define-app.js";
import { addAppText, displayNumber, ensurePhone, toE164 } from "./phones.js";
import { prep } from "./messages.js";
import type { TwilioState, VerificationRec, VerifyServiceRec } from "./state.js";
import { accountSid, iso, metaPage, newSid, notFound, param, twilioError } from "./util.js";

const MINUTES_10 = 10 * 60_000;
const MAX_SENDS = 5;
const MAX_CHECKS = 5;
const CHANNELS = ["sms", "call", "email", "whatsapp", "sna", "auto"];

const urlOf = (lk: Lk<TwilioState>, path: string) => `${lk.appUrl}${path}`;

/**
 * "Twilio deletes the verification SID once it's: expired (after 10 minutes), approved, max check attempts reached"
 * (twilio.com/docs/verify/api/verification-check), and from then on the Verification resource answers 404 with error
 * 20404 (twilio.com/docs/api/errors/20404). A canceled one is finished the same way. One that ran out of check
 * attempts keeps answering 60202 to a check here, so it is left fetchable until it expires. The record stays in the
 * sandbox either way; it just can't be fetched or changed any more.
 */
const isGone = (v: VerificationRec, now: number) => v.status !== "pending" || now - v.createdAt >= MINUTES_10;

function formatService(lk: Lk<TwilioState>, s: VerifyServiceRec) {
  const self = `/v2/Services/${s.sid}`;
  return {
    sid: s.sid,
    account_sid: accountSid(lk),
    friendly_name: s.friendlyName,
    code_length: s.codeLength,
    lookup_enabled: false,
    psd2_enabled: false,
    skip_sms_to_landlines: false,
    dtmf_input_required: false,
    tts_name: null,
    do_not_share_warning_enabled: true,
    custom_code_enabled: true,
    push: { include_date: true, apn_credential_sid: null, fcm_credential_sid: null },
    totp: { issuer: null, time_step: 30, code_length: 6, skew: 1 },
    default_template_sid: null,
    whatsapp: { msg_service_sid: null, from: null },
    passkeys: { relying_party: null, authenticator_attachment: null, discoverable_credentials: null, user_verification: null },
    verify_event_subscription_enabled: false,
    date_created: iso(s.createdAt),
    date_updated: iso(s.updatedAt),
    url: urlOf(lk, self),
    links: {
      verifications: urlOf(lk, `${self}/Verifications`),
      verification_checks: urlOf(lk, `${self}/VerificationCheck`),
      rate_limits: urlOf(lk, `${self}/RateLimits`),
      messaging_configurations: urlOf(lk, `${self}/MessagingConfigurations`),
      entities: urlOf(lk, `${self}/Entities`),
      webhooks: urlOf(lk, `${self}/Webhooks`),
    },
  };
}

function formatVerification(lk: Lk<TwilioState>, v: VerificationRec) {
  return {
    sid: v.sid,
    service_sid: v.serviceSid,
    account_sid: accountSid(lk),
    to: v.to,
    channel: v.channel,
    status: v.status,
    valid: v.status === "approved",
    lookup: { carrier: null },
    amount: null,
    payee: null,
    send_code_attempts: v.attempts.map((a) => ({ time: iso(a.time), channel: a.channel, attempt_sid: a.sid })),
    sna: null,
    date_created: iso(v.createdAt),
    date_updated: iso(v.updatedAt),
    url: urlOf(lk, `/v2/Services/${v.serviceSid}/Verifications/${v.sid}`),
  };
}

/** The code for a service: the sandbox's setting, cut or repeated to the service's code length. */
function codeFor(lk: Lk<TwilioState>, s: VerifyServiceRec, custom?: string): string {
  if (custom && /^\d{4,10}$/.test(custom)) return custom;
  const configured = String(lk.settings.verifyCode ?? "123456").replace(/\D/g, "") || "123456";
  if (configured.length === s.codeLength) return configured;
  return "1234567890123456".slice(0, s.codeLength);
}

const notEmail = (s: string) => !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s);

/** What Lookups says about a number. Anything well formed is "valid": the sandbox's 555 numbers are real to it. */
function lookup(lk: Lk<TwilioState>, raw: string, countryCode: string | null) {
  const e164 = toE164(raw) ?? (countryCode && /^(US|CA)$/i.test(countryCode) ? toE164(`+1${raw.replace(/\D/g, "")}`) : null);
  const base = { phone_number: raw, national_format: null as string | null, valid: false, validation_errors: null as string[] | null, calling_country_code: null as string | null, country_code: null as string | null };
  const extras = { caller_name: null, sim_swap: null, call_forwarding: null, line_type_intelligence: null, line_status: null, identity_match: null, reassigned_number: null, sms_pumping_risk: null, phone_number_quality_score: null, pre_fill: null };
  let out = base;
  if (e164) {
    const nanp = e164.startsWith("+1");
    out = {
      phone_number: e164,
      national_format: nanp ? displayNumber(e164) : e164,
      valid: true,
      validation_errors: null,
      calling_country_code: nanp ? "1" : null,
      country_code: nanp ? "US" : null,
    };
  } else {
    const digits = raw.replace(/\D/g, "");
    const reason = !digits ? "NOT_A_NUMBER" : digits.length < 7 ? "TOO_SHORT" : digits.length > 15 ? "TOO_LONG" : raw.trim().startsWith("+0") ? "INVALID_COUNTRY_CODE" : "NOT_A_NUMBER";
    out = { ...base, validation_errors: [reason] };
  }
  return { calling_country_code: out.calling_country_code, country_code: out.country_code, phone_number: out.phone_number, national_format: out.national_format, valid: out.valid, validation_errors: out.validation_errors, ...extras, url: urlOf(lk, `/v2/PhoneNumbers/${encodeURIComponent(out.phone_number)}`) };
}

export function mountVerify(app: FakeApp) {
  const serviceOf = (lk: Lk<TwilioState>, sid: string | undefined) => lk.state.services.find((s) => s.sid === sid);

  /* ---- services ---- */
  app.post("/v2/Services", async (c) => {
    const lk = lkOf<TwilioState>(c);
    prep(lk);
    const b = await readBody(c);
    const name = param(b, "FriendlyName")?.trim();
    if (!name) {
      lk.note({ sentence: "Twilio refused a new verification service because it had no name", title: "Create verification service", attention: true });
      return twilioError(400, "Missing required parameter FriendlyName in the request", 20001);
    }
    const length = Number(param(b, "CodeLength") ?? 6);
    if (!Number.isInteger(length) || length < 4 || length > 10) {
      lk.note({ sentence: `Twilio refused the verification service "${name}": the code length must be 4 to 10`, title: "Create verification service", attention: true });
      return twilioError(400, "Invalid parameter `CodeLength`: must be between 4 and 10", 60200);
    }
    const now = lk.now();
    const s: VerifyServiceRec = { sid: newSid("VA"), friendlyName: name, codeLength: length, createdAt: now, updatedAt: now };
    lk.state.services.push(s);
    lk.note({ sentence: `Set up the verification service \u201c${name}\u201d`, title: "Create verification service" });
    return json(formatService(lk, s), 201);
  });

  app.get("/v2/Services", (c) => {
    const lk = lkOf<TwilioState>(c);
    prep(lk);
    lk.note({ sentence: `Listed the verification services (${lk.state.services.length})`, title: "List verification services" });
    return metaPage(c, "services", lk.state.services, (s) => formatService(lk, s));
  });

  app.get("/v2/Services/:sid", (c) => {
    const lk = lkOf<TwilioState>(c);
    prep(lk);
    const s = serviceOf(lk, c.req.param("sid"));
    if (!s) {
      lk.note({ sentence: "Looked up a verification service that doesn't exist", title: "Check verification service", attention: true });
      return notFound(c);
    }
    lk.note({ sentence: `Looked at the verification service \u201c${s.friendlyName}\u201d`, title: "Check verification service" });
    return json(formatService(lk, s));
  });

  app.post("/v2/Services/:sid", async (c) => {
    const lk = lkOf<TwilioState>(c);
    prep(lk);
    const s = serviceOf(lk, c.req.param("sid"));
    if (!s) {
      lk.note({ sentence: "Tried to change a verification service that doesn't exist", title: "Change verification service", attention: true });
      return notFound(c);
    }
    const b = await readBody(c);
    const name = param(b, "FriendlyName")?.trim();
    const length = param(b, "CodeLength");
    if (name) s.friendlyName = name;
    if (length && Number.isInteger(Number(length)) && Number(length) >= 4 && Number(length) <= 10) s.codeLength = Number(length);
    s.updatedAt = lk.now();
    lk.note({ sentence: `Changed the verification service \u201c${s.friendlyName}\u201d`, title: "Change verification service" });
    return json(formatService(lk, s));
  });

  app.delete("/v2/Services/:sid", (c) => {
    const lk = lkOf<TwilioState>(c);
    prep(lk);
    const s = serviceOf(lk, c.req.param("sid"));
    if (!s) {
      lk.note({ sentence: "Tried to delete a verification service that doesn't exist", title: "Delete verification service", attention: true });
      return notFound(c);
    }
    lk.state.services = lk.state.services.filter((x) => x !== s);
    lk.state.verifications = lk.state.verifications.filter((v) => v.serviceSid !== s.sid);
    lk.note({ sentence: `Deleted the verification service \u201c${s.friendlyName}\u201d`, title: "Delete verification service" });
    return new Response(null, { status: 204 });
  });

  /* ---- send a code ---- */
  app.post("/v2/Services/:sid/Verifications", async (c) => {
    const lk = lkOf<TwilioState>(c);
    prep(lk);
    const st = lk.state;
    const s = serviceOf(lk, c.req.param("sid"));
    if (!s) {
      lk.note({ sentence: "Tried to send a verification code from a service that doesn't exist", title: "Send code", attention: true });
      return notFound(c);
    }
    const b = await readBody(c);
    const toRaw = param(b, "To")?.trim();
    const channel = (param(b, "Channel") ?? "").trim().toLowerCase();
    const refuse = (status: number, code: number, message: string, sentence: string) => {
      lk.note({ sentence, title: "Send code", attention: true });
      return twilioError(status, message, code);
    };
    if (!toRaw) return refuse(400, 20001, "Missing required parameter To in the request", "Twilio refused to send a verification code because no 'To' was given");
    if (!channel) return refuse(400, 20001, "Missing required parameter Channel in the request", `Twilio refused to send a code to ${toRaw} because no channel was given`);
    if (!CHANNELS.includes(channel)) return refuse(400, 60200, `Invalid parameter \`Channel\`: ${channel}`, `Twilio refused to send a code to ${toRaw}: "${channel}" isn't a channel`);
    const viaEmail = channel === "email";
    const to = viaEmail ? toRaw : toE164(toRaw);
    if (!to || (viaEmail && notEmail(toRaw))) return refuse(400, 60200, `Invalid parameter \`To\`: ${toRaw}`, `Twilio refused to send a code to ${toRaw}: that isn't ${viaEmail ? "an email address" : "a phone number"}`);

    const now = lk.now();
    let v = st.verifications.find((x) => x.serviceSid === s.sid && x.to === to && x.status === "pending" && now - x.createdAt < MINUTES_10);
    if (v && v.attempts.length >= MAX_SENDS) return refuse(429, 60203, `Max send attempts reached: the verification to ${to} was already sent ${MAX_SENDS} times`, `Twilio refused to send another code to ${displayNumber(to)}: ${MAX_SENDS} were already sent`);
    const code = codeFor(lk, s, param(b, "CustomCode"));
    if (!v) {
      v = { sid: newSid("VE"), serviceSid: s.sid, to, channel, status: "pending", code, createdAt: now, updatedAt: now, attempts: [], checks: 0 };
      st.verifications.push(v);
    }
    v.code = code;
    v.updatedAt = now;
    v.attempts.push({ sid: newSid("VL"), time: now, channel });

    // A code by text is a text on the customer's phone.
    const textsIt = channel === "sms" || channel === "auto";
    if (textsIt && !viaEmail) addAppText(st, ensurePhone(st, to), { text: `Your ${s.friendlyName} verification code is: ${code}`, at: now, status: "delivered" });
    const where = viaEmail ? to : displayNumber(to);
    lk.note({ sentence: `Sent a verification code to ${where}${textsIt || viaEmail ? "" : ` by ${channel}`}`, title: `Send code to ${where}` });
    return json(formatVerification(lk, v), 201);
  });

  app.get("/v2/Services/:sid/Verifications/:vsid", (c) => {
    const lk = lkOf<TwilioState>(c);
    prep(lk);
    const s = serviceOf(lk, c.req.param("sid"));
    const v = s ? lk.state.verifications.find((x) => x.serviceSid === s.sid && x.sid === c.req.param("vsid")) : undefined;
    if (!s || !v) {
      lk.note({ sentence: "Looked up a verification that doesn't exist", title: "Check verification", attention: true });
      return notFound(c);
    }
    if (isGone(v, lk.now())) {
      lk.note({ sentence: `Looked up the verification for ${displayNumber(v.to)}, which is over (${v.status === "pending" ? "expired" : v.status}), so Twilio no longer has it`, title: "Check verification", attention: true });
      return notFound(c);
    }
    lk.note({ sentence: `Checked on the verification for ${displayNumber(v.to)}: ${v.status}`, title: "Check verification" });
    return json(formatVerification(lk, v));
  });

  app.post("/v2/Services/:sid/Verifications/:vsid", async (c) => {
    const lk = lkOf<TwilioState>(c);
    prep(lk);
    const s = serviceOf(lk, c.req.param("sid"));
    const v = s ? lk.state.verifications.find((x) => x.serviceSid === s.sid && x.sid === c.req.param("vsid")) : undefined;
    if (!s || !v) {
      lk.note({ sentence: "Tried to change a verification that doesn't exist", title: "Change verification", attention: true });
      return notFound(c);
    }
    if (isGone(v, lk.now())) {
      lk.note({ sentence: `Tried to change the verification for ${displayNumber(v.to)}, which is over (${v.status === "pending" ? "expired" : v.status}), so Twilio no longer has it`, title: "Change verification", attention: true });
      return notFound(c);
    }
    const status = param(await readBody(c), "Status");
    if (status !== "canceled" && status !== "approved") {
      lk.note({ sentence: `Twilio refused to change the verification for ${displayNumber(v.to)}: Status must be canceled or approved`, title: "Change verification", attention: true });
      return twilioError(400, "Invalid parameter `Status`: must be canceled or approved", 60200);
    }
    v.status = status;
    v.updatedAt = lk.now();
    lk.note({ sentence: `Marked the verification for ${displayNumber(v.to)} as ${status}`, title: "Change verification" });
    return json(formatVerification(lk, v));
  });

  /* ---- check a code ---- */
  app.post("/v2/Services/:sid/VerificationCheck", async (c) => {
    const lk = lkOf<TwilioState>(c);
    prep(lk);
    const s = serviceOf(lk, c.req.param("sid"));
    if (!s) {
      lk.note({ sentence: "Tried to check a code with a verification service that doesn't exist", title: "Check code", attention: true });
      return notFound(c);
    }
    const b = await readBody(c);
    const code = param(b, "Code")?.trim();
    const sid = param(b, "VerificationSid")?.trim();
    const toRaw = param(b, "To")?.trim();
    if (!code) {
      lk.note({ sentence: "Twilio refused to check a code because none was given", title: "Check code", attention: true });
      return twilioError(400, "Missing required parameter Code in the request", 20001);
    }
    if (!sid && !toRaw) {
      lk.note({ sentence: "Twilio refused to check a code because it didn't say whose", title: "Check code", attention: true });
      return twilioError(400, "Missing required parameter To or VerificationSid in the request", 60200);
    }
    const to = toRaw ? (toE164(toRaw) ?? toRaw) : null;
    const now = lk.now();
    const candidates = lk.state.verifications.filter((x) => x.serviceSid === s.sid && (sid ? x.sid === sid : x.to === to));
    const v = candidates.filter((x) => x.status === "pending" && now - x.createdAt < MINUTES_10).pop();
    if (!v) {
      lk.note({ sentence: `Checked a code from ${toRaw ? displayNumber(to ?? toRaw) : "someone"}, but there is no waiting verification for it`, title: "Check code", attention: true });
      return notFound(c, `/v2/Services/${s.sid}/VerificationCheck`);
    }
    const who = displayNumber(v.to);
    if (v.checks >= MAX_CHECKS) {
      lk.note({ sentence: `Twilio refused to check the code from ${who}: it was tried ${MAX_CHECKS} times already`, title: "Check code", attention: true });
      return twilioError(429, `Max check attempts reached: the verification for ${v.to} was checked ${MAX_CHECKS} times`, 60202);
    }
    v.updatedAt = now;
    const right = code === v.code;
    if (right) v.status = "approved";
    else v.checks += 1;
    lk.note({ sentence: `Checked the code from ${who}: it was ${right ? "right" : "wrong"}`, title: `Check code from ${who}` });
    return json({
      sid: v.sid,
      service_sid: v.serviceSid,
      account_sid: accountSid(lk),
      to: v.to,
      channel: v.channel,
      status: v.status,
      valid: right,
      amount: null,
      payee: null,
      date_created: iso(v.createdAt),
      date_updated: iso(v.updatedAt),
      sna_attempts_error_codes: [],
    });
  });

  /* ---- Lookups v2 ---- */
  app.get("/v2/PhoneNumbers/:number", (c) => {
    const lk = lkOf<TwilioState>(c);
    prep(lk);
    const raw = c.req.param("number") ?? "";
    const view = lookup(lk, raw, new URL(c.req.url).searchParams.get("CountryCode"));
    lk.note({ sentence: view.valid ? `Looked up ${displayNumber(view.phone_number)}: a valid number` : `Looked up ${raw}: not a valid number`, title: `Look up ${raw}` });
    return json(view);
  });
}
