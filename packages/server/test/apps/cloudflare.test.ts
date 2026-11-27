import Cloudflare from "cloudflare";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { RunningServer } from "../../src/index.js";
import { startTestServer } from "../helpers.js";

let srv: RunningServer;
let cf: Cloudflare;
const base = () => `${srv.url}/cloudflare/client/v4`;
const key = () => srv.sandbox.secretKey;
const rows = () => srv.core.activity(srv.sandbox.id, { appId: "cloudflare" });
const sentences = () => rows().map((r) => r.sentence);
const sdk = (opts: ConstructorParameters<typeof Cloudflare>[0] = {}) => new Cloudflare({ apiToken: key(), baseURL: base(), maxRetries: 0, ...opts });
const raw = (path: string, init: RequestInit & { json?: unknown } = {}) => {
  const headers = new Headers(init.headers);
  if (!headers.has("authorization") && !headers.has("x-auth-key")) headers.set("authorization", `Bearer ${key()}`);
  if (init.json !== undefined) headers.set("content-type", "application/json");
  return fetch(`${base()}${path}`, { ...init, headers, body: init.json !== undefined ? JSON.stringify(init.json) : init.body });
};
const jraw = async (path: string, init: Parameters<typeof raw>[1] = {}) => {
  const r = await raw(path, init);
  const text = await r.text();
  let body: any = text;
  try {
    body = JSON.parse(text);
  } catch {
    /* plain text */
  }
  return { status: r.status, body, headers: r.headers };
};
/** What the SDK throws for a non-2xx: the status and the Cloudflare errors list. */
const failure = async (p: Promise<unknown>) => {
  try {
    await p;
  } catch (e: any) {
    return e as { status: number; errors: Array<{ code: number; message: string; error_chain?: Array<{ code: number; message: string }> }>; error: any; message: string };
  }
  throw new Error("expected the call to fail");
};

let zoneId: string;
/** The SDK's types want a ttl on every record; Cloudflare itself treats a missing one as automatic. */
const add = (p: Record<string, unknown>) => cf.dns.records.create({ ttl: 1, ...p } as any);

beforeAll(async () => {
  srv = await startTestServer();
  cf = sdk();
});
afterAll(async () => {
  await srv.stop();
});

describe("Cloudflare: keys, in Cloudflare's own error shape", () => {
  it("answers a request with no credentials the way api.cloudflare.com does", async () => {
    const r = await fetch(`${base()}/zones`);
    expect(r.status).toBe(403);
    expect(await r.json()).toEqual({
      success: false,
      errors: [
        { code: 9106, message: "Missing X-Auth-Email header" },
        { code: 9107, message: "Missing X-Auth-Key header" },
      ],
      messages: [],
      result: null,
    });
    const verify = await fetch(`${base()}/user/tokens/verify`);
    expect(verify.status).toBe(400);
    expect(((await verify.json()) as any).errors).toEqual([{ code: 1001, message: 'Missing "Authorization" header' }]);
  });

  it("refuses a wrong token with 403 and 9109, and the verify call with 401 and 1000", async () => {
    const wrong = await jraw("/zones", { headers: { authorization: "Bearer lk_secret_deadbeefdeadbeef" } });
    expect(wrong.status).toBe(403);
    expect(wrong.body).toEqual({ success: false, errors: [{ code: 9109, message: "Invalid access token" }], messages: [], result: null });
    const verify = await jraw("/user/tokens/verify", { headers: { authorization: "Bearer lk_secret_deadbeefdeadbeef" } });
    expect(verify.status).toBe(401);
    expect(verify.body.errors).toEqual([{ code: 1000, message: "Invalid API Token" }]);
  });

  it("answers a badly formatted Authorization header with 400 and 6003", async () => {
    for (const authorization of ["Basic abc123", "Bearer", "Token abc"]) {
      const r = await jraw("/zones", { headers: { authorization } });
      expect(r.status).toBe(400);
      expect(r.body.errors).toEqual([{ code: 6003, message: "Invalid request headers", error_chain: [{ code: 6111, message: "Invalid format for Authorization header" }] }]);
    }
  });

  it("the SDK raises the right error classes and carries the errors list", async () => {
    const wrong = sdk({ apiToken: "nope_not_the_key" });
    const err = await failure(wrong.zones.list());
    expect(err).toBeInstanceOf(Cloudflare.PermissionDeniedError);
    expect(err.status).toBe(403);
    expect(err.errors).toEqual([{ code: 9109, message: "Invalid access token" }]);
    const none = new Cloudflare({ apiToken: "x", baseURL: base(), maxRetries: 0, defaultHeaders: { authorization: null } as any });
    expect((await failure(none.zones.list())).status).toBe(403);
  });

  it("takes the Global API Key style (X-Auth-Key with X-Auth-Email) and wants the email", async () => {
    const legacy = new Cloudflare({ apiKey: key(), apiEmail: "dana@maplecrew.example", baseURL: base(), maxRetries: 0 });
    const page = await legacy.zones.list();
    expect(Array.isArray(page.result)).toBe(true);
    const noEmail = await jraw("/zones", { headers: { "x-auth-key": key() } });
    expect(noEmail.status).toBe(403);
    expect(noEmail.body.errors).toEqual([{ code: 9106, message: "Missing X-Auth-Email header" }]);
    // the token check is for bearer tokens only
    const v = await jraw("/user/tokens/verify", { headers: { "x-auth-key": key(), "x-auth-email": "dana@maplecrew.example" } });
    expect(v.status).toBe(400);
    const wrongKey = await jraw("/zones", { headers: { "x-auth-key": "lk_secret_deadbeefdeadbeef", "x-auth-email": "dana@maplecrew.example" } });
    expect(wrongKey.body.errors).toEqual([{ code: 9103, message: "Unknown X-Auth-Key or X-Auth-Email" }]);
  });

  it("verifies the token, and reads the user and account", async () => {
    const v = await cf.user.tokens.verify();
    expect(v.status).toBe("active");
    expect(v.id).toMatch(/^[0-9a-f]{32}$/);
    const msgs = await jraw("/user/tokens/verify");
    expect(msgs.body.messages).toEqual([{ code: 10000, message: "This API Token is valid and active", type: null }]);
    const accounts = await cf.accounts.list();
    expect(accounts.result).toHaveLength(1);
    expect(accounts.result[0]!.id).toMatch(/^[0-9a-f]{32}$/);
    expect(accounts.result[0]!.type).toBe("standard");
    expect(accounts.result_info).toMatchObject({ page: 1, count: 1, total_count: 1 });
    const one = await cf.accounts.get({ account_id: accounts.result[0]!.id });
    expect(one.name).toBe("Maple Crew");
    const user = await jraw("/user");
    expect(user.body.result.email).toBe("dana@maplecrew.example");
    expect(sentences()).toContain("Checked that the Cloudflare API token works");
    expect(JSON.stringify(user.body)).not.toContain(key());
  });
});

