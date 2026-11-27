import crypto from "node:crypto";
import { SquareClient, SquareError, WebhooksHelper } from "square";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import squareApp from "../../src/apps/square/index.js";
import type { RunningServer } from "../../src/index.js";
import { receiver, startTestServer, waitFor } from "../helpers.js";

let srv: RunningServer;
let client: SquareClient;
let locationId: string;
const base = () => `${srv.url}/square`;
const key = () => srv.sandbox.secretKey;
const sb = () => srv.sandbox.id;
const rows = () => srv.core.activity(sb(), { appId: "square" });
const sentences = () => rows().map((r) => r.sentence);
const num = (v: unknown) => Number(v);
const usd = (cents: number) => ({ amount: BigInt(cents), currency: "USD" as const });
let seq = 0;
const k = (p = "k") => `${p}-${Date.now()}-${++seq}`;
const hook = () => srv.core.store.webhookConfig(sb(), "square");
const wsecret = () => hook().secret;

/** Run something against the app's records the way the dashboard does (triggers, seeds, data). */
const withLk = <T>(fn: (lk: any) => T) => srv.core.withLk(sb(), "square", fn);
const withLkAsync = <T>(fn: (lk: any) => Promise<T>) => srv.core.withLkAsync(sb(), "square", fn);
const trigger = (id: string, params: Record<string, string | undefined> = {}) => withLkAsync(async (lk) => squareApp.triggers!.find((t) => t.id === id)!.run(lk, params));

async function raw(path: string, init: RequestInit & { json?: unknown; token?: string | null } = {}) {
  const headers = new Headers(init.headers);
  if (init.token !== null) headers.set("authorization", `Bearer ${init.token ?? key()}`);
  let body = init.body;
  if (init.json !== undefined) {
    body = JSON.stringify(init.json);
    headers.set("content-type", "application/json");
  }
  return fetch(`${base()}${path}`, { ...init, headers, body });
}

/** What SquareError carries, for asserting on Square's own error body. */
async function failure(p: Promise<unknown>): Promise<SquareError> {
  try {
    await p;
  } catch (e) {
    if (e instanceof SquareError) return e;
    throw e;
  }
  throw new Error("expected Square to refuse the request");
}

beforeAll(async () => {
  srv = await startTestServer({ apps: ["square"] });
  client = new SquareClient({ token: key(), baseUrl: base(), maxRetries: 0 });
  locationId = (await client.locations.list()).locations![0]!.id!;
});
afterEach(async () => {
  srv.core.setBehavior(sb(), "square", { mode: "normal" });
  srv.core.store.setWebhookTarget(sb(), "square", null);
  for (const s of (await client.webhooks.subscriptions.list({ includeDisabled: true })).data) await client.webhooks.subscriptions.delete({ subscriptionId: s.id! });
});
afterAll(async () => {
  await waitFor(() => srv.core.store.listDeliveries(sb(), { limit: 500 }).every((d) => d.state !== "pending"), 3000).catch(() => {});
  await srv.stop();
});

describe("Square: keys and the shape of its errors", () => {
  it("refuses a call with no key in Square's own error format", async () => {
    const r = await raw("/v2/locations", { token: null });
    expect(r.status).toBe(401);
    const body = (await r.json()) as any;
    expect(body.errors[0]).toMatchObject({ category: "AUTHENTICATION_ERROR", code: "UNAUTHORIZED" });
    expect(typeof body.errors[0].detail).toBe("string");
  });

  it("refuses a wrong key: the SDK throws a SquareError carrying the error", async () => {
    const bad = new SquareClient({ token: "lk_secret_deadbeefdeadbeef", baseUrl: base(), maxRetries: 0 });
    const err = await failure(bad.locations.list());
    expect(err.statusCode).toBe(401);
    expect(err.errors[0]).toMatchObject({ category: "AUTHENTICATION_ERROR", code: "UNAUTHORIZED" });
  });

  it("refuses the public key (it cannot do what a secret key does)", async () => {
    const r = await raw("/v2/locations", { token: srv.sandbox.publicKey });
    expect(r.status).toBe(403);
    expect(((await r.json()) as any).errors[0]).toMatchObject({ category: "AUTHENTICATION_ERROR", code: "FORBIDDEN" });
  });

  it("echoes the Square-Version it was sent, and answers with one when none was sent", async () => {
    const r = await raw("/v2/locations", { headers: { "square-version": "2024-01-18" } });
    expect(r.headers.get("square-version")).toBe("2024-01-18");
    const plain = await raw("/v2/locations");
    expect(plain.headers.get("square-version")).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });

  it("answers an unknown route with a Square NOT_FOUND and asks for a look", async () => {
    const r = await raw("/v2/nope");
    expect(r.status).toBe(404);
    expect(((await r.json()) as any).errors[0]).toMatchObject({ category: "INVALID_REQUEST_ERROR", code: "NOT_FOUND" });
    expect(rows()[0]!.attention).toBe(true);
  });

  it("keeps each sandbox's data apart", async () => {
    const other = srv.core.createSandbox({ name: "square-other" });
    srv.core.store.setAppEnabled(other.id, "square", true);
    const theirs = new SquareClient({ token: other.secretKey, baseUrl: base(), maxRetries: 0 });
    expect((await theirs.locations.list()).locations![0]!.id).not.toBe(locationId);
    const c = await client.customers.create({ givenName: "Only", familyName: "Mine", idempotencyKey: k() });
    expect((await failure(theirs.customers.get({ customerId: c.customer!.id! }))).statusCode).toBe(404);
  });
});

describe("Square: locations and the merchant", () => {
  it("lists one location, Maple Crew HQ, with an id like Square's (L plus 12)", async () => {
    const r = await client.locations.list();
    expect(r.locations).toHaveLength(1);
    const loc = r.locations![0]!;
    expect(loc.id).toMatch(/^L[0-9A-Z]{12}$/);
    expect(loc).toMatchObject({ name: "Maple Crew HQ", status: "ACTIVE", currency: "USD", country: "US", timezone: "America/New_York" });
    expect(loc.capabilities).toContain("CREDIT_CARD_PROCESSING");
    expect(loc.merchantId).toMatch(/^ML[0-9A-Z]{11}$/);
  });

  it("gets a location by id (and by 'main'), and says NOT_FOUND for another", async () => {
    expect((await client.locations.get({ locationId })).location!.name).toBe("Maple Crew HQ");
    expect((await client.locations.get({ locationId: "main" })).location!.id).toBe(locationId);
    expect((await failure(client.locations.get({ locationId: "LNOPE" }))).errors[0]).toMatchObject({ category: "INVALID_REQUEST_ERROR", code: "NOT_FOUND" });
  });

  it("answers GET /v2/merchants/me", async () => {
    const me = (await client.merchants.get({ merchantId: "me" })).merchant!;
    expect(me).toMatchObject({ businessName: "Maple Crew", country: "US", currency: "USD", status: "ACTIVE", mainLocationId: locationId });
    expect(((await (await raw("/v2/merchants")).json()) as any).merchant[0].id).toBe(me.id);
  });
});

