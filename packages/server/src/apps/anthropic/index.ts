import { defineApp, json } from "../../define-app.js";
import { emulateState } from "../../emulate-adapter.js";
import { describeAi, mountAi } from "../ai-shared.js";

/**
 * Anthropic: Messages (with streaming and tool use) and Models, answered by the same engine as OpenAI, so one set of
 * reply rules covers both. Point the SDK's base URL at `<address>/anthropic`. This is a different path from Quo's
 * /v1/messages because every app lives under its own prefix.
 */
// Anthropic's current models, newest first, in the shape GET /v1/models answers (claude-opus-5-5 is Crewtavo's default).
export const ANTHROPIC_MODELS = [
  { type: "model", id: "claude-opus-5-5", display_name: "Claude Opus 5.5", created_at: "2026-10-21T00:00:00Z" },
  { type: "model", id: "claude-sonnet-5-5", display_name: "Claude Sonnet 5.5", created_at: "2026-10-21T00:00:00Z" },
  { type: "model", id: "claude-haiku-4-5", display_name: "Claude Haiku 4.5", created_at: "2025-10-15T00:00:00Z" },
];

export default defineApp({
  id: "anthropic",
  name: "Anthropic",
  path: "/anthropic",
  category: "AI",
  // Older SDKs send x-api-key; current ones (anthropic-version 2026-10-21 and later) send a Bearer token. Accept both.
  auth: [{ kind: "header", name: "x-api-key" }, { kind: "bearer" }],
  error: (status, message) => json({ type: "error", error: { type: status === 401 ? "authentication_error" : status === 429 ? "rate_limit_error" : "api_error", message } }, status),
  state: emulateState,
  routes: (app) => {
    app.get("/v1/models", (c) => c.json({ data: ANTHROPIC_MODELS, has_more: false, first_id: ANTHROPIC_MODELS[0]!.id, last_id: ANTHROPIC_MODELS.at(-1)!.id }));
    app.get("/v1/models/:id", (c) => {
      const model = ANTHROPIC_MODELS.find((m) => m.id === c.req.param("id"));
      return model ? c.json(model) : c.json({ type: "error", error: { type: "not_found_error", message: `model: ${c.req.param("id")}` } }, 404);
    });
    mountAi(app);
  },
  describe: (req) => describeAi("anthropic", req),
  notes: ["GET /v1/models and GET /v1/models/{model_id} answer in Anthropic's shape (type, id, display_name, created_at); an unknown id is a 404 not_found_error."],
});
