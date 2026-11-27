/** What the Quo fake keeps for a sandbox. Plain JSON only: it is saved after every request. */
import type { Lk, TextOutcome } from "../../define-app.js";
import { emptyPhones, type PhoneState, type Step } from "../twilio/phones.js";
import { stableId } from "./util.js";

/** The business number (the one your app texts from). */
export const BUSINESS_E164 = "+15550100100";
export const BUSINESS_DISPLAY = "(555) 010-0100";

export interface QMedia {
  url: string;
  type: string;
  name: string;
}

/** One text message, as Quo's Messages API shows it. */
export interface QMsg {
  id: string;
  /** Who it went to (for a text your app sent) or the business number (for a customer's reply). */
  to: string[];
  from: string;
  text: string;
  phoneNumberId: string;
  conversationId: string;
  direction: "incoming" | "outgoing";
  userId: string | null;
  status: "queued" | "sent" | "delivered" | "undelivered" | "received";
  createdAt: number;
  updatedAt: number;
  media: QMedia[];
  /** What is still to happen to it, in order. */
  steps: Step[];
  plan: TextOutcome;
}

export interface QContact {
  id: string;
  externalId: string | null;
  source: string | null;
  sourceUrl: string | null;
  defaultFields: {
    company: string | null;
    emails: Array<{ name: string; value: string | null; id: string }>;
    firstName: string | null;
    lastName: string | null;
    phoneNumbers: Array<{ name: string; value: string | null; id: string }>;
    role: string | null;
  };
  customFields: unknown[];
  createdAt: number;
  updatedAt: number;
  createdByUserId: string;
}

export interface QWebhook {
  id: string;
  kind: "messages" | "calls" | "call-summaries" | "call-transcripts";
  label: string | null;
  status: "enabled" | "disabled";
  url: string;
  /** The signing key, base64, as Quo hands it out when the webhook is made. */
  key: string;
  events: string[];
  resourceIds: string[];
  createdAt: number;
  updatedAt: number;
}

/** A webhook made through Quo's current API (POST /webhooks, 2026-03-30): numeric id, `whsec_` key, Standard Webhooks signatures. */
export interface QHook {
  id: string;
  label: string | null;
  status: "enabled" | "disabled";
  url: string;
  /** `whsec_` and a base64 key, as Quo hands it out. */
  key: string;
  events: string[];
  resourceIds: string[];
  createdAt: number;
  updatedAt: number;
}

export interface QuoState extends PhoneState {
  /** Set once the account's first-use records exist (they need the sandbox's keys to get their ids). */
  booted: boolean;
  createdAt: number;
  messages: QMsg[];
  contacts: QContact[];
  webhooks: QWebhook[];
  /** Webhooks made through the current API; `webhooks` holds the legacy v1 ones. */
  hooks: QHook[];
}

export const freshState = (): QuoState => ({ ...emptyPhones(), booted: false, createdAt: 0, messages: [], contacts: [], webhooks: [], hooks: [] });

export function boot(lk: Lk<QuoState>) {
  const st = lk.state;
  st.hooks ??= []; // a sandbox saved before the current API was added
  if (st.booted) return;
  st.booted = true;
  st.createdAt = lk.now();
}

/* ---------- the ids that belong to the sandbox ---------- */

export const numberId = (lk: Lk<any>) => stableId(lk, "PN", "number");
export const userId = (lk: Lk<any>) => stableId(lk, "US", "user");
export const orgId = (lk: Lk<any>) => stableId(lk, "OR", "org");
export const groupId = (lk: Lk<any>) => stableId(lk, "GR", "group");
/** One conversation per customer number. */
export const conversationId = (lk: Lk<any>, customers: string[]) => stableId(lk, "CN", `conversation:${[...customers].sort().join(",")}`);