describe("Square: customers", () => {
  let dana: string;
  it("creates a customer with reference_id, email and an address, in Square's shape", async () => {
    const r = await client.customers.create({ idempotencyKey: k(), givenName: "Dana", familyName: "Whitfield", emailAddress: "dana.w@example.com", referenceId: "app-user-77", phoneNumber: "+1 555-010-4471", address: { addressLine1: "12 Elm Court", locality: "Maple Ridge", administrativeDistrictLevel1: "OH", postalCode: "44021", country: "US" } });
    const c = r.customer!;
    dana = c.id!;
    expect(c.id).toMatch(/^[0-9A-Z]{26}$/);
    expect(c).toMatchObject({ givenName: "Dana", familyName: "Whitfield", emailAddress: "dana.w@example.com", referenceId: "app-user-77", creationSource: "THIRD_PARTY" });
    expect(c.address).toMatchObject({ addressLine1: "12 Elm Court", postalCode: "44021" });
    expect(num(c.version)).toBe(0);
    expect(c.preferences).toEqual({ emailUnsubscribed: false });
    expect(new Date(c.createdAt!).toISOString()).toBe(c.createdAt);
    expect(sentences()).toContain("Added Dana Whitfield as a Square customer");
  });

  it("the same idempotency key gives back the same customer", async () => {
    const key1 = k("cust");
    const a = await client.customers.create({ idempotencyKey: key1, givenName: "Idem", familyName: "Potent" });
    const b = await client.customers.create({ idempotencyKey: key1, givenName: "Idem", familyName: "Potent" });
    expect(b.customer!.id).toBe(a.customer!.id);
    expect((await failure(client.customers.create({ idempotencyKey: key1, givenName: "Different" }))).errors[0]).toMatchObject({ code: "IDEMPOTENCY_KEY_REUSED" });
  });

  it("reads one, and updates it (the version goes up, a stale version is refused)", async () => {
    expect((await client.customers.get({ customerId: dana })).customer!.referenceId).toBe("app-user-77");
    const u = await client.customers.update({ customerId: dana, nickname: "D", note: "Gate code 4471" });
    expect(u.customer).toMatchObject({ nickname: "D", note: "Gate code 4471", givenName: "Dana" });
    expect(num(u.customer!.version)).toBe(1);
    const stale = await failure(client.customers.update({ customerId: dana, note: "x", version: 0n }));
    expect(stale.statusCode).toBe(409);
    expect(stale.errors[0]!.code).toBe("CONFLICT");
    expect(sentences()).toContain("Updated Dana Whitfield in Square");
  });

  it("finds customers by reference id (exact), by email (fuzzy) and by phone", async () => {
    const byRef = await client.customers.search({ query: { filter: { referenceId: { exact: "APP-USER-77" } } } });
    expect(byRef.customers!.map((c) => c.id)).toEqual([dana]);
    const byEmail = await client.customers.search({ query: { filter: { emailAddress: { fuzzy: "dana.w@" } } } });
    expect(byEmail.customers!.map((c) => c.id)).toEqual([dana]);
    const byPhone = await client.customers.search({ query: { filter: { phoneNumber: { fuzzy: "5550104471" } } } });
    expect(byPhone.customers!.map((c) => c.id)).toContain(dana);
    const none = await client.customers.search({ query: { filter: { referenceId: { exact: "nobody" } } } });
    expect(none.customers ?? []).toHaveLength(0);
  });

  it("pages through a list with a cursor, and the SDK follows it", async () => {
    for (let i = 0; i < 4; i++) await client.customers.create({ idempotencyKey: k(), givenName: `Page${i}`, familyName: "Test" });
    const raw1 = (await (await raw("/v2/customers?limit=2")).json()) as any;
    expect(raw1.customers).toHaveLength(2);
    expect(typeof raw1.cursor).toBe("string");
    const raw2 = (await (await raw(`/v2/customers?limit=2&cursor=${encodeURIComponent(raw1.cursor)}`)).json()) as any;
    expect(raw2.customers[0].id).not.toBe(raw1.customers[0].id);
    const bad = await raw("/v2/customers?cursor=garbage");
    expect(bad.status).toBe(400);
    expect(((await bad.json()) as any).errors[0].code).toBe("INVALID_CURSOR");
    const all: string[] = [];
    for await (const c of await client.customers.list({ limit: 2 })) all.push(c.id!);
    expect(all.length).toBeGreaterThanOrEqual(6);
    expect(new Set(all).size).toBe(all.length);
  });

  it("deletes a customer; it is NOT_FOUND afterwards", async () => {
    const c = (await client.customers.create({ idempotencyKey: k(), givenName: "Temp", familyName: "Person" })).customer!;
    await client.customers.delete({ customerId: c.id! });
    const err = await failure(client.customers.get({ customerId: c.id! }));
    expect(err.statusCode).toBe(404);
    expect(err.errors[0]).toMatchObject({ category: "INVALID_REQUEST_ERROR", code: "NOT_FOUND" });
    expect(sentences()).toContain("Deleted Temp Person from Square");
  });

  it("refuses a customer with nothing to name them, and a bad email", async () => {
    const empty = await failure(client.customers.create({ idempotencyKey: k() }));
    expect(empty.statusCode).toBe(400);
    expect(empty.errors[0]!.category).toBe("INVALID_REQUEST_ERROR");
    const email = await failure(client.customers.create({ idempotencyKey: k(), givenName: "X", emailAddress: "not-an-email" }));
    expect(email.errors[0]).toMatchObject({ category: "INVALID_REQUEST_ERROR", code: "INVALID_EMAIL_ADDRESS", field: "email_address" });
  });
});

describe("Square: the catalog", () => {
  let itemId: string;
  let variationId: string;
  it("upserts an item with a #temporary id, gives real ids back as id_mappings, with prices in cents", async () => {
    const r = await client.catalog.object.upsert({
      idempotencyKey: k(),
      object: { type: "ITEM", id: "#cleanup", itemData: { name: "Gutter flush", description: "Both sides", variations: [{ type: "ITEM_VARIATION", id: "#cleanup-small", itemVariationData: { itemId: "#cleanup", name: "Single story", pricingType: "FIXED_PRICING", priceMoney: usd(18000) } }] } },
    });
    const o = r.catalogObject!;
    itemId = o.id!;
    expect(o.id).toMatch(/^[0-9A-Z]{24}$/);
    expect(o.type).toBe("ITEM");
    expect(r.idMappings!.map((m) => m.clientObjectId).sort()).toEqual(["#cleanup", "#cleanup-small"]);
    expect(r.idMappings!.find((m) => m.clientObjectId === "#cleanup")!.objectId).toBe(itemId);
    const v = (o as any).itemData.variations[0];
    variationId = v.id;
    expect(v.itemVariationData.itemId).toBe(itemId);
    expect(num(v.itemVariationData.priceMoney.amount)).toBe(18000);
    expect(v.itemVariationData.priceMoney.currency).toBe("USD");
    expect(num(o.version)).toBeGreaterThan(1_600_000_000_000);
    expect(o.isDeleted).toBe(false);
    expect(sentences()).toContain("Saved item \u201cGutter flush\u201d ($180.00) to the Square catalog");
  });

  it("an upsert with the same idempotency key answers the same objects without making new ones", async () => {
    const body = { idempotencyKey: k("cat"), object: { type: "CATEGORY" as const, id: "#c1", categoryData: { name: "Seasonal work" } } };
    const a = await client.catalog.object.upsert(body);
    const b = await client.catalog.object.upsert(body);
    expect(b.catalogObject!.id).toBe(a.catalogObject!.id);
    const cats = await client.catalog.search({ objectTypes: ["CATEGORY"], query: { exactQuery: { attributeName: "name", attributeValue: "Seasonal work" } } });
    expect(cats.objects).toHaveLength(1);
  });

  it("reads an object (and a variation), lists by type, and searches by text and prefix", async () => {
    const got = await client.catalog.object.get({ objectId: itemId });
    expect((got.object as any).itemData.name).toBe("Gutter flush");
    expect((await client.catalog.object.get({ objectId: variationId })).object!.type).toBe("ITEM_VARIATION");
    const items = (await (await raw("/v2/catalog/list?types=ITEM")).json()) as any;
    expect(items.objects.every((o: any) => o.type === "ITEM")).toBe(true);
    const text = await client.catalog.search({ query: { textQuery: { keywords: ["gutter"] } }, objectTypes: ["ITEM"] });
    expect(text.objects!.map((o) => o.id)).toContain(itemId);
    const prefix = await client.catalog.search({ query: { prefixQuery: { attributeName: "name", attributePrefix: "gutt" } } });
    expect(prefix.objects!.map((o) => o.id)).toContain(itemId);
    const items2 = (await client.catalog.searchItems({ textFilter: "flush" })).items;
    expect(items2!.map((o) => o.id)).toContain(itemId);
  });

  it("changes an item with its current version, and refuses a stale one", async () => {
    const cur = (await client.catalog.object.get({ objectId: itemId })).object as any;
    const next = await client.catalog.object.upsert({ idempotencyKey: k(), object: { ...cur, type: "ITEM", itemData: { ...cur.itemData, name: "Gutter flush (both sides)" } } });
    expect((next.catalogObject as any).itemData.name).toBe("Gutter flush (both sides)");
    expect(num(next.catalogObject!.version)).toBeGreaterThan(num(cur.version));
    const stale = await failure(client.catalog.object.upsert({ idempotencyKey: k(), object: { ...cur, type: "ITEM", itemData: cur.itemData } }));
    expect(stale.errors[0]).toMatchObject({ code: "VERSION_MISMATCH", detail: "Object version does not match latest database version." });
    // an update has to say which version it changes ("you must specify the object ID, version number, and type")
    const { version: _v, ...noVersion } = (await client.catalog.object.get({ objectId: itemId })).object as any;
    expect((await failure(client.catalog.object.upsert({ idempotencyKey: k(), object: { ...noVersion, type: "ITEM" } }))).errors[0]!.code).toBe("VERSION_MISMATCH");
    // and a new object needs a temporary id that starts with #
    const notTemp = await failure(client.catalog.object.upsert({ idempotencyKey: k(), object: { type: "CATEGORY", id: "MADEUPID", categoryData: { name: "No such object" } } }));
    expect(notTemp.statusCode).toBe(404);
    expect(((await (await raw("/v2/catalog/list?types=CATEGORY")).json()) as any).objects.some((o: any) => o.id === "MADEUPID")).toBe(false);
  });

  it("lists and searches top-level objects unless a nested type is asked for", async () => {
    const all = ((await (await raw("/v2/catalog/list")).json()) as any).objects as any[];
    expect(all.some((o) => o.type === "ITEM")).toBe(true);
    expect(all.some((o) => o.type === "ITEM_VARIATION")).toBe(false);
    const vars = ((await (await raw("/v2/catalog/list?types=ITEM_VARIATION")).json()) as any).objects as any[];
    expect(vars.map((o) => o.id)).toContain(variationId);
    expect(((await client.catalog.search({})).objects ?? []).some((o) => o.type === "ITEM_VARIATION")).toBe(false);
    expect((await client.catalog.search({ objectTypes: ["ITEM_VARIATION"] })).objects!.map((o) => o.id)).toContain(variationId);
  });

  it("batch-upserts several objects at once, and deletes an item with its variations", async () => {
    const r = await client.catalog.batchUpsert({
      idempotencyKey: k(),
      batches: [{ objects: [{ type: "ITEM", id: "#a", itemData: { name: "Edging", variations: [{ type: "ITEM_VARIATION", id: "#a1", itemVariationData: { itemId: "#a", name: "Per foot", priceMoney: usd(300) } }] } }, { type: "TAX", id: "#t", taxData: { name: "Local tax", percentage: "6.5" } }] }],
    });
    expect(r.objects).toHaveLength(2);
    expect(r.idMappings).toHaveLength(3);
    const edging = r.objects!.find((o) => o.type === "ITEM")!;
    const del = await client.catalog.object.delete({ objectId: edging.id! });
    expect(del.deletedObjectIds).toHaveLength(2);
    expect((await failure(client.catalog.object.get({ objectId: edging.id! }))).statusCode).toBe(404);
  });

  it("refuses an item with no name or no variation, naming the field", async () => {
    const noName = await failure(client.catalog.object.upsert({ idempotencyKey: k(), object: { type: "ITEM", id: "#x", itemData: { variations: [] } } }));
    expect(noName.errors[0]).toMatchObject({ code: "MISSING_REQUIRED_PARAMETER", field: "object.item_data.name" });
    const noVar = await failure(client.catalog.object.upsert({ idempotencyKey: k(), object: { type: "ITEM", id: "#x", itemData: { name: "Nothing" } } }));
    expect(noVar.statusCode).toBe(400);
  });
});

