/**
 * Square customers: create, get, update, delete, list and search. A customer's `reference_id` is where an app keeps
 * its own id for the person, so search by it works the way Square's does.
 */
import { json, readBody, type FakeApp } from "../../define-app.js";
import { customerName, findCustomer, type Lks } from "./state.js";
import { emitSquare } from "./webhooks.js";
import { asInt, clone, compact, E, idemGet, idemSet, iso, listBody, paginate, route, sqError, upperId, type J } from "./util.js";

const FIELDS = ["given_name", "family_name", "company_name", "nickname", "email_address", "address", "phone_number", "reference_id", "note", "birthday"] as const;
const ADDRESS_KEYS = ["address_line_1", "address_line_2", "address_line_3", "locality", "sublocality", "administrative_district_level_1", "administrative_district_level_2", "postal_code", "country", "first_name", "last_name", "organization"];

const cleanAddress = (a: unknown): J | null => {
  if (!a || typeof a !== "object") return null;
  const out: J = {};
  for (const k of ADDRESS_KEYS) if ((a as J)[k] !== undefined && (a as J)[k] !== null && (a as J)[k] !== "") out[k] = (a as J)[k];
  return Object.keys(out).length ? out : null;
};

function checkFields(b: J, creating: boolean) {
  if (b.email_address && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(b.email_address))) throw sqError(400, "INVALID_REQUEST_ERROR", "INVALID_EMAIL_ADDRESS", `The provided email address is invalid: "${String(b.email_address)}".`, "email_address");
  if (b.phone_number && String(b.phone_number).replace(/\D/g, "").length < 7) throw sqError(400, "INVALID_REQUEST_ERROR", "INVALID_PHONE_NUMBER", `Expected phone_number to be a valid phone number, got "${String(b.phone_number)}".`, "phone_number");
  if (b.birthday && !/^\d{4}-\d{2}-\d{2}$|^0000-\d{2}-\d{2}$/.test(String(b.birthday))) throw E.invalid("birthday", "Expected birthday to be in YYYY-MM-DD format.");
  if (creating && !["given_name", "family_name", "company_name", "email_address", "phone_number"].some((k) => typeof b[k] === "string" && b[k].trim())) {
    throw E.bad("Must provide at least one of the following: given_name, family_name, company_name, email_address, phone_number.");
  }
}

/** Make a customer (also used by seeds and triggers). Sends customer.created unless `silent`. */
export function createCustomer(lk: Lks, input: J, opts: { silent?: boolean; at?: number } = {}): J {
  checkFields(input, true);
  const now = opts.at ?? lk.now();
  const customer: J = {
    id: upperId(26),
    created_at: iso(now),
    updated_at: iso(now),
    ...compact(Object.fromEntries(FIELDS.map((k) => [k, k === "address" ? cleanAddress(input[k]) : typeof input[k] === "string" && input[k] === "" ? undefined : input[k]]))),
    preferences: { email_unsubscribed: false },
    creation_source: "THIRD_PARTY",
    version: 0,
  };
  lk.state.customers.push(customer);
  if (!opts.silent) emitSquare(lk, "customer.created", "customer", customer.id, { customer }, `Sent customer.created for ${customerName(customer)}`);
  return customer;
}

function applyUpdate(lk: Lks, customer: J, b: J) {
  checkFields({ ...customer, ...b }, false);
  for (const k of FIELDS) {
    if (b[k] === undefined) continue;
    if (b[k] === null || b[k] === "") delete customer[k];
    else customer[k] = k === "address" ? cleanAddress(b[k]) ?? undefined : b[k];
    if (customer[k] === undefined) delete customer[k];
  }
  customer.updated_at = iso(lk.now());
  customer.version = (customer.version ?? 0) + 1;
}

const sortable = (list: J[], q: URLSearchParams | J) => {
  const get = (k: string) => (q instanceof URLSearchParams ? q.get(k) : q[k]);
  const field = String(get("sort_field") ?? get("field") ?? "DEFAULT");
  const order = String(get("sort_order") ?? get("order") ?? "ASC");
  const out = [...list].sort((a, b) => (field === "CREATED_AT" ? Date.parse(a.created_at) - Date.parse(b.created_at) : String(a.created_at).localeCompare(String(b.created_at))));
  return order === "DESC" ? out.reverse() : out;
};

/** Square's text filters: `exact` is the whole value (ignoring case), `fuzzy` is any part of it. */
const textMatch = (value: unknown, f: J | undefined): boolean => {
  if (!f) return true;
  const v = String(value ?? "").toLowerCase();
  if (f.exact !== undefined) return v === String(f.exact).toLowerCase();
  if (f.fuzzy !== undefined) {
    const digits = (s: string) => s.replace(/\D/g, "");
    const want = String(f.fuzzy).toLowerCase();
    return v.includes(want) || (digits(want).length >= 3 && digits(v).includes(digits(want)));
  }
  return true;
};
const range = (iso: unknown, f: J | undefined) => {
  if (!f) return true;
  const t = Date.parse(String(iso));
  if (f.start_at && t < Date.parse(f.start_at)) return false;
  if (f.end_at && t >= Date.parse(f.end_at)) return false;
  return true;
};

