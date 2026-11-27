import { createHash, createHmac, randomUUID } from "node:crypto";
import type { Context } from "hono";
import { defineApp, DOT, json, lkOf, type FakeApp, type FakeContext, type Lk, type SavedRecordDto } from "../../define-app.js";
import { randomBase62 } from "../../ids.js";
import { fileNameFor, mimeOf, parseFileName, placeholderFor, renderImage } from "./images.js";
import { checkInput, describeRun, inlineFiles, MODELS, modelFor, runModel, SAM3_MAX_MASKS, scrub, summarize, unitLabel, usd, type FieldError, type ModelInfo, type RunResult } from "./models.js";
import { freshState, MAX_REQUESTS, MAX_UPLOADS, statusOf, type FalRequest, type FalState } from "./state.js";

type S = FalState;

/* ------------------------------------------------------------------ */
/* Errors: fal answers { detail } on the run and queue hosts, and      */
/* { error: { type, message } } on its platform API (api.fal.ai/v1)    */
/* ------------------------------------------------------------------ */

const rid = (): string => randomUUID();
const detail = (status: number, body: unknown, id = rid(), headers: Record<string, string> = {}) => json({ detail: body }, status, { "x-fal-request-id": id, ...headers });
const platform = (status: number, message: string) =>
  json({ error: { type: status === 401 || status === 403 ? "authorization_error" : status === 404 ? "not_found" : status === 429 ? "rate_limited" : status >= 500 ? "server_error" : "validation_error", message } }, status);

type Kind = "run" | "queue" | "rest" | "api";
interface Target {
  kind: Kind;
  /** The path on that host, always starting with "/". */
  path: string;
  query: URLSearchParams;
}

/** fal's hosts, as a request through the client's proxy names them in `x-fal-target-url`. */
function kindOfHost(host: string): Kind | null {
  const h = host.toLowerCase();
  if (h === "queue.fal.run" || h === "queue.falrun.com") return "queue";
  if (h === "fal.run" || h === "falrun.com" || h.endsWith(".fal.run")) return "run";
  if (h === "rest.fal.ai" || h === "rest.alpha.fal.ai") return "rest";
  if (h === "api.fal.ai") return "api";
  return null;
}

/** Where a request is really going: the address in `x-fal-target-url` when it came through a proxy, else its own path. */
function targetOf(c: Context, outer = false): Target | null {
  const url = new URL(c.req.url);
  const via = c.req.header("x-fal-target-url");
  if (via) {
    try {
      const u = new URL(via);
      const kind = kindOfHost(u.hostname);
      return kind ? { kind, path: u.pathname, query: u.searchParams } : null;
    } catch {
      return null;
    }
  }
  // Asked from the pipeline, the address still has the app's own "/fal" in front.
  const p = outer && (url.pathname === "/fal" || url.pathname.startsWith("/fal/")) ? url.pathname.slice("/fal".length) || "/" : url.pathname;
  if (p.startsWith("/v1/") || p === "/v1") return { kind: "api", path: p, query: url.searchParams };
  if (p.startsWith("/storage/")) return { kind: "rest", path: p, query: url.searchParams };
  if (p.startsWith("/queue/")) return { kind: "queue", path: p.slice("/queue".length), query: url.searchParams };
  return { kind: "run", path: p, query: url.searchParams };
}

/** "fal-ai/flux" from /queue/fal-ai/flux/dev/requests/... (the app a key is asked to access). */
const appOf = (path: string) => path.replace(/^\/(queue\/)?/, "").split("/").slice(0, 2).join("/");

function falError(status: number, message: string, c: Context): Response {
  const t = targetOf(c, true) ?? { kind: "run" as Kind, path: new URL(c.req.url).pathname, query: new URLSearchParams() };
  const missing = /^No API key/.test(message);
  const wrong = /^Invalid API key/.test(message);
  if (t.kind === "api") return platform(status, missing ? "API key authentication required" : wrong ? "Invalid API key" : message);
  if (missing) return detail(401, t.kind === "rest" ? "Authorization header is required" : `Cannot access application "${appOf(t.path)}". Authentication is required to access this application.`);
  // rest.fal.ai words a key it doesn't know differently from fal.run and queue.fal.run.
  if (wrong) return detail(401, t.kind === "rest" ? "No user found for Key ID and Secret" : "invalid key credentials");
  return detail(status, message);
}

/* ------------------------------------------------------------------ */
/* Small helpers                                                       */
/* ------------------------------------------------------------------ */

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const delayScale = () => Number(process.env.LOOKALYKE_DELAY_SCALE ?? 1);
/** The "delay per request" setting, in milliseconds (0 to 60 000), with the dev-time scale applied. */
const delayFor = (lk: Lk<S>) => Math.max(0, Math.min(60_000, Number(lk.settings.delayMs) || 0)) * delayScale();
const isoOf = (ms: number) => new Date(ms).toISOString();
const hostOf = (u: string) => {
  try {
    return new URL(u).host;
  } catch {
    return u;
  }
};
const hash32 = (s: string) => createHash("sha256").update(s).digest().readUInt32BE(0);
const shortId = (id: string) => `${id.slice(0, 8)}\u2026`;
/** The namespaces an endpoint id may start with (the official client's ENDPOINT_NAMESPACES): workflows/owner/alias. */
const NAMESPACES = ["workflows", "comfy"];
/** fal's queue URLs name the app (owner and alias, after a namespace if there is one) only, not the rest of the endpoint path. */
const queueBase = (endpoint: string) => {
  const parts = endpoint.split("/");
  return parts.slice(0, NAMESPACES.includes(parts[0]!) ? 3 : 2).join("/");
};

const SAVED = { linkLabel: "See the saved requests", to: "/services/fal" };

