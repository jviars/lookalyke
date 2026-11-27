/**
 * The accounting API: /v3/company/<companyId>/...
 *
 *   GET  companyinfo/<id>, preferences
 *   GET  query?query=select ...        POST query (the text as the body, Content-Type application/text)
 *   POST batch
 *   GET  <entity>/<id>                 POST <entity>   for customer, item, account, invoice, payment
 *   POST <entity>?operation=update|delete|void      (a payment is voided with ?operation=update&include=void)
 *   POST invoice/<id>/send?sendTo=
 *
 * Every call needs the access token as `Authorization: Bearer <token>`: the sandbox's secret key, or a token this
 * sandbox issued through the OAuth flow. A different company id in the URL is refused like QuickBooks refuses a
 * company the token was never connected to.
 */
import { lkOf, type FakeApp, type FakeContext, type Lk } from "../../define-app.js";
import { COMPANY } from "./seed-data.js";
import { checkIssuedToken } from "./oauth.js";
import { runQuery, type QueryEnv } from "./query.js";
import { flushChanges, sendInvoice, writeEntity, type Change, type Ctx, type Result } from "./records.js";
import {
  CONNECT_LINK,
  DATA_LINK,
  REPLAY_KEEP,
  TERMS,
  QbFault,
  authFailure,
  faultBody,
  faultResponse,
  find,
  notFound,
  ptDate,
  ptIso,
  qbJson,
  realmOf,
  required,
  same,
  validation,
  wrongRealm,
  ENTITIES,
  hideKeysInNotes,
  type Entity,
  type QbState,
} from "./state.js";

const ENTITY_PATHS: Record<string, Entity> = { customer: "Customer", item: "Item", account: "Account", invoice: "Invoice", payment: "Payment" };
const BASE = "/v3/company/:realm";
const BATCH_MAX = 30;

/** Names QuickBooks has that this fake keeps no records of. A query for them answers with nothing, not an error. */
const EMPTY_ENTITIES = [
  "Vendor", "Employee", "Bill", "BillPayment", "Estimate", "SalesReceipt", "CreditMemo", "RefundReceipt", "Purchase", "PurchaseOrder", "Deposit", "Transfer", "JournalEntry", "VendorCredit",
  "TaxCode", "TaxRate", "Class", "Department", "PaymentMethod", "Attachable", "TimeActivity", "CompanyCurrency", "Budget", "InventoryAdjustment",
];

const TERM_RECORDS = TERMS.map((t) => ({ Name: t.Name, Active: true, Type: "STANDARD", DiscountPercent: 0, DueDays: t.DueDays, DiscountDays: 0, domain: "QBO", sparse: false, Id: t.Id, SyncToken: "0", MetaData: { CreateTime: "2019-03-14T09:12:44-07:00", LastUpdatedTime: "2019-03-14T09:12:44-07:00" } }));

function queryEnv(lk: Lk<QbState>): QueryEnv {
  const state = lk.state;
  const known = new Map<string, string>([...ENTITIES, "Term", ...EMPTY_ENTITIES].map((n) => [n.toLowerCase(), n]));
  return {
    emptyEntities: EMPTY_ENTITIES,
    canonical: (name) => known.get(name.toLowerCase()),
    today: ptDate(lk.now()),
    rows: (entity) => (entity === "Term" ? TERM_RECORDS : ENTITIES.includes(entity as Entity) ? state.data[entity as Entity] : EMPTY_ENTITIES.includes(entity) ? [] : undefined),
  };
}

/* ------------------------------------------------------------------ */
/* Who is calling                                                      */
/* ------------------------------------------------------------------ */

function refuseToken(lk: Lk<QbState>, detail: string, why: string, sentence: string): Response {
  lk.note({ sentence, title: "Refused request", why: { text: why, linkLabel: "See Connect", to: CONNECT_LINK }, attention: true });
  return authFailure(detail, lk.now());
}

