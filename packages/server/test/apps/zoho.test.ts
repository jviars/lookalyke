/**
 * Zoho Books, tested the way an app calls it: plain `fetch`, written the way Zoho's docs show the calls
 * (zoho.com/books/api/v3): `Authorization: Zoho-oauthtoken <token>`, `organization_id` in the query string, JSON bodies
 * or the classic `JSONString=<json>` form, and the accounts server's /oauth/v2/token with its parameters in the query.
 * There is no practical official Zoho SDK for Node, so there is nothing to lean on but the wire.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import zohoApp, { zohoOrgId } from "../../src/apps/zoho/index.js";
import type { RunningServer } from "../../src/index.js";
import { startTestServer } from "../helpers.js";

let srv: RunningServer;
const base = () => `${srv.url}/zoho`;

type Box = { id: string; secretKey: string; publicKey: string };
interface Out {
  status: number;
  body: any;
  headers: Headers;
  raw: string;
}
interface CallOpts {
  query?: Record<string, string | number | undefined>;
  json?: unknown;
  form?: Record<string, string> | string;
  /** null sends no Authorization header. */
  token?: string | null;
  scheme?: "Zoho-oauthtoken" | "Bearer";
  /** null sends no organization_id. */
  org?: string | null;
  headers?: Record<string, string>;
}

/** Every answer the fake gave, to check afterwards that no key ever came back out. */
const transcript: string[] = [];

/** A Books client for one sandbox: the token and the organization_id go where Zoho's docs put them. */
function books(box: Box) {
  const org = zohoOrgId(box.publicKey);
  const call = async (method: string, path: string, o: CallOpts = {}): Promise<Out> => {
    const url = new URL(`${base()}/books/v3${path}`);
    const orgId = o.org === undefined ? org : o.org;
    if (orgId !== null) url.searchParams.set("organization_id", orgId);
    for (const [k, v] of Object.entries(o.query ?? {})) if (v !== undefined) url.searchParams.set(k, String(v));
    const headers = new Headers(o.headers);
    const token = o.token === undefined ? box.secretKey : o.token;
    if (token !== null) headers.set("authorization", `${o.scheme ?? "Zoho-oauthtoken"} ${token}`);
    let body: string | undefined;
    if (o.json !== undefined) {
      body = JSON.stringify(o.json);
      headers.set("content-type", "application/json");
    } else if (o.form !== undefined) {
      body = typeof o.form === "string" ? o.form : new URLSearchParams(o.form).toString();
      headers.set("content-type", "application/x-www-form-urlencoded;charset=UTF-8");
    }
    const res = await fetch(url, { method, headers, body });
    const raw = await res.text();
    transcript.push(raw);
    let parsed: any = raw;
    try {
      parsed = JSON.parse(raw);
    } catch {
      /* not JSON */
    }
    return { status: res.status, body: parsed, headers: res.headers, raw };
  };
  return {
    org,
    call,
    get: (p: string, o?: CallOpts) => call("GET", p, o),
    post: (p: string, o?: CallOpts) => call("POST", p, o),
    put: (p: string, o?: CallOpts) => call("PUT", p, o),
    del: (p: string, o?: CallOpts) => call("DELETE", p, o),
  };
}
type Books = ReturnType<typeof books>;

const fresh = (name: string): Box => {
  const sb = srv.core.createSandbox({ name });
  srv.core.store.setAppEnabled(sb.id, "zoho", true);
  return sb;
};
const rowsOf = (box: Box = srv.sandbox) => srv.core.activity(box.id, { appId: "zoho" });

let seq = 0;
const unique = (p: string) => `${p} ${Date.now().toString(36)}${++seq}`;

async function customer(b: Books, name = unique("Customer"), extra: Record<string, unknown> = {}) {
  const email = `${name.toLowerCase().replace(/[^a-z0-9]+/g, "")}@example.com`;
  const r = await b.post("/contacts", { json: { contact_name: name, contact_type: "customer", contact_persons: [{ first_name: "Pat", last_name: "Lee", email, is_primary_contact: true }], ...extra } });
  expect(r.status).toBe(201);
  return r.body.contact;
}
async function item(b: Books, name = unique("Item"), rate = 100) {
  const r = await b.post("/items", { json: { name, rate } });
  expect(r.status).toBe(201);
  return r.body.item;
}
async function invoice(b: Books, customerId: string, lines: unknown[] = [{ name: "Spring cleanup", rate: 250, quantity: 2 }], extra: Record<string, unknown> = {}, query: CallOpts["query"] = {}) {
  const r = await b.post("/invoices", { json: { customer_id: customerId, line_items: lines, ...extra }, query });
  expect(r.status).toBe(201);
  return r.body.invoice;
}

beforeAll(async () => {
  srv = await startTestServer({ apps: ["zoho"] });
});
afterEach(() => {
  for (const sb of srv.core.store.listSandboxes()) srv.core.setBehavior(sb.id, "zoho", { mode: "normal" });
  srv.core.clock = () => Date.now();
});
afterAll(async () => {
  await srv.stop();
});

/* ------------------------------------------------------------------ */

describe("Zoho Books: tokens and the shape of its errors", () => {
  it("refuses a call with no token in Zoho's own error shape: 401 { code: 57 }", async () => {
    const b = books(srv.sandbox);
    const r = await b.get("/contacts", { token: null });
    expect(r.status).toBe(401);
    expect(r.body).toEqual({ code: 57, message: "You are not authorized to perform this operation" });
    expect(r.headers.get("content-type")).toMatch(/^application\/json/);
  });

  it("refuses a wrong token, whichever scheme carries it", async () => {
    const b = books(srv.sandbox);
    for (const scheme of ["Zoho-oauthtoken", "Bearer"] as const) {
      const r = await b.get("/contacts", { token: "1000.deadbeefdeadbeef.deadbeefdeadbeef", scheme });
      expect(r.status).toBe(401);
      expect(r.body).toEqual({ code: 57, message: "You are not authorized to perform this operation" });
    }
    const keyish = await b.get("/contacts", { token: "lk_secret_deadbeefdeadbeef" });
    expect(keyish.status).toBe(401);
    expect(keyish.body.code).toBe(57);
  });

  it("takes the sandbox's secret key as the access token, as Zoho-oauthtoken or as Bearer", async () => {
    const b = books(srv.sandbox);
    expect((await b.get("/contacts")).status).toBe(200);
    expect((await b.get("/contacts", { scheme: "Bearer" })).status).toBe(200);
  });

  it("every call but the organization list needs organization_id: missing or malformed is code 2, someone else's is code 57", async () => {
    const b = books(srv.sandbox);
    const missing = await b.get("/contacts", { org: null });
    expect(missing.status).toBe(400);
    expect(missing.body).toEqual({ code: 2, message: "Invalid value passed for organization_id" });
    const bad = await b.get("/contacts", { org: "not-a-number" });
    expect(bad.status).toBe(400);
    expect(bad.body.code).toBe(2);
    const other = await b.get("/contacts", { org: "10234695" });
    expect(other.status).toBe(401);
    expect(other.body).toEqual({ code: 57, message: "You are not authorized to perform this operation" });
    // the organization list is the one call that does not need it, and the header form works too
    expect((await b.get("/organizations", { org: null })).status).toBe(200);
    expect((await b.get("/contacts", { org: null, headers: { "X-com-zoho-organizationid": b.org } })).status).toBe(200);
  });

  it("answers a path it has nothing at with Zoho's own 404, and an unknown record with code 1002", async () => {
    const b = books(srv.sandbox);
    const nothing = await b.get("/nonsense");
    expect(nothing.status).toBe(404);
    expect(nothing.body).toEqual({ code: 5, message: "Invalid URL Passed" });
    for (const [path, what] of [["/contacts/460000000999999", "Contact"], ["/invoices/460000000999999", "Invoice"], ["/items/460000000999999", "Item"], ["/customerpayments/460000000999999", "Payment"]] as const) {
      const r = await b.get(path);
      expect(r.status).toBe(404);
      expect(r.body).toEqual({ code: 1002, message: `${what} does not exist.` });
    }
  });

  it("sends no webhooks: events are empty, and the notes say the real one does (from workflow rules) and this fake does not", () => {
    expect(zohoApp.events ?? []).toEqual([]);
    expect(zohoApp.notes!.length).toBeGreaterThan(3);
    const notes = zohoApp.notes!.join(" ");
    expect(notes).toMatch(/real Zoho Books sends webhooks from workflow rules/);
    expect(notes).toMatch(/X-Zoho-Webhook-Signature/);
    expect(notes).toMatch(/this fake has no workflow rules and sends none/);
    // nothing claims Zoho Books itself has none
    expect(notes).not.toMatch(/Zoho Books (has|sends) no webhooks/i);
  });
});

describe("Zoho Books: organizations", () => {
  it("lists one organization, Maple Crew Landscaping, with an 11-digit id made from the sandbox", async () => {
    const b = books(srv.sandbox);
    const r = await b.get("/organizations", { org: null });
    expect(r.status).toBe(200);
    expect(r.body.code).toBe(0);
    expect(r.body.message).toBe("success");
    expect(r.body.organizations).toHaveLength(1);
    const org = r.body.organizations[0];
    expect(org.name).toBe("Maple Crew Landscaping");
    expect(org.organization_id).toMatch(/^\d{11}$/);
    expect(org.organization_id).toBe(zohoOrgId(srv.sandbox.publicKey));
    expect(org.currency_code).toBe("USD");
    expect(org.is_default_org).toBe(true);
  });

  it("gives each sandbox its own organization id, the same one every time, and never the secret key", async () => {
    const a = fresh("zoho-org-a");
    const c = fresh("zoho-org-c");
    const ids = [books(a), books(c), books(srv.sandbox)].map((x) => x.org);
    expect(new Set(ids).size).toBe(3);
    const again = await books(a).get("/organizations", { org: null });
    expect(again.body.organizations[0].organization_id).toBe(ids[0]);
    expect(again.raw).not.toContain(a.secretKey);
  });

  it("gets one organization by id, and a wrong id is code 1002", async () => {
    const b = books(srv.sandbox);
    const ok = await b.get(`/organizations/${b.org}`);
    expect(ok.status).toBe(200);
    expect(ok.body.organization.organization_id).toBe(b.org);
    const wrong = await b.get("/organizations/11111111111");
    expect(wrong.status).toBe(404);
    expect(wrong.body.code).toBe(1002);
  });
});

