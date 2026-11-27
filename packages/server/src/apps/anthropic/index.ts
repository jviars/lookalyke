import { defineApp, json, lkOf } from "../../define-app.js";
import { emulateState } from "../../emulate-adapter.js";
import { randomBase62 } from "../../ids.js";
import { aiEngine, describeAi, mountAi } from "../ai-shared.js";

/**
 * Anthropic: Messages (with streaming and tool use) and Models. Messages are answered by the same engine as OpenAI, so
 * one set of reply rules covers both; this file adds what the engine leaves out of Anthropic's own shapes (the fields
 * of a Message, `role: "system"` messages, the removed sampling parameters, the model list, the error types). Point the
 * SDK's base URL at `<address>/anthropic`. This is a different path from Quo's /v1/messages because every app lives
 * under its own prefix.
 */

/* ------------------------------------------------------------------ */
/* Models                                                              */
/* ------------------------------------------------------------------ */

/**
 * A ModelInfo as GET /v1/models answers it (platform.claude.com/docs/en/api/models/list). An active model has no
 * deprecated_at or retires_at. `capabilities` is null: Anthropic allows that, and this fake keeps no per-model table of
 * them.
 */
const model = (id: string, display_name: string, released: string, line: "haiku" | "sonnet" | "opus" | "fable", max_input_tokens: number, max_tokens: number) => ({
  type: "model" as const,
  id,
  display_name,
  created_at: `${released}T00:00:00Z`,
  capabilities: null,
  lifecycle: "active" as const,
  deprecated_at: null,
  retires_at: null,
  line,
  max_input_tokens,
  max_tokens,
});

/**
 * Anthropic's latest models and the still-active Claude Haiku 4.5, most recently released first, as the real list is
 * ordered. Ids, release days, context windows and output limits are from the models overview and each model's page
 * (platform.claude.com/docs/en/about-claude/models/overview). claude-opus-5-5 is Crewtavo's default.
 */
export const ANTHROPIC_MODELS = [
  model("claude-fable-5-2", "Claude Fable 5.2", "2026-11-09", "fable", 1_000_000, 128_000),
  model("claude-haiku-5-5", "Claude Haiku 5.5", "2026-10-07", "haiku", 1_000_000, 128_000),
  model("claude-sonnet-5-5", "Claude Sonnet 5.5", "2026-09-28", "sonnet", 1_000_000, 128_000),
  model("claude-opus-5-5", "Claude Opus 5.5", "2026-09-22", "opus", 1_000_000, 128_000),
  model("claude-haiku-4-5", "Claude Haiku 4.5", "2025-10-15", "haiku", 200_000, 64_000),
];

/* ------------------------------------------------------------------ */
/* Errors                                                              */
/* ------------------------------------------------------------------ */

/** The error type that goes with each status (platform.claude.com/docs/en/api/errors); other 4xx are invalid_request_error. */
const ERROR_TYPES: Record<number, string> = {
  400: "invalid_request_error",
  401: "authentication_error",
  402: "billing_error",
  403: "permission_error",
  404: "not_found_error",
  409: "conflict_error",
  413: "request_too_large",
  429: "rate_limit_error",
  504: "timeout_error",
  529: "overloaded_error",
};

/** Anthropic's error: { type: "error", error: { type, message }, request_id }, with the same id in the request-id header. */
function anthropicError(status: number, message: string, type = ERROR_TYPES[status] ?? (status >= 500 ? "api_error" : "invalid_request_error")) {
  const request_id = `req_${randomBase62(24)}`;
  return json({ type: "error", error: { type, message }, request_id }, status, { "request-id": request_id });
}

/* ------------------------------------------------------------------ */
/* Messages: what goes in                                              */
/* ------------------------------------------------------------------ */

/** From this API version on, a request that sends a sampling parameter is a 400 (platform.claude.com/docs/en/api/versioning). */
const SAMPLING_REMOVED_IN = "2026-10-21";
const SAMPLING = ["temperature", "top_p", "top_k"];

const isRecord = (v: unknown): v is Record<string, any> => !!v && typeof v === "object" && !Array.isArray(v);
const textBlocks = (v: unknown): unknown[] => (typeof v === "string" ? (v ? [{ type: "text", text: v }] : []) : Array.isArray(v) ? v : []);

/**
 * `messages` may carry `{ role: "system", content }` entries (SystemMessageParam in the Messages reference). The engine
 * only knows the top-level `system`, so their text is appended to it, in order, and the entries are taken out.
 */