/** The JSON body, or the 422 pydantic would give for text that is not JSON. */
async function readInput(c: Context): Promise<{ input: unknown; problems: FieldError[] | null }> {
  const raw = scrub(lkOf(c as FakeContext), await c.req.text());
  if (!raw.trim()) return { input: {}, problems: null };
  try {
    return { input: JSON.parse(raw), problems: null };
  } catch (e: any) {
    return { input: null, problems: [{ loc: ["body", 0], msg: "JSON decode error", type: "json_invalid", ctx: { error: String(e?.message ?? "Expecting value").slice(0, 80) } }] };
  }
}

/** "it needs prompt" for a missing field, or what is wrong with the one that is. */
function problemOf(endpoint: string, errors: FieldError[]): { short: string; why: string } {
  const e = errors[0]!;
  const field = e.loc.slice(1).join(".") || "the body";
  if (e.type === "missing") return { short: `it needs ${field}`, why: `${endpoint} needs \u201c${field}\u201d and the request didn't have it.` };
  return { short: `${field}: ${e.msg.charAt(0).toLowerCase()}${e.msg.slice(1)}`, why: `${field}: ${e.msg}` };
}

/** fal's 404 for a request it doesn't know: { status: "NOT_FOUND" } (and a `detail`, for code that reads fal's usual error field). */
const notFoundStatus = () => json({ status: "NOT_FOUND", detail: "Request not found" }, 404, { "x-fal-request-id": rid() });

const unprocessable = (errors: FieldError[], id: string) => detail(422, errors, id);

function remember(lk: Lk<S>, r: FalRequest) {
  const st = lk.state;
  st.requests.push(r);
  if (st.requests.length > MAX_REQUESTS) st.requests.splice(0, st.requests.length - MAX_REQUESTS);
  if (r.cost) st.spent = Math.round((st.spent + r.cost) * 1e6) / 1e6;
}

/** An upload by id: only ids Lookalyke handed out count (never inherited names like __proto__). */
const uploadOf = (lk: Lk<S>, id: string) => (Object.hasOwn(lk.state.uploads, id) ? lk.state.uploads[id] : undefined);

const findRequest = (lk: Lk<S>, id: string) => lk.state.requests.find((r) => r.id === id);

/* ------------------------------------------------------------------ */
/* Running a model                                                     */
/* ------------------------------------------------------------------ */

interface Planned {
  input: unknown;
  request: FalRequest;
  errors: FieldError[] | null;
  result: RunResult | null;
}

/** Read the input, check it, and work out what the model would answer. Nothing is saved yet. */
async function plan(c: Context, lk: Lk<S>, endpoint: string, mode: FalRequest["mode"], webhook: string | null): Promise<Planned> {
  const { input, problems } = await readInput(c);
  const { info, family } = modelFor(endpoint);
  const errors = problems ?? (() => {
    const e = checkInput(info, family, input);
    return e.length ? e : null;
  })();
  const result = errors ? null : runModel(lk, endpoint, input as Record<string, unknown>);
  const request: FalRequest = {
    id: rid(),
    endpoint,
    mode,
    createdAt: lk.now(),
    delayMs: mode === "queue" ? delayFor(lk) : 0,
    summary: scrub(lk, summarize(input)),
    output: result?.output ?? null,
    error: errors ? { status: 422, body: { detail: errors } } : null,
    cancelled: false,
    cost: result?.cost ?? null,
    seconds: result?.seconds ?? 0,
    pictures: result?.pictures.length ?? 0,
    inline: !!input && typeof input === "object" && (input as Record<string, unknown>).sync_mode === true,
    webhook,
    webhookSent: false,
  };
  return { input, request, errors, result };
}

const noteRun = (lk: Lk<S>, p: Planned, queued: boolean) => {
  const { request: r } = p;
  if (p.errors) {
    const why = problemOf(r.endpoint, p.errors);
    lk.note({ sentence: `fal turned down ${r.endpoint}: ${why.short}`, title: queued ? "Queue (input turned down)" : "Run (input turned down)", why: { text: why.why, ...SAVED }, tag: "ai" });
    return;
  }
  const d = describeRun(r.endpoint, p.input, p.result, queued);
  lk.note({ sentence: d.sentence, title: d.title, tag: "ai" });
};

/** What the model answers: with sync_mode, pictures come as data URIs. */
const answerOf = (lk: Lk<S>, r: FalRequest) => (r.inline ? inlineFiles(lk, r.output) : r.output);

/** POST fal.run/<endpoint>: answer when it is done. */
async function runNow(c: Context, lk: Lk<S>, endpoint: string): Promise<Response> {
  const p = await plan(c, lk, endpoint, "sync", null);
  noteRun(lk, p, false);
  if (p.errors) {
    remember(lk, p.request);
    return unprocessable(p.errors, p.request.id);
  }
  const wait = delayFor(lk);
  if (wait) await sleep(wait);
  remember(lk, p.request);
  return json(answerOf(lk, p.request), 200, { "x-fal-request-id": p.request.id, "x-fal-billable-units": String(p.request.pictures || 1) });
}

/* ------------------------------------------------------------------ */
/* The queue                                                           */
/* ------------------------------------------------------------------ */

function logsOf(r: FalRequest, st: ReturnType<typeof statusOf>) {
  if (st === "IN_QUEUE") return [];
  const out = [{ message: `Running ${r.endpoint} (Lookalyke's fake model)`, level: "INFO", source: "USER", timestamp: isoOf(r.createdAt + r.delayMs * 0.25) }];
  if (st === "COMPLETED" && !r.error && !r.cancelled) out.push({ message: `Done in ${r.seconds}s`, level: "INFO", source: "USER", timestamp: isoOf(r.createdAt + r.delayMs) });
  return out;
}

