import crypto, { X509Certificate } from "node:crypto";
import { crc32 } from "node:zlib";
import { ApiError, CheckoutPaymentIntent, Client, Environment, OrdersController, PatchOp, PaymentsController } from "@paypal/paypal-server-sdk";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import paypalApp, { sandboxWebhookId } from "../../src/apps/paypal/index.js";
import type { RunningServer } from "../../src/index.js";
import { receiver, startTestServer, waitFor } from "../helpers.js";

/**
 * @paypal/paypal-server-sdk only knows api-m.paypal.com and api-m.sandbox.paypal.com. This is the small axios adapter an
 * app uses to aim it at Lookalyke: it sends everything for PayPal to <address>/paypal, and nothing else changes.
 */
function aimAt(origin: string) {
  return async (config: any) => {
    const url = new URL(config.url);
    const headers = new Headers();
    const h = typeof config.headers?.toJSON === "function" ? config.headers.toJSON() : config.headers;
    for (const [k, v] of Object.entries(h ?? {})) if (v != null && typeof v !== "object") headers.set(k, String(v));
    if (config.auth) headers.set("authorization", `Basic ${Buffer.from(`${config.auth.username}:${config.auth.password ?? ""}`).toString("base64")}`);
    const res = await fetch(`${origin}/paypal${url.pathname}${url.search}`, { method: String(config.method).toUpperCase(), headers, body: config.data ?? undefined });
    const out: Record<string, string> = {};
    res.headers.forEach((v, k) => (out[k] = v));
    return { data: await res.text(), status: res.status, statusText: res.statusText, headers: out, config, request: {} };
  };
}

let srv: RunningServer;
let client: Client;
let orders: OrdersController;
let payments: PaymentsController;
const base = () => `${srv.url}/paypal`;
const sb = () => srv.sandbox.id;
const rows = () => srv.core.activity(sb(), { appId: "paypal" });
const sentences = () => rows().map((r) => r.sentence);
const num = (v: unknown) => Number(v);
const ids = { order: /^[0-9A-Z]{17}$/ };
const basic = (user = srv.sandbox.publicKey, pass = srv.sandbox.secretKey) => `Basic ${Buffer.from(`${user}:${pass}`).toString("base64")}`;
const withLk = <T>(fn: (lk: any) => T) => srv.core.withLk(sb(), "paypal", fn);
const trigger = (id: string, params: Record<string, string | undefined> = {}) => srv.core.withLkAsync(sb(), "paypal", async (lk) => paypalApp.triggers!.find((t) => t.id === id)!.run(lk, params));
const setSetting = (patch: Record<string, unknown>) => withLk((lk) => void Object.assign(lk.settings, patch));
let seq = 0;
const rid = (p = "req") => `${p}-${Date.now()}-${++seq}`;

async function token(): Promise<string> {
  const r = await fetch(`${base()}/v1/oauth2/token`, { method: "POST", headers: { authorization: basic(), "content-type": "application/x-www-form-urlencoded" }, body: "grant_type=client_credentials" });
  return ((await r.json()) as any).access_token;
}

/** A call straight to the address, with a real access token (for the endpoints the SDK doesn't have). */
async function raw(path: string, init: RequestInit & { json?: unknown; bearer?: string | null } = {}) {
  const headers = new Headers(init.headers);
  if (init.bearer !== null) headers.set("authorization", `Bearer ${init.bearer ?? (await token())}`);
  let body = init.body;
  if (init.json !== undefined) {
    body = JSON.stringify(init.json);
    headers.set("content-type", "application/json");
  }
  return fetch(`${base()}${path}`, { ...init, headers, body });
}

/** PayPal's error body, from a call the SDK refused. */
async function failure(p: Promise<unknown>): Promise<{ status: number; body: any }> {
  try {
    await p;
  } catch (e) {
    if (e instanceof ApiError) return { status: e.statusCode, body: JSON.parse(String(e.body)) };
    throw e;
  }
  throw new Error("expected PayPal to refuse the request");
}

const sale = (value = "100.00", extra: Record<string, unknown> = {}) => ({ body: { intent: CheckoutPaymentIntent.Capture, purchaseUnits: [{ referenceId: "default", description: "Spring cleanup", amount: { currencyCode: "USD", value }, ...extra }] } });
/** Make an order and return its id. */
const make = async (value = "100.00", intent: CheckoutPaymentIntent = CheckoutPaymentIntent.Capture) => (await orders.createOrder({ body: { intent, purchaseUnits: [{ amount: { currencyCode: "USD", value } }] } })).result.id!;
const captureOf = async (orderId: string) => (await orders.captureOrder({ id: orderId })).result.purchaseUnits![0]!.payments!.captures![0]!;

beforeAll(async () => {
  srv = await startTestServer({ apps: ["paypal"] });
  client = new Client({ environment: Environment.Sandbox, clientCredentialsAuthCredentials: { oAuthClientId: srv.sandbox.publicKey, oAuthClientSecret: srv.sandbox.secretKey }, unstable_httpClientOptions: { adapter: aimAt(srv.url) } });
  orders = new OrdersController(client);
  payments = new PaymentsController(client);
});
afterEach(async () => {
  srv.core.setBehavior(sb(), "paypal", { mode: "normal" });
  srv.core.store.setWebhookTarget(sb(), "paypal", null);
  srv.core.clock = () => Date.now();
  setSetting({ autoApprove: true, nextCapture: "completed", platformEvents: false });
  const list = (await (await raw("/v1/notifications/webhooks")).json()) as any;
  for (const w of list.webhooks ?? []) await raw(`/v1/notifications/webhooks/${w.id}`, { method: "DELETE" });
});
afterAll(async () => {
  await waitFor(() => srv.core.store.listDeliveries(sb(), { limit: 500 }).every((d) => d.state !== "pending"), 3000).catch(() => {});
  await srv.stop();
});

describe("PayPal: access tokens", () => {
  it("answers the client-credentials token the way PayPal does (client ID = public key, secret = secret key)", async () => {
    const r = await fetch(`${base()}/v1/oauth2/token`, { method: "POST", headers: { authorization: basic(), "content-type": "application/x-www-form-urlencoded" }, body: "grant_type=client_credentials" });
    expect(r.status).toBe(200);
    const t = (await r.json()) as any;
    expect(Object.keys(t).sort()).toEqual(["access_token", "app_id", "expires_in", "nonce", "scope", "token_type"]);
    expect(t.access_token).toMatch(/^A21AAK/);
    expect(t).toMatchObject({ token_type: "Bearer", expires_in: 32400 });
    expect(t.app_id).toMatch(/^APP-[0-9A-Z]{17}$/);
    expect(t.scope).toContain("https://uri.paypal.com/services/payments/refund");
    expect(t.nonce).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z/);
    expect(sentences()).toContain("Gave your app a PayPal access token (good for 9 hours)");
  });

  it("every answer carries PayPal's debug id header, and an error's is the one in its body", async () => {
    const ok = await raw("/v1/notifications/webhooks");
    expect(ok.headers.get("paypal-debug-id")).toMatch(/^[0-9a-f]{13}$/);
    const bad = await raw("/v2/checkout/orders/NOPE");
    expect(bad.headers.get("paypal-debug-id")).toBe(((await bad.json()) as any).debug_id);
  });

  it("the SDK's own client-credentials flow gets and keeps a token", async () => {
    const t = await client.clientCredentialsAuthManager.fetchToken();
    expect(t.accessToken).toMatch(/^A21AAK/);
    expect(t.tokenType).toBe("Bearer");
    expect(num(t.expiresIn)).toBe(32400);
  });

  it("refuses wrong credentials with PayPal's invalid_client", async () => {
    const wrongSecret = await fetch(`${base()}/v1/oauth2/token`, { method: "POST", headers: { authorization: basic(srv.sandbox.publicKey, "lk_secret_deadbeefdeadbeef"), "content-type": "application/x-www-form-urlencoded" }, body: "grant_type=client_credentials" });
    expect(wrongSecret.status).toBe(401);
    expect(await wrongSecret.json()).toEqual({ error: "invalid_client", error_description: "Client Authentication failed" });
    const wrongId = await fetch(`${base()}/v1/oauth2/token`, { method: "POST", headers: { authorization: basic("AXxNotThisSandbox", srv.sandbox.secretKey), "content-type": "application/x-www-form-urlencoded" }, body: "grant_type=client_credentials" });
    expect(wrongId.status).toBe(401);
    expect(((await wrongId.json()) as any).error).toBe("invalid_client");
    const none = await fetch(`${base()}/v1/oauth2/token`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: "grant_type=client_credentials" });
    expect(none.status).toBe(401);
    expect(((await none.json()) as any).error).toBe("invalid_client");
    const bad = new Client({ environment: Environment.Sandbox, clientCredentialsAuthCredentials: { oAuthClientId: srv.sandbox.publicKey, oAuthClientSecret: "nope" }, unstable_httpClientOptions: { adapter: aimAt(srv.url) } });
    const err = await failure(new OrdersController(bad).getOrder({ id: "X" }));
    expect(err.status).toBe(401);
    expect(err.body.error).toBe("invalid_client");
  });

  it("needs grant_type=client_credentials", async () => {
    const r = await fetch(`${base()}/v1/oauth2/token`, { method: "POST", headers: { authorization: basic(), "content-type": "application/x-www-form-urlencoded" }, body: "" });
    expect(r.status).toBe(400);
    expect(((await r.json()) as any).error).toBe("invalid_request");
    const other = await fetch(`${base()}/v1/oauth2/token`, { method: "POST", headers: { authorization: basic(), "content-type": "application/x-www-form-urlencoded" }, body: "grant_type=password" });
    expect(((await other.json()) as any).error).toBe("unsupported_grant_type");
  });

  it("every other call needs the access token, and a secret key as a Bearer token is refused", async () => {
    for (const bearer of [null, srv.sandbox.secretKey, "A21AAKnonsense", srv.sandbox.publicKey]) {
      const r = await raw("/v2/checkout/orders/ANYTHING", { bearer });
      expect(r.status).toBe(bearer === srv.sandbox.publicKey ? 403 : 401);
      const body = (await r.json()) as any;
      expect(body.name).toBe(bearer === srv.sandbox.publicKey ? "NOT_AUTHORIZED" : "AUTHENTICATION_FAILURE");
      expect(typeof body.message).toBe("string");
      expect(body.debug_id).toMatch(/^[0-9a-f]{13}$/);
      expect(body.links[0].rel).toBe("information_link");
    }
    const basicOnly = await fetch(`${base()}/v2/checkout/orders/ANYTHING`, { headers: { authorization: basic() } });
    expect(basicOnly.status).toBe(401);
    expect(rows().find((r) => r.sentence === "PayPal turned away a call: it needs an access token")!.detail.whyFailed?.text).toContain("access token");
  });

  it("an access token stops working after 9 hours", async () => {
    const t = await token();
    expect((await raw("/v2/checkout/orders/NOPE", { bearer: t })).status).toBe(404);
    srv.core.clock = () => Date.now() + 10 * 3600_000;
    const late = await raw("/v2/checkout/orders/NOPE", { bearer: t });
    expect(late.status).toBe(401);
    expect(((await late.json()) as any).name).toBe("AUTHENTICATION_FAILURE");
  });

  it("a token belongs to its sandbox", async () => {
    const other = srv.core.createSandbox({ name: "paypal-other" });
    srv.core.store.setAppEnabled(other.id, "paypal", true);
    const t = (await (await fetch(`${base()}/v1/oauth2/token`, { method: "POST", headers: { authorization: basic(other.publicKey, other.secretKey), "content-type": "application/x-www-form-urlencoded" }, body: "grant_type=client_credentials" })).json()) as any;
    const id = await make("12.00");
    const theirs = await raw(`/v2/checkout/orders/${id}`, { bearer: t.access_token });
    expect(theirs.status).toBe(404);
    expect(((await theirs.json()) as any).name).toBe("RESOURCE_NOT_FOUND");
  });

  it("answers GET /v1/identity/oauth2/userinfo", async () => {
    const u = (await (await raw("/v1/identity/oauth2/userinfo?schema=paypalv1.1")).json()) as any;
    expect(u).toMatchObject({ name: "Maple Crew HQ", account_type: "BUSINESS" });
    expect(u.emails[0]).toMatchObject({ primary: true, confirmed: true });
  });
});

