import crypto from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import quickbooksApp, { quickbooksRealm } from "../../src/apps/quickbooks/index.js";
import { deriveHex } from "../../src/ids.js";
import type { RunningServer } from "../../src/index.js";
import { receiver, startTestServer, waitFor } from "../helpers.js";

/**
 * QuickBooks Online has no practical SDK, so these calls are plain `fetch`, written the way Intuit's docs and samples write
 * them (Bearer token, JSON bodies, the query endpoint, `intuit-oauth`'s token request).
 */

let srv: RunningServer;
let seeded: Box;
let seq = 0;

interface Sb {
  id: string;
  secretKey: string;
  publicKey: string;
}
interface CallInit {
  method?: string;
  json?: unknown;
  text?: string;
  contentType?: string;
  token?: string | null;
  headers?: Record<string, string>;
}
interface Box {
  sb: Sb;
  realm: string;
  co: string;
  call(path: string, init?: CallInit): Promise<Response>;
  /** Call and read the JSON answer. */
  j(path: string, init?: CallInit): Promise<{ status: number; body: any; headers: Headers }>;
  post(entity: string, json: unknown, query?: string): Promise<any>;
  get(entity: string, id: string): Promise<any>;
  query(sql: string): Promise<any>;
}

function box(sb: Sb): Box {
  const realm = quickbooksRealm(sb.publicKey);
  const co = `/v3/company/${realm}`;
  const call = (path: string, init: CallInit = {}) => {
    const headers = new Headers(init.headers);
    if (init.token !== null) headers.set("authorization", `Bearer ${init.token ?? sb.secretKey}`);
    if (!headers.has("accept")) headers.set("accept", "application/json");
    let body: string | undefined;
    if (init.json !== undefined) {
      body = JSON.stringify(init.json);
      headers.set("content-type", "application/json");
    } else if (init.text !== undefined) {
      body = init.text;
      headers.set("content-type", init.contentType ?? "application/text");
    }
    return fetch(`${srv.url}/quickbooks${path}`, { method: init.method ?? (body !== undefined ? "POST" : "GET"), headers, body });
  };
  const j = async (path: string, init?: CallInit) => {
    const r = await call(path, init);
    return { status: r.status, body: (await r.json()) as any, headers: r.headers };
  };
  const b: Box = {
    sb,
    realm,
    co,
    call,
    j,
    async post(entity, json, query = "") {
      const r = await j(`${co}/${entity}${query}`, { json });
      expect(r.status, JSON.stringify(r.body)).toBe(200);
      return r.body;
    },
    async get(entity, id) {
      const r = await j(`${co}/${entity}/${id}`);
      expect(r.status, JSON.stringify(r.body)).toBe(200);
      return r.body;
    },
    async query(sql) {
      const r = await j(`${co}/query?query=${encodeURIComponent(sql)}`);
      expect(r.status, JSON.stringify(r.body)).toBe(200);
      return r.body.QueryResponse;
    },
  };
  return b;
}

const main = () => box(srv.sandbox);
/** A new sandbox with QuickBooks on and nothing in it. */
function fresh(name = "qb"): Box {
  const sb = srv.core.createSandbox({ name: `${name}-${++seq}` });
  srv.core.store.setAppEnabled(sb.id, "quickbooks", true);
  return box(sb);
}
const rows = (b: Box = main()) => srv.core.activity(b.sb.id, { appId: "quickbooks" }).filter((r) => r.kind === "request");
const sentences = (b: Box = main()) => rows(b).map((r) => r.sentence);
const hookOf = (b: Box) => srv.core.store.webhookConfig(b.sb.id, "quickbooks");
const withLk = <T>(b: Box, fn: (lk: any) => T) => srv.core.withLk(b.sb.id, "quickbooks", fn);
const trigger = (b: Box, id: string, params: Record<string, string | undefined> = {}) => srv.core.withLkAsync(b.sb.id, "quickbooks", async (lk) => quickbooksApp.triggers!.find((t) => t.id === id)!.run(lk, params));

const PT_TIME = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d[-+]\d\d:\d\d$/;
const PT_TIME_MS = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}[-+]\d\d:\d\d$/;
const fault = (body: any) => body.Fault.Error[0];

/** Make a customer and an item to invoice, returning their ids. */
async function setup(b: Box, who = `Client ${++seq}`) {
  const income = (await b.query("select * from Account where AccountType = 'Income'")).Account[0];
  const c = (await b.post("customer", { DisplayName: who, PrimaryEmailAddr: { Address: "pay@client.example" } })).Customer;
  const item = (await b.post("item", { Name: `Service ${++seq}`, Type: "Service", UnitPrice: 100, IncomeAccountRef: { value: income.Id } })).Item;
  return { customer: c, item, income };
}
const lineFor = (itemId: string, amount: number) => ({ DetailType: "SalesItemLineDetail", Amount: amount, SalesItemLineDetail: { ItemRef: { value: itemId } } });
async function invoiceFor(b: Box, s: { customer: any; item: any }, amount: number, extra: Record<string, unknown> = {}) {
  return (await b.post("invoice", { CustomerRef: { value: s.customer.Id }, Line: [lineFor(s.item.Id, amount)], ...extra })).Invoice;
}

beforeAll(async () => {
  srv = await startTestServer({ apps: ["quickbooks"] });
  const sb = srv.core.createSandbox({ name: "qb-seeded" });
  srv.core.store.setAppEnabled(sb.id, "quickbooks", true);
  srv.core.loadSeed(sb.id, "busy-spring-week");
  seeded = box(sb);
});
afterEach(() => {
  srv.core.setBehavior(srv.sandbox.id, "quickbooks", { mode: "normal" });
  srv.core.store.setAppEnabled(srv.sandbox.id, "quickbooks", true);
  srv.core.store.setWebhookTarget(srv.sandbox.id, "quickbooks", null);
  srv.core.store.setWebhookTarget(seeded.sb.id, "quickbooks", null);
});
afterAll(async () => {
  await waitFor(() => srv.core.store.listDeliveries(srv.sandbox.id, { limit: 500 }).every((d) => d.state !== "pending"), 3000).catch(() => {});
  await srv.stop();
});

describe("QuickBooks: tokens and the shape of its errors", () => {
  it("refuses a call with no token in the shape QuickBooks uses for an authentication failure", async () => {
    const r = await main().call(`${main().co}/companyinfo/${main().realm}`, { token: null });
    expect(r.status).toBe(401);
    expect(r.headers.get("www-authenticate")).toMatch(/Bearer realm="Intuit"/);
    const body = (await r.json()) as any;
    expect(body.fault.type).toBe("AUTHENTICATION");
    expect(body.fault.error[0]).toMatchObject({ code: "3200" });
    expect(body.fault.error[0].message).toBe("message=AuthenticationFailed; errorCode=003200; statusCode=401");
    expect(typeof body.time).toBe("number");
    expect(body.Fault).toBeUndefined();
  });

  it("refuses a wrong token the same way, and never echoes the whole token back", async () => {
    const bad = "lk_secret_deadbeefdeadbeef";
    const r = await main().j(`${main().co}/companyinfo/${main().realm}`, { token: bad });
    expect(r.status).toBe(401);
    expect(r.body.fault.type).toBe("AUTHENTICATION");
    expect(JSON.stringify(r.body)).not.toContain(bad);
    const junk = await main().j(`${main().co}/companyinfo/${main().realm}`, { token: "not-a-token" });
    expect(junk.status).toBe(401);
  });

  it("refuses the public key (the OAuth client id is not an access token)", async () => {
    const r = await main().j(`${main().co}/companyinfo/${main().realm}`, { token: srv.sandbox.publicKey });
    expect(r.status).toBe(403);
    expect(fault(r.body).code).toBe("3100");
  });

  it("answers a different company id with the authorization failure, and says why in Activity", async () => {
    const other = "1234567890123456";
    const r = await main().j(`/v3/company/${other}/companyinfo/${other}`);
    expect(r.status).toBe(403);
    expect(r.body.Fault.type).toBe("SystemFault");
    expect(fault(r.body)).toMatchObject({ Message: "message=ApplicationAuthorizationFailed; errorCode=003100; statusCode=403", code: "3100" });
    const row = rows()[0]!;
    expect(row.attention).toBe(true);
    expect(row.detail.whyFailed).toMatchObject({ linkLabel: "See Connect", to: "/services/quickbooks" });
    expect(row.detail.whyFailed!.text).toContain(main().realm);
  });

  it("answers every call with intuit_tid, JSON, and a Pacific-time `time`", async () => {
    const r = await main().j(`${main().co}/companyinfo/${main().realm}`);
    expect(r.status).toBe(200);
    expect(r.headers.get("intuit_tid")).toMatch(/^1-[0-9a-f]{8}-[0-9a-f]{24}$/);
    expect(r.headers.get("content-type")).toBe("application/json;charset=UTF-8");
    expect(r.body.time).toMatch(PT_TIME_MS);
  });

  it("answers an unknown route with a 404 Fault and asks for a look", async () => {
    const r = await main().j(`${main().co}/vendor/12`);
    expect(r.status).toBe(404);
    expect(fault(r.body)).toMatchObject({ Message: "Resource Not Found", code: "404" });
    expect(rows()[0]!.attention).toBe(true);
  });

  it("derives the company id from the public key, 16 digits, exactly as Connect does", () => {
    const expected = String(parseInt(deriveHex(srv.sandbox.publicKey, 8), 16)).padEnd(16, "0").slice(0, 16);
    expect(main().realm).toBe(expected);
    expect(main().realm).toMatch(/^\d{16}$/);
  });

  it("keeps each sandbox's books apart, each with its own company id", async () => {
    const mine = main();
    const theirs = fresh("qb-other");
    expect(theirs.realm).not.toBe(mine.realm);
    const c = (await mine.post("customer", { DisplayName: "Only In Main" })).Customer;
    expect((await theirs.query("select * from Customer where DisplayName = 'Only In Main'")).Customer).toBeUndefined();
    expect((await theirs.j(`${theirs.co}/customer/${c.Id}`)).status).toBe(400);
    // the other sandbox's token on this sandbox's company id is an authorization failure
    expect((await theirs.j(`${mine.co}/companyinfo/${mine.realm}`)).status).toBe(403);
  });
});

describe("QuickBooks: company, preferences", () => {
  it("reads the company in CompanyInfo's shape", async () => {
    const info = (await main().get("companyinfo", main().realm)).CompanyInfo;
    expect(info).toMatchObject({ CompanyName: "Maple Crew Landscaping", Id: main().realm, SyncToken: "0", domain: "QBO", sparse: false, Country: "US" });
    // minor version 75, which every request gets now, added the company's time zone
    expect(info.DefaultTimeZone).toBe("America/Los_Angeles");
    expect(info.CompanyAddr.City).toBe("Maple Ridge");
    expect(info.MetaData.CreateTime).toMatch(PT_TIME);
    expect(sentences()[0]).toBe("Read the company's details (Maple Crew Landscaping)");
  });

  it("answers a company-info id that is not the company with Object Not Found", async () => {
    const r = await main().j(`${main().co}/companyinfo/42`);
    expect(r.status).toBe(400);
    expect(fault(r.body).code).toBe("610");
  });

  it("reads preferences", async () => {
    const prefs = (await main().j(`${main().co}/preferences`)).body.Preferences;
    expect(prefs.SalesFormsPrefs.DefaultTerms.value).toBe("3");
    expect(prefs.CurrencyPrefs.HomeCurrency.value).toBe("USD");
    expect(prefs.AccountingInfoPrefs.FirstMonthOfFiscalYear).toBe("January");
  });
});

