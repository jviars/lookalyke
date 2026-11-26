/**
 * Google > Gemini: the Gemini API (`generativelanguage.googleapis.com`) answered by Lookalyke's SHARED AI engine, the
 * one OpenAI and Anthropic use, so a reply rule written once applies to all three.
 *
 *   POST /v1beta/models/{model}:generateContent            POST ...:streamGenerateContent?alt=sse
 *   POST /v1beta/models/{model}:countTokens                POST ...:embedContent, :batchEmbedContents
 *   GET  /v1beta/models, GET /v1beta/models/{model}        (and the same under /v1 and /v1alpha)
 *
 * The installed emulate AI engine (0.14) speaks OpenAI Chat Completions, OpenAI Responses and Anthropic Messages but
 * has no Gemini dialect yet. So each Gemini request is translated to a Chat Completions request, answered by the shared
 * engine through the adapter (`mountAi`, the same instance as OpenAI's, under OpenAI's saved state), and the answer is
 * translated back: candidates, parts, functionCall, usageMetadata, finishReason, SSE chunks, and Google's error shape.
 * When the engine gains a native Gemini codec, only `viaEngine` has to change.
 *
 * Only the sandbox's secret key works here (x-goog-api-key or ?key=); the public key is turned away by the pipeline.
 */
import crypto from "node:crypto";
import { Hono } from "hono";
import { json, lkOf, type FakeApp, type FakeContext, type FakeEnv } from "../../define-app.js";
import { describeAi, mountAi } from "../ai-shared.js";
import { cloudErr, curly, plural, statusName } from "./shared.js";

/* ------------------------------------------------------------------ */
/* The model catalogue                                                 */
/* ------------------------------------------------------------------ */

const gen = ["generateContent", "countTokens", "createCachedContent", "batchGenerateContent"];
const chat = (id: string, name: string, description: string, input: number, output: number, version = "001", thinking = true) => ({
  name: `models/${id}`,
  version,
  displayName: name,
  description,
  inputTokenLimit: input,
  outputTokenLimit: output,
  supportedGenerationMethods: gen,
  temperature: 1,
  topP: 0.95,
  topK: 64,
  maxTemperature: 2,
  ...(thinking ? { thinking: true } : {}),
});
export const GEMINI_MODELS = [
  chat("gemini-2.5-pro", "Gemini 2.5 Pro", "Stable release of Gemini 2.5 Pro, for complex reasoning.", 1048576, 65536, "2.5"),
  chat("gemini-2.5-flash", "Gemini 2.5 Flash", "Stable version of Gemini 2.5 Flash, a fast, mid-size multimodal model.", 1048576, 65536, "001"),
  chat("gemini-2.5-flash-lite", "Gemini 2.5 Flash-Lite", "Stable version of Gemini 2.5 Flash-Lite, built for cost efficiency and low latency.", 1048576, 65536, "001"),
  chat("gemini-2.0-flash", "Gemini 2.0 Flash", "Gemini 2.0 Flash, a fast multimodal model.", 1048576, 8192, "2.0", false),
  chat("gemini-2.0-flash-lite", "Gemini 2.0 Flash-Lite", "Gemini 2.0 Flash-Lite, optimised for cost and speed.", 1048576, 8192, "2.0", false),
  { name: "models/text-embedding-004", version: "004", displayName: "Text Embedding 004", description: "Obtain a distributed representation of a text.", inputTokenLimit: 2048, outputTokenLimit: 1, supportedGenerationMethods: ["embedContent"] },
  { name: "models/gemini-embedding-001", version: "001", displayName: "Gemini Embedding 001", description: "Obtain a distributed representation of a text.", inputTokenLimit: 2048, outputTokenLimit: 1, supportedGenerationMethods: ["embedContent", "countTextTokens", "countTokens"] },
];

const knownPrefix = /^(gemini|gemma|text-embedding|embedding|imagen|veo|learnlm|aqa|chat-bison)/i;

/* ------------------------------------------------------------------ */
/* Gemini request -> Chat Completions                                  */
/* ------------------------------------------------------------------ */

const pick = (o: any, ...keys: string[]) => {
  for (const k of keys) if (o?.[k] !== undefined) return o[k];
  return undefined;
};

