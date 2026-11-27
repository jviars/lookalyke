/**
 * DNS records: reading what an app sent, checking it the way Cloudflare does, and the rules about which records may
 * share a name. Errors are Cloudflare's: a status and a list of { code, message } (a validation problem is wrapped in
 * 1004 "DNS Validation Error" with the specific one in `error_chain`).
 */
import { isIPv4, isIPv6 } from "node:net";
import { randomHex } from "../../ids.js";
import { PROXIABLE, recordsOf, type CfRecord, type CfState, type CfZone } from "./state.js";

export interface CfErrItem {
  code: number;
  message: string;
  error_chain?: CfErrItem[];
}

export class CfError extends Error {
  constructor(
    public status: number,
    public errors: CfErrItem[],
  ) {
    super(errors[0]?.message ?? "Cloudflare error");
  }
}

/** A 400 with one specific problem. */
export const bad = (code: number, message: string, status = 400) => new CfError(status, [{ code, message }]);
/** A DNS validation problem: 1004 wrapping the specific code. */
export const invalid = (code: number, message: string) => new CfError(400, [{ code: 1004, message: "DNS Validation Error", error_chain: [{ code, message }] }]);

export const RECORD_TYPES = ["A", "AAAA", "CNAME", "TXT", "MX", "NS", "SRV", "CAA", "PTR", "HTTPS", "SVCB", "DS", "TLSA", "SSHFP", "SMIMEA", "CERT", "DNSKEY", "LOC", "NAPTR", "OPENPGPKEY", "URI"];

const LABEL = "[a-z0-9_*]([a-z0-9_*-]{0,61}[a-z0-9_*])?";
const HOSTNAME = new RegExp(`^${LABEL}(\\.${LABEL})*$`);
export const isHostname = (s: string) => s.length > 0 && s.length <= 253 && HOSTNAME.test(s);

/** fe80::0:0:1 -> fe80::1 (Cloudflare keeps IPv6 in its short form). */
const shortIPv6 = (s: string) => {
  try {
    return new URL(`http://[${s}]/`).hostname.replace(/^\[|\]$/g, "");
  } catch {
    return s;
  }
};

/** "crew" -> crew.maplecrew.example; "@" and "" -> the zone itself; a name already inside the zone is kept. */
export function qualify(name: string, zone: string): string {
  let n = name.trim().toLowerCase().replace(/\.$/, "");
  if (n === "@" || n === "") return zone;
  if (n === zone || n.endsWith(`.${zone}`)) return n;
  return `${n}.${zone}`;
}

export interface RecordInput {
  type?: unknown;
  name?: unknown;
  content?: unknown;
  proxied?: unknown;
  ttl?: unknown;
  priority?: unknown;
  data?: unknown;
  comment?: unknown;
  tags?: unknown;
}

type Fields = Pick<CfRecord, "type" | "name" | "content" | "proxied" | "ttl" | "priority" | "data" | "comment" | "tags">;

const str = (v: unknown) => (typeof v === "string" ? v : v === undefined || v === null ? "" : String(v));
const int = (v: unknown): number | null => {
  const n = typeof v === "number" ? v : typeof v === "string" && v.trim() !== "" ? Number(v) : NaN;
  return Number.isInteger(n) ? n : null;
};

/**
 * Work out a record's fields from what the app sent. `base` is the record being changed (PATCH keeps what is not
 * sent; PUT and POST start from the defaults).
 */
