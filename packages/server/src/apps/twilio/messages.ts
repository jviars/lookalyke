/**
 * Twilio's Messages API (2010-04-01) and the life of a text: queued, sent, delivered (or failed), a status callback
 * at each step, and the customer's replies coming back as inbound-message webhooks.
 *
 * A text's later steps are timed. A timer moves each one along and posts its status callback; every request also
 * catches up anything that is already due, so a text never stays stuck if a timer was lost.
 */
import { json, lkOf, readBody, type FakeApp, type FakeContext, type Lk, type Note } from "../../define-app.js";
import { MAGIC_SENDER, magicTextFrom, magicTextTo } from "./magic.js";
import { contentTypeOf, fileNameOf, placeholderFor } from "./media.js";
import {
  addAppText,
  displayNumber,
  ensurePhone,
  later,
  shortName,
  syncStatus,
  takeOutcome,
  textDelay,
  toE164,
  type ConvMessage,
  type PhoneRec,
  type Step,
  type TextStatus,
} from "./phones.js";
import { boot, defaultSender, type MediaRec, type MsgRec, type TwilioState } from "./state.js";
import { accountSid, API_VERSION, clip, isHttpUrl, listPage, newSid, notFound, param, params, rfc2822, segmentsOf, stableSid, twilioError } from "./util.js";

const WHERE_TO_CHANGE = { linkLabel: "Change on the customer's phone", to: "/services/twilio" };
const FAILED_CODE = 30003;
const FAILED_MESSAGE = "Unreachable destination handset";

/* ---------------------------------------------------------------------------------------------------------------- */
/* how a message looks over the API                                                                                 */
/* ---------------------------------------------------------------------------------------------------------------- */

const messagePath = (lk: Lk<TwilioState>, sid: string) => `/${API_VERSION}/Accounts/${accountSid(lk)}/Messages/${sid}`;

export function formatMessage(lk: Lk<TwilioState>, m: MsgRec) {
  return {
    account_sid: accountSid(lk),
    api_version: API_VERSION,
    body: m.body,
    date_created: rfc2822(m.createdAt),
    date_sent: m.sentAt === null ? null : rfc2822(m.sentAt),
    date_updated: rfc2822(m.updatedAt),
    direction: m.direction,
    error_code: m.errorCode,
    error_message: m.errorMessage,
    from: m.from,
    messaging_service_sid: m.serviceSid,
    num_media: String(m.media.length),
    num_segments: String(m.segments),
    price: m.price,
    price_unit: "USD",
    sid: m.sid,
    status: m.status,
    subresource_uris: { media: `${messagePath(lk, m.sid)}/Media.json` },
    to: m.to,
    uri: `${messagePath(lk, m.sid)}.json`,
  };
}

function formatMedia(lk: Lk<TwilioState>, m: MsgRec, md: MediaRec) {
  return {
    account_sid: accountSid(lk),
    content_type: md.contentType,
    date_created: rfc2822(m.createdAt),
    date_updated: rfc2822(m.updatedAt),
    parent_sid: m.sid,
    sid: md.sid,
    uri: `${messagePath(lk, m.sid)}/Media/${md.sid}.json`,
  };
}

/* ---------------------------------------------------------------------------------------------------------------- */
/* the life of a text                                                                                               */
/* ---------------------------------------------------------------------------------------------------------------- */

/**
 * What happens after the text is accepted. Twilio sends no status callback for the status a text is created with
 * (queued, or accepted through a Messaging Service), so the first callback is "queued" only for a service's text.
 * A handset that can't be reached is a delivery failure: sent, then undelivered with error 30003.
 */
function planFor(outcome: "delivered" | "fails" | "never", at: number, viaService: boolean): Step[] {
  const steps: Step[] = viaService ? [{ status: "queued", due: at + textDelay(100) }] : [];
  if (outcome === "delivered") steps.push({ status: "sent", due: at + textDelay(600) }, { status: "delivered", due: at + textDelay(1400) });
  else if (outcome === "fails") steps.push({ status: "sent", due: at + textDelay(600) }, { status: "undelivered", due: at + textDelay(1300) });
  return steps; // "never": it stays queued, and nothing more is said about it
}

