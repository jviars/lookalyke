/**
 * What happens to a request for a fake app, in order:
 *
 *   1. CORS (the browser-side keys, like Stripe's publishable key, are used from web pages)
 *   2. find the sandbox from the key, where this service normally carries it
 *   3. is the app (and its part) turned on in that sandbox?
 *   4. may a public key do this?
 *   5. rate limit
 *   6. Break things: Slow waits, Errors answers in the service's own format, Down drops the connection
 *   7. the fake answers
 *   8. log it (bodies kept, secrets hidden), save the app's records, tell the dashboard
 */
import type { Context, Hono, Next } from "hono";
import type { Core } from "./core.js";
import type { AppDefinition, KeyExtractor, Lk, Note } from "./define-app.js";
import { makeId, SECRET_KEY_SHAPE, newPublicKey } from "./ids.js";
import { clip, redactBody, redactQuery, redactString } from "./redact.js";
import type { RequestRow, SandboxRow } from "./store.js";

const MAX_BODY = 25 * 1024 * 1024;
const LOG_BODY = 64 * 1024;
const CORS = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET, POST, PUT, PATCH, DELETE, OPTIONS",
  "access-control-allow-headers": "*",
  "access-control-expose-headers": "*",
  "access-control-max-age": "600",
};

export function candidatesFor(c: Context, extractors: KeyExtractor[]): string[] {
  const out: string[] = [];
  const auth = c.req.header("authorization") ?? "";
  const basic = () => {
    const m = /^Basic\s+(.+)$/i.exec(auth);
    if (!m) return null;
    try {
      const dec = Buffer.from(m[1]!, "base64").toString("utf8");
      const i = dec.indexOf(":");
      return i < 0 ? { user: dec, pass: "" } : { user: dec.slice(0, i), pass: dec.slice(i + 1) };
    } catch {
      return null;
    }
  };
  /**
   * OAuth clients form-urlencode the client id and secret before putting them in Basic (RFC 6749 section 2.3.1), so
   * openid-client and Auth.js send `lk%5Fsecret%5F...`. Sandbox keys never contain `%` or `+`, so the decoded form is
   * tried as well.
   */
  const pushBoth = (v: string) => {
    out.push(v);
    let d = v;
    try {
      d = decodeURIComponent(v.replace(/\+/g, "%20"));
    } catch {
      /* not encoded */
    }
    if (d !== v) out.push(d);
  };
  for (const e of extractors) {
    switch (e.kind) {
      case "bearer": {
        const m = /^Bearer\s+(.+)$/i.exec(auth);
        if (m) out.push(m[1]!.trim());
        break;
      }
      case "basic-user": {
        const b = basic();
        if (b?.user) pushBoth(b.user);
        break;
      }
      case "basic-pass": {
        const b = basic();
        if (b?.pass) pushBoth(b.pass);
        break;
      }
      case "raw-authorization":
        if (auth && !/^(Bearer|Basic)\s/i.test(auth)) out.push(auth.trim());
        else if (/^Bearer\s/i.test(auth)) out.push(auth.replace(/^Bearer\s+/i, "").trim());
        break;
      case "authorization-prefix":
        if (auth.toLowerCase().startsWith(e.prefix.toLowerCase())) out.push(auth.slice(e.prefix.length).trim());
        break;
      case "header": {
        const v = c.req.header(e.name);
        if (v) out.push(v.trim());
        break;
      }
      case "query": {
        const v = new URL(c.req.url).searchParams.get(e.name);
        if (v) out.push(v);
        break;
      }
      case "aws-sigv4": {
        const m = /^AWS4-HMAC-SHA256\s+(?:.*?[\s,])?Credential=([^/,\s]+)\//i.exec(auth);
        if (m) out.push(m[1]!);
        else {
          const q = new URL(c.req.url).searchParams.get("X-Amz-Credential");
          const id = q?.split("/")[0];
          if (id) out.push(id);
        }
        break;
      }
      case "digest-user": {
        const m = /^Digest\s+(?:.*?[\s,])?username="([^"]+)"/i.exec(auth);
        if (m) out.push(m[1]!);
        break;
      }
    }
  }
  return out;
}

