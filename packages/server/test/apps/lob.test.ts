import crypto from "node:crypto";
import { AddressEditable, AddressesApi, Configuration, LettersApi, LetterEditable, PostcardEditable, PostcardsApi, UsVerificationsApi, UsVerificationsWritable } from "@lob/lob-typescript-sdk";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { RunningServer } from "../../src/index.js";
import { api, receiver, startTestServer, waitFor } from "../helpers.js";

/**
 * Lob through its official TypeScript SDK. The only changes from a real integration are the key (the sandbox's) and the
 * base path (<address>/lob/v1).
 */
let srv: RunningServer;
let cfg: Configuration;
let addresses: AddressesApi;
let postcards: PostcardsApi;
let letters: LettersApi;
let verifications: UsVerificationsApi;

const HTML_FRONT = '<html style="padding:1in">Spring roof check for {{name}}</html>';
const HTML_BACK = "<html>Maple Crew, 14 Orchard Ln</html>";
const HOA = { name: "Maple Ridge HOA", address_line1: "1200 Maple Ridge Dr", address_city: "Springfield", address_state: "OH", address_zip: "45503", address_country: "US" };
const CREW = { name: "Maple Crew", address_line1: "14 Orchard Ln", address_city: "Springfield", address_state: "OH", address_zip: "45502" };

const rows = () => srv.core.activity(srv.sandbox.id, { appId: "lob" });
const raw = (path: string, init: RequestInit & { json?: unknown; key?: string } = {}) => api(srv, "/lob")(path, { ...init, headers: { authorization: `Basic ${Buffer.from(`${init.key ?? srv.sandbox.secretKey}:`).toString("base64")}`, ...(init.headers as Record<string, string> | undefined) } });
/** What the SDK throws: an axios error whose message is Lob's message. */
const failure = async (p: Promise<unknown>): Promise<any> => {
  try {
    await p;
  } catch (e) {
    return e;
  }
  throw new Error("expected the call to fail");
};
const newPostcard = (extra: Record<string, unknown> = {}) => postcards.create(new PostcardEditable({ to: HOA, from: CREW, front: HTML_FRONT, back: HTML_BACK, use_type: "marketing", ...extra }));

beforeAll(async () => {
  srv = await startTestServer({ apps: ["lob"] });
  srv.core.store.setAppEnabled(srv.sandbox.id, "lob", true);
  cfg = new Configuration({ username: srv.sandbox.secretKey, basePath: `${srv.url}/lob/v1` });
  addresses = new AddressesApi(cfg);
  postcards = new PostcardsApi(cfg);
  letters = new LettersApi(cfg);
  verifications = new UsVerificationsApi(cfg);
});
afterAll(() => srv.stop());

describe("keys", () => {
  it("refuses a key Lob doesn't know, in Lob's own error shape", async () => {
    const r = await raw("/v1/addresses", { key: "test_notakey" });
    expect(r.status).toBe(401);
    expect(await r.json()).toEqual({ error: { message: "Your API key is not valid. Please sign up on lob.com to get a valid api key.", status_code: 401, code: "invalid_api_key" } });
  });

  it("says \"Missing authentication\" when there is no key at all", async () => {
    const r = await fetch(`${srv.url}/lob/v1/addresses`);
    expect(r.status).toBe(401);
    expect(await r.json()).toEqual({ error: { message: "Missing authentication", status_code: 401, code: "unauthorized" } });
  });

  it("the SDK surfaces the message of a refused key", async () => {
    const bad = new AddressesApi(new Configuration({ username: "test_nope", basePath: `${srv.url}/lob/v1` }));
    const e = await failure(bad.list());
    expect(e.message).toBe("Your API key is not valid. Please sign up on lob.com to get a valid api key.");
    expect(e.response.status).toBe(401);
  });

  it("answers an unknown route the way Lob does, and says so in Activity", async () => {
    const r = await raw("/v1/nothing");
    expect(r.status).toBe(404);
    expect(await r.json()).toEqual({ error: { message: "Unrecognized request URL. Please see https://lob.com/docs or email us at support@lob.com.", status_code: 404, code: "unrecognized_endpoint" } });
    expect(rows().find((x) => x.path === "/v1/nothing")!.attention).toBe(true);
  });

  it("sends Lob's rate-limit headers", async () => {
    const r = await raw("/v1/addresses");
    expect(r.headers.get("ratelimit-limit")).toBe("150");
    expect(Number(r.headers.get("ratelimit-reset"))).toBeGreaterThan(1_700_000_000);
  });
});

