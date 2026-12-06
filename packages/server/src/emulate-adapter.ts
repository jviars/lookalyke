/**
 * Mount an emulate plugin (https://github.com/vercel-labs/emulate, Apache-2.0) as a Lookalyke app.
 *
 * emulate gives each service its own in-memory store and Hono app. Lookalyke needs one per SANDBOX, kept in the one
 * SQLite file, with Lookalyke's keys, Break things, request log and webhook engine in front. So:
 *
 *   - one emulator instance per sandbox and app, created on first use and cached;
 *   - its store is snapshotted into the app's saved state after every request that changed it, and restored from
 *     there when the instance is rebuilt (restart, reset, seed load);
 *   - the sandbox's keys are registered as its bearer tokens;
 *   - the plugin's webhook dispatch is routed through Lookalyke's engine (signed, retried, visible in Activity);
 *   - the request is forwarded with the path relative to the app and the Host header the plugin expects.
 *
 * See THIRD_PARTY_NOTICES.md: this module uses emulate's published packages; none of their code is copied.
 */
import { createServer } from "@emulators/core";
import type { ServicePlugin, Store as EmulateStore, WebhookDispatcher } from "@emulators/core";
import type { FakeApp, Lk, Note } from "./define-app.js";
import { randomBase62 } from "./ids.js";

type Instance = {
  app: { fetch: (req: Request) => Response | Promise<Response> };
  store: EmulateStore;
  webhooks: WebhookDispatcher;
  /** The Lookalyke context of the request being handled, so plugin webhooks can use it. */
  current: Lk<any> | null;
  rev: string;
  lastSnap: string;
};

const instances = new Map<string, Instance>();

export interface EmulateAppOptions {
  plugin: ServicePlugin;
  /** What the emulator should advertise as its own address (OAuth redirects, `html_url`s). Default: lk.appUrl. */
  baseUrl?: (lk: Lk<any>) => string;
  /** The user the sandbox's keys act as. */
  user?: { login: string; id: number; scopes?: string[] };
  /** Seed data, applied once when an instance is first made (not when it is restored from a snapshot). */
  seed?: (store: EmulateStore, baseUrl: string, lk: Lk<any>) => void;
  /** Turn a plugin's webhook subscriptions into Lookalyke deliveries. Default: send to each subscription's URL with its secret. */
  webhookEvent?: (event: string, action: string | undefined, payload: unknown) => { type: string };
  /** Describe a request in plain English. */
  describe?: (method: string, path: string, status: number, body: any) => Note | void;
  /** Key under which the snapshot lives in the app's state (default "emulate"); apps that share one engine point at the same app. */
  stateApp?: string;
  /** Rewrite the path before it reaches the plugin (a part prefix, a version alias). */
  rewrite?: (path: string) => string;
  /**
   * Wrap the OAuth tokens the plugin issues so they carry the sandbox (see Lk.token): a response from a path that
   * matches `paths` has its `fields` (default access_token, refresh_token) replaced by `lkt_<sandbox>_...` tokens,
   * and those are swapped back for the originals on the way in (Authorization header, form or JSON body, query).
   */
  wrapTokens?: { paths: RegExp; fields?: string[] };
}

export function emulateState() {
  return { emulate: null as null | { rev: string; snapshot: unknown }, tokens: {} as Record<string, string> };
}

const unwrapText = (text: string, map: Record<string, string>) => {
  if (!text || !text.includes("lkt_")) return text;
  return text.replace(/lkt_[a-z0-9][a-z0-9-]*_[0-9A-Za-z]{8,}/g, (m) => map[m] ?? m);
};

function ensureInstance(o: EmulateAppOptions, lk: Lk<any>, state: any): Instance {
  const key = `${lk.sandbox.id}\u0000${o.stateApp ?? lk.app.id}`;
  const rev: string = state.emulate?.rev ?? (state.emulate = { rev: randomBase62(8), snapshot: null }).rev;
  let inst = instances.get(key);
  if (inst && inst.rev === rev) return inst;

  const baseUrl = o.baseUrl ? o.baseUrl(lk) : lk.appUrl;
  const user = o.user ?? { login: "lookalyke", id: 1, scopes: ["*"] };
  const tokens: Record<string, { login: string; id: number; scopes?: string[] }> = {
    [lk.sandbox.secretKey]: user,
    [lk.sandbox.publicKey]: { ...user, scopes: [] },
  };
  const server = createServer(o.plugin, { baseUrl, tokens, fallbackUser: undefined } as any);
  inst = { app: server.app as any, store: server.store, webhooks: server.webhooks, current: null, rev, lastSnap: "" };
  if (state.emulate.snapshot) server.store.restore(state.emulate.snapshot as any);
  else {
    o.plugin.seed?.(server.store, baseUrl);
    o.seed?.(server.store, baseUrl, lk);
    state.emulate.snapshot = server.store.snapshot();
  }
  inst.lastSnap = JSON.stringify(state.emulate.snapshot);

  // Plugin webhooks go through Lookalyke's engine.
  const self = inst;
  (server.webhooks as any).dispatch = async (event: string, action: string | undefined, payload: unknown, owner: string, repo?: string) => {
    const cur = self.current;
    if (!cur) return;
    const subs = server.webhooks.getSubscriptions(owner, repo).filter((s) => s.active && (s.events.includes("*") || s.events.includes(event)));
    if (!subs.length) return;
    const type = o.webhookEvent ? o.webhookEvent(event, action, payload).type : action ? `${event}.${action}` : event;
    cur.emit({ type, payload, targets: subs.map((s) => ({ url: s.url, secret: s.secret })), onlyTargets: true, headers: { "x-lookalyke-event": event } });
  };
  instances.set(key, inst);
  return inst;
}

