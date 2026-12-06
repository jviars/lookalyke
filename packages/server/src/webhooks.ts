/**
 * Webhooks out. Signed exactly like the real service (the app's `sign`), retried with backoff on failure, each
 * delivery recorded so the dashboard can show it and send it again. Only sent to addresses the owner allows: on a
 * public server this stops Lookalyke being used to reach machines on a private network.
 */
import type { ServerConfig } from "./config.js";
import { isLoopback, isPrivateHost } from "./config.js";
import type { DeliveryRef, SignArgs, WebhookEvent } from "./define-app.js";
import { makeId } from "./ids.js";
import { VERSION } from "./version.js";
import type { Relay, RelayOutcome } from "./relay.js";
import type { DeliveryRow, Store } from "./store.js";

/**
 * Seconds until each retry (the first one is "tries again in 1 min"): one schedule for every app. The real services
 * each keep their own (Quo tries 8 times, the first 5 s later; Mailgun waits 5 min and stops on a 406; Intuit wants an
 * answer inside 3 s), so this exercises an app's handling of a retried delivery, not a vendor's exact timing.
 */
export const RETRY_SECONDS = [60, 300, 1800, 7200];
export const MAX_ATTEMPTS = RETRY_SECONDS.length + 1;

export type Signer = (appId: string) => ((args: SignArgs) => Record<string, string>) | undefined;
export type Restamper = (appId: string) => ((args: { body: string; payload: unknown; contentType: string; event: string; attempt: number; nowMs: number }) => string) | undefined;

export interface EngineDeps {
  store: Store;
  config: ServerConfig;
  signerFor: Signer;
  /** An app's `restamp`, for services whose body carries the time of each try (see AppDefinition.restamp). */
  restampFor?: Restamper;
  /** Called whenever a delivery's state changes, so Activity can update. */
  onChange: (d: DeliveryRow) => void;
  /** `lookalyke listen` connections: how a hosted copy reaches an app on someone's own machine. */
  relay: Relay;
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
  /** `relay`: a private address on a hosted copy, sent through the sandbox's `lookalyke listen` rather than fetched. */
  check(rawUrl: string): { ok: true; url: URL; relay?: true } | { ok: false; reason: string } {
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
    const host = url.hostname.replace(/^\[|\]$/g, "");
    if (isLoopback(this.deps.config.host)) {
      if (isLoopback(host)) return { ok: true, url };
    } else if (isPrivateHost(host)) return { ok: true, url, relay: true };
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
        via: null,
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
      // What goes on the wire this time: the stored body, unless the app stamps each try (Linear's webhookTimestamp).
      const restamp = this.deps.restampFor?.(d.appId);
      const body = restamp ? restamp({ body: d.payload, payload: safeParse(d.payload, d.contentType), contentType: d.contentType, event: d.event, attempt: d.attempts + 1, nowMs: Date.now() }) : d.payload;
      const headers: Record<string, string> = {
        "content-type": d.contentType,
        "user-agent": `Lookalyke/${VERSION} (+webhooks)`,
        "x-lookalyke-delivery": d.id,
        ...(sign && d.secret ? sign({ secret: d.secret, url: d.url, body, payload: safeParse(body, d.contentType), contentType: d.contentType, event: d.event, deliveryId: d.id, timestamp, attempt: d.attempts + 1, firstSentAt: d.createdAt, lastStatus: d.attempts > 0 ? d.statusCode : null, lastError: d.attempts > 0 ? d.error : null }) : {}),
        ...d.headers,
      };
      let out: RelayOutcome;
      let via: string | null = null;
      if (verdict.relay) {
        const sent = this.deps.relay.send(d.sandboxId, { id: d.id, app: d.appId, event: d.event, url: d.url, method: "POST", headers, body });
        const r = sent && (await sent);
        // No listener, or it went away mid-way: wait for one, without using a try.
        if (!r || "dropped" in r) {
          this.finish(d, { state: "waiting", nextAt: null });
          if (r && this.deps.relay.connected(d.sandboxId)) setImmediate(() => void this.attempt(id));
          return;
        }
        via = r.machine;
        out = "outcome" in r ? r.outcome : { status: null, body: "", tookMs: Date.now() - started, error: `lookalyke listen on ${r.machine} didn't say what your app answered.` };
      } else {
        out = { status: null, body: "", tookMs: 0, error: null };
        try {
          const res = await (this.deps.fetchImpl ?? fetch)(d.url, { method: "POST", headers, body, redirect: "manual", signal: AbortSignal.timeout(10_000) });
          out.tookMs = Date.now() - started;
          out.status = res.status;
          out.body = await res.text().catch(() => "");
        } catch (e: any) {
          out.tookMs = Date.now() - started;
          out.error = describeNetworkError(e);
        }
      }
      const text = out.status === null ? null : out.body.slice(0, 4000);
      if (out.status !== null && out.status >= 200 && out.status < 300) {
        this.finish(d, { state: "delivered", statusCode: out.status, responseBody: text, error: null, tookMs: out.tookMs, attempts: d.attempts + 1, nextAt: null, via });
        return;
      }
      this.scheduleRetry(d, { statusCode: out.status, responseBody: text, error: out.status === null ? out.error : null, tookMs: out.tookMs, via });
    } finally {
      this.inFlight.delete(id);
    }
  }

  private scheduleRetry(d: DeliveryRow, r: { statusCode: number | null; responseBody: string | null; error: string | null; tookMs: number; via: string | null }) {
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
    // A retry already on its way would make this try a no-op: let it land first.
    while (this.inFlight.has(id)) await new Promise((r) => setTimeout(r, 20));
    this.deps.store.updateDelivery(id, { state: "pending", attempts: 0, nextAt: null, error: null });
    await this.attempt(id);
    return this.deps.store.getDelivery(id);
  }

  /** A listener connected: the deliveries waiting for one go now, oldest first. */
  flushWaiting(sandboxId: string) {
    if (!this.deps.relay.connected(sandboxId)) return;
    for (const d of this.deps.store.waitingDeliveries(sandboxId)) void this.attempt(d.id);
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