describe("addresses", () => {
  let hoaId: string;

  it("creates an address and answers exactly as Lob does (upper-case, country spelled out, SDK-valid)", async () => {
    const res = await addresses.create(new AddressEditable({ ...HOA, address_line2: "Ste 4", description: "HOA board", metadata: { customer: "cus_8Kd2" }, email: "board@mapleridge.example", phone: "5550100200" }));
    hoaId = res.id;
    expect(res.id).toMatch(/^adr_[0-9a-f]{16}$/);
    expect(res).toMatchObject({ name: "MAPLE RIDGE HOA", address_line1: "1200 MAPLE RIDGE DR", address_line2: "STE 4", address_city: "SPRINGFIELD", address_state: "OH", address_zip: "45503", address_country: "UNITED STATES", description: "HOA board", metadata: { customer: "cus_8Kd2" }, object: "address" });
    const j = (await (await raw(`/v1/addresses/${hoaId}`)).json()) as any;
    expect(Object.keys(j)).toEqual(["id", "description", "name", "company", "phone", "email", "address_line1", "address_line2", "address_city", "address_state", "address_zip", "address_country", "metadata", "date_created", "date_modified", "recipient_moved", "object"]);
    expect(j.company).toBeNull();
    expect(j.recipient_moved).toBe(false);
    expect(j.date_created).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
  });

  it("takes a form body the way curl -d sends it, and a full state name", async () => {
    const r = await raw("/v1/addresses", { method: "POST", body: new URLSearchParams({ name: "Dana Whitfield", address_line1: "88 Cedar Ct", address_city: "Springfield", address_state: "Ohio", address_zip: "45504", "metadata[job]": "1043" }), headers: { "content-type": "application/x-www-form-urlencoded" } });
    expect(r.status).toBe(200);
    expect(await r.json()).toMatchObject({ name: "DANA WHITFIELD", address_state: "OH", metadata: { job: "1043" } });
  });

  it("retrieves one and turns away an unknown one", async () => {
    const got = await addresses.get(hoaId);
    expect(got.name).toBe("MAPLE RIDGE HOA");
    const e = await failure(addresses.get("adr_0000000000000000"));
    expect(e.response.status).toBe(404);
    expect(e.response.data).toEqual({ error: { message: "address not found", status_code: 404, code: "not_found" } });
    expect(e.message).toBe("address not found");
  });

  it("checks the fields in Lob's order, with Lob's words", async () => {
    const post = async (body: Record<string, unknown>) => {
      const r = await raw("/v1/addresses", { method: "POST", json: body });
      return { status: r.status, body: (await r.json()) as any };
    };
    expect((await post({})).body.error.message).toBe("address_line1 is required");
    expect((await post({ address_line1: "1 A St" })).body.error.message).toBe("address_city is required");
    expect((await post({ address_line1: "1 A St", address_city: "X" })).body.error.message).toBe("address_state is required");
    expect((await post({ address_line1: "1 A St", address_city: "X", address_state: "OH" })).body.error.message).toBe("address_zip is required");
    expect((await post({ address_line1: "1 A St", address_city: "X", address_state: "OH", address_zip: "45503" })).body.error.message).toBe("name or company is required");
    expect((await post({ name: "x", address_line1: "1 A St", address_city: "X", address_state: "OH", address_zip: "4550" })).body.error.message).toBe("address_zip is not a valid ZIP code");
    expect((await post({ name: "x", address_line1: "1 A St", address_city: "X", address_state: "XX", address_zip: "45503" })).body.error.message).toBe("Please ensure you are using either the proper 2 character state or the correct full state name");
    const last = await post({ name: "x".repeat(41), address_line1: "1 A St", address_city: "X", address_state: "OH", address_zip: "45503" });
    expect(last).toMatchObject({ status: 422, body: { error: { message: "name length must be less than or equal to 40 characters long", status_code: 422, code: "invalid" } } });
    const e = await failure(addresses.create(new AddressEditable({ name: "x", address_line1: "1 A St", address_state: "OH", address_zip: "45503" })));
    expect(e.message).toBe("address_city is required");
  });

  it("lists newest first, pages with next_url and after, and filters by metadata", async () => {
    for (let i = 0; i < 3; i++) await addresses.create(new AddressEditable({ name: `Page ${i}`, address_line1: `${i + 1} Page St`, address_city: "Springfield", address_state: "OH", address_zip: "45503", metadata: { batch: "paging" } }));
    const first = await addresses.list(2, undefined, undefined, undefined, undefined, { batch: "paging" });
    expect(first.object).toBe("list");
    expect(first.count).toBe(2);
    expect(first.data!.map((a) => a.name)).toEqual(["PAGE 2", "PAGE 1"]);
    expect(first.previous_url).toBeNull();
    expect(first.next_url).toMatch(/\/v1\/addresses\?.*after=/);
    const second = await addresses.list(2, undefined, first.nextPageToken, undefined, undefined, { batch: "paging" });
    expect(second.data!.map((a) => a.name)).toEqual(["PAGE 0"]);
    expect(second.next_url).toBeNull();
    expect(second.previous_url).toMatch(/before=/);
    const counted = await addresses.list(1, undefined, undefined, ["total_count"], undefined, { batch: "paging" });
    expect(counted.total_count).toBe(3);
    expect((await raw("/v1/addresses?limit=101")).status).toBe(422);
  });

  it("deletes an address and then it is gone", async () => {
    const a = await addresses.create(new AddressEditable({ ...HOA, name: "Temp Address" }));
    const del = await addresses.delete(a.id);
    expect(del).toMatchObject({ id: a.id, deleted: true });
    expect((await failure(addresses.get(a.id))).response.status).toBe(404);
    expect((await failure(addresses.delete(a.id))).response.status).toBe(404);
  });

  it("says in plain words what happened", async () => {
    const saved = rows().find((r) => r.method === "POST" && r.path === "/v1/addresses" && r.sentence.startsWith("Saved Maple Ridge HOA"))!;
    expect(saved.sentence).toBe("Saved Maple Ridge HOA to the address book");
    expect(saved.httpStatus).toBe(200);
    const refused = rows().find((r) => r.sentence === "Lob turned down a new address")!;
    expect(refused.attention).toBe(true);
    expect(refused.detail.whyFailed?.linkLabel).toBeTruthy();
  });
});

