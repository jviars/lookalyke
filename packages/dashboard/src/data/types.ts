/**
 * Shapes the dashboard works with.
 *
 * These are the DTOs the server sends over `/_lookalyke/api/*` and `/_lookalyke/events`
 * (the contract is packages/server/API.md). `data/store.ts` is the only thing that fetches them.
 */

import type { ConnectDef } from "./connect";

export type AppId = string;

export type Category =
  | "Payments"
  | "Texting and calls"
  | "Email"
  | "AI"
  | "Sign-in"
  | "Domains and hosting"
  | "Storage and data"
  | "Accounting"
  | "Social"
  | "Print and mail"
  | "Suppliers"
  | "Work tools";

export type Mode = "normal" | "slow" | "errors" | "down";

/**
 * How a service's logo is drawn: a Simple Icons glyph, the company's own vector (brandLogos.ts), or, for an app
 * added in code through `extraApps`, its initials.
 */
export type Logo =
  | { kind: "icon"; icon: string; color?: string; scale?: number } // icon = key in logos.ts; no color => currentColor; scale > 1 gives a short wordmark more room
  | { kind: "svg"; id: string } // id = key in brandLogos.ts
  | { kind: "letters"; text: string };

export interface AppDef {
  id: AppId;
  name: string;
  category: Category;
  summary: string;
  logo: Logo;
  popular?: boolean;
  /** Path the fake answers on, e.g. "/stripe". */
  path: string;
  /** Services inside this app (Google). When present the sidebar shows them as a submenu. */
  parts?: AppPart[];
  /** Optional custom dashboard view (handoff: `panel?: "phone" | "inbox"`). */
  panel?: "phone" | "inbox";
  /** What the Connect panel shows: the fields this app needs and one command to check the connection. */
  connect: ConnectDef;
  /** The service's own API docs, opened from the "⋯" menu. Left out where I could not confirm a stable address. */
  docs?: string;
  /** The business number your app texts from (texting apps). */
  number?: { e164: string; display: string };
}

/**
 * A service inside an app that has several (Google: Sign-in, Calendar, Drive, Gmail, Gemini, Maps). Each part
 * shows under its app in the sidebar (Google > Gemini), has its own request count, status and Break things
 * setting, and can be turned on or off on its own.
 */
export interface AppPart {
  id: string;
  name: string;
  summary: string;
  logo: Logo;
  /** Where its calls land under the app's path, e.g. "/v1beta" for Gemini. Shown in the header. */
  path: string;
}

export interface TriggerDef {
  id: string;
  label: string;
  hint: string;
}

export type Tone = "ok" | "warn" | "error" | "muted";

export interface EventStatus {
  /** Status code or short word, shown in mono on the right: "402 card_declined", "Refused". */
  text: string;
  tone: Tone;
}

export interface WebhookDelivery {
  id: string;
  name: string; // invoice.payment_failed
  at: number;
  /** What the user's app answered. null while pending. */
  answered: number | null;
  /** Seconds until the next retry, when the app answered with an error. */
  retryInMin?: number;
  /** Why it did not arrive (connection refused, address not allowed). */
  error?: string;
}

export interface RequestDetail {
  tookMs: number;
  from: string;
  idempotencyKey?: string;
  /** Plain-words reason for a failure, with the setting that caused it. */
  whyFailed?: { text: string; linkLabel: string; to: string };
  sent: string;
  answered: string;
  webhooks: WebhookDelivery[];
}

export interface ActivityEvent {
  id: string;
  appId: AppId;
  /** Which part of the app answered (Google: "gemini"). */
  part?: string;
  kind: "request" | "webhook";
  at: number;
  /** Plain-English sentence, first. */
  sentence: string;
  /** Short title used on the app page list ("Pay invoice #1043"). */
  title: string;
  method: string;
  path: string;
  /** Free text that replaces "{App} · METHOD path" (webhook rows). */
  lineOverride?: string;
  status: EventStatus;
  httpStatus: number | null;
  /** Unresolved and worth a look. Pinned to the top group of Activity. */
  attention?: boolean;
  action?: { kind: "resend" | "bringUp" | "turnOn"; label: string };
  /** What was sent, what the fake answered, how long it took: the server records all three for every request. */
  detail: RequestDetail;
  /** Texts and email, AI, Webhooks: used by the Activity filters. */
  tag: "payments" | "texts" | "email" | "ai" | "webhook" | "other";
}