/** A tiny sliding-window limiter, per sandbox and app. Generous: it exists to stop a runaway loop, not to meter anyone. */
class RateLimiter {
  private hits = new Map<string, number[]>();
  constructor(private max: number, private windowMs: number) {}
  take(key: string): boolean {
    const t = Date.now();
    const arr = (this.hits.get(key) ?? []).filter((x) => t - x < this.windowMs);
    if (arr.length >= this.max) {
      this.hits.set(key, arr);
      return false;
    }
    arr.push(t);
    this.hits.set(key, arr);
    return true;
  }
}

/** The body, read no further than `max` bytes; null when it is bigger. Sign-in routes take bodies from anyone, so nothing larger is held. */
async function bodyUpTo(c: Context, max: number): Promise<Buffer | null> {
  if (Number(c.req.header("content-length")) > max) return null;
  const chunks: Uint8Array[] = [];
  let size = 0;
  if (c.req.raw.body) {
    for await (const chunk of c.req.raw.body) {
      size += chunk.byteLength;
      if (size > max) return null;
      chunks.push(chunk);
    }
  }
  const body = Buffer.concat(chunks);
  // Put it back, so an app's error answer can still read it (Slack and Linear look for a token there).
  c.req.raw = new Request(c.req.raw, { body });
  return body;
}