describe("US verification (Lob's test-mode magic values)", () => {
  const verify = (primary_line: string, zip_code = "11111") => verifications.verifySingle(new UsVerificationsWritable({ primary_line, zip_code }));

  it("deliverable gives Lob's canned deliverable answer", async () => {
    const v = await verify("deliverable");
    expect(v.id).toBe("us_ver_a1234567891234567891");
    expect(v).toMatchObject({ recipient: "TEST KEYS DO NOT VERIFY ADDRESSES", primary_line: "1 TELEGRAPH HILL BLVD", last_line: "SAN FRANCISCO CA 94133-3106", deliverability: "deliverable", valid_address: false, object: "us_verification" });
    expect(v.components).toMatchObject({ primary_number: "1", street_name: "TELEGRAPH HILL", street_suffix: "BLVD", city: "SAN FRANCISCO", state: "CA", zip_code: "94133", zip_code_plus_4: "3106", address_type: "commercial", record_type: "street" });
    expect(v.deliverability_analysis).toMatchObject({ dpv_confirmation: "Y", dpv_footnotes: ["AA", "BB"] });
  });

  it.each([
    ["missing unit", "deliverable_missing_unit", ["AA", "N1"]],
    ["incorrect unit", "deliverable_incorrect_unit", ["AA", "CC"]],
    ["unnecessary unit", "deliverable_unnecessary_unit", ["AA", "CC"]],
    ["undeliverable block match", "undeliverable", ["AA", "M3"]],
    ["undeliverable no match", "undeliverable", ["A1", "M1"]],
    ["residential house", "deliverable", ["AA", "BB"]],
    ["po box", "deliverable", ["AA", "BB", "PB"]],
    ["commercial highrise", "deliverable", ["AA", "BB"]],
  ])("%s -> %s", async (line, deliverability, footnotes) => {
    const v = await verify(line);
    expect(v.deliverability).toBe(deliverability);
    expect(v.deliverability_analysis!.dpv_footnotes).toEqual(footnotes);
  });

  it("any other street says how to simulate an address, like Lob's test keys do", async () => {
    const v = await verify("1200 Maple Ridge Dr", "45503");
    expect(v.deliverability).toBe("undeliverable");
    expect(v.primary_line).toContain("SET `primary_line` TO 'deliverable'");
    expect(v.deliverability_analysis!.dpv_footnotes).toEqual(["A1", "M1"]);
  });

  it("accepts the single-line `address` form, and checks the request in Lob's words", async () => {
    const r = await raw("/v1/us_verifications", { method: "POST", json: { address: "deliverable" } });
    expect(((await r.json()) as any).deliverability).toBe("deliverable");
    const msg = async (body: unknown) => ((await (await raw("/v1/us_verifications", { method: "POST", json: body })).json()) as any).error.message;
    expect(await msg({})).toBe("primary_line is required or address is required");
    expect(await msg({ primary_line: "deliverable" })).toBe("zip_code is required or both city and state are required");
    expect(await msg({ primary_line: "deliverable", zip_code: "abc" })).toBe("zip_code must be in a valid zip or zip+4 format");
  });

  it("describes what it checked, and handles a bulk request", async () => {
    await verify("deliverable");
    expect(rows().find((r) => r.sentence === "Checked deliverable: deliverable")).toBeTruthy();
    const bulk = await raw("/v1/bulk/us_verifications", { method: "POST", json: { addresses: [{ primary_line: "po box", zip_code: "11111" }, { primary_line: "missing unit", zip_code: "11111" }] } });
    const j = (await bulk.json()) as any;
    expect(j.errors).toBe(false);
    expect(j.addresses.map((a: any) => a.deliverability)).toEqual(["deliverable", "deliverable_missing_unit"]);
  });
});

