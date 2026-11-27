/**
 * Turns log rows and webhook deliveries into what the dashboard's Activity and app pages show: the plain sentence
 * first, the technical line under it, the status on the right, and what each request caused.
 */
import type { DeliveryRow, RequestRow, Store } from "./store.js";
import { redactBody } from "./redact.js";

export interface ActivityDto {
  id: string;
  appId: string;
  part?: string;
  kind: "request" | "webhook";
  at: number;
  sentence: string;
  title: string;
  method: string;
  path: string;
  lineOverride?: string;
  status: { text: string; tone: "ok" | "warn" | "error" | "muted" };
  httpStatus: number | null;
  attention?: boolean;
  action?: { kind: "resend" | "bringUp" | "turnOn"; label: string };
  detail: {
    tookMs: number;
    from: string;
    idempotencyKey?: string;
    whyFailed?: { text: string; linkLabel: string; to: string };
    sent: string;
    answered: string;
    webhooks: Array<{ id: string; name: string; at: number; answered: number | null; retryInMin?: number; error?: string }>;
  };
  tag: "payments" | "texts" | "email" | "ai" | "webhook" | "other";
}

export type AppNamer = (appId: string) => string;

/** A delivery to a private address on a hosted copy, with no \`lookalyke listen\` connected for its sandbox. */
export const WAITING_SENTENCE = "Waiting for your app: start `npx lookalyke listen` where it runs";

const minutes = (ms: number) => Math.max(1, Math.round(ms / 60_000));
const pretty = (s: string | null, ct?: string) => (s ? redactBody(s, ct) : "");

export function requestToActivity(r: RequestRow, store: Store, nameOf: AppNamer): ActivityDto {
  const deliveries = store.deliveriesForRequest(r.id);
  return {
    id: r.id,
    appId: r.appId,
    part: r.part ?? undefined,
    kind: "request",
    at: r.at,
    sentence: r.sentence,
    title: r.title,
    method: r.method,
    path: r.path + (r.query ? `?${r.query}` : ""),
    status: { text: r.statusText ?? String(r.status ?? ""), tone: r.tone },
    httpStatus: r.status,
    attention: r.attention || undefined,
    action: r.attention && r.action === "bringUp" ? { kind: "bringUp", label: "Bring back up" } : r.attention && r.action === "turnOn" ? { kind: "turnOn", label: "Turn on" } : undefined,
    detail: {
      tookMs: r.tookMs,
      from: `Your app \u00b7 ${r.fromAddr ?? "127.0.0.1"}`,
      idempotencyKey: r.idem ?? undefined,
      whyFailed: r.why ?? undefined,
      sent: r.reqBody ? r.reqBody : "(no body)",
      answered: r.resBody ?? (r.refused ? `No answer. ${nameOf(r.appId)} is set to Down, so the connection was dropped before anything was read.` : "(no body)"),
      webhooks: deliveries.map((d) => ({ id: d.id, name: d.event, at: d.createdAt, answered: d.statusCode, retryInMin: d.state === "retrying" && d.nextAt ? minutes(d.nextAt - Date.now()) : undefined, error: d.error ?? undefined })),
    },
    tag: r.tag,
  };
}