describe("Square: payments", () => {
  it("takes a card payment and answers a Payment as Square does", async () => {
    const dana = (await client.customers.create({ idempotencyKey: k(), givenName: "Pay", familyName: "Tester", referenceId: "pt-1" })).customer!;
    const r = await client.payments.create({ sourceId: "cnon:card-nonce-ok", idempotencyKey: k("pay"), amountMoney: usd(35000), customerId: dana.id!, referenceId: "inv-1043", note: "Spring cleanup", locationId });
    const p = r.payment!;
    expect(p.id).toMatch(/^[0-9A-Za-z]{27,30}$/);
    expect(p).toMatchObject({ status: "COMPLETED", sourceType: "CARD", locationId, customerId: dana.id, referenceId: "inv-1043", note: "Spring cleanup" });
    expect(num(p.amountMoney!.amount)).toBe(35000);
    expect(p.amountMoney!.currency).toBe("USD");
    expect(num(p.totalMoney!.amount)).toBe(35000);
    expect(p.cardDetails).toMatchObject({ status: "CAPTURED", entryMethod: "KEYED", cvvStatus: "CVV_ACCEPTED", avsStatus: "AVS_ACCEPTED" });
    expect(p.cardDetails!.card).toMatchObject({ cardBrand: "VISA", last4: "1111", cardType: "CREDIT" });
    expect(p.cardDetails!.card!.expYear).toBeGreaterThan(new Date().getUTCFullYear());
    expect(p.receiptNumber).toBe(p.id!.slice(0, 4));
    expect(p.receiptUrl).toBe(`https://squareup.com/receipt/preview/${p.id}`);
    expect(p.orderId).toMatch(/^[0-9A-Za-z]{20,}$/);
    expect(p.riskEvaluation!.riskLevel).toBe("NORMAL");
    expect(p.applicationDetails!.squareProduct).toBe("ECOMMERCE_API");
    // the raw JSON uses Square's snake_case names and whole-cent numbers
    const rawBody = (await (await raw(`/v2/payments/${p.id}`)).json()) as any;
    expect(rawBody.payment.amount_money).toEqual({ amount: 35000, currency: "USD" });
    expect(rawBody.payment.card_details.card.last_4).toBe("1111");
    // and says so in plain words
    const row = rows().find((x) => x.method === "POST" && x.path === "/v2/payments")!;
    expect(row.sentence).toBe("Took a $350.00 card payment from Pay Tester");
    expect(row.title).toBe("Charge Pay Tester");
    expect(row.tag).toBe("payments");
    expect(row.detail.idempotencyKey).toBeTruthy();
  });

  it("the same idempotency key replays the same payment; a different request with it is refused", async () => {
    const body = { sourceId: "cnon:card-nonce-ok", idempotencyKey: k("replay"), amountMoney: usd(1234) };
    const a = await client.payments.create(body);
    const b = await client.payments.create(body);
    expect(b.payment!.id).toBe(a.payment!.id);
    const list = await client.payments.list({ total: 1234n });
    const mine: string[] = [];
    for await (const p of list) if (p.id === a.payment!.id) mine.push(p.id!);
    expect(mine).toHaveLength(1);
    const other = await failure(client.payments.create({ ...body, amountMoney: usd(9999) }));
    expect(other.statusCode).toBe(400);
    expect(other.errors[0]).toMatchObject({ category: "INVALID_REQUEST_ERROR", code: "IDEMPOTENCY_KEY_REUSED" });
    expect(sentences()).toContain("Square returned the $12.34 payment it already took for this idempotency key");
  });

  it("demands an idempotency key and a source, naming the field", async () => {
    // (the SDK checks these itself, so this goes straight to the address)
    const noKey = await raw("/v2/payments", { method: "POST", json: { source_id: "cnon:card-nonce-ok", amount_money: { amount: 100, currency: "USD" } } });
    expect(noKey.status).toBe(400);
    expect(((await noKey.json()) as any).errors[0]).toEqual({ category: "INVALID_REQUEST_ERROR", code: "MISSING_REQUIRED_PARAMETER", detail: "Field must be set", field: "idempotency_key" });
    const noSource = await raw("/v2/payments", { method: "POST", json: { idempotency_key: k(), amount_money: { amount: 100, currency: "USD" } } });
    expect(((await noSource.json()) as any).errors[0]).toMatchObject({ code: "MISSING_REQUIRED_PARAMETER", field: "source_id" });
    const noAmount = await raw("/v2/payments", { method: "POST", json: { idempotency_key: k(), source_id: "cnon:card-nonce-ok" } });
    expect(((await noAmount.json()) as any).errors[0]).toMatchObject({ code: "MISSING_REQUIRED_PARAMETER", field: "amount_money" });
    const cur = await failure(client.payments.create({ sourceId: "cnon:card-nonce-ok", idempotencyKey: k(), amountMoney: { amount: 100n, currency: "CAD" } }));
    expect(cur.errors[0]).toMatchObject({ code: "CURRENCY_MISMATCH", field: "amount_money.currency" });
    const unknown = await failure(client.payments.create({ sourceId: "cnon:made-up", idempotencyKey: k(), amountMoney: usd(100) }));
    expect(unknown.errors[0]!.field).toBe("source_id");
  });

  it.each([
    ["cnon:card-nonce-declined", 402, "CARD_DECLINED", "was declined"],
    // Square's CreatePayment reference lists these three under "400 Bad request"
    ["cnon:card-nonce-rejected-cvv", 400, "CVV_FAILURE", "failed the security-code check"],
    ["cnon:card-nonce-rejected-postalcode", 400, "ADDRESS_VERIFICATION_FAILURE", "failed the postal-code check"],
    ["cnon:card-nonce-rejected-expiration", 400, "INVALID_EXPIRATION", "has an invalid expiration date"],
  ])("%s ends as Square's %s, in plain words with the reason and a link", async (sourceId, status, code, words) => {
    const key = k("bad");
    const err = await failure(client.payments.create({ sourceId, idempotencyKey: key, amountMoney: usd(124000), referenceId: key.slice(0, 40) }));
    expect(err.statusCode).toBe(status);
    expect(err.errors[0]).toMatchObject({ category: "PAYMENT_METHOD_ERROR", code });
    // "If the issuing bank rejects the request, the status is FAILED": the payment is kept, and says why
    const kept: any[] = [];
    for await (const p of await client.payments.list({})) if (p.referenceId === key.slice(0, 40)) kept.push(p);
    expect(kept).toHaveLength(1);
    expect(kept[0]).toMatchObject({ status: "FAILED", cardDetails: { status: "FAILED", errors: [{ category: "PAYMENT_METHOD_ERROR", code }] } });
    expect(num(kept[0].amountMoney.amount)).toBe(124000);
    const row = rows().find((r) => r.method === "POST" && r.path === "/v2/payments" && r.httpStatus === status && r.sentence.includes(words))!;
    expect(row.sentence).toBe(`Card payment of $1,240.00 ${words}`);
    expect(row.attention).toBe(true);
    expect(row.status.text).toMatch(new RegExp(`^${status}`));
    void code;
    expect(row.detail.whyFailed).toMatchObject({ linkLabel: "See Square's test tokens", to: "/services/square" });
    expect(row.detail.whyFailed!.text).toContain(sourceId);
  });

  it("the next-card setting decides how the NEXT card ends, then goes back to ok", async () => {
    srv.core.withLk(sb(), "square", (lk) => void (lk.settings.nextCard = "declined"));
    const first = await failure(client.payments.create({ sourceId: "cnon:card-nonce-ok", idempotencyKey: k(), amountMoney: usd(500) }));
    expect(first.errors[0]!.code).toBe("CARD_DECLINED");
    const row = rows().find((r) => r.httpStatus === 402)!;
    expect(row.detail.whyFailed).toMatchObject({ linkLabel: "Change in Square settings" });
    const second = await client.payments.create({ sourceId: "cnon:card-nonce-ok", idempotencyKey: k(), amountMoney: usd(500) });
    expect(second.payment!.status).toBe("COMPLETED");
    expect(withLk((lk) => lk.settings.nextCard)).toBe("ok");
  });

  it("holds a payment when autocomplete is false, then completes it (or cancels another)", async () => {
    const held = (await client.payments.create({ sourceId: "cnon:card-nonce-ok", idempotencyKey: k(), amountMoney: usd(205000), autocomplete: false })).payment!;
    expect(held.status).toBe("APPROVED");
    expect(held.cardDetails!.status).toBe("AUTHORIZED");
    expect(held.delayAction).toBe("CANCEL");
    expect(held.delayDuration).toBe("PT168H");
    const done = (await client.payments.complete({ paymentId: held.id! })).payment!;
    expect(done.status).toBe("COMPLETED");
    expect(done.cardDetails!.status).toBe("CAPTURED");
    const again = await failure(client.payments.complete({ paymentId: held.id! }));
    expect(again.statusCode).toBe(400);
    expect(again.errors[0]!.code).toBe("DELAYED_TRANSACTION_CAPTURED");
    const other = (await client.payments.create({ sourceId: "cnon:card-nonce-ok", idempotencyKey: k(), amountMoney: usd(700), autocomplete: false })).payment!;
    const canceled = (await client.payments.cancel({ paymentId: other.id! })).payment!;
    expect(canceled.status).toBe("CANCELED");
    expect(canceled.cardDetails!.status).toBe("VOIDED");
    expect((await failure(client.payments.cancel({ paymentId: other.id! }))).errors[0]!.code).toBe("DELAYED_TRANSACTION_CANCELED");
    expect((await failure(client.payments.complete({ paymentId: other.id! }))).errors[0]!.code).toBe("DELAYED_TRANSACTION_CANCELED");
    expect(sentences()).toContain("Captured the $2,050.00 payment");
  });

  it("reads a payment and lists them newest first, filtered by card brand", async () => {
    const made = (await client.payments.create({ sourceId: "ccof:customer-card-id-mastercard-ok", idempotencyKey: k(), amountMoney: usd(4321) })).payment!;
    expect(made.cardDetails!.card!.cardBrand).toBe("MASTERCARD");
    expect(made.cardDetails!.entryMethod).toBe("ON_FILE");
    expect((await client.payments.get({ paymentId: made.id! })).payment!.id).toBe(made.id);
    const ids: string[] = [];
    for await (const p of await client.payments.list({ cardBrand: "MASTERCARD" })) ids.push(p.id!);
    expect(ids[0]).toBe(made.id);
    expect((await failure(client.payments.get({ paymentId: "nope" }))).statusCode).toBe(404);
    const t = await (await raw(`/v2/payments?begin_time=${encodeURIComponent(new Date(Date.now() + 86_400_000).toISOString())}`)).json();
    expect(t).toEqual({});
  });

  it("the less common calls work too: update a held payment, cancel by idempotency key, batch get and delete", async () => {
    const holdKey = k("hold");
    const held = (await client.payments.create({ sourceId: "cnon:card-nonce-ok", idempotencyKey: holdKey, amountMoney: usd(1000), autocomplete: false })).payment!;
    const changed = (await client.payments.update({ paymentId: held.id!, idempotencyKey: k(), payment: { amountMoney: usd(900), note: "Lawn aeration" } })).payment!;
    expect(num(changed.amountMoney!.amount)).toBe(900);
    expect(num(changed.totalMoney!.amount)).toBe(900);
    expect(changed.note).toBe("Lawn aeration");
    await client.payments.cancelByIdempotencyKey({ idempotencyKey: holdKey });
    expect((await client.payments.get({ paymentId: held.id! })).payment).toMatchObject({ id: held.id, status: "CANCELED" });
    // "if no payment with the specified idempotency key is found, no action is taken and the endpoint returns successfully"
    const none = await raw("/v2/payments/cancel", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ idempotency_key: "never-used" }) });
    expect(none.status).toBe(200);
    expect(await none.json()).toEqual({});
    const a = (await client.orders.create({ idempotencyKey: k(), order: { locationId, lineItems: [{ name: "A", quantity: "1", basePriceMoney: usd(100) }] } })).order!;
    const b = (await client.orders.create({ idempotencyKey: k(), order: { locationId, lineItems: [{ name: "B", quantity: "1", basePriceMoney: usd(200) }] } })).order!;
    const got = await client.orders.batchGet({ locationId, orderIds: [a.id!, b.id!, "missing"] });
    expect(got.orders!.map((o) => o.id)).toEqual([a.id, b.id]);
    const cat = await client.catalog.batchUpsert({ idempotencyKey: k(), batches: [{ objects: [{ type: "CATEGORY", id: "#x", categoryData: { name: "Batch X" } }, { type: "CATEGORY", id: "#y", categoryData: { name: "Batch Y" } }] }] });
    const catIds = cat.objects!.map((o) => o.id!);
    expect((await client.catalog.batchGet({ objectIds: catIds })).objects).toHaveLength(2);
    expect((await client.catalog.batchDelete({ objectIds: catIds })).deletedObjectIds!.sort()).toEqual([...catIds].sort());
    expect((await client.catalog.batchGet({ objectIds: catIds })).objects ?? []).toHaveLength(0);
    expect((await client.webhooks.eventTypes.list()).eventTypes).toEqual(expect.arrayContaining(["payment.created", "refund.updated"]));
  });

  it("gives amounts 2222 and 3333 the risk levels Square's sandbox gives them", async () => {
    expect((await client.payments.create({ sourceId: "cnon:card-nonce-ok", idempotencyKey: k(), amountMoney: usd(2222) })).payment!.riskEvaluation!.riskLevel).toBe("MODERATE");
    expect((await client.payments.create({ sourceId: "cnon:card-nonce-ok", idempotencyKey: k(), amountMoney: usd(3333) })).payment!.riskEvaluation!.riskLevel).toBe("HIGH");
  });
});