/** The status object fal's queue answers with. */
function requestView(lk: Lk<S>, r: FalRequest, logs: boolean) {
  const st = statusOf(r, lk.now());
  const base = `${lk.appUrl}/queue/${queueBase(r.endpoint)}/requests/${r.id}`;
  const common = { status: st, request_id: r.id, response_url: base, status_url: `${base}/status`, cancel_url: `${base}/cancel` };
  const log = logs ? logsOf(r, st) : null;
  if (st === "IN_QUEUE") return { ...common, queue_position: 0, logs: log, metrics: {} };
  if (st === "IN_PROGRESS") return { ...common, logs: log, metrics: {} };
  // error_type is one of fal's request error types (docs: model-apis/request-errors); a cancelled request is client_cancelled.
  const failed = r.cancelled ? { error: "Request cancelled", error_type: "client_cancelled" } : r.error ? { error: `Invalid status code: ${r.error.status}`, error_type: "http_error" } : {};
  return { ...common, logs: log, metrics: r.cancelled || r.error ? {} : { inference_time: r.seconds }, ...failed };
}

/** Post the result to the request's fal_webhook address, as fal does when it is done. */
function sendWebhook(lk: Lk<S>, r: FalRequest) {
  if (!r.webhook || r.webhookSent) return;
  r.webhookSent = true;
  const base = { request_id: r.id, gateway_request_id: r.id };
  const payload = r.error ? { ...base, status: "ERROR", error: `Invalid status code: ${r.error.status}`, payload: r.error.body } : { ...base, status: "OK", payload: answerOf(lk, r) };
  lk.emit({
    type: r.error ? "request.failed" : "request.completed",
    payload,
    targets: [{ url: r.webhook }],
    onlyTargets: true,
    sentence: `Sent the ${r.error ? "error" : "result"} of ${r.endpoint} (request ${shortId(r.id)}) to ${hostOf(r.webhook)}`,
  });
}

/** POST queue.fal.run/<endpoint>: accept the job; it finishes after the delay setting. */
async function submit(c: Context, lk: Lk<S>, endpoint: string, query: URLSearchParams): Promise<Response> {
  const webhook = query.get("fal_webhook");
  if (webhook !== null && !/^https?:\/\/\S+$/i.test(webhook)) return json({ request_id: null, error: "fal_webhook must be an http or https URL" }, 400, { "x-fal-request-id": rid() });
  const p = await plan(c, lk, endpoint, "queue", webhook);
  const r = p.request;
  remember(lk, r);
  noteRun(lk, p, true);
  if (webhook) {
    if (r.delayMs <= 0) sendWebhook(lk, r);
    else {
      const timer = setTimeout(() => {
        const live = findRequest(lk, r.id);
        if (live && !live.cancelled) sendWebhook(lk, live);
      }, r.delayMs);
      timer.unref?.();
    }
  }
  const base = `${lk.appUrl}/queue/${queueBase(endpoint)}/requests/${r.id}`;
  return json({ status: "IN_QUEUE", request_id: r.id, gateway_request_id: r.id, response_url: base, status_url: `${base}/status`, cancel_url: `${base}/cancel`, queue_position: 0, logs: null, metrics: {} }, 200, { "x-fal-request-id": r.id });
}

function queueStatus(lk: Lk<S>, id: string, query: URLSearchParams): Response {
  const r = findRequest(lk, id);
  if (!r) {
    lk.note({ sentence: `Asked fal about a request it doesn't know (${shortId(id)})`, title: "Check a fal job", why: { text: "Lookalyke has no queued request with that id in this sandbox.", ...SAVED }, tag: "ai" });
    return notFoundStatus();
  }
  const view = requestView(lk, r, query.get("logs") === "1");
  lk.note({ sentence: `Checked on fal request ${shortId(id)} for ${r.endpoint}: ${view.status === "IN_QUEUE" ? "waiting in the queue" : view.status === "IN_PROGRESS" ? "running" : r.cancelled ? "canceled" : r.error ? "finished with an error" : "done"}`, title: "Check a fal job", tag: "ai" });
  return json(view, view.status === "COMPLETED" ? 200 : 202, { "x-fal-request-id": id });
}

/** The status, then each change of it, as server-sent events, until the request is done. */
function queueStatusStream(lk: Lk<S>, id: string, query: URLSearchParams): Response {
  const r = findRequest(lk, id);
  if (!r) return notFoundStatus();
  lk.note({ sentence: `Followed fal request ${shortId(id)} for ${r.endpoint} until it finished`, title: "Follow a fal job", tag: "ai" });
  const enc = new TextEncoder();
  const logs = query.get("logs") === "1";
  let last = "";
  const stream = new ReadableStream<Uint8Array>({
    async pull(ctl) {
      for (;;) {
        const view = requestView(lk, r, logs);
        if (view.status !== last) {
          last = view.status;
          ctl.enqueue(enc.encode(`data: ${JSON.stringify(view)}\n\n`));
          if (last === "COMPLETED") ctl.close();
          return;
        }
        await sleep(25);
      }
    },
  });
  return new Response(stream, { status: 200, headers: { "content-type": "text/event-stream", "cache-control": "no-cache", "x-fal-request-id": id } });
}