export function readRecord(input: RecordInput, zone: CfZone, mode: "create" | "patch" | "put", base?: CfRecord): Fields {
  const keep = mode === "patch" ? base : undefined;
  const type = (input.type !== undefined ? str(input.type) : (keep?.type ?? "")).toUpperCase();
  if (!type) throw invalid(9002, "Missing required field: type");
  if (!RECORD_TYPES.includes(type)) throw invalid(9002, `Invalid record type: ${type}`);

  const rawName = input.name !== undefined ? str(input.name) : keep?.name;
  if (rawName === undefined || (input.name !== undefined && rawName.trim() === "")) throw invalid(9003, "Missing required field: name");
  const name = qualify(rawName, zone.name);
  if (!isHostname(name) || name.split(".").some((l) => l.length > 63)) throw invalid(9003, `Invalid record name: ${rawName}`);

  // data (SRV, CAA) and content: either may carry the record's value
  let data: Record<string, unknown> | undefined = keep && keep.type === type ? keep.data : undefined;
  if (input.data !== undefined) {
    if (!input.data || typeof input.data !== "object" || Array.isArray(input.data)) throw invalid(9004, "Invalid data: must be an object");
    data = input.data as Record<string, unknown>;
  }
  let content = input.content !== undefined ? str(input.content) : keep && keep.type === type && input.data === undefined ? keep.content : "";
  let priority: number | undefined = keep && keep.type === type ? keep.priority : undefined;
  if (input.priority !== undefined) {
    const p = int(input.priority);
    if (p === null || p < 0 || p > 65535) throw invalid(9013, "Invalid priority: must be a whole number between 0 and 65535");
    priority = p;
  }

  if (type === "SRV") {
    if (data) {
      const pr = int(data.priority);
      const w = int(data.weight);
      const port = int(data.port);
      const target = str(data.target).toLowerCase().replace(/\.$/, "");
      if (pr === null || w === null || port === null || !target) throw invalid(9009, "SRV data needs priority, weight, port and target");
      if (target !== "." && !isHostname(target)) throw invalid(9007, "Content for SRV record is invalid. Target must be a valid hostname");
      priority = pr;
      data = { priority: pr, weight: w, port, target };
      content = `${w} ${port} ${target}`;
    } else {
      const m = /^(\d+)\s+(\d+)\s+(\S+)$/.exec(content.trim());
      if (!m || priority === undefined) throw invalid(9009, "Missing required field: data");
      data = { priority, weight: Number(m[1]), port: Number(m[2]), target: m[3]!.replace(/\.$/, "") };
      content = `${m[1]} ${m[2]} ${data.target}`;
    }
  } else if (type === "CAA") {
    if (data) {
      const flags = int(data.flags ?? 0);
      const tag = str(data.tag);
      const value = str(data.value);
      if (flags === null || !tag || !value) throw invalid(9009, "CAA data needs flags, tag and value");
      data = { flags, tag, value };
      content = `${flags} ${tag} "${value}"`;
    } else {
      const m = /^(\d+)\s+(\w+)\s+"?(.*?)"?$/.exec(content.trim());
      if (!m) throw invalid(9009, "Content for CAA record is invalid. Expected: flags tag \"value\"");
      data = { flags: Number(m[1]), tag: m[2]!, value: m[3]! };
      content = `${m[1]} ${m[2]} "${m[3]}"`;
    }
  } else {
    data = undefined;
    if (content.trim() === "") throw invalid(9005, "Missing required field: content");
    content = content.trim();
    if (type === "A") {
      if (!isIPv4(content)) throw invalid(9005, "Content for A record is invalid. Must be a valid IPv4 address");
    } else if (type === "AAAA") {
      if (!isIPv6(content)) throw invalid(9006, "Content for AAAA record is invalid. Must be a valid IPv6 address");
      content = shortIPv6(content);
    } else if (type === "CNAME" || type === "NS" || type === "MX" || type === "PTR") {
      content = content.toLowerCase().replace(/\.$/, "");
      if (!isHostname(content)) throw invalid(9007, `Content for ${type} record is invalid. Must be a valid hostname`);
    } else if (type === "TXT") {
      // Cloudflare wraps TXT content in double quotes when it was saved without any.
      const q = content.startsWith('"');
      if (q !== content.endsWith('"') || (q && content.length < 2)) throw invalid(9008, "Content for TXT record is invalid. Quotation marks must wrap the whole value");
      if (!q) content = `"${content}"`;
      if (content.length > 2048 + 2) throw invalid(9008, "Content for TXT record is invalid. It is too long");
    }
  }

  if (type === "MX" && priority === undefined) throw invalid(9013, "Missing required field: priority");
  if (type !== "MX" && type !== "SRV" && type !== "URI") priority = undefined;

  const ttlRaw = input.ttl !== undefined ? int(input.ttl) : keep ? keep.ttl : 1;
  if (ttlRaw === null || (ttlRaw !== 1 && (ttlRaw < 60 || ttlRaw > 86400))) throw invalid(9033, "Invalid TTL: must be 1 (automatic) or between 60 and 86400 seconds");

  if (input.proxied !== undefined && typeof input.proxied !== "boolean" && input.proxied !== "true" && input.proxied !== "false") throw invalid(9004, "Invalid value for proxied: must be true or false");
  let proxied = input.proxied !== undefined ? input.proxied === true || input.proxied === "true" : keep ? keep.proxied : false;
  if (proxied && !PROXIABLE.has(type)) {
    if (input.proxied === true || input.proxied === "true") throw invalid(9004, `Record type ${type} cannot be proxied. Only A, AAAA and CNAME records can`);
    proxied = false;
  }

  let comment: string | null = input.comment !== undefined ? (input.comment === null ? null : str(input.comment)) : keep ? keep.comment : null;
  if (comment === "") comment = null;
  if (comment !== null && comment.length > 500) throw invalid(9010, "Comment is too long. The limit is 500 characters");
  let tags: string[] = keep ? keep.tags : [];
  if (input.tags !== undefined) {
    if (!Array.isArray(input.tags) || input.tags.some((t) => typeof t !== "string")) throw invalid(9011, "Invalid tags: must be a list of strings like \"owner:dns-team\"");
    tags = (input.tags as string[]).map((t) => t.trim()).filter(Boolean);
  }

  return { type, name, content, proxied, ttl: proxied ? 1 : ttlRaw, ...(priority !== undefined ? { priority } : {}), ...(data ? { data } : {}), comment, tags };
}