function schedule(lk: Lk<TwilioState>, m: MsgRec) {
  for (const s of m.steps) {
    const status = s.status;
    later(lk, Math.max(0, s.due - m.createdAt), (l) => advance(l, m.sid, status));
  }
}

/** A timer fired: do the next step, if it is still the one waiting. */
function advance(lk: Lk<TwilioState>, sid: string, status: string) {
  const m = lk.state.messages.find((x) => x.sid === sid);
  if (!m || m.steps[0]?.status !== status) return;
  applyStep(lk, m, m.steps.shift()!);
}

/** Everything that is already due happens now (called at the start of each request and each panel read). */
export function settle(lk: Lk<TwilioState>) {
  const now = lk.now();
  for (const m of lk.state.messages) while (m.steps[0] && m.steps[0].due <= now) applyStep(lk, m, m.steps.shift()!);
}

/** First-use setup and anything due. Every handler and every panel call starts here. */
export function prep(lk: Lk<TwilioState>) {
  boot(lk);
  settle(lk);
}

const convStatusOf = (s: MsgRec["status"]): TextStatus => (s === "delivered" ? "delivered" : s === "failed" || s === "undelivered" ? "failed" : s === "sent" ? "sent" : "queued");

const segmentsFor = (m: MsgRec) => segmentsOf(m.body) || (m.media.length ? 1 : 0);
const priceFor = (m: MsgRec) => (m.media.length ? "-0.02000" : `-${(0.0079 * Math.max(1, m.segments)).toFixed(5)}`);

function applyStep(lk: Lk<TwilioState>, m: MsgRec, step: Step) {
  const now = lk.now();
  m.updatedAt = now;
  if (step.status === "queued") {
    m.status = "queued";
    m.from ??= m.sender;
    m.segments = segmentsFor(m);
  } else if (step.status === "sent") {
    m.status = "sent";
    m.sentAt = now;
    m.segments = segmentsFor(m);
    m.price ??= priceFor(m); // Twilio fills in the price once the text has gone out
  } else if (step.status === "delivered") {
    m.status = "delivered";
    m.sentAt ??= now;
    m.price ??= priceFor(m);
  } else if (step.status === "undelivered" || step.status === "failed") {
    m.status = step.status;
    m.errorCode = FAILED_CODE;
    m.errorMessage = FAILED_MESSAGE;
    m.segments = segmentsFor(m);
  }
  syncStatus(lk.state, m.sid, convStatusOf(m.status));
  sendStatusCallback(lk, m);
}

/** The carrier's "done" date on a delivery receipt, YYMMDDhhmm in UTC. */
const dlrDate = (ms: number) => new Date(ms).toISOString().replace(/^\d{2}(\d{2})-(\d{2})-(\d{2})T(\d{2}):(\d{2}).*$/, "$1$2$3$4$5");

/** The status callback, form-encoded and signed, to the StatusCallback your app gave and to the sandbox's address. */
function sendStatusCallback(lk: Lk<TwilioState>, m: MsgRec) {
  if (m.direction !== "outbound-api") return;
  const payload: Record<string, string> = {
    AccountSid: accountSid(lk),
    ApiVersion: API_VERSION,
    From: m.sender,
    MessageSid: m.sid,
    MessageStatus: m.status,
    SmsSid: m.sid,
    SmsStatus: m.status,
    To: m.to,
  };
  if (m.serviceSid) payload.MessagingServiceSid = m.serviceSid;
  if (m.errorCode !== null && (m.status === "failed" || m.status === "undelivered")) payload.ErrorCode = String(m.errorCode);
  if (m.status === "delivered" || m.status === "undelivered") payload.RawDlrDoneDate = dlrDate(m.updatedAt);
  const to = displayNumber(m.to);
  const what = m.status === "failed" ? `failed (error ${m.errorCode})` : m.status === "undelivered" ? `could not be delivered (error ${m.errorCode})` : m.status === "queued" ? "is queued" : `was ${m.status}`;
  lk.emit({
    type: `message.${m.status}`,
    form: true,
    payload,
    secret: lk.sandbox.secretKey,
    targets: m.statusCallback ? [{ url: m.statusCallback, secret: lk.sandbox.secretKey }] : [],
    sentence: `Told your app the text to ${to} ${what}`,
  });
}

