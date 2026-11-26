/**
 * Plain-English Activity lines for Cloudflare. Writes (a record added, a domain removed) say what they did from the
 * route itself (`lk.note`); this covers the reads, every failure, and anything the fake doesn't have.
 */
import type { Lk, Note } from "../../define-app.js";
import { qualify } from "./dns.js";
import { article, type CfState } from "./state.js";

const SAVED = { linkLabel: "See what Cloudflare saved", to: "/services/cloudflare" };
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

function parse(text: string | null): any {
  try {
    return text ? JSON.parse(text) : null;
  } catch {
    return null;
  }
}

/** The most specific message in a Cloudflare error body (the wrapped one when there is one). */
export function errorMessage(body: any): { code: number | null; message: string } {
  const e = body?.errors?.[0];
  const inner = e?.error_chain?.[0] ?? e;
  return { code: typeof inner?.code === "number" ? inner.code : null, message: String(inner?.message ?? "Cloudflare answered with an error") };
}

export function describeCloudflare(req: { method: string; path: string; status: number; query: URLSearchParams; body: string | null; response: string | null; lk: Lk<CfState> }): Note | void {
  const { method, status, query, lk } = req;
  const path = req.path.replace(/^\/client\/v4/, "").replace(/\/+$/, "") || "/";
  const res = parse(req.response);
  const sent = parse(req.body) ?? {};
  const seg = path.split("/").filter(Boolean);
  const state = lk.state;
  const zone = seg[0] === "zones" && seg[1] ? state.zones.find((z) => z.id === seg[1]) : undefined;
  const zoneName = zone?.name ?? res?.result?.zone_name ?? (seg[1] ? `${seg[1].slice(0, 8)}\u2026` : "a domain");

  /* ----- failures ----- */
  if (status >= 400) {
    const { code, message } = errorMessage(res);
    const why = (text: string, to = SAVED) => ({ text, ...to });
    if (code === 10404 || code === 7003) {
      return { sentence: `Your app asked Cloudflare for something this fake doesn't have (${method} ${req.path})`, title: "Unknown Cloudflare request", attention: true, why: why(code === 7003 ? "The id in the address is not shaped like a Cloudflare id (32 letters and numbers)." : "Lookalyke's Cloudflare covers zones, DNS records, cache purge, zone settings and token checks.", SAVED) };
    }
    if (code === 10000 && seg[0] === "zones" && seg[1]) {
      return { sentence: `Cloudflare turned the request away: it doesn't know zone ${seg[1].slice(0, 8)}\u2026`, title: "Unknown zone", why: why("Cloudflare answers \u201cAuthentication error\u201d for a zone id it can't find, just like the real one. Add the domain first, or use an id from the saved data.") };
    }
    if (code === 81044) return { sentence: `Cloudflare couldn't find that DNS record in ${zoneName}`, title: "Unknown DNS record", why: why("No record with that id exists in this domain.") };
    if (seg[2] === "dns_records" && (method === "POST" || method === "PUT" || method === "PATCH")) {
      const what = `${sent.type ? `${article(String(sent.type).toUpperCase())} ${String(sent.type).toUpperCase()}` : "a"} record`;
      const name = sent.name ? (zone ? qualify(String(sent.name), zone.name) : String(sent.name)) : "";
      const verb = method === "POST" ? "add" : "change";
      return { sentence: `Cloudflare turned down a request to ${verb} ${what}${name ? ` for ${name}` : ""} in ${zoneName}`, title: method === "POST" ? "Add DNS record (turned down)" : "Change DNS record (turned down)", why: why(message) };
    }
    if (seg[0] === "zones" && !seg[1] && method === "POST") return { sentence: `Cloudflare turned down adding ${sent.name ? `domain ${sent.name}` : "a domain"}`, title: "Add domain (turned down)", why: why(message) };
    if (seg[2] === "purge_cache") return { sentence: `Cloudflare turned down a cache purge for ${zoneName}`, title: "Purge cache (turned down)", why: why(message) };
    if (seg[2] === "settings") return { sentence: `Cloudflare turned down a zone setting change for ${zoneName}`, title: "Zone setting (turned down)", why: why(message) };
    return { sentence: `Cloudflare turned down a request (${status}): ${message}`, why: why(message) };
  }

  /* ----- reads (writes are described by their own routes) ----- */
  const filters = (...names: string[]) => names.map((n) => (query.get(n) ? `${n} ${query.get(n)}` : "")).filter(Boolean);
  if (path === "/user/tokens/verify") return { sentence: "Checked that the Cloudflare API token works", title: "Verify token" };
  if (path === "/user") return { sentence: "Looked up the signed-in Cloudflare user", title: "Read user" };
  if (path === "/accounts") return { sentence: `Listed the ${plural(Array.isArray(res?.result) ? res.result.length : 1, "Cloudflare account")}`, title: "List accounts" };
  if (seg[0] === "accounts" && seg[1]) return { sentence: `Read Cloudflare account ${res?.result?.name ?? ""}`.trim(), title: "Read account" };
  if (path === "/zones" && method === "GET") {
    const n = Array.isArray(res?.result) ? res.result.length : 0;
    const wanted = query.get("name");
    if (wanted) return { sentence: n ? `Looked up domain ${wanted} on Cloudflare and found it` : `Looked up domain ${wanted} on Cloudflare: it isn't there`, title: "Look up domain" };
    const f = filters("status");
    if ((res?.result_info?.page ?? 1) > 1) return { sentence: `Read page ${res.result_info.page} of the domains on Cloudflare${res?.result?.length ? "" : " (nothing more)"}`, title: "List domains" };
    return { sentence: `Listed ${plural(res?.result_info?.total_count ?? n, "domain")} on Cloudflare${f.length ? ` (${f.join(", ")})` : ""}`, title: "List domains" };
  }
  if (seg[0] === "zones" && seg.length === 2 && method === "GET") return { sentence: `Read domain ${res?.result?.name ?? zoneName} on Cloudflare (${res?.result?.status ?? "unknown"})`, title: "Read domain" };
  if (seg[2] === "dns_records" && seg.length === 3 && method === "GET") {
    const n = res?.result_info?.total_count ?? (Array.isArray(res?.result) ? res.result.length : 0);
    const type = query.get("type");
    const name = query.get("name") ?? query.get("name.exact");
    const bits = [type ? `${type} ` : "", name ? ` named ${name}` : ""];
    if ((res?.result_info?.page ?? 1) > 1) return { sentence: `Read page ${res.result_info.page} of the ${bits[0]}DNS records for ${zoneName}${res?.result?.length ? "" : " (nothing more)"}`, title: "List DNS records" };
    return { sentence: `Listed ${n === 1 ? "1" : n} ${bits[0]}DNS record${n === 1 ? "" : "s"}${bits[1]} for ${zoneName}`, title: "List DNS records" };
  }
  if (seg[2] === "dns_records" && seg[3] === "export") return { sentence: `Exported the DNS records of ${zoneName} as a zone file`, title: "Export DNS records" };
  if (seg[2] === "dns_records" && seg[3] && method === "GET") {
    const r = res?.result;
    return { sentence: r ? `Read the ${r.type} record for ${r.name}` : "Read a DNS record", title: "Read DNS record" };
  }
  if (seg[2] === "settings" && method === "GET") return { sentence: seg[3] ? `Read the ${seg[3]} setting of ${zoneName}` : `Read the zone settings of ${zoneName}`, title: "Read zone settings" };
}