describe("Zoho Books: contacts", () => {
  it("creates a customer from JSON: 201, Zoho's message, a long numeric id, its contact person", async () => {
    const b = books(srv.sandbox);
    const r = await b.post("/contacts", {
      json: {
        contact_name: "Maple Ridge HOA",
        company_name: "Maple Ridge HOA",
        contact_type: "customer",
        contact_persons: [{ first_name: "Rosa", last_name: "Alvarez", email: "board@mapleridge.example", phone: "(555) 010-4400" }],
      },
    });
    expect(r.status).toBe(201);
    expect(r.body).toMatchObject({ code: 0, message: "The contact has been created" });
    const c = r.body.contact;
    expect(c.contact_id).toMatch(/^\d{15,}$/);
    expect(c).toMatchObject({ contact_name: "Maple Ridge HOA", contact_type: "customer", status: "active", currency_code: "USD", email: "board@mapleridge.example", outstanding_receivable_amount: 0 });
    expect(c.contact_persons).toHaveLength(1);
    expect(c.contact_persons[0]).toMatchObject({ first_name: "Rosa", last_name: "Alvarez", email: "board@mapleridge.example", is_primary_contact: true });
    expect(c.contact_persons[0].contact_person_id).toMatch(/^\d{15,}$/);
    expect(c.primary_contact_id).toBe(c.contact_persons[0].contact_person_id);
  });

  it("takes the classic form body, JSONString=<json>, and the same JSON in the query string", async () => {
    const b = books(srv.sandbox);
    const form = await b.post("/contacts", { form: { JSONString: JSON.stringify({ contact_name: unique("Form Co"), contact_type: "customer" }) } });
    expect(form.status).toBe(201);
    expect(form.body.contact.contact_name).toMatch(/^Form Co/);
    const query = await b.post("/contacts", { query: { JSONString: JSON.stringify({ contact_name: unique("Query Co"), contact_type: "vendor" }) } });
    expect(query.status).toBe(201);
    expect(query.body.contact.contact_type).toBe("vendor");
    const broken = await b.post("/contacts", { form: "JSONString=%7Bnot-json" });
    expect(broken.status).toBe(400);
    expect(broken.body).toEqual({ code: 14, message: "Invalid value passed for JSONString" });
  });

  it("refuses a missing name, an unknown contact_type and a repeated name, with Zoho's codes", async () => {
    const b = books(srv.sandbox);
    const noName = await b.post("/contacts", { json: { contact_type: "customer" } });
    expect(noName.status).toBe(400);
    expect(noName.body).toEqual({ code: 1, message: "Invalid value passed for contact_name" });
    const badType = await b.post("/contacts", { json: { contact_name: "Whoever", contact_type: "landlord" } });
    expect(badType.status).toBe(400);
    expect(badType.body).toEqual({ code: 1, message: "Invalid value passed for contact_type" });
    const name = unique("Twice");
    await customer(b, name);
    const dup = await b.post("/contacts", { json: { contact_name: name.toUpperCase(), contact_type: "customer" } });
    expect(dup.status).toBe(400);
    expect(dup.body.code).toBe(3062);
    expect(dup.body.message).toContain("already exists");
  });

  it("lists with Zoho's envelope and page_context, and filters by name, status and type", async () => {
    const box = fresh("zoho-contacts");
    const b = books(box);
    for (const n of ["Alder Cafe", "Birch Dental", "Cedar HOA", "Dune Storage", "Elm Vet"]) await customer(b, n);
    const vendor = await b.post("/contacts", { json: { contact_name: "Soil Supply Co", contact_type: "vendor" } });
    expect(vendor.status).toBe(201);

    const all = await b.get("/contacts");
    expect(all.status).toBe(200);
    expect(all.body.code).toBe(0);
    expect(all.body.message).toBe("success");
    expect(all.body.contacts.map((c: any) => c.contact_name)).toEqual(["Alder Cafe", "Birch Dental", "Cedar HOA", "Dune Storage", "Elm Vet", "Soil Supply Co"]);
    expect(all.body.page_context).toEqual({ page: 1, per_page: 200, has_more_page: false, report_name: "Contacts", applied_filter: "Status.All", sort_column: "contact_name", sort_order: "A" });
    expect(all.body.contacts[0]).toMatchObject({ contact_type: "customer", status: "active", outstanding_receivable_amount: 0 });

    const contains = await b.get("/contacts", { query: { contact_name_contains: "dental" } });
    expect(contains.body.contacts.map((c: any) => c.contact_name)).toEqual(["Birch Dental"]);
    const vendors = await b.get("/contacts", { query: { contact_type: "vendor" } });
    expect(vendors.body.contacts.map((c: any) => c.contact_name)).toEqual(["Soil Supply Co"]);

    const id = (await b.get("/contacts", { query: { contact_name_contains: "Elm" } })).body.contacts[0].contact_id;
    expect((await b.post(`/contacts/${id}/inactive`)).body).toEqual({ code: 0, message: "The contact has been marked as inactive." });
    const inactive = await b.get("/contacts", { query: { status: "inactive" } });
    expect(inactive.body.contacts.map((c: any) => c.contact_name)).toEqual(["Elm Vet"]);
    expect(inactive.body.page_context.applied_filter).toBe("Status.Inactive");
    const active = await b.get("/contacts", { query: { status: "active" } });
    expect(active.body.contacts).toHaveLength(5);
    expect((await b.post(`/contacts/${id}/active`)).body.message).toBe("The contact has been marked as active.");
    expect((await b.get("/contacts", { query: { status: "inactive" } })).body.contacts).toHaveLength(0);
  });

  it("pages with page and per_page, and sorts with sort_column and sort_order", async () => {
    const box = fresh("zoho-paging");
    const b = books(box);
    for (const n of ["A One", "B Two", "C Three", "D Four", "E Five"]) await customer(b, n);
    const first = await b.get("/contacts", { query: { per_page: 2, page: 1 } });
    expect(first.body.contacts.map((c: any) => c.contact_name)).toEqual(["A One", "B Two"]);
    expect(first.body.page_context).toMatchObject({ page: 1, per_page: 2, has_more_page: true });
    const last = await b.get("/contacts", { query: { per_page: 2, page: 3 } });
    expect(last.body.contacts.map((c: any) => c.contact_name)).toEqual(["E Five"]);
    expect(last.body.page_context).toMatchObject({ page: 3, per_page: 2, has_more_page: false });
    const desc = await b.get("/contacts", { query: { sort_column: "contact_name", sort_order: "D", per_page: 2 } });
    expect(desc.body.contacts.map((c: any) => c.contact_name)).toEqual(["E Five", "D Four"]);
    expect(desc.body.page_context).toMatchObject({ sort_column: "contact_name", sort_order: "D" });
    const badSort = await b.get("/contacts", { query: { sort_column: "no_such_column" } });
    expect(badSort.status).toBe(400);
    expect(badSort.body.code).toBe(1);
  });

  it("sorts items by the columns Zoho names: name, rate and tax_name", async () => {
    const box = fresh("zoho-item-sort");
    const b = books(box);
    await item(b, "B mid", 50);
    await item(b, "A dear", 90);
    await item(b, "C cheap", 10);
    const names = async (query: Record<string, string>) => (await b.get("/items", { query })).body.items.map((i: any) => i.name);
    expect(await names({ sort_column: "rate", sort_order: "A" })).toEqual(["C cheap", "B mid", "A dear"]);
    expect(await names({ sort_column: "name", sort_order: "D" })).toEqual(["C cheap", "B mid", "A dear"]);
    // items here carry no tax, so tax_name is accepted and leaves the order alone
    const byTax = await b.get("/items", { query: { sort_column: "tax_name" } });
    expect(byTax.status).toBe(200);
    expect(byTax.body.items).toHaveLength(3);
    expect(byTax.body.page_context).toMatchObject({ sort_column: "tax_name", sort_order: "A" });
    expect((await b.get("/items", { query: { sort_column: "no_such_column" } })).status).toBe(400);
  });

  it("gets, updates and deletes a contact; one with transactions can only be marked inactive", async () => {
    const b = books(srv.sandbox);
    const c = await customer(b, unique("Update Co"));
    const got = await b.get(`/contacts/${c.contact_id}`);
    expect(got.status).toBe(200);
    expect(got.body.contact).toMatchObject({ contact_id: c.contact_id, contact_name: c.contact_name, contact_type: "customer" });
    expect(got.body.contact.contact_persons).toHaveLength(1);

    const renamed = unique("Renamed Co");
    const put = await b.put(`/contacts/${c.contact_id}`, { json: { contact_name: renamed, contact_persons: [{ first_name: "Sam", last_name: "Ng", email: "sam@example.com" }] } });
    expect(put.status).toBe(200);
    expect(put.body).toMatchObject({ code: 0, message: "Contact has been updated successfully" });
    expect(put.body.contact.contact_name).toBe(renamed);
    expect(put.body.contact.contact_persons).toHaveLength(2);
    expect(put.body.contact.contact_persons.filter((p: any) => p.is_primary_contact)).toHaveLength(1);

    const inv = await invoice(b, c.contact_id);
    expect(inv.customer_name).toBe(renamed);
    const blocked = await b.del(`/contacts/${c.contact_id}`);
    expect(blocked.status).toBe(400);
    expect(blocked.body.code).toBe(1);
    expect(blocked.body.message).toMatch(/has transactions/);

    const clean = await customer(b, unique("Delete Co"));
    const del = await b.del(`/contacts/${clean.contact_id}`);
    expect(del.status).toBe(200);
    expect(del.body).toEqual({ code: 0, message: "The contact has been deleted." });
    expect((await b.get(`/contacts/${clean.contact_id}`)).body).toEqual({ code: 1002, message: "Contact does not exist." });
  });
});

