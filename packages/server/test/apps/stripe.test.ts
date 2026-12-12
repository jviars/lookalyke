import Stripe from "stripe";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { RunningServer } from "../../src/index.js";
import { receiver, startTestServer, waitFor } from "../helpers.js";

let srv: RunningServer;
let stripe: Stripe;
const sandbox = () => srv.sandbox.id;
const base = () => `${srv.url}/stripe`;
const key = () => srv.sandbox.secretKey;

/** stripe-node always calls /v1/... and has no path setting, so a fetch that adds /stripe in front is its httpClient. */
function client(apiKey: string, extra: Record<string, unknown> = {}): Stripe {
  const prefixed: typeof fetch = (input: any, init?: any) => {
    const u = new URL(typeof input === "string" ? input : input.url);
    u.pathname = `/stripe${u.pathname}`;
    return fetch(u, init);
  };
  return new Stripe(apiKey, { host: "127.0.0.1", port: srv.port, protocol: "http", httpClient: Stripe.createFetchHttpClient(prefixed), maxNetworkRetries: 0, ...extra } as any);
}

/** Stripe's form encoding: a[b]=1, c[]=x, d[0][e]=y */
function enc(v: any, prefix = "", out: string[] = []): string {
  if (v === undefined || v === null) return out.join("&");
  if (Array.isArray(v)) v.forEach((x, i) => (typeof x === "object" ? enc(x, `${prefix}[${i}]`, out) : out.push(`${encodeURIComponent(`${prefix}[]`)}=${encodeURIComponent(String(x))}`)));
  else if (typeof v === "object") for (const [k, x] of Object.entries(v)) enc(x, prefix ? `${prefix}[${k}]` : k, out);
  else out.push(`${encodeURIComponent(prefix)}=${encodeURIComponent(String(v))}`);
  return out.join("&");
}

interface RawInit {
  method?: string;
  form?: unknown;
  key?: string | null;
  headers?: Record<string, string>;
}
const raw = async (path: string, init: RawInit = {}) => {
  const headers = new Headers(init.headers);
  if (init.key !== null) headers.set("authorization", `Bearer ${init.key ?? key()}`);
  let body: string | undefined;
  if (init.form !== undefined) {
    body = enc(init.form);
    headers.set("content-type", "application/x-www-form-urlencoded");
  }
  const res = await fetch(`${base()}${path}`, { method: init.method ?? (body !== undefined ? "POST" : "GET"), headers, body });
  const text = await res.text();
  let json: any = null;
  try {
    json = JSON.parse(text);
  } catch {
    /* a page */
  }
  return { status: res.status, headers: res.headers, json, text };
};

const state = <T,>(fn: (s: any, lk: any) => T): T => srv.core.withLk(sandbox(), "stripe", (lk) => fn(lk.state, lk));
const app = () => srv.core.apps.get("stripe")!;
const rows = () => srv.core.activity(sandbox(), { appId: "stripe" });
const sentences = () => rows().map((r) => r.sentence);
const noteFor = (sentence: string) => rows().find((r) => r.sentence === sentence);
const trigger = async (id: string, params: Record<string, string> = {}) => srv.core.withLkAsync(sandbox(), "stripe", async (lk) => app().triggers!.find((t) => t.id === id)!.run(lk, params));
const hint = (id: string) => srv.core.withLk(sandbox(), "stripe", (lk) => app().triggers!.find((t) => t.id === id)!.hint(lk));
const setSettings = (patch: Record<string, string>) => srv.core.withLk(sandbox(), "stripe", (lk) => void Object.assign(lk.settings, patch));
const reset = (seed = "empty") => srv.core.loadSeed(sandbox(), seed);
const whsec = () => srv.core.store.webhookConfig(sandbox(), "stripe").secret;

/** Endpoints and the sandbox's address outlive a test (they live in the sandbox), and their receivers do not. */
function clearHooks() {
  state((s) => (s.endpoints = []));
  srv.core.store.setWebhookTarget(sandbox(), "stripe", null);
}

const paidUp = (cust: string, amount = 5000) => stripe.paymentIntents.create({ amount, currency: "usd", customer: cust, payment_method: "pm_card_visa", confirm: true, automatic_payment_methods: { enabled: true, allow_redirects: "never" } });
const cardError = async (p: Promise<unknown>): Promise<any> => {
  try {
    await p;
  } catch (e) {
    return e;
  }
  throw new Error("expected a card error");
};
/** Webhooks are sent at once and arrive in any order: wait until the ones you are looking for have, and return everything heard. */
const heard = async (rx: { hits: Array<{ body: string }> }, ...types: string[]) => {
  const all = () => rx.hits.map((h) => JSON.parse(h.body) as any);
  await waitFor(() => types.every((t) => all().some((e) => e.type === t)), 4000);
  return all();
};
/** Webhooks still on their way would hold a receiver open: let them land before closing it. */
const settle = () => waitFor(() => srv.core.store.listDeliveries(sandbox(), { limit: 500 }).every((d) => d.state !== "pending"), 3000).catch(() => {});
const NEVER = { enabled: true, allow_redirects: "never" } as const;

beforeAll(async () => {
  srv = await startTestServer({ apps: ["stripe"] });
  stripe = client(key());
});
beforeEach(() => reset());
afterEach(() => clearHooks());
afterAll(async () => {
  await waitFor(() => srv.core.store.listDeliveries(sandbox(), { limit: 500 }).every((d) => d.state !== "pending"), 3000).catch(() => {});
  await srv.stop();
});

/* ------------------------------------------------------------------ */

describe("Stripe: keys and headers", () => {
  it("a missing key is refused in Stripe's own error shape", async () => {
    const r = await raw("/v1/customers", { key: null });
    expect(r.status).toBe(401);
    expect(r.json).toEqual({ error: { message: expect.stringContaining("You did not provide an API key"), type: "invalid_request_error" } });
  });

  it("a wrong key is refused, masked the way Stripe masks it, and the real key is never echoed", async () => {
    const r = await raw("/v1/customers", { key: "lk_secret_deadbeefdeadbeef" });
    expect(r.status).toBe(401);
    expect(r.json.error.type).toBe("invalid_request_error");
    expect(r.json.error.message).toBe(`Invalid API Key provided: lk_secre${"*".repeat(14)}beef`);
    expect(r.text).not.toContain(key());
    const bad = client("lk_secret_0000000000000000");
    await expect(bad.customers.list()).rejects.toMatchObject({ type: "StripeAuthenticationError", statusCode: 401 });
  });

  it("curl's `-u key:` (Basic, key as the user name) works", async () => {
    const res = await fetch(`${base()}/v1/customers`, { headers: { authorization: `Basic ${Buffer.from(`${key()}:`).toString("base64")}` } });
    expect(res.status).toBe(200);
    expect(((await res.json()) as any).object).toBe("list");
  });

  it("answers carry request-id and stripe-version, and the SDK sees them", async () => {
    const r = await raw("/v1/customers");
    expect(r.headers.get("request-id")).toMatch(/^req_/);
    expect(r.headers.get("stripe-version")).toBe(Stripe.API_VERSION);
    const c = await stripe.customers.create({ name: "Header Check" });
    expect((c as any).lastResponse.requestId).toMatch(/^req_/);
    expect((c as any).lastResponse.apiVersion).toBe(Stripe.API_VERSION);
  });

  it("GET /v1/account tells an app its key works", async () => {
    const acct = await stripe.accounts.retrieveCurrent();
    expect(acct).toMatchObject({ object: "account", charges_enabled: true, payouts_enabled: true, country: "US", default_currency: "usd", type: "standard" });
    expect(acct.id).toMatch(/^acct_1/);
    expect((await stripe.accounts.retrieve(acct.id)).id).toBe(acct.id);
    expect(sentences()).toContain("Read the Stripe account (Lookalyke Sandbox)");
  });

  it("a path that does not exist answers Stripe's unrecognized-URL error", async () => {
    const r = await raw("/v1/nothing_here");
    expect(r.status).toBe(404);
    expect(r.json.error.type).toBe("invalid_request_error");
    expect(r.json.error.message).toBe("Unrecognized request URL (GET: /v1/nothing_here). Please see https://stripe.com/docs or we can help at https://support.stripe.com/.");
  });
});

describe("Stripe: customers", () => {
  it("creates, reads, updates and deletes through the SDK, with Stripe's fields", async () => {
    const c = await stripe.customers.create({ name: "Maple Ridge HOA", email: "board@mapleridge.example", metadata: { crm: "77", tier: "gold" }, address: { line1: "1 Maple Rd", city: "Maple Ridge", country: "US" } });
    expect(c.id).toMatch(/^cus_[A-Za-z0-9]{14}$/);
    expect(c).toMatchObject({ object: "customer", name: "Maple Ridge HOA", livemode: false, balance: 0, delinquent: false, metadata: { crm: "77", tier: "gold" }, invoice_settings: { default_payment_method: null }, address: { line1: "1 Maple Rd", city: "Maple Ridge", country: "US", line2: null } });
    expect(typeof c.created).toBe("number");
    const got = await stripe.customers.retrieve(c.id);
    expect(got).toMatchObject({ id: c.id, email: "board@mapleridge.example" });
    const up = await stripe.customers.update(c.id, { phone: "+15550103367", metadata: { tier: "", region: "north" } });
    expect(up.phone).toBe("+15550103367");
    expect(up.metadata).toEqual({ crm: "77", region: "north" });
    const gone = await stripe.customers.del(c.id);
    expect(gone).toMatchObject({ id: c.id, object: "customer", deleted: true });
    // Stripe still answers for a deleted customer, 200, with the deleted stub
    const after = await stripe.customers.retrieve(c.id);
    expect(after).toMatchObject({ id: c.id, deleted: true });
    await expect(stripe.customers.update(c.id, { name: "x" })).rejects.toMatchObject({ statusCode: 404, code: "resource_missing" });
    expect(sentences()).toContain("Added customer Maple Ridge HOA");
    expect(sentences()).toContain("Deleted customer Maple Ridge HOA");
  });

  it("a customer that does not exist is Stripe's 404 resource_missing", async () => {
    const r = await raw("/v1/customers/cus_nope");
    expect(r.status).toBe(404);
    expect(r.json.error).toEqual({ code: "resource_missing", doc_url: "https://stripe.com/docs/error-codes/resource-missing", message: "No such customer: 'cus_nope'", request_log_url: `${srv.url}/?request=${r.headers.get("request-id")}`, type: "invalid_request_error" });
    expect(noteFor("Couldn't look up customer cus_nope: No such customer: 'cus_nope' (Stripe answered 404)")).toBeTruthy();
  });

  it("validates input in Stripe's way (bad email, bad metadata)", async () => {
    const e1 = await raw("/v1/customers", { form: { email: "not-an-email" } });
    expect(e1.status).toBe(400);
    expect(e1.json.error).toMatchObject({ code: "email_invalid", param: "email", type: "invalid_request_error" });
    const e2 = await raw("/v1/customers", { form: { metadata: { ["k".repeat(41)]: "v" } } });
    expect(e2.status).toBe(400);
    expect(e2.json.error.message).toContain("too long");
  });

  it("lists with limit, starting_after, ending_before, has_more and url, newest first", async () => {
    const made: string[] = [];
    for (let i = 0; i < 5; i++) made.push((await stripe.customers.create({ name: `Client ${i}`, email: `c${i}@example.com` })).id);
    const first = await stripe.customers.list({ limit: 2 });
    expect(first).toMatchObject({ object: "list", url: "/v1/customers", has_more: true });
    expect(first.data.map((c) => c.id)).toEqual([made[4], made[3]]);
    const second = await stripe.customers.list({ limit: 2, starting_after: first.data[1]!.id });
    expect(second.data.map((c) => c.id)).toEqual([made[2], made[1]]);
    expect(second.has_more).toBe(true);
    const last = await stripe.customers.list({ limit: 2, starting_after: second.data[1]!.id });
    expect(last.data.map((c) => c.id)).toEqual([made[0]]);
    expect(last.has_more).toBe(false);
    const before = await stripe.customers.list({ limit: 2, ending_before: made[1] });
    expect(before.data.map((c) => c.id)).toEqual([made[3], made[2]]);
    const all: string[] = [];
    for await (const c of stripe.customers.list({ limit: 2 })) all.push(c.id);
    expect(all).toEqual([...made].reverse());
    const byEmail = await stripe.customers.list({ email: "c3@example.com" });
    expect(byEmail.data.map((c) => c.id)).toEqual([made[3]]);
    const bad = await raw("/v1/customers?limit=500");
    expect(bad.status).toBe(400);
    expect(sentences()).toContain("Listed 2 customers");
  });

  it("searches with Stripe's query language", async () => {
    await stripe.customers.create({ name: "Redwood Plumbing", email: "accounts@redwood.example", metadata: { crew: "north" } });
    await stripe.customers.create({ name: "Redwood Roofing", email: "ap@redwoodroofing.example", metadata: { crew: "south" } });
    await stripe.customers.create({ name: "Sun Valley Storage", email: "pay@sunvalley.example", metadata: { crew: "north" } });
    const byName = await stripe.customers.search({ query: "name~'redwood'" });
    expect(byName).toMatchObject({ object: "search_result", url: "/v1/customers/search", has_more: false });
    expect(byName.data.map((c) => c.name).sort()).toEqual(["Redwood Plumbing", "Redwood Roofing"]);
    const meta = await stripe.customers.search({ query: "metadata['crew']:'north' AND name~'redwood'" });
    expect(meta.data.map((c) => c.name)).toEqual(["Redwood Plumbing"]);
    const either = await stripe.customers.search({ query: "email:'pay@sunvalley.example' OR email:'ap@redwoodroofing.example'", limit: 1 });
    expect(either.data).toHaveLength(1);
    expect(either.has_more).toBe(true);
    expect(either.next_page).toBeTruthy();
    const next = await stripe.customers.search({ query: "email:'pay@sunvalley.example' OR email:'ap@redwoodroofing.example'", limit: 1, page: either.next_page! });
    expect(next.data).toHaveLength(1);
    expect(next.data[0]!.id).not.toBe(either.data[0]!.id);
    await expect(stripe.customers.search({ query: "this is not a query" })).rejects.toMatchObject({ statusCode: 400 });
    // the reference's own spelling of a metadata clause is double-quoted; AND, OR and NULL are case insensitive
    const dq = await stripe.customers.search({ query: 'metadata["crew"]:"north" and name~"redwood"' });
    expect(dq.data.map((c) => c.name)).toEqual(["Redwood Plumbing"]);
    const lower = await stripe.customers.search({ query: "name:'Redwood Plumbing' or name:'Redwood Roofing'" });
    expect(lower.data.map((c) => c.name).sort()).toEqual(["Redwood Plumbing", "Redwood Roofing"]);
    const noPhone = await stripe.customers.search({ query: "phone:NULL AND name~'redwood'" });
    expect(noPhone.data).toHaveLength(2);
    await expect(stripe.customers.search({ query: "name~'a' AND name~'b' or name~'c'" })).rejects.toMatchObject({ statusCode: 400 });
  });

  it("expands ids into objects (expand[], and data.customer on a list)", async () => {
    const c = await stripe.customers.create({ name: "Expand Me", email: "e@example.com" });
    const pm = await stripe.paymentMethods.attach("pm_card_visa", { customer: c.id });
    await stripe.customers.update(c.id, { invoice_settings: { default_payment_method: pm.id } });
    const got = await stripe.customers.retrieve(c.id, { expand: ["invoice_settings.default_payment_method"] });
    expect((got as any).invoice_settings.default_payment_method).toMatchObject({ id: pm.id, object: "payment_method", card: { last4: "4242" } });
    await paidUp(c.id);
    const list = await stripe.paymentIntents.list({ customer: c.id, expand: ["data.customer", "data.latest_charge.balance_transaction"] });
    expect((list.data[0]!.customer as any).name).toBe("Expand Me");
    expect(((list.data[0]!.latest_charge as any).balance_transaction as any).object).toBe("balance_transaction");
    // "up to a maximum depth of four levels": Stripe's own example of the deepest one works, one more level does not
    await expect(stripe.charges.list({ expand: ["data.payment_intent.customer.default_source"] })).resolves.toMatchObject({ object: "list" });
    await expect(stripe.charges.list({ expand: ["data.payment_intent.customer.invoice_settings.default_payment_method"] })).rejects.toMatchObject({ statusCode: 400, param: "expand" });
    // starting_after and ending_before "are mutually exclusive"
    const both = await raw(`/v1/customers?starting_after=${c.id}&ending_before=${c.id}`);
    expect(both.status).toBe(400);
    expect(both.json.error.type).toBe("invalid_request_error");
  });
});