export function deliveryToActivity(d: DeliveryRow, nameOf: AppNamer, publicUrl: string): ActivityDto {
  let host = d.url;
  let urlPath = "";
  try {
    const u = new URL(d.url);
    host = u.host;
    urlPath = u.pathname + u.search;
  } catch {
    /* keep the raw text */
  }
  const app = nameOf(d.appId);
  const answered = d.statusCode;
  let sentence: string;
  let tone: ActivityDto["status"]["tone"] = "ok";
  let text: string;
  if (d.state === "delivered") {
    sentence = `${d.sentence ?? `Sent ${d.event} to your app`}. It answered ${answered}${d.via ? " (through lookalyke listen)" : ""}.`.replace(/\.\. /g, ". ");
    text = String(answered);
  } else if (d.state === "waiting") {
    sentence = WAITING_SENTENCE;
    text = "Waiting";
    tone = "warn";
  } else if (d.state === "pending") {
    sentence = `Sending ${d.event} to your app\u2026`;
    text = "Sending";
    tone = "muted";
  } else if (answered !== null) {
    tone = "error";
    text = `${answered} from your app`;
    sentence =
      d.state === "retrying" && d.nextAt
        ? `Your app answered a webhook with an error. Tries again in ${minutes(d.nextAt - Date.now())} min.`
        : `Your app answered a webhook with an error. Gave up after ${d.attempts} tries.`;
  } else {
    tone = "error";
    text = d.error && /isn't on the allowed list/.test(d.error) ? "Not sent" : "No answer";
    sentence = /isn't on the allowed list/.test(d.error ?? "")
      ? `Didn't send ${d.event}: ${d.error}`
      : d.state === "retrying" && d.nextAt
        ? `Couldn't reach your app. Tries again in ${minutes(d.nextAt - Date.now())} min.`
        : `Couldn't reach your app. Gave up after ${d.attempts} tries.`;
  }
  const bad = d.state === "retrying" || d.state === "failed";
  const via = d.via ? ` \u00b7 through lookalyke listen on ${d.via}` : "";
  return {
    id: d.id,
    appId: d.appId,
    part: d.part ?? undefined,
    kind: "webhook",
    at: d.createdAt,
    sentence,
    title: d.event,
    method: "POST",
    path: urlPath || "/",
    lineOverride: `${app} webhook \u00b7 \u2192 ${host}${urlPath} ${d.event}`,
    status: { text, tone },
    httpStatus: answered,
    attention: bad || d.state === "waiting" || undefined,
    action: bad ? { kind: "resend", label: "Send again" } : undefined,
    detail: {
      tookMs: d.tookMs ?? 0,
      from: `${app} fake \u00b7 ${publicUrl.replace(/^https?:\/\//, "")}${via}`,
      whyFailed: d.error && /allowed list/.test(d.error) ? { text: d.error, linkLabel: "Change in Setup", to: "/setup#webhooks" } : undefined,
      sent: pretty(d.payload, d.contentType),
      answered: d.responseBody ? pretty(d.responseBody) : d.error ? d.error : "(nothing yet)",
      webhooks: [],
    },
    tag: "webhook",
  };
}

/**
 * A sandbox's Activity, newest first. Requests that were turned away because a service is Down are folded into one
 * row per service ("Cloudflare is set to Down, so 2 requests were turned away") with Bring back up on it.
 */
export function buildActivity(store: Store, sandboxId: string, nameOf: AppNamer, publicUrl: string, opts: { limit?: number; appId?: string } = {}): ActivityDto[] {
  const reqs = store.listRequests(sandboxId, { limit: opts.limit ?? 500, appId: opts.appId });
  const hooks = store.listDeliveries(sandboxId, { limit: opts.limit ?? 500, appId: opts.appId });
  const refusedByApp = new Map<string, RequestRow[]>();
  const out: ActivityDto[] = [];
  for (const r of reqs) {
    if (r.refused) {
      const k = `${r.appId}:${r.part ?? ""}`;
      refusedByApp.set(k, [...(refusedByApp.get(k) ?? []), r]);
      continue;
    }
    out.push(requestToActivity(r, store, nameOf));
  }
  for (const [, rows] of refusedByApp) {
    const newest = rows[0]!;
    const base = requestToActivity(newest, store, nameOf);
    const n = rows.length;
    base.sentence = `${nameOf(newest.appId)} is set to Down, so ${n === 1 ? "a request was" : `${n} requests were`} turned away`;
    out.push(base);
  }
  for (const d of hooks) out.push(deliveryToActivity(d, nameOf, publicUrl));
  out.sort((a, b) => b.at - a.at);
  return out;
}