describe("PayPal: creating and showing orders", () => {
  it("creates an order: short answer by default, with HATEOAS links (an approve link among them)", async () => {
    const r = await orders.createOrder({ ...sale("350.00"), paypalRequestId: rid() });
    expect(r.statusCode).toBe(201);
    const o = r.result;
    expect(o.id).toMatch(ids.order);
    expect(o.status).toBe("CREATED");
    expect(o.purchaseUnits).toBeUndefined();
    expect(o.links!.map((l) => l.rel)).toEqual(["self", "approve", "update", "capture"]);
    expect(o.links!.find((l) => l.rel === "self")).toMatchObject({ method: "GET", href: `${base()}/v2/checkout/orders/${o.id}` });
    expect(o.links!.find((l) => l.rel === "approve")!.href).toContain(`/checkoutnow?token=${o.id}`);
    expect(o.links!.find((l) => l.rel === "capture")).toMatchObject({ method: "POST" });
    expect(sentences()).toContain("Created a $350.00 PayPal order (waiting for the buyer to approve)");
    const row = rows().find((x) => x.path === "/v2/checkout/orders" && x.method === "POST")!;
    expect(row.title).toBe("Create order");
    expect(row.tag).toBe("payments");
    expect(row.detail.idempotencyKey).toBeTruthy();
  });

  it("answers the whole order with Prefer: return=representation, and shows it later", async () => {
    const r = await orders.createOrder({ body: { intent: CheckoutPaymentIntent.Capture, purchaseUnits: [{ referenceId: "inv-1043", description: "Spring cleanup", customId: "cust-9", invoiceId: "INV-1043", amount: { currencyCode: "USD", value: "315.00", breakdown: { itemTotal: { currencyCode: "USD", value: "270.00" }, shipping: { currencyCode: "USD", value: "45.00" } } }, items: [{ name: "Spring cleanup", quantity: "1", unitAmount: { currencyCode: "USD", value: "270.00" } }] }] }, prefer: "return=representation" });
    const o = r.result;
    expect(o.intent).toBe("CAPTURE");
    expect(o.createTime).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
    const u = o.purchaseUnits![0]!;
    expect(u).toMatchObject({ referenceId: "inv-1043", description: "Spring cleanup", customId: "cust-9", invoiceId: "INV-1043" });
    expect(u.amount).toMatchObject({ currencyCode: "USD", value: "315.00" });
    expect(u.amount!.breakdown!.itemTotal!.value).toBe("270.00");
    expect(u.payee!.emailAddress).toBe("payments@maplecrew.example");
    expect(u.payee!.merchantId).toMatch(/^[2-9A-HJ-NP-Z]{13}$/);
    const got = await orders.getOrder({ id: o.id! });
    expect(got.result).toMatchObject({ id: o.id, status: "CREATED", intent: "CAPTURE" });
    expect(got.result.purchaseUnits![0]!.items![0]!.name).toBe("Spring cleanup");
    // the raw JSON is PayPal's snake_case, with times to the second
    const rawBody = (await (await raw(`/v2/checkout/orders/${o.id}`)).json()) as any;
    expect(rawBody.create_time).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
    expect(rawBody.purchase_units[0].amount.value).toBe("315.00");
  });

  it("the same PayPal-Request-Id answers the same order, without making another", async () => {
    const id = rid("same");
    const a = await orders.createOrder({ ...sale("20.00"), paypalRequestId: id });
    expect(a.statusCode).toBe(201);
    const b = await orders.createOrder({ ...sale("20.00"), paypalRequestId: id });
    expect(b.result.id).toBe(a.result.id);
    expect(b.statusCode).toBe(200); // "A successful response to an idempotent request returns the HTTP 200 OK status code"
    const c = await orders.createOrder({ ...sale("20.00"), paypalRequestId: rid() });
    expect(c.result.id).not.toBe(a.result.id);
    // a repeat shows the order as it is now, not the first answer
    await orders.captureOrder({ id: a.result.id! });
    const later = await orders.createOrder({ ...sale("20.00"), paypalRequestId: id });
    expect(later.statusCode).toBe(200);
    expect(later.result).toMatchObject({ id: a.result.id, status: "COMPLETED" });
  });

  it("changes an order with PATCH (204), and refuses what cannot be changed", async () => {
    const id = await make("100.00");
    const r = await orders.patchOrder({ id, body: [{ op: PatchOp.Replace, path: "/purchase_units/@reference_id=='default'/amount", value: { currency_code: "USD", value: "125.00" } }, { op: PatchOp.Add, path: "/purchase_units/@reference_id=='default'/description", value: "Now with edging" }] });
    expect(r.statusCode).toBe(204);
    const got = (await orders.getOrder({ id })).result.purchaseUnits![0]!;
    expect(got.amount!.value).toBe("125.00");
    expect(got.description).toBe("Now with edging");
    const intent = await failure(orders.patchOrder({ id, body: [{ op: PatchOp.Replace, path: "/intent", value: "AUTHORIZE" }] }));
    expect(intent.status).toBe(422);
    expect(intent.body.details[0].issue).toBe("CANNOT_MODIFY_INTENT");
    const field = await failure(orders.patchOrder({ id, body: [{ op: PatchOp.Replace, path: "/payer/email_address", value: "x@y.z" }] }));
    expect(field.body.details[0].issue).toBe("FIELD_NOT_PATCHABLE");
    await captureOf(id);
    const done = await failure(orders.patchOrder({ id, body: [{ op: PatchOp.Replace, path: "/purchase_units/@reference_id=='default'/description", value: "late" }] }));
    expect(done.status).toBe(422);
    expect(done.body.details[0].issue).toBe("ORDER_ALREADY_COMPLETED");
  });

  it("says RESOURCE_NOT_FOUND with INVALID_RESOURCE_ID for an order that isn't there", async () => {
    const e = await failure(orders.getOrder({ id: "5O190127TN364715T" }));
    expect(e.status).toBe(404);
    expect(e.body).toMatchObject({ name: "RESOURCE_NOT_FOUND", message: "The specified resource does not exist." });
    expect(e.body.details[0]).toMatchObject({ issue: "INVALID_RESOURCE_ID" });
    expect(e.body.debug_id).toBeTruthy();
    expect(e.body.links[0]).toMatchObject({ rel: "information_link", method: "GET" });
  });

  describe("PayPal's checks, with its error names and the field they are about", () => {
    const post = async (json: unknown) => {
      const r = await raw("/v2/checkout/orders", { method: "POST", json });
      return { status: r.status, body: (await r.json()) as any };
    };
    const unit = (amount: unknown, extra: Record<string, unknown> = {}) => ({ intent: "CAPTURE", purchase_units: [{ amount, ...extra }] });

    it("a missing intent, units, currency or value is a 400 INVALID_REQUEST naming the field", async () => {
      let r = await post({ purchase_units: [{ amount: { currency_code: "USD", value: "1.00" } }] });
      expect(r.status).toBe(400);
      expect(r.body).toMatchObject({ name: "INVALID_REQUEST", message: "Request is not well-formed, syntactically incorrect, or violates schema." });
      expect(r.body.details[0]).toMatchObject({ field: "/intent", location: "body", issue: "MISSING_REQUIRED_PARAMETER", description: "A required field / parameter is missing." });
      r = await post({ intent: "CAPTURE" });
      expect(r.body.details[0]).toMatchObject({ field: "/purchase_units", issue: "MISSING_REQUIRED_PARAMETER" });
      r = await post({ intent: "CAPTURE", purchase_units: [] });
      expect(r.body.details[0].issue).toBe("INVALID_ARRAY_MIN_ITEMS");
      r = await post({ intent: "SELL", purchase_units: [{ amount: { currency_code: "USD", value: "1.00" } }] });
      expect(r.body.details[0]).toMatchObject({ field: "/intent", issue: "INVALID_PARAMETER_VALUE", value: "SELL" });
      r = await post(unit({ value: "1.00" }));
      expect(r.body.details[0]).toMatchObject({ field: "/purchase_units/0/amount/currency_code", issue: "MISSING_REQUIRED_PARAMETER" });
      r = await post(unit({ currency_code: "USD" }));
      expect(r.body.details[0]).toMatchObject({ field: "/purchase_units/0/amount/value", issue: "MISSING_REQUIRED_PARAMETER" });
      r = await post(unit(undefined));
      expect(r.body.details[0]).toMatchObject({ field: "/purchase_units/0/amount" });
      r = await post(unit({ currency_code: "USD", value: "ten" }));
      expect(r.body.details[0]).toMatchObject({ issue: "INVALID_PARAMETER_SYNTAX", field: "/purchase_units/0/amount/value" });
    });

    it("amounts that break PayPal's rules are 422 UNPROCESSABLE_ENTITY", async () => {
      let r = await post(unit({ currency_code: "USD", value: "10.001" }));
      expect(r.status).toBe(422);
      expect(r.body).toMatchObject({ name: "UNPROCESSABLE_ENTITY", message: "The requested action could not be performed, semantically incorrect, or failed business validation." });
      expect(r.body.details[0].issue).toBe("DECIMAL_PRECISION");
      r = await post(unit({ currency_code: "USD", value: "0.00" }));
      expect(r.body.details[0].issue).toBe("CANNOT_BE_ZERO_OR_NEGATIVE");
      r = await post(unit({ currency_code: "XXX", value: "1.00" }));
      expect(r.body.details[0]).toMatchObject({ issue: "INVALID_CURRENCY_CODE", field: "/purchase_units/0/amount/currency_code" });
      r = await post(unit({ currency_code: "JPY", value: "100.50" }));
      expect(r.body.details[0].issue).toBe("DECIMAL_PRECISION");
      expect((await post(unit({ currency_code: "JPY", value: "1500" }))).status).toBe(201);
      r = await post(unit({ currency_code: "USD", value: "50.00", breakdown: { item_total: { currency_code: "USD", value: "30.00" }, shipping: { currency_code: "USD", value: "5.00" } } }));
      expect(r.body.details[0]).toMatchObject({ issue: "AMOUNT_MISMATCH" });
      r = await post(unit({ currency_code: "USD", value: "30.00", breakdown: { item_total: { currency_code: "USD", value: "30.00" } } }, { items: [{ name: "Edging", quantity: "2", unit_amount: { currency_code: "USD", value: "10.00" } }] }));
      expect(r.body.details[0].issue).toBe("ITEM_TOTAL_MISMATCH");
      r = await post(unit({ currency_code: "USD", value: "30.00" }, { items: [{ name: "Edging", quantity: "3", unit_amount: { currency_code: "USD", value: "10.00" } }] }));
      expect(r.body.details[0].issue).toBe("ITEM_TOTAL_REQUIRED");
      r = await post({ intent: "CAPTURE", purchase_units: [{ reference_id: "a", amount: { currency_code: "USD", value: "1.00" } }, { reference_id: "b", amount: { currency_code: "EUR", value: "1.00" } }] });
      expect(r.body.details[0].issue).toBe("MULTI_CURRENCY_ORDER");
      r = await post({ intent: "CAPTURE", purchase_units: [{ amount: { currency_code: "USD", value: "1.00" } }, { amount: { currency_code: "USD", value: "1.00" } }] });
      expect(r.body.details[0].issue).toBe("REFERENCE_ID_REQUIRED");
    });

    it("tells Activity what went wrong, with attention only where it needs a look", async () => {
      await post({ intent: "CAPTURE", purchase_units: [{ amount: { currency_code: "USD", value: "10.001" } }] });
      const row = rows().find((r) => r.httpStatus === 422 && r.path === "/v2/checkout/orders")!;
      expect(row.sentence).toMatch(/^PayPal turned down a new order \(DECIMAL_PRECISION\)/);
    });
  });
});

