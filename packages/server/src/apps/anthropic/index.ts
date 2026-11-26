import { defineApp, json } from "../../define-app.js";
import { emulateState } from "../../emulate-adapter.js";
import { describeAi, mountAi } from "../ai-shared.js";

/**
 * Anthropic: Messages (with streaming and tool use) and Models, answered by the same engine as OpenAI, so one set of
 * reply rules covers both. Point the SDK's base URL at `<address>/anthropic`. This is a different path from Quo's
 * /v1/messages because every app lives under its own prefix.
 */
export default defineApp({
  id: "anthropic",
  name: "Anthropic",
  path: "/anthropic",
  category: "AI",
  // Older SDKs send x-api-key; current ones (anthropic-version 2026-10-21 and later) send a Bearer token. Accept both.
  auth: [{ kind: "header", name: "x-api-key" }, { kind: "bearer" }],
  error: (status, message) => json({ type: "error", error: { type: status === 401 ? "authentication_error" : status === 429 ? "rate_limit_error" : "api_error", message } }, status),
  state: emulateState,
  routes: mountAi,
  describe: (req) => describeAi("anthropic", req),
});