describe("Cloudflare: zones through the SDK", () => {
  it("adds a domain: pending, a 32-character id, two name servers", async () => {
    const z = await cf.zones.create({ account: { id: (await cf.accounts.list()).result[0]!.id }, name: "maplecrew.example" });
    zoneId = z.id;
    expect(z.id).toMatch(/^[0-9a-f]{32}$/);
    expect(z.name).toBe("maplecrew.example");
    expect(z.status).toBe("pending");
    expect(z.paused).toBe(false);
    expect(z.type).toBe("full");
    expect(z.name_servers).toHaveLength(2);
    expect(z.name_servers.every((n) => /^[a-z]+\.ns\.cloudflare\.com$/.test(n))).toBe(true);
    expect(z.account?.name).toBe("Maple Crew");
    expect(z.created_on).toMatch(/^\d{4}-\d\d-\d\dT[\d:.]+Z$/);
    expect(z.plan?.name).toBe("Free Website");
    expect(z.permissions).toContain("#dns_records:edit");
    expect(sentences()).toContain("Added domain maplecrew.example to Cloudflare, waiting for its nameservers to change");
  });

  it("refuses the same domain twice and a name that is not a hostname", async () => {
    const dup = await failure(cf.zones.create({ account: { id: "a".repeat(32) }, name: "maplecrew.example" }));
    expect(dup).toBeInstanceOf(Cloudflare.BadRequestError);
    expect(dup.errors[0]).toMatchObject({ code: 1061 });
    const badName = await failure(cf.zones.create({ account: { id: "a".repeat(32) }, name: "not a host" }));
    expect(badName.errors[0]!.code).toBe(1049);
    expect(rows().find((r) => r.sentence === "Cloudflare turned down adding domain not a host")?.detail.whyFailed?.text).toBe("not a host is not a valid hostname.");
  });

  it("reads, lists with filters and pages, and answers the list envelope", async () => {
    for (const n of ["alpha.example", "bravo.example", "charlie.example"]) await cf.zones.create({ account: { id: "a".repeat(32) }, name: n });
    const got = await cf.zones.get({ zone_id: zoneId });
    expect(got.id).toBe(zoneId);
    const byName = await cf.zones.list({ name: "maplecrew.example" });
    expect(byName.result.map((z) => z.name)).toEqual(["maplecrew.example"]);
    expect(byName.result_info).toMatchObject({ page: 1, per_page: 20, count: 1, total_count: 1, total_pages: 1 });
    const contains = await jraw("/zones?name=contains:ravo");
    expect(contains.body.result.map((z: any) => z.name)).toEqual(["bravo.example"]);
    const names: string[] = [];
    for await (const z of cf.zones.list({ per_page: 5 })) names.push(z.name);
    expect(names).toEqual(["alpha.example", "bravo.example", "charlie.example", "maplecrew.example"]);
    const raw5 = await jraw("/zones?per_page=5&page=1&order=name&direction=desc");
    expect(raw5.body.result.map((z: any) => z.name)).toEqual(["maplecrew.example", "charlie.example", "bravo.example", "alpha.example"]);
    expect(raw5.body.result_info).toEqual({ page: 1, per_page: 5, count: 4, total_count: 4, total_pages: 1 });
    expect(raw5.body).toMatchObject({ success: true, errors: [], messages: [] });
    const pending = await cf.zones.list({ status: "pending" });
    expect(pending.result.length).toBe(4);
  });

  it("an id Cloudflare can't find is \"Authentication error\"; one that isn't an id is a routing error", async () => {
    const unknown = await failure(cf.zones.get({ zone_id: "0".repeat(32) }));
    expect(unknown).toBeInstanceOf(Cloudflare.PermissionDeniedError);
    expect(unknown.errors).toEqual([{ code: 10000, message: "Authentication error" }]);
    const malformed = await jraw("/zones/abc/dns_records");
    expect(malformed.status).toBe(404);
    expect(malformed.body.errors[0]).toMatchObject({ code: 7003 });
    expect(malformed.body.errors[0].message).toContain("perhaps your object identifier is invalid?");
    const row = rows().find((r) => r.sentence.startsWith("Cloudflare turned the request away: it doesn't know zone"))!;
    expect(row.detail.whyFailed?.linkLabel).toBe("See what Cloudflare saved");
    expect(row.detail.whyFailed?.to).toBe("/services/cloudflare");
  });

  it("pauses a domain, rechecks its name servers (it goes active), and removes it", async () => {
    const paused = await cf.zones.edit({ zone_id: zoneId, paused: true });
    expect(paused.paused).toBe(true);
    await cf.zones.edit({ zone_id: zoneId, paused: false });
    const check = await cf.zones.activationCheck.trigger({ zone_id: zoneId });
    expect(check).toEqual({ id: zoneId });
    const now = await cf.zones.get({ zone_id: zoneId });
    expect(now.status).toBe("active");
    expect(now.activated_on).toMatch(/Z$/);
    const gone = await cf.zones.delete({ zone_id: (await cf.zones.list({ name: "alpha.example" })).result[0]!.id });
    expect(gone?.id).toMatch(/^[0-9a-f]{32}$/);
    expect((await cf.zones.list({ name: "alpha.example" })).result).toHaveLength(0);
    const s = sentences();
    expect(s).toContain("Paused Cloudflare for maplecrew.example");
    expect(s).toContain("Resumed Cloudflare for maplecrew.example");
    expect(s).toContain("Asked Cloudflare to recheck the nameservers for maplecrew.example, and it is active");
    expect(s).toContain("Removed domain alpha.example from Cloudflare");
    expect(s).toContain("Looked up domain maplecrew.example on Cloudflare and found it");
    expect(s).toContain("Looked up domain alpha.example on Cloudflare: it isn't there");
  });
});

