import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { RunningServer } from "../../src/index.js";
import { startTestServer } from "../helpers.js";

/**
 * ABC Supply through plain fetch, the way a partner's code would call it: Authorization: Bearer <token>, JSON bodies,
 * and the OAuth client-credentials token request. (ABC's API is not public; the shapes are the ones the notes describe.)
 */
let srv: RunningServer;
let KEY: string;
const base = () => `${srv.url}/abc-supply`;
const day = (offsetDays: number) => new Date(Date.now() + offsetDays * 86400_000).toISOString().slice(0, 10);

async function call(path: string, init: RequestInit & { json?: unknown; token?: string | null } = {}) {
  const headers = new Headers(init.headers);
  const token = init.token === undefined ? KEY : init.token;
  if (token && !headers.has("authorization")) headers.set("authorization", `Bearer ${token}`);
  let body = init.body;
  if (init.json !== undefined) {
    body = JSON.stringify(init.json);
    headers.set("content-type", "application/json");
  }
  return fetch(`${base()}${path}`, { ...init, headers, body });
}
const j = async (res: Response) => (await res.json()) as any;
const rows = () => srv.core.activity(srv.sandbox.id, { appId: "abc-supply" });
const trigger = (id: string) => srv.core.apps.get("abc-supply")!.triggers!.find((t) => t.id === id)!;
const run = (id: string, params: Record<string, string | undefined> = {}, sandbox = srv.sandbox.id) => srv.core.withLkAsync(sandbox, "abc-supply", async (lk) => trigger(id).run(lk, params));
const SHIP = { name: "Maple Ridge HOA", addressLine1: "1200 Maple Ridge Dr", city: "Springfield", state: "OH", postalCode: "45503" };
const order = (extra: Record<string, unknown> = {}) => ({ purchaseOrder: "PO-1043", branchNumber: "1124", deliveryService: "Delivery", requestedDate: day(2), shipTo: SHIP, lines: [{ itemNumber: "RF-30-CHAR", quantity: 30, uom: "BDL" }, { itemNumber: "RF-UL-SYN", quantity: 2, uom: "RL" }], ...extra });
const place = async (extra: Record<string, unknown> = {}) => j(await call("/api/order/v2/orders", { method: "POST", json: order(extra) }));

/** Move the server's clock forward (every request catches up what is due), and put it back. */
async function atTime<T>(offsetMs: number, fn: () => Promise<T>): Promise<T> {
  const real = srv.core.clock;
  srv.core.clock = () => Date.now() + offsetMs;
  try {
    return await fn();
  } finally {
    srv.core.clock = real;
  }
}

beforeAll(async () => {
  srv = await startTestServer({ apps: ["abc-supply"] });
  srv.core.store.setAppEnabled(srv.sandbox.id, "abc-supply", true);
  KEY = srv.sandbox.secretKey;
});
afterAll(() => srv.stop());

describe("keys", () => {
  it("a request with no token is 401 in ABC's error shape, and says how to send one", async () => {
    const r = await fetch(`${base()}/api/product/v1/items/RF-30-CHAR`);
    expect(r.status).toBe(401);
    expect(r.headers.get("www-authenticate")).toContain("Bearer");
    const body = await j(r);
    expect(Object.keys(body)).toEqual(["code", "message", "errors"]);
    expect(body).toMatchObject({ code: "UNAUTHORIZED", errors: [] });
    expect(body.message).toContain("Authorization: Bearer");
  });

  it("a wrong token is 401 too", async () => {
    const r = await call("/api/product/v1/items/RF-30-CHAR", { token: "not-a-token" });
    expect(r.status).toBe(401);
    expect(await j(r)).toMatchObject({ code: "UNAUTHORIZED", message: "The access token is not valid." });
  });

  it("the sandbox's key works as the Bearer token (what Connect's curl does)", async () => {
    const r = await call("/api/product/v1/items/RF-30-CHAR");
    expect(r.status).toBe(200);
  });

  it("an HTTP Basic header is no way to call the API, only the token endpoint", async () => {
    const r = await fetch(`${base()}/api/product/v1/items/RF-30-CHAR`, { headers: { authorization: `Basic ${Buffer.from(`client:${KEY}`).toString("base64")}` } });
    expect(r.status).toBe(401);
    expect((await j(r)).code).toBe("UNAUTHORIZED");
  });

  it("an unknown route is a 404 in ABC's shape and says so in Activity", async () => {
    const r = await call("/api/nothing/v1/here");
    expect(r.status).toBe(404);
    expect(await j(r)).toMatchObject({ code: "NOT_FOUND", message: "No resource at GET /api/nothing/v1/here" });
    expect(rows().find((x) => x.path === "/api/nothing/v1/here")!.attention).toBe(true);
  });
});

