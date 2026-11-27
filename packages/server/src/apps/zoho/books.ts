/**
 * The Books API: /books/v3/...
 *
 *   organizations, organizations/<id>
 *   contacts, items, invoices, customerpayments        list / get / create / update / delete
 *   contacts/<id>/active|inactive, items/<id>/active|inactive
 *   invoices/<id>/status/sent, invoices/<id>/status/void, invoices/<id>/email
 *
 * Every call carries the token as `Authorization: Zoho-oauthtoken <token>` (or Bearer): the sandbox's secret key, or
 * a token this sandbox issued. Every call except the organizations list needs the organization_id (query string or the
 * X-com-zoho-organizationid header). Bodies are JSON, or the classic form with a `JSONString` field holding the JSON.
 */
import { lkOf, parseForm, type FakeApp, type FakeContext, type Lk } from "../../define-app.js";
import { checkIssuedToken } from "./oauth.js";
import {
  contactMatches,
  contactView,
  createContact,
  createInvoice,
  createItem,
  createPayment,
  deleteContact,
  deleteInvoice,
  deleteItem,
  deletePayment,
  emailInvoice,
  findContact,
  findInvoice,
  findItem,
  findPayment,
  invoiceMatches,
  invoiceView,
  itemMatches,
  markSent,
  paymentMatches,
  paymentRow,
  setContactStatus,
  setItemStatus,
  updateContact,
  updateInvoice,
  updateItem,
  voidInvoice,
  type Outcome,
} from "./records.js";
import {
  CONNECT_LINK,
  CURRENCY,
  ZError,
  doesNotExist,
  invalidValue,
  money,
  notAuthorized,
  ok,
  orgOf,
  paginate,
  ptDate,
  same,
  sortRows,
  zError,
  zjson,
  type ZohoState,
} from "./state.js";
import { COMPANY } from "./seed-data.js";

const BASE = "/books/v3";

/* ------------------------------------------------------------------ */
/* Who is calling                                                      */
/* ------------------------------------------------------------------ */

/**
 * The scope Zoho asks for a call: ZohoBooks.<module>.<ACTION>. Items and organizations are "settings". The action goes
 * by the HTTP method alone: Zoho's OpenAPI files ask for CREATE on every POST, the ones that only change a record too
 * (invoices/<id>/status/sent, status/void, contacts/<id>/active, items/<id>/inactive, ...), and UPDATE only on PUT.
 */