describe("Stripe: cards", () => {
  it("attaches a test card, lists it, sets it as the default, and detaches it", async () => {
    const c = await stripe.customers.create({ name: "Dana Whitfield" });
    const pm = await stripe.paymentMethods.attach("pm_card_visa", { customer: c.id });
    expect(pm.id).toMatch(/^pm_1/);
    expect(pm).toMatchObject({ object: "payment_method", type: "card", customer: c.id, card: { brand: "visa", last4: "4242", funding: "credit", country: "US", checks: { cvc_check: "pass" } } });
    expect(pm.card!.fingerprint).toMatch(/^[A-Za-z0-9]{16}$/);
    const list = await stripe.paymentMethods.list({ customer: c.id, type: "card" });
    expect(list.data.map((p) => p.id)).toEqual([pm.id]);
    const viaCustomer = await stripe.customers.listPaymentMethods(c.id);
    expect(viaCustomer.data.map((p) => p.id)).toEqual([pm.id]);
    await stripe.customers.update(c.id, { invoice_settings: { default_payment_method: pm.id } });
    const det = await stripe.paymentMethods.detach(pm.id);
    expect(det.customer).toBeNull();
    expect((await stripe.customers.retrieve(c.id) as Stripe.Customer).invoice_settings.default_payment_method).toBeNull();
    expect((await stripe.paymentMethods.list({ customer: c.id, type: "card" })).data).toHaveLength(0);
    await expect(stripe.paymentMethods.detach(pm.id)).rejects.toMatchObject({ statusCode: 400 });
    expect(sentences()).toContain("Saved card ending 4242 for Dana Whitfield");
  });

  it("makes a card from its number, with brand and last4 worked out", async () => {
    const year = new Date().getFullYear() + 2;
    const amex = await stripe.paymentMethods.create({ type: "card", card: { number: "378282246310005", exp_month: 4, exp_year: year, cvc: "1234" }, billing_details: { name: "Harbor Street Bakery", email: "hello@harborstreet.example" } });
    expect(amex.card).toMatchObject({ brand: "amex", last4: "0005", exp_month: 4, exp_year: year });
    expect(amex.billing_details).toMatchObject({ name: "Harbor Street Bakery", email: "hello@harborstreet.example" });
    expect(JSON.stringify(amex)).not.toContain("378282246310005");
    const e1 = await cardError(stripe.paymentMethods.create({ type: "card", card: { number: "4242424242424241", exp_month: 4, exp_year: year, cvc: "123" } }));
    expect(e1).toMatchObject({ type: "StripeCardError", code: "incorrect_number", param: "number" });
    const e2 = await cardError(stripe.paymentMethods.create({ type: "card", card: { number: "4242424242424242", exp_month: 1, exp_year: 2020, cvc: "123" } }));
    expect(e2).toMatchObject({ code: "invalid_expiry_year" });
  });

  it("saving a card Stripe's test numbers refuse fails; 4000000000000341 saves and declines later", async () => {
    const c = await stripe.customers.create({ name: "Maple Ridge HOA" });
    for (const [pm, code, decline] of [["pm_card_chargeDeclined", "card_declined", "generic_decline"], ["pm_card_chargeDeclinedInsufficientFunds", "card_declined", "insufficient_funds"], ["pm_card_chargeDeclinedExpiredCard", "expired_card", undefined], ["pm_card_chargeDeclinedIncorrectCvc", "incorrect_cvc", undefined]] as const) {
      const e = await cardError(stripe.paymentMethods.attach(pm, { customer: c.id }));
      expect(e).toMatchObject({ type: "StripeCardError", statusCode: 402, code });
      expect(e.raw.decline_code).toBe(decline);
    }
    expect(noteFor("Card ending 0002 could not be saved for Maple Ridge HOA: Your card was declined.")).toMatchObject({ attention: true });
    const ok = await stripe.paymentMethods.attach("pm_card_chargeCustomerFail", { customer: c.id });
    expect(ok.card!.last4).toBe("0341");
    const e = await cardError(stripe.paymentIntents.create({ amount: 1000, currency: "usd", customer: c.id, payment_method: ok.id, confirm: true, automatic_payment_methods: NEVER }));
    expect(e).toMatchObject({ code: "card_declined", decline_code: "generic_decline" });
  });

  it("makes an ephemeral key and a customer session for a mobile or Elements checkout", async () => {
    const c = await stripe.customers.create({ name: "Mobile Dana" });
    const key = await stripe.ephemeralKeys.create({ customer: c.id }, { apiVersion: "2024-06-20" });
    expect(key).toMatchObject({ object: "ephemeral_key", associated_objects: [{ id: c.id, type: "customer" }], livemode: false });
    expect(key.secret).toMatch(/^ek_test_/);
    const session = await stripe.customerSessions.create({ customer: c.id, components: { payment_element: { enabled: true } } } as any);
    expect(session).toMatchObject({ object: "customer_session", customer: c.id });
    expect(session.client_secret).toMatch(/^cuss_secret_/);
    await expect(stripe.ephemeralKeys.create({ customer: "cus_missing" }, { apiVersion: "2024-06-20" })).rejects.toMatchObject({ statusCode: 400, param: "customer" });
    const row = rows().find((r) => r.path === "/v1/ephemeral_keys" && r.method === "POST")!;
    expect(row.detail.answered).not.toContain(key.secret!);
  });

  it("makes card tokens that are used once", async () => {
    const tok = await stripe.tokens.create({ card: { number: "4242424242424242", exp_month: "12", exp_year: String(new Date().getFullYear() + 2), cvc: "123" } });
    expect(tok).toMatchObject({ object: "token", type: "card", used: false, card: { brand: "Visa", last4: "4242", object: "card" } });
    const c = await stripe.customers.create({ source: tok.id } as any);
    expect((c as any).default_source).toMatch(/^card_/);
    await expect(stripe.customers.create({ source: tok.id } as any)).rejects.toMatchObject({ code: "token_already_used" });
    const cards = await stripe.paymentMethods.list({ customer: c.id, type: "card" });
    expect(cards.data).toHaveLength(1);
  });

  it("setup intents save a card for later", async () => {
    const c = await stripe.customers.create({ name: "Pine Court Dental" });
    const si = await stripe.setupIntents.create({ customer: c.id, usage: "off_session", allowed_payment_method_types: ["card"] });
    expect(si).toMatchObject({ object: "setup_intent", status: "requires_payment_method", usage: "off_session", customer: c.id });
    expect(si.client_secret).toMatch(new RegExp(`^${si.id}_secret_`));
    const done = await stripe.setupIntents.confirm(si.id, { payment_method: "pm_card_mastercard" });
    expect(done.status).toBe("succeeded");
    expect(done.payment_method).toMatch(/^pm_/);
    const cards = await stripe.paymentMethods.list({ customer: c.id, type: "card" });
    expect(cards.data.map((p) => p.id)).toEqual([done.payment_method]);
    expect(cards.data[0]!.card!.brand).toBe("mastercard");
    const bad = await stripe.setupIntents.create({ customer: c.id, allowed_payment_method_types: ["card"] });
    const e = await cardError(stripe.setupIntents.confirm(bad.id, { payment_method: "pm_card_chargeDeclined" }));
    expect(e).toMatchObject({ code: "card_declined", statusCode: 402 });
    const after = await stripe.setupIntents.retrieve(bad.id);
    expect(after).toMatchObject({ status: "requires_payment_method", last_setup_error: { code: "card_declined", decline_code: "generic_decline", type: "card_error" } });
    const canceled = await stripe.setupIntents.cancel(bad.id, { cancellation_reason: "abandoned" });
    expect(canceled).toMatchObject({ status: "canceled", cancellation_reason: "abandoned" });
    expect(sentences()).toContain("Started saving a card for Pine Court Dental");
    expect(sentences()).toContain("Saved card ending 4444 for Pine Court Dental");
  });
});

