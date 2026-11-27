/**
 * Demo mode (`--demo`, or `start({ demo: true })`): for screenshots and showing Lookalyke off, never on by default.
 *
 *   1. the first sandbox loads the `busy-spring-week` data (through `core.loadSeed`, so every app's own seed runs);
 *   2. Break things shows what the mockups show: Cloudflare is Down, ABC Supply is Slow;
 *   3. a day of Activity is inserted as log rows with older times (src/demo-events.ts), relative to "now";
 *   4. a built-in script then makes one real request about every 7 seconds through the server's own fetch, so
 *      Break things, the log and the live stream behave exactly as they do for a real app.
 *
 * "now" is `Date.now()`, or `LOOKALYKE_DEMO_NOW` (an ISO time) so screenshots are the same every time. With a frozen
 * "now" the script stays quiet (new rows would carry today's time) unless `LOOKALYKE_DEMO_LIVE=1`.
 */
import { buildDemoLog } from "./demo-events.js";
import type { Core } from "./core.js";
import { deriveHex } from "./ids.js";
import type { SandboxRow } from "./store.js";

export interface DemoDeps {
  core: Core;
  sandbox: SandboxRow;
  /** The server's own fetch (no network needed). */
  fetch: (req: Request) => Response | Promise<Response>;
}

const TICK_MS = 7000;
const DANA = { name: "Dana Whitfield", number: "(555) 010-4471" };

/** The "now" the demo is built around: LOOKALYKE_DEMO_NOW when it is a real time, else the clock. */
export function demoNow(): { now: number; frozen: boolean } {
  const raw = process.env.LOOKALYKE_DEMO_NOW;
  const t = raw ? Date.parse(raw) : NaN;
  return Number.isFinite(t) ? { now: t, frozen: true } : { now: Date.now(), frozen: false };
}

/** Texting apps get Dana's conversation from their own seed; if one does not, add her the way the dashboard would. */
function ensureDana(core: Core, sandboxId: string) {
  for (const id of ["twilio", "quo"]) {
    const def = core.apps.get(id);
    if (!def?.phone || !core.store.isAppEnabled(sandboxId, id)) continue;
    const panel = def.phone;
    core.withLk(sandboxId, id, (lk) => {
      if (!panel.list(lk).some((p) => p.number === DANA.number)) panel.add(lk, DANA);
    });
  }
}

/** The test inbox comes from Resend's own seed; if that left it empty, send the mockups' emails through Resend's API. */
async function ensureEmails({ core, sandbox, fetch }: DemoDeps) {
  const def = core.apps.get("resend");
  if (!def?.inbox || !core.store.isAppEnabled(sandbox.id, "resend")) return;
  const empty = core.withLk(sandbox.id, "resend", (lk) => def.inbox!.list(lk).length === 0);
  if (!empty) return;
  const mails = [
    { to: "dana@example.com", subject: "Invoice #1043 from Maple Crew", html: "<p>Hi Dana,</p><p>Here is invoice <b>#1043</b> for <b>$1,240.00</b>.</p>" },
    { to: "ortega@example.com", subject: "Your visit is confirmed for Tuesday", html: "<p>Your visit is booked for <b>Tuesday between 9 and 11 AM</b>.</p>" },
    { to: "board@mapleridge.example", subject: "The spring schedule", html: "<p>The spring schedule is below. Crews start at the north gate and work south.</p>" },
  ];
  for (const m of mails) {
    const req = new Request(`${core.publicUrl}/resend/emails`, { method: "POST", headers: { authorization: `Bearer ${sandbox.secretKey}`, "content-type": "application/json" }, body: JSON.stringify({ from: "Maple Crew <hello@maplecrew.example>", ...m }) });
    await (await fetch(req)).arrayBuffer().catch(() => undefined);
  }
}

type Call = { app: string; run: (key: string, sandbox: SandboxRow) => Request | null; label: string };

const url = (core: Core, path: string) => `${core.publicUrl}${path}`;
const json = (core: Core, path: string, init: { method?: string; headers: Record<string, string>; body?: unknown }) =>
  new Request(url(core, path), { method: init.method ?? "POST", headers: { "content-type": "application/json", ...init.headers }, body: init.body === undefined ? undefined : JSON.stringify(init.body) });

