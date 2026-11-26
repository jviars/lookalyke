/** Filtering, ordering and paging for the list routes, with Cloudflare's query names. */
import type { Context } from "hono";
import { PROXIABLE, type CfRecord, type CfZone } from "./state.js";

export interface Page<T> {
  items: T[];
  page: number;
  perPage: number;
  total: number;
  totalPages: number;
}

export function paginate<T>(all: T[], c: Context, o: { perPage: number; min: number; max: number }): Page<T> {
  const num = (v: string | undefined, d: number) => {
    const n = v === undefined ? d : Number(v);
    return Number.isInteger(n) ? n : d;
  };
  const page = Math.max(1, num(c.req.query("page"), 1));
  const perPage = Math.min(o.max, Math.max(o.min, num(c.req.query("per_page"), o.perPage)));
  const total = all.length;
  return { items: all.slice((page - 1) * perPage, page * perPage), page, perPage, total, totalPages: Math.max(1, Math.ceil(total / perPage)) };
}

const asc = (dir: string | undefined) => (dir === "desc" ? -1 : 1);
const cmp = (a: unknown, b: unknown) => (typeof a === "number" && typeof b === "number" ? a - b : String(a).localeCompare(String(b)));

/** An operator filter on a domain name: "example.com", "contains:ple", "starts_with:ex", "ends_with:.com", "not_equal:x". */
function nameMatches(value: string, filter: string): boolean {
  const m = /^(equal|not_equal|starts_with|ends_with|contains):(.*)$/.exec(filter);
  const [op, want] = m ? [m[1]!, m[2]!.toLowerCase()] : ["equal", filter.toLowerCase()];
  const v = value.toLowerCase();
  return op === "equal" ? v === want : op === "not_equal" ? v !== want : op === "starts_with" ? v.startsWith(want) : op === "ends_with" ? v.endsWith(want) : v.includes(want);
}

export function filterZones(zones: CfZone[], q: Record<string, string>): CfZone[] {
  const checks: Array<(z: CfZone) => boolean> = [];
  if (q.name) checks.push((z) => nameMatches(z.name, q.name!));
  if (q.status) checks.push((z) => z.status === q.status);
  if (q["account.id"]) checks.push(() => true);
  if (q["account.name"]) checks.push(() => true);
  if (q.type) checks.push((z) => z.type === q.type);
  if (!checks.length) return zones;
  return zones.filter((z) => (q.match === "any" ? checks.some((f) => f(z)) : checks.every((f) => f(z))));
}

export function sortZones(zones: CfZone[], order = "name", direction?: string): CfZone[] {
  const key = (z: CfZone): unknown => (order === "status" ? z.status : z.name);
  return [...zones].sort((a, b) => cmp(key(a), key(b)) * asc(direction) || cmp(a.name, b.name));
}

/** The text filters a DNS list takes: name, content and comment, each plain (exact) or with .exact / .contains / .startswith / .endswith. */
function textChecks(q: Record<string, string>, field: string, value: (r: CfRecord) => string): Array<(r: CfRecord) => boolean> {
  const out: Array<(r: CfRecord) => boolean> = [];
  const at = (r: CfRecord) => value(r).toLowerCase();
  if (q[field] !== undefined) out.push((r) => at(r) === q[field]!.toLowerCase());
  if (q[`${field}.exact`] !== undefined) out.push((r) => at(r) === q[`${field}.exact`]!.toLowerCase());
  if (q[`${field}.contains`] !== undefined) out.push((r) => at(r).includes(q[`${field}.contains`]!.toLowerCase()));
  if (q[`${field}.startswith`] !== undefined) out.push((r) => at(r).startsWith(q[`${field}.startswith`]!.toLowerCase()));
  if (q[`${field}.endswith`] !== undefined) out.push((r) => at(r).endsWith(q[`${field}.endswith`]!.toLowerCase()));
  return out;
}

export function filterRecords(records: CfRecord[], q: Record<string, string>): CfRecord[] {
  const checks: Array<(r: CfRecord) => boolean> = [
    ...textChecks(q, "name", (r) => r.name),
    ...textChecks(q, "content", (r) => r.content),
    ...textChecks(q, "comment", (r) => r.comment ?? ""),
  ];
  if (q.type) checks.push((r) => r.type === q.type!.toUpperCase());
  if (q.proxied !== undefined) checks.push((r) => (q.proxied === "true" ? r.proxied : !r.proxied) && (q.proxied === "true" ? PROXIABLE.has(r.type) : true));
  if (q.tag) checks.push((r) => r.tags.includes(q.tag!));
  if (q.search) {
    const s = q.search.toLowerCase();
    checks.push((r) => [r.name, r.content, r.comment ?? "", ...r.tags].some((x) => x.toLowerCase().includes(s)));
  }
  if (!checks.length) return records;
  return records.filter((r) => (q.match === "any" ? checks.some((f) => f(r)) : checks.every((f) => f(r))));
}

export function sortRecords(records: CfRecord[], order = "type", direction?: string): CfRecord[] {
  const key = (r: CfRecord): unknown => (order === "name" ? r.name : order === "content" ? r.content : order === "ttl" ? r.ttl : order === "proxied" ? Number(r.proxied) : r.type);
  return [...records].sort((a, b) => cmp(key(a), key(b)) * asc(direction) || cmp(a.type, b.type) || cmp(a.name, b.name) || cmp(a.createdOn, b.createdOn));
}