describe("PayPal: capturing an order", () => {
  it("captures it and answers a COMPLETED order with its capture, the way PayPal does", async () => {
    const id = await make("100.00");
    const r = await orders.captureOrder({ id, paypalRequestId: rid("cap") });
    expect(r.statusCode).toBe(201);
    const o = r.result;
    expect(o.status).toBe("COMPLETED");
    expect(o.paymentSource!.paypal!.emailAddress).toBe("dana.whitfield@personal.example.com");
    expect(o.paymentSource!.paypal!.name).toMatchObject({ givenName: "Dana", surname: "Whitfield" });
    expect(o.paymentSource!.paypal!.accountId).toMatch(/^[0-9A-Z]{13}$/);
    expect(o.payer).toMatchObject({ payerId: "QYR5Z8XDVJNXQ", emailAddress: "dana.whitfield@personal.example.com" });
    const u = o.purchaseUnits![0]!;
    expect(u.shipping!.address).toMatchObject({ countryCode: "US", adminArea2: "Maple Ridge" });
    const c = u.payments!.captures![0]!;
    expect(c.id).toMatch(ids.order);
    expect(c).toMatchObject({ status: "COMPLETED", finalCapture: true });
    expect(c.amount).toMatchObject({ currencyCode: "USD", value: "100.00" });
    expect(c.sellerProtection).toMatchObject({ status: "ELIGIBLE", disputeCategories: ["ITEM_NOT_RECEIVED", "UNAUTHORIZED_TRANSACTION"] });
    expect(c.sellerReceivableBreakdown!.grossAmount!.value).toBe("100.00");
    expect(c.sellerReceivableBreakdown!.paypalFee!.value).toBe("3.98");
    expect(c.sellerReceivableBreakdown!.netAmount!.value).toBe("96.02");
    expect(c.links!.map((l) => l.rel)).toEqual(["self", "refund", "up"]);
    expect(c.links![1]).toMatchObject({ method: "POST", href: `${base()}/v2/payments/captures/${c.id}/refund` });
    expect(c.links![2]).toMatchObject({ method: "GET", href: `${base()}/v2/checkout/orders/${id}` });
    expect(o.links!.map((l) => l.rel)).toEqual(["self"]);
    // "By default, the response is minimal": PayPal's sample has these keys and no intent, amount or times
    const wire = (await (await raw(`/v2/checkout/orders/${await make("15.00")}/capture`, { method: "POST", json: {} })).json()) as any;
    expect(Object.keys(wire).sort()).toEqual(["id", "links", "payer", "payment_source", "purchase_units", "status"]);
    expect(Object.keys(wire.purchase_units[0]).sort()).toEqual(["payments", "reference_id", "shipping"]);
    expect(o.intent).toBeUndefined();
    expect(u.amount).toBeUndefined();
    // Prefer: return=representation answers the whole order
    const whole = (await orders.captureOrder({ id: await make("15.00"), prefer: "return=representation" })).result;
    expect(whole.intent).toBe("CAPTURE");
    expect(whole.purchaseUnits![0]!.amount!.value).toBe("15.00");
    expect(whole.createTime).toBeTruthy();
    expect(sentences()).toContain("Took a $100.00 PayPal payment from Dana Whitfield (approved automatically)");
    const row = rows().find((x) => x.path.endsWith("/capture") && x.method === "POST")!;
    expect(row.title).toBe("Capture Dana Whitfield");
    expect(row.tag).toBe("payments");
  });

  it("a second capture is 422 ORDER_ALREADY_CAPTURED, unless it repeats the same PayPal-Request-Id", async () => {
    const id = await make("40.00");
    const key = rid("cap");
    const first = await orders.captureOrder({ id, paypalRequestId: key });
    expect(first.statusCode).toBe(201);
    const again = await failure(orders.captureOrder({ id }));
    expect(again.status).toBe(422);
    expect(again.body).toMatchObject({ name: "UNPROCESSABLE_ENTITY" });
    expect(again.body.details[0]).toMatchObject({ issue: "ORDER_ALREADY_CAPTURED", description: "Order already captured.If 'intent=CAPTURE' only one capture per order is allowed." });
    // the repeat is 200, and shows the capture as it is now (refunded since), not the first answer
    const capId = first.result.purchaseUnits![0]!.payments!.captures![0]!.id!;
    await payments.refundCapturedPayment({ captureId: capId });
    const replay = await orders.captureOrder({ id, paypalRequestId: key });
    expect(replay.statusCode).toBe(200);
    expect(replay.result.purchaseUnits![0]!.payments!.captures![0]).toMatchObject({ id: capId, status: "REFUNDED" });
  });

  it("with auto-approve off, an order the buyer has not approved is 422 ORDER_NOT_APPROVED, and says why", async () => {
    setSetting({ autoApprove: false });
    const id = await make("60.00");
    const e = await failure(orders.captureOrder({ id }));
    expect(e.status).toBe(422);
    expect(e.body.details[0].issue).toBe("ORDER_NOT_APPROVED");
    const row = rows().find((r) => r.httpStatus === 422 && r.path.endsWith("/capture"))!;
    expect(row.attention).toBe(true);
    expect(row.detail.whyFailed).toMatchObject({ linkLabel: "Change in PayPal settings", to: "/services/paypal" });
    expect(row.detail.whyFailed!.text).toContain("auto-approve is off");
    expect((await orders.getOrder({ id })).result.status).toBe("CREATED");
  });

  it("the buyer approves on the approve link's page, comes back to the return URL, and the order can be captured", async () => {
    setSetting({ autoApprove: false });
    const created = await orders.createOrder({ body: { intent: CheckoutPaymentIntent.Capture, purchaseUnits: [{ amount: { currencyCode: "USD", value: "75.00" } }], applicationContext: { returnUrl: "https://shop.example/return", cancelUrl: "https://shop.example/cancel", brandName: "Maple Crew" } } });
    const id = created.result.id!;
    const approve = created.result.links!.find((l) => l.rel === "approve")!.href;
    const page = await fetch(approve);
    expect(page.status).toBe(200);
    expect(page.headers.get("content-type")).toContain("text/html");
    const html = await page.text();
    expect(html).toContain("$75.00");
    expect(html).toContain("Approve payment");
    expect(html).toContain("not PayPal");
    // the approve button posts a form
    const posted = await fetch(`${base()}/checkoutnow`, { method: "POST", redirect: "manual", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ token: id, sb: sb(), buyer: "9XK3M7LPDQ2HW", action: "approve" }) });
    expect(posted.status).toBe(303);
    const back = new URL(posted.headers.get("location")!);
    expect(back.origin + back.pathname).toBe("https://shop.example/return");
    expect(back.searchParams.get("token")).toBe(id);
    expect(back.searchParams.get("PayerID")).toBe("9XK3M7LPDQ2HW");
    const approved = (await orders.getOrder({ id })).result;
    expect(approved.status).toBe("APPROVED");
    expect(approved.payer!.name).toMatchObject({ givenName: "Marcus", surname: "Ortega" });
    expect(approved.links!.map((l) => l.rel)).toEqual(["self", "update", "capture"]);
    const done = await orders.captureOrder({ id });
    expect(done.result.status).toBe("COMPLETED");
    expect(sentences()).toContain("Marcus Ortega approved a $75.00 PayPal order");
    expect(sentences()).toContain("Took a $75.00 PayPal payment from Marcus Ortega");
  });

  it("cancelling at the page sends the buyer to the cancel URL, and the page is only for orders still waiting", async () => {
    setSetting({ autoApprove: false });
    const created = await orders.createOrder({ body: { intent: CheckoutPaymentIntent.Capture, purchaseUnits: [{ amount: { currencyCode: "USD", value: "15.00" } }], applicationContext: { returnUrl: "https://shop.example/return", cancelUrl: "https://shop.example/cancel" } } });
    const id = created.result.id!;
    const cancelled = await fetch(`${base()}/checkoutnow`, { method: "POST", redirect: "manual", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ token: id, sb: sb(), action: "cancel" }) });
    expect(cancelled.headers.get("location")).toBe(`https://shop.example/cancel?token=${id}`);
    expect((await orders.getOrder({ id })).result.status).toBe("CREATED");
    expect((await fetch(`${base()}/checkoutnow?token=NOPE&sb=${sb()}`)).status).toBe(404);
    expect((await fetch(`${base()}/checkoutnow?token=${id}`)).status).toBe(401);
    // a javascript: return address is never followed
    const evil = await orders.createOrder({ body: { intent: CheckoutPaymentIntent.Capture, purchaseUnits: [{ amount: { currencyCode: "USD", value: "5.00" } }], applicationContext: { returnUrl: "javascript:alert(1)" } } });
    const r = await fetch(`${base()}/checkoutnow`, { method: "POST", redirect: "manual", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ token: evil.result.id!, sb: sb(), action: "approve" }) });
    expect(r.status).toBe(200);
    expect(r.headers.get("location")).toBeNull();
  });

  it("an order made with payment_source.paypal waits for the payer (PAYER_ACTION_REQUIRED, a payer-action link)", async () => {
    const r = await orders.createOrder({ body: { intent: CheckoutPaymentIntent.Capture, purchaseUnits: [{ amount: { currencyCode: "USD", value: "22.00" } }], paymentSource: { paypal: { experienceContext: { returnUrl: "https://shop.example/r", cancelUrl: "https://shop.example/c" } } } } });
    expect(r.result.status).toBe("PAYER_ACTION_REQUIRED");
    expect(r.result.links!.map((l) => l.rel)).toEqual(["self", "payer-action", "update", "capture"]);
  });

  it("the next-capture setting declines the next capture once, and the order is still there to try again", async () => {
    const id = await make("33.00");
    setSetting({ nextCapture: "declined" });
    const e = await failure(orders.captureOrder({ id }));
    expect(e.status).toBe(422);
    expect(e.body.details[0].issue).toBe("INSTRUMENT_DECLINED");
    expect(rows().find((r) => r.httpStatus === 422 && r.path.endsWith("/capture"))!.detail.whyFailed!.text).toContain("next capture was set to be declined");
    expect((await orders.captureOrder({ id })).result.status).toBe("COMPLETED");
  });
});