describe("Square: refunds", () => {
  it("refunds part of a payment, then the rest, and refuses more than is left", async () => {
    const pay = (await client.payments.create({ sourceId: "cnon:card-nonce-ok", idempotencyKey: k(), amountMoney: usd(48000) })).payment!;
    const part = await client.refunds.refundPayment({ idempotencyKey: k(), paymentId: pay.id!, amountMoney: usd(8000), reason: "Skipped the back lot" });
    const r = part.refund!;
    expect(r.id).toMatch(new RegExp(`^${pay.id}_[0-9A-Za-z]+$`));
    expect(r).toMatchObject({ status: "PENDING", paymentId: pay.id, orderId: pay.orderId, reason: "Skipped the back lot", destinationType: "CARD", locationId });
    expect(num(r.amountMoney!.amount)).toBe(8000);
    // it settles: reading it again shows COMPLETED
    expect((await client.refunds.get({ refundId: r.id! })).refund!.status).toBe("COMPLETED");
    const afterPart = (await client.payments.get({ paymentId: pay.id! })).payment!;
    expect(num(afterPart.refundedMoney!.amount)).toBe(8000);
    expect(afterPart.refundIds).toEqual([r.id]);
    expect(sentences()).toContain("Refunded $80.00 of $480.00");

    const tooMuch = await failure(client.refunds.refundPayment({ idempotencyKey: k(), paymentId: pay.id!, amountMoney: usd(45000) }));
    expect(tooMuch.statusCode).toBe(400);
    expect(tooMuch.errors[0]).toMatchObject({ category: "REFUND_ERROR", code: "REFUND_AMOUNT_INVALID" });
    const refused = rows().find((x) => x.sentence.startsWith("Square refused to refund $450.00"))!;
    expect(refused.sentence).toBe("Square refused to refund $450.00: only $400.00 of the payment is left to refund");
    expect(refused.attention).toBe(true);

    const rest = await client.refunds.refundPayment({ idempotencyKey: k(), paymentId: pay.id!, amountMoney: usd(40000) });
    expect(num((await client.payments.get({ paymentId: pay.id! })).payment!.refundedMoney!.amount)).toBe(48000);
    expect(sentences()).toContain("Refunded $400.00 (the whole payment)");
    const none = await failure(client.refunds.refundPayment({ idempotencyKey: k(), paymentId: pay.id!, amountMoney: usd(100) }));
    expect(none.errors[0]!.code).toBe("REFUND_AMOUNT_INVALID");
    const listed: string[] = [];
    for await (const x of await client.refunds.list({})) listed.push(x.id!);
    expect(listed).toEqual(expect.arrayContaining([r.id!, rest.refund!.id!]));
  });

  it("answers the same refund for the same idempotency key, and refuses a payment that is not complete", async () => {
    const pay = (await client.payments.create({ sourceId: "cnon:card-nonce-ok", idempotencyKey: k(), amountMoney: usd(5000) })).payment!;
    const body = { idempotencyKey: k("rf"), paymentId: pay.id!, amountMoney: usd(1000) };
    const a = await client.refunds.refundPayment(body);
    const b = await client.refunds.refundPayment(body);
    expect(b.refund!.id).toBe(a.refund!.id);
    const held = (await client.payments.create({ sourceId: "cnon:card-nonce-ok", idempotencyKey: k(), amountMoney: usd(900), autocomplete: false })).payment!;
    const err = await failure(client.refunds.refundPayment({ idempotencyKey: k(), paymentId: held.id!, amountMoney: usd(100) }));
    expect(err.errors[0]).toMatchObject({ category: "REFUND_ERROR", code: "REFUND_ERROR_PAYMENT_NEEDS_COMPLETION" });
    expect((await failure(client.refunds.refundPayment({ idempotencyKey: k(), paymentId: "missing", amountMoney: usd(100) }))).statusCode).toBe(404);
  });
});

