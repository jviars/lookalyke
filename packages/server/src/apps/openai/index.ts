import { defineApp, json } from "../../define-app.js";
import { emulateState } from "../../emulate-adapter.js";
import { describeAi, mountAi } from "../ai-shared.js";

// OpenAI's own model ids (the ones Crewtavo prefers first, then older ones). The shared engine lists every model it has
// seen, Claude and Gemini included, so OpenAI's list is its own.
export const OPENAI_MODELS = ["gpt-6.1-sol", "gpt-6-astra", "gpt-6.1-terra", "gpt-6-luna", "gpt-5-mini", "text-embedding-3-small"];

/**
 * OpenAI: Responses, Chat Completions, Embeddings, Images, Models, with streaming, tool calls, structured output,
 * refusals and injected errors, all answered by emulate's AI engine (see ai-shared.ts). Point the SDK's base URL at
 * `<address>/openai/v1`. Models lists OpenAI's own ids (OPENAI_MODELS), not every model the shared engine has seen.
 */
export default defineApp({
  id: "openai",
  name: "OpenAI",
  path: "/openai",
  category: "AI",
  auth: [{ kind: "bearer" }],
  error: (status, message) => json({ error: { message, type: status === 401 ? "invalid_request_error" : status === 429 ? "rate_limit_error" : "server_error", param: null, code: status === 401 ? "invalid_api_key" : null } }, status),
  state: emulateState,
  routes: (app) => {
    app.get("/v1/models", (c) =>
      c.json({ object: "list", data: OPENAI_MODELS.map((id, i) => ({ id, object: "model", created: 1_790_000_000 - i * 86_400, owned_by: "openai" })) }),
    );
    app.get("/v1/models/:id", (c) => {
      const id = c.req.param("id");
      if (!OPENAI_MODELS.includes(id)) return c.json({ error: { message: `The model '${id}' does not exist or you do not have access to it.`, type: "invalid_request_error", param: null, code: "model_not_found" } }, 404);
      return c.json({ id, object: "model", created: 1_790_000_000 - OPENAI_MODELS.indexOf(id) * 86_400, owned_by: "openai" });
    });
    mountAi(app);
  },
  describe: (req) => describeAi("openai", req),
  notes: ["GET /v1/models lists OpenAI's own model ids (gpt-6.1-sol first), never a Claude or Gemini model the shared engine has seen."],
});
