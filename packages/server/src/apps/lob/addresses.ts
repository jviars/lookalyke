/**
 * Lob's address book: POST /v1/addresses, GET /v1/addresses/:id, DELETE /v1/addresses/:id, GET /v1/addresses.
 *
 * Lob upper-cases a US address and finishes the ZIP+4 from a USPS table. A fake has no USPS table, so it upper-cases and
 * keeps the ZIP you gave. Validation answers are Lob's own (checked against its test mode).
 */
import { json, lkOf, type FakeApp, type Lk } from "../../define-app.js";
import { COUNTRIES, stateCodeOf, type AddressRec, type LobState } from "./state.js";
import { asObject, bodyOf, filterOf, invalid, iso, listResponse, newId, notFound, plural, scrub } from "./util.js";

export type AddressFields = Omit<AddressRec, "id" | "createdAt" | "modifiedAt" | "inline" | "deleted">;
const str = (v: unknown) => (typeof v === "string" ? v : v === undefined || v === null ? "" : String(v));
const orNull = (v: unknown) => (str(v).trim() === "" ? null : str(v));

/** How an address reads over the API. `role` "from" gets `recipient_moved: null` (Lob only checks the `to`). */
export function formatAddress(a: AddressRec, role: "to" | "from" | "book" = "book") {
  const out: Record<string, unknown> = {
    id: a.id,
    description: a.description,
    name: a.name,
    company: a.company,
    phone: a.phone,
    email: a.email,
    address_line1: a.line1,
    address_line2: a.line2,
    address_city: a.city,
    address_state: a.state,
    address_zip: a.zip,
    address_country: a.country,
    metadata: a.metadata,
    date_created: iso(a.createdAt),
    date_modified: iso(a.modifiedAt),
  };
  if (a.inline || a.deleted) out.deleted = true;
  out.recipient_moved = a.country === "UNITED STATES" && role !== "from" ? false : null;
  out.object = "address";
  return out;
}

/**
 * Checks and tidies an address someone sent (a body, or an inline `to` / `from`). `where` is "" for /v1/addresses and
 * "to." / "from." inside a postcard, which is how Lob words the complaint ("to.address_city" is required).
 */
export function readAddress(input: Record<string, any>, where = ""): { fields: AddressFields } | { error: Response } {
  const need = (key: string) => (where ? invalid(`"${where}${key}" is required`) : invalid(`${key} is required`));
  const line1 = str(input.address_line1).trim();
  if (!line1) return { error: need("address_line1") };
  const city = str(input.address_city).trim();
  if (!city) return { error: need("address_city") };
  const stateRaw = str(input.address_state).trim();
  if (!stateRaw) return { error: need("address_state") };
  const zipRaw = str(input.address_zip).trim();
  if (!zipRaw) return { error: need("address_zip") };

  const countryRaw = str(input.address_country).trim();
  const code = countryRaw ? countryRaw.toUpperCase() : "US";
  const country = COUNTRIES[code] ?? (Object.values(COUNTRIES).includes(code) ? code : null);
  if (!country) return { error: invalid(`${where}address_country must be a valid 2 letter ISO 3166 country code`) };

  let state = stateRaw.toUpperCase();
  let zip = zipRaw;
  if (country === "UNITED STATES") {
    const sc = stateCodeOf(stateRaw);
    if (!sc) return { error: invalid("Please ensure you are using either the proper 2 character state or the correct full state name") };
    state = sc;
    if (!/^\d{5}(-\d{4})?$/.test(zipRaw)) return { error: invalid(`${where}address_zip is not a valid ZIP code`) };
  }

  const name = orNull(input.name);
  const company = orNull(input.company);
  if (!name && !company) return { error: invalid(`${where}name or ${where}company is required`) };
  for (const [label, value, max] of [["name", name, 40], ["company", company, 40], ["address_line1", line1, 64], ["address_line2", orNull(input.address_line2), 64], ["phone", orNull(input.phone), 40], ["email", orNull(input.email), 100], ["description", orNull(input.description), 255]] as const) {
    if (value && value.length > max) return { error: invalid(`${where}${label} length must be less than or equal to ${max} characters long`) };
  }
  const meta = asObject(input.metadata);
  const metadata: Record<string, string> = {};
  if (meta) {
    const entries = Object.entries(meta);
    if (entries.length > 20) return { error: invalid("metadata must have 20 or fewer key-value pairs") };
    for (const [k, v] of entries) {
      if (typeof v !== "string") return { error: invalid("!!metadata must contain string values") };
      metadata[k] = v;
    }
  }
  return {
    fields: {
      description: orNull(input.description),
      name: name?.toUpperCase() ?? null,
      company: company?.toUpperCase() ?? null,
      phone: orNull(input.phone),
      email: orNull(input.email),
      line1: line1.toUpperCase(),
      line2: orNull(input.address_line2)?.toUpperCase() ?? null,
      city: city.toUpperCase(),
      state,
      zip,
      country,
      metadata,
      label: name ?? company ?? line1,
    },
  };
}