export function foldSystemMessages(body: Record<string, any>): Record<string, any> {
  const messages = body.messages;
  if (!Array.isArray(messages) || !messages.some((m) => isRecord(m) && m.role === "system")) return body;
  const isSystem = (m: unknown) => isRecord(m) && m.role === "system";
  return { ...body, system: [...textBlocks(body.system), ...messages.filter(isSystem).flatMap((m) => textBlocks(m.content))], messages: messages.filter((m) => !isSystem(m)) };
}

/* ------------------------------------------------------------------ */
/* Messages: what comes out                                            */
/* ------------------------------------------------------------------ */

/**
 * The engine answers the fields a Message always had. Anthropic's reference lists more that are always present, null or
 * zero when they don't apply (platform.claude.com/docs/en/api/messages/create, "Returns"); they are added here, and
 * anything the engine does send wins.
 */
const fullUsage = (u: Record<string, any> | undefined) => ({
  cache_creation: { ephemeral_1h_input_tokens: 0, ephemeral_5m_input_tokens: 0 },
  cache_creation_input_tokens: 0,
  cache_read_input_tokens: 0,
  inference_geo: null,
  output_tokens_details: null,
  server_tool_use: null,
  service_tier: "standard",
  speed: "standard",
  ...u,
});
const fullBlock = (b: any) => (b?.type === "text" ? { citations: null, ...b } : b?.type === "tool_use" ? { caller: { type: "direct" }, ...b } : b);
export const fullMessage = (m: Record<string, any>) => ({ container: null, diagnostics: null, stop_details: null, ...m, content: Array.isArray(m.content) ? m.content.map(fullBlock) : m.content, usage: fullUsage(m.usage) });

/**
 * The same for a stream: message_start carries a whole Message, and message_delta's `delta` always has `stop_details`
 * and `container` (the SDKs copy them onto the message they build). Every other frame passes through untouched.
 */
function fullStream(source: ReadableStream<Uint8Array>): ReadableStream<Uint8Array> {
  const enc = new TextEncoder();
  const dec = new TextDecoder();
  let buf = "";
  const fix = (frame: string): string => {
    if (!/"type":\s*"message_(start|delta)"/.test(frame)) return frame;
    const lines = frame.split("\n");
    const at = lines.findIndex((l) => l.startsWith("data:"));
    if (at < 0) return frame;
    try {
      const ev = JSON.parse(lines[at]!.slice(5));
      if (ev.type === "message_start" && isRecord(ev.message)) ev.message = fullMessage(ev.message);
      else if (ev.type === "message_delta" && isRecord(ev.delta)) ev.delta = { container: null, stop_details: null, ...ev.delta };
      else return frame;
      lines[at] = `data: ${JSON.stringify(ev)}`;
      return lines.join("\n");
    } catch {
      return frame;
    }
  };
  return source.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, ctl) {
        buf += dec.decode(chunk, { stream: true });
        let at: number;
        while ((at = buf.indexOf("\n\n")) >= 0) {
          ctl.enqueue(enc.encode(`${fix(buf.slice(0, at))}\n\n`));
          buf = buf.slice(at + 2);
        }
      },
      flush(ctl) {
        if (buf) ctl.enqueue(enc.encode(buf));
      },
    }),
  );
}

/* ------------------------------------------------------------------ */
/* The app                                                             */
/* ------------------------------------------------------------------ */

