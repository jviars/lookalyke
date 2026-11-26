/**
 * Shared pieces for the four apps that mount emulate plugins and need more than the adapter alone gives them:
 * GitHub, Linear, Clerk and Vercel. The apps in src/apps/linear, clerk and vercel import this file from here (the
 * brief keeps each app's work inside its own folder; if more apps need it, move it up to src/apps).
 *
 *   mountPlugin   wraps `mountEmulator` (emulate-adapter.ts) with what a real service needs on top:
 *                   - routes and middleware that live INSIDE the emulator, so they can read its store (consent pages,
 *                     client checks, a few endpoints the plugin does not have);
 *                   - the plugin's in-memory OAuth tokens kept in the saved snapshot, so a restart does not sign
 *                     everybody out;
 *                   - one place to change a request on the way in and the answer on the way out.
 *   consentPage   the sign-in page for browser flows. Plainly labelled as Lookalyke's fake, not a copy of anyone's.
 *   describer     plain-English Activity sentences from a small table of routes.
 *   dataPanel     the "Saved data" tab, read from the emulator's snapshot.
 *
 * Nothing here calls a network address, and nothing here writes the sandbox's keys anywhere.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import crypto from "node:crypto";
import { Hono } from "hono";
import { serializeTokenMap, type ServicePlugin, type Store, type TokenMap, type WebhookDispatcher } from "@emulators/core";
import type { AppDefinition, DataPanel, FakeApp, FakeEnv, Lk, Note, SavedRecordDto } from "../define-app.js";
import { lkOf } from "../define-app.js";
import { mountEmulator, type EmulateAppOptions } from "../emulate-adapter.js";
import { deriveHex } from "../ids.js";

/* ------------------------------------------------------------------ */
/* Small helpers                                                       */
/* ------------------------------------------------------------------ */

export const hmac = (alg: "sha256" | "sha1", key: string | Buffer, data: string, enc: "hex" | "base64" = "hex") => crypto.createHmac(alg, key).update(data).digest(enc);