/** Which records may share a name: a CNAME cannot sit beside an A, AAAA or CNAME; an exact copy is refused. */
export function checkConflicts(state: CfState, zone: CfZone, f: Fields, ignoreId?: string) {
  const sameName = recordsOf(state, zone.id).filter((r) => r.id !== ignoreId && r.name === f.name);
  if (f.type === "CNAME" && sameName.some((r) => r.type === "A" || r.type === "AAAA" || r.type === "CNAME")) throw bad(81053, "An A, AAAA, or CNAME record with that host already exists.");
  if ((f.type === "A" || f.type === "AAAA") && sameName.some((r) => r.type === "CNAME")) throw bad(81054, "A CNAME record with that host already exists.");
  if (f.type === "NS" && sameName.some((r) => r.type !== "NS")) throw bad(81059, "An NS record cannot share a name with a record of another type.");
  if (sameName.some((r) => r.type === f.type && r.content === f.content && (r.priority ?? null) === (f.priority ?? null))) throw bad(81058, "An identical record already exists.");
}

export function addRecord(state: CfState, zone: CfZone, input: RecordInput, now: number): CfRecord {
  const f = readRecord(input, zone, "create");
  checkConflicts(state, zone, f);
  const rec: CfRecord = { id: randomHex(32), zoneId: zone.id, ...f, createdOn: now, modifiedOn: now };
  state.records.push(rec);
  return rec;
}

export function changeRecord(state: CfState, zone: CfZone, rec: CfRecord, input: RecordInput, mode: "patch" | "put", now: number): CfRecord {
  const f = readRecord(input, zone, mode, rec);
  // Cloudflare stopped changing a record's type in place on June 30, 2026: delete it and add the new one (or do both
  // in one batch). Its notice names no error code, so this one is Lookalyke's own choice.
  if (f.type !== rec.type) throw invalid(9002, `A DNS record's type cannot be changed (${rec.type} to ${f.type}). Delete the record and create a new one, or do both in one batch request`);
  checkConflicts(state, zone, f, rec.id);
  for (const k of ["priority", "data"] as const) delete rec[k];
  Object.assign(rec, f, { modifiedOn: now });
  return rec;
}

export function removeRecord(state: CfState, rec: CfRecord) {
  state.records.splice(state.records.indexOf(rec), 1);
}

/* ---------- zone files (export and import) ---------- */

const absolute = (n: string) => `${n}.`;

