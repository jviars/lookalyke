import crypto from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { RunningServer } from "../../src/index.js";
import { receiver, startTestServer, waitFor } from "../helpers.js";

/**
 * ABC Supply through plain fetch, the way a partner's code would call it, checked against the shapes ABC publishes in
 * its developer guide (apidocs.abcsupply.com): the OAuth grants on its authorization server paths, the Product,
 * Location, Pricing, Account, Order and Notification APIs, and the Order Update Event a registered webhook is sent.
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

/* An order as ABC's Place Orders example writes it. */
const SHIP_TO = {
  name: "Maple Ridge HOA",
  number: "7654321-001",
  address: { line1: "1200 Maple Ridge Dr", line2: "", line3: "", city: "Springfield", state: "OH", postal: "45503", country: "USA" },
  contacts: [
    { name: "Dana Reyes", functionCode: "SM", email: "dana@maplecrew.example", phones: [{ number: "", type: "", ext: "" }] },
    { name: "Sam Ortega", functionCode: "DC", email: "sam@maplecrew.example", phones: [{ number: "9375550188", type: "MOBILE", ext: "" }] },
  ],
};
const line = (id: string, itemNumber: string, value: number, uom: string, price = 1, extra: Record<string, unknown> = {}) => ({ id, itemNumber, itemDescription: `Item ${itemNumber}`, orderedQty: { value, uom }, unitPrice: { value: price, uom, instructions: "" }, ...extra });
let requests = 0;
const order = (extra: Record<string, unknown> = {}) => ({
  requestId: `req-${++requests}-${Date.now()}`,
  purchaseOrder: "PO-1043",
  branchNumber: "1124",
  deliveryService: "OTG",
  typeCode: "SO",
  dates: { deliveryRequestedFor: day(2) },
  currency: "USD",
  shipTo: SHIP_TO,
  lines: [line("1", "RF-30-CHAR", 30, "BD", 38.5), line("2", "RF-UL-SYN", 2, "RL", 96)],
  ...extra,
});
const send = (orders: unknown) => call("/api/order/v2/orders", { method: "POST", json: orders });
/** Places one order and gives back its confirmation number. */
const place = async (extra: Record<string, unknown> = {}): Promise<string> => (await j(await send([order(extra)]))).orders[0].confirmationNumber;
const byConfirmation = (conf: string, token?: string) => call(`/api/order/v2/orders?confirmationNumber=${conf}`, token ? { token } : {});
/** The branch takes the order up (the "next step" trigger), and the order is read back. */
const accept = async (conf: string) => {
  await run("order.advance", { order: conf });
  return j(await byConfirmation(conf));
};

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
  it("a request with no token is 401, and says how to send one", async () => {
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

  it("an unknown route is a 404 and says so in Activity", async () => {
    const r = await call("/api/nothing/v1/here");
    expect(r.status).toBe(404);
    expect(await j(r)).toMatchObject({ code: "NOT_FOUND", message: "No resource at GET /api/nothing/v1/here" });
    expect(rows().find((x) => x.path === "/api/nothing/v1/here")!.attention).toBe(true);
  });
});

const tokenRequest = (fields: Record<string, string>, headers: Record<string, string> = {}, path = "/oauth2/token") =>
  fetch(`${base()}${path}`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", ...headers }, body: new URLSearchParams(fields) });
const basic = () => ({ authorization: `Basic ${Buffer.from(`${srv.sandbox.publicKey}:${KEY}`).toString("base64")}` });
/** ABC's authorization server path, as its docs write it for the sandbox. */
const AUTH = "/oauth2/aus1vp07knpuqf6Xz0h8/v1";

describe("OAuth client credentials", () => {
  it("answers with a Bearer token good for 30 minutes, and the token works on the API", async () => {
    const r = await tokenRequest({ grant_type: "client_credentials", client_id: "maple-crew-app", client_secret: KEY });
    expect(r.status).toBe(200);
    expect(r.headers.get("cache-control")).toBe("no-store");
    const t = await j(r);
    // "Access tokens have a lifetime of 30 minutes."
    expect(t).toEqual({ token_type: "Bearer", expires_in: 1800, access_token: expect.stringMatching(/^abc\.lkt_/), scope: "location.read product.read account.read pricing.read order.read allOrder.read order.write notification.read notification.write invoice.read invoice.history.read" });
    expect(JSON.stringify(t)).not.toContain(KEY);
    const item = await call("/api/product/v1/items/RF-30-CHAR", { token: t.access_token });
    expect(item.status).toBe(200);
    expect(rows().find((x) => x.path === "/oauth2/token")!.sentence).toBe("Gave your app an ABC Supply access token (good for 30 minutes)");
  });

  it("takes the client id and secret in an HTTP Basic header, or a JSON body, and other token paths", async () => {
    const viaBasic = await tokenRequest({ grant_type: "client_credentials" }, { authorization: `Basic ${Buffer.from(`my-client:${KEY}`).toString("base64")}` });
    expect(viaBasic.status).toBe(200);
    expect((await j(viaBasic)).access_token).toMatch(/^abc\./);
    const asJson = await fetch(`${base()}/oauth2/token`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ grant_type: "client_credentials", client_id: "x", client_secret: KEY }) });
    expect(asJson.status).toBe(200);
    for (const p of ["/oauth2/v1/token", "/oauth2/default/v1/token", `${AUTH}/token`]) {
      expect((await tokenRequest({ grant_type: "client_credentials", client_id: "x", client_secret: KEY }, {}, p)).status).toBe(200);
    }
  });

  it("takes every scope ABC's authorization page lists, as its own example sends them", async () => {
    // the "Client Credentials for Individuals and Businesses" example, word for word (it names some scopes twice)
    const scope = "location.read product.read notification.read notification.write location.read product.read account.read pricing.read allOrder.read order.write notification.read notification.write invoice.read invoice.history.read";
    const r = await tokenRequest({ grant_type: "client_credentials", scope }, basic(), `${AUTH}/token`);
    expect(r.status).toBe(200);
    expect((await j(r)).scope).toBe("location.read product.read notification.read notification.write account.read pricing.read allOrder.read order.write invoice.read invoice.history.read");
    // the third-party aggregator example
    expect((await tokenRequest({ grant_type: "client_credentials", scope: "location.read product.read notification.read notification.write" }, basic())).status).toBe(200);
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
    expect(await j(grant)).toEqual({ error: "unsupported_grant_type", error_description: "The authorization grant type is not supported by the authorization server. Configured grant types: [authorization_code, refresh_token, client_credentials]." });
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
    const conf = await place({ purchaseOrder: "SCOPE-1" });
    const t = await j(await tokenRequest({ grant_type: "client_credentials", client_id: "x", client_secret: KEY, scope: "product.read" }));
    expect(t.scope).toBe("product.read");
    expect((await call("/api/product/v1/items/RF-30-CHAR", { token: t.access_token })).status).toBe(200);
    const denied = await byConfirmation(conf, t.access_token);
    expect(denied.status).toBe(403);
    expect(await j(denied)).toMatchObject({ code: "FORBIDDEN", message: "The access token does not have the order.read scope.", errors: [{ field: "scope", message: "order.read or allOrder.read is required" }] });
    expect((await send([order()]).then(() => call("/api/order/v2/orders", { method: "POST", json: [order()], token: t.access_token }))).status).toBe(403);
    // allOrder.read, the scope a contractor's own client gets, reads orders too
    const all = await j(await tokenRequest({ grant_type: "client_credentials", client_id: "x", client_secret: KEY, scope: "allOrder.read" }));
    expect((await byConfirmation(conf, all.access_token)).status).toBe(202);
  });

  it("a token expires after 30 minutes", async () => {
    const t = await j(await tokenRequest({ grant_type: "client_credentials", client_id: "x", client_secret: KEY }));
    expect((await atTime(29 * 60_000, () => call("/api/product/v1/items/RF-30-CHAR", { token: t.access_token }))).status).toBe(200);
    const r = await atTime(31 * 60_000, () => call("/api/product/v1/items/RF-30-CHAR", { token: t.access_token }));
    expect(r.status).toBe(401);
    expect((await j(r)).message).toContain("expired");
  });
});

