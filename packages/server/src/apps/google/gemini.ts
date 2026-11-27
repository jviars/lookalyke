/**
 * Google > Gemini: the Gemini API (`generativelanguage.googleapis.com`) answered by Lookalyke's SHARED AI engine, the
 * one OpenAI and Anthropic use, so a reply rule written once applies to all three.
 *
 *   POST /v1beta/models/{model}:generateContent            POST ...:streamGenerateContent?alt=sse
 *   POST /v1beta/models/{model}:countTokens                POST ...:embedContent, :batchEmbedContents
 *   GET  /v1beta/models, GET /v1beta/models/{model}        (and the same under /v1 and /v1alpha)
 *
 * Generation is emulate's own: its AI engine (@emulators/ai, 0.15 and later) speaks Gemini's dialect, so
 * :generateContent and :streamGenerateContent go to it as they came and its answer goes back as it is (candidates,
 * parts, functionCall with its id and thoughtSignature, usageMetadata, SSE chunks). It is the same engine instance as
 * OpenAI's (`aiEngine`, under OpenAI's saved state). What the engine does not answer is added here: the model list,
 * token counts and embeddings.
 *
 * This is the generateContent API, which Google now calls legacy: its docs make the Interactions API
 * (POST /v1beta/interactions) the default for new work. Interactions is not answered here.
 *
 * Only the sandbox's secret key works here (x-goog-api-key or ?key=); the public key is turned away by the pipeline.
 */
import { json, lkOf, type FakeApp, type FakeContext } from "../../define-app.js";
import { aiEngine, approxTokens, describeAi, embed } from "../ai-shared.js";
import { cloudErr, curly, plural } from "./shared.js";

/* ------------------------------------------------------------------ */
/* The model catalogue                                                 */
/* ------------------------------------------------------------------ */

/**
 * The models Google serves today (aistudio.google.com/docs/models and /docs/deprecations, read 2026-11-27): Gemini 4,
 * the Gemini 3 Flash line, Gemini 2.5 Flash-Lite (not deprecated, though only for accounts that already used it) and the
 * two embedding models. Left out on purpose: Gemini 2.0 Flash and Flash-Lite (shut down 2026-06-01), text-embedding-004 (shut down
 * 2026-01-14), and Gemini 2.5 Pro and 2.5 Flash, whose requests Google routes to Gemini 3 models from 2026-12-01.
 * Any model id is still accepted in a request, listed or not.
 *
 * `supportedGenerationMethods` names only what this fake answers. Token limits are each model page's; `version` is the
 * model's major version, as the Model reference describes the field. Sampling defaults (temperature, topP, topK) are
 * given for Gemini 2.5 only: Google deprecated those parameters with Gemini 3.
 */
const chat = (id: string, name: string, description: string, version: string, sampling = false) => ({
  name: `models/${id}`,
  version,
  displayName: name,
  description,
  inputTokenLimit: 1048576,
  outputTokenLimit: 65536,
  supportedGenerationMethods: ["generateContent", "countTokens"],
  ...(sampling ? { temperature: 1, topP: 0.95, topK: 64, maxTemperature: 2 } : {}),
  thinking: true,
});
const embedding = (id: string, name: string, description: string, version: string, input: number) => ({
  name: `models/${id}`,
  version,
  displayName: name,
  description,
  inputTokenLimit: input,
  outputTokenLimit: 1,
  supportedGenerationMethods: ["embedContent", "countTokens"],
});
export const GEMINI_MODELS = [
  chat("gemini-4-carbon", "Gemini 4 Carbon", "Our strongest reasoning model, built for complex software engineering, multimodal knowledge work, scientific reasoning, and cybersecurity defense.", "4.0"),
  chat("gemini-4-neon", "Gemini 4 Neon", "Frontier-level intelligence with fast end-to-end task completion across complex software engineering, knowledge work, and science workflows.", "4.0"),
  chat("gemini-4-hydrogen", "Gemini 4 Hydrogen", "Brings cutting-edge intelligence to everyone, with speed and efficiency for everyday coding and agentic workflows.", "4.0"),
  chat("gemini-4-argon", "Gemini 4 Argon", "Our efficient Gemini 4 frontier reasoning model, with faster responses and lower token spend per turn than Gemini 4 Carbon.", "4.0"),
  chat("gemini-3.8-flash", "Gemini 3.8 Flash", "Our most intelligent Flash model, engineered for long-horizon software engineering, autonomous agents, and complex enterprise workflows.", "3.8"),
  chat("gemini-3.6-flash", "Gemini 3.6 Flash", "A previous-generation Flash model that remains available for production use.", "3.6"),
  chat("gemini-3.5-flash-lite", "Gemini 3.5 Flash-Lite", "A low-latency, cost-effective multimodal model optimized for high-throughput, low-cost execution for subagent tasks and document parsing.", "3.5"),
  chat("gemini-3.1-flash-lite", "Gemini 3.1 Flash-Lite", "A low-latency, cost-effective multimodal model optimized for high-frequency, lightweight tasks.", "3.1"),
  chat("gemini-2.5-flash-lite", "Gemini 2.5 Flash-Lite", "Our most cost-efficient multimodal model, offering the fastest performance for high-frequency, lightweight tasks.", "2.5", true),
  embedding("gemini-embedding-2", "Gemini Embedding 2", "Our first multimodal embedding model, mapping text, images, video, audio, and PDFs into a single unified embedding space.", "2", 8192),
  embedding("gemini-embedding-001", "Gemini Embedding 001", "Obtain a distributed representation of a text.", "001", 2048),
];

