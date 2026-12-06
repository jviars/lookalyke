/**
 * API keys (`lk_api_...`): what a person makes in the dashboard so a script or an AI agent can drive this copy's
 * control API without a browser. Made, listed and revoked here; checked in src/auth.ts.
 *
 * What a key may do is an allowlist, checked right after the sign-in check: every route not named below answers 403
 * to a key, including routes added later, until someone adds them here on purpose (test/api-keys.test.ts walks every
 * route to keep it that way).
 */
import type { Context, Hono, MiddlewareHandler } from "hono";
import { sha256 } from "../crypto.js";
import { HttpError, notFound } from "../errors.js";
import { newApiKey } from "../ids.js";
import type { ApiKeyRow } from "../store.js";
import { bodyOf, optStr, type Deps } from "./util.js";

/** What a key for one sandbox may do, for that sandbox only (sandboxOf refuses any other). */
export const SANDBOX_KEY_ROUTES = [
  // what to paste, and a guide for the agent holding the key
  "GET /agent",
  "GET /connect",
  "GET /connect/:app",
  "GET /bootstrap", // narrowed for a key: only its own sandbox in `sandboxes`
  // apps: on/off, parts, what they say about themselves, settings and saved data
  "GET /apps",
  "GET /apps/:id",
  "PUT /apps/:id",
  "PUT /apps/:id/parts/:part",
  "GET /apps/:id/settings",
  "PUT /apps/:id/settings",
  "GET /apps/:id/data",
  // make something happen
  "GET /apps/:id/triggers",
  "POST /apps/:id/triggers/:trigger",
  // the customer's phone and the test inbox
  "GET /apps/:id/phones",
  "POST /apps/:id/phones",
  "PATCH /apps/:id/phones/:phoneId",
  "DELETE /apps/:id/phones/:phoneId",
  "POST /apps/:id/phones/:phoneId/messages",
  "POST /apps/:id/phones/:phoneId/read",
  "GET /apps/:id/inbox",
  // Break things
  "PUT /behavior/:key",
  "POST /apps/:id/bring-up",
  // starting data and reset
  "GET /seeds",
  "POST /seeds/:id/load",
  "POST /apps/:id/reset",
  "POST /reset",
  // Activity
  "GET /activity",
  "DELETE /activity",
  "POST /deliveries/:id/resend",
  "POST /activity/:id/resend",
  // webhooks of this sandbox (the allowed-hosts list is server-wide: read only)
  "PUT /apps/:id/webhook-target",
  "POST /apps/:id/webhook-secret/rotate",
  "GET /webhook-hosts",
] as const;

/** What a key for every sandbox may do on top: list sandboxes and make new ones. Deleting, renaming and rotating keys stay with people. */
export const ALL_SANDBOXES_KEY_ROUTES = [...SANDBOX_KEY_ROUTES, "GET /sandboxes", "POST /sandboxes"] as const;

const MAX_KEYS = 100;
const MAX_NAME = 60;

/** "/apps/:id/phones" -> a regex for one path segment per parameter. */
const patternOf = (path: string) => new RegExp(`^${path.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/:[A-Za-z_]\w*/g, "[^/]+")}/?$`);

/**
 * The gate. `routes` are the API's own (Hono's list for the API app, read when the first request comes, so every route
 * is in it). A path that is no route at all passes on to the 404; a real route not on the key's list is refused.
 */
export function keyGate(routes: () => Array<{ method: string; path: string }>, { auth }: Deps): MiddlewareHandler {
  let table: Array<{ id: string; method: string; re: RegExp }> | null = null;
  const scoped = new Set<string>(SANDBOX_KEY_ROUTES);
  const all = new Set<string>(ALL_SANDBOXES_KEY_ROUTES);
  return async (c, next) => {
    const caller = auth.resolve(c);
    if (caller.mode !== "apikey") return next();
    table ??= routes()
      .filter((r) => r.method !== "ALL" && !r.path.includes("*"))
      .map((r) => ({ id: `${r.method} ${r.path}`, method: r.method, re: patternOf(r.path) }));
    const path = c.req.path.replace(/^\/_lookalyke\/api/, "") || "/";
    const method = c.req.method === "HEAD" ? "GET" : c.req.method;
    const hits = table.filter((r) => r.method === method && r.re.test(path));
    if (!hits.length) return next();
    const allowed = caller.apiKey?.sandboxId ? scoped : all;
    if (!hits.some((h) => allowed.has(h.id))) throw refused(c);
    return next();
  };
}

