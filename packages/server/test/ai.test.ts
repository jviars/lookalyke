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
    expect(rows("anthropic")[0]!.sentence).toMatch(/and asked to run find_client$/);
  });

  it("a request with the wrong key is refused in Anthropic's own error shape", async () => {
    const bad = new Anthropic({ apiKey: "nope", baseURL: `${srv.url}/anthropic`, maxRetries: 0 });
    await expect(bad.messages.create({ model: "claude-x", max_tokens: 8, messages: [{ role: "user", content: "hi" }] })).rejects.toMatchObject({ status: 401, error: { type: "error", error: { type: "authentication_error" } } });
  });

  it("Break things: Errors answers OpenAI's error shape, so the SDK raises the right error", async () => {
    srv.core.setBehavior(srv.sandbox.id, "openai", { mode: "errors", errorStatus: 429 });
    const client = new OpenAI({ apiKey: srv.sandbox.secretKey, baseURL: `${srv.url}/openai/v1`, maxRetries: 0 });
    await expect(client.chat.completions.create({ model: "gpt-x", messages: [{ role: "user", content: "hi" }] })).rejects.toBeInstanceOf(OpenAI.RateLimitError);
    srv.core.setBehavior(srv.sandbox.id, "openai", { mode: "normal" });
  });
});