describe("QuickBooks: customers", () => {
  it("creates a customer: numeric string id, SyncToken 0, MetaData in Pacific time, domain QBO", async () => {
    const r = await main().post("customer", { DisplayName: "Dana Whitfield Test", GivenName: "Dana", FamilyName: "Whitfield", PrimaryEmailAddr: { Address: "dana@example.com" }, BillAddr: { Line1: "12 Elm Court", City: "Maple Ridge" } });
    const c = r.Customer;
    expect(c.Id).toMatch(/^\d+$/);
    expect(c).toMatchObject({ SyncToken: "0", domain: "QBO", sparse: false, Active: true, Balance: 0, DisplayName: "Dana Whitfield Test", FullyQualifiedName: "Dana Whitfield Test" });
    expect(c.MetaData.CreateTime).toMatch(PT_TIME);
    expect(c.MetaData.LastUpdatedTime).toMatch(PT_TIME);
    expect(c.CurrencyRef).toEqual({ value: "USD", name: "United States Dollar" });
    expect(r.time).toMatch(PT_TIME_MS);
    expect(sentences()[0]).toBe("Added customer Dana Whitfield Test");
    expect(rows()[0]!.tag).toBe("payments");
  });

  it("builds the display name from the parts when none is sent, and needs something to name it", async () => {
    const c = (await main().post("customer", { GivenName: "Kenji", FamilyName: "Nakamura Test" })).Customer;
    expect(c.DisplayName).toBe("Kenji Nakamura Test");
    const r = await main().j(`${main().co}/customer`, { json: { Notes: "nobody" } });
    expect(r.status).toBe(400);
    expect(r.body.Fault.type).toBe("ValidationFault");
    expect(fault(r.body).code).toBe("2020");
  });

  it("reads a customer by id, and a missing one is Object Not Found (400, code 610)", async () => {
    const made = (await main().post("customer", { DisplayName: "Readable Co" })).Customer;
    expect((await main().get("customer", made.Id)).Customer.DisplayName).toBe("Readable Co");
    const r = await main().j(`${main().co}/customer/999999`);
    expect(r.status).toBe(400);
    expect(fault(r.body)).toMatchObject({ Message: "Object Not Found", code: "610" });
    expect(rows()[0]!.detail.whyFailed!.linkLabel).toBe("See saved data");
  });

  it("refuses a duplicate name with Fault 6240", async () => {
    await main().post("customer", { DisplayName: "Twin Pines" });
    const r = await main().j(`${main().co}/customer`, { json: { DisplayName: "twin pines" } });
    expect(r.status).toBe(400);
    expect(fault(r.body)).toMatchObject({ Message: "Duplicate Name Exists Error", code: "6240" });
    expect(fault(r.body).Detail).toMatch(/^The name supplied already exists\. : Id=\d+$/);
  });

  it("updates sparsely with Id + SyncToken: SyncToken moves on, other fields stay, sparse is echoed", async () => {
    const c = (await main().post("customer", { DisplayName: "Sparse Co", PrimaryPhone: { FreeFormNumber: "(555) 010-1111" }, Notes: "keep me" })).Customer;
    const r = (await main().post("customer", { Id: c.Id, SyncToken: c.SyncToken, sparse: true, PrimaryPhone: { FreeFormNumber: "(555) 010-2222" } })).Customer;
    expect(r.SyncToken).toBe("1");
    expect(r.sparse).toBe(true);
    expect(r.PrimaryPhone.FreeFormNumber).toBe("(555) 010-2222");
    expect(r.Notes).toBe("keep me");
    expect(r.DisplayName).toBe("Sparse Co");
    expect(r.MetaData.CreateTime).toBe(c.MetaData.CreateTime);
    const stored = (await main().get("customer", c.Id)).Customer;
    expect(stored.SyncToken).toBe("1");
    expect(stored.PrimaryPhone.FreeFormNumber).toBe("(555) 010-2222");
    expect(sentences()).toContain("Updated customer Sparse Co");
  });

  it("a full (non-sparse) update replaces the record: fields left out are gone", async () => {
    const c = (await main().post("customer", { DisplayName: "Full Update Co", Notes: "going away", PrimaryEmailAddr: { Address: "a@b.example" } })).Customer;
    const r = (await main().post("customer", { Id: c.Id, SyncToken: c.SyncToken, DisplayName: "Full Update Co", PrimaryEmailAddr: { Address: "new@b.example" } })).Customer;
    expect(r.Notes).toBeUndefined();
    expect(r.PrimaryEmailAddr.Address).toBe("new@b.example");
    expect(r.SyncToken).toBe("1");
  });

  it("a stale SyncToken is Fault 5010, Stale Object Error, and the sentence and Activity row say so", async () => {
    const c = (await main().post("customer", { DisplayName: "Stale Co" })).Customer;
    await main().post("customer", { Id: c.Id, SyncToken: "0", sparse: true, Notes: "first" });
    const r = await main().j(`${main().co}/customer`, { json: { Id: c.Id, SyncToken: "0", sparse: true, Notes: "second" } });
    expect(r.status).toBe(400);
    expect(r.body.Fault.type).toBe("ValidationFault");
    expect(fault(r.body)).toMatchObject({ Message: "Stale Object Error", code: "5010" });
    expect(fault(r.body).Detail).toMatch(/^Stale Object Error : /);
    const row = rows()[0]!;
    expect(row.sentence).toMatch(/Stale Object Error/);
    expect(row.attention).toBe(true);
    expect(row.detail.whyFailed!.text).toContain("SyncToken 0");
    expect(row.status.text).toMatch(/^400/);
    expect((await main().get("customer", c.Id)).Customer.Notes).toBe("first");
  });

  it("an update without a SyncToken or for an id that is not there is refused", async () => {
    const c = (await main().post("customer", { DisplayName: "No Token Co" })).Customer;
    const noToken = await main().j(`${main().co}/customer`, { json: { Id: c.Id, sparse: true, Notes: "x" } });
    expect(noToken.status).toBe(400);
    expect(fault(noToken.body).code).toBe("2020");
    const ghost = await main().j(`${main().co}/customer`, { json: { Id: "777777", SyncToken: "0", sparse: true } });
    expect(fault(ghost.body).code).toBe("610");
  });

  it("deactivates with Active: false; queries leave it out unless they ask for inactive ones; it cannot be invoiced", async () => {
    const b = fresh();
    const s = await setup(b, "Closing Co");
    const off = (await b.post("customer", { Id: s.customer.Id, SyncToken: s.customer.SyncToken, sparse: true, Active: false })).Customer;
    expect(off.Active).toBe(false);
    expect(sentences(b)[0]).toBe("Made customer Closing Co inactive");
    expect((await b.query("select * from Customer where DisplayName = 'Closing Co'")).Customer).toBeUndefined();
    expect((await b.query("select * from Customer where DisplayName = 'Closing Co' and Active = false")).Customer).toHaveLength(1);
    expect((await b.get("customer", s.customer.Id)).Customer.Active).toBe(false);
    const r = await b.j(`${b.co}/invoice`, { json: { CustomerRef: { value: s.customer.Id }, Line: [lineFor(s.item.Id, 50)] } });
    expect(r.status).toBe(400);
    expect(fault(r.body).code).toBe("610");
    expect(fault(r.body).Detail).toMatch(/made inactive/);
  });

  it("takes a customer with a very long name no further than QuickBooks does", async () => {
    const r = await main().j(`${main().co}/customer`, { json: { DisplayName: "x".repeat(501) } });
    expect(r.status).toBe(400);
    expect(fault(r.body).code).toBe("2010");
  });

  it("refuses a body that is not JSON", async () => {
    const r = await main().call(`${main().co}/customer`, { method: "POST", text: "{nope", contentType: "application/json" });
    expect(r.status).toBe(400);
    expect(((await r.json()) as any).Fault.Error[0].Message).toMatch(/invalid or unsupported/);
  });
});

describe("QuickBooks: items and accounts", () => {
  it("starts with a chart of accounts and reads one account", async () => {
    const list = (await main().query("select * from Account where AccountType = 'Income'")).Account;
    expect(list.map((a: any) => a.Name)).toContain("Services");
    const a = (await main().get("account", list[0].Id)).Account;
    expect(a).toMatchObject({ Classification: "Revenue", AccountType: "Income", Active: true, domain: "QBO", SyncToken: "0" });
    expect(a.CurrencyRef.value).toBe("USD");
  });

  it("creates an account (and finds the type from the sub type), and refuses a duplicate name", async () => {
    const made = (await main().post("account", { Name: "Equipment Rentals", AccountType: "Expense" })).Account;
    expect(made).toMatchObject({ Classification: "Expense", FullyQualifiedName: "Equipment Rentals", CurrentBalance: 0 });
    const bank = (await main().post("account", { Name: "Petty Cash Test", AccountSubType: "CashOnHand" })).Account;
    expect(bank.AccountType).toBe("Bank");
    expect(bank.Classification).toBe("Asset");
    const dup = await main().j(`${main().co}/account`, { json: { Name: "Equipment Rentals", AccountType: "Expense" } });
    expect(fault(dup.body).code).toBe("6240");
    const noType = await main().j(`${main().co}/account`, { json: { Name: "Typeless" } });
    expect(fault(noType.body).code).toBe("2020");
    expect(sentences()).toContain("Added account Equipment Rentals");
  });

  it("creates an item that points at an income account, and checks the reference", async () => {
    const income = (await main().query("select * from Account where Name = 'Services'")).Account[0];
    const item = (await main().post("item", { Name: "Gutter cleaning test", Type: "Service", UnitPrice: 180, Description: "Clear and flush", IncomeAccountRef: { value: income.Id } })).Item;
    expect(item).toMatchObject({ Type: "Service", UnitPrice: 180, Active: true, FullyQualifiedName: "Gutter cleaning test", Taxable: false, SyncToken: "0" });
    expect(item.IncomeAccountRef).toEqual({ value: income.Id, name: "Services" });
    expect(sentences()[0]).toBe("Added item Gutter cleaning test ($180.00)");
    const noAccount = await main().j(`${main().co}/item`, { json: { Name: "Orphan", Type: "Service" } });
    expect(fault(noAccount.body).code).toBe("2020");
    const badAccount = await main().j(`${main().co}/item`, { json: { Name: "Orphan 2", Type: "Service", IncomeAccountRef: { value: "9999" } } });
    expect(fault(badAccount.body)).toMatchObject({ Message: "Invalid Reference Id", code: "2500" });
    expect(fault(badAccount.body).Detail).toBe("Invalid Reference Id : Accounts element id 9999 is not found");
    const dup = await main().j(`${main().co}/item`, { json: { Name: "Gutter cleaning test", Type: "Service", IncomeAccountRef: { value: income.Id } } });
    expect(fault(dup.body).code).toBe("6240");
  });

  it("updates an item sparsely and reads it back", async () => {
    const b = fresh();
    const s = await setup(b);
    const up = (await b.post("item", { Id: s.item.Id, SyncToken: s.item.SyncToken, sparse: true, UnitPrice: 125 })).Item;
    expect(up.UnitPrice).toBe(125);
    expect(up.Name).toBe(s.item.Name);
    expect((await b.get("item", s.item.Id)).Item.SyncToken).toBe("1");
  });
});