describe("Square: orders", () => {
  it("makes an order, works out the totals, is paid by a payment, and searches", async () => {
    const cust = (await client.customers.create({ idempotencyKey: k(), givenName: "Order", familyName: "Buyer" })).customer!;
    const created = await client.orders.create({
      idempotencyKey: k(),
      order: {
        locationId,
        customerId: cust.id!,
        referenceId: "job-77",
        lineItems: [
          { name: "Gutter cleaning", quantity: "2", basePriceMoney: usd(18000) },
          { name: "Mulch", quantity: "3", basePriceMoney: usd(4500) },
        ],
        taxes: [{ name: "Sales tax", percentage: "7.5", scope: "ORDER" }],
        discounts: [{ name: "Neighbor", percentage: "10", scope: "ORDER" }],
      },
    });
    const o = created.order!;
    expect(o.state).toBe("OPEN");
    expect(num(o.version)).toBe(1);
    // 2*180 + 3*45 = 495.00; 10% off = 49.50; tax 7.5% of 445.50 = 33.41 (33.4125); total 478.91
    expect(num(o.totalDiscountMoney!.amount)).toBe(4950);
    expect(num(o.totalTaxMoney!.amount)).toBe(3341);
    expect(num(o.totalMoney!.amount)).toBe(47891);
    expect(num(o.netAmountDueMoney!.amount)).toBe(47891);
    expect(o.lineItems![0]).toMatchObject({ name: "Gutter cleaning", quantity: "2" });
    expect(num(o.lineItems![0]!.grossSalesMoney!.amount)).toBe(36000);
    expect(o.lineItems![0]!.uid).toBeTruthy();

    const paid = (await client.payments.create({ sourceId: "cnon:card-nonce-ok", idempotencyKey: k(), amountMoney: usd(47891), orderId: o.id!, customerId: cust.id! })).payment!;
    expect(paid.orderId).toBe(o.id);
    const after = (await client.orders.get({ orderId: o.id! })).order!;
    expect(after.state).toBe("COMPLETED");
    expect(num(after.netAmountDueMoney!.amount)).toBe(0);
    expect(after.tenders![0]).toMatchObject({ paymentId: paid.id, type: "CARD" });
    expect(num(after.tenders![0]!.amountMoney!.amount)).toBe(47891);
    expect(after.closedAt).toBeTruthy();
    const again = await failure(client.payments.create({ sourceId: "cnon:card-nonce-ok", idempotencyKey: k(), amountMoney: usd(100), orderId: o.id! }));
    expect(again.errors[0]).toMatchObject({ code: "BAD_REQUEST", field: "order_id" });

    const found = await client.orders.search({ locationIds: [locationId], query: { filter: { customerFilter: { customerIds: [cust.id!] }, stateFilter: { states: ["COMPLETED"] } } } });
    expect(found.orders!.map((x) => x.id)).toEqual([o.id]);
    expect(sentences()).toContain("Opened an order for $478.91 (2 items) in Square");
  });

  it("every payment without an order of its own gets one", async () => {
    const p = (await client.payments.create({ sourceId: "cnon:card-nonce-ok", idempotencyKey: k(), amountMoney: usd(777) })).payment!;
    const o = (await client.orders.get({ orderId: p.orderId! })).order!;
    expect(o.state).toBe("COMPLETED");
    expect(num(o.totalMoney!.amount)).toBe(777);
  });

  it("changes an open order with its version, and pays it with a held payment", async () => {
    const o = (await client.orders.create({ idempotencyKey: k(), order: { locationId, lineItems: [{ name: "Edging", quantity: "1", basePriceMoney: usd(3000) }] } })).order!;
    const upd = (await client.orders.update({ orderId: o.id!, order: { locationId, version: 1, lineItems: [{ name: "Trim", quantity: "2", basePriceMoney: usd(1500) }] } })).order!;
    expect(upd.lineItems).toHaveLength(2);
    expect(num(upd.totalMoney!.amount)).toBe(6000);
    expect(num(upd.version)).toBe(2);
    const stale = await failure(client.orders.update({ orderId: o.id!, order: { locationId, version: 1, referenceId: "x" } }));
    expect(stale.errors[0]!.code).toBe("CONFLICT");
    const held = (await client.payments.create({ sourceId: "cnon:card-nonce-ok", idempotencyKey: k(), amountMoney: usd(6000), orderId: o.id!, autocomplete: false })).payment!;
    const paid = (await client.orders.pay({ orderId: o.id!, idempotencyKey: k(), paymentIds: [held.id!] })).order!;
    expect(paid.state).toBe("COMPLETED");
    expect((await client.payments.get({ paymentId: held.id! })).payment!.status).toBe("COMPLETED");
  });

  it("works out discounts that apply to one line, service charges and tax that is already in the price", async () => {
    const o = (await client.orders.create({
      idempotencyKey: k(),
      order: {
        locationId,
        lineItems: [
          { uid: "a", name: "Spring cleanup", quantity: "1", basePriceMoney: usd(10000), appliedDiscounts: [{ discountUid: "d1" }] },
          { uid: "b", name: "Mulch", quantity: "2", basePriceMoney: usd(5000) },
        ],
        discounts: [{ uid: "d1", name: "Returning customer", percentage: "10", scope: "LINE_ITEM" }],
        taxes: [{ uid: "t1", name: "Sales tax", percentage: "10", scope: "ORDER" }],
        serviceCharges: [{ name: "Fuel", percentage: "5" }],
      },
    })).order!;
    // 100 - 10 (line a only) + 100 = 190; tax 10% = 19; service charge 5% of 190 = 9.50
    expect(num(o.totalDiscountMoney!.amount)).toBe(1000);
    expect(num(o.lineItems![0]!.totalDiscountMoney!.amount)).toBe(1000);
    expect(num(o.lineItems![1]!.totalDiscountMoney!.amount)).toBe(0);
    expect(num(o.totalTaxMoney!.amount)).toBe(1900);
    expect(num(o.totalServiceChargeMoney!.amount)).toBe(950);
    expect(num(o.totalMoney!.amount)).toBe(19000 + 1900 + 950);
    const inclusive = (await client.orders.create({ idempotencyKey: k(), order: { locationId, lineItems: [{ name: "Gutter flush", quantity: "1", basePriceMoney: usd(11000) }], taxes: [{ name: "VAT", type: "INCLUSIVE", percentage: "10", scope: "ORDER" }] } })).order!;
    expect(num(inclusive.totalTaxMoney!.amount)).toBe(1000); // 110 / 1.1 = 100, so 10 of the 110 is tax
    expect(num(inclusive.totalMoney!.amount)).toBe(11000); // the price already had it
  });

  it("takes line items from the catalog by variation id", async () => {
    const item = await client.catalog.object.upsert({ idempotencyKey: k(), object: { type: "ITEM", id: "#aer", itemData: { name: "Aeration", variations: [{ type: "ITEM_VARIATION", id: "#aer1", itemVariationData: { itemId: "#aer", name: "Standard", priceMoney: usd(12000) } }] } } });
    const variation = (item.catalogObject as any).itemData.variations[0].id as string;
    const o = (await client.orders.create({ idempotencyKey: k(), order: { locationId, lineItems: [{ catalogObjectId: variation, quantity: "1" }] } })).order!;
    expect(o.lineItems![0]).toMatchObject({ name: "Aeration", variationName: "Standard", catalogObjectId: variation });
    expect(num(o.totalMoney!.amount)).toBe(12000);
  });
});