describe("Zoho Books: items", () => {
  it("creates, lists, gets, updates, deactivates and deletes an item", async () => {
    const box = fresh("zoho-items");
    const b = books(box);
    const made = await b.post("/items", { json: { name: "Mulch delivery and spread", rate: 95, description: "Hardwood mulch", unit: "yard", sku: "MULCH-1" } });
    expect(made.status).toBe(201);
    expect(made.body).toMatchObject({ code: 0, message: "The item has been added." });
    const it1 = made.body.item;
    expect(it1.item_id).toMatch(/^\d{15,}$/);
    expect(it1).toMatchObject({ name: "Mulch delivery and spread", rate: 95, status: "active", product_type: "service", sku: "MULCH-1" });
    await item(b, "Weekly lawn mowing", 60);

    const list = await b.get("/items");
    expect(list.body.items.map((i: any) => i.name)).toEqual(["Mulch delivery and spread", "Weekly lawn mowing"]);
    expect(list.body.page_context).toMatchObject({ report_name: "Items", sort_column: "name", sort_order: "A", has_more_page: false });
    expect((await b.get("/items", { query: { name_contains: "mow" } })).body.items).toHaveLength(1);

    expect((await b.get(`/items/${it1.item_id}`)).body.item.rate).toBe(95);
    const put = await b.put(`/items/${it1.item_id}`, { json: { rate: 105, name: "Mulch delivery" } });
    expect(put.status).toBe(200);
    expect(put.body.message).toBe("Item details have been saved.");
    expect(put.body.item).toMatchObject({ rate: 105, name: "Mulch delivery" });

    expect((await b.post(`/items/${it1.item_id}/inactive`)).body.message).toBe("The item has been marked as inactive.");
    expect((await b.get("/items", { query: { status: "active" } })).body.items.map((i: any) => i.name)).toEqual(["Weekly lawn mowing"]);
    expect((await b.get("/items", { query: { status: "inactive" } })).body.items.map((i: any) => i.name)).toEqual(["Mulch delivery"]);
    expect((await b.post(`/items/${it1.item_id}/active`)).body.message).toBe("The item has been marked as active.");

    const del = await b.del(`/items/${it1.item_id}`);
    expect(del.body).toEqual({ code: 0, message: "The item has been deleted." });
    expect((await b.get(`/items/${it1.item_id}`)).body).toEqual({ code: 1002, message: "Item does not exist." });
  });

  it("needs a name and a rate, refuses a repeated name, and keeps an item that is on an invoice", async () => {
    const box = fresh("zoho-items-2");
    const b = books(box);
    expect((await b.post("/items", { json: { rate: 5 } })).body).toEqual({ code: 1, message: "Invalid value passed for name" });
    expect((await b.post("/items", { json: { name: "No rate" } })).body).toEqual({ code: 1, message: "Invalid value passed for rate" });
    const it1 = await item(b, "Sod installation", 11);
    const dup = await b.post("/items", { json: { name: "sod installation", rate: 12 } });
    expect(dup.status).toBe(400);
    expect(dup.body.message).toMatch(/already exists/);
    const c = await customer(b);
    await invoice(b, c.contact_id, [{ item_id: it1.item_id, quantity: 3 }]);
    const del = await b.del(`/items/${it1.item_id}`);
    expect(del.status).toBe(400);
    expect(del.body.message).toMatch(/used in transactions/);
  });
});

describe("Zoho Books: invoices", () => {
  it("numbers invoices INV-000001 and up on an empty sandbox, works out totals and dates, and starts as a draft", async () => {
    const box = fresh("zoho-invoices");
    const b = books(box);
    const c = await customer(b, "Maple Ridge HOA");
    const spring = await item(b, "Spring cleanup", 350);
    const r = await b.post("/invoices", {
      json: { customer_id: c.contact_id, date: "2026-04-10", line_items: [{ item_id: spring.item_id, quantity: 2, description: "Front and back" }, { name: "Mulch", rate: 95.5, quantity: 1 }] },
    });
    expect(r.status).toBe(201);
    expect(r.body).toMatchObject({ code: 0, message: "The invoice has been created." });
    const inv = r.body.invoice;
    expect(inv.invoice_id).toMatch(/^\d{15,}$/);
    expect(inv).toMatchObject({ invoice_number: "INV-000001", status: "draft", customer_id: c.contact_id, customer_name: "Maple Ridge HOA", date: "2026-04-10", due_date: "2026-04-25", payment_terms: 15, currency_code: "USD" });
    expect(inv.sub_total).toBe(795.5);
    expect(inv.total).toBe(795.5);
    expect(inv.balance).toBe(795.5);
    expect(inv.line_items).toHaveLength(2);
    expect(inv.line_items[0]).toMatchObject({ item_id: spring.item_id, name: "Spring cleanup", rate: 350, quantity: 2, item_total: 700 });
    expect(inv.line_items[0].line_item_id).toMatch(/^\d{15,}$/);
    expect((await invoice(b, c.contact_id)).invoice_number).toBe("INV-000002");
    // a drafted invoice is not money anyone owes yet
    expect((await b.get(`/contacts/${c.contact_id}`)).body.contact.outstanding_receivable_amount).toBe(0);
  });

  it("works out a due date from the customer's terms, takes a discount, and a given invoice_number moves the counter on", async () => {
    const box = fresh("zoho-invoices-2");
    const b = books(box);
    const c = await customer(b, unique("Terms Co"), { payment_terms: 30 });
    const inv = await invoice(b, c.contact_id, [{ name: "Tree pruning", rate: 280, quantity: 1, discount: "10%" }], { date: "2026-05-01", discount: 12 });
    expect(inv.due_date).toBe("2026-05-31");
    expect(inv.payment_terms_label).toBe("Net 30");
    expect(inv.line_items[0].discount_amount).toBe(28);
    expect(inv.sub_total).toBe(252);
    expect(inv.total).toBe(240);
    const custom = await invoice(b, c.contact_id, [{ name: "x", rate: 1 }], { invoice_number: "INV-000100" });
    expect(custom.invoice_number).toBe("INV-000100");
    expect((await invoice(b, c.contact_id)).invoice_number).toBe("INV-000101");
    const dup = await b.post("/invoices", { json: { customer_id: c.contact_id, invoice_number: "INV-000100", line_items: [{ name: "x", rate: 1 }] } });
    expect(dup.status).toBe(400);
    expect(dup.body.message).toMatch(/already exists/);
  });

  it("refuses an invoice with no customer, an unknown customer, a vendor, no lines or a bad date", async () => {
    const b = books(srv.sandbox);
    const c = await customer(b);
    const vendor = (await b.post("/contacts", { json: { contact_name: unique("Vendor"), contact_type: "vendor" } })).body.contact;
    const line = [{ name: "x", rate: 1 }];
    const cases: Array<[unknown, string]> = [
      [{ line_items: line }, "customer_id"],
      [{ customer_id: "460000000999999", line_items: line }, "customer_id"],
      [{ customer_id: vendor.contact_id, line_items: line }, "customer_id"],
      [{ customer_id: c.contact_id }, "line_items"],
      [{ customer_id: c.contact_id, line_items: [] }, "line_items"],
      [{ customer_id: c.contact_id, line_items: line, date: "April 3rd" }, "date"],
      [{ customer_id: c.contact_id, line_items: [{ quantity: 1 }] }, "name"],
    ];
    for (const [json, field] of cases) {
      const r = await b.post("/invoices", { json });
      expect(r.status).toBe(400);
      expect(r.body).toEqual({ code: 1, message: `Invalid value passed for ${field}` });
    }
  });

  it("moves through sent, draft to sent by email, and void, with Zoho's messages", async () => {
    const b = books(srv.sandbox);
    const c = await customer(b, unique("Status Co"));
    const inv = await invoice(b, c.contact_id);
    expect(inv.status).toBe("draft");

    const sent = await b.post(`/invoices/${inv.invoice_id}/status/sent`);
    expect(sent.status).toBe(200);
    expect(sent.body).toEqual({ code: 0, message: "Invoice status has been changed to Sent." });
    const got = await b.get(`/invoices/${inv.invoice_id}`);
    expect(got.body.invoice.status).toBe("sent");
    expect((await b.get(`/contacts/${c.contact_id}`)).body.contact.outstanding_receivable_amount).toBe(500);

    const mailed = await invoice(b, c.contact_id);
    const email = await b.post(`/invoices/${mailed.invoice_id}/email`, { json: { to_mail_ids: ["billing@statusco.example"], subject: "Your invoice", body: "Thanks!" } });
    expect(email.status).toBe(200);
    expect(email.body).toEqual({ code: 0, message: "Your invoice has been sent." });
    const after = (await b.get(`/invoices/${mailed.invoice_id}`)).body.invoice;
    expect(after).toMatchObject({ status: "sent", is_emailed: true });
    // with no address given it goes to the customer's primary contact person
    const again = await b.post(`/invoices/${mailed.invoice_id}/email`, { json: {} });
    expect(again.status).toBe(200);
    // a customer with nobody to write to cannot be emailed
    const lonely = (await b.post("/contacts", { json: { contact_name: unique("Lonely"), contact_type: "customer" } })).body.contact;
    const lonelyInv = await invoice(b, lonely.contact_id);
    const nobody = await b.post(`/invoices/${lonelyInv.invoice_id}/email`, { json: {} });
    expect(nobody.status).toBe(400);
    expect(nobody.body).toEqual({ code: 1, message: "Invalid value passed for to_mail_ids" });

    const voided = await b.post(`/invoices/${inv.invoice_id}/status/void`);
    expect(voided.status).toBe(200);
    expect(voided.body).toEqual({ code: 0, message: "Invoice status has been changed to Void." });
    const gone = (await b.get(`/invoices/${inv.invoice_id}`)).body.invoice;
    expect(gone).toMatchObject({ status: "void", balance: 0, total: 500 });
    // void means nobody owes it: only the second invoice (500) is still owed
    expect((await b.get(`/contacts/${c.contact_id}`)).body.contact.outstanding_receivable_amount).toBe(500);
    const edit = await b.put(`/invoices/${inv.invoice_id}`, { json: { notes: "late edit" } });
    expect(edit.status).toBe(400);
    expect(edit.body.message).toMatch(/voided invoice cannot be edited/);
    expect((await b.post(`/invoices/${inv.invoice_id}/email`, { json: {} })).status).toBe(400);
  });

  it("sends it on creation with ?send=true, and a sent invoice past its due date reads overdue", async () => {
    const b = books(srv.sandbox);
    const c = await customer(b, unique("Late Co"));
    const sentNow = await invoice(b, c.contact_id, undefined, {}, { send: "true" });
    expect(sentNow.status).toBe("sent");
    const late = await invoice(b, c.contact_id, [{ name: "Hedge trimming", rate: 120, quantity: 1 }], { date: "2020-01-02", due_date: "2020-01-17" }, { send: "true" });
    expect(late.status).toBe("overdue");
    const got = (await b.get(`/invoices/${late.invoice_id}`)).body.invoice;
    expect(got.status).toBe("overdue");
    const list = await b.get("/invoices", { query: { customer_id: c.contact_id, status: "overdue" } });
    expect(list.body.invoices.map((i: any) => i.invoice_id)).toEqual([late.invoice_id]);
    expect(list.body.invoices[0].due_days).toMatch(/^Overdue by \d+ days$/);
    expect(list.body.page_context.applied_filter).toBe("Status.OverDue");
    const viaFilterBy = await b.get("/invoices", { query: { customer_id: c.contact_id, filter_by: "Status.Overdue" } });
    expect(viaFilterBy.body.invoices).toHaveLength(1);
    // "sent" is its own status: the late one is not in it
    const onlySent = await b.get("/invoices", { query: { customer_id: c.contact_id, status: "sent" } });
    expect(onlySent.body.invoices.map((i: any) => i.invoice_id)).toEqual([sentNow.invoice_id]);
    const unpaid = await b.get("/invoices", { query: { customer_id: c.contact_id, status: "unpaid" } });
    expect(unpaid.body.invoices).toHaveLength(2);
  });

  it("answers a list with page_context and the shorter row, and a get with line items, payments and invoice_url", async () => {
    const box = fresh("zoho-invoices-3");
    const b = books(box);
    const c = await customer(b, "Pine Court Dental");
    const inv = await invoice(b, c.contact_id, [{ name: "Mulch delivery and spread", rate: 690, quantity: 1 }], {}, { send: "true" });
    const list = await b.get("/invoices");
    expect(list.status).toBe(200);
    expect(list.body.code).toBe(0);
    expect(list.body.page_context).toEqual({ page: 1, per_page: 200, has_more_page: false, report_name: "Invoices", applied_filter: "Status.All", sort_column: "created_time", sort_order: "D" });
    const row = list.body.invoices[0];
    expect(row).toMatchObject({ invoice_id: inv.invoice_id, invoice_number: "INV-000001", customer_name: "Pine Court Dental", status: "sent", total: 690, balance: 690, currency_code: "USD" });
    expect(row.line_items).toBeUndefined();

    const got = (await b.get(`/invoices/${inv.invoice_id}`)).body.invoice;
    expect(got.line_items).toHaveLength(1);
    expect(got.payments).toEqual([]);
    expect(got.invoice_url).toMatch(new RegExp(`^${base().replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}/`));
    expect(got.invoice_url).not.toContain(box.secretKey);
    expect(got.invoice_url).not.toContain(box.publicKey);
    expect(got.invoice_hash).toBeUndefined();
  });

  it("updates an invoice's lines and totals, and deletes one that has no payments", async () => {
    const b = books(srv.sandbox);
    const c = await customer(b, unique("Edit Co"));
    const inv = await invoice(b, c.contact_id, [{ name: "Fertilizer treatment", rate: 85, quantity: 1 }], {}, { send: "true" });
    const put = await b.put(`/invoices/${inv.invoice_id}`, { json: { line_items: [{ name: "Fertilizer treatment", rate: 85, quantity: 3 }], notes: "Gate code 4471" } });
    expect(put.status).toBe(200);
    expect(put.body).toMatchObject({ code: 0, message: "Invoice information has been updated." });
    expect(put.body.invoice).toMatchObject({ total: 255, balance: 255, notes: "Gate code 4471", status: "sent" });
    const del = await b.del(`/invoices/${inv.invoice_id}`);
    expect(del.body).toEqual({ code: 0, message: "The invoice has been deleted." });
    expect((await b.get(`/invoices/${inv.invoice_id}`)).status).toBe(404);
  });
});