describe("QuickBooks: invoices", () => {
  it("creates an invoice from Line[] with SalesItemLineDetail: DocNumber from 1001 on an empty sandbox, totals, dates, statuses", async () => {
    const b = fresh();
    const s = await setup(b, "Maple Ridge HOA");
    const r = await b.post("invoice", { CustomerRef: { value: s.customer.Id }, TxnDate: "2024-05-01", Line: [{ DetailType: "SalesItemLineDetail", Amount: 1000, Description: "Spring cleanup", SalesItemLineDetail: { ItemRef: { value: s.item.Id }, Qty: 2, UnitPrice: 500 } }, lineFor(s.item.Id, 240)] });
    const inv = r.Invoice;
    expect(inv.Id).toMatch(/^\d+$/);
    expect(inv).toMatchObject({ DocNumber: "1001", SyncToken: "0", domain: "QBO", sparse: false, TotalAmt: 1240, Balance: 1240, TxnDate: "2024-05-01", DueDate: "2024-05-31", EmailStatus: "NotSet", PrintStatus: "NeedToPrint", ApplyTaxAfterDiscount: false });
    expect(inv).toMatchObject({ AllowOnlinePayment: false, AllowOnlineCreditCardPayment: false, AllowOnlineACHPayment: false, AllowOnlinePayPalPayment: false, AllowOnlineAffirmPayment: false });
    expect(inv.CustomerRef).toEqual({ value: s.customer.Id, name: "Maple Ridge HOA" });
    expect(inv.CurrencyRef.value).toBe("USD");
    expect(inv.LinkedTxn).toEqual([]);
    const lines = inv.Line;
    expect(lines[0]).toMatchObject({ Id: "1", LineNum: 1, Amount: 1000, DetailType: "SalesItemLineDetail", Description: "Spring cleanup" });
    expect(lines[0].SalesItemLineDetail).toMatchObject({ Qty: 2, UnitPrice: 500, ItemRef: { value: s.item.Id, name: s.item.Name } });
    expect(lines[2]).toMatchObject({ Amount: 1240, DetailType: "SubTotalLineDetail" });
    expect(inv.MetaData.CreateTime).toMatch(PT_TIME);
    // the number goes up by one each time, and the customer now owes the money
    const second = await invoiceFor(b, s, 10);
    expect(second.DocNumber).toBe("1002");
    expect((await b.get("customer", s.customer.Id)).Customer.Balance).toBe(1250);
    expect(sentences(b)).toContain("Made invoice #1001 for Maple Ridge HOA, $1,240.00");
    const row = rows(b).find((x) => x.sentence.startsWith("Made invoice #1001"))!;
    expect(row.tag).toBe("payments");
    expect(row.title).toBe("Make invoice #1001");
  });

  it("works out the due date from the customer's terms, and keeps one the app sent", async () => {
    const b = fresh();
    const s = await setup(b);
    const net15 = await invoiceFor(b, s, 5, { TxnDate: "2024-02-01", SalesTermRef: { value: "2" } });
    expect(net15.DueDate).toBe("2024-02-16");
    const explicit = await invoiceFor(b, s, 5, { TxnDate: "2024-02-01", DueDate: "2024-03-10" });
    expect(explicit.DueDate).toBe("2024-03-10");
    const today = await invoiceFor(b, s, 5);
    expect(today.TxnDate).toMatch(/^\d{4}-\d\d-\d\d$/);
  });

  it("takes the DocNumber an app sends and carries on from it, and refuses a number already used (Fault 6140)", async () => {
    const b = fresh();
    const s = await setup(b);
    expect((await invoiceFor(b, s, 5, { DocNumber: "INV-7" })).DocNumber).toBe("INV-7");
    expect((await invoiceFor(b, s, 5, { DocNumber: "2000" })).DocNumber).toBe("2000");
    expect((await invoiceFor(b, s, 5)).DocNumber).toBe("2001");
    const dup = await b.j(`${b.co}/invoice`, { json: { DocNumber: "2000", CustomerRef: { value: s.customer.Id }, Line: [lineFor(s.item.Id, 1)] } });
    expect(dup.status).toBe(400);
    expect(fault(dup.body)).toMatchObject({ Message: "Duplicate Document Number Error", code: "6140" });
  });

  it("checks what the invoice points at: customer, items, lines", async () => {
    const b = fresh();
    const s = await setup(b);
    const noCustomer = await b.j(`${b.co}/invoice`, { json: { Line: [lineFor(s.item.Id, 5)] } });
    expect(fault(noCustomer.body).code).toBe("2020");
    const ghostCustomer = await b.j(`${b.co}/invoice`, { json: { CustomerRef: { value: "4040" }, Line: [lineFor(s.item.Id, 5)] } });
    expect(fault(ghostCustomer.body)).toMatchObject({ Message: "Invalid Reference Id", code: "2500" });
    const ghostItem = await b.j(`${b.co}/invoice`, { json: { CustomerRef: { value: s.customer.Id }, Line: [lineFor("4040", 5)] } });
    expect(fault(ghostItem.body).Detail).toBe("Invalid Reference Id : Item element id 4040 is not found");
    const noLines = await b.j(`${b.co}/invoice`, { json: { CustomerRef: { value: s.customer.Id }, Line: [] } });
    expect(fault(noLines.body).code).toBe("2020");
    const badDate = await b.j(`${b.co}/invoice`, { json: { CustomerRef: { value: s.customer.Id }, TxnDate: "May 1st", Line: [lineFor(s.item.Id, 5)] } });
    expect(fault(badDate.body).code).toBe("2010");
    const failed = rows(b).find((x) => x.sentence.startsWith("Couldn't make or change an invoice"))!;
    expect(failed.detail.whyFailed!.to).toBe("/services/quickbooks?tab=data");
  });

  it("reads an invoice, and a missing one is Object Not Found", async () => {
    const b = fresh();
    const s = await setup(b, "Readable HOA");
    const inv = await invoiceFor(b, s, 75);
    expect((await b.get("invoice", inv.Id)).Invoice.TotalAmt).toBe(75);
    expect(sentences(b)).toContain("Read invoice #1001 for Readable HOA");
    expect(fault((await b.j(`${b.co}/invoice/808080`)).body).code).toBe("610");
  });

  it("updates an invoice (sparse, then lines): SyncToken moves, total follows the lines, DocNumber stays", async () => {
    const b = fresh();
    const s = await setup(b);
    const inv = await invoiceFor(b, s, 100);
    const sparse = (await b.post("invoice", { Id: inv.Id, SyncToken: inv.SyncToken, sparse: true, DueDate: "2030-01-15", PrivateNote: "chase on Friday" })).Invoice;
    expect(sparse).toMatchObject({ SyncToken: "1", DueDate: "2030-01-15", PrivateNote: "chase on Friday", DocNumber: "1001", TotalAmt: 100, sparse: true });
    const more = (await b.post("invoice", { Id: inv.Id, SyncToken: "1", sparse: true, Line: [lineFor(s.item.Id, 100), lineFor(s.item.Id, 60)] })).Invoice;
    expect(more).toMatchObject({ SyncToken: "2", TotalAmt: 160, Balance: 160 });
    expect(sentences(b)).toContain(`Updated invoice #1001 for ${s.customer.DisplayName}, now $160.00`);
    const stale = await b.j(`${b.co}/invoice`, { json: { Id: inv.Id, SyncToken: "1", sparse: true, PrivateNote: "late" } });
    expect(fault(stale.body).code).toBe("5010");
  });

  it("sends an invoice: POST invoice/:id/send?sendTo= sets EmailStatus EmailSent, keeps the address, and moves SyncToken", async () => {
    const b = fresh();
    const s = await setup(b, "Mail Co");
    const inv = await invoiceFor(b, s, 90);
    const r = await b.call(`${b.co}/invoice/${inv.Id}/send?sendTo=${encodeURIComponent("billing@mailco.example")}`, { method: "POST", text: "", contentType: "application/octet-stream" });
    expect(r.status).toBe(200);
    const sent = ((await r.json()) as any).Invoice;
    expect(sent).toMatchObject({ Id: inv.Id, EmailStatus: "EmailSent", SyncToken: "1", BillEmail: { Address: "billing@mailco.example" } });
    expect(sent.DeliveryInfo.DeliveryType).toBe("Email");
    expect(sentences(b)).toContain("Emailed invoice #1001 to billing@mailco.example");
    // with no sendTo it uses the address on the invoice; with none anywhere it asks for one
    const again = await b.j(`${b.co}/invoice/${inv.Id}/send`, { method: "POST" });
    expect(again.body.Invoice.BillEmail.Address).toBe("billing@mailco.example");
    const bare = await invoiceFor(b, { customer: { Id: (await b.post("customer", { DisplayName: "No Email Co" })).Customer.Id }, item: s.item }, 5);
    expect(fault((await b.j(`${b.co}/invoice/${bare.Id}/send`, { method: "POST" })).body).code).toBe("2020");
    expect(fault((await b.j(`${b.co}/invoice/${bare.Id}/send?sendTo=nope`, { method: "POST" })).body).code).toBe("2010");
    expect(fault((await b.j(`${b.co}/invoice/31337/send?sendTo=a@b.example`, { method: "POST" })).body).code).toBe("610");
  });

  it("deletes with ?operation=delete (answers status Deleted), and the invoice is gone", async () => {
    const b = fresh();
    const s = await setup(b, "Delete Co");
    const inv = await invoiceFor(b, s, 30);
    const r = await b.j(`${b.co}/invoice?operation=delete`, { json: { Id: inv.Id, SyncToken: inv.SyncToken } });
    expect(r.status).toBe(200);
    expect(r.body.Invoice).toEqual({ status: "Deleted", domain: "QBO", Id: inv.Id });
    expect(fault((await b.j(`${b.co}/invoice/${inv.Id}`)).body).code).toBe("610");
    expect((await b.get("customer", s.customer.Id)).Customer.Balance).toBe(0);
    expect(sentences(b)).toContain("Deleted invoice #1001 for Delete Co");
    const stale = await invoiceFor(b, s, 30);
    expect(fault((await b.j(`${b.co}/invoice?operation=delete`, { json: { Id: stale.Id, SyncToken: "5" } })).body).code).toBe("5010");
  });

  it("voids with ?operation=void: total and balance go to 0, PrivateNote says Voided, the number stays", async () => {
    const b = fresh();
    const s = await setup(b, "Void Co");
    const inv = await invoiceFor(b, s, 500);
    const r = await b.j(`${b.co}/invoice?operation=void`, { json: { Id: inv.Id, SyncToken: inv.SyncToken } });
    expect(r.status).toBe(200);
    expect(r.body.Invoice).toMatchObject({ TotalAmt: 0, Balance: 0, PrivateNote: "Voided", DocNumber: "1001", SyncToken: "1" });
    expect(r.body.Invoice.Line[0].Amount).toBe(0);
    expect((await b.get("customer", s.customer.Id)).Customer.Balance).toBe(0);
    expect(sentences(b)).toContain("Voided invoice #1001 for Void Co (was $500.00)");
    const unknown = await b.j(`${b.co}/invoice?operation=bogus`, { json: { Id: inv.Id, SyncToken: "1" } });
    expect(fault(unknown.body).code).toBe("2010");
  });

  it("will not delete an invoice that has a payment on it", async () => {
    const b = fresh();
    const s = await setup(b);
    const inv = await invoiceFor(b, s, 200);
    await b.post("payment", { CustomerRef: { value: s.customer.Id }, TotalAmt: 50, Line: [{ Amount: 50, LinkedTxn: [{ TxnId: inv.Id, TxnType: "Invoice" }] }] });
    const cur = (await b.get("invoice", inv.Id)).Invoice;
    const r = await b.j(`${b.co}/invoice?operation=delete`, { json: { Id: cur.Id, SyncToken: cur.SyncToken } });
    expect(r.status).toBe(400);
    expect(fault(r.body).code).toBe("6000");
  });

  it("voiding an invoice with payments on it un-applies them: the amount goes back to UnappliedAmt and the links are cleared", async () => {
    const b = fresh();
    const s = await setup(b, "Unapply Co");
    const inv = await invoiceFor(b, s, 200);
    const other = await invoiceFor(b, s, 80);
    // one payment split over both invoices, one on the voided invoice alone
    const split = (await b.post("payment", { CustomerRef: { value: s.customer.Id }, TotalAmt: 90, Line: [{ Amount: 50, LinkedTxn: [{ TxnId: inv.Id, TxnType: "Invoice" }] }, { Amount: 30, LinkedTxn: [{ TxnId: other.Id, TxnType: "Invoice" }] }] })).Payment;
    const whole = (await b.post("payment", { CustomerRef: { value: s.customer.Id }, TotalAmt: 20, Line: [{ Amount: 20, LinkedTxn: [{ TxnId: inv.Id, TxnType: "Invoice" }] }] })).Payment;
    expect(split.UnappliedAmt).toBe(10);
    const cur = (await b.get("invoice", inv.Id)).Invoice;
    expect(cur.Balance).toBe(130);
    expect(cur.LinkedTxn).toEqual([{ TxnId: split.Id, TxnType: "Payment" }, { TxnId: whole.Id, TxnType: "Payment" }]);

    const r = await b.j(`${b.co}/invoice?operation=void`, { json: { Id: cur.Id, SyncToken: cur.SyncToken } });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.Invoice).toMatchObject({ TotalAmt: 0, Balance: 0, PrivateNote: "Voided", LinkedTxn: [] });
    expect(r.body.Invoice.Line.every((l: any) => l.Amount === 0)).toBe(true);

    const split2 = (await b.get("payment", split.Id)).Payment;
    expect(split2).toMatchObject({ TotalAmt: 90, UnappliedAmt: 60, Line: [{ Amount: 30, LinkedTxn: [{ TxnId: other.Id, TxnType: "Invoice" }] }] });
    expect(Number(split2.SyncToken)).toBe(Number(split.SyncToken) + 1);
    const whole2 = (await b.get("payment", whole.Id)).Payment;
    expect(whole2).toMatchObject({ TotalAmt: 20, UnappliedAmt: 20, Line: [] });
    // the other invoice keeps what was applied to it, and the customer owes only that
    expect((await b.get("invoice", other.Id)).Invoice.Balance).toBe(50);
    expect((await b.get("customer", s.customer.Id)).Customer.Balance).toBe(50);
    expect(sentences(b)).toContain("Voided invoice #1001 for Unapply Co (was $200.00); $70.00 of payments on it went back to unapplied");
  });
});

