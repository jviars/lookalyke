import mongoatlasPlugin, { getMongoAtlasStore } from "@emulators/mongoatlas";
import { defineApp, json, type Lk, type SignArgs } from "../../define-app.js";
import { dataPanel, hmac, isInternal, mountPlugin, parseJson, same, withBody, type EmulatorParts } from "../kit.js";
import { describeAtlas } from "./describe.js";
import { seedAtlas } from "./seed.js";
import { atlasError, atlasState, challenge, checkDigest, orgIdFor, resolveVersion, serviceAccountIdFor, versionError, versionsFor, type AtlasState } from "./shared.js";
import { clusterView, groupView, orgView, page, userView } from "./shapes.js";
import { atlasTriggers } from "./triggers.js";

const DATA_API_RETIRED = "Sun, 30 Sep 2025 00:00:00 GMT";
const DATA_API_LINK = "https://www.mongodb.com/docs/atlas/app-services/data-api/";

const items = (lk: Lk<any>, k: string): any[] => lk.state?.emulate?.snapshot?.collections?.[`mongoatlas.${k}`]?.items ?? [];
const unauthorized = (stale = false) => atlasError(401, "UNAUTHORIZED", "You are not authorized for this resource.", [], { "www-authenticate": challenge(stale) });
const notFoundResource = (path: string) => atlasError(404, "RESOURCE_NOT_FOUND", `Cannot find resource ${path}.`, [path]);
const missing = (attr: string) => atlasError(400, "MISSING_ATTRIBUTE", `The required attribute ${attr} was not specified.`, [attr]);
const dataApiError = (status: number, code: string, message: string) => json({ error: message, error_code: code, link: DATA_API_LINK }, status, { sunset: DATA_API_RETIRED });

/** Who is calling the Administration API: an API key over HTTP Digest, or a service account's access token. */
function authenticate(req: Request, lk: Lk<AtlasState>, uri: string): Response | null {
  if (isInternal(lk)) return null;
  const header = req.headers.get("authorization") ?? "";
  if (/^Digest\s/i.test(header)) {
    const r = checkDigest(lk, header, req.method, uri);
    return r === "ok" ? null : unauthorized(r === "stale");
  }
  const bearer = /^Bearer\s+(\S+)$/i.exec(header);
  if (bearer && lk.keyKind === "secret") {
    const t = lk.state.saTokens?.[bearer[1]!];
    if (t && t.expiresAt > lk.now()) return null;
  }
  // Anything else (the bare secret key, Basic, the public key without a Digest proof) is not how Atlas is called.
  return unauthorized();
}

/** Service accounts: POST /api/oauth/token with the client id and secret as Basic, grant_type=client_credentials. */
async function serviceToken(req: Request, lk: Lk<AtlasState>): Promise<Response> {
  const basic = /^Basic\s+(.+)$/i.exec(req.headers.get("authorization") ?? "");
  const dec = basic ? Buffer.from(basic[1]!, "base64").toString("utf8") : "";
  const i = dec.indexOf(":");
  const unesc = (s: string) => {
    try {
      return decodeURIComponent(s);
    } catch {
      return s;
    }
  };
  const id = i < 0 ? "" : unesc(dec.slice(0, i));
  const secret = i < 0 ? "" : unesc(dec.slice(i + 1));
  const bad = () => json({ error: "invalid_client", error_description: "Invalid client credentials." }, 401);
  if (id !== serviceAccountIdFor(lk.sandbox.publicKey) || !same(secret, lk.sandbox.secretKey)) return bad();
  const form = new URLSearchParams(await req.text());
  const path = new URL(req.url).pathname;
  if (path === "/api/oauth/revoke") {
    const t = form.get("token") ?? "";
    if (lk.state.saTokens?.[t]) delete lk.state.saTokens[t];
    lk.note({ sentence: "Revoked an Atlas service account access token", title: "Revoke token" });
    return new Response(null, { status: 200 });
  }
  if (form.get("grant_type") !== "client_credentials") return json({ error: "unsupported_grant_type", error_description: "grant_type must be client_credentials." }, 400);
  const now = lk.now();
  const tokens = (lk.state.saTokens ??= {});
  for (const [k, v] of Object.entries(tokens)) if (v.expiresAt <= now) delete tokens[k];
  const token = lk.token();
  tokens[token] = { clientId: id, expiresAt: now + 3600_000 };
  lk.note({ sentence: `Issued an Atlas access token to the service account ${id} (good for one hour)`, title: "Service account token" });
  return json({ access_token: token, expires_in: 3600, token_type: "Bearer" }, 200, { "cache-control": "no-store" });
}