describe("Zoho Books: customer payments", () => {
  it("applies a payment to an invoice: partly paid, then paid, and the customer's balance follows", async () => {
    const box = fresh("zoho-payments");
    const b = books(box);
    const c = await customer(b, "Harbor Street Bakery");
    const inv = await invoice(b, c.contact_id, [{ name: "Flower bed planting", rate: 250, quantity: 2 }], {}, { send: "true" });
    expect((await b.get(`/contacts/${c.contact_id}`)).body.contact.outstanding_receivable_amount).toBe(500);

    const part = await b.post("/customerpayments", { json: { customer_id: c.contact_id, payment_mode: "check", amount: 200, date: "2026-04-12", reference_number: "CHK-7", invoices: [{ invoice_id: inv.invoice_id, amount_applied: 200 }] } });
    expect(part.status).toBe(201);
    expect(part.body).toMatchObject({ code: 0, message: "The payment has been created." });
    const pay = part.body.payment;
    expect(pay.payment_id).toMatch(/^\d{15,}$/);
    expect(pay).toMatchObject({ amount: 200, unused_amount: 0, payment_mode: "check", customer_id: c.contact_id, customer_name: "Harbor Street Bakery", date: "2026-04-12", reference_number: "CHK-7" });
    expect(pay.invoices).toEqual([expect.objectContaining({ invoice_id: inv.invoice_id, invoice_number: "INV-000001", amount_applied: 200, balance_amount: 300, invoice_amount: 500 })]);
    let now = (await b.get(`/invoices/${inv.invoice_id}`)).body.invoice;
    expect(now).toMatchObject({ status: "partially_paid", balance: 300, payment_made: 200, last_payment_date: "2026-04-12" });
    expect(now.payments).toHaveLength(1);
    expect(now.payments[0]).toMatchObject({ payment_id: pay.payment_id, amount: 200 });
    expect((await b.get(`/contacts/${c.contact_id}`)).body.contact.outstanding_receivable_amount).toBe(300);

    const rest = await b.post("/customerpayments", { json: { customer_id: c.contact_id, payment_mode: "banktransfer", amount: 300, invoices: [{ invoice_id: inv.invoice_id, amount_applied: 300 }] } });
    expect(rest.status).toBe(201);
    now = (await b.get(`/invoices/${inv.invoice_id}`)).body.invoice;
    expect(now).toMatchObject({ status: "paid", balance: 0, payment_made: 500 });
    expect(now.payments).toHaveLength(2);
    expect((await b.get(`/contacts/${c.contact_id}`)).body.contact.outstanding_receivable_amount).toBe(0);
    expect((await b.get("/invoices", { query: { status: "paid" } })).body.invoices.map((i: any) => i.invoice_id)).toEqual([inv.invoice_id]);
  });

  it("refuses what Zoho refuses: over-applying, another customer's invoice, a void invoice, missing fields", async () => {
    const b = books(srv.sandbox);
    const c = await customer(b, unique("Pays Co"));
    const other = await customer(b, unique("Other Co"));
    const inv = await invoice(b, c.contact_id, [{ name: "x", rate: 100, quantity: 1 }], {}, { send: "true" });
    const theirs = await invoice(b, other.contact_id, [{ name: "x", rate: 100, quantity: 1 }], {}, { send: "true" });
    const voided = await invoice(b, c.contact_id, [{ name: "x", rate: 100, quantity: 1 }], {}, { send: "true" });
    await b.post(`/invoices/${voided.invoice_id}/status/void`);
    const pay = (json: Record<string, unknown>) => b.post("/customerpayments", { json: { customer_id: c.contact_id, payment_mode: "cash", ...json } });

    const over = await pay({ amount: 150, invoices: [{ invoice_id: inv.invoice_id, amount_applied: 150 }] });
    expect(over.status).toBe(400);
    expect(over.body.code).toBe(1);
    expect(over.body.message).toMatch(/more than its balance due/);
    const tooMuch = await pay({ amount: 50, invoices: [{ invoice_id: inv.invoice_id, amount_applied: 80 }] });
    expect(tooMuch.status).toBe(400);
    expect(tooMuch.body.message).toMatch(/more than the payment amount/);
    expect((await pay({ amount: 100, invoices: [{ invoice_id: theirs.invoice_id, amount_applied: 100 }] })).body.message).toMatch(/belongs to/);
    expect((await pay({ amount: 100, invoices: [{ invoice_id: voided.invoice_id, amount_applied: 100 }] })).body.message).toMatch(/void/);
    expect((await pay({ amount: 100, invoices: [{ invoice_id: "460000000999999", amount_applied: 100 }] })).body).toEqual({ code: 1, message: "Invalid value passed for invoice_id" });
    expect((await pay({ amount: 0 })).body).toEqual({ code: 1, message: "Invalid value passed for amount" });
    expect((await pay({})).body).toEqual({ code: 1, message: "Invalid value passed for amount" });
    expect((await b.post("/customerpayments", { json: { customer_id: c.contact_id, amount: 5 } })).body).toEqual({ code: 1, message: "Invalid value passed for payment_mode" });
    expect((await b.post("/customerpayments", { json: { payment_mode: "cash", amount: 5 } })).body).toEqual({ code: 1, message: "Invalid value passed for customer_id" });
    // none of it went through
    expect((await b.get(`/invoices/${inv.invoice_id}`)).body.invoice).toMatchObject({ balance: 100, status: "sent" });
  });

  it("keeps an unapplied payment as the customer's unused credit, and lists and gets payments under both list names", async () => {
    const box = fresh("zoho-payments-2");
    const b = books(box);
    const c = await customer(b, "Dana Whitfield");
    const made = await b.post("/customerpayments", { form: { JSONString: JSON.stringify({ customer_id: c.contact_id, payment_mode: "cash", amount: 75, date: "2026-04-01" }) } });
    expect(made.status).toBe(201);
    expect(made.body.payment).toMatchObject({ amount: 75, unused_amount: 75, invoices: [] });
    const contact = (await b.get(`/contacts/${c.contact_id}`)).body.contact;
    expect(contact.unused_credits_receivable_amount).toBe(75);

    const list = await b.get("/customerpayments", { query: { customer_id: c.contact_id } });
    expect(list.status).toBe(200);
    expect(list.body.page_context).toMatchObject({ page: 1, has_more_page: false, report_name: "Customer Payments" });
    expect(list.body.customerpayments).toHaveLength(1);
    expect(list.body.customer_payments).toEqual(list.body.customerpayments);
    expect(list.body.customerpayments[0]).toMatchObject({ payment_id: made.body.payment.payment_id, customer_name: "Dana Whitfield", amount: 75, unused_amount: 75 });
    const got = await b.get(`/customerpayments/${made.body.payment.payment_id}`);
    expect(got.body.payment.payment_id).toBe(made.body.payment.payment_id);
    expect((await b.get("/customerpayments", { query: { date_start: "2026-05-01" } })).body.customerpayments).toHaveLength(0);
  });

  it("deleting a payment puts the invoice back", async () => {
    const b = books(srv.sandbox);
    const c = await customer(b, unique("Undo Co"));
    const inv = await invoice(b, c.contact_id, [{ name: "x", rate: 300, quantity: 1 }], {}, { send: "true" });
    const pay = (await b.post("/customerpayments", { json: { customer_id: c.contact_id, payment_mode: "cash", amount: 300, invoices: [{ invoice_id: inv.invoice_id, amount_applied: 300 }] } })).body.payment;
    expect((await b.get(`/invoices/${inv.invoice_id}`)).body.invoice.status).toBe("paid");
    const blocked = await b.del(`/invoices/${inv.invoice_id}`);
    expect(blocked.status).toBe(400);
    const voidBlocked = await b.post(`/invoices/${inv.invoice_id}/status/void`);
    expect(voidBlocked.status).toBe(400);
    const del = await b.del(`/customerpayments/${pay.payment_id}`);
    expect(del.body).toEqual({ code: 0, message: "The payment has been deleted." });
    expect((await b.get(`/invoices/${inv.invoice_id}`)).body.invoice).toMatchObject({ status: "sent", balance: 300, payment_made: 0 });
    expect((await b.get(`/customerpayments/${pay.payment_id}`)).body).toEqual({ code: 1002, message: "Payment does not exist." });
  });
});