describe("OAuth client credentials", () => {
  const tokenRequest = (fields: Record<string, string>, headers: Record<string, string> = {}, path = "/oauth2/token") =>
    fetch(`${base()}${path}`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", ...headers }, body: new URLSearchParams(fields) });

  it("answers with a Bearer token, and the token works on the API", async () => {
    const r = await tokenRequest({ grant_type: "client_credentials", client_id: "maple-crew-app", client_secret: KEY });
    expect(r.status).toBe(200);
    expect(r.headers.get("cache-control")).toBe("no-store");
    const t = await j(r);
    expect(t).toEqual({ token_type: "Bearer", expires_in: 3600, access_token: expect.stringMatching(/^abc\.lkt_/), scope: "location.read product.read pricing.read order.read order.write account.read" });
    expect(JSON.stringify(t)).not.toContain(KEY);
    const item = await call("/api/product/v1/items/RF-30-CHAR", { token: t.access_token });
    expect(item.status).toBe(200);
    expect(rows().find((x) => x.path === "/oauth2/token")!.sentence).toBe("Gave your app an ABC Supply access token (good for 1 hour)");
  });

  it("takes the client id and secret in an HTTP Basic header, or a JSON body, and other token paths", async () => {
    const basic = await tokenRequest({ grant_type: "client_credentials" }, { authorization: `Basic ${Buffer.from(`my-client:${KEY}`).toString("base64")}` });
    expect(basic.status).toBe(200);
    expect((await j(basic)).access_token).toMatch(/^abc\./);
    const asJson = await fetch(`${base()}/oauth2/token`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ grant_type: "client_credentials", client_id: "x", client_secret: KEY }) });
    expect(asJson.status).toBe(200);
    for (const p of ["/oauth2/v1/token", "/oauth2/default/v1/token"]) {
      expect((await tokenRequest({ grant_type: "client_credentials", client_id: "x", client_secret: KEY }, {}, p)).status).toBe(200);
    }
  });

  it("answers in OAuth's own shape for a wrong secret, a wrong grant, a missing grant, a bad scope", async () => {
    const wrong = await tokenRequest({ grant_type: "client_credentials", client_id: srv.sandbox.publicKey, client_secret: "nope" });
    expect(wrong.status).toBe(401);
    expect(await j(wrong)).toEqual({ error: "invalid_client", error_description: "Client authentication failed. Either the client or the client credentials are invalid." });
    const wrongBasic = await tokenRequest({ grant_type: "client_credentials" }, { authorization: `Basic ${Buffer.from("x:wrongsecret").toString("base64")}` });
    expect(wrongBasic.status).toBe(401);
    expect((await j(wrongBasic)).error).toBe("invalid_client");
    const grant = await tokenRequest({ grant_type: "password", client_id: "x", client_secret: KEY });
    expect(grant.status).toBe(400);
    expect((await j(grant)).error).toBe("unsupported_grant_type");
    const none = await tokenRequest({ client_id: "x", client_secret: KEY });
    expect((await j(none))).toMatchObject({ error: "invalid_request" });
    const scope = await tokenRequest({ grant_type: "client_credentials", client_id: "x", client_secret: KEY, scope: "product.read admin.all" });
    expect((await j(scope))).toMatchObject({ error: "invalid_scope" });
    // a refused request in the right sandbox shows in Activity with the reason
    const row = rows().find((x) => x.sentence === "ABC Supply refused a token request: the client secret was wrong")!;
    expect(row.attention).toBe(true);
    expect(row.detail.whyFailed).toMatchObject({ linkLabel: "See Connect", to: "/services/abc-supply" });
  });

  it("a token carries the scopes it asked for, and a call that needs another is a 403", async () => {
    const t = await j(await tokenRequest({ grant_type: "client_credentials", client_id: "x", client_secret: KEY, scope: "product.read" }));
    expect(t.scope).toBe("product.read");
    expect((await call("/api/product/v1/items/RF-30-CHAR", { token: t.access_token })).status).toBe(200);
    const denied = await call("/api/order/v2/orders", { token: t.access_token });
    expect(denied.status).toBe(403);
    expect(await j(denied)).toMatchObject({ code: "FORBIDDEN", message: "The access token does not have the order.read scope.", errors: [{ field: "scope", message: "order.read is required" }] });
  });

  it("a token expires after an hour", async () => {
    const t = await j(await tokenRequest({ grant_type: "client_credentials", client_id: "x", client_secret: KEY }));
    const r = await atTime(61 * 60_000, () => call("/api/product/v1/items/RF-30-CHAR", { token: t.access_token }));
    expect(r.status).toBe(401);
    expect((await j(r)).message).toContain("expired");
  });
});

describe("products", () => {
  it("GET /items/RF-30-CHAR: units with their conversions, price, stock at every branch", async () => {
    const r = await call("/api/product/v1/items/RF-30-CHAR");
    const item = await j(r);
    expect(item).toMatchObject({ itemNumber: "RF-30-CHAR", itemDescription: "Architectural shingles, 30-year, Charcoal", supplierName: "Ridgeline Roofing Products", hierarchy: { productGroup: { name: "Roofing", category: { name: "Shingles" } } }, color: { name: "Charcoal" }, status: "Active", uom: "BDL", unitPrice: 38.5, available: 240 });
    expect(item.uoms).toEqual([
      { code: "BDL", name: "Bundle", description: "Stocking", conversion: { quantity: 1, uom: "BDL" } },
      { code: "SQ", name: "Square (100 sq ft)", description: "Estimate", conversion: { quantity: 3, uom: "BDL" } },
      { code: "PLT", name: "Pallet", description: "Estimate", conversion: { quantity: 42, uom: "BDL" } },
    ]);
    expect(item.description).toBeUndefined();
    expect(item.branchAvailability).toHaveLength(6);
    expect(item.branchAvailability[0]).toEqual({ branchNumber: "1124", branchName: "Springfield", uom: "BDL", available: 240, status: "InStock" });
    // (rows made while the clock was moved sort ahead of the rest, so pick the successful read)
    expect(rows().find((x) => x.path === "/api/product/v1/items/RF-30-CHAR" && x.httpStatus === 200)!.sentence).toBe("Looked up item RF-30-CHAR: Architectural shingles, 30-year, Charcoal");
  });

  it("finds an item whatever the case, limits stock to one branch, and shows out-of-stock and not-stocked", async () => {
    const one = await j(await call("/api/product/v1/items/rf-30-bark?branchNumber=1160"));
    expect(one.itemNumber).toBe("RF-30-BARK");
    expect(one.branchAvailability).toEqual([{ branchNumber: "1160", branchName: "Lima", uom: "BDL", available: 0, status: "OutOfStock" }]);
    const slate = await j(await call("/api/product/v1/items/RF-50-SLATE?branchNumber=1160"));
    expect(slate.branchAvailability[0]).toMatchObject({ available: 0, status: "NotStocked" });
    const low = await j(await call("/api/product/v1/items/RF-IW-HT?branchNumber=1124"));
    expect(low.branchAvailability[0]).toMatchObject({ available: 22, status: "LowStock" });
    const badBranch = await call("/api/product/v1/items/RF-30-CHAR?branchNumber=9999");
    expect(badBranch.status).toBe(404);
  });

  it("an unknown item is a 404 with the field named, and the row says why", async () => {
    const r = await call("/api/product/v1/items/RF-NOPE");
    expect(r.status).toBe(404);
    expect(await j(r)).toEqual({ code: "NOT_FOUND", message: "Item RF-NOPE was not found", errors: [{ field: "itemNumber", message: "Item RF-NOPE was not found" }] });
    const row = rows().find((x) => x.path.endsWith("RF-NOPE"))!;
    expect(row.attention).toBe(true);
    expect(row.detail.whyFailed).toMatchObject({ linkLabel: "See Saved data", to: "/services/abc-supply" });
  });

  it("searches the catalogue, filters by family, and pages", async () => {
    const ridge = await j(await call("/api/product/v1/items?search=ridge"));
    expect(ridge.items.map((i: any) => i.itemNumber).sort()).toEqual(["RF-RC-CHAR", "RF-RC-GRY", "RF-VT-RIDGE"]);
    expect(ridge).toMatchObject({ pageNumber: 1, pageSize: 25, totalItems: 3, totalPages: 1 });
    expect(ridge.items[0].branchAvailability).toBeUndefined();
    const shingles = await j(await call("/api/product/v1/items?family=Shingles&pageSize=4"));
    expect(shingles).toMatchObject({ pageSize: 4, totalItems: 6, totalPages: 2 });
    const second = await j(await call("/api/product/v1/items?family=Shingles&pageSize=4&pageNumber=2"));
    expect(second.items).toHaveLength(2);
    const multi = await j(await call("/api/product/v1/items?search=ice%20water"));
    expect(multi.items.map((i: any) => i.itemNumber).sort()).toEqual(["RF-IW-36", "RF-IW-HT"]);
    const all = await j(await call("/api/product/v1/items?pageSize=100"));
    expect(all.totalItems).toBeGreaterThanOrEqual(25);
    const withBranch = await j(await call("/api/product/v1/items?search=nails&branchNumber=1130"));
    expect(withBranch.items[0].branchAvailability).toHaveLength(1);
    const bad = await call("/api/product/v1/items?pageSize=500");
    expect(bad.status).toBe(400);
    expect(await j(bad)).toMatchObject({ code: "BAD_REQUEST", message: "Request validation failed", errors: [{ field: "pageSize", message: "must be a whole number from 1 to 100" }] });
    expect(rows().find((x) => x.path.startsWith("/api/product/v1/items?search=ridge"))!.sentence).toBe("Searched ABC Supply items for \u201cridge\u201d (3 items found)");
  });
});

