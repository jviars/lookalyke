import { defineApp, json } from "../../define-app.js";
import { emulateState } from "../../emulate-adapter.js";
import { describeAi, mountAi } from "../ai-shared.js";

/**
 * OpenAI: Responses, Chat Completions, Embeddings, Images, Models, with streaming, tool calls, structured output,
 * refusals and injected errors, all answered by emulate's AI engine (see ai-shared.ts). Point the SDK's base URL at
 * `<address>/openai/v1`.
 */
export default defineApp({
  id: "openai",
  name: "OpenAI",
  path: "/openai",
  category: "AI",
  auth: [{ kind: "bearer" }],
  error: (status, message) => json({ error: { message, type: status === 401 ? "invalid_request_error" : status === 429 ? "rate_limit_error" : "server_error", param: null, code: status === 401 ? "invalid_api_key" : null } }, status),
  state: emulateState,
  routes: mountAi,
  describe: (req) => describeAi("openai", req),
});
