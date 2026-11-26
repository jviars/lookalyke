/**
 * Starting data and the dashboard's "Saved data" tab.
 *
 * "busy-spring-week": the contractor's address book, and a week of mail: postcards in every stage (delivered, a day
 * out, just made, scheduled), one letter, so every screen has something real to show. Ids are worked out from the
 * sandbox's public key, so the seed comes out the same every time.
 */
import type { DataPanel, Lk, SavedRecordDto } from "../../define-app.js";
import { formatAddress, makeAddress, readAddress } from "./addresses.js";
import { STEPS, type AddressRec, type LobState, type MailRec } from "./state.js";
import { DAY_MS, stableId } from "./util.js";

const HOUR = 3600_000;

interface Person {
  key: string;
  name: string;
  line1: string;
  line2?: string;
  zip: string;
}

/** Maple Crew works out of Springfield, Ohio. These are its customers (the same ones the other fakes use). */
const PEOPLE: Person[] = [
  { key: "maple-ridge", name: "Maple Ridge HOA", line1: "1200 Maple Ridge Dr", zip: "45503" },
  { key: "dana", name: "Dana Whitfield", line1: "88 Cedar Ct", zip: "45504" },
  { key: "ortega", name: "Ortega Landscaping", line1: "410 Industrial Pkwy", zip: "45505" },
  { key: "pine-court", name: "Pine Court Dental", line1: "22 Pine Ct", line2: "Ste 4", zip: "45502" },
  { key: "harbor", name: "Harbor Street Bakery", line1: "9 Harbor St", zip: "45506" },
  { key: "redwood", name: "Redwood Plumbing", line1: "301 Redwood Ave", zip: "45503" },
  { key: "sun-valley", name: "Sun Valley Storage", line1: "750 Sun Valley Rd", zip: "45505" },
];
const BUSINESS: Person = { key: "maple-crew", name: "Maple Crew", line1: "14 Orchard Ln", zip: "45502" };

const FRONT = `<html><body style="font-family:sans-serif;padding:0.4in"><h1>Spring roof check</h1><p>Free inspection this month.</p></body></html>`;
const BACK = `<html><body style="font-family:sans-serif;padding:0.4in"><p>Maple Crew, 14 Orchard Ln. Call (555) 010-0100.</p></body></html>`;

function seedAddress(lk: Lk<LobState>, p: Person): AddressRec {
  const read = readAddress({ name: p.name, address_line1: p.line1, address_line2: p.line2, address_city: "Springfield", address_state: "OH", address_zip: p.zip, address_country: "US", metadata: { customer: p.key } });
  if ("error" in read) throw new Error(`The Lob seed has a bad address: ${p.name}`);
  const rec = makeAddress(lk, read.fields, { inline: false, id: stableId(lk, "adr", `seed:${p.key}`) });
  const at = lk.now() - 30 * DAY_MS;
  rec.createdAt = at;
  rec.modifiedAt = at;
  return rec;
}

