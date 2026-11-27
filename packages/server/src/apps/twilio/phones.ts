/**
 * The customer's phone: what Twilio and Quo share.
 *
 * You hold a customer's phone. Your app's texts arrive on it; you reply as the customer, and the reply reaches your
 * app the way the real service would send it (an inbound-message webhook). Each app keeps its OWN phones in its own
 * saved state (`lk.state.phones`); this file is the model and the dashboard panel that both build on.
 *
 * What lives here: numbers (E.164 in, "(555) 010-4471" out), the conversation on a phone, STOP / START opt-out,
 * "how the next text ends" (delivered, fails, never), the dashboard's panel, and the busy-spring-week conversations.
 * What does not: the service's own message records, ids, error formats and webhook shapes. Those stay in each app.
 */
import type { Lk, PhoneDto, PhoneMessageDto, PhonePanel, TextOutcome } from "../../define-app.js";

export type Tint = PhoneDto["tint"];
export const TINTS: Tint[] = ["teal", "amber", "slate", "violet", "rose"];

/** How far along one of your app's texts is, in words both services share. Quo's "undelivered" is "failed" here. */
export type TextStatus = "queued" | "sent" | "delivered" | "failed";

export interface ConvMessage {
  id: string;
  /** "app" = your app's text; "you" = the customer's reply. */
  from: "app" | "you";
  text?: string;
  attachment?: { name: string; size: string };
  at: number;
  /** Your app's texts only. */
  status: TextStatus;
  /** The service's own record for it (a Twilio SM sid, a Quo AC id). */
  ref?: string;
  /** The customer's replies only: the webhook deliveries made for it, so the phone can say how your app answered. */
  deliveries?: string[];
  /** A fixed line for the status, for old replies that were answered long ago (seeds). */
  statusText?: string;
}

export interface PhoneRec {
  id: string;
  name: string;
  /** E.164: +15550104471 */
  number: string;
  tint: Tint;
  unread: boolean;
  optedOut: boolean;
  nextOutcome: TextOutcome;
  messages: ConvMessage[];
}

/** The part of an app's saved state that holds the customer's phones. */
export interface PhoneState {
  phones: PhoneRec[];
  /** Counters, so ids are stable and nothing is random (seeds must be repeatable). */
  seq: number;
  phoneSeq: number;
}

export const emptyPhones = (): PhoneState => ({ phones: [], seq: 0, phoneSeq: 0 });

/* ---------------------------------------------------------------------------------------------------------------- */
/* numbers                                                                                                          */
/* ---------------------------------------------------------------------------------------------------------------- */

/**
 * "+15550104471", "(555) 010-4471", "555-010-4471" or "1 555 010 4471" -> "+15550104471". Anything else with a plus
 * sign must be 7 to 15 digits; anything without one must be a US number. Returns null when it is not a number.
 */
export function toE164(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const s = raw.trim();
  if (!s) return null;
  const digits = s.replace(/\D/g, "");
  if (s.startsWith("+")) return /^[1-9]\d{6,14}$/.test(digits) ? `+${digits}` : null;
  if (digits.length === 10 && !/^[01]/.test(digits)) return `+1${digits}`;
  if (digits.length === 11 && digits.startsWith("1")) return `+${digits}`;
  return null;
}

/** "+15550104471" -> "(555) 010-4471". Numbers outside the US and Canada are shown as they are. */
export function displayNumber(e164: string): string {
  const m = /^\+1(\d{3})(\d{3})(\d{4})$/.exec(e164);
  return m ? `(${m[1]}) ${m[2]}-${m[3]}` : e164;
}

const looksLikeNumber = (s: string) => /^[\s+()\d.-]+$/.test(s);

/** What to call someone in a sentence: their first name if you gave them a name, otherwise their number. */
export function shortName(p: PhoneRec): string {
  const n = p.name.trim();
  if (!n || looksLikeNumber(n)) return displayNumber(p.number);
  return n.split(/\s+/)[0]!;
}

/* ---------------------------------------------------------------------------------------------------------------- */
/* opt-out keywords (Twilio's defaults, and Quo's)                                                                  */
/* ---------------------------------------------------------------------------------------------------------------- */

// "By default, Twilio handles standard English-language reply messages: STOP, UNSUBSCRIBE, END, QUIT, STOPALL, REVOKE,
// OPTOUT, and CANCEL" (twilio.com/docs/messaging/tutorials/advanced-opt-out).
const STOP_WORDS = new Set(["STOP", "STOPALL", "UNSUBSCRIBE", "CANCEL", "END", "QUIT", "REVOKE", "OPTOUT"]);
const START_WORDS = new Set(["START", "YES", "UNSTOP"]);