describe("OAuth authorization code flow", () => {
  const SCOPE = "pricing.read order.read order.write product.read account.read location.read offline_access";
  const REDIRECT = "https://app.maplecrew.example/abc/callback";
  const link = (extra: Record<string, string> = {}) => `${base()}${AUTH}/authorize?${new URLSearchParams({ client_id: srv.sandbox.publicKey, response_type: "code", redirect_uri: REDIRECT, state: "st-123", scope: SCOPE, ...extra })}`;
  /** Opens the sign-in page, then presses "Continue" (or Cancel): the redirect the browser would follow. */
  async function signIn(extra: Record<string, string> = {}, person = "approve"): Promise<URL> {
    const page = await fetch(link(extra));
    expect(page.status).toBe(200);
    const html = await page.text();
    const fields = Object.fromEntries([...html.matchAll(/<input type="hidden" name="([^"]+)" value="([^"]*)">/g)].map((m) => [m[1]!, m[2]!.replace(/&amp;/g, "&")]));
    const action = /action="([^"]+)"/.exec(html)![1]!;
    const back = await fetch(action, { method: "POST", redirect: "manual", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ ...fields, person }) });
    expect(back.status).toBe(302);
    return new URL(back.headers.get("location")!);
  }
  const exchange = (fields: Record<string, string>) => tokenRequest(fields, basic(), `${AUTH}/token`);

  it("the sign-in page is plainly Lookalyke's, names the scopes, and sends the customer back with code and state", async () => {
    const page = await fetch(link());
    expect(page.headers.get("content-type")).toContain("text/html");
    const html = await page.text();
    expect(html).toContain("fake ABC Supply sign-in");
    expect(html).toContain("Maple Crew Roofing");
    expect(html).toContain("<code>offline_access</code>");
    const back = await signIn();
    expect(`${back.origin}${back.pathname}`).toBe(REDIRECT);
    expect(back.searchParams.get("state")).toBe("st-123");
    expect(back.searchParams.get("code")).toMatch(/^abc\.code\.lkt_/);
    expect(rows().some((x) => x.sentence === "Maple Crew Roofing signed in on the ABC Supply sign-in page")).toBe(true);
  });

  it("trades the code for a user token and, with offline_access, a refresh token; the code works once", async () => {
    const code = (await signIn()).searchParams.get("code")!;
    const r = await exchange({ grant_type: "authorization_code", redirect_uri: REDIRECT, code });
    expect(r.status).toBe(200);
    const t = await j(r);
    expect(t).toEqual({ token_type: "Bearer", expires_in: 1800, access_token: expect.stringMatching(/^abc\.lkt_/), scope: SCOPE, refresh_token: expect.stringMatching(/^abc\.rt\.lkt_/) });
    expect((await call("/api/pricing/v2/prices", { method: "POST", token: t.access_token, json: { shipToNumber: "7654321-001", branchNumber: "1124", purpose: "estimating", lines: [{ id: "1", itemNumber: "RF-30-CHAR", quantity: 1 }] } })).status).toBe(200);
    // it was not asked for notification.write
    expect((await call("/api/notification/v2/webhooks", { method: "POST", token: t.access_token, json: {} })).status).toBe(403);
    const again = await exchange({ grant_type: "authorization_code", redirect_uri: REDIRECT, code });
    expect(again.status).toBe(400);
    expect(await j(again)).toEqual({ error: "invalid_grant", error_description: "The authorization code is invalid or has expired." });
    // the token request finds its sandbox from the code alone when the secret comes in a Basic header
    expect(rows().some((x) => x.sentence === "Exchanged a sign-in code for Maple Crew Roofing's ABC Supply access token (good for 30 minutes)")).toBe(true);
  });

  it("a refresh gives a new access token and a new refresh token, and the old refresh token stops working", async () => {
    const code = (await signIn()).searchParams.get("code")!;
    const first = await j(await exchange({ grant_type: "authorization_code", redirect_uri: REDIRECT, code }));
    const r = await exchange({ grant_type: "refresh_token", refresh_token: first.refresh_token, scope: SCOPE });
    expect(r.status).toBe(200);
    const second = await j(r);
    expect(second).toMatchObject({ token_type: "Bearer", expires_in: 1800, scope: SCOPE });
    expect(second.access_token).not.toBe(first.access_token);
    expect(second.refresh_token).not.toBe(first.refresh_token);
    expect((await call("/api/product/v1/items/RF-30-CHAR", { token: second.access_token })).status).toBe(200);
    const reused = await exchange({ grant_type: "refresh_token", refresh_token: first.refresh_token });
    expect(await j(reused)).toEqual({ error: "invalid_grant", error_description: "The refresh token is invalid or expired." });
    // a refresh can narrow the scope, never widen it
    const wider = await exchange({ grant_type: "refresh_token", refresh_token: second.refresh_token, scope: "product.read notification.write" });
    expect((await j(wider)).error).toBe("invalid_scope");
    // "If 30 days pass without the refresh token being used, the user will have to go through the authorization flow again."
    const stale = await atTime(30.5 * 86400_000, () => exchange({ grant_type: "refresh_token", refresh_token: second.refresh_token }));
    expect((await j(stale)).error).toBe("invalid_grant");
    expect((await exchange({ grant_type: "refresh_token", refresh_token: second.refresh_token, scope: "product.read" })).status).toBe(200);
  });

  it("with PKCE the token request needs the code_verifier the challenge was made from", async () => {
    const verifier = crypto.randomBytes(32).toString("base64url");
    const challenge = crypto.createHash("sha256").update(verifier).digest("base64url");
    const pkce = { code_challenge: challenge, code_challenge_method: "S256", scope: "product.read" };
    const none = await exchange({ grant_type: "authorization_code", redirect_uri: REDIRECT, code: (await signIn(pkce)).searchParams.get("code")! });
    expect(await j(none)).toEqual({ error: "invalid_grant", error_description: "PKCE verification failed." });
    const wrong = await exchange({ grant_type: "authorization_code", redirect_uri: REDIRECT, code: (await signIn(pkce)).searchParams.get("code")!, code_verifier: "not-the-verifier" });
    expect((await j(wrong)).error).toBe("invalid_grant");
    const ok = await exchange({ grant_type: "authorization_code", redirect_uri: REDIRECT, code: (await signIn(pkce)).searchParams.get("code")!, code_verifier: verifier });
    expect(ok.status).toBe(200);
    const t = await j(ok);
    expect(t.scope).toBe("product.read");
    expect(t.refresh_token).toBeUndefined(); // no offline_access, no refresh token
  });

  it("refuses what the real one refuses: a cancel, a wrong redirect_uri, an unknown scope or client, an old code", async () => {
    const denied = await signIn({}, "deny");
    expect(denied.searchParams.get("error")).toBe("access_denied");
    expect(denied.searchParams.get("state")).toBe("st-123");
    expect(denied.searchParams.get("code")).toBeNull();
    const code = (await signIn()).searchParams.get("code")!;
    const moved = await exchange({ grant_type: "authorization_code", redirect_uri: "https://elsewhere.example/cb", code });
    expect((await j(moved)).error).toBe("invalid_grant");
    const late = await atTime(6 * 60_000, () => exchange({ grant_type: "authorization_code", redirect_uri: REDIRECT, code }));
    expect((await j(late)).error).toBe("invalid_grant");
    const scope = await fetch(link({ scope: "product.read admin.all" }), { redirect: "manual" });
    expect(scope.status).toBe(302);
    expect(new URL(scope.headers.get("location")!).searchParams.get("error")).toBe("invalid_scope");
    const stranger = await fetch(link({ client_id: "0oa-not-this-sandbox" }));
    expect(stranger.status).toBe(400);
    expect(await stranger.text()).toContain("Unknown client");
    const noRedirect = await fetch(link({ redirect_uri: "javascript:alert(1)" }));
    expect(noRedirect.status).toBe(400);
    expect((await j(await exchange({ grant_type: "authorization_code", redirect_uri: REDIRECT }))).error).toBe("invalid_request");
  });
});

describe("products", () => {
  it("GET /items/RF-30-CHAR is ABC's item: family, colour, units and what they are for, a picture; no price and no stock", async () => {
    const item = await j(await call("/api/product/v1/items/RF-30-CHAR"));
    expect(item).toEqual({
      itemNumber: "RF-30-CHAR",
      familyId: "RF-30",
      familyName: "Architectural shingles, 30-year",
      supplierName: "Ridgeline Roofing Products",
      itemDescription: "Architectural shingles, 30-year, Charcoal",
      marketingDescription: null,
      isDimensional: false,
      status: "Active",
      familyItems: null,
      color: { description: "Product Color", code: expect.any(String), name: "Charcoal" },
      finish: { description: null, code: null, name: null },
      weights: [],
      uoms: [
        { name: "Bundle", code: "BD", description: "stocking" },
        { name: "Square", code: "SQ", description: "estimate" },
        { name: "Pallet", code: "PLT", description: "estimate" },
      ],
      dimensions: { width: { value: null, uom: null, description: "Width" }, thickness: { value: null, uom: null, description: "Thickness" }, height: {} },
      specifications: [],
      prop65Warnings: [],
      images: [{ assetId: "RF-30-CHAR-1", type: "PrimaryProductImage", href: `${base()}/api/product/v1/items/RF-30-CHAR-1/images` }],
      hierarchy: { productGroup: { name: "Roofing", code: "1000", label: "Roofing", description: "Roofing", category: { name: "Shingles", code: expect.any(String), label: "Shingles", description: "Shingles" } } },
    });
    // (rows made while the clock was moved sort ahead of the rest, so pick the successful read)
    expect(rows().find((x) => x.path === "/api/product/v1/items/RF-30-CHAR" && x.httpStatus === 200)!.sentence).toBe("Looked up item RF-30-CHAR: Architectural shingles, 30-year, Charcoal");
  });

  it("?embed=[branches,variations]&familyItems=true adds where it is sold and the family, colours as plain strings", async () => {
    const item = await j(await call("/api/product/v1/items/rf-30-bark?embed=[branches,variations]&familyItems=true"));
    expect(item.itemNumber).toBe("RF-30-BARK"); // found whatever the case
    expect(item.familyItems).toEqual([
      { itemNumber: "RF-30-CHAR", itemDescription: "Architectural shingles, 30-year, Charcoal", color: "Charcoal" },
      { itemNumber: "RF-30-WTHW", itemDescription: "Architectural shingles, 30-year, Weathered Wood", color: "Weathered Wood" },
      { itemNumber: "RF-30-BARK", itemDescription: "Architectural shingles, 30-year, Barkwood", color: "Barkwood" },
    ]);
    expect(item.dimensions.variations).toEqual([]);
    // Lima is out of Barkwood, so it is not among the branches
    expect(item.branches.map((b: any) => b.number)).toEqual(["1124", "1130", "1137", "1141", "1152"]);
    expect(item.branches[0]).toEqual({ number: "1124", links: { self: `${base()}/api/location/v1/branches/1124` } });
    const comma = await j(await call("/api/product/v1/items/RF-UL-SYN?embed=branches"));
    expect(comma.branches).toHaveLength(6);
    expect(comma.color).toEqual({ description: null, code: null, name: null });
  });

  it("an unknown item is a 404 with the field named, and the row says why", async () => {
    const r = await call("/api/product/v1/items/RF-NOPE");
    expect(r.status).toBe(404);
    expect(await j(r)).toEqual({ code: "NOT_FOUND", message: "Item RF-NOPE was not found", errors: [{ field: "itemNumber", message: "Item RF-NOPE was not found" }] });
    const row = rows().find((x) => x.path.endsWith("RF-NOPE"))!;
    expect(row.attention).toBe(true);
    expect(row.detail.whyFailed).toMatchObject({ linkLabel: "See Saved data", to: "/services/abc-supply" });
  });

  it("GET /items is the whole catalogue as { pagination, items }, with itemsPerPage and pageNumber", async () => {
    const first = await j(await call("/api/product/v1/items?itemsPerPage=10&pageNumber=1&embed=branches,variations&familyItems=true"));
    expect(Object.keys(first)).toEqual(["pagination", "items"]);
    expect(first.pagination).toEqual({ itemsPerPage: 10, pageNumber: 1, totalPages: 3, totalItems: 26 });
    expect(first.items).toHaveLength(10);
    expect(first.items[0]).toMatchObject({ itemNumber: "RF-30-CHAR", familyItems: expect.any(Array), branches: expect.any(Array) });
    const last = await j(await call("/api/product/v1/items?itemsPerPage=10&pageNumber=3"));
    expect(last.items).toHaveLength(6);
    expect(last.items[0].familyItems).toBeNull();
    expect((await j(await call("/api/product/v1/items?itemsPerPage=1000"))).items).toHaveLength(26);
    // "The maximum allowed value is 1000."
    const bad = await call("/api/product/v1/items?itemsPerPage=1001");
    expect(bad.status).toBe(400);
    expect((await j(bad)).errors).toEqual([{ field: "itemsPerPage", message: "must be a whole number from 1 to 1000" }]);
    // the delta load: nothing in this catalogue changes, and the date may be at most 7 days back
    const delta = await j(await call(`/api/product/v1/items?sinceLastModifiedDateTime=${new Date(Date.now() - 86400_000).toISOString()}`));
    expect(delta).toEqual({ pagination: { itemsPerPage: 20, pageNumber: 1, totalPages: 1, totalItems: 0 }, items: [] });
    expect((await call(`/api/product/v1/items?sinceLastModifiedDateTime=${new Date(Date.now() - 9 * 86400_000).toISOString()}`)).status).toBe(400);
    expect((await call("/api/product/v1/items?sinceLastModifiedDateTime=yesterday")).status).toBe(400);
  });

  it("GET /availability/items/{itemNumber}/branches lists the branches that have it; none is an empty list, not an error", async () => {
    const bark = await j(await call("/api/product/v1/availability/items/RF-30-BARK/branches"));
    expect(bark.branches.map((b: any) => b.number)).toEqual(["1124", "1130", "1137", "1141", "1152"]);
    expect(bark.branches[0]).toEqual({ number: "1124", links: { self: `${base()}/api/location/v1/branches/1124` }, isDimensional: false, variations: [] });
    // Lima doesn't carry the Slate designer shingle
    expect((await j(await call("/api/product/v1/availability/items/RF-50-SLATE/branches"))).branches.some((b: any) => b.number === "1160")).toBe(false);
    const none = await call("/api/product/v1/availability/items/RF-NOPE/branches");
    expect(none.status).toBe(200);
    expect(await j(none)).toEqual({ branches: [] });
  });
});