export default defineApp({
  id: "anthropic",
  name: "Anthropic",
  path: "/anthropic",
  category: "AI",
  // Older SDKs send x-api-key; current ones (anthropic-version 2026-10-21 and later) send a Bearer token. Accept both.
  auth: [{ kind: "header", name: "x-api-key" }, { kind: "bearer" }],
  error: (status, message) => anthropicError(status, message),
  state: emulateState,
  routes: (app) => {
    /** GET /v1/models: `limit` (1 to 1000, 20 when not given) and the cursors `after_id` and `before_id`. */
    app.get("/v1/models", (c) => {
      const q = new URL(c.req.url).searchParams;
      const limit = q.get("limit") === null ? 20 : Number(q.get("limit"));
      if (!Number.isInteger(limit) || limit < 1 || limit > 1000) return anthropicError(400, "limit: must be an integer from 1 to 1000");
      const indexOf = (id: string) => ANTHROPIC_MODELS.findIndex((m) => m.id === id);
      let from = 0;
      let to = ANTHROPIC_MODELS.length;
      if (q.get("after_id") !== null) {
        const i = indexOf(q.get("after_id")!);
        from = i < 0 ? to : i + 1;
        to = Math.min(to, from + limit);
      } else if (q.get("before_id") !== null) {
        // The page just before that model, still newest first.
        const i = indexOf(q.get("before_id")!);
        to = Math.max(i, 0);
        from = Math.max(0, to - limit);
      } else to = Math.min(to, limit);
      const data = ANTHROPIC_MODELS.slice(from, to);
      // has_more looks the way the page was asked for: back with before_id, forward otherwise.
      const has_more = q.get("after_id") === null && q.get("before_id") !== null ? from > 0 : to < ANTHROPIC_MODELS.length;
      return c.json({ data, has_more, first_id: data[0]?.id ?? null, last_id: data.at(-1)?.id ?? null });
    });
    app.get("/v1/models/:id", (c) => {
      const found = ANTHROPIC_MODELS.find((m) => m.id === c.req.param("id"));
      return found ? c.json(found) : anthropicError(404, `model: ${c.req.param("id")}`);
    });

    const engine = aiEngine();
    app.post("/v1/messages", async (c) => {
      const lk = lkOf(c);
      const raw = await c.req.text();
      let body: unknown;
      try {
        body = JSON.parse(raw);
      } catch {
        body = undefined;
      }
      // Not a JSON object: the engine says so in Anthropic's words.
      if (!isRecord(body)) return engine(c, "/v1/messages", raw, c.req.raw.headers);
      const request = body;

      const version = c.req.header("anthropic-version");
      const sampling = SAMPLING.find((k) => request[k] !== undefined);
      // Versions are dates, so they compare as text.
      if (sampling && version && /^\d{4}-\d{2}-\d{2}$/.test(version) && version >= SAMPLING_REMOVED_IN) {
        lk.note({ sentence: `Anthropic refused a message that sets ${sampling}, which API version ${SAMPLING_REMOVED_IN} removed`, title: "Message", tag: "ai" });
        return anthropicError(400, `${sampling}: this parameter was removed in API version ${SAMPLING_REMOVED_IN}. Remove temperature, top_p and top_k from the request.`);
      }

      const res = await engine(c, "/v1/messages", foldSystemMessages(request), c.req.raw.headers);
      if (!res.ok) return res;
      const headers = new Headers(res.headers);
      headers.delete("content-length");
      if ((res.headers.get("content-type") ?? "").includes("event-stream")) return res.body ? new Response(fullStream(res.body), { status: res.status, headers }) : res;
      try {
        return new Response(JSON.stringify(fullMessage((await res.clone().json()) as Record<string, any>)), { status: res.status, headers });
      } catch {
        return res;
      }
    });

    mountAi(app);
  },
  describe: (req) => describeAi("anthropic", req),
  notes: [
    "GET /v1/models lists Anthropic's latest models (claude-fable-5-2, claude-haiku-5-5, claude-sonnet-5-5, claude-opus-5-5) and the still-active claude-haiku-4-5, most recently released first, with `limit`, `after_id` and `before_id` paging. Each is a full ModelInfo (type, id, display_name, created_at, lifecycle, deprecated_at, retires_at, line, max_input_tokens, max_tokens); `capabilities` is always null. GET /v1/models/{model_id} answers one; an unknown id is a 404 not_found_error. Any model id is accepted in a message, listed or not.",
    "A Message carries every field Anthropic documents as always present: container, diagnostics and stop_details are null, a text block has citations: null, a tool_use block has caller: { type: \"direct\" }, and usage has the cache counters at 0, service_tier and speed \"standard\", and inference_geo, output_tokens_details and server_tool_use null. In a stream the message in message_start has them too and message_delta's delta has stop_details and container; content blocks are streamed as Anthropic's streaming examples show them, without citations or caller.",
    "`role: \"system\"` entries in `messages` are accepted: their text is appended to the top-level `system`, so where they sat in the conversation is not kept.",
    "With `anthropic-version: 2026-10-21` or later, a request that sends temperature, top_p or top_k answers 400 invalid_request_error, as at Anthropic. On an older version (or with no version header) they are accepted and ignored.",
    "Errors are Anthropic's { type: \"error\", error: { type, message }, request_id } with a request-id header; the type follows the status (400 invalid_request_error, 401 authentication_error, 403 permission_error, 404 not_found_error, 413 request_too_large, 429 rate_limit_error, 529 overloaded_error, other 5xx api_error).",
    "Not covered: counting tokens (POST /v1/messages/count_tokens), message batches, files, and tools Anthropic runs itself (web search, code execution) answer an error.",
  ],
});