export function mountCustomers(app: FakeApp) {
  app.post("/v2/customers", route(async (c, lk: Lks) => {
    const body = await readBody(c);
    const replay = idemGet(lk.state, "customer", body.idempotency_key, body);
    if (replay?.id) {
      const found = findCustomer(lk.state, replay.id);
      if (found) return json({ customer: found });
    }
    const customer = createCustomer(lk, body);
    idemSet(lk.state, "customer", body.idempotency_key, body, { id: customer.id });
    lk.note({ sentence: `Added ${customerName(customer)} as a Square customer`, title: `Add ${customerName(customer)}` });
    return json({ customer });
  }));

  app.get("/v2/customers", route((c, lk: Lks) => {
    const q = new URL(c.req.url).searchParams;
    const { items, cursor } = paginate(sortable(lk.state.customers, q), q.get("cursor"), q.get("limit"), 100);
    return json(listBody("customers", items, cursor, q.get("count") === "true" ? { count: lk.state.customers.length } : {}));
  }));

  app.post("/v2/customers/search", route(async (c, lk: Lks) => {
    const body = await readBody(c);
    const f: J = body.query?.filter ?? {};
    let list = lk.state.customers.filter(
      (x) =>
        textMatch(x.email_address, f.email_address) &&
        textMatch(x.phone_number, f.phone_number) &&
        textMatch(x.reference_id, f.reference_id) &&
        (!f.creation_source?.values?.length || (f.creation_source.rule === "EXCLUDE" ? !f.creation_source.values.includes(x.creation_source) : f.creation_source.values.includes(x.creation_source))) &&
        range(x.created_at, f.created_at) &&
        range(x.updated_at, f.updated_at),
    );
    list = sortable(list, { field: body.query?.sort?.field, order: body.query?.sort?.order });
    const { items, cursor } = paginate(list, body.cursor, body.limit, 100);
    lk.note({ sentence: `Searched Square customers${f.reference_id?.exact ? ` for reference ${f.reference_id.exact}` : f.email_address?.exact ? ` for ${f.email_address.exact}` : ""} (${list.length} found)`, title: "Search customers" });
    return json(listBody("customers", items, cursor, body.count ? { count: list.length } : {}));
  }));

  app.get("/v2/customers/:id", route((c, lk: Lks) => {
    const customer = findCustomer(lk.state, c.req.param("id"));
    if (!customer) throw E.notFound(`Customer with ID \`${c.req.param("id")}\` not found.`);
    lk.note({ sentence: `Looked up ${customerName(customer)} in Square`, title: `Look up ${customerName(customer)}` });
    return json({ customer });
  }));

  app.put("/v2/customers/:id", route(async (c, lk: Lks) => {
    const customer = findCustomer(lk.state, c.req.param("id"));
    if (!customer) throw E.notFound(`Customer with ID \`${c.req.param("id")}\` not found.`);
    const body = await readBody(c);
    if (body.version !== undefined && asInt(body.version) !== customer.version) throw E.conflict("CONFLICT", `Customer version ${String(body.version)} does not match the current version ${customer.version}.`, "version");
    applyUpdate(lk, customer, body);
    emitSquare(lk, "customer.updated", "customer", customer.id, { customer }, `Sent customer.updated for ${customerName(customer)}`);
    lk.note({ sentence: `Updated ${customerName(customer)} in Square`, title: `Update ${customerName(customer)}` });
    return json({ customer: clone(customer) });
  }));

  app.delete("/v2/customers/:id", route((c, lk: Lks) => {
    const id = c.req.param("id");
    const i = lk.state.customers.findIndex((x) => x.id === id);
    if (i < 0) throw E.notFound(`Customer with ID \`${id}\` not found.`);
    const customer = lk.state.customers[i]!;
    const version = new URL(c.req.url).searchParams.get("version");
    if (version !== null && asInt(version) !== customer.version) throw E.conflict("CONFLICT", `Customer version ${version} does not match the current version ${customer.version}.`, "version");
    lk.state.customers.splice(i, 1);
    // A customer's saved cards go with them.
    for (const card of lk.state.cards) if (card.customer_id === id) {
      card.enabled = false;
      card.state = "DISABLED";
    }
    // Square's customer.deleted event says so beside the object: "data": { "type": "customer", "id": ..., "deleted": true, "object": ... }
    emitSquare(lk, "customer.deleted", "customer", customer.id, { customer }, `Sent customer.deleted for ${customerName(customer)}`, { deleted: true });
    lk.note({ sentence: `Deleted ${customerName(customer)} from Square`, title: `Delete ${customerName(customer)}` });
    return json({});
  }));

  // Bulk versions: Square answers per id, so a missing one does not fail the rest.
  app.post("/v2/customers/bulk-retrieve", route(async (c, lk: Lks) => {
    const body = await readBody(c);
    if (!Array.isArray(body.customer_ids)) throw E.missing("customer_ids");
    const responses: J = {};
    for (const id of body.customer_ids) {
      const found = findCustomer(lk.state, id);
      responses[id] = found ? { customer: found } : { errors: [{ category: "INVALID_REQUEST_ERROR", code: "NOT_FOUND", detail: `Customer with ID \`${id}\` not found.` }] };
    }
    return json({ responses });
  }));
}