describe("Square: cards on file", () => {
  it("saves a card for a customer, charges it, lists it, and disables it", async () => {
    const who = (await client.customers.create({ idempotencyKey: k(), givenName: "Card", familyName: "Holder" })).customer!;
    const saved = (await client.cards.create({ idempotencyKey: k(), sourceId: "cnon:card-nonce-ok", card: { customerId: who.id!, cardholderName: "Card Holder" } })).card!;
    expect(saved.id).toMatch(/^ccof:/);
    expect(saved).toMatchObject({ cardBrand: "VISA", last4: "1111", customerId: who.id, enabled: true, cardholderName: "Card Holder" });
    expect(sentences()).toContain("Saved a visa card ending 1111 for Card Holder");
    const paid = (await client.payments.create({ sourceId: saved.id!, idempotencyKey: k(), amountMoney: usd(2500), customerId: who.id! })).payment!;
    expect(paid.cardDetails).toMatchObject({ entryMethod: "ON_FILE" });
    expect(paid.cardDetails!.card!.last4).toBe("1111");
    const listed = await client.cards.list({ customerId: who.id! });
    const ids: string[] = [];
    for await (const c of listed) ids.push(c.id!);
    expect(ids).toEqual([saved.id]);
    expect((await client.cards.get({ cardId: saved.id! })).card!.id).toBe(saved.id);
    expect((await client.cards.disable({ cardId: saved.id! })).card).toMatchObject({ enabled: false });
    const refused = await failure(client.payments.create({ sourceId: saved.id!, idempotencyKey: k(), amountMoney: usd(100) }));
    expect(refused.errors[0]!.field).toBe("source_id");
    const unknown = await failure(client.cards.create({ idempotencyKey: k(), sourceId: "cnon:card-nonce-ok", card: { customerId: "NOBODY" } }));
    expect(unknown.statusCode).toBe(404);
    expect(unknown.errors[0]).toMatchObject({ code: "CUSTOMER_NOT_FOUND", field: "card.customer_id" });
    const declined = await failure(client.cards.create({ idempotencyKey: k(), sourceId: "cnon:card-nonce-declined", card: { customerId: who.id! } }));
    expect(declined.errors[0]).toMatchObject({ category: "PAYMENT_METHOD_ERROR", code: "CARD_DECLINED" });
  });
});