describe("Zoho Books: OAuth (the accounts server at <address>/zoho)", () => {
  const tokenUrl = (q: Record<string, string> = {}) => `${base()}/oauth/v2/token${Object.keys(q).length ? `?${new URLSearchParams(q)}` : ""}`;
  const revokeUrl = (q: Record<string, string>) => `${base()}/oauth/v2/token/revoke?${new URLSearchParams(q)}`;
  const post = async (url: string, form?: Record<string, string>) => {
    const res = await fetch(url, form ? { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(form).toString() } : { method: "POST" });
    const raw = await res.text();
    transcript.push(raw);
    return { status: res.status, body: JSON.parse(raw) as any, headers: res.headers, raw };
  };
  const unescapeHtml = (s: string) => s.replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");

  /** What the sign-in page's button sends: the form's action and its hidden fields. */
  function formOf(html: string) {
    const action = unescapeHtml(/<form method="post" action="([^"]+)"/.exec(html)![1]!);
    const fields: Record<string, string> = {};
    for (const m of html.matchAll(/<input type="hidden" name="([^"]*)" value="([^"]*)">/g)) fields[unescapeHtml(m[1]!)] = unescapeHtml(m[2]!);
    return { action, fields };
  }

  it("client_credentials gives a 1000.-style access token that works for the Books API in both schemes", async () => {
    const box = fresh("zoho-oauth-cc");
    const r = await post(tokenUrl(), { grant_type: "client_credentials", client_id: box.publicKey, client_secret: box.secretKey, scope: "ZohoBooks.fullaccess.all" });
    expect(r.status).toBe(200);
    expect(r.body.access_token).toMatch(/^1000\.[A-Za-z0-9_-]+\.[0-9a-f]{32}$/);
    expect(r.body).toMatchObject({ token_type: "Bearer", expires_in: 3600, api_domain: base(), scope: "ZohoBooks.fullaccess.all" });
    expect(r.body.refresh_token).toBeUndefined();
    expect(r.headers.get("cache-control")).toMatch(/no-store/);
    const b = books(box);
    const orgs = await b.get("/organizations", { org: null, token: r.body.access_token });
    expect(orgs.status).toBe(200);
    expect(orgs.body.organizations[0].organization_id).toBe(b.org);
    expect((await b.get("/contacts", { token: r.body.access_token, scheme: "Bearer" })).status).toBe(200);
    // the api_domain it names is where the Books calls go
    const viaDomain = await fetch(`${r.body.api_domain}/books/v3/contacts?organization_id=${b.org}`, { headers: { authorization: `Zoho-oauthtoken ${r.body.access_token}` } });
    expect(viaDomain.status).toBe(200);
  });

  it("takes its parameters in the query string, as Zoho's docs show a refresh, with nothing in the body", async () => {
    const box = fresh("zoho-oauth-refresh");
    const r = await post(tokenUrl({ refresh_token: "1000.myownrefreshtoken.fromsettings", client_id: box.publicKey, client_secret: box.secretKey, grant_type: "refresh_token" }));
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ token_type: "Bearer", expires_in: 3600, api_domain: base() });
    expect(r.body.access_token).toMatch(/^1000\./);
    expect((await books(box).get("/contacts", { token: r.body.access_token })).status).toBe(200);
    // a different sandbox's secret finds that sandbox, and its token opens only that sandbox
    const other = fresh("zoho-oauth-refresh-2");
    const o = await post(tokenUrl({ refresh_token: "1000.x.y", client_id: "any", client_secret: other.secretKey, grant_type: "refresh_token" }));
    expect(o.status).toBe(200);
    expect((await books(other).get("/contacts", { token: o.body.access_token })).status).toBe(200);
    const crossed = await books(box).get("/contacts", { token: o.body.access_token });
    expect(crossed.status).toBe(401);
    expect(crossed.body.code).toBe(57);
  });

  it("refuses a wrong client secret, a missing client id and an unknown grant type, each under Zoho's name for it", async () => {
    const box = fresh("zoho-oauth-bad");
    // Zoho: invalid_client_secret is a client_secret that is missing or wrong
    const wrong = await post(tokenUrl(), { grant_type: "client_credentials", client_id: box.publicKey, client_secret: "lk_secret_0000000000000000" });
    expect(wrong.status).toBe(400);
    expect(wrong.body).toEqual({ error: "invalid_client_secret" });
    const none = await post(tokenUrl(), { grant_type: "client_credentials", client_id: box.publicKey });
    expect(none.status).toBe(400);
    expect(none.body.error).toBe("invalid_client_secret");
    // invalid_client is a client_id that is missing
    const noId = await post(tokenUrl(), { grant_type: "client_credentials", client_secret: box.secretKey });
    expect(noId.body.error).toBe("invalid_client");
    // a secret no sandbox owns (the sandbox is found by it, so nothing else can be checked)
    const stranger = await post(tokenUrl(), { grant_type: "client_credentials", client_id: "1000.NOBODY", client_secret: "lk_secret_0000000000000000" });
    expect(stranger.status).toBe(400);
    expect(stranger.body).toEqual({ error: "invalid_client_secret" });
    // Zoho files a grant_type it does not know under invalid_client; one left out is a plain 400
    const grant = await post(tokenUrl(), { grant_type: "password", client_id: "x", client_secret: box.secretKey });
    expect(grant.status).toBe(400);
    expect(grant.body.error).toBe("invalid_client");
    const noGrant = await post(tokenUrl(), { client_id: "x", client_secret: box.secretKey });
    expect(noGrant.status).toBe(400);
    expect(noGrant.body.error).toBe("invalid_request");
    const noRefresh = await post(tokenUrl(), { grant_type: "refresh_token", client_id: "x", client_secret: box.secretKey });
    expect(noRefresh.body.error).toBe("invalid_code");
  });

  it("the sign-in page is plainly Lookalyke's fake, then the code goes back to redirect_uri with accounts-server and location", async () => {
    const box = fresh("zoho-oauth-code");
    const redirect = "http://localhost:3000/zoho/callback";
    const page = await fetch(`${base()}/oauth/v2/auth?${new URLSearchParams({ scope: "ZohoBooks.fullaccess.all", client_id: box.publicKey, response_type: "code", access_type: "offline", redirect_uri: redirect, state: "st-123" })}`);
    expect(page.status).toBe(200);
    expect(page.headers.get("content-type")).toMatch(/text\/html/);
    expect(page.headers.get("x-frame-options")).toBe("DENY");
    const html = await page.text();
    expect(html).toContain("Lookalyke \u00b7 <b>fake Zoho sign-in</b>");
    expect(html).toContain("Not the real thing");
    expect(html).toContain("ZohoBooks.fullaccess.all");
    expect(html).toContain("Dana Whitfield");
    expect(html).not.toContain(box.secretKey);

    const { action, fields } = formOf(html);
    expect(action).toBe(`${base()}/oauth/v2/auth/decision?sb=${box.id}`);
    expect(fields).toMatchObject({ client_id: box.publicKey, redirect_uri: redirect, state: "st-123", access_type: "offline", response_type: "code", user: "owner" });
    const decided = await fetch(action, { method: "POST", redirect: "manual", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(fields).toString() });
    expect(decided.status).toBe(302);
    const to = new URL(decided.headers.get("location")!);
    expect(`${to.origin}${to.pathname}`).toBe(redirect);
    expect(to.searchParams.get("state")).toBe("st-123");
    expect(to.searchParams.get("location")).toBe("us");
    expect(to.searchParams.get("accounts-server")).toBe(base());
    const code = to.searchParams.get("code")!;
    expect(code).toMatch(/^1000\./);

    // the code is swapped for an access token and, because it asked for offline access, a refresh token
    const swapped = await post(tokenUrl(), { grant_type: "authorization_code", client_id: box.publicKey, client_secret: box.secretKey, redirect_uri: redirect, code });
    expect(swapped.status).toBe(200);
    expect(swapped.body.access_token).toMatch(/^1000\./);
    expect(swapped.body.refresh_token).toMatch(/^1000\./);
    expect(swapped.body.scope).toBe("ZohoBooks.fullaccess.all");
    expect((await books(box).get("/contacts", { token: swapped.body.access_token })).status).toBe(200);
    // a code works once
    const twice = await post(tokenUrl(), { grant_type: "authorization_code", client_id: box.publicKey, client_secret: box.secretKey, redirect_uri: redirect, code });
    expect(twice.status).toBe(400);
    expect(twice.body.error).toBe("invalid_code");

    // the refresh token makes more access tokens, until it is revoked
    const refreshed = await post(tokenUrl({ refresh_token: swapped.body.refresh_token, client_id: box.publicKey, client_secret: box.secretKey, grant_type: "refresh_token" }));
    expect(refreshed.status).toBe(200);
    expect(refreshed.body.access_token).not.toBe(swapped.body.access_token);
    expect(refreshed.body.refresh_token).toBeUndefined();
    const revoked = await post(revokeUrl({ token: swapped.body.refresh_token }));
    expect(revoked.status).toBe(200);
    expect(revoked.body).toEqual({ status: "success" });
    const after = await post(tokenUrl({ refresh_token: swapped.body.refresh_token, client_id: box.publicKey, client_secret: box.secretKey, grant_type: "refresh_token" }));
    expect(after.status).toBe(400);
    expect(after.body.error).toBe("invalid_code");
    // access tokens that refresh token made stop working too
    const dead = await books(box).get("/contacts", { token: refreshed.body.access_token });
    expect(dead.status).toBe(401);
    expect(dead.body).toEqual({ code: 57, message: "You are not authorized to perform this operation" });
    // while the secret key itself still works
    expect((await books(box).get("/contacts")).status).toBe(200);
  });

  it("without offline access the code gives no refresh token; a redirect_uri that differs, or a code that expired, is refused", async () => {
    const box = fresh("zoho-oauth-code-2");
    const redirect = "https://app.example/callback";
    const signIn = async () => {
      const html = await (await fetch(`${base()}/oauth/v2/auth?${new URLSearchParams({ client_id: box.publicKey, response_type: "code", redirect_uri: redirect, scope: "ZohoBooks.contacts.READ" })}`)).text();
      const { action, fields } = formOf(html);
      const res = await fetch(action, { method: "POST", redirect: "manual", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(fields).toString() });
      return new URL(res.headers.get("location")!).searchParams.get("code")!;
    };
    const creds = { client_id: box.publicKey, client_secret: box.secretKey };

    const code = await signIn();
    const mismatch = await post(tokenUrl(), { grant_type: "authorization_code", ...creds, redirect_uri: "https://evil.example/callback", code });
    expect(mismatch.status).toBe(400);
    expect(mismatch.body.error).toBe("invalid_redirect_uri");
    // Zoho's invalid_redirect_uri covers a redirect_uri that is missing too; neither refusal uses the code up
    const missing = await post(tokenUrl(), { grant_type: "authorization_code", ...creds, code });
    expect(missing.status).toBe(400);
    expect(missing.body).toEqual({ error: "invalid_redirect_uri" });
    expect(rowsOf(box).some((r) => r.sentence === "Zoho turned down a token request: no redirect_uri was sent")).toBe(true);
    const ok = await post(tokenUrl(), { grant_type: "authorization_code", ...creds, redirect_uri: redirect, code });
    expect(ok.status).toBe(200);
    expect(ok.body.refresh_token).toBeUndefined();
    expect(ok.body.scope).toBe("ZohoBooks.contacts.READ");

    const old = await signIn();
    srv.core.clock = () => Date.now() + 3 * 60_000;
    const late = await post(tokenUrl(), { grant_type: "authorization_code", ...creds, redirect_uri: redirect, code: old });
    expect(late.status).toBe(400);
    expect(late.body.error).toBe("invalid_code");
    const unknown = await post(tokenUrl(), { grant_type: "authorization_code", ...creds, redirect_uri: redirect, code: "1000.never.issued" });
    expect(unknown.body.error).toBe("invalid_code");
  });

  it("refuses a sign-in link whose redirect_uri is not a web address, in the same plain card", async () => {
    const box = fresh("zoho-oauth-bad-redirect");
    const none = await fetch(`${base()}/oauth/v2/auth?${new URLSearchParams({ client_id: box.publicKey, response_type: "code" })}`);
    expect(none.status).toBe(400);
    expect(await none.text()).toContain("fake Zoho sign-in");
    const script = await fetch(`${base()}/oauth/v2/auth?${new URLSearchParams({ client_id: box.publicKey, response_type: "code", redirect_uri: "javascript:alert(1)" })}`);
    expect(script.status).toBe(400);
    const decided = await fetch(`${base()}/oauth/v2/auth/decision?sb=${box.id}`, { method: "POST", redirect: "manual", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ redirect_uri: "javascript:alert(1)", user: "owner" }).toString() });
    expect(decided.status).toBe(400);
  });

  it("holds a token to its scope and to its hour", async () => {
    const box = fresh("zoho-oauth-scope");
    const b = books(box);
    const readOnly = (await post(tokenUrl(), { grant_type: "client_credentials", client_id: "x", client_secret: box.secretKey, scope: "ZohoBooks.contacts.READ" })).body.access_token;
    expect((await b.get("/contacts", { token: readOnly })).status).toBe(200);
    const write = await b.post("/contacts", { token: readOnly, json: { contact_name: "Nope", contact_type: "customer" } });
    expect(write.status).toBe(401);
    expect(write.body).toEqual({ code: 57, message: "You are not authorized to perform this operation" });
    expect((await b.get("/invoices", { token: readOnly })).status).toBe(401);
    const invoicesOnly = (await post(tokenUrl(), { grant_type: "client_credentials", client_id: "x", client_secret: box.secretKey, scope: "ZohoBooks.invoices.READ,ZohoBooks.settings.READ" })).body.access_token;
    expect((await b.get("/invoices", { token: invoicesOnly })).status).toBe(200);
    expect((await b.get("/organizations", { token: invoicesOnly, org: null })).status).toBe(200);
    expect((await b.get("/contacts", { token: invoicesOnly })).status).toBe(401);

    const full = (await post(tokenUrl(), { grant_type: "client_credentials", client_id: "x", client_secret: box.secretKey })).body.access_token;
    expect((await b.get("/contacts", { token: full })).status).toBe(200);
    srv.core.clock = () => Date.now() + 61 * 60_000;
    const expired = await b.get("/contacts", { token: full });
    expect(expired.status).toBe(401);
    expect(expired.body.code).toBe(57);
    // the secret key does not expire
    expect((await b.get("/contacts")).status).toBe(200);
    const row = rowsOf(box).find((r) => r.httpStatus === 401 && r.sentence.includes("access token"));
    expect(row?.detail.whyFailed?.text).toMatch(/expired/);
  });

  it("asks for the CREATE scope on every POST, the ones that only change a record too, and UPDATE only on PUT", async () => {
    const box = fresh("zoho-oauth-post-scope");
    const b = books(box);
    const c = await customer(b, "Scope Co");
    const thing = await item(b, "Scope item", 10);
    const inv = await invoice(b, c.contact_id);
    const toVoid = await invoice(b, c.contact_id);
    const tokenFor = async (scope: string) => (await post(tokenUrl(), { grant_type: "client_credentials", client_id: "x", client_secret: box.secretKey, scope })).body.access_token as string;
    const create = await tokenFor("ZohoBooks.invoices.CREATE,ZohoBooks.contacts.CREATE,ZohoBooks.settings.CREATE");
    const update = await tokenFor("ZohoBooks.invoices.UPDATE,ZohoBooks.contacts.UPDATE,ZohoBooks.settings.UPDATE");
    const actions = [`/invoices/${inv.invoice_id}/status/sent`, `/invoices/${toVoid.invoice_id}/status/void`, `/contacts/${c.contact_id}/inactive`, `/contacts/${c.contact_id}/active`, `/items/${thing.item_id}/inactive`, `/items/${thing.item_id}/active`];
    // UPDATE alone is not enough for a POST ...
    for (const path of actions) {
      const r = await b.post(path, { token: update });
      expect(r.status, path).toBe(401);
      expect(r.body.code, path).toBe(57);
    }
    expect(rowsOf(box).some((r) => r.sentence === "Zoho Books turned away a request: the token's scope does not allow ZohoBooks.invoices.CREATE")).toBe(true);
    // ... CREATE is what Zoho's API files ask for
    for (const path of actions) expect((await b.post(path, { token: create })).status, path).toBe(200);
    expect((await b.post(`/invoices/${inv.invoice_id}/email`, { token: create, json: { to_mail_ids: ["a@scope.example"] } })).status).toBe(200);
    // and PUT is the one that needs UPDATE
    expect((await b.put(`/contacts/${c.contact_id}`, { token: create, json: { notes: "no" } })).status).toBe(401);
    expect((await b.put(`/contacts/${c.contact_id}`, { token: update, json: { notes: "yes" } })).status).toBe(200);
    expect((await b.put(`/items/${thing.item_id}`, { token: update, json: { rate: 11 } })).status).toBe(200);
  });

  it("revoking an access token stops that token only", async () => {
    const box = fresh("zoho-oauth-revoke");
    const b = books(box);
    const a = (await post(tokenUrl(), { grant_type: "client_credentials", client_id: "x", client_secret: box.secretKey })).body.access_token;
    const other = (await post(tokenUrl(), { grant_type: "client_credentials", client_id: "x", client_secret: box.secretKey })).body.access_token;
    expect((await post(revokeUrl({ token: a }))).body).toEqual({ status: "success" });
    expect((await b.get("/contacts", { token: a })).status).toBe(401);
    expect((await b.get("/contacts", { token: other })).status).toBe(200);
    const unknown = await post(revokeUrl({ token: `1000.lkt_${box.id}_${"B".repeat(30)}.${"0".repeat(32)}` }));
    expect(unknown.status).toBe(400);
    expect(unknown.body.error).toBe("invalid_token");
    // a token that names no sandbox at all cannot be matched to one
    const stranger = await post(revokeUrl({ token: "1000.never.issued" }));
    expect(stranger.status).toBe(400);
    expect(stranger.body.error).toBe("invalid_client");
  });
});