/** The Atlas Data API, which MongoDB retired on September 30, 2025: kept working here for code that still calls it. */
async function dataApi(req: Request, lk: Lk<AtlasState>, run: (r: Request) => Promise<Response>): Promise<Response> {
  const url = new URL(req.url);
  if (!isInternal(lk) && !(req.headers.get("api-key") && same(req.headers.get("api-key")!, lk.sandbox.secretKey))) return dataApiError(401, "InvalidSession", "invalid session: missing or invalid api-key header");
  // Atlas's address was /app/<App ID>/endpoint/data/v1/action/<action>; the plugin answers /app/data-api/v1/action/<action>.
  const m = /^\/app\/([^/]+)\/endpoint\/data\/v1\/action\/([A-Za-z]+)$/.exec(url.pathname) ?? /^\/app\/(data-api)\/v1\/action\/([A-Za-z]+)$/.exec(url.pathname);
  if (!m || req.method !== "POST") return dataApiError(404, "NotFound", `no such Data API action: ${url.pathname}`);
  const action = m[2]!;
  const body = await req.text();
  if (!parseJson(body)) return dataApiError(400, "InvalidParameter", "the request body must be JSON with dataSource, database and collection");
  const inner = new URL(req.url);
  inner.pathname = `/app/data-api/v1/action/${action}`;
  const res = await run(withBody(new Request(inner, { method: "POST", headers: req.headers }), body, { "content-type": "application/json" }));
  const j = parseJson(await res.clone().text());
  lk.note({ part: undefined, title: `Data API ${action}` });
  if (res.status === 404 && !j?.errorCode) return dataApiError(404, "NotFound", `no such Data API action: ${action}`);
  if (res.status >= 400 && j && typeof j === "object") return dataApiError(res.status, String(j.errorCode ?? "InternalServerError"), String(j.detail ?? "error"));
  return new Response(await res.text(), { status: res.status, headers: { "content-type": "application/json", sunset: DATA_API_RETIRED, link: `<${DATA_API_LINK}>; rel="sunset"` } });
}