describe("branches", () => {
  it("lists the branches, and puts the nearest first for a postal code", async () => {
    const all = await j(await call("/api/location/v1/branches"));
    expect(all.branches).toHaveLength(6);
    expect(all.branches[0]).toEqual({
      branchNumber: "1124",
      name: "ABC Supply Springfield",
      address: { addressLine1: "2150 Industrial Dr", city: "Springfield", state: "OH", postalCode: "45505", country: "US" },
      phone: "(937) 555-0124",
      hours: expect.any(String),
      latitude: expect.any(Number),
      longitude: expect.any(Number),
    });
    const near = await j(await call("/api/location/v1/branches?postalCode=45502&pageSize=3"));
    expect(near.branches.map((b: any) => b.name)).toEqual(["ABC Supply Springfield", "ABC Supply Dayton", "ABC Supply Cincinnati"]);
    const columbus = await j(await call("/api/location/v1/branches?postalCode=43215"));
    expect(columbus.branches[0].name).toMatch(/Columbus/);
    expect((await call("/api/location/v1/branches?postalCode=abc")).status).toBe(400);
    expect(rows().find((x) => x.path.includes("postalCode=45502"))!.sentence).toBe("Found the ABC Supply branches nearest 45502 (Springfield first)");
  });

  it("looks one up, and a missing one is a 404", async () => {
    expect((await j(await call("/api/location/v1/branches/1160"))).name).toBe("ABC Supply Lima");
    const r = await call("/api/location/v1/branches/0000");
    expect(r.status).toBe(404);
    expect((await j(r)).code).toBe("NOT_FOUND");
  });
});

describe("pricing", () => {
  const price = (body: Record<string, unknown>) => call("/api/pricing/v2/prices", { method: "POST", json: body });

  it("prices a line for a branch, per unit of measure, and says so in plain words", async () => {
    const r = await price({ requestId: "req-1", shipToNumber: "7654321-001", branchNumber: "1124", lines: [{ id: "a", itemNumber: "RF-30-CHAR", quantity: 12, uom: "BDL" }] });
    expect(r.status).toBe(200);
    const body = await j(r);
    expect(body).toMatchObject({ requestId: "req-1", branchNumber: "1124", shipToNumber: "7654321-001" });
    expect(body.lines).toEqual([{ id: "a", itemNumber: "RF-30-CHAR", quantity: 12, uom: "BDL", unitPrice: 38.5, extendedPrice: 462, status: { code: "OK", message: "Priced Successfully" } }]);
    expect(rows().find((x) => x.method === "POST" && x.path === "/api/pricing/v2/prices")!.sentence).toBe("Looked up price for RF-30-CHAR at Springfield branch");
  });

  it("converts units: a Square of shingles is 3 bundles, a Square of a 10-square roll is 0.1 roll", async () => {
    const body = await j(await price({ branchNumber: "1124", lines: [{ itemNumber: "RF-30-CHAR", quantity: 10, uom: "SQ" }, { itemNumber: "RF-UL-SYN", quantity: 20, uom: "SQ" }, { itemNumber: "RF-30-CHAR", quantity: 1, uom: "PLT" }] }));
    expect(body.lines.map((l: any) => [l.unitPrice, l.extendedPrice])).toEqual([[115.5, 1155], [9.6, 192], [1617, 1617]]);
    expect(body.lines.map((l: any) => l.id)).toEqual(["1", "2", "3"]);
  });

  it("prices differ by branch", async () => {
    const dayton = await j(await price({ branchNumber: "1130", lines: [{ itemNumber: "RF-30-CHAR", quantity: 1, uom: "BDL" }] }));
    expect(dayton.lines[0].unitPrice).toBe(39.27);
    const lima = await j(await price({ branchNumber: "1160", lines: [{ itemNumber: "RF-30-CHAR", quantity: 1, uom: "BDL" }] }));
    expect(lima.lines[0].unitPrice).toBe(38.12);
  });

  it("a line that can't be priced is an Error with a reason, and the rest are still answered", async () => {
    const body = await j(
      await price({
        branchNumber: "1160",
        lines: [
          { itemNumber: "RF-30-CHAR", quantity: 1, uom: "BDL" },
          { itemNumber: "RF-NOPE", quantity: 1, uom: "BDL" },
          { itemNumber: "RF-30-CHAR", quantity: 1, uom: "ROLL" },
          { itemNumber: "RF-50-SLATE", quantity: 1, uom: "BDL" },
          { itemNumber: "RF-30-CHAR", quantity: 0, uom: "BDL" },
        ],
      }),
    );
    expect(body.lines.map((l: any) => l.status.code)).toEqual(["OK", "Error", "Error", "Error", "Error"]);
    expect(body.lines[1]).toMatchObject({ unitPrice: null, extendedPrice: null, status: { message: "Item RF-NOPE was not found" } });
    expect(body.lines[2].status.message).toBe("Unit of measure ROLL is not available for RF-30-CHAR. Use BDL, SQ, PLT.");
    expect(body.lines[3].status.message).toBe("Item RF-50-SLATE is not stocked at the Lima branch");
    expect(body.lines[4].status.message).toBe("quantity must be greater than 0");
    expect(rows().find((x) => x.sentence.startsWith("Looked up prices for 5 items at Lima branch"))!.sentence).toContain("(4 not available)");
  });

  it("refuses a request that doesn't validate, listing every problem", async () => {
    const r = await price({});
    expect(r.status).toBe(400);
    expect(await j(r)).toEqual({ code: "BAD_REQUEST", message: "Request validation failed", errors: [{ field: "branchNumber", message: "is required" }, { field: "lines", message: "must contain at least one line" }] });
    const unknown = await price({ branchNumber: "9999", lines: [{ itemNumber: "RF-30-CHAR", quantity: 1, uom: "BDL" }] });
    expect((await j(unknown)).errors).toEqual([{ field: "branchNumber", message: "Branch 9999 was not found" }]);
    const notJson = await call("/api/pricing/v2/prices", { method: "POST", body: "not json", headers: { "content-type": "application/json" } });
    expect(notJson.status).toBe(400);
    expect((await j(notJson)).errors).toEqual([{ field: "body", message: "is not valid JSON" }]);
    const refused = rows().filter((x) => x.sentence === "ABC Supply turned down a price request");
    expect(refused.length).toBeGreaterThanOrEqual(2);
    expect(refused.some((x) => x.detail.whyFailed!.text.includes("branchNumber is required"))).toBe(true);
    expect(refused.every((x) => x.attention)).toBe(true);
  });
});