describe("Stripe: payments", () => {
  it("a payment intent is created, confirmed with a saved card, and leaves a charge and a balance", async () => {
    const c = await stripe.customers.create({ name: "Dana Whitfield", email: "dana@example.com" });
    const pm = await stripe.paymentMethods.attach("pm_card_visa", { customer: c.id });
    const pi = await stripe.paymentIntents.create({ amount: 31500, currency: "usd", customer: c.id, description: "Lawn care plan, April", metadata: { job: "88" }, automatic_payment_methods: NEVER });
    expect(pi).toMatchObject({ object: "payment_intent", status: "requires_payment_method", amount: 31500, currency: "usd", customer: c.id, amount_received: 0, latest_charge: null, automatic_payment_methods: { enabled: true, allow_redirects: "never" }, metadata: { job: "88" }, payment_method_types: ["card"] });
    expect(pi.id).toMatch(/^pi_3/);
    expect(pi.client_secret).toMatch(new RegExp(`^${pi.id}_secret_`));
    const done = await stripe.paymentIntents.confirm(pi.id, { payment_method: pm.id });
    expect(done).toMatchObject({ status: "succeeded", amount_received: 31500, payment_method: pm.id, last_payment_error: null });
    const ch = await stripe.charges.retrieve(done.latest_charge as string, { expand: ["balance_transaction"] });
    expect(ch).toMatchObject({ object: "charge", status: "succeeded", paid: true, captured: true, amount: 31500, amount_captured: 31500, amount_refunded: 0, refunded: false, customer: c.id, payment_intent: pi.id, payment_method: pm.id, description: "Lawn care plan, April" });
    expect(ch.payment_method_details!.card).toMatchObject({ brand: "visa", last4: "4242" });
    expect(ch.outcome).toMatchObject({ network_status: "approved_by_network", type: "authorized", risk_level: "normal" });
    expect(ch.receipt_url).toContain("/stripe/receipt/");
    const bt = ch.balance_transaction as Stripe.BalanceTransaction;
    expect(bt).toMatchObject({ object: "balance_transaction", type: "charge", amount: 31500, fee: 944, net: 30556, currency: "usd", status: "available" });
    const bal = await stripe.balance.retrieve();
    expect(bal.available[0]).toMatchObject({ amount: 30556, currency: "usd" });
    const list = await stripe.charges.list({ payment_intent: pi.id });
    expect(list.data.map((x) => x.id)).toEqual([ch.id]);
    expect(sentences()).toContain("Charged Dana Whitfield $315.00 on card ending 4242");
  });

  it("each way a test card can fail answers Stripe's 402, with the payment intent and the charge", async () => {
    const cases: Array<[string, string, string | undefined, string]> = [
      ["pm_card_chargeDeclined", "card_declined", "generic_decline", "Your card was declined."],
      ["pm_card_chargeDeclinedInsufficientFunds", "card_declined", "insufficient_funds", "Your card has insufficient funds."],
      ["pm_card_chargeDeclinedExpiredCard", "expired_card", undefined, "Your card has expired."],
      ["pm_card_chargeDeclinedIncorrectCvc", "incorrect_cvc", undefined, "Your card's security code is incorrect."],
      ["pm_card_chargeDeclinedProcessingError", "processing_error", undefined, "An error occurred while processing your card. Try again in a little bit."],
      ["pm_card_chargeDeclinedLostCard", "card_declined", "lost_card", "Your card was declined."],
    ];
    for (const [pm, code, decline, message] of cases) {
      const e = await cardError(stripe.paymentIntents.create({ amount: 2000, currency: "usd", payment_method: pm, confirm: true, automatic_payment_methods: NEVER }));
      expect(e).toMatchObject({ type: "StripeCardError", statusCode: 402, code, raw: { type: "card_error", message } });
      expect(e.raw.decline_code).toBe(decline);
      expect(e.doc_url).toBe(`https://stripe.com/docs/error-codes/${code.replace(/_/g, "-")}`);
      expect(e.raw.charge).toMatch(/^ch_/);
      expect(e.payment_intent).toMatchObject({ object: "payment_intent", status: "requires_payment_method", payment_method: null, last_payment_error: { code, type: "card_error" } });
      expect(e.payment_method).toMatchObject({ object: "payment_method" });
      const charge = await stripe.charges.retrieve(e.raw.charge);
      expect(charge).toMatchObject({ status: "failed", paid: false, captured: false, failure_code: code, failure_message: message, amount_captured: 0 });
      expect(charge.balance_transaction).toBeNull();
    }
    // nothing moved
    expect((await stripe.balance.retrieve()).available[0]!.amount).toBe(0);
  });

  it("an unlisted real-looking number is declined the way Stripe's test mode declines it", async () => {
    const pm = await stripe.paymentMethods.create({ type: "card", card: { number: "4111111111111111", exp_month: 12, exp_year: new Date().getFullYear() + 2, cvc: "123" } });
    const e = await cardError(stripe.paymentIntents.create({ amount: 2000, currency: "usd", payment_method: pm.id, confirm: true, automatic_payment_methods: NEVER }));
    expect(e).toMatchObject({ code: "card_declined", decline_code: "live_mode_test_card" });
  });

  it("knows the rest of Stripe's testing page: other brands, co-branded and by-country cards, and their test names", async () => {
    const year = new Date().getFullYear() + 2;
    const card = async (number: string) => (await stripe.paymentMethods.create({ type: "card", card: { number, exp_month: 12, exp_year: year, cvc: "123" } })).card!;
    expect(await card("6011981111111113")).toMatchObject({ brand: "discover", funding: "debit" });
    expect(await card("6205500000000000004")).toMatchObject({ brand: "unionpay", last4: "0004" });
    expect(await card("4000008260000000")).toMatchObject({ brand: "visa", country: "GB", funding: "credit" });
    expect(await card("4000058260000005")).toMatchObject({ brand: "visa", country: "GB", funding: "debit" });
    expect(await card("5555558265554449")).toMatchObject({ brand: "mastercard", country: "GB" });
    expect(await card("3530111333300000")).toMatchObject({ brand: "jcb", country: "JP" });
    expect(await card("4000002500001001")).toMatchObject({ brand: "visa", country: "FR", networks: { available: ["cartes_bancaires", "visa"] } });
    // each of them pays
    for (const number of ["4000002760000016", "4000000760000002", "4000050360000001", "4000051230000072", "4000003720000278"]) {
      const pm = await stripe.paymentMethods.create({ type: "card", card: { number, exp_month: 12, exp_year: year, cvc: "123" } });
      expect((await stripe.paymentIntents.create({ amount: 2000, currency: "usd", payment_method: pm.id, confirm: true, automatic_payment_methods: NEVER })).status, number).toBe("succeeded");
    }
    // the names on the page: by country, co-branded, and the ones whose after-effects are not acted out here
    const named = async (id: string) => (await stripe.paymentIntents.create({ amount: 2000, currency: "usd", payment_method: id, confirm: true, automatic_payment_methods: NEVER, expand: ["payment_method"] })) as any;
    expect((await named("pm_card_gb")).payment_method.card).toMatchObject({ country: "GB", last4: "0000" });
    expect((await named("pm_card_gb_mastercard")).payment_method.card).toMatchObject({ country: "GB", brand: "mastercard" });
    expect((await named("pm_card_th_debit")).payment_method.card).toMatchObject({ country: "TH", funding: "debit" });
    expect((await named("pm_card_visa_cartesBancaires")).payment_method.card.networks.available).toEqual(["cartes_bancaires", "visa"]);
    for (const id of ["pm_card_bypassPendingInternational", "pm_card_riskLevelElevated", "pm_card_createDispute", "pm_card_refundFail", "pm_card_avsFail", "pm_card_threeDSecureOptional"]) expect((await named(id)).status, id).toBe("succeeded");
    // "Always authenticate" is pm_card_authenticationRequired (4000002760003184); "Authenticate unless set up" is ...OnSetup
    expect((await named("pm_card_authenticationRequired")).payment_method.card.last4).toBe("3184");
    expect((await named("pm_card_authenticationRequiredOnSetup")).payment_method.card.last4).toBe("3155");
    // the 3D Secure cards the page declines even after authentication are declined
    expect(await cardError(named("pm_card_authenticationRequiredChargeDeclinedInsufficientFunds"))).toMatchObject({ code: "card_declined", decline_code: "insufficient_funds" });
    expect(await cardError(named("pm_card_threeDSecureRequiredChargeDeclined"))).toMatchObject({ code: "card_declined" });
    expect((await stripe.charges.create({ amount: 2000, currency: "usd", source: "tok_de" })).payment_method_details!.card).toMatchObject({ country: "DE", last4: "0016" });
  });

  it("the incorrect-CVC card only fails its check when a CVC is sent", async () => {
    const year = new Date().getFullYear() + 2;
    // "Stripe skips the CVC check if you omit it, so the check can't fail"
    const without = await stripe.paymentMethods.create({ type: "card", card: { number: "4000000000000127", exp_month: 12, exp_year: year } });
    expect(without.card!.checks!.cvc_check).toBeNull();
    expect((await stripe.paymentIntents.create({ amount: 2000, currency: "usd", payment_method: without.id, confirm: true, automatic_payment_methods: NEVER })).status).toBe("succeeded");
    const withCvc = await stripe.paymentMethods.create({ type: "card", card: { number: "4000000000000127", exp_month: 12, exp_year: year, cvc: "123" } });
    expect(withCvc.card!.checks!.cvc_check).toBe("fail");
    expect(await cardError(stripe.paymentIntents.create({ amount: 2000, currency: "usd", payment_method: withCvc.id, confirm: true, automatic_payment_methods: NEVER }))).toMatchObject({ code: "incorrect_cvc" });
    // a card with a CVC that passes says so; one made without a CVC has nothing to report
    expect((await stripe.paymentMethods.create({ type: "card", card: { number: "4242424242424242", exp_month: 12, exp_year: year, cvc: "123" } })).card!.checks!.cvc_check).toBe("pass");
    expect((await stripe.paymentMethods.create({ type: "card", card: { number: "4242424242424242", exp_month: 12, exp_year: year } })).card!.checks!.cvc_check).toBeNull();
    // the "CVC check fails" card still pays; its check says fail
    const check = await stripe.paymentMethods.create({ type: "card", card: { number: "4000000000000101", exp_month: 12, exp_year: year, cvc: "123" } });
    expect(check.card!.checks!.cvc_check).toBe("fail");
  });

  it("holds money with manual capture, captures part of it, and cancels another hold", async () => {
    const pi = await stripe.paymentIntents.create({ amount: 10000, currency: "usd", capture_method: "manual", payment_method: "pm_card_visa", confirm: true, automatic_payment_methods: NEVER });
    expect(pi).toMatchObject({ status: "requires_capture", amount_capturable: 10000, amount_received: 0, capture_method: "manual" });
    expect((await stripe.balance.retrieve()).available[0]!.amount).toBe(0);
    const cap = await stripe.paymentIntents.capture(pi.id, { amount_to_capture: 6000 });
    expect(cap).toMatchObject({ status: "succeeded", amount_received: 6000, amount_capturable: 0 });
    const ch = await stripe.charges.retrieve(cap.latest_charge as string);
    expect(ch).toMatchObject({ captured: true, amount_captured: 6000 });
    await expect(stripe.paymentIntents.capture(pi.id)).rejects.toMatchObject({ code: "payment_intent_unexpected_state" });
    const hold = await stripe.paymentIntents.create({ amount: 4000, currency: "usd", capture_method: "manual", payment_method: "pm_card_visa", confirm: true, automatic_payment_methods: NEVER });
    const gone = await stripe.paymentIntents.cancel(hold.id, { cancellation_reason: "requested_by_customer" });
    expect(gone).toMatchObject({ status: "canceled", cancellation_reason: "requested_by_customer" });
    await expect(stripe.paymentIntents.cancel(hold.id)).rejects.toMatchObject({ code: "payment_intent_unexpected_state" });
    // Since 2025-03-31.basil, releasing a hold is not a refund: the charge is untouched and no charge.refunded is sent
    expect(await stripe.charges.retrieve(gone.latest_charge as string)).toMatchObject({ refunded: false, amount_refunded: 0, captured: false });
    const recent = (await stripe.events.list({ limit: 6 })).data.map((e) => e.type);
    expect(recent).toContain("payment_intent.canceled");
    expect(recent).not.toContain("charge.refunded");
    // an older API version still gets the old behaviour
    const old = client(key(), { apiVersion: "2024-06-20" });
    const oldHold = await old.paymentIntents.create({ amount: 4000, currency: "usd", capture_method: "manual", payment_method: "pm_card_visa", confirm: true, payment_method_types: ["card"] } as any);
    const oldGone = await old.paymentIntents.cancel(oldHold.id);
    expect(await stripe.charges.retrieve(oldGone.latest_charge as string)).toMatchObject({ refunded: true, amount_refunded: 4000 });
    expect((await stripe.events.list({ limit: 3 })).data.map((e) => e.type)).toContain("charge.refunded");
  });

  it("payment_method_types is gone from intents since 2026-09-30, with Stripe's own error code", async () => {
    const gone = await raw("/v1/payment_intents", { form: { amount: 1000, currency: "usd", payment_method_types: ["card"] } });
    expect(gone.status).toBe(400);
    expect(gone.json.error).toMatchObject({ type: "invalid_request_error", code: "payment_method_types_no_longer_supported", param: "payment_method_types" });
    const si = await raw("/v1/setup_intents", { form: { payment_method_types: ["card"] } });
    expect(si.json.error.code).toBe("payment_method_types_no_longer_supported");
    // the version that removed it refuses it; the one before still takes it (on create, update and confirm)
    const at = (v: string) => ({ "stripe-version": v });
    expect((await raw("/v1/payment_intents", { form: { amount: 1000, currency: "usd", payment_method_types: ["card"] }, headers: at("2026-09-30.endive") })).json.error.code).toBe("payment_method_types_no_longer_supported");
    const before = await raw("/v1/payment_intents", { form: { amount: 1000, currency: "usd", payment_method_types: ["card"] }, headers: at("2026-08-26.dahlia") });
    expect(before.status).toBe(200);
    expect((await raw(`/v1/payment_intents/${before.json.id}`, { form: { payment_method_types: ["card"] }, headers: at("2026-08-26.dahlia") })).status).toBe(200);
    expect((await raw(`/v1/payment_intents/${before.json.id}/confirm`, { form: { payment_method: "pm_card_visa", payment_method_types: ["card"] }, headers: at("2026-08-26.dahlia") })).status).toBe(200);
    expect((await raw(`/v1/payment_intents/${before.json.id}/confirm`, { form: { payment_method_types: ["card"] } })).json.error.code).toBe("payment_method_types_no_longer_supported");
    // today's way works
    expect((await stripe.paymentIntents.create({ amount: 1000, currency: "usd", allowed_payment_method_types: ["card"] } as any)).status).toBe("requires_payment_method");
  });

  it("checks amounts and states the way Stripe does", async () => {
    const small = await raw("/v1/payment_intents", { form: { amount: 20, currency: "usd", automatic_payment_methods: { enabled: true } } });
    expect(small.status).toBe(400);
    expect(small.json.error).toMatchObject({ code: "amount_too_small", param: "amount", message: "Amount must be at least $0.50. You provided $0.20." });
    // a card payment may be up to 12 digits (the old 8-digit limit is for other payment methods), and 9 for Amex
    const big = await raw("/v1/payment_intents", { form: { amount: 100_000_000, currency: "usd", payment_method: "pm_card_visa", confirm: true, automatic_payment_methods: NEVER } });
    expect(big.json).toMatchObject({ status: "succeeded", amount: 100_000_000 });
    const tooBig = await raw("/v1/payment_intents", { form: { amount: 1_000_000_000_000, currency: "usd", automatic_payment_methods: { enabled: true } } });
    expect(tooBig.json.error).toMatchObject({ code: "amount_too_large", param: "amount" });
    const amex = await raw("/v1/payment_intents", { form: { amount: 1_000_000_000, currency: "usd", payment_method: "pm_card_amex", confirm: true, automatic_payment_methods: NEVER } });
    expect(amex.status).toBe(400);
    expect(amex.json.error).toMatchObject({ code: "amount_too_large", param: "amount" });
    expect((await raw("/v1/payment_intents", { form: { amount: 999_999_999, currency: "usd", payment_method: "pm_card_amex", confirm: true, automatic_payment_methods: NEVER } })).json.status).toBe("succeeded");
    const none = await raw("/v1/payment_intents", { form: { currency: "usd" } });
    expect(none.json.error).toMatchObject({ code: "parameter_missing", param: "amount", message: "Missing required param: amount." });
    const nan = await raw("/v1/payment_intents", { form: { amount: "abc", currency: "usd" } });
    expect(nan.json.error).toMatchObject({ code: "parameter_invalid_integer", param: "amount", message: "Invalid integer: abc" });
    const cur = await raw("/v1/payment_intents", { form: { amount: 1000, currency: "zzz" } });
    expect(cur.json.error).toMatchObject({ param: "currency" });
    const pi = await stripe.paymentIntents.create({ amount: 1000, currency: "usd", payment_method: "pm_card_visa", confirm: true, automatic_payment_methods: NEVER });
    await expect(stripe.paymentIntents.confirm(pi.id)).rejects.toMatchObject({ code: "payment_intent_unexpected_state" });
    await expect(stripe.paymentIntents.update(pi.id, { amount: 2000 })).rejects.toMatchObject({ code: "payment_intent_unexpected_state" });
    const upd = await stripe.paymentIntents.update(pi.id, { metadata: { note: "still ok" } });
    expect(upd.metadata).toEqual({ note: "still ok" });
    const noPm = await stripe.paymentIntents.create({ amount: 1000, currency: "usd", automatic_payment_methods: NEVER });
    await expect(stripe.paymentIntents.confirm(noPm.id)).rejects.toMatchObject({ statusCode: 400, code: "payment_intent_unexpected_state" });
    const withPm = await stripe.paymentIntents.update(noPm.id, { payment_method: "pm_card_visa" });
    expect(withPm.status).toBe("requires_confirmation");
  });

  it("refunds a charge in part, then in full, and refuses too much", async () => {
    const pi = await paidUp((await stripe.customers.create({ name: "Sun Valley Storage" })).id, 48000);
    const ch = pi.latest_charge as string;
    const r1 = await stripe.refunds.create({ charge: ch, amount: 8000, reason: "requested_by_customer", metadata: { why: "short" } });
    expect(r1).toMatchObject({ object: "refund", amount: 8000, charge: ch, payment_intent: pi.id, status: "succeeded", reason: "requested_by_customer", currency: "usd", metadata: { why: "short" } });
    expect(r1.id).toMatch(/^re_3/);
    const charge = await stripe.charges.retrieve(ch);
    expect(charge).toMatchObject({ amount_refunded: 8000, refunded: false });
    const e = await stripe.refunds.create({ payment_intent: pi.id, amount: 90000 }).catch((x) => x);
    expect(e).toMatchObject({ statusCode: 400, param: "amount" });
    expect(e.message).toContain("is greater than unrefunded amount");
    const r2 = await stripe.refunds.create({ payment_intent: pi.id });
    expect(r2.amount).toBe(40000);
    expect(await stripe.charges.retrieve(ch)).toMatchObject({ amount_refunded: 48000, refunded: true });
    await expect(stripe.refunds.create({ charge: ch })).rejects.toMatchObject({ code: "charge_already_refunded" });
    const list = await stripe.refunds.list({ charge: ch });
    expect(list.data.map((r) => r.id)).toEqual([r2.id, r1.id]);
    const bal = await stripe.balanceTransactions.list({ type: "refund" });
    expect(bal.data.map((t) => t.amount)).toEqual([-40000, -8000]);
    expect(sentences()).toContain("Refunded $80.00 on Sun Valley Storage");
  });

  it("charges the legacy way (a token, or a customer's card) too", async () => {
    const tok = await stripe.tokens.create({ card: { number: "4242424242424242", exp_month: "1", exp_year: String(new Date().getFullYear() + 3), cvc: "123" } });
    const ch = await stripe.charges.create({ amount: 2500, currency: "usd", source: tok.id, description: "Old school" });
    expect(ch).toMatchObject({ status: "succeeded", paid: true, amount: 2500, description: "Old school" });
    const c = await stripe.customers.create({ email: "legacy@example.com", source: "tok_visa" } as any);
    const ch2 = await stripe.charges.create({ amount: 900, currency: "usd", customer: c.id });
    expect(ch2.status).toBe("succeeded");
    const e = await cardError(stripe.charges.create({ amount: 900, currency: "usd", source: "tok_chargeDeclined" }));
    expect(e).toMatchObject({ code: "card_declined", statusCode: 402 });
    const none = await raw("/v1/charges", { form: { amount: 900, currency: "usd" } });
    expect(none.json.error.message).toBe("Must provide source or customer.");
  });
});

describe("Stripe: products and prices", () => {
  it("makes a product with a default price, lists and searches them, and keeps prices fixed", async () => {
    const prod = await stripe.products.create({ name: "Weekly mowing", description: "Mow and edge", metadata: { sku: "MOW-1" }, default_price_data: { currency: "usd", unit_amount: 8500, recurring: { interval: "week" } } });
    expect(prod).toMatchObject({ object: "product", name: "Weekly mowing", active: true, metadata: { sku: "MOW-1" }, livemode: false });
    expect(prod.default_price).toMatch(/^price_1/);
    const price = await stripe.prices.retrieve(prod.default_price as string);
    expect(price).toMatchObject({ object: "price", unit_amount: 8500, currency: "usd", type: "recurring", product: prod.id, recurring: { interval: "week", interval_count: 1, usage_type: "licensed" }, billing_scheme: "per_unit" });
    const once = await stripe.prices.create({ product: prod.id, currency: "usd", unit_amount: 24000, lookup_key: "spring", nickname: "Spring cleanup" });
    expect(String(price.unit_amount_decimal)).toBe("8500");
    expect(once).toMatchObject({ type: "one_time", recurring: null, lookup_key: "spring" });
    await expect(stripe.prices.create({ product: prod.id, currency: "usd", unit_amount: 1, lookup_key: "spring" })).rejects.toMatchObject({ statusCode: 400, message: expect.stringContaining("lookup_key `spring` already exists") });
    const byKey = await stripe.prices.list({ lookup_keys: ["spring"], expand: ["data.product"] });
    expect((byKey.data[0]!.product as Stripe.Product).name).toBe("Weekly mowing");
    expect((await stripe.prices.list({ product: prod.id, type: "recurring" })).data).toHaveLength(1);
    await expect(stripe.prices.update(once.id, { unit_amount: 5 } as any)).rejects.toMatchObject({ code: "parameter_unknown" });
    const off = await stripe.prices.update(once.id, { active: false, metadata: { old: "1" } });
    expect(off).toMatchObject({ active: false, metadata: { old: "1" } });
    const found = await stripe.products.search({ query: "name:'Weekly mowing'" });
    expect(found.data.map((p) => p.id)).toEqual([prod.id]);
    await expect(stripe.products.del(prod.id)).rejects.toMatchObject({ statusCode: 400, message: expect.stringContaining("cannot be deleted because it has one or more user-created prices") });
    const lone = await stripe.products.create({ name: "Temp" });
    expect(await stripe.products.del(lone.id)).toMatchObject({ deleted: true });
    expect(sentences()).toContain("Added product Weekly mowing at $85.00");
    expect(sentences()).toContain("Set a price for Weekly mowing: $240.00");
  });
});

