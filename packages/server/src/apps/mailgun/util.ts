/** Mailgun's answers: errors are `{ message }`; a refused key and an unknown path have bodies of their own (see below). */
import { json, lkOf, type FakeContext } from "../../define-app.js";
import { findDomain, type MailgunState, type MgDomain } from "./state.js";

export const problemBody = (c: { json: (body: unknown, status?: any) => Response }, status: number, message: string) => c.json({ message }, status);

/**
 * Mailgun's 401. The body depends on which of its services the path belongs to (seen at api.mailgun.net with a key that
 * isn't one, and with none):
 *   - sending and stored messages (`/v3/:domain/messages`, `messages.mime`, `/v3/domains/:domain/messages/:key`): the plain
 *     word `Forbidden`, as text;
 *   - a domain's events, stats and suppression lists (`/v3/:domain/events`, `/stats/total`, `/bounces`, `/complaints`,
 *     `/unsubscribes`, `/whitelists`): `{"Error":"unauthorized"}`;
 *   - everything else (domains, webhooks, routes, account stats, validation, logs): `{"message":"Invalid private key"}`
 *     for a wrong key, and `{"Error":"unauthorized"}` when there is no Authorization header at all.
 * All of them carry `WWW-Authenticate: Basic realm="MG API"`.
 */
export function unauthorized(path: string, hasAuthorization: boolean): Response {
  const headers = { "www-authenticate": 'Basic realm="MG API"' };
  if (/^\/v3\/[^/]+\/messages(\.mime)?$/.test(path) || /^\/v3\/domains\/[^/]+\/messages\/[^/]+$/.test(path)) return new Response("Forbidden", { status: 401, headers: { ...headers, "content-type": "text/plain; charset=utf-8" } });
  if (!hasAuthorization || /^\/v3\/(?!domains\/)[^/]+\/(events|bounces|complaints|unsubscribes|whitelists|stats\/total)(\/|$)/.test(path)) return json({ Error: "unauthorized" }, 401, headers);
  return json({ message: "Invalid private key" }, 401, headers);
}

/** The path inside the fake (`/v3/domains`), from a request's address (`/mailgun/v3/domains`). */
export const pathOf = (c: { req: { url: string } }) => new URL(c.req.url).pathname.replace(/^\/mailgun(?=\/|$)/, "") || "/";

/** Errors from the pipeline itself (a wrong key, a turned-off app, Break things), in Mailgun's format. */
export function pipelineError(status: number, message: string, c?: { req: { url: string; header(name: string): string | undefined } }): Response {
  if (status === 401) return unauthorized(c ? pathOf(c) : "/", !!c?.req.header("authorization"));
  return json({ message }, status);
}

/** A path Mailgun doesn't have: its router's own plain-text answer, not a JSON error. */
export const noSuchPath = () => new Response("404 page not found\n", { status: 404, headers: { "content-type": "text/plain; charset=utf-8", "x-content-type-options": "nosniff" } });

/** The domain named in the path, or Mailgun's 404 for it. */
export function domainOr404(c: FakeContext, name: string): { domain: MgDomain } | { response: Response } {
  const lk = lkOf<MailgunState>(c);
  const domain = findDomain(lk.state, decodeURIComponent(name));
  if (domain) return { domain };
  lk.note({ sentence: `Mailgun has no domain ${name}, so it answered 404`, why: { text: `Nothing was created for ${name} yet. Sending a message through a domain makes it, or create it with POST /v4/domains.`, linkLabel: "Open the test inbox", to: "/services/mailgun" } });
  return { response: c.json({ message: "Domain not found" }, 404) };
}

/** `a`, `[a, b]`, or nothing: as a list. */
export const asArray = (v: unknown): string[] => (Array.isArray(v) ? v.map(String) : v === undefined || v === null ? [] : [String(v)]);

/** The fields of a request, whatever it was sent as: JSON, urlencoded or multipart. Repeated fields become lists. */
export async function fieldsOf(c: FakeContext): Promise<Record<string, string[]>> {
  const out: Record<string, string[]> = {};
  const ct = (c.req.header("content-type") ?? "").toLowerCase();
  if (ct.includes("json")) {
    try {
      const v = await c.req.json();
      if (Array.isArray(v)) return { __array: [JSON.stringify(v)] };
      for (const [k, val] of Object.entries(v ?? {})) out[k] = asArray(val);
    } catch {
      /* empty */
    }
    return out;
  }
  try {
    const f = await c.req.formData();
    for (const [k, v] of f.entries()) (out[k] ??= []).push(typeof v === "string" ? v : v.name);
  } catch {
    /* empty */
  }
  return out;
}

/** Page through a list the way Mailgun's suppression lists do: `page=first|last|next|previous` and the `address` to go from. */
export function pageByAddress<T extends { address: string }>(items: T[], params: URLSearchParams, limit: number): { slice: T[]; page: string } {
  const sorted = [...items].sort((a, b) => a.address.localeCompare(b.address));
  const page = params.get("page") ?? "first";
  const from = params.get("address")?.toLowerCase();
  if (page === "last") return { slice: sorted.slice(Math.max(0, sorted.length - limit)), page };
  if (page === "next" && from) return { slice: sorted.filter((x) => x.address.toLowerCase() > from).slice(0, limit), page };
  if (page === "previous" && from) {
    const before = sorted.filter((x) => x.address.toLowerCase() < from);
    return { slice: before.slice(Math.max(0, before.length - limit)), page };
  }
  return { slice: sorted.slice(0, limit), page };
}