describe("Cloudflare: DNS records through the SDK", () => {
  let aId: string;

  it("adds an A record; the name gets the zone's name, ttl 1 means automatic", async () => {
    const r = await add({ zone_id: zoneId, type: "A", name: "crew", content: "203.0.113.24" });
    aId = r.id;
    expect(r).toMatchObject({ name: "crew.maplecrew.example", type: "A", content: "203.0.113.24", proxiable: true, proxied: false, ttl: 1, comment: "", settings: {}, tags: [] });
    expect(r.id).toMatch(/^[0-9a-f]{32}$/);
    expect(r.created_on).toMatch(/^\d{4}-\d\d-\d\dT[\d:]+\.\d{6}Z$/);
    // Fields Cloudflare no longer sends on a DNS record (deprecations of 2024-07-14 and 2024-11-30).
    expect(r.meta).toEqual({});
    for (const gone of ["zone_id", "zone_name", "locked"]) expect(r).not.toHaveProperty(gone);
    const apex = await add({ zone_id: zoneId, type: "A", name: "@", content: "203.0.113.10", proxied: true, comment: "Marketing site", tags: ["team:web"] });
    expect(apex.name).toBe("maplecrew.example");
    expect(apex.proxied).toBe(true);
    expect(apex.ttl).toBe(1);
    expect(apex.comment).toBe("Marketing site");
    expect(apex.tags).toEqual(["team:web"]);
    const full = await add({ zone_id: zoneId, type: "CNAME", name: "www.maplecrew.example", content: "maplecrew.example.", ttl: 300 });
    expect(full.name).toBe("www.maplecrew.example");
    expect(full.content).toBe("maplecrew.example");
    expect(full.ttl).toBe(300);
    expect(sentences()).toContain("Added an A record for crew.maplecrew.example");
    expect(sentences()).toContain("Added a CNAME record for www.maplecrew.example");
    expect(rows().find((r) => r.sentence === "Added an A record for crew.maplecrew.example")?.tag).toBe("other");
  });

  it("keeps the other types in Cloudflare's shapes: MX priority, TXT quotes, AAAA short form, SRV and CAA data", async () => {
    const mx = await add({ zone_id: zoneId, type: "MX", name: "@", content: "mail.maplecrew.example", priority: 10 });
    expect(mx).toMatchObject({ type: "MX", priority: 10, content: "mail.maplecrew.example", proxiable: false, proxied: false });
    const txt = await add({ zone_id: zoneId, type: "TXT", name: "@", content: "v=spf1 include:_spf.resend.com ~all" });
    expect(txt.content).toBe('"v=spf1 include:_spf.resend.com ~all"');
    const quoted = await add({ zone_id: zoneId, type: "TXT", name: "_dmarc", content: '"v=DMARC1; p=none"' });
    expect(quoted.content).toBe('"v=DMARC1; p=none"');
    const v6 = await add({ zone_id: zoneId, type: "AAAA", name: "ipv6", content: "2001:0db8:0000:0000:0000:0000:0000:0001" });
    expect(v6.content).toBe("2001:db8::1");
    const srv1 = await add({ zone_id: zoneId, type: "SRV", name: "_xmpp._tcp", data: { priority: 10, weight: 5, port: 5223, target: "server.maplecrew.example" } } as any);
    expect(srv1).toMatchObject({ type: "SRV", name: "_xmpp._tcp.maplecrew.example", content: "5 5223 server.maplecrew.example", priority: 10, data: { priority: 10, weight: 5, port: 5223, target: "server.maplecrew.example" } });
    const caa = await add({ zone_id: zoneId, type: "CAA", name: "@", data: { flags: 0, tag: "issue", value: "letsencrypt.org" } } as any);
    expect(caa).toMatchObject({ type: "CAA", content: '0 issue "letsencrypt.org"', data: { flags: 0, tag: "issue", value: "letsencrypt.org" } });
    expect(sentences()).toContain("Added an MX record for maplecrew.example");
  });

  it("turns down what Cloudflare turns down, with its codes, and says why", async () => {
    // a CNAME beside an A, an A beside a CNAME, an exact copy
    const e1 = await failure(add({ zone_id: zoneId, type: "CNAME", name: "crew", content: "other.example.com" }));
    expect(e1).toBeInstanceOf(Cloudflare.BadRequestError);
    expect(e1.errors).toEqual([{ code: 81053, message: "An A, AAAA, or CNAME record with that host already exists." }]);
    const e2 = await failure(add({ zone_id: zoneId, type: "A", name: "www", content: "203.0.113.50" }));
    expect(e2.errors[0]).toMatchObject({ code: 81054 });
    const e3 = await failure(add({ zone_id: zoneId, type: "A", name: "crew", content: "203.0.113.24" }));
    expect(e3.errors[0]).toMatchObject({ code: 81058 });
    // content and field checks come wrapped in 1004
    const e4 = await failure(add({ zone_id: zoneId, type: "A", name: "bad", content: "not-an-ip" }));
    expect(e4.errors).toEqual([{ code: 1004, message: "DNS Validation Error", error_chain: [{ code: 9005, message: "Content for A record is invalid. Must be a valid IPv4 address" }] }]);
    const e5 = await failure(add({ zone_id: zoneId, type: "AAAA", name: "bad", content: "203.0.113.5" }));
    expect(e5.errors[0]!.error_chain?.[0]?.code).toBe(9006);
    const e6 = await failure(add({ zone_id: zoneId, type: "CNAME", name: "bad", content: "not a host" }));
    expect(e6.errors[0]!.error_chain?.[0]?.code).toBe(9007);
    const e7 = await failure(add({ zone_id: zoneId, type: "MX", name: "bad", content: "mail.example.com" } as any));
    expect(e7.errors[0]!.error_chain?.[0]?.message).toBe("Missing required field: priority");
    const e8 = await failure(add({ zone_id: zoneId, type: "A", name: "bad", content: "203.0.113.9", ttl: 5 }));
    expect(e8.errors[0]!.error_chain?.[0]?.code).toBe(9033);
    const e9 = await failure(add({ zone_id: zoneId, type: "TXT", name: "bad", content: "x", proxied: true }));
    expect(e9.errors[0]!.error_chain?.[0]?.message).toContain("cannot be proxied");
    const e10 = await jraw(`/zones/${zoneId}/dns_records`, { method: "POST", body: "{nope", headers: { "content-type": "application/json" } });
    expect(e10.status).toBe(400);
    expect(e10.body.errors[0]).toMatchObject({ code: 9207 });

    const row = rows().find((r) => r.sentence === "Cloudflare turned down a request to add a CNAME record for crew.maplecrew.example in maplecrew.example")!;
    expect(row).toBeTruthy();
    expect(row.status.text).toBe("400");
    expect(row.detail.whyFailed).toEqual({ text: "An A, AAAA, or CNAME record with that host already exists.", linkLabel: "See what Cloudflare saved", to: "/services/cloudflare" });
  });

  it("reads one record and lists with filters, ordering and paging", async () => {
    const one = await cf.dns.records.get(aId, { zone_id: zoneId });
    expect(one.id).toBe(aId);
    expect(sentences()).toContain("Read the A record for crew.maplecrew.example");
    const all = await cf.dns.records.list({ zone_id: zoneId });
    expect(all.result.length).toBe(9);
    expect(all.result_info).toMatchObject({ page: 1, per_page: 100, count: 9, total_count: 9, total_pages: 1 });
    // type then name by default
    expect(all.result.map((r) => r.type)).toEqual(["A", "A", "AAAA", "CAA", "CNAME", "MX", "SRV", "TXT", "TXT"]);
    const onlyA = await cf.dns.records.list({ zone_id: zoneId, type: "A" });
    expect(onlyA.result.map((r) => r.name)).toEqual(["crew.maplecrew.example", "maplecrew.example"]);
    const named = await cf.dns.records.list({ zone_id: zoneId, name: { exact: "www.maplecrew.example" } } as any);
    expect(named.result.map((r) => r.type)).toEqual(["CNAME"]);
    const contains = await cf.dns.records.list({ zone_id: zoneId, name: { contains: "crew.m" } } as any);
    expect(contains.result.map((r) => r.name)).toEqual(["crew.maplecrew.example"]);
    const proxied = await cf.dns.records.list({ zone_id: zoneId, proxied: true });
    expect(proxied.result.map((r) => r.name)).toEqual(["maplecrew.example"]);
    const search = await cf.dns.records.list({ zone_id: zoneId, search: "marketing" });
    expect(search.result).toHaveLength(1);
    const desc = await cf.dns.records.list({ zone_id: zoneId, order: "name", direction: "desc", per_page: 3 } as any);
    expect(desc.result.map((r) => r.name)[0]).toBe("www.maplecrew.example");
    expect(desc.result_info).toMatchObject({ per_page: 3, count: 3, total_count: 9, total_pages: 3 });
    const names: string[] = [];
    for await (const r of cf.dns.records.list({ zone_id: zoneId, per_page: 4 })) names.push(r.name);
    expect(names).toHaveLength(9);
    expect(sentences()).toContain("Listed 2 A DNS records for maplecrew.example");
  });

  it("changes a record: PATCH keeps what was not sent, PUT starts over", async () => {
    const patched = await cf.dns.records.edit(aId, { zone_id: zoneId, content: "203.0.113.30", comment: "Moved" } as any);
    expect(patched).toMatchObject({ content: "203.0.113.30", comment: "Moved", name: "crew.maplecrew.example", ttl: 1 });
    expect(patched.modified_on >= patched.created_on).toBe(true);
    const proxiedOn = await cf.dns.records.edit(aId, { zone_id: zoneId, proxied: true } as any);
    expect(proxiedOn.proxied).toBe(true);
    expect(proxiedOn.content).toBe("203.0.113.30");
    const put = await cf.dns.records.update(aId, { zone_id: zoneId, type: "A", name: "crew", content: "203.0.113.31", ttl: 300 });
    expect(put).toMatchObject({ content: "203.0.113.31", ttl: 300, proxied: false, comment: "", tags: [] });
    expect(sentences()).toContain("Changed the A record for crew.maplecrew.example (now 203.0.113.30)");
    expect(sentences()).toContain("Changed the A record for crew.maplecrew.example (now 203.0.113.31)");
    const e = await failure(cf.dns.records.edit(aId, { zone_id: zoneId, content: "oops" } as any));
    expect(e.errors[0]!.error_chain?.[0]?.code).toBe(9005);
    // A record's type can't be changed in place any more (ended June 30, 2026): PATCH and PUT both refuse it ...
    const retype = await failure(cf.dns.records.edit(aId, { zone_id: zoneId, type: "TXT", content: "hello" } as any));
    expect(retype.status).toBe(400);
    expect(retype.errors[0]!.error_chain?.[0]?.message).toContain("type cannot be changed (A to TXT)");
    const reput = await failure(cf.dns.records.update(aId, { zone_id: zoneId, type: "AAAA", name: "crew", content: "2001:db8::1", ttl: 1 } as any));
    expect(reput.status).toBe(400);
    expect((await cf.dns.records.get(aId, { zone_id: zoneId })).type).toBe("A");
    // ... and a rename alone is still an ordinary change.
    const renamed = await cf.dns.records.edit(aId, { zone_id: zoneId, name: "crew2" } as any);
    expect(renamed.name).toBe("crew2.maplecrew.example");
    expect(sentences()).toContain("Renamed the A record for crew.maplecrew.example to crew2.maplecrew.example");
    await cf.dns.records.edit(aId, { zone_id: zoneId, name: "crew" } as any);
    expect(rows().some((r) => r.sentence === "Cloudflare turned down a request to change a record in maplecrew.example")).toBe(true);
  });

  it("deletes a record, and a record that is not there is 404 with 81044", async () => {
    const extra = await add({ zone_id: zoneId, type: "TXT", name: "temp", content: "hello" });
    const gone = await cf.dns.records.delete(extra.id, { zone_id: zoneId });
    expect(gone).toEqual({ id: extra.id });
    const again = await failure(cf.dns.records.delete(extra.id, { zone_id: zoneId }));
    expect(again).toBeInstanceOf(Cloudflare.NotFoundError);
    expect(again.errors).toEqual([{ code: 81044, message: "Record does not exist." }]);
    expect(sentences()).toContain("Deleted the TXT record for temp.maplecrew.example");
    expect(sentences()).toContain("Cloudflare couldn't find that DNS record in maplecrew.example");
  });

  it("batches deletes, patches, puts and posts in one go, all or nothing", async () => {
    const mk = async (name: string, content: string) => (await add({ zone_id: zoneId, type: "A", name, content })).id;
    const [d, p, u] = [await mk("del", "203.0.113.61"), await mk("pat", "203.0.113.62"), await mk("put", "203.0.113.63")];
    const res = await cf.dns.records.batch({
      zone_id: zoneId,
      deletes: [{ id: d }],
      patches: [{ id: p, content: "203.0.113.72" }],
      puts: [{ id: u, type: "A", name: "put", content: "203.0.113.73", ttl: 120 }],
      posts: [{ type: "A", name: "post", content: "203.0.113.74" }],
    } as any);
    expect(res.deletes?.map((r) => r.id)).toEqual([d]);
    expect(res.patches?.[0]).toMatchObject({ id: p, content: "203.0.113.72" });
    expect(res.puts?.[0]).toMatchObject({ id: u, content: "203.0.113.73", ttl: 120 });
    expect(res.posts?.[0]).toMatchObject({ name: "post.maplecrew.example", content: "203.0.113.74" });
    expect((await cf.dns.records.list({ zone_id: zoneId, name: { startswith: "del." } } as any)).result).toHaveLength(0);

    const before = (await cf.dns.records.list({ zone_id: zoneId })).result.length;
    const e = await failure(
      cf.dns.records.batch({
        zone_id: zoneId,
        deletes: [{ id: p }],
        posts: [{ type: "A", name: "fine", content: "203.0.113.80" }, { type: "A", name: "broken", content: "nope" }],
      } as any),
    );
    expect(e.status).toBe(400);
    const after = (await cf.dns.records.list({ zone_id: zoneId })).result;
    expect(after.length).toBe(before);
    expect(after.some((r) => r.id === p)).toBe(true);
    expect(sentences().some((s) => /^Changed DNS records for maplecrew\.example in one batch \(added 1, changed 2, deleted 1\)$/.test(s))).toBe(true);
  });

  it("exports the records as a zone file and imports one", async () => {
    const text = await cf.dns.records.export({ zone_id: zoneId });
    expect(text).toContain(";; Domain:     maplecrew.example.");
    expect(text).toMatch(/crew\.maplecrew\.example\.\t300\tIN\tA\t203\.0\.113\.31/);
    expect(text).toMatch(/maplecrew\.example\.\t1?\d*\tIN\tMX\t10 mail\.maplecrew\.example\./);

    const file = [
      "$ORIGIN maplecrew.example.",
      "$TTL 3600",
      "@ IN SOA ns1.example.net. admin.example.net. 1 7200 3600 1209600 3600",
      "shop 600 IN A 203.0.113.90",
      "blog IN CNAME shop",
      'notes IN TXT "hello world"',
      "mail2 IN MX 30 mx.example.net.",
      "shop 600 IN A 203.0.113.90 ; a duplicate of the first line",
    ].join("\n");
    const form = new FormData();
    form.set("file", new Blob([file], { type: "text/plain" }), "maplecrew.txt");
    const imported = await jraw(`/zones/${zoneId}/dns_records/import`, { method: "POST", body: form });
    expect(imported.status).toBe(200);
    expect(imported.body.result).toEqual({ recs_added: 4, total_records_parsed: 6 });
    const got = (await cf.dns.records.list({ zone_id: zoneId, name: { exact: "blog.maplecrew.example" } } as any)).result;
    expect(got[0]).toMatchObject({ type: "CNAME", content: "shop.maplecrew.example" });
    const mail2 = (await cf.dns.records.list({ zone_id: zoneId, type: "MX", name: { contains: "mail2" } } as any)).result;
    expect(mail2[0]).toMatchObject({ priority: 30, content: "mx.example.net" });
    expect(sentences()).toContain("Imported a zone file into maplecrew.example: 4 of 6 records added");
  });
});