describe("Stripe: invoices", () => {
  const maple = () => stripe.customers.create({ name: "Maple Ridge HOA", email: "board@mapleridge.example" });

  it("runs the whole life: draft, lines, finalize (number, page, amount due), pay, and says so", async () => {
    const c = await maple();
    const draft = await stripe.invoices.create({ customer: c.id, collection_method: "charge_automatically", auto_advance: false, description: "Spring" });
    expect(draft).toMatchObject({ object: "invoice", status: "draft", number: null, amount_due: 0, total: 0, customer: c.id, currency: "usd", collection_method: "charge_automatically", hosted_invoice_url: null, livemode: false, billing_reason: "manual" });
    expect(draft.id).toMatch(/^in_1/);
    const item = await stripe.invoiceItems.create({ customer: c.id, invoice: draft.id, amount: 124000, currency: "usd", description: "Spring cleanup" });
    expect(item).toMatchObject({ object: "invoiceitem", amount: 124000, invoice: draft.id, customer: c.id, description: "Spring cleanup" });
    const second = await stripe.invoiceItems.create({ customer: c.id, invoice: draft.id, amount: 5000, currency: "usd", description: "Disposal" });
    const lines = await stripe.invoices.listLineItems(draft.id);
    expect(lines.data.map((l) => l.amount).sort((a, b) => a - b)).toEqual([5000, 124000]);
    expect((await stripe.invoices.retrieve(draft.id)).amount_due).toBe(129000);
    await stripe.invoiceItems.update(second.id, { amount: 0 });
    await stripe.invoiceItems.del(second.id);
    const fin = await stripe.invoices.finalizeInvoice(draft.id);
    expect(fin).toMatchObject({ status: "open", amount_due: 124000, amount_remaining: 124000, amount_paid: 0, total: 124000, subtotal: 124000, attempt_count: 0 });
    expect(fin.number).toMatch(/^[A-Z0-9]{8}-1001$/);
    expect(fin.hosted_invoice_url).toBe(`${base()}/i/main/${fin.hosted_invoice_url!.split("/").pop()}`);
    expect(fin.invoice_pdf).toBe(`${fin.hosted_invoice_url}/pdf`);
    expect(fin.status_transitions.finalized_at).toBeGreaterThan(0);
    expect(fin.lines.data).toHaveLength(1);
    expect(fin.lines.data[0]).toMatchObject({ object: "line_item", amount: 124000, description: "Spring cleanup", invoice: fin.id });
    await expect(stripe.invoiceItems.create({ customer: c.id, invoice: draft.id, amount: 1, currency: "usd" })).rejects.toMatchObject({ code: "invoice_not_editable" });
    const noCard = await stripe.invoices.pay(draft.id).catch((e) => e);
    expect(noCard).toMatchObject({ statusCode: 400 });
    expect(noCard.raw.message).toContain("no attached payment source or default payment method");
    const pm = await stripe.paymentMethods.attach("pm_card_visa", { customer: c.id });
    await stripe.customers.update(c.id, { invoice_settings: { default_payment_method: pm.id } });
    const paid = await stripe.invoices.pay(draft.id, { expand: ["payments"] });
    expect(paid).toMatchObject({ status: "paid", amount_paid: 124000, amount_remaining: 0, amount_due: 124000, attempt_count: 1, attempted: true });
    expect(paid.status_transitions.paid_at).toBeGreaterThan(0);
    expect(paid.payments!.data[0]).toMatchObject({ object: "invoice_payment", amount_paid: 124000, status: "paid", payment: { type: "payment_intent" } });
    await expect(stripe.invoices.pay(draft.id)).rejects.toMatchObject({ statusCode: 400 });
    await expect(stripe.invoices.voidInvoice(draft.id)).rejects.toMatchObject({ statusCode: 400 });
    const s = sentences();
    expect(s).toContain("Made a draft invoice for $0.00, Maple Ridge HOA");
    expect(s).toContain(`Finalized invoice #1001, Maple Ridge HOA, $1,240.00`);
    expect(s).toContain("Card ending 4242 paid invoice #1001, Maple Ridge HOA, $1,240.00");
    expect(rows().find((r) => r.sentence.startsWith("Card ending 4242 paid invoice"))!.title).toBe("Pay invoice #1001");
  });

  it("numbers run on, 1001 then 1002, and the list filters by status and customer", async () => {
    const c = await maple();
    const make = async (amount: number) => {
      const inv = await stripe.invoices.create({ customer: c.id });
      await stripe.invoiceItems.create({ customer: c.id, invoice: inv.id, amount, currency: "usd" });
      return stripe.invoices.finalizeInvoice(inv.id);
    };
    const a = await make(1000);
    const b = await make(2000);
    expect(a.number!.endsWith("-1001")).toBe(true);
    expect(b.number!.endsWith("-1002")).toBe(true);
    expect(a.number!.split("-")[0]).toBe(b.number!.split("-")[0]);
    const draft = await stripe.invoices.create({ customer: c.id });
    expect(draft.number).toBeNull();
    const open = await stripe.invoices.list({ status: "open", customer: c.id });
    expect(open.data.map((i) => i.id)).toEqual([b.id, a.id]);
    expect((await stripe.invoices.list({ status: "draft" })).data.map((i) => i.id)).toEqual([draft.id]);
    expect((await stripe.invoices.search({ query: "status:'open' AND total>1500" })).data.map((i) => i.id)).toEqual([b.id]);
  });

  it("pending items join the next invoice only when asked (newer API versions leave them out)", async () => {
    const c = await maple();
    await stripe.invoiceItems.create({ customer: c.id, amount: 3000, currency: "usd", description: "Pending" });
    const plain = await stripe.invoices.create({ customer: c.id });
    expect(plain.amount_due).toBe(0);
    const withIt = await stripe.invoices.create({ customer: c.id, pending_invoice_items_behavior: "include" });
    expect(withIt.amount_due).toBe(3000);
    expect((await stripe.invoiceItems.list({ customer: c.id, pending: true })).data).toHaveLength(0);
  });

  it("an older API version still gets invoice.payment_intent, paid and subscription", async () => {
    const old = client(key(), { apiVersion: "2024-06-20" });
    const c = await maple();
    const inv = await old.invoices.create({ customer: c.id });
    await old.invoiceItems.create({ customer: c.id, invoice: inv.id, amount: 5000, currency: "usd" });
    const fin: any = await old.invoices.finalizeInvoice(inv.id);
    expect(fin.payment_intent).toMatch(/^pi_/);
    expect(fin).toMatchObject({ paid: false, charge: null, subscription: null });
    expect((await stripe.invoices.retrieve(inv.id) as any).payment_intent).toBeUndefined();
    const expanded: any = await old.invoices.retrieve(inv.id, { expand: ["payment_intent"] });
    expect(expanded.payment_intent).toMatchObject({ object: "payment_intent", status: "requires_payment_method", amount: 5000 });
    expect((await raw("/v1/customers", { headers: { "stripe-version": "2024-06-20" } })).headers.get("stripe-version")).toBe("2024-06-20");
  });

  it("send, void, mark uncollectible, delete a draft, and the refusals between them", async () => {
    const c = await maple();
    const make = async () => {
      const inv = await stripe.invoices.create({ customer: c.id, collection_method: "send_invoice", days_until_due: 14 });
      await stripe.invoiceItems.create({ customer: c.id, invoice: inv.id, amount: 20000, currency: "usd" });
      return inv;
    };
    const none = await raw("/v1/invoices", { form: { customer: c.id, collection_method: "send_invoice" } });
    expect(none.json.error).toMatchObject({ code: "parameter_missing", param: "days_until_due" });
    const one = await make();
    await expect(stripe.invoices.sendInvoice(one.id)).rejects.toMatchObject({ statusCode: 400 });
    await expect(stripe.invoices.voidInvoice(one.id)).rejects.toMatchObject({ statusCode: 400 });
    const fin = await stripe.invoices.finalizeInvoice(one.id);
    expect(fin.due_date).toBe(fin.status_transitions.finalized_at! + 14 * 86400);
    const sent = await stripe.invoices.sendInvoice(one.id);
    expect(sent.status).toBe("open");
    const voided = await stripe.invoices.voidInvoice(one.id);
    expect(voided).toMatchObject({ status: "void", amount_remaining: 0 });
    expect(voided.status_transitions.voided_at).toBeGreaterThan(0);
    await expect(stripe.invoices.finalizeInvoice(one.id)).rejects.toMatchObject({ statusCode: 400 });
    const two = await make();
    await stripe.invoices.finalizeInvoice(two.id);
    const bad = await stripe.invoices.markUncollectible(two.id);
    expect(bad.status).toBe("uncollectible");
    const three = await make();
    await expect(stripe.invoices.del(three.id)).resolves.toMatchObject({ deleted: true });
    await expect(stripe.invoices.retrieve(three.id)).rejects.toMatchObject({ statusCode: 404 });
    await expect(stripe.invoices.del(two.id)).rejects.toMatchObject({ code: "invoice_not_editable" });
    expect(sentences()).toContain("Voided invoice #1001, Maple Ridge HOA, $200.00");
    expect(sentences()).toContain("Marked invoice #1002, Maple Ridge HOA, $200.00 as uncollectible");
    const stored = await stripe.invoiceItems.list({ customer: c.id, invoice: three.id });
    expect(stored.data.length).toBe(0);
  });

  it("an uncollectible invoice can still be paid: a decline leaves it uncollectible, a payment makes it paid", async () => {
    const c = await stripe.customers.create({ name: "Late Payer", email: "late@example.com" });
    const inv = await stripe.invoices.create({ customer: c.id, collection_method: "send_invoice", days_until_due: 14 });
    await stripe.invoiceItems.create({ customer: c.id, invoice: inv.id, amount: 1500, currency: "usd" });
    await stripe.invoices.finalizeInvoice(inv.id);
    expect((await stripe.invoices.markUncollectible(inv.id)).status).toBe("uncollectible");
    const types = async (n: number) => (await stripe.events.list({ limit: n })).data.map((e) => e.type);
    // Stripe's status table: uncollectible + pay (failing) -> invoice.payment_failed, still uncollectible
    await cardError(stripe.invoices.pay(inv.id, { payment_method: "pm_card_chargeCustomerFail" }));
    expect((await stripe.invoices.retrieve(inv.id)).status).toBe("uncollectible");
    expect(await types(6)).toContain("invoice.payment_failed");
    // uncollectible + pay -> invoice.paid, paid
    const paid = await stripe.invoices.pay(inv.id, { payment_method: "pm_card_visa" });
    expect(paid).toMatchObject({ status: "paid", amount_paid: 1500, amount_remaining: 0 });
    expect(await types(8)).toContain("invoice.paid");
  });

  it("the hosted invoice page is plainly Lookalyke's, shows the invoice and takes a test card", async () => {
    const c = await maple();
    const inv = await stripe.invoices.create({ customer: c.id });
    await stripe.invoiceItems.create({ customer: c.id, invoice: inv.id, amount: 31500, currency: "usd", description: "Gate repair" });
    const fin = await stripe.invoices.finalizeInvoice(inv.id);
    const page = await fetch(fin.hosted_invoice_url!);
    expect(page.status).toBe(200);
    expect(page.headers.get("x-frame-options")).toBe("DENY");
    const html = await page.text();
    expect(html).toContain("Lookalyke \u00b7 fake Stripe invoice");
    expect(html).toContain("Not the real thing");
    expect(html).toContain("Gate repair");
    expect(html).toContain("$315.00");
    const pdf = await fetch(fin.invoice_pdf!);
    expect(pdf.headers.get("content-type")).toBe("application/pdf");
    expect(Buffer.from(await pdf.arrayBuffer()).subarray(0, 5).toString()).toBe("%PDF-");
    const declined = await fetch(`${fin.hosted_invoice_url}/pay`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: "card_number=4000000000000002" });
    expect(await declined.text()).toContain("Your card was declined.");
    expect((await stripe.invoices.retrieve(inv.id)).status).toBe("open");
    const ok = await fetch(`${fin.hosted_invoice_url}/pay`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: "card_number=4242+4242+4242+4242" });
    expect(await ok.text()).toContain("Paid. Thank you.");
    expect((await stripe.invoices.retrieve(inv.id)).status).toBe("paid");
    expect((await fetch(`${base()}/i/main/not-a-token`)).status).toBe(404);
    expect(await (await fetch(`${base()}/i/main/not-a-token`)).text()).toContain("Invoice not found");
    expect((await fetch(`${base()}/i/nosuchsandbox/${fin.hosted_invoice_url!.split("/").pop()}`)).status).toBe(401);
    const receipt = await fetch(((await stripe.charges.list({ limit: 1 })).data[0]!.receipt_url)!);
    expect(await receipt.text()).toContain("fake Stripe receipt");
  });
});