describe("QuickBooks: payments", () => {
  it("a payment with Line.LinkedTxn lowers the invoice's Balance; the invoice moves on and links back to it", async () => {
    const b = fresh();
    const s = await setup(b, "Pays Co");
    const inv = await invoiceFor(b, s, 300);
    const part = (await b.post("payment", { CustomerRef: { value: s.customer.Id }, TotalAmt: 100, TxnDate: "2024-06-02", Line: [{ Amount: 100, LinkedTxn: [{ TxnId: inv.Id, TxnType: "Invoice" }] }] })).Payment;
    expect(part).toMatchObject({ TotalAmt: 100, UnappliedAmt: 0, SyncToken: "0", domain: "QBO", TxnDate: "2024-06-02" });
    expect(part.CustomerRef).toEqual({ value: s.customer.Id, name: "Pays Co" });
    expect(part.Line[0]).toEqual({ Amount: 100, LinkedTxn: [{ TxnId: inv.Id, TxnType: "Invoice" }] });
    const after = (await b.get("invoice", inv.Id)).Invoice;
    expect(after).toMatchObject({ Balance: 200, TotalAmt: 300, SyncToken: "1" });
    expect(after.LinkedTxn).toEqual([{ TxnId: part.Id, TxnType: "Payment" }]);
    expect((await b.get("customer", s.customer.Id)).Customer.Balance).toBe(200);
    await b.post("payment", { CustomerRef: { value: s.customer.Id }, TotalAmt: 200, Line: [{ Amount: 200, LinkedTxn: [{ TxnId: inv.Id, TxnType: "Invoice" }] }] });
    expect((await b.get("invoice", inv.Id)).Invoice.Balance).toBe(0);
    expect((await b.get("customer", s.customer.Id)).Customer.Balance).toBe(0);
    expect(sentences(b)).toContain("Recorded a $100.00 payment from Pays Co on invoice #1001");
    const row = rows(b).find((x) => x.sentence.startsWith("Recorded a $100.00"))!;
    expect(row.title).toBe("Pay invoice #1001");
    expect(row.tag).toBe("payments");
  });

  it("reads a payment, keeps an unapplied amount, and the A/R account follows what is owed", async () => {
    const b = fresh();
    const s = await setup(b);
    await invoiceFor(b, s, 80);
    const loose = (await b.post("payment", { CustomerRef: { value: s.customer.Id }, TotalAmt: 25 })).Payment;
    expect(loose).toMatchObject({ TotalAmt: 25, UnappliedAmt: 25, Line: [] });
    expect((await b.get("payment", loose.Id)).Payment.UnappliedAmt).toBe(25);
    const ar = (await b.query("select * from Account where AccountType = 'Accounts Receivable'")).Account[0];
    expect(ar.CurrentBalance).toBe(80);
  });

  it("refuses to take more than is owed, a payment for someone else's invoice, and a ghost invoice", async () => {
    const b = fresh();
    const s = await setup(b, "Owes Co");
    const other = (await b.post("customer", { DisplayName: "Somebody Else" })).Customer;
    const inv = await invoiceFor(b, s, 100);
    const over = await b.j(`${b.co}/payment`, { json: { CustomerRef: { value: s.customer.Id }, TotalAmt: 150, Line: [{ Amount: 150, LinkedTxn: [{ TxnId: inv.Id, TxnType: "Invoice" }] }] } });
    expect(over.status).toBe(400);
    expect(fault(over.body)).toMatchObject({ Message: "Business Validation Error", code: "6000" });
    expect(rows(b)[0]!.detail.whyFailed!.text).toMatch(/\$100\.00 left to pay/);
    const wrong = await b.j(`${b.co}/payment`, { json: { CustomerRef: { value: other.Id }, TotalAmt: 10, Line: [{ Amount: 10, LinkedTxn: [{ TxnId: inv.Id, TxnType: "Invoice" }] }] } });
    expect(fault(wrong.body).code).toBe("6000");
    const ghost = await b.j(`${b.co}/payment`, { json: { CustomerRef: { value: s.customer.Id }, TotalAmt: 10, Line: [{ Amount: 10, LinkedTxn: [{ TxnId: "70707", TxnType: "Invoice" }] }] } });
    expect(fault(ghost.body).code).toBe("2500");
    const noCustomer = await b.j(`${b.co}/payment`, { json: { TotalAmt: 10 } });
    expect(fault(noCustomer.body).code).toBe("2020");
    expect((await b.get("invoice", inv.Id)).Invoice.Balance).toBe(100);
  });

  it("deleting a payment puts the balance back; voiding one does too", async () => {
    const b = fresh();
    const s = await setup(b, "Undo Co");
    const inv = await invoiceFor(b, s, 120);
    const pay = async (n: number) => (await b.post("payment", { CustomerRef: { value: s.customer.Id }, TotalAmt: n, Line: [{ Amount: n, LinkedTxn: [{ TxnId: inv.Id, TxnType: "Invoice" }] }] })).Payment;
    const p1 = await pay(120);
    expect((await b.get("invoice", inv.Id)).Invoice.Balance).toBe(0);
    const del = await b.j(`${b.co}/payment?operation=delete`, { json: { Id: p1.Id, SyncToken: p1.SyncToken } });
    expect(del.body.Payment).toEqual({ status: "Deleted", domain: "QBO", Id: p1.Id });
    expect((await b.get("invoice", inv.Id)).Invoice.Balance).toBe(120);
    expect(sentences(b)).toContain("Deleted the $120.00 payment from Undo Co");
    const p2 = await pay(70);
    const voided = await b.j(`${b.co}/payment?operation=void`, { json: { Id: p2.Id, SyncToken: p2.SyncToken } });
    expect(voided.body.Payment).toMatchObject({ TotalAmt: 0, PrivateNote: "Voided" });
    expect((await b.get("invoice", inv.Id)).Invoice.Balance).toBe(120);
  });

  it("voids a payment the way Intuit's SDKs do: POST /payment?operation=update&include=void", async () => {
    const b = fresh();
    const s = await setup(b, "Sdk Void Co");
    const inv = await invoiceFor(b, s, 300);
    const pay = async (n: number) => (await b.post("payment", { CustomerRef: { value: s.customer.Id }, TotalAmt: n, Line: [{ Amount: n, LinkedTxn: [{ TxnId: inv.Id, TxnType: "Invoice" }] }] })).Payment;
    const p1 = await pay(70);
    expect((await b.get("invoice", inv.Id)).Invoice.Balance).toBe(230);
    const voided = await b.j(`${b.co}/payment?operation=update&include=void`, { json: { Id: p1.Id, SyncToken: p1.SyncToken, sparse: true } });
    expect(voided.status, JSON.stringify(voided.body)).toBe(200);
    expect(voided.body.Payment).toMatchObject({ Id: p1.Id, TotalAmt: 0, PrivateNote: "Voided", SyncToken: "1" });
    expect((await b.get("invoice", inv.Id)).Invoice.Balance).toBe(300);
    expect(sentences(b)).toContain("Voided the $70.00 payment from Sdk Void Co");
    // include=void alone (what quickbooks-ruby sends) does the same; a stale SyncToken is still refused
    const p2 = await pay(40);
    const stale = await b.j(`${b.co}/payment?include=void`, { json: { Id: p2.Id, SyncToken: "9", sparse: true } });
    expect(fault(stale.body).code).toBe("5010");
    const again = await b.j(`${b.co}/payment?include=void`, { json: { Id: p2.Id, SyncToken: p2.SyncToken, sparse: true } });
    expect(again.body.Payment).toMatchObject({ TotalAmt: 0, PrivateNote: "Voided" });
    // without include=void an update is an update, and include=void means nothing on an invoice
    const p3 = await pay(10);
    const plain = await b.j(`${b.co}/payment?operation=update`, { json: { Id: p3.Id, SyncToken: p3.SyncToken, sparse: true, PaymentRefNum: "77" } });
    expect(plain.body.Payment).toMatchObject({ TotalAmt: 10, PaymentRefNum: "77" });
    const cur = (await b.get("invoice", inv.Id)).Invoice;
    const notVoid = await b.j(`${b.co}/invoice?operation=update&include=void`, { json: { Id: cur.Id, SyncToken: cur.SyncToken, sparse: true, PrivateNote: "still here" } });
    expect(notVoid.body.Invoice).toMatchObject({ TotalAmt: 300, PrivateNote: "still here" });
  });

  it("updates a payment's amount and the invoice follows", async () => {
    const b = fresh();
    const s = await setup(b);
    const inv = await invoiceFor(b, s, 100);
    const p = (await b.post("payment", { CustomerRef: { value: s.customer.Id }, TotalAmt: 40, Line: [{ Amount: 40, LinkedTxn: [{ TxnId: inv.Id, TxnType: "Invoice" }] }] })).Payment;
    await b.post("payment", { Id: p.Id, SyncToken: p.SyncToken, CustomerRef: { value: s.customer.Id }, TotalAmt: 90, Line: [{ Amount: 90, LinkedTxn: [{ TxnId: inv.Id, TxnType: "Invoice" }] }] });
    expect((await b.get("invoice", inv.Id)).Invoice.Balance).toBe(10);
  });
});

describe("QuickBooks: repeated requests", () => {
  it("answers a repeated create with the same requestid with the first answer, not a second record", async () => {
    const b = fresh();
    const first = await b.post("customer", { DisplayName: "Once Only Co" }, "?requestid=req-aaa-1");
    const again = await b.post("customer", { DisplayName: "Once Only Co" }, "?requestid=req-aaa-1");
    expect(again.Customer.Id).toBe(first.Customer.Id);
    expect((await b.query("select count(*) from Customer where DisplayName = 'Once Only Co'")).totalCount).toBe(1);
    const repeat = rows(b).find((x) => x.sentence.startsWith("Answered a repeated request"))!;
    expect(repeat.detail.idempotencyKey).toBe("req-aaa-1");
  });
});