/** The token on a /v3 call has to be the sandbox's secret key or an unexpired token this sandbox issued. */
function checkCaller(c: FakeContext, lk: Lk<QbState>): Response | null {
  const m = /^Bearer\s+(.+)$/i.exec(c.req.header("authorization") ?? "");
  if (!m) return refuseToken(lk, "Token invalid: no bearer token was sent", "QuickBooks calls carry the access token as `Authorization: Bearer <token>`.", "QuickBooks turned away a request with no access token");
  const token = m[1]!.trim();
  if (same(token, lk.sandbox.secretKey)) return null;
  const verdict = checkIssuedToken(lk, token);
  if (verdict.ok) return null;
  return refuseToken(lk, verdict.detail, verdict.why, "QuickBooks turned away a request: the access token was not accepted");
}

/** Runs a route, and answers a fault in QuickBooks' own shape, noting why in plain words for Activity. */
async function attempt(lk: Lk<QbState>, what: string, run: () => Response | Promise<Response>): Promise<Response> {
  try {
    return await run();
  } catch (e) {
    if (!(e instanceof QbFault)) throw e;
    const first = e.errors[0];
    const headline = String(first?.Message ?? "refused").split("\n")[0]!.slice(0, 120);
    lk.note({
      sentence: `Couldn't ${what}: ${headline}${first?.Detail && first.Detail !== first.Message ? ` \u2014 ${first.Detail.split("\n")[0]!.replace(/^[^:]+:\s*/, "").slice(0, 140)}` : ""} (QuickBooks answered ${e.status})`,
      why: e.why ?? { text: `QuickBooks refused this request: ${headline}.`, linkLabel: "See saved data", to: DATA_LINK },
      tag: "payments",
      attention: e.status === 403 || e.errors[0]?.code === "5010",
    });
    return faultResponse(e, lk.now());
  }
}

const timeOf = (lk: Lk<any>) => ptIso(lk.now(), true);

/** A repeated create with the same `requestid` gets the first answer back instead of making another record. */
function replayed(lk: Lk<QbState>, c: FakeContext): Response | null {
  const id = c.req.query("requestid");
  if (!id) return null;
  const hit = lk.state.replay[id];
  if (!hit) return null;
  lk.note({ sentence: "Answered a repeated request with the first answer (same requestid)", title: "Repeated request", idempotencyKey: id });
  return qbJson(hit.body, hit.status);
}

function remember(lk: Lk<QbState>, c: FakeContext, body: unknown, status: number) {
  const id = c.req.query("requestid");
  if (!id) return;
  const s = lk.state;
  s.replay[id] = { status, body };
  s.replayOrder.push(id);
  while (s.replayOrder.length > REPLAY_KEEP) delete s.replay[s.replayOrder.shift()!];
  lk.note({ idempotencyKey: id });
}

async function jsonBody(c: FakeContext): Promise<any> {
  const raw = await c.req.text();
  if (!raw.trim()) return {};
  try {
    return JSON.parse(raw);
  } catch {
    throw validation("2010", "Request has invalid or unsupported property", "The request body is not valid JSON.", undefined, 400);
  }
}

const ctxOf = (lk: Lk<QbState>): Ctx => ({ lk, changes: [] as Change[] });

function finish(ctx: Ctx, result: Result, tag: "payments" | "other" = "payments"): Response {
  const lk = ctx.lk;
  flushChanges(lk, ctx.changes);
  lk.note({ sentence: result.sentence, title: result.title, tag });
  return qbJson({ ...result.body, time: timeOf(lk) });
}

/* ------------------------------------------------------------------ */
/* Company                                                             */
/* ------------------------------------------------------------------ */