describe("postcards", () => {
  it("mails a postcard and answers with the Postcard resource exactly as Lob does", async () => {
    const psc = await newPostcard({ description: "Spring roof check", size: "6x9", merge_variables: { name: "Dana" }, metadata: { job: "1043" } });
    expect(psc.id).toMatch(/^psc_[0-9a-f]{16}$/);
    expect(psc).toMatchObject({ description: "Spring roof check", size: "6x9", mail_type: "usps_first_class", carrier: "USPS", object: "postcard", use_type: "marketing", merge_variables: { name: "Dana" }, metadata: { job: "1043" } });
    expect(psc.tracking_events).toEqual([]); // like Lob's test mode: no scans yet
    expect(psc.thumbnails).toHaveLength(2);
    expect(psc.url).toMatch(/^https:\/\/lob-assets\.com\/postcards\/psc_[0-9a-f]{16}\.pdf\?version=v1&expires=\d{10}&signature=[\w-]+$/);
    expect(psc.expected_delivery_date).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(psc.to!.name).toBe("MAPLE RIDGE HOA");
    expect(psc.from!.name).toBe("MAPLE CREW");
    expect(psc.to!.deleted).toBe(true); // an inline address is kept out of the address book, as Lob does

    const j = (await (await raw(`/v1/postcards/${psc.id}`)).json()) as any;
    expect(Object.keys(j)).toEqual([
      "id", "description", "metadata", "to", "from", "status", "failure_reason", "url", "raw_url", "front_template_id", "back_template_id", "front_template_version_id", "back_template_version_id", "campaign_id",
      "carrier", "tracking_events", "thumbnails", "merge_variables", "size", "mail_type", "expected_delivery_date", "date_created", "date_modified", "completed_at", "send_date", "to_be_expunged_date",
      "use_type", "qr_code", "usps_campaign_id", "is_creative_proof", "fsc", "lob_credits_funding_status", "is_dashboard", "print_speed", "object",
    ]);
    expect(j.status).toBe("processed");
    expect(Object.keys(j.to)).toContain("recipient_moved");
    expect(Object.keys(j.thumbnails[0])).toEqual(["small", "medium", "large"]);
  });

  it("takes a form body the way curl -d sends it, with nested to[...] and merge_variables[...]", async () => {
    const r = await raw("/v1/postcards", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        description: "From curl",
        "to[name]": "Dana Whitfield",
        "to[address_line1]": "88 Cedar Ct",
        "to[address_city]": "Springfield",
        "to[address_state]": "OH",
        "to[address_zip]": "45504",
        front: HTML_FRONT,
        back: HTML_BACK,
        size: "6x11",
        use_type: "marketing",
        "merge_variables[name]": "Dana",
        "metadata[job]": "1044",
      }),
    });
    expect(r.status).toBe(200);
    const psc = (await r.json()) as any;
    expect(psc).toMatchObject({ description: "From curl", size: "6x11", merge_variables: { name: "Dana" }, metadata: { job: "1044" }, to: { name: "DANA WHITFIELD", address_zip: "45504" } });
  });

  it("says so in plain words, with the idempotency key if there was one", async () => {
    const psc = await postcards.create(new PostcardEditable({ to: HOA, from: CREW, front: HTML_FRONT, back: HTML_BACK, use_type: "marketing" }), "key-for-activity");
    const row = rows().find((r) => r.method === "POST" && r.path === "/v1/postcards" && r.detail.idempotencyKey === "key-for-activity")!;
    expect(row.sentence).toBe("Mailed a postcard to Maple Ridge HOA");
    expect(row.title).toBe("Mail a postcard to Maple Ridge HOA");
    expect(psc.id).toBeTruthy();
  });

  it("takes the addresses by id, keeps them in the address book, and reads them back", async () => {
    const to = await addresses.create(new AddressEditable({ name: "Ortega Landscaping", address_line1: "410 Industrial Pkwy", address_city: "Springfield", address_state: "OH", address_zip: "45505" }));
    const psc = await postcards.create(new PostcardEditable({ to: to.id, front: "tmpl_abc123def456", back: "https://example.com/back.pdf", use_type: "operational", mail_type: "usps_standard" }));
    expect(psc.to!.id).toBe(to.id);
    expect(psc.to!.deleted).toBeUndefined();
    expect(psc.from).toBeUndefined(); // no from was given, so Lob shows none
    expect(psc.front_template_id).toBe("tmpl_abc123def456");
    expect(psc.front_template_version_id).toMatch(/^vrsn_[0-9a-f]+$/);
    expect(psc.back_template_id).toBeFalsy(); // the SDK turns a null id into undefined
    expect(((await (await raw(`/v1/postcards/${psc.id}`)).json()) as any).back_template_id).toBeNull();
    expect(psc.mail_type).toBe("usps_standard");
    const got = await postcards.get(psc.id);
    expect(got.id).toBe(psc.id);
    expect(got.size).toBe("4x6");
  });

  it("checks the request in Lob's order, with Lob's words", async () => {
    const make = async (body: Record<string, unknown>) => {
      const r = await raw("/v1/postcards", { method: "POST", json: body });
      return { status: r.status, body: (await r.json()) as any };
    };
    const ok = { to: HOA, front: HTML_FRONT, back: HTML_BACK, use_type: "marketing" };
    expect(await make({})).toMatchObject({ status: 422, body: { error: { message: "to is required", status_code: 422, code: "invalid" } } });
    expect((await make({ to: HOA, use_type: "marketing" })).body.error.message).toBe("front is required");
    expect((await make({ to: HOA, front: HTML_FRONT, use_type: "marketing" })).body.error.message).toBe("back is required");
    expect((await make({ ...ok, size: "9x9" })).body.error.message).toBe("size must be a valid postcard size");
    expect((await make({ ...ok, mail_type: "fast" })).body.error.message).toBe("mail_type must be one of [usps_first_class, usps_standard]");
    expect((await make({ ...ok, to: { ...HOA, address_city: undefined } })).body.error.message).toBe('"to.address_city" is required');
    expect((await make({ ...ok, to: { address_line1: "1 A St", address_city: "X", address_state: "OH", address_zip: "45503" } })).body.error.message).toBe("to.name or to.company is required");
    expect((await make({ ...ok, to: 5 })).body.error.message).toBe("to must be one of [object, string]");
    expect((await make({ ...ok, front: "plain words" })).body.error.message).toBe("invalid payload");
    expect((await make({ ...ok, send_date: "nope" })).body.error.message).toBe("send_date must be in ISO 8601 date format");
    expect((await make({ ...ok, send_date: "2020-01-01" })).body.error.message).toBe("send_date cannot be in the past");
    expect((await make({ ...ok, metadata: { a: 5 } })).body.error.message).toBe("!!metadata must contain string values");
    expect((await make({ ...ok, description: "x".repeat(256) })).body.error.message).toBe("description length must be less than or equal to 255 characters long");
    const far = new Date(Date.now() + 200 * 86400_000).toISOString().slice(0, 10);
    expect((await make({ ...ok, send_date: far })).body.error).toEqual({ message: "send_date must not exceed 180 days from now", status_code: 422, code: "invalid_send_date" });
    const gone = await make({ ...ok, to: "adr_0000000000000000" });
    expect(gone).toMatchObject({ status: 404, body: { error: { message: "to address not found", code: "not_found" } } });
    const noUse = await make({ to: HOA, front: HTML_FRONT, back: HTML_BACK });
    expect(noUse.status).toBe(422);
    expect(noUse.body.error.code).toBe("mail_use_type_can_not_be_null");
    expect(noUse.body.error.message).toMatch(/^Mail use_type must be one of "marketing" or "operational"/);
  });

  it("explains a refusal in Activity, with what to change", async () => {
    await raw("/v1/postcards", { method: "POST", json: { to: HOA, use_type: "marketing" } });
    const row = rows().find((r) => r.sentence === "Lob turned down a postcard")!;
    expect(row.httpStatus).toBe(422);
    expect(row.attention).toBe(true);
    expect(row.detail.whyFailed!.text).toContain("front");
  });

  it("an idempotency key (header, or query) gives back the same postcard, and a new key makes a new one", async () => {
    const key = `idem-${Date.now()}`;
    const one = await postcards.create(new PostcardEditable({ to: HOA, front: HTML_FRONT, back: HTML_BACK, use_type: "marketing" }), key);
    const again = await postcards.create(new PostcardEditable({ to: HOA, front: HTML_FRONT, back: HTML_BACK, use_type: "marketing", description: "different" }), key);
    expect(again.id).toBe(one.id);
    expect(again.description).toBeNull();
    const other = await postcards.create(new PostcardEditable({ to: HOA, front: HTML_FRONT, back: HTML_BACK, use_type: "marketing" }), `${key}-b`);
    expect(other.id).not.toBe(one.id);
    // the query form
    const body = { to: HOA, front: HTML_FRONT, back: HTML_BACK, use_type: "marketing" };
    const q1 = (await (await raw(`/v1/postcards?idempotency_key=${key}-q`, { method: "POST", json: body })).json()) as any;
    const q2 = (await (await raw(`/v1/postcards?idempotency_key=${key}-q`, { method: "POST", json: body })).json()) as any;
    expect(q2.id).toBe(q1.id);
    // the key is per kind: the same key on a letter makes a letter
    const letter = (await (await raw("/v1/letters", { method: "POST", headers: { "idempotency-key": key }, json: { to: HOA, from: CREW, file: HTML_FRONT, color: false, use_type: "operational" } })).json()) as any;
    expect(letter.object).toBe("letter");
    // two different keys at once is refused
    const both = await raw(`/v1/postcards?idempotency_key=a`, { method: "POST", headers: { "idempotency-key": "b" }, json: body });
    expect(both.status).toBe(422);
  });

  it("lists newest first, filters by size and metadata, and pages", async () => {
    const tag = `list-${Date.now()}`;
    for (let i = 0; i < 3; i++) await newPostcard({ size: i === 1 ? "6x9" : "4x6", metadata: { run: tag }, description: `list ${i}` });
    const page = await postcards.list(2, undefined, undefined, ["total_count"], undefined, { run: tag });
    expect(page.count).toBe(2);
    expect(page.total_count).toBe(3);
    expect(page.data!.map((p) => p.description)).toEqual(["list 2", "list 1"]);
    const next = await postcards.list(2, undefined, page.nextPageToken, undefined, undefined, { run: tag });
    expect(next.data!.map((p) => p.description)).toEqual(["list 0"]);
    const big = await postcards.list(10, undefined, undefined, undefined, undefined, { run: tag }, ["6x9" as any]);
    expect(big.data!.map((p) => p.description)).toEqual(["list 1"]);
  });

  it("a piece is processed for a moment and then rendered", async () => {
    const psc = await newPostcard();
    expect(psc.id).toBeTruthy();
    const realNow = srv.core.clock;
    srv.core.clock = () => Date.now() + 10_000;
    try {
      expect(((await (await raw(`/v1/postcards/${psc.id}`)).json()) as any).status).toBe("rendered");
    } finally {
      srv.core.clock = realNow;
    }
  });
});

