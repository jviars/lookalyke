import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import atlasApp from "../../src/apps/mongodb-atlas/index.js";
import { orgIdFor, serviceAccountIdFor } from "../../src/apps/mongodb-atlas/shared.js";
import { dropEmulators } from "../../src/emulate-adapter.js";
import type { RunningServer } from "../../src/index.js";
import { receiver, startTestServer, waitFor } from "../helpers.js";

let srv: RunningServer;
const base = () => `${srv.url}/mongodb-atlas`;
const rows = () => srv.core.activity(srv.sandbox.id, { appId: "mongodb-atlas" });
const sentences = () => rows().map((r) => r.sentence);
const V = (v: string) => `application/vnd.atlas.${v}+json`;
const md5 = (s: string) => crypto.createHash("md5").update(s).digest("hex");

/**
 * A small RFC 7616 Digest client (MD5, qop=auth), as `curl --digest` does it: try without credentials, read the
 * challenge from the 401, answer it.
 */
async function digestFetch(url: string, init: { method?: string; headers?: Record<string, string>; body?: string } = {}, user = srv.sandbox.publicKey, pass = srv.sandbox.secretKey) {
  const first = await fetch(url, init);
  if (first.status !== 401) return first;
  await first.text();
  const ch = first.headers.get("www-authenticate") ?? "";
  const p = Object.fromEntries([...ch.matchAll(/(\w+)=(?:"([^"]*)"|([^,\s]+))/g)].map((m) => [m[1], m[2] ?? m[3]]));
  const u = new URL(url);
  const uri = u.pathname + u.search;
  const cnonce = crypto.randomBytes(8).toString("hex");
  const nc = "00000001";
  const ha1 = md5(`${user}:${p.realm}:${pass}`);
  const ha2 = md5(`${init.method ?? "GET"}:${uri}`);
  const response = md5(`${ha1}:${p.nonce}:${nc}:${cnonce}:auth:${ha2}`);
  const auth = `Digest username="${user}", realm="${p.realm}", nonce="${p.nonce}", uri="${uri}", algorithm=MD5, qop=auth, nc=${nc}, cnonce="${cnonce}", response="${response}"`;
  return fetch(url, { ...init, headers: { ...init.headers, authorization: auth } });
}
const call = async (p: string, o: { method?: string; json?: unknown; version?: string | null; token?: string } = {}) => {
  const headers: Record<string, string> = {};
  if (o.version !== null) headers.accept = V(o.version ?? "2024-08-05");
  if (o.json !== undefined) headers["content-type"] = "application/json";
  const init = { method: o.method ?? "GET", headers, body: o.json !== undefined ? JSON.stringify(o.json) : undefined };
  const r = o.token ? await fetch(`${base()}${p}`, { ...init, headers: { ...headers, authorization: `Bearer ${o.token}` } }) : await digestFetch(`${base()}${p}`, init);
  const text = await r.text();
  return { status: r.status, json: text ? JSON.parse(text) : null, headers: r.headers };
};
const project = async () => (await call("/api/atlas/v2/groups")).json.results.find((g: any) => g.name === "maple-ridge-jobs");

beforeAll(async () => {
  srv = await startTestServer({ apps: ["mongodb-atlas"] });
});
afterAll(async () => {
  await waitFor(() => srv.core.store.listDeliveries(srv.sandbox.id, { limit: 500 }).every((d) => d.state !== "pending"), 3000).catch(() => {});
  await srv.stop();
});

describe("MongoDB Atlas: API keys over HTTP Digest", () => {
  it("challenges a request with no credentials the way Atlas does, then accepts the Digest answer", async () => {
    const first = await fetch(`${base()}/api/atlas/v2/groups`, { headers: { accept: V("2024-08-05") } });
    expect(first.status).toBe(401);
    expect(first.headers.get("www-authenticate")).toMatch(/^Digest realm="MMS Public API", domain="", nonce="[^"]+", algorithm=MD5, qop="auth", stale=false$/);
    expect(await first.json()).toEqual({ detail: "You are not authorized for this resource.", error: 401, errorCode: "UNAUTHORIZED", parameters: [], reason: "Unauthorized" });
    const r = await call("/api/atlas/v2/groups");
    expect(r.status).toBe(200);
    expect(r.json.results.map((g: any) => g.name)).toEqual(["maple-ridge-jobs"]);
    expect(sentences()).toContain("Listed 1 Atlas project");
  });

  it("refuses a wrong private key, a Digest answer for another URI, and the public key without a Digest proof", async () => {
    const wrong = await digestFetch(`${base()}/api/atlas/v2/groups`, { headers: { accept: V("2024-08-05") } }, srv.sandbox.publicKey, "lk_secret_0000000000000000");
    expect(wrong.status).toBe(401);
    expect(((await wrong.json()) as any).errorCode).toBe("UNAUTHORIZED");
    expect(wrong.headers.get("www-authenticate")).toMatch(/^Digest /);
    // A valid answer for /groups replayed against /orgs: the URI is part of the hash.
    const ok = await fetch(`${base()}/api/atlas/v2/groups`, { headers: { accept: V("2024-08-05") } });
    const nonce = /nonce="([^"]+)"/.exec(ok.headers.get("www-authenticate")!)![1]!;
    const ha1 = md5(`${srv.sandbox.publicKey}:MMS Public API:${srv.sandbox.secretKey}`);
    const resp = md5(`${ha1}:${nonce}:00000001:abc:auth:${md5("GET:/mongodb-atlas/api/atlas/v2/groups")}`);
    const header = (uri: string) => `Digest username="${srv.sandbox.publicKey}", realm="MMS Public API", nonce="${nonce}", uri="${uri}", algorithm=MD5, qop=auth, nc=00000001, cnonce="abc", response="${resp}"`;
    expect((await fetch(`${base()}/api/atlas/v2/groups`, { headers: { accept: V("2024-08-05"), authorization: header("/mongodb-atlas/api/atlas/v2/groups") } })).status).toBe(200);
    expect((await fetch(`${base()}/api/atlas/v2/orgs`, { headers: { accept: V("2024-08-05"), authorization: header("/mongodb-atlas/api/atlas/v2/groups") } })).status).toBe(401);
    expect((await fetch(`${base()}/api/atlas/v2/orgs`, { headers: { accept: V("2024-08-05"), authorization: header("/mongodb-atlas/api/atlas/v2/orgs") } })).status).toBe(401);
    // A nonce this server never made.
    const forged = header("/mongodb-atlas/api/atlas/v2/groups").replace(nonce, Buffer.from("1:2").toString("base64"));
    expect((await fetch(`${base()}/api/atlas/v2/groups`, { headers: { accept: V("2024-08-05"), authorization: forged } })).status).toBe(401);
    expect((await fetch(`${base()}/api/atlas/v2/groups`, { headers: { accept: V("2024-08-05"), authorization: `Bearer ${srv.sandbox.publicKey}` } })).status).toBe(401);
    expect((await fetch(`${base()}/api/atlas/v2/groups`, { headers: { accept: V("2024-08-05"), authorization: `Bearer ${srv.sandbox.secretKey}` } })).status).toBe(401);
  });
});

