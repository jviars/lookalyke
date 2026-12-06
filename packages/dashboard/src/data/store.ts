/**
 * Client-side store. One place for everything the dashboard shows or changes.
 *
 * It talks to the Lookalyke server (`/_lookalyke/api/*` and the `/_lookalyke/events` stream; the contract is
 * packages/server/API.md) and to nothing else. No component fetches. Pages read `useStore`, `selectors` and call
 * `actions`.
 *
 *   boot()              GET /session, then GET /bootstrap for the active sandbox, then open the live stream
 *   live stream         `activity` events upsert a row; `state` events refetch the slices they name
 *   lazy panels         phones, inbox, saved data are fetched the first time a page asks, then kept live
 *   actions             a fetch each. Optimistic only where it cannot be wrong (switches, mode buttons);
 *                       everything else waits for the answer or the stream's echo. The server's own sentence
 *                       is the toast; a failure toasts the server's `error` and rolls back.
 */
import { useMemo, useSyncExternalStore } from "react";
import { ApiError, del, EVENTS_URL, get, hooks, patch, post, put, seg } from "./api";
import { APP_BY_ID, CATALOG, setAddedApps, type AddedApp } from "./catalog";
import { createPasskey, getPasskey, passkeyErrorMessage, type CreationOptionsJSON, type RequestOptionsJSON } from "./webauthn";
import type {
  ActivityEvent,
  ApiKey,
  AppId,
  CardOutcome,
  CardScope,
  Email,
  Invite,
  Mode,
  Person,
  Phone,
  Prefs,
  SavedCollection,
  Sandbox,
  SeedInfo,
  ServiceBehavior,
  Session,
  TextOutcome,
  TriggerDef,
} from "./types";

export interface Toast {
  id: number;
  text: string;
}

/** Which screen the app is on before the dashboard itself. */
export type Phase = "loading" | "first-run" | "sign-in" | "invite" | "ready" | "unreachable";

export interface PhoneBook {
  /** The number your app texts from (E.164). */
  businessNumber: string;
  phones: Phone[];
}

export interface State {
  phase: Phase;
  /** Sign-in is off or on, and whether anyone has an account yet (only meaningful before sign-in). */
  firstRun: boolean;
  version: string;
  enabled: AppId[];
  /** Parts that are turned off, as "app:part" (Google: "google:maps"). Everything else in an app that is on is on. */
  partsOff: string[];
  events: ActivityEvent[];
  paused: boolean;
  behavior: Record<AppId, ServiceBehavior>;
  /** Each app's dashboard-controlled settings (Stripe: `cardOutcome`, `cardScope`). Read the card with `cardOf` / `useCard`. */
  settings: Record<AppId, Record<string, unknown>>;
  seeds: SeedInfo[];
  activeSeed: string;
  /** Customer phones per app (apps with `panel: "phone"`). Absent until that page has asked. */
  phones: Record<AppId, PhoneBook>;
  /** Test-inbox mail for every inbox app that has been opened. */
  emails: Email[];
  /** The Saved data tab per app. Absent until that tab has asked. */
  savedData: Record<AppId, SavedCollection[]>;
  /** Which lazy panels have been fetched ("phones:quo", "inbox:resend", "data:stripe"). */
  loaded: Record<string, true>;
  /** "Make something happen" for each app, with hints read from the app's real state. */
  triggers: Record<AppId, TriggerDef[]>;
  sandboxes: Sandbox[];
  activeSandbox: string;
  people: Person[];
  invites: Invite[];
  /** API keys (never the keys themselves). Null until the API keys page has asked. */
  apiKeys: ApiKey[] | null;
  webhookHosts: string[];
  session: Session;
  /** Per-person preferences (saved with the account, or on the server for local and admin callers). */
  prefs: Prefs;
  /** Newest request that came from the user's app. */
  connected: { at: number; from: string } | null;
  /** Today's request count per app ("stripe") and per part ("google:gemini"). */
  counts: Record<string, number>;
  /** The live stream: "down" while it is trying to get back. */
  stream: "open" | "down";
  toasts: Toast[];
  /** host:port people use to reach this Lookalyke. */
  address: string;
  /** http://host:port, or the https address a public copy answers on. */
  publicUrl: string;
}

const defaultBehavior = (): ServiceBehavior => ({ mode: "normal", delaySec: 3, errorStatus: 500 });

const NO_SANDBOX: Sandbox = { id: "", name: "", usedBy: "", appsOn: 0, active: false, secretKey: "", publicKey: "", webhookSecrets: {}, webhookTargets: {} };

const hereAddress = () => (typeof location !== "undefined" && location.host ? location.host : "127.0.0.1:4100");

function blank(phase: Phase): State {
  return {
    phase,
    firstRun: false,
    version: "",
    enabled: [],
    partsOff: [],
    events: [],
    paused: false,
    behavior: fullBehavior({}),
    settings: {},
    seeds: [],
    activeSeed: "",
    phones: {},
    emails: [],
    savedData: {},
    loaded: {},
    triggers: {},
    sandboxes: [NO_SANDBOX],
    activeSandbox: "",
    people: [],
    invites: [],
    apiKeys: null,
    webhookHosts: [],
    session: { mode: "anonymous", person: null, hasPassword: false, passkeys: [] },
    prefs: { sidebarCollapsed: null },
    connected: null,
    counts: {},
    stream: "open",
    toasts: [],
    address: hereAddress(),
    publicUrl: typeof location !== "undefined" ? location.origin : "",
  };
}

/** Every app and part has a behavior; the server only names the ones that differ from Normal. */
function fullBehavior(server: Record<string, Partial<ServiceBehavior>>): Record<AppId, ServiceBehavior> {
  const out: Record<AppId, ServiceBehavior> = {};
  for (const app of CATALOG) {
    out[app.id] = defaultBehavior();
    for (const p of app.parts ?? []) out[`${app.id}:${p.id}`] = defaultBehavior();
  }
  for (const [k, v] of Object.entries(server)) out[k] = { ...(out[k] ?? defaultBehavior()), ...v };
  return out;
}

