/**
 * `lookalyke listen`: carries a hosted Lookalyke's webhooks to an app on this machine, with no tunnel (see
 * src/relay.ts). It keeps `GET /_lookalyke/relay` open with the sandbox's secret key, posts each delivery to the app
 * exactly as Lookalyke would have (same headers, so signatures check out, and the same bytes), and reports what the app
 * answered. A dropped connection is tried again with a growing pause; Ctrl-C stops it.
 */
import os from "node:os";
import type { RelayRequest } from "../relay.js";
import { flagString, splitList, UsageError, type Parsed } from "./args.js";
import { CliError, normalizeUrl } from "./client.js";
import type { Io } from "./io.js";

/** How long the app has to answer, as Lookalyke gives it when it sends a webhook itself. */
const APP_TIMEOUT_MS = 10_000;
/** Headers fetch sets itself (or refuses to be given). */
const DROP = new Set(["host", "content-length", "connection", "transfer-encoding"]);
const MAX_PAUSE_MS = 30_000;

/** This machine's own addresses: the only ones a delivery goes to unless --allow-host says otherwise. */
export const isThisMachine = (hostname: string) => {
  const h = hostname.replace(/^\[|\]$/g, "").toLowerCase();
  return h === "localhost" || h.endsWith(".localhost") || h === "::1" || /^127(\.\d{1,3}){3}$/.test(h);
};

/** Where a delivery goes: its own address, or the same path on --forward-to. */
export function targetOf(rawUrl: string, forwardTo: URL | null): URL {
  const u = new URL(rawUrl);
  return forwardTo ? new URL(`${u.pathname}${u.search}`, forwardTo) : u;
}