export function exportZone(zone: CfZone, records: CfRecord[], now: number): string {
  const lines = [
    `;; Domain:     ${zone.name}.`,
    `;; Exported:   ${new Date(now).toISOString().replace("T", " ").replace(/\..*/, "")}`,
    ";;",
    ";; This file is intended for use for informational and archival",
    ";; purposes ONLY and MUST be edited before use on a production",
    ";; DNS server.  In particular, you must:",
    ";;   -- update the SOA record with the correct authoritative name server",
    ";;   -- update the SOA record with the contact e-mail address information",
    ";;   -- update the NS record(s) with the authoritative name servers for this domain.",
    ";;",
    ";; For further information, please consult the BIND documentation",
    ";; located on the following website:",
    ";;",
    ";; http://www.isc.org/",
    ";;",
    ";; And RFC 1035:",
    ";;",
    ";; http://www.ietf.org/rfc/rfc1035.txt",
    ";;",
    ";; Please note that we do NOT offer technical support for any use",
    ";; of this zone data, the BIND name server, or any other third-party",
    ";; DNS software.",
    ";;",
    ";; Use at your own risk.",
    "",
    ";; SOA Record",
    `${zone.name}.\t3600\tIN\tSOA\t${zone.nameServers[0]}. dns.cloudflare.com. 2050551353 10000 2400 604800 3600`,
    "",
    ";; NS Records",
    ...zone.nameServers.map((ns) => `${zone.name}.\t86400\tIN\tNS\t${ns}.`),
    "",
  ];
  const types = [...new Set(records.map((r) => r.type))].sort();
  for (const t of types) {
    lines.push(`;; ${t} Records`);
    for (const r of records.filter((x) => x.type === t).sort((a, b) => a.name.localeCompare(b.name))) {
      const rdata = t === "MX" ? `${r.priority} ${absolute(r.content)}` : t === "SRV" ? `${r.priority} ${r.content.replace(/(\S+)$/, (m) => absolute(m))}` : t === "CNAME" || t === "NS" || t === "PTR" ? absolute(r.content) : r.content;
      lines.push(`${absolute(r.name)}\t${r.ttl === 1 ? 300 : r.ttl}\tIN\t${t}\t${rdata}${r.proxied ? " ; cf_tags=cf-proxied:true" : r.comment ? ` ; ${r.comment}` : ""}`);
    }
    lines.push("");
  }
  return lines.join("\n");
}

/** A line of a zone file into words, keeping "quoted text" together. */
function words(line: string): string[] {
  const out: string[] = [];
  const re = /"((?:[^"\\]|\\.)*)"|(\S+)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(line))) out.push(m[1] !== undefined ? `"${m[1]}"` : m[2]!);
  return out;
}

/** Reads a BIND zone file into record inputs for `addRecord`. Counts every line that held a record. */
export function parseZoneFile(text: string, zone: CfZone): { parsed: number; inputs: RecordInput[] } {
  let origin = zone.name;
  let ttl: number | undefined;
  let lastName = zone.name;
  const inputs: RecordInput[] = [];
  let parsed = 0;
  const abs = (n: string) => (n === "@" ? origin : n.endsWith(".") ? n.slice(0, -1) : `${n}.${origin}`);
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.replace(/(^|\s);.*$/, "").trimEnd();
    if (!line.trim()) continue;
    const w = words(line);
    if (w[0]!.toUpperCase() === "$ORIGIN") {
      origin = (w[1] ?? origin).replace(/\.$/, "");
      continue;
    }
    if (w[0]!.toUpperCase() === "$TTL") {
      ttl = int(w[1]) ?? ttl;
      continue;
    }
    let i = 0;
    let name = lastName;
    if (!/^\s/.test(line)) {
      name = abs(w[0]!);
      i = 1;
    }
    lastName = name;
    let recTtl = ttl;
    if (w[i] && /^\d+$/.test(w[i]!)) recTtl = Number(w[i++]);
    if (w[i]?.toUpperCase() === "IN") i++;
    if (w[i] && /^\d+$/.test(w[i]!) && recTtl === undefined) recTtl = Number(w[i++]);
    const type = w[i++]?.toUpperCase();
    if (!type) continue;
    parsed++;
    if (type === "SOA") continue;
    if (type === "NS" && name === zone.name) continue;
    const rest = w.slice(i);
    const input: RecordInput = { type, name, ttl: recTtl && recTtl >= 60 ? recTtl : 1 };
    if (type === "MX") {
      input.priority = int(rest[0]) ?? undefined;
      input.content = abs(rest[1] ?? "");
    } else if (type === "SRV") {
      input.data = { priority: int(rest[0]), weight: int(rest[1]), port: int(rest[2]), target: abs(rest[3] ?? "") };
    } else if (type === "CAA") {
      input.data = { flags: int(rest[0]) ?? 0, tag: rest[1], value: (rest[2] ?? "").replace(/^"|"$/g, "") };
    } else if (type === "TXT") {
      input.content = rest.map((p) => p.replace(/^"|"$/g, "")).join("");
    } else if (type === "CNAME" || type === "NS" || type === "PTR") {
      input.content = abs(rest[0] ?? "");
    } else {
      input.content = (rest[0] ?? "").replace(/\.$/, "");
    }
    inputs.push(input);
  }
  return { parsed, inputs };
}
