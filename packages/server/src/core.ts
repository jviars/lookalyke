/**
 * The runtime that ties the pieces together: which apps exist, each sandbox's saved records for each app, Break
 * things, webhooks, the live stream, and seeds. The request pipeline (pipeline.ts) and the dashboard API (api/)
 * both go through this, so a request from your app and a click in the dashboard act on the same state.
 */
import { buildActivity, deliveryToActivity, requestToActivity, type ActivityDto } from "./activity.js";
import { DEFAULT_APPS, publicUrlOf, type ServerConfig } from "./config.js";
import type { AppDefinition, FakeApp, Lk, Mode, Note, SeedInfo, Tag } from "./define-app.js";
import { Hono } from "hono";
import type { Db } from "./db.js";
import { Hub } from "./hub.js";
import { Relay } from "./relay.js";
import { hmacHex, safeEqual } from "./crypto.js";
import { makeId, newSigningSecret, randomBase62 } from "./ids.js";
import { Store, type BehaviorRow, type DeliveryRow, type RequestRow, type SandboxRow } from "./store.js";
import { WebhookEngine } from "./webhooks.js";

export const BUILTIN_SEEDS: SeedInfo[] = [
  { id: "empty", name: "Empty", blurb: "No clients, cards or invoices. For trying first-run setup.", short: "No clients, cards or invoices.", builtin: true },
  { id: "busy-spring-week", name: "Busy spring week", blurb: "40 clients, 12 open invoices, 9 saved cards, 6 texts waiting for a reply.", short: "40 clients, 12 open invoices, 6 texts waiting.", builtin: true },
  { id: "card-trouble", name: "Card trouble", blurb: "5 clients whose saved cards are expired or will be declined.", short: "5 clients with expired or declining cards.", builtin: true },
];

interface Doc {
  state: any;
  settings: any;
  /** The JSON last written, to skip a write when nothing changed. */
  saved: string;
}

/** One answer a fake gave, or one webhook it sent, as a watcher sees it (raw, not redacted: test use only). */
export type Observed =
  | { kind: "response"; appId: string; part?: string; method: string; path: string; query: string; status: number; contentType: string; reqContentType: string; reqBody: string | null; resBody: string | null }
  | { kind: "webhook"; appId: string; part?: string; event: string; payload: unknown; form: boolean };

export interface CoreOptions {
  db: Db;
  config: ServerConfig;
  apps: AppDefinition<any>[];
  /** The port actually bound (when config.port is 0). */
  port?: number;
}

export class Core {
  readonly store: Store;
  readonly hub = new Hub();
  readonly engine: WebhookEngine;
  /** `lookalyke listen` connections, per sandbox. A change shows in the sandbox list and sends what was waiting. */
  readonly relay = new Relay((sandboxId) => {
    this.hub.changedAll("sandboxes");
    // After the listener's hello has gone out.
    setImmediate(() => this.engine.flushWaiting(sandboxId));
  });
  readonly apps = new Map<string, AppDefinition<any>>();
  readonly routers = new Map<string, FakeApp>();
  /**
   * Watchers of what the fakes answer and send (the conformance checks in test/conformance attach here). Empty
   * unless something subscribes, so a normal run pays nothing for it.
   */
  readonly observers = new Set<(e: Observed) => void>();
  private docs = new Map<string, Doc>();
  private port: number;
  /** For demos and tests: a clock that can be moved. */
  clock: () => number = () => Date.now();