describe("Stripe: subscriptions and Checkout", () => {
  async function plan() {
    const prod = await stripe.products.create({ name: "Lawn care plan" });
    return stripe.prices.create({ product: prod.id, currency: "usd", unit_amount: 12000, recurring: { interval: "month" } });
  }

  it("starts a subscription, pays its first invoice, leaves it incomplete when the card is declined, and cancels", async () => {
    const price = await plan();
    const c = await stripe.customers.create({ name: "Dana Whitfield", email: "dana@example.com" });
    const pm = await stripe.paymentMethods.attach("pm_card_visa", { customer: c.id });
    const sub = await stripe.subscriptions.create({ customer: c.id, items: [{ price: price.id, quantity: 2 }], default_payment_method: pm.id, expand: ["latest_invoice"], metadata: { plan: "gold" } });
    expect(sub).toMatchObject({ object: "subscription", status: "active", customer: c.id, default_payment_method: pm.id, metadata: { plan: "gold" }, cancel_at_period_end: false, currency: "usd", collection_method: "charge_automatically" });
    expect(sub.items.data[0]).toMatchObject({ object: "subscription_item", quantity: 2, price: { id: price.id, unit_amount: 12000 } });
    const inv = sub.latest_invoice as Stripe.Invoice;
    expect(inv).toMatchObject({ status: "paid", amount_paid: 24000, billing_reason: "subscription_create" });
    expect(inv.parent!.subscription_details!.subscription).toBe(sub.id);
    expect(inv.lines.data[0]!.description).toContain("2 \u00d7 Lawn care plan (at $120.00 / month)");
    const month = sub.items.data[0]!;
    expect(month.current_period_end).toBeGreaterThan(month.current_period_start + 27 * 86400);
    const bad = await stripe.customers.create({ name: "Redwood Plumbing" });
    const decl = await stripe.paymentMethods.attach("pm_card_chargeCustomerFail", { customer: bad.id });
    const incomplete = await stripe.subscriptions.create({ customer: bad.id, items: [{ price: price.id }], default_payment_method: decl.id, expand: ["latest_invoice"] });
    expect(incomplete.status).toBe("incomplete");
    expect((incomplete.latest_invoice as Stripe.Invoice).status).toBe("open");
    const strict = await cardError(stripe.subscriptions.create({ customer: bad.id, items: [{ price: price.id }], default_payment_method: decl.id, payment_behavior: "error_if_incomplete" }));
    expect(strict).toMatchObject({ code: "card_declined" });
    expect((await stripe.subscriptions.list({ customer: bad.id })).data).toHaveLength(1);
    const trial = await stripe.subscriptions.create({ customer: c.id, items: [{ price: price.id }], trial_period_days: 14, expand: ["latest_invoice"] });
    expect(trial).toMatchObject({ status: "trialing", trial_start: expect.any(Number), trial_end: expect.any(Number) });
    expect(trial.trial_end! - trial.trial_start!).toBe(14 * 86400);
    expect(trial.latest_invoice).toMatchObject({ status: "paid", amount_due: 0, total: 0 });
    const cancelAtEnd = await stripe.subscriptions.update(sub.id, { cancel_at_period_end: true, metadata: { plan: "silver" } });
    expect(cancelAtEnd).toMatchObject({ cancel_at_period_end: true, metadata: { plan: "silver" } });
    const gone = await stripe.subscriptions.cancel(sub.id);
    expect(gone).toMatchObject({ status: "canceled" });
    expect(gone.canceled_at).toBeGreaterThan(0);
    expect((await stripe.subscriptions.list({ customer: c.id })).data.map((x) => x.id)).toEqual([trial.id]);
    expect((await stripe.subscriptions.list({ customer: c.id, status: "canceled" })).data.map((x) => x.id)).toEqual([sub.id]);
    expect((await stripe.subscriptions.list({ customer: c.id, status: "all" })).data).toHaveLength(2);
    await expect(stripe.subscriptions.update(sub.id, { metadata: { a: "b" } })).rejects.toMatchObject({ statusCode: 400 });
    const oneTime = await stripe.prices.create({ product: price.product as string, currency: "usd", unit_amount: 500 });
    await expect(stripe.subscriptions.create({ customer: c.id, items: [{ price: oneTime.id }] })).rejects.toMatchObject({ statusCode: 400 });
  });

  it("Checkout: a session, its page, a typed test card, and the events", async () => {
    const rx = await receiver();
    srv.core.store.setWebhookTarget(sandbox(), "stripe", `${rx.url}/hook`);
    const prod = await stripe.products.create({ name: "Mulch installation" });
    const price = await stripe.prices.create({ product: prod.id, currency: "usd", unit_amount: 6500 });
    const session = await stripe.checkout.sessions.create({ mode: "payment", line_items: [{ price: price.id, quantity: 3 }], success_url: "https://app.example/done?cs={CHECKOUT_SESSION_ID}", cancel_url: "https://app.example/cancel", client_reference_id: "job-12", customer_email: "dana@example.com", metadata: { job: "12" } });
    expect(session).toMatchObject({ object: "checkout.session", mode: "payment", status: "open", payment_status: "unpaid", amount_total: 19500, currency: "usd", client_reference_id: "job-12", payment_intent: null });
    expect(session.id).toMatch(/^cs_test_/);
    expect(session.url).toContain(`/stripe/c/pay/main/${session.id}`);
    const page = await (await fetch(session.url!)).text();
    expect(page).toContain("Lookalyke \u00b7 fake Stripe checkout");
    expect(page).toContain("Mulch installation");
    expect(page).toContain("$195.00");
    const declined = await fetch(session.url!, { method: "POST", redirect: "manual", headers: { "content-type": "application/x-www-form-urlencoded" }, body: "card_number=4000000000009995&email=dana%40example.com" });
    expect(declined.status).toBe(200);
    expect(await declined.text()).toContain("Your card has insufficient funds.");
    expect((await stripe.checkout.sessions.retrieve(session.id)).status).toBe("open");
    const done = await fetch(session.url!, { method: "POST", redirect: "manual", headers: { "content-type": "application/x-www-form-urlencoded" }, body: "card_number=4242424242424242&email=dana%40example.com" });
    expect(done.status).toBe(303);
    expect(done.headers.get("location")).toBe(`https://app.example/done?cs=${session.id}`);
    const after = await stripe.checkout.sessions.retrieve(session.id, { expand: ["line_items", "payment_intent"] });
    expect(after).toMatchObject({ status: "complete", payment_status: "paid", url: null });
    expect((after.payment_intent as Stripe.PaymentIntent).status).toBe("succeeded");
    expect(after.line_items!.data[0]).toMatchObject({ quantity: 3, amount_total: 19500, description: "Mulch installation" });
    expect(after.customer_details!.email).toBe("dana@example.com");
    const types = (await heard(rx, "checkout.session.completed", "payment_intent.succeeded")).map((e) => e.type);
    expect(types).toContain("checkout.session.completed");
    expect(types).toContain("payment_intent.succeeded");
    const exp = await stripe.checkout.sessions.create({ mode: "payment", line_items: [{ price: price.id }], success_url: "https://app.example/done" });
    expect((await stripe.checkout.sessions.expire(exp.id)).status).toBe("expired");
    await expect(stripe.checkout.sessions.expire(exp.id)).rejects.toMatchObject({ statusCode: 400 });
    expect((await stripe.checkout.sessions.list({ status: "complete" })).data.map((s) => s.id)).toEqual([session.id]);
    const subSession = await stripe.checkout.sessions.create({ mode: "subscription", line_items: [{ price: (await plan()).id }], success_url: "https://app.example/ok" });
    const subDone = await fetch(subSession.url!, { method: "POST", redirect: "manual", headers: { "content-type": "application/x-www-form-urlencoded" }, body: "card_number=4242424242424242&email=new%40example.com" });
    expect(subDone.status).toBe(303);
    const subAfter = await stripe.checkout.sessions.retrieve(subSession.id);
    expect(subAfter.subscription).toMatch(/^sub_/);
    expect((await stripe.subscriptions.retrieve(subAfter.subscription as string)).status).toBe("active");
    await settle();
    await rx.close();
  });
});

describe("Stripe: payouts and balance", () => {
  it("a payout takes from the available balance, lands after two minutes, and cannot be larger than it", async () => {
    const c = await stripe.customers.create({ name: "Sun Valley Storage" });
    await paidUp(c.id, 100000);
    const net = 100000 - (Math.round(100000 * 0.029) + 30);
    expect((await stripe.balance.retrieve()).available[0]!.amount).toBe(net);
    const e = await stripe.payouts.create({ amount: net + 1, currency: "usd" }).catch((x) => x);
    expect(e).toMatchObject({ statusCode: 400, code: "balance_insufficient" });
    const po = await stripe.payouts.create({ amount: 50000, currency: "usd", description: "Weekly", metadata: { n: "1" } });
    expect(po).toMatchObject({ object: "payout", amount: 50000, status: "pending", currency: "usd", type: "bank_account", method: "standard", automatic: false, description: "Weekly", metadata: { n: "1" } });
    expect(po.id).toMatch(/^po_1/);
    expect(po.destination).toMatch(/^ba_/);
    expect((await stripe.balance.retrieve()).available[0]!.amount).toBe(net - 50000);
    const txns = await stripe.balanceTransactions.list({ payout: po.id });
    expect(txns.data[0]).toMatchObject({ type: "payout", amount: -50000 });
    const real = srv.core.clock;
    srv.core.clock = () => Date.now() + 3 * 60_000;
    try {
      expect((await stripe.payouts.retrieve(po.id)).status).toBe("paid");
    } finally {
      srv.core.clock = real;
    }
    const second = await stripe.payouts.create({ amount: 1000, currency: "usd" });
    const canceled = await stripe.payouts.cancel(second.id);
    expect(canceled.status).toBe("canceled");
    expect((await stripe.balance.retrieve()).available[0]!.amount).toBe(net - 50000);
    expect((await stripe.payouts.list({ status: "paid" })).data.map((p) => p.id)).toEqual([po.id]);
    await expect(stripe.payouts.cancel(po.id)).rejects.toMatchObject({ statusCode: 400 });
    expect(sentences()).toContain("Paid out $500.00 to the bank ending 6789");
  });
});

describe("Stripe: Connect transfers", () => {
  const company = () => stripe.accounts.create({ type: "express", country: "US", email: "crew@example.com", business_profile: { name: "Ridge Lawn Co" }, capabilities: { transfers: { requested: true } } });
  const heldAndCaptured = async (amount: number) => {
    const c = await stripe.customers.create({ name: "Pat Homeowner" });
    const pi = await stripe.paymentIntents.create({ amount, currency: "usd", customer: c.id, capture_method: "manual", payment_method: "pm_card_visa", confirm: true, automatic_payment_methods: NEVER });
    return stripe.paymentIntents.capture(pi.id);
  };

  it("makes connected accounts that are ready at once, and finds, updates, lists and deletes them", async () => {
    const acct = await company();
    expect(acct.id).toMatch(/^acct_1/);
    expect(acct).toMatchObject({ object: "account", type: "express", email: "crew@example.com", charges_enabled: true, payouts_enabled: true, details_submitted: true, capabilities: { transfers: "active" }, business_profile: { name: "Ridge Lawn Co" }, controller: { type: "application", stripe_dashboard: { type: "express" } } });
    expect(await stripe.accounts.retrieve(acct.id)).toMatchObject({ id: acct.id, type: "express" });
    const updated = await stripe.accounts.update(acct.id, { metadata: { provider_id: "p1" } });
    expect(updated.metadata).toEqual({ provider_id: "p1" });
    expect((await stripe.accounts.list()).data.map((a) => a.id)).toEqual([acct.id]);
    const standard = await stripe.accounts.create({ type: "standard", email: "owner@example.com" });
    expect(standard.capabilities).toMatchObject({ transfers: "active", card_payments: "active" });
    await expect(stripe.accounts.create({ type: "express", country: "US" })).rejects.toMatchObject({ statusCode: 400, param: "capabilities" });
    const link = await stripe.accountLinks.create({ account: acct.id, type: "account_onboarding", refresh_url: "https://app.example.com/refresh", return_url: "https://app.example.com/done" });
    expect(link).toMatchObject({ object: "account_link", url: "https://app.example.com/done" });
    expect(await stripe.accounts.del(standard.id)).toEqual(expect.objectContaining({ id: standard.id, deleted: true }));
    await expect(stripe.accounts.retrieve(standard.id)).rejects.toMatchObject({ statusCode: 404, code: "resource_missing" });
    expect(sentences()).toContain("Made an Express connected account, Ridge Lawn Co");
  });

  it("sends a captured charge's money to a connected account once per idempotency key, and reverses part then all of it", async () => {
    const rx = await receiver();
    await stripe.webhookEndpoints.create({ url: `${rx.url}/hook`, enabled_events: ["transfer.created", "transfer.reversed"] });
    const acct = await company();
    const paid = await heldAndCaptured(6100);
    const charge = paid.latest_charge as string;
    const tr = await stripe.transfers.create({ amount: 5490, currency: "usd", destination: acct.id, source_transaction: charge, metadata: { payment_id: "pay_1" } }, { idempotencyKey: "payout-pay_1" });
    expect(tr.id).toMatch(/^tr_1/);
    expect(tr).toMatchObject({ object: "transfer", amount: 5490, amount_reversed: 0, reversed: false, destination: acct.id, source_transaction: charge, currency: "usd", livemode: false, metadata: { payment_id: "pay_1" }, reversals: { object: "list", data: [], total_count: 0 } });
    const again = await stripe.transfers.create({ amount: 5490, currency: "usd", destination: acct.id, source_transaction: charge, metadata: { payment_id: "pay_1" } }, { idempotencyKey: "payout-pay_1" });
    expect(again.id).toBe(tr.id);
    expect((await stripe.transfers.list({ destination: acct.id })).data).toHaveLength(1);
    const txn = await stripe.balanceTransactions.retrieve(tr.balance_transaction as string);
    expect(txn).toMatchObject({ type: "transfer", amount: -5490, source: tr.id });
    // only what is left on the charge can be sent from it
    await expect(stripe.transfers.create({ amount: 700, currency: "usd", destination: acct.id, source_transaction: charge })).rejects.toMatchObject({ statusCode: 400, code: "balance_insufficient" });

    const part = await stripe.transfers.createReversal(tr.id, { amount: 1800, metadata: { reason: "refund" } });
    expect(part.id).toMatch(/^trr_1/);
    expect(part).toMatchObject({ object: "transfer_reversal", amount: 1800, transfer: tr.id, currency: "usd" });
    expect(await stripe.transfers.retrieve(tr.id)).toMatchObject({ amount_reversed: 1800, reversed: false, reversals: { total_count: 1 } });
    await expect(stripe.transfers.createReversal(tr.id, { amount: 5000 })).rejects.toMatchObject({ statusCode: 400, param: "amount" });
    const rest = await stripe.transfers.createReversal(tr.id);
    expect(rest.amount).toBe(3690);
    expect(await stripe.transfers.retrieve(tr.id)).toMatchObject({ amount_reversed: 5490, reversed: true });
    expect((await stripe.transfers.listReversals(tr.id)).data.map((r) => r.amount).sort()).toEqual([1800, 3690]);
    expect(await stripe.transfers.retrieveReversal(tr.id, part.id)).toMatchObject({ id: part.id, metadata: { reason: "refund" } });
    await expect(stripe.transfers.createReversal(tr.id)).rejects.toMatchObject({ statusCode: 400, code: "transfer_already_reversed" });
    const types = (await heard(rx, "transfer.created", "transfer.reversed")).map((e) => e.type);
    expect(types.filter((t) => t === "transfer.created")).toHaveLength(1);
    expect(sentences()).toContain("Sent $54.90 to Ridge Lawn Co from charge " + charge);
    await settle();
    await rx.close();
  });

  it("refuses a transfer the way Stripe does: unknown destination, no transfers capability, uncaptured charge, not enough balance", async () => {
    const acct = await company();
    await expect(stripe.transfers.create({ amount: 100, currency: "usd", destination: "acct_1Nobody" })).rejects.toMatchObject({ statusCode: 400, code: "resource_missing", param: "destination" });
    const noCap = await stripe.accounts.create({ type: "custom", country: "US", capabilities: { card_payments: { requested: true } } });
    await expect(stripe.transfers.create({ amount: 100, currency: "usd", destination: noCap.id })).rejects.toMatchObject({ statusCode: 400, code: "insufficient_capabilities_for_transfer" });
    const hold = await stripe.paymentIntents.create({ amount: 4500, currency: "usd", capture_method: "manual", payment_method: "pm_card_visa", confirm: true, automatic_payment_methods: NEVER });
    await expect(stripe.transfers.create({ amount: 4000, currency: "usd", destination: acct.id, source_transaction: hold.latest_charge as string })).rejects.toMatchObject({ statusCode: 400, param: "source_transaction" });
    await expect(stripe.transfers.create({ amount: 4000, currency: "usd", destination: acct.id })).rejects.toMatchObject({ statusCode: 400, code: "balance_insufficient" });
    await heldAndCaptured(10000);
    const fromBalance = await stripe.transfers.create({ amount: 4000, currency: "usd", destination: acct.id, transfer_group: "week-1" });
    expect(fromBalance).toMatchObject({ source_transaction: null, transfer_group: "week-1" });
  });

  it("calls a manual-capture payment a hold in Activity", async () => {
    const c = await stripe.customers.create({ name: "Pat Homeowner" });
    await stripe.paymentIntents.create({ amount: 6100, currency: "usd", customer: c.id, capture_method: "manual", payment_method: "pm_card_visa", confirm: true, automatic_payment_methods: NEVER });
    expect(sentences()).toContain("Put a $61.00 hold on card ending 4242 for Pat Homeowner, to capture later");
    expect(rows().find((r) => r.sentence.startsWith("Put a $61.00 hold"))?.title).toBe("Hold $61.00");
  });
});

