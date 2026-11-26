/**
 * OpenAI and Anthropic (and Gemini, a part of Google) are one emulator: emulate's AI service answers OpenAI Responses
 * and Chat Completions, Anthropic Messages and Gemini generateContent with deterministic, rule-driven replies. One
 * engine per sandbox, kept under the OpenAI app's saved state, so a rule written once applies to all three.
 */
import { aiPlugin } from "@emulators/ai";
import type { FakeApp, Note } from "../define-app.js";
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

/** "Assistant answered in 1.2 s and asked to run find_client" */
export function describeAi(kind: "openai" | "anthropic" | "gemini", req: { method: string; path: string; status: number; body: string | null; response: string | null; tookMs: number }): Note | void {
  if (req.method !== "POST") return;
  const body = parse(req.body);
  const res = parse(req.response);
  const streaming = !!body?.stream || /stream/i.test(req.path);
  const model = body?.model ?? /models\/([^:/]+)/.exec(req.path)?.[1] ?? "";
  let title = "Message";
  if (/chat\/completions/.test(req.path)) title = "Chat completion";
  else if (/\/responses/.test(req.path)) title = "Response";
  else if (/embeddings/.test(req.path)) title = "Embeddings";
  else if (/images/.test(req.path)) title = "Image";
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
  const verb = streaming ? "streamed an answer in" : title === "Embeddings" ? "made embeddings in" : title === "Image" ? "made an image in" : "answered in";
  const sentence = `${who} ${verb} ${took}${tool ? ` and asked to run ${tool}` : ""}${model && !tool && kind === "gemini" ? "" : ""}`;
  return { sentence, title, tag: "ai" };
}