function companyInfo(lk: Lk<QbState>) {
  const addr = { Id: "1", Line1: COMPANY.street, City: COMPANY.city, CountrySubDivisionCode: COMPANY.state, PostalCode: COMPANY.zip };
  return {
    CompanyName: COMPANY.name,
    LegalName: COMPANY.legalName,
    CompanyAddr: addr,
    CustomerCommunicationAddr: addr,
    LegalAddr: addr,
    PrimaryPhone: { FreeFormNumber: COMPANY.phone },
    CompanyStartDate: "2019-03-14",
    FiscalYearStartMonth: "January",
    Country: "US",
    // Added in minor version 75, which every call now gets (Intuit ignores anything lower since August 2025).
    DefaultTimeZone: "America/Los_Angeles",
    Email: { Address: COMPANY.email },
    WebAddr: { URI: COMPANY.website },
    SupportedLanguages: "en",
    NameValue: [
      { Name: "NeoEnabled", Value: "true" },
      { Name: "IsQbdtMigrated", Value: "false" },
      { Name: "SubscriptionStatus", Value: "PAID" },
      { Name: "OfferingSku", Value: "QuickBooks Online Plus" },
      { Name: "PayrollFeature", Value: "false" },
      { Name: "AccountantFeature", Value: "false" },
    ],
    domain: "QBO",
    sparse: false,
    Id: realmOf(lk),
    SyncToken: "0",
    MetaData: { CreateTime: "2019-03-14T09:12:44-07:00", LastUpdatedTime: "2019-03-14T09:12:44-07:00" },
  };
}

const PREFERENCES = {
  EmailMessagesPrefs: { InvoiceMessage: { Subject: "Invoice from Maple Crew Landscaping", Message: "Your invoice detail is attached. Thank you for your business." } },
  ProductAndServicesPrefs: { ForSales: true, ForPurchase: true, QuantityWithPriceAndRate: true, QuantityOnHand: false },
  ReportPrefs: { ReportBasis: "Accrual", CalcAgingReportFromTxnDate: false },
  AccountingInfoPrefs: { FirstMonthOfFiscalYear: "January", UseAccountNumbers: false, TaxYearMonth: "January", ClassTrackingPerTxn: false, TrackDepartments: false, CustomerTerminology: "Customers" },
  SalesFormsPrefs: { CustomTxnNumbers: false, AllowDeposit: true, AllowDiscount: true, DefaultDiscountAccount: "", AllowEstimates: true, ETransactionEnabledStatus: "NotApplicable", ETransactionPaymentEnabled: false, IPNSupportEnabled: false, SalesEmailBcc: "", AllowServiceDate: false, DefaultTerms: { value: "3" }, UsingProgressInvoicing: false, DefaultCustomerMessage: "Thank you for your business." },
  VendorAndPurchasesPrefs: { BillableExpenseTracking: false, TrackingByCustomer: false, POCustomField: [] },
  TaxPrefs: { UsingSalesTax: false, PartnerTaxEnabled: false },
  OtherPrefs: { NameValue: [{ Name: "SalesFormsPrefs.DefaultCustomerMessage", Value: "Thank you for your business." }] },
  TimeTrackingPrefs: { WorkWeekStartDate: "Monday", MarkTimeEntriesBillable: false, ShowBillRateToAll: false, UseServices: true, BillCustomers: true },
  CurrencyPrefs: { HomeCurrency: { value: "USD" }, MultiCurrencyEnabled: false },
  domain: "QBO",
  sparse: false,
  Id: "1",
  SyncToken: "0",
  MetaData: { CreateTime: "2019-03-14T09:12:44-07:00", LastUpdatedTime: "2019-03-14T09:12:44-07:00" },
};

/* ------------------------------------------------------------------ */
/* Routes                                                              */
/* ------------------------------------------------------------------ */

