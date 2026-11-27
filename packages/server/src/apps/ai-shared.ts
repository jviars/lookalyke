/**
 * OpenAI and Anthropic (and Gemini, a part of Google) are one emulator: emulate's AI service answers OpenAI Responses,
 * Chat Completions, images and audio, Anthropic Messages and Gemini's generateContent with deterministic, rule-driven
 * replies. One engine per sandbox, kept under the OpenAI app's saved state, so a rule written once applies to all three.
 *
 * What the engine does not answer, or answers short of what the vendor documents, each app adds in its own layer:
 * OpenAI's embeddings and model list, Anthropic's model list and the fields of a Message, Gemini's model list, token
 * counts and embeddings.
 */
import crypto from "node:crypto";
import { aiPlugin } from "@emulators/ai";
import { Hono } from "hono";
import type { FakeApp, FakeContext, FakeEnv, Note } from "../define-app.js";
import { mountEmulator } from "../emulate-adapter.js";

export const AI_STATE_APP = "openai";

const secs = (ms: number) => `${(ms / 1000).toFixed(1)} s`;
const parse = (s: string | null): any => {
  try {
    return s ? JSON.parse(s) : null;
  } catch {
    return null;
  }
};

export function mountAi(app: FakeApp) {
  mountEmulator(app, { plugin: aiPlugin, stateApp: AI_STATE_APP, baseUrl: (lk) => lk.publicUrl + lk.app.path });
}

/**
 * The shared engine as something a route can call with a request it has changed first (Gemini translates its dialect,
 * Anthropic folds `role: "system"` messages into `system`). It is the same engine instance `mountAi` reaches: one per
 * sandbox, under OpenAI's saved state.
 */
export function aiEngine() {
  const engine = new Hono<FakeEnv>();
  mountAi(engine);
  /** `body` is sent as JSON; a string is sent as it is (a body the route could not parse, for the engine to refuse). */
  return (c: FakeContext, path: string, body: unknown, headers: Headers | Record<string, string>) => {
    const h = new Headers(headers);
    h.delete("content-length");
    h.set("content-type", "application/json");
    return Promise.resolve(engine.fetch(new Request(`${new URL(c.req.url).origin}${path}`, { method: "POST", headers: h, body: typeof body === "string" ? body : JSON.stringify(body) }), c.env));
  };
}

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

/** About how many tokens a text is: four characters each, and at least one for anything that is not blank. */
export const approxTokens = (s: string) => (s.trim() ? Math.max(1, Math.ceil(s.length / 4)) : 0);

/** "Assistant answered in 1.2 s and asked to run find_client" */
export function describeAi(kind: "openai" | "anthropic" | "gemini", req: { method: string; path: string; status: number; body: string | null; response: string | null; tookMs: number }): Note | void {
  if (req.method !== "POST") return;
  const body = parse(req.body);
  const res = parse(req.response);
  const streaming = !!body?.stream || /stream/i.test(req.path);
  let title = "Message";
  if (/chat\/completions/.test(req.path)) title = "Chat completion";
  else if (/\/responses/.test(req.path)) title = "Response";
  else if (/embeddings/.test(req.path)) title = "Embeddings";
  else if (/\/images\/(generations|edits)$/.test(req.path)) title = "Image";
  else if (/\/audio\/speech$/.test(req.path)) title = "Speech";
  else if (/\/audio\/(transcriptions|translations)$/.test(req.path)) title = "Transcription";
  else if (/generateContent|streamGenerateContent/.test(req.path)) title = "Generate content";
  else if (/\/messages/.test(req.path)) title = "Message";
  else return;

  if (req.status >= 400) return { title, sentence: `${kind === "anthropic" ? "Anthropic" : kind === "gemini" ? "Gemini" : "OpenAI"} refused the request (${req.status})`, tag: "ai" };

  // Tool use, in whichever dialect.
  let tool: string | undefined;
  const parts = res?.content ?? res?.output ?? [];
  if (Array.isArray(parts)) tool = parts.find((p: any) => p?.type === "tool_use" || p?.type === "function_call")?.name;
  tool ??= res?.choices?.[0]?.message?.tool_calls?.[0]?.function?.name;
  tool ??= res?.candidates?.[0]?.content?.parts?.find((p: any) => p?.functionCall)?.functionCall?.name;

  const who = kind === "gemini" ? "Gemini" : "Assistant";
  const took = secs(req.tookMs);
  const made: Record<string, string> = { Embeddings: "made embeddings in", Image: "made an image in", Speech: "spoke a text in", Transcription: "wrote out a recording in" };
  const verb = made[title] ?? (streaming ? "streamed an answer in" : "answered in");
  const sentence = `${who} ${verb} ${took}${tool ? ` and asked to run ${tool}` : ""}`;
  return { sentence, title, tag: "ai" };
}