describe("QuickBooks: the query endpoint", () => {
  const q = (sql: string) => seeded.query(sql);

  it("answers GET query?query= in QueryResponse's shape, with startPosition, maxResults and totalCount", async () => {
    const r = await seeded.j(`${seeded.co}/query?query=${encodeURIComponent("select * from Customer where DisplayName = 'Maple Ridge HOA' startposition 1 maxresults 20")}`);
    expect(r.status).toBe(200);
    expect(r.body.QueryResponse).toMatchObject({ startPosition: 1, maxResults: 1, totalCount: 1 });
    expect(r.body.QueryResponse.Customer).toHaveLength(1);
    expect(r.body.QueryResponse.Customer[0]).toMatchObject({ DisplayName: "Maple Ridge HOA", domain: "QBO" });
    expect(r.body.time).toMatch(PT_TIME_MS);
    expect(sentences(seeded)[0]).toBe("Looked up QuickBooks with \u201cselect * from Customer where DisplayName = 'Maple Ridge HOA' startposition 1 maxresults 20\u201d, 1 result");
    expect(rows(seeded)[0]!.tag).toBe("payments");
  });

  it("answers POST query with the text as the body (Content-Type application/text, and text/plain)", async () => {
    const sql = "SELECT * FROM Customer WHERE DisplayName = 'Dana Whitfield'";
    for (const contentType of ["application/text", "text/plain"]) {
      const r = await seeded.j(`${seeded.co}/query`, { text: sql, contentType });
      expect(r.status).toBe(200);
      expect(r.body.QueryResponse.Customer[0].DisplayName).toBe("Dana Whitfield");
    }
  });

  it("counts: select count(*) answers totalCount alone", async () => {
    expect(await q("select count(*) from Customer")).toEqual({ totalCount: 40 });
    expect(await q("select count(*) from Invoice where Balance > '0'")).toEqual({ totalCount: 12 });
  });

  it("pages with startposition and maxresults, in order", async () => {
    const one = await q("select * from Customer orderby DisplayName startposition 1 maxresults 5");
    const two = await q("select * from Customer order by DisplayName asc startposition 6 maxresults 5");
    expect(one).toMatchObject({ startPosition: 1, maxResults: 5, totalCount: 40 });
    expect(two).toMatchObject({ startPosition: 6, maxResults: 5 });
    const names = [...one.Customer, ...two.Customer].map((c: any) => c.DisplayName);
    expect(names).toEqual([...names].sort((a, b) => a.localeCompare(b)));
    expect(new Set(names).size).toBe(10);
    const last = await q("select * from Customer startposition 39 maxresults 10");
    expect(last.Customer).toHaveLength(2);
    expect(last.maxResults).toBe(2);
  });

  it("supports = < > <= >= like in, joined by and", async () => {
    expect((await q("select * from Customer where DisplayName like 'Maple%'")).Customer.map((c: any) => c.DisplayName)).toEqual(["Maple Ridge HOA"]);
    expect((await q("select * from Customer where DisplayName like '%HOA'")).Customer.length).toBeGreaterThanOrEqual(6);
    expect((await q("select * from Customer where DisplayName in ('Dana Whitfield', 'K. Nakamura', 'Nobody')")).Customer).toHaveLength(2);
    expect((await q("select * from Invoice where TotalAmt >= '3000'")).Invoice.map((i: any) => i.CustomerRef.name)).toEqual(["Brightwater Roofing Supply"]);
    expect((await q("select * from Invoice where Balance > 3000")).Invoice).toHaveLength(1);
    expect((await q("select * from Invoice where Balance < '200' and Balance > '0'")).Invoice.map((i: any) => i.CustomerRef.name)).toEqual(["Harbor Street Bakery"]);
    expect((await q("select * from Invoice where TotalAmt <= '180' and Balance > '0'")).Invoice).toHaveLength(1);
    expect((await q("select count(*) from Invoice where TxnDate >= '2000-01-01'")).totalCount).toBe(42);
    expect((await q("select count(*) from Invoice where TxnDate > '2999-01-01'")).totalCount).toBe(0);
    expect((await q("select * from Invoice where CustomerRef = '999999'")).Invoice).toBeUndefined();
  });

  it("orders descending, on several fields, and picks fields", async () => {
    const newest = (await q("select * from Invoice order by DocNumber desc maxresults 2")).Invoice.map((i: any) => i.DocNumber);
    expect(newest).toEqual(["1042", "1041"]);
    const picked = await q("select Id, DisplayName from Customer where DisplayName = 'K. Nakamura'");
    expect(Object.keys(picked.Customer[0]).sort()).toEqual(["DisplayName", "Id"]);
    const byCustomer = (await q("select * from Invoice where Balance > '0' order by CustomerRef, DocNumber desc")).Invoice;
    expect(byCustomer).toHaveLength(12);
  });

  it("reads quoted words: an escaped quote, a doubled quote, and a name with an ampersand", async () => {
    const b = fresh();
    await b.post("customer", { DisplayName: "O'Brien & Sons" });
    expect((await b.query("select * from Customer where DisplayName = 'O\\'Brien & Sons'")).Customer).toHaveLength(1);
    expect((await b.query("select * from Customer where DisplayName = 'O''Brien & Sons'")).Customer).toHaveLength(1);
  });

  it("an empty answer is an empty QueryResponse, and entities this fake keeps nothing of answer empty too", async () => {
    expect(await q("select * from Customer where DisplayName = 'Nobody At All'")).toEqual({});
    expect(await q("select * from Vendor")).toEqual({});
    expect((await q("select * from TaxCode")).TaxCode).toBeUndefined();
    expect((await q("select * from Term")).Term.map((t: any) => t.Name)).toContain("Net 30");
  });

  it("refuses bad query text with a QueryParserError (400, code 4000), and says how a query looks", async () => {
    const r = await seeded.j(`${seeded.co}/query?query=${encodeURIComponent("select from Customer")}`);
    expect(r.status).toBe(400);
    expect(r.body.Fault.type).toBe("ValidationFault");
    // Intuit's error table: the general text in Message, the reason in Detail
    expect(fault(r.body).Message).toBe("The query cannot be parsed, refer to detailed message for reasons");
    expect(fault(r.body).Detail).toMatch(/^QueryParserError: Encountered /);
    expect(fault(r.body).code).toBe("4000");
    const empty = await seeded.j(`${seeded.co}/query`);
    expect(empty.status).toBe(400);
    const row = rows(seeded)[0]!;
    expect(row.sentence).toMatch(/^Couldn't run a query: The query cannot be parsed, refer to detailed message for reasons \u2014 Encountered /);
    expect(row.sentence).not.toContain("\n");
    expect(row.detail.whyFailed!.text).toMatch(/select \* from Customer/);
    expect(row.attention).toBeUndefined();
  });

  it("refuses an entity or a property it does not know (400, QueryValidationError) instead of answering with nothing", async () => {
    const entity = await seeded.j(`${seeded.co}/query?query=${encodeURIComponent("select * from Nonsense")}`);
    expect(entity.status).toBe(400);
    expect(fault(entity.body)).toMatchObject({ Message: "The query is invalid", code: "4001" });
    expect(fault(entity.body).Detail).toMatch(/^QueryValidationError: /);
    const prop = await seeded.j(`${seeded.co}/query?query=${encodeURIComponent("select * from Customer where Name = 'x'")}`);
    expect(prop.status).toBe(400);
    expect(fault(prop.body)).toEqual({ Message: "The query is invalid", Detail: "QueryValidationError: property Name not found for Entity Customer", code: "4001" });
    const order = await seeded.j(`${seeded.co}/query?query=${encodeURIComponent("select * from Invoice order by Whoops")}`);
    expect(order.status).toBe(400);
  });

  it("takes only = and IN on Id, as Intuit says: a range or LIKE on Id is a QueryValidationError", async () => {
    const q = (sql: string) => seeded.j(`${seeded.co}/query?query=${encodeURIComponent(sql)}`);
    const first = (await seeded.query("select * from Customer maxresults 3")).Customer.map((c: any) => c.Id);
    expect((await seeded.query(`select * from Customer where Id = '${first[0]}'`)).Customer.map((c: any) => c.Id)).toEqual([first[0]]);
    expect((await seeded.query(`select * from Customer where id in ('${first[0]}', '${first[2]}')`)).Customer.map((c: any) => c.Id)).toEqual([first[0], first[2]]);
    for (const op of [">", "<", ">=", "<=", "like"]) {
      const r = await q(`select * from Customer where Id ${op} '${first[0]}'`);
      expect(r.status, op).toBe(400);
      expect(fault(r.body), op).toMatchObject({ Message: "The query is invalid", code: "4001" });
      expect(fault(r.body).Detail, op).toMatch(/^QueryValidationError: Operator .* is not supported for property Id/);
    }
    // the same operators are fine on other properties, and a batch item is held to the same rule
    expect((await q("select count(*) from Invoice where Balance > '0'")).status).toBe(200);
    const batch = await seeded.j(`${seeded.co}/batch`, { json: { BatchItemRequest: [{ bId: "1", Query: "select * from Invoice where Id > '5'" }] } });
    expect(batch.body.BatchItemResponse[0].Fault.Error[0].code).toBe("4001");
  });

  it("reads CURRENT_DATE as today in the company's time zone", async () => {
    const b = fresh();
    const s = await setup(b);
    const today = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Los_Angeles" }).format(new Date());
    const past = await invoiceFor(b, s, 10, { TxnDate: "2010-06-01" });
    const now = await invoiceFor(b, s, 10, { TxnDate: today });
    const future = await invoiceFor(b, s, 10, { TxnDate: "2999-01-01" });
    const ids = async (sql: string) => ((await b.query(sql)).Invoice ?? []).map((i: any) => i.Id);
    expect(await ids("SELECT * FROM Invoice WHERE TxnDate > '2011-01-01' AND TxnDate <= CURRENT_DATE")).toEqual([now.Id]);
    expect(await ids("select * from Invoice where TxnDate < current_date")).toEqual([past.Id]);
    expect(await ids("select * from Invoice where TxnDate > CURRENT_DATE")).toEqual([future.Id]);
  });

  it("never echoes a key typed as a search word into Activity sentences", async () => {
    const key = srv.sandbox.secretKey;
    const pub = srv.sandbox.publicKey;
    const r = await main().j(`${main().co}/query?query=${encodeURIComponent(`select * from Customer where DisplayName = '${key}'`)}`);
    expect(r.status).toBe(200);
    const made = await main().post("customer", { DisplayName: pub });
    expect(made.Customer.DisplayName).toBe(pub);
    const text = JSON.stringify(srv.core.activity(main().sb.id, { appId: "quickbooks" }));
    expect(text).not.toContain(key);
    expect(text).not.toContain(pub);
    expect(sentences()).toContain("Added customer \u2022\u2022\u2022\u2022");
  });
});

describe("QuickBooks: batch", () => {
  it("runs creates, a query and a refused item together; each answer carries its bId and a failure is a Fault inside the batch", async () => {
    const b = fresh();
    const s = await setup(b, "Batch Co");
    const inv = await invoiceFor(b, s, 40);
    const r = await b.j(`${b.co}/batch`, {
      json: {
        BatchItemRequest: [
          { bId: "bid1", operation: "create", Customer: { DisplayName: "Batch Made" } },
          { bId: "bid2", Query: "select * from Customer where DisplayName = 'Batch Made'" },
          { bId: "bid3", operation: "update", Invoice: { Id: inv.Id, SyncToken: "9", sparse: true, PrivateNote: "x" } },
          { bId: "bid4", operation: "create", Invoice: { CustomerRef: { value: s.customer.Id }, Line: [lineFor(s.item.Id, 15)] } },
        ],
      },
    });
    expect(r.status).toBe(200);
    const out = r.body.BatchItemResponse;
    expect(out.map((x: any) => x.bId)).toEqual(["bid1", "bid2", "bid3", "bid4"]);
    expect(out[0].Customer.DisplayName).toBe("Batch Made");
    expect(out[1].QueryResponse.Customer).toHaveLength(1);
    expect(out[2].Fault.Error[0]).toMatchObject({ Message: "Stale Object Error", code: "5010" });
    expect(out[2].Fault.type).toBe("ValidationFault");
    expect(out[3].Invoice.DocNumber).toBe("1002");
    expect(r.body.time).toMatch(PT_TIME_MS);
    expect(sentences(b)[0]).toBe("Ran a batch of 4 requests, 1 refused");
    expect(rows(b)[0]!.attention).toBe(true);
  });

  it("needs requests with a bId, takes no more than 30, and an empty batch is refused", async () => {
    const b = fresh();
    const noId = await b.j(`${b.co}/batch`, { json: { BatchItemRequest: [{ operation: "create", Customer: { DisplayName: "No bId" } }] } });
    expect(noId.body.BatchItemResponse[0].Fault.Error[0].code).toBe("2020");
    const many = await b.j(`${b.co}/batch`, { json: { BatchItemRequest: Array.from({ length: 31 }, (_, i) => ({ bId: `b${i}`, Query: "select count(*) from Customer" })) } });
    expect(many.status).toBe(400);
    // Intuit's code for it: 1040, Batch size exceeds allowed limit
    expect(fault(many.body)).toMatchObject({ code: "1040", Message: "Batch size exceeds allowed limit" });
    expect(rows(b)[0]!.detail.whyFailed!.text).toMatch(/at most 30 requests in one batch, the most Intuit recommends/);
    const thirty = await b.j(`${b.co}/batch`, { json: { BatchItemRequest: Array.from({ length: 30 }, (_, i) => ({ bId: `b${i}`, Query: "select count(*) from Customer" })) } });
    expect(thirty.status).toBe(200);
    const none = await b.j(`${b.co}/batch`, { json: { BatchItemRequest: [] } });
    expect(none.status).toBe(400);
  });
});

describe("QuickBooks: Break things", () => {
  const set = (patch: Parameters<typeof srv.core.setBehavior>[2]) => srv.core.setBehavior(srv.sandbox.id, "quickbooks", patch);

  it("Errors 500 answers a SystemFault in QuickBooks' shape and says why", async () => {
    set({ mode: "errors", errorStatus: 500 });
    const r = await main().j(`${main().co}/companyinfo/${main().realm}`);
    expect(r.status).toBe(500);
    expect(r.body.Fault.type).toBe("SystemFault");
    expect(fault(r.body).Message).toMatch(/application error/i);
    const row = rows()[0]!;
    expect(row.attention).toBe(true);
    expect(row.detail.whyFailed!.linkLabel).toBe("Change in Break things");
  });

  it("Errors 401 rejects the token the way an expired one is rejected; 429 is a throttle fault", async () => {
    set({ mode: "errors", errorStatus: 401 });
    const r = await main().j(`${main().co}/companyinfo/${main().realm}`);
    expect(r.status).toBe(401);
    expect(r.body.fault.type).toBe("AUTHENTICATION");
    set({ mode: "errors", errorStatus: 429 });
    const t = await main().j(`${main().co}/customer`, { json: { DisplayName: "Throttled" } });
    expect(t.status).toBe(429);
    expect(fault(t.body).Message).toMatch(/ThrottleExceeded/);
    set({ mode: "normal" });
    expect((await main().query("select * from Customer where DisplayName = 'Throttled'")).Customer).toBeUndefined();
  });

  it("Errors also answers the token endpoint in OAuth's own shape", async () => {
    set({ mode: "errors", errorStatus: 500 });
    const r = await tokenCall(main(), { grant_type: "refresh_token", refresh_token: "AB11whatever" });
    expect(r.status).toBe(500);
    expect(await r.json()).toEqual({ error: "server_error" });
  });

  it("Down drops the connection", async () => {
    set({ mode: "down" });
    await expect(main().call(`${main().co}/companyinfo/${main().realm}`)).rejects.toThrow();
    set({ mode: "normal" });
    expect((await main().j(`${main().co}/companyinfo/${main().realm}`)).status).toBe(200);
  });

  it("Slow waits, and the row shows the time", async () => {
    set({ mode: "slow", delaySec: 0.2 });
    const t = Date.now();
    const r = await main().j(`${main().co}/preferences`);
    expect(Date.now() - t).toBeGreaterThanOrEqual(190);
    expect(r.status).toBe(200);
    expect(rows()[0]!.status.tone).toBe("warn");
  });

  it("an app that is turned off answers a Fault that says so, and Activity offers to turn it on", async () => {
    srv.core.store.setAppEnabled(srv.sandbox.id, "quickbooks", false);
    const r = await main().j(`${main().co}/companyinfo/${main().realm}`);
    expect(r.status).toBe(404);
    expect(fault(r.body).Detail).toMatch(/turned off/);
    const row = rows()[0]!;
    expect(row.action?.kind).toBe("turnOn");
  });
});

/* ------------------------------------------------------------------ */
/* OAuth                                                               */
/* ------------------------------------------------------------------ */

const basic = (b: Box, id = b.sb.publicKey, secret = b.sb.secretKey) => `Basic ${Buffer.from(`${id}:${secret}`).toString("base64")}`;

/** `intuit-oauth`'s token request: Basic clientId:clientSecret, form body, Accept: application/json. */
function tokenCall(b: Box, form: Record<string, string>, o: { auth?: string | null } = {}) {
  const headers: Record<string, string> = { "content-type": "application/x-www-form-urlencoded", accept: "application/json" };
  if (o.auth !== null) headers.authorization = o.auth ?? basic(b);
  return fetch(`${srv.url}/quickbooks/oauth2/v1/tokens/bearer`, { method: "POST", headers, body: new URLSearchParams(form).toString() });
}
const unesc = (s: string) => s.replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
const authorizeUrl = (b: Box, over: Record<string, string> = {}) =>
  `${srv.url}/quickbooks/connect/oauth2?${new URLSearchParams({ client_id: b.sb.publicKey, redirect_uri: "http://localhost:3000/callback", response_type: "code", scope: "com.intuit.quickbooks.accounting", state: "st-123", ...over })}`;

/** Open the sign-in page, press the one button, and read where it sends the browser back to. */
async function signIn(b: Box, over: Record<string, string> = {}) {
  const page = await fetch(authorizeUrl(b, over));
  const html = await page.text();
  const m = /<form method="post" action="([^"]+)">(.*?)<\/form>/s.exec(html);
  expect(m, html).toBeTruthy();
  const fields = new URLSearchParams();
  for (const i of m![2]!.matchAll(/<input type="hidden" name="([^"]*)" value="([^"]*)">/g)) fields.set(unesc(i[1]!), unesc(i[2]!));
  const go = await fetch(unesc(m![1]!), { method: "POST", redirect: "manual", headers: { "content-type": "application/x-www-form-urlencoded" }, body: fields.toString() });
  expect(go.status).toBe(302);
  return new URL(go.headers.get("location")!);
}
async function connect(b: Box) {
  const back = await signIn(b);
  const r = await tokenCall(b, { grant_type: "authorization_code", code: back.searchParams.get("code")!, redirect_uri: "http://localhost:3000/callback" });
  expect(r.status).toBe(200);
  return { back, tokens: (await r.json()) as any };
}

