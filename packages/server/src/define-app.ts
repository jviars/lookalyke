/**
 * What an app is.
 *
 * Every app, built in or community, has the same shape (handoff, section 4: "borrow emulate's defineEmulator idea
 * and add what the dashboard needs"). It names itself, says where its service carries its key, holds its own state,
 * answers its routes, and says what it can make happen from outside (triggers).
 *
 *   export default defineApp({
 *     id: "stripe", name: "Stripe", path: "/stripe",
 *     auth: [{ kind: "bearer" }, { kind: "basic-user" }],
 *     error: (status, message) => json({ error: { message } }, status),
 *     state: () => ({ customers: [] }),
 *     routes(app) { app.post("/v1/customers", (c) => { const lk = lkOf(c); ... }) },
 *   })
 *
 * A request reaches `routes` only after Lookalyke has found the sandbox from the key, checked the app is turned on,
 * and applied Break things. Handlers read and change `lk.state`; it is saved when the request ends.
 */
import type { Context, Hono } from "hono";

/** Thin-spaced middle dot the dashboard uses between short facts ("Stripe \u00b7 invoice #1043"). */
export const DOT = "\u2009\u00b7\u2009";

export type Mode = "normal" | "slow" | "errors" | "down";
export type Tone = "ok" | "warn" | "error" | "muted";
export type Tag = "payments" | "texts" | "email" | "ai" | "webhook" | "other";

/** Where a service carries its key. The first extractor that yields a known key wins. */
export type KeyExtractor =
  | { kind: "bearer" } // Authorization: Bearer <key>
  | { kind: "basic-user" } // Authorization: Basic base64(<key>:)   (Stripe's curl -u)
  | { kind: "basic-pass" } // Authorization: Basic base64(<anything>:<key>)   (Twilio's auth token, Mailgun's api:key)
  | { kind: "raw-authorization" } // Authorization: <key>   (Quo)
  | { kind: "header"; name: string } // x-api-key: <key>
  | { kind: "authorization-prefix"; prefix: string } // Authorization: Key <key>   (fal)
  | { kind: "query"; name: string } // ?key=<key>   (Google Maps)
  /**
   * AWS Signature Version 4: the access key id from `Authorization: AWS4-HMAC-SHA256 Credential=<id>/...` or a presigned
   * URL's `X-Amz-Credential=<id>/...`. The id is the sandbox's PUBLIC key (it travels in clear on every request), so the
   * request arrives as a public-key request; the app must check the signature with the secret key itself before answering.
   */
  | { kind: "aws-sigv4" }
  /**
   * HTTP Digest (RFC 7616): the `username` of `Authorization: Digest username="<id>", ...`. As with SigV4 the username is
   * the sandbox's PUBLIC key and the app checks the response hash with the secret key (MongoDB Atlas API keys).
   */
  | { kind: "digest-user" };

export interface Note {
  /** Plain English, first: "Card ending 0341 was declined for invoice #1043, Maple Ridge HOA, $1,240.00". */
  sentence?: string;
  /** Short title for the app page list: "Pay invoice #1043". */
  title?: string;
  /** Why it failed, in plain words, with the setting that caused it. */
  why?: { text: string; linkLabel: string; to: string };
  idempotencyKey?: string;
  /** Needs a look even though the status was fine. */
  attention?: boolean;
  /** Which part of an app answered (Google: "gemini"). The pipeline fills it from `partOf` when the route does not. */
  part?: string;
  tag?: Tag;
}

export interface WebhookEvent {
  /** The event's name: "invoice.payment_failed". */
  type: string;
  /** The body to send. An object is sent as JSON; with `form: true` it is sent form-encoded (Twilio). */
  payload: unknown;
  form?: boolean;
  /** Extra places to send it (Stripe's registered webhook endpoints), each with its own signing secret. */
  targets?: Array<{ url: string; secret?: string }>;
  /** Do not also send it to the sandbox's own "webhooks go to" address. */
  onlyTargets?: boolean;
  /** Plain-English line for the Activity row. */
  sentence?: string;
  /** Headers the app wants on top of the signature (Twilio puts its signature over the URL, so it needs the URL). */
  headers?: Record<string, string>;
  /** Override the signing secret (default: the sandbox's signing secret for this app). */
  secret?: string;
}

