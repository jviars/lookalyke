/** Mailgun's answers: errors are `{ message }`, and a refused key is the plain word `Forbidden`. */
import { json, lkOf, type FakeContext } from "../../define-app.js";
import { findDomain, type MailgunState, type MgDomain } from "./state.js";

export const problemBody = (c: { json: (body: unknown, status?: any) => Response }, status: number, message: string) => c.json({ message }, status);

/** Errors from the pipeline itself (a wrong key, a turned-off app, Break things), in Mailgun's format. */
export function pipelineError(status: number, message: string): Response {
  if (status === 401) return new Response("Forbidden", { status: 401, headers: { "content-type": "text/plain; charset=utf-8" } });
  return json({ message }, status);
}

/** The domain named in the path, or Mailgun's 404 for it. */
export function domainOr404(c: FakeContext, name: string): { domain: MgDomain } | { response: Response } {
  const lk = lkOf<MailgunState>(c);
  const domain = findDomain(lk.state, decodeURIComponent(name));
  if (domain) return { domain };
  lk.note({ sentence: `Mailgun has no domain ${name}, so it answered 404`, why: { text: `Nothing was created for ${name} yet. Sending a message through a domain makes it, or create it with POST /v4/domains.`, linkLabel: "Open the test inbox", to: "/services/mailgun" } });
  return { response: c.json({ message: `Domain not found: ${name}` }, 404) };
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