describe("QuickBooks: sign-in (OAuth 2.0)", () => {
  it("serves the OpenID discovery document without a key, pointing at this fake", async () => {
    for (const doc of ["openid-configuration", "openid_configuration", "openid_sandbox_configuration"]) {
      const r = await fetch(`${srv.url}/quickbooks/.well-known/${doc}`);
      expect(r.status).toBe(200);
      const body = (await r.json()) as any;
      expect(body.authorization_endpoint).toBe(`${srv.url}/quickbooks/connect/oauth2`);
      expect(body.token_endpoint).toBe(`${srv.url}/quickbooks/oauth2/v1/tokens/bearer`);
      expect(body.revocation_endpoint).toBe(`${srv.url}/quickbooks/v2/oauth2/tokens/revoke`);
      // the rest is what Intuit's live document says, word for word; userinfo_endpoint and jwks_uri are left out
      // because this fake has no OpenID Connect to serve at them
      expect(body.issuer).toBe("https://oauth.platform.intuit.com/op/v1");
      expect(body.scopes_supported).toEqual(["openid", "email", "profile", "address", "phone"]);
      expect(body.token_endpoint_auth_methods_supported).toEqual(["client_secret_post", "client_secret_basic"]);
      expect(body.claims_supported).toEqual(["aud", "exp", "iat", "iss", "realmid", "sub"]);
      expect(Object.keys(body).sort()).toEqual(["authorization_endpoint", "claims_supported", "id_token_signing_alg_values_supported", "issuer", "response_types_supported", "revocation_endpoint", "scopes_supported", "subject_types_supported", "token_endpoint", "token_endpoint_auth_methods_supported"]);
    }
    expect(sentences().some((s) => s === "Read QuickBooks' sign-in settings")).toBe(true);
  });

  it("shows a plainly labelled fake sign-in page for the sandbox whose public key is the client_id", async () => {
    const html = await (await fetch(authorizeUrl(main()))).text();
    expect(html).toContain("Lookalyke");
    expect(html).toContain("fake QuickBooks sign-in");
    expect(html).toContain("Not the real thing");
    expect(html).toContain("Maple Crew Landscaping");
    expect(html).toContain(`Company ID ${main().realm}`);
    expect(html).toContain("com.intuit.quickbooks.accounting");
    expect(html).toContain("access_denied");
    expect(sentences()).toContain("Showed the fake QuickBooks sign-in page");
    const other = await (await fetch(authorizeUrl(seeded))).text();
    expect(other).toContain(`Company ID ${seeded.realm}`);
    expect(other).not.toContain(main().realm);
  });

  it("refuses an unknown client_id and a redirect_uri that is not an address (a page, no redirect)", async () => {
    const unknown = await fetch(authorizeUrl(main(), { client_id: "ABxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx" }), { redirect: "manual" });
    expect(unknown.status).toBe(401);
    expect(await unknown.text()).toContain("Unknown client");
    const script = await fetch(authorizeUrl(main(), { redirect_uri: "javascript:alert(1)" }), { redirect: "manual" });
    expect(script.status).toBe(400);
    expect(await script.text()).toContain("No place to send you back to");
    const wrongType = await fetch(authorizeUrl(main(), { response_type: "token" }));
    expect(wrongType.status).toBe(400);
  });

  it("a sign-in link with no scope goes back to the app with error=invalid_scope", async () => {
    for (const scope of ["", "   "]) {
      const r = await fetch(authorizeUrl(main(), { scope }), { redirect: "manual" });
      expect(r.status).toBe(302);
      const back = new URL(r.headers.get("location")!);
      expect(back.origin + back.pathname).toBe("http://localhost:3000/callback");
      expect(Object.fromEntries(back.searchParams)).toEqual({ error: "invalid_scope", state: "st-123" });
    }
    const row = rows().find((r) => r.sentence === "QuickBooks sent a sign-in back with invalid_scope: the link had no scope")!;
    expect(row.detail.whyFailed!.text).toMatch(/scope=com\.intuit\.quickbooks\.accounting/);
  });

  it("sends the browser back with code, state and realmId, and the code swaps for tokens in intuit-oauth's shape", async () => {
    const { back, tokens } = await connect(main());
    expect(back.origin + back.pathname).toBe("http://localhost:3000/callback");
    expect(back.searchParams.get("state")).toBe("st-123");
    expect(back.searchParams.get("realmId")).toBe(main().realm);
    expect(back.searchParams.get("code")).toBeTruthy();
    expect(tokens).toMatchObject({ token_type: "bearer", expires_in: 3600, x_refresh_token_expires_in: 8726400 });
    expect(Object.keys(tokens).sort()).toEqual(["access_token", "expires_in", "refresh_token", "token_type", "x_refresh_token_expires_in"]);
    expect(tokens.access_token).toMatch(/^eyJlbmMi/);
    expect(tokens.refresh_token).toMatch(/^AB11/);
    expect(JSON.stringify(tokens)).not.toContain(srv.sandbox.secretKey);
    expect(sentences()).toContain("Signed in to Maple Crew Landscaping on the fake QuickBooks sign-in page");
    expect(sentences()).toContain("Your app swapped a sign-in code for a QuickBooks access token");
  });

  it("the access token works as the Bearer token on the company; a token from another sandbox's flow does not", async () => {
    const { tokens } = await connect(main());
    const ok = await main().j(`${main().co}/companyinfo/${main().realm}`, { token: tokens.access_token });
    expect(ok.status).toBe(200);
    expect(ok.body.CompanyInfo.CompanyName).toBe("Maple Crew Landscaping");
    const theirs = await connect(seeded);
    const read = await seeded.j(`${seeded.co}/customer/1`, { token: theirs.tokens.access_token });
    expect(read.status).toBe(200);
    // seeded's token names seeded's sandbox, so main's company id in the URL is a different company
    const cross = await seeded.j(`${main().co}/companyinfo/${main().realm}`, { token: theirs.tokens.access_token });
    expect(cross.status).toBe(403);
  });

  it("a code works once, and only with the redirect_uri that was used", async () => {
    const back = await signIn(main());
    const code = back.searchParams.get("code")!;
    const wrongUri = await tokenCall(main(), { grant_type: "authorization_code", code, redirect_uri: "http://localhost:9999/other" });
    expect(wrongUri.status).toBe(400);
    expect(await wrongUri.json()).toEqual({ error: "invalid_grant" });
    const first = await tokenCall(main(), { grant_type: "authorization_code", code, redirect_uri: "http://localhost:3000/callback" });
    expect(first.status).toBe(200);
    const again = await tokenCall(main(), { grant_type: "authorization_code", code, redirect_uri: "http://localhost:3000/callback" });
    expect(again.status).toBe(400);
    expect(((await again.json()) as any).error).toBe("invalid_grant");
    const row = rows().find((r) => r.sentence === "QuickBooks turned down a token request: the authorization code was not valid")!;
    expect(row.detail.whyFailed!.text).toMatch(/already used/);
    const ghost = await tokenCall(main(), { grant_type: "authorization_code", code: "AB11nothingatall", redirect_uri: "http://localhost:3000/callback" });
    expect(ghost.status).toBe(400);
  });

  it("the code exchange needs redirect_uri (Intuit lists it as required); leaving it out does not use the code up", async () => {
    const back = await signIn(main());
    const code = back.searchParams.get("code")!;
    const none = await tokenCall(main(), { grant_type: "authorization_code", code });
    expect(none.status).toBe(400);
    expect(await none.json()).toEqual({ error: "invalid_request" });
    expect(sentences()).toContain("QuickBooks turned down a token request: no redirect_uri was sent");
    const ok = await tokenCall(main(), { grant_type: "authorization_code", code, redirect_uri: "http://localhost:3000/callback" });
    expect(ok.status).toBe(200);
  });

  it("says how much of the refresh token's five years is left, only when asked", async () => {
    const hardHeader = { "content-type": "application/x-www-form-urlencoded", accept: "application/json", authorization: basic(main()), "x-include-refresh-token-hard-expires-in": "true" };
    const post = (form: Record<string, string>, headers: Record<string, string> = hardHeader) => fetch(`${srv.url}/quickbooks/oauth2/v1/tokens/bearer`, { method: "POST", headers, body: new URLSearchParams(form).toString() });
    const back = await signIn(main());
    const first = (await (await post({ grant_type: "authorization_code", code: back.searchParams.get("code")!, redirect_uri: "http://localhost:3000/callback" })).json()) as any;
    expect(first).toMatchObject({ token_type: "bearer", expires_in: 3600, x_refresh_token_expires_in: 8726400, x_refresh_token_hard_expires_in: 157680000 });
    // a year on, a refresh gets a fresh 100 days but the five years have kept counting from the sign-in
    const YEAR = 365 * 24 * 3600;
    withLk(main(), (lk) => {
      const rec = lk.state.oauth.refresh[first.refresh_token];
      rec.issuedAt -= YEAR * 1000;
      rec.hardExpiresAt -= YEAR * 1000;
    });
    const second = (await (await post({ grant_type: "refresh_token", refresh_token: first.refresh_token })).json()) as any;
    expect(second.x_refresh_token_expires_in).toBe(8726400);
    expect(second.x_refresh_token_hard_expires_in).toBeGreaterThan(157680000 - YEAR - 60);
    expect(second.x_refresh_token_hard_expires_in).toBeLessThanOrEqual(157680000 - YEAR);
    // the form field Intuit's parameter table names works like the header; without either the field is left out
    const { "x-include-refresh-token-hard-expires-in": _drop, ...plain } = hardHeader;
    const viaForm = (await (await post({ grant_type: "refresh_token", refresh_token: second.refresh_token, x_refresh_token_hard_expires_in: "true" }, plain)).json()) as any;
    expect(viaForm.x_refresh_token_hard_expires_in).toBeGreaterThan(0);
    const without = (await (await post({ grant_type: "refresh_token", refresh_token: viaForm.refresh_token }, plain)).json()) as any;
    expect(Object.keys(without).sort()).toEqual(["access_token", "expires_in", "refresh_token", "token_type", "x_refresh_token_expires_in"]);
  });

  it("a refresh token stops working five years after the sign-in, however often it was refreshed", async () => {
    const { tokens } = await connect(main());
    // with under 100 days of the five years left, the new token lasts only that long
    const DAY = 24 * 3600;
    withLk(main(), (lk) => {
      lk.state.oauth.refresh[tokens.refresh_token].hardExpiresAt = Date.now() + 10 * DAY * 1000;
    });
    const short = (await (await tokenCall(main(), { grant_type: "refresh_token", refresh_token: tokens.refresh_token })).json()) as any;
    expect(short.x_refresh_token_expires_in).toBeGreaterThan(10 * DAY - 60);
    expect(short.x_refresh_token_expires_in).toBeLessThanOrEqual(10 * DAY);
    withLk(main(), (lk) => {
      lk.state.oauth.refresh[short.refresh_token].hardExpiresAt = Date.now() - 1000;
      lk.state.oauth.refresh[short.refresh_token].expiresAt = Date.now() + DAY * 1000;
    });
    const dead = await tokenCall(main(), { grant_type: "refresh_token", refresh_token: short.refresh_token });
    expect(dead.status).toBe(400);
    expect(await dead.json()).toEqual({ error: "invalid_grant" });
    const row = rows().find((r) => r.sentence === "QuickBooks turned down a token request: the refresh token is no longer valid")!;
    expect(row.detail.whyFailed!.text).toMatch(/more than five years old/);
  });

  it("refuses wrong client credentials (invalid_client, 401), a missing header, and a grant it does not know", async () => {
    const wrong = await tokenCall(main(), { grant_type: "refresh_token", refresh_token: "AB11x" }, { auth: basic(main(), main().sb.publicKey, "lk_secret_deadbeefdeadbeef") });
    expect(wrong.status).toBe(401);
    expect(await wrong.json()).toEqual({ error: "invalid_client" });
    const none = await tokenCall(main(), { grant_type: "refresh_token", refresh_token: "AB11x" }, { auth: null });
    expect(none.status).toBe(401);
    // the right secret with another sandbox's client id
    const mixed = await tokenCall(main(), { grant_type: "refresh_token", refresh_token: "AB11x" }, { auth: basic(main(), seeded.sb.publicKey) });
    expect(mixed.status).toBe(401);
    expect(((await mixed.json()) as any).error).toBe("invalid_client");
    const grant = await tokenCall(main(), { grant_type: "password", username: "a", password: "b" });
    expect(grant.status).toBe(400);
    expect(await grant.json()).toEqual({ error: "unsupported_grant_type" });
    expect(rows().find((r) => r.sentence.includes("client ID or secret was wrong"))!.detail.whyFailed!.linkLabel).toBe("See Connect");
  });

  it("accepts the client id and secret in the form body when there is no Basic header", async () => {
    const back = await signIn(main());
    const r = await tokenCall(main(), { grant_type: "authorization_code", code: back.searchParams.get("code")!, redirect_uri: "http://localhost:3000/callback", client_id: main().sb.publicKey, client_secret: main().sb.secretKey }, { auth: null });
    expect(r.status).toBe(200);
    expect(((await r.json()) as any).token_type).toBe("bearer");
  });

  it("refreshes: new access and refresh tokens, the old refresh token still works for a while, and the new access token is good", async () => {
    const { tokens } = await connect(main());
    const r = await tokenCall(main(), { grant_type: "refresh_token", refresh_token: tokens.refresh_token });
    expect(r.status).toBe(200);
    const next = (await r.json()) as any;
    expect(next).toMatchObject({ token_type: "bearer", expires_in: 3600, x_refresh_token_expires_in: 8726400 });
    expect(next.refresh_token).not.toBe(tokens.refresh_token);
    expect(next.access_token).not.toBe(tokens.access_token);
    expect((await main().j(`${main().co}/preferences`, { token: next.access_token })).status).toBe(200);
    const again = await tokenCall(main(), { grant_type: "refresh_token", refresh_token: tokens.refresh_token });
    expect(again.status).toBe(200);
    expect(sentences()).toContain("Your app refreshed its QuickBooks access token");
    const none = await tokenCall(main(), { grant_type: "refresh_token" });
    expect(none.status).toBe(400);
    expect(((await none.json()) as any).error).toBe("invalid_request");
  });

  it("takes a refresh token the app already holds (nothing issued here), but not one that looks like this sandbox's and is not in its records", async () => {
    const r = await tokenCall(main(), { grant_type: "refresh_token", refresh_token: "AB11-from-the-app-settings" });
    expect(r.status).toBe(200);
    const token = ((await r.json()) as any).access_token;
    expect((await main().j(`${main().co}/preferences`, { token })).status).toBe(200);
    const lost = await tokenCall(main(), { grant_type: "refresh_token", refresh_token: "AB11lkt_qb_neverissued00000000000000" });
    expect(lost.status).toBe(400);
    expect(((await lost.json()) as any).error).toBe("invalid_grant");
  });

  it("an access token expires after an hour (Token expired, 401); the secret key does not", async () => {
    const { tokens } = await connect(main());
    const real = srv.core.clock;
    srv.core.clock = () => Date.now() + 2 * 3_600_000;
    try {
      const r = await main().j(`${main().co}/companyinfo/${main().realm}`, { token: tokens.access_token });
      expect(r.status).toBe(401);
      expect(r.body.fault.type).toBe("AUTHENTICATION");
      expect(r.body.fault.error[0].detail).toBe("Token expired: AuthenticationFailed");
      expect(rows()[0]!.detail.whyFailed!.text).toMatch(/expired/);
      expect((await main().j(`${main().co}/companyinfo/${main().realm}`)).status).toBe(200);
      // the refresh token is still good, so a new access token comes back
      const fresh = await tokenCall(main(), { grant_type: "refresh_token", refresh_token: tokens.refresh_token });
      expect(fresh.status).toBe(200);
    } finally {
      srv.core.clock = real;
    }
  });

  it("revoking a refresh token at Intuit's /v2/oauth2/tokens/revoke (a JSON body, as intuit-oauth sends it) ends it and the access tokens it made", async () => {
    const { tokens } = await connect(main());
    const r = await fetch(`${srv.url}/quickbooks/v2/oauth2/tokens/revoke`, { method: "POST", headers: { authorization: basic(main()), "content-type": "application/json", accept: "application/json" }, body: JSON.stringify({ token: tokens.refresh_token }) });
    expect(r.status).toBe(200);
    expect(r.headers.get("intuit_tid")).toBeTruthy();
    const dead = await main().j(`${main().co}/companyinfo/${main().realm}`, { token: tokens.access_token });
    expect(dead.status).toBe(401);
    expect(dead.body.fault.error[0].detail).toBe("Token revoked: AuthenticationFailed");
    const refresh = await tokenCall(main(), { grant_type: "refresh_token", refresh_token: tokens.refresh_token });
    expect(refresh.status).toBe(400);
    expect(((await refresh.json()) as any).error).toBe("invalid_grant");
    expect(sentences()).toContain("Your app disconnected from QuickBooks (revoked a token)");
    const bad = await fetch(`${srv.url}/quickbooks/oauth2/v1/tokens/revoke`, { method: "POST", headers: { authorization: basic(main(), main().sb.publicKey, "lk_secret_deadbeefdeadbeef"), "content-type": "application/json" }, body: JSON.stringify({ token: "x" }) });
    expect(bad.status).toBe(401);
  });

  it("revoking a token this sandbox never issued answers 400, as Intuit's revoke does when it fails", async () => {
    for (const token of ["AB11never-issued-by-anyone", ""]) {
      const r = await fetch(`${srv.url}/quickbooks/v2/oauth2/tokens/revoke`, { method: "POST", headers: { authorization: basic(main()), "content-type": "application/json", accept: "application/json" }, body: JSON.stringify({ token }) });
      expect(r.status).toBe(400);
      expect(await r.json()).toEqual({ error: "invalid_request" });
    }
    expect(sentences()).toContain("QuickBooks turned down a revoke request: it does not know that token");
    expect(sentences()[0]).not.toBe("Your app disconnected from QuickBooks (revoked a token)");
  });
});

