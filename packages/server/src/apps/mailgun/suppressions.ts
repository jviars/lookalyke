/**
 * The three suppression lists of a domain: bounces, complaints and unsubscribes. Mailgun does not deliver to an address on
 * any of them, and adds addresses to them as bounces, complaints and unsubscribes happen (see messages.ts).
 */
import type { FakeApp, FakeContext } from "../../define-app.js";
import { lkOf } from "../../define-app.js";
import { bareEmail, rfc, type MailgunState, type MgSuppression } from "./state.js";
import { asArray, domainOr404, fieldsOf, pageByAddress, problemBody } from "./util.js";

type Kind = "bounces" | "complaints" | "unsubscribes";

const LABEL: Record<Kind, { table: string; list: (st: MailgunState) => MgSuppression[]; set: (st: MailgunState, v: MgSuppression[]) => void; added: string; removed: string; clear: string; missing: string }> = {
  bounces: { table: "bounces", list: (s) => s.bounces, set: (s, v) => (s.bounces = v), added: "Address has been added to the bounces table", removed: "Bounced address has been removed", clear: "Bounced addresses for this domain have been removed", missing: "Address not found in bounces table" },
  complaints: { table: "complaints", list: (s) => s.complaints, set: (s, v) => (s.complaints = v), added: "Address has been added to the complaints table", removed: "Spam complaint has been removed", clear: "Complaint addresses for this domain have been removed", missing: "No spam complaints found for this address" },
  unsubscribes: { table: "unsubscribes", list: (s) => s.unsubscribes, set: (s, v) => (s.unsubscribes = v), added: "Address has been added to the unsubscribes table", removed: "Unsubscribe event has been removed", clear: "Unsubscribe addresses for this domain have been removed", missing: "Address not found in unsubscribers table" },
};

/** How one entry looks. Bounce codes are strings on Mailgun. */
function view(kind: Kind, x: MgSuppression) {
  if (kind === "bounces") return { address: x.address, code: String(x.code ?? 550), error: x.error ?? "", created_at: rfc(x.created_at) };
  if (kind === "unsubscribes") return { address: x.address, tags: x.tags?.length ? x.tags : ["*"], created_at: rfc(x.created_at) };
  return { address: x.address, created_at: rfc(x.created_at) };
}

const pageUrl = (base: string, page: string, address: string | null, limit: number) => `${base}?page=${page}${address ? `&address=${encodeURIComponent(address)}` : ""}&limit=${limit}`;

/** What one request adds: a JSON list, or the fields of a form. */
async function incoming(c: FakeContext, kind: Kind): Promise<MgSuppression[] | { error: string }> {
  const ct = (c.req.header("content-type") ?? "").toLowerCase();
  const rows: Array<Record<string, unknown>> = [];
  if (ct.includes("json")) {
    let v: unknown;
    try {
      v = await c.req.json();
    } catch {
      return { error: "Invalid JSON" };
    }
    rows.push(...(Array.isArray(v) ? v : [v]).filter((x): x is Record<string, unknown> => !!x && typeof x === "object"));
  } else {
    const f = await fieldsOf(c);
    rows.push(Object.fromEntries(Object.entries(f).map(([k, v]) => [k, v.length > 1 ? v : v[0]])));
  }
  const out: MgSuppression[] = [];
  for (const r of rows) {
    const address = typeof r.address === "string" ? r.address.trim() : "";
    if (!address) return { error: "Missing address" };
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(bareEmail(address))) return { error: `${address} is not a valid address` };
    const created = typeof r.created_at === "string" && !Number.isNaN(Date.parse(r.created_at)) ? Date.parse(r.created_at) : null;
    out.push({
      domain: "",
      address: bareEmail(address),
      created_at: created ?? 0,
      ...(kind === "bounces" ? { code: Number.parseInt(String(r.code ?? "550"), 10) || 550, error: typeof r.error === "string" ? r.error : "" } : {}),
      ...(kind === "unsubscribes" ? { tags: asArray(r.tags ?? r.tag).length ? asArray(r.tags ?? r.tag) : ["*"] } : {}),
    });
  }
  return out;
}

