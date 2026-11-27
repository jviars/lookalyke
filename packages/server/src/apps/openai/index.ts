import { defineApp, json, lkOf } from "../../define-app.js";
import { emulateState } from "../../emulate-adapter.js";
import { randomHex } from "../../ids.js";
import { approxTokens, describeAi, embed, mountAi } from "../ai-shared.js";

/**
 * OpenAI's own models, newest first: the id, the day OpenAI released it (its changelog, developers.openai.com/api/docs/
 * changelog; the embedding model's announcement is dated 2024-01-25), and the day it shuts down where the deprecations
 * page names one (developers.openai.com/api/docs/deprecations: gpt-5-mini on 2026-12-11, replaced by gpt-6.1-terra).
 * The shared engine lists every model it has seen, Claude and Gemini included, so OpenAI's list is its own.
 */
const MODELS: Array<{ id: string; released: string; shutdown?: string }> = [
  { id: "gpt-6.2-astra", released: "2026-11-17" },
  { id: "gpt-6.2-sol", released: "2026-11-17" },
  { id: "gpt-6.1-terra", released: "2026-10-26" },
  { id: "gpt-6.1-sol", released: "2026-09-29" },
  { id: "gpt-6-luna", released: "2026-09-22" },
  { id: "gpt-6-astra", released: "2026-09-03" },
  { id: "gpt-5-mini", released: "2025-08-07", shutdown: "2026-12-11" },
  { id: "text-embedding-3-small", released: "2024-01-25" },
];
export const OPENAI_MODELS = MODELS.map((m) => m.id);

/** The Model object: { id, object, created, owned_by, shutdown_date } (shutdown_date is null until OpenAI announces one). */
const modelView = (m: (typeof MODELS)[number]) => ({ id: m.id, object: "model", created: Date.parse(`${m.released}T00:00:00Z`) / 1000, owned_by: "openai", shutdown_date: m.shutdown ?? null });

/** Every answer from OpenAI carries x-request-id (`req_` and 32 hex digits). */
const requestId = () => `req_${randomHex(32)}`;

/**
 * OpenAI's error envelope. The `type` goes with the status: a refused key and every other 4xx is invalid_request_error,
 * 429 is rate_limit_error, 503 is service_unavailable_error with the code server_is_overloaded
 * (developers.openai.com/api/docs/guides/error-codes), any other 5xx is server_error.
 */
const typeFor = (status: number) => (status === 429 ? "rate_limit_error" : status === 503 ? "service_unavailable_error" : status >= 500 ? "server_error" : "invalid_request_error");
const openaiError = (status: number, message: string, o: { param?: string | null; code?: string | null } = {}) =>
  json({ error: { message, type: typeFor(status), param: o.param ?? null, code: o.code ?? null } }, status, { "x-request-id": requestId() });

/** text-embedding-3-large answers 3072 numbers, the others 1536, unless `dimensions` asks for fewer (the embeddings guide). */
const defaultDims = (model: string) => (/embedding-3-large/.test(model) ? 3072 : 1536);

/**
 * OpenAI: Responses, Chat Completions, images, audio, Embeddings and Models, with streaming, tool calls, structured
 * output, refusals and injected errors. Responses, Chat Completions, images and audio are answered by emulate's AI
 * engine (see ai-shared.ts); the model list and embeddings are answered here, because the engine has neither. Point the SDK's base URL at
 * `<address>/openai/v1`.
 */