describe("branches", () => {
  it("lists branches as ABC's Location API does: a bare list of { branch, address, locale, contact, manager, hoursOfOperation, links }", async () => {
    const all = await j(await call("/api/location/v1/branches"));
    expect(all).toHaveLength(6);
    expect(all[0]).toEqual({
      branch: { number: "1124", name: "ABC Supply - Springfield, OH", storefront: "abc", status: "open", type: "Branch" },
      address: { addressLine1: "2150 Industrial Dr", addressLine2: null, addressLine3: null, city: "Springfield", state: "OH", postal: "45505", country: "USA" },
      locale: { lat: "39.9008", long: "-83.8083", timeZoneCode: "ET", timeZoneDescription: "America/New_York" },
      contact: { phones: ["9375550124"], emails: ["branch1124@abcsupply.example"], fax: null },
      manager: { firstName: "Renee", lastName: "Halvorsen", email: "renee.halvorsen@abcsupply.example", title: "ABC Branch Manager", pictureUrl: null },
      hoursOfOperation: [
        { type: "Branch Hours", days: "Mon - Fri", open: "06:30", close: "16:30", notes: "Weekday Hours" },
        { type: "Branch Hours", days: "Sat", open: "07:00", close: "11:00", notes: "Weekend Hours" },
      ],
      links: { self: `${base()}/api/location/v1/branches/1124`, website: "https://www.abcsupply.com/locations/location/?id=1124" },
    });
  });

  it("searches by a point and a distance in miles, nearest first, or by state", async () => {
    const near = await j(await call("/api/location/v1/branches?lat=39.92&long=-83.81&distance=30"));
    expect(near.map((b: any) => b.branch.number)).toEqual(["1124", "1130"]);
    expect(near[0].branch.distance).toBeLessThan(3);
    expect(near[1].branch.distance).toBeGreaterThan(15);
    expect((await j(await call("/api/location/v1/branches?lat=39.92&long=-83.81&distance=10"))).map((b: any) => b.branch.number)).toEqual(["1124"]);
    expect((await j(await call("/api/location/v1/branches?lat=39.96&long=-83.0"))).map((b: any) => b.branch.number).slice(0, 2).sort()).toEqual(["1137", "1141"]);
    expect(await j(await call("/api/location/v1/branches?state=OH"))).toHaveLength(6);
    expect((await j(await call("/api/location/v1/branches?state=oh")))[0].branch.distance).toBeUndefined();
    expect(await j(await call("/api/location/v1/branches?state=IN"))).toEqual([]);
    for (const bad of ["state=Ohio", "lat=abc&long=1", "lat=39.9", "lat=39.9&long=-83.8&distance=-1"]) expect((await call(`/api/location/v1/branches?${bad}`)).status).toBe(400);
    expect(rows().find((x) => x.path.includes("distance=30"))!.sentence).toBe("Found the ABC Supply branches within 30 miles of 39.92, -83.81 (Springfield first)");
  });

  it("looks one up with what it sells and the branches near it, and a missing one is a 404", async () => {
    const lima = await j(await call("/api/location/v1/branches/1160"));
    expect(lima.branch).toEqual({ number: "1160", name: "ABC Supply - Lima, OH", storefront: "abc", status: "open", type: "Branch" });
    expect(lima.hoursOfOperation).toHaveLength(1); // closed on Saturdays
    expect(lima.products[0].productGroup).toEqual({ name: "Roofing", description: "Roofing" });
    expect(lima.products[0].categories).toContainEqual({ name: "Shingles", description: "Shingles" });
    expect(lima.services[0]).toMatchObject({ type: "local", name: "Local Services" });
    expect(lima.links).toEqual({ website: "https://www.abcsupply.com/locations/location/?id=1160" });
    expect(lima.nearByBranches).toHaveLength(3);
    expect(lima.nearByBranches[0]).toEqual({ number: expect.any(String), name: expect.stringMatching(/^ABC Supply - /), storefront: "abc", distance: expect.any(Number), status: "open", links: { self: expect.stringContaining("/api/location/v1/branches/"), website: expect.any(String) } });
    const r = await call("/api/location/v1/branches/0000");
    expect(r.status).toBe(404);
    expect((await j(r)).code).toBe("NOT_FOUND");
  });
});

describe("pricing", () => {
  const price = (body: Record<string, unknown>) => call("/api/pricing/v2/prices", { method: "POST", json: body });
  const ask = (extra: Record<string, unknown>) => ({ shipToNumber: "7654321-001", branchNumber: "1124", purpose: "estimating", ...extra });

  it("prices a line for a ship-to at a branch, in ABC's shape, and says so in plain words", async () => {
    const r = await price(ask({ requestId: "req-1", purpose: "ordering", lines: [{ id: "a", itemNumber: "RF-30-CHAR", quantity: 12, uom: "BD" }] }));
    expect(r.status).toBe(200);
    expect(await j(r)).toEqual({
      requestId: "req-1",
      shipToNumber: "7654321-001",
      branchNumber: "1124",
      purpose: "ordering",
      lines: [{ id: "a", itemNumber: "RF-30-CHAR", quantity: 12, uom: "BD", unitPrice: 38.5, currency: { code: "USD", symbol: "$" }, status: { code: "OK", message: "Priced Successfully" } }],
    });
    expect(rows().find((x) => x.method === "POST" && x.path === "/api/pricing/v2/prices")!.sentence).toBe("Looked up price for RF-30-CHAR at Springfield branch");
  });

  it("converts units, and a line with no uom is priced in the item's stocking unit", async () => {
    const body = await j(await price(ask({ lines: [{ itemNumber: "RF-30-CHAR", quantity: 10, uom: "SQ" }, { itemNumber: "RF-UL-SYN", quantity: 20, uom: "SQ" }, { itemNumber: "RF-30-CHAR", quantity: 1, uom: "PLT" }, { itemNumber: "RF-30-CHAR", quantity: 3 }] })));
    // a Square of shingles is 3 bundles, a Square of a 10-square roll is 0.1 roll
    expect(body.lines.map((l: any) => [l.uom, l.unitPrice])).toEqual([["SQ", 115.5], ["SQ", 9.6], ["PLT", 1617], ["BD", 38.5]]);
    expect(body.lines.map((l: any) => l.id)).toEqual(["1", "2", "3", "4"]);
    // requestId "can only be returned if supplied in the request body"
    expect("requestId" in body).toBe(false);
    // a length sent for a dimensional item comes back on the line
    const withLength = await j(await price(ask({ lines: [{ id: "1", itemNumber: "RF-DE-WHT", quantity: 4, uom: "EA", length: { value: 10, uom: "ft" } }] })));
    expect(withLength.lines[0].length).toEqual({ value: 10, uom: "ft" });
  });

  it("prices differ by branch", async () => {
    const dayton = await j(await price(ask({ branchNumber: "1130", lines: [{ itemNumber: "RF-30-CHAR", quantity: 1, uom: "BD" }] })));
    expect(dayton.lines[0].unitPrice).toBe(39.27);
    const lima = await j(await price(ask({ branchNumber: "1160", lines: [{ itemNumber: "RF-30-CHAR", quantity: 1, uom: "BD" }] })));
    expect(lima.lines[0].unitPrice).toBe(38.12);
  });

  it("a line that can't be priced is an Error with unitPrice 0, and the request is still a 200", async () => {
    const r = await price(
      ask({
        branchNumber: "1160",
        lines: [
          { itemNumber: "RF-30-CHAR", quantity: 1, uom: "BD" },
          { itemNumber: "RF-NOPE", quantity: 1, uom: "BD" },
          { itemNumber: "RF-30-CHAR", quantity: 1, uom: "ROLL" },
          { itemNumber: "RF-50-SLATE", quantity: 1, uom: "BD" },
          { itemNumber: "RF-30-CHAR", quantity: 0, uom: "BD" },
        ],
      }),
    );
    expect(r.status).toBe(200);
    const body = await j(r);
    expect(body.lines.map((l: any) => l.status.code)).toEqual(["OK", "Error", "Error", "Error", "Error"]);
    // ABC's example: "unitPrice": 0.00 with "Cannot price item AAE23AL?. Call for pricing."
    expect(body.lines[1]).toEqual({ id: "2", itemNumber: "RF-NOPE", quantity: 1, uom: "BD", unitPrice: 0, currency: { code: "USD", symbol: "$" }, status: { code: "Error", message: "Cannot price item RF-NOPE. Call for pricing." } });
    expect(body.lines[2].status.message).toBe("Unit of measure ROLL is not available for RF-30-CHAR. Use BD, SQ, PLT.");
    expect(body.lines[3].status.message).toBe("Cannot price item RF-50-SLATE. Call for pricing."); // Lima doesn't carry it
    expect(body.lines[4].status.message).toBe("quantity must be greater than 0");
    expect(body.lines.slice(1).every((l: any) => l.unitPrice === 0)).toBe(true);
    expect(rows().find((x) => x.sentence.startsWith("Looked up prices for 5 items at Lima branch"))!.sentence).toContain("(4 not available)");
  });

  it("refuses a request that lacks what ABC says it must include, more than 50 lines, or a purpose it doesn't know", async () => {
    const r = await price({});
    expect(r.status).toBe(400);
    expect(await j(r)).toEqual({ code: "BAD_REQUEST", message: "Request validation failed", errors: [{ field: "branchNumber", message: "is required" }, { field: "shipToNumber", message: "is required" }, { field: "purpose", message: "is required" }, { field: "lines", message: "must contain at least one line" }] });
    const unknown = await price(ask({ branchNumber: "9999", lines: [{ itemNumber: "RF-30-CHAR", quantity: 1, uom: "BD" }] }));
    expect((await j(unknown)).errors).toEqual([{ field: "branchNumber", message: "Branch 9999 was not found" }]);
    const purpose = await price(ask({ purpose: "browsing", lines: [{ itemNumber: "RF-30-CHAR", quantity: 1 }] }));
    expect((await j(purpose)).errors).toEqual([{ field: "purpose", message: "must be one of estimating, quoting, ordering" }]);
    const many = (n: number) => price(ask({ lines: Array.from({ length: n }, (_, i) => ({ id: String(i + 1), itemNumber: "RF-30-CHAR", quantity: 1 })) }));
    expect((await many(50)).status).toBe(200);
    const over = await many(51);
    expect(over.status).toBe(400);
    expect((await j(over)).errors).toEqual([{ field: "lines", message: "must contain no more than 50 lines" }]);
    const notJson = await call("/api/pricing/v2/prices", { method: "POST", body: "not json", headers: { "content-type": "application/json" } });
    expect(notJson.status).toBe(400);
    expect((await j(notJson)).errors).toEqual([{ field: "body", message: "is not valid JSON" }]);
    const refused = rows().filter((x) => x.sentence === "ABC Supply turned down a price request");
    expect(refused.length).toBeGreaterThanOrEqual(2);
    expect(refused.some((x) => x.detail.whyFailed!.text.includes("branchNumber is required"))).toBe(true);
    expect(refused.every((x) => x.attention)).toBe(true);
  });
});