/** The Administration API: the plugin's answers, checked and shaped the way Atlas's documentation and OpenAPI description say. */
async function admin(req: Request, lk: Lk<AtlasState>, run: (r: Request) => Promise<Response>, version: string): Promise<Response> {
  const url = new URL(req.url);
  const path = url.pathname;
  const method = req.method;
  const app = lk.appUrl;
  const orgId = orgIdFor(lk.sandbox.publicKey);
  const group = (id: string) => items(lk, "projects").find((p) => p.group_id === id);
  const noGroup = (id: string) => atlasError(404, "GROUP_NOT_FOUND", `No group with ID ${id} exists.`, [id]);
  const body = method === "GET" || method === "DELETE" ? "" : await req.clone().text();
  const sent = body ? parseJson(body) : null;
  if (body && (!sent || typeof sent !== "object")) return atlasError(400, "INVALID_JSON", "Received JSON is malformed.");
  const pass = (p = path, b: string | null = body || null) => run(withBody(new Request(new URL(p + url.search, req.url), { method, headers: req.headers }), b, b ? { "content-type": "application/json" } : undefined));
  const plugin = async (p?: string, b?: string | null) => {
    const r = await pass(p, b);
    return { status: r.status, j: parseJson(await r.text()) };
  };
  let m: RegExpExecArray | null;

  /* ----- organizations (the plugin has none: one per sandbox) ----- */
  if (method === "GET" && path === "/api/atlas/v2/orgs") return json(page(app, path, url.searchParams, [orgView(app, orgId, lk.state.orgName)]));
  if ((m = /^\/api\/atlas\/v2\/orgs\/([^/]+)(\/groups)?$/.exec(path)) && method === "GET") {
    if (m[1] !== orgId) return atlasError(404, "ORG_NOT_FOUND", `No organization with ID ${m[1]} exists.`, [m[1]]);
    if (!m[2]) return json(orgView(app, orgId, lk.state.orgName));
    const r = await plugin("/api/atlas/v2/groups");
    return json(page(app, path, url.searchParams, (r.j?.results ?? []).filter((g: any) => g.orgId === orgId).map((g: any) => groupView(app, g))));
  }

  /* ----- projects ----- */
  if (path === "/api/atlas/v2/groups") {
    if (method === "GET") {
      const r = await plugin();
      return json(page(app, path, url.searchParams, (r.j?.results ?? []).map((g: any) => groupView(app, g))));
    }
    if (method === "POST") {
      if (typeof sent?.name !== "string" || !sent.name.trim()) return missing("name");
      if (typeof sent?.orgId !== "string" || !sent.orgId) return missing("orgId");
      if (sent.orgId !== orgId) return atlasError(404, "ORG_NOT_FOUND", `No organization with ID ${sent.orgId} exists.`, [sent.orgId]);
      if (items(lk, "projects").some((p) => p.name === sent.name)) return atlasError(409, "GROUP_ALREADY_EXISTS", `A group with name "${sent.name}" already exists.`, [sent.name]);
      const r = await plugin();
      return r.status === 201 ? json(groupView(app, r.j)) : json(r.j, r.status);
    }
  }
  if ((m = /^\/api\/atlas\/v2\/groups\/([^/]+)$/.exec(path))) {
    const id = m[1]!;
    if (!group(id)) return noGroup(id);
    if (method === "GET") return json(groupView(app, (await plugin()).j));
    if (method === "DELETE") {
      if (items(lk, "clusters").some((c) => c.group_id === id)) return atlasError(409, "CANNOT_CLOSE_GROUP_ACTIVE_ATLAS_CLUSTERS", "There are active clusters in this project.", [id]);
      await plugin();
      return new Response(null, { status: 204 });
    }
  }

  /* ----- clusters ----- */
  if ((m = /^\/api\/atlas\/v2\/groups\/([^/]+)\/clusters(?:\/([^/]+))?$/.exec(path))) {
    const id = m[1]!;
    const name = m[2] ? decodeURIComponent(m[2]) : undefined;
    if (!group(id)) return noGroup(id);
    const noCluster = (n: string) => atlasError(404, "CLUSTER_NOT_FOUND", `No cluster named ${n} exists in group ${id}.`, [n, id]);
    const exists = (n: string) => items(lk, "clusters").some((c) => c.group_id === id && c.name === n);
    if (!name && method === "GET") {
      const r = await plugin();
      return json(page(app, path, url.searchParams, (r.j?.results ?? []).map((c: any) => clusterView(app, c, version))));
    }
    if (name && !exists(name)) return noCluster(name);
    if (!name && method === "POST") {
      if (typeof sent?.name !== "string" || !sent.name.trim()) return missing("name");
      if (!/^[A-Za-z0-9][A-Za-z0-9-]{0,63}$/.test(sent.name)) return atlasError(400, "CLUSTER_NAME_INVALID", `The cluster name ${sent.name} is invalid. The name can only contain ASCII letters, numbers, and hyphens.`, [sent.name]);
      if (exists(sent.name)) return atlasError(400, "DUPLICATE_CLUSTER_NAME", `A cluster named ${sent.name} is already present in group ${id}.`, [sent.name, id]);
      const r = await plugin(undefined, JSON.stringify(toPluginCluster(sent)));
      // Atlas answers a new cluster as CREATING; this fake has it ready (IDLE) on the next read.
      return r.status === 201 ? json(clusterView(app, r.j, version, "CREATING"), 201) : json(r.j, r.status);
    }
    if (name && method === "GET") return json(clusterView(app, (await plugin()).j, version));
    if (name && method === "PATCH") {
      const r = await plugin(undefined, JSON.stringify(toPluginCluster(sent ?? {})));
      return json(clusterView(app, r.j, version, "UPDATING"));
    }
    if (name && method === "DELETE") {
      await plugin();
      return new Response(null, { status: 202 });
    }
  }

  /* ----- database users ----- */
  if ((m = /^\/api\/atlas\/v2\/groups\/([^/]+)\/databaseUsers(?:\/([^/]+)\/([^/]+))?$/.exec(path))) {
    const id = m[1]!;
    if (!group(id)) return noGroup(id);
    if (!m[2] && method === "GET") {
      const r = await plugin();
      return json(page(app, path, url.searchParams, (r.j?.results ?? []).map((u: any) => userView(app, u))));
    }
    if (!m[2] && method === "POST") {
      if (typeof sent?.username !== "string" || !sent.username) return missing("username");
      if (typeof sent?.databaseName !== "string") return missing("databaseName");
      if (sent.databaseName !== "admin") return atlasError(400, "INVALID_ATTRIBUTE", `Invalid attribute databaseName specified: only admin is covered here (SCRAM users). $external users (X.509, LDAP, AWS IAM, OIDC) are not.`, ["databaseName"]);
      if (sent.groupId && sent.groupId !== id) return atlasError(400, "INVALID_ATTRIBUTE", "Invalid attribute groupId specified.", ["groupId"]);
      if (!Array.isArray(sent.roles) || !sent.roles.length) return missing("roles");
      if (sent.roles.some((r: any) => typeof r?.roleName !== "string" || typeof r?.databaseName !== "string")) return atlasError(400, "INVALID_ATTRIBUTE", "Invalid attribute roles specified.", ["roles"]);
      if (typeof sent.password !== "string" || !sent.password) return missing("password");
      if (items(lk, "users").some((u) => u.group_id === id && u.username === sent.username)) return atlasError(409, "USER_ALREADY_EXISTS", `A user with username ${sent.username} already exists.`, [sent.username]);
      const r = await plugin(undefined, JSON.stringify({ username: sent.username, roles: sent.roles }));
      return r.status === 201 ? json(userView(app, { ...r.j, roles: sent.roles }, sent), 201) : json(r.j, r.status);
    }
    if (m[2] && m[3]) {
      const db = decodeURIComponent(m[2]);
      const username = decodeURIComponent(m[3]);
      if (db !== "admin" || !items(lk, "users").some((u) => u.group_id === id && u.username === username)) return atlasError(404, "USERNAME_NOT_FOUND", `No user with username ${username} exists.`, [username]);
      const inner = `/api/atlas/v2/groups/${id}/databaseUsers/admin/${encodeURIComponent(username)}`;
      if (method === "GET") return json(userView(app, (await plugin(inner)).j));
      if (method === "DELETE") {
        await plugin(inner);
        return new Response(null, { status: 204 });
      }
      if (method === "PATCH") {
        const r = await plugin(inner, JSON.stringify({ roles: sent?.roles }));
        return json(userView(app, r.j));
      }
    }
  }

  /* ----- the plugin's data explorer (no Atlas Administration API endpoint has this shape) ----- */
  if ((m = /^\/api\/atlas\/v2\/groups\/([^/]+)\/clusters\/[^/]+\/databases(\/[^/]+\/collections)?$/.exec(path)) && method === "GET") {
    if (!group(m[1]!)) return noGroup(m[1]!);
    const r = await plugin();
    if (r.status !== 200) return json(r.j, r.status);
    return json(page(app, path, url.searchParams, r.j?.results ?? []));
  }

  return notFoundResource(path);
}