const knownPrefix = /^(gemini|gemma|text-embedding|embedding|imagen|veo|learnlm|aqa|chat-bison)/i;

/* ------------------------------------------------------------------ */
/* Reading a request                                                   */
/* ------------------------------------------------------------------ */

/** Gemini takes its field names in camelCase or snake_case. */
const pick = (o: any, ...keys: string[]) => {
  for (const k of keys) if (o?.[k] !== undefined) return o[k];
  return undefined;
};

/** The text of a content (or a list of parts), joined. */
const textOf = (c: any): string => {
  if (typeof c === "string") return c;
  const parts = Array.isArray(c) ? c : (c?.parts ?? []);
  return parts.map((p: any) => (typeof p === "string" ? p : (p?.text ?? ""))).join("\n");
};

/* ------------------------------------------------------------------ */
/* Embeddings and token counts                                         */
/* ------------------------------------------------------------------ */

// `embed` (a repeatable stand-in for an embedding) and `approxTokens` are shared with OpenAI: see ai-shared.ts.
/** gemini-embedding-001 and gemini-embedding-2 answer 3072 numbers unless outputDimensionality asks for fewer. */
const defaultDims = (model: string) => (/gemini-embedding/.test(model) ? 3072 : 768);

/* ------------------------------------------------------------------ */
/* Routes                                                              */
/* ------------------------------------------------------------------ */