describe("Square: webhooks, signed the way Square signs them", () => {
  const sign = (url: string, body: string, secret: string) => crypto.createHmac("sha256", secret).update(url + body).digest("base64");

  it("sends payment and order events to the sandbox's address, signed with the webhook signature key (the SDK's own check agrees)", async () => {
    const rx = await receiver();
    try {
      const url = `${rx.url}/square-hook`;
      srv.core.store.setWebhookTarget(sb(), "square", url);
      const cust = (await client.customers.create({ idempotencyKey: k(), givenName: "Hook", familyName: "Target" })).customer!;
      const pay = (await client.payments.create({ sourceId: "cnon:card-nonce-ok", idempotencyKey: k(), amountMoney: usd(35000), customerId: cust.id! })).payment!;
      const events = await waitFor(() => {
        const t = rx.hits.map((h) => JSON.parse(h.body).type);
        return ["customer.created", "payment.created", "payment.updated", "order.updated"].every((e) => t.includes(e)) ? rx.hits : null;
      });
      for (const h of events) {
        // Square's other notification headers: the environment and when it was first sent; nothing about retries on a first try
        expect(h.headers["square-environment"]).toBe("Sandbox");
        expect(new Date(String(h.headers["square-initial-delivery-timestamp"])).toISOString()).toBe(h.headers["square-initial-delivery-timestamp"]);
        expect(h.headers["square-retry-number"]).toBeUndefined();
        expect(h.headers["square-retry-reason"]).toBeUndefined();
        const sig = String(h.headers["x-square-hmacsha256-signature"]);
        expect(sig).toBe(sign(url, h.body, wsecret()));
        expect(await WebhooksHelper.verifySignature({ requestBody: h.body, signatureHeader: sig, signatureKey: wsecret(), notificationUrl: url })).toBe(true);
        expect(await WebhooksHelper.verifySignature({ requestBody: h.body, signatureHeader: sig, signatureKey: "wrong-key", notificationUrl: url })).toBe(false);
        expect(await WebhooksHelper.verifySignature({ requestBody: h.body, signatureHeader: sig, signatureKey: wsecret(), notificationUrl: `${url}/other` })).toBe(false);
      }
      const bodies = events.map((h) => JSON.parse(h.body));
      const created = bodies.find((b) => b.type === "payment.created" && b.data.id === pay.id)!;
      const updated = bodies.find((b) => b.type === "payment.updated" && b.data.id === pay.id)!;
      expect(created).toMatchObject({ merchant_id: expect.stringMatching(/^ML/), type: "payment.created", data: { type: "payment", id: pay.id } });
      expect(created.event_id).toMatch(/^[0-9a-f-]{36}$/);
      expect(new Date(created.created_at).toISOString()).toBe(created.created_at);
      expect(created.data.object.payment.status).toBe("APPROVED");
      expect(updated.data.object.payment.status).toBe("COMPLETED");
      expect(updated.data.object.payment.amount_money).toEqual({ amount: 35000, currency: "USD" });
      const cust1 = bodies.find((b) => b.type === "customer.created")!;
      expect(cust1.data).toMatchObject({ type: "customer", id: cust.id });
      expect(cust1.data.object.customer.given_name).toBe("Hook");
      // the order Square makes for a payment is not announced with order.created ("triggered only by the CreateOrder
      // endpoint call"); the order.updated for the payment being attached is, and CreateOrder's own order.created is
      expect(bodies.some((b) => b.type === "order.created")).toBe(false);
      expect(bodies.find((b) => b.type === "order.updated")!.data.object.order_updated).toMatchObject({ order_id: pay.orderId, location_id: locationId });
      const made = (await client.orders.create({ idempotencyKey: k(), order: { locationId, lineItems: [{ name: "Hook order", quantity: "1", basePriceMoney: usd(100) }] } })).order!;
      const order = await waitFor(() => rx.hits.map((h) => JSON.parse(h.body)).find((b) => b.type === "order.created"));
      expect(order.data.object.order_created).toMatchObject({ order_id: made.id, state: "OPEN", version: 1, location_id: locationId });
      // Activity shows the webhook against the request that caused it
      await waitFor(() => rows().some((r) => r.kind === "webhook" && r.sentence.includes("Sent payment.updated")));
    } finally {
      await new Promise((r) => setTimeout(r, 100));
      await rx.close();
    }
  });

  it("a retry says so in Square's headers: square-retry-number and square-retry-reason, with the first try's timestamp", async () => {
    let n = 0;
    const rx = await receiver((req) => (JSON.parse(req.body).type === "customer.created" && n++ === 0 ? 500 : 200));
    try {
      const url = `${rx.url}/retry-hook`;
      srv.core.store.setWebhookTarget(sb(), "square", url);
      await client.customers.create({ idempotencyKey: k(), givenName: "Retry", familyName: "Me" });
      const tries = await waitFor(() => {
        const mine = rx.hits.filter((h) => JSON.parse(h.body).type === "customer.created");
        return mine.length >= 2 ? mine : null;
      }, 5000);
      expect(tries[0]!.headers["square-retry-number"]).toBeUndefined();
      expect(tries[1]!.headers["square-retry-number"]).toBe("1");
      expect(tries[1]!.headers["square-retry-reason"]).toBe("http_error");
      expect(tries[1]!.headers["square-initial-delivery-timestamp"]).toBe(tries[0]!.headers["square-initial-delivery-timestamp"]);
      expect(JSON.parse(tries[1]!.body).event_id).toBe(JSON.parse(tries[0]!.body).event_id);
      expect(await WebhooksHelper.verifySignature({ requestBody: tries[1]!.body, signatureHeader: String(tries[1]!.headers["x-square-hmacsha256-signature"]), signatureKey: wsecret(), notificationUrl: url })).toBe(true);
      // the reason follows what the last try ended with
      const sign = squareApp.sign!;
      const args = { secret: "s", url, body: "{}", payload: {}, contentType: "application/json", event: "payment.created", deliveryId: "d", timestamp: 1_800_000_000, attempt: 3, firstSentAt: 1_800_000_000_000 };
      expect(sign({ ...args, lastStatus: null, lastError: "Your app didn't answer within 10 seconds." })).toMatchObject({ "square-retry-number": "2", "square-retry-reason": "http_timeout", "square-initial-delivery-timestamp": "2027-01-15T08:00:00.000Z" });
      expect(sign({ ...args, lastStatus: null, lastError: "unable to verify the first certificate" })["square-retry-reason"]).toBe("ssl_error");
      expect(sign({ ...args, lastStatus: null, lastError: "Connection refused: nothing is listening at that address." })["square-retry-reason"]).toBe("other_error");
    } finally {
      srv.core.store.setWebhookTarget(sb(), "square", null);
      await new Promise((r) => setTimeout(r, 100));
      await rx.close();
    }
  });

  it("the event types list gives the version an event type was introduced in only where Square publishes it", async () => {
    const meta = ((await (await raw("/v2/webhooks/event-types")).json()) as any).metadata as any[];
    expect(meta.find((m) => m.event_type === "payment.created")).toEqual({ event_type: "payment.created", api_version_introduced: "2020-02-26", release_status: "PUBLIC" });
    expect(meta.find((m) => m.event_type === "card.disabled").api_version_introduced).toBe("2021-06-16");
    expect(meta.find((m) => m.event_type === "refund.updated")).toEqual({ event_type: "refund.updated", release_status: "PUBLIC" });
  });

  it("webhook subscriptions: made through the API with their own signature key (shown once), filtered by event type", async () => {
    const rx = await receiver();
    try {
      const url = `${rx.url}/sub`;
      const created = await client.webhooks.subscriptions.create({ idempotencyKey: k(), subscription: { name: "Payments only", eventTypes: ["payment.updated"], notificationUrl: url, apiVersion: "2025-10-16" } });
      const sub = created.subscription!;
      expect(sub.id).toMatch(/^wbhk_[0-9a-z]{32}$/);
      expect(sub).toMatchObject({ name: "Payments only", enabled: true, eventTypes: ["payment.updated"], notificationUrl: url, apiVersion: "2025-10-16" });
      expect(sub.signatureKey).toMatch(/^[0-9A-Za-z]{22}$/);
      // a later read does not repeat the key
      const got = (await client.webhooks.subscriptions.get({ subscriptionId: sub.id! })).subscription!;
      expect(got.signatureKey).toBeUndefined();
      expect(got.notificationUrl).toBe(url);
      const listed = await client.webhooks.subscriptions.list({});
      const names: string[] = [];
      for await (const s of listed) names.push(s.name!);
      expect(names).toContain("Payments only");

      const pay = (await client.payments.create({ sourceId: "cnon:card-nonce-ok", idempotencyKey: k(), amountMoney: usd(1500) })).payment!;
      const hit = await waitFor(() => rx.hits.find((h) => JSON.parse(h.body).data?.id === pay.id));
      const body = JSON.parse(hit.body);
      expect(body.type).toBe("payment.updated");
      expect(hit.headers["x-square-hmacsha256-signature"]).toBe(sign(url, hit.body, sub.signatureKey!));
      expect(await WebhooksHelper.verifySignature({ requestBody: hit.body, signatureHeader: String(hit.headers["x-square-hmacsha256-signature"]), signatureKey: sub.signatureKey!, notificationUrl: url })).toBe(true);
      await new Promise((r) => setTimeout(r, 150));
      expect(rx.hits.map((h) => JSON.parse(h.body).type).every((t) => t === "payment.updated")).toBe(true);
      expect(rx.hits.filter((h) => JSON.parse(h.body).data?.id === pay.id)).toHaveLength(1);

      // turn it off, rotate its key, change it
      await client.webhooks.subscriptions.update({ subscriptionId: sub.id!, subscription: { enabled: false } });
      const before = rx.hits.length;
      await client.payments.create({ sourceId: "cnon:card-nonce-ok", idempotencyKey: k(), amountMoney: usd(1600) });
      await new Promise((r) => setTimeout(r, 200));
      expect(rx.hits.length).toBe(before);
      const rotated = await client.webhooks.subscriptions.updateSignatureKey({ subscriptionId: sub.id!, idempotencyKey: k() });
      expect(rotated.signatureKey).toMatch(/^[0-9A-Za-z]{22}$/);
      expect(rotated.signatureKey).not.toBe(sub.signatureKey);
      const test = (await client.webhooks.subscriptions.test({ subscriptionId: sub.id!, eventType: "payment.updated" })).subscriptionTestResult!;
      expect(test).toMatchObject({ statusCode: 200, passesFilter: true, notificationUrl: url });
      const sample = rx.hits.at(-1)!;
      expect(sample.headers["x-square-hmacsha256-signature"]).toBe(sign(url, sample.body, rotated.signatureKey!));

      await client.webhooks.subscriptions.delete({ subscriptionId: sub.id! });
      expect((await failure(client.webhooks.subscriptions.get({ subscriptionId: sub.id! }))).statusCode).toBe(404);
      const bad = await failure(client.webhooks.subscriptions.create({ idempotencyKey: k(), subscription: { eventTypes: [], notificationUrl: "ftp://nope" } }));
      expect(bad.statusCode).toBe(400);
    } finally {
      await rx.close();
    }
  });

  it("sends refund, customer and catalog events too", async () => {
    const rx = await receiver();
    try {
      srv.core.store.setWebhookTarget(sb(), "square", `${rx.url}/all`);
      const cust = (await client.customers.create({ idempotencyKey: k(), givenName: "Event", familyName: "Source" })).customer!;
      await client.customers.update({ customerId: cust.id!, note: "x" });
      await client.customers.delete({ customerId: cust.id! });
      const pay = (await client.payments.create({ sourceId: "cnon:card-nonce-ok", idempotencyKey: k(), amountMoney: usd(9000) })).payment!;
      const refund = (await client.refunds.refundPayment({ idempotencyKey: k(), paymentId: pay.id!, amountMoney: usd(2000) })).refund!;
      await client.catalog.object.upsert({ idempotencyKey: k(), object: { type: "CATEGORY", id: "#ev", categoryData: { name: "Event category" } } });
      const types = () => rx.hits.map((h) => JSON.parse(h.body).type);
      await waitFor(() => ["customer.updated", "customer.deleted", "refund.created", "refund.updated", "catalog.version.updated"].every((t) => types().includes(t)));
      const refundCreated = rx.hits.map((h) => JSON.parse(h.body)).find((b) => b.type === "refund.created")!;
      const refundUpdated = rx.hits.map((h) => JSON.parse(h.body)).find((b) => b.type === "refund.updated")!;
      const deleted = rx.hits.map((h) => JSON.parse(h.body)).find((b) => b.type === "customer.deleted")!;
      expect(deleted.data).toMatchObject({ type: "customer", id: cust.id, deleted: true });
      expect(rx.hits.map((h) => JSON.parse(h.body)).find((b) => b.type === "customer.updated")!.data.deleted).toBeUndefined();
      expect(refundCreated.data).toMatchObject({ type: "refund", id: refund.id });
      expect(refundCreated.data.object.refund.status).toBe("PENDING");
      expect(refundUpdated.data.object.refund.status).toBe("COMPLETED");
      const catalog = rx.hits.map((h) => JSON.parse(h.body)).find((b) => b.type === "catalog.version.updated")!;
      expect(catalog.data).toMatchObject({ type: "catalog_version", id: "catalog_version" });
      expect(catalog.data.object.catalog_version.updated_at).toBeTruthy();
    } finally {
      await new Promise((r) => setTimeout(r, 100));
      await rx.close();
    }
  });
});

describe("Square: Break things", () => {
  it("Errors answers in Square's format for 401, 429 and 500", async () => {
    srv.core.setBehavior(sb(), "square", { mode: "errors", errorStatus: 500 });
    const e500 = await failure(client.locations.list());
    expect(e500.statusCode).toBe(500);
    expect(e500.errors[0]).toMatchObject({ category: "API_ERROR", code: "INTERNAL_SERVER_ERROR" });
    srv.core.setBehavior(sb(), "square", { mode: "errors", errorStatus: 429 });
    const e429 = await failure(client.locations.list());
    expect(e429.errors[0]).toMatchObject({ category: "RATE_LIMIT_ERROR", code: "RATE_LIMITED" });
    srv.core.setBehavior(sb(), "square", { mode: "errors", errorStatus: 401 });
    const e401 = await failure(client.locations.list());
    expect(e401.errors[0]).toMatchObject({ category: "AUTHENTICATION_ERROR", code: "UNAUTHORIZED" });
    const row = rows()[0]!;
    expect(row.attention).toBe(true);
    expect(row.detail.whyFailed?.linkLabel).toBe("Change in Break things");
    expect(row.sentence).toContain("Square is set to answer 401");
  });

  it("Slow waits, then answers normally", async () => {
    srv.core.setBehavior(sb(), "square", { mode: "slow", delaySec: 0.25 });
    const t = Date.now();
    const r = await client.locations.list();
    expect(Date.now() - t).toBeGreaterThanOrEqual(240);
    expect(r.locations).toHaveLength(1);
    expect(rows()[0]!.status.tone).toBe("warn");
  });

  it("Down drops the connection", async () => {
    srv.core.setBehavior(sb(), "square", { mode: "down" });
    await expect(client.locations.list()).rejects.toThrow();
    const down = rows().find((r) => r.status.text === "Refused")!;
    expect(down.sentence).toMatch(/^Square is set to Down/);
    srv.core.setBehavior(sb(), "square", { mode: "normal" });
    expect((await client.locations.list()).locations).toHaveLength(1);
  });

  it("an error Break things made is not a payment: nothing is taken", async () => {
    const before = (await (await raw("/v2/payments")).json()) as any;
    srv.core.setBehavior(sb(), "square", { mode: "errors", errorStatus: 500 });
    await failure(client.payments.create({ sourceId: "cnon:card-nonce-ok", idempotencyKey: k("lost"), amountMoney: usd(100) }));
    srv.core.setBehavior(sb(), "square", { mode: "normal" });
    const after = (await (await raw("/v2/payments")).json()) as any;
    expect((after.payments ?? []).length).toBe((before.payments ?? []).length);
  });
});