  constructor(private opts: CoreOptions) {
    this.store = new Store(opts.db);
    this.port = opts.port ?? opts.config.port;
    for (const def of opts.apps) {
      this.apps.set(def.id, def);
      const router = new Hono<{ Bindings: { lk: Lk } }>();
      // A fake that throws answers in the service's own error format (not Hono's plain page) and asks for a look.
      router.onError(async (err, c) => {
        (c.env?.lk as any)?.note?.({ sentence: `${def.name} hit an unexpected error`, why: { text: String(err?.message ?? err), linkLabel: "See Lookalyke's log", to: "/" }, attention: true });
        return def.error(500, `${def.name} hit an unexpected error: ${err?.message ?? err}`, c);
      });
      def.routes(router as FakeApp);
      this.routers.set(def.id, router as FakeApp);
    }
    this.engine = new WebhookEngine({
      store: this.store,
      config: opts.config,
      signerFor: (appId) => this.apps.get(appId)?.sign?.bind(this.apps.get(appId)),
      restampFor: (appId) => this.apps.get(appId)?.restamp?.bind(this.apps.get(appId)),
      onChange: (d) => this.onDelivery(d),
      relay: this.relay,
    });
  }

  observe(e: Observed) {
    for (const o of this.observers) {
      try {
        o(e);
      } catch {
        /* a watcher must never break a request */
      }
    }
  }

  get config() {
    return this.opts.config;
  }
  setPort(p: number) {
    this.port = p;
  }
  get publicUrl() {
    return publicUrlOf(this.opts.config, this.port);
  }
  nameOf = (appId: string) => this.apps.get(appId)?.name ?? appId;

  private stopHooks: Array<() => void> = [];
  /** Run something when the server stops (a timer, a token file). */
  onStop(fn: () => void) {
    this.stopHooks.push(fn);
  }

  start() {
    this.engine.start();
    this.prune();
    const hourly = setInterval(() => this.prune(), 3600_000);
    hourly.unref?.();
    this.onStop(() => clearInterval(hourly));
  }

  /** Drops request-log rows older than `keepDays` (0 keeps them all), and sign-ins and invites that have run out. */
  prune() {
    const days = this.opts.config.keepDays;
    // The app clock, not the wall clock: the demo's replayed day is dated by it.
    if (days > 0) this.store.pruneRequests(this.clock() - days * 24 * 3600_000);
    this.store.pruneExpired(Date.now());
  }
  stop() {
    this.engine.stop();
    for (const fn of this.stopHooks.splice(0)) {
      try {
        fn();
      } catch {
        /* stopping anyway */
      }
    }
  }

  /* ------------------------------------------------------------------ */
  /* Sandboxes                                                           */
  /* ------------------------------------------------------------------ */

  defaultApps(): string[] {
    const want = this.opts.config.apps === "default" ? DEFAULT_APPS : this.opts.config.apps;
    return want.filter((id) => this.apps.has(id));
  }

  /** The sandbox every copy starts with. */
  ensureMainSandbox(): SandboxRow {
    const existing = this.store.getSandbox("main") ?? this.store.listSandboxes()[0];
    if (existing) return existing;
    return this.createSandbox({ name: "main", usedBy: "this computer" });
  }

  createSandbox(input: { name: string; usedBy?: string; empties?: boolean; secretKey?: string; publicKey?: string }): SandboxRow {
    const sb = this.store.createSandbox({ ...input, apps: this.defaultApps(), activeSeed: "empty" });
    this.hub.changedAll("sandboxes");
    return sb;
  }

  /** Renaming changes the id. Cached records are saved and dropped first so nothing is kept under the old name. */
  renameSandbox(id: string, name: string): SandboxRow | "taken" | "invalid" | null {
    for (const [key, doc] of this.docs) if (key.startsWith(`${id}\u0000`)) this.persist(id, key.split("\u0000")[1]!, doc);
    const out = this.store.renameSandbox(id, name);
    if (out && typeof out !== "string" && out.id !== id) {
      this.invalidate(id);
      this.hub.move(id, out.id);
      this.relay.move(id, out.id);
    }
    if (out && typeof out !== "string") this.hub.changedAll("sandboxes");
    return out;
  }

  deleteSandbox(id: string) {
    this.relay.closeAll(id);
    this.invalidate(id);
    this.store.deleteSandbox(id);
    this.hub.changedAll("sandboxes");
  }

  /** New keys. The old ones stop working at once: every request looks its key up in the database. */
  rotateKeys(id: string): SandboxRow | null {
    const sb = this.store.rotateKeys(id);
    if (sb) this.relay.closeAll(id);
    if (sb) this.hub.changedAll("sandboxes");
    return sb;
  }