let state: State = blank("loading");
const listeners = new Set<() => void>();

function set(p: Partial<State> | ((s: State) => Partial<State>)) {
  state = { ...state, ...(typeof p === "function" ? p(state) : p) };
  listeners.forEach((l) => l());
}

export const getState = () => state;
export const subscribe = (l: () => void) => {
  listeners.add(l);
  return () => listeners.delete(l);
};

export function useStore<T>(select: (s: State) => T): T {
  // useSyncExternalStore needs a stable snapshot; selecting from an immutable
  // state object gives us that as long as `select` returns existing references.
  return useSyncExternalStore(
    subscribe,
    () => select(state),
    () => select(state),
  );
}

/* ---------- the card outcome: the dashboard's words and the server's, mapped in one place ---------- */

const OUTCOME_TO_SERVER: Record<CardOutcome, string> = { "goes-through": "success", declined: "declined", insufficient: "insufficient_funds", expired: "expired" };
const OUTCOME_FROM_SERVER: Record<string, CardOutcome> = {
  success: "goes-through",
  "goes-through": "goes-through",
  declined: "declined",
  insufficient_funds: "insufficient",
  insufficient: "insufficient",
  expired: "expired",
};

/** Stripe's next card payment, as the dashboard names it. */
export function cardOf(settings: State["settings"]): { outcome: CardOutcome; scope: CardScope } {
  const s = settings.stripe ?? {};
  return { outcome: OUTCOME_FROM_SERVER[String(s.cardOutcome ?? "success")] ?? "goes-through", scope: s.cardScope === "every" ? "every" : "next" };
}

export function useCard() {
  const settings = useStore((s) => s.settings);
  return useMemo(() => cardOf(settings), [settings]);
}

/* ---------- what the server sends ---------- */

interface SessionPayload extends Omit<Session, "passkeys"> {
  passkeys?: Session["passkeys"];
  firstRun?: boolean;
  requireSignIn?: boolean;
  version?: string;
  address?: string;
  publicUrl?: string;
  prefs?: Partial<Prefs>;
}

interface Bootstrap {
  session: SessionPayload;
  address: string;
  publicUrl: string;
  sandboxes: Sandbox[];
  activeSandbox: string;
  enabled: AppId[];
  partsOff: string[];
  behavior: Record<string, Partial<ServiceBehavior>>;
  settings?: Record<string, Record<string, unknown>>;
  seeds: SeedInfo[];
  activeSeed: string;
  webhookHosts: string[];
  connected: { at: number; from: string } | null;
  counts?: Record<string, number>;
  events: ActivityEvent[];
  appsKnown?: Array<AddedApp & { community: boolean; triggers: TriggerDef[] }>;
  people?: Person[];
  invites?: Invite[];
}

const toSession = (p: SessionPayload): Session => ({ mode: p.mode, person: p.person ?? null, hasPassword: !!p.hasPassword, passkeys: p.passkeys ?? [] });
const toPrefs = (p: SessionPayload["prefs"]): Prefs => ({ sidebarCollapsed: p?.sidebarCollapsed ?? null, lastSandbox: p?.lastSandbox });

/** The server shows a link's token once, when it is made. Keep the tokens we have seen; show only invites that still have one. */
function mergeInvites(prev: Invite[], fresh: Invite[]): Invite[] {
  return fresh.map((i) => ({ ...i, token: i.token || prev.find((p) => p.id === i.id)?.token || "" })).filter((i) => i.token);
}

/* ---------- plumbing: sandbox, generations, helpers ---------- */

const SANDBOX_KEY = "lookalyke-sandbox";
const rememberSandbox = (id: string) => {
  try {
    localStorage.setItem(SANDBOX_KEY, id);
  } catch {
    /* private mode */
  }
};
const rememberedSandbox = () => {
  try {
    return localStorage.getItem(SANDBOX_KEY);
  } catch {
    return null;
  }
};

hooks.sandbox = () => state.activeSandbox;
hooks.unauthorized = () => {
  if (state.phase === "ready") void boot();
};

/** Bumped whenever the sandbox or the session changes, so an answer to an old question is dropped. */
let gen = 0;
let toastId = 0;

/** "Latest wins" for optimistic switches: only the newest request's answer or failure may touch the state. */
const seqs: Record<string, number> = {};
const nextSeq = (k: string) => (seqs[k] = (seqs[k] ?? 0) + 1);
const isLatest = (k: string, n: number) => seqs[k] === n;

const messageOf = (e: unknown) => (e instanceof ApiError ? e.message : e instanceof Error ? e.message : "Something went wrong.");

function fail(e: unknown) {
  actions.toast(messageOf(e));
}

export type Result = { ok: true } | { ok: false; error: string };
const ok: Result = { ok: true };
const failed = (e: unknown): Result => ({ ok: false, error: messageOf(e) });

const inviteTokenInUrl = () => {
  if (typeof location === "undefined" || location.pathname !== "/welcome") return null;
  return new URLSearchParams(location.search).get("invite");
};

/* ---------- boot ---------- */

let booting: Promise<void> | null = null;

/** GET /session, then (when someone is signed in) the active sandbox's bootstrap and the live stream. */
export function boot(): Promise<void> {
  if (booting) return booting;
  booting = runBoot().finally(() => {
    booting = null;
  });
  return booting;
}

async function runBoot() {
  const g = ++gen;
  let sess: SessionPayload;
  try {
    sess = await get<SessionPayload>("/session");
  } catch {
    if (g !== gen) return;
    closeStream();
    set({ ...blank("unreachable"), address: hereAddress() });
    return;
  }
  if (g !== gen) return;

  if (sess.mode === "anonymous") {
    closeStream();
    set({
      ...blank(inviteTokenInUrl() ? "invite" : sess.firstRun ? "first-run" : "sign-in"),
      firstRun: !!sess.firstRun,
      version: sess.version ?? "",
      address: sess.address || hereAddress(),
      publicUrl: sess.publicUrl || location.origin,
      session: toSession(sess),
    });
    return;
  }

  const wanted = rememberedSandbox() || sess.prefs?.lastSandbox || null;
  try {
    const b = await loadBootstrap(wanted);
    if (g !== gen) return;
    resetPanels();
    set({ version: sess.version ?? state.version, firstRun: false });
    applyBootstrap(b, "full");
    set({ phase: "ready", stream: "open" });
    rememberSandbox(b.activeSandbox);
    openStream();
  } catch (e) {
    if (g !== gen) return;
    closeStream();
    if (e instanceof ApiError && e.status === 401) {
      set({ ...blank(sess.firstRun || e.data.firstRun ? "first-run" : "sign-in"), firstRun: !!(sess.firstRun || e.data.firstRun), address: sess.address || hereAddress() });
    } else {
      set({ ...blank("unreachable"), address: hereAddress() });
    }
  }
}