describe("orders", () => {
  it("places an order: 201, status Received, lines priced, totals, and a Location", async () => {
    const r = await call("/api/order/v2/orders", { method: "POST", json: order() });
    expect(r.status).toBe(201);
    const o = await j(r);
    expect(o).toMatchObject({ status: "Received", purchaseOrder: "PO-1043", branchNumber: "1124", branchName: "Springfield", deliveryService: "Delivery", requestedDate: day(2), scheduledDate: null, shipTo: { ...SHIP, addressLine2: null }, comments: null });
    expect(o.orderNumber).toMatch(/^1124\d{6}$/);
    expect(r.headers.get("location")).toBe(`${base()}/api/order/v2/orders/${o.orderNumber}`);
    expect(o.lines).toEqual([
      { id: "1", itemNumber: "RF-30-CHAR", description: "Architectural shingles, 30-year, Charcoal", quantity: 30, uom: "BDL", unitPrice: 38.5, extendedPrice: 1155, status: "Valid" },
      { id: "2", itemNumber: "RF-UL-SYN", description: "Synthetic roofing underlayment, 10-square roll", quantity: 2, uom: "RL", unitPrice: 96, extendedPrice: 192, status: "Valid" },
    ]);
    expect(o.totals).toEqual({ subtotal: 1347, tax: 97.66, total: 1444.66 });
    expect(o.statusHistory).toEqual([{ status: "Received", date: o.createdDate }]);
    expect(rows().find((x) => x.method === "POST" && x.path === "/api/order/v2/orders" && x.sentence.includes("PO-1043"))!.sentence).toBe("Placed a delivery order PO-1043 from Springfield (2 lines, $1,444.66)");
  });

  it("a pickup needs no address", async () => {
    const o = await place({ deliveryService: "Pickup", shipTo: undefined, purchaseOrder: "PICK-1", comments: "Back door" });
    expect(o).toMatchObject({ status: "Received", deliveryService: "Pickup", shipTo: null, comments: "Back door" });
    expect(rows().find((x) => x.sentence.startsWith("Placed a pickup order PICK-1"))).toBeTruthy();
  });

  it("checks the order, listing every problem with its field", async () => {
    const r = await call("/api/order/v2/orders", {
      method: "POST",
      json: { purchaseOrder: "x".repeat(26), deliveryService: "Courier", requestedDate: "2020-01-01", lines: [{ itemNumber: "RF-NOPE", quantity: 1, uom: "BDL" }, { itemNumber: "RF-30-CHAR", quantity: -1, uom: "XX" }] },
    });
    expect(r.status).toBe(400);
    const body = await j(r);
    expect(body).toMatchObject({ code: "BAD_REQUEST", message: "Request validation failed" });
    expect(body.errors).toEqual(
      expect.arrayContaining([
        { field: "branchNumber", message: "is required" },
        { field: "purchaseOrder", message: "must be 25 characters or fewer" },
        { field: "deliveryService", message: "must be Delivery or Pickup" },
        { field: "requestedDate", message: "must not be in the past" },
      ]),
    );
    const detail = async (extra: Record<string, unknown>) => (await j(await call("/api/order/v2/orders", { method: "POST", json: order(extra) }))).errors;
    expect(await detail({ shipTo: undefined })).toEqual([{ field: "shipTo", message: "is required for a Delivery" }]);
    expect(await detail({ shipTo: { addressLine1: "1 Main", city: "X", state: "Ohio", postalCode: "4" } })).toEqual([{ field: "shipTo.state", message: "must be a 2-letter state code" }, { field: "shipTo.postalCode", message: "must be a 5-digit ZIP or ZIP+4" }]);
    expect(await detail({ lines: [{ itemNumber: "RF-NOPE", quantity: 1, uom: "BDL" }, { itemNumber: "RF-30-CHAR", quantity: -1, uom: "XX" }, { itemNumber: "RF-50-SLATE", quantity: 1, uom: "BDL" }], branchNumber: "1160" })).toEqual([
      { field: "lines[0].itemNumber", message: "Item RF-NOPE was not found" },
      { field: "lines[1].uom", message: "Unit of measure XX is not available for RF-30-CHAR. Use BDL, SQ, PLT." },
      { field: "lines[1].quantity", message: "must be greater than 0" },
      { field: "lines[2].itemNumber", message: "Item RF-50-SLATE is not stocked at the Lima branch" },
    ]);
    expect(await detail({ lines: [] })).toEqual([{ field: "lines", message: "must contain at least one line" }]);
    expect(await detail({ branchNumber: "9999" })).toEqual([{ field: "branchNumber", message: "Branch 9999 was not found" }, { field: "lines", message: "can't be checked until branchNumber is valid" }]);
    expect(rows().find((x) => x.sentence === "ABC Supply turned down an order")!.attention).toBe(true);
  });

  it("a repeated requestId gives back the same order, not a second one", async () => {
    const first = await place({ requestId: "dup-1", purchaseOrder: "DUP-1" });
    const again = await call("/api/order/v2/orders", { method: "POST", json: order({ requestId: "dup-1", purchaseOrder: "DIFFERENT" }) });
    expect(again.status).toBe(200);
    const second = await j(again);
    expect(second.orderNumber).toBe(first.orderNumber);
    expect(second.purchaseOrder).toBe("DUP-1");
    const list = await j(await call("/api/order/v2/orders?purchaseOrder=DUP-1"));
    expect(list.totalItems).toBe(1);
  });

  it("reads an order by number, and a missing one is a 404", async () => {
    const o = await place({ purchaseOrder: "READ-1" });
    const got = await j(await call(`/api/order/v2/orders/${o.orderNumber}`));
    expect(got.orderNumber).toBe(o.orderNumber);
    expect(got.lines).toHaveLength(2);
    expect(rows().find((x) => x.path === `/api/order/v2/orders/${o.orderNumber}`)!.sentence).toBe(`Looked up order ${o.orderNumber} (PO READ-1): Received`);
    const r = await call("/api/order/v2/orders/1124999999");
    expect(r.status).toBe(404);
    expect(await j(r)).toEqual({ code: "NOT_FOUND", message: "Order 1124999999 was not found", errors: [{ field: "orderNumber", message: "Order 1124999999 was not found" }] });
  });

  it("lists newest first, filters, and pages", async () => {
    for (let i = 0; i < 3; i++) await place({ purchaseOrder: `LIST-${i}`, branchNumber: "1130" });
    const list = await j(await call("/api/order/v2/orders?branchNumber=1130&pageSize=2"));
    expect(list.orders.map((o: any) => o.purchaseOrder)).toEqual(["LIST-2", "LIST-1"]);
    expect(list).toMatchObject({ pageNumber: 1, pageSize: 2, totalItems: 3, totalPages: 2 });
    const next = await j(await call("/api/order/v2/orders?branchNumber=1130&pageSize=2&pageNumber=2"));
    expect(next.orders.map((o: any) => o.purchaseOrder)).toEqual(["LIST-0"]);
    expect((await j(await call("/api/order/v2/orders?purchaseOrder=LIST-1"))).orders).toHaveLength(1);
    expect((await j(await call("/api/order/v2/orders?status=delivered"))).orders).toEqual([]);
    expect((await call("/api/order/v2/orders?status=Shipped")).status).toBe(400);
    expect((await call("/api/order/v2/orders?deliveryService=Courier")).status).toBe(400);
  });

  it("changes an order while it is Received, repricing the lines", async () => {
    const o = await place({ purchaseOrder: "CHG-1" });
    const r = await call(`/api/order/v2/orders/${o.orderNumber}`, { method: "PUT", json: { purchaseOrder: "CHG-1B", requestedDate: day(4), comments: "Gate code 4512", lines: [{ itemNumber: "RF-30-CHAR", quantity: 5, uom: "SQ" }] } });
    expect(r.status).toBe(200);
    const changed = await j(r);
    expect(changed).toMatchObject({ purchaseOrder: "CHG-1B", requestedDate: day(4), comments: "Gate code 4512", status: "Received", orderNumber: o.orderNumber });
    expect(changed.lines).toEqual([expect.objectContaining({ quantity: 5, uom: "SQ", unitPrice: 115.5, extendedPrice: 577.5 })]);
    expect(changed.totals.subtotal).toBe(577.5);
    expect(new Date(changed.lastModifiedDate).getTime()).toBeGreaterThanOrEqual(new Date(o.lastModifiedDate).getTime());
    // an invalid change is refused and leaves the order as it was
    const bad = await call(`/api/order/v2/orders/${o.orderNumber}`, { method: "PUT", json: { branchNumber: "1130", lines: [{ itemNumber: "RF-NOPE", quantity: 1, uom: "BDL" }] } });
    expect(bad.status).toBe(400);
    expect((await j(bad)).errors).toEqual([{ field: "branchNumber", message: "cannot be changed on an order" }, { field: "lines[0].itemNumber", message: "Item RF-NOPE was not found" }]);
    expect((await j(await call(`/api/order/v2/orders/${o.orderNumber}`))).purchaseOrder).toBe("CHG-1B");
    expect(rows().find((x) => x.method === "PUT" && x.path.endsWith(o.orderNumber) && x.httpStatus === 200)!.sentence).toBe(`Changed order ${o.orderNumber} (PO CHG-1B) (1 line, $619.37)`);
  });

  it("cancels an order while it is Received, and not twice", async () => {
    const o = await place({ purchaseOrder: "CXL-1" });
    const r = await call(`/api/order/v2/orders/${o.orderNumber}`, { method: "DELETE" });
    expect(r.status).toBe(200);
    const done = await j(r);
    expect(done.status).toBe("Cancelled");
    expect(done.statusHistory.map((h: any) => h.status)).toEqual(["Received", "Cancelled"]);
    expect(rows().find((x) => x.method === "DELETE" && x.path.endsWith(o.orderNumber))!.sentence).toBe(`Cancelled order ${o.orderNumber} (PO CXL-1)`);
    const again = await call(`/api/order/v2/orders/${o.orderNumber}`, { method: "DELETE" });
    expect(again.status).toBe(409);
    expect(await j(again)).toEqual({ code: "CONFLICT", message: `Order ${o.orderNumber} is already Cancelled`, errors: [{ field: "status", message: "Order is Cancelled" }] });
    // a cancelled order never moves on by itself
    await atTime(30 * 60_000, async () => expect((await j(await call(`/api/order/v2/orders/${o.orderNumber}`))).status).toBe("Cancelled"));
  });

  it("moves on by itself: Confirmed after 2 minutes, Scheduled after 6, Delivered after 20, caught up on the next request", async () => {
    const o = await place({ purchaseOrder: "TIME-1" });
    const at = (ms: number) => atTime(ms, async () => j(await call(`/api/order/v2/orders/${o.orderNumber}`)));
    expect((await at(60_000)).status).toBe("Received");
    expect((await at(3 * 60_000)).status).toBe("Confirmed");
    const scheduled = await at(7 * 60_000);
    expect(scheduled).toMatchObject({ status: "Scheduled", scheduledDate: day(2) });
    const delivered = await at(21 * 60_000);
    expect(delivered.status).toBe("Delivered");
    expect(delivered.statusHistory.map((h: any) => h.status)).toEqual(["Received", "Confirmed", "Scheduled", "Delivered"]);
    const times = delivered.statusHistory.map((h: any) => Date.parse(h.date));
    expect(times[1]! - times[0]!).toBe(120_000);
    expect(times[3]! - times[0]!).toBe(1_200_000);
  });

  it("a Confirmed order can no longer be changed or cancelled (409, with the reason)", async () => {
    const o = await place({ purchaseOrder: "LATE-1" });
    await atTime(3 * 60_000, async () => {
      const put = await call(`/api/order/v2/orders/${o.orderNumber}`, { method: "PUT", json: { comments: "too late" } });
      expect(put.status).toBe(409);
      const body = await j(put);
      expect(body).toMatchObject({ code: "CONFLICT", errors: [{ field: "status", message: "Order is Confirmed" }] });
      expect(body.message).toBe(`Order ${o.orderNumber} can no longer be changed because it is Confirmed. Only a Received order can be changed.`);
      const del = await call(`/api/order/v2/orders/${o.orderNumber}`, { method: "DELETE" });
      expect(del.status).toBe(409);
      expect((await j(del)).message).toContain("can no longer be cancelled because it is Confirmed");
    });
    const row = rows().find((x) => x.sentence === `ABC Supply wouldn't let order ${o.orderNumber} (PO LATE-1) be changed`)!;
    expect(row.attention).toBe(true);
    expect(row.detail.whyFailed!.text).toContain("It is Confirmed");
  });
});