/** A 2023-02-01 / 2024-08-05 cluster body (replicationSpecs[].regionConfigs[]) in the plugin's terms (providerSettings). */
function toPluginCluster(b: any): any {
  const rc = b?.replicationSpecs?.[0]?.regionConfigs?.[0];
  const ps = b?.providerSettings ?? {};
  return {
    name: b?.name,
    clusterType: b?.clusterType,
    mongoDBMajorVersion: b?.mongoDBMajorVersion,
    diskSizeGB: b?.diskSizeGB ?? rc?.electableSpecs?.diskSizeGB,
    providerSettings: rc || ps.instanceSizeName || ps.regionName || ps.providerName ? { providerName: rc?.providerName ?? ps.providerName, instanceSizeName: rc?.electableSpecs?.instanceSize ?? ps.instanceSizeName, regionName: rc?.regionName ?? ps.regionName } : undefined,
  };
}

/** What the plugin leaves out: changing a database user's roles. */
function extendUsers({ app, store }: EmulatorParts) {
  const ms = getMongoAtlasStore(store);
  app.patch("/api/atlas/v2/groups/:groupId/databaseUsers/admin/:username", async (c: any) => {
    const u = ms.users.all().find((x) => x.group_id === c.req.param("groupId") && x.username === decodeURIComponent(c.req.param("username")));
    if (!u) return c.json({ error: 404, errorCode: "USERNAME_NOT_FOUND", detail: "not found" }, 404);
    const b = await c.req.json().catch(() => ({}));
    const roles = Array.isArray(b?.roles) ? b.roles.map((r: any) => ({ database_name: r.databaseName, role_name: r.roleName })) : u.roles;
    const next = ms.users.update(u.id, { roles })!;
    return c.json({ username: next.username, groupId: next.group_id, databaseName: "admin", roles: next.roles.map((r) => ({ databaseName: r.database_name, roleName: r.role_name })) });
  });
}