describe("PayPal: negative testing with PayPal-Mock-Response", () => {
  it("INSTRUMENT_DECLINED on a capture is PayPal's 422, nothing changes, and Activity says why", async () => {
    const id = await make("88.00");
    const e = await failure(orders.captureOrder({ id, paypalMockResponse: JSON.stringify({ mock_application_codes: "INSTRUMENT_DECLINED" }) }));
    expect(e.status).toBe(422);
    expect(e.body).toMatchObject({ name: "UNPROCESSABLE_ENTITY", message: "The requested action could not be performed, semantically incorrect, or failed business validation." });
    expect(e.body.details[0]).toEqual({ issue: "INSTRUMENT_DECLINED", description: "The instrument presented was either declined by the processor or bank, or it can't be used for this payment." });
    expect(e.body.links[0].href).toContain("#error-INSTRUMENT_DECLINED");
    expect((await orders.getOrder({ id })).result.status).toBe("CREATED");
    const row = rows().find((r) => r.httpStatus === 422 && r.path.endsWith("/capture"))!;
    expect(row.sentence).toBe("PayPal turned down the payment for a $88.00 order (INSTRUMENT_DECLINED): The instrument presented was either declined by the processor or bank, or it can't be used for this payment");
    expect(row.attention).toBe(true);
    expect(row.detail.whyFailed!.text).toContain("PayPal-Mock-Response");
    expect((await orders.captureOrder({ id })).result.status).toBe("COMPLETED");
  });

  it.each([
    ["TRANSACTION_REFUSED", 422, "UNPROCESSABLE_ENTITY"],
    ["PAYER_ACCOUNT_RESTRICTED", 422, "UNPROCESSABLE_ENTITY"],
    ["PAYEE_ACCOUNT_RESTRICTED", 422, "UNPROCESSABLE_ENTITY"],
    ["DUPLICATE_INVOICE_ID", 422, "UNPROCESSABLE_ENTITY"],
    ["INTERNAL_SERVER_ERROR", 500, "INTERNAL_SERVER_ERROR"],
    ["PERMISSION_DENIED", 403, "NOT_AUTHORIZED"],
    ["INVALID_RESOURCE_ID", 404, "RESOURCE_NOT_FOUND"],
  ])("%s makes a call end as PayPal's %i %s", async (code, status, name) => {
    const e = await failure(orders.createOrder({ ...sale("5.00"), paypalMockResponse: JSON.stringify({ mock_application_codes: code }) }));
    expect(e.status).toBe(status);
    expect(e.body.name).toBe(name);
    expect(e.body.details[0].issue).toBe(code);
  });

  it("works on refunds and authorizations too, and an unknown code is ignored", async () => {
    const cap = await captureOf(await make("50.00"));
    const e = await failure(payments.refundCapturedPayment({ captureId: cap.id!, body: {}, paypalMockResponse: JSON.stringify({ mock_application_codes: "REFUND_FAILED_INSUFFICIENT_FUNDS" }) }));
    expect(e.body.details[0].issue).toBe("REFUND_FAILED_INSUFFICIENT_FUNDS");
    expect((await payments.getCapturedPayment({ captureId: cap.id! })).result.status).toBe("COMPLETED");
    const fine = await orders.createOrder({ ...sale("5.00"), paypalMockResponse: JSON.stringify({ mock_application_codes: "NOT_A_REAL_CODE" }) });
    expect(fine.statusCode).toBe(201);
  });
});