describe("placing orders", () => {
  it("takes a list of orders and answers 202 with the batch and a confirmation number", async () => {
    const o = order();
    const r = await send([o]);
    expect(r.status).toBe(202);
    const body = await j(r);
    // the keys are spelled as ABC's API spells them
    expect(body).toEqual({
      request: { batchId: expect.stringMatching(/^B\d{8}$/), recievedTime: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{1,3}$/), ordersReceived: 1, ordersFailed: 0, ordersSucceded: 1 },
      orders: [{ requestId: o.requestId, confirmationNumber: expect.stringMatching(/^C10-\d{8}$/), message: "Ordered successfully" }],
    });
    expect(rows().find((x) => x.method === "POST" && x.path === "/api/order/v2/orders" && x.sentence.includes("PO-1043"))!.sentence).toBe("Placed a delivery order PO-1043 from Springfield (2 lines, $1,444.66)");
  });

  it("a single order object, or an empty list, is a 400: the body is a list", async () => {
    const one = await send(order());
    expect(one.status).toBe(400);
    expect((await j(one)).errors).toEqual([{ field: "body", message: "must be a JSON array of orders, like [ { ... } ], even for a single order" }]);
    expect((await j(await send([]))).errors).toEqual([{ field: "body", message: "must contain at least one order" }]);
    expect(rows().find((x) => x.sentence === "ABC Supply turned down an order request")!.attention).toBe(true);
  });

  it("a missing or malformed required field is a 400 for the whole request, naming every field", async () => {
    const r = await send([{ purchaseOrder: "X", deliveryService: "Delivery", typeCode: "PO", lines: [{ itemNumber: "RF-30-CHAR", orderedQty: { value: -1 } }] }, order()]);
    expect(r.status).toBe(400);
    const body = await j(r);
    expect(body).toMatchObject({ code: "BAD_REQUEST", message: "Request validation failed" });
    expect(body.errors).toEqual([
      { field: "[0].requestId", message: "is required" },
      { field: "[0].branchNumber", message: "is required" },
      { field: "[0].deliveryService", message: "must be one of COM, CPU, EXP, OTR, OTG, OTW, TPC" },
      { field: "[0].typeCode", message: "must be SO, the only type code there is" },
      { field: "[0].currency", message: "is required" },
      { field: "[0].shipTo", message: "is required" },
      { field: "[0].lines[0].id", message: "is required" },
      { field: "[0].lines[0].itemDescription", message: "is required" },
      { field: "[0].lines[0].orderedQty.value", message: "must be greater than 0" },
      { field: "[0].lines[0].orderedQty.uom", message: "is required" },
      { field: "[0].lines[0].unitPrice", message: "is required: { value, uom, instructions }" },
    ]);
    const detail = async (extra: Record<string, unknown>) => (await j(await send([order(extra)]))).errors;
    expect(await detail({ shipTo: { ...SHIP_TO, address: { line1: "1 Main" }, contacts: undefined } })).toEqual([
      { field: "[0].shipTo.address.city", message: "is required" },
      { field: "[0].shipTo.address.state", message: "is required" },
      { field: "[0].shipTo.address.postal", message: "is required" },
      { field: "[0].shipTo.contacts", message: "is required: a list with the submitting contact (SM) and the delivery contact (DC)" },
    ]);
    expect(await detail({ lines: [] })).toEqual([{ field: "[0].lines", message: "must contain at least one line" }]);
    expect(await detail({ dates: { deliveryRequestedFor: "next Tuesday" } })).toEqual([{ field: "[0].dates.deliveryRequestedFor", message: "must be a date like 2027-12-31" }]);
    // the appointment is optional, "but if included in request then all fields in object are required"
    expect(await detail({ deliveryAppointment: { instructionsTypeCode: "TR", instructions: "x".repeat(256) } })).toEqual([
      { field: "[0].deliveryAppointment.instructions", message: "must be 255 characters or fewer" },
      { field: "[0].deliveryAppointment.fromTime", message: "must be a time like 13:00 (send 00:00 when it doesn't apply)" },
      { field: "[0].deliveryAppointment.toTime", message: "must be a time like 13:00 (send 00:00 when it doesn't apply)" },
    ]);
    // no date is fine: the branch marks it "To Be Determined"
    expect((await send([order({ dates: undefined })])).status).toBe(202);
  });

  it("an unknown branch is a 401, as ABC documents it", async () => {
    const r = await send([order({ branchNumber: "9999" })]);
    expect(r.status).toBe(401);
    expect(await j(r)).toEqual({ code: "UNAUTHORIZED", message: "Ship-To number or branch number are invalid for the user.", errors: [{ field: "[0].branchNumber", message: "Branch 9999 was not found" }] });
    const row = rows().find((x) => x.sentence === "ABC Supply turned down an order request: it names a branch that doesn't exist")!;
    expect(row.detail.whyFailed!.text).toContain("Branch 9999 was not found");
  });

  it("an order the branch can't take fails alone, inside the 202: a requestId used twice, 100 lines, an item it doesn't have", async () => {
    const good = order({ purchaseOrder: "BATCH-1" });
    const twin = order({ purchaseOrder: "BATCH-2", requestId: good.requestId });
    const big = order({ purchaseOrder: "BATCH-3", lines: Array.from({ length: 100 }, (_, i) => line(String(i + 1), "RF-DE-WHT", 1, "EA")) });
    const ghost = order({ purchaseOrder: "BATCH-4", lines: [line("1", "RF-NOPE", 1, "BD")] });
    const lima = order({ purchaseOrder: "BATCH-5", branchNumber: "1160", lines: [line("1", "RF-50-SLATE", 1, "BD")] });
    const unit = order({ purchaseOrder: "BATCH-6", lines: [line("1", "RF-30-CHAR", 1, "XX")] });
    const r = await send([good, twin, big, ghost, lima, unit]);
    expect(r.status).toBe(202);
    const body = await j(r);
    expect(body.request).toMatchObject({ ordersReceived: 6, ordersFailed: 5, ordersSucceded: 1 });
    expect(body.orders).toEqual([
      { requestId: good.requestId, confirmationNumber: expect.stringMatching(/^C10-/), message: "Ordered successfully" },
      // ABC's 2025-05-12 release
      { requestId: good.requestId, confirmationNumber: null, message: "Error: requestId must be unique" },
      // ABC's 2025-08-13 release, quotation marks and all
      { requestId: big.requestId, confirmationNumber: null, message: "\"Orders are limited to less than 100 line items for this account. Please reduce the number of line items and resubmit your order.\"" },
      { requestId: ghost.requestId, confirmationNumber: null, message: "Error: Item RF-NOPE was not found" },
      { requestId: lima.requestId, confirmationNumber: null, message: "Error: Item RF-50-SLATE is not stocked at branch 1160" },
      { requestId: unit.requestId, confirmationNumber: null, message: "Error: Unit of measure XX is not available for item RF-30-CHAR. Use BD, SQ, PLT." },
    ]);
    const row = rows().find((x) => x.sentence === "Sent ABC Supply 6 orders: 1 taken, 5 failed")!;
    expect(row.attention).toBe(true);
    expect(row.detail.whyFailed!.text).toContain("requestId must be unique");
    // 99 lines is the most an order may have
    const just = await j(await send([order({ lines: Array.from({ length: 99 }, (_, i) => line(String(i + 1), "RF-DE-WHT", 1, "EA")) })]));
    expect(just.request.ordersSucceded).toBe(1);
  });

  it("a PO number longer than 16 characters is accepted and cut to 16", async () => {
    const r = await send([order({ purchaseOrder: "MAPLE-RIDGE-HOA-2026-0412" })]);
    expect(r.status).toBe(202);
    const conf = (await j(r)).orders[0].confirmationNumber;
    expect((await accept(conf)).salesOrder.purchaseOrder).toBe("MAPLE-RIDGE-HOA-");
    const row = rows().find((x) => x.sentence.startsWith("Placed a delivery order MAPLE-RIDGE-HOA- from Springfield"))!;
    expect(row.attention).toBe(true);
    expect(row.detail.whyFailed!.text).toContain("MAPLE-RIDGE-HOA-2026-0412 became MAPLE-RIDGE-HOA-");
  });

  it("a requestId from an earlier request gives back the same order, not a second one", async () => {
    const o = order({ purchaseOrder: "DUP-1" });
    const first = (await j(await send([o]))).orders[0].confirmationNumber;
    const again = await j(await send([{ ...o, purchaseOrder: "DIFFERENT" }]));
    expect(again.orders).toEqual([{ requestId: o.requestId, confirmationNumber: first, message: "Ordered successfully" }]);
    expect((await accept(first)).salesOrder.purchaseOrder).toBe("DUP-1");
  });

  it("there is no call to change or cancel an order: the branch does that", async () => {
    const conf = await place({ purchaseOrder: "FIXED-1" });
    const o = await accept(conf);
    for (const method of ["PUT", "PATCH", "DELETE"]) expect((await call(`/api/order/v2/orders/${o.salesOrder.orderNumber}`, { method, json: {} })).status).toBe(404);
  });
});