/** Gemini's Schema uses upper-case type names (OBJECT); JSON Schema wants lower-case. */
function jsonSchema(v: any): any {
  if (Array.isArray(v)) return v.map(jsonSchema);
  if (!v || typeof v !== "object") return v;
  const out: Record<string, any> = {};
  for (const [k, x] of Object.entries(v)) out[k] = k === "type" && typeof x === "string" ? x.toLowerCase() : jsonSchema(x);
  return out;
}

const textOf = (c: any): string => {
  if (typeof c === "string") return c;
  const parts = Array.isArray(c) ? c : (c?.parts ?? []);
  return parts.map((p: any) => (typeof p === "string" ? p : (p?.text ?? ""))).join("\n");
};

export function toChat(model: string, body: any, stream: boolean) {
  const messages: any[] = [];
  const sys = textOf(pick(body, "systemInstruction", "system_instruction"));
  if (sys) messages.push({ role: "system", content: sys });

  let seq = 0;
  const waiting: Array<{ id: string; name: string }> = [];
  const contents: any[] = typeof body.contents === "string" ? [{ role: "user", parts: [{ text: body.contents }] }] : Array.isArray(body.contents) ? body.contents : [];
  for (const content of contents) {
    const parts: any[] = Array.isArray(content?.parts) ? content.parts : [];
    const model_ = content?.role === "model";
    const calls = parts.filter((p) => pick(p, "functionCall", "function_call"));
    const results = parts.filter((p) => pick(p, "functionResponse", "function_response"));
    const media = parts.filter((p) => pick(p, "inlineData", "inline_data", "fileData", "file_data"));
    const texts = parts.filter((p) => typeof p?.text === "string" && !p.thought);

    for (const r of results) {
      const fr = pick(r, "functionResponse", "function_response");
      const at = waiting.findIndex((w) => w.name === fr.name);
      const id = at >= 0 ? waiting.splice(at, 1)[0]!.id : `call_${++seq}`;
      messages.push({ role: "tool", tool_call_id: id, content: JSON.stringify(fr.response ?? {}) });
    }
    if (model_ && calls.length) {
      messages.push({
        role: "assistant",
        content: texts.length ? texts.map((p) => p.text).join("\n") : null,
        tool_calls: calls.map((p) => {
          const fc = pick(p, "functionCall", "function_call");
          const id = fc.id ?? `call_${++seq}`;
          waiting.push({ id, name: fc.name });
          return { id, type: "function", function: { name: fc.name, arguments: JSON.stringify(fc.args ?? {}) } };
        }),
      });
      continue;
    }
    if (!texts.length && !media.length) continue;
    if (!media.length) {
      messages.push({ role: model_ ? "assistant" : "user", content: texts.map((p) => p.text).join("\n") });
      continue;
    }
    const out: any[] = texts.map((p) => ({ type: "text", text: p.text }));
    for (const m of media) {
      const inline = pick(m, "inlineData", "inline_data");
      const file = pick(m, "fileData", "file_data");
      const mime = inline ? pick(inline, "mimeType", "mime_type") : pick(file, "mimeType", "mime_type");
      if (inline && /^image\//.test(mime ?? "")) out.push({ type: "image_url", image_url: { url: `data:${mime};base64,${inline.data}` } });
      else if (file && /^image\//.test(mime ?? "")) out.push({ type: "image_url", image_url: { url: pick(file, "fileUri", "file_uri") } });
      else out.push({ type: "text", text: `[attached ${mime ?? "file"}]` });
    }
    messages.push({ role: model_ ? "assistant" : "user", content: out });
  }
  if (!messages.some((m) => m.role !== "system")) messages.push({ role: "user", content: "" });

  const req: Record<string, any> = { model, messages, stream };
  if (stream) req.stream_options = { include_usage: true };

  const tools: any[] = [];
  for (const t of body.tools ?? []) {
    for (const f of pick(t, "functionDeclarations", "function_declarations") ?? []) {
      tools.push({ type: "function", function: { name: f.name, ...(f.description ? { description: f.description } : {}), parameters: jsonSchema(pick(f, "parametersJsonSchema", "parameters_json_schema", "parameters")) ?? { type: "object", properties: {} } } });
    }
  }
  if (tools.length) {
    req.tools = tools;
    const cfg = pick(pick(body, "toolConfig", "tool_config"), "functionCallingConfig", "function_calling_config");
    const mode = String(cfg?.mode ?? "AUTO").toUpperCase();
    const allowed: string[] = pick(cfg, "allowedFunctionNames", "allowed_function_names") ?? [];
    req.tool_choice = mode === "NONE" ? "none" : mode === "ANY" ? (allowed.length === 1 ? { type: "function", function: { name: allowed[0] } } : "required") : "auto";
  }

  const g = pick(body, "generationConfig", "generation_config") ?? {};
  const max = pick(g, "maxOutputTokens", "max_output_tokens");
  if (max) req.max_tokens = max;
  const stop = pick(g, "stopSequences", "stop_sequences");
  if (Array.isArray(stop) && stop.length) req.stop = stop.slice(0, 4);
  const mime = pick(g, "responseMimeType", "response_mime_type");
  const schema = pick(g, "responseJsonSchema", "response_json_schema", "responseSchema", "response_schema");
  if (schema && (mime === "application/json" || mime === undefined)) req.response_format = { type: "json_schema", json_schema: { name: "response", schema: jsonSchema(schema) } };
  else if (mime === "application/json") req.response_format = { type: "json_object" };
  return req;
}

/* ------------------------------------------------------------------ */
/* Chat Completions answer -> Gemini                                   */
/* ------------------------------------------------------------------ */

const finishOf = (r: string | null | undefined) => (r === "length" ? "MAX_TOKENS" : r === "content_filter" ? "SAFETY" : "STOP");

function usageOf(u: any) {
  if (!u) return undefined;
  const p = u.prompt_tokens ?? 0;
  const c = u.completion_tokens ?? 0;
  return { promptTokenCount: p, candidatesTokenCount: c, totalTokenCount: u.total_tokens ?? p + c, promptTokensDetails: [{ modality: "TEXT", tokenCount: p }], candidatesTokensDetails: [{ modality: "TEXT", tokenCount: c }] };
}

const callPart = (name: string, args: string) => {
  let parsed: unknown = {};
  try {
    parsed = args ? JSON.parse(args) : {};
  } catch {
    /* leave empty */
  }
  return { functionCall: { name, args: parsed } };
};

export function fromChat(res: any, model: string, responseId: string) {
  const choice = res?.choices?.[0];
  const msg = choice?.message ?? {};
  const usage = usageOf(res?.usage);
  if (msg.refusal || choice?.finish_reason === "content_filter") {
    return { promptFeedback: { blockReason: "SAFETY", safetyRatings: [{ category: "HARM_CATEGORY_DANGEROUS_CONTENT", probability: "HIGH" }] }, ...(usage ? { usageMetadata: { promptTokenCount: usage.promptTokenCount, totalTokenCount: usage.promptTokenCount } } : {}), modelVersion: model, responseId };
  }
  const parts: any[] = [];
  if (msg.content) parts.push({ text: msg.content });
  for (const tc of msg.tool_calls ?? []) parts.push(callPart(tc.function?.name, tc.function?.arguments));
  return { candidates: [{ content: { parts: parts.length ? parts : [{ text: "" }], role: "model" }, finishReason: finishOf(choice?.finish_reason), index: 0 }], ...(usage ? { usageMetadata: usage } : {}), modelVersion: model, responseId };
}

/** Chat Completions server-sent events -> Gemini's: text as it comes, tool calls and the finish at the end. */
function streamToGemini(source: ReadableStream<Uint8Array>, model: string, responseId: string): ReadableStream<Uint8Array> {
  const enc = new TextEncoder();
  const dec = new TextDecoder();
  let buf = "";
  let finish: string | null = null;
  let usage: any = null;
  const calls = new Map<number, { name: string; args: string }>();
  const frame = (o: unknown) => enc.encode(`data: ${JSON.stringify(o)}\r\n\r\n`);
  const handle = (line: string, ctl: TransformStreamDefaultController<Uint8Array>) => {
    if (!line.startsWith("data:")) return;
    const data = line.slice(5).trim();
    if (!data || data === "[DONE]") return;
    let ev: any;
    try {
      ev = JSON.parse(data);
    } catch {
      return;
    }
    if (ev.usage) usage = ev.usage;
    const ch = ev.choices?.[0];
    if (!ch) return;
    const text = ch.delta?.content;
    if (typeof text === "string" && text) ctl.enqueue(frame({ candidates: [{ content: { parts: [{ text }], role: "model" }, index: 0 }], modelVersion: model, responseId }));
    for (const tc of ch.delta?.tool_calls ?? []) {
      const cur = calls.get(tc.index ?? 0) ?? { name: "", args: "" };
      if (tc.function?.name) cur.name = tc.function.name;
      if (tc.function?.arguments) cur.args += tc.function.arguments;
      calls.set(tc.index ?? 0, cur);
    }
    if (ch.delta?.refusal) finish = "content_filter";
    if (ch.finish_reason) finish = ch.finish_reason;
  };
  return source.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, ctl) {
        buf += dec.decode(chunk, { stream: true });
        let at: number;
        while ((at = buf.indexOf("\n")) >= 0) {
          handle(buf.slice(0, at).replace(/\r$/, ""), ctl);
          buf = buf.slice(at + 1);
        }
      },
      flush(ctl) {
        if (buf.trim()) handle(buf.trim(), ctl);
        const parts = [...calls.values()].map((c) => callPart(c.name, c.args));
        const u = usageOf(usage);
        if (finish === "content_filter") ctl.enqueue(frame({ promptFeedback: { blockReason: "SAFETY" }, modelVersion: model, responseId }));
        else ctl.enqueue(frame({ candidates: [{ content: { parts: parts.length ? parts : [{ text: "" }], role: "model" }, finishReason: finishOf(finish), index: 0 }], ...(u ? { usageMetadata: u } : {}), modelVersion: model, responseId }));
      },
    }),
  );
}