describe("MongoDB Atlas: service accounts", () => {
  const token = (id: string, secret: string, body = "grant_type=client_credentials") =>
    fetch(`${base()}/api/oauth/token`, { method: "POST", headers: { accept: "application/json", "content-type": "application/x-www-form-urlencoded", authorization: `Basic ${Buffer.from(`${id}:${secret}`).toString("base64")}` }, body });

  it("swaps the client id and secret for a one-hour bearer token that the Administration API accepts", async () => {
    const id = serviceAccountIdFor(srv.sandbox.publicKey);
    expect(id).toMatch(/^mdb_sa_id_[0-9a-f]{24}$/);
    const r = await token(id, srv.sandbox.secretKey);
    expect(r.status).toBe(200);
    const t = (await r.json()) as any;
    expect(t).toEqual({ access_token: expect.stringMatching(/^lkt_main_/), expires_in: 3600, token_type: "Bearer" });
    const groups = await call("/api/atlas/v2/groups", { token: t.access_token });
    expect(groups.status).toBe(200);
    expect(sentences()).toContain(`Issued an Atlas access token to the service account ${id} (good for one hour)`);
    const bad = await token(id, "lk_secret_0000000000000000");
    expect(bad.status).toBe(401);
    expect(((await bad.json()) as any).error).toBe("invalid_client");
    expect((await token("mdb_sa_id_000000000000000000000000", srv.sandbox.secretKey)).status).toBe(401);
    // Revoked: refused afterwards.
    await fetch(`${base()}/api/oauth/revoke`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", authorization: `Basic ${Buffer.from(`${id}:${srv.sandbox.secretKey}`).toString("base64")}` }, body: `token=${t.access_token}` });
    expect((await call("/api/atlas/v2/groups", { token: t.access_token })).status).toBe(401);
  });
});

describe("MongoDB Atlas: resource versions", () => {
  it("406 for no version, */*, or a date Atlas never released; the answer names the version that answered", async () => {
    const none = await call("/api/atlas/v2/groups", { version: null });
    expect(none.status).toBe(406);
    expect(none.json).toEqual({ detail: "Invalid accept header or version date.", error: 406, errorCode: "INVALID_VERSION_DATE", parameters: [], reason: "Not Acceptable" });
    const star = await digestFetch(`${base()}/api/atlas/v2/groups`, { headers: { accept: "*/*" } });
    expect(star.status).toBe(406);
    expect((await call("/api/atlas/v2/groups", { version: "2024-01-15" })).status).toBe(406);
    const groups = await call("/api/atlas/v2/groups", { version: "2025-03-12" });
    expect(groups.status).toBe(200);
    expect(groups.headers.get("content-type")).toBe("application/vnd.atlas.2023-01-01+json;charset=utf-8");
  });

  it("serves a cluster in the shape of the version asked for", async () => {
    const g = await project();
    const latest = await call(`/api/atlas/v2/groups/${g.id}/clusters/jobs-cluster`, { version: "2025-03-12" });
    expect(latest.headers.get("content-type")).toBe("application/vnd.atlas.2024-08-05+json;charset=utf-8");
    expect(latest.headers.get("deprecation")).toBeNull();
    expect(latest.json).toMatchObject({ name: "jobs-cluster", groupId: g.id, stateName: "IDLE", clusterType: "REPLICASET", mongoDBMajorVersion: "8.0", replicationSpecs: [{ zoneName: "Zone 1", regionConfigs: [{ providerName: "AWS", regionName: "US_EAST_1", electableSpecs: { instanceSize: "M10", nodeCount: 3, diskSizeGB: 10 } }] }] });
    expect(latest.json.id).toMatch(/^[0-9a-f]{24}$/);
    expect(latest.json.links).toEqual([{ href: `${base()}/api/atlas/v2/groups/${g.id}/clusters/jobs-cluster`, rel: "self" }]);
    expect(latest.json.providerSettings).toBeUndefined();
    const legacy = await call(`/api/atlas/v2/groups/${g.id}/clusters/jobs-cluster`, { version: "2023-01-01" });
    expect(legacy.json).toMatchObject({ providerSettings: { providerName: "AWS", instanceSizeName: "M10", regionName: "US_EAST_1" }, diskSizeGB: 10, numShards: 1 });
    expect(legacy.json.replicationSpecs).toBeUndefined();
    expect(legacy.headers.get("deprecation")).toBe("Wed, 01 Feb 2023 00:00:00 GMT");
    const v15 = await call(`/api/atlas/v2/groups/${g.id}/clusters/jobs-cluster`, { version: "2023-02-01" });
    expect(v15.json.replicationSpecs[0].numShards).toBe(1);
  });
});

describe("MongoDB Atlas: organizations, projects, clusters, database users", () => {
  it("has the organization, and creates, reads and deletes a project in it (with Atlas's checks)", async () => {
    const orgs = await call("/api/atlas/v2/orgs");
    const orgId = orgIdFor(srv.sandbox.publicKey);
    expect(orgs.json).toMatchObject({ results: [{ id: orgId, name: "Maple Ridge Builders", isDeleted: false }], totalCount: 1 });
    const made = await call("/api/atlas/v2/groups", { method: "POST", json: { name: "maple-ridge-staging", orgId } });
    expect(made.status).toBe(200);
    expect(made.json).toMatchObject({ name: "maple-ridge-staging", orgId, clusterCount: 0, links: [{ rel: "self" }] });
    expect(made.json.id).toMatch(/^[0-9a-f]{24}$/);
    expect(made.json.created).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
    const dup = await call("/api/atlas/v2/groups", { method: "POST", json: { name: "maple-ridge-staging", orgId } });
    expect(dup.status).toBe(409);
    expect(dup.json).toEqual({ detail: 'A group with name "maple-ridge-staging" already exists.', error: 409, errorCode: "GROUP_ALREADY_EXISTS", parameters: ["maple-ridge-staging"], reason: "Conflict" });
    expect((await call("/api/atlas/v2/groups", { method: "POST", json: { name: "no-org" } })).json.errorCode).toBe("MISSING_ATTRIBUTE");
    const inOrg = await call(`/api/atlas/v2/orgs/${orgId}/groups`);
    expect(inOrg.json.totalCount).toBe(2);
    expect((await call(`/api/atlas/v2/groups/${made.json.id}`, { method: "DELETE" })).status).toBe(204);
    const gone = await call(`/api/atlas/v2/groups/${made.json.id}`);
    expect(gone.json).toMatchObject({ error: 404, errorCode: "GROUP_NOT_FOUND", detail: `No group with ID ${made.json.id} exists.`, reason: "Not Found" });
    const g = await project();
    const busy = await call(`/api/atlas/v2/groups/${g.id}`, { method: "DELETE" });
    expect(busy.status).toBe(409);
    expect(busy.json.errorCode).toBe("CANNOT_CLOSE_GROUP_ACTIVE_ATLAS_CLUSTERS");
    expect(sentences()).toContain("Created the Atlas project maple-ridge-staging");
    expect(sentences()).toContain('Couldn\'t create the Atlas project maple-ridge-staging: A group with name "maple-ridge-staging" already exists. (MongoDB Atlas answered 409, GROUP_ALREADY_EXISTS)');
  });

  it("creates a cluster from a 2024-08-05 body, changes its tier, and deletes it", async () => {
    const g = await project();
    const body = { name: "reports", clusterType: "REPLICASET", replicationSpecs: [{ regionConfigs: [{ providerName: "AWS", regionName: "US_WEST_2", priority: 7, electableSpecs: { instanceSize: "M20", nodeCount: 3, diskSizeGB: 20 } }] }] };
    const made = await call(`/api/atlas/v2/groups/${g.id}/clusters`, { method: "POST", json: body });
    expect(made.status).toBe(201);
    expect(made.json).toMatchObject({ name: "reports", stateName: "CREATING", replicationSpecs: [{ regionConfigs: [{ regionName: "US_WEST_2", electableSpecs: { instanceSize: "M20", diskSizeGB: 20 } }] }] });
    expect(sentences()).toContain("Created the cluster reports (M20, AWS US_WEST_2) in maple-ridge-jobs");
    const dup = await call(`/api/atlas/v2/groups/${g.id}/clusters`, { method: "POST", json: body });
    expect(dup.status).toBe(400);
    expect(dup.json.errorCode).toBe("DUPLICATE_CLUSTER_NAME");
    const changed = await call(`/api/atlas/v2/groups/${g.id}/clusters/reports`, { method: "PATCH", json: { replicationSpecs: [{ regionConfigs: [{ providerName: "AWS", regionName: "US_WEST_2", electableSpecs: { instanceSize: "M30" } }] }] } });
    expect(changed.json.replicationSpecs[0].regionConfigs[0].electableSpecs.instanceSize).toBe("M30");
    const list = await call(`/api/atlas/v2/groups/${g.id}/clusters?itemsPerPage=1`);
    expect(list.json.totalCount).toBe(2);
    expect(list.json.results).toHaveLength(1);
    expect(list.json.links.map((l: any) => l.rel)).toEqual(["self", "next"]);
    const nextUrl = new URL(list.json.links[1].href);
    expect(nextUrl.searchParams.get("pageNum")).toBe("2");
    const noCount = await call(`/api/atlas/v2/groups/${g.id}/clusters?includeCount=false`);
    expect(noCount.json.totalCount).toBeUndefined();
    // Deleting a cluster is accepted (202) with the 2023-02-01 version, the newest that endpoint has.
    const del = await call(`/api/atlas/v2/groups/${g.id}/clusters/reports`, { method: "DELETE", version: "2024-08-05" });
    expect(del.status).toBe(202);
    const after = await call(`/api/atlas/v2/groups/${g.id}/clusters/reports`);
    expect(after.json).toMatchObject({ errorCode: "CLUSTER_NOT_FOUND", detail: `No cluster named reports exists in group ${g.id}.` });
  });

  it("creates, reads, changes and deletes a database user, never echoing the password", async () => {
    const g = await project();
    const noPass = await call(`/api/atlas/v2/groups/${g.id}/databaseUsers`, { method: "POST", json: { username: "reporting", databaseName: "admin", groupId: g.id, roles: [{ databaseName: "maple", roleName: "read" }] } });
    expect(noPass.json).toMatchObject({ errorCode: "MISSING_ATTRIBUTE", detail: "The required attribute password was not specified." });
    const made = await call(`/api/atlas/v2/groups/${g.id}/databaseUsers`, { method: "POST", json: { username: "reporting", databaseName: "admin", groupId: g.id, password: "s3cret-Pass-123", roles: [{ databaseName: "maple", roleName: "read" }] } });
    expect(made.status).toBe(201);
    expect(made.json).toMatchObject({ username: "reporting", databaseName: "admin", groupId: g.id, roles: [{ databaseName: "maple", roleName: "read" }], awsIAMType: "NONE", x509Type: "NONE", ldapAuthType: "NONE", oidcAuthType: "NONE" });
    expect(JSON.stringify(made.json)).not.toContain("s3cret");
    expect((await call(`/api/atlas/v2/groups/${g.id}/databaseUsers`, { method: "POST", json: { username: "reporting", databaseName: "admin", password: "x", roles: [{ databaseName: "maple", roleName: "read" }] } })).json.errorCode).toBe("USER_ALREADY_EXISTS");
    const got = await call(`/api/atlas/v2/groups/${g.id}/databaseUsers/admin/reporting`);
    expect(got.json.username).toBe("reporting");
    const patched = await call(`/api/atlas/v2/groups/${g.id}/databaseUsers/admin/reporting`, { method: "PATCH", json: { roles: [{ databaseName: "maple", roleName: "readWrite" }] } });
    expect(patched.json.roles).toEqual([{ databaseName: "maple", roleName: "readWrite" }]);
    const list = await call(`/api/atlas/v2/groups/${g.id}/databaseUsers`);
    expect(list.json.results.map((u: any) => u.username).sort()).toEqual(["jobs-app", "reporting"]);
    expect((await call(`/api/atlas/v2/groups/${g.id}/databaseUsers/admin/reporting`, { method: "DELETE" })).status).toBe(204);
    expect((await call(`/api/atlas/v2/groups/${g.id}/databaseUsers/admin/reporting`)).json.errorCode).toBe("USERNAME_NOT_FOUND");
    expect(sentences()).toContain("Created the database user reporting in maple-ridge-jobs (read@maple)");
  });

  it("lists the seeded databases and collections in the data explorer", async () => {
    const g = await project();
    const dbs = await call(`/api/atlas/v2/groups/${g.id}/clusters/jobs-cluster/databases`);
    expect(dbs.json.results).toEqual([{ databaseName: "maple" }]);
    const cols = await call(`/api/atlas/v2/groups/${g.id}/clusters/jobs-cluster/databases/maple/collections`);
    expect(cols.json.results.map((c: any) => c.collectionName).sort()).toEqual(["crews", "jobs"]);
    expect(sentences()).toContain("Listed 2 collections in maple on jobs-cluster");
  });
});

describe("MongoDB Atlas: the retired Data API", () => {
  const action = (a: string, body: unknown, key: string | null = srv.sandbox.secretKey) =>
    fetch(`${base()}/app/data-abcde/endpoint/data/v1/action/${a}`, { method: "POST", headers: { "content-type": "application/json", ...(key ? { "api-key": key } : {}) }, body: JSON.stringify({ dataSource: "jobs-cluster", database: "maple", collection: "jobs", ...(body as object) }) });

  it("still answers find, insertOne, updateOne and deleteOne with the api-key header, and says it is retired", async () => {
    const found = await action("find", { filter: { status: "scheduled" } });
    expect(found.status).toBe(200);
    expect(found.headers.get("sunset")).toBe("Sun, 30 Sep 2025 00:00:00 GMT");
    expect(((await found.json()) as any).documents.map((d: any) => d.title)).toEqual(["Deck rebuild, 14 Orchard Lane"]);
    const ins = await action("insertOne", { document: { title: "Fence repair, 3 Elm St", status: "quoted", quoteCents: 145_000 } });
    expect(ins.status).toBe(201);
    const id = ((await ins.json()) as any).insertedId;
    expect(id).toMatch(/^[0-9a-f]{24}$/);
    const upd = (await (await action("updateOne", { filter: { _id: id }, update: { $set: { status: "scheduled" } } })).json()) as any;
    expect(upd).toEqual({ matchedCount: 1, modifiedCount: 1 });
    const one = (await (await action("findOne", { filter: { _id: id } })).json()) as any;
    expect(one.document.status).toBe("scheduled");
    expect(((await (await action("deleteOne", { filter: { _id: id } })).json()) as any).deletedCount).toBe(1);
    const s = sentences();
    expect(s).toContain("Found 1 document in maple.jobs on jobs-cluster through the Atlas Data API (retired by MongoDB on September 30, 2025; new code should use a MongoDB driver)");
    expect(s).toContain("Inserted a document into maple.jobs on jobs-cluster through the Atlas Data API (retired by MongoDB on September 30, 2025; new code should use a MongoDB driver)");
    expect(rows().filter((r) => r.path.startsWith("/app/")).every((r) => r.sentence.includes("retired by MongoDB"))).toBe(true);
  });

  it("refuses a missing or wrong api-key, and answers errors in the Data API's own shape", async () => {
    const none = await action("find", {}, null);
    expect(none.status).toBe(401);
    expect(((await none.json()) as any).error_code).toBe("InvalidSession");
    expect((await action("find", {}, "lk_secret_0000000000000000")).status).toBe(401);
    const noCluster = await fetch(`${base()}/app/data-api/v1/action/find`, { method: "POST", headers: { "content-type": "application/json", "api-key": srv.sandbox.secretKey }, body: JSON.stringify({ dataSource: "nope", database: "maple", collection: "jobs" }) });
    expect(noCluster.status).toBe(404);
    expect(await noCluster.json()).toEqual({ error: "Cluster 'nope' not found", error_code: "ClusterNotFound", link: expect.stringContaining("data-api") });
  });
});

describe("MongoDB Atlas: Break things, alerts, and a restart", () => {
  it("Break things answers in Atlas's error shape", async () => {
    srv.core.setBehavior(srv.sandbox.id, "mongodb-atlas", { mode: "errors", errorStatus: 500 });
    try {
      const r = await call("/api/atlas/v2/groups");
      expect(r.status).toBe(500);
      expect(r.json).toEqual({ detail: "Unexpected error.", error: 500, errorCode: "UNEXPECTED_ERROR", parameters: [], reason: "Internal Server Error" });
      srv.core.setBehavior(srv.sandbox.id, "mongodb-atlas", { mode: "errors", errorStatus: 429 });
      const limited = await call("/api/atlas/v2/groups");
      expect(limited.status).toBe(429);
      expect(limited.json).toMatchObject({ error: 429, errorCode: "RATE_LIMITED", reason: "Too Many Requests" });
    } finally {
      srv.core.setBehavior(srv.sandbox.id, "mongodb-atlas", { mode: "normal" });
    }
  });

  it("a cluster alert reaches the webhooks address with X-MMS-Event and a verifiable X-MMS-Signature", async () => {
    const rx = await receiver();
    srv.core.store.setWebhookTarget(srv.sandbox.id, "mongodb-atlas", `${rx.url}/atlas`);
    try {
      const secret = srv.core.store.webhookConfig(srv.sandbox.id, "mongodb-atlas").secret;
      const trigger = atlasApp.triggers!.find((t) => t.id === "cluster-alert")!;
      const out = await srv.core.withLkAsync(srv.sandbox.id, "mongodb-atlas", async (lk) => trigger.run(lk, {}));
      expect(out.message).toBe("An alert opened for jobs-cluster: disk space used is 95.2%. Sent to 1 address.");
      const hit = await waitFor(() => rx.hits[0]);
      expect(hit.headers["x-mms-event"]).toBe("alert.open");
      expect(hit.headers["x-mms-signature"]).toBe(crypto.createHmac("sha1", secret).update(hit.body).digest("base64"));
      expect(JSON.parse(hit.body)).toMatchObject({ eventTypeName: "OUTSIDE_METRIC_THRESHOLD", status: "OPEN", clusterName: "jobs-cluster", metricName: "DISK_PARTITION_SPACE_USED_DATA", currentValue: { number: 95.2, units: "RAW" } });
    } finally {
      srv.core.store.setWebhookTarget(srv.sandbox.id, "mongodb-atlas", null);
      await rx.close();
    }
  });

  it("projects, clusters, users and documents survive a real restart", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lk-atlas-"));
    const first = await startTestServer({ memory: false, dataDir: dir, apps: ["mongodb-atlas"] });
    const k = { pub: first.sandbox.publicKey, sec: first.sandbox.secretKey };
    const at = (s: RunningServer, p: string, init: { method?: string; headers?: Record<string, string>; body?: string } = {}) => digestFetch(`${s.url}/mongodb-atlas${p}`, { ...init, headers: { accept: V("2024-08-05"), "content-type": "application/json", ...init.headers } }, k.pub, k.sec);
    await at(first, "/api/atlas/v2/groups", { method: "POST", body: JSON.stringify({ name: "kept-project", orgId: orgIdFor(k.pub) }) });
    await fetch(`${first.url}/mongodb-atlas/app/data-api/v1/action/insertOne`, { method: "POST", headers: { "content-type": "application/json", "api-key": k.sec }, body: JSON.stringify({ dataSource: "jobs-cluster", database: "maple", collection: "jobs", document: { title: "Survivor job" } }) });
    await first.stop();
    dropEmulators(first.sandbox.id);
    const second = await startTestServer({ memory: false, dataDir: dir, apps: ["mongodb-atlas"] });
    try {
      const groups = (await (await at(second, "/api/atlas/v2/groups")).json()) as any;
      expect(groups.results.map((g: any) => g.name).sort()).toEqual(["kept-project", "maple-ridge-jobs"]);
      const found = (await (await fetch(`${second.url}/mongodb-atlas/app/data-api/v1/action/find`, { method: "POST", headers: { "content-type": "application/json", "api-key": k.sec }, body: JSON.stringify({ dataSource: "jobs-cluster", database: "maple", collection: "jobs", filter: { title: "Survivor job" } }) })).json()) as any;
      expect(found.documents).toHaveLength(1);
    } finally {
      await second.stop();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("the saved state never holds the sandbox's key", () => {
    expect(JSON.stringify(srv.core.store.loadDoc(srv.sandbox.id, "mongodb-atlas"))).not.toContain(srv.sandbox.secretKey);
  });
});