describe("Cloudflare: cache and zone settings", () => {
  it("purges the cache, in each of the ways Cloudflare takes", async () => {
    const all = await cf.cache.purge({ zone_id: zoneId, purge_everything: true });
    expect(all?.id).toMatch(/^[0-9a-f]{32}$/);
    const files = await cf.cache.purge({ zone_id: zoneId, files: ["https://maplecrew.example/a.css", { url: "https://maplecrew.example/b.css", headers: { origin: "x" } }] } as any);
    expect(files?.id).toMatch(/^[0-9a-f]{32}$/);
    await cf.cache.purge({ zone_id: zoneId, tags: ["home"] });
    const s = sentences();
    expect(s).toContain("Cleared Cloudflare's whole cache for maplecrew.example");
    expect(s).toContain("Cleared 2 URLs from Cloudflare's cache for maplecrew.example");
    expect(s).toContain("Cleared 1 tags from Cloudflare's cache for maplecrew.example");
    const none = await failure(cf.cache.purge({ zone_id: zoneId } as any));
    expect(none.errors[0]).toMatchObject({ code: 1012 });
    const mixed = await failure(cf.cache.purge({ zone_id: zoneId, purge_everything: true, tags: ["x"] } as any));
    expect(mixed.status).toBe(400);
    expect(rows().some((r) => r.sentence === "Cloudflare turned down a cache purge for maplecrew.example")).toBe(true);
  });

  it("reads and changes a zone setting", async () => {
    const ssl = await cf.zones.settings.get("ssl", { zone_id: zoneId });
    expect(ssl).toMatchObject({ id: "ssl", value: "full", editable: true, modified_on: null });
    const changed = await cf.zones.settings.edit("ssl", { zone_id: zoneId, value: "strict" });
    expect(changed).toMatchObject({ id: "ssl", value: "strict", editable: true });
    expect((changed as any).modified_on).toMatch(/Z$/);
    expect(((await cf.zones.settings.get("ssl", { zone_id: zoneId })) as any).value).toBe("strict");
    const list = await jraw(`/zones/${zoneId}/settings`);
    expect(list.body.result.find((s: any) => s.id === "ssl").value).toBe("strict");
    expect(list.body.result.find((s: any) => s.id === "always_use_https").value).toBe("off");
    await cf.zones.settings.edit("always_use_https", { zone_id: zoneId, value: "on" });
    const bad = await failure(cf.zones.settings.edit("ssl", { zone_id: zoneId, value: "sometimes" as any }));
    expect(bad.errors).toEqual([{ code: 1007, message: "Invalid value for zone setting ssl" }]);
    const unknown = await failure(cf.zones.settings.get("no_such_setting", { zone_id: zoneId }));
    expect(unknown.status).toBe(400);
    const proto = await jraw(`/zones/${zoneId}/settings/__proto__`, { method: "PATCH", json: { value: "on" } });
    expect(proto.status).toBe(400);
    expect(proto.body.errors[0].code).toBe(1006);
    expect(sentences()).toContain("Changed the ssl setting of maplecrew.example to strict");
  });
});