export function optKeyword(text: string | undefined): "STOP" | "START" | null {
  const w = (text ?? "").trim().toUpperCase();
  if (STOP_WORDS.has(w)) return "STOP";
  if (START_WORDS.has(w)) return "START";
  return null;
}

/* ---------------------------------------------------------------------------------------------------------------- */
/* phones and conversations                                                                                         */
/* ---------------------------------------------------------------------------------------------------------------- */

export const nextId = (state: PhoneState, prefix: string) => `${prefix}${++state.seq}`;

/** Find a phone by its id, its number in any form, or its name. */
export function findPhone(state: PhoneState, ref: string | undefined | null): PhoneRec | undefined {
  if (!ref) return undefined;
  const r = ref.trim();
  if (!r) return undefined;
  const byId = state.phones.find((p) => p.id === r);
  if (byId) return byId;
  const e164 = toE164(r);
  const byNumber = e164 ? state.phones.find((p) => p.number === e164) : undefined;
  if (byNumber) return byNumber;
  const low = r.toLowerCase();
  return state.phones.find((p) => p.name.toLowerCase() === low);
}

/** The phone at this number; one is made if your app texts a number nobody has added yet (so you can see the text). */
export function ensurePhone(state: PhoneState, e164: string, name?: string): PhoneRec {
  const found = state.phones.find((p) => p.number === e164);
  if (found) {
    if (name && (looksLikeNumber(found.name) || found.name === displayNumber(found.number))) found.name = name;
    return found;
  }
  const n = ++state.phoneSeq;
  const phone: PhoneRec = {
    id: `p${n}`,
    name: name?.trim() || displayNumber(e164),
    number: e164,
    tint: TINTS[(n - 1) % TINTS.length]!,
    unread: false,
    optedOut: false,
    nextOutcome: "delivered",
    messages: [],
  };
  state.phones.push(phone);
  return phone;
}

/** How the next text ends, then back to "delivered" (the setting applies to ONE text). */
export function takeOutcome(p: PhoneRec): TextOutcome {
  const o = p.nextOutcome ?? "delivered";
  p.nextOutcome = "delivered";
  return o;
}

/** The most serious of several outcomes (a group text ends the way its worst recipient does). */
export function worstOutcome(list: TextOutcome[]): TextOutcome {
  if (list.includes("fails")) return "fails";
  if (list.includes("never")) return "never";
  return "delivered";
}

/** Your app texted this phone: it lands in the conversation, unread. */
export function addAppText(
  state: PhoneState,
  p: PhoneRec,
  o: { text?: string; attachment?: { name: string; size: string }; at: number; status?: TextStatus; ref?: string },
): ConvMessage {
  const m: ConvMessage = { id: nextId(state, "m"), from: "app", at: o.at, status: o.status ?? "queued" };
  if (o.text) m.text = o.text;
  if (o.attachment) m.attachment = o.attachment;
  if (o.ref) m.ref = o.ref;
  p.messages.push(m);
  p.unread = true;
  return m;
}

/** Move your app's text along (its status on the phone follows the service's own record). */
export function syncStatus(state: PhoneState, ref: string, status: TextStatus) {
  for (const p of state.phones) for (const m of p.messages) if (m.from === "app" && m.ref === ref) m.status = status;
}

/* ---------------------------------------------------------------------------------------------------------------- */
/* what the phone shows                                                                                             */
/* ---------------------------------------------------------------------------------------------------------------- */

const appStatusLabel = (s: TextStatus) => (s === "delivered" ? "Delivered" : s === "failed" ? "Failed" : "Sending\u2026");

/** "Sent \u00b7 your app answered 200", from what the webhook engine knows about the reply's delivery. */
function replyStatusLabel(lk: Lk<any>, m: ConvMessage): string {
  if (m.statusText) return m.statusText;
  const id = m.deliveries?.[0];
  if (!id) return "Sent \u00b7 no webhook address set";
  const d = lk.deliveryStatus(id);
  if (!d) return "Sent \u00b7 no answer";
  if (d.state === "pending") return "Sending\u2026";
  if (d.state === "waiting") return "Sent \u00b7 waiting for lookalyke listen";
  if (d.statusCode !== null && d.statusCode !== undefined) return `Sent \u00b7 your app answered ${d.statusCode}`;
  return "Sent \u00b7 no answer";
}