export function registerSuppressions(app: FakeApp) {
  for (const kind of ["bounces", "complaints", "unsubscribes"] as Kind[]) {
    const L = LABEL[kind];

    app.get(`/v3/:domain/${kind}`, (c) => {
      const lk = lkOf<MailgunState>(c);
      const found = domainOr404(c, c.req.param("domain"));
      if ("response" in found) return found.response;
      const q = new URL(c.req.url).searchParams;
      const limit = Math.min(1000, Math.max(1, Number.parseInt(q.get("limit") ?? "100", 10) || 100));
      const mine = L.list(lk.state).filter((x) => x.domain === found.domain.name);
      const { slice } = pageByAddress(mine, q, limit);
      const base = `${lk.appUrl}/v3/${found.domain.name}/${kind}`;
      const firstAddr = slice[0]?.address ?? null;
      const lastAddr = slice[slice.length - 1]?.address ?? null;
      return c.json({ items: slice.map((x) => view(kind, x)), paging: { first: pageUrl(base, "first", null, limit), last: pageUrl(base, "last", null, limit), next: pageUrl(base, "next", lastAddr, limit), previous: pageUrl(base, "previous", firstAddr, limit) } });
    });

    app.post(`/v3/:domain/${kind}`, async (c) => {
      const lk = lkOf<MailgunState>(c);
      const found = domainOr404(c, c.req.param("domain"));
      if ("response" in found) return found.response;
      const rows = await incoming(c, kind);
      if ("error" in rows) return problemBody(c, 400, rows.error);
      const list = L.list(lk.state);
      for (const r of rows) {
        const same = list.findIndex((x) => x.domain === found.domain.name && x.address.toLowerCase() === r.address.toLowerCase());
        const entry = { ...r, domain: found.domain.name, created_at: r.created_at || lk.now() };
        if (same >= 0) list[same] = entry;
        else list.push(entry);
      }
      lk.note({ sentence: rows.length === 1 ? `Put ${rows[0]!.address} on ${found.domain.name}'s ${kind} list. Mailgun will not deliver to it now` : `Put ${rows.length} addresses on ${found.domain.name}'s ${kind} list`, title: `Add to ${kind}` });
      return rows.length === 1 ? c.json({ message: L.added, address: rows[0]!.address }) : c.json({ message: `${rows.length} addresses have been added to the ${L.table} table` });
    });

    app.get(`/v3/:domain/${kind}/:address`, (c) => {
      const lk = lkOf<MailgunState>(c);
      const found = domainOr404(c, c.req.param("domain"));
      if ("response" in found) return found.response;
      const address = decodeURIComponent(c.req.param("address"));
      const hit = L.list(lk.state).find((x) => x.domain === found.domain.name && x.address.toLowerCase() === address.toLowerCase());
      return hit ? c.json(view(kind, hit)) : problemBody(c, 404, L.missing);
    });

    app.delete(`/v3/:domain/${kind}/:address`, (c) => {
      const lk = lkOf<MailgunState>(c);
      const found = domainOr404(c, c.req.param("domain"));
      if ("response" in found) return found.response;
      const address = decodeURIComponent(c.req.param("address"));
      const list = L.list(lk.state);
      const i = list.findIndex((x) => x.domain === found.domain.name && x.address.toLowerCase() === address.toLowerCase());
      if (i < 0) return problemBody(c, 404, L.missing);
      list.splice(i, 1);
      lk.note({ sentence: `Took ${address} off ${found.domain.name}'s ${kind} list. Mailgun will deliver to it again`, title: `Remove from ${kind}` });
      return c.json({ message: L.removed, address });
    });

    app.delete(`/v3/:domain/${kind}`, (c) => {
      const lk = lkOf<MailgunState>(c);
      const found = domainOr404(c, c.req.param("domain"));
      if ("response" in found) return found.response;
      L.set(lk.state, L.list(lk.state).filter((x) => x.domain !== found.domain.name));
      lk.note({ sentence: `Cleared ${found.domain.name}'s ${kind} list`, title: `Clear ${kind}` });
      return c.json({ message: L.clear });
    });
  }
}