  rotateWebhookSecret(sandboxId: string, appId: string): string {
    const secret = newSigningSecret();
    this.store.setWebhookSecret(sandboxId, appId, secret);
    this.hub.changed(sandboxId, "sandboxes", `app:${appId}`);
    return secret;
  }

  setAppEnabled(sandboxId: string, appId: string, on: boolean) {
    this.store.setAppEnabled(sandboxId, appId, on);
    this.hub.changed(sandboxId, "apps", "sandboxes");
  }

  setPartOn(sandboxId: string, appId: string, part: string, on: boolean) {
    const off = new Set(this.store.partsOff(sandboxId, appId));
    if (on) off.delete(part);
    else off.add(part);
    this.store.setPartsOff(sandboxId, appId, [...off]);
    this.hub.changed(sandboxId, "apps");
  }

  /** Requests in the last 24 hours, per app and per part. */
  requestCounts(sandboxId: string): Record<string, number> {
    return this.store.countRequestsSince(sandboxId, this.clock() - 24 * 3600_000);
  }

  /* ------------------------------------------------------------------ */
  /* Each app's records                                                  */
  /* ------------------------------------------------------------------ */

  private docKey = (sandboxId: string, appId: string) => `${sandboxId}\u0000${appId}`;

  /** Loads (or makes) this sandbox's records for an app. A fresh one starts from the sandbox's seed. */
  doc(sandbox: SandboxRow, def: AppDefinition<any>): Doc {
    const key = this.docKey(sandbox.id, def.id);
    let d = this.docs.get(key);
    if (d) return d;
    const stored = this.store.loadDoc(sandbox.id, def.id);
    if (stored) {
      d = { state: stored.state, settings: { ...(def.settings?.() ?? {}), ...(stored.settings ?? {}) }, saved: JSON.stringify(stored) };
      this.docs.set(key, d);
      return d;
    }
    d = { state: def.state(), settings: def.settings?.() ?? {}, saved: "" };
    this.docs.set(key, d);
    const seed = sandbox.activeSeed;
    const seedFn = seed && seed !== "empty" ? def.seeds?.[seed] : undefined;
    if (seedFn) {
      const lk = this.makeLk(sandbox, def, { keyKind: "secret", requestId: null });
      seedFn(lk);
    }
    this.persist(sandbox.id, def.id, d);
    return d;
  }

  persist(sandboxId: string, appId: string, d: Doc): boolean {
    const json = JSON.stringify({ state: d.state, settings: d.settings });
    if (json === d.saved) return false;
    this.store.saveDoc(sandboxId, appId, { state: d.state, settings: d.settings });
    d.saved = json;
    return true;
  }

  /** Forget cached records (after a reset, a seed load, or a restore) so the next read goes to the database. */
  invalidate(sandboxId: string, appId?: string) {
    if (appId) this.docs.delete(this.docKey(sandboxId, appId));
    else for (const k of [...this.docs.keys()]) if (k.startsWith(`${sandboxId}\u0000`)) this.docs.delete(k);
  }

  /** Run something against an app's records outside a request (a trigger, a dashboard action, a seed), then save. */
  withLk<T>(sandboxId: string, appId: string, fn: (lk: Lk<any>) => T, opts: { requestId?: string | null } = {}): T {
    const sandbox = this.store.getSandbox(sandboxId);
    const def = this.apps.get(appId);
    if (!sandbox || !def) throw new Error(`No sandbox "${sandboxId}" or app "${appId}"`);
    const lk = this.makeLk(sandbox, def, { keyKind: "secret", requestId: opts.requestId ?? null });
    const out = fn(lk);
    const doc = this.doc(sandbox, def);
    if (this.persist(sandbox.id, def.id, doc)) this.hub.changed(sandbox.id, `app:${appId}`);
    return out;
  }
  async withLkAsync<T>(sandboxId: string, appId: string, fn: (lk: Lk<any>) => Promise<T>): Promise<T> {
    const sandbox = this.store.getSandbox(sandboxId);
    const def = this.apps.get(appId);
    if (!sandbox || !def) throw new Error(`No sandbox "${sandboxId}" or app "${appId}"`);
    const lk = this.makeLk(sandbox, def, { keyKind: "secret", requestId: null });
    const out = await fn(lk);
    const doc = this.doc(sandbox, def);
    if (this.persist(sandbox.id, def.id, doc)) this.hub.changed(sandbox.id, `app:${appId}`);
    return out;
  }