describe("PayPal: payments, refunds and authorizations", () => {
  it("shows a capture, refunds part of it, then the rest, and refuses more", async () => {
    const orderId = await make("100.00");
    const cap = await captureOf(orderId);
    const shown = (await payments.getCapturedPayment({ captureId: cap.id! })).result;
    expect(shown).toMatchObject({ id: cap.id, status: "COMPLETED" });
    expect(shown.supplementaryData!.relatedIds!.orderId).toBe(orderId);

    const part = await payments.refundCapturedPayment({ captureId: cap.id!, body: { amount: { currencyCode: "USD", value: "30.00" }, noteToPayer: "Skipped the back lot", invoiceId: "INV-REF-1" }, paypalRequestId: rid("rf"), prefer: "return=representation" });
    expect(part.statusCode).toBe(201);
    const r = part.result;
    expect(r.id).toMatch(ids.order);
    expect(r).toMatchObject({ status: "COMPLETED", noteToPayer: "Skipped the back lot", invoiceId: "INV-REF-1" });
    expect(r.amount).toMatchObject({ currencyCode: "USD", value: "30.00" });
    expect(r.sellerPayableBreakdown!.grossAmount!.value).toBe("30.00");
    expect(r.sellerPayableBreakdown!.totalRefundedAmount!.value).toBe("30.00");
    expect(r.links!.map((l) => l.rel)).toEqual(["self", "up"]);
    expect((await payments.getCapturedPayment({ captureId: cap.id! })).result.status).toBe("PARTIALLY_REFUNDED");
    expect(sentences()).toContain("Refunded $30.00 to Dana Whitfield of $100.00");
    expect((await payments.getRefund({ refundId: r.id! })).result).toMatchObject({ id: r.id, status: "COMPLETED" });

    const tooMuch = await failure(payments.refundCapturedPayment({ captureId: cap.id!, body: { amount: { currencyCode: "USD", value: "80.00" } } }));
    expect(tooMuch.status).toBe(422);
    expect(tooMuch.body.details[0].issue).toBe("REFUND_AMOUNT_EXCEEDED");
    const wrongCurrency = await failure(payments.refundCapturedPayment({ captureId: cap.id!, body: { amount: { currencyCode: "EUR", value: "1.00" } } }));
    expect(wrongCurrency.body.details[0].issue).toBe("REFUND_CAPTURE_CURRENCY_MISMATCH");

    const rest = await payments.refundCapturedPayment({ captureId: cap.id! });
    expect(rest.statusCode).toBe(201);
    expect(rest.result.status).toBe("COMPLETED");
    expect(rest.result.links!.map((l) => l.rel)).toContain("self");
    expect((await payments.getCapturedPayment({ captureId: cap.id! })).result.status).toBe("REFUNDED");
    expect(sentences()).toContain("Refunded $70.00 to Dana Whitfield (the whole payment)");
    const none = await failure(payments.refundCapturedPayment({ captureId: cap.id!, body: {} }));
    expect(none.status).toBe(422);
    expect(none.body.details[0]).toMatchObject({ issue: "CAPTURE_FULLY_REFUNDED" });
    // the order lists its refunds
    const order = (await orders.getOrder({ id: orderId })).result.purchaseUnits![0]!.payments!;
    expect(order.refunds).toHaveLength(2);
  });

  it("answers the same refund for the same PayPal-Request-Id", async () => {
    const cap = await captureOf(await make("20.00"));
    const key = rid("rf");
    const a = await payments.refundCapturedPayment({ captureId: cap.id!, body: { amount: { currencyCode: "USD", value: "5.00" } }, paypalRequestId: key });
    const b = await payments.refundCapturedPayment({ captureId: cap.id!, body: { amount: { currencyCode: "USD", value: "5.00" } }, paypalRequestId: key });
    expect(b.result.id).toBe(a.result.id);
    expect(a.result.amount).toBeUndefined(); // the short answer
  });

  it("says RESOURCE_NOT_FOUND for a capture or refund that isn't there", async () => {
    expect((await failure(payments.getCapturedPayment({ captureId: "0AAAAAAAAAAAAAAAA" }))).status).toBe(404);
    expect((await failure(payments.getRefund({ refundId: "0AAAAAAAAAAAAAAAA" }))).body.name).toBe("RESOURCE_NOT_FOUND");
    expect((await failure(payments.refundCapturedPayment({ captureId: "0AAAAAAAAAAAAAAAA" }))).status).toBe(404);
  });

  it("authorizes an order, captures part of it (the rest stays held), then the rest, and refuses too much", async () => {
    const id = await make("200.00", CheckoutPaymentIntent.Authorize);
    const wrong = await failure(orders.captureOrder({ id }));
    expect(wrong.status).toBe(422);
    expect(wrong.body.details[0].issue).toBe("ACTION_DOES_NOT_MATCH_INTENT");
    expect(wrong.body.details[0].description).toBe("The order was created with an intent of `AUTHORIZE`. To complete authorization, use `/v2/checkout/orders/{order_id}/authorize`. Or, alternately create an order with an intent of `CAPTURE`.");
    expect((await failure(orders.authorizeOrder({ id: await make("5.00") }))).body.details[0].description).toContain("created with an intent to 'CAPTURE'");
    const auKey = rid("au");
    const r = await orders.authorizeOrder({ id, paypalRequestId: auKey });
    expect(r.statusCode).toBe(201);
    expect(r.result.intent).toBeUndefined(); // minimal by default, like capture
    expect(r.result.purchaseUnits![0]!.amount).toBeUndefined();
    expect((await orders.authorizeOrder({ id, paypalRequestId: auKey })).statusCode).toBe(200);
    expect(r.result.status).toBe("COMPLETED");
    const auth = r.result.purchaseUnits![0]!.payments!.authorizations![0]!;
    expect(auth.id).toMatch(ids.order);
    expect(auth.status).toBe("CREATED");
    expect(auth.amount!.value).toBe("200.00");
    expect(new Date(auth.expirationTime!).getTime()).toBeGreaterThan(Date.now() + 28 * 86_400_000);
    expect(auth.links!.map((l) => l.rel)).toEqual(["self", "capture", "void", "reauthorize", "up"]);
    expect(sentences()).toContain("Held $200.00 on Dana Whitfield's PayPal account (authorized, not captured yet)");
    expect((await orders.authorizeOrder({ id }).catch((e) => e)).statusCode).toBe(422);

    expect((await payments.getAuthorizedPayment({ authorizationId: auth.id! })).result.status).toBe("CREATED");
    const part = await payments.captureAuthorizedPayment({ authorizationId: auth.id!, body: { amount: { currencyCode: "USD", value: "150.00" }, finalCapture: false, invoiceId: "INV-PART-1" }, prefer: "return=representation" });
    expect(part.statusCode).toBe(201);
    expect(part.result).toMatchObject({ status: "COMPLETED", finalCapture: false, invoiceId: "INV-PART-1" });
    expect((await payments.getAuthorizedPayment({ authorizationId: auth.id! })).result.status).toBe("PARTIALLY_CAPTURED");
    const tooMuch = await failure(payments.captureAuthorizedPayment({ authorizationId: auth.id!, body: { amount: { currencyCode: "USD", value: "75.00" } } }));
    expect(tooMuch.body.details[0].issue).toBe("MAX_CAPTURE_AMOUNT_EXCEEDED");
    const last = await payments.captureAuthorizedPayment({ authorizationId: auth.id!, body: { finalCapture: true } });
    expect(last.result.id).toBeTruthy();
    // a capture made from an authorization points `up` at that authorization
    expect(last.result.links!.find((l) => l.rel === "up")!.href).toBe(`${base()}/v2/payments/authorizations/${auth.id}`);
    expect((await payments.getAuthorizedPayment({ authorizationId: auth.id! })).result.status).toBe("CAPTURED");
    const again = await failure(payments.captureAuthorizedPayment({ authorizationId: auth.id!, body: {} }));
    expect(again.body.details[0]).toMatchObject({ issue: "AUTHORIZATION_ALREADY_CAPTURED", description: "Authorization has already been captured." });
    // PREVIOUSLY_CAPTURED is the error for voiding it
    expect((await failure(payments.voidPayment({ authorizationId: auth.id! }))).body.details[0]).toMatchObject({ issue: "PREVIOUSLY_CAPTURED", description: "Authorization has been previously captured and hence cannot be voided." });
    const captured = (await orders.getOrder({ id })).result.purchaseUnits![0]!.payments!.captures!;
    expect(captured.map((c) => c.amount!.value)).toEqual(["150.00", "50.00"]);
  });

  it("voids an authorization (204); it cannot be captured or voided after", async () => {
    const id = await make("90.00", CheckoutPaymentIntent.Authorize);
    const auth = (await orders.authorizeOrder({ id })).result.purchaseUnits![0]!.payments!.authorizations![0]!;
    const v = await payments.voidPayment({ authorizationId: auth.id! });
    expect(v.statusCode).toBe(204);
    expect((await payments.getAuthorizedPayment({ authorizationId: auth.id! })).result.status).toBe("VOIDED");
    expect((await failure(payments.captureAuthorizedPayment({ authorizationId: auth.id!, body: {} }))).body.details[0].issue).toBe("AUTHORIZATION_VOIDED");
    expect((await failure(payments.voidPayment({ authorizationId: auth.id! }))).body.details[0].issue).toBe("PREVIOUSLY_VOIDED");
    expect(sentences()).toContain("Voided the $90.00 PayPal authorization from Dana Whitfield");
  });

  it("reauthorize: refused in the three-day honor period, then a new authorization for the same hold", async () => {
    const DAY = 86_400_000;
    const id = await make("100.00", CheckoutPaymentIntent.Authorize);
    const auth = (await orders.authorizeOrder({ id })).result.purchaseUnits![0]!.payments!.authorizations![0]!;
    const soon = await failure(payments.reauthorizePayment({ authorizationId: auth.id! }));
    expect(soon.status).toBe(422);
    expect(soon.body.details[0]).toMatchObject({ issue: "REAUTHORIZATION_TOO_SOON", description: "Re-authorization is not allowed within the three-day honor period." });

    const t0 = Date.now();
    srv.core.clock = () => t0 + 4 * DAY;
    // up to 115% of the original, and no more than $75 over it
    const over = await failure(payments.reauthorizePayment({ authorizationId: auth.id!, body: { amount: { currencyCode: "USD", value: "115.01" } } }));
    expect(over.body.details[0].issue).toBe("AUTHORIZATION_AMOUNT_EXCEEDED");
    const wrongCur = await failure(payments.reauthorizePayment({ authorizationId: auth.id!, body: { amount: { currencyCode: "EUR", value: "100.00" } } }));
    expect(wrongCur.body.details[0].issue).toBe("AUTH_CURRENCY_MISMATCH");
    const re = await payments.reauthorizePayment({ authorizationId: auth.id!, body: { amount: { currencyCode: "USD", value: "110.00" } }, prefer: "return=representation" });
    expect(re.statusCode).toBe(201);
    expect(re.result.id).toMatch(ids.order);
    expect(re.result.id).not.toBe(auth.id); // a new authorization, as in PayPal's samples
    expect(re.result).toMatchObject({ status: "CREATED", amount: { currencyCode: "USD", value: "110.00" } });
    expect(re.result.expirationTime).toBe(auth.expirationTime); // the original's 29 days are not extended
    expect(sentences().some((s) => s.startsWith("Reauthorized the PayPal hold on Dana Whitfield's account for $110.00"))).toBe(true);

    // the reauthorization has an honor period of its own, and is not itself reauthorized or voided
    expect((await failure(payments.reauthorizePayment({ authorizationId: auth.id! }))).body.details[0].issue).toBe("REAUTHORIZATION_TOO_SOON");
    expect((await failure(payments.reauthorizePayment({ authorizationId: re.result.id! }))).body.details[0].issue).toBe("REAUTHORIZATION_NOT_SUPPORTED");
    expect((await failure(payments.voidPayment({ authorizationId: re.result.id! }))).body.details[0].issue).toBe("CANNOT_BE_VOIDED");

    // both ids are the same hold: capturing through the new one uses up the original too
    const cap = await payments.captureAuthorizedPayment({ authorizationId: re.result.id!, body: {}, prefer: "return=representation" });
    expect(cap.result.amount!.value).toBe("110.00");
    expect((await payments.getAuthorizedPayment({ authorizationId: auth.id! })).result.status).toBe("CAPTURED");
    expect((await failure(payments.captureAuthorizedPayment({ authorizationId: auth.id!, body: {} }))).body.details[0].issue).toBe("AUTHORIZATION_ALREADY_CAPTURED");

    // past its 29 days an authorization cannot be captured
    srv.core.clock = () => Date.now();
    const old = (await orders.authorizeOrder({ id: await make("10.00", CheckoutPaymentIntent.Authorize) })).result.purchaseUnits![0]!.payments!.authorizations![0]!;
    const t1 = Date.now();
    srv.core.clock = () => t1 + 30 * DAY;
    expect((await failure(payments.captureAuthorizedPayment({ authorizationId: old.id!, body: {} }))).body.details[0]).toMatchObject({ issue: "AUTHORIZATION_EXPIRED", description: "An expired authorization cannot be captured." });
  });

  it("what is still held after a partial capture can be voided", async () => {
    const id = await make("100.00", CheckoutPaymentIntent.Authorize);
    const auth = (await orders.authorizeOrder({ id })).result.purchaseUnits![0]!.payments!.authorizations![0]!;
    await payments.captureAuthorizedPayment({ authorizationId: auth.id!, body: { amount: { currencyCode: "USD", value: "40.00" } } });
    expect((await payments.getAuthorizedPayment({ authorizationId: auth.id! })).result.status).toBe("PARTIALLY_CAPTURED");
    expect((await payments.voidPayment({ authorizationId: auth.id! })).statusCode).toBe(204);
    expect((await payments.getAuthorizedPayment({ authorizationId: auth.id! })).result.status).toBe("VOIDED");
    const wrongCurrency = await make("10.00", CheckoutPaymentIntent.Authorize);
    const a2 = (await orders.authorizeOrder({ id: wrongCurrency })).result.purchaseUnits![0]!.payments!.authorizations![0]!;
    const err = await failure(payments.captureAuthorizedPayment({ authorizationId: a2.id!, body: { amount: { currencyCode: "EUR", value: "1.00" } } }));
    expect(err.body.details[0]).toMatchObject({ issue: "AUTH_CAPTURE_CURRENCY_MISMATCH", description: "Currency of capture must be the same as currency of authorization." });
  });
});