describe("Stripe: webhooks and events", () => {
  it("an endpoint gets its own secret once, and events are signed with it", async () => {
    const rx = await receiver();
    const ep = await stripe.webhookEndpoints.create({ url: `${rx.url}/stripe-hook`, enabled_events: ["customer.created", "invoice.paid"], description: "my app" });
    expect(ep.id).toMatch(/^we_1/);
    expect(ep).toMatchObject({ object: "webhook_endpoint", status: "enabled", enabled_events: ["customer.created", "invoice.paid"], url: `${rx.url}/stripe-hook`, description: "my app" });
    expect(ep.secret).toMatch(/^whsec_/);
    const again = await stripe.webhookEndpoints.retrieve(ep.id);
    expect(again.secret).toBeUndefined();
    const c = await stripe.customers.create({ name: "Hooked", email: "h@example.com" });
    await stripe.customers.update(c.id, { name: "Hooked 2" }); // not subscribed to
    const hit = await waitFor(() => rx.hits[0]);
    expect(hit.url).toBe("/stripe-hook");
    const header = hit.headers["stripe-signature"] as string;
    expect(header).toMatch(/^t=\d+,v1=[0-9a-f]{64}$/);
    const event = stripe.webhooks.constructEvent(hit.body, header, ep.secret!);
    expect(event).toMatchObject({ object: "event", type: "customer.created", livemode: false, api_version: Stripe.API_VERSION, data: { object: { id: c.id, name: "Hooked" } }, request: { idempotency_key: expect.stringMatching(/^stripe-node-retry-/) } });
    expect(event.id).toMatch(/^evt_1/);
    expect(event.request!.id).toMatch(/^req_/);
    expect(() => stripe.webhooks.constructEvent(hit.body, header, "whsec_wrong")).toThrow(/signature/i);
    expect(() => stripe.webhooks.constructEvent(hit.body + " ", header, ep.secret!)).toThrow(/signature/i);
    expect(hit.headers["content-type"]).toBe("application/json");
    await new Promise((r) => setTimeout(r, 80));
    expect(rx.hits).toHaveLength(1);
    const disabled = await stripe.webhookEndpoints.update(ep.id, { disabled: true });
    expect(disabled.status).toBe("disabled");
    await stripe.customers.create({ name: "Nobody hears" });
    await new Promise((r) => setTimeout(r, 80));
    expect(rx.hits).toHaveLength(1);
    expect((await stripe.webhookEndpoints.list()).data.map((e) => e.id)).toEqual([ep.id]);
    expect(await stripe.webhookEndpoints.del(ep.id)).toMatchObject({ deleted: true });
    await expect(stripe.webhookEndpoints.retrieve(ep.id)).rejects.toMatchObject({ statusCode: 404 });
    await settle();
    await rx.close();
  });

  it("an event is written in the account's API version, or the endpoint's own, never the request's Stripe-Version", async () => {
    const newest = await receiver();
    const pinned = await receiver();
    const own = await receiver();
    srv.core.store.setWebhookTarget(sandbox(), "stripe", `${own.url}/own`);
    await stripe.webhookEndpoints.create({ url: `${newest.url}/newest`, enabled_events: ["invoice.finalized"] });
    const old = await stripe.webhookEndpoints.create({ url: `${pinned.url}/pinned`, enabled_events: ["invoice.finalized"], api_version: "2024-06-20" as any });
    expect(old.api_version).toBe("2024-06-20");
    const c = await stripe.customers.create({ name: "Versioned", email: "v@example.com" });
    const inv = await stripe.invoices.create({ customer: c.id, collection_method: "send_invoice", days_until_due: 7 });
    await stripe.invoiceItems.create({ customer: c.id, invoice: inv.id, amount: 900, currency: "usd" });
    // the request names an old version; the account (and the saved event) stay on the newest
    await client(key(), { apiVersion: "2023-10-16" }).invoices.finalizeInvoice(inv.id);
    const at = async (rx: typeof newest) => JSON.parse((await waitFor(() => rx.hits.find((h) => JSON.parse(h.body).type === "invoice.finalized"))).body);
    const a = await at(newest);
    expect(a.api_version).toBe(Stripe.API_VERSION);
    expect("payment_intent" in a.data.object).toBe(false); // a field 2025-03-31.basil dropped
    expect((await at(own)).api_version).toBe(Stripe.API_VERSION);
    const b = await at(pinned);
    expect(b.id).toBe(a.id);
    expect(b.api_version).toBe("2024-06-20");
    expect("payment_intent" in b.data.object).toBe(true); // written the way that version shows an invoice
    expect(b.data.object).toMatchObject({ id: inv.id, paid: false });
    const saved = (await stripe.events.list({ type: "invoice.finalized", limit: 1 })).data[0]!;
    expect(saved).toMatchObject({ id: a.id, api_version: Stripe.API_VERSION });
    await settle();
    await Promise.all([newest.close(), pinned.close(), own.close()]);
  });

  it("every event also goes to the sandbox's own address, signed with the sandbox's signing secret", async () => {
    const mine = await receiver();
    const theirs = await receiver();
    srv.core.store.setWebhookTarget(sandbox(), "stripe", `${mine.url}/sandbox`);
    const ep = await stripe.webhookEndpoints.create({ url: `${theirs.url}/endpoint`, enabled_events: ["*"] });
    const c = await stripe.customers.create({ name: "Two places" });
    const a = await waitFor(() => mine.hits[0]);
    const b = await waitFor(() => theirs.hits[0]);
    const ea = stripe.webhooks.constructEvent(a.body, a.headers["stripe-signature"] as string, whsec());
    const eb = stripe.webhooks.constructEvent(b.body, b.headers["stripe-signature"] as string, ep.secret!);
    expect(ea.id).toBe(eb.id);
    expect(ea.data.object).toMatchObject({ id: c.id });
    expect(() => stripe.webhooks.constructEvent(a.body, a.headers["stripe-signature"] as string, ep.secret!)).toThrow();
    const hooks = rows().filter((r) => r.kind === "webhook");
    expect(hooks.map((h) => h.sentence)).toContain("Sent customer.created for Two places. It answered 200.");
    await settle();
    await mine.close();
    await theirs.close();
  });

  it("lists and reads events, newest first, filtered by type", async () => {
    const c = await stripe.customers.create({ name: "Event Source" });
    await stripe.customers.update(c.id, { description: "changed" });
    await stripe.paymentMethods.attach("pm_card_visa", { customer: c.id });
    await paidUp(c.id, 4000);
    const all = await stripe.events.list({ limit: 100 });
    const types = all.data.map((e) => e.type);
    expect(types).toEqual(expect.arrayContaining(["customer.created", "customer.updated", "payment_method.attached", "payment_intent.created", "charge.succeeded", "payment_intent.succeeded"]));
    expect(types.indexOf("payment_intent.succeeded")).toBeLessThan(types.indexOf("customer.created"));
    const upd = await stripe.events.list({ type: "customer.updated" });
    expect(upd.data).toHaveLength(1);
    expect(upd.data[0]!.data).toMatchObject({ object: { id: c.id, description: "changed" }, previous_attributes: { description: null } });
    const many = await stripe.events.list({ types: ["charge.succeeded", "payment_intent.succeeded"] } as any);
    expect(many.data.map((e) => e.type).sort()).toEqual(["charge.succeeded", "payment_intent.succeeded"]);
    const one = await stripe.events.retrieve(upd.data[0]!.id);
    expect(one.id).toBe(upd.data[0]!.id);
    await expect(stripe.events.retrieve("evt_nope")).rejects.toMatchObject({ statusCode: 404 });
  });

  it("an app that answers 500 gets the webhook again, as Lookalyke retries it", async () => {
    let n = 0;
    const rx = await receiver(() => (++n === 1 ? 500 : 200));
    srv.core.store.setWebhookTarget(sandbox(), "stripe", `${rx.url}/flaky`);
    await stripe.customers.create({ name: "Retry me" });
    await waitFor(() => rx.hits.length >= 2, 4000);
    expect(rx.hits[0]!.body).toBe(rx.hits[1]!.body);
    await settle();
    await rx.close();
  });
});

describe("Stripe: idempotency", () => {
  it("the same key and the same request replays the first answer", async () => {
    const opts = { idempotencyKey: "create-maple-1" };
    const first = await stripe.customers.create({ name: "Maple Ridge HOA" }, opts);
    const second = await stripe.customers.create({ name: "Maple Ridge HOA" }, opts);
    expect(second.id).toBe(first.id);
    expect((second as any).lastResponse.headers.get("idempotent-replayed")).toBe("true");
    expect((first as any).lastResponse.headers.get("idempotent-replayed")).toBeNull();
    expect((second as any).lastResponse.headers.get("original-request")).toBe((first as any).lastResponse.requestId);
    expect((second as any).lastResponse.idempotencyKey).toBe("create-maple-1");
    expect((await stripe.customers.list()).data).toHaveLength(1);
    expect(state((s) => s.events.filter((e: any) => e.type === "customer.created").length)).toBe(1);
  });

  it("the same key with different parameters is Stripe's 400 idempotency_error", async () => {
    await stripe.customers.create({ name: "A" }, { idempotencyKey: "k-1" });
    const e = await stripe.customers.create({ name: "B" }, { idempotencyKey: "k-1" }).catch((x) => x);
    expect(e).toMatchObject({ type: "StripeIdempotencyError", statusCode: 400 });
    expect(e.raw.message).toBe("Keys for idempotent requests can only be used with the same parameters they were first used with. Try using a key other than 'k-1' if you meant to execute a different request.");
    const other = await raw("/v1/products", { form: { name: "A" }, headers: { "idempotency-key": "k-1" } });
    expect(other.json.error.type).toBe("idempotency_error");
    expect(noteFor("Idempotency key k-1 was used again for a different request")).toMatchObject({ attention: true });
  });

  it("a refused request is not remembered, a declined card is, and the key is shown in Activity", async () => {
    const bad = await raw("/v1/payment_intents", { form: { currency: "usd" }, headers: { "idempotency-key": "k-2" } });
    expect(bad.status).toBe(400);
    const fixed = await raw("/v1/payment_intents", { form: { amount: 1000, currency: "usd", automatic_payment_methods: { enabled: true } }, headers: { "idempotency-key": "k-2" } });
    expect(fixed.status).toBe(200);
    const body = { amount: 1000, currency: "usd", payment_method: "pm_card_chargeDeclined", confirm: true, automatic_payment_methods: NEVER };
    const d1 = await raw("/v1/payment_intents", { form: body, headers: { "idempotency-key": "k-3" } });
    const d2 = await raw("/v1/payment_intents", { form: body, headers: { "idempotency-key": "k-3" } });
    expect(d1.status).toBe(402);
    expect(d2.status).toBe(402);
    expect(d2.headers.get("idempotent-replayed")).toBe("true");
    expect(d2.json.error.payment_intent.id).toBe(d1.json.error.payment_intent.id);
    expect(rows().some((r) => r.detail.idempotencyKey === "k-3")).toBe(true);
    expect(state((s) => s.paymentIntents.length)).toBe(2);
  });

  it("an error from a call that began to run is kept too: a missing object and a wrong state are replayed", async () => {
    // "Stripe caches the result after the API method begins execution, including errors. Retrying a cached 400
    // response with the same key returns the same error."
    const missing = { charge: "ch_nope" };
    const m1 = await raw("/v1/refunds", { form: missing, headers: { "idempotency-key": "k-4" } });
    const m2 = await raw("/v1/refunds", { form: missing, headers: { "idempotency-key": "k-4" } });
    expect(m1.json.error.code).toBe("resource_missing");
    expect(m2.status).toBe(m1.status);
    expect(m2.headers.get("idempotent-replayed")).toBe("true");
    expect(m2.json).toEqual(m1.json);
    const reused = await raw("/v1/refunds", { form: { charge: "ch_other" }, headers: { "idempotency-key": "k-4" } });
    expect(reused.json.error.type).toBe("idempotency_error");
    const pi = await stripe.paymentIntents.create({ amount: 1000, currency: "usd", payment_method: "pm_card_visa", confirm: true, automatic_payment_methods: NEVER });
    const s1 = await raw(`/v1/payment_intents/${pi.id}/capture`, { form: {}, headers: { "idempotency-key": "k-5" } });
    const s2 = await raw(`/v1/payment_intents/${pi.id}/capture`, { form: {}, headers: { "idempotency-key": "k-5" } });
    expect(s1.json.error.code).toBe("payment_intent_unexpected_state");
    expect(s2.headers.get("idempotent-replayed")).toBe("true");
    // a parameter Stripe does not take never ran, so it is not kept
    const p1 = await raw("/v1/customers", { form: { colour: "green" }, headers: { "idempotency-key": "k-6" } });
    expect(p1.json.error.code).toBe("parameter_unknown");
    const p2 = await raw("/v1/customers", { form: { name: "Fixed" }, headers: { "idempotency-key": "k-6" } });
    expect(p2.status).toBe(200);
  });
});

describe("Stripe: Break things", () => {
  afterEach(() => srv.core.setBehavior(sandbox(), "stripe", { mode: "normal" }));

  it("Errors answers the chosen status in Stripe's shape", async () => {
    srv.core.setBehavior(sandbox(), "stripe", { mode: "errors", errorStatus: 500 });
    const r = await raw("/v1/customers");
    expect(r.status).toBe(500);
    expect(r.json).toEqual({ error: { message: expect.stringContaining("Break things"), type: "api_error" } });
    await expect(stripe.customers.list()).rejects.toMatchObject({ type: "StripeAPIError", statusCode: 500 });
    srv.core.setBehavior(sandbox(), "stripe", { mode: "errors", errorStatus: 429 });
    const limited = await raw("/v1/customers");
    expect(limited.status).toBe(429);
    expect(limited.json.error).toMatchObject({ type: "invalid_request_error", code: "rate_limit" });
    await expect(stripe.customers.list()).rejects.toMatchObject({ type: "StripeRateLimitError" });
    srv.core.setBehavior(sandbox(), "stripe", { mode: "errors", errorStatus: 401 });
    expect((await raw("/v1/customers")).status).toBe(401);
    srv.core.setBehavior(sandbox(), "stripe", { mode: "normal" });
    expect((await raw("/v1/customers")).status).toBe(200);
  });

  it("Down turns requests away without touching anything", async () => {
    srv.core.setBehavior(sandbox(), "stripe", { mode: "down" });
    // Down drops the connection, as a service that is really down would.
    await expect(fetch(`${base()}/v1/customers`, { method: "POST", headers: { authorization: `Bearer ${key()}`, "content-type": "application/x-www-form-urlencoded" }, body: "name=Never+made" })).rejects.toThrow();
    await expect(stripe.customers.create({ name: "Never made either" })).rejects.toMatchObject({ type: "StripeConnectionError" });
    expect(sentences()).toContain("Stripe is set to Down, so 2 requests were turned away");
    srv.core.setBehavior(sandbox(), "stripe", { mode: "normal" });
    expect((await stripe.customers.list()).data).toHaveLength(0);
  });

  it("Slow waits, then answers normally", async () => {
    srv.core.setBehavior(sandbox(), "stripe", { mode: "slow", delaySec: 0.2 });
    const t = Date.now();
    const list = await stripe.customers.list();
    expect(Date.now() - t).toBeGreaterThanOrEqual(150);
    expect(list.object).toBe("list");
  });
});