describe("Make something happen", () => {
  it("\"An order is delivered\" delivers the newest order that is on its way, through every step", async () => {
    expect(trigger("order.delivered").label).toBe("An order is delivered");
    const o = await place({ purchaseOrder: "TRIG-1" });
    const hint = srv.core.withLk(srv.sandbox.id, "abc-supply", (lk) => trigger("order.delivered").hint(lk));
    expect(hint).toBe(`ABC Supply\u2009\u00b7\u2009order ${o.orderNumber} (PO TRIG-1), Received`);
    const result = await run("order.delivered");
    expect(result.message).toContain("is now Delivered (it was Received)");
    const got = await j(await call(`/api/order/v2/orders/${o.orderNumber}`));
    expect(got.status).toBe("Delivered");
    expect(got.statusHistory.map((h: any) => h.status)).toEqual(["Received", "Confirmed", "Scheduled", "Delivered"]);
    expect((await run("order.delivered", { order: "TRIG-1" })).message).toContain("can't be delivered");
    expect((await run("order.delivered", { order: "nope" })).message).toBe("There is no order nope.");
    // and it can no longer be changed
    expect((await call(`/api/order/v2/orders/${o.orderNumber}`, { method: "DELETE" })).status).toBe(409);
  });

  it("\"An order moves to its next step\" goes one step at a time", async () => {
    const o = await place({ purchaseOrder: "TRIG-2" });
    expect((await run("order.advance", { order: o.orderNumber })).message).toContain("from Received to Confirmed");
    expect((await run("order.advance", { order: "TRIG-2" })).message).toContain("from Confirmed to Scheduled");
    expect((await j(await call(`/api/order/v2/orders/${o.orderNumber}`))).status).toBe("Scheduled");
    expect((await run("order.advance", { order: "TRIG-2" })).message).toContain("from Scheduled to Delivered");
    expect((await run("order.advance", { order: "TRIG-2" })).message).toContain("can't move on");
  });

  it("\"A price changes\" raises what the price lookup answers, and orders already placed keep theirs", async () => {
    expect(trigger("price.change").label).toBe("A price changes");
    const before = await place({ purchaseOrder: "PRICE-BEFORE", lines: [{ itemNumber: "RF-30-CHAR", quantity: 10, uom: "BDL" }] });
    expect(before.lines[0].unitPrice).toBe(38.5);
    const res = await run("price.change");
    expect(res.message).toContain("RF-30-CHAR now costs $40.04 a bundle at Springfield (was $38.50, up 4%)");
    const priced = await j(await call("/api/pricing/v2/prices", { method: "POST", json: { branchNumber: "1124", lines: [{ itemNumber: "RF-30-CHAR", quantity: 10, uom: "BDL" }, { itemNumber: "RF-30-WTHW", quantity: 10, uom: "BDL" }] } }));
    expect(priced.lines.map((l: any) => l.unitPrice)).toEqual([40.04, 38.5]); // only the item that changed
    expect((await j(await call("/api/product/v1/items/RF-30-CHAR"))).unitPrice).toBe(40.04);
    expect((await j(await call(`/api/order/v2/orders/${before.orderNumber}`))).lines[0].unitPrice).toBe(38.5);
    const after = await place({ purchaseOrder: "PRICE-AFTER", lines: [{ itemNumber: "RF-30-CHAR", quantity: 10, uom: "BDL" }] });
    expect(after.lines[0].unitPrice).toBe(40.04);
    // parameters: another item, a drop
    expect((await run("price.change", { item: "RF-UL-SYN", percent: "-10" })).message).toContain("RF-UL-SYN now costs $86.40 a RL at Springfield (was $96.00, down 10%)");
    expect((await run("price.change", { item: "RF-NOPE" })).message).toBe("There is no item RF-NOPE.");
    expect((await run("price.change", { percent: "abc" })).message).toContain("between -90 and 500");
    const cols = srv.core.withLk(srv.sandbox.id, "abc-supply", (lk) => srv.core.apps.get("abc-supply")!.data!.collections(lk));
    expect(cols.find((c) => c.id === "prices")!.records.map((r) => r.primary)).toEqual(["RF-UL-SYN", "RF-30-CHAR"]);
    // put the price back for the tests that follow
    srv.core.withLk(srv.sandbox.id, "abc-supply", (lk) => void (lk.state.priceIndex = {}));
  });

  it("says when no order is on its way", async () => {
    const fresh = srv.core.createSandbox({ name: "abc-none" });
    srv.core.store.setAppEnabled(fresh.id, "abc-supply", true);
    expect((await run("order.delivered", {}, fresh.id)).message).toContain("No order is on its way");
    expect(srv.core.withLk(fresh.id, "abc-supply", (lk) => trigger("order.delivered").hint(lk))).toBe("ABC Supply\u2009\u00b7\u2009no order is on its way");
  });
});