export async function runListen(p: Parsed, io: Io): Promise<number> {
  const rawUrl = flagString(p.flags, "url") ?? io.env.LOOKALYKE_URL;
  if (!rawUrl) throw new UsageError("Say which Lookalyke to listen to: --url <address>, or LOOKALYKE_URL.");
  const base = normalizeUrl(rawUrl);
  const key = (flagString(p.flags, "key") ?? io.env.LOOKALYKE_KEY ?? "").trim();
  if (!key) throw new UsageError("Give the sandbox's secret key: --key <key>, or LOOKALYKE_KEY. Connect shows it.");
  const rawForward = flagString(p.flags, "forward-to");
  let forwardTo: URL | null = null;
  if (rawForward) {
    try {
      forwardTo = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(rawForward) ? rawForward : `http://${rawForward}`);
    } catch {
      throw new UsageError(`--forward-to "${rawForward}" isn't an address. Try http://localhost:3000`);
    }
  }
  const allowed = new Set((splitList(flagString(p.flags, "allow-host")) ?? []).map((h) => h.toLowerCase()));
  const fetcher = io.fetch ?? fetch;

  // Ctrl-C (or the caller's signal) ends it.
  const stopper = new AbortController();
  const onSigint = () => stopper.abort();
  if (io.signal) io.signal.addEventListener("abort", onSigint, { once: true });
  else process.once("SIGINT", onSigint);
  const stopped = () => stopper.signal.aborted;

  const report = async (body: { id: string; status: number | null; body: string; tookMs: number; error?: string }) => {
    const res = await fetcher(`${base}/_lookalyke/relay/result`, {
      method: "POST",
      headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(15_000),
    }).catch(() => null);
    if (res?.status === 404) io.err(`  (Lookalyke had stopped waiting for that answer; it will send the webhook again.)`);
  };

  /** One delivery: to the app on this machine, then the answer back to Lookalyke. Never throws. */
  const deliver = async (d: RelayRequest) => {
    const what = `${d.app} ${d.event}`;
    let target: URL;
    try {
      target = targetOf(d.url, forwardTo);
    } catch {
      await report({ id: d.id, status: null, body: "", tookMs: 0, error: `${d.url} isn't an address.` });
      io.out(`→ ${what}: not sent, ${d.url} isn't an address`);
      return;
    }
    if (!isThisMachine(target.hostname) && !allowed.has(target.hostname.toLowerCase()) && !allowed.has(target.host.toLowerCase())) {
      const why = `${target.host} isn't this machine, so lookalyke listen didn't send it. Run it with --allow-host ${target.host} to send there.`;
      await report({ id: d.id, status: null, body: "", tookMs: 0, error: why });
      io.out(`→ ${what}: not sent, ${target.host} isn't this machine (--allow-host ${target.host} sends there)`);
      return;
    }
    const headers = Object.fromEntries(Object.entries(d.headers).filter(([k]) => !DROP.has(k.toLowerCase())));
    const started = Date.now();
    try {
      const res = await fetcher(target, { method: d.method, headers, body: d.body, redirect: "manual", signal: AbortSignal.timeout(APP_TIMEOUT_MS) });
      const text = (await res.text().catch(() => "")).slice(0, 4000);
      const tookMs = Date.now() - started;
      await report({ id: d.id, status: res.status, body: text, tookMs });
      io.out(`→ ${what} → ${target.origin}${target.pathname} → ${res.status} in ${tookMs} ms`);
    } catch (e) {
      const tookMs = Date.now() - started;
      const code = (e as { cause?: { code?: string } }).cause?.code;
      const why = code === "ECONNREFUSED" ? `Nothing is answering at ${target.origin}. Is your app running?` : (e as Error).name === "TimeoutError" ? `Your app didn't answer within ${APP_TIMEOUT_MS / 1000} seconds.` : `Couldn't reach your app: ${(e as Error).message}`;
      await report({ id: d.id, status: null, body: "", tookMs, error: why });
      io.out(`→ ${what} → ${target.origin}${target.pathname} → ${why}`);
    }
  };

  let pause = 1000;
  let greeted = false;
  try {
    while (!stopped()) {
      let res: Response | null = null;
      try {
        res = await fetcher(`${base}/_lookalyke/relay`, { headers: { authorization: `Bearer ${key}`, accept: "text/event-stream", "x-lookalyke-machine": os.hostname().slice(0, 80) }, signal: stopper.signal });
      } catch {
        res = null;
      }
      if (stopped()) break;
      if (res?.status === 401) throw new CliError(`${base} didn't take that key. Use the sandbox's secret key from Connect.`);
      if (res && res.status === 404) throw new CliError(`${base} has no relay. Is it Lookalyke, and up to date?`);
      if (res?.ok && res.body) {
        const reader = res.body.getReader();
        const dec = new TextDecoder();
        let buf = "";
        try {
          for (;;) {
            const { value, done } = await reader.read();
            if (done) break;
            buf += dec.decode(value, { stream: true });
            let i: number;
            while ((i = buf.indexOf("\n\n")) >= 0) {
              const block = buf.slice(0, i);
              buf = buf.slice(i + 2);
              const event = /^event: (.+)$/m.exec(block)?.[1];
              const data = /^data: (.+)$/m.exec(block)?.[1];
              if (!event || !data) continue;
              if (event === "hello") {
                const h = JSON.parse(data) as { sandbox: string };
                pause = 1000;
                io.out(greeted ? `Connected again.` : `Listening for the "${h.sandbox}" sandbox's webhooks at ${base}.${forwardTo ? ` Sending them to ${forwardTo.origin}.` : ""} Ctrl-C stops.`);
                greeted = true;
              } else if (event === "delivery") void deliver(JSON.parse(data) as RelayRequest);
            }
          }
        } catch {
          /* the connection dropped */
        }
      }
      if (stopped()) break;
      io.err(`Lost the connection to ${base}${res && !res.ok ? ` (it answered ${res.status})` : ""}. Trying again in ${Math.round(pause / 1000)} s.`);
      await new Promise((r) => {
        const t = setTimeout(r, pause);
        stopper.signal.addEventListener("abort", () => (clearTimeout(t), r(null)), { once: true });
      });
      pause = Math.min(pause * 2, MAX_PAUSE_MS);
    }
  } finally {
    if (!io.signal) process.off("SIGINT", onSigint);
  }
  io.out("Stopped listening.");
  return 0;
}