/** The trigger "A text fails to deliver": the most recent text your app sent is marked failed and your app is told. */
export function failLastText(lk: Lk<TwilioState>): { message: string } {
  prep(lk);
  const last = lastOutbound(lk.state);
  if (!last) return { message: "Your app hasn't sent any texts yet, so there is nothing to fail." };
  const to = displayNumber(last.to);
  if (last.status === "failed" || last.status === "undelivered") return { message: `The text to ${to} had already failed.` };
  last.steps = [];
  applyStep(lk, last, { status: "undelivered", due: lk.now() });
  const where = lk.webhookTarget() || last.statusCallback ? "Sent the undelivered status callback to your app." : "No webhook address is set, so your app was not told. Set \u201cStatus callback\u201d in Connect.";
  return { message: `The text to ${to} could not be delivered (error ${FAILED_CODE}, ${FAILED_MESSAGE}). ${where}` };
}

export function lastOutbound(st: TwilioState): MsgRec | undefined {
  let best: MsgRec | undefined;
  for (const m of st.messages) if (m.direction === "outbound-api" && (!best || m.createdAt >= best.createdAt)) best = m;
  return best;
}

/* ---------------------------------------------------------------------------------------------------------------- */
/* the customer replies                                                                                             */
/* ---------------------------------------------------------------------------------------------------------------- */

/** The number the customer is replying to: the one your app last texted them from. */
function numberRepliedTo(st: TwilioState, phone: PhoneRec): { to: string; serviceSid: string | null } {
  let last: MsgRec | undefined;
  for (const m of st.messages) if (m.direction === "outbound-api" && m.to === phone.number && (!last || m.createdAt >= last.createdAt)) last = m;
  return { to: last?.sender ?? defaultSender(st), serviceSid: last?.serviceSid ?? null };
}

/** The customer's reply, as Twilio posts it to your app (signed), and as a message in the account's log. */
export function receiveReply(lk: Lk<TwilioState>, phone: PhoneRec, reply: ConvMessage, info: { optOutType?: "STOP" | "START" }): string[] {
  const st = lk.state;
  const { to, serviceSid } = numberRepliedTo(st, phone);
  const sid = newSid(reply.attachment ? "MM" : "SM");
  const acct = accountSid(lk);
  const media: MediaRec[] = [];
  if (reply.attachment) {
    const mediaSid = newSid("ME");
    media.push({ sid: mediaSid, contentType: contentTypeOf(reply.attachment.name), url: `${lk.appUrl}/${API_VERSION}/Accounts/${acct}/Messages/${sid}/Media/${mediaSid}`, name: reply.attachment.name });
  }
  const body = reply.text ?? "";
  const segments = segmentsOf(body) || (media.length ? 1 : 0);
  st.messages.push({
    sid,
    direction: "inbound",
    to,
    from: phone.number,
    sender: to,
    serviceSid,
    body,
    status: "received",
    errorCode: null,
    errorMessage: null,
    segments,
    price: "-0.00750",
    createdAt: reply.at,
    sentAt: reply.at,
    updatedAt: reply.at,
    media,
    statusCallback: null,
    steps: [],
    plan: "delivered",
  });
  reply.ref = sid;

  const payload: Record<string, string> = {
    ToCountry: "US",
    SmsMessageSid: sid,
    NumMedia: String(media.length),
    SmsSid: sid,
    SmsStatus: "received",
    Body: body,
    From: phone.number,
    FromCountry: "US",
    To: to,
    NumSegments: String(segments),
    MessageSid: sid,
    AccountSid: acct,
    ApiVersion: API_VERSION,
  };
  if (serviceSid) payload.MessagingServiceSid = serviceSid;
  // OptOutType comes with Advanced Opt-Out, which is a Messaging Service feature (off by default on Twilio:
  // twilio.com/docs/messaging/tutorials/advanced-opt-out). A reply to a plain number does not carry it.
  if (serviceSid && info.optOutType) payload.OptOutType = info.optOutType;
  media.forEach((md, i) => {
    payload[`MediaContentType${i}`] = md.contentType;
    payload[`MediaUrl${i}`] = md.url;
  });
  const said = reply.text ? `texted: \u201c${clip(reply.text, 60)}\u201d` : "sent a photo";
  const refs = lk.emit({ type: "message.received", form: true, payload, secret: lk.sandbox.secretKey, sentence: `Told your app that ${phone.name} ${said}` });
  return refs.map((r) => r.id);
}

