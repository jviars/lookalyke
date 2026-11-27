import Anthropic from "@anthropic-ai/sdk";
import OpenAI from "openai";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startTestServer } from "./helpers.js";
import type { RunningServer } from "../src/index.js";

let srv: RunningServer;
let openai: OpenAI;
let anthropic: Anthropic;
beforeAll(async () => {
  srv = await startTestServer();
  openai = new OpenAI({ apiKey: srv.sandbox.secretKey, baseURL: `${srv.url}/openai/v1` });
  anthropic = new Anthropic({ apiKey: srv.sandbox.secretKey, baseURL: `${srv.url}/anthropic` });
});
afterAll(() => srv.stop());

const rows = (appId: string) => srv.core.activity(srv.sandbox.id, { appId });

describe("OpenAI and Anthropic through emulate's AI engine", () => {
  it("each lists its own models: no Claude model in OpenAI's list, and Anthropic answers models.retrieve", async () => {
    await anthropic.messages.create({ model: "claude-opus-5-5", max_tokens: 8, messages: [{ role: "user", content: "hi" }] });
    const ids = (await openai.models.list()).data.map((m) => m.id);
    expect(ids).toContain("gpt-6.1-sol");
    expect(ids.some((id) => id.startsWith("claude"))).toBe(false);
    expect(await anthropic.models.retrieve("claude-opus-5-5")).toMatchObject({ type: "model", id: "claude-opus-5-5", display_name: "Claude Opus 5.5" });
    expect((await anthropic.models.list()).data.map((m) => m.id)).toContain("claude-opus-5-5");
    await expect(anthropic.models.retrieve("gpt-6.1-sol")).rejects.toBeInstanceOf(Anthropic.NotFoundError);
  });

  it("OpenAI's list is current: the GPT-6.2 models first, real release days, and the shutdown date OpenAI announced for gpt-5-mini", async () => {
    const list = await openai.models.list();
    expect(list.data.map((m) => m.id)).toEqual(["gpt-6.2-astra", "gpt-6.2-sol", "gpt-6.1-terra", "gpt-6.1-sol", "gpt-6-luna", "gpt-6-astra", "gpt-5-mini", "text-embedding-3-small"]);
    expect(list.data[0]).toEqual({ id: "gpt-6.2-astra", object: "model", created: Date.UTC(2026, 10, 17) / 1000, owned_by: "openai", shutdown_date: null });
    expect(await openai.models.retrieve("gpt-5-mini")).toMatchObject({ id: "gpt-5-mini", created: Date.UTC(2025, 7, 7) / 1000, shutdown_date: "2026-12-11" });
    const missing = await openai.models.retrieve("gpt-nope").catch((e) => e);
    expect(missing).toBeInstanceOf(OpenAI.NotFoundError);
    expect(missing.code).toBe("model_not_found");
    expect(missing.requestID).toMatch(/^req_[0-9a-f]{32}$/);
  });

  it("Anthropic's list is current, a full ModelInfo each, and pages with limit, after_id and before_id", async () => {
    const all = await anthropic.models.list();
    expect(all.data.map((m) => m.id)).toEqual(["claude-fable-5-2", "claude-haiku-5-5", "claude-sonnet-5-5", "claude-opus-5-5", "claude-haiku-4-5"]);
    expect(all.data[0]).toEqual({
      type: "model",
      id: "claude-fable-5-2",
      display_name: "Claude Fable 5.2",
      created_at: "2026-11-09T00:00:00Z",
      capabilities: null,
      lifecycle: "active",
      deprecated_at: null,
      retires_at: null,
      line: "fable",
      max_input_tokens: 1_000_000,
      max_tokens: 128_000,
    });
    expect(all.data.find((m) => m.id === "claude-opus-5-5")).toMatchObject({ created_at: "2026-09-22T00:00:00Z", line: "opus" });
    expect(all.data.find((m) => m.id === "claude-sonnet-5-5")).toMatchObject({ created_at: "2026-09-28T00:00:00Z", line: "sonnet" });
    // two at a time: the SDK follows last_id as after_id until has_more is false
    const first = await anthropic.models.list({ limit: 2 });
    expect(first.data.map((m) => m.id)).toEqual(["claude-fable-5-2", "claude-haiku-5-5"]);
    expect(first).toMatchObject({ has_more: true, first_id: "claude-fable-5-2", last_id: "claude-haiku-5-5" });
    const walked: string[] = [];
    for await (const m of anthropic.models.list({ limit: 2 })) walked.push(m.id);
    expect(walked).toEqual(all.data.map((m) => m.id));
    const before = await anthropic.models.list({ limit: 2, before_id: "claude-opus-5-5" });
    expect(before.data.map((m) => m.id)).toEqual(["claude-haiku-5-5", "claude-sonnet-5-5"]);
    expect(before.has_more).toBe(true);
    const last = await anthropic.models.list({ after_id: "claude-haiku-4-5" });
    expect(last).toMatchObject({ data: [], has_more: false, first_id: null, last_id: null });
    await expect(anthropic.models.list({ limit: 0 })).rejects.toMatchObject({ status: 400, error: { error: { type: "invalid_request_error" } } });
  });

  it("OpenAI embeddings: the SDK's default base64 form and plain floats, repeatable, in OpenAI's shape", async () => {
    const one = await openai.embeddings.create({ model: "text-embedding-3-small", input: "roof repair" });
    expect(one.object).toBe("list");
    expect(one.model).toBe("text-embedding-3-small");
    expect(one.data).toHaveLength(1);
    expect(one.data[0]).toMatchObject({ object: "embedding", index: 0 });
    expect(one.data[0]!.embedding).toHaveLength(1536);
    expect(one.usage.prompt_tokens).toBeGreaterThan(0);
    expect(one.usage.total_tokens).toBe(one.usage.prompt_tokens);
    const norm = Math.sqrt(Array.from(one.data[0]!.embedding).reduce((s, x) => s + x * x, 0));
    expect(norm).toBeCloseTo(1, 4);
    const many = await openai.embeddings.create({ model: "text-embedding-3-large", input: ["roof repair", "gutter install"], dimensions: 8, encoding_format: "float" });
    expect(many.data.map((d) => d.index)).toEqual([0, 1]);
    expect(many.data[0]!.embedding).toHaveLength(8);
    expect(many.data[0]!.embedding).not.toEqual(many.data[1]!.embedding);
    const again = await openai.embeddings.create({ model: "text-embedding-3-large", input: "roof repair", dimensions: 8, encoding_format: "float" });
    expect(again.data[0]!.embedding).toEqual(many.data[0]!.embedding);
    expect((await openai.embeddings.create({ model: "text-embedding-3-large", input: "x" })).data[0]!.embedding).toHaveLength(3072);
    // on the wire, base64 is the vector as little-endian 32-bit floats
    const raw = await fetch(`${srv.url}/openai/v1/embeddings`, { method: "POST", headers: { authorization: `Bearer ${srv.sandbox.secretKey}`, "content-type": "application/json" }, body: JSON.stringify({ model: "text-embedding-3-small", input: [[1, 2, 3]], dimensions: 4, encoding_format: "base64" }) });
    expect(raw.headers.get("x-request-id")).toMatch(/^req_[0-9a-f]{32}$/);
    const body = (await raw.json()) as any;
    expect(Buffer.from(body.data[0].embedding, "base64")).toHaveLength(16);
    expect(body.usage).toEqual({ prompt_tokens: 3, total_tokens: 3 });
    const row = rows("openai")[0]!;
    expect(row.sentence).toBe("OpenAI turned 1 text into embeddings with text-embedding-3-small");
    expect(row.title).toBe("Embeddings");
    const bad = await openai.embeddings.create({ model: "text-embedding-3-small", input: "" }).catch((e) => e);
    expect(bad).toBeInstanceOf(OpenAI.BadRequestError);
    expect(bad).toMatchObject({ type: "invalid_request_error", param: "input" });
  });

  it("OpenAI images and audio are answered by emulate's engine through the SDK, with stand-ins", async () => {
    const img = await openai.images.generate({ model: "gpt-image-1", prompt: "a red roof", size: "1024x1024" });
    // a real PNG, as base64
    expect(Buffer.from(img.data![0]!.b64_json!, "base64").subarray(1, 4).toString()).toBe("PNG");
    expect(rows("openai")[0]).toMatchObject({ title: "Image", tag: "ai" });
    expect(rows("openai")[0]!.sentence).toMatch(/^Assistant made an image in \d\.\d s$/);
    const speech = await openai.audio.speech.create({ model: "gpt-4o-mini-tts", voice: "alloy", input: "Hello there" });
    expect(speech.headers.get("content-type")).toContain("audio/");
    expect((await speech.arrayBuffer()).byteLength).toBeGreaterThan(0);
    expect(rows("openai")[0]).toMatchObject({ title: "Speech" });
    const heard = await openai.audio.transcriptions.create({ model: "gpt-4o-transcribe", file: new File([new Uint8Array(2000)], "voicemail.wav", { type: "audio/wav" }) });
    expect(heard.text).toContain("voicemail.wav");
    expect(rows("openai")[0]).toMatchObject({ title: "Transcription" });
  });

  it("the OpenAI SDK gets a chat completion and Activity says so in plain words", async () => {
    const r = await openai.chat.completions.create({ model: "gpt-x", messages: [{ role: "user", content: "hello there" }] });
    expect(r.choices[0]!.message.content).toBeTruthy();
    const row = rows("openai")[0]!;
    expect(row.sentence).toMatch(/^Assistant answered in \d\.\d s$/);
    expect(row.title).toBe("Chat completion");
    expect(row.tag).toBe("ai");
    expect(row.detail.sent).toContain("hello there");
    expect(row.detail.answered).toContain("assistant");
  });

  it("streams, and logs when the stream ends", async () => {
    const stream = await openai.chat.completions.create({ model: "gpt-x", stream: true, messages: [{ role: "user", content: "hello" }] });
    let text = "";
    for await (const chunk of stream) text += chunk.choices[0]?.delta?.content ?? "";
    expect(text.length).toBeGreaterThan(0);
    const row = rows("openai").find((r) => r.sentence.includes("streamed"))!;
    expect(row).toBeTruthy();
    expect(row.detail.answered).toContain("data:");
  });

  it("the Anthropic SDK works on the same engine, under its own path", async () => {
    const m = await anthropic.messages.create({ model: "claude-x", max_tokens: 64, messages: [{ role: "user", content: "hello there" }] });
    expect(m.content[0]!.type).toBe("text");
    const row = rows("anthropic")[0]!;
    expect(row.path).toBe("/v1/messages");
    expect(row.sentence).toMatch(/^Assistant answered in/);
  });

  it("an Anthropic Message carries every field Anthropic documents as always present", async () => {
    const m = await anthropic.messages.create({ model: "claude-opus-5-5", max_tokens: 64, messages: [{ role: "user", content: "hello there" }] });
    expect(m).toMatchObject({ type: "message", role: "assistant", model: "claude-opus-5-5", stop_reason: "end_turn", stop_sequence: null, container: null, diagnostics: null, stop_details: null });
    expect(m.id).toMatch(/^msg_/);
    expect(m.content[0]).toMatchObject({ type: "text", citations: null });
    expect(m.usage).toEqual({
      cache_creation: { ephemeral_1h_input_tokens: 0, ephemeral_5m_input_tokens: 0 },
      cache_creation_input_tokens: 0,
      cache_read_input_tokens: 0,
      inference_geo: null,
      input_tokens: expect.any(Number),
      output_tokens: expect.any(Number),
      output_tokens_details: null,
      server_tool_use: null,
      service_tier: "standard",
      speed: "standard",
    });
    expect(m.usage.input_tokens + m.usage.cache_read_input_tokens! + m.usage.cache_creation_input_tokens!).toBe(m.usage.input_tokens);
    expect(m._request_id).toMatch(/^req_/);
  });

  it("an Anthropic stream starts with a whole Message, and the SDK builds the same final message from it", async () => {
    const stream = anthropic.messages.stream({ model: "claude-opus-5-5", max_tokens: 64, messages: [{ role: "user", content: "hello there" }] });
    const events: any[] = [];
    stream.on("streamEvent", (e) => events.push(structuredClone(e))); // a copy: the SDK goes on filling the message it was handed
    const final = await stream.finalMessage();
    expect(events.map((e) => e.type)).toEqual(expect.arrayContaining(["message_start", "content_block_start", "content_block_delta", "content_block_stop", "message_delta", "message_stop"]));
    const start = events.find((e) => e.type === "message_start").message;
    expect(start).toMatchObject({ content: [], stop_reason: null, container: null, diagnostics: null, stop_details: null });
    expect(start.usage).toMatchObject({ output_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, service_tier: "standard" });
    expect(events.find((e) => e.type === "message_delta").delta).toEqual({ container: null, stop_details: null, stop_reason: "end_turn", stop_sequence: null });
    expect(final).toMatchObject({ stop_reason: "end_turn", container: null, stop_details: null });
    expect(final.content[0]).toMatchObject({ type: "text", text: expect.stringContaining("hello there") });
    expect(final.usage.output_tokens).toBeGreaterThan(0);
    expect(final.usage.cache_read_input_tokens).toBe(0);
  });

  it("Anthropic takes role: \"system\" messages, folding them into the system prompt", async () => {
    const m = await anthropic.messages.create({
      model: "claude-opus-5-5",
      max_tokens: 64,
      system: "You help a roofing crew.",
      messages: [
        { role: "system", content: "Answer in one line." },
        { role: "user", content: "what is on today" },
        { role: "system", content: [{ type: "text", text: "Prices are in dollars." }] },
      ],
    });
    expect(m.content[0]).toMatchObject({ type: "text", text: expect.stringContaining("what is on today") });
    const sent = JSON.parse(rows("anthropic")[0]!.detail.sent!);
    expect(sent.messages.map((x: any) => x.role)).toEqual(["system", "user", "system"]); // Activity shows what the app sent
    // the engine saw one system prompt with all three texts, and only the user turn as a message
    const calls = (await (await fetch(`${srv.url}/openai/_ai/calls`, { headers: { authorization: `Bearer ${srv.sandbox.secretKey}` } })).json()) as any[];
    const call = calls.at(-1);
    expect(call.messages.map((x: any) => x.role)).toEqual(["system", "user"]);
    expect(call.messages[0].parts.map((p: any) => p.text)).toEqual(["You help a roofing crew.", "Answer in one line.", "Prices are in dollars."]);
  });

  it("Anthropic refuses temperature, top_p and top_k from API version 2026-10-21 on, and takes them on an older version", async () => {
    // the SDK sends anthropic-version: 2026-10-21, and its types no longer have the three parameters
    const err = await anthropic.messages.create({ model: "claude-opus-5-5", max_tokens: 8, temperature: 0.2, messages: [{ role: "user", content: "hi" }] } as any).catch((e) => e);
    expect(err).toBeInstanceOf(Anthropic.BadRequestError);
    expect(err.error).toMatchObject({ type: "error", error: { type: "invalid_request_error", message: expect.stringMatching(/^temperature: /) }, request_id: expect.stringMatching(/^req_/) });
    expect(err.requestID).toBe(err.error.request_id);
    expect(rows("anthropic")[0]!.sentence).toBe("Anthropic refused a message that sets temperature, which API version 2026-10-21 removed");
    const post = (version: string | null, extra: Record<string, unknown>) =>
      fetch(`${srv.url}/anthropic/v1/messages`, { method: "POST", headers: { "x-api-key": srv.sandbox.secretKey, "content-type": "application/json", ...(version ? { "anthropic-version": version } : {}) }, body: JSON.stringify({ model: "claude-sonnet-4-6", max_tokens: 8, messages: [{ role: "user", content: "hi" }], ...extra }) });
    expect((await post("2026-10-21", { top_k: 40 })).status).toBe(400);
    expect((await post("2026-10-21", { top_p: 1 })).status).toBe(400);
    expect((await post("2023-06-01", { temperature: 0.2, top_p: 0.9, top_k: 40 })).status).toBe(200);
    expect((await post("2026-10-21", {})).status).toBe(200);
  });

  it("a rule written once answers both (tool use shows in the sentence)", async () => {
    const lk = srv.core.store.getSandbox(srv.sandbox.id)!;
    const doc = srv.core.doc(lk, srv.core.apps.get("openai")!);
    // The engine's rules live in emulate's store; seed one the way emulate's own config does.
    const { seedFromConfig } = await import("@emulators/ai");
    const { createServer } = await import("@emulators/core");
    const { aiPlugin } = await import("@emulators/ai");
    const probe = createServer(aiPlugin, { baseUrl: "http://x" } as any);
    probe.store.restore(doc.state.emulate.snapshot);
    seedFromConfig(probe.store, "http://x", { rules: [{ id: "find", match: { textContains: "find the client", tool: "find_client", hasToolResult: false }, reply: [{ type: "tool_call", name: "find_client", arguments: { name: "Dana" } }] }] });
    doc.state.emulate = { rev: "rules1", snapshot: probe.store.snapshot() };
    srv.core.persist(lk.id, "openai", doc);
    const m = await anthropic.messages.create({
      model: "claude-x",
      max_tokens: 64,
      messages: [{ role: "user", content: "please find the client" }],
      tools: [{ name: "find_client", description: "Look up a client", input_schema: { type: "object", properties: { name: { type: "string" } } } }],
    });
    expect(m.content.some((p) => p.type === "tool_use")).toBe(true);
    // a tool_use block says who called it: the model, directly
    expect(m.content.find((p) => p.type === "tool_use")).toMatchObject({ name: "find_client", input: { name: "Dana" }, caller: { type: "direct" } });
    expect(m.stop_reason).toBe("tool_use");
    expect(rows("anthropic")[0]!.sentence).toMatch(/and asked to run find_client$/);
  });

  it("a request with the wrong key is refused in Anthropic's own error shape", async () => {
    const bad = new Anthropic({ apiKey: "nope", baseURL: `${srv.url}/anthropic`, maxRetries: 0 });
    const err = await bad.messages.create({ model: "claude-x", max_tokens: 8, messages: [{ role: "user", content: "hi" }] }).catch((e) => e);
    expect(err).toMatchObject({ status: 401, error: { type: "error", error: { type: "authentication_error" }, request_id: expect.stringMatching(/^req_/) } });
    // the same id is in the request-id header, which is where the SDK reads it
    expect(err.requestID).toBe(err.error.request_id);
  });

  it("Break things: Anthropic's error type follows the status, as its errors page lists them", async () => {
    const client = new Anthropic({ apiKey: srv.sandbox.secretKey, baseURL: `${srv.url}/anthropic`, maxRetries: 0 });
    const types: Record<number, string> = { 400: "invalid_request_error", 402: "billing_error", 403: "permission_error", 404: "not_found_error", 409: "conflict_error", 413: "request_too_large", 429: "rate_limit_error", 500: "api_error", 503: "api_error", 504: "timeout_error", 529: "overloaded_error" };
    try {
      for (const [status, type] of Object.entries(types)) {
        srv.core.setBehavior(srv.sandbox.id, "anthropic", { mode: "errors", errorStatus: Number(status) });
        const err = await client.messages.create({ model: "claude-x", max_tokens: 8, messages: [{ role: "user", content: "hi" }] }).catch((e) => e);
        expect(err.status).toBe(Number(status));
        expect(err.error).toMatchObject({ type: "error", error: { type }, request_id: expect.stringMatching(/^req_/) });
      }
    } finally {
      srv.core.setBehavior(srv.sandbox.id, "anthropic", { mode: "normal" });
    }
  });

  it("OpenAI's error type and code follow the status and the key", async () => {
    const post = (headers: Record<string, string>) => fetch(`${srv.url}/openai/v1/chat/completions`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify({ model: "gpt-x", messages: [{ role: "user", content: "hi" }] }) });
    // no key: no code; a key OpenAI doesn't know: invalid_api_key
    const none = await post({});
    expect(none.status).toBe(401);
    expect(none.headers.get("x-request-id")).toMatch(/^req_[0-9a-f]{32}$/);
    expect(((await none.json()) as any).error).toMatchObject({ type: "invalid_request_error", param: null, code: null });
    expect(((await (await post({ authorization: "Bearer sk-nope" })).json()) as any).error).toMatchObject({ type: "invalid_request_error", code: "invalid_api_key" });
    const client = new OpenAI({ apiKey: srv.sandbox.secretKey, baseURL: `${srv.url}/openai/v1`, maxRetries: 0 });
    const expected: Record<number, [string, string | null]> = { 400: ["invalid_request_error", null], 403: ["invalid_request_error", null], 404: ["invalid_request_error", null], 429: ["rate_limit_error", null], 500: ["server_error", null], 503: ["service_unavailable_error", "server_is_overloaded"] };
    try {
      for (const [status, [type, code]] of Object.entries(expected)) {
        srv.core.setBehavior(srv.sandbox.id, "openai", { mode: "errors", errorStatus: Number(status) });
        const err = await client.chat.completions.create({ model: "gpt-x", messages: [{ role: "user", content: "hi" }] }).catch((e) => e);
        expect(err).toMatchObject({ status: Number(status), type, code });
        expect(err.requestID).toMatch(/^req_/);
      }
    } finally {
      srv.core.setBehavior(srv.sandbox.id, "openai", { mode: "normal" });
    }
  });

  it("Break things: Errors answers OpenAI's error shape, so the SDK raises the right error", async () => {
    srv.core.setBehavior(srv.sandbox.id, "openai", { mode: "errors", errorStatus: 429 });
    const client = new OpenAI({ apiKey: srv.sandbox.secretKey, baseURL: `${srv.url}/openai/v1`, maxRetries: 0 });
    await expect(client.chat.completions.create({ model: "gpt-x", messages: [{ role: "user", content: "hi" }] })).rejects.toBeInstanceOf(OpenAI.RateLimitError);
    srv.core.setBehavior(srv.sandbox.id, "openai", { mode: "normal" });
  });
});