describe("busy spring week", () => {
  it("fills the contractor's orders in every stage, and the saved-data tab reads them", async () => {
    const sb = srv.core.createSandbox({ name: "abc-busy" });
    srv.core.store.setAppEnabled(sb.id, "abc-supply", true);
    srv.core.store.setActiveSeed(sb.id, "busy-spring-week");
    const get = async (path: string) => j(await fetch(`${base()}${path}`, { headers: { authorization: `Bearer ${sb.secretKey}` } }));
    const list = await get("/api/order/v2/orders");
    expect(list.totalItems).toBe(6);
    expect(list.orders.map((o: any) => [o.purchaseOrder, o.status])).toEqual([
      ["OL-0417", "Received"],
      ["HSB-0418", "Received"],
      ["PC-0416", "Confirmed"],
      ["DW-0415", "Scheduled"],
      ["SV-0409", "Cancelled"],
      ["MR-HOA-0412", "Delivered"],
    ]);
    const delivered = list.orders.find((o: any) => o.status === "Delivered");
    expect(delivered.lines).toHaveLength(6);
    expect(delivered.statusHistory.map((h: any) => h.status)).toEqual(["Received", "Confirmed", "Scheduled", "Delivered"]);
    expect(delivered.shipTo.name).toBe("Maple Ridge HOA");
    expect((await get("/api/order/v2/orders?status=Received")).totalItems).toBe(2);
    expect(list.orders.find((o: any) => o.deliveryService === "Pickup").shipTo).toBeNull();
    // the orders that are Received stay Received (they are meant to be changed), and can be
    const received = list.orders.find((o: any) => o.purchaseOrder === "OL-0417");
    const put = await fetch(`${base()}/api/order/v2/orders/${received.orderNumber}`, { method: "PUT", headers: { authorization: `Bearer ${sb.secretKey}`, "content-type": "application/json" }, body: JSON.stringify({ comments: "Call on arrival" }) });
    expect(put.status).toBe(200);
    // new orders carry on the numbering
    const placed = await (await fetch(`${base()}/api/order/v2/orders`, { method: "POST", headers: { authorization: `Bearer ${sb.secretKey}`, "content-type": "application/json" }, body: JSON.stringify(order()) })).json();
    expect((placed as any).orderNumber).toBe("1124000417");

    const cols = srv.core.withLk(sb.id, "abc-supply", (lk) => srv.core.apps.get("abc-supply")!.data!.collections(lk));
    expect(cols.map((c) => [c.id, c.records.length])).toEqual([["orders", 7], ["branches", 6], ["prices", 0]]);
    expect(cols[0]!.records.map((r) => r.meta)).toContain("Delivered");
    expect(cols[0]!.records.find((r) => r.primary === "PO MR-HOA-0412")).toMatchObject({ meta: "Delivered", tone: "ok" });
    // repeatable: a second sandbox with the seed has the same orders
    const sb2 = srv.core.createSandbox({ name: "abc-busy-2" });
    srv.core.store.setAppEnabled(sb2.id, "abc-supply", true);
    srv.core.store.setActiveSeed(sb2.id, "busy-spring-week");
    const again = srv.core.withLk(sb2.id, "abc-supply", (lk) => srv.core.apps.get("abc-supply")!.data!.collections(lk));
    expect(again[0]!.records.map((r) => [r.id, r.meta])).toEqual(cols[0]!.records.slice(1).map((r) => [r.id, r.meta]));
  });
});