/** A seeded conversation message, as the account's log would show it (delivered long ago, answered long ago). */
export function recordSeeded(lk: Lk<TwilioState>, phone: PhoneRec, conv: ConvMessage) {
  const st = lk.state;
  const acct = accountSid(lk);
  const business = defaultSender(st);
  const outbound = conv.from === "app";
  const sid = stableSid(lk, conv.attachment ? "MM" : "SM", `seed:${conv.id}`);
  const media: MediaRec[] = conv.attachment
    ? [{ sid: stableSid(lk, "ME", `seed:${conv.id}`), contentType: contentTypeOf(conv.attachment.name), url: `${lk.appUrl}/${API_VERSION}/Accounts/${acct}/Messages/${sid}/Media/${stableSid(lk, "ME", `seed:${conv.id}`)}`, name: conv.attachment.name }]
    : [];
  const body = conv.text ?? "";
  const segments = segmentsOf(body) || (media.length ? 1 : 0);
  st.messages.push({
    sid,
    direction: outbound ? "outbound-api" : "inbound",
    to: outbound ? phone.number : business,
    from: outbound ? business : phone.number,
    sender: business,
    serviceSid: null,
    body,
    status: outbound ? "delivered" : "received",
    errorCode: null,
    errorMessage: null,
    segments,
    price: outbound ? `-${(0.0079 * Math.max(1, segments)).toFixed(5)}` : "-0.00750",
    createdAt: conv.at,
    sentAt: conv.at + 1000,
    updatedAt: conv.at + 2500,
    media,
    statusCallback: null,
    steps: [],
    plan: "delivered",
  });
  conv.ref = sid;
}

/* ---------------------------------------------------------------------------------------------------------------- */
/* routes                                                                                                           */
/* ---------------------------------------------------------------------------------------------------------------- */

const ACCT = `/${API_VERSION}/Accounts/:sid`;
const stripJson = (s: string) => s.replace(/\.json$/i, "");

function findMessage(lk: Lk<TwilioState>, c: FakeContext, key = "file"): MsgRec | undefined {
  const sid = stripJson(c.req.param(key) ?? "");
  return lk.state.messages.find((m) => m.sid === sid);
}

/** A refused text: the error, and a sentence that says why in plain words. */
function refuse(lk: Lk<TwilioState>, status: number, code: number, message: string, sentence: string, why?: { text: string }): Response {
  lk.note({ sentence, title: "Text refused", ...(why ? { why: { ...why, ...WHERE_TO_CHANGE }, attention: true } : {}) });
  return twilioError(status, message, code);
}