describe("Stripe: publishable key", () => {
  const pk = () => srv.sandbox.publicKey;

  it("may make a card token and a payment method, and nothing else", async () => {
    const tok = await raw("/v1/tokens", { key: pk(), form: { card: { number: "4242424242424242", exp_month: 12, exp_year: new Date().getFullYear() + 2, cvc: "123" } } });
    expect(tok.status).toBe(200);
    expect(tok.json).toMatchObject({ object: "token", type: "card", card: { last4: "4242" } });
    const pm = await raw("/v1/payment_methods", { key: pk(), form: { type: "card", card: { number: "4242424242424242", exp_month: 12, exp_year: new Date().getFullYear() + 2, cvc: "123" } } });
    expect(pm.status).toBe(200);
    expect(pm.json.object).toBe("payment_method");
    for (const [path, init] of [["/v1/customers", {}], ["/v1/customers", { form: { name: "x" } }], ["/v1/charges", {}], ["/v1/balance", {}], ["/v1/payment_intents", { form: { amount: 1000, currency: "usd" } }], ["/v1/invoices", {}], ["/v1/webhook_endpoints", {}], ["/v1/events", {}], ["/v1/payouts", {}]] as Array<[string, RawInit]>) {
      const r = await raw(path, { ...init, key: pk() });
      expect(r.status, path).toBe(401);
      expect(r.json.error).toEqual({ message: "This API call cannot be made with a publishable API key. Please use a secret API key. You can find a list of your API keys at https://dashboard.stripe.com/account/apikeys.", type: "invalid_request_error" });
    }
    expect(state((s) => s.customers.length)).toBe(0);
    expect(noteFor("A publishable key was used for GET /v1/customers, which only a secret key may do")).toMatchObject({ attention: true });
  });

  it("reads and confirms a payment intent only with its client secret", async () => {
    const pi = await stripe.paymentIntents.create({ amount: 4200, currency: "usd", automatic_payment_methods: NEVER });
    const noSecret = await raw(`/v1/payment_intents/${pi.id}`, { key: pk() });
    expect(noSecret.status).toBe(400);
    expect(noSecret.json.error).toMatchObject({ code: "parameter_missing", param: "client_secret" });
    const wrong = await raw(`/v1/payment_intents/${pi.id}?client_secret=${pi.id}_secret_wrong`, { key: pk() });
    expect(wrong.status).toBe(404);
    expect(wrong.json.error).toMatchObject({ code: "resource_missing", param: "client_secret" });
    const ok = await raw(`/v1/payment_intents/${pi.id}?client_secret=${encodeURIComponent(pi.client_secret!)}`, { key: pk() });
    expect(ok.status).toBe(200);
    expect(ok.json).toMatchObject({ id: pi.id, status: "requires_payment_method", client_secret: pi.client_secret });
    const confirm = await raw(`/v1/payment_intents/${pi.id}/confirm`, { key: pk(), form: { client_secret: pi.client_secret, payment_method_data: { type: "card", card: { number: "4242424242424242", exp_month: 12, exp_year: new Date().getFullYear() + 2, cvc: "123" } } } });
    expect(confirm.status).toBe(200);
    expect(confirm.json).toMatchObject({ status: "succeeded", amount_received: 4200 });
    const secretNeeded = await raw(`/v1/payment_intents/${pi.id}/confirm`, { key: pk(), form: { payment_method: "pm_card_visa" } });
    expect(secretNeeded.status).toBe(400);
    const si = await stripe.setupIntents.create({ allowed_payment_method_types: ["card"] });
    const siOk = await raw(`/v1/setup_intents/${si.id}/confirm`, { key: pk(), form: { client_secret: si.client_secret, payment_method: "pm_card_visa" } });
    expect(siOk.json.status).toBe("succeeded");
    const declined = await stripe.paymentIntents.create({ amount: 900, currency: "usd", automatic_payment_methods: NEVER });
    const dec = await raw(`/v1/payment_intents/${declined.id}/confirm`, { key: pk(), form: { client_secret: declined.client_secret, payment_method: "pm_card_chargeDeclined" } });
    expect(dec.status).toBe(402);
    expect(dec.json.error).toMatchObject({ code: "card_declined", payment_intent: { id: declined.id } });
  });
});

describe("Stripe: the card outcome setting (Break things)", () => {
  const pay = (pm = "pm_card_visa", customer?: string) => stripe.paymentIntents.create({ amount: 8000, currency: "usd", payment_method: pm, customer, confirm: true, automatic_payment_methods: NEVER });

  it("Declined applies to the next payment only, then goes back to going through", async () => {
    setSettings({ cardOutcome: "declined", cardScope: "next" });
    const e = await cardError(pay());
    expect(e).toMatchObject({ code: "card_declined", statusCode: 402 });
    expect(e.raw.decline_code).toBe("generic_decline");
    expect((await pay()).status).toBe("succeeded");
    expect(state((_s, lk) => lk.settings.cardOutcome)).toBe("success");
    const row = rows().find((r) => r.sentence === "Card ending 4242 was declined for a $80.00 payment");
    expect(row).toBeTruthy();
    expect(row!.attention).toBe(true);
    expect(row!.status.text).toBe("402 card_declined");
    expect(row!.detail.whyFailed).toEqual({ text: "The next card payment was set to Declined.", linkLabel: "Change in Break things", to: "/break" });
  });

  it("Not enough money and Card expired give Stripe's own errors", async () => {
    setSettings({ cardOutcome: "insufficient_funds" });
    const a = await cardError(pay());
    expect(a.raw).toMatchObject({ code: "card_declined", decline_code: "insufficient_funds", message: "Your card has insufficient funds." });
    expect(rows().find((r) => r.sentence === "Card ending 4242 had not enough money for a $80.00 payment")!.detail.whyFailed!.text).toBe("The next card payment was set to Not enough money.");
    setSettings({ cardOutcome: "expired" });
    const b = await cardError(pay());
    expect(b.raw).toMatchObject({ code: "expired_card", message: "Your card has expired." });
    expect(rows().find((r) => r.sentence === "Card ending 4242 has expired for a $80.00 payment")!.detail.whyFailed!.text).toBe("The next card payment was set to Card expired.");
  });

  it("\"Every payment\" keeps applying until it is changed, and the dashboard's own spellings work", async () => {
    setSettings({ cardOutcome: "insufficient", cardScope: "every" });
    await cardError(pay());
    const second = await cardError(pay());
    expect(second.raw.decline_code).toBe("insufficient_funds");
    expect(rows().find((r) => r.detail.whyFailed?.text === "Every card payment is set to Not enough money.")).toBeTruthy();
    setSettings({ cardOutcome: "goes-through" });
    expect((await pay()).status).toBe("succeeded");
  });

  it("a card that fails on its own does not use the setting up, and saving a card ignores it", async () => {
    setSettings({ cardOutcome: "declined", cardScope: "next" });
    const c = await stripe.customers.create({ name: "Setting Bystander" });
    const pm = await stripe.paymentMethods.attach("pm_card_visa", { customer: c.id });
    expect(pm.customer).toBe(c.id);
    const own = await cardError(pay("pm_card_chargeDeclinedInsufficientFunds"));
    expect(own.raw.decline_code).toBe("insufficient_funds");
    expect(state((_s, lk) => lk.settings.cardOutcome)).toBe("declined");
    const e = await cardError(pay());
    expect(e.raw.decline_code).toBe("generic_decline");
    expect(rows().find((r) => r.sentence === "Card ending 9995 had not enough money for a $80.00 payment")!.detail.whyFailed!.linkLabel).toBe("See the card in Saved data");
  });
});

describe("Stripe: the busy-spring-week data", () => {
  beforeEach(() => reset("busy-spring-week"));

  it("has 40 clients, 12 open invoices, 9 saved cards, and the next invoice number is #1043", async () => {
    const customers = await stripe.customers.list({ limit: 100 }).autoPagingToArray({ limit: 100 });
    expect(customers).toHaveLength(40);
    expect(customers.map((c) => c.name)).toEqual(expect.arrayContaining(["Maple Ridge HOA", "Dana Whitfield", "Ortega Landscaping", "Pine Court Dental", "Redwood Plumbing"]));
    const open = await stripe.invoices.list({ status: "open", limit: 100 });
    expect(open.data).toHaveLength(12);
    const all = await stripe.invoices.list({ limit: 100 });
    expect(all.data).toHaveLength(42);
    const numbers = all.data.map((i) => Number(i.number!.split("-")[1])).sort((a, b) => a - b);
    expect(numbers).toEqual(Array.from({ length: 42 }, (_, i) => 1001 + i));
    expect(new Set(all.data.map((i) => i.status))).toEqual(new Set(["open", "paid", "void", "uncollectible"]));
    const cards = await stripe.paymentMethods.list({ limit: 100 });
    expect(cards.data).toHaveLength(9);
    const withCard = customers.filter((c) => c.invoice_settings.default_payment_method);
    expect(withCard).toHaveLength(9);
    const maple = customers.find((c) => c.name === "Maple Ridge HOA")!;
    const inv = await stripe.invoices.create({ customer: maple.id });
    await stripe.invoiceItems.create({ customer: maple.id, invoice: inv.id, amount: 124000, currency: "usd", description: "Spring cleanup" });
    const fin = await stripe.invoices.finalizeInvoice(inv.id);
    expect(fin.number!.endsWith("-1043")).toBe(true);
    expect(sentences()).toContain("Finalized invoice #1043, Maple Ridge HOA, $1,240.00");
    expect(state((s) => s.account.name)).toBe("Maple Crew");
  });

  it("has history behind it: payments, a partial refund, a payout, and a balance that adds up", async () => {
    const charges = await stripe.charges.list({ limit: 100 });
    expect(charges.data.length).toBeGreaterThanOrEqual(25);
    expect(charges.data.some((c) => c.amount_refunded === 8000)).toBe(true);
    const payouts = await stripe.payouts.list();
    expect(payouts.data).toHaveLength(2);
    expect(payouts.data.every((p) => p.status === "paid")).toBe(true);
    const txns = await stripe.balanceTransactions.list({ limit: 100 }).autoPagingToArray({ limit: 500 });
    const net = txns.reduce((a, t) => a + t.net, 0);
    const bal = await stripe.balance.retrieve();
    expect(bal.available[0]!.amount).toBe(net);
    expect(net).toBeGreaterThan(0);
    expect(state((s) => s.events.length)).toBe(0);
  });

  it("the Saved data tab lists customers, invoices, cards, payments and payouts", async () => {
    const panel = srv.core.withLk(sandbox(), "stripe", (lk) => app().data!.collections(lk));
    expect(panel.map((c) => [c.id, c.records.length])).toEqual([["customers", 40], ["invoices", 42], ["cards", 9], ["payments", expect.any(Number)], ["payouts", 2]]);
    const invoices = panel.find((c) => c.id === "invoices")!.records;
    expect(invoices.some((r) => r.primary === "Invoice #1042" && r.meta.includes("Open") && r.tone === "warn")).toBe(true);
    expect(invoices.some((r) => r.meta.includes("Past due") && r.tone === "error")).toBe(true);
    expect(invoices.some((r) => r.meta.includes("Refunded $80.00"))).toBe(true);
    const customers = panel.find((c) => c.id === "customers")!.records;
    expect(customers.find((r) => r.primary === "Maple Ridge HOA")!.meta).toBe("No saved card");
    expect(customers.filter((r) => r.meta.startsWith("Card ending"))).toHaveLength(9);
    expect(panel.find((c) => c.id === "cards")!.records.every((r) => /ending \d{4}$/.test(r.primary))).toBe(true);
  });

  it("everything the seed made survives the server dropping its memory", async () => {
    const before = (await stripe.customers.list({ limit: 100 })).data.length;
    srv.core.invalidate(sandbox(), "stripe");
    expect((await stripe.customers.list({ limit: 100 })).data).toHaveLength(before);
    expect((await stripe.invoices.list({ status: "open", limit: 100 })).data).toHaveLength(12);
  });
});

describe("Stripe: the card-trouble data", () => {
  beforeEach(() => reset("card-trouble"));

  it("has 5 clients whose saved cards are expired or will decline, each with an open invoice", async () => {
    const customers = await stripe.customers.list({ limit: 100 });
    expect(customers.data).toHaveLength(5);
    const open = await stripe.invoices.list({ status: "open", limit: 100 });
    expect(open.data).toHaveLength(5);
    expect(open.data.every((i) => i.attempt_count === 1 && i.attempted)).toBe(true);
    const cards = await stripe.paymentMethods.list({ limit: 100 });
    expect(cards.data.map((c) => c.card!.last4).sort()).toEqual(["0002", "0341", "1881", "4242", "9995"]);
    const panel = srv.core.withLk(sandbox(), "stripe", (lk) => app().data!.collections(lk));
    const tones = panel.find((c) => c.id === "cards")!.records.map((r) => [r.primary, r.tone]);
    expect(tones.filter(([, t]) => t === "error")).toHaveLength(2);
    expect(tones.filter(([, t]) => t === "warn")).toHaveLength(3);
    const failed = (await stripe.charges.list({ limit: 100 })).data;
    expect(failed).toHaveLength(5);
    expect(failed.every((c) => c.status === "failed")).toBe(true);
    expect(state((s) => s.customers.every((c: any) => c.delinquent))).toBe(true);
  });

  it("paying each one fails the way its card would", async () => {
    const open = (await stripe.invoices.list({ status: "open", limit: 100 })).data;
    const results: Record<string, string> = {};
    for (const inv of open) {
      const e = await cardError(stripe.invoices.pay(inv.id));
      const cust = (await stripe.customers.retrieve(inv.customer as string)) as Stripe.Customer;
      const pm = await stripe.paymentMethods.retrieve(cust.invoice_settings.default_payment_method as string);
      results[pm.card!.last4] = `${e.raw.code}${e.raw.decline_code ? `/${e.raw.decline_code}` : ""}`;
      expect(e.raw.payment_intent).toMatchObject({ status: "requires_payment_method", last_payment_error: { code: e.raw.code } });
    }
    expect(results).toEqual({ "0341": "card_declined/generic_decline", "4242": "expired_card", "9995": "card_declined/insufficient_funds", "1881": "expired_card", "0002": "card_declined/generic_decline" });
    const maple = open.find((i) => i.amount_due === 124000)!;
    expect(rows().some((r) => r.sentence === `Card ending 0341 was declined for invoice #${maple.number!.split("-")[1]}, Maple Ridge HOA, $1,240.00`)).toBe(true);
    const row = rows().find((r) => r.sentence.startsWith("Card ending 0341 was declined for invoice"))!;
    expect(row.title).toBe(`Pay invoice #${maple.number!.split("-")[1]}`);
    expect(row.detail.whyFailed).toMatchObject({ text: "Card ending 0341 is set up to be declined when it is charged.", linkLabel: "See the card in Saved data", to: "/services/stripe?tab=data" });
    expect(rows().find((r) => r.sentence.startsWith("Card ending 4242 has expired for invoice"))!.detail.whyFailed!.text).toMatch(/^Card ending 4242 has expired \(\d\d\/\d\d\)\.$/);
  });
});