export interface SavedRecord {
  id: string;
  primary: string;
  secondary: string;
  meta: string;
  tone?: Tone;
}

export interface SavedCollection {
  id: string;
  label: string;
  records: SavedRecord[];
}

/* ---------- Customer's phone ---------- */

export type TextOutcome = "delivered" | "fails" | "never";

export interface PhoneMessage {
  id: string;
  /** "app" = your app's text (left); "you" = your reply as the customer (right). */
  from: "app" | "you";
  text?: string;
  attachment?: { name: string; size: string };
  at: number;
  status: string; // "Delivered" | "Sent · your app answered 200"
}

export interface Phone {
  id: string;
  name: string;
  number: string;
  unread: boolean;
  optedOut: boolean;
  nextOutcome: TextOutcome;
  tint: "teal" | "amber" | "slate" | "violet" | "rose";
  messages: PhoneMessage[];
  textsFromApp: number;
  repliesSent: number;
}

/* ---------- Test inbox (Resend, Mailgun) ---------- */

export interface Email {
  id: string;
  appId: AppId;
  from: string;
  to: string;
  subject: string;
  at: number;
  html: string;
  text: string;
  status: "delivered" | "bounced";
}

/* ---------- Break things ---------- */

export interface ServiceBehavior {
  mode: Mode;
  delaySec: number; // when slow
  errorStatus: 500 | 429 | 401; // when errors
}

/** The dashboard's names for the next card payment. `store.ts` maps them to the server's (`success`, `insufficient_funds`, ...). */
export type CardOutcome = "goes-through" | "declined" | "insufficient" | "expired";
export type CardScope = "next" | "every";

export interface SeedInfo {
  id: string;
  name: string;
  blurb: string;
  /** One-line version for the Activity rail: "40 clients, 12 open invoices, 6 texts waiting." */
  short: string;
  builtin: boolean;
}

/* ---------- Setup / access ---------- */

export interface Sandbox {
  id: string;
  name: string;
  /** Where it is used: "this computer", "worktree", "CI". Shown in the sandbox submenu. */
  usedBy: string;
  /** CI sandboxes start empty on every run. */
  empties?: boolean;
  /** Apps turned on in it (the active sandbox reads the live list). */
  appsOn: number;
  /** Had a request in the last few minutes: a green dot instead of a grey one. */
  active: boolean;
  /** lk_secret_... : the one secret key every app in this sandbox accepts. */
  secretKey: string;
  /** lk_public_... : for code that runs in a browser (Stripe's publishable key, Clerk's, ...). */
  publicKey: string;
  /** whsec_... per app: how your app checks that a webhook came from here. */
  webhookSecrets: Record<AppId, string>;
  /** Where each app's webhooks (or sign-in redirects) go. Changed in Setup. */
  webhookTargets: Record<AppId, string>;
  /** The machines running `lookalyke listen` for it (a hosted copy); left out when none is. */
  listening?: string[];
}

export interface Person {
  id: string;
  name: string;
  email: string;
  owner?: boolean;
  lastSeen: string;
}

export interface Invite {
  id: string;
  token: string;
  createdBy: string;
  /** ms epoch */
  expiresAt: number;
}

/**
 * An API key (lk_api_...) for scripts and AI agents. The key itself is only ever in the answer that made it (`key`);
 * after that the server knows only its hash, and `hint` ("lk_api_abcd…wxyz") is what tells keys apart.
 */
export interface ApiKey {
  id: string;
  name: string;
  /** The one sandbox it is for, or null for every sandbox. */
  sandbox: string | null;
  hint: string;
  createdAt: number;
  createdBy: string;
  lastUsedAt: number | null;
  /** Only on the answer that made it. */
  key?: string;
}

/**
 * Who is looking at the dashboard. "local" is sign-in off on the same machine ("This computer"); "admin" is the
 * admin token (CLI, scripts: acts as the owner, has no person); "apikey" is an API key (scripts and agents; it never
 * draws the dashboard); "anonymous" is nobody yet (sign-in or first run).
 */
export interface Session {
  mode: "local" | "account" | "admin" | "apikey" | "anonymous";
  person: Person | null;
  hasPassword: boolean;
  passkeys: Array<{ id: string; label: string; addedAt: number }>;
}

/** Per-person preferences: saved with the account (or on the server for local and admin callers). */
export interface Prefs {
  sidebarCollapsed: boolean | null;
  lastSandbox?: string;
}