/** Atlas signs an alert webhook with X-MMS-Signature: base64 HMAC-SHA1 of the body, keyed with the webhook secret. */
const signAtlas = ({ secret, body }: SignArgs) => ({ "x-mms-signature": hmac("sha1", secret, body, "base64") });

/**
 * MongoDB Atlas: the Administration API v2 (organizations, projects, clusters, database users) and the retired Data
 * API v1, answered by emulate's mongoatlas plugin and kept per sandbox. Base URL `<address>/mongodb-atlas`.
 *
 * What Lookalyke adds: Atlas's own auth (API keys over HTTP Digest, service-account tokens), resource versions in the
 * Accept header, its error body and paging, the shapes its OpenAPI description gives each resource version, an
 * organization, alert webhooks signed with X-MMS-Signature, and Maple Ridge's project as starting data.
 */
export default defineApp<AtlasState>({
  id: "mongodb-atlas",
  name: "MongoDB Atlas",
  path: "/mongodb-atlas",
  category: "Storage and data",
  // Digest (API keys: username = public key), Bearer (a service account's token), Basic (the token request), api-key (Data API).
  auth: [{ kind: "digest-user" }, { kind: "bearer" }, { kind: "basic-pass" }, { kind: "header", name: "api-key" }],
  // A Digest username is the public key: it gets through to the app, which then checks the response hash (see authenticate).
  publicKeyAllows: () => true,
  error: (status, message, c) => {
    const path = new URL(c.req.url).pathname;
    if (/\/api\/oauth\//.test(path) && status === 401) return json({ error: "invalid_client", error_description: "Invalid client credentials." }, 401);
    if (/\/mongodb-atlas\/app\//.test(path)) return dataApiError(status, status === 401 ? "InvalidSession" : status === 429 ? "TooManyRequests" : status === 404 ? "NotFound" : "InternalServerError", message);
    if (status === 401) return unauthorized();
    if (status === 404) return atlasError(404, "RESOURCE_NOT_FOUND", `Cannot find resource ${path}. ${message}`, [path]);
    if (status === 429) return atlasError(429, "RATE_LIMITED", `Resource ${path} is limited to 100 requests every 1 minutes. ${message}`, [path, 100, 1]);
    if (status === 403) return atlasError(403, "FORBIDDEN", message);
    if (status >= 500) return atlasError(status, "UNEXPECTED_ERROR", "Unexpected error.");
    return atlasError(status, "INVALID_ATTRIBUTE", message);
  },
  state: atlasState,
  sign: signAtlas,
  describe: (req) => {
    const n = describeAtlas(req);
    // Atlas says what went wrong in `detail`; the shared describer looks for `message`.
    const j = req.status >= 400 ? parseJson(req.response) : null;
    if (n?.sentence && typeof j?.detail === "string" && typeof j?.errorCode === "string") n.sentence = n.sentence.replace(/ \(MongoDB Atlas answered (\d+)\)$/, `: ${j.detail} (MongoDB Atlas answered $1, ${j.errorCode})`);
    return n;
  },
  events: ["alert.open", "alert.close"],
  routes(app) {
    mountPlugin(app, {
      plugin: mongoatlasPlugin,
      rateLimit: false,
      seed: (store, _baseUrl, lk) => seedAtlas(store, lk),
      extend: (parts) => extendUsers(parts),
      around: async (req, lk: Lk<AtlasState>, run) => {
        const url = new URL(req.url);
        const path = url.pathname;
        if (path.startsWith("/_emulate/")) return notFoundResource(path);
        if (path.startsWith("/app/")) return dataApi(req, lk, run);
        if (req.method === "POST" && (path === "/api/oauth/token" || path === "/api/oauth/revoke")) return serviceToken(req, lk);
        const refused = authenticate(req, lk, `${lk.app.path}${path}${url.search}`);
        if (refused) return refused;
        if (!path.startsWith("/api/atlas/v2/")) return notFoundResource(path);
        const version = resolveVersion(req.headers.get("accept"), req.method, path);
        if (!version) return versionError();
        // The first call in a fresh sandbox makes the plugin's instance (and its records) before anything reads them.
        if (!lk.state.emulate?.snapshot) await run(new Request(new URL("/api/atlas/v2/groups", req.url), { headers: req.headers }));
        const res = await admin(req, lk, run, version);
        const h = new Headers(res.headers);
        if (res.body && (h.get("content-type") ?? "").includes("json")) h.set("content-type", `application/vnd.atlas.${version}+json;charset=utf-8`);
        const all = versionsFor(req.method, path).filter((v) => v !== "preview");
        const newer = all.find((v) => v > version);
        if (newer && version !== "preview") h.set("deprecation", new Date(`${newer}T00:00:00Z`).toUTCString());
        return new Response(res.body, { status: res.status, headers: h });
      },
    });
    atlasTriggers.attach(app);
  },
  triggers: atlasTriggers.list,
  data: dataPanel([
    { id: "projects", label: "Projects", key: "mongoatlas.projects", map: (p) => ({ id: p.group_id, primary: p.name, secondary: `project ${p.group_id}`, meta: `${p.cluster_count} ${p.cluster_count === 1 ? "cluster" : "clusters"}` }) },
    { id: "clusters", label: "Clusters", key: "mongoatlas.clusters", map: (c, all) => ({ id: c.cluster_id, primary: c.name, secondary: `${c.provider_settings?.instance_size_name} · ${c.provider_settings?.provider_name} ${c.provider_settings?.region_name} · ${all("mongoatlas.projects").find((p) => p.group_id === c.group_id)?.name ?? ""}`, meta: String(c.state).toLowerCase(), tone: c.state === "IDLE" ? "ok" : "warn" }) },
    { id: "users", label: "Database users", key: "mongoatlas.users", map: (u) => ({ id: u.user_id, primary: u.username, secondary: (u.roles ?? []).map((r: any) => `${r.role_name}@${r.database_name}`).join(", "), meta: "admin database" }) },
    { id: "documents", label: "Documents", key: "mongoatlas.documents", limit: 100, map: (d, all) => ({ id: d.doc_id, primary: String(d.data?.title ?? d.data?.name ?? d.doc_id), secondary: `${all("mongoatlas.clusters").find((c) => c.cluster_id === d.cluster_id)?.name ?? ""} · ${d.database}.${d.collection}`, meta: JSON.stringify(d.data).slice(0, 80) }) },
  ]),
  notes: [
    "Base URL `<address>/mongodb-atlas` (the Administration API is under `/api/atlas/v2`). Every request names a resource version: `Accept: application/vnd.atlas.2024-08-05+json` (or any released date; the endpoint answers in its newest version on or before it). A missing Accept header, `*/*`, or a date Atlas never released is 406 INVALID_VERSION_DATE, as on Atlas. The answer's Content-Type names the version that answered; an older one also gets a `Deprecation` header.",
    "API keys: HTTP Digest (`curl --digest -u <public key>:<secret key>`). The sandbox's public key is the API public key and its secret key the private key. The first request gets 401 with `WWW-Authenticate: Digest realm=\"MMS Public API\", domain=\"\", nonce=\"...\", algorithm=MD5, qop=\"auth\", stale=false`; the response hash is checked (MD5 or SHA-256, qop=auth). Nonces are good for five minutes and this process only; an old one gets `stale=true`. The nonce count isn't tracked, so a replayed header within five minutes is accepted.",
    "Service accounts (Atlas's recommended way): `POST /api/oauth/token` with `Authorization: Basic base64(<client id>:<client secret>)` and `grant_type=client_credentials` gives `{ access_token, expires_in: 3600, token_type: \"Bearer\" }`. The client id is `mdb_sa_id_...` (shown in Connect, made from the sandbox's public key); the client secret is the sandbox's secret key (Atlas's start with `mdb_sa_sk_`). Tokens are opaque (`lkt_...`), not JWTs as Atlas's are; `POST /api/oauth/revoke` revokes one.",
    "Covered: organizations (one, Maple Ridge Builders, from `GET /orgs`), projects (groups) list/get/create/delete (create needs `orgId` and answers 200; a project with clusters can't be deleted), clusters list/get/create/update/delete in the 2023-01-01, 2023-02-01 and 2024-08-05 shapes (create answers CREATING, delete 202; both take effect at once), database users list/get/create/update roles/delete (SCRAM users in the admin database). Lists take `pageNum`, `itemsPerPage` (up to 500) and `includeCount`, and answer `links` with self/next/previous and `totalCount`. Errors are Atlas's `{ detail, error, errorCode, parameters, reason }`.",
    "The data explorer endpoints (`GET /api/atlas/v2/groups/{id}/clusters/{name}/databases` and `.../databases/{db}/collections`) come from emulate's plugin; Atlas's Administration API has no such endpoint (its Data Explorer is in the Atlas UI). They list what the Data API wrote.",
    "The Atlas Data API (`/app/<app id>/endpoint/data/v1/action/<action>`, and the plugin's `/app/data-api/v1/action/<action>`): MongoDB retired it on September 30, 2025. It is kept working here (find, findOne, insertOne, insertMany, updateOne, updateMany, deleteOne, deleteMany, aggregate with $match/$sort/$skip/$limit/$project/$count) for code that still calls it, with the sandbox's secret key in the `api-key` header, and every answer carries a `Sunset` header. New code should use a MongoDB driver, which this fake can't serve: drivers speak MongoDB's wire protocol, not HTTP.",
    "Alert webhooks: the trigger \"A cluster alert fires\" sends an alert (Atlas's alert body) to the sandbox's webhooks address with `X-MMS-Event: alert.open` and `X-MMS-Signature` (base64 HMAC-SHA1 of the body, keyed with the sandbox's signing secret, Atlas's Webhook Secret). The Alerts and alert-configuration APIs are not covered.",
    "Not covered: connecting to a cluster (no MongoDB wire protocol), IP access lists, network peering, backups and snapshots, search indexes, invitations and teams, programmatic API key and service account management endpoints, cluster tiers' real limits, $external database users.",
  ],
});