describe("cancel", () => {
  it("cancels inside the 5 minute window and says so, then it cannot be canceled again", async () => {
    const psc = await newPostcard({ description: "cancel me" });
    const del = await postcards.cancel(psc.id);
    expect(del).toMatchObject({ id: psc.id, deleted: true });
    expect(rows().find((r) => r.method === "DELETE" && r.path === `/v1/postcards/${psc.id}`)!.sentence).toBe("Canceled the postcard to Maple Ridge HOA");
    const again = await failure(postcards.cancel(psc.id));
    expect(again.response.status).toBe(422);
    expect(again.response.data).toEqual({ error: { message: "postcard cannot be deleted", status_code: 422, code: "not_deletable" } });
    // Lob still shows it, marked deleted, and leaves it out of the list
    const got = (await (await raw(`/v1/postcards/${psc.id}`)).json()) as any;
    expect(got.deleted).toBe(true);
    const list = await postcards.list(100);
    expect(list.data!.some((p) => p.id === psc.id)).toBe(false);
  });

  it("will not cancel once the window has passed, and the row says why with a link", async () => {
    const psc = await newPostcard();
    const real = srv.core.clock;
    srv.core.clock = () => Date.now() + 6 * 60_000;
    try {
      const e = await failure(postcards.cancel(psc.id));
      expect(e.response.data.error.code).toBe("not_deletable");
      const row = rows().find((r) => r.method === "DELETE" && r.path === `/v1/postcards/${psc.id}`)!;
      expect(row.attention).toBe(true);
      expect(row.detail.whyFailed).toMatchObject({ linkLabel: "See how Lob answers", to: "/services/lob" });
      expect(row.detail.whyFailed!.text).toContain("5 minutes");
    } finally {
      srv.core.clock = real;
    }
  });

  it("a scheduled postcard can be canceled until its send_date, long after the window", async () => {
    const sendDate = new Date(Date.now() + 5 * 86400_000).toISOString().slice(0, 10);
    const psc = await newPostcard({ send_date: sendDate });
    expect(psc.send_date).toBe(`${sendDate}T00:00:00.000Z`);
    expect(rows().find((r) => r.sentence === `Scheduled a postcard to Maple Ridge HOA for ${sendDate}`)).toBeTruthy();
    const real = srv.core.clock;
    srv.core.clock = () => Date.now() + 2 * 86400_000;
    try {
      expect((await postcards.cancel(psc.id)).deleted).toBe(true);
    } finally {
      srv.core.clock = real;
    }
  });
});