/** The remembered sandbox may have been deleted since: ask again without it and take the server's choice. */
async function loadBootstrap(sandbox: string | null | undefined): Promise<Bootstrap> {
  try {
    return await get<Bootstrap>("/bootstrap", { sandbox: sandbox ?? null });
  } catch (e) {
    if (sandbox && e instanceof ApiError && e.status === 404) return get<Bootstrap>("/bootstrap", { sandbox: null });
    throw e;
  }
}

/** Forget everything fetched on demand (another sandbox, or after a reset). */
function resetPanels() {
  set({ phones: {}, emails: [], savedData: {}, loaded: {}, paused: false });
}

function applyBootstrap(b: Bootstrap, mode: "full" | "refresh") {
  // First, so everything below (and every page that draws after it) can name an app added through `extraApps`.
  if (b.appsKnown) setAddedApps(b.appsKnown.filter((a) => a.community));
  set((s) => {
    const frozen = mode === "refresh" && s.paused;
    const p: Partial<State> = {
      address: b.address || s.address,
      publicUrl: b.publicUrl || s.publicUrl,
      session: toSession(b.session),
      prefs: toPrefs(b.session.prefs),
      sandboxes: b.sandboxes.length ? b.sandboxes : s.sandboxes,
      activeSandbox: b.activeSandbox,
      enabled: b.enabled,
      partsOff: b.partsOff ?? [],
      behavior: fullBehavior(b.behavior ?? {}),
      settings: b.settings ?? {},
      seeds: b.seeds ?? [],
      activeSeed: b.activeSeed ?? "",
      webhookHosts: b.webhookHosts ?? [],
      triggers: Object.fromEntries((b.appsKnown ?? []).filter((a) => a.triggers?.length).map((a) => [a.id, a.triggers])),
    };
    if (!frozen) {
      p.events = b.events ?? [];
      p.counts = b.counts ?? {};
      p.connected = b.connected ?? null;
    }
    if (b.people) p.people = b.people;
    if (b.invites) p.invites = mergeInvites(s.invites, b.invites);
    return p;
  });
}

/** Re-ask for everything this sandbox shows, and for every lazy panel that was opened. */
function resync() {
  const slices = ["apps", "behavior", "seeds", "activity", "sandboxes", "webhooks", "people", "apikeys", ...Object.keys(APP_BY_ID).map((id) => `app:${id}`)];
  void refreshSlices(slices);
}

/* ---------- the live stream ---------- */

let source: EventSource | null = null;
let streamGen = 0;
let attempts = 0;
let reconnectTimer: ReturnType<typeof setTimeout> | undefined;

function closeStream() {
  streamGen++;
  clearTimeout(reconnectTimer);
  source?.close();
  source = null;
}

function openStream() {
  closeStream();
  const sandbox = state.activeSandbox;
  if (!sandbox || typeof EventSource === "undefined") return;
  const mine = streamGen;
  const es = new EventSource(`${EVENTS_URL}?sandbox=${encodeURIComponent(sandbox)}`);
  source = es;

  es.addEventListener("hello", () => {
    if (mine !== streamGen) return;
    const wasDown = attempts > 0 || state.stream === "down";
    attempts = 0;
    if (state.stream !== "open") set({ stream: "open" });
    // Anything that happened between the last answer and the stream opening (or while we were away) is not coming
    // down the stream; ask once.
    if (wasDown) resync();
    else void refreshSlices(["activity"]);
  });
  es.addEventListener("activity", (ev) => {
    if (mine !== streamGen) return;
    try {
      actions.pushEvent(JSON.parse((ev as MessageEvent<string>).data) as ActivityEvent);
    } catch {
      /* a malformed event is skipped */
    }
  });
  es.addEventListener("state", (ev) => {
    if (mine !== streamGen) return;
    try {
      const { slices } = JSON.parse((ev as MessageEvent<string>).data) as { slices?: string[] };
      if (Array.isArray(slices)) queueSlices(slices);
    } catch {
      /* skipped */
    }
  });
  es.onerror = () => {
    if (mine !== streamGen) return;
    es.close();
    if (source === es) source = null;
    if (state.stream === "open") {
      set({ stream: "down" });
      actions.toast("Lost the connection to Lookalyke. Trying again\u2026");
    }
    const delay = Math.min(15_000, 1000 * 2 ** attempts++);
    reconnectTimer = setTimeout(() => void reconnect(mine), delay);
  };
}

/** Is anyone home, and are we still signed in? Then open the stream again; otherwise the next attempt comes later. */
async function reconnect(mine: number) {
  if (mine !== streamGen) return;
  try {
    const s = await get<SessionPayload>("/session");
    if (mine !== streamGen) return;
    if (s.mode === "anonymous") return void boot(); // the server restarted, or the session ended
    openStream();
  } catch {
    if (mine !== streamGen) return;
    const delay = Math.min(15_000, 1000 * 2 ** attempts++);
    reconnectTimer = setTimeout(() => void reconnect(mine), delay);
  }
}

/* `state` events: refetch what they name, together, a moment after the last one. */
const pending = new Set<string>();
let flushTimer: ReturnType<typeof setTimeout> | undefined;

function queueSlices(slices: string[]) {
  for (const s of slices) pending.add(s);
  if (flushTimer) return;
  flushTimer = setTimeout(() => {
    flushTimer = undefined;
    const batch = [...pending];
    pending.clear();
    void refreshSlices(batch);
  }, 120);
}