/** The engine's OpenAI-shaped error, as Google's. */
async function googleErrorFrom(res: Response) {
  let message = `The model could not answer (${res.status}).`;
  try {
    const j: any = await res.clone().json();
    message = j?.error?.message ?? message;
  } catch {
    /* keep the generic text */
  }
  return cloudErr(res.status, message, { status: res.status === 400 ? "INVALID_ARGUMENT" : statusName(res.status), reason: res.status === 429 ? "rateLimitExceeded" : undefined });
}

/* ------------------------------------------------------------------ */
/* Embeddings and token counts                                         */
/* ------------------------------------------------------------------ */

/** A repeatable stand-in for an embedding: the same text always gives the same unit-length vector. */
export function embed(text: string, dims: number): number[] {
  const out: number[] = [];
  let counter = 0;
  while (out.length < dims) {
    const h = crypto.createHash("sha256").update(`${text}\u0000${counter++}`).digest();
    for (let i = 0; i + 4 <= h.length && out.length < dims; i += 4) out.push(h.readInt32BE(i) / 2147483648);
  }
  const norm = Math.sqrt(out.reduce((s, x) => s + x * x, 0)) || 1;
  return out.map((x) => Number((x / norm).toFixed(8)));
}

const approxTokens = (s: string) => (s.trim() ? Math.max(1, Math.ceil(s.length / 4)) : 0);
const defaultDims = (model: string) => (/gemini-embedding/.test(model) ? 3072 : 768);