/** The requests the script cycles through: the same kinds the mockups' live feed shows. Each is a real call. */
function calls(core: Core): Call[] {
  const bearer = (k: string) => ({ authorization: `Bearer ${k}` });
  return [
    { app: "anthropic", label: "message", run: (k) => json(core, "/anthropic/v1/messages", { headers: { authorization: `Bearer ${k}`, "anthropic-version": "2026-10-21" }, body: { model: "claude-sonnet-5-5", max_tokens: 256, messages: [{ role: "user", content: "Is Dana Whitfield one of our clients?" }] } }) },
    { app: "stripe", label: "customers", run: (k) => new Request(url(core, "/stripe/v1/customers?limit=6"), { headers: bearer(k) }) },
    { app: "resend", label: "email", run: (k) => json(core, "/resend/emails", { headers: bearer(k), body: { from: "Maple Crew <hello@maplecrew.example>", to: ["ortega@example.com"], subject: "Invoice #1044 from Maple Crew", html: "<p>Here is invoice #1044.</p>" } }) },
    { app: "openai", label: "chat", run: (k) => json(core, "/openai/v1/chat/completions", { headers: bearer(k), body: { model: "gpt-6.1-terra", messages: [{ role: "user", content: "Summarize this week's open invoices." }] } }) },
    { app: "google", label: "calendar", run: (k) => new Request(url(core, "/google/calendar/v3/calendars/primary/events"), { headers: bearer(k) }) },
    {
      app: "twilio",
      label: "text",
      run: (k, sb) => {
        const sid = `AC${deriveHex(sb.publicKey, 32)}`;
        return new Request(url(core, `/twilio/2010-04-01/Accounts/${sid}/Messages.json`), {
          method: "POST",
          headers: { authorization: `Basic ${Buffer.from(`${sid}:${k}`).toString("base64")}`, "content-type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({ To: "+15550102290", From: "+15550100199", Body: "Reminder: your visit is tomorrow between 9 and 11 AM." }),
        });
      },
    },
    { app: "cloudflare", label: "zones", run: (k) => new Request(url(core, "/cloudflare/client/v4/zones"), { headers: bearer(k) }) },
    { app: "abc-supply", label: "item", run: (k) => new Request(url(core, "/abc-supply/api/product/v1/items/RF-30-CHAR"), { headers: bearer(k) }) },
  ];
}

/** Starts demo mode. Returns what stops its timers. */
export async function startDemo(deps: DemoDeps): Promise<() => void> {
  const { core, sandbox, fetch } = deps;
  const store = core.store;
  const { now, frozen } = demoNow();
  if (frozen) {
    // The apps' own clock starts at that time too, so the seeds' conversations and the log agree with each other.
    const startedAt = Date.now();
    core.clock = () => now + (Date.now() - startedAt);
  }

  core.loadSeed(sandbox.id, "busy-spring-week");
  core.setBehavior(sandbox.id, "cloudflare", { mode: "down" });
  core.setBehavior(sandbox.id, "abc-supply", { mode: "slow", delaySec: 3 });
  ensureDana(core, sandbox.id);
  await ensureEmails(deps);

  // The replay is the whole log: anything the steps above logged is dropped first.
  store.clearRequests(sandbox.id);
  const log = buildDemoLog(now, sandbox.id, store.webhookConfig(sandbox.id, "stripe").secret);
  store.db.transaction(() => {
    for (const r of log.requests) store.insertRequest(r);
    for (const d of log.deliveries) store.insertDelivery(d);
  })();
  core.hub.changed(sandbox.id, "activity", "behavior");

  let stopped = false;
  const timers: Array<ReturnType<typeof setInterval>> = [];

  // The failed webhook says "Tries again in 1 min". Left alone it would really be retried (and fail again) within a
  // minute, so for as long as it is the seeded failure, its retry is pushed back.
  const failed = log.deliveries.find((d) => d.state === "retrying")!;
  const hold = setInterval(() => {
    if (stopped) return;
    const d = store.getDelivery(failed.id);
    if (d && d.state === "retrying" && d.attempts === 1 && d.statusCode === 500) store.updateDelivery(d.id, { nextAt: Date.now() + 60_000 });
  }, 5000);
  hold.unref?.();
  timers.push(hold);
  store.updateDelivery(failed.id, { nextAt: Date.now() + 60_000 });

  // One request every ~7 seconds.
  if (!frozen || process.env.LOOKALYKE_DEMO_LIVE === "1") {
    const pool = calls(core);
    let i = 0;
    let busy = false;
    const tick = async () => {
      if (stopped || busy) return;
      busy = true;
      try {
        const sb = store.getSandbox(sandbox.id);
        const call = pool[i++ % pool.length]!;
        if (!sb || !store.isAppEnabled(sb.id, call.app)) return;
        const res = await fetch(call.run(sb.secretKey, sb)!);
        await res.arrayBuffer().catch(() => undefined);
      } catch {
        /* a demo request that fails is not worth stopping for */
      } finally {
        busy = false;
      }
    };
    const timer = setInterval(() => void tick(), Number(process.env.LOOKALYKE_DEMO_TICK_MS) || TICK_MS);
    timer.unref?.();
    timers.push(timer);
  }

  return () => {
    stopped = true;
    for (const t of timers) clearInterval(t);
  };
}