describe("Square: triggers, seeds and Saved data", () => {
  it("'A card payment goes through' takes a real payment and sends the events", async () => {
    const rx = await receiver();
    try {
      srv.core.store.setWebhookTarget(sb(), "square", `${rx.url}/t`);
      await client.customers.create({ idempotencyKey: k(), companyName: "Trigger Co", emailAddress: "t@example.com" });
      const t = squareApp.triggers!.find((x) => x.id === "payment.completed")!;
      expect(withLk((lk) => t.hint(lk))).toMatch(/^Square\u2009\u00b7\u2009\$[\d,.]+ from /);
      const out = await trigger("payment.completed", { customer: "trigger co", amount: "125.50" });
      expect(out.message).toMatch(/^Took \$125\.50 from Trigger Co \(payment [0-9A-Za-z]+\)\. Sent to 1 address\.$/);
      const hit = await waitFor(() => rx.hits.find((h) => JSON.parse(h.body).type === "payment.updated"));
      expect(JSON.parse(hit.body).data.object.payment.amount_money.amount).toBe(12550);
      expect(await WebhooksHelper.verifySignature({ requestBody: hit.body, signatureHeader: String(hit.headers["x-square-hmacsha256-signature"]), signatureKey: wsecret(), notificationUrl: `${rx.url}/t` })).toBe(true);
      const listed = (await client.payments.list({ total: 12550n })).data;
      expect(listed.some((p) => p.note === "Payment made from the Lookalyke trigger")).toBe(true);
      await expect(trigger("payment.completed", { customer: "no such person" })).rejects.toThrow(/no customer matching/);
    } finally {
      await new Promise((r) => setTimeout(r, 100));
      await rx.close();
    }
  });

  it("'A card is declined' keeps a FAILED payment; 'A payment is refunded' refunds the latest; 'A new customer signs up' adds one", async () => {
    const rx = await receiver();
    try {
      srv.core.store.setWebhookTarget(sb(), "square", `${rx.url}/t2`);
      const failed = await trigger("payment.failed", { amount: "69" });
      expect(failed.message).toMatch(/^A \$69\.00 card payment .*was declined \(payment [0-9A-Za-z]+, FAILED\)\./);
      const upd = await waitFor(() => rx.hits.map((h) => JSON.parse(h.body)).find((b) => b.type === "payment.updated" && b.data.object.payment.status === "FAILED"));
      expect(upd.data.object.payment.card_details.errors[0]).toMatchObject({ category: "PAYMENT_METHOD_ERROR", code: "CARD_DECLINED" });
      const createdFirst = rx.hits.map((h) => JSON.parse(h.body)).find((b) => b.type === "payment.created" && b.data.id === upd.data.id)!;
      expect(createdFirst.data.object.payment.status).toBe("PENDING");

      await trigger("payment.completed", { amount: "42" });
      const refunded = await trigger("refund.created", { amount: "10" });
      expect(refunded.message).toMatch(/^Refunded \$10\.00 .*\(refund [0-9A-Za-z_]+\)\./);
      await waitFor(() => rx.hits.some((h) => JSON.parse(h.body).type === "refund.updated"));
      const signed = await trigger("customer.created", { name: "Walk-in", email: "walkin@example.com" });
      expect(signed.message).toMatch(/signed up as a Square customer/);
      const found = await client.customers.search({ query: { filter: { emailAddress: { exact: "walkin@example.com" } } } });
      expect(found.customers).toHaveLength(1);
      expect(withLk((lk) => squareApp.triggers!.find((t) => t.id === "refund.created")!.hint(lk))).toMatch(/payment/);
    } finally {
      await new Promise((r) => setTimeout(r, 100));
      await rx.close();
    }
  });

  it("the Busy spring week data fills customers, prices, cards, payments and an open order, and says so in Saved data", async () => {
    const other = srv.core.createSandbox({ name: "square-busy" });
    srv.core.store.setAppEnabled(other.id, "square", true);
    srv.core.loadSeed(other.id, "busy-spring-week");
    const c = new SquareClient({ token: other.secretKey, baseUrl: base(), maxRetries: 0 });
    const customers: string[] = [];
    for await (const x of await c.customers.list({})) customers.push(x.companyName ?? `${x.givenName} ${x.familyName}`);
    expect(customers).toEqual(expect.arrayContaining(["Maple Ridge HOA", "Dana Whitfield", "Pine Court Dental", "K. Nakamura"]));
    expect(customers).toHaveLength(8);
    const payments = (await c.payments.list({})).data;
    expect(payments.length).toBeGreaterThanOrEqual(7);
    expect(payments.map((p) => p.status)).toEqual(expect.arrayContaining(["COMPLETED", "APPROVED", "FAILED"]));
    expect(payments.some((p) => p.refundedMoney && num(p.refundedMoney.amount) === 8000)).toBe(true);
    const items = (await c.catalog.search({ objectTypes: ["ITEM"] })).objects!;
    expect(items.map((o) => (o as any).itemData.name)).toEqual(expect.arrayContaining(["Spring cleanup", "Mulch delivery"]));
    const cards = (await c.cards.list({})).data;
    expect(cards.length).toBe(4);
    const open = (await c.orders.search({ query: { filter: { stateFilter: { states: ["OPEN"] } } } })).orders!;
    expect(open.some((o) => o.referenceId === "job-2201")).toBe(true);
    const hoa = (await c.customers.search({ query: { filter: { referenceId: { exact: "MR-1001" } } } })).customers![0]!;
    expect(hoa.companyName).toBe("Maple Ridge HOA");

    const groups = srv.core.withLk(other.id, "square", (lk) => squareApp.data!.collections(lk));
    expect(groups.map((g) => g.id)).toEqual(["customers", "items", "payments", "refunds", "orders", "cards", "webhooks"]);
    expect(groups[0]!.records.find((r) => r.primary === "Maple Ridge HOA")).toMatchObject({ secondary: "board@mapleridge.example", meta: "Visa ending 1111" });
    expect(groups[2]!.records.some((r) => r.tone === "error" && r.primary.includes("Pine Court Dental"))).toBe(true);
    expect(groups[2]!.records.some((r) => r.meta.startsWith("Refunded $80.00"))).toBe(true);
    // loading it sent nothing
    expect(srv.core.store.listDeliveries(other.id, { limit: 50 })).toHaveLength(0);
  });

  it("lists what it can send in the Webhooks filter", () => {
    expect(squareApp.events).toEqual(expect.arrayContaining(["payment.created", "payment.updated", "refund.created", "refund.updated", "customer.created", "customer.updated", "customer.deleted", "catalog.version.updated", "order.created", "order.updated"]));
    expect(squareApp.notes!.length).toBeGreaterThan(3);
  });
});

describe("Square: what the log keeps", () => {
  it("never keeps the sandbox's key or a signature key in what it logs", async () => {
    const sub = await client.webhooks.subscriptions.create({ idempotencyKey: k(), subscription: { name: "log check", eventTypes: ["payment.created"], notificationUrl: "http://127.0.0.1:9/never" } });
    await client.customers.create({ idempotencyKey: k(), givenName: "Leak", familyName: "Check", note: `my key is ${key()}` });
    const all = JSON.stringify(rows());
    expect(all).not.toContain(key());
    expect(all).not.toContain(srv.sandbox.publicKey);
    expect(all).not.toContain(sub.subscription!.signatureKey!);
    expect(all).not.toContain(wsecret());
    const create = rows().find((r) => r.path === "/v2/webhooks/subscriptions" && r.method === "POST")!;
    expect(create.detail.answered).toContain("name");
    expect(create.detail.answered).not.toContain(sub.subscription!.signatureKey!);
  });
});