function queueResult(lk: Lk<S>, id: string): Response {
  const r = findRequest(lk, id);
  if (!r) {
    lk.note({ sentence: `Asked fal for the result of a request it doesn't know (${shortId(id)})`, title: "Collect a fal result", why: { text: "Lookalyke has no queued request with that id in this sandbox.", ...SAVED }, tag: "ai" });
    return detail(404, "Request not found", id);
  }
  const st = statusOf(r, lk.now());
  if (st !== "COMPLETED") {
    lk.note({ sentence: `Asked for the result of fal request ${shortId(id)} before it was done`, title: "Collect a fal result", why: { text: `The request is still ${st === "IN_QUEUE" ? "waiting in the queue" : "running"}. Wait for the status to say COMPLETED first (the delay-per-request setting decides how long).`, ...SAVED }, tag: "ai" });
    return detail(400, "Request is still in progress", id);
  }
  if (r.cancelled) {
    lk.note({ sentence: `Asked for the result of fal request ${shortId(id)}, which was canceled`, title: "Collect a fal result", tag: "ai" });
    return detail(499, "Request cancelled", id);
  }
  if (r.error) {
    const why = problemOf(r.endpoint, (r.error.body as { detail: FieldError[] }).detail);
    lk.note({ sentence: `Collected the result of fal request ${shortId(id)}: ${r.endpoint} had turned the input down (${why.short})`, title: "Collect a fal result", why: { text: why.why, ...SAVED }, tag: "ai" });
    return json(r.error.body, r.error.status, { "x-fal-request-id": id });
  }
  lk.note({ sentence: `Collected the result of fal request ${shortId(id)} from ${r.endpoint}${r.cost != null ? ` (about ${usd(r.cost)})` : ""}`, title: "Collect a fal result", tag: "ai" });
  return json(answerOf(lk, r), 200, { "x-fal-request-id": id });
}

function queueCancel(lk: Lk<S>, id: string): Response {
  const r = findRequest(lk, id);
  if (!r) return notFoundStatus();
  const st = statusOf(r, lk.now());
  if (st === "COMPLETED") {
    lk.note({ sentence: `Tried to cancel fal request ${shortId(id)}, which had already finished`, title: "Cancel a fal job", why: { text: "A request that is done can't be canceled. Raise the delay-per-request setting to have time to cancel one.", ...SAVED }, tag: "ai" });
    return json({ status: "ALREADY_COMPLETED" }, 400, { "x-fal-request-id": id });
  }
  r.cancelled = true;
  lk.note({ sentence: `Canceled fal request ${shortId(id)} for ${r.endpoint}`, title: "Cancel a fal job", tag: "ai" });
  return json({ status: st === "IN_QUEUE" ? "OK" : "CANCELLATION_REQUESTED" }, st === "IN_QUEUE" ? 200 : 202, { "x-fal-request-id": id });
}

function queueRoute(c: Context, lk: Lk<S>, t: Target): Response | Promise<Response> {
  const method = c.req.method;
  const parts = t.path.split("/").filter(Boolean);
  const at = parts.indexOf("requests");
  if (at >= 2 && parts[at + 1]) {
    // "These URLs use only the owner and the app (`fal-ai/flux`), not the full model ID. A URL that contains the
    // endpoint path, for example `fal-ai/flux/schnell/requests/...`, returns `405`." (fal's queue docs)
    if (at !== (NAMESPACES.includes(parts[0]!) ? 3 : 2)) {
      const asked = parts.slice(0, at).join("/");
      lk.note({ sentence: `Your app asked fal about a request with the whole model id in the address (${asked})`, title: "Wrong queue address", why: { text: `fal's queue addresses name only the owner and the app: use ${queueBase(asked)}/requests/\u2026, or the status_url, response_url and cancel_url fal gave when the request was submitted.`, ...SAVED }, attention: true, tag: "ai" });
      return detail(405, "Method Not Allowed");
    }
    const id = parts[at + 1]!;
    const tail = parts.slice(at + 2).join("/");
    if (tail === "status" && method === "GET") return queueStatus(lk, id, t.query);
    if (tail === "status/stream" && method === "GET") return queueStatusStream(lk, id, t.query);
    if (tail === "cancel" && method === "PUT") return queueCancel(lk, id);
    if (tail === "" && method === "GET") return queueResult(lk, id);
    return detail(405, "Method Not Allowed");
  }
  if (method !== "POST") return detail(405, "Method Not Allowed");
  if (parts.length < 2) return detail(404, `Application '${parts.join("/") || "/"}' not found`);
  return submit(c, lk, parts.join("/"), t.query);
}

/* ------------------------------------------------------------------ */
/* Files: uploads, and the pictures the models made                    */
/* ------------------------------------------------------------------ */

const EXT_OF: Record<string, string> = { "image/png": "png", "image/jpeg": "jpg", "image/webp": "webp", "image/gif": "gif", "application/pdf": "pdf", "text/plain": "txt", "application/json": "json", "video/mp4": "mp4", "audio/mpeg": "mp3", "audio/wav": "wav" };

/** POST rest.fal.ai/storage/upload/initiate (one PUT follows) or /initiate-multipart (part PUTs and a complete follow). */
async function initiateUpload(c: Context, lk: Lk<S>, multipart = false): Promise<Response> {
  const { input } = await readInput(c);
  const b = (input && typeof input === "object" ? input : {}) as Record<string, unknown>;
  const type = typeof b.content_type === "string" && b.content_type ? b.content_type : "application/octet-stream";
  const name = typeof b.file_name === "string" && b.file_name ? b.file_name.replace(/[^\w.\- ]/g, "_").slice(0, 120) : `${lk.now()}.${EXT_OF[type] ?? "bin"}`;
  const ext = /\.([A-Za-z0-9]{1,5})$/.exec(name)?.[1]?.toLowerCase() ?? EXT_OF[type] ?? "bin";
  const id = `u-${randomBase62(16).toLowerCase()}`;
  const st = lk.state;
  st.uploads[id] = { name, type, size: 0, at: lk.now() };
  const ids = Object.keys(st.uploads);
  for (const old of ids.slice(0, Math.max(0, ids.length - MAX_UPLOADS))) delete st.uploads[old];
  lk.note({ sentence: `Asked fal for an address to upload ${name} to${multipart ? " in parts" : ""}`, title: "Start a fal upload", tag: "ai" });
  return json({ file_url: `${lk.appUrl}/files/${lk.sandbox.id}/${id}.${ext}`, upload_url: `${lk.appUrl}/storage/upload/${lk.sandbox.id}/${id}` }, 200);
}