describe("PayPal: webhooks, signed and verifiable", () => {
  const verifyOffline = async (hit: { headers: Record<string, any>; body: string }, webhookId: string) => {
    const id = String(hit.headers["paypal-transmission-id"]);
    const time = String(hit.headers["paypal-transmission-time"]);
    const sig = String(hit.headers["paypal-transmission-sig"]);
    const certUrl = String(hit.headers["paypal-cert-url"]);
    expect(hit.headers["paypal-auth-algo"]).toBe("SHA256withRSA");
    const pem = await (await fetch(certUrl)).text(); // the certificate is public: no key needed
    const cert = new X509Certificate(pem);
    expect(cert.verify(cert.publicKey)).toBe(true); // self-signed, well formed
    const text = (body: string) => `${id}|${time}|${webhookId}|${crc32(body) >>> 0}`;
    return { ok: crypto.verify("sha256", Buffer.from(text(hit.body)), cert.publicKey, Buffer.from(sig, "base64")), tampered: crypto.verify("sha256", Buffer.from(text(hit.body + " ")), cert.publicKey, Buffer.from(sig, "base64")), wrongId: crypto.verify("sha256", Buffer.from(`${id}|${time}|${webhookId}x|${crc32(hit.body) >>> 0}`), cert.publicKey, Buffer.from(sig, "base64")) };
  };

  it("registers, lists, reads, changes and deletes a webhook, in PayPal's shapes", async () => {
    const r = await raw("/v1/notifications/webhooks", { method: "POST", json: { url: "https://app.example/paypal-hook", event_types: [{ name: "PAYMENT.CAPTURE.COMPLETED" }, { name: "PAYMENT.CAPTURE.REFUNDED" }] } });
    expect(r.status).toBe(201);
    const w = (await r.json()) as any;
    expect(w.id).toMatch(ids.order);
    expect(w.url).toBe("https://app.example/paypal-hook");
    expect(w.event_types).toEqual([{ name: "PAYMENT.CAPTURE.COMPLETED", description: "A payment capture completes.", status: "ENABLED" }, { name: "PAYMENT.CAPTURE.REFUNDED", description: "A merchant refunds a payment capture.", status: "ENABLED" }]);
    expect(w.links.map((l: any) => l.rel)).toEqual(["self", "update", "delete"]);
    expect(sentences()).toContain("Registered https://app.example/paypal-hook for 2 PayPal events");
    const dup = await raw("/v1/notifications/webhooks", { method: "POST", json: { url: "https://app.example/paypal-hook", event_types: [{ name: "*" }] } });
    expect(dup.status).toBe(400);
    expect(((await dup.json()) as any).details[0].issue).toBe("WEBHOOK_URL_ALREADY_EXISTS");
    const bad = await raw("/v1/notifications/webhooks", { method: "POST", json: { url: "https://app.example/other" } });
    expect(((await bad.json()) as any).details[0]).toMatchObject({ issue: "MISSING_REQUIRED_PARAMETER", field: "/event_types" });
    expect((((await (await raw("/v1/notifications/webhooks")).json()) as any).webhooks as any[]).map((x) => x.id)).toEqual([w.id]);
    expect(((await (await raw(`/v1/notifications/webhooks/${w.id}`)).json()) as any).url).toBe(w.url);
    const patched = await raw(`/v1/notifications/webhooks/${w.id}`, { method: "PATCH", json: [{ op: "replace", path: "/event_types", value: [{ name: "*" }] }] });
    expect(((await patched.json()) as any).event_types[0].name).toBe("*");
    expect((await raw(`/v1/notifications/webhooks/${w.id}`, { method: "DELETE" })).status).toBe(204);
    const gone = await raw(`/v1/notifications/webhooks/${w.id}`);
    expect(gone.status).toBe(404);
    expect(((await gone.json()) as any).name).toBe("RESOURCE_NOT_FOUND");
  });

  it("a registered webhook gets only what it asked for, in PayPal's envelope, verified the real way (RSA-SHA256 over id|time|webhook id|crc32)", async () => {
    const rx = await receiver();
    try {
      const url = `${rx.url}/paypal`;
      const w = (await (await raw("/v1/notifications/webhooks", { method: "POST", json: { url, event_types: [{ name: "PAYMENT.CAPTURE.COMPLETED" }, { name: "PAYMENT.CAPTURE.REFUNDED" }] } })).json()) as any;
      const orderId = await make("120.00");
      const cap = await captureOf(orderId);
      await payments.refundCapturedPayment({ captureId: cap.id!, body: { amount: { currencyCode: "USD", value: "20.00" } } });
      await waitFor(() => rx.hits.length >= 2);
      await new Promise((r) => setTimeout(r, 150));
      const types = rx.hits.map((h) => JSON.parse(h.body).event_type);
      expect(types.sort()).toEqual(["PAYMENT.CAPTURE.COMPLETED", "PAYMENT.CAPTURE.REFUNDED"]);

      const completedHit = rx.hits.find((h) => JSON.parse(h.body).event_type === "PAYMENT.CAPTURE.COMPLETED")!;
      const e = JSON.parse(completedHit.body);
      expect(e.id).toMatch(/^WH-[0-9A-Z]{17}-[0-9A-Z]{17}$/);
      expect(e).toMatchObject({ event_version: "1.0", resource_type: "capture", resource_version: "2.0", event_type: "PAYMENT.CAPTURE.COMPLETED" });
      expect(e.create_time).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
      expect(e.summary).toBe("Payment completed for $ 120.0 USD");
      expect(e.resource).toMatchObject({ id: cap.id, status: "COMPLETED", amount: { currency_code: "USD", value: "120.00" }, supplementary_data: { related_ids: { order_id: orderId } } });
      expect(e.links.map((l: any) => l.rel)).toEqual(["self", "resend"]);
      for (const h of ["paypal-transmission-id", "paypal-transmission-time", "paypal-transmission-sig", "paypal-cert-url", "paypal-auth-algo"]) expect(completedHit.headers[h], h).toBeTruthy();
      expect(String(completedHit.headers["paypal-transmission-time"])).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);

      const refundHit = rx.hits.find((h) => JSON.parse(h.body).event_type === "PAYMENT.CAPTURE.REFUNDED")!;
      const re = JSON.parse(refundHit.body);
      expect(re).toMatchObject({ resource_type: "refund", summary: "A $ 20.0 USD capture payment was refunded" });
      expect(re.resource).toMatchObject({ status: "COMPLETED", amount: { currency_code: "USD", value: "20.00" } });

      for (const hit of rx.hits) {
        const v = await verifyOffline(hit, w.id);
        expect(v).toEqual({ ok: true, tampered: false, wrongId: false });
      }
      // and the same check through PayPal's own verify call, with the event as the app received it
      const verify = async (hit: typeof completedHit, over: Record<string, unknown> = {}) =>
        ((await (await raw("/v1/notifications/verify-webhook-signature", { method: "POST", json: { auth_algo: hit.headers["paypal-auth-algo"], cert_url: hit.headers["paypal-cert-url"], transmission_id: hit.headers["paypal-transmission-id"], transmission_sig: hit.headers["paypal-transmission-sig"], transmission_time: hit.headers["paypal-transmission-time"], webhook_id: w.id, webhook_event: JSON.parse(hit.body), ...over } })).json()) as any).verification_status;
      expect(await verify(completedHit)).toBe("SUCCESS");
      expect(await verify(refundHit)).toBe("SUCCESS");
      expect(await verify(completedHit, { webhook_id: "0AAAAAAAAAAAAAAAA" })).toBe("FAILURE");
      expect(await verify(completedHit, { webhook_event: { ...e, summary: "Payment completed for $ 1.0 USD" } })).toBe("FAILURE");
      expect(await verify(completedHit, { transmission_sig: "AAAA" })).toBe("FAILURE");
      expect(await verify(completedHit, { transmission_id: crypto.randomUUID() })).toBe("FAILURE");
      const missing = await raw("/v1/notifications/verify-webhook-signature", { method: "POST", json: { webhook_id: w.id } });
      expect(missing.status).toBe(400);
      expect(((await missing.json()) as any).name).toBe("INVALID_REQUEST");
      expect(sentences()).toContain("Checked a webhook signature: it is genuine (PAYMENT.CAPTURE.COMPLETED)");
      const failed = rows().find((r) => r.sentence.startsWith("Checked a webhook signature: it does not match"))!;
      expect(failed.attention).toBe(true);
      // the event is kept, so its own link works
      const again = (await (await raw(`/v1/notifications/webhooks-events/${e.id}`)).json()) as any;
      expect(again.event_type).toBe("PAYMENT.CAPTURE.COMPLETED");
      expect((((await (await raw("/v1/notifications/webhooks-events?event_type=PAYMENT.CAPTURE.REFUNDED")).json()) as any).events as any[]).length).toBeGreaterThanOrEqual(1);
    } finally {
      await new Promise((r) => setTimeout(r, 100));
      await rx.close();
    }
  });

  it("the sandbox's own address gets every event, signed for the id derived from the public key", async () => {
    const rx = await receiver();
    try {
      srv.core.store.setWebhookTarget(sb(), "paypal", `${rx.url}/own`);
      setSetting({ autoApprove: true });
      const orderId = await make("64.00");
      await captureOf(orderId);
      const types = () => rx.hits.map((h) => JSON.parse(h.body).event_type as string);
      await waitFor(() => ["CHECKOUT.ORDER.APPROVED", "PAYMENT.CAPTURE.COMPLETED"].every((t) => types().includes(t)));
      // CHECKOUT.ORDER.COMPLETED is "for use by marketplaces and platforms only": not sent unless the setting says so
      await new Promise((r) => setTimeout(r, 150));
      expect(types()).not.toContain("CHECKOUT.ORDER.COMPLETED");
      setSetting({ platformEvents: true });
      await captureOf(await make("65.00"));
      await waitFor(() => types().includes("CHECKOUT.ORDER.COMPLETED"));
      const webhookId = withLk((lk) => sandboxWebhookId(lk));
      expect(webhookId).toMatch(/^0LK[0-9A-F]{14}$/);
      // the id to verify with is on the Saved data tab, first in the list of webhooks
      const hooks = withLk((lk) => paypalApp.data!.collections(lk)).find((g) => g.id === "webhooks")!;
      expect(hooks.records[0]).toMatchObject({ id: webhookId, meta: `id ${webhookId}` });
      for (const hit of rx.hits) expect(await verifyOffline(hit, webhookId)).toEqual({ ok: true, tampered: false, wrongId: false });
      const approved = JSON.parse(rx.hits.find((h) => JSON.parse(h.body).event_type === "CHECKOUT.ORDER.APPROVED")!.body);
      expect(approved).toMatchObject({ resource_type: "checkout-order", summary: "An order has been approved by buyer" });
      expect(approved.resource).toMatchObject({ id: orderId, status: "APPROVED", intent: "CAPTURE", payer: { payer_id: "QYR5Z8XDVJNXQ" } });
      expect(approved.resource.purchase_units[0].shipping.address.country_code).toBe("US");
      const verify = ((await (await raw("/v1/notifications/verify-webhook-signature", { method: "POST", json: { auth_algo: "SHA256withRSA", cert_url: "x", transmission_id: rx.hits[0]!.headers["paypal-transmission-id"], transmission_sig: rx.hits[0]!.headers["paypal-transmission-sig"], transmission_time: rx.hits[0]!.headers["paypal-transmission-time"], webhook_id: webhookId, webhook_event: JSON.parse(rx.hits[0]!.body) } })).json()) as any).verification_status;
      expect(verify).toBe("SUCCESS");
      // a delivery shows in Activity against the request that caused it
      await waitFor(() => rows().some((r) => r.kind === "webhook" && r.sentence.includes("Sent PAYMENT.CAPTURE.COMPLETED")));
    } finally {
      await new Promise((r) => setTimeout(r, 100));
      await rx.close();
    }
  });

  it("sends the authorization, void and denied-capture events too", async () => {
    const rx = await receiver();
    try {
      srv.core.store.setWebhookTarget(sb(), "paypal", `${rx.url}/more`);
      const id = await make("30.00", CheckoutPaymentIntent.Authorize);
      const auth = (await orders.authorizeOrder({ id })).result.purchaseUnits![0]!.payments!.authorizations![0]!;
      await payments.voidPayment({ authorizationId: auth.id! });
      await trigger("capture.denied", { amount: "9.00" });
      const types = () => rx.hits.map((h) => JSON.parse(h.body).event_type);
      // a declined capture is PAYMENT.CAPTURE.DECLINED in Payments v2 (PAYMENT.CAPTURE.DENIED is the v1 name)
      await waitFor(() => ["PAYMENT.AUTHORIZATION.CREATED", "PAYMENT.AUTHORIZATION.VOIDED", "PAYMENT.CAPTURE.DECLINED"].every((t) => types().includes(t)));
      expect(types()).not.toContain("PAYMENT.CAPTURE.DENIED");
      const denied = JSON.parse(rx.hits.find((h) => JSON.parse(h.body).event_type === "PAYMENT.CAPTURE.DECLINED")!.body);
      expect(denied.resource.status).toBe("DECLINED");
      expect(JSON.parse(rx.hits.find((h) => JSON.parse(h.body).event_type === "PAYMENT.AUTHORIZATION.VOIDED")!.body).resource.status).toBe("VOIDED");
    } finally {
      await new Promise((r) => setTimeout(r, 100));
      await rx.close();
    }
  });
});