describe("letters", () => {
  it("sends a letter through the SDK with Lob's Letter resource", async () => {
    const ltr = await letters.create(new LetterEditable({ to: HOA, from: CREW, file: HTML_FRONT, color: false, description: "Notice", use_type: "operational" }));
    expect(ltr.id).toMatch(/^ltr_[0-9a-f]{16}$/);
    expect(ltr).toMatchObject({ object: "letter", carrier: "USPS", color: false, double_sided: true, address_placement: "top_first_page", mail_type: "usps_first_class", description: "Notice" });
    expect(ltr.tracking_events).toEqual([]);
    expect(ltr.url).toMatch(/^https:\/\/lob-assets\.com\/letters\/ltr_[0-9a-f]{16}\.pdf\?/);
    const got = await letters.get(ltr.id);
    expect(got.id).toBe(ltr.id);
    const list = await letters.list(5);
    expect(list.data!.some((l) => l.id === ltr.id)).toBe(true);
    expect(rows().find((r) => r.sentence === "Mailed a letter to Maple Ridge HOA")).toBeTruthy();
    expect((await letters.cancel(ltr.id)).deleted).toBe(true);
  });

  it("needs a from address and a color, as Lob does", async () => {
    const make = async (body: Record<string, unknown>) => ((await (await raw("/v1/letters", { method: "POST", json: body })).json()) as any).error.message;
    expect(await make({ to: HOA, file: HTML_FRONT, color: false, use_type: "operational" })).toBe("from is required");
    expect(await make({ to: HOA, from: CREW, file: HTML_FRONT, use_type: "operational" })).toBe("color is required");
    expect(await make({ to: HOA, from: CREW, color: true, use_type: "operational" })).toBe("file is required");
  });
});

describe("Break things", () => {
  it("Errors answers in Lob's shape for the status chosen", async () => {
    srv.core.setBehavior(srv.sandbox.id, "lob", { mode: "errors", errorStatus: 429 });
    const r = await raw("/v1/addresses");
    expect(r.status).toBe(429);
    expect(await r.json()).toEqual({ error: { message: "Rate limit exceeded. Please wait 5 seconds and try your request again.", status_code: 429, code: "rate_limit_exceeded" } });
    srv.core.setBehavior(srv.sandbox.id, "lob", { mode: "errors", errorStatus: 500 });
    const e = await failure(addresses.list());
    expect(e.response.status).toBe(500);
    expect(e.response.data.error).toMatchObject({ status_code: 500, code: "internal_server_error" });
    const row = rows().find((x) => x.httpStatus === 500)!;
    expect(row.detail.whyFailed?.linkLabel).toBe("Change in Break things");
  });

  it("Down drops the connection, and Normal brings it back", async () => {
    srv.core.setBehavior(srv.sandbox.id, "lob", { mode: "down" });
    await expect(addresses.list()).rejects.toThrow();
    srv.core.setBehavior(srv.sandbox.id, "lob", { mode: "normal" });
    expect((await addresses.list(1)).object).toBe("list");
  });

  it("Slow still answers, and the row shows the time", async () => {
    srv.core.setBehavior(srv.sandbox.id, "lob", { mode: "slow", delaySec: 0.2 });
    const t = Date.now();
    expect((await addresses.list(1)).object).toBe("list");
    expect(Date.now() - t).toBeGreaterThanOrEqual(190);
    srv.core.setBehavior(srv.sandbox.id, "lob", { mode: "normal" });
  });
});