const kb = (n: number) => (n < 1024 ? `${n} bytes` : n < 1024 * 1024 ? `${(n / 1024).toFixed(n < 10240 ? 1 : 0)} KB` : `${(n / 1024 / 1024).toFixed(1)} MB`);

/**
 * A multipart upload, the way the official client sends a file over 90 MB: PUT <upload_url>/<part number> for each
 * part (the answer carries the part's etag, in the body and as a header), then POST <upload_url>/complete with
 * { parts: [{ partNumber, etag }] }. Like a one-shot upload, only the file's name, type and size are kept.
 */
async function acceptPart(c: Context, lk: Lk<S>, id: string, step: string): Promise<Response> {
  const rec = uploadOf(lk, id);
  const body = Buffer.from(await c.req.arrayBuffer());
  if (!rec) {
    lk.note({ sentence: "Someone uploaded to an address fal never handed out", title: "Upload to fal", why: { text: "Start the upload with fal.storage.upload (or POST /storage/upload/initiate-multipart) first.", ...SAVED }, tag: "ai", attention: true });
    return detail(404, "Upload not found");
  }
  if (step === "complete") {
    lk.note({ sentence: `Finished uploading ${rec.name} (${kb(rec.size)}) to fal in parts`, title: "Upload to fal", tag: "ai" });
    return json({}, 200);
  }
  rec.size += body.length;
  const etag = createHash("md5").update(body).digest("hex");
  lk.note({ sentence: `Uploaded part ${step} of ${rec.name} (${kb(body.length)}) to fal`, title: "Upload to fal", tag: "ai" });
  return json({ etag }, 200, { etag: `"${etag}"` });
}

async function acceptUpload(c: Context, lk: Lk<S>, id: string): Promise<Response> {
  const rec = uploadOf(lk, id);
  const body = Buffer.from(await c.req.arrayBuffer());
  if (!rec) {
    lk.note({ sentence: "Someone uploaded to an address fal never handed out", title: "Upload to fal", why: { text: "Start the upload with fal.storage.upload (or POST /storage/upload/initiate) first.", ...SAVED }, tag: "ai", attention: true });
    return detail(404, "Upload not found");
  }
  rec.size = body.length;
  rec.type = c.req.header("content-type") || rec.type;
  lk.note({ sentence: `Uploaded ${rec.name} (${kb(body.length)}) to fal`, title: "Upload to fal", tag: "ai" });
  return new Response(null, { status: 200 });
}

function serveFile(lk: Lk<S>, name: string): Response {
  const headers = { "cache-control": "public, max-age=31536000, immutable", "access-control-allow-origin": "*" };
  const spec = parseFileName(name);
  if (spec) {
    const body = renderImage(spec);
    lk.note({ sentence: "Downloaded a picture a fal model made", title: "Download a picture", tag: "ai" });
    return new Response(body, { status: 200, headers: { ...headers, "content-type": spec.kind === "m" ? "image/png" : mimeOf(spec.ext), "content-length": String(body.length) } });
  }
  const id = name.replace(/\.[^.]*$/, "");
  const up = uploadOf(lk, id);
  if (!up) return detail(404, "File not found");
  lk.note({ sentence: `Downloaded ${up.name} from fal's file storage`, title: "Download a file", tag: "ai" });
  if (up.type.startsWith("image/")) {
    const body = placeholderFor(id);
    return new Response(body, { status: 200, headers: { ...headers, "content-type": "image/png", "content-length": String(body.length) } });
  }
  const text = Buffer.from(`${up.name}: Lookalyke remembers that this file was uploaded, but not what was in it.\n`);
  return new Response(text, { status: 200, headers: { ...headers, "content-type": "text/plain; charset=utf-8", "content-length": String(text.length) } });
}

/* ------------------------------------------------------------------ */
/* The platform API: model search and prices                           */
/* ------------------------------------------------------------------ */

const ids = (q: URLSearchParams) => [...new Set(q.getAll("endpoint_id").flatMap((v) => v.split(",")).map((s) => s.trim()).filter(Boolean))];

function modelEntry(lk: Lk<S>, m: ModelInfo) {
  const thumb = fileNameFor({ kind: "g", w: 512, h: 512, seed: hash32(m.id), ext: "jpg" }, m.id);
  return {
    endpoint_id: m.id,
    metadata: {
      display_name: m.name,
      category: m.category,
      description: m.description,
      status: "active",
      tags: [],
      updated_at: "2026-01-15T12:00:00.000Z",
      is_favorited: null,
      thumbnail_url: `${lk.appUrl}/files/${lk.sandbox.id}/${thumb}`,
      model_url: `${lk.appUrl}/${m.id}`,
      license_type: "commercial",
      date: "2025-01-15T12:00:00.000Z",
      ...(m.group ? { group: m.group } : {}),
      highlighted: false,
      kind: "inference",
      pinned: false,
    },
    retires_at: null,
    replacement: null,
  };
}