describe("PayPal: Break things", () => {
  it("Errors answers in PayPal's formats for 401, 429, 500 and 503", async () => {
    const bearer = await token();
    srv.core.setBehavior(sb(), "paypal", { mode: "errors", errorStatus: 500 });
    const e500 = await failure(orders.getOrder({ id: "ANY" }));
    expect(e500.status).toBe(500);
    expect(e500.body).toMatchObject({ name: "INTERNAL_SERVER_ERROR", message: "An internal server error has occurred." });
    srv.core.setBehavior(sb(), "paypal", { mode: "errors", errorStatus: 429 });
    expect((await failure(orders.getOrder({ id: "ANY" }))).body.name).toBe("RATE_LIMIT_REACHED");
    // these answers are made before the request reaches the fake's routes; they carry the debug id header too
    const limited = await raw("/v2/checkout/orders/ANY", { bearer });
    expect(limited.status).toBe(429);
    expect(limited.headers.get("paypal-debug-id")).toBe(((await limited.json()) as any).debug_id);
    srv.core.setBehavior(sb(), "paypal", { mode: "errors", errorStatus: 503 });
    expect((await failure(orders.getOrder({ id: "ANY" }))).body.name).toBe("SERVICE_UNAVAILABLE");
    srv.core.setBehavior(sb(), "paypal", { mode: "errors", errorStatus: 401 });
    expect((await failure(orders.getOrder({ id: "ANY" }))).body.name).toBe("AUTHENTICATION_FAILURE");
    // (an earlier test moved the clock, so look the row up by what it says)
    const row = rows().find((r) => r.sentence.includes("set to answer 401"))!;
    expect(row.attention).toBe(true);
    expect(row.detail.whyFailed?.linkLabel).toBe("Change in Break things");
    // the token call fails in OAuth's own format
    const t = await fetch(`${base()}/v1/oauth2/token`, { method: "POST", headers: { authorization: basic(), "content-type": "application/x-www-form-urlencoded" }, body: "grant_type=client_credentials" });
    expect(t.status).toBe(401);
    expect(await t.json()).toEqual({ error: "invalid_client", error_description: "Client Authentication failed" });
    srv.core.setBehavior(sb(), "paypal", { mode: "errors", errorStatus: 500 });
    const t500 = await fetch(`${base()}/v1/oauth2/token`, { method: "POST", headers: { authorization: basic(), "content-type": "application/x-www-form-urlencoded" }, body: "grant_type=client_credentials" });
    expect(t500.status).toBe(500);
    expect(((await t500.json()) as any).error).toBe("server_error");
  });

  it("Slow waits, then answers; Down drops the connection", async () => {
    srv.core.setBehavior(sb(), "paypal", { mode: "slow", delaySec: 0.25 });
    const t = Date.now();
    const id = await make("1.00");
    expect(Date.now() - t).toBeGreaterThanOrEqual(240);
    expect(id).toMatch(ids.order);
    srv.core.setBehavior(sb(), "paypal", { mode: "down" });
    await expect(orders.getOrder({ id })).rejects.toThrow();
    expect(rows().find((r) => r.status.text === "Refused")!.sentence).toMatch(/^PayPal is set to Down/);
    srv.core.setBehavior(sb(), "paypal", { mode: "normal" });
    expect((await orders.getOrder({ id })).result.id).toBe(id);
  });

  it("an Errors-mode failure on a capture changes nothing", async () => {
    const id = await make("77.00");
    srv.core.setBehavior(sb(), "paypal", { mode: "errors", errorStatus: 500 });
    await failure(orders.captureOrder({ id }));
    srv.core.setBehavior(sb(), "paypal", { mode: "normal" });
    expect((await orders.getOrder({ id })).result.status).toBe("CREATED");
  });
});