describe("Zoho Books: Break things and turning it off", () => {
  it("Errors answers in Zoho's shape for the Books API and for the token endpoint, and says why in Activity", async () => {
    const box = fresh("zoho-break");
    const b = books(box);
    srv.core.setBehavior(box.id, "zoho", { mode: "errors", errorStatus: 401 });
    const r401 = await b.get("/contacts");
    expect(r401.status).toBe(401);
    expect(r401.body).toEqual({ code: 57, message: "You are not authorized to perform this operation" });
    srv.core.setBehavior(box.id, "zoho", { mode: "errors", errorStatus: 429 });
    const r429 = await b.get("/contacts");
    expect(r429.status).toBe(429);
    expect(r429.body.code).toBe(44);
    expect(r429.body.message).toMatch(/exceeded the maximum number of requests per minute/);
    srv.core.setBehavior(box.id, "zoho", { mode: "errors", errorStatus: 500 });
    const r500 = await b.post("/invoices", { json: { customer_id: "1", line_items: [] } });
    expect(r500.status).toBe(500);
    expect(r500.body).toEqual({ code: 1000, message: "Internal error" });
    // the accounts server answers in its own shape
    const tok = await fetch(`${base()}/oauth/v2/token`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ grant_type: "client_credentials", client_id: "x", client_secret: box.secretKey }).toString() });
    expect(tok.status).toBe(500);
    expect(await tok.json()).toEqual({ error: "server_error" });
    srv.core.setBehavior(box.id, "zoho", { mode: "errors", errorStatus: 429 });
    const tok429 = await fetch(`${base()}/oauth/v2/token`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ grant_type: "client_credentials", client_id: "x", client_secret: box.secretKey }).toString() });
    expect(tok429.status).toBe(429);
    expect(((await tok429.json()) as any).error).toBe("Access Denied");

    const row = rowsOf(box).find((x) => x.httpStatus === 500 && x.path.startsWith("/books/v3/invoices"))!;
    expect(row.attention).toBe(true);
    expect(row.sentence).toBe("Zoho Books is set to answer 500, so your app got an error");
    expect(row.detail.whyFailed).toMatchObject({ linkLabel: "Change in Break things", to: "/break" });
    // and back to normal
    srv.core.setBehavior(box.id, "zoho", { mode: "normal" });
    expect((await b.get("/contacts")).status).toBe(200);
  });

  it("Slow waits and then answers normally; Down drops the connection and Activity folds the turned-away calls into one row", async () => {
    const box = fresh("zoho-break-2");
    const b = books(box);
    srv.core.setBehavior(box.id, "zoho", { mode: "slow", delaySec: 0.25 });
    const t = Date.now();
    const slow = await b.get("/contacts");
    expect(Date.now() - t).toBeGreaterThanOrEqual(240);
    expect(slow.status).toBe(200);
    const slowRow = rowsOf(box).find((r) => r.path.startsWith("/books/v3/contacts"))!;
    expect(slowRow.status.tone).toBe("warn");

    srv.core.setBehavior(box.id, "zoho", { mode: "down" });
    await expect(b.get("/contacts")).rejects.toThrow();
    await expect(b.get("/invoices")).rejects.toThrow();
    const turned = rowsOf(box).filter((r) => r.status.text === "Refused");
    expect(turned).toHaveLength(1);
    expect(turned[0]!.sentence).toBe("Zoho Books is set to Down, so 2 requests were turned away");
    expect(turned[0]!.action).toEqual({ kind: "bringUp", label: "Bring back up" });
    expect(turned[0]!.detail.whyFailed).toMatchObject({ linkLabel: "Change in Break things", to: "/break" });
    srv.core.setBehavior(box.id, "zoho", { mode: "normal" });
    expect((await b.get("/contacts")).status).toBe(200);
  });

  it("when Zoho Books is turned off the call gets Zoho's 404 shape, and Activity says how to turn it on", async () => {
    const box = fresh("zoho-off");
    const b = books(box);
    srv.core.store.setAppEnabled(box.id, "zoho", false);
    const r = await b.get("/contacts");
    expect(r.status).toBe(404);
    expect(r.body.code).toBe(5);
    expect(r.body.message).toMatch(/turned off/);
    const row = rowsOf(box)[0]!;
    expect(row.sentence).toBe("Zoho Books is turned off, so a request was turned away");
    expect(row.detail.whyFailed).toMatchObject({ linkLabel: "Turn on in Apps", to: "/apps" });
    srv.core.store.setAppEnabled(box.id, "zoho", true);
    expect((await b.get("/contacts")).status).toBe(200);
  });
});