export function toMessageDto(lk: Lk<any>, m: ConvMessage): PhoneMessageDto {
  const dto: PhoneMessageDto = { id: m.id, from: m.from, at: m.at, status: m.from === "app" ? appStatusLabel(m.status) : replyStatusLabel(lk, m) };
  if (m.text) dto.text = m.text;
  if (m.attachment) dto.attachment = m.attachment;
  return dto;
}

export function toPhoneDto(lk: Lk<any>, p: PhoneRec): PhoneDto {
  return {
    id: p.id,
    name: p.name,
    number: displayNumber(p.number),
    unread: p.unread,
    optedOut: p.optedOut,
    nextOutcome: p.nextOutcome,
    tint: p.tint,
    messages: p.messages.map((m) => toMessageDto(lk, m)),
    textsFromApp: p.messages.filter((m) => m.from === "app").length,
    repliesSent: p.messages.filter((m) => m.from === "you").length,
  };
}

/* ---------------------------------------------------------------------------------------------------------------- */
/* the dashboard's panel                                                                                            */
/* ---------------------------------------------------------------------------------------------------------------- */

export interface PanelHooks<S extends PhoneState> {
  /** The number your app texts from, display form. */
  businessNumber: string;
  /** Bring the app's records up to date before the panel reads or changes them (first-use setup, texts that are due). */
  prep(lk: Lk<S>): void;
  /**
   * The customer replied. Record it in the app's own log and post the inbound-message webhook the way the real
   * service does. Returns the ids of the webhook deliveries, so the phone can say how your app answered.
   */
  receive(lk: Lk<S>, phone: PhoneRec, reply: ConvMessage, info: { optOutType?: "STOP" | "START" }): string[];
  /** The customer opted back in or out from the dashboard (not by texting). */
  optChanged?(lk: Lk<S>, phone: PhoneRec): void;
}

export function createPhonePanel<S extends PhoneState>(h: PanelHooks<S>): PhonePanel<S> {
  return {
    businessNumber: h.businessNumber,
    list(lk) {
      h.prep(lk);
      return lk.state.phones.map((p) => toPhoneDto(lk, p));
    },
    add(lk, input) {
      h.prep(lk);
      const e164 = toE164(input.number);
      if (!e164) throw new Error(`"${input.number}" doesn't look like a phone number. Try (555) 010-4471.`);
      return toPhoneDto(lk, ensurePhone(lk.state, e164, input.name));
    },
    update(lk, id, patch) {
      h.prep(lk);
      const p = findPhone(lk.state, id);
      if (!p) return null;
      if (patch.name !== undefined) p.name = patch.name.trim() || displayNumber(p.number);
      if (patch.optedOut !== undefined && patch.optedOut !== p.optedOut) {
        p.optedOut = patch.optedOut;
        h.optChanged?.(lk, p);
      }
      if (patch.nextOutcome !== undefined) p.nextOutcome = patch.nextOutcome;
      return toPhoneDto(lk, p);
    },
    remove(lk, id) {
      h.prep(lk);
      const p = findPhone(lk.state, id);
      if (p) lk.state.phones = lk.state.phones.filter((x) => x !== p);
    },
    send(lk, id, input) {
      h.prep(lk);
      const p = findPhone(lk.state, id);
      if (!p) return null;
      const text = input.text && input.text.trim() ? input.text : undefined;
      if (!text && !input.attachment) return null;
      const reply: ConvMessage = { id: nextId(lk.state, "m"), from: "you", at: lk.now(), status: "delivered", deliveries: [] };
      if (text) reply.text = text;
      if (input.attachment) reply.attachment = input.attachment;
      const kw = optKeyword(text);
      let optOutType: "STOP" | "START" | undefined;
      if (kw === "STOP") {
        p.optedOut = true;
        optOutType = "STOP";
      } else if (kw === "START" && p.optedOut) {
        p.optedOut = false;
        optOutType = "START";
      }
      p.messages.push(reply);
      p.unread = false; // you are holding the phone
      reply.deliveries = h.receive(lk, p, reply, { optOutType });
      return toMessageDto(lk, reply);
    },
    markRead(lk, id) {
      h.prep(lk);
      const p = findPhone(lk.state, id);
      if (p) p.unread = false;
    },
  };
}

/* ---------------------------------------------------------------------------------------------------------------- */
/* timing of a text's life                                                                                          */
/* ---------------------------------------------------------------------------------------------------------------- */

/** One thing still to happen to a text: it reaches this status at `due` (ms since the epoch). */
export interface Step {
  status: string;
  due: number;
}