export interface DeliveryRef {
  id: string;
  url: string;
  event: string;
}

/** The context every handler gets: `lkOf(c)`. */
export interface Lk<S = Record<string, any>> {
  sandbox: { id: string; name: string; secretKey: string; publicKey: string };
  app: { id: string; name: string; path: string };
  part?: string;
  /** Which of the sandbox's keys this request carried. A public key may only do what a real public key can. */
  keyKind: "secret" | "public";
  /** This app's records for this sandbox. Change it freely; it is saved when the request ends. */
  state: S;
  /** Dashboard-controlled settings for this app (Stripe's next card outcome). Saved with the state. */
  settings: Record<string, any>;
  /** The address clients use to reach Lookalyke, with no path: http://127.0.0.1:4100 */
  publicUrl: string;
  /** publicUrl + this app's path: http://127.0.0.1:4100/stripe */
  appUrl: string;
  /** Milliseconds since the epoch. Tests and demos can move it. */
  now(): number;
  /** A readable random id: `lk.id("in")` -> `in_1Nf9xKq2`. */
  id(prefix: string, len?: number): string;
  /**
   * An access token this app issues (OAuth: Google, GitHub, Clerk, ...). It carries the sandbox's id, signed with the
   * sandbox's secret key, so when your app sends it back Lookalyke knows whose data it is, with no key lookup, and a
   * made-up one is refused. `lk.token("ya29.")` -> `ya29.lkt_main_Xk2...`. Rotating the sandbox's keys ends them all.
   * The app still checks the token against what it issued (`state`).
   */
  token(prefix?: string): string;
  /** Describe this request for Activity. Call it from the route; later calls fill in what earlier ones left out. */
  note(n: Note): void;
  /** Send a webhook the way the real service would: signed, retried, visible in Activity. */
  emit(e: WebhookEvent): DeliveryRef[];
  /** Where this sandbox's "webhooks go to" for this app points, or null if unset. */
  webhookTarget(): string | null;
  /** This sandbox's signing secret for this app (whsec_...). */
  webhookSecret(): string;
  /** Break things for this app and part, as set right now. */
  behavior(part?: string): { mode: Mode; delaySec: number; errorStatus: number };
  /** The id of the request being answered (so a trigger or a webhook can name its cause). */
  requestId: string | null;
  /** Another app's records in this sandbox (OpenAI and Anthropic share one set of reply rules). Saved with that app. */
  stateOf(appId: string): any;
  /** How a webhook you sent turned out: "pending" | "delivered" | "retrying" | "failed" | "waiting" (for `lookalyke listen`), and what your app answered (its status and body). */
  deliveryStatus(id: string): { state: "pending" | "delivered" | "retrying" | "failed" | "waiting"; statusCode: number | null; error: string | null; responseBody: string | null } | null;
}

export type FakeBindings = { lk: Lk<any> };
export type FakeEnv = { Bindings: FakeBindings };
export type FakeApp = Hono<FakeEnv>;
export type FakeContext = Context<FakeEnv>;

/** Read the Lookalyke context off a handler's `c`. */
export const lkOf = <S = Record<string, any>>(c: Context<FakeEnv>): Lk<S> => c.env.lk as Lk<S>;

export interface TriggerResult {
  /** What to tell the person: "Sent invoice.paid and payment_intent.succeeded". */
  message: string;
}

export interface Trigger<S = Record<string, any>> {
  id: string;
  /** "A card payment goes through" */
  label: string;
  /** Under the label: "Stripe · invoice #1043". Read from the app's own state, so it names something real. */
  hint: (lk: Lk<S>) => string;
  /** Run it, with whatever the person or the CLI gave. */
  run: (lk: Lk<S>, params: Record<string, string | undefined>) => Promise<TriggerResult> | TriggerResult;
}

export interface SeedInfo {
  id: string;
  name: string;
  blurb: string;
  /** One line for the Activity rail. */
  short: string;
  builtin: boolean;
}

/* ---------- what an app shows in its dashboard panels ---------- */

export type TextOutcome = "delivered" | "fails" | "never";