/* ------------------------------------------------------------------ */
/* Webhooks                                                            */
/* ------------------------------------------------------------------ */

async function listen(b: Box) {
  const rx = await receiver();
  srv.core.store.setWebhookTarget(b.sb.id, "quickbooks", rx.url);
  return rx;
}
/** What a delivery announced, one entry per record: "qbo.invoice.created.v1#145" (CloudEvents type and the record's id). */
const entitiesOf = (hit: { body: string }) => {
  const body = JSON.parse(hit.body);
  return Array.isArray(body) ? body.map((e: any) => `${e.type}#${e.intuitentityid}`) : [];
};
/** The same for the older format a sandbox with `legacyWebhooks` on gets: "Invoice.Create.145". */
const legacyOf = (hit: { body: string }) => ((JSON.parse(hit.body).eventNotifications?.[0]?.dataChangeEvent.entities ?? []) as any[]).map((e) => `${e.name}.${e.operation}.${e.id}`);
const useLegacy = (b: Box, on: boolean) =>
  withLk(b, (lk) => {
    lk.settings.legacyWebhooks = on;
  });
const hitFor = (rx: Awaited<ReturnType<typeof receiver>>, key: string) => waitFor(() => rx.hits.find((h) => entitiesOf(h).includes(key)));

describe("QuickBooks: webhooks", () => {
  it("sends Intuit's CloudEvents payload, signed in intuit-signature (base64 HMAC-SHA256 of the raw body, keyed with the verifier token)", async () => {
    const b = main();
    const rx = await listen(b);
    const s = await setup(b, "Hooked Co");
    const inv = await invoiceFor(b, s, 64);
    const hit = await hitFor(rx, `qbo.invoice.created.v1#${inv.Id}`);
    expect(hit.headers["content-type"]).toContain("application/json");
    const verifier = hookOf(b).secret;
    expect(hit.headers["intuit-signature"]).toBe(crypto.createHmac("sha256", verifier).update(hit.body).digest("base64"));
    expect(hit.headers["intuit-signature"]).not.toBe(crypto.createHmac("sha256", "someone-elses-token").update(hit.body).digest("base64"));
    const payload = JSON.parse(hit.body);
    // a JSON array, one event per changed record, with the fields of Intuit's Configure webhooks page
    expect(payload).toEqual([
      {
        specversion: "1.0",
        id: expect.stringMatching(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/),
        source: expect.stringMatching(/^intuit\.[A-Za-z0-9+/]{43}=$/),
        type: "qbo.invoice.created.v1",
        datacontenttype: "application/json",
        time: expect.stringMatching(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/),
        intuitentityid: inv.Id,
        intuitaccountid: b.realm,
        data: {},
      },
    ]);
    expect(Math.abs(Date.parse(payload[0].time) - Date.now())).toBeLessThan(60_000);
    expect(hit.body).not.toContain("eventNotifications");
    // a customer and an item were made first, each announced on its own
    expect(rx.hits.some((h) => entitiesOf(h).includes(`qbo.customer.created.v1#${s.customer.Id}`))).toBe(true);
    // Activity shows the webhook against the request that caused it
    const row = rows(b).find((r) => r.sentence.startsWith("Made invoice"))!;
    await waitFor(() => rows(b).find((r) => r.sentence.startsWith("Made invoice"))!.detail.webhooks[0]?.answered === 200);
    expect(row.detail.webhooks[0]!.name).toBe("qbo.invoice.created.v1");
    await rx.close();
  });

  it("every event has its own id, and one sandbox's events share a source", async () => {
    const b = main();
    const rx = await listen(b);
    const r = await b.j(`${b.co}/batch`, { json: { BatchItemRequest: [{ bId: "1", operation: "create", Customer: { DisplayName: "Ce Id A" } }, { bId: "2", operation: "create", Customer: { DisplayName: "Ce Id B" } }] } });
    const hit = await hitFor(rx, `qbo.customer.created.v1#${r.body.BatchItemResponse[0].Customer.Id}`);
    const events = JSON.parse(hit.body) as any[];
    expect(new Set(events.map((e) => e.id)).size).toBe(2);
    expect(new Set(events.map((e) => e.source)).size).toBe(1);
    expect(events.every((e) => e.intuitaccountid === b.realm)).toBe(true);
    await rx.close();
  });

  it("with the legacyWebhooks setting on, sends the older eventNotifications format instead, signed the same way", async () => {
    const b = fresh("qb-legacy");
    expect(withLk(b, (lk) => ({ ...lk.settings }))).toEqual({ legacyWebhooks: false });
    useLegacy(b, true);
    const s = await setup(b, "Legacy Co");
    const inv = await invoiceFor(b, s, 64);
    const rx = await listen(b);
    const pay = (await b.post("payment", { CustomerRef: { value: s.customer.Id }, TotalAmt: 64, Line: [{ Amount: 64, LinkedTxn: [{ TxnId: inv.Id, TxnType: "Invoice" }] }] })).Payment;
    const hit = await waitFor(() => rx.hits.find((h) => legacyOf(h).includes(`Payment.Create.${pay.Id}`)));
    expect(JSON.parse(hit.body)).toEqual({
      eventNotifications: [
        {
          realmId: b.realm,
          dataChangeEvent: {
            entities: [
              { name: "Payment", id: pay.Id, operation: "Create", lastUpdated: expect.stringMatching(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.000Z$/) },
              { name: "Invoice", id: inv.Id, operation: "Update", lastUpdated: expect.stringMatching(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.000Z$/) },
            ],
          },
        },
      ],
    });
    expect(hit.headers["intuit-signature"]).toBe(crypto.createHmac("sha256", hookOf(b).secret).update(hit.body).digest("base64"));
    await waitFor(() => rows(b).find((r) => r.sentence.startsWith("Recorded a $64.00 payment"))!.detail.webhooks[0]?.answered === 200);
    expect(rows(b).find((r) => r.sentence.startsWith("Recorded a $64.00 payment"))!.detail.webhooks[0]!.name).toBe("Payment.Create");
    // and back again
    useLegacy(b, false);
    const c = (await b.post("customer", { DisplayName: "Back To Cloud Co" })).Customer;
    await hitFor(rx, `qbo.customer.created.v1#${c.Id}`);
    await rx.close();
  });

  it("the legacyWebhooks setting is changed through the dashboard API, and takes true or false only", async () => {
    const api = (path: string, init?: RequestInit) => fetch(`${srv.url}/_lookalyke/api${path}`, init);
    const put = (patch: unknown) => api("/apps/quickbooks/settings", { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ patch }) });
    expect(await (await api("/apps/quickbooks/settings")).json()).toEqual({ legacyWebhooks: false });
    const on = await put({ legacyWebhooks: true });
    try {
      expect(on.status).toBe(200);
      expect(await on.json()).toEqual({ legacyWebhooks: true });
      expect(withLk(main(), (lk) => lk.settings.legacyWebhooks)).toBe(true);
      expect((await put({ legacyWebhooks: "yes" })).status).toBe(400);
    } finally {
      useLegacy(main(), false);
    }
  });

  it("voiding an invoice that had a payment tells the app about the payment too", async () => {
    const b = main();
    const s = await setup(b, "Hook Unapply Co");
    const inv = await invoiceFor(b, s, 90);
    const pay = (await b.post("payment", { CustomerRef: { value: s.customer.Id }, TotalAmt: 40, Line: [{ Amount: 40, LinkedTxn: [{ TxnId: inv.Id, TxnType: "Invoice" }] }] })).Payment;
    const cur = (await b.get("invoice", inv.Id)).Invoice;
    const rx = await listen(b);
    await b.j(`${b.co}/invoice?operation=void`, { json: { Id: inv.Id, SyncToken: cur.SyncToken } });
    const hit = await hitFor(rx, `qbo.invoice.void.v1#${inv.Id}`);
    expect(entitiesOf(hit)).toEqual([`qbo.invoice.void.v1#${inv.Id}`, `qbo.payment.updated.v1#${pay.Id}`]);
    await rx.close();
  });

  it("a payment sends Payment Create and Invoice Update together, in one notification", async () => {
    const b = main();
    const s = await setup(b, "Hook Pay Co");
    const inv = await invoiceFor(b, s, 90);
    const rx = await listen(b);
    const pay = (await b.post("payment", { CustomerRef: { value: s.customer.Id }, TotalAmt: 90, Line: [{ Amount: 90, LinkedTxn: [{ TxnId: inv.Id, TxnType: "Invoice" }] }] })).Payment;
    const hit = await hitFor(rx, `qbo.payment.created.v1#${pay.Id}`);
    expect(entitiesOf(hit)).toEqual([`qbo.payment.created.v1#${pay.Id}`, `qbo.invoice.updated.v1#${inv.Id}`]);
    await rx.close();
  });

  it("sends Update, Delete, Void and Emailed for what happens to an invoice", async () => {
    const b = main();
    const s = await setup(b, "Hook Life Co");
    const inv = await invoiceFor(b, s, 20);
    const rx = await listen(b);
    await b.post("invoice", { Id: inv.Id, SyncToken: "0", sparse: true, PrivateNote: "hi" });
    await hitFor(rx, `qbo.invoice.updated.v1#${inv.Id}`);
    await b.j(`${b.co}/invoice/${inv.Id}/send?sendTo=a@b.example`, { method: "POST" });
    await hitFor(rx, `qbo.invoice.emailed.v1#${inv.Id}`);
    const cur = (await b.get("invoice", inv.Id)).Invoice;
    await b.j(`${b.co}/invoice?operation=void`, { json: { Id: inv.Id, SyncToken: cur.SyncToken } });
    await hitFor(rx, `qbo.invoice.void.v1#${inv.Id}`);
    const gone = await invoiceFor(b, s, 5);
    await b.j(`${b.co}/invoice?operation=delete`, { json: { Id: gone.Id, SyncToken: "0" } });
    await hitFor(rx, `qbo.invoice.deleted.v1#${gone.Id}`);
    await rx.close();
  });

  it("a batch sends one notification with every record it changed", async () => {
    const b = main();
    const rx = await listen(b);
    const r = await b.j(`${b.co}/batch`, { json: { BatchItemRequest: [{ bId: "1", operation: "create", Customer: { DisplayName: "Batch Hook A" } }, { bId: "2", operation: "create", Customer: { DisplayName: "Batch Hook B" } }] } });
    const ids = r.body.BatchItemResponse.map((x: any) => `qbo.customer.created.v1#${x.Customer.Id}`);
    const hit = await hitFor(rx, ids[0]);
    expect(entitiesOf(hit)).toEqual(ids);
    await rx.close();
  });

  it("is retried when the app answers with an error, like the real thing", async () => {
    const b = main();
    let n = 0;
    const rx = await receiver(() => (++n === 1 ? 500 : 200));
    srv.core.store.setWebhookTarget(b.sb.id, "quickbooks", rx.url);
    const c = (await b.post("customer", { DisplayName: "Retry Hook Co" })).Customer;
    await waitFor(() => rx.hits.filter((h) => entitiesOf(h).includes(`qbo.customer.created.v1#${c.Id}`)).length >= 2);
    await rx.close();
  });

  it("sends nothing without a webhook address, and nothing for a failed call or a read", async () => {
    const b = fresh();
    const rx = await listen(b);
    srv.core.store.setWebhookTarget(b.sb.id, "quickbooks", null);
    await b.post("customer", { DisplayName: "Quiet Co" });
    srv.core.store.setWebhookTarget(b.sb.id, "quickbooks", rx.url);
    await b.j(`${b.co}/customer`, { json: { DisplayName: "Quiet Co" } });
    await b.query("select * from Customer");
    await new Promise((r) => setTimeout(r, 150));
    expect(rx.hits).toHaveLength(0);
    await rx.close();
  });
});