async function refreshSlices(slices: string[]) {
  if (state.phase !== "ready") return;
  const g = gen;
  const alive = () => g === gen && state.phase === "ready";
  const has = (s: string) => slices.includes(s);
  const jobs: Array<Promise<unknown>> = [];

  // apps, behavior, seeds and the activity counts all live in the bootstrap; one answer covers them.
  if (has("apps") || has("behavior") || has("seeds") || has("activity")) {
    jobs.push(get<Bootstrap>("/bootstrap").then((b) => alive() && applyBootstrap(b, "refresh")));
  }
  if (has("sandboxes") || has("webhooks")) {
    jobs.push(get<Sandbox[]>("/sandboxes").then((list) => alive() && set({ sandboxes: list.length ? list : state.sandboxes })));
  }
  if (has("webhooks")) jobs.push(get<string[]>("/webhook-hosts").then((hosts) => alive() && set({ webhookHosts: hosts })));
  if (has("people") && state.session.mode === "account") {
    jobs.push(
      Promise.all([get<Person[]>("/people"), get<Invite[]>("/invites")]).then(([people, invites]) => alive() && set((s) => ({ people, invites: mergeInvites(s.invites, invites) }))),
    );
  }
  // A sandbox that goes takes its API keys with it.
  if ((has("apikeys") || has("sandboxes")) && state.apiKeys) jobs.push(loaders.apiKeys());
  for (const s of slices) if (s.startsWith("app:")) jobs.push(refreshApp(s.slice(4)));
  await Promise.allSettled(jobs);
}

/** An app's records changed: refetch whichever of its panels this browser has opened. */
async function refreshApp(id: AppId) {
  const jobs: Array<Promise<unknown>> = [];
  if (state.loaded[`phones:${id}`]) jobs.push(loaders.phones(id, true));
  if (state.loaded[`inbox:${id}`]) jobs.push(loaders.inbox(id, true));
  if (state.loaded[`data:${id}`]) jobs.push(loaders.data(id, true));
  if (state.settings[id]) jobs.push(loaders.settings(id));
  if (state.triggers[id]) jobs.push(loaders.triggers(id));
  await Promise.allSettled(jobs);
}

/* ---------- lazy panels ---------- */

const inflight = new Map<string, Promise<void>>();

/** Fetch once per sandbox (or again when `force`d), share one request between callers, and mark the panel loaded. */
function lazy(key: string, force: boolean, run: (g: number) => Promise<void>): Promise<void> {
  if (!force && state.loaded[key]) return Promise.resolve();
  const existing = inflight.get(key);
  if (existing) return existing;
  const g = gen;
  const p = run(g)
    .catch((e) => {
      if (g === gen && !(e instanceof ApiError && e.status === 401)) fail(e);
    })
    .finally(() => inflight.delete(key));
  inflight.set(key, p);
  return p;
}

const loaders = {
  phones: (appId: AppId, force = false) =>
    lazy(`phones:${appId}`, force, async (g) => {
      const r = await get<PhoneBook>(`/apps/${seg(appId)}/phones`);
      if (g === gen) set((s) => ({ phones: { ...s.phones, [appId]: r }, loaded: { ...s.loaded, [`phones:${appId}`]: true } }));
    }),
  inbox: (appId: AppId, force = false) =>
    lazy(`inbox:${appId}`, force, async (g) => {
      const r = await get<Email[]>(`/apps/${seg(appId)}/inbox`);
      if (g === gen) set((s) => ({ emails: [...s.emails.filter((m) => m.appId !== appId), ...r.map((m) => ({ ...m, appId }))], loaded: { ...s.loaded, [`inbox:${appId}`]: true } }));
    }),
  data: (appId: AppId, force = false) =>
    lazy(`data:${appId}`, force, async (g) => {
      const r = await get<SavedCollection[]>(`/apps/${seg(appId)}/data`);
      if (g === gen) set((s) => ({ savedData: { ...s.savedData, [appId]: r }, loaded: { ...s.loaded, [`data:${appId}`]: true } }));
    }),
  settings: async (appId: AppId) => {
    const g = gen;
    const r = await get<Record<string, unknown>>(`/apps/${seg(appId)}/settings`);
    if (g === gen) set((s) => ({ settings: { ...s.settings, [appId]: r } }));
  },
  triggers: async (appId: AppId) => {
    const g = gen;
    const r = await get<TriggerDef[]>(`/apps/${seg(appId)}/triggers`);
    if (g === gen) set((s) => ({ triggers: { ...s.triggers, [appId]: r } }));
  },
  /** API keys belong to no sandbox, so a sandbox switch doesn't drop them. */
  apiKeys: async () => {
    try {
      set({ apiKeys: await get<ApiKey[]>("/api-keys") });
    } catch (e) {
      if (!(e instanceof ApiError && e.status === 401)) fail(e);
    }
  },
};

/* ---------- activity ---------- */

const EVENT_LIMIT = 500;
const fromAddress = (e: ActivityEvent) => e.detail?.from?.replace(/^Your app\s*\u00b7\s*/, "") ?? "";

/** Newest first. A row with an id we already have is replaced where it is (a webhook that was retried, a request updated). */
function upsertSorted(list: ActivityEvent[], e: ActivityEvent): ActivityEvent[] {
  const i = list.findIndex((x) => x.id === e.id);
  if (i >= 0) {
    const next = list.slice();
    next[i] = e;
    return next;
  }
  let at = list.findIndex((x) => x.at <= e.at);
  if (at < 0) at = list.length;
  const next = [...list.slice(0, at), e, ...list.slice(at)];
  return next.length > EVENT_LIMIT ? next.slice(0, EVENT_LIMIT) : next;
}

/* ---------- optimistic helpers ---------- */

const withParts = (key: string): string[] => {
  const app = APP_BY_ID[key];
  return app?.parts?.length ? [key, ...app.parts.map((p) => `${key}:${p.id}`)] : [key];
};