describe("Zoho Books: Busy spring week, triggers and Saved data", () => {
  let box: Box;
  let b: Books;
  beforeAll(() => {
    box = fresh("zoho-busy");
    srv.core.loadSeed(box.id, "busy-spring-week");
    b = books(box);
  });

  it("fills 40 customers, 9 services and the 14 invoices of the week, 12 of them open and 3 past due", async () => {
    const contacts = (await b.get("/contacts")).body.contacts;
    expect(contacts).toHaveLength(40);
    const names = contacts.map((c: any) => c.contact_name);
    expect(names).toEqual(expect.arrayContaining(["Maple Ridge HOA", "Dana Whitfield", "Pine Court Dental", "K. Nakamura", "Harbor Street Bakery"]));
    const dana = contacts.find((c: any) => c.contact_name === "Dana Whitfield");
    expect(dana).toMatchObject({ email: "dana@example.com", first_name: "Dana", last_name: "Whitfield", customer_sub_type: "individual" });
    const items = (await b.get("/items")).body.items;
    expect(items).toHaveLength(9);
    expect(items.find((i: any) => i.name === "Spring cleanup")).toMatchObject({ rate: 350 });

    const all = (await b.get("/invoices")).body.invoices;
    expect(all).toHaveLength(14);
    const numbers = all.map((i: any) => i.invoice_number).sort();
    expect(numbers[0]).toBe("INV-001029");
    expect(numbers[13]).toBe("INV-001042");
    expect((await b.get("/invoices", { query: { status: "unpaid" } })).body.invoices).toHaveLength(12);
    expect((await b.get("/invoices", { query: { status: "overdue" } })).body.invoices.map((i: any) => i.invoice_number).sort()).toEqual(["INV-001029", "INV-001030", "INV-001039"]);
    expect((await b.get("/invoices", { query: { status: "paid" } })).body.invoices.map((i: any) => i.invoice_number).sort()).toEqual(["INV-001040", "INV-001042"]);
    expect((await b.get("/customerpayments")).body.customerpayments).toHaveLength(2);
    // Pine Court Dental owes its invoice; Harbor Street Bakery has paid theirs
    const pine = contacts.find((c: any) => c.contact_name === "Pine Court Dental");
    expect(pine.outstanding_receivable_amount).toBe(690);
    expect(contacts.find((c: any) => c.contact_name === "Harbor Street Bakery").outstanding_receivable_amount).toBe(0);
    // loading it sent nothing anywhere (this fake sends no Zoho webhooks)
    expect(srv.core.store.listDeliveries(box.id, { limit: 50 })).toHaveLength(0);
  });

  it("the next invoice is INV-001043: Maple Ridge HOA, $1,240.00, and Activity says so in plain words", async () => {
    const hoa = (await b.get("/contacts", { query: { contact_name: "Maple Ridge HOA" } })).body.contacts[0];
    const spring = (await b.get("/items", { query: { name: "Spring cleanup" } })).body.items[0];
    const made = await b.post("/invoices", { json: { customer_id: hoa.contact_id, line_items: [{ item_id: spring.item_id, rate: 1240, quantity: 1 }] } });
    expect(made.status).toBe(201);
    expect(made.body.invoice).toMatchObject({ invoice_number: "INV-001043", customer_name: "Maple Ridge HOA", total: 1240, status: "draft" });
    const row = rowsOf(box).find((r) => r.method === "POST" && r.path.startsWith("/books/v3/invoices"))!;
    expect(row.sentence).toBe("Made invoice INV-001043 for Maple Ridge HOA, $1,240.00");
    expect(row.tag).toBe("payments");
    expect(row.title).toBe("Make invoice INV-001043");
  });

  it("'A customer pays an invoice' pays the oldest open invoice in full, and says what happened", async () => {
    const trigger = zohoApp.triggers!.find((t) => t.id === "customer-pays-invoice")!;
    expect(trigger.label).toBe("A customer pays an invoice");
    const hint = srv.core.withLk(box.id, "zoho", (lk) => trigger.hint(lk));
    expect(hint).toBe("Zoho Books\u2009\u00b7\u2009invoice INV-001029, Cedar Hollow Apartments, $1,860.00");
    const oldest = (await b.get("/invoices", { query: { invoice_number: "INV-001029" } })).body.invoices[0];
    expect(oldest.status).toBe("overdue");

    const out = await srv.core.withLkAsync(box.id, "zoho", async (lk) => trigger.run(lk, {}));
    expect(out.message).toMatch(/^Cedar Hollow Apartments paid \$1,860\.00 on invoice INV-001029, now paid in full \(payment \d{15,}\)\./);
    // it does not say Zoho Books has no webhooks: the real one sends them from workflow rules, this fake sends none
    expect(out.message).toMatch(/This fake sends no Zoho webhooks \(the real one sends them only from workflow rules you set up\), so your app finds out by asking\.$/);
    const after = (await b.get(`/invoices/${oldest.invoice_id}`)).body.invoice;
    expect(after).toMatchObject({ status: "paid", balance: 0, payment_made: 1860 });
    expect(after.payments).toHaveLength(1);
    expect(after.payments[0].payment_mode).toBe("banktransfer");
    const cedar = (await b.get(`/contacts/${oldest.customer_id}`)).body.contact;
    expect(cedar.outstanding_receivable_amount).toBe(0);
    expect((await b.get("/customerpayments")).body.customerpayments).toHaveLength(3);
    // the next one up is now the second-oldest
    expect(srv.core.withLk(box.id, "zoho", (lk) => trigger.hint(lk))).toMatch(/invoice INV-001030, Lakeview Elementary PTA, \$240\.00$/);
  });

  it("can pay a named invoice, part of it, and refuses when there is nothing to pay", async () => {
    const trigger = zohoApp.triggers!.find((t) => t.id === "customer-pays-invoice")!;
    const run = (params: Record<string, string | undefined>) => srv.core.withLkAsync(box.id, "zoho", async (lk) => trigger.run(lk, params));
    const out = await run({ invoice: "INV-001038", amount: "1000" });
    expect(out.message).toMatch(/Larkspur Condos paid \$1,000\.00 on invoice INV-001038, \$1,400\.00 still owed/);
    const inv = (await b.get("/invoices", { query: { invoice_number: "INV-001038" } })).body.invoices[0];
    expect(inv).toMatchObject({ status: "partially_paid", balance: 1400 });
    // more than is owed pays what is owed
    const rest = await run({ invoice: "1038", amount: "99999" });
    expect(rest.message).toMatch(/paid \$1,400\.00 on invoice INV-001038, now paid in full/);
    await expect(run({ invoice: "INV-001040" })).rejects.toThrow(/no open invoice INV-001040/);
    await expect(run({ amount: "abc" })).rejects.toThrow(/is not an amount/);

    const empty = fresh("zoho-nothing-to-pay");
    await expect(srv.core.withLkAsync(empty.id, "zoho", async (lk) => trigger.run(lk, {}))).rejects.toThrow(/no open invoice to pay/);
    expect(srv.core.withLk(empty.id, "zoho", (lk) => trigger.hint(lk))).toBe("Zoho Books\u2009\u00b7\u2009no open invoice yet");
  });

  it("Saved data lists customers, invoices, payments and items with their balances and statuses", () => {
    const groups = srv.core.withLk(box.id, "zoho", (lk) => zohoApp.data!.collections(lk));
    expect(groups.map((g) => g.id)).toEqual(["customers", "invoices", "payments", "items"]);
    const customers = groups[0]!.records;
    expect(customers).toHaveLength(40);
    expect(customers.find((r) => r.primary === "Maple Ridge HOA")).toMatchObject({ secondary: "board@mapleridge.example", meta: "$0.00 owed" });
    const pine = customers.find((r) => r.primary === "Pine Court Dental")!;
    expect(pine.meta).toBe("$690.00 owed");
    const invoices = groups[1]!.records;
    expect(invoices.find((r) => r.primary === "Invoice INV-001039")).toMatchObject({ secondary: "Redwood Plumbing", tone: "error" });
    expect(invoices.find((r) => r.primary === "Invoice INV-001029")!.meta).toMatch(/Paid$/);
    expect(invoices.find((r) => r.primary === "Invoice INV-001043")).toMatchObject({ secondary: "Maple Ridge HOA", tone: "muted" });
    expect(groups[2]!.records[0]!.primary).toMatch(/^Payment of \$/);
    expect(groups[3]!.records).toHaveLength(9);
    expect(groups[3]!.records.find((r) => r.primary === "Spring cleanup")!.meta).toBe("$350.00");
  });

  it("an empty sandbox has the same panels with nothing in them, and no organization data of anyone else's", () => {
    const empty = fresh("zoho-empty-panels");
    const groups = srv.core.withLk(empty.id, "zoho", (lk) => zohoApp.data!.collections(lk));
    expect(groups.map((g) => g.records.length)).toEqual([0, 0, 0, 0]);
  });
});