export function mountMessages(app: FakeApp) {
  /* ---- send a text ---- */
  app.post(`${ACCT}/Messages.json`, async (c) => {
    const lk = lkOf<TwilioState>(c);
    prep(lk);
    const st = lk.state;
    const b = await readBody(c);

    const toRaw = param(b, "To")?.trim();
    // 21604 is the texting error; 21201 ("No 'To' number is specified") is the one for a call without a To.
    if (!toRaw) return refuse(lk, 400, 21604, "A 'To' phone number is required.", "Twilio refused a text because no 'To' number was given");
    const to = toE164(toRaw);
    if (!to) return refuse(lk, 400, 21211, `The 'To' number ${toRaw} is not a valid phone number.`, `Twilio refused a text to ${toRaw}: that is not a valid phone number`);

    const serviceSid = param(b, "MessagingServiceSid")?.trim() || null;
    const fromRaw = param(b, "From")?.trim();
    if (!fromRaw && !serviceSid) return refuse(lk, 400, 21603, "A 'From' or 'MessagingServiceSid' parameter is required to send a message", `Twilio refused a text to ${displayNumber(to)} because no 'From' number or Messaging Service was given`);
    if (serviceSid && !/^MG[0-9a-f]{32}$/i.test(serviceSid)) {
      return refuse(lk, 400, 21701, `The Messaging Service ${serviceSid} does not exist`, `Twilio refused a text to ${displayNumber(to)}: that Messaging Service doesn't exist`);
    }
    let sender = defaultSender(st);
    if (fromRaw) {
      const from = toE164(fromRaw);
      if (!from) return refuse(lk, 400, 21212, `The 'From' number ${fromRaw} is not a valid phone number, shortcode, or alphanumeric sender ID.`, `Twilio refused a text from ${fromRaw}: that is not a valid number`);
      const magic = magicTextFrom(from);
      if (magic) return refuse(lk, 400, magic.code, magic.message, `Twilio refused a text from ${from}: it ${magic.why}`);
      if (from !== MAGIC_SENDER && !st.numbers.some((n) => n.phoneNumber === from)) {
        return refuse(lk, 400, 21606, `The From phone number ${from} is not a valid, SMS-capable inbound phone number or short code for your account.`, `Twilio refused a text from ${displayNumber(from)}: that number isn't on this Twilio account`);
      }
      sender = from;
      if (from === to) return refuse(lk, 400, 21266, "'To' and 'From' number cannot be the same", "Twilio refused a text sent from a number to itself");
    }
    const magicTo = magicTextTo(to, sender);
    if (magicTo) return refuse(lk, 400, magicTo.code, magicTo.message, `Twilio refused a text to ${to}: it ${magicTo.why}`);

    const body = param(b, "Body");
    const mediaUrls = params(b, "MediaUrl");
    if (!body && !mediaUrls.length && !param(b, "ContentSid")) {
      return refuse(lk, 400, 21619, "A Message Body, Media URL or Content SID is required", `Twilio refused a text to ${displayNumber(to)} because it had no words and no picture`);
    }
    if (body && [...body].length > 1600) return refuse(lk, 400, 21617, "The concatenated message body exceeds the 1600 character limit.", `Twilio refused a text to ${displayNumber(to)}: it was longer than 1,600 characters`);
    if (mediaUrls.length > 10) return refuse(lk, 400, 21623, "Number of media files exceeds allowed limit. A message can include at most 10 media files.", `Twilio refused a text to ${displayNumber(to)}: more than 10 pictures`);
    if (mediaUrls.some((u) => !isHttpUrl(u))) return refuse(lk, 400, 21620, "Invalid media URL(s)", `Twilio refused a text to ${displayNumber(to)}: a picture address wasn't a web address`);
    const callback = param(b, "StatusCallback")?.trim() || null;
    if (callback && !isHttpUrl(callback)) return refuse(lk, 400, 21609, `StatusCallback URL ${callback} is not a valid URL`, `Twilio refused a text to ${displayNumber(to)}: the StatusCallback wasn't a web address`);

    const phone = ensurePhone(st, to);
    if (phone.optedOut) {
      return refuse(lk, 400, 21610, "Attempt to send to unsubscribed recipient", `Twilio refused a text to ${displayNumber(to)}: that person replied STOP`, {
        text: `${displayNumber(to)} replied STOP, so Twilio won't text that number until they reply START.`,
      });
    }

    const outcome = takeOutcome(phone);
    const now = lk.now();
    const sid = newSid(mediaUrls.length ? "MM" : "SM");
    const media: MediaRec[] = mediaUrls.map((url) => ({ sid: newSid("ME"), contentType: contentTypeOf(url), url, name: fileNameOf(url) }));
    const selectsSender = !!serviceSid && !fromRaw;
    const rec: MsgRec = {
      sid,
      direction: "outbound-api",
      to,
      from: selectsSender ? null : sender,
      sender,
      serviceSid,
      body: body ?? null,
      // A Messaging Service's text is "accepted" until the service picks the sender, and has no segments until then.
      status: selectsSender ? "accepted" : "queued",
      errorCode: null,
      errorMessage: null,
      segments: selectsSender ? 0 : segmentsOf(body) || (media.length ? 1 : 0),
      price: null,
      createdAt: now,
      sentAt: null,
      updatedAt: now,
      media,
      statusCallback: callback,
      steps: planFor(outcome, now, selectsSender),
      plan: outcome,
    };
    st.messages.push(rec);
    const first = media[0];
    addAppText(st, phone, { ...(body ? { text: body } : {}), ...(first ? { attachment: { name: first.name, size: "\u2014" } } : {}), at: now, status: "queued", ref: sid });
    schedule(lk, rec);

    const shown = displayNumber(to);
    const sentence = body ? (media.length ? `Texted ${shown} with a picture: \u201c${clip(body)}\u201d` : `Texted ${shown}: \u201c${clip(body)}\u201d`) : `Texted a picture to ${shown}`;
    const note: Note = { sentence, title: `Text ${shown}`, tag: "texts" };
    if (outcome !== "delivered") {
      note.why = { text: `${shortName(phone)}'s phone was set so the next text ${outcome === "fails" ? "fails" : "never arrives"}.`, ...WHERE_TO_CHANGE };
      note.attention = true;
    }
    lk.note(note);
    return json(formatMessage(lk, rec), 201);
  });

  /* ---- list ---- */
  app.get(`${ACCT}/Messages.json`, (c) => {
    const lk = lkOf<TwilioState>(c);
    prep(lk);
    const q = new URL(c.req.url).searchParams;
    const toRaw = q.get("To");
    const fromRaw = q.get("From");
    const to = toRaw ? (toE164(toRaw) ?? toRaw) : null;
    const from = fromRaw ? (toE164(fromRaw) ?? fromRaw) : null;
    const sentOn = dateWindow(q.get("DateSent"));
    const sentBefore = dateWindow(q.get("DateSent<"));
    const sentAfter = dateWindow(q.get("DateSent>"));
    const rows = lk.state.messages
      .map((m, i) => ({ m, i }))
      .filter(({ m }) => (!to || m.to === to) && (!from || (m.from ?? m.sender) === from))
      .filter(({ m }) => (!sentOn || (m.sentAt !== null && m.sentAt >= sentOn[0] && m.sentAt < sentOn[1])) && (!sentBefore || (m.sentAt !== null && m.sentAt < sentBefore[1])) && (!sentAfter || (m.sentAt !== null && m.sentAt >= sentAfter[0])))
      .sort((a, b) => b.m.createdAt - a.m.createdAt || b.i - a.i)
      .map(({ m }) => m);
    const filters = [to ? `to ${displayNumber(to)}` : "", from ? `from ${displayNumber(from)}` : ""].filter(Boolean).join(" ");
    lk.note({ sentence: `Looked through the texts${filters ? ` ${filters}` : ""} (${rows.length} found)`, title: "List texts", tag: "texts" });
    return listPage(c, "messages", rows, `/${API_VERSION}/Accounts/${accountSid(lk)}/Messages.json`, (m) => formatMessage(lk, m));
  });

  /* ---- one text ---- */
  app.get(`${ACCT}/Messages/:file`, (c) => {
    const lk = lkOf<TwilioState>(c);
    prep(lk);
    const m = findMessage(lk, c);
    if (!m) {
      lk.note({ sentence: `Looked up a text that doesn't exist (${stripJson(c.req.param("file") ?? "")})`, title: "Check text", attention: true });
      return notFound(c);
    }
    const who = m.direction === "inbound" ? `the text from ${displayNumber(m.from ?? m.sender)}` : `the text to ${displayNumber(m.to)}`;
    lk.note({ sentence: `Checked on ${who}: ${m.status}`, title: m.direction === "inbound" ? "Check reply" : `Check text ${displayNumber(m.to)}`, tag: "texts" });
    return json(formatMessage(lk, m));
  });

  /* ---- update (erase the words of a text) ---- */
  app.post(`${ACCT}/Messages/:file`, async (c) => {
    const lk = lkOf<TwilioState>(c);
    prep(lk);
    const m = findMessage(lk, c);
    if (!m) {
      lk.note({ sentence: "Tried to change a text that doesn't exist", title: "Change text", attention: true });
      return notFound(c);
    }
    const b = await readBody(c);
    const body = param(b, "Body");
    if (body !== undefined && body !== "") {
      lk.note({ sentence: `Twilio refused to change the words of the text to ${displayNumber(m.to)}: a sent text can only be erased`, title: "Change text", attention: true });
      return twilioError(400, "Body can only be updated to an empty string to redact the message.", 20001);
    }
    if (body === "") {
      m.body = "";
      m.updatedAt = lk.now();
      lk.note({ sentence: `Erased the words of the text to ${displayNumber(m.to)}`, title: "Erase text", tag: "texts" });
    } else {
      lk.note({ sentence: `Looked at the text to ${displayNumber(m.to)} (nothing changed)`, title: "Change text", tag: "texts" });
    }
    return json(formatMessage(lk, m));
  });

  /* ---- delete ---- */
  app.delete(`${ACCT}/Messages/:file`, (c) => {
    const lk = lkOf<TwilioState>(c);
    prep(lk);
    const m = findMessage(lk, c);
    if (!m) {
      lk.note({ sentence: "Tried to delete a text that doesn't exist", title: "Delete text", attention: true });
      return notFound(c);
    }
    lk.state.messages = lk.state.messages.filter((x) => x !== m);
    lk.note({ sentence: `Deleted the record of the text to ${displayNumber(m.to)}`, title: "Delete text", tag: "texts" });
    return new Response(null, { status: 204 });
  });

  /* ---- pictures on a text ---- */
  app.get(`${ACCT}/Messages/:sid2/Media.json`, (c) => {
    const lk = lkOf<TwilioState>(c);
    prep(lk);
    const m = lk.state.messages.find((x) => x.sid === c.req.param("sid2"));
    if (!m) {
      lk.note({ sentence: "Looked up the pictures on a text that doesn't exist", title: "List pictures", attention: true });
      return notFound(c);
    }
    lk.note({ sentence: `Looked at the pictures on the text to ${displayNumber(m.to)} (${m.media.length})`, title: "List pictures", tag: "texts" });
    return listPage(c, "media_list", m.media, `${messagePath(lk, m.sid)}/Media.json`, (md) => formatMedia(lk, m, md));
  });

  app.get(`${ACCT}/Messages/:sid2/Media/:file`, (c) => {
    const lk = lkOf<TwilioState>(c);
    prep(lk);
    const m = lk.state.messages.find((x) => x.sid === c.req.param("sid2"));
    const file = c.req.param("file") ?? "";
    const md = m?.media.find((x) => x.sid === stripJson(file));
    if (!m || !md) {
      lk.note({ sentence: "Looked up a picture that doesn't exist", title: "Get picture", attention: true });
      return notFound(c);
    }
    if (/\.json$/i.test(file)) {
      lk.note({ sentence: `Looked at a picture on the text to ${displayNumber(m.to)}`, title: "Check picture", tag: "texts" });
      return json(formatMedia(lk, m, md));
    }
    lk.note({ sentence: `Downloaded ${md.name} from the text ${m.direction === "inbound" ? `from ${displayNumber(m.from ?? m.sender)}` : `to ${displayNumber(m.to)}`}`, title: `Get ${md.name}`, tag: "texts" });
    const pic = placeholderFor(md.name || md.url);
    return new Response(new Uint8Array(pic.body), { status: 200, headers: { "content-type": pic.type, "content-length": String(pic.body.length) } });
  });
}

/**
 * Twilio filters by GMT day: "2024-05-01" and "2024-05-01T10:00:00Z" (what its SDK sends for a Date) both mean that
 * whole day. Returns [from, until) in ms, or null.
 */
function dateWindow(raw: string | null): [number, number] | null {
  const t = raw ? Date.parse(raw) : Number.NaN;
  if (Number.isNaN(t)) return null;
  const day = Math.floor(t / 86_400_000) * 86_400_000;
  return [day, day + 86_400_000];
}