/** Make one phone's patch show at once and keep the previous version to put back. */
const mapPhone = (appId: AppId, id: string, fn: (p: Phone) => Phone) => (s: State): Partial<State> => {
  const book = s.phones[appId];
  if (!book) return {};
  return { phones: { ...s.phones, [appId]: { ...book, phones: book.phones.map((p) => (p.id === id ? fn(p) : p)) } } };
};

const replacePhone = (appId: AppId, phone: Phone) => (s: State): Partial<State> => {
  const book = s.phones[appId];
  return book ? { phones: { ...s.phones, [appId]: { ...book, phones: book.phones.some((p) => p.id === phone.id) ? book.phones.map((p) => (p.id === phone.id ? phone : p)) : [phone, ...book.phones] } } } : {};
};

const replaceSandbox = (sb: Sandbox, oldId = sb.id) => (s: State): Partial<State> => ({
  sandboxes: s.sandboxes.some((b) => b.id === oldId) ? s.sandboxes.map((b) => (b.id === oldId ? sb : b)) : [...s.sandboxes, sb],
});

/* ---------- switching sandbox ---------- */

/** Load a sandbox's bootstrap and swap to it all at once; the stream follows. False when it could not be loaded. */
async function enterSandbox(id: string): Promise<boolean> {
  const g = ++gen;
  try {
    const b = await get<Bootstrap>("/bootstrap", { sandbox: id });
    if (g !== gen) return false;
    resetPanels();
    applyBootstrap(b, "full");
    rememberSandbox(b.activeSandbox);
    openStream();
    void patch("/account/prefs", { lastSandbox: b.activeSandbox }).catch(() => {});
    return true;
  } catch (e) {
    fail(e);
    return false;
  }
}

/* ================================================================== */
/* Actions                                                             */
/* ================================================================== */