describe("Make something happen: A postcard is delivered", () => {
  const trigger = () => srv.core.apps.get("lob")!.triggers!.find((t) => t.id === "postcard.advance")!;
  const run = (params: Record<string, string | undefined> = {}) => srv.core.withLkAsync(srv.sandbox.id, "lob", async (lk) => trigger().run(lk, params));
  const hint = () => srv.core.withLk(srv.sandbox.id, "lob", (lk) => trigger().hint(lk));

  it("steps one scan at a time (In Transit, In Local Area, Processed for Delivery, Delivered) and signs each webhook", async () => {
    expect(trigger().label).toBe("A postcard is delivered");
    const rx = await receiver();
    srv.core.store.setWebhookTarget(srv.sandbox.id, "lob", `${rx.url}/hook`);
    try {
      const psc = await newPostcard({ description: "Webhook demo" });
      const created = await waitFor(() => rx.hits.find((h) => JSON.parse(h.body).reference_id === psc.id));
      const secret = srv.core.store.webhookConfig(srv.sandbox.id, "lob").secret;
      const verify = (hit: { headers: Record<string, any>; body: string }) => {
        const ts = String(hit.headers["lob-signature-timestamp"]);
        expect(ts).toMatch(/^\d{13}$/);
        expect(hit.headers["lob-signature"]).toBe(crypto.createHmac("sha256", secret).update(`${ts}.${hit.body}`).digest("hex"));
        expect(Math.abs(Date.now() - Number(ts))).toBeLessThan(60_000);
      };
      verify(created);
      const createdBody = JSON.parse(created.body);
      expect(createdBody).toMatchObject({ reference_id: psc.id, object: "event", event_type: { id: "postcard.created", resource: "postcards", enabled_for_test: true, object: "event_type" }, body: { id: psc.id, object: "postcard" } });
      expect(createdBody.id).toMatch(/^evt_[0-9a-f]{16}$/);

      expect(hint()).toContain("Webhook demo".length ? "postcard to Maple Ridge HOA" : "");
      expect(hint()).toContain("next scan: In Transit");
      const seen: string[] = [];
      for (const [i, expected] of ["in_transit", "in_local_area", "processed_for_delivery", "delivered"].entries()) {
        const before = rx.hits.length;
        const res = await run({ id: psc.id });
        expect(res.message).toContain(`scan ${i + 1} of 4`);
        expect(res.message).toContain(i < 3 ? `${3 - i} more to go` : "delivered");
        expect(res.message).toContain(`postcard.${expected}`);
        const hit = await waitFor(() => rx.hits.slice(before).find((h) => JSON.parse(h.body).event_type.id === `postcard.${expected}`));
        verify(hit);
        const ev = JSON.parse(hit.body);
        seen.push(ev.event_type.id);
        expect(ev.reference_id).toBe(psc.id);
        expect(ev.body.tracking_events).toHaveLength(i + 1);
        expect(ev.body.tracking_events[i]).toMatchObject({ type: "normal", object: "tracking_event", details: null, location: "45503" });
        expect(ev.body.tracking_events[i].id).toMatch(/^evnt_[0-9a-f]+$/);
      }
      expect(seen).toEqual(["postcard.in_transit", "postcard.in_local_area", "postcard.processed_for_delivery", "postcard.delivered"]);

      // the SDK sees the scans in order, and the postcard can no longer be canceled
      const got = await postcards.get(psc.id);
      expect(got.tracking_events!.map((t) => t.name)).toEqual(["In Transit", "In Local Area", "Processed for Delivery", "Delivered"]);
      expect((await failure(postcards.cancel(psc.id))).response.data.error.code).toBe("not_deletable");
      expect((await run({ id: psc.id })).message).toContain("already been delivered");

      // Activity shows each webhook against what caused it
      const hooks = srv.core.activity(srv.sandbox.id, { appId: "lob" }).filter((r) => r.kind === "webhook");
      await waitFor(() => srv.core.activity(srv.sandbox.id, { appId: "lob" }).filter((r) => r.kind === "webhook" && r.status.text === "200").length >= 5);
      expect(hooks.length).toBeGreaterThan(0);
    } finally {
      srv.core.store.setWebhookTarget(srv.sandbox.id, "lob", null);
      await rx.close();
    }
  });

  it("with no id it takes the newest postcard still on its way, and says when there is none or no webhook address", async () => {
    const fresh = srv.core.createSandbox({ name: "lob-trigger" });
    srv.core.store.setAppEnabled(fresh.id, "lob", true);
    const none = await srv.core.withLkAsync(fresh.id, "lob", async (lk) => trigger().run(lk, {}));
    expect(none.message).toContain("hasn't mailed any postcards");
    expect(srv.core.withLk(fresh.id, "lob", (lk) => trigger().hint(lk))).toBe("Lob\u2009\u00b7\u2009no postcard is waiting for a scan");
    const c = new PostcardsApi(new Configuration({ username: fresh.secretKey, basePath: `${srv.url}/lob/v1` }));
    const a = await c.create(new PostcardEditable({ to: HOA, front: HTML_FRONT, back: HTML_BACK, use_type: "marketing", description: "older" }));
    const b = await c.create(new PostcardEditable({ to: HOA, front: HTML_FRONT, back: HTML_BACK, use_type: "marketing", description: "newer" }));
    const res = await srv.core.withLkAsync(fresh.id, "lob", async (lk) => trigger().run(lk, {}));
    expect(res.message).toContain("In Transit");
    expect(res.message).toContain("No webhook address is set");
    expect((await c.get(b.id)).tracking_events).toHaveLength(1);
    expect((await c.get(a.id)).tracking_events).toHaveLength(0);
  });

  it("a letter has its own trigger", async () => {
    const t = srv.core.apps.get("lob")!.triggers!.find((x) => x.id === "letter.advance")!;
    expect(t.label).toBe("A letter is delivered");
    const ltr = await letters.create(new LetterEditable({ to: HOA, from: CREW, file: HTML_FRONT, color: true, use_type: "operational" }));
    const res = await srv.core.withLkAsync(srv.sandbox.id, "lob", async (lk) => t.run(lk, { id: ltr.id }));
    expect(res.message).toContain("letter to Maple Ridge HOA");
    expect((await letters.get(ltr.id)).tracking_events![0]!.name).toBe("In Transit");
  });
});