export default defineApp({
  id: "openai",
  name: "OpenAI",
  path: "/openai",
  category: "AI",
  auth: [{ kind: "bearer" }],
  // A key OpenAI doesn't know is code invalid_api_key; a request with no key at all has no code.
  error: (status, message) => openaiError(status, message, { code: status === 401 && /^Invalid API key/.test(message) ? "invalid_api_key" : status === 503 ? "server_is_overloaded" : null }),
  state: emulateState,
  routes: (app) => {
    app.get("/v1/models", () => json({ object: "list", data: MODELS.map(modelView) }, 200, { "x-request-id": requestId() }));
    app.get("/v1/models/:id", (c) => {
      const id = c.req.param("id");
      const model = MODELS.find((m) => m.id === id);
      if (!model) return openaiError(404, `The model '${id}' does not exist or you do not have access to it.`, { code: "model_not_found" });
      return json(modelView(model), 200, { "x-request-id": requestId() });
    });

    /**
     * POST /v1/embeddings (developers.openai.com/api/reference/resources/embeddings/methods/create): `input` is a text,
     * a list of texts, a list of token ids or a list of those lists; the answer is { object: "list", data: [{ object:
     * "embedding", embedding, index }], model, usage }. The official SDKs ask for `encoding_format: "base64"` unless
     * told otherwise: the vector as little-endian 32-bit floats, base64-encoded.
     */
    app.post("/v1/embeddings", async (c) => {
      const lk = lkOf(c);
      let body: any;
      try {
        body = await c.req.json();
      } catch {
        return openaiError(400, "We could not parse the JSON body of your request.");
      }
      if (!body || typeof body !== "object" || Array.isArray(body)) return openaiError(400, "We could not parse the JSON body of your request.");
      if (typeof body.model !== "string" || !body.model) return openaiError(400, "You must provide a model parameter.", { param: "model" });
      const input = body.input;
      const isTokens = (v: unknown): v is number[] => Array.isArray(v) && v.length > 0 && v.every((n) => Number.isInteger(n));
      // One text or one list of token ids is one input; a list of either is several.
      const items: Array<string | number[]> | null = typeof input === "string" ? [input] : isTokens(input) ? [input] : Array.isArray(input) && input.length > 0 && input.every((v) => typeof v === "string" || isTokens(v)) ? input : null;
      if (!items || items.some((v) => v === "")) return openaiError(400, "'input' must be a non-empty string, a list of strings, a list of token ids, or a list of those lists.", { param: "input" });
      if (items.length > 2048) return openaiError(400, "'input' may have at most 2048 items.", { param: "input" });
      const format = body.encoding_format ?? "float";
      if (format !== "float" && format !== "base64") return openaiError(400, "'encoding_format' must be 'float' or 'base64'.", { param: "encoding_format" });
      const asked = body.dimensions;
      if (asked !== undefined && asked !== null && (!Number.isInteger(asked) || asked < 1)) return openaiError(400, "'dimensions' must be an integer of at least 1.", { param: "dimensions" });
      const dims = Math.min(asked ?? defaultDims(body.model), 3072);
      let tokens = 0;
      const data = items.map((item, index) => {
        tokens += typeof item === "string" ? approxTokens(item) : item.length;
        const vector = embed(typeof item === "string" ? item : JSON.stringify(item), dims);
        return { object: "embedding", embedding: format === "base64" ? Buffer.from(new Float32Array(vector).buffer).toString("base64") : vector, index };
      });
      lk.note({ sentence: `OpenAI turned ${items.length === 1 ? "1 text" : `${items.length} texts`} into embeddings with ${body.model}`, title: "Embeddings", tag: "ai" });
      return json({ object: "list", data, model: body.model, usage: { prompt_tokens: tokens, total_tokens: tokens } }, 200, { "x-request-id": requestId() });
    });

    mountAi(app);
  },
  describe: (req) => describeAi("openai", req),
  notes: [
    "GET /v1/models lists OpenAI's own model ids, newest first (gpt-6.2-astra, gpt-6.2-sol, gpt-6.1-terra, gpt-6.1-sol, gpt-6-luna, gpt-6-astra, gpt-5-mini, text-embedding-3-small), never a Claude or Gemini model the shared engine has seen. Each is { id, object, created, owned_by, shutdown_date }: gpt-5-mini carries OpenAI's announced shutdown date, 2026-12-11. Any model id is accepted in a request, listed or not.",
    "POST /v1/embeddings answers repeatable stand-ins, not real embeddings: the same input always gives the same unit-length vector (1536 numbers, 3072 for text-embedding-3-large, or as many as `dimensions` asks for), as floats or as base64 (what the official SDKs ask for by default).",
    "On the GPT-6 models real OpenAI requires the Responses API for tool calling (“GPT-6.2 Astra and GPT-6.2 Sol support Chat Completions, but tool calling requires Responses”); this fake accepts tools on Chat Completions for any model.",
    "Errors are OpenAI's { error: { message, type, param, code } } with an x-request-id header: invalid_request_error for a 4xx (code invalid_api_key for a key it doesn't know, no code when the key is missing), rate_limit_error for 429, service_unavailable_error with code server_is_overloaded for 503, server_error for any other 5xx.",
    "Images (POST /v1/images/generations and /v1/images/edits), speech (/v1/audio/speech) and transcription (/v1/audio/transcriptions and /translations) are answered by the same engine with stand-ins: a real PNG, a short MP3, and a fixed sentence that names the file it was given. Nothing is drawn, spoken or heard.",
    "Not covered: files, moderations, batches and fine-tuning answer 404.",
  ],
});