describe("Break things", () => {
  it("Errors answers in ABC's shape for the status chosen, and the token endpoint in OAuth's", async () => {
    srv.core.setBehavior(srv.sandbox.id, "abc-supply", { mode: "errors", errorStatus: 503 });
    const r = await call("/api/product/v1/items/RF-30-CHAR");
    expect(r.status).toBe(503);
    expect(await j(r)).toEqual({ code: "SERVICE_UNAVAILABLE", message: "ABC Supply could not complete the request. Try again shortly.", errors: [] });
    const row = rows().find((x) => x.httpStatus === 503)!;
    expect(row.detail.whyFailed?.linkLabel).toBe("Change in Break things");
    srv.core.setBehavior(srv.sandbox.id, "abc-supply", { mode: "errors", errorStatus: 429 });
    const limited = await call("/api/product/v1/items/RF-30-CHAR");
    expect(limited.status).toBe(429);
    expect(limited.headers.get("retry-after")).toBe("5");
    expect((await j(limited)).code).toBe("TOO_MANY_REQUESTS");
    srv.core.setBehavior(srv.sandbox.id, "abc-supply", { mode: "errors", errorStatus: 401 });
    const tok = await fetch(`${base()}/oauth2/token`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ grant_type: "client_credentials", client_id: "x", client_secret: KEY }) });
    expect(tok.status).toBe(401);
    expect((await j(tok)).error).toBe("invalid_client");
    srv.core.setBehavior(srv.sandbox.id, "abc-supply", { mode: "normal" });
  });

  it("Down drops the connection, and Normal brings it back", async () => {
    srv.core.setBehavior(srv.sandbox.id, "abc-supply", { mode: "down" });
    await expect(call("/api/product/v1/items/RF-30-CHAR")).rejects.toThrow();
    srv.core.setBehavior(srv.sandbox.id, "abc-supply", { mode: "normal" });
    expect((await call("/api/product/v1/items/RF-30-CHAR")).status).toBe(200);
  });

  it("Slow still answers, and the row shows the time (a slow price lookup, as in the dashboard's sample)", async () => {
    srv.core.setBehavior(srv.sandbox.id, "abc-supply", { mode: "slow", delaySec: 0.2 });
    const t = Date.now();
    expect((await call("/api/product/v1/items/RF-RC-GRY")).status).toBe(200);
    expect(Date.now() - t).toBeGreaterThanOrEqual(190);
    expect(rows().find((x) => x.path.endsWith("RF-RC-GRY"))!.status.tone).toBe("warn");
    srv.core.setBehavior(srv.sandbox.id, "abc-supply", { mode: "normal" });
  });
});

describe("secrets", () => {
  it("the key never appears in what Activity keeps, or in a token answer", async () => {
    await fetch(`${base()}/oauth2/token`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ grant_type: "client_credentials", client_id: "x", client_secret: KEY }) });
    await call("/api/pricing/v2/prices", { method: "POST", json: { branchNumber: "1124", lines: [{ itemNumber: `note ${KEY}`, quantity: 1, uom: "BDL" }], requestId: KEY } });
    await call(`/api/product/v1/items/${KEY}`);
    const whsec = srv.core.store.webhookConfig(srv.sandbox.id, "abc-supply").secret;
    for (const r of rows()) {
      for (const field of [r.sentence, r.title, r.detail.sent, r.detail.answered]) {
        expect(field).not.toContain(KEY);
        expect(field).not.toContain(whsec);
      }
    }
    const state = JSON.stringify(srv.core.withLk(srv.sandbox.id, "abc-supply", (lk) => lk.state));
    expect(state).not.toContain(KEY);
  });
});