function scopeFor(method: string, path: string): { module: string; action: string } {
  const seg = path.replace(/^\/books\/v3\//, "").split("/");
  const module = seg[0] === "contacts" ? "contacts" : seg[0] === "invoices" ? "invoices" : seg[0] === "customerpayments" ? "customerpayments" : "settings";
  const action = method === "GET" ? "READ" : method === "DELETE" ? "DELETE" : method === "PUT" ? "UPDATE" : "CREATE";
  return { module, action };
}

const allows = (scope: string, module: string, action: string) =>
  scope.split(/[\s,]+/).filter(Boolean).some((s) => {
    const m = /^ZohoBooks\.([A-Za-z]+)\.([A-Za-z]+)$/.exec(s);
    return !!m && ((m[1] === "fullaccess" && m[2]!.toLowerCase() === "all") || (m[1]!.toLowerCase() === module && (m[2]!.toLowerCase() === "all" || m[2]!.toUpperCase() === action)));
  });

/** Answer a refusal in Zoho's shape, and say why in Activity. */
function refuse(lk: Lk<ZohoState>, e: ZError, sentence: string): Response {
  lk.note({ sentence, title: "Refused request", why: e.why, attention: e.status === 401 });
  return zError(e);
}

function checkCaller(c: FakeContext, lk: Lk<ZohoState>): Response | null {
  const m = /^(?:Zoho-oauthtoken|Bearer)\s+(.+)$/i.exec(c.req.header("authorization") ?? "");
  if (!m) return refuse(lk, notAuthorized("Zoho Books calls carry the token as `Authorization: Zoho-oauthtoken <token>`."), "Zoho Books turned away a request with no access token");
  const token = m[1]!.trim();
  if (same(token, lk.sandbox.secretKey)) return null;
  const verdict = checkIssuedToken(lk, token);
  if (!verdict.ok) return refuse(lk, notAuthorized(verdict.why), "Zoho Books turned away a request: the access token was not accepted");
  const { module, action } = scopeFor(c.req.method, new URL(c.req.url).pathname.replace(/^\/zoho/, ""));
  if (!allows(verdict.scope, module, action)) return refuse(lk, notAuthorized(`The access token's scope (${verdict.scope}) does not include ZohoBooks.${module}.${action}.`), `Zoho Books turned away a request: the token's scope does not allow ZohoBooks.${module}.${action}`);
  return null;
}

function checkOrganization(c: FakeContext, lk: Lk<ZohoState>): Response | null {
  const path = new URL(c.req.url).pathname.replace(/^\/zoho/, "");
  if (path === `${BASE}/organizations`) return null;
  const given = c.req.query("organization_id") ?? c.req.header("x-com-zoho-organizationid");
  // A missing or malformed organization_id is code 2 (a bad query parameter); a well-formed one that is not yours is code 57.
  if (!given || !/^\d+$/.test(given)) {
    const e = new ZError(400, 2, "Invalid value passed for organization_id", { text: `Every call except the organizations list needs organization_id, the digits GET /books/v3/organizations gives. This sandbox's is ${orgOf(lk)}.`, linkLabel: "See Connect", to: CONNECT_LINK });
    return refuse(lk, e, given ? "Zoho Books turned away a request with a malformed organization_id" : "Zoho Books turned away a request with no organization_id");
  }
  if (given !== orgOf(lk)) return refuse(lk, notAuthorized(`organization_id ${given} is not this sandbox's organization (${orgOf(lk)}). GET /books/v3/organizations shows it.`), `Zoho Books turned away a request for another organization (${given.slice(0, 8)}\u2026)`);
  return null;
}

/** Runs a route and answers a refusal in Zoho's shape, noting why in plain words for Activity. */
async function attempt(lk: Lk<ZohoState>, what: string, run: () => Response | Promise<Response>): Promise<Response> {
  try {
    return await run();
  } catch (e) {
    if (!(e instanceof ZError)) throw e;
    lk.note({ sentence: `Couldn't ${what}: ${e.message} (Zoho Books answered ${e.status})`, why: e.why, attention: e.status === 401 });
    return zError(e);
  }
}

/** The body, whatever way it came: JSON, or a form with `JSONString=<json>` (the classic style), or plain form fields. */
async function zohoBody(c: FakeContext): Promise<any> {
  const raw = (await c.req.text()).trim();
  const fromJsonString = (v: string) => {
    try {
      const parsed = JSON.parse(v);
      if (parsed && typeof parsed === "object") return parsed;
    } catch {
      /* fall through */
    }
    throw new ZError(400, 14, "Invalid value passed for JSONString", { text: "The JSONString field is not valid JSON.", linkLabel: "See saved data", to: "/services/zoho?tab=data" });
  };
  if (raw) {
    if (raw.startsWith("{") || raw.startsWith("[")) return fromJsonString(raw);
    const form = new URLSearchParams(raw);
    if (form.has("JSONString")) return fromJsonString(form.get("JSONString")!);
    return parseForm(raw);
  }
  const q = c.req.query("JSONString");
  return q ? fromJsonString(q) : {};
}

const FILTER_NAME: Record<string, string> = { sent: "Sent", draft: "Draft", overdue: "OverDue", paid: "Paid", void: "Void", unpaid: "Unpaid", partially_paid: "PartiallyPaid", partiallypaid: "PartiallyPaid", viewed: "Viewed", active: "Active", inactive: "Inactive" };
const appliedFilter = (q: URLSearchParams) => {
  const raw = (q.get("status") ?? (q.get("filter_by") ?? "").replace(/^Status\./, "")).toLowerCase();
  return `Status.${FILTER_NAME[raw] ?? "All"}`;
};

/** `sortable`: columns Zoho's docs name for this list that its rows here do not carry (items: tax_name). They are accepted and change nothing. */
function list<T extends Record<string, any>>(c: FakeContext, key: string, report: string, rows: T[], defaults: { column: string; order: "A" | "D" }, alias?: string, sortable: string[] = []): Response {
  const q = new URL(c.req.url).searchParams;
  const column = q.get("sort_column") ?? defaults.column;
  if (rows.length && !(column in rows[0]!) && !sortable.includes(column)) throw invalidValue("sort_column", `${column} is not a column this list can be sorted by.`);
  const order = (q.get("sort_order") ?? defaults.order).toUpperCase() === "A" ? "A" : "D";
  const page = paginate(sortRows(rows, column, order), q);
  return ok("success", {
    [key]: page.slice,
    ...(alias ? { [alias]: page.slice } : {}),
    page_context: { page: page.page, per_page: page.perPage, has_more_page: page.hasMore, report_name: report, applied_filter: appliedFilter(q), sort_column: column, sort_order: order },
  });
}

/** Records the sentence for Activity and answers with Zoho's own success message. */
function done(lk: Lk<ZohoState>, out: Outcome, status = 200, tag: "payments" | "other" = "payments"): Response {
  lk.note({ sentence: out.sentence, title: out.title, tag });
  return ok(out.message, out.body, status);
}

/* ------------------------------------------------------------------ */
/* Routes                                                              */
/* ------------------------------------------------------------------ */

function organization(lk: Lk<ZohoState>) {
  return {
    organization_id: orgOf(lk),
    name: COMPANY.name,
    contact_name: COMPANY.owner,
    email: COMPANY.email,
    is_default_org: true,
    version_id: "460000000000123",
    plan_type: 1,
    plan_name: "Premium",
    plan_period: "yearly",
    language_code: "en",
    fiscal_year_start_month: 0,
    account_created_date: "2019-03-14",
    time_zone: "PST",
    is_org_active: true,
    ...CURRENCY,
    currency_format: "###,##0.00",
    price_precision: 2,
    org_address: `${COMPANY.street}, ${COMPANY.city}, ${COMPANY.state} ${COMPANY.zip}`,
    remit_to_address: "",
    phone: COMPANY.phone,
    fax: "",
    website: COMPANY.website,
    industry_type: "Services",
    industry_size: "1-10",
    address: { street_address1: COMPANY.street, street_address2: "", city: COMPANY.city, state: COMPANY.state, country: "U.S.A", zip: COMPANY.zip },
  };
}

export function booksRoutes(app: FakeApp) {
  app.use(`${BASE}/*`, async (c, next) => {
    const lk = lkOf<ZohoState>(c);
    // Books is money: every call under /books/v3 (a refusal too) is filed under payments in Activity. The first note wins.
    lk.note({ tag: "payments" });
    return checkCaller(c, lk) ?? checkOrganization(c, lk) ?? next();
  });

  /* ----- organizations ----- */
  app.get(`${BASE}/organizations`, (c) => {
    const lk = lkOf<ZohoState>(c);
    lk.note({ sentence: `Listed the organizations (${COMPANY.name})`, title: "List organizations" });
    return ok("success", { organizations: [organization(lk)] });
  });
  app.get(`${BASE}/organizations/:id`, (c) => {
    const lk = lkOf<ZohoState>(c);
    return attempt(lk, "read an organization", () => {
      if (c.req.param("id") !== orgOf(lk)) throw doesNotExist("Organization", c.req.param("id")!);
      lk.note({ sentence: `Read the organization (${COMPANY.name})`, title: "Read organization" });
      return ok("success", { organization: organization(lk) });
    });
  });

  /* ----- contacts ----- */
  app.get(`${BASE}/contacts`, (c) => {
    const lk = lkOf<ZohoState>(c);
    return attempt(lk, "list contacts", () => {
      const q = new URL(c.req.url).searchParams;
      const rows = lk.state.contacts.filter((x) => contactMatches(x, q)).map((x) => contactView(lk, x, false));
      lk.note({ sentence: `Listed ${rows.length === 1 ? "1 contact" : `${rows.length} contacts`}${q.get("contact_name_contains") ? ` matching \u201c${q.get("contact_name_contains")}\u201d` : ""}`, title: "List contacts" });
      return list(c, "contacts", "Contacts", rows, { column: "contact_name", order: "A" });
    });
  });
  app.get(`${BASE}/contacts/:id`, (c) => {
    const lk = lkOf<ZohoState>(c);
    return attempt(lk, `read contact ${c.req.param("id")}`, () => {
      const rec = findContact(lk.state, c.req.param("id"));
      if (!rec) throw doesNotExist("Contact", c.req.param("id")!);
      lk.note({ sentence: `Looked up ${rec.contact_name}`, title: `Look up ${rec.contact_name}` });
      return ok("success", { contact: contactView(lk, rec, true) });
    });
  });
  app.post(`${BASE}/contacts`, (c) => {
    const lk = lkOf<ZohoState>(c);
    return attempt(lk, "add a contact", async () => done(lk, createContact(lk, await zohoBody(c)), 201));
  });
  app.put(`${BASE}/contacts/:id`, (c) => {
    const lk = lkOf<ZohoState>(c);
    return attempt(lk, `update contact ${c.req.param("id")}`, async () => done(lk, updateContact(lk, c.req.param("id"), await zohoBody(c))));
  });
  app.delete(`${BASE}/contacts/:id`, (c) => {
    const lk = lkOf<ZohoState>(c);
    return attempt(lk, `delete contact ${c.req.param("id")}`, () => done(lk, deleteContact(lk, c.req.param("id"))));
  });
  for (const status of ["active", "inactive"] as const) {
    app.post(`${BASE}/contacts/:id/${status}`, (c) => {
      const lk = lkOf<ZohoState>(c);
      return attempt(lk, `mark contact ${c.req.param("id")} ${status}`, () => done(lk, setContactStatus(lk, c.req.param("id"), status)));
    });
    app.post(`${BASE}/items/:id/${status}`, (c) => {
      const lk = lkOf<ZohoState>(c);
      return attempt(lk, `mark item ${c.req.param("id")} ${status}`, () => done(lk, setItemStatus(lk, c.req.param("id"), status)));
    });
  }

  /* ----- items ----- */
  app.get(`${BASE}/items`, (c) => {
    const lk = lkOf<ZohoState>(c);
    return attempt(lk, "list items", () => {
      const q = new URL(c.req.url).searchParams;
      const rows = lk.state.items.filter((x) => itemMatches(x, q));
      lk.note({ sentence: `Listed ${rows.length === 1 ? "1 item" : `${rows.length} items`}`, title: "List items" });
      // Zoho: "Sort items. Allowed Values: name, rate and tax_name". Items here have no tax, so tax_name leaves the order as it is.
      return list(c, "items", "Items", rows, { column: "name", order: "A" }, undefined, ["name", "rate", "tax_name"]);
    });
  });
  app.get(`${BASE}/items/:id`, (c) => {
    const lk = lkOf<ZohoState>(c);
    return attempt(lk, `read item ${c.req.param("id")}`, () => {
      const rec = findItem(lk.state, c.req.param("id"));
      if (!rec) throw doesNotExist("Item", c.req.param("id")!);
      lk.note({ sentence: `Read item ${rec.name}`, title: `Read item ${rec.name}` });
      return ok("success", { item: rec });
    });
  });
  app.post(`${BASE}/items`, (c) => {
    const lk = lkOf<ZohoState>(c);
    return attempt(lk, "add an item", async () => done(lk, createItem(lk, await zohoBody(c)), 201));
  });
  app.put(`${BASE}/items/:id`, (c) => {
    const lk = lkOf<ZohoState>(c);
    return attempt(lk, `update item ${c.req.param("id")}`, async () => done(lk, updateItem(lk, c.req.param("id"), await zohoBody(c))));
  });
  app.delete(`${BASE}/items/:id`, (c) => {
    const lk = lkOf<ZohoState>(c);
    return attempt(lk, `delete item ${c.req.param("id")}`, () => done(lk, deleteItem(lk, c.req.param("id"))));
  });

  /* ----- invoices ----- */
  app.get(`${BASE}/invoices`, (c) => {
    const lk = lkOf<ZohoState>(c);
    return attempt(lk, "list invoices", () => {
      const q = new URL(c.req.url).searchParams;
      const today = ptDate(lk.now());
      const rows = lk.state.invoices.filter((x) => invoiceMatches(x, q, today)).map((x) => invoiceView(lk, x, false));
      const who = q.get("customer_id") ? findContact(lk.state, q.get("customer_id"))?.contact_name : undefined;
      lk.note({ sentence: `Listed ${rows.length === 1 ? "1 invoice" : `${rows.length} invoices`}${who ? ` for ${who}` : ""}${q.get("status") ? ` (${q.get("status")})` : ""}`, title: "List invoices", tag: "payments" });
      return list(c, "invoices", "Invoices", rows, { column: "created_time", order: "D" });
    });
  });
  app.get(`${BASE}/invoices/:id`, (c) => {
    const lk = lkOf<ZohoState>(c);
    return attempt(lk, `read invoice ${c.req.param("id")}`, () => {
      const rec = findInvoice(lk.state, c.req.param("id"));
      if (!rec) throw doesNotExist("Invoice", c.req.param("id")!);
      lk.note({ sentence: `Read invoice ${rec.invoice_number} for ${rec.customer_name}`, title: `Read invoice ${rec.invoice_number}`, tag: "payments" });
      return ok("success", { invoice: invoiceView(lk, rec, true) });
    });
  });
  app.post(`${BASE}/invoices`, (c) => {
    const lk = lkOf<ZohoState>(c);
    return attempt(lk, "make an invoice", async () => {
      const q = new URL(c.req.url).searchParams;
      return done(lk, createInvoice(lk, await zohoBody(c), { send: q.get("send") === "true", ignoreAutoNumber: q.get("ignore_auto_number_generation") === "true" }), 201, "payments");
    });
  });
  app.put(`${BASE}/invoices/:id`, (c) => {
    const lk = lkOf<ZohoState>(c);
    return attempt(lk, `update invoice ${c.req.param("id")}`, async () => done(lk, updateInvoice(lk, c.req.param("id"), await zohoBody(c)), 200, "payments"));
  });
  app.delete(`${BASE}/invoices/:id`, (c) => {
    const lk = lkOf<ZohoState>(c);
    return attempt(lk, `delete invoice ${c.req.param("id")}`, () => done(lk, deleteInvoice(lk, c.req.param("id")), 200, "payments"));
  });
  app.post(`${BASE}/invoices/:id/status/sent`, (c) => {
    const lk = lkOf<ZohoState>(c);
    return attempt(lk, `mark invoice ${c.req.param("id")} as sent`, () => done(lk, markSent(lk, c.req.param("id")), 200, "payments"));
  });
  app.post(`${BASE}/invoices/:id/status/void`, (c) => {
    const lk = lkOf<ZohoState>(c);
    return attempt(lk, `void invoice ${c.req.param("id")}`, () => done(lk, voidInvoice(lk, c.req.param("id")), 200, "payments"));
  });
  app.post(`${BASE}/invoices/:id/email`, (c) => {
    const lk = lkOf<ZohoState>(c);
    return attempt(lk, `email invoice ${c.req.param("id")}`, async () => done(lk, emailInvoice(lk, c.req.param("id"), await zohoBody(c)), 200, "payments"));
  });

  /* ----- customer payments ----- */
  app.get(`${BASE}/customerpayments`, (c) => {
    const lk = lkOf<ZohoState>(c);
    return attempt(lk, "list payments", () => {
      const q = new URL(c.req.url).searchParams;
      const rows = lk.state.payments.filter((x) => paymentMatches(x, q)).map(paymentRow);
      lk.note({ sentence: `Listed ${rows.length === 1 ? "1 payment" : `${rows.length} payments`}`, title: "List payments", tag: "payments" });
      // Zoho's docs call the list customer_payments; the service has long answered customerpayments. Both are sent.
      return list(c, "customerpayments", "Customer Payments", rows, { column: "date", order: "D" }, "customer_payments");
    });
  });
  app.get(`${BASE}/customerpayments/:id`, (c) => {
    const lk = lkOf<ZohoState>(c);
    return attempt(lk, `read payment ${c.req.param("id")}`, () => {
      const rec = findPayment(lk.state, c.req.param("id"));
      if (!rec) throw doesNotExist("Payment", c.req.param("id")!);
      lk.note({ sentence: `Read the ${money(rec.amount)} payment from ${rec.customer_name}`, title: "Read payment", tag: "payments" });
      return ok("success", { payment: rec });
    });
  });
  app.post(`${BASE}/customerpayments`, (c) => {
    const lk = lkOf<ZohoState>(c);
    return attempt(lk, "record a payment", async () => done(lk, createPayment(lk, await zohoBody(c)), 201, "payments"));
  });
  app.delete(`${BASE}/customerpayments/:id`, (c) => {
    const lk = lkOf<ZohoState>(c);
    return attempt(lk, `delete payment ${c.req.param("id")}`, () => done(lk, deletePayment(lk, c.req.param("id")), 200, "payments"));
  });

  app.all("*", (c) => {
    const lk = lkOf<ZohoState>(c);
    const path = new URL(c.req.url).pathname.replace(/^\/zoho/, "");
    lk.note({ sentence: `Zoho Books has nothing at ${path}`, title: "Not found", attention: true, why: { text: "This fake covers organizations, contacts, items, invoices and customerpayments under /books/v3.", linkLabel: "See Connect", to: CONNECT_LINK } });
    return zjson({ code: 5, message: "Invalid URL Passed" }, 404);
  });
}