/** Forget a sandbox's emulator (after a reset the state's rev changes, so this is rarely needed). */
export function dropEmulators(sandboxId: string) {
  for (const k of [...instances.keys()]) if (k.startsWith(`${sandboxId}\u0000`)) instances.delete(k);
}

/** The options of every emulator mounted in this process. test/list-calls.ts reads the plugins' routes from them. */
export const mountedEmulators: EmulateAppOptions[] = [];

export function mountEmulator(app: FakeApp, o: EmulateAppOptions) {
  mountedEmulators.push(o);
  app.all("*", async (c) => {
    const lk = c.env.lk as Lk<any>;
    const state = o.stateApp && o.stateApp !== lk.app.id ? lk.stateOf(o.stateApp) : lk.state;
    if (!state.emulate) Object.assign(state, emulateState());
    const inst = ensureInstance(o, lk, state);
    inst.current = lk;
    try {
      const url = new URL(c.req.url);
      const baseUrl = o.baseUrl ? o.baseUrl(lk) : lk.appUrl;
      const path = o.rewrite ? o.rewrite(url.pathname) : url.pathname;
      const target = new URL(path + url.search, baseUrl);
      const headers = new Headers(c.req.raw.headers);
      headers.set("host", new URL(baseUrl).host);
      // The plugin knows the sandbox's keys as bearer tokens, however the service really carries them.
      const raw = headers.get("authorization") ?? "";
      const key = headers.get("x-api-key") ?? headers.get("x-goog-api-key");
      if (key && !raw) headers.set("authorization", `Bearer ${key}`);
      const q = url.searchParams.get("key") ?? url.searchParams.get("access_token");
      if (q && !headers.get("authorization")) headers.set("authorization", `Bearer ${q}`);
      if (/^Basic\s/i.test(raw)) {
        const dec = Buffer.from(raw.slice(6).trim(), "base64").toString("utf8");
        const i = dec.indexOf(":");
        const pass = i < 0 ? "" : dec.slice(i + 1);
        if (pass.startsWith("lk_")) headers.set("authorization", `Bearer ${pass}`);
      }
      const hasBody = !["GET", "HEAD"].includes(c.req.method);
      const map: Record<string, string> = state.tokens ?? (state.tokens = {});
      if (o.wrapTokens) {
        const a = headers.get("authorization");
        if (a) headers.set("authorization", unwrapText(a, map));
        for (const [k, v] of [...target.searchParams]) if (v.includes("lkt_")) target.searchParams.set(k, unwrapText(v, map));
      }
      const bodyIn = hasBody ? (o.wrapTokens ? Buffer.from(unwrapText(Buffer.from(await c.req.arrayBuffer()).toString("utf8"), map)) : await c.req.arrayBuffer()) : undefined;
      const req = new Request(target, { method: c.req.method, headers, body: bodyIn as any });
      let res = await inst.app.fetch(req);
      if (o.wrapTokens && o.wrapTokens.paths.test(url.pathname) && res.ok && (res.headers.get("content-type") ?? "").includes("json")) {
        try {
          const j = JSON.parse(await res.clone().text());
          for (const f of o.wrapTokens.fields ?? ["access_token", "refresh_token"]) {
            if (typeof j[f] === "string" && j[f]) {
              const wrapped = lk.token();
              map[wrapped] = j[f];
              j[f] = wrapped;
            }
          }
          const h = new Headers(res.headers);
          h.delete("content-length");
          res = new Response(JSON.stringify(j), { status: res.status, headers: h });
        } catch {
          /* leave the response as it was */
        }
      }
      const text = res.headers.get("content-type")?.includes("json") ? await res.clone().text() : "";
      let body: any = null;
      try {
        body = text ? JSON.parse(text) : null;
      } catch {
        /* not JSON */
      }
      const note = o.describe?.(c.req.method, url.pathname, res.status, body);
      if (note) lk.note(note);
      // Save the plugin's store when it changed.
      const snap = inst.store.snapshot();
      const json = JSON.stringify(snap);
      if (json !== inst.lastSnap) {
        state.emulate.snapshot = snap;
        inst.lastSnap = json;
      }
      return res;
    } finally {
      inst.current = null;
    }
  });
}