describe("the calls Crewtavo's client makes", () => {
  it("searches accounts and items, lists the usual items, and sends a picture", async () => {
    const accts = await j(await call("/api/account/v1/search/accounts", { method: "POST", json: { filters: [{ key: "accountType", condition: "equals", values: ["Ship-To"] }], pagination: { itemsPerPage: 100, pageNumber: 1 } } }));
    expect(accts.shipTos[0]).toMatchObject({ number: "7654321-001", status: "Active", billTo: { number: "7654321" }, branches: expect.arrayContaining([expect.objectContaining({ number: "1124", homeBranch: true })]) });
    const search = (filters: unknown[]) => call("/api/product/v1/search/items", { method: "POST", json: { filters, pagination: { itemsPerPage: 30, pageNumber: 1 } } }).then(j);
    const at = { key: "branchNumber", condition: "equals", values: ["1124"], joinCondition: null };
    const found = await search([{ key: "itemDescription", condition: "contains", values: ["Architectural shingles"], joinCondition: "and" }, at]);
    expect(found.items.length).toBe(3);
    expect(found.items[0]).toMatchObject({ itemNumber: "RF-30-CHAR", itemDescription: "Architectural shingles, 30-year, Charcoal", familyId: "RF-30", supplierName: "Ridgeline Roofing Products", status: "Active", color: { name: "Charcoal" } });
    expect(found.items[0].uoms[0]).toEqual({ code: "BDL", name: "Bundle", description: "Stocking", conversion: { quantity: 1, uom: "BDL" } });
    expect((await search([{ key: "productFamilyId", condition: "equals", values: ["RF-30"] }, at])).items).toHaveLength(3);
    expect((await search([{ key: "itemNumber", condition: "equals", values: ["RF-UL-SYN", "RF-IW-36"] }, at])).items).toHaveLength(2);
    // Lima doesn't carry the Slate designer shingle
    expect((await search([{ key: "itemNumber", condition: "equals", values: ["RF-50-SLATE"] }, { ...at, values: ["1160"] }])).items).toHaveLength(0);
    const freq = await j(await call("/api/product/v1/items/7654321/frequents?itemsPerPage=50&pageNumber=1&branchNumber=1124"));
    expect(freq.items[0]).toMatchObject({ itemNumber: "RF-30-CHAR", uom: "BDL - BUNDLE", isAvailableForBranch: true });
    expect(freq.items[0].count).toBeGreaterThanOrEqual(2);
    const recent = await j(await call("/api/product/v1/items/7654321/recents?itemsPerPage=50&pageNumber=1&branchNumber=1124"));
    expect(recent.items.every((i: any) => i.count < 2)).toBe(true);
    expect((await call("/api/product/v1/items/0000000/frequents")).status).toBe(404);
    const pic = await call(`/api/product/v1/items/${found.items[0].images[0].assetId}/images`);
    expect(pic.status).toBe(200);
    expect(pic.headers.get("content-type")).toBe("image/png");
    expect((await call("/api/product/v1/items/nope/images")).status).toBe(404);
  });

  it("walks Crewtavo's whole sequence: token with a Client ID and secret, accounts, item search, one item, its picture, its price", async () => {
    // As requestToken sends it: the sandbox auth server's path, Basic client_id:client_secret, the scopes in a form body.
    const tok = await fetch(`${base()}/oauth2/aus1vp07knpuqf6Xz0h8/v1/token`, {
      method: "POST",
      headers: { authorization: `Basic ${btoa(`0oa-any-client-id:${KEY}`)}`, "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
      body: new URLSearchParams({ grant_type: "client_credentials", scope: "account.read location.read product.read pricing.read" }),
    });
    expect(tok.status).toBe(200);
    const { access_token, expires_in } = await j(tok);
    expect(expires_in).toBeGreaterThan(0);
    const as = (path: string, json?: unknown) => call(path, { token: access_token, ...(json === undefined ? {} : { method: "POST", json }) });
    const accts = await j(await as("/api/account/v1/search/accounts", { filters: [{ key: "accountType", condition: "equals", values: ["Ship-To"] }], pagination: { itemsPerPage: 100, pageNumber: 1 } }));
    const ship = accts.shipTos[0];
    const home = ship.branches.find((b: any) => b.homeBranch).number;
    const found = await j(await as("/api/product/v1/search/items", { filters: [{ key: "itemDescription", condition: "contains", values: ["ice and water"], joinCondition: "and" }, { key: "branchNumber", condition: "equals", values: [home], joinCondition: null }], pagination: { itemsPerPage: 30, pageNumber: 1 } }));
    expect(found.items.map((i: any) => i.itemNumber)).toEqual(["RF-IW-36", "RF-IW-HT"]);
    const one = await j(await as(`/api/product/v1/items/RF-30-CHAR?embed=variations&familyItems=true`));
    expect(one).toMatchObject({ itemNumber: "RF-30-CHAR", itemDescription: "Architectural shingles, 30-year, Charcoal", familyId: "RF-30", familyName: "Architectural shingles, 30-year", supplierName: "Ridgeline Roofing Products", status: "Active", isDimensional: false, color: { name: "Charcoal" } });
    expect(one.uoms.find((u: any) => u.description === "Stocking").code).toBe("BDL");
    expect(one.familyItems.map((f: any) => f.itemNumber)).toEqual(["RF-30-CHAR", "RF-30-WTHW", "RF-30-BARK"]);
    expect(one.familyItems[1]).toEqual({ itemNumber: "RF-30-WTHW", itemDescription: "Architectural shingles, 30-year, Weathered Wood", color: { name: "Weathered Wood" } });
    const pic = await call(`/api/product/v1/items/${one.images[0].assetId}/images`, { token: access_token, headers: { accept: "image/png, image/*" } });
    expect(pic.status).toBe(200);
    expect(pic.headers.get("content-type")).toBe("image/png");
    const priced = await j(await as("/api/pricing/v2/prices", { requestId: "crewtavo-1", shipToNumber: ship.number, branchNumber: home, purpose: "estimating", lines: [{ id: "1", itemNumber: "RF-30-CHAR", quantity: 1, uom: "SQ" }] }));
    expect(priced.lines).toEqual([expect.objectContaining({ id: "1", unitPrice: 115.5, status: { code: "OK", message: "Priced Successfully" } })]);
  });
});