/** Milliseconds, scaled. LOOKALYKE_TEXT_DELAY_SCALE=0 makes every text finish at once; the default is a believable beat. */
export function textDelay(ms: number): number {
  const s = Number(process.env.LOOKALYKE_TEXT_DELAY_SCALE ?? 1);
  return Math.round(ms * (Number.isFinite(s) && s >= 0 ? s : 1));
}

/**
 * Run something a little later, with a context that is current when it runs. A core that offers `lk.later` (it runs
 * the function with a fresh context and saves what changed) is used; without one, a timer runs it against the context
 * it was started with, and `isLive` says whether that context's records are still the sandbox's own.
 */
export function later<S>(lk: Lk<S>, ms: number, fn: (lk: Lk<S>) => void) {
  const viaCore = (lk as { later?: (ms: number, fn: (lk: Lk<S>) => void) => void }).later;
  if (typeof viaCore === "function") {
    viaCore.call(lk, ms, fn);
    return;
  }
  const t = setTimeout(() => {
    try {
      if (isLive(lk)) fn(lk);
    } catch {
      /* the server stopped while this was waiting */
    }
  }, ms);
  t.unref?.();
}

/** False once the sandbox's records for this app were reset, restored or replaced since this context was made. */
export function isLive(lk: Lk<any>): boolean {
  try {
    return lk.stateOf(lk.app.id) === lk.state;
  } catch {
    return false;
  }
}

/* ---------------------------------------------------------------------------------------------------------------- */
/* busy spring week                                                                                                 */
/* ---------------------------------------------------------------------------------------------------------------- */

interface SeedMessage {
  from: "app" | "you";
  text?: string;
  attachment?: { name: string; size: string };
  /** How long ago, in minutes. */
  ago: number;
}
interface SeedPhone {
  name?: string;
  number: string;
  unread?: boolean;
  optedOut?: boolean;
  messages: SeedMessage[];
}

const DAY = 24 * 60;

/** Four customers, three of them with a text from your app they have not answered: 6 across Twilio and Quo. */
export const BUSY_SPRING_WEEK: SeedPhone[] = [
  {
    name: "Dana Whitfield",
    number: "+15550104471",
    unread: true,
    messages: [
      { from: "app", text: "Hi Dana, thanks for booking with Maple Crew!", ago: 4 * DAY },
      { from: "app", text: "Reply YES to confirm Tuesday at 9 AM.", ago: 4 * DAY - 1 },
      { from: "you", text: "YES", ago: 4 * DAY - 6 },
      { from: "app", text: "Great, you are confirmed for Tuesday at 9 AM. See you then!", ago: 4 * DAY - 7 },
      { from: "you", attachment: { name: "gate.jpg", size: "1.2 MB" }, ago: 35 },
      { from: "you", text: "Gate code is 4512. The dog is friendly.", ago: 34 },
      { from: "app", text: "Thanks! Your crew is about 15 minutes away.", ago: 12 },
    ],
  },
  {
    name: "Ortega Landscaping",
    number: "+15550102290",
    unread: true,
    messages: [{ from: "app", text: "Reminder: your visit is tomorrow between 9 and 11 AM.", ago: 120 }],
  },
  {
    number: "+15550108812",
    optedOut: true,
    messages: [
      { from: "app", text: "Maple Crew: your estimate is ready. Reply STOP to opt out.", ago: DAY },
      { from: "you", text: "STOP", ago: DAY - 2 },
    ],
  },
  {
    name: "Maple Ridge HOA",
    number: "+15550103367",
    unread: true,
    messages: [{ from: "app", text: "Your estimate is ready to look at.", ago: 180 }],
  },
];

/**
 * Fill an app's phones with the busy-spring-week conversations. The app says how each text becomes its own record
 * (a Twilio message, a Quo message) through `record`; everything on the phone itself is done here.
 */
export function seedBusySpringWeek(lk: Lk<any>, state: PhoneState, record: (phone: PhoneRec, message: ConvMessage) => void) {
  state.phones = [];
  state.seq = 0;
  state.phoneSeq = 0;
  const now = lk.now();
  for (const spec of BUSY_SPRING_WEEK) {
    const phone = ensurePhone(state, spec.number, spec.name);
    for (const sm of spec.messages) {
      const at = now - sm.ago * 60_000;
      const m: ConvMessage = { id: nextId(state, "m"), from: sm.from, at, status: "delivered" };
      if (sm.text) m.text = sm.text;
      if (sm.attachment) m.attachment = sm.attachment;
      if (sm.from === "you") m.statusText = "Sent \u00b7 your app answered 200";
      phone.messages.push(m);
      record(phone, m);
    }
    phone.unread = !!spec.unread;
    phone.optedOut = !!spec.optedOut;
  }
}
