/** What the Twilio fake keeps for a sandbox. Plain JSON only: it is saved after every request. */
import type { Lk, TextOutcome } from "../../define-app.js";
import { emptyPhones, type PhoneState, type Step } from "./phones.js";
import { stableSid } from "./util.js";

/** The business number (the one your app texts from). */
export const BUSINESS_E164 = "+15550100199";
export const BUSINESS_DISPLAY = "(555) 010-0199";

export interface MediaRec {
  sid: string;
  contentType: string;
  /** Where the picture lives (the address your app gave, or this fake's placeholder for a customer's photo). */
  url: string;
  name: string;
}

/** One text message, as Twilio's Messages API shows it. */
export interface MsgRec {
  sid: string;
  direction: "outbound-api" | "inbound";
  to: string;
  /** What the API shows as `from`: null when a Messaging Service chose the sender. */
  from: string | null;
  /** The number that really sent it (or received it). */
  sender: string;
  serviceSid: string | null;
  body: string | null;
  status: "accepted" | "queued" | "sent" | "delivered" | "failed" | "undelivered" | "received";
  errorCode: number | null;
  errorMessage: string | null;
  segments: number;
  price: string | null;
  createdAt: number;
  sentAt: number | null;
  updatedAt: number;
  media: MediaRec[];
  /** The StatusCallback your app gave for this text. */
  statusCallback: string | null;
  /** What is still to happen to it, in order. */
  steps: Step[];
  /** How the phone's "next text" setting said this one would end. */
  plan: TextOutcome;
}

export interface NumRec {
  sid: string;
  phoneNumber: string;
  friendlyName: string;
  smsUrl: string;
  smsMethod: string;
  voiceUrl: string | null;
  voiceMethod: string;
  statusCallback: string;
  createdAt: number;
  updatedAt: number;
}

export interface CallRec {
  sid: string;
  to: string;
  from: string;
  url: string | null;
  statusCallback: string | null;
  createdAt: number;
}

export interface VerifyServiceRec {
  sid: string;
  friendlyName: string;
  codeLength: number;
  createdAt: number;
  updatedAt: number;
}

export interface VerificationRec {
  sid: string;
  serviceSid: string;
  to: string;
  channel: string;
  status: "pending" | "approved" | "canceled";
  code: string;
  createdAt: number;
  updatedAt: number;
  attempts: Array<{ sid: string; time: number; channel: string }>;
  checks: number;
}

export interface TwilioState extends PhoneState {
  /** Set once the business number exists (it needs the sandbox's keys to get its id, so it is made on first use). */
  booted: boolean;
  /** When the account was first used, for the dates on the account itself. */
  createdAt: number;
  messages: MsgRec[];
  numbers: NumRec[];
  calls: CallRec[];
  services: VerifyServiceRec[];
  verifications: VerificationRec[];
}

export const freshState = (): TwilioState => ({ ...emptyPhones(), booted: false, createdAt: 0, messages: [], numbers: [], calls: [], services: [], verifications: [] });

/** First-use setup: the account's business number exists from the start. */
export function boot(lk: Lk<TwilioState>) {
  const st = lk.state;
  if (st.booted) return;
  st.booted = true;
  const now = lk.now();
  st.createdAt = now;
  st.numbers.push(newNumber(lk, BUSINESS_E164, BUSINESS_DISPLAY, "business-number", now));
}

export function newNumber(lk: Lk<TwilioState>, e164: string, friendlyName: string, seed: string, now: number): NumRec {
  return {
    sid: stableSid(lk, "PN", `number:${seed}`),
    phoneNumber: e164,
    friendlyName,
    smsUrl: "",
    smsMethod: "POST",
    voiceUrl: null,
    voiceMethod: "POST",
    statusCallback: "",
    createdAt: now,
    updatedAt: now,
  };
}

/** The number your app texts from when it does not say (the first one on the account). */
export const defaultSender = (st: TwilioState) => st.numbers[0]?.phoneNumber ?? BUSINESS_E164;
