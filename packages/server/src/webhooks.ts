/**
 * Webhooks out. Signed exactly like the real service (the app's `sign`), retried with backoff on failure, each
 * delivery recorded so the dashboard can show it and send it again. Only sent to addresses the owner allows: on a
 * public server this stops Lookalyke being used to reach machines on a private network.
 */
import type { ServerConfig } from "./config.js";
import { isLoopback } from "./config.js";
import type { DeliveryRef, SignArgs, WebhookEvent } from "./define-app.js";
import { makeId } from "./ids.js";
import type { DeliveryRow, Store } from "./store.js";

/** Seconds until each retry, as the real services do it (the first one is "tries again in 1 min"). */
export const RETRY_SECONDS = [60, 300, 1800, 7200];
export const MAX_ATTEMPTS = RETRY_SECONDS.length + 1;

export type Signer = (appId: string) => ((args: SignArgs) => Record<string, string>) | undefined;

export interface EngineDeps {
  store: Store;
  config: ServerConfig;
  signerFor: Signer;
  /** Called whenever a delivery's state changes, so Activity can update. */
  onChange: (d: DeliveryRow) => void;
  fetchImpl?: typeof fetch;
}

export function hostMatches(url: URL, entry: string): boolean {
  const e = entry.trim().toLowerCase();
  if (!e) return false;
  const host = url.hostname.toLowerCase();
  const withPort = `${host}${url.port ? `:${url.port}` : ""}`;
  return e === withPort || e === host || e === `[${host.replace(/^\[|\]$/g, "")}]`;
}

export class WebhookEngine {
  private timer: ReturnType<typeof setInterval> | null = null;
  private inFlight = new Set<string>();
  /** Owner-edited allowlist (in the database); the config's list and the loopback rule come on top. */
  constructor(private deps: EngineDeps) {}

  /* ----- the allowlist ----- */

  allowedHosts(): string[] {
    const stored = this.deps.store.meta("webhook_hosts");
    return stored ? (JSON.parse(stored) as string[]) : this.deps.config.allowedWebhookHosts;
  }
  setAllowedHosts(hosts: string[]) {
    this.deps.store.setMeta("webhook_hosts", JSON.stringify([...new Set(hosts.map((h) => h.trim()).filter(Boolean))]));
  }
  check(rawUrl: string): { ok: true; url: URL } | { ok: false; reason: string } {
    let url: URL;
    try {
      url = new URL(rawUrl);
    } catch {
      return { ok: false, reason: "That isn't a web address." };
    }
    if (url.protocol !== "http:" && url.protocol !== "https:") return { ok: false, reason: "Webhooks go to http or https addresses only." };
    const hosts = this.allowedHosts();
    if (hosts.some((h) => hostMatches(url, h))) return { ok: true, url };
    // On a copy that only this machine can reach, the machine's own addresses are allowed without being listed.
    if (isLoopback(this.deps.config.host) && isLoopback(url.hostname.replace(/^\[|\]$/g, ""))) return { ok: true, url };
    const shown = `${url.hostname}${url.port ? `:${url.port}` : ""}`;
    return { ok: false, reason: `${shown} isn't on the allowed list.` };
  }

  /* ----- sending ----- */

  /** Queue a webhook to each target. Returns what was queued; a target that is not allowed is recorded as failed so it shows up. */
  enqueue(args: { sandboxId: string; appId: string; part?: string | null; requestId: string | null; event: WebhookEvent; targets: Array<{ url: string; secret: string }> }): DeliveryRef[] {
    const out: DeliveryRef[] = [];
    const seen = new Set<string>();
    const t = Date.now();
    for (const target of args.targets) {
      if (!target.url || seen.has(target.url)) continue;
      seen.add(target.url);
      const verdict = this.check(target.url);
      const payload = args.event.form ? new URLSearchParams(flatten(args.event.payload)).toString() : JSON.stringify(args.event.payload);
      const row: DeliveryRow = {
        id: makeId("whd", 10),
        sandboxId: args.sandboxId,
        appId: args.appId,
        part: args.part ?? null,
        requestId: args.requestId,
        event: args.event.type,
        url: target.url,
        payload,
        headers: args.event.headers ?? {},
        contentType: args.event.form ? "application/x-www-form-urlencoded" : "application/json",
        state: verdict.ok ? "pending" : "failed",
        attempts: 0,
        statusCode: null,
        responseBody: null,
        error: verdict.ok ? null : verdict.reason,
        nextAt: null,
        createdAt: t,
        updatedAt: t,
        tookMs: null,
        secret: target.secret,
        sentence: args.event.sentence ?? null,
      };
      this.deps.store.insertDelivery(row);
      out.push({ id: row.id, url: row.url, event: row.event });
      this.deps.onChange(row);
      if (verdict.ok) setImmediate(() => void this.attempt(row.id));
    }
    return out;
  }

