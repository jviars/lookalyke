/** Small helpers every route file uses: reading a body, finding the sandbox and the app, plain-English errors. */
import type { Context } from "hono";
import type { Auth } from "../auth.js";
import type { Core } from "../core.js";
import type { AppDefinition, SeedInfo } from "../define-app.js";
import { HttpError, notFound } from "../errors.js";
import type { SandboxRow } from "../store.js";

export interface Deps {
  core: Core;
  auth: Auth;
}

const clip = (s: string, n = 40) => (s.length > n ? `${s.slice(0, n)}\u2026` : s);

/** The JSON body as an object. An empty body is an empty object; anything else that is not an object is refused. */
export async function bodyOf(c: Context): Promise<Record<string, unknown>> {
  const text = await c.req.text();
  if (!text.trim()) return {};
  let v: unknown;
  try {
    v = JSON.parse(text);
  } catch {
    throw new HttpError(400, "That request wasn't valid JSON.");
  }
  if (!v || typeof v !== "object" || Array.isArray(v)) throw new HttpError(400, "Send a JSON object.");
  return v as Record<string, unknown>;
}

/** An optional string field, trimmed, with a length limit. `undefined` when it was not sent. */
export function optStr(b: Record<string, unknown>, key: string, o: { max?: number; label?: string } = {}): string | undefined {
  const v = b[key];
  if (v === undefined) return undefined;
  const label = o.label ?? key;
  if (typeof v !== "string") throw new HttpError(400, `${label} has to be text.`);
  const t = v.trim();
  if (t.length > (o.max ?? 200)) throw new HttpError(400, `${label} is too long. Use ${o.max ?? 200} characters or fewer.`);
  return t;
}

export function reqStr(b: Record<string, unknown>, key: string, o: { max?: number; label?: string } = {}): string {
  const v = optStr(b, key, o);
  if (!v) throw new HttpError(400, `${o.label ?? key} is needed.`);
  return v;
}

export function optBool(b: Record<string, unknown>, key: string, label = key): boolean | undefined {
  const v = b[key];
  if (v === undefined) return undefined;
  if (typeof v !== "boolean") throw new HttpError(400, `${label} has to be true or false.`);
  return v;
}

export function reqBool(b: Record<string, unknown>, key: string, label = key): boolean {
  const v = optBool(b, key, label);
  if (v === undefined) throw new HttpError(400, `${label} is needed (true or false).`);
  return v;
}

/**
 * The sandbox this request is about: the header, `?sandbox=`, the person's last choice, `main`, or the first one.
 * An API key for one sandbox is always about that one: naming another is refused (403), whether it exists or not.
 */
export function sandboxOf(c: Context, { core, auth }: Deps): SandboxRow {
  const asked = c.req.header("x-lookalyke-sandbox") ?? c.req.query("sandbox");
  const key = auth.resolve(c).apiKey;
  if (key?.sandboxId) {
    if (asked && asked !== key.sandboxId) throw new HttpError(403, `This API key is for the sandbox "${clip(key.sandboxId)}" only. Leave the sandbox out, or make a key for "${clip(asked)}" or for all sandboxes.`);
    const own = core.store.getSandbox(key.sandboxId);
    // Its sandbox's keys go with the sandbox, so this is only a request that raced a delete.
    if (!own) throw new HttpError(401, "That API key doesn't work. Its sandbox has been deleted.");
    return own;
  }
  if (asked) {
    const sb = core.store.getSandbox(asked);
    if (!sb) throw notFound(`There's no sandbox called "${clip(asked)}".`);
    return sb;
  }
  const last = auth.prefsOf(auth.resolve(c)).lastSandbox;
  return (last ? core.store.getSandbox(last) : null) ?? core.store.getSandbox("main") ?? core.store.listSandboxes()[0] ?? core.ensureMainSandbox();
}

/**
 * The starting data this caller may list and load. Saved starting data is a copy of a sandbox's records, so an API key
 * for one sandbox gets the built-in sets and what was saved from its own sandbox, and nothing saved from another.
 */
export function seedsFor(c: Context, { core, auth }: Deps): SeedInfo[] {
  return core.listSeeds(auth.resolve(c).apiKey?.sandboxId ?? undefined);
}

/** The app named in the path (`:id`). */
export function appOf(c: Context, { core }: Deps, param = "id"): AppDefinition<any> {
  const id = c.req.param(param) ?? "";
  const def = core.apps.get(id);
  if (!def) throw notFound(`There's no app called "${clip(id)}".`);
  return def;
}

/** Runs something an app supplied (a trigger, a phone panel). A plain Error from it becomes a 400 with its own sentence. */
export async function plain<T>(fn: () => T | Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (e: any) {
    if (e instanceof HttpError) throw e;
    throw new HttpError(400, typeof e?.message === "string" && e.message ? e.message : "That didn't work.");
  }
}

/** A trimmed web address that is http or https, or "" to clear. */
export function webAddress(v: string): string {
  if (!v) return "";
  let u: URL;
  try {
    u = new URL(v);
  } catch {
    throw new HttpError(400, "That isn't a web address. Start it with http:// or https://.");
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") throw new HttpError(400, "Webhooks go to http or https addresses only.");
  return v;
}

/** Every error is `{ error: "<plain sentence>" }`. */
export function onError(err: Error, c: Context) {
  if (err instanceof HttpError) {
    for (const [k, v] of Object.entries(err.headers)) c.header(k, v);
    return c.json({ error: err.message, ...err.extra }, err.status as 400);
  }
  console.error(`Lookalyke's dashboard API hit an unexpected error: ${err?.message ?? err}`);
  return c.json({ error: "Something went wrong inside Lookalyke. Look at its terminal for details." }, 500);
}