describe("reading orders", () => {
  it("until the branch takes it up, Get Order is a 202 and there is no order number", async () => {
    const conf = await place({ purchaseOrder: "WAIT-1" });
    const r = await byConfirmation(conf);
    expect(r.status).toBe(202);
    expect(await j(r)).toEqual({ confirmationNumber: conf, message: "The order has been successfully submitted to the branch but has not yet been submitted by the branch for fulfillment. Please try again later or contact the branch for additional information." });
    const number = srv.core.withLk(srv.sandbox.id, "abc-supply", (lk) => lk.state.orders.find((o: any) => o.confirmationNumber === conf).orderNumber);
    expect((await call(`/api/order/v2/orders/${number}`)).status).toBe(404);
    expect((await j(await call("/api/order/v2/orders/orderHistory?itemsPerPage=100"))).items.some((i: any) => i.orderNumber === number)).toBe(false);
    expect(rows().find((x) => x.path.includes(conf))!.sentence).toBe(`Looked up order ${conf} (PO WAIT-1): the branch hasn't taken it up yet (202)`);
  });

  it("then it is ABC's Get Order: salesOrder, dates, amounts, the accounts, the branch, lines and a shipment", async () => {
    const o = order({ purchaseOrder: "READ-1", deliveryAppointment: { instructionsTypeCode: "TR", instructions: "Please leave in driveway.", fromTime: "10:00", toTime: "11:00" }, orderComments: [{ code: "H", description: "Please notify if any backordered items." }], lines: [line("1", "RF-30-CHAR", 30, "BD", 38.5, { comments: { description: "Stack by the garage" } }), line("2", "RF-30-WTHW", 9, "BD", 115.5, { unitPrice: { value: 115.5, uom: "SQ", instructions: "" } })] });
    const conf = (await j(await send([o]))).orders[0].confirmationNumber;
    const got = await accept(conf);
    const number = got.salesOrder.orderNumber;
    expect(number).toMatch(/^1124\d{6}$/);
    const lines = [
      { id: "1", itemNumber: "RF-30-CHAR", links: { href: `${base()}/api/product/v1/items/RF-30-CHAR` }, orderedQty: { value: 30, uomCode: "BD", uom: "Bundle" }, unitPrice: { value: 38.5, uomCode: "BD", uom: "Bundle" }, amount: 1155, comments: [{ code: "L", description: "Stack by the garage" }] },
      // ordered by the bundle, priced by the square, as ABC's own example does
      { id: "2", itemNumber: "RF-30-WTHW", links: { href: `${base()}/api/product/v1/items/RF-30-WTHW` }, orderedQty: { value: 9, uomCode: "BD", uom: "Bundle" }, unitPrice: { value: 115.5, uomCode: "SQ", uom: "Square" }, amount: 346.5, comments: [] },
    ];
    const amounts = { subTotal: 1501.5, tax: 108.86, total: 1610.36 };
    expect(got).toEqual({
      salesOrder: { confirmationNumber: conf, orderNumber: number, purchaseOrder: "READ-1", createdDate: day(0), orderType: "Delivery", deliveryService: "OTG", status: "Requested", currency: "USD" },
      dates: { deliveryRequestedFor: day(2), orderedOn: day(0) },
      deliveryAppointment: { instructionsTypeCode: "TR", instructions: "Please leave in driveway.", fromTime: "10:00", toTime: "11:00", timeZoneCode: "ET" },
      orderAmounts: amounts,
      charges: [],
      soldTo: { number: "7654321", name: "Maple Crew Roofing", links: { href: `${base()}/api/account/v1/soldtos/7654321` } },
      billTo: { number: "7654321", name: "Maple Crew Roofing", links: { href: `${base()}/api/account/v1/billtos/7654321` } },
      shipTo: { number: "7654321-001", name: "Maple Ridge HOA", links: { href: `${base()}/api/account/v1/shiptos/7654321-001` } },
      branch: { number: "1124", name: "ABC Supply - Springfield, OH", storefront: "abc", links: { href: `${base()}/api/location/v1/branches/1124` } },
      lines,
      shipments: [
        {
          shipmentNumber: `${number}-1`,
          status: "Requested",
          total: amounts.total,
          dates: { deliveryRequestedOn: day(2), deliveredOn: null, invoicedOn: null },
          address: SHIP_TO.address,
          comments: [{ code: "H", description: "Please notify if any backordered items." }],
          amounts,
          charges: [],
          deliveryHistory: [],
          lines,
        },
      ],
    });
    // by order number too, and a missing one is a 404
    expect(await j(await call(`/api/order/v2/orders/${number}`))).toEqual(got);
    expect(rows().find((x) => x.path === `/api/order/v2/orders/${number}`)!.sentence).toBe(`Looked up order ${conf} (PO READ-1): Requested`);
    const r = await call("/api/order/v2/orders/1124999999");
    expect(r.status).toBe(404);
    expect(await j(r)).toEqual({ code: "NOT_FOUND", message: "Order 1124999999 was not found", errors: [{ field: "orderNumber", message: "Order 1124999999 was not found" }] });
    expect((await byConfirmation("C10-00000000")).status).toBe(404);
    // GET /orders with nothing to look for is a 400: there is no list here, that is orderHistory
    expect((await call("/api/order/v2/orders")).status).toBe(400);
  });

  it("a delivery moves on by itself: taken up after 2 minutes, Scheduled after 6, Delivered after 20, caught up on the next request", async () => {
    const conf = await place({ purchaseOrder: "TIME-1" });
    const at = (ms: number) => atTime(ms, () => byConfirmation(conf));
    expect((await at(60_000)).status).toBe(202);
    expect((await j(await at(3 * 60_000))).salesOrder.status).toBe("Requested");
    const scheduled = await j(await at(7 * 60_000));
    expect(scheduled.salesOrder.status).toBe("Scheduled");
    expect(scheduled.shipments[0].deliveryHistory.map((h: any) => [h.name, h.code])).toEqual([["Scheduled", "AG"]]);
    const delivered = await j(await at(21 * 60_000));
    expect(delivered.salesOrder.status).toBe("Delivered");
    expect(delivered.shipments[0]).toMatchObject({ status: "Delivered", dates: { deliveredOn: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/) } });
    // newest first, with the codes ABC's examples use
    expect(delivered.shipments[0].deliveryHistory.map((h: any) => [h.name, h.code])).toEqual([["Delivery Complete", "CD"], ["Arrived at Delivery Location", "X1"], ["Scheduled", "AG"]]);
    expect(delivered.shipments[0].deliveryHistory[0]).toEqual({ name: "Delivery Complete", code: "CD", ladingException: "", notes: "", localTime: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}-0[45]:00$/), utcTime: expect.stringMatching(/Z$/) });
    const times = srv.core.withLk(srv.sandbox.id, "abc-supply", (lk) => lk.state.orders.find((o: any) => o.confirmationNumber === conf).history.map((h: any) => [h.status, h.at]));
    expect(times.map((t: any) => t[0])).toEqual(["Submitted", "Requested", "Scheduled", "Delivered"]);
    expect(times[1][1] - times[0][1]).toBe(120_000);
    expect(times[3][1] - times[0][1]).toBe(1_200_000);
  });

  it("a customer pickup is In Progress, then Picked Up; an express pickup is Ready For Pickup in between", async () => {
    const pickup = await place({ purchaseOrder: "PICK-1", deliveryService: "CPU" });
    expect(rows().find((x) => x.sentence.startsWith("Placed a pickup order PICK-1"))).toBeTruthy();
    const express = await place({ purchaseOrder: "EXP-1", deliveryService: "EXP" });
    const status = async (conf: string, ms: number) => (await j(await atTime(ms, () => byConfirmation(conf)))).salesOrder;
    expect(await status(pickup, 3 * 60_000)).toMatchObject({ status: "In Progress", orderType: "Will Call", deliveryService: "CPU" });
    expect(await status(express, 3 * 60_000)).toMatchObject({ status: "In Progress", orderType: "Express Pickup", deliveryService: "EXP" });
    expect((await status(pickup, 7 * 60_000)).status).toBe("In Progress");
    expect((await status(express, 7 * 60_000)).status).toBe("Ready For Pickup");
    expect((await status(pickup, 21 * 60_000)).status).toBe("Picked Up");
    expect((await status(express, 21 * 60_000)).status).toBe("Picked Up");
  });

  it("GET /orders/orderHistory is a page of summaries, newest first, in a date range", async () => {
    for (let i = 0; i < 3; i++) await accept(await place({ purchaseOrder: `HIST-${i}`, branchNumber: "1130", deliveryService: i === 2 ? "CPU" : "OTR" }));
    const all = await j(await call("/api/order/v2/orders/orderHistory?itemsPerPage=2&pageNumber=1"));
    expect(Object.keys(all)).toEqual(["pagination", "items"]);
    expect(all.pagination).toEqual({ itemsPerPage: 2, pageNumber: 1, totalPages: expect.any(Number), totalItems: expect.any(Number) });
    expect(all.pagination.totalPages).toBe(Math.ceil(all.pagination.totalItems / 2));
    expect(all.items).toEqual([
      { orderNumber: expect.stringMatching(/^1130\d{6}$/), branch: 1130, branchCityState: "Dayton, OH", invoiceDate: null, orderType: "Will Call", orderStatus: "In Progress", productQty: 2 },
      { orderNumber: expect.stringMatching(/^1130\d{6}$/), branch: 1130, branchCityState: "Dayton, OH", invoiceDate: null, orderType: "Delivery", orderStatus: "Requested", productQty: 2 },
    ]);
    const today = await j(await call(`/api/order/v2/orders/orderHistory?startDate=${day(0)}&endDate=${day(0)}&itemsPerPage=100`));
    expect(today.pagination.totalItems).toBe(all.pagination.totalItems);
    expect((await j(await call(`/api/order/v2/orders/orderHistory?startDate=${day(-30)}&endDate=${day(-1)}`))).items).toEqual([]);
    // 400: "Confirm the startDate and endDate are in the correct order, are formatted correctly, and are valid dates."
    for (const bad of [`startDate=${day(1)}&endDate=${day(0)}`, "startDate=03/15/2024", "itemsPerPage=0", "pageNumber=-1"]) expect((await call(`/api/order/v2/orders/orderHistory?${bad}`)).status).toBe(400);
  });
});