function platformRoute(c: Context, lk: Lk<S>, t: Target): Response | Promise<Response> {
  const method = c.req.method;
  const path = t.path.replace(/\/+$/, "");
  const q = t.query;
  // GET /v1/meta: where fal's webhooks come from. This fake sends them itself, from this machine.
  if (path === "/v1/meta" && method === "GET") {
    lk.note({ sentence: "Asked fal which addresses its webhooks come from", title: "Read fal's webhook addresses", tag: "ai" });
    return json({ webhook_ip_ranges: ["127.0.0.1/32", "::1/128"] });
  }
  if (path === "/v1/models" && method === "GET") {
    const wanted = ids(q);
    // Asked for by id, every id has to exist: fal answers 404 "Endpoint(s) not found" if any does not.
    const unknown = wanted.filter((id) => !MODELS.some((m) => m.id === id));
    if (unknown.length) {
      lk.note({ sentence: `Looked up ${unknown.join(", ")} in fal's model list, which doesn't have ${unknown.length === 1 ? "it" : "them"}`, title: "List fal models", why: { text: `This fake's model list has ${MODELS.length} models. Any other id still runs, with a generic answer, but can't be looked up.`, ...SAVED }, tag: "ai" });
      return platform(404, "Endpoint(s) not found");
    }
    const text = q.get("q")?.toLowerCase();
    let list = MODELS.filter((m) => (!wanted.length || wanted.includes(m.id)) && (!q.get("category") || m.category === q.get("category")) && (!q.get("status") || q.get("status") === "active") && (!text || `${m.id} ${m.name} ${m.description}`.toLowerCase().includes(text)));
    const limit = Math.max(1, Math.min(100, Number(q.get("limit")) || 20));
    let offset = 0;
    const cursor = q.get("cursor");
    if (cursor) offset = Number(Buffer.from(cursor, "base64url").toString("utf8")) || 0;
    const page = list.slice(offset, offset + limit);
    const next = offset + limit < list.length ? Buffer.from(String(offset + limit)).toString("base64url") : null;
    lk.note({ sentence: wanted.length ? `Looked up ${wanted.join(", ")} in fal's model list` : text ? `Searched fal's models for \u201c${text}\u201d` : `Listed ${page.length} fal models`, title: "List fal models", tag: "ai" });
    list = page;
    return json({ models: list.map((m) => modelEntry(lk, m)), next_cursor: next, has_more: next !== null });
  }
  if (path === "/v1/models/pricing" && method === "GET") {
    const wanted = ids(q);
    if (!wanted.length) return platform(400, "Invalid request parameters: endpoint_id is required");
    if (wanted.length > 50) return platform(400, "Invalid request parameters: at most 50 endpoint ids");
    const prices = MODELS.filter((m) => wanted.includes(m.id)).map((m) => ({ endpoint_id: m.id, unit_price: m.price, unit: m.unit, currency: "USD" }));
    const first = MODELS.find((m) => m.id === wanted[0]);
    lk.note({ sentence: first && wanted.length === 1 ? `Looked up the price of ${first.id} (${usd(first.price)} ${unitLabel(first.unit)})` : `Looked up the price of ${wanted.length} fal models`, title: "Look up fal prices", tag: "ai" });
    return json({ prices, next_cursor: null, has_more: false });
  }
  if (path === "/v1/models/pricing/estimate" && method === "POST") return estimate(c, lk);
  lk.note({ sentence: `Your app asked fal for something this fake doesn't have (${method} ${t.path})`, title: "Unknown fal request", attention: true, tag: "ai" });
  return platform(404, "Not found");
}

/** POST /v1/models/pricing/estimate: what a number of calls (or units) would cost. */
async function estimateBody(c: Context): Promise<any> {
  try {
    return JSON.parse((await c.req.text()) || "{}");
  } catch {
    return null;
  }
}
async function estimate(c: Context, lk: Lk<S>): Promise<Response> {
  const b = await estimateBody(c);
  const kind = b?.estimate_type;
  if (!b || (kind !== "historical_api_price" && kind !== "unit_price") || !b.endpoints || typeof b.endpoints !== "object") return platform(400, "Invalid request parameters: estimate_type and endpoints are required");
  let total = 0;
  for (const [id, v] of Object.entries<any>(b.endpoints)) {
    const m = MODELS.find((x) => x.id === id);
    if (!m) continue;
    const n = Number(kind === "unit_price" ? v?.unit_quantity : v?.call_quantity) || 0;
    total += m.price * n;
  }
  total = Math.round(total * 1e6) / 1e6;
  lk.note({ sentence: `Worked out what ${Object.keys(b.endpoints).length} fal models would cost (${usd(total)})`, title: "Estimate fal cost", tag: "ai" });
  return json({ estimate_type: kind, total_cost: total, currency: "USD" });
}

/* ------------------------------------------------------------------ */
/* The app                                                             */
/* ------------------------------------------------------------------ */