/** Save an address and give it an id. */
export function makeAddress(lk: Lk<LobState>, fields: AddressFields, o: { inline: boolean; id?: string }): AddressRec {
  const now = lk.now();
  const rec: AddressRec = { id: o.id ?? newId("adr"), ...fields, label: scrub(lk, fields.label), createdAt: now, modifiedAt: now, inline: o.inline, deleted: false };
  lk.state.addresses.push(rec);
  return rec;
}

export const findAddress = (st: LobState, id: unknown): AddressRec | undefined => (typeof id === "string" ? st.addresses.find((a) => a.id === id) : undefined);

/** "Maple Ridge HOA": what Activity calls an address (the name as it was typed, since Lob stores it upper-case). */
export const addressLabel = (a: AddressRec): string => a.label;

export function mountAddresses(app: FakeApp) {
  app.post("/v1/addresses", async (c) => {
    const lk = lkOf<LobState>(c);
    const body = await bodyOf(c);
    const read = readAddress(body);
    if ("error" in read) {
      lk.note({ sentence: "Lob turned down a new address", title: "Save an address", why: { text: "The address didn't pass Lob's checks. The answer says which field.", linkLabel: "See how Lob answers", to: "/services/lob" }, attention: true });
      return read.error;
    }
    const rec = makeAddress(lk, read.fields, { inline: false });
    lk.note({ sentence: `Saved ${addressLabel(rec)} to the address book`, title: `Save ${addressLabel(rec)}` });
    return json(formatAddress(rec), 200, { "content-type": "application/json; charset=utf-8" });
  });

  app.get("/v1/addresses/:id", (c) => {
    const lk = lkOf<LobState>(c);
    const rec = lk.state.addresses.find((a) => a.id === c.req.param("id") && !a.deleted);
    if (!rec) return notFound("address");
    lk.note({ sentence: `Looked up the address for ${addressLabel(rec)}`, title: `Read ${addressLabel(rec)}` });
    return json(formatAddress(rec));
  });

  app.delete("/v1/addresses/:id", (c) => {
    const lk = lkOf<LobState>(c);
    const rec = lk.state.addresses.find((a) => a.id === c.req.param("id") && !a.deleted);
    if (!rec) return notFound("address");
    rec.deleted = true;
    rec.modifiedAt = lk.now();
    lk.note({ sentence: `Removed ${addressLabel(rec)} from the address book`, title: `Delete ${addressLabel(rec)}` });
    return json({ id: rec.id, deleted: true });
  });

  app.get("/v1/addresses", (c) => {
    const lk = lkOf<LobState>(c);
    const url = new URL(c.req.url);
    const meta = filterOf(url, "metadata");
    const created = filterOf(url, "date_created");
    const res = listResponse(
      lk,
      c,
      "/v1/addresses",
      lk.state.addresses.filter((a) => !a.deleted && !a.inline),
      (a) => formatAddress(a),
      (a) => Object.entries(meta).every(([k, v]) => a.metadata[k] === v) && inDateRange(a.createdAt, created),
    );
    if (res.status === 200) {
      const n = lk.state.addresses.filter((a) => !a.deleted && !a.inline).length;
      lk.note({ sentence: `Listed the address book (${plural(n, "address", "addresses")})`, title: "List addresses" });
    }
    return res;
  });
}

/** `date_created[gt]=2024-01-01` style filters: gt, gte, lt, lte. */
export function inDateRange(at: number, f: Record<string, string>): boolean {
  for (const [op, raw] of Object.entries(f)) {
    const t = Date.parse(raw);
    if (!Number.isFinite(t)) continue;
    if (op === "gt" && !(at > t)) return false;
    if (op === "gte" && !(at >= t)) return false;
    if (op === "lt" && !(at < t)) return false;
    if (op === "lte" && !(at <= t)) return false;
  }
  return true;
}