  /* ------------------------------------------------------------------ */
  /* The context a handler gets                                          */
  /* ------------------------------------------------------------------ */

  makeLk(sandbox: SandboxRow, def: AppDefinition<any>, o: { keyKind: "secret" | "public"; requestId: string | null; part?: string }): Lk<any> & { _note: Note; _touched: Map<string, Doc> } {
    const doc = this.doc(sandbox, def);
    const self = this;
    const touched = new Map<string, Doc>();
    const publicUrl = this.publicUrl;
    const lk: Lk<any> & { _note: Note; _touched: Map<string, Doc> } = {
      sandbox: { id: sandbox.id, name: sandbox.name, secretKey: sandbox.secretKey, publicKey: sandbox.publicKey },
      app: { id: def.id, name: def.name, path: def.path },
      part: o.part,
      keyKind: o.keyKind,
      get state() {
        return doc.state;
      },
      set state(v: any) {
        doc.state = v;
      },
      settings: doc.settings,
      publicUrl,
      appUrl: `${publicUrl}${def.path}`,
      now: () => this.clock(),
      id: (prefix, len = 14) => makeId(prefix, len),
      token: (prefix = "") => `${prefix}${mintToken(sandbox)}`,
      _note: {},
      _touched: touched,
      note(n: Note) {
        for (const [k, v] of Object.entries(n)) if (v !== undefined && (lk._note as any)[k] === undefined) (lk._note as any)[k] = v;
      },
      emit(e) {
        if (self.observers.size) self.observe({ kind: "webhook", appId: def.id, part: o.part, event: e.type, payload: e.payload, form: !!e.form });
        const cfg = self.store.webhookConfig(sandbox.id, def.id);
        const targets: Array<{ url: string; secret: string }> = [];
        if (!e.onlyTargets && cfg.target) targets.push({ url: cfg.target, secret: e.secret ?? cfg.secret });
        for (const t of e.targets ?? []) targets.push({ url: t.url, secret: t.secret ?? e.secret ?? cfg.secret });
        return self.engine.enqueue({ sandboxId: sandbox.id, appId: def.id, part: o.part ?? null, requestId: o.requestId, event: e, targets });
      },
      webhookTarget: () => self.store.webhookConfig(sandbox.id, def.id).target,
      webhookSecret: () => self.store.webhookConfig(sandbox.id, def.id).secret,
      behavior: (part) => self.behaviorFor(sandbox.id, def.id, part ?? o.part),
      requestId: o.requestId,
      deliveryStatus: (id: string) => {
        const d = self.store.getDelivery(id);
        return d ? { state: d.state, statusCode: d.statusCode, error: d.error, responseBody: d.responseBody } : null;
      },
      stateOf: (appId: string) => {
        const other = self.apps.get(appId);
        if (!other) throw new Error(`No app "${appId}"`);
        const d = self.doc(sandbox, other);
        touched.set(appId, d);
        return d.state;
      },
    };
    return lk;
  }

  /** The sandbox a token this server issued (`lk.token`) belongs to. Null for one it never issued, or one issued before the sandbox's keys were rotated. */
  sandboxOfToken(text: string): SandboxRow | null {
    const m = TOKEN.exec(text);
    const sb = m ? this.store.getSandbox(m[1]!) : null;
    return sb && safeEqual(m![3]!, tokenMac(sb, m![2]!)) ? sb : null;
  }

  /* ------------------------------------------------------------------ */
  /* Break things                                                        */
  /* ------------------------------------------------------------------ */