export interface PhoneMessageDto {
  id: string;
  /** "app" = your app's text (left); "you" = your reply as the customer (right). */
  from: "app" | "you";
  text?: string;
  attachment?: { name: string; size: string };
  at: number;
  /** "Delivered", "Sent \u00b7 your app answered 200", "Sending\u2026", "Failed" */
  status: string;
}

export interface PhoneDto {
  id: string;
  name: string;
  /** Display form: (555) 010-4471 */
  number: string;
  unread: boolean;
  optedOut: boolean;
  /** How your app's NEXT text to this person ends. */
  nextOutcome: TextOutcome;
  tint: "teal" | "amber" | "slate" | "violet" | "rose";
  messages: PhoneMessageDto[];
  textsFromApp: number;
  repliesSent: number;
}

/** The customer's phone (Quo and Twilio): you hold a customer's phone, your app's texts arrive on it, you reply. */
export interface PhonePanel<S = Record<string, any>> {
  /** The business number your app texts from, display form: (555) 010-0100 */
  businessNumber: string;
  list(lk: Lk<S>): PhoneDto[];
  add(lk: Lk<S>, input: { name?: string; number: string }): PhoneDto;
  update(lk: Lk<S>, id: string, patch: { name?: string; optedOut?: boolean; nextOutcome?: TextOutcome }): PhoneDto | null;
  remove(lk: Lk<S>, id: string): void;
  /** The customer texts your app: store it and post the same inbound-message webhook the real service would. */
  send(lk: Lk<S>, id: string, input: { text?: string; attachment?: { name: string; size: string } }): Promise<PhoneMessageDto | null> | PhoneMessageDto | null;
  markRead(lk: Lk<S>, id: string): void;
}

export interface EmailDto {
  id: string;
  from: string;
  to: string;
  subject: string;
  at: number;
  html: string;
  text: string;
  status: "delivered" | "bounced";
}

/** Every email the app sent, rendered (Resend and Mailgun): a test inbox in the spirit of Mailpit. */
export interface InboxPanel<S = Record<string, any>> {
  list(lk: Lk<S>): EmailDto[];
}

export interface SavedRecordDto {
  id: string;
  primary: string;
  secondary: string;
  meta: string;
  tone?: "ok" | "warn" | "error" | "muted";
}

/** The "Saved data" tab: the fake's records, grouped (customers, invoices, cards). */
export interface DataPanel<S = Record<string, any>> {
  collections(lk: Lk<S>): Array<{ id: string; label: string; records: SavedRecordDto[] }>;
}

export interface AppDefinition<S = Record<string, any>> {
  id: string;
  name: string;
  /** Where it answers: "/stripe". */
  path: string;
  category: string;
  /** One line on what it covers, for its card on the dashboard's Apps page (an app added through `extraApps`). */
  summary?: string;
  /** Where this service carries its key. */
  auth: KeyExtractor[];
  /** The service's own error format, for a refused key, a turned-off app, and Break things' Errors mode. */
  error(status: number, message: string, c: Context): Response | Promise<Response>;
  /** Fresh records for a sandbox. Must be JSON-serializable. */
  state(): S;
  /** Dashboard-controlled settings and their defaults (Stripe: the next card outcome). */
  settings?: () => Record<string, any>;
  /** Register this app's routes. Paths are relative to `path`: "/v1/customers". */
  routes(app: FakeApp): void;
  /** What a public key (lk_public_...) may do. Default: nothing. */
  publicKeyAllows?(method: string, path: string): boolean;
  /** For apps made of parts (Google): which part answers this path. */
  partOf?(path: string): string | undefined;
  /**
   * Browser-facing paths that carry no key (OAuth consent pages and token exchanges). The sandbox is found from the
   * request itself (a client_id), never guessed. Everything else needs a key.
   */
  open?: {
    match(method: string, path: string): boolean;
    /** Return the sandbox id this request is for, or null to refuse it. */
    sandboxId(info: { path: string; query: URLSearchParams; form: Record<string, string>; sandboxes: Array<{ id: string; secretKey: string; publicKey: string }> }): string | null;
  };
  /** How to sign a webhook. Default: unsigned. */
  sign?(args: SignArgs): Record<string, string>;
  /**
   * The body to send on this try, for a service that stamps each try rather than the event: Linear's
   * `webhookTimestamp` is when the webhook was sent, and its SDK refuses one more than a minute old, so a retry that
   * repeated the first body byte for byte could never be accepted. Called before `sign` on every try (retries and
   * "Send again" included) with the body as first queued; return it unchanged when there is nothing to re-stamp.
   */
  restamp?(args: { body: string; payload: unknown; contentType: string; event: string; attempt: number; nowMs: number }): string;
  /** What this app can make happen from outside. */
  triggers?: Trigger<S>[];
  /** Fill the state for a named seed ("busy-spring-week"). An app with no entry keeps whatever it has. */
  seeds?: Record<string, (lk: Lk<S>) => void>;
  /** A default sentence and title for a route that did not call `lk.note`. */
  describe?(req: { method: string; path: string; status: number; query: URLSearchParams; body: string | null; response: string | null; tookMs: number; lk: Lk<S> }): Note | void;
  /** Events this app can send (shown in the Webhooks tab's filter). */
  events?: string[];
  /** Notes on how this fake differs from the real service, for the docs. */
  notes?: string[];
  /** Dashboard panels. */
  phone?: PhonePanel<S>;
  inbox?: InboxPanel<S>;
  data?: DataPanel<S>;
}