function refused(c: Context): HttpError {
  const p = c.req.path.replace(/^\/_lookalyke\/api/, "");
  if (/^\/(sandboxes)(\/|$)/.test(p)) {
    return new HttpError(403, c.req.method === "GET" || c.req.method === "POST" ? "This API key is for one sandbox, so it can't list or make sandboxes. Make a key for all sandboxes in the dashboard." : "An API key can't rename or delete a sandbox, or change its keys. Do that in the dashboard.");
  }
  if (/^\/api-keys(\/|$)/.test(p)) return new HttpError(403, "An API key can't see or change API keys. Do that in the dashboard.");
  if (/^\/(people|invites|account)(\/|$)/.test(p)) return new HttpError(403, "An API key can't see or change people, invites or accounts. Do that in the dashboard.");
  return new HttpError(403, "An API key can't do that. Ask a person to do it in the dashboard.");
}

export interface ApiKeyDto {
  id: string;
  name: string;
  /** The sandbox's id, or null for every sandbox. */
  sandbox: string | null;
  /** "lk_api_abcd…wxyz": enough to tell keys apart, never enough to use one. */
  hint: string;
  createdAt: number;
  createdBy: string;
  lastUsedAt: number | null;
}

export function mountApiKeys(api: Hono, { core, auth }: Deps) {
  const store = core.store;
  const dto = (k: ApiKeyRow): ApiKeyDto => ({ id: k.id, name: k.name, sandbox: k.sandboxId, hint: `lk_api_${k.hint.slice(0, 4)}…${k.hint.slice(4)}`, createdAt: k.createdAt, createdBy: auth.creatorLabel(k.createdBy), lastUsedAt: k.lastUsedAt });

  api.get("/api-keys", (c) => c.json(store.listApiKeys().map(dto)));

  // The key itself is in this answer and nowhere else, ever: only its hash is kept.
  api.post("/api-keys", async (c) => {
    const b = await bodyOf(c);
    const name = optStr(b, "name", { max: MAX_NAME, label: "The name" });
    if (!name) throw new HttpError(400, "Give the key a name, like “Claude on my laptop”.");
    let sandbox: string | null;
    if (b.sandbox === null) sandbox = null;
    else if (b.sandbox === undefined) throw new HttpError(400, "Say which sandbox the key is for, or null for all sandboxes.");
    else if (typeof b.sandbox !== "string") throw new HttpError(400, "sandbox has to be a sandbox's id, or null for all sandboxes.");
    else {
      sandbox = b.sandbox;
      if (!store.getSandbox(sandbox)) throw notFound(`There's no sandbox called "${sandbox.slice(0, 40)}".`);
    }
    if (store.countApiKeys() >= MAX_KEYS) throw new HttpError(400, `There are already ${MAX_KEYS} API keys. Revoke some you don't use first.`);
    const key = newApiKey();
    const random = key.slice("lk_api_".length);
    const row = store.createApiKey({ name, keyHash: sha256(key), hint: `${random.slice(0, 4)}${random.slice(-4)}`, sandboxId: sandbox, createdBy: auth.creatorOf(auth.resolve(c)) });
    core.hub.changedAll("apikeys");
    return c.json({ ...dto(row), key }, 201);
  });

  // Revoking takes effect on the next request: every request looks its key up.
  api.delete("/api-keys/:id", (c) => {
    if (!store.deleteApiKey(c.req.param("id"))) throw notFound("That API key doesn't exist any more.");
    core.hub.changedAll("apikeys");
    return c.json({ ok: true });
  });
}