describe("Cloudflare: Break things and what an unknown route says", () => {
  it("Errors answers the chosen status in Cloudflare's envelope, and the SDK raises it", async () => {
    srv.core.setBehavior(srv.sandbox.id, "cloudflare", { mode: "errors", errorStatus: 429 });
    try {
      const e = await failure(cf.zones.list());
      expect(e).toBeInstanceOf(Cloudflare.RateLimitError);
      expect(e.errors[0]).toMatchObject({ code: 971 });
      srv.core.setBehavior(srv.sandbox.id, "cloudflare", { mode: "errors", errorStatus: 500 });
      const r = await jraw("/zones");
      expect(r.status).toBe(500);
      expect(r.body).toMatchObject({ success: false, result: null, messages: [], errors: [{ code: 500, message: expect.stringContaining("Break things") }] });
      const row = rows().find((x) => x.status.text === "500")!;
      expect(row.attention).toBe(true);
      expect(row.detail.whyFailed?.linkLabel).toBe("Change in Break things");
    } finally {
      srv.core.setBehavior(srv.sandbox.id, "cloudflare", { mode: "normal" });
    }
    expect((await cf.zones.list()).result.length).toBeGreaterThan(0);
  });

  it("Down drops the connection", async () => {
    srv.core.setBehavior(srv.sandbox.id, "cloudflare", { mode: "down" });
    try {
      await expect(cf.zones.list()).rejects.toBeInstanceOf(Cloudflare.APIConnectionError);
    } finally {
      srv.core.setBehavior(srv.sandbox.id, "cloudflare", { mode: "normal" });
    }
  });

  it("turned off, the app says so in Cloudflare's shape", async () => {
    srv.core.store.setAppEnabled(srv.sandbox.id, "cloudflare", false);
    try {
      const r = await jraw("/zones");
      expect(r.status).toBe(404);
      expect(r.body.success).toBe(false);
      expect(r.body.errors[0].message).toMatch(/turned off/);
    } finally {
      srv.core.store.setAppEnabled(srv.sandbox.id, "cloudflare", true);
    }
  });

  it("a route the fake doesn't have answers 10404 and is flagged in Activity", async () => {
    const r = await jraw(`/zones/${zoneId}/firewall/rules`);
    expect(r.status).toBe(404);
    expect(r.body).toEqual({ success: false, errors: [{ code: 10404, message: "No route for that URI" }], messages: [], result: null });
    const row = rows().find((x) => x.sentence.startsWith("Your app asked Cloudflare for something this fake doesn't have"))!;
    expect(row.attention).toBe(true);
    expect(row.sentence).toContain("/client/v4/zones/");
  });

  it("gives every answer a cf-ray header", async () => {
    const r = await raw("/zones");
    expect(r.headers.get("cf-ray")).toMatch(/^[0-9a-f]{16}-IAD$/);
  });
});