/* ------------------------------------------------------------------ */
/* Routes                                                              */
/* ------------------------------------------------------------------ */

export function geminiRoutes(app: FakeApp) {
  const engine = new Hono<FakeEnv>();
  mountAi(engine);

  const viaEngine = (c: FakeContext, chatBody: unknown) => {
    const lk = lkOf(c);
    return engine.fetch(new Request(`${new URL(c.req.url).origin}/v1/chat/completions`, { method: "POST", headers: { authorization: `Bearer ${lk.sandbox.secretKey}`, "content-type": "application/json" }, body: JSON.stringify(chatBody) }), c.env);
  };

  const modelAction = (c: FakeContext) => {
    const seg = decodeURIComponent(new URL(c.req.url).pathname.split("/models/")[1] ?? "");
    const i = seg.lastIndexOf(":");
    return { model: i >= 0 ? seg.slice(0, i) : seg, action: i >= 0 ? seg.slice(i + 1) : "" };
  };
  const badModel = (model: string) => cloudErr(404, `models/${model} is not found for API version v1beta, or is not supported for generateContent. Call ListModels to see the list of available models and their supported methods.`, { status: "NOT_FOUND", reason: "notFound" });

  app.post("/:version{v1beta|v1|v1alpha}/models/*", async (c) => {
    const lk = lkOf(c);
    const url = new URL(c.req.url);
    const { model, action } = modelAction(c);
    let body: any;
    try {
      body = await c.req.json();
    } catch {
      return cloudErr(400, "Invalid JSON payload received. Unexpected token.", { status: "INVALID_ARGUMENT" });
    }
    if (!body || typeof body !== "object" || Array.isArray(body)) return cloudErr(400, "Invalid JSON payload received. Expected an object.", { status: "INVALID_ARGUMENT" });
    const started = Date.now();

    if (action === "generateContent" || action === "streamGenerateContent") {
      if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(model)) return badModel(model);
      if (!body.contents && !pick(body, "generateContentRequest")) return cloudErr(400, "* GenerateContentRequest.contents: contents is not specified\n", { status: "INVALID_ARGUMENT" });
      const stream = action === "streamGenerateContent";
      const sse = url.searchParams.get("alt") === "sse";
      const responseId = crypto.randomBytes(12).toString("base64url");
      const res = await viaEngine(c, toChat(model, body, stream && sse));
      if (!res.ok) return googleErrorFrom(res);
      if (stream && sse && res.body) return new Response(streamToGemini(res.body, model, responseId), { status: 200, headers: { "content-type": "text/event-stream", "cache-control": "no-cache" } });
      const out = fromChat(await res.json(), model, responseId);
      lk.note(describeAi("gemini", { method: "POST", path: url.pathname, status: 200, body: JSON.stringify({ stream }), response: JSON.stringify(out), tookMs: Date.now() - started }) ?? {});
      return json(stream ? [out] : out);
    }

    if (action === "countTokens") {
      const req = body.generateContentRequest ?? body;
      const contents = Array.isArray(req.contents) ? req.contents : [];
      const total = contents.reduce((n: number, ct: any) => n + approxTokens(textOf(ct)), 0) + approxTokens(textOf(pick(req, "systemInstruction", "system_instruction")));
      lk.note({ sentence: `Gemini counted ${plural(total, "token")} for ${model}`, title: "Count tokens", tag: "ai" });
      return json({ totalTokens: total, promptTokensDetails: [{ modality: "TEXT", tokenCount: total }] });
    }

    if (action === "embedContent" || action === "batchEmbedContents") {
      const items: any[] = action === "batchEmbedContents" ? (Array.isArray(body.requests) ? body.requests : []) : [body];
      if (!items.length) return cloudErr(400, "requests: at least one request is required", { status: "INVALID_ARGUMENT" });
      const vectors = items.map((r) => {
        const dims = Number(pick(r, "outputDimensionality", "output_dimensionality")) || defaultDims(model);
        return { values: embed(textOf(r.content), Math.min(Math.max(dims, 1), 3072)) };
      });
      lk.note({ sentence: `Gemini turned ${plural(vectors.length, "text")} into embeddings in ${((Date.now() - started) / 1000).toFixed(1)} s`, title: "Embeddings", tag: "ai" });
      return json(action === "embedContent" ? { embedding: vectors[0] } : { embeddings: vectors });
    }

    return cloudErr(404, `Method models/${model}:${action} is not supported by Lookalyke's Gemini.`, { status: "NOT_FOUND", reason: "notFound" });
  });

  app.get("/:version{v1beta|v1|v1alpha}/models", (c) => {
    const lk = lkOf(c);
    const q = new URL(c.req.url).searchParams;
    const size = q.get("pageSize") === null ? 50 : Number(q.get("pageSize"));
    if (!Number.isInteger(size) || size < 0 || size > 1000) return cloudErr(400, "Invalid value at 'page_size' (TYPE_INT32), \"" + q.get("pageSize") + '"', { status: "INVALID_ARGUMENT" });
    const offset = q.get("pageToken") ? Number(Buffer.from(q.get("pageToken")!, "base64url").toString("utf8")) || 0 : 0;
    const page = GEMINI_MODELS.slice(offset, offset + (size || 50));
    lk.note({ sentence: `Listed ${plural(page.length, "Gemini model")}`, title: "List models", tag: "ai" });
    return json({ models: page, ...(offset + page.length < GEMINI_MODELS.length ? { nextPageToken: Buffer.from(String(offset + page.length)).toString("base64url") } : {}) });
  });

  app.get("/:version{v1beta|v1|v1alpha}/models/*", (c) => {
    const lk = lkOf(c);
    const { model } = modelAction(c);
    const found = GEMINI_MODELS.find((m) => m.name === `models/${model}`) ?? (knownPrefix.test(model) ? { ...chat(model, model, "A Gemini model.", 1048576, 65536) } : null);
    if (!found) return cloudErr(404, `models/${model} is not found for API version v1beta, or is not supported for generateContent. Call ListModels to see the list of available models and their supported methods.`, { status: "NOT_FOUND", reason: "notFound" });
    lk.note({ sentence: `Read the Gemini model ${curly(model)}`, title: "Read model", tag: "ai" });
    return json(found);
  });
}