export interface SignArgs {
  secret: string;
  url: string;
  body: string;
  /** The raw payload object (Twilio signs the sorted form fields, not the encoded body). */
  payload: unknown;
  contentType: string;
  event: string;
  deliveryId: string;
  /** Seconds since the epoch. */
  timestamp: number;
  /** Which try this is: 1 the first time, 2 for the first retry (Square's square-retry-number counts from there). The engine always sets it. */
  attempt?: number;
  /** When the event was first queued, in milliseconds since the epoch (the same on every retry). */
  firstSentAt?: number;
  /** What the previous try got back, on a retry: the HTTP status, or null with `lastError` when nothing answered. */
  lastStatus?: number | null;
  lastError?: string | null;
}

export function defineApp<S = Record<string, any>>(def: AppDefinition<S>): AppDefinition<S> {
  return def;
}

/* ---------- small helpers every fake wants ---------- */

export const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });

/** Reads a request body as an object, whatever the client sent: JSON, form-encoded (with Stripe's nested brackets), or nothing. */
export async function readBody(c: Context): Promise<Record<string, any>> {
  const ct = (c.req.header("content-type") ?? "").toLowerCase();
  const raw = await c.req.text();
  if (!raw) return {};
  if (ct.includes("json") || /^\s*[{[]/.test(raw)) {
    try {
      const v = JSON.parse(raw);
      return v && typeof v === "object" ? (v as Record<string, any>) : {};
    } catch {
      return {};
    }
  }
  if (ct.includes("x-www-form-urlencoded") || raw.includes("=")) return parseForm(raw);
  return {};
}

/** `a[b][0]=x&a[b][1]=y&c=z` -> { a: { b: ["x", "y"] }, c: "z" } (how Stripe and Twilio send forms). */
export function parseForm(raw: string): Record<string, any> {
  const out: Record<string, any> = {};
  for (const [key, value] of new URLSearchParams(raw)) setDeep(out, key, value);
  return out;
}

function setDeep(target: Record<string, any>, key: string, value: string) {
  const parts = key.replace(/\]/g, "").split("[");
  let cur: any = target;
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i]!;
    const last = i === parts.length - 1;
    const next = parts[i + 1];
    if (last) {
      if (part === "") {
        if (Array.isArray(cur)) cur.push(value);
      } else if (Array.isArray(cur)) cur[Number(part)] = value;
      else if (cur[part] !== undefined && !Array.isArray(cur[part])) cur[part] = [cur[part], value];
      else if (Array.isArray(cur[part])) cur[part].push(value);
      else cur[part] = value;
    } else {
      const wantsArray = next === "" || /^\d+$/.test(next ?? "");
      if (Array.isArray(cur)) {
        const idx = part === "" ? cur.length : Number(part);
        cur[idx] ??= wantsArray ? [] : {};
        cur = cur[idx];
      } else {
        cur[part] ??= wantsArray ? [] : {};
        cur = cur[part];
      }
    }
  }
}