const isText = (ct: string) => /json|text|xml|x-www-form-urlencoded|multipart\/form-data|javascript|html|csv|yaml|event-stream/i.test(ct);
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export function mountFakes(app: Hono, core: Core) {
  const limiter = new RateLimiter(Number(process.env.LOOKALYKE_RATE_PER_MIN ?? 6000), 60_000);
  const delayScale = Number(process.env.LOOKALYKE_DELAY_SCALE ?? 1);

  const handler = async (c: Context, next: Next) => {
    const first = new URL(c.req.url).pathname.split("/")[1] ?? "";
    const def = core.apps.get(first);
    if (!def) return next(); // not an app: the dashboard handles it

    if (c.req.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });

    const started = Date.now();
    const url = new URL(c.req.url);
    const subPath = url.pathname.slice(def.path.length) || "/";
    const part = def.partOf?.(subPath);
    /** Lets a watcher see an answer Lookalyke gave before the fake ran (a refused key, Break things' Errors). */
    const seen = async (res: Response): Promise<Response> => {
      if (core.observers.size) core.observe({ kind: "response", appId: def.id, part: part ?? undefined, method: c.req.method, path: subPath, query: url.search.slice(1), status: res.status, contentType: res.headers.get("content-type") ?? "", reqContentType: c.req.header("content-type") ?? "", reqBody: null, resBody: await res.clone().text() });
      return res;
    };

    const withCors = (res: Response) => {
      for (const [k, v] of Object.entries(CORS)) res.headers.set(k, v);
      res.headers.set("x-robots-tag", "noindex, nofollow");
      return res;
    };

    /* ----- 2. whose key is this? ----- */
    const keys = candidatesFor(c, def.auth);
    let found: { sandbox: SandboxRow; kind: "secret" | "public" } | null = null;
    // Browser-facing pages (an OAuth consent screen) carry no key: the app says how to tell whose they are.
    let openBody: Buffer | null = null;
    if (!keys.length && def.open?.match(c.req.method, subPath)) {
      if (c.req.method !== "GET" && c.req.method !== "HEAD") {
        openBody = await bodyUpTo(c, MAX_BODY);
        if (!openBody) return withCors(await def.error(413, "That request is too large.", c));
      }
      let form: Record<string, string> = {};
      const ctype = c.req.header("content-type") ?? "";
      if (openBody && openBody.length) {
        try {
          if (/multipart\/form-data/i.test(ctype)) {
            // A browser form upload (an S3 presigned POST): only its text fields, never the file.
            const fd = await new Response(new Uint8Array(openBody), { headers: { "content-type": ctype } }).formData();
            for (const [k, v] of fd) if (typeof v === "string") form[k] = v;
          } else form = ctype.includes("json") ? JSON.parse(openBody.toString("utf8")) : Object.fromEntries(new URLSearchParams(openBody.toString("utf8")));
        } catch {
          form = {};
        }
      }
      const id = def.open.sandboxId({ path: subPath, query: url.searchParams, form, sandboxes: core.store.listSandboxes().map((s) => ({ id: s.id, secretKey: s.secretKey, publicKey: s.publicKey })) });
      const sb = id ? core.store.getSandbox(id) : null;
      if (sb) found = { sandbox: sb, kind: "secret" };
    }
    for (const k of keys) {
      if (found) break;
      found = core.store.findByKey(k);
      if (!found) {
        // A token this app issued carries its sandbox's id, signed: lkt_<sandbox>_<random><signature>.
        const sb = core.sandboxOfToken(k);
        if (sb) found = { sandbox: sb, kind: "secret" };
      }
      if (found) break;
    }
    if (!found && core.config.autoCreateSandboxes) {
      const k = keys.find((x) => SECRET_KEY_SHAPE.test(x));
      if (k) {
        const sb = core.createSandbox({ name: `auto-${k.slice(10, 16)}`, usedBy: "created from its key", secretKey: k, publicKey: newPublicKey() });
        found = { sandbox: sb, kind: "secret" };
      }
    }
    if (!found) {
      const tried = keys[0];
      const msg = tried ? `Invalid API key provided: ${tried.slice(0, Math.min(tried.length, 12))}\u2022\u2022\u2022\u2022. Use the sandbox's key from Connect.` : "No API key provided. Send the sandbox's key where this service expects it; Connect shows how.";
      return withCors(await seen(await def.error(401, msg, c)));
    }
    const { sandbox, kind } = found;

    /* ----- 3. is it on? ----- */
    const enabled = core.store.isAppEnabled(sandbox.id, def.id);
    const partOff = part ? core.store.partsOff(sandbox.id, def.id).includes(part) : false;
    if (!enabled || partOff) {
      const what = partOff ? `${def.name} ${partName(core, def.id, part!)}` : def.name;
      const msg = `${what} is turned off in the sandbox "${sandbox.name}". Turn it on in Apps and this answers right away.`;
      const res = await seen(await def.error(404, msg, c));
      logRefusal(core, { sandbox, def, part, c, url, started, status: 404, sentence: `${what} is turned off, so a request was turned away`, statusText: "404", why: { text: `${what} is turned off in this sandbox.`, linkLabel: "Turn on in Apps", to: "/apps" }, action: "turnOn", refused: false });
      return withCors(res);
    }

    /* ----- 4. what a public key may do ----- */
    if (kind === "public" && !def.publicKeyAllows?.(c.req.method, subPath)) {
      const res = await seen(await def.error(403, "This is a public key. It can only be used for what a real public key can do (in the browser). Use the secret key here.", c));
      logRefusal(core, { sandbox, def, part, c, url, started, status: 403, sentence: `A public key was used where a secret key is needed on ${def.name}`, statusText: "403", refused: false });
      return withCors(res);
    }

    /* ----- 5. runaway protection ----- */
    if (!limiter.take(`${sandbox.id}:${def.id}`)) {
      const res = await seen(await def.error(429, "Too many requests. Lookalyke slows a runaway loop down; wait a moment and try again.", c));
      return withCors(res);
    }

    /* ----- 6. Break things ----- */
    const beh = core.behaviorFor(sandbox.id, def.id, part);
    const appName = part ? `${def.name} ${partName(core, def.id, part)}` : def.name;
    if (beh.mode === "down") {
      logRefusal(core, { sandbox, def, part, c, url, started, status: null, sentence: `${appName} is set to Down, so a request was turned away`, statusText: "Refused", why: { text: `${appName} is set to Down.`, linkLabel: "Change in Break things", to: "/break" }, action: "bringUp", refused: true });
      // Down drops the connection. In process (tests, the demo) there is no socket to drop, so answer with a bare 503.
      const incoming = (c.env as any)?.incoming;
      if (incoming?.socket) {
        incoming.socket.destroy();
        return new Response(null, { status: 502 });
      }
      return withCors(new Response(null, { status: 503, headers: { "x-lookalyke-dropped": "1" } }));
    }
    if (beh.mode === "errors") {
      const res = await seen(await def.error(beh.errorStatus, errorMessage(beh.errorStatus, appName), c));
      logRefusal(core, {
        sandbox,
        def,
        part,
        c,
        url,
        started,
        status: beh.errorStatus,
        sentence: `${appName} is set to answer ${beh.errorStatus}, so your app got an error`,
        statusText: String(beh.errorStatus),
        why: { text: `${appName} was set to answer ${beh.errorStatus}${beh.errorStatus === 401 ? ", which rejects the key" : ""}.`, linkLabel: "Change in Break things", to: "/break" },
        refused: false,
        resBody: await res.clone().text(),
      });
      return withCors(res);
    }
    let slowSec = 0;
    if (beh.mode === "slow") {
      slowSec = beh.delaySec;
      await sleep(beh.delaySec * 1000 * delayScale);
    }

    /* ----- 7. the fake answers ----- */
    let bodyBuf: Buffer | null = null;
    if (c.req.method !== "GET" && c.req.method !== "HEAD") {
      bodyBuf = openBody ?? (await bodyUpTo(c, MAX_BODY));
      if (!bodyBuf) return withCors(await def.error(413, "That request is too large.", c));
    }
    const requestId = makeId("req", 12);
    const lk = core.makeLk(sandbox, def, { keyKind: kind, requestId, part });
    const fwdHeaders = new Headers(c.req.raw.headers);
    const inner = new Request(`${url.origin}${subPath}${url.search}`, { method: c.req.method, headers: fwdHeaders, body: bodyBuf ?? undefined });
    let res: Response;
    try {
      res = await core.routers.get(def.id)!.fetch(inner, { lk });
    } catch (e: any) {
      res = await def.error(500, `${def.name} hit an unexpected error: ${e?.message ?? e}`, c);
      lk.note({ sentence: `${def.name} hit an unexpected error`, why: { text: String(e?.message ?? e), linkLabel: "See Lookalyke's log", to: "/" }, attention: true });
    }
    res.headers.set("x-lookalyke-request", requestId);

    /* ----- 8. log it ----- */
    const reqCt = c.req.header("content-type") ?? undefined;
    const secrets = [sandbox.secretKey, sandbox.publicKey, core.store.webhookConfig(sandbox.id, def.id).secret];
    const reqText = bodyBuf && isText(reqCt ?? "application/octet-stream") ? clip(redactBody(bodyBuf.toString("utf8"), reqCt, secrets), LOG_BODY) : bodyBuf ? `(binary, ${bodyBuf.length} bytes)` : null;

    const finalize = (resText: string | null) => {
      const took = Date.now() - started;
      const note = (lk as any)._note as Note;
      const status = res.status;
      const query = redactQuery(url.searchParams, secrets);
      const described = def.describe?.({ method: c.req.method, path: subPath, status, query: url.searchParams, body: bodyBuf?.toString("utf8") ?? null, response: resText, tookMs: took, lk }) ?? {};
      const failed = status >= 400;
      let statusText = String(status);
      let tone: RequestRow["tone"] = failed ? "error" : "ok";
      if (failed && resText) statusText = `${status}${errorCodeOf(resText)}`;
      else if (slowSec) {
        statusText = `${status} \u00b7 ${(took / 1000).toFixed(1)} s`;
        tone = "warn";
      }
      const sentence = redactString(note.sentence ?? described.sentence ?? `${c.req.method} ${subPath}`, secrets);
      const why = note.why ?? described.why ?? null;
      const row: RequestRow = {
        id: requestId,
        sandboxId: sandbox.id,
        appId: def.id,
        part: note.part ?? part ?? null,
        at: core.clock(),
        method: c.req.method,
        path: subPath,
        query: query || null,
        status,
        tookMs: took,
        sentence,
        title: redactString(note.title ?? described.title ?? defaultTitle(c.req.method, subPath), secrets),
        attention: !!(note.attention ?? described.attention) || (failed && status >= 500),
        action: null,
        why: why ? { ...why, text: redactString(why.text, secrets) } : null,
        idem: note.idempotencyKey ?? c.req.header("idempotency-key") ?? null,
        fromAddr: remoteOf(c),
        reqBody: reqText,
        resBody: resText,
        tag: note.tag ?? described.tag ?? core.tagFor(def, note.part ?? part),
        refused: false,
        statusText,
        tone,
      };
      core.recordRequest(row);
      // Save the app's records, and tell the dashboard if they changed.
      const doc = core.doc(sandbox, def);
      if (core.persist(sandbox.id, def.id, doc)) core.hub.changed(sandbox.id, `app:${def.id}`);
      for (const [otherId, d] of (lk as any)._touched as Map<string, any>) if (core.persist(sandbox.id, otherId, d)) core.hub.changed(sandbox.id, `app:${otherId}`);
    };

    const ct = res.headers.get("content-type") ?? "";
    const observe = (resBody: string | null) => {
      if (!core.observers.size) return;
      core.observe({ kind: "response", appId: def.id, part: part ?? undefined, method: c.req.method, path: subPath, query: url.search.slice(1), status: res.status, contentType: ct, reqContentType: reqCt ?? "", reqBody: bodyBuf ? bodyBuf.toString("utf8") : null, resBody });
    };
    if (/event-stream/i.test(ct) && res.body) {
      // Streams are passed through as they come; the log is written when they end.
      let collected = "";
      const ts = new TransformStream<Uint8Array, Uint8Array>({
        transform(chunk, ctl) {
          if (collected.length < LOG_BODY) collected += Buffer.from(chunk).toString("utf8");
          ctl.enqueue(chunk);
        },
        flush() {
          finalize(clip(redactBody(collected, ct, secrets), LOG_BODY));
          observe(collected);
        },
      });
      return withCors(new Response(res.body.pipeThrough(ts), { status: res.status, headers: res.headers }));
    }
    if (res.body && !isText(ct) && ct) {
      finalize(`(${ct}, ${res.headers.get("content-length") ?? "unknown size"} bytes)`);
      observe(null);
      return withCors(res);
    }
    const resText = await res.clone().text();
    finalize(clip(redactBody(resText, ct, secrets), LOG_BODY));
    observe(resText);
    return withCors(res);
  };

  app.all("/:app", handler);
  app.all("/:app/*", handler);
}