describe("webhooks (the Notification API)", () => {
  const HOOKS = "/api/notification/v2/webhooks";
  const register = (body: Record<string, unknown>) => call(HOOKS, { method: "POST", json: body });
  const clear = () => srv.core.withLk(srv.sandbox.id, "abc-supply", (lk) => void (lk.state.webhooks = []));

  it("registers, lists, reads, changes and unregisters a webhook in ABC's shapes", async () => {
    clear();
    // 404: "No webhooks are registered for the application."
    const none = await call(HOOKS);
    expect(none.status).toBe(404);
    expect((await j(none)).message).toBe("No webhooks are registered for the application.");
    const r = await register({ name: "New Order Update", type: "ORDER", events: ["ORDER_UPDATE"], url: "https://abcpartnerwebsite.example/webhook/events/orders" });
    expect(r.status).toBe(200);
    const made = await j(r);
    expect(made).toEqual({ id: expect.stringMatching(/^[0-9a-f-]{36}$/), name: "New Order Update", secret: expect.stringMatching(/^[A-Za-z0-9+/]+=*$/), status: "REGISTERED", links: { self: `${base()}${HOOKS}/${made.id}` } });
    const shown = { id: made.id, name: "New Order Update", secret: made.secret, type: "ORDER", event: "ORDER_UPDATE", url: "https://abcpartnerwebsite.example/webhook/events/orders", status: "REGISTERED", activeSince: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T.*Z$/) };
    expect(await j(await call(HOOKS))).toEqual([shown]);
    expect(await j(await call(`${HOOKS}/${made.id}`))).toEqual(shown);
    const patched = await call(`${HOOKS}/${made.id}`, { method: "PATCH", json: { name: "Patched Webhook - Order Update", type: "ORDER", events: ["ORDER_UPDATE", "ORDER_INVOICED"], url: "https://abcpartner.example/webhook/events/orders" } });
    expect(await j(patched)).toEqual({ id: made.id, name: "Patched Webhook - Order Update", secret: made.secret, status: "REGISTERED", links: { self: `${base()}${HOOKS}/${made.id}` } });
    // the events come back as one comma-joined string
    expect(await j(await call(`${HOOKS}/${made.id}`))).toMatchObject({ name: "Patched Webhook - Order Update", event: "ORDER_UPDATE,ORDER_INVOICED", url: "https://abcpartner.example/webhook/events/orders" });
    expect((await call(`${HOOKS}/nope`, { method: "PATCH", json: { name: "x" } })).status).toBe(404);
    expect((await call(`${HOOKS}/nope`)).status).toBe(404);
    const gone = await call(`${HOOKS}/${made.id}`, { method: "DELETE" });
    expect(gone.status).toBe(200);
    expect(await j(gone)).toEqual({ message: `Webhook id: ${made.id} is successfully Un-registered from the Partner Registry` });
    expect((await call(HOOKS)).status).toBe(404);
    expect(rows().some((x) => x.sentence === "Registered abcpartnerwebsite.example for ABC Supply ORDER_UPDATE webhooks")).toBe(true);
  });

  it("checks what is registered, allows five, and needs the notification scopes", async () => {
    clear();
    const bad = await register({ type: "INVOICE", events: ["ORDER_SHIPPED"], url: "not a url" });
    expect(bad.status).toBe(400);
    expect((await j(bad)).errors.map((e: any) => e.field)).toEqual(["name", "type", "events", "url"]);
    for (let i = 0; i < 5; i++) expect((await register({ name: `Hook ${i}`, type: "ORDER", events: ["ORDER_UPDATE"], url: `https://hooks.example/${i}` })).status).toBe(200);
    // "A maximum of five webhooks can be registered with an application."
    const sixth = await register({ name: "Hook 6", type: "ORDER", events: ["ORDER_UPDATE"], url: "https://hooks.example/6" });
    expect(sixth.status).toBe(400);
    expect((await j(sixth)).message).toBe("A maximum of five webhooks can be registered with an application.");
    const cols = srv.core.withLk(srv.sandbox.id, "abc-supply", (lk) => srv.core.apps.get("abc-supply")!.data!.collections(lk));
    expect(cols.find((c) => c.id === "webhooks")!.records).toHaveLength(5);
    const readOnly = (await j(await tokenRequest({ grant_type: "client_credentials", client_id: "x", client_secret: KEY, scope: "notification.read" }))).access_token;
    expect((await call(HOOKS, { token: readOnly })).status).toBe(200);
    expect((await call(HOOKS, { method: "POST", token: readOnly, json: {} })).status).toBe(403);
    const noScope = (await j(await tokenRequest({ grant_type: "client_credentials", client_id: "x", client_secret: KEY, scope: "product.read" }))).access_token;
    expect((await call(HOOKS, { token: noScope })).status).toBe(403);
    clear();
  });

  it("each step of an order posts an Order Update Event, with the webhook's secret as the Authorization header", async () => {
    clear();
    const rx = await receiver();
    const quiet = await receiver();
    try {
      const hook = await j(await register({ name: "Orders", type: "ORDER", events: ["ORDER_UPDATE"], url: `${rx.url}/abc/orders` }));
      // a webhook registered only for invoices is not told about order updates
      await register({ name: "Invoices", type: "ORDER", events: ["ORDER_INVOICED"], url: `${quiet.url}/abc/invoices` });
      const o = order({ purchaseOrder: "HOOK-1" });
      const conf = (await j(await send([o]))).orders[0].confirmationNumber;
      expect(rx.hits).toHaveLength(0); // placing it changes nothing at the branch yet
      const res = await run("order.advance", { order: conf });
      expect(res.message).toBe(`order ${conf} (PO HOOK-1) moved from waiting for the branch to Requested. Sent an ORDER_UPDATE webhook to your app.`);
      const hit = await waitFor(() => rx.hits[0]);
      expect(hit.url).toBe("/abc/orders");
      // not a signature: "This secret appears in the Authorization header of every Order Update Event"
      expect(hit.headers.authorization).toBe(hook.secret);
      expect(hit.headers["content-type"]).toContain("application/json");
      const event = JSON.parse(hit.body);
      const read = await j(await byConfirmation(conf));
      // the event is the order as Get Order shows it, plus the client's tracking id, ABC's type code, and where the shipment goes
      expect(event.salesOrder).toEqual({ trackingId: o.requestId, confirmationNumber: conf, orderNumber: read.salesOrder.orderNumber, purchaseOrder: "HOOK-1", createdDate: day(0), orderType: "SO", deliveryService: "OTG", referenceOrderNumber: "0", referenceShipmentNumber: "0", status: "Requested", currency: "USD" });
      expect(event.shipments[0].shipment).toEqual({ instructionTypeCode: "AT", latitude: "39.9008", longitude: "-83.8083", proofOfDeliveryURL: "" });
      const { shipment: _s, ...shipmentRest } = event.shipments[0];
      const { trackingId: _t, referenceOrderNumber: _o, referenceShipmentNumber: _n, ...orderRest } = event.salesOrder;
      expect({ ...event, salesOrder: { ...orderRest, orderType: "Delivery" }, shipments: [shipmentRest] }).toEqual(read);
      // delivering it sends one event per step, in order
      await run("order.delivered", { order: conf });
      await waitFor(() => rx.hits.length === 3);
      expect(rx.hits.map((h) => JSON.parse(h.body).salesOrder.status)).toEqual(["Requested", "Scheduled", "Delivered"]);
      expect(quiet.hits).toHaveLength(0);
      // each delivery is a row in Activity, with what the app answered
      const row = await waitFor(() => rows().find((x) => x.kind === "webhook" && x.sentence.startsWith(`Told your app that order ${conf} (PO HOOK-1) is now Delivered`) && x.status.text === "200"));
      expect(row.sentence).toBe(`Told your app that order ${conf} (PO HOOK-1) is now Delivered. It answered 200.`);
      // a pickup's event carries the customer-pickup type code
      const pick = await place({ purchaseOrder: "HOOK-2", deliveryService: "CPU" });
      await run("order.advance", { order: pick });
      await waitFor(() => rx.hits.length === 4);
      expect(JSON.parse(rx.hits[3]!.body).salesOrder).toMatchObject({ orderType: "SA", status: "In Progress" });
    } finally {
      clear();
      await rx.close();
      await quiet.close();
    }
  });

  it("a step that happens by the clock sends its event too, and the sandbox's own address gets it with the signing secret", async () => {
    clear();
    const rx = await receiver();
    srv.core.store.setWebhookTarget(srv.sandbox.id, "abc-supply", `${rx.url}/hook`);
    try {
      const conf = await place({ purchaseOrder: "HOOK-3" });
      await atTime(3 * 60_000, () => call("/api/product/v1/items/RF-30-CHAR")); // any request catches up what is due
      const hit = await waitFor(() => rx.hits[0]);
      expect(JSON.parse(hit.body).salesOrder).toMatchObject({ confirmationNumber: conf, status: "Requested" });
      expect(hit.headers.authorization).toBe(srv.core.store.webhookConfig(srv.sandbox.id, "abc-supply").secret);
      // "An order is canceled" is the branch canceling it: there is no cancel call, the app hears of it this way
      expect(trigger("order.canceled").label).toBe("An order is canceled");
      const res = await run("order.canceled", { order: conf });
      expect(res.message).toBe(`The branch canceled order ${conf} (PO HOOK-3). Sent an ORDER_UPDATE webhook to your app.`);
      await waitFor(() => rx.hits.length === 2);
      expect(JSON.parse(rx.hits[1]!.body).salesOrder.status).toBe("Canceled");
      expect((await j(await byConfirmation(conf))).salesOrder.status).toBe("Canceled");
      // a canceled order never moves on by itself, and can't be canceled twice
      expect((await j(await atTime(30 * 60_000, () => byConfirmation(conf)))).salesOrder.status).toBe("Canceled");
      expect((await run("order.canceled", { order: conf })).message).toContain("is Canceled, so it can't be canceled");
    } finally {
      srv.core.store.setWebhookTarget(srv.sandbox.id, "abc-supply", null);
      await rx.close();
    }
  });
});

describe("Make something happen", () => {
  it("\"An order is delivered\" delivers the newest order that is on its way, through every step", async () => {
    expect(trigger("order.delivered").label).toBe("An order is delivered");
    const conf = await place({ purchaseOrder: "TRIG-1" });
    const hint = srv.core.withLk(srv.sandbox.id, "abc-supply", (lk) => trigger("order.delivered").hint(lk));
    expect(hint).toBe(`ABC Supply · order ${conf} (PO TRIG-1), waiting for the branch`);
    const result = await run("order.delivered");
    expect(result.message).toContain(`order ${conf} (PO TRIG-1) is now Delivered (it was waiting for the branch).`);
    // with no webhook registered and no address set, it says how the app finds out
    expect(result.message).toContain("No webhook is registered and no address is set");
    const got = await j(await byConfirmation(conf));
    expect(got.salesOrder.status).toBe("Delivered");
    expect((await run("order.delivered", { order: "TRIG-1" })).message).toContain("can't be delivered");
    expect((await run("order.delivered", { order: "nope" })).message).toBe("There is no order nope.");
    // a pickup ends Picked Up
    const pick = await place({ purchaseOrder: "TRIG-P", deliveryService: "CPU" });
    expect((await run("order.delivered", { order: pick })).message).toContain("is now Picked Up");
    expect((await run("order.delivered", { order: pick })).message).toContain("can't be picked up");
  });

  it("\"An order moves to its next step\" goes one step at a time, by confirmation number, order number or PO", async () => {
    const conf = await place({ purchaseOrder: "TRIG-2" });
    expect((await run("order.advance", { order: conf })).message).toContain("from waiting for the branch to Requested");
    const number = (await j(await byConfirmation(conf))).salesOrder.orderNumber;
    expect((await run("order.advance", { order: number })).message).toContain("from Requested to Scheduled");
    expect((await j(await byConfirmation(conf))).salesOrder.status).toBe("Scheduled");
    expect((await run("order.advance", { order: "TRIG-2" })).message).toContain("from Scheduled to Delivered");
    expect((await run("order.advance", { order: "TRIG-2" })).message).toContain("can't move on");
  });

  it("\"A price changes\" raises what the price lookup answers, and orders already placed keep theirs", async () => {
    expect(trigger("price.change").label).toBe("A price changes");
    const before = await place({ purchaseOrder: "PRICE-BEFORE", lines: [line("1", "RF-30-CHAR", 10, "BD", 38.5)] });
    const res = await run("price.change");
    expect(res.message).toContain("RF-30-CHAR now costs $40.04 a bundle at Springfield (was $38.50, up 4%)");
    const priced = await j(await call("/api/pricing/v2/prices", { method: "POST", json: { shipToNumber: "7654321-001", branchNumber: "1124", purpose: "quoting", lines: [{ itemNumber: "RF-30-CHAR", quantity: 10, uom: "BD" }, { itemNumber: "RF-30-WTHW", quantity: 10, uom: "BD" }] } }));
    expect(priced.lines.map((l: any) => l.unitPrice)).toEqual([40.04, 38.5]); // only the item that changed
    expect((await accept(before)).lines[0]).toMatchObject({ unitPrice: { value: 38.5, uomCode: "BD" }, amount: 385 });
    const after = await place({ purchaseOrder: "PRICE-AFTER", lines: [line("1", "RF-30-CHAR", 10, "BD", 38.5)] });
    // the order is priced by the branch, whatever unitPrice the app sent
    expect((await accept(after)).lines[0]).toMatchObject({ unitPrice: { value: 40.04, uomCode: "BD" }, amount: 400.4 });
    // parameters: another item, a drop
    expect((await run("price.change", { item: "RF-UL-SYN", percent: "-10" })).message).toContain("RF-UL-SYN now costs $86.40 a roll at Springfield (was $96.00, down 10%)");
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
    expect((await run("order.canceled", {}, fresh.id)).message).toContain("No order is on its way");
    expect(srv.core.withLk(fresh.id, "abc-supply", (lk) => trigger("order.delivered").hint(lk))).toBe("ABC Supply · no order is on its way");
  });
});