export const actions = {
  toast(text: string) {
    const id = ++toastId;
    set((s) => ({ toasts: [...s.toasts, { id, text }] }));
    setTimeout(() => set((s) => ({ toasts: s.toasts.filter((t) => t.id !== id) })), 2400);
  },

  /* ----- Session ----- */
  /** Try the server again (the "unreachable" screen's button). */
  retry() {
    set({ phase: "loading" });
    return boot();
  },
  async signIn(email: string, password: string): Promise<Result> {
    try {
      await post("/auth/sign-in", { email, password }, { expect401: true });
      await boot();
      return state.phase === "ready" ? ok : { ok: false, error: "Signed in, but couldn\u2019t load the dashboard." };
    } catch (e) {
      return failed(e);
    }
  },
  /** The server makes the name from the email (everything before the @); Your account changes it later. */
  async firstRunSetup(email: string, password: string): Promise<Result> {
    try {
      await post("/auth/first-run", { email, password }, { expect401: true });
      await boot();
      return ok;
    } catch (e) {
      return failed(e);
    }
  },
  /** Is this invite link still good? Null when it is not (used, expired or never existed). */
  async checkInvite(token: string): Promise<{ createdBy: string; expiresAt: number } | null> {
    try {
      const r = await get<{ valid: boolean; createdBy: string; expiresAt: number }>(`/auth/invite/${seg(token)}`, { expect401: true });
      return r.valid ? r : null;
    } catch {
      return null;
    }
  },
  async acceptInvite(token: string, email: string, password: string): Promise<Result> {
    try {
      await post(`/auth/invite/${seg(token)}/accept`, { email, password }, { expect401: true });
      await boot();
      return ok;
    } catch (e) {
      return failed(e);
    }
  },
  async signInWithPasskey(email?: string): Promise<Result> {
    try {
      const options = await post<RequestOptionsJSON>("/auth/passkey/login/options", email ? { email } : {}, { expect401: true });
      const response = await getPasskey(options);
      await post("/auth/passkey/login/verify", { response }, { expect401: true });
      await boot();
      return ok;
    } catch (e) {
      return { ok: false, error: e instanceof ApiError ? e.message : passkeyErrorMessage(e) };
    }
  },
  async signOut() {
    try {
      await post("/auth/sign-out", {}, { expect401: true });
    } catch {
      /* the cookie is gone either way once boot() asks */
    }
    closeStream();
    gen++;
    set({ ...blank("loading") });
    await boot();
  },

  /* ----- Apps ----- */
  async toggleApp(id: AppId) {
    const prev = state.enabled;
    const on = prev.includes(id);
    const seq = nextSeq("enabled");
    set({ enabled: on ? prev.filter((x) => x !== id) : [...prev, id] }); // the sidebar lists them in the order the server keeps
    try {
      const r = await put<{ enabled: AppId[]; message?: string }>(`/apps/${seg(id)}`, { on: !on });
      if (isLatest("enabled", seq)) set({ enabled: r.enabled });
      if (r.message) actions.toast(r.message);
    } catch (e) {
      if (isLatest("enabled", seq)) set({ enabled: prev });
      fail(e);
    }
  },

  async togglePart(appId: AppId, partId: string) {
    const key = `${appId}:${partId}`;
    const prev = state.partsOff;
    const off = prev.includes(key);
    const seq = nextSeq("partsOff");
    set({ partsOff: off ? prev.filter((k) => k !== key) : [...prev, key] });
    try {
      const r = await put<{ partsOff: string[]; message?: string }>(`/apps/${seg(appId)}/parts/${seg(partId)}`, { on: off });
      if (isLatest("partsOff", seq)) set({ partsOff: r.partsOff });
      if (r.message) actions.toast(r.message);
    } catch (e) {
      if (isLatest("partsOff", seq)) set({ partsOff: prev });
      fail(e);
    }
  },

  /* ----- Activity ----- */
  /** One row from the live stream: a new request or webhook, or a newer version of one we have. Pause holds the list still. */
  pushEvent(e: ActivityEvent) {
    if (state.paused) return;
    const isNew = !state.events.some((x) => x.id === e.id);
    set((s) => {
      const p: Partial<State> = { events: upsertSorted(s.events, e) };
      if (isNew && e.kind === "request") {
        const counts = { ...s.counts, [e.appId]: (s.counts[e.appId] ?? 0) + 1 };
        if (e.part) counts[`${e.appId}:${e.part}`] = (s.counts[`${e.appId}:${e.part}`] ?? 0) + 1;
        p.counts = counts;
        if (!s.connected || e.at >= s.connected.at) p.connected = { at: e.at, from: fromAddress(e) };
      }
      return p;
    });
    // Requests turned away by a Down service fold into one row per service on the server; ask it for the folded list.
    if (e.attention && e.action?.kind === "bringUp") queueSlices(["activity"]);
  },
  setPaused(paused: boolean) {
    set({ paused });
    if (!paused) void refreshSlices(["activity"]); // what came in while it was held
  },
  async clearActivity() {
    try {
      const r = await del<{ message?: string }>("/activity");
      set({ events: [], counts: {} });
      actions.toast(r?.message ?? "Activity cleared");
    } catch (e) {
      fail(e);
    }
  },

  async resendWebhook(id: string) {
    actions.toast("Sending again\u2026");
    try {
      const r = await post<{ message?: string }>(`/activity/${seg(id)}/resend`);
      if (r.message) actions.toast(r.message);
    } catch (e) {
      fail(e);
    }
    void refreshSlices(["activity"]);
  },

  /** Send one webhook delivery again; `requestId` is the request that caused it. */
  async resendDelivery(_requestId: string, deliveryId: string) {
    actions.toast("Sending again\u2026");
    try {
      const r = await post<{ message?: string }>(`/deliveries/${seg(deliveryId)}/resend`);
      if (r.message) actions.toast(r.message);
    } catch (e) {
      fail(e);
    }
    void refreshSlices(["activity"]);
  },

  async bringUp(appId: AppId) {
    const prev = state.behavior;
    const keys = withParts(appId);
    set((s) => ({ behavior: Object.fromEntries(Object.entries(s.behavior).map(([k, b]) => [k, keys.includes(k) ? { ...b, mode: "normal" as const } : b])) }));
    try {
      const r = await post<{ message?: string }>(`/apps/${seg(appId)}/bring-up`);
      if (r.message) actions.toast(r.message);
    } catch (e) {
      set({ behavior: prev });
      fail(e);
    }
    void refreshSlices(["activity", "behavior"]);
  },

  /* ----- Make something happen ----- */
  async trigger(appId: AppId, triggerId: string) {
    try {
      const r = await post<{ message?: string }>(`/apps/${seg(appId)}/triggers/${seg(triggerId)}`, {});
      if (r.message) actions.toast(r.message);
    } catch (e) {
      fail(e);
    }
  },

  /* ----- Break things ----- */
  /** `key` is an app ("google") or one of its parts ("google:gemini"). Setting an app sets all of its parts. */
  setMode(key: string, mode: Mode) {
    return actions.patchBehavior(key, { mode });
  },
  setDelay(key: string, sec: number) {
    return actions.patchBehavior(key, { delaySec: sec });
  },
  setErrorStatus(key: string, status: ServiceBehavior["errorStatus"]) {
    return actions.patchBehavior(key, { errorStatus: status });
  },
  async patchBehavior(key: string, change: Partial<ServiceBehavior>) {
    const prev = state.behavior;
    const seq = nextSeq(`behavior:${key}`);
    set((s) => {
      const next = { ...s.behavior };
      for (const k of withParts(key)) next[k] = { ...(next[k] ?? defaultBehavior()), ...change };
      return { behavior: next };
    });
    try {
      // The answer is every app's and part's behavior as the server now has it (it may clamp a value).
      const r = await put<{ behavior?: Record<string, Partial<ServiceBehavior>> }>(`/behavior/${seg(key)}`, change);
      if (isLatest(`behavior:${key}`, seq) && r?.behavior && typeof r.behavior === "object") set({ behavior: fullBehavior(r.behavior) });
    } catch (e) {
      if (isLatest(`behavior:${key}`, seq)) set({ behavior: prev });
      fail(e);
    }
  },
  async setCard(change: Partial<{ outcome: CardOutcome; scope: CardScope }>) {
    const prev = state.settings;
    const patchBody: Record<string, string> = {};
    if (change.outcome) patchBody.cardOutcome = OUTCOME_TO_SERVER[change.outcome];
    if (change.scope) patchBody.cardScope = change.scope;
    const seq = nextSeq("card");
    set((s) => ({ settings: { ...s.settings, stripe: { ...(s.settings.stripe ?? {}), ...patchBody } } }));
    try {
      const r = await put<Record<string, unknown>>("/apps/stripe/settings", { patch: patchBody });
      if (isLatest("card", seq) && r && typeof r === "object") set((s) => ({ settings: { ...s.settings, stripe: r } }));
    } catch (e) {
      if (isLatest("card", seq)) set({ settings: prev });
      fail(e);
    }
  },

  async loadSeed(id: string) {
    try {
      const r = await post<{ activeSeed: string; message?: string }>(`/seeds/${seg(id)}/load`);
      set({ activeSeed: r.activeSeed ?? id });
      const seed = state.seeds.find((x) => x.id === id);
      actions.toast(r.message ?? (seed ? `Loaded \u201c${seed.name}\u201d` : "Loaded"));
      resync();
    } catch (e) {
      fail(e);
    }
  },
  async saveSeed() {
    const n = state.seeds.filter((x) => !x.builtin).length + 1;
    try {
      const seed = await post<SeedInfo>("/seeds", { name: `My data ${n}` });
      set((s) => ({ seeds: [...s.seeds.filter((x) => x.id !== seed.id), seed] }));
      actions.toast(`Saved as \u201c${seed.name}\u201d`);
    } catch (e) {
      fail(e);
    }
  },
  async resetEverything() {
    try {
      const r = await post<{ message?: string }>("/reset", { keepLog: true });
      actions.toast(r.message ?? "Everything is back to normal");
      resync();
    } catch (e) {
      fail(e);
    }
  },
  async resetApp(appId: AppId) {
    try {
      const r = await post<{ message?: string }>(`/apps/${seg(appId)}/reset`);
      actions.toast(r.message ?? `${APP_BY_ID[appId]?.name ?? appId} is back to its starting data`);
      resync();
    } catch (e) {
      fail(e);
    }
  },

  /* ----- Lazy panels: a page calls these when it opens ----- */
  loadPhones: (appId: AppId) => loaders.phones(appId),
  loadInbox: (appId: AppId) => loaders.inbox(appId),
  loadSavedData: (appId: AppId) => loaders.data(appId),

  /* ----- Phones ----- */
  /** Reply as the customer: your app gets the same inbound-message webhook the real service would send. */
  async sendAsPhone(appId: AppId, phoneId: string, text: string, attachment?: { name: string; size: string }): Promise<boolean> {
    const t = text.trim();
    if (!t && !attachment) return false;
    try {
      const msg = await post<Phone["messages"][number]>(`/apps/${seg(appId)}/phones/${seg(phoneId)}/messages`, { text: t || undefined, attachment });
      set(
        mapPhone(appId, phoneId, (p) => ({
          ...p,
          unread: false,
          repliesSent: p.repliesSent + (p.messages.some((m) => m.id === msg.id) ? 0 : 1),
          messages: p.messages.some((m) => m.id === msg.id) ? p.messages.map((m) => (m.id === msg.id ? msg : m)) : [...p.messages, msg],
        })),
      );
      return true;
    } catch (e) {
      fail(e);
      return false;
    }
  },
  /** Same as `sendAsPhone`: the customer's text reaching your app (the inbound-message webhook). */
  receiveText(appId: AppId, phoneId: string, text: string, attachment?: { name: string; size: string }) {
    return actions.sendAsPhone(appId, phoneId, text, attachment);
  },
  async addPhone(appId: AppId, name: string, number: string): Promise<string | undefined> {
    try {
      const phone = await post<Phone>(`/apps/${seg(appId)}/phones`, { name: name || undefined, number });
      set(replacePhone(appId, phone));
      return phone.id;
    } catch (e) {
      fail(e);
      return undefined;
    }
  },
  async updatePhone(appId: AppId, id: string, change: Partial<Pick<Phone, "name" | "optedOut" | "nextOutcome">>) {
    const prev = state.phones[appId];
    const seq = nextSeq(`phone:${appId}:${id}`);
    set(mapPhone(appId, id, (p) => ({ ...p, ...change })));
    try {
      const phone = await patch<Phone>(`/apps/${seg(appId)}/phones/${seg(id)}`, change);
      if (isLatest(`phone:${appId}:${id}`, seq)) set(replacePhone(appId, phone));
    } catch (e) {
      if (isLatest(`phone:${appId}:${id}`, seq) && prev) set((s) => ({ phones: { ...s.phones, [appId]: prev } }));
      fail(e);
    }
  },
  setNextOutcome(appId: AppId, id: string, o: TextOutcome) {
    return actions.updatePhone(appId, id, { nextOutcome: o });
  },
  async markRead(appId: AppId, id: string) {
    if (!state.phones[appId]?.phones.find((x) => x.id === id)?.unread) return;
    set(mapPhone(appId, id, (p) => ({ ...p, unread: false })));
    try {
      await post(`/apps/${seg(appId)}/phones/${seg(id)}/read`);
    } catch {
      /* read marks are not worth a toast; the next refetch puts the truth back */
    }
  },
  async deletePhone(appId: AppId, id: string) {
    try {
      await del(`/apps/${seg(appId)}/phones/${seg(id)}`);
      set((s) => {
        const book = s.phones[appId];
        return book ? { phones: { ...s.phones, [appId]: { ...book, phones: book.phones.filter((p) => p.id !== id) } } } : {};
      });
      actions.toast("Phone deleted");
    } catch (e) {
      fail(e);
    }
  },

  /* ----- Sandboxes ----- */
  async switchSandbox(id: string) {
    if (id === state.activeSandbox) return;
    if (await enterSandbox(id)) {
      const b = state.sandboxes.find((x) => x.id === id);
      if (b) actions.toast(`Switched to \u201c${b.name}\u201d`);
    }
  },
  /** Makes a sandbox with its own keys and webhook address, switches to it and returns it (so the dialog can show its keys). */
  async newSandbox(name: string): Promise<Sandbox | null> {
    try {
      const sb = await post<Sandbox>("/sandboxes", { name: name.trim() });
      set(replaceSandbox(sb));
      await enterSandbox(sb.id);
      return sb;
    } catch (e) {
      fail(e);
      return null;
    }
  },
  /** The id follows the name, so renaming the active sandbox moves the stream and the saved choice with it. */
  async renameSandbox(id: string, name: string): Promise<boolean> {
    try {
      const sb = await patch<Sandbox>(`/sandboxes/${seg(id)}`, { name: name.trim() });
      set(replaceSandbox(sb, id));
      if (state.activeSandbox === id) {
        set({ activeSandbox: sb.id });
        rememberSandbox(sb.id);
        openStream();
        void patch("/account/prefs", { lastSandbox: sb.id }).catch(() => {});
      }
      actions.toast(`Renamed to \u201c${sb.name}\u201d`);
      return true;
    } catch (e) {
      fail(e);
      return false;
    }
  },
  async deleteSandbox(id: string) {
    if (state.sandboxes.length < 2) return;
    try {
      await del(`/sandboxes/${seg(id)}`);
      const rest = state.sandboxes.filter((b) => b.id !== id);
      set({ sandboxes: rest });
      if (state.activeSandbox === id) await enterSandbox(rest[0]!.id);
      actions.toast("Sandbox deleted");
    } catch (e) {
      fail(e);
    }
  },
  /** Every Connect panel reads the active sandbox, so a new key shows up in all of them at once. */
  async rotateKeys(id?: string) {
    const target = id ?? state.activeSandbox;
    try {
      const sb = await post<Sandbox>(`/sandboxes/${seg(target)}/rotate-keys`);
      set(replaceSandbox(sb, target));
      actions.toast("New keys made. The old ones stop working now");
    } catch (e) {
      fail(e);
    }
  },

  /* ----- Setup ----- */
  /** Where one app's webhooks (or sign-in redirect) go, for the active sandbox. */
  async setWebhookTarget(appId: AppId, url: string) {
    const sandboxId = state.activeSandbox;
    try {
      const r = await put<{ target: string | null }>(`/apps/${seg(appId)}/webhook-target`, { url: url.trim() });
      set((s) => ({
        sandboxes: s.sandboxes.map((b) => {
          if (b.id !== sandboxId) return b;
          const targets = { ...b.webhookTargets };
          if (r.target) targets[appId] = r.target;
          else delete targets[appId];
          return { ...b, webhookTargets: targets };
        }),
      }));
    } catch (e) {
      fail(e);
    }
  },
  async addWebhookHost(host: string) {
    const h = host.trim();
    if (!h || state.webhookHosts.includes(h)) return;
    try {
      set({ webhookHosts: await post<string[]>("/webhook-hosts", { host: h }) });
    } catch (e) {
      fail(e);
    }
  },
  async removeWebhookHost(host: string) {
    try {
      set({ webhookHosts: await del<string[]>(`/webhook-hosts/${seg(host)}`) });
    } catch (e) {
      fail(e);
    }
  },

  /* ----- API keys ----- */
  loadApiKeys() {
    return loaders.apiKeys();
  },
  /** Makes a key. The answer is the only time the key itself is seen: the caller shows it once. */
  async createApiKey(name: string, sandbox: string | null): Promise<ApiKey | null> {
    try {
      const made = await post<ApiKey>("/api-keys", { name: name.trim(), sandbox });
      const { key: _shownOnce, ...kept } = made;
      set((s) => ({ apiKeys: [kept, ...(s.apiKeys ?? []).filter((k) => k.id !== made.id)] }));
      return made;
    } catch (e) {
      fail(e);
      return null;
    }
  },
  async revokeApiKey(id: string) {
    const k = state.apiKeys?.find((x) => x.id === id);
    try {
      await del(`/api-keys/${seg(id)}`);
      set((s) => ({ apiKeys: (s.apiKeys ?? []).filter((x) => x.id !== id) }));
      if (k) actions.toast(`Revoked \u201c${k.name}\u201d`);
    } catch (e) {
      fail(e);
    }
  },

  /* ----- People and invites ----- */
  async createInvite(): Promise<Invite | null> {
    try {
      const inv = await post<Invite>("/invites", {});
      set((s) => ({ invites: [inv, ...s.invites.filter((i) => i.id !== inv.id)] }));
      return inv;
    } catch (e) {
      fail(e);
      return null;
    }
  },
  inviteUrl(inv: Invite) {
    return `${location.origin}/welcome?invite=${inv.token}`;
  },
  async revokeInvite(id: string) {
    try {
      await del(`/invites/${seg(id)}`);
      set((s) => ({ invites: s.invites.filter((i) => i.id !== id) }));
    } catch (e) {
      fail(e);
    }
  },
  async removePerson(id: string) {
    const p = state.people.find((x) => x.id === id);
    if (!p || p.owner || p.id === state.session.person?.id) return;
    try {
      await del(`/people/${seg(id)}`);
      set((s) => ({ people: s.people.filter((x) => x.id !== id) }));
      actions.toast(`${p.name} no longer has access`);
    } catch (e) {
      fail(e);
    }
  },

  /* ----- Your account ----- */
  async updateProfile(change: { name?: string; email?: string }): Promise<boolean> {
    const me = state.session.person;
    if (!me) return false;
    try {
      const next = await patch<Person>("/account", change);
      set((s) => ({ session: { ...s.session, person: next }, people: s.people.map((p) => (p.id === me.id ? next : p)) }));
      return true;
    } catch (e) {
      fail(e);
      return false;
    }
  },
  async changePassword(current: string, next: string): Promise<Result> {
    try {
      await post("/account/password", { current, next }, { expect401: true });
      set((s) => ({ session: { ...s.session, hasPassword: true } }));
      actions.toast("Password changed");
      return ok;
    } catch (e) {
      return failed(e);
    }
  },
  async addPasskey(label: string): Promise<boolean> {
    try {
      const options = await post<CreationOptionsJSON>("/account/passkeys/options", {});
      const response = await createPasskey(options);
      const key = await post<Session["passkeys"][number]>("/account/passkeys/verify", { response, label });
      set((s) => ({ session: { ...s.session, passkeys: [...s.session.passkeys.filter((k) => k.id !== key.id), key] } }));
      return true;
    } catch (e) {
      actions.toast(e instanceof ApiError ? e.message : passkeyErrorMessage(e));
      return false;
    }
  },
  async removePasskey(id: string) {
    try {
      await del(`/account/passkeys/${seg(id)}`);
      set((s) => ({ session: { ...s.session, passkeys: s.session.passkeys.filter((k) => k.id !== id) } }));
    } catch (e) {
      fail(e);
    }
  },
  async setSidebarCollapsed(collapsed: boolean) {
    set((s) => ({ prefs: { ...s.prefs, sidebarCollapsed: collapsed } }));
    if (state.phase !== "ready") return;
    try {
      await patch("/account/prefs", { sidebarCollapsed: collapsed });
    } catch {
      /* the browser remembers it either way */
    }
  },
};

/* ---------- derived helpers ---------- */
export const selectors = {
  enabledApps: (s: State) => s.enabled.map((id) => APP_BY_ID[id]).filter(Boolean),
  countFor: (s: State, appId: AppId) => s.counts[appId] ?? 0,
  /** The parts of an app that are on (all of them unless some are turned off). */
  partsOn: (s: State, appId: AppId) => (APP_BY_ID[appId]?.parts ?? []).filter((p) => !s.partsOff.includes(`${appId}:${p.id}`)),
  /** Only a signed-in account has a person, People and a Sign out; local and admin callers act as the owner. */
  isAccount: (s: State) => s.session.mode === "account",
  /** "This computer", "Admin token", "API key", or the person's name. */
  accountName: (s: State) => (s.session.mode === "local" ? "This computer" : s.session.mode === "admin" ? "Admin token" : s.session.mode === "apikey" ? "API key" : (s.session.person?.name ?? "")),
  baseUrl: (s: State) => s.publicUrl || `http://${s.address}`,
};