  behaviorFor(sandboxId: string, appId: string, part?: string): BehaviorRow {
    if (part) {
      const p = this.store.getBehavior(sandboxId, `${appId}:${part}`);
      return p;
    }
    return this.store.getBehavior(sandboxId, appId);
  }

  /** Set a service, or one part of it. Setting an app that has parts sets every part too. */
  setBehavior(sandboxId: string, key: string, patch: Partial<BehaviorRow>) {
    const [appId, part] = key.split(":");
    const def = this.apps.get(appId!);
    if (!def) throw new Error(`No app "${appId}"`);
    const parts = this.partsOf(appId!);
    const keys = part ? [key] : parts.length ? [appId!, ...parts.map((p) => `${appId}:${p}`)] : [appId!];
    for (const k of keys) {
      const cur = this.store.getBehavior(sandboxId, k);
      const next: BehaviorRow = {
        mode: (patch.mode ?? cur.mode) as Mode,
        delaySec: Math.min(60, Math.max(0, patch.delaySec ?? cur.delaySec)),
        errorStatus: patch.errorStatus ?? cur.errorStatus,
      };
      this.store.setBehavior(sandboxId, k, next);
    }
    this.hub.changed(sandboxId, "behavior");
  }

  /** Part ids an app declares (Google). Kept next to the definition so the dashboard and the server agree. */
  partsOf(appId: string): string[] {
    return PARTS[appId] ?? [];
  }

  /* ------------------------------------------------------------------ */
  /* Seeds, reset                                                        */
  /* ------------------------------------------------------------------ */

  /**
   * The starting data there is to load: the built-in sets, then what people saved. Saved data holds a copy of a
   * sandbox's records, so `onlyFrom` narrows it to what was saved from that one sandbox (for a caller that may only
   * see that sandbox).
   */
  listSeeds(onlyFrom?: string): SeedInfo[] {
    const saved = this.store.listSavedSeeds().filter((s) => onlyFrom === undefined || s.sandboxId === onlyFrom);
    return [...BUILTIN_SEEDS, ...saved.map((s) => ({ id: s.id, name: s.name, blurb: s.blurb || "Saved from this sandbox.", short: s.blurb || "Saved from this sandbox.", builtin: false }))];
  }

  /** Wipe an app: its records go back to the starting data, its log is cleared, Break things returns to Normal. */
  resetApp(sandboxId: string, appId: string) {
    this.store.deleteDoc(sandboxId, appId);
    this.invalidate(sandboxId, appId);
    this.store.clearRequests(sandboxId, appId);
    this.store.clearBehavior(sandboxId, appId);
    // A fresh read applies the sandbox's seed to this one app.
    const sb = this.store.getSandbox(sandboxId);
    const def = this.apps.get(appId);
    if (sb && def) this.doc(sb, def);
    this.hub.changed(sandboxId, "activity", "behavior", `app:${appId}`);
  }

  /** Back to the starting data for every app, Break things to Normal, the log cleared. */
  resetEverything(sandboxId: string, opts: { keepLog?: boolean } = {}) {
    this.store.deleteDoc(sandboxId);
    this.invalidate(sandboxId);
    this.store.clearBehavior(sandboxId);
    if (!opts.keepLog) this.store.clearRequests(sandboxId);
    const sb = this.store.getSandbox(sandboxId);
    if (sb) for (const id of this.store.enabledApps(sandboxId)) {
      const def = this.apps.get(id);
      if (def) this.doc(sb, def);
    }
    this.hub.changed(sandboxId, "activity", "behavior", "apps", "seeds");
  }