describe("busy spring week", () => {
  it("fills the contractor's orders in every stage, and the saved-data tab reads them", async () => {
    const sb = srv.core.createSandbox({ name: "abc-busy" });
    srv.core.store.setAppEnabled(sb.id, "abc-supply", true);
    srv.core.store.setActiveSeed(sb.id, "busy-spring-week");
    const auth = { authorization: `Bearer ${sb.secretKey}` };
    const get = async (path: string) => j(await fetch(`${base()}${path}`, { headers: auth }));
    // order history lists what the branch has taken up; the newest order (OL-0417) is still waiting
    const list = await get("/api/order/v2/orders/orderHistory?itemsPerPage=100");
    expect(list.pagination.totalItems).toBe(5);
    expect(list.items.map((o: any) => [o.orderNumber, o.orderType, o.orderStatus, o.productQty])).toEqual([
      ["1124000415", "Will Call", "In Progress", 2],
      ["1124000413", "Delivery", "Requested", 4],
      ["1124000412", "Delivery", "Scheduled", 5],
      ["1130000416", "Delivery", "Canceled", 2],
      ["1124000411", "Delivery", "Delivered", 6],
    ]);
    const waiting = await fetch(`${base()}/api/order/v2/orders?confirmationNumber=C10-14880414`, { headers: auth });
    expect(waiting.status).toBe(202);
    const delivered = await get("/api/order/v2/orders/1124000411");
    expect(delivered.salesOrder).toMatchObject({ confirmationNumber: "C10-14880411", purchaseOrder: "MR-HOA-0412", status: "Delivered", deliveryService: "OTR" });
    expect(delivered.lines).toHaveLength(6);
    expect(delivered.shipTo.name).toBe("Maple Ridge HOA");
    expect(delivered.shipments[0].comments).toEqual([{ code: "H", description: "Leave the pallets in the north lot." }]);
    expect(delivered.shipments[0].deliveryHistory.map((h: any) => h.code)).toEqual(["CD", "X1", "AG"]);
    // seeded orders stay where they are until a trigger moves them
    const later = await atTime(3 * 3600_000, async () => fetch(`${base()}/api/order/v2/orders?confirmationNumber=C10-14880414`, { headers: auth }));
    expect(later.status).toBe(202);
    // new orders carry on the numbering
    const placed = (await (await fetch(`${base()}/api/order/v2/orders`, { method: "POST", headers: { ...auth, "content-type": "application/json" }, body: JSON.stringify([order()]) })).json()) as any;
    expect(placed.orders[0].confirmationNumber).toBe("C10-14880417");

    const cols = srv.core.withLk(sb.id, "abc-supply", (lk) => srv.core.apps.get("abc-supply")!.data!.collections(lk));
    expect(cols.map((c) => [c.id, c.records.length])).toEqual([["orders", 7], ["branches", 6], ["prices", 0], ["webhooks", 0]]);
    expect(cols[0]!.records.find((r) => r.primary === "PO MR-HOA-0412")).toMatchObject({ id: "C10-14880411", meta: "Delivered", tone: "ok", secondary: expect.stringContaining("Our truck, roof") });
    expect(cols[0]!.records.find((r) => r.primary === "PO OL-0417")).toMatchObject({ meta: "With the branch", tone: "warn" });
    expect(cols[0]!.records.find((r) => r.primary === "PO SV-0409")).toMatchObject({ meta: "Canceled", tone: "muted" });
    expect(cols[1]!.records[0]).toEqual({ id: "1124", primary: "ABC Supply - Springfield, OH", secondary: "2150 Industrial Dr, Springfield, OH 45505", meta: "(937) 555-0124" });
    // repeatable: a second sandbox with the seed has the same orders
    const sb2 = srv.core.createSandbox({ name: "abc-busy-2" });
    srv.core.store.setAppEnabled(sb2.id, "abc-supply", true);
    srv.core.store.setActiveSeed(sb2.id, "busy-spring-week");
    const again = srv.core.withLk(sb2.id, "abc-supply", (lk) => srv.core.apps.get("abc-supply")!.data!.collections(lk));
    expect(again[0]!.records.map((r) => [r.id, r.meta])).toEqual(cols[0]!.records.slice(1).map((r) => [r.id, r.meta]));
  });
});

describe("a sandbox saved before the fake followed ABC's contract", () => {
  it("keeps its orders: they are rewritten into the new shape the first time they are read", async () => {
    const sb = srv.core.createSandbox({ name: "abc-old" });
    srv.core.store.setAppEnabled(sb.id, "abc-supply", true);
    const t = Date.now() - 3600_000;
    const old = (n: number, status: string, service: string, history: string[]) => ({
      orderNumber: `1124000${n}`,
      requestId: `old-${n}`,
      purchaseOrder: `OLD-${n}`,
      branchNumber: "1124",
      accountNumber: "7654321",
      deliveryService: service,
      requestedDate: day(1),
      scheduledDate: null,
      shipTo: service === "Pickup" ? null : { name: "Maple Ridge HOA", addressLine1: "1200 Maple Ridge Dr", addressLine2: null, city: "Springfield", state: "OH", postalCode: "45503" },
      comments: "Gate code 4512",
      status,
      lines: [{ id: "1", itemNumber: "RF-30-CHAR", description: "Architectural shingles, 30-year, Charcoal", quantity: 10, uom: "BDL", unitPrice: 38.5, extendedPrice: 385, status: "Valid" }],
      createdAt: t,
      modifiedAt: t,
      history: history.map((s, i) => ({ status: s, at: t + i * 1000 })),
      steps: status === "Received" ? [{ status: "Confirmed", due: t + 120_000 }] : [],
    });
    srv.core.withLk(sb.id, "abc-supply", (lk) => {
      for (const k of Object.keys(lk.state)) delete (lk.state as any)[k];
      // the old state: no webhooks, codes, refresh tokens or batch counter
      Object.assign(lk.state, { orders: [old(501, "Scheduled", "Delivery", ["Received", "Confirmed", "Scheduled"]), old(502, "Delivered", "Pickup", ["Received", "Confirmed", "Scheduled", "Delivered"]), old(503, "Cancelled", "Delivery", ["Received", "Cancelled"]), old(504, "Received", "Delivery", ["Received"]), "junk"], seq: 504, priceIndex: {}, priceChanges: [], tokens: {}, requestIds: { "old-501": "1124000501" } });
    });
    const auth = { authorization: `Bearer ${sb.secretKey}` };
    const get = (path: string) => fetch(`${base()}${path}`, { headers: auth });
    const history = await get("/api/order/v2/orders/orderHistory");
    expect(history.status).toBe(200);
    expect((await j(history)).items.map((o: any) => [o.orderNumber, o.orderType, o.orderStatus]).sort()).toEqual([
      ["1124000501", "Delivery", "Scheduled"],
      ["1124000502", "Will Call", "Picked Up"],
      ["1124000503", "Delivery", "Canceled"],
    ]);
    const one = await j(await get("/api/order/v2/orders/1124000501"));
    expect(one.salesOrder).toMatchObject({ confirmationNumber: "C10-24000501", purchaseOrder: "OLD-501", deliveryService: "OTG", status: "Scheduled" });
    expect(one.lines[0]).toMatchObject({ orderedQty: { value: 10, uomCode: "BD", uom: "Bundle" }, unitPrice: { value: 38.5, uomCode: "BD" }, amount: 385 });
    expect(one.shipments[0]).toMatchObject({ address: { line1: "1200 Maple Ridge Dr", postal: "45503", country: "USA" }, comments: [{ code: "H", description: "Gate code 4512" }] });
    // the one that was still Received is with the branch, and its old requestId still finds its order
    expect((await get("/api/order/v2/orders?confirmationNumber=C10-24000504")).status).toBe(202);
    const state = srv.core.withLk(sb.id, "abc-supply", (lk) => lk.state);
    expect(state.requestIds["old-501"]).toBe("C10-24000501");
    expect(state.orders).toHaveLength(4);
    // everything else works on it: the saved-data tab, the triggers, webhooks, new orders
    const cols = srv.core.withLk(sb.id, "abc-supply", (lk) => srv.core.apps.get("abc-supply")!.data!.collections(lk));
    expect(cols.map((c) => [c.id, c.records.length])).toEqual([["orders", 4], ["branches", 6], ["prices", 0], ["webhooks", 0]]);
    expect((await run("order.advance", { order: "OLD-504" }, sb.id)).message).toContain("to Requested");
    expect((await fetch(`${base()}/api/notification/v2/webhooks`, { method: "POST", headers: { ...auth, "content-type": "application/json" }, body: JSON.stringify({ name: "n", type: "ORDER", events: ["ORDER_UPDATE"], url: "https://hooks.example/x" }) })).status).toBe(200);
    const placed = (await (await fetch(`${base()}/api/order/v2/orders`, { method: "POST", headers: { ...auth, "content-type": "application/json" }, body: JSON.stringify([order()]) })).json()) as any;
    expect(placed.orders[0].confirmationNumber).toBe("C10-14880505");
  });
});