function partName(core: Core, appId: string, part: string): string {
  const names: Record<string, string> = { signin: "Sign-in", calendar: "Calendar", drive: "Drive", gmail: "Gmail", gemini: "Gemini", maps: "Maps" };
  return core.apps.has(appId) ? (names[part] ?? part) : part;
}

function errorMessage(status: number, name: string): string {
  if (status === 401) return `${name} rejected the key (Break things is set to answer 401).`;
  if (status === 429) return `${name} says you are sending too many requests (Break things is set to answer 429).`;
  return `${name} had a problem on its side (Break things is set to answer ${status}).`;
}

function defaultTitle(method: string, path: string): string {
  const segs = path.split("/").filter(Boolean);
  const last = segs[segs.length - 1] ?? "";
  return `${method === "GET" ? "Read" : method === "POST" ? "Call" : method === "DELETE" ? "Delete" : "Change"} ${last || "/"}`.slice(0, 60);
}

function remoteOf(c: Context): string {
  const addr = (c.env as any)?.incoming?.socket?.remoteAddress as string | undefined;
  return (addr ?? "127.0.0.1").replace(/^::ffff:/, "").replace(/^::1$/, "127.0.0.1");
}

/** " card_declined" from a JSON error body, to make "402 card_declined". */
function errorCodeOf(text: string): string {
  try {
    const j = JSON.parse(text);
    const code = j?.error?.code ?? j?.code ?? j?.error?.type ?? j?.errors?.[0]?.code ?? j?.details?.[0]?.issue ?? (typeof j?.error === "string" ? j.error : undefined) ?? j?.name;
    return typeof code === "string" ? ` ${code}` : "";
  } catch {
    return "";
  }
}