export default defineApp<S>({
  id: "fal",
  name: "fal",
  path: "/fal",
  category: "AI",
  auth: [{ kind: "authorization-prefix", prefix: "Key " }],
  error: falError,
  state: freshState,
  settings: () => ({ delayMs: 0 }),
  events: ["request.completed", "request.failed"],

  // Pictures and uploads are public on fal's CDN: they carry no key. The sandbox is named in the address.
  // The model list (GET /v1/models) and /v1/meta are public at fal too: with no key they are answered by the oldest
  // sandbox, since the list is the same for every one. A key that is sent is still checked.
  open: {
    match: (method, path) =>
      ((method === "GET" || method === "HEAD") && /^\/files\/[^/]+\/[^/]+$/.test(path)) || ((method === "PUT" || method === "POST") && /^\/storage\/upload\/[^/]+\/[^/]+(\/(\d+|complete))?$/.test(path)) || (method === "GET" && /^\/v1\/(models|meta)\/?$/.test(path)),
    sandboxId: ({ path, sandboxes }) => (path.startsWith("/v1/") ? (sandboxes[0]?.id ?? null) : (path.split("/")[path.startsWith("/files/") ? 2 : 3] ?? null)),
  },

  routes(app: FakeApp) {
    app.all("*", async (c: FakeContext) => {
      const lk = lkOf<S>(c);
      const method = c.req.method;
      const pathname = new URL(c.req.url).pathname;

      // the CDN: a picture, or somewhere to put an upload
      const file = /^\/files\/[^/]+\/([^/]+)$/.exec(pathname);
      if (file && (method === "GET" || method === "HEAD") && !c.req.header("x-fal-target-url")) return serveFile(lk, decodeURIComponent(file[1]!));
      const up = /^\/storage\/upload\/[^/]+\/([^/]+)$/.exec(pathname);
      if (up && (method === "PUT" || method === "POST") && !c.req.header("x-fal-target-url")) return acceptUpload(c, lk, up[1]!);
      const part = /^\/storage\/upload\/[^/]+\/([^/]+)\/(\d+|complete)$/.exec(pathname);
      if (part && (part[2] === "complete" ? method === "POST" : method === "PUT") && !c.req.header("x-fal-target-url")) return acceptPart(c, lk, part[1]!, part[2]!);

      const t = targetOf(c);
      if (!t) {
        lk.note({ sentence: "A request named a target address that isn't fal's", title: "Unknown fal target", why: { text: "x-fal-target-url has to be an address on fal.run, queue.fal.run, rest.fal.ai or api.fal.ai.", ...SAVED }, attention: true, tag: "ai" });
        return detail(400, "x-fal-target-url must be a fal address (fal.run, queue.fal.run, rest.fal.ai or api.fal.ai)");
      }
      switch (t.kind) {
        case "api":
          return platformRoute(c, lk, t);
        case "rest":
          if (t.path === "/storage/upload/initiate" && method === "POST") return initiateUpload(c, lk);
          if (t.path === "/storage/upload/initiate-multipart" && method === "POST") return initiateUpload(c, lk, true);
          lk.note({ sentence: `Your app asked fal's storage for something this fake doesn't have (${method} ${t.path})`, title: "Unknown fal request", attention: true, tag: "ai" });
          return detail(404, "Not Found");
        case "queue":
          return queueRoute(c, lk, t);
        default: {
          const parts = t.path.split("/").filter(Boolean);
          if (method !== "POST") {
            lk.note({ sentence: `Your app called ${parts.join("/") || "fal"} with ${method}; fal models take POST`, title: "Wrong method", attention: true, tag: "ai" });
            return detail(405, "Method Not Allowed");
          }
          if (parts.length < 2) {
            lk.note({ sentence: `Your app called a fal model that isn't named owner/model (${parts.join("/") || "/"})`, title: "Unknown fal model", attention: true, tag: "ai" });
            return detail(404, `Application '${parts.join("/") || "/"}' not found`);
          }
          return runNow(c, lk, parts.join("/"));
        }
      }
    });
  },

  /**
   * fal signs its webhooks with ED25519 and publishes the public key; Lookalyke can't use fal's key, so it signs with
   * HMAC-SHA256 under the sandbox's signing secret, over the same text fal signs, in the same headers.
   */
  sign({ secret, body, timestamp }) {
    let requestId = "";
    try {
      requestId = String(JSON.parse(body).request_id ?? "");
    } catch {
      /* not JSON: leave it empty */
    }
    const digest = createHash("sha256").update(body).digest("hex");
    return {
      "x-fal-webhook-request-id": requestId,
      "x-fal-webhook-user-id": "lookalyke",
      "x-fal-webhook-timestamp": String(timestamp),
      "x-fal-webhook-signature": createHmac("sha256", secret).update([requestId, "lookalyke", String(timestamp), digest].join("\n")).digest("hex"),
    };
  },

  describe({ method, path, status }) {
    // (never throws: it only reads three plain values)
    const via = path === "/" ? "through its proxy" : path;
    return { sentence: status >= 400 ? `fal turned down a request ${via} (${status})` : `Your app called fal ${via}`, title: `${method === "GET" ? "Read" : "Call"} fal`, tag: "ai" };
  },

  data: {
    collections(lk) {
      const st = lk.state;
      const now = lk.now();
      const recent = [...st.requests].reverse();
      const requests: SavedRecordDto[] = recent.map((r) => {
        const s = statusOf(r, now);
        const state = r.cancelled ? "canceled" : r.error ? "input turned down" : s === "COMPLETED" ? "done" : s === "IN_QUEUE" ? "waiting" : "running";
        return {
          id: r.id,
          primary: r.endpoint,
          secondary: r.summary || "(no prompt or photo)",
          meta: `${r.mode === "queue" ? "queued job" : "direct call"}${DOT}${state}${r.cost != null ? `${DOT}${usd(r.cost)}` : ""}`,
          tone: r.error ? "error" : r.cancelled ? "muted" : s === "COMPLETED" ? "ok" : "warn",
        };
      });
      const results: SavedRecordDto[] = recent
        .filter((r) => r.output && !r.cancelled)
        .map((r) => {
          const o = r.output!;
          const first = o.images?.[0] ?? o.image;
          return {
            id: r.id,
            primary: first?.url ?? String(o.output ?? "output"),
            secondary: first ? `${r.pictures} image${r.pictures === 1 ? "" : "s"}${o.seed !== undefined ? `${DOT}seed ${o.seed}` : ""}` : `seed ${o.seed ?? "none"}`,
            meta: first ? `${first.width}\u00d7${first.height}${DOT}${r.endpoint}` : r.endpoint,
            tone: "ok",
          };
        });
      const uploads: SavedRecordDto[] = Object.entries(st.uploads).reverse().map(([id, u]) => ({ id, primary: u.name, secondary: u.type, meta: kb(u.size), tone: "muted" }));
      return [
        { id: "requests", label: "Requests", records: requests },
        { id: "results", label: "Results", records: results },
        { id: "uploads", label: "Uploads", records: uploads },
      ];
    },
  },

  notes: [
    "Three ways in. (1) Direct REST: `POST <address>/fal/<owner>/<model>` runs a model and answers when done; `POST <address>/fal/queue/<owner>/<model>` queues it, then `GET /fal/queue/<owner>/<app>/requests/<id>/status` (add `?logs=1`), `GET .../requests/<id>` for the result, `PUT .../requests/<id>/cancel`. (2) The official @fal-ai/client in its proxy mode: `fal.config({ credentials: <key>, proxyUrl: { url: \"<address>/fal\", when: \"always\" } })`. Without `when: \"always\"` the client only uses its proxy in a browser. The client still sends `Authorization: Key <key>` to the proxy, and names the real fal address in `x-fal-target-url` (fal.run, queue.fal.run, rest.fal.ai, api.fal.ai), which is what Lookalyke routes by. (3) The platform API: `GET /fal/v1/models`, `GET /fal/v1/models/pricing?endpoint_id=...`, `POST /fal/v1/models/pricing/estimate`, `GET /fal/v1/meta`.",
    "Through the proxy, Activity shows the path as just \u201c/\u201d: the real path is in the header. The plain-English line says what happened.",
    "Queue addresses name the owner and the app only (`fal-ai/flux`, not `fal-ai/flux/dev`), as the status_url, response_url and cancel_url of a submit do. An address with the whole model id in it (`.../fal-ai/flux/dev/requests/<id>/status`) answers 405, as at fal. The `workflows/` and `comfy/` namespaces keep their three parts (`workflows/<owner>/<app>`).",
    "Models answer with made-up but steady output, in the shape each model's own schema at fal gives: the same input always gives the same seed, pictures and price. The FLUX models (flux/dev, flux/schnell, flux-pro, flux-lora, kontext) and fal-ai/fast-sdxl answer { images: [{ url, width, height, content_type }], timings, seed, has_nsfw_concepts, prompt }; Ideogram { images, seed }; Recraft V3 { images }; Nano Banana { description, images }; Segment Anything 2 and Bria background removal { image }; the Clarity upscaler { image, seed, timings }. They honour image_size (a preset, or any width and height from 1 to 14142), num_images (up to 4; up to 8 on fast-sdxl and ideogram/v3; Recraft V3 has none), seed and output_format. Any other model id answers { output, seed, timings }.",
    `SAM 3 (fal-ai/sam-3/image) answers { image, masks, metadata }, plus scores and boxes when asked for. With return_multiple_masks it returns as many masks as max_masks asks for (3 when not given). fal's documented maximum for max_masks is ${SAM3_MAX_MASKS}: a larger number, such as the 40 Crewtavo asks for, answers 422 less_than_equal here, as fal's schema says the real model does. \`prompt\` is the text prompt; \`text_prompt\`, which fal has deprecated, is still accepted.`,
    "output_format is jpeg or png, and also webp on Nano Banana and Segment Anything, as at fal. Lookalyke draws no WebP: a picture asked for as webp is answered as a PNG (content_type image/png).",
    "The picture addresses point back at this fake (`<address>/fal/files/<sandbox>/<name>`), need no key (like fal's public CDN) and are real, decodable PNG or JPEG files of the size the answer claims (drawn at most 2048 pixels wide or tall). They are gradients, and masks are a white shape on black: not what the prompt describes.",
    "A model that needs input (prompt, image_url, ...) answers 422 { detail: [{ loc, msg, type }] } when it is missing, as at fal. Through the queue the job is accepted first and the 422 comes with the result (and the webhook says ERROR), also as at fal. A missing key is 401 \u201cAuthentication is required\u201d, a wrong one 401 \u201cinvalid key credentials\u201d (\u201cNo user found for Key ID and Secret\u201d on rest.fal.ai); the platform API answers { error: { type, message } }.",
    "The queue is as fast as the \u201cdelay per request\u201d setting (delayMs, default 0): a job waits in IN_QUEUE for the first quarter of it, then IN_PROGRESS, then COMPLETED. With 0 the first status check already says COMPLETED. A job can only be canceled before it is done; a canceled job's status carries error_type \"client_cancelled\".",
    "`fal_webhook` on a queue submit posts { request_id, gateway_request_id, status: \"OK\" | \"ERROR\", payload } to that address when the job is done, signed with the sandbox's signing secret under fal's header names (HMAC-SHA256 where fal uses ED25519, so fal's own verification code won't accept it).",
    "Uploads (`fal.storage.upload`) answer an upload address and a file address on this fake, in one PUT or, for a file over 90 MB, in parts (`/storage/upload/initiate-multipart`, a PUT per part, then `/complete`). Lookalyke keeps a record of the file (name, size, type), not its bytes: downloading it gives back a placeholder picture.",
    "The platform API: `GET /v1/models` and `GET /v1/meta` need no key, as at fal (a key that is sent is still checked; with none, the oldest sandbox answers). Looking a model up by `endpoint_id` answers 404 \u201cEndpoint(s) not found\u201d when the list doesn't have it. `/v1/meta` names this machine (127.0.0.1) as where webhooks come from. Names, groups and prices are fal's as of 2026-11-27 (flux/dev $0.025 and flux/schnell $0.003 per megapixel, rounded up per picture; Nano Banana $0.0398 per image; SAM 3 $0.005 per request; and a handful more); fal bills Stable Diffusion XL and SAM 2 per compute second, so their prices here are stand-ins; a model not in the list has no price.",
  ],
});