describe("Break things", () => {
  it("Errors answers for the status chosen, and the token endpoint in OAuth's shape", async () => {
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

  it("Slow still answers, and the row shows the time (a slow item lookup, as in the dashboard's sample)", async () => {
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
    await call("/api/pricing/v2/prices", { method: "POST", json: { shipToNumber: "7654321-001", branchNumber: "1124", purpose: "estimating", lines: [{ itemNumber: `note ${KEY}`, quantity: 1, uom: "BD" }], requestId: KEY } });
    await call(`/api/product/v1/items/${KEY}`);
    await send([order({ branchNumber: KEY })]); // refused (401), and the refusal names the branch it was given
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

describe("the calls a partner's client makes, end to end", () => {
  it("searches accounts and items, lists the usual items, and sends a picture", async () => {
    const accts = await j(await call("/api/account/v1/search/accounts", { method: "POST", json: { filters: [{ key: "accountType", condition: "equals", values: ["Ship-To"], joinCondition: null }], pagination: { itemsPerPage: 20, pageNumber: 1 } } }));
    expect(Object.keys(accts)).toEqual(["pagination", "shipTos"]);
    expect(accts.pagination).toEqual({ itemsPerPage: 20, pageNumber: 1, totalPages: 1, totalItems: 2 });
    expect(accts.shipTos[0]).toEqual({
      name: "Maple Crew Roofing - Springfield yard",
      number: "7654321-001",
      status: "active",
      isSellable: true,
      address: { line1: "1400 Commerce Rd", line2: "", line3: "", city: "Springfield", state: "OH", postal: "45504", country: "USA" },
      contacts: { links: { self: `${base()}/api/account/v1/shiptos/7654321-001/contacts` } },
      paymentTerms: { code: "", description: "" },
      tax: { exemptCode: "", taxQualifiers: [{ locationTypeCode: "" }] },
      billTo: { number: "7654321", name: "Maple Crew Roofing", status: "active", isSellable: true, links: { self: `${base()}/api/account/v1/billtos/7654321` } },
      soldTo: { number: "7654321", name: "Maple Crew Roofing", status: "active", isSellable: true, links: { self: `${base()}/api/account/v1/soldtos/7654321` } },
      branches: expect.any(Array),
    });
    expect(accts.shipTos[0].branches[0]).toEqual({ homeBranch: true, number: "1124", name: "ABC Supply - Springfield, OH", address: { street: "2150 Industrial Dr", city: "Springfield", state: "OH", postalCode: "45505" }, storefront: "abc", status: "active", type: "Branch", links: { self: `${base()}/api/location/v1/branches/1124` } });
    expect(accts.shipTos[1].branches.find((b: any) => b.homeBranch).number).toBe("1130");

    const search = (filters: unknown[], extra: Record<string, unknown> = {}, query = "") => call(`/api/product/v1/search/items${query}`, { method: "POST", json: { filters, pagination: { itemsPerPage: 20, pageNumber: 1 }, ...extra } }).then(j);
    const at = { key: "branchNumber", condition: "equals", values: ["1124"], joinCondition: null };
    const found = await search([{ key: "itemDescription", condition: "contains", values: ["Architectural shingles"], joinCondition: "and" }, at]);
    expect(found.pagination).toEqual({ itemsPerPage: 20, pageNumber: 1, totalPages: 1, totalItems: 3 });
    expect(found.items[0]).toMatchObject({ itemNumber: "RF-30-CHAR", itemDescription: "Architectural shingles, 30-year, Charcoal", familyId: "RF-30", supplierName: "Ridgeline Roofing Products", status: "Active", color: { name: "Charcoal" }, familyItems: null });
    expect(found.items[0].uoms[0]).toEqual({ name: "Bundle", code: "BD", description: "stocking" });
    expect(found.items[0].branches).toBeUndefined();
    // "embed": ["branches"] in the body and ?familyItems=true in the query, as ABC's example sends them
    const rich = await search([{ key: "itemNumber", condition: "equals", values: ["RF-30-CHAR"], joinCondition: null }], { embed: ["branches"] }, "?familyItems=true");
    expect(rich.items[0].branches).toHaveLength(6);
    expect(rich.items[0].familyItems.map((f: any) => f.color)).toEqual(["Charcoal", "Weathered Wood", "Barkwood"]);
    expect((await search([{ key: "productFamilyId", condition: "equals", values: ["RF-30"] }, at])).items).toHaveLength(3);
    expect((await search([{ key: "itemNumber", condition: "equals", values: ["RF-UL-SYN", "RF-IW-36"] }, at])).items).toHaveLength(2);
    // Lima doesn't carry the Slate designer shingle
    expect((await search([{ key: "itemNumber", condition: "equals", values: ["RF-50-SLATE"] }, { ...at, values: ["1160"] }])).items).toHaveLength(0);
    // "a maximum of 1000 items per page may be requested per response"
    expect((await call("/api/product/v1/search/items", { method: "POST", json: { filters: [], pagination: { itemsPerPage: 1001, pageNumber: 1 } } })).status).toBe(400);

    const freq = await j(await call("/api/product/v1/items/7654321/frequents?itemsPerPage=10&pageNumber=1&branchNumber=1124"));
    // these two lists name their paging differently
    expect(freq.pagination).toEqual({ pageNumber: 1, pageCount: 1, pageSize: 10, totalCount: freq.items.length });
    const usual = freq.items.find((i: any) => i.itemNumber === "RF-30-CHAR");
    expect(usual).toEqual({ itemNumber: "RF-30-CHAR", branchNumber: 1124, familyId: "RF-30", isAvailableForBranch: true, isFavorite: false, count: expect.any(Number), itemDescription: "Architectural shingles, 30-year, Charcoal", uom: "BD - Bundle", dimensions: [{ width: { value: 0, uom: null, description: "Width" }, thickness: { value: 0, uom: null, description: "Thickness" } }] });
    expect(usual.count).toBeGreaterThanOrEqual(2);
    expect(freq.items.map((i: any) => i.count)).toEqual([...freq.items.map((i: any) => i.count)].sort((a, b) => b - a)); // most bought first
    const recent = await j(await call("/api/product/v1/items/7654321/recents?itemsPerPage=50&pageNumber=1"));
    expect(recent.items.every((i: any) => i.count < 2 && i.branchNumber === undefined)).toBe(true);
    // 401: "Ensure the provided account is a valid Bill-To account for the user."
    expect((await call("/api/product/v1/items/0000000/frequents")).status).toBe(401);
    const pic = await call(`/api/product/v1/items/${found.items[0].images[0].assetId}/images`);
    expect(pic.status).toBe(200);
    expect(pic.headers.get("content-type")).toBe("image/png");
    expect((await fetch(found.items[0].images[0].href, { headers: { authorization: `Bearer ${KEY}` } })).status).toBe(200);
    expect((await call("/api/product/v1/items/nope/images")).status).toBe(404);
  });

  it("walks the whole sequence: token with a Client ID and secret, accounts, item search, one item, its picture, its price, an order", async () => {
    // The sandbox auth server's path, Basic client_id:client_secret, the scopes in a form body.
    const tok = await fetch(`${base()}${AUTH}/token`, {
      method: "POST",
      headers: { authorization: `Basic ${btoa(`0oa-any-client-id:${KEY}`)}`, "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
      body: new URLSearchParams({ grant_type: "client_credentials", scope: "account.read location.read product.read pricing.read order.write allOrder.read" }),
    });
    expect(tok.status).toBe(200);
    const { access_token, expires_in } = await j(tok);
    expect(expires_in).toBe(1800);
    const as = (path: string, json?: unknown) => call(path, { token: access_token, ...(json === undefined ? {} : { method: "POST", json }) });
    const accts = await j(await as("/api/account/v1/search/accounts", { filters: [{ key: "accountType", condition: "equals", values: ["Ship-To"] }], pagination: { itemsPerPage: 100, pageNumber: 1 } }));
    const ship = accts.shipTos[0];
    const home = ship.branches.find((b: any) => b.homeBranch).number;
    const found = await j(await as("/api/product/v1/search/items", { filters: [{ key: "itemDescription", condition: "contains", values: ["ice and water"], joinCondition: "and" }, { key: "branchNumber", condition: "equals", values: [home], joinCondition: null }], pagination: { itemsPerPage: 30, pageNumber: 1 } }));
    expect(found.items.map((i: any) => i.itemNumber)).toEqual(["RF-IW-36", "RF-IW-HT"]);
    const one = await j(await as(`/api/product/v1/items/RF-30-CHAR?embed=variations&familyItems=true`));
    expect(one).toMatchObject({ itemNumber: "RF-30-CHAR", itemDescription: "Architectural shingles, 30-year, Charcoal", familyId: "RF-30", familyName: "Architectural shingles, 30-year", supplierName: "Ridgeline Roofing Products", status: "Active", isDimensional: false, color: { name: "Charcoal" } });
    const stocking = one.uoms.find((u: any) => u.description === "stocking").code;
    expect(stocking).toBe("BD");
    expect(one.familyItems.map((f: any) => f.itemNumber)).toEqual(["RF-30-CHAR", "RF-30-WTHW", "RF-30-BARK"]);
    expect(one.familyItems[1]).toEqual({ itemNumber: "RF-30-WTHW", itemDescription: "Architectural shingles, 30-year, Weathered Wood", color: "Weathered Wood" });
    const pic = await call(`/api/product/v1/items/${one.images[0].assetId}/images`, { token: access_token, headers: { accept: "image/png, image/*" } });
    expect(pic.status).toBe(200);
    expect(pic.headers.get("content-type")).toBe("image/png");
    const priced = await j(await as("/api/pricing/v2/prices", { requestId: "partner-1", shipToNumber: ship.number, branchNumber: home, purpose: "estimating", lines: [{ id: "1", itemNumber: "RF-30-CHAR", quantity: 1, uom: "SQ" }] }));
    expect(priced.lines).toEqual([expect.objectContaining({ id: "1", unitPrice: 115.5, status: { code: "OK", message: "Priced Successfully" } })]);
    const sent = await j(await as("/api/order/v2/orders", [{ requestId: `partner-${Date.now()}`, purchaseOrder: "PARTNER-1", branchNumber: home, deliveryService: "OTR", typeCode: "SO", currency: "USD", shipTo: { name: "Johnson Residence", number: ship.number, address: { ...ship.address }, contacts: [] }, lines: [{ id: "1", itemNumber: one.itemNumber, itemDescription: one.itemDescription, orderedQty: { value: 6, uom: stocking }, unitPrice: { value: priced.lines[0].unitPrice, uom: "SQ", instructions: "" } }] }]));
    expect(sent.request).toMatchObject({ ordersReceived: 1, ordersFailed: 0, ordersSucceded: 1 });
    expect((await call(`/api/order/v2/orders?confirmationNumber=${sent.orders[0].confirmationNumber}`, { token: access_token })).status).toBe(202);
  });
});