export function seedBusySpringWeek(lk: Lk<LobState>) {
  const st = lk.state;
  const now = lk.now();
  st.addresses = [];
  st.mail = [];
  st.idem = {};
  const book = new Map<string, AddressRec>();
  for (const p of [BUSINESS, ...PEOPLE]) book.set(p.key, seedAddress(lk, p));

  const piece = (n: number, o: { kind?: "postcard" | "letter"; to: string; ageMs: number; size?: string; description: string; scans: number; sendInMs?: number; mailType?: string }) => {
    const kind = o.kind ?? "postcard";
    const createdAt = now - o.ageMs;
    const m: MailRec = {
      kind,
      id: stableId(lk, kind === "postcard" ? "psc" : "ltr", `seed:${n}`),
      createdAt,
      modifiedAt: createdAt,
      description: o.description,
      metadata: { customer: o.to },
      toId: book.get(o.to)!.id,
      fromId: book.get("maple-crew")!.id,
      size: kind === "postcard" ? (o.size ?? "4x6") : "",
      front: kind === "postcard" ? FRONT : null,
      back: kind === "postcard" ? BACK : null,
      file: kind === "letter" ? FRONT : null,
      color: kind === "letter" ? false : true,
      doubleSided: true,
      addressPlacement: "top_first_page",
      extraService: null,
      returnEnvelope: false,
      mailType: o.mailType ?? "usps_first_class",
      mergeVariables: null,
      sendDate: createdAt + (o.sendInMs ?? 0),
      useType: kind === "letter" ? "operational" : "marketing",
      deleted: false,
      events: [],
    };
    // the scans happened a day or so apart, the last one a little while ago
    for (let i = 0; i < o.scans; i++) {
      const step = STEPS[i]!;
      const time = Math.min(now - 20 * 60_000, createdAt + (i + 1) * 20 * HOUR);
      m.events.push({ id: stableId(lk, "evnt", `seed:${n}:${i}`), name: step.name, location: book.get(o.to)!.zip.slice(0, 5), time, createdAt: time });
      m.modifiedAt = time;
    }
    st.mail.push(m);
  };

  piece(1, { to: "maple-ridge", ageMs: 7 * DAY_MS, size: "6x9", description: "Spring roof check", scans: 4 });
  piece(2, { to: "dana", ageMs: 6 * DAY_MS + 3 * HOUR, description: "Spring gutter offer", scans: 4 });
  piece(3, { to: "ortega", ageMs: 4 * DAY_MS, description: "Spring roof check", scans: 3 });
  piece(4, { to: "pine-court", ageMs: 3 * DAY_MS, size: "6x9", description: "Spring roof check", scans: 2 });
  piece(5, { to: "harbor", ageMs: 2 * DAY_MS, description: "Spring gutter offer", scans: 1 });
  piece(6, { to: "sun-valley", ageMs: 40 * 60_000, description: "Spring roof check", scans: 0 });
  piece(7, { to: "maple-ridge", ageMs: 3 * HOUR, size: "6x9", description: "Estimate follow-up (scheduled)", scans: 0, sendInMs: 5 * DAY_MS + 3 * HOUR });
  piece(8, { kind: "letter", to: "redwood", ageMs: 2 * DAY_MS + 5 * HOUR, description: "Invoice #1039 reminder", scans: 1 });
  piece(9, { to: "dana", ageMs: 90_000, description: "Thank-you card", scans: 0 });
}

/* ---------------------------------------------------------------------------------------------------------------- */
/* the "Saved data" tab                                                                                             */
/* ---------------------------------------------------------------------------------------------------------------- */

const when = (ms: number) => new Date(ms).toISOString().slice(0, 10);

function statusOf(lk: Lk<LobState>, m: MailRec): { text: string; tone: SavedRecordDto["tone"] } {
  if (m.deleted) return { text: "Canceled", tone: "muted" };
  const last = m.events[m.events.length - 1];
  if (last) return { text: last.name, tone: last.name === "Delivered" ? "ok" : undefined };
  if (m.sendDate > lk.now() + 60_000) return { text: `Scheduled for ${when(m.sendDate)}`, tone: "warn" };
  return { text: "Created, no scans yet", tone: undefined };
}

export const lobData: DataPanel<LobState> = {
  collections(lk) {
    const st = lk.state;
    const label = (id: string) => st.addresses.find((a) => a.id === id)?.label ?? "someone";
    const mail = (kind: "postcard" | "letter"): SavedRecordDto[] =>
      st.mail
        .filter((m) => m.kind === kind)
        .sort((a, b) => b.createdAt - a.createdAt)
        .map((m) => {
          const s = statusOf(lk, m);
          return { id: m.id, primary: `${kind === "postcard" ? "Postcard" : "Letter"} to ${label(m.toId)}`, secondary: [m.description, kind === "postcard" ? m.size : null].filter(Boolean).join(" \u00b7 ") || m.id, meta: s.text, ...(s.tone ? { tone: s.tone } : {}) };
        });
    return [
      {
        id: "addresses",
        label: "Address book",
        records: st.addresses
          .filter((a) => !a.deleted && !a.inline)
          .sort((a, b) => b.createdAt - a.createdAt || (a.id < b.id ? -1 : 1))
          .map((a) => {
            const f = formatAddress(a) as Record<string, string | null>;
            return { id: a.id, primary: a.label, secondary: `${f.address_line1}${f.address_line2 ? ` ${f.address_line2}` : ""}, ${f.address_city}, ${f.address_state} ${f.address_zip}`, meta: a.id };
          }),
      },
      { id: "postcards", label: "Postcards", records: mail("postcard") },
      { id: "letters", label: "Letters", records: mail("letter") },
    ];
  },
};