/** Constant-time string comparison. */
export function same(a: string, b: string): boolean {
  const x = Buffer.from(a, "utf8");
  const y = Buffer.from(b, "utf8");
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

/** A UUID-shaped id made from any string: the same input always gives the same id (a retry keeps its delivery id). */
export function uuidFrom(seed: string): string {
  const h = crypto.createHash("sha256").update(seed).digest("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-${"89ab"[parseInt(h[16]!, 16) % 4]}${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

export function parseJson(s: string | null | undefined): any {
  if (!s) return null;
  try {
    return JSON.parse(s);
  } catch {
    return null;
  }
}

/** A request body as an object, whether it was JSON or a form. */
export function parseBodyText(s: string | null | undefined): Record<string, any> {
  if (!s) return {};
  const j = parseJson(s);
  if (j && typeof j === "object") return j;
  try {
    return Object.fromEntries(new URLSearchParams(s));
  } catch {
    return {};
  }
}

export const esc = (s: unknown) =>
  String(s ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");

/** The client id this sandbox shows in Connect for browser sign-in: lookalyke-<12 hex>, made from the PUBLIC key. */
export const lkClientId = (publicKey: string) => `lookalyke-${deriveHex(publicKey, 12)}`;

/** Where a person may be sent back to after signing in: web addresses, or an app's own scheme, never script. */
export function safeRedirect(uri: string): boolean {
  try {
    const u = new URL(uri);
    return !/^(javascript|data|vbscript|file|blob|about):$/i.test(u.protocol);
  } catch {
    return false;
  }
}

/* ------------------------------------------------------------------ */
/* The request context: which sandbox's request is running            */
/* ------------------------------------------------------------------ */

interface Ctx {
  lk: Lk<any>;
  /** Set by a plugin that sends over the network itself (Linear's webhooks): see `interceptFetch`. */
  intercept?: (url: string, init: RequestInit) => Response | undefined;
}
const als = new AsyncLocalStorage<Ctx>();
const actors = new WeakMap<object, string>();

/** The Lookalyke context of the request being answered, from anywhere inside the emulator. */
export const currentLk = (): Lk<any> | undefined => als.getStore()?.lk;
/** Who the plugin authenticated this request as (its login, email or username), once it has. */
export const actorOf = (lk: Lk<any>): string | undefined => actors.get(lk);
const acting = new WeakMap<object, string>();
const internal = new WeakSet<object>();
/** True while a trigger is calling the app's router (see `internalCall`): lets a route be reachable only from inside. */
export const isInternal = (lk: Lk<any> | undefined): boolean => !!lk && internal.has(lk);

let guarded = false;
/**
 * Some plugins send webhooks with their own `fetch` (Linear), which would bypass Lookalyke's engine: no signing from the
 * app, no retries, no Activity row, and no allowed-address check. While the plugin is answering THIS request, `fn` sees
 * every outgoing `fetch(url)` and may answer it instead (by queueing the webhook with `lk.emit`). Everything else, and
 * every `fetch` made outside such a request (the engine's own deliveries included), goes to the real `fetch` untouched.
 */
export function interceptFetch(fn: (url: string, init: RequestInit) => Response | undefined) {
  const ctx = als.getStore();
  if (!ctx) return;
  ctx.intercept = fn;
  if (guarded) return;
  guarded = true;
  const real = globalThis.fetch;
  globalThis.fetch = ((input: any, init?: any) => {
    const mine = als.getStore()?.intercept;
    // The engine's own deliveries are never intercepted, even though they are sent from inside a request's context.
    const out = mine && typeof input === "string" && !new Headers(init?.headers).has("x-lookalyke-delivery") ? mine(input, init ?? {}) : undefined;
    return out ? Promise.resolve(out) : real(input, init);
  }) as typeof fetch;
}

/**
 * Call the app's own router from inside Lookalyke, as another person (a trigger: "Dana opens an issue"). The request
 * goes through the same plugin as a real one, so state, webhooks and snapshots behave the same; it just skips the
 * pipeline (no key check, no Activity row for the call itself, only for what it sends). Returns how many webhooks it
 * queued, so the trigger can say so.
 */
export async function internalCall(app: FakeApp, lk: Lk<any>, method: string, path: string, opts: { as?: string; json?: unknown } = {}): Promise<{ status: number; json: any; sent: number }> {
  let sent = 0;
  const emit = lk.emit;
  lk.emit = (e) => {
    const refs = emit.call(lk, e);
    sent += refs.length;
    return refs;
  };
  if (opts.as) acting.set(lk, opts.as);
  internal.add(lk);
  try {
    const headers: Record<string, string> = { authorization: `Bearer ${lk.sandbox.secretKey}` };
    if (opts.json !== undefined) headers["content-type"] = "application/json";
    const res = await app.fetch(new Request(`http://internal${path}`, { method, headers, body: opts.json !== undefined ? JSON.stringify(opts.json) : undefined }), { lk });
    return { status: res.status, json: parseJson(await res.text()), sent };
  } finally {
    acting.delete(lk);
    internal.delete(lk);
    lk.emit = emit;
  }
}

/* ------------------------------------------------------------------ */
/* mountPlugin                                                         */
/* ------------------------------------------------------------------ */

export interface EmulatorParts {
  /** The emulator's own router. Routes added before the plugin's own win over them; `use` runs before every route. */
  app: any;
  store: Store;
  /** What the plugin's routes see. */
  webhooks: WebhookDispatcher;
  /** The emulator's real dispatcher (the same object, unless `webhooks` was swapped). */
  real: WebhookDispatcher;
  tokenMap: TokenMap;
  baseUrl: string;
}

export interface MountOptions extends Omit<EmulateAppOptions, "plugin"> {
  plugin: ServicePlugin;
  /** Runs inside the emulator, before the plugin's own routes are registered. */
  extend?: (parts: EmulatorParts) => void;
  /** Swap the webhook dispatcher the plugin's routes get (GitHub does its own matching). */
  webhooks?: (real: WebhookDispatcher, store: Store) => WebhookDispatcher;
  /** Runs each time the store is restored from a snapshot (the plugin keeps things beside the store that must be rebuilt). */
  afterRestore?: (parts: EmulatorParts) => void;
  /** Runs right after the plugin's own default seed, on a brand-new emulator. */
  tidySeed?: (store: Store, baseUrl: string) => void;
  /** Keep the plugin's in-memory OAuth tokens in the saved snapshot (the sandbox's own keys are never saved). */
  persistTokens?: boolean;
  /** Who a trigger's internal call acts as: the plugin's idea of that person (login, id, scopes), or nothing if unknown. */
  actAs?: (store: Store, who: string) => { login: string; id: number; scopes: string[] } | undefined;
  /** Turn off the plugin's GitHub-style hourly rate limit and its X-RateLimit headers (Lookalyke has its own limiter, and Break things for 429). */
  rateLimit?: false;
  /** Change a request on the way in and the answer on the way out. `run` goes through the adapter. */
  around?: (req: Request, lk: Lk<any>, run: (req: Request) => Promise<Response>) => Promise<Response> | Response;
}

const TOKENS_KEY = "lk.tokens";

function wrapPlugin(o: MountOptions): ServicePlugin {
  const plugin = o.plugin;
  return {
    ...plugin,
    ...(o.rateLimit === false ? { rateLimit: false as const } : {}),
    register(app, store, webhooks, baseUrl, tokenMap, options) {
      const given = o.webhooks ? o.webhooks(webhooks, store) : webhooks;
      const parts: EmulatorParts = { app, store, webhooks: given, real: webhooks, tokenMap: tokenMap!, baseUrl };
      // The sandbox's own keys are in the map already (the adapter put them there); they are never written to the snapshot.
      const staticKeys = new Set(tokenMap?.keys() ?? []);

      // Note who the plugin says this request is, for the Activity sentence ("Listed 3 repositories for octocat").
      app.use("*", async (c: any, next: () => Promise<void>) => {
        const lk = currentLk();
        const as = lk ? acting.get(lk) : undefined;
        const other = as && o.actAs ? o.actAs(store, as) : undefined;
        if (other) {
          c.set("authUser", other);
          c.set("authToken", "lookalyke-internal");
          c.set("authScopes", other.scopes);
        }
        const user = c.get("authUser");
        if (lk && user?.login) actors.set(lk, String(user.login));
        await next();
      });
      if (o.persistTokens && tokenMap) {
        app.use("*", async (_c: any, next: () => Promise<void>) => {
          try {
            await next();
          } finally {
            store.setData(
              TOKENS_KEY,
              serializeTokenMap(tokenMap).filter((t) => !staticKeys.has(t.token)),
            );
          }
        });
      }
      o.extend?.(parts);
      plugin.register(app, store, given, baseUrl, tokenMap, options);

      // A restored snapshot brings the store back; what lives beside it has to be put back too.
      const restore = store.restore.bind(store);
      store.restore = (snap) => {
        restore(snap);
        if (o.persistTokens && tokenMap) {
          for (const t of (store.getData<Array<{ token: string; login: string; id: number; scopes: string[]; installation?: any }>>(TOKENS_KEY) ?? [])) {
            if (!tokenMap.has(t.token)) tokenMap.set(t.token, { login: t.login, id: t.id, scopes: t.scopes, ...(t.installation ? { installation: t.installation } : {}) });
          }
        }
        o.afterRestore?.(parts);
      };
    },
    seed(store, baseUrl) {
      plugin.seed?.(store, baseUrl);
      o.tidySeed?.(store, baseUrl);
    },
  };
}

export function mountPlugin(app: FakeApp, o: MountOptions) {
  const { extend: _e, webhooks: _w, afterRestore: _a, tidySeed: _t, persistTokens: _p, actAs: _x, rateLimit: _r, around, plugin: _plugin, ...adapter } = o;
  const inner = new Hono<FakeEnv>();
  mountEmulator(inner, { ...adapter, plugin: wrapPlugin(o) });
  app.all("*", async (c) => {
    const lk = lkOf(c);
    const run = (req: Request) => als.run({ lk }, async () => inner.fetch(req, c.env));
    return around ? around(c.req.raw, lk, run) : run(c.req.raw);
  });
}

/** A copy of a request with a different body, keeping the method and headers. */
export function withBody(req: Request, body: string | null, headers?: Record<string, string>, drop: string[] = []): Request {
  const h = new Headers(req.headers);
  for (const [k, v] of Object.entries(headers ?? {})) h.set(k, v);
  for (const k of drop) h.delete(k);
  h.delete("content-length");
  return new Request(req.url, { method: req.method, headers: h, body: body ?? undefined });
}

/**
 * OAuth token requests may carry the client id and secret as a Basic header (client_secret_basic). The adapter turns a
 * Basic header holding the sandbox key into a Bearer one, so the plugin would never see the pair. Fold it into the body
 * (where every plugin looks too) and drop the header; the sandbox was already found from it.
 */
export async function foldBasicClient(req: Request): Promise<Request> {
  const basic = /^Basic\s+(.+)$/i.exec(req.headers.get("authorization") ?? "");
  const text = await req.text();
  if (!basic) return withBody(req, text);
  const dec = Buffer.from(basic[1]!, "base64").toString("utf8");
  const i = dec.indexOf(":");
  if (i < 0) return withBody(req, text);
  const id = safeDecode(dec.slice(0, i));
  const secret = safeDecode(dec.slice(i + 1));
  const json = (req.headers.get("content-type") ?? "").includes("json");
  let body: string;
  if (json) {
    const o = parseBodyText(text);
    body = JSON.stringify({ client_id: id, client_secret: secret, ...o });
  } else {
    const p = new URLSearchParams(text);
    if (!p.has("client_id")) p.set("client_id", id);
    if (!p.has("client_secret")) p.set("client_secret", secret);
    body = p.toString();
  }
  return withBody(req, body, json ? undefined : { "content-type": "application/x-www-form-urlencoded" }, ["authorization"]);
}

/** A copy of a response with a different body (content-length is dropped so it is recomputed). */
export function withResponseBody(res: Response, body: string, headers?: Record<string, string>): Response {
  const h = new Headers(res.headers);
  h.delete("content-length");
  for (const [k, v] of Object.entries(headers ?? {})) h.set(k, v);
  return new Response(body, { status: res.status, statusText: res.statusText, headers: h });
}

/* ------------------------------------------------------------------ */
/* Browser sign-in                                                     */
/* ------------------------------------------------------------------ */

/** `open` for an app whose browser pages carry a client id and no key: the sandbox is found from the client id. */
export function oauthOpen(paths: Array<[method: string, path: string | RegExp]>): NonNullable<AppDefinition<any>["open"]> {
  return {
    match: (method, path) => paths.some(([m, p]) => m === method && (typeof p === "string" ? p === path : p.test(path))),
    sandboxId: ({ query, form, sandboxes }) => {
      const raw = query.get("client_id") ?? form.client_id;
      if (typeof raw !== "string" || !raw) return null;
      return sandboxes.find((s) => lkClientId(s.publicKey) === raw)?.id ?? null;
    },
  };
}

export interface ConsentUser {
  /** What the form sends back as the chosen user. */
  value: string;
  name: string;
  detail?: string;
  tag?: string;
}

export interface ConsentOptions {
  service: string;
  /** "Your app" asks to sign in: the client's name if the request carries one. */
  clientName?: string;
  action: string;
  userField: string;
  fields: Record<string, string>;
  users: ConsentUser[];
  scopes?: string[];
  /** One plain sentence about what picking someone does. */
  note?: string;
}

const PAGE_CSS = `
:root{color-scheme:light dark;--bg:#f4f1ea;--card:#fffdf8;--ink:#1f1d19;--mute:#6b665c;--line:#d9d3c5;--accent:#b4531a;--soft:#efe9db}
@media(prefers-color-scheme:dark){:root{--bg:#16150f;--card:#1f1d16;--ink:#f1ede2;--mute:#a49d8c;--line:#37342a;--accent:#e08a4b;--soft:#2a271e}}
*{box-sizing:border-box}
body{margin:0;min-height:100vh;display:grid;place-items:center;padding:24px;background:var(--bg);color:var(--ink);font:15px/1.5 ui-sans-serif,system-ui,-apple-system,"Segoe UI",sans-serif}
main{width:100%;max-width:460px;background:var(--card);border:1px solid var(--line);border-radius:14px;overflow:hidden}
.bar{display:flex;align-items:center;gap:10px;padding:12px 18px;background:var(--soft);border-bottom:1px solid var(--line);font-size:13px;font-weight:600;letter-spacing:.01em}
.bar b{color:var(--accent);font-weight:700}
.pill{margin-left:auto;font-size:11px;font-weight:700;text-transform:uppercase;letter-spacing:.06em;border:1px solid var(--accent);color:var(--accent);border-radius:999px;padding:1px 8px}
.body{padding:20px 18px 18px}
h1{font-size:19px;line-height:1.3;margin:0 0 6px}
p{margin:0 0 14px;color:var(--mute)}
.scopes{margin:0 0 16px;padding:10px 12px;background:var(--soft);border-radius:8px;font-size:13px;color:var(--mute)}
.scopes code{font:12px ui-monospace,SFMono-Regular,Menlo,monospace;color:var(--ink)}
form{margin:0 0 8px}
button.user{all:unset;box-sizing:border-box;width:100%;display:flex;align-items:center;gap:12px;padding:10px 12px;border:1px solid var(--line);border-radius:10px;cursor:pointer}
button.user:hover,button.user:focus-visible{border-color:var(--accent);outline:2px solid transparent;box-shadow:0 0 0 2px color-mix(in srgb,var(--accent) 40%,transparent)}
.av{flex:none;width:34px;height:34px;border-radius:50%;display:grid;place-items:center;background:var(--soft);font-weight:700;color:var(--accent)}
.who{min-width:0;display:block}
.who b{display:block;font-weight:600;overflow-wrap:anywhere}
.who span{display:block;font-size:13px;color:var(--mute);overflow-wrap:anywhere}
.tag{margin-left:auto;font-size:11px;color:var(--mute);border:1px solid var(--line);border-radius:999px;padding:1px 8px;white-space:nowrap}
.foot{padding:12px 18px;border-top:1px solid var(--line);font-size:12px;color:var(--mute)}
.empty{padding:14px;border:1px dashed var(--line);border-radius:10px;color:var(--mute)}
`;

function shell(service: string, title: string, inner: string): string {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex, nofollow">
<title>Lookalyke \u00b7 fake ${esc(service)} sign-in</title><style>${PAGE_CSS}</style></head>
<body><main aria-label="${esc(title)}">
<div class="bar"><span>Lookalyke \u00b7 <b>fake ${esc(service)} sign-in</b></span><span class="pill">Not the real thing</span></div>
${inner}
</main></body></html>`;
}

/** The sign-in page: pick which of the sandbox's people to sign in as. Our own card, on purpose unlike the real one. */
export function consentPage(o: ConsentOptions): string {
  const hidden = Object.entries(o.fields)
    .map(([k, v]) => `<input type="hidden" name="${esc(k)}" value="${esc(v)}">`)
    .join("");
  const users = o.users
    .map(
      (u) => `<form method="post" action="${esc(o.action)}">${hidden}<input type="hidden" name="${esc(o.userField)}" value="${esc(u.value)}">
<button class="user" type="submit"><span class="av" aria-hidden="true">${esc((u.name[0] ?? "?").toUpperCase())}</span><span class="who"><b>${esc(u.name)}</b>${u.detail ? `<span>${esc(u.detail)}</span>` : ""}</span>${u.tag ? `<span class="tag">${esc(u.tag)}</span>` : ""}</button></form>`,
    )
    .join("\n");
  const scopes = o.scopes?.length ? `<div class="scopes">Asking for: ${o.scopes.map((s) => `<code>${esc(s)}</code>`).join(" ")}</div>` : "";
  return shell(
    o.service,
    "Sign in",
    `<div class="body"><h1>${o.clientName ? `${esc(o.clientName)} wants to sign in` : "Your app wants to sign in"}</h1>
<p>This page stands in for ${esc(o.service)}'s sign-in while you build. Pick which fake account to sign in as.</p>${scopes}
${users || `<div class="empty">This sandbox has no accounts to sign in as yet.</div>`}</div>
<div class="foot">${esc(o.note ?? `The accounts come from this sandbox's fake ${o.service}.`)} No password is asked for and nothing leaves your computer.</div>`,
  );
}

/** A refusal in the same card (a bad client id, a redirect address that is not an address). */
export function consentError(service: string, title: string, message: string): string {
  return shell(service, title, `<div class="body"><h1>${esc(title)}</h1><p>${esc(message)}</p></div><div class="foot">This is Lookalyke's fake ${esc(service)}, running on your computer.</div>`);
}

export const htmlResponse = (html: string, status = 200) =>
  new Response(html, {
    status,
    // a sign-in page must not be framed (clickjacking), cached, indexed, or leak its address in a Referer
    headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "x-robots-tag": "noindex, nofollow", "x-frame-options": "DENY", "content-security-policy": "frame-ancestors 'none'", "referrer-policy": "no-referrer" },
  });

/* ------------------------------------------------------------------ */
/* Activity sentences                                                  */
/* ------------------------------------------------------------------ */

export interface DescribeCtx {
  method: string;
  path: string;
  status: number;
  query: URLSearchParams;
  /** The request body as an object (JSON or form). */
  body: Record<string, any>;
  /** The answer, parsed if it was JSON. */
  res: any;
  params: Record<string, string>;
  lk: Lk<any>;
  /** Who the service says made the request. */
  actor?: string;
}

export interface Described {
  title: string;
  /** What happened, past tense, naming things. */
  ok: string;
  /** For a failure: what was being attempted, as a phrase after "Couldn't": "open an issue in maple-crew/web". */
  cant: string;
  attention?: boolean;
}

type DescribeRow = [pattern: string, make: (c: DescribeCtx) => Described | void];

function compile(pattern: string): { method: string; re: RegExp; names: string[] } {
  const [method, path] = pattern.split(" ") as [string, string];
  const names: string[] = [];
  const src = path
    .replace(/[.+?^${}()|[\]\\]/g, "\\$&")
    .replace(/:([A-Za-z_]+)/g, (_m, n: string) => {
      names.push(n);
      return "([^/]+)";
    })
    .replace(/\*/g, ".*");
  return { method, re: new RegExp(`^${src}/?$`), names };
}

/** The message a service put in an error answer, whichever shape it used. */
export function errorText(res: any): string {
  if (!res || typeof res !== "object") return "";
  const m = res.message ?? res.error?.message ?? res.errors?.[0]?.long_message ?? res.errors?.[0]?.message ?? res.error_description ?? (typeof res.error === "string" ? res.error : "");
  return typeof m === "string" ? m : "";
}

const safeDecode = (s: string) => {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
};

export function describer(service: string, rows: DescribeRow[], fallback?: (c: DescribeCtx) => Described | void) {
  const table = rows.map(([p, make]) => ({ ...compile(p), make }));
  return (req: { method: string; path: string; status: number; query: URLSearchParams; body: string | null; response: string | null; lk: Lk<any> }): Note | void => {
    // A sentence is a nicety: whatever a request looked like, describing it must never break answering it.
    try {
      return describe(req);
    } catch {
      return undefined;
    }
  };
  function describe(req: { method: string; path: string; status: number; query: URLSearchParams; body: string | null; response: string | null; lk: Lk<any> }): Note | void {
    const ctx: DescribeCtx = {
      method: req.method,
      path: req.path,
      status: req.status,
      query: req.query,
      body: parseBodyText(req.body),
      res: parseJson(req.response) ?? (req.response && /^[\w.%-]+=/.test(req.response) ? Object.fromEntries(new URLSearchParams(req.response.replace(/\n/g, "&"))) : null),
      params: {},
      lk: req.lk,
      actor: actorOf(req.lk),
    };
    let found: Described | void = undefined;
    for (const r of table) {
      if (r.method !== req.method) continue;
      const m = r.re.exec(req.path);
      if (!m) continue;
      ctx.params = Object.fromEntries(r.names.map((n, i) => [n, safeDecode(m[i + 1]!)]));
      found = r.make(ctx);
      if (found) break;
    }
    found ??= fallback?.(ctx);
    if (!found) return;
    if (req.status >= 400) {
      const why = errorText(ctx.res);
      return { title: found.title, sentence: `Couldn't ${found.cant}${why ? `: ${why}` : ""} (${service} answered ${req.status})`, attention: req.status >= 500 || undefined };
    }
    return { title: found.title, sentence: found.ok, attention: found.attention };
  }
}

/** "a" or "an", for the sentences. */
export const a = (word: string) => (/^[aeiou]/i.test(word) ? `an ${word}` : `a ${word}`);
export const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
/** Quote a title the way the sentences do: \u201cGate code not working\u201d, shortened. */
export const quote = (s: unknown, max = 70) => {
  const t = String(s ?? "").replace(/\s+/g, " ").trim();
  return `\u201c${t.length > max ? `${t.slice(0, max - 1)}\u2026` : t}\u201d`;
};

/* ------------------------------------------------------------------ */
/* Saved data tab                                                      */
/* ------------------------------------------------------------------ */

export interface DataCollection {
  id: string;
  label: string;
  /** The emulate collection's name in the snapshot ("github.repos"). */
  key: string;
  map: (item: any, all: (key: string) => any[]) => Omit<SavedRecordDto, "id"> & { id?: string };
  /** Leave records out (the plugin's own placeholders). */
  skip?: (item: any) => boolean;
  limit?: number;
}

/** Records for the dashboard's Saved data tab, read straight from the emulator's snapshot (no instance needed). */
export function dataPanel(collections: DataCollection[]): DataPanel<any> {
  return {
    collections(lk) {
      const snap = (lk.state as any)?.emulate?.snapshot as { collections?: Record<string, { items: any[] }> } | null | undefined;
      const all = (key: string) => snap?.collections?.[key]?.items ?? [];
      return collections.map((c) => ({
        id: c.id,
        label: c.label,
        records: all(c.key)
          .filter((i) => !c.skip?.(i))
          .slice(-(c.limit ?? 200))
          .reverse()
          .map((i) => {
            const r = c.map(i, all);
            return { id: r.id ?? String(i.id), primary: r.primary, secondary: r.secondary, meta: r.meta, tone: r.tone };
          }),
      }));
    },
  };
}