  /** Load a named seed: every turned-on app takes its data for that seed (an app with none is emptied). */
  loadSeed(sandboxId: string, seedId: string): boolean {
    const sb = this.store.getSandbox(sandboxId);
    if (!sb) return false;
    const saved = seedId.startsWith("saved-") ? this.store.getSavedSeed(seedId) : null;
    if (!saved && !BUILTIN_SEEDS.some((s) => s.id === seedId)) return false;
    this.store.deleteDoc(sandboxId);
    this.invalidate(sandboxId);
    if (saved) {
      for (const [appId, doc] of Object.entries(saved.data as Record<string, any>)) this.store.saveDoc(sandboxId, appId, doc);
    }
    this.store.setActiveSeed(sandboxId, seedId);
    const fresh = this.store.getSandbox(sandboxId)!;
    for (const id of this.store.enabledApps(sandboxId)) {
      const def = this.apps.get(id);
      if (def) this.doc(fresh, def);
    }
    this.hub.changed(sandboxId, "seeds", "apps", ...this.store.enabledApps(sandboxId).map((a) => `app:${a}`));
    return true;
  }

  /** Save what is there now as starting data. */
  saveCurrentAsSeed(sandboxId: string, name: string) {
    for (const [key, doc] of this.docs) {
      if (key.startsWith(`${sandboxId}\u0000`)) this.persist(sandboxId, key.split("\u0000")[1]!, doc);
    }
    const seed = this.store.saveSeed(name, "Saved from this sandbox just now.", this.store.allDocs(sandboxId), sandboxId);
    this.store.setActiveSeed(sandboxId, seed.id);
    this.hub.changed(sandboxId, "seeds");
    return seed;
  }

  /* ------------------------------------------------------------------ */
  /* The log and the live stream                                         */
  /* ------------------------------------------------------------------ */

  activity(sandboxId: string, opts: { limit?: number; appId?: string } = {}): ActivityDto[] {
    // Requests and webhook deliveries are each read up to the limit, so cut the merged list back to it.
    return buildActivity(this.store, sandboxId, this.nameOf, this.publicUrl, opts).slice(0, opts.limit ?? 500);
  }

  recordRequest(row: RequestRow) {
    this.store.insertRequest(row);
    this.store.touchSandbox(row.sandboxId);
    this.hub.publish(row.sandboxId, { event: "activity", data: requestToActivity(row, this.store, this.nameOf) });
  }

  private onDelivery(d: DeliveryRow) {
    this.hub.publish(d.sandboxId, { event: "activity", data: deliveryToActivity(d, this.nameOf, this.publicUrl) });
    // The request that caused it shows its webhooks, so it changes too.
    if (d.requestId) {
      const r = this.store.getRequest(d.requestId);
      if (r) this.hub.publish(d.sandboxId, { event: "activity", data: requestToActivity(r, this.store, this.nameOf) });
    }
  }

  tagFor(def: AppDefinition<any>, part?: string): Tag {
    if (def.id === "google" && part === "gemini") return "ai";
    const c = def.category;
    if (c === "Payments") return "payments";
    if (c === "Texting and calls") return "texts";
    if (c === "Email") return "email";
    if (c === "AI") return "ai";
    return "other";
  }
}

/**
 * Tokens an app issues: `lkt_<sandbox>_<14 random><16 hex signature>`. The id says whose data it is; the signature,
 * made with the sandbox's secret key, means a token can't be made up by naming a sandbox.
 */
const TOKEN = /lkt_([a-z0-9][a-z0-9-]*)_([0-9A-Za-z]{14})([0-9a-f]{16})(?![0-9A-Za-z])/;
const tokenMac = (sb: { id: string; secretKey: string }, random: string) => hmacHex("sha256", sb.secretKey, `lkt_${sb.id}_${random}`).slice(0, 16);
function mintToken(sb: { id: string; secretKey: string }): string {
  const random = randomBase62(14);
  return `lkt_${sb.id}_${random}${tokenMac(sb, random)}`;
}

/** What each part is called in a sentence ("Google Gemini turned off"). */
export const PART_NAMES: Record<string, string> = { signin: "Sign-in", calendar: "Calendar", drive: "Drive", gmail: "Gmail", gemini: "Gemini", maps: "Maps" };

/** Parts per app. Google is the one app made of several services; this is the single list the server and dashboard share. */
export const PARTS: Record<string, string[]> = {
  google: ["signin", "calendar", "drive", "gmail", "gemini", "maps"],
};