export function accountingRoutes(app: FakeApp) {
  // Everything under /v3: who is calling, and which company they are asking about.
  app.use("/v3/*", async (c, next) => {
    const lk = lkOf<QbState>(c);
    hideKeysInNotes(lk);
    const refused = checkCaller(c, lk);
    if (refused) return refused;
    const given = /^\/v3\/company\/([^/]+)/.exec(new URL(c.req.url).pathname)?.[1];
    if (given && given !== realmOf(lk)) {
      const fault = wrongRealm(given, realmOf(lk));
      lk.note({ sentence: `QuickBooks turned away a request for another company (${given.slice(0, 8)}\u2026)`, why: fault.why, attention: true });
      return faultResponse(fault, lk.now());
    }
    return next();
  });

  app.get(`${BASE}/companyinfo/:id`, (c) => {
    const lk = lkOf<QbState>(c);
    return attempt(lk, "read the company's details", () => {
      const id = c.req.param("id")!;
      if (id !== realmOf(lk)) throw notFound(id, "Company");
      lk.note({ sentence: `Read the company's details (${COMPANY.name})`, title: "Read company info" });
      return qbJson({ CompanyInfo: companyInfo(lk), time: timeOf(lk) });
    });
  });

  app.get(`${BASE}/preferences`, (c) => {
    const lk = lkOf<QbState>(c);
    lk.note({ sentence: "Read the company's preferences", title: "Read preferences" });
    return qbJson({ Preferences: PREFERENCES, time: timeOf(lk) });
  });

  /* ----- query ----- */
  const query = (lk: Lk<QbState>, sql: string) =>
    attempt(lk, "run a query", () => {
      const out = runQuery(sql, queryEnv(lk));
      const entity = Object.keys(out.QueryResponse).find((k) => Array.isArray((out.QueryResponse as any)[k]));
      const n = entity ? (out.QueryResponse as any)[entity].length : ((out.QueryResponse as any).totalCount ?? 0);
      const shown = sql.replace(/\s+/g, " ").trim();
      lk.note({
        sentence: `Looked up QuickBooks with \u201c${shown.length > 90 ? `${shown.slice(0, 89)}\u2026` : shown}\u201d, ${n === 1 ? "1 result" : `${n} results`}`,
        title: `Query ${/from\s+(\w+)/i.exec(shown)?.[1] ?? "records"}`,
        tag: "payments",
      });
      return qbJson({ ...out, time: timeOf(lk) });
    });
  app.get(`${BASE}/query`, (c) => query(lkOf<QbState>(c), c.req.query("query") ?? ""));
  app.post(`${BASE}/query`, async (c) => {
    const raw = (await c.req.text()).trim();
    const fromBody = raw.startsWith("{") ? ((): string => { try { return String(JSON.parse(raw).query ?? ""); } catch { return raw; } })() : raw;
    return query(lkOf<QbState>(c), fromBody || c.req.query("query") || "");
  });

  /* ----- batch ----- */
  app.post(`${BASE}/batch`, async (c) => {
    const lk = lkOf<QbState>(c);
    return attempt(lk, "run a batch", async () => {
      const replay = replayed(lk, c);
      if (replay) return replay;
      const body = await jsonBody(c);
      const items: any[] = Array.isArray(body.BatchItemRequest) ? body.BatchItemRequest : [];
      if (!items.length) throw required("BatchItemRequest");
      // 30 is what Intuit's limits page calls the "recommended maximum number of payloads in a single batch request"; the
      // number its servers enforce is not published, so this fake draws the line there. 1040 is its "Batch size exceeds allowed limit".
      if (items.length > BATCH_MAX)
        throw validation("1040", "Batch size exceeds allowed limit", `The batch size for the batch request or BatchItemRequest is too big. The batch limit size is stated by the ${BATCH_MAX} value. Supplied: ${items.length}.`, {
          text: `This fake takes at most ${BATCH_MAX} requests in one batch, the most Intuit recommends sending; this one has ${items.length}. Split it into smaller batches.`,
          linkLabel: "See saved data",
          to: DATA_LINK,
        });
      const ctx = ctxOf(lk);
      let failed = 0;
      const out = items.map((item) => {
        const bId = item?.bId;
        try {
          if (bId === undefined || bId === null || bId === "") throw required("bId");
          if (typeof item.Query === "string") return { ...runQuery(item.Query, queryEnv(lk)), bId };
          const key = Object.keys(item).find((k) => ENTITIES.includes(k as Entity));
          if (!key) throw validation("2010", "Request has invalid or unsupported property", `Batch item ${bId} names no entity to ${item?.operation ?? "change"}.`);
          const op = String(item.operation ?? "").toLowerCase();
          if (!["create", "update", "delete"].includes(op)) throw validation("2010", "Request has invalid or unsupported property", `Property Name:operation Property Value:${item.operation ?? ""}`);
          return { ...writeEntity(ctx, key as Entity, item[key], op).body, bId };
        } catch (e) {
          if (!(e instanceof QbFault)) throw e;
          failed++;
          return { Fault: faultBody(e).Fault, bId };
        }
      });
      flushChanges(lk, ctx.changes);
      const answer = { BatchItemResponse: out, time: timeOf(lk) };
      remember(lk, c, answer, 200);
      lk.note({ sentence: `Ran a batch of ${items.length} request${items.length === 1 ? "" : "s"}${failed ? `, ${failed} refused` : ""}`, title: "Run a batch", tag: "payments", attention: failed ? true : undefined });
      return qbJson(answer);
    });
  });

  /* ----- records ----- */
  for (const [path, entity] of Object.entries(ENTITY_PATHS)) {
    const noun = entity.toLowerCase();
    app.get(`${BASE}/${path}/:id`, (c) => {
      const lk = lkOf<QbState>(c);
      return attempt(lk, `read ${noun} ${c.req.param("id")}`, () => {
        const id = c.req.param("id")!;
        const rec = find(lk.state, entity, id);
        if (!rec) throw notFound(id, entity);
        const label = entity === "Customer" ? `customer ${rec.DisplayName}` : entity === "Invoice" ? `invoice #${rec.DocNumber} for ${rec.CustomerRef?.name}` : entity === "Payment" ? `the ${noun} from ${rec.CustomerRef?.name}` : `${noun} ${rec.Name}`;
        lk.note({ sentence: `Read ${label}`, title: `Read ${entity === "Invoice" ? `invoice #${rec.DocNumber}` : noun}`, tag: "payments" });
        return qbJson({ [entity]: rec, time: timeOf(lk) });
      });
    });

    app.post(`${BASE}/${path}`, async (c) => {
      const lk = lkOf<QbState>(c);
      let op = c.req.query("operation") ?? undefined;
      // A payment is voided as an update that carries include=void (Intuit's SDKs send `?operation=update&include=void`
      // for Payment and `?operation=void` for everything else). `payment?operation=void` is kept as a Lookalyke convenience.
      const include = (c.req.query("include") ?? "").split(",").map((x) => x.trim().toLowerCase());
      if (entity === "Payment" && include.includes("void") && (op === undefined || op.toLowerCase() === "update")) op = "void";
      const looksLike = op === "delete" ? "delete" : op === "void" ? "void" : "make or change";
      return attempt(lk, `${looksLike} ${entity === "Invoice" || entity === "Account" ? "an" : "a"} ${noun}`, async () => {
        const replay = replayed(lk, c);
        if (replay) return replay;
        const input = await jsonBody(c);
        const ctx = ctxOf(lk);
        const result = writeEntity(ctx, entity, input, op);
        const res = finish(ctx, result);
        remember(lk, c, { ...result.body, time: timeOf(lk) }, 200);
        return res;
      });
    });
  }

  app.post(`${BASE}/invoice/:id/send`, (c) => {
    const lk = lkOf<QbState>(c);
    return attempt(lk, `email invoice ${c.req.param("id")}`, () => {
      const ctx = ctxOf(lk);
      return finish(ctx, sendInvoice(ctx, c.req.param("id")!, c.req.query("sendTo") ?? undefined));
    });
  });

  app.all("*", (c) => {
    const lk = lkOf<QbState>(c);
    const path = new URL(c.req.url).pathname.replace(/^\/quickbooks/, "");
    lk.note({ sentence: `QuickBooks has nothing at ${path}`, title: "Not found", attention: true, why: { text: "This fake covers companyinfo, preferences, query, batch, customer, item, account, invoice and payment.", linkLabel: "See Connect", to: CONNECT_LINK } });
    return qbJson({ Fault: { Error: [{ Message: "Resource Not Found", Detail: `The requested resource ${path} was not found.`, code: "404" }], type: "ValidationFault" }, time: timeOf(lk) }, 404);
  });
}