describe("busy spring week", () => {
  it("fills the address book and a week of mail, and the saved-data tab reads it", async () => {
    const sb = srv.core.createSandbox({ name: "lob-busy" });
    srv.core.store.setAppEnabled(sb.id, "lob", true);
    srv.core.store.setActiveSeed(sb.id, "busy-spring-week");
    const c = new Configuration({ username: sb.secretKey, basePath: `${srv.url}/lob/v1` });
    const book = await new AddressesApi(c).list(100);
    expect(book.data!.map((a) => a.name).sort()).toEqual(["DANA WHITFIELD", "HARBOR STREET BAKERY", "MAPLE CREW", "MAPLE RIDGE HOA", "ORTEGA LANDSCAPING", "PINE COURT DENTAL", "REDWOOD PLUMBING", "SUN VALLEY STORAGE"]);
    const cards = await new PostcardsApi(c).list(100);
    expect(cards.count).toBe(8);
    const byScans = cards.data!.map((p) => p.tracking_events!.length).sort();
    expect(byScans).toEqual([0, 0, 0, 1, 2, 3, 4, 4]);
    expect(cards.data!.every((p) => /^psc_[0-9a-f]{16}$/.test(p.id))).toBe(true);
    const lt = await new LettersApi(c).list(100);
    expect(lt.count).toBe(1);
    expect(lt.data![0]!.to.name).toBe("REDWOOD PLUMBING");

    const cols = srv.core.withLk(sb.id, "lob", (lk) => srv.core.apps.get("lob")!.data!.collections(lk));
    expect(cols.map((x) => [x.id, x.records.length])).toEqual([["addresses", 8], ["postcards", 8], ["letters", 1]]);
    const statuses = cols[1]!.records.map((r) => r.meta);
    expect(statuses).toContain("Delivered");
    expect(statuses).toContain("In Transit");
    expect(statuses.some((s) => s.startsWith("Scheduled for"))).toBe(true);
    expect(statuses).toContain("Created, no scans yet");

    // repeatable: a second sandbox with the same seed gets the same ids
    const sb2 = srv.core.createSandbox({ name: "lob-busy-2" });
    srv.core.store.setAppEnabled(sb2.id, "lob", true);
    srv.core.store.setActiveSeed(sb2.id, "busy-spring-week");
    const again = srv.core.withLk(sb2.id, "lob", (lk) => srv.core.apps.get("lob")!.data!.collections(lk));
    expect(again[1]!.records.map((r) => r.primary)).toEqual(cols[1]!.records.map((r) => r.primary));
    // and loading it into the main sandbox works too, and a scheduled one can be canceled
    expect(srv.core.loadSeed(srv.sandbox.id, "busy-spring-week")).toBe(true);
    const main = await postcards.list(100);
    const scheduled = main.data!.find((p) => (p.description ?? "").includes("scheduled"))!;
    expect((await postcards.cancel(scheduled.id)).deleted).toBe(true);
  });
});

describe("secrets", () => {
  it("never appear in what Activity keeps", async () => {
    await newPostcard({ description: `my key is ${srv.sandbox.secretKey}`, metadata: { api_key: srv.sandbox.secretKey } }).catch(() => undefined);
    await raw("/v1/addresses", { method: "POST", json: { ...HOA, name: `key ${srv.sandbox.secretKey}`, description: srv.sandbox.secretKey } });
    const all = JSON.stringify(rows());
    expect(all).not.toContain(srv.sandbox.secretKey);
    expect(all).not.toContain(Buffer.from(`${srv.sandbox.secretKey}:`).toString("base64"));
    const whsec = srv.core.store.webhookConfig(srv.sandbox.id, "lob").secret;
    expect(all).not.toContain(whsec);
  });
});