describe("PayPal: triggers, seeds and Saved data", () => {
  it("'A buyer approves an order' approves the waiting order and sends CHECKOUT.ORDER.APPROVED; 'A buyer pays' pays it", async () => {
    const rx = await receiver();
    try {
      srv.core.store.setWebhookTarget(sb(), "paypal", `${rx.url}/t`);
      setSetting({ autoApprove: false });
      const id = await make("260.00");
      const t = paypalApp.triggers!.find((x) => x.id === "order.approved")!;
      expect(withLk((lk) => t.hint(lk))).toBe(`PayPal\u2009\u00b7\u2009$260.00 order ${id}, waiting for its buyer`);
      const out = await trigger("order.approved", { buyer: "priya" });
      expect(out.message).toBe(`Priya Nair approved the $260.00 order ${id}. Your app can capture it now. Sent to 1 address.`);
      expect((await orders.getOrder({ id })).result.status).toBe("APPROVED");
      const hit = await waitFor(() => rx.hits.find((h) => JSON.parse(h.body).event_type === "CHECKOUT.ORDER.APPROVED"));
      expect(JSON.parse(hit.body).resource.payer.name.given_name).toBe("Priya");

      const paid = await trigger("order.completed", {});
      expect(paid.message).toMatch(new RegExp(`^Priya Nair paid \\$260\\.00 \\(order ${id}, capture [0-9A-Z]{17}\\)\\. Sent to 1 address\\.$`));
      expect((await orders.getOrder({ id })).result.status).toBe("COMPLETED");
      await waitFor(() => rx.hits.some((h) => JSON.parse(h.body).event_type === "PAYMENT.CAPTURE.COMPLETED"));
      // with nothing waiting it makes a new order and pays it
      const fresh = await trigger("order.completed", { amount: "41.50", buyer: "marcus" });
      expect(fresh.message).toMatch(/^Marcus Ortega paid \$41\.50 /);
    } finally {
      await new Promise((r) => setTimeout(r, 100));
      await rx.close();
    }
  });

  it("'A buyer approves an order' says plainly when no order is waiting, or there is no such order or buyer", async () => {
    const other = srv.core.createSandbox({ name: "paypal-empty" });
    srv.core.store.setAppEnabled(other.id, "paypal", true);
    const run = (id: string, params: Record<string, string> = {}) => srv.core.withLkAsync(other.id, "paypal", async (lk) => paypalApp.triggers!.find((t) => t.id === id)!.run(lk, params));
    await expect(run("order.approved")).rejects.toThrow("No order is waiting for a buyer. Create one with POST /v2/checkout/orders first.");
    await expect(run("order.approved", { order: "NOPE" })).rejects.toThrow("There is no order NOPE.");
    await expect(run("capture.refunded")).rejects.toThrow(/no completed payment to refund yet/);
    await expect(run("order.completed", { buyer: "nobody", amount: "5" })).rejects.toThrow(/no sandbox buyer matching/);
    expect(srv.core.withLk(other.id, "paypal", (lk) => paypalApp.triggers!.find((t) => t.id === "order.approved")!.hint(lk))).toBe("PayPal\u2009\u00b7\u2009no order is waiting for a buyer");
  });

  it("'A payment is refunded' refunds the latest capture; 'A payment is denied' keeps a DECLINED one", async () => {
    const rx = await receiver();
    try {
      srv.core.store.setWebhookTarget(sb(), "paypal", `${rx.url}/t2`);
      await trigger("order.completed", { amount: "80.00" });
      const hint = withLk((lk) => paypalApp.triggers!.find((x) => x.id === "capture.refunded")!.hint(lk));
      expect(hint).toMatch(/^PayPal\u2009\u00b7\u2009\$80\.00 capture [0-9A-Z]{17}$/);
      const refunded = await trigger("capture.refunded", { amount: "25" });
      expect(refunded.message).toMatch(/^Refunded \$25\.00 of the \$80\.00 payment from Dana Whitfield \(refund [0-9A-Z]{17}\)\. Sent to 1 address\.$/);
      await waitFor(() => rx.hits.some((h) => JSON.parse(h.body).event_type === "PAYMENT.CAPTURE.REFUNDED"));
      const denied = await trigger("capture.denied", { amount: "12.00" });
      expect(denied.message).toMatch(/^PayPal declined the \$12\.00 payment from Dana Whitfield \(capture [0-9A-Z]{17}, DECLINED\)/);
      const groups = withLk((lk) => paypalApp.data!.collections(lk));
      expect(groups.find((g) => g.id === "captures")!.records.some((r) => r.tone === "error" && r.primary.startsWith("$12.00"))).toBe(true);
    } finally {
      await new Promise((r) => setTimeout(r, 100));
      await rx.close();
    }
  });

  it("the Busy spring week data fills orders, captures, refunds, a held authorization and an order waiting for its buyer", async () => {
    const other = srv.core.createSandbox({ name: "paypal-busy" });
    srv.core.store.setAppEnabled(other.id, "paypal", true);
    srv.core.loadSeed(other.id, "busy-spring-week");
    const t = (await (await fetch(`${base()}/v1/oauth2/token`, { method: "POST", headers: { authorization: basic(other.publicKey, other.secretKey), "content-type": "application/x-www-form-urlencoded" }, body: "grant_type=client_credentials" })).json()) as any;
    const groups = srv.core.withLk(other.id, "paypal", (lk) => paypalApp.data!.collections(lk));
    expect(groups.map((g) => g.id)).toEqual(["orders", "captures", "authorizations", "refunds", "webhooks"]);
    const byId = Object.fromEntries(groups.map((g) => [g.id, g.records]));
    expect(byId.orders!.length).toBeGreaterThanOrEqual(8);
    expect(byId.captures!.some((r) => r.tone === "error")).toBe(true);
    expect(byId.refunds).toHaveLength(2);
    expect(byId.authorizations).toHaveLength(1);
    expect(byId.orders!.some((r) => r.meta.startsWith("created"))).toBe(true);
    // through the API: a refunded capture is REFUNDED, a part-refunded one PARTIALLY_REFUNDED
    const waiting = byId.orders!.find((r) => r.meta.startsWith("created"))!;
    const o = (await (await raw(`/v2/checkout/orders/${waiting.id}`, { bearer: t.access_token })).json()) as any;
    expect(o).toMatchObject({ status: "CREATED" });
    expect(o.links.map((l: any) => l.rel)).toContain("approve");
    const statuses = byId.captures!.map((r) => r.meta.split(" ").slice(0, -2).join(" "));
    expect(statuses).toEqual(expect.arrayContaining(["completed", "refunded", "partially refunded", "declined"]));
    expect(srv.core.store.listDeliveries(other.id, { limit: 50 })).toHaveLength(0);
  });

  it("lists what it can send in the Webhooks filter", () => {
    expect(paypalApp.events).toEqual(expect.arrayContaining(["CHECKOUT.ORDER.APPROVED", "PAYMENT.CAPTURE.COMPLETED", "PAYMENT.CAPTURE.DECLINED", "PAYMENT.CAPTURE.DENIED", "PAYMENT.CAPTURE.REFUNDED"]));
    expect(paypalApp.notes!.join(" ")).toContain("autoApprove");
    expect(paypalApp.notes!.join(" ")).toContain("PayPal-Mock-Response");
  });
});

describe("PayPal: what the log keeps", () => {
  it("never keeps the client secret, an access token or a signature key in what it logs", async () => {
    const t = await token();
    await orders.createOrder(sale("9.00", { description: `key ${srv.sandbox.secretKey}` }));
    await raw("/v1/notifications/webhooks", { method: "POST", json: { url: "https://app.example/log-check", event_types: [{ name: "*" }] } });
    const all = JSON.stringify(rows());
    expect(all).not.toContain(srv.sandbox.secretKey);
    expect(all).not.toContain(srv.sandbox.publicKey);
    expect(all).not.toContain(t);
    expect(all).not.toContain("A21AAKlkt_");
    const tokenRow = rows().find((r) => r.path === "/v1/oauth2/token" && r.method === "POST")!;
    expect(tokenRow.detail.answered).toContain("access_token");
    expect(tokenRow.detail.answered).not.toMatch(/A21AAK/);
  });
});