describe("Zoho Books: what Activity says, and what it never keeps", () => {
  it("describes the common routes in plain English, files them under payments, and never falls back to the bare route", async () => {
    const box = fresh("zoho-activity");
    const b = books(box);
    const c = await customer(b, "Maple Ridge HOA");
    const spring = await item(b, "Spring cleanup", 350);
    const inv = await invoice(b, c.contact_id, [{ item_id: spring.item_id, rate: 1240, quantity: 1 }], {}, { send: "true" });
    await b.get("/organizations", { org: null });
    await b.get("/contacts");
    await b.get(`/contacts/${c.contact_id}`);
    await b.put(`/contacts/${c.contact_id}`, { json: { company_name: "Maple Ridge Homeowners" } });
    await b.get("/items");
    await b.get("/invoices", { query: { customer_id: c.contact_id } });
    await b.get(`/invoices/${inv.invoice_id}`);
    await b.post(`/invoices/${inv.invoice_id}/email`, { json: { to_mail_ids: ["board@mapleridge.example"] } });
    await b.post("/customerpayments", { json: { customer_id: c.contact_id, payment_mode: "check", amount: 500, invoices: [{ invoice_id: inv.invoice_id, amount_applied: 500 }] } });
    const second = await invoice(b, c.contact_id, [{ name: "Mulch", rate: 95, quantity: 1 }]);
    await b.post(`/invoices/${second.invoice_id}/status/sent`);
    await b.post(`/invoices/${second.invoice_id}/status/void`);

    const rows = rowsOf(box);
    const sentences = rows.map((r) => r.sentence);
    expect(sentences).toEqual(
      expect.arrayContaining([
        "Added customer Maple Ridge HOA",
        "Added item Spring cleanup ($350.00)",
        "Made invoice INV-000001 for Maple Ridge HOA, $1,240.00 and sent it",
        "Listed the organizations (Maple Crew Landscaping)",
        "Listed 1 contact",
        "Looked up Maple Ridge HOA",
        "Updated customer Maple Ridge HOA",
        "Listed 1 item",
        "Listed 1 invoice for Maple Ridge HOA",
        "Read invoice INV-000001 for Maple Ridge HOA",
        "Emailed invoice INV-000001 to board@mapleridge.example",
        "Recorded a $500.00 payment from Maple Ridge HOA on invoice INV-000001",
        "Made invoice INV-000002 for Maple Ridge HOA, $95.00",
        "Marked invoice INV-000002 for Maple Ridge HOA as sent",
        "Voided invoice INV-000002 for Maple Ridge HOA (was $95.00)",
      ]),
    );
    // not one of them is the bare route
    for (const r of rows) {
      expect(r.sentence).not.toMatch(/^(GET|POST|PUT|DELETE) \//);
      expect(r.sentence).not.toMatch(/^Your app called Zoho Books/);
      expect(r.title.length).toBeGreaterThan(0);
      expect(r.tag).toBe("payments");
    }
    const made = rows.find((r) => r.sentence.startsWith("Made invoice INV-000001"))!;
    expect(made.title).toBe("Make invoice INV-000001");
    expect(made.status.text).toBe("201");
    expect(made.detail.sent).toContain('"customer_id"');
    expect(made.detail.answered).toContain('"The invoice has been created."');
  });

  it("says why a call failed, with a link to where it can be fixed", async () => {
    const box = fresh("zoho-activity-failures");
    const b = books(box);
    const c = await customer(b);
    await b.post("/invoices", { json: { customer_id: "460000000999999", line_items: [{ name: "x", rate: 1 }] } });
    await b.get("/contacts/460000000999999");
    await b.get("/contacts", { org: null });
    await b.get("/contacts", { org: "10234695" });
    // a token signed for this sandbox but never issued by Zoho here (the sandbox was reset, say)
    await b.get("/contacts", { token: `${srv.core.withLk(box.id, "zoho", (lk) => lk.token("1000."))}.${"0".repeat(32)}` });
    await b.post("/customerpayments", { json: { customer_id: c.contact_id, payment_mode: "cash", amount: 10, invoices: [{ invoice_id: "460000000999999", amount_applied: 10 }] } });

    const rows = rowsOf(box);
    const find = (re: RegExp) => rows.find((r) => re.test(r.sentence))!;
    const badCustomer = find(/Couldn't make an invoice/);
    expect(badCustomer.sentence).toBe("Couldn't make an invoice: Invalid value passed for customer_id (Zoho Books answered 400)");
    expect(badCustomer.detail.whyFailed).toMatchObject({ linkLabel: "See saved data", to: "/services/zoho?tab=data" });
    expect(badCustomer.detail.whyFailed!.text).toContain("460000000999999");
    expect(badCustomer.tag).toBe("payments");

    expect(find(/Couldn't read contact 460000000999999/).detail.whyFailed!.text).toMatch(/never made in this sandbox/);
    const noOrg = find(/with no organization_id/);
    expect(noOrg.detail.whyFailed).toMatchObject({ linkLabel: "See Connect", to: "/services/zoho" });
    expect(noOrg.detail.whyFailed!.text).toContain(b.org);
    expect(find(/another organization/).httpStatus).toBe(401);
    expect(find(/Couldn't record a payment/).status.text).toBe("400");
    const stranger = find(/the access token was not accepted/);
    expect(stranger).toMatchObject({ httpStatus: 401, attention: true });
    expect(stranger.detail.whyFailed).toMatchObject({ linkLabel: "See Connect", to: "/services/zoho" });
    expect(stranger.detail.whyFailed!.text).toMatch(/not one this sandbox issued/);
    expect(stranger.detail.answered).toContain('"code": 57');
    // every refusal that reached the app says why
    const failed = rows.filter((x) => (x.httpStatus ?? 0) >= 400);
    expect(failed.length).toBe(6);
    for (const r of failed) expect(r.detail.whyFailed?.text.length).toBeGreaterThan(10);
  });

  it("never keeps the sandbox's keys, or a token it issued, in what it logs, and never sends them back", async () => {
    const box = fresh("zoho-activity-secrets");
    const b = books(box);
    await customer(b, "Leak Check");
    // the key in a body (refused, so nothing is kept), in a query string, and token requests that carry it as client_secret
    const refusedBody = await b.post("/contacts", { json: { contact_type: "customer", notes: `my key is ${box.secretKey} and ${box.publicKey}` } });
    expect(refusedBody.status).toBe(400);
    await b.get("/contacts", { query: { contact_name_contains: box.secretKey } });
    const viaQuery = await fetch(`${base()}/oauth/v2/token?${new URLSearchParams({ grant_type: "client_credentials", client_id: box.publicKey, client_secret: box.secretKey })}`, { method: "POST" });
    const issued = ((await viaQuery.json()) as any).access_token as string;
    const viaForm = await fetch(`${base()}/oauth/v2/token`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ grant_type: "client_credentials", client_id: box.publicKey, client_secret: box.secretKey }).toString() });
    const issued2 = ((await viaForm.json()) as any).access_token as string;
    await b.get("/contacts", { token: issued, scheme: "Bearer" });

    const logged = JSON.stringify(rowsOf(box));
    expect(logged).not.toContain(box.secretKey);
    expect(logged).not.toContain(box.secretKey.slice(10));
    expect(logged).not.toContain(box.publicKey);
    expect(logged).not.toContain(issued);
    expect(logged).not.toContain(issued2);
    // it did keep what is useful
    expect(logged).toContain("Leak Check");
    expect(logged).toContain("client_credentials");
    expect(logged).toContain("my key is");

    // and nothing the fake ever answered to anyone carried a key back
    const everything = transcript.join("\n");
    expect(everything).not.toContain(box.secretKey);
    expect(everything).not.toContain(srv.sandbox.secretKey);
    // what is saved for the sandbox holds no key either, secret or public
    const saved = JSON.stringify(srv.core.store.loadDoc(box.id, "zoho"));
    expect(saved).not.toContain(box.secretKey);
    expect(saved).not.toContain(box.publicKey);
    expect(saved).toContain("Leak Check");
  });

  it("never reuses an invoice number, even after the invoice is deleted", async () => {
    const box = fresh("zoho-numbering");
    const b = books(box);
    const c = await customer(b);
    const one = await invoice(b, c.contact_id);
    await b.del(`/invoices/${one.invoice_id}`);
    expect((await invoice(b, c.contact_id)).invoice_number).toBe("INV-000002");
  });
});