describe("Cloudflare: starting data, and the Saved data tab", () => {
  it("Busy spring week brings maplecrew.example, active, with a handful of DNS records", async () => {
    const other = srv.core.createSandbox({ name: "spring" });
    srv.core.store.setAppEnabled(other.id, "cloudflare", true);
    expect(srv.core.loadSeed(other.id, "busy-spring-week")).toBe(true);
    const c2 = new Cloudflare({ apiToken: other.secretKey, baseURL: base(), maxRetries: 0 });
    const zones = await c2.zones.list();
    expect(zones.result.map((z) => z.name)).toEqual(["maplecrew.example"]);
    expect(zones.result[0]!.status).toBe("active");
    const z = zones.result[0]!;
    const records = (await c2.dns.records.list({ zone_id: z.id })).result;
    expect(records.length).toBeGreaterThanOrEqual(8);
    expect(records.map((r) => r.type)).toEqual(expect.arrayContaining(["A", "CNAME", "MX", "TXT", "CAA"]));
    expect(records.find((r) => r.name === "www.maplecrew.example")).toMatchObject({ type: "CNAME", proxied: true });
    expect(records.find((r) => r.type === "TXT" && r.name === "maplecrew.example")?.content).toMatch(/^"v=spf1/);
    // the first sandbox is untouched
    expect((await cf.zones.get({ zone_id: zoneId })).id).toBe(zoneId);
    expect((await failure(c2.zones.get({ zone_id: zoneId }))).status).toBe(403);
    // and the dashboard's Saved data lists them
    const def = srv.core.apps.get("cloudflare")!;
    const cols = srv.core.withLk(other.id, "cloudflare", (lk) => def.data!.collections(lk));
    expect(cols.map((c) => c.id)).toEqual(["zones", "records", "purges"]);
    expect(cols[0]!.records[0]).toMatchObject({ primary: "maplecrew.example", tone: "ok" });
    expect(cols[1]!.records.length).toBe(records.length);
    expect(cols[1]!.records.some((r) => r.primary.includes("MX") && r.secondary.startsWith("10 "))).toBe(true);
    expect(cols[2]!.records[0]!.secondary).toBe("everything");
  });

  it("a new domain can be made active at once with the activateNewZones setting", async () => {
    srv.core.withLk(srv.sandbox.id, "cloudflare", (lk) => {
      lk.settings.activateNewZones = true;
    });
    try {
      const z = await cf.zones.create({ account: { id: "a".repeat(32) }, name: "instant.example" });
      expect(z.status).toBe("active");
    } finally {
      srv.core.withLk(srv.sandbox.id, "cloudflare", (lk) => {
        lk.settings.activateNewZones = false;
      });
    }
  });

  it("the trigger makes a waiting domain active", async () => {
    const z = await cf.zones.create({ account: { id: "a".repeat(32) }, name: "waiting.example" });
    expect(z.status).toBe("pending");
    const trig = srv.core.apps.get("cloudflare")!.triggers![0]!;
    const hint = srv.core.withLk(srv.sandbox.id, "cloudflare", (lk) => trig.hint(lk));
    expect(hint).toContain("example");
    const out = await srv.core.withLkAsync(srv.sandbox.id, "cloudflare", async (lk) => trig.run(lk, { domain: "waiting.example" }));
    expect(out.message).toBe("waiting.example is now active on Cloudflare.");
    expect((await cf.zones.get({ zone_id: z.id })).status).toBe("active");
    await expect(srv.core.withLkAsync(srv.sandbox.id, "cloudflare", async (lk) => trig.run(lk, { domain: "nope.example" }))).rejects.toThrow(/no domain called/);
  });
});

describe("Cloudflare: the key never shows up", () => {
  it("is hidden in logged bodies and masked before anything is kept: absent from state, answers and Activity", async () => {
    const leaky = await add({ zone_id: zoneId, type: "TXT", name: "leak", content: "ok", comment: `my token is ${key()}` });
    expect(leaky.comment).toBe("my token is \u2022\u2022\u2022\u2022");
    const all = rows();
    expect(JSON.stringify(all)).not.toContain(key());
    const row = all.find((r) => r.sentence === "Added a TXT record for leak.maplecrew.example")!;
    expect(row.detail.sent).not.toContain(key());
    expect(row.detail.answered).not.toContain(key());
    const stored = JSON.stringify(srv.core.store.loadDoc(srv.sandbox.id, "cloudflare"));
    expect(stored).not.toContain(key());
    expect(stored).not.toContain(srv.sandbox.publicKey);
    expect(stored).toContain("my token is");
    await cf.dns.records.delete(leaky.id, { zone_id: zoneId });
    expect(JSON.stringify(await jraw("/user/tokens/verify"))).not.toContain(key());
    expect(JSON.stringify((await jraw("/accounts")).body)).not.toContain(key());
    expect(JSON.stringify((await jraw("/user")).body)).not.toContain(key());
  });
});