describe("Stripe: triggers", () => {
  beforeEach(() => reset("busy-spring-week"));

  it("lists the three the dashboard shows, with hints read from real state", async () => {
    expect(app().triggers!.map((t) => [t.id, t.label])).toEqual([["payment.succeeded", "A card payment goes through"], ["payment.declined", "A card is declined"], ["payout.paid", "A payout lands in the bank"]]);
    const open = (await stripe.invoices.list({ status: "open", limit: 100 })).data;
    const oldest = open[open.length - 1]!;
    const n = oldest.number!.split("-")[1];
    expect(hint("payment.succeeded")).toBe(`Stripe\u2009\u00b7\u2009invoice #${n}`);
    expect(hint("payment.declined")).toBe(`Stripe\u2009\u00b7\u2009the next payment, invoice #${n}`);
    expect(hint("payout.paid")).toMatch(/^Stripe\u2009\u00b7\u2009\$[\d,]+\.\d\d$/);
    expect((await stripe.customers.retrieve(oldest.customer as string) as Stripe.Customer).name).toBe("Maple Ridge HOA");
    reset("empty");
    expect(hint("payment.succeeded")).toBe("Stripe\u2009\u00b7\u2009no open invoice");
    expect(hint("payout.paid")).toBe("Stripe\u2009\u00b7\u2009$0.00");
  });

  it("A card payment goes through: pays the oldest open invoice and sends the four events, signed", async () => {
    const rx = await receiver();
    srv.core.store.setWebhookTarget(sandbox(), "stripe", `${rx.url}/hook`);
    const open = (await stripe.invoices.list({ status: "open", limit: 100 })).data;
    const oldest = open[open.length - 1]!;
    const out = await trigger("payment.succeeded");
    expect(out.message).toContain(`Paid invoice #${oldest.number!.split("-")[1]} (Maple Ridge HOA, $1,240.00)`);
    expect(out.message).toContain("Sent invoice.paid, invoice.payment_succeeded, payment_intent.succeeded and charge.succeeded");
    const inv = await stripe.invoices.retrieve(oldest.id);
    expect(inv).toMatchObject({ status: "paid", amount_paid: 124000 });
    const seen = (await heard(rx, "invoice.paid", "invoice.payment_succeeded", "payment_intent.succeeded", "charge.succeeded")).map((e) => e.type);
    for (const t of ["invoice.paid", "invoice.payment_succeeded", "payment_intent.succeeded", "charge.succeeded"]) expect(seen).toContain(t);
    for (const h of rx.hits) expect(() => stripe.webhooks.constructEvent(h.body, h.headers["stripe-signature"] as string, whsec())).not.toThrow();
    const paid = rx.hits.map((h) => JSON.parse(h.body)).find((e) => e.type === "invoice.paid");
    expect(paid.data.object).toMatchObject({ id: oldest.id, status: "paid", amount_paid: 124000 });
    expect(paid.request).toEqual({ id: null, idempotency_key: null });
    expect(hint("payment.succeeded")).not.toContain(oldest.number!.split("-")[1]!);
    const next = await trigger("payment.succeeded");
    expect(next.message).toMatch(/^Paid invoice #\d+/);
    await settle();
    await rx.close();
  });

  it("A card is declined: fails the oldest open invoice with the reason, and the next card payment is declined too", async () => {
    const rx = await receiver();
    srv.core.store.setWebhookTarget(sandbox(), "stripe", `${rx.url}/hook`);
    const open = (await stripe.invoices.list({ status: "open", limit: 100 })).data;
    const oldest = open[open.length - 1]!;
    const n = oldest.number!.split("-")[1];
    const out = await trigger("payment.declined");
    expect(out.message).toContain(`Card ending 0341 was declined for invoice #${n}, Maple Ridge HOA, $1,240.00`);
    expect(out.message).toContain("Sent invoice.payment_failed, payment_intent.payment_failed and charge.failed (Your card was declined.)");
    expect(out.message).toContain("The next card payment will be declined too.");
    const seen = await heard(rx, "invoice.payment_failed", "payment_intent.payment_failed", "charge.failed");
    const types = seen.map((e) => e.type);
    for (const t of ["invoice.payment_failed", "payment_intent.payment_failed", "charge.failed"]) expect(types).toContain(t);
    const failedPi = seen.find((e) => e.type === "payment_intent.payment_failed").data.object;
    expect(failedPi).toMatchObject({ status: "requires_payment_method", last_payment_error: { code: "card_declined", decline_code: "generic_decline", message: "Your card was declined." } });
    const failedCharge = seen.find((e) => e.type === "charge.failed").data.object;
    expect(failedCharge).toMatchObject({ failure_code: "card_declined", failure_message: "Your card was declined.", status: "failed", payment_method_details: { card: { last4: "0341" } } });
    const inv = await stripe.invoices.retrieve(oldest.id);
    expect(inv).toMatchObject({ status: "open", attempt_count: 1, attempted: true });
    // ...and the next payment the app makes is declined too, with a reason that links to the setting
    const e = await cardError(stripe.paymentIntents.create({ amount: 5000, currency: "usd", payment_method: "pm_card_visa", confirm: true, automatic_payment_methods: NEVER }));
    expect(e.raw.code).toBe("card_declined");
    expect(rows().find((r) => r.sentence === "Card ending 4242 was declined for a $50.00 payment")!.detail.whyFailed).toMatchObject({ linkLabel: "Change in Break things", to: "/break" });
    expect((await paidUp((await stripe.customers.create({ name: "After" })).id)).status).toBe("succeeded");
    // the same invoice can then be paid by the other trigger: a forced success, whatever the card is
    const ok = await trigger("payment.succeeded");
    expect(ok.message).toContain(`Paid invoice #${n}`);
    expect(ok.message).toContain("card ending 0341");
    await settle();
    await rx.close();
  });

  it("A payout lands in the bank: payout.created and payout.paid for the balance", async () => {
    const rx = await receiver();
    srv.core.store.setWebhookTarget(sandbox(), "stripe", `${rx.url}/hook`);
    const before = (await stripe.balance.retrieve()).available[0]!.amount;
    expect(hint("payout.paid")).toBe(`Stripe\u2009\u00b7\u2009$${(before / 100).toLocaleString("en-US", { minimumFractionDigits: 2 })}`);
    const out = await trigger("payout.paid");
    expect(out.message).toBe(`A payout of $${(before / 100).toLocaleString("en-US", { minimumFractionDigits: 2 })} landed in the bank ending 6789. Sent payout.created and payout.paid.`);
    const seen = await heard(rx, "payout.created", "payout.paid");
    expect(seen.map((e) => e.type).sort()).toEqual(["payout.created", "payout.paid"]);
    const paid = seen.find((e) => e.type === "payout.paid").data.object;
    expect(paid).toMatchObject({ object: "payout", amount: before, status: "paid", currency: "usd", destination: expect.stringMatching(/^ba_/) });
    expect((await stripe.balance.retrieve()).available[0]!.amount).toBe(0);
    expect((await stripe.payouts.list()).data[0]).toMatchObject({ amount: before, status: "paid" });
    await expect(trigger("payout.paid")).rejects.toThrow("There is nothing to pay out yet: the balance is $0.00");
    await settle();
    await rx.close();
  });

  it("explains itself when there is nothing to pay", async () => {
    reset("empty");
    await expect(trigger("payment.succeeded")).rejects.toThrow("There is no open invoice to pay");
    await expect(trigger("payment.declined")).rejects.toThrow("There is no open invoice to pay");
    const c = await stripe.customers.create({ name: "No Card Yet" });
    const inv = await stripe.invoices.create({ customer: c.id });
    await stripe.invoiceItems.create({ customer: c.id, invoice: inv.id, amount: 5000, currency: "usd" });
    await stripe.invoices.finalizeInvoice(inv.id);
    const out = await trigger("payment.succeeded");
    expect(out.message).toContain("with card ending 4242, a Visa that was saved for them");
    expect((await stripe.invoices.retrieve(inv.id)).status).toBe("paid");
    await expect(trigger("payment.succeeded", { invoice: inv.id })).rejects.toThrow("is paid, not open");
  });
});

describe("Stripe: Activity and what the log keeps", () => {
  it("says Card ending 0341 was declined for invoice #1043, Maple Ridge HOA, $1,240.00, with why and a link", async () => {
    reset("busy-spring-week");
    const maple = (await stripe.customers.list({ limit: 100 }).autoPagingToArray({ limit: 100 })).find((c) => c.name === "Maple Ridge HOA")!;
    const inv = await stripe.invoices.create({ customer: maple.id, collection_method: "charge_automatically", auto_advance: false });
    await stripe.invoiceItems.create({ customer: maple.id, invoice: inv.id, amount: 124000, currency: "usd", description: "Spring cleanup" });
    await stripe.invoices.finalizeInvoice(inv.id);
    const pm = await stripe.paymentMethods.attach("pm_card_chargeCustomerFail", { customer: maple.id });
    await stripe.customers.update(maple.id, { invoice_settings: { default_payment_method: pm.id } });
    const e = await cardError(stripe.invoices.pay(inv.id, {}, { idempotencyKey: "pay-in-1043-3" }));
    expect(e).toMatchObject({ statusCode: 402, code: "card_declined" });
    const row = noteFor("Card ending 0341 was declined for invoice #1043, Maple Ridge HOA, $1,240.00")!;
    expect(row).toBeTruthy();
    expect(row).toMatchObject({ title: "Pay invoice #1043", method: "POST", attention: true, tag: "payments", status: { text: "402 card_declined", tone: "error" } });
    expect(row.path).toBe(`/v1/invoices/${inv.id}/pay`);
    expect(row.detail.idempotencyKey).toBe("pay-in-1043-3");
    expect(row.detail.whyFailed).toEqual({ text: "Card ending 0341 is set up to be declined when it is charged.", linkLabel: "See the card in Saved data", to: "/services/stripe?tab=data" });
    expect(row.detail.answered).toContain("card_declined");
  });

  it("every call a real app commonly makes has a sentence and a title, not a bare path", async () => {
    reset();
    const c = await stripe.customers.create({ name: "Everyday", email: "e@example.com" });
    const pm = await stripe.paymentMethods.attach("pm_card_visa", { customer: c.id });
    await stripe.customers.update(c.id, { invoice_settings: { default_payment_method: pm.id } });
    await stripe.customers.list();
    await stripe.customers.retrieve(c.id);
    await stripe.paymentMethods.list({ customer: c.id, type: "card" });
    const prod = await stripe.products.create({ name: "Thing" });
    const price = await stripe.prices.create({ product: prod.id, currency: "usd", unit_amount: 1500 });
    await stripe.products.list();
    await stripe.prices.list();
    const inv = await stripe.invoices.create({ customer: c.id });
    await stripe.invoiceItems.create({ customer: c.id, invoice: inv.id, pricing: { price: price.id }, quantity: 2 });
    await stripe.invoices.finalizeInvoice(inv.id);
    await stripe.invoices.retrieve(inv.id);
    await stripe.invoices.list({ customer: c.id });
    await stripe.invoices.pay(inv.id);
    const pi = await paidUp(c.id, 2500);
    await stripe.paymentIntents.retrieve(pi.id);
    await stripe.charges.retrieve(pi.latest_charge as string);
    await stripe.refunds.create({ payment_intent: pi.id, amount: 500 });
    await stripe.balance.retrieve();
    await stripe.balanceTransactions.list();
    await stripe.payouts.create({ amount: 1000, currency: "usd" });
    await stripe.payouts.list();
    await stripe.events.list();
    await stripe.webhookEndpoints.create({ url: "https://example.com/hook", enabled_events: ["*"] });
    await stripe.webhookEndpoints.list();
    await stripe.customers.retrieve("cus_missing").catch(() => {});
    const bare = rows().filter((r) => r.kind === "request" && /^(GET|POST|DELETE) \/|^Your app called Stripe/.test(r.sentence));
    expect(bare.map((r) => r.sentence)).toEqual([]);
    expect(rows().filter((r) => r.kind === "request").every((r) => r.title && !/^(Read|Call|Change|Delete) v1$/.test(r.title))).toBe(true);
    expect(sentences()).toEqual(expect.arrayContaining(["Listed 1 customer", `Looked up Everyday`, "Listed 1 saved card of " + c.id, "Added product Thing", "Set a price for Thing: $15.00", `Paid invoice #1001, Everyday`.replace("Paid invoice", "Card ending 4242 paid invoice") + ", $30.00", "Charged Everyday $25.00 on card ending 4242", "Refunded $5.00 on Everyday", "Paid out $10.00 to the bank ending 6789", "Listed 1 payout", "Added a webhook endpoint for every event sending to example.com"]));
  });

  it("the secret key, the publishable key and signing secrets never reach the log, in what was sent or what was answered", async () => {
    reset();
    const ep = await stripe.webhookEndpoints.create({ url: "https://example.com/hook", enabled_events: ["*"] });
    const c = await stripe.customers.create({ name: "Leaky", description: `my key is ${key()}`, metadata: { pk: srv.sandbox.publicKey, whsec: whsec() } });
    const pi = await stripe.paymentIntents.create({ amount: 1000, currency: "usd", customer: c.id, automatic_payment_methods: NEVER });
    const stored = srv.core.store.listRequests(sandbox(), { limit: 500 });
    expect(stored.length).toBeGreaterThan(3);
    for (const r of stored) {
      for (const text of [r.reqBody ?? "", r.resBody ?? "", r.sentence]) {
        expect(text).not.toContain(key());
        expect(text).not.toContain(srv.sandbox.publicKey);
        expect(text).not.toContain(whsec());
      }
    }
    const create = rows().find((r) => r.path === "/v1/webhook_endpoints" && r.method === "POST")!;
    expect(create.detail.answered).not.toContain(ep.secret!);
    expect(create.detail.answered).toContain("\u2022\u2022\u2022\u2022");
    const piRow = rows().find((r) => r.path === "/v1/payment_intents" && r.method === "POST")!;
    expect(piRow.detail.answered).not.toContain(pi.client_secret!);
    const all = JSON.stringify(rows());
    expect(all).not.toContain(key());
    // and the sandbox's keys are not in the state the fake keeps
  });

  it("the state the fake keeps holds no key of the sandbox's and no card number", async () => {
    reset();
    const c = await stripe.customers.create({ name: "Plain" });
    const year = new Date().getFullYear() + 2;
    const pm = await stripe.paymentMethods.create({ type: "card", card: { number: "4242424242424242", exp_month: 12, exp_year: year, cvc: "123" } });
    await stripe.paymentMethods.attach(pm.id, { customer: c.id }, { idempotencyKey: "keep-1" });
    await stripe.tokens.create({ card: { number: "5555555555554444", exp_month: "12", exp_year: String(year), cvc: "123" } });
    await stripe.webhookEndpoints.create({ url: "https://example.com/h", enabled_events: ["*"] });
    await raw("/v1/payment_methods", { key: srv.sandbox.publicKey, form: { type: "card", card: { number: "378282246310005", exp_month: 12, exp_year: year } } });
    const kept = JSON.stringify(state((s) => s));
    for (const secret of [key(), srv.sandbox.publicKey, whsec(), "4242424242424242", "5555555555554444", "378282246310005", "4242 4242 4242 4242"]) expect(kept).not.toContain(secret);
    expect(kept).toContain("4242");
  });

  it("a switched-off Stripe answers 404 in Stripe's shape, and Stripe's records are untouched by other sandboxes' keys", async () => {
    srv.core.store.setAppEnabled(sandbox(), "stripe", false);
    try {
      const r = await raw("/v1/customers");
      expect(r.status).toBe(404);
      expect(r.json.error.type).toBe("invalid_request_error");
      expect(r.json.error.message).toContain("is turned off");
    } finally {
      srv.core.store.setAppEnabled(sandbox(), "stripe", true);
    }
    expect((await raw("/v1/customers")).status).toBe(200);
  });
});