export function geminiRoutes(app: FakeApp) {
  const engine = aiEngine();

  const modelAction = (c: FakeContext) => {
    const seg = decodeURIComponent(new URL(c.req.url).pathname.split("/models/")[1] ?? "");
    const i = seg.lastIndexOf(":");
    return { model: i >= 0 ? seg.slice(0, i) : seg, action: i >= 0 ? seg.slice(i + 1) : "" };
  };
  const badModel = (model: string) => cloudErr(404, `models/${model} is not found for API version v1beta, or is not supported for generateContent. Call ListModels to see the list of available models and their supported methods.`, { status: "NOT_FOUND", reason: "notFound" });

  app.post("/:version{v1beta|v1|v1alpha}/models/*", async (c) => {
    const lk = lkOf(c);
    const url = new URL(c.req.url);
    const { model, action } = modelAction(c);
    let body: any;
    try {
      body = await c.req.json();
    } catch {
      return cloudErr(400, "Invalid JSON payload received. Unexpected token.", { status: "INVALID_ARGUMENT" });
    }
    if (!body || typeof body !== "object" || Array.isArray(body)) return cloudErr(400, "Invalid JSON payload received. Expected an object.", { status: "INVALID_ARGUMENT" });
    const started = Date.now();

    if (action === "generateContent" || action === "streamGenerateContent") {
      if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(model)) return badModel(model);
      if (!body.contents && !pick(body, "generateContentRequest")) return cloudErr(400, "* GenerateContentRequest.contents: contents is not specified\n", { status: "INVALID_ARGUMENT" });
      const stream = action === "streamGenerateContent";
      // emulate's AI engine speaks Gemini itself (since 0.15): the request goes to it as it came.
      const res = await engine(c, `${url.pathname}${url.search}`, body, { authorization: `Bearer ${lk.sandbox.secretKey}` });
      if (!res.ok || (res.headers.get("content-type") ?? "").includes("event-stream")) return res;
      const text = await res.text();
      lk.note(describeAi("gemini", { method: "POST", path: url.pathname, status: 200, body: JSON.stringify({ stream }), response: text, tookMs: Date.now() - started }) ?? {});
      return new Response(text, { status: res.status, headers: res.headers });
    }

    if (action === "countTokens") {
      const req = body.generateContentRequest ?? body;
      const contents = Array.isArray(req.contents) ? req.contents : [];
      const total = contents.reduce((n: number, ct: any) => n + approxTokens(textOf(ct)), 0) + approxTokens(textOf(pick(req, "systemInstruction", "system_instruction")));
      lk.note({ sentence: `Gemini counted ${plural(total, "token")} for ${model}`, title: "Count tokens", tag: "ai" });
      return json({ totalTokens: total, promptTokensDetails: [{ modality: "TEXT", tokenCount: total }] });
    }

    if (action === "embedContent" || action === "batchEmbedContents") {
      const items: any[] = action === "batchEmbedContents" ? (Array.isArray(body.requests) ? body.requests : []) : [body];
      if (!items.length) return cloudErr(400, "requests: at least one request is required", { status: "INVALID_ARGUMENT" });
      const vectors = items.map((r) => {
        const dims = Number(pick(r, "outputDimensionality", "output_dimensionality")) || defaultDims(model);
        return { values: embed(textOf(r.content), Math.min(Math.max(dims, 1), 3072)) };
      });
      lk.note({ sentence: `Gemini turned ${plural(vectors.length, "text")} into embeddings in ${((Date.now() - started) / 1000).toFixed(1)} s`, title: "Embeddings", tag: "ai" });
      return json(action === "embedContent" ? { embedding: vectors[0] } : { embeddings: vectors });
    }

    return cloudErr(404, `Method models/${model}:${action} is not supported by Lookalyke's Gemini.`, { status: "NOT_FOUND", reason: "notFound" });
  });

  app.get("/:version{v1beta|v1|v1alpha}/models", (c) => {
    const lk = lkOf(c);
    const q = new URL(c.req.url).searchParams;
    const size = q.get("pageSize") === null ? 50 : Number(q.get("pageSize"));
    if (!Number.isInteger(size) || size < 0 || size > 1000) return cloudErr(400, "Invalid value at 'page_size' (TYPE_INT32), \"" + q.get("pageSize") + '"', { status: "INVALID_ARGUMENT" });
    const offset = q.get("pageToken") ? Number(Buffer.from(q.get("pageToken")!, "base64url").toString("utf8")) || 0 : 0;
    const page = GEMINI_MODELS.slice(offset, offset + (size || 50));
    lk.note({ sentence: `Listed ${plural(page.length, "Gemini model")}`, title: "List models", tag: "ai" });
    return json({ models: page, ...(offset + page.length < GEMINI_MODELS.length ? { nextPageToken: Buffer.from(String(offset + page.length)).toString("base64url") } : {}) });
  });

  app.get("/:version{v1beta|v1|v1alpha}/models/*", (c) => {
    const lk = lkOf(c);
    const { model } = modelAction(c);
    const found = GEMINI_MODELS.find((m) => m.name === `models/${model}`) ?? (knownPrefix.test(model) ? chat(model, model, "A Gemini model.", /^gemini-(\d+(?:\.\d+)?)/.exec(model)?.[1] ?? "001") : null);
    if (!found) return cloudErr(404, `models/${model} is not found for API version v1beta, or is not supported for generateContent. Call ListModels to see the list of available models and their supported methods.`, { status: "NOT_FOUND", reason: "notFound" });
    lk.note({ sentence: `Read the Gemini model ${curly(model)}`, title: "Read model", tag: "ai" });
    return json(found);
  });
}