/** A request that never reached the fake (turned off, wrong key kind, Down, Errors): logged with what happened and why. */
function logRefusal(
  core: Core,
  o: { sandbox: SandboxRow; def: AppDefinition<any>; part?: string; c: Context; url: URL; started: number; status: number | null; sentence: string; statusText: string; why?: RequestRow["why"]; action?: "bringUp" | "turnOn"; refused: boolean; resBody?: string },
) {
  const sub = o.url.pathname.slice(o.def.path.length) || "/";
  const row: RequestRow = {
    id: makeId("req", 12),
    sandboxId: o.sandbox.id,
    appId: o.def.id,
    part: o.part ?? null,
    at: core.clock(),
    method: o.c.req.method,
    path: sub,
    query: redactQuery(o.url.searchParams, [o.sandbox.secretKey, o.sandbox.publicKey]) || null,
    status: o.status,
    tookMs: Date.now() - o.started,
    sentence: o.sentence,
    title: defaultTitle(o.c.req.method, sub),
    attention: true,
    action: o.action ?? null,
    why: o.why ?? null,
    idem: null,
    fromAddr: remoteOf(o.c),
    reqBody: null,
    resBody: o.resBody ? clip(o.resBody) : null,
    tag: core.tagFor(o.def, o.part),
    refused: o.refused,
    statusText: o.statusText,
    tone: "error",
  };
  core.recordRequest(row);
}

export type { Lk };