  /** One try. Success is any 2xx; anything else (or no answer) is retried on the schedule until the tries run out. */
  async attempt(id: string): Promise<void> {
    if (this.inFlight.has(id)) return;
    const d = this.deps.store.getDelivery(id);
    if (!d || d.state === "delivered") return;
    this.inFlight.add(id);
    const started = Date.now();
    try {
      const verdict = this.check(d.url);
      if (!verdict.ok) {
        this.finish(d, { state: "failed", error: verdict.reason, statusCode: null, tookMs: 0 });
        return;
      }
      const sign = this.deps.signerFor(d.appId);
      const timestamp = Math.floor(Date.now() / 1000);
      const headers: Record<string, string> = {
        "content-type": d.contentType,
        "user-agent": "Lookalyke/0.1 (+webhooks)",
        "x-lookalyke-delivery": d.id,
        ...(sign && d.secret ? sign({ secret: d.secret, url: d.url, body: d.payload, payload: safeParse(d.payload, d.contentType), contentType: d.contentType, event: d.event, deliveryId: d.id, timestamp }) : {}),
        ...d.headers,
      };
      let res: Response | null = null;
      let error: string | null = null;
      try {
        res = await (this.deps.fetchImpl ?? fetch)(d.url, { method: "POST", headers, body: d.payload, redirect: "manual", signal: AbortSignal.timeout(10_000) });
      } catch (e: any) {
        error = describeNetworkError(e);
      }
      const tookMs = Date.now() - started;
      if (res) {
        const text = (await res.text().catch(() => "")).slice(0, 4000);
        if (res.status >= 200 && res.status < 300) {
          this.finish(d, { state: "delivered", statusCode: res.status, responseBody: text, error: null, tookMs, attempts: d.attempts + 1, nextAt: null });
          return;
        }
        this.scheduleRetry(d, { statusCode: res.status, responseBody: text, error: null, tookMs });
        return;
      }
      this.scheduleRetry(d, { statusCode: null, responseBody: null, error, tookMs });
    } finally {
      this.inFlight.delete(id);
    }
  }

  private scheduleRetry(d: DeliveryRow, r: { statusCode: number | null; responseBody: string | null; error: string | null; tookMs: number }) {
    const attempts = d.attempts + 1;
    if (attempts >= MAX_ATTEMPTS) {
      this.finish(d, { state: "failed", attempts, nextAt: null, ...r });
      return;
    }
    const wait = RETRY_SECONDS[attempts - 1]! * 1000 * this.deps.config.retryScale;
    this.finish(d, { state: "retrying", attempts, nextAt: Date.now() + wait, ...r });
  }

  private finish(d: DeliveryRow, patch: Partial<DeliveryRow>) {
    this.deps.store.updateDelivery(d.id, patch as any);
    const next = this.deps.store.getDelivery(d.id);
    if (next) this.deps.onChange(next);
  }

  /** Send again now, as the dashboard's button does. Starts the tries over. */
  async resend(id: string): Promise<DeliveryRow | null> {
    const d = this.deps.store.getDelivery(id);
    if (!d) return null;
    this.deps.store.updateDelivery(id, { state: "pending", attempts: 0, nextAt: null, error: null });
    await this.attempt(id);
    return this.deps.store.getDelivery(id);
  }

  /* ----- the retry clock ----- */

  start() {
    if (this.timer) return;
    this.timer = setInterval(() => {
      for (const d of this.deps.store.dueDeliveries(Date.now())) void this.attempt(d.id);
    }, 250);
    this.timer.unref?.();
  }
  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }
}

function describeNetworkError(e: any): string {
  const code = e?.cause?.code ?? e?.code;
  if (code === "ECONNREFUSED") return "Connection refused: nothing is listening at that address.";
  if (code === "ENOTFOUND") return "That host name doesn't exist.";
  if (code === "ECONNRESET") return "The connection was dropped.";
  if (e?.name === "TimeoutError" || code === "UND_ERR_CONNECT_TIMEOUT") return "Your app didn't answer within 10 seconds.";
  return e?.message ? String(e.message).slice(0, 200) : "Couldn't reach your app.";
}

function safeParse(body: string, contentType: string): unknown {
  try {
    if (contentType.includes("json")) return JSON.parse(body);
    return Object.fromEntries(new URLSearchParams(body));
  } catch {
    return body;
  }
}

/** { a: { b: 1 } } -> [["a[b]", "1"]]. Twilio and other form webhooks are flat; this keeps nested values from becoming "[object Object]". */
function flatten(v: unknown, prefix = ""): Array<[string, string]> {
  if (v == null) return [];
  if (typeof v !== "object") return [[prefix, String(v)]];
  const out: Array<[string, string]> = [];
  for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
    const key = prefix ? `${prefix}[${k}]` : k;
    if (val && typeof val === "object") out.push(...flatten(val, key));
    else if (val !== undefined && val !== null) out.push([key, String(val)]);
  }
  return out;
}