/* ------------------------------------------------------------------ */
/* Seeds, triggers, saved data                                         */
/* ------------------------------------------------------------------ */

function seededBox(): Box {
  const b = fresh("qb-seed");
  srv.core.loadSeed(b.sb.id, "busy-spring-week");
  return b;
}

describe("QuickBooks: the Busy spring week seed", () => {
  it("has 40 customers, 12 open invoices that add up, 42 numbered 1001 to 1042, and the A/R account agrees", async () => {
    expect((await seeded.query("select count(*) from Customer")).totalCount).toBe(40);
    const open = (await seeded.query("select * from Invoice where Balance > '0' order by TxnDate maxresults 100")).Invoice;
    expect(open).toHaveLength(12);
    const total = open.reduce((s: number, i: any) => s + i.Balance, 0);
    expect(Math.round(total * 100) / 100).toBe(13045);
    const all = (await seeded.query("select * from Invoice maxresults 100")).Invoice;
    expect(all.map((i: any) => i.DocNumber).sort()).toEqual(Array.from({ length: 42 }, (_, i) => String(1001 + i)));
    expect(all.filter((i: any) => i.PrivateNote === "Voided")).toHaveLength(2);
    expect((await seeded.query("select count(*) from Payment")).totalCount).toBe(28);
    const ar = (await seeded.query("select * from Account where AccountType = 'Accounts Receivable'")).Account[0];
    expect(ar.CurrentBalance).toBe(13045);
    expect((await seeded.query("select count(*) from Item")).totalCount).toBe(12);
  });

  it("tells the Stripe seed's story: Maple Ridge HOA's $1,240.00 spring cleanup is the oldest open invoice, Northgate Gutter Co's the newest", async () => {
    const open = (await seeded.query("select * from Invoice where Balance > '0' order by TxnDate")).Invoice;
    expect(open[0]).toMatchObject({ DocNumber: "1019", TotalAmt: 1240, Balance: 1240, CustomerRef: { name: "Maple Ridge HOA" } });
    expect(open[0].Line[0].Description).toBe("Spring cleanup, common areas");
    expect(open.map((i: any) => `${i.CustomerRef.name}:${i.TotalAmt}`)).toEqual([
      "Maple Ridge HOA:1240", "Redwood Plumbing:2050", "Ortega Landscaping:955", "Pine Court Dental:690", "Harbor Street Bakery:180", "Sun Valley Storage:480",
      "K. Nakamura:215", "Dana Whitfield:315", "Cedar Hollow HOA:1860", "Brightwater Roofing Supply:3400", "Lakeview Townhomes HOA:1120", "Northgate Gutter Co:540",
    ]);
    expect(open.map((i: any) => i.DocNumber).slice(0, 3)).toEqual(["1019", "1021", "1023"]);
    expect(open[11].DocNumber).toBe("1042");
    const maple = (await seeded.query("select * from Customer where DisplayName = 'Maple Ridge HOA'")).Customer[0];
    expect(maple).toMatchObject({ Balance: 1240, PrimaryEmailAddr: { Address: "board@mapleridge.example" } });
    const today = new Date().toISOString().slice(0, 10);
    expect((await seeded.query(`select count(*) from Invoice where Balance > '0' and DueDate < '${today}'`)).totalCount).toBeGreaterThanOrEqual(2);
  });

  it("the next invoice is #1043, and making it for Maple Ridge HOA reads like the dashboard's example", async () => {
    const b = seededBox();
    const maple = (await b.query("select * from Customer where DisplayName = 'Maple Ridge HOA'")).Customer[0];
    const item = (await b.query("select * from Item where Name = 'Spring cleanup'")).Item[0];
    const inv = await invoiceFor(b, { customer: maple, item }, 1240);
    expect(inv.DocNumber).toBe("1043");
    expect(sentences(b)[0]).toBe("Made invoice #1043 for Maple Ridge HOA, $1,240.00");
    expect((await b.get("customer", maple.Id)).Customer.Balance).toBe(2480);
  });

  it("loading it again gives the same books, and seeding sends no webhooks and makes no Activity", async () => {
    const b = fresh("qb-seed-hooks");
    const rx = await listen(b);
    expect((await b.query("select count(*) from Customer")).totalCount).toBe(0);
    srv.core.loadSeed(b.sb.id, "busy-spring-week");
    srv.core.loadSeed(b.sb.id, "busy-spring-week");
    expect((await b.query("select count(*) from Customer")).totalCount).toBe(40);
    expect((await b.query("select count(*) from Invoice where Balance > '0'")).totalCount).toBe(12);
    expect(rows(b).filter((r) => r.method !== "GET")).toHaveLength(0);
    await new Promise((r) => setTimeout(r, 150));
    expect(rx.hits).toHaveLength(0);
    await rx.close();
  });

  it("an empty sandbox starts with the chart of accounts only", async () => {
    const b = fresh();
    expect((await b.query("select count(*) from Customer")).totalCount).toBe(0);
    expect((await b.query("select count(*) from Account")).totalCount).toBeGreaterThanOrEqual(10);
  });
});

describe("QuickBooks: the trigger 'A customer pays an invoice'", () => {
  const trig = quickbooksApp.triggers!.find((t) => t.id === "customer-pays-invoice")!;

  it("is offered with a label and a hint that names the oldest open invoice", () => {
    const b = seededBox();
    expect(trig.label).toBe("A customer pays an invoice");
    const hint = withLk(b, (lk) => trig.hint(lk));
    expect(hint).toContain("QuickBooks");
    expect(hint).toContain("invoice #1019, Maple Ridge HOA, $1,240.00");
    expect(withLk(fresh(), (lk) => trig.hint(lk))).toContain("no open invoice yet");
  });

  it("pays the oldest open invoice with a real Payment and sends Payment Create and Invoice Update", async () => {
    const b = seededBox();
    const rx = await listen(b);
    const out = await trigger(b, "customer-pays-invoice");
    expect(out.message).toMatch(/^Maple Ridge HOA paid \$1,240\.00 on invoice #1019, now paid in full \(payment \d+\)\. Sent Payment Create and Invoice Update to 1 address\.$/);
    const open = (await b.query("select * from Invoice where DocNumber = '1019'")).Invoice[0];
    expect(open).toMatchObject({ Balance: 0, TotalAmt: 1240, SyncToken: "1" });
    expect(open.LinkedTxn).toHaveLength(1);
    const payment = (await b.get("payment", open.LinkedTxn[0].TxnId)).Payment;
    expect(payment).toMatchObject({ TotalAmt: 1240, CustomerRef: { name: "Maple Ridge HOA" }, UnappliedAmt: 0 });
    expect((await b.query("select * from Customer where DisplayName = 'Maple Ridge HOA'")).Customer[0].Balance).toBe(0);
    const hit = await hitFor(rx, `qbo.payment.created.v1#${payment.Id}`);
    expect(entitiesOf(hit)).toEqual([`qbo.payment.created.v1#${payment.Id}`, `qbo.invoice.updated.v1#${open.Id}`]);
    expect(hit.headers["intuit-signature"]).toBe(crypto.createHmac("sha256", hookOf(b).secret).update(hit.body).digest("base64"));
    expect(JSON.parse(hit.body).every((e: any) => e.intuitaccountid === b.realm)).toBe(true);
    // next time it is the next oldest
    const next = await trigger(b, "customer-pays-invoice");
    expect(next.message).toContain("Redwood Plumbing paid $2,050.00 on invoice #1021");
    await rx.close();
  });

  it("can be pointed at an invoice and an amount: a part payment leaves the rest owed", async () => {
    const b = seededBox();
    const out = await trigger(b, "customer-pays-invoice", { invoice: "#1023", amount: "100" });
    expect(out.message).toContain("Ortega Landscaping paid $100.00 on invoice #1023, $855.00 still owed");
    expect(out.message).toContain("Nothing was sent: no address is set under Webhooks for QuickBooks.");
    expect((await b.query("select * from Invoice where DocNumber = '1023'")).Invoice[0].Balance).toBe(855);
    const over = await trigger(b, "customer-pays-invoice", { invoice: "1023", amount: "99999" });
    expect(over.message).toContain("paid $855.00");
    expect(over.message).toContain("now paid in full");
  });

  it("explains itself when there is nothing to pay", async () => {
    const b = fresh();
    await expect(trigger(b, "customer-pays-invoice")).rejects.toThrow(/no open invoice to pay/i);
    const s = seededBox();
    await expect(trigger(s, "customer-pays-invoice", { invoice: "5" })).rejects.toThrow(/no open invoice 5/i);
    await expect(trigger(s, "customer-pays-invoice", { amount: "lots" })).rejects.toThrow(/not an amount/);
  });
});

describe("QuickBooks: saved data, app details", () => {
  it("shows customers, invoices, payments and items in the Saved data tab", () => {
    const collections = withLk(seeded, (lk) => quickbooksApp.data!.collections(lk));
    expect(collections.map((c) => c.id)).toEqual(["customers", "invoices", "payments", "items"]);
    const by = Object.fromEntries(collections.map((c) => [c.id, c.records]));
    expect(by.customers).toHaveLength(40);
    expect(by.invoices).toHaveLength(42);
    expect(by.payments).toHaveLength(28);
    expect(by.items).toHaveLength(12);
    const maple = by.invoices!.find((r) => r.primary === "Invoice #1019")!;
    expect(maple.secondary).toBe("Maple Ridge HOA");
    expect(maple.meta).toContain("$1,240.00");
    expect(maple.meta).toContain("Open");
    expect(by.invoices!.filter((r) => r.meta.includes("Voided"))).toHaveLength(2);
    expect(by.invoices!.some((r) => r.meta.includes("Past due") && r.tone === "error")).toBe(true);
    expect(by.customers!.find((r) => r.primary === "Maple Ridge HOA")!.meta).toBe("$1,240.00 owed");
  });

  it("declares its events, notes and seed for the dashboard", () => {
    expect(quickbooksApp.events).toEqual(expect.arrayContaining(["qbo.invoice.created.v1", "qbo.invoice.updated.v1", "qbo.invoice.deleted.v1", "qbo.invoice.void.v1", "qbo.invoice.emailed.v1", "qbo.payment.created.v1", "qbo.payment.void.v1", "qbo.customer.created.v1"]));
    // the names a sandbox with legacyWebhooks on sends are listed too
    expect(quickbooksApp.events).toEqual(expect.arrayContaining(["Invoice.Create", "Invoice.Update", "Invoice.Delete", "Invoice.Void", "Invoice.Emailed", "Payment.Create", "Customer.Create"]));
    expect(new Set(quickbooksApp.events).size).toBe(quickbooksApp.events!.length);
    expect(quickbooksApp.notes!.length).toBeGreaterThanOrEqual(5);
    expect(quickbooksApp.seeds).toHaveProperty("busy-spring-week");
    expect(quickbooksApp).toMatchObject({ id: "quickbooks", path: "/quickbooks", category: "Accounting" });
  });
});

describe("QuickBooks: keys stay out of the logs, the saved records and the answers", () => {
  it("never lets the secret key, the verifier token or the public key reach a logged body, a saved record or an answer", async () => {
    const b = fresh("qb-secrets");
    const rx = await listen(b);
    const verifier = hookOf(b).secret;
    const s = await setup(b, "Secret Check Co");
    const inv = await invoiceFor(b, s, 55);
    await b.query(`select * from Customer where DisplayName = '${b.sb.secretKey}'`);
    // the token endpoints carry the secret in the Basic header, or (leniently) in the form body
    const code = (await signIn(b)).searchParams.get("code")!;
    const answers: string[] = [];
    const exch = await tokenCall(b, { grant_type: "authorization_code", code, redirect_uri: "http://localhost:3000/callback", client_id: b.sb.publicKey, client_secret: b.sb.secretKey });
    answers.push(await exch.text());
    const tokens = JSON.parse(answers[0]!);
    answers.push(await (await tokenCall(b, { grant_type: "refresh_token", refresh_token: tokens.refresh_token })).text());
    await fetch(`${srv.url}/quickbooks/oauth2/v1/tokens/revoke`, { method: "POST", headers: { authorization: basic(b), "content-type": "application/json" }, body: JSON.stringify({ token: tokens.refresh_token, client_secret: b.sb.secretKey }) });
    await hitFor(rx, `qbo.invoice.created.v1#${inv.Id}`);
    answers.push(JSON.stringify(await b.get("invoice", inv.Id)), JSON.stringify(await b.get("companyinfo", b.realm)));
    answers.push(...rx.hits.map((h) => h.body));
    await rx.close();

    for (const a of answers) for (const k of [b.sb.secretKey, verifier]) expect(a).not.toContain(k);
    const logged = JSON.stringify(srv.core.store.listRequests(b.sb.id, { limit: 1000 }));
    const activity = JSON.stringify(srv.core.activity(b.sb.id, { limit: 1000 }));
    for (const k of [b.sb.secretKey, verifier]) {
      expect(logged).not.toContain(k);
      expect(activity).not.toContain(k);
    }
    const saved = JSON.stringify(srv.core.store.loadDoc(b.sb.id, "quickbooks"));
    for (const k of [b.sb.secretKey, b.sb.publicKey, verifier]) expect(saved).not.toContain(k);
    expect(logged).toContain("\u2022\u2022\u2022\u2022");
  });
});
