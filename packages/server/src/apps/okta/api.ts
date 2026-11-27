/**
 * Okta's management API (/api/v1): what the plugin answers, made to behave the way Okta's documentation says.
 *
 *   - who may call: `Authorization: SSWS <api token>` (the sandbox's secret key), or `Bearer <access token>` from the
 *     org authorization server with the `okta.*` scope the call needs (`okta.users.read`, `okta.groups.manage`, ...);
 *     anything else is Okta's E0000011 "Invalid token provided", and a missing scope is E0000006 with
 *     `WWW-Authenticate: Bearer ... error="insufficient_scope"`;
 *   - validation as Okta words it (E0000001 with `errorCauses`), a new user PROVISIONED until it has a password,
 *     every new user in Everyone, users/groups/apps created with 200 (Okta's status for them);
 *   - lists paged with `limit` and `after` and a `Link: <...>; rel="next"` header, filtered with `search`, `filter`
 *     and `q` (see `scim`);
 *   - errors shaped as Okta's (an `oae...` errorId, "Not found: Resource not found: <id> (User)").
 */
import crypto from "node:crypto";
import { getOktaStore } from "@emulators/okta";
import type { Lk } from "../../define-app.js";
import { randomBase62 } from "../../ids.js";
import { currentLk, isInternal, same, withResponseBody, type EmulatorParts } from "../kit.js";
import { captureBefore, emitOkta, eventsAfter } from "./hooks.js";
import { errorId, hasScope, newAppId, oktaError, rateLimitHeaders, requiredScope, type OktaState } from "./shared.js";

const EVERYONE = "00g_everyone";

/* ------------------------------------------------------------------ */
/* Inside the emulator                                                 */
/* ------------------------------------------------------------------ */

/*
 * emulate's router hands a middleware no view of the answer (there is no `c.res`), so the one middleware below runs
 * the rest of the request itself, as a nested call marked with a per-process token that only this file knows, and
 * then reads and changes the answer. All of it happens inside the emulator, so the saved snapshot sees every change.
 */
const INNER = "x-lookalyke-okta-inner";
const INNER_TOKEN = crypto.randomBytes(16).toString("hex");
export const isInner = (c: any) => c.req.header(INNER) === INNER_TOKEN;
export async function downstream(app: any, c: any, path?: string, method?: string): Promise<Response> {
  const h = new Headers(c.req.raw.headers);
  h.set(INNER, INNER_TOKEN);
  const m = method ?? c.req.method;
  const body = path || m === "GET" || m === "HEAD" ? undefined : await c.req.raw.clone().arrayBuffer();
  return app.fetch(new Request(new URL(path ?? c.req.url, c.req.url), { method: m, headers: h, body }));
}

const blank = (field: string) => ({ errorSummary: `${field}: The field cannot be left blank` });
const taken = (field: string) => ({ errorSummary: `${field}: An object with this field already exists in the current organization` });
const failed = (causes: Array<{ errorSummary: string }>) => oktaError(400, "E0000001", `Api validation failed: ${causes[0]!.errorSummary.split(":")[0]}`, causes);
const jsonOf = async (r: Request | Response): Promise<any> => {
  try {
    return await r.clone().json();
  } catch {
    return {};
  }
};
const reply = (body: unknown, status = 200) => new Response(typeof body === "string" ? body : JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

export function extendManagement({ app, store }: EmulatorParts) {
  const os = getOktaStore(store);
  const findUser = (ref: string) => {
    const r = decodeURIComponent(ref);
    return os.users.findOneBy("okta_id", r) ?? os.users.findOneBy("login", r) ?? os.users.findOneBy("email", r);
  };

  /** Who may call /api/v1: the API token as SSWS, or an org-server access token with the scope the call needs. */
  const gate = (c: any, lk: Lk<OktaState>): Response | null => {
    if (isInternal(lk)) return null;
    const header = c.req.header("authorization") ?? "";
    const invalid = () => oktaError(401, "E0000011", "Invalid token provided");
    const ssws = /^SSWS\s+(.+)$/i.exec(header);
    if (ssws) return same(ssws[1]!.trim(), lk.sandbox.secretKey) ? null : invalid();
    const bearer = /^Bearer\s+(.+)$/i.exec(header);
    if (!bearer) return invalid();
    const access = store.getData<Map<string, any>>("okta.oauth.accessTokens")?.get(bearer[1]!.trim());
    // Only an access token from the org authorization server is good for Okta's own API (a custom server's is for your API).
    if (!access || access.authServerId !== "org" || access.expiresAt < Math.floor(Date.now() / 1000)) return invalid();
    const need = requiredScope(c.req.method, c.req.path);
    const granted = String(access.scope ?? "").split(/\s+/).filter(Boolean);
    if (need && !hasScope(granted, need)) {
      return oktaError(403, "E0000006", "You do not have permission to perform the requested action", [], {
        "www-authenticate": `Bearer authorization_uri="${lk.appUrl}/oauth2/v1/authorize", realm="${lk.appUrl}", scope="${need}", error="insufficient_scope", error_description="The access token provided does not contain the required scopes.", resource="${c.req.path}"`,
      });
    }
    return null;
  };

  /** Okta's checks the plugin doesn't make, before the call runs. */
  const precheck = async (c: any, method: string, path: string): Promise<Response | null> => {
    if (method === "POST" && path === "/api/v1/users") {
      const p = (await jsonOf(c.req.raw))?.profile ?? {};
      const causes = ["firstName", "lastName", "email", "login"].filter((f) => typeof p[f] !== "string" || !p[f].trim()).map(blank);
      if (causes.length) return failed(causes);
      if (os.users.findOneBy("login", p.login.trim())) return failed([taken("login")]);
    }
    if (method === "POST" && path === "/api/v1/groups") {
      const body = await jsonOf(c.req.raw);
      const name = typeof body?.profile?.name === "string" ? body.profile.name.trim() : "";
      if (!name) return failed([blank("name")]);
      if (os.groups.findOneBy("name", name)) return failed([taken("name")]);
    }
    if (method === "POST" && path === "/api/v1/apps") {
      const body = await jsonOf(c.req.raw);
      if (typeof body?.signOnMode !== "string" || !body.signOnMode) return failed([blank("signOnMode")]);
      if (typeof body?.label !== "string" || !body.label.trim()) return failed([blank("label")]);
    }
    const life = /^\/api\/v1\/users\/([^/]+)\/lifecycle\/([a-z]+)$/.exec(path);
    if (method === "POST" && life) {
      const u = findUser(life[1]!);
      const op = life[2];
      if (u && op === "suspend" && u.status !== "ACTIVE") return failed([{ errorSummary: "status: Cannot suspend a user that is not active" }]);
      if (u && op === "unsuspend" && u.status !== "SUSPENDED") return failed([{ errorSummary: "status: Cannot unsuspend a user that is not suspended" }]);
      if (u && op === "activate" && u.status === "ACTIVE") return oktaError(403, "E0000016", "Activation failed because the user is already active");
      if (u && op === "reactivate" && u.status !== "PROVISIONED") return oktaError(403, "E0000038", "This operation is not allowed in the user's current status.");
    }
    return null;
  };

  /** Okta's answers where the plugin's differ, after the call ran. */
  const after = async (c: any, method: string, path: string, res: Response): Promise<Response> => {
    const lk = currentLk() as Lk<OktaState>;
    if (method === "POST" && path === "/api/v1/users" && res.status === 201) {
      const made = await jsonOf(res);
      const u = os.users.findOneBy("okta_id", made.id);
      if (!u) return res;
      const sent = await jsonOf(c.req.raw);
      // "activate=true" with no password leaves the user PROVISIONED (they finish activation by setting one); with a password, ACTIVE.
      if (u.status === "ACTIVE" && typeof sent?.credentials?.password?.value !== "string") os.users.update(u.id, { status: "PROVISIONED", status_changed_at: new Date().toISOString() });
      if (os.groups.findOneBy("okta_id", EVERYONE) && !os.groupMemberships.findBy("user_okta_id", u.okta_id).some((m) => m.group_okta_id === EVERYONE)) os.groupMemberships.insert({ group_okta_id: EVERYONE, user_okta_id: u.okta_id });
      return reply(await (await downstream(app, c, `/api/v1/users/${u.okta_id}`, "GET")).text());
    }
    if (method === "POST" && path === "/api/v1/groups" && res.status === 201) return reply(await res.text());
    // A new app gets an id tied to the sandbox (so its client id finds the sandbox), and an OIDC app's client id is its id.
    if (method === "POST" && path === "/api/v1/apps" && res.status === 201) {
      const rec = os.apps.findOneBy("okta_id", (await jsonOf(res)).id);
      if (!rec) return res;
      const id = newAppId(lk.sandbox.publicKey);
      const upd: Record<string, unknown> = { okta_id: id };
      if (rec.sign_on_mode === "OPENID_CONNECT") {
        const oc = (rec.credentials as any)?.oauthClient ?? {};
        upd.credentials = { ...rec.credentials, oauthClient: { autoKeyRotation: true, token_endpoint_auth_method: "client_secret_basic", ...oc, client_id: id } };
      }
      os.apps.update(rec.id, upd);
      return reply(await (await downstream(app, c, `/api/v1/apps/${id}`, "GET")).text());
    }
    const life = /^\/api\/v1\/users\/[^/]+\/lifecycle\/([a-z]+)$/.exec(path);
    if (method === "POST" && life && res.status === 200) {
      const op = life[1];
      const sendEmail = (c.req.query("sendEmail") ?? "true").toLowerCase() !== "false";
      if ((op === "activate" || op === "reactivate") && !sendEmail) {
        const token = randomBase62(20);
        return reply({ activationUrl: `${lk.appUrl}/welcome/${token}`, activationToken: token });
      }
      return reply({});
    }
    return res;
  };

  app.use("/api/v1/*", async (c: any, next: () => Promise<void>) => {
    if (isInner(c)) return next();
    const lk = currentLk() as Lk<OktaState>;
    const method = c.req.method as string;
    const path = c.req.path as string;
    const refused = gate(c, lk) ?? (await precheck(c, method, path));
    if (refused) return refused;
    const before = captureBefore(store, path);
    const res = await after(c, method, path, await downstream(app, c));
    if (res.status < 300 && method !== "GET" && method !== "HEAD") {
      const bearer = /^Bearer\s+(.+)$/i.exec(c.req.header("authorization") ?? "");
      const events = eventsAfter(lk, store, { method, path, token: bearer?.[1]?.trim(), before, body: await jsonOf(res) });
      if (events.length) emitOkta(lk, events);
    }
    return res;
  });

  // Register a public key for private_key_jwt (Okta: POST /api/v1/apps/{appId}/credentials/jwks).
  app.post("/api/v1/apps/:id/credentials/jwks", async (c: any) => {
    const a = os.apps.findOneBy("okta_id", c.req.param("id"));
    if (!a) return oktaError(404, "E0000007", `Not found: Resource not found: ${c.req.param("id")} (AppInstance)`);
    const k = await jsonOf(c.req.raw);
    if (k?.kty !== "RSA" || typeof k.n !== "string" || typeof k.e !== "string") return failed([{ errorSummary: "kty: Only RSA keys (kty, e, n) are accepted here" }]);
    const key = { id: `pks${randomBase62(17)}`, kid: typeof k.kid === "string" ? k.kid : null, kty: "RSA", alg: "RS256", use: "sig", e: k.e, n: k.n, status: k.status === "INACTIVE" ? "INACTIVE" : "ACTIVE", created: new Date().toISOString(), lastUpdated: new Date().toISOString() };
    const settings: any = { ...a.settings };
    settings.oauthClient = { ...settings.oauthClient, jwks: { keys: [...(settings.oauthClient?.jwks?.keys ?? []), key] } };
    const creds: any = { ...a.credentials, oauthClient: { ...(a.credentials as any)?.oauthClient, token_endpoint_auth_method: "private_key_jwt" } };
    os.apps.update(a.id, { settings, credentials: creds });
    return c.json(key);
  });
  app.get("/api/v1/apps/:id/credentials/jwks", (c: any) => {
    const a = os.apps.findOneBy("okta_id", c.req.param("id"));
    if (!a) return oktaError(404, "E0000007", `Not found: Resource not found: ${c.req.param("id")} (AppInstance)`);
    return c.json((a.settings as any)?.oauthClient?.jwks?.keys ?? []);
  });
}

/* ------------------------------------------------------------------ */
/* Outside the emulator: lists, shapes, errors                         */
/* ------------------------------------------------------------------ */

/** The lists Okta pages with `limit` and `after`, with its default and largest page for each. */
const LISTS: Array<{ re: RegExp; paged: boolean; def: number; max: number; kind: "user" | "group" | "app" | "other" }> = [
  { re: /^\/api\/v1\/users$/, paged: true, def: 200, max: 200, kind: "user" },
  { re: /^\/api\/v1\/groups$/, paged: true, def: 10000, max: 10000, kind: "group" },
  { re: /^\/api\/v1\/apps$/, paged: true, def: 20, max: 200, kind: "app" },
  { re: /^\/api\/v1\/authorizationServers$/, paged: true, def: 200, max: 200, kind: "other" },
  { re: /^\/api\/v1\/groups\/[^/]+\/users$/, paged: false, def: 1000, max: 1000, kind: "user" },
  { re: /^\/api\/v1\/users\/[^/]+\/groups$/, paged: false, def: 10000, max: 10000, kind: "group" },
  { re: /^\/api\/v1\/apps\/[^/]+\/users$/, paged: false, def: 50, max: 500, kind: "other" },
  { re: /^\/api\/v1\/eventHooks$/, paged: false, def: 10000, max: 10000, kind: "other" },
];

export async function aroundApi(req: Request, lk: Lk<OktaState>, run: (req: Request) => Promise<Response>): Promise<Response> {
  const url = new URL(req.url);
  const list = req.method === "GET" ? LISTS.find((l) => l.re.test(url.pathname)) : undefined;
  if (!list) return shape(await run(req), url.pathname, req.method);

  // Read the whole list from the plugin, then filter and page it the way Okta does.
  const items: any[] = [];
  let first: Response | null = null;
  for (let page = 1; page < 1000; page++) {
    const inner = new URL(url.toString());
    for (const k of ["limit", "after", "search", "filter", "q", "expand", "sortBy", "sortOrder"]) inner.searchParams.delete(k);
    if (list.paged) {
      inner.searchParams.set("page", String(page));
      inner.searchParams.set("per_page", "100");
    }
    const res = await run(new Request(inner, { headers: req.headers }));
    if (res.status !== 200) return shape(res, url.pathname, req.method);
    first ??= res;
    const got = (await res.json()) as any[];
    items.push(...got);
    if (!list.paged || got.length < 100) break;
  }
  let out = items;
  const q = url.searchParams.get("q");
  if (q) {
    const lc = q.toLowerCase();
    const starts = (v: unknown) => typeof v === "string" && v.toLowerCase().startsWith(lc);
    out = out.filter((x) => (list.kind === "user" ? [x.profile?.firstName, x.profile?.lastName, x.profile?.email] : list.kind === "group" ? [x.profile?.name] : [x.name, x.label]).some(starts));
  }
  for (const k of ["search", "filter"]) {
    const expr = url.searchParams.get(k);
    if (!expr) continue;
    let test: (o: any) => boolean;
    try {
      test = scim(expr);
    } catch (e: any) {
      return oktaError(400, "E0000031", `Invalid search criteria.`, [{ errorSummary: `${k}: ${e?.message ?? "could not be read"}` }]);
    }
    out = out.filter(test);
  }
  if (list.kind === "user") out = out.map(fillUser);
  const max = list.max;
  const limit = Math.min(max, Math.max(1, parseInt(url.searchParams.get("limit") ?? String(list.def), 10) || list.def));
  const after = url.searchParams.get("after");
  if (after) {
    const i = out.findIndex((x) => x.id === after);
    out = i < 0 ? [] : out.slice(i + 1);
  }
  const page = out.slice(0, limit);
  const link = (extra: Record<string, string>) => {
    const u = new URL(`${lk.appUrl}${url.pathname}`);
    for (const [k, v] of url.searchParams) if (k !== "after" && k !== "limit") u.searchParams.set(k, v);
    for (const [k, v] of Object.entries(extra)) u.searchParams.set(k, v);
    return u.toString();
  };
  const links = [`<${link({ limit: String(limit) })}>; rel="self"`];
  if (out.length > limit && page.length) links.push(`<${link({ after: String(page[page.length - 1].id), limit: String(limit) })}>; rel="next"`);
  const h = new Headers({ "content-type": "application/json", link: links.join(", ") });
  for (const [k, v] of Object.entries(rateLimitHeaders(600, 599))) h.set(k, v);
  void first;
  return new Response(JSON.stringify(page), { status: 200, headers: h });
}

/** Okta's user object carries its type and credentials provider; the profile always has its standard keys. */
function fillUser(u: any): any {
  if (!u || typeof u !== "object" || typeof u.id !== "string" || !u.profile) return u;
  const { transitioningToStatus: _t, ...rest } = u;
  return {
    ...rest,
    type: { id: "oty1lookalykedefault" },
    profile: { mobilePhone: null, secondEmail: null, ...u.profile },
    credentials: { ...(u.status === "ACTIVE" ? { password: {} } : {}), emails: [{ value: u.profile.email, status: "VERIFIED", type: "PRIMARY" }], provider: { type: "OKTA", name: "OKTA" } },
  };
}

const TYPES: Record<string, string> = { users: "User", groups: "UserGroup", apps: "AppInstance", authorizationServers: "AuthorizationServer", eventHooks: "EventHook" };

async function shape(res: Response, path: string, method: string): Promise<Response> {
  if (!(res.headers.get("content-type") ?? "").includes("json")) return res;
  let j: any;
  try {
    j = await res.clone().json();
  } catch {
    return res;
  }
  if (res.status >= 400 && j && typeof j === "object" && typeof j.errorCode === "string") {
    const { status: _s, ...body } = j;
    body.errorId = errorId();
    body.errorLink = body.errorCode;
    body.errorCauses ??= [];
    const plugin404 = /^Not found: (user|group|app|authorization server)$/.exec(String(body.errorSummary ?? ""));
    if (res.status === 404 && plugin404) {
      // The plugin says which kind it could not find; Okta also names the id ("Not found: Resource not found: 00u1 (User)").
      const coll = { user: "users", group: "groups", app: "apps", "authorization server": "authorizationServers" }[plugin404[1]!]!;
      const seg = path.split("/").slice(3);
      const at = seg.lastIndexOf(coll);
      const id = at >= 0 ? seg[at + 1] : undefined;
      body.errorSummary = `Not found: Resource not found: ${decodeURIComponent(id ?? "")} (${TYPES[coll]})`;
    }
    if (res.status === 400 && body.errorCode === "E0000001" && !body.errorCauses.length && !/^Api validation failed/.test(body.errorSummary)) {
      body.errorCauses = [{ errorSummary: body.errorSummary }];
      body.errorSummary = "Api validation failed";
    }
    return withResponseBody(res, JSON.stringify(body));
  }
  if (res.status < 300 && /^\/api\/v1\/users(\/[^/]+)?$/.test(path) && !Array.isArray(j)) return withResponseBody(res, JSON.stringify(fillUser(j)));
  void method;
  return res;
}

/* ------------------------------------------------------------------ */
/* Okta's `search` and `filter` expressions (SCIM-style)               */
/* ------------------------------------------------------------------ */

/**
 * `profile.lastName eq "Reyes" and status eq "ACTIVE"`, `profile.login sw "dana"`, `lastUpdated gt "2026-01-01T00:00:00.000Z"`,
 * `type eq "OKTA_GROUP"`, with `and`, `or`, `not` isn't supported, parentheses are. Operators: eq ne gt ge lt le sw ew co pr.
 * String comparisons ignore case, as Okta's search does for profile values.
 */
export function scim(expr: string): (o: any) => boolean {
  const toks = expr.match(/"(?:[^"\\]|\\.)*"|\(|\)|[^\s()]+/g) ?? [];
  let i = 0;
  const peek = () => toks[i]?.toLowerCase();
  const get = (o: any, path: string) => path.split(".").reduce((v, k) => (v && typeof v === "object" ? v[k] : undefined), o);
  const value = (t: string | undefined): unknown => {
    if (t === undefined) throw new Error("a value is missing");
    if (t.startsWith('"')) return JSON.parse(t);
    if (t === "true") return true;
    if (t === "false") return false;
    if (t === "null") return null;
    if (!Number.isNaN(Number(t))) return Number(t);
    throw new Error(`${t} is not a value (put strings in double quotes)`);
  };
  const norm = (v: unknown) => (typeof v === "string" ? v.toLowerCase() : v);
  const primary = (): ((o: any) => boolean) => {
    if (peek() === "(") {
      i++;
      const inner = or();
      if (toks[i++] !== ")") throw new Error("a parenthesis is not closed");
      return inner;
    }
    const attr = toks[i++];
    const op = toks[i++]?.toLowerCase();
    if (!attr || !op) throw new Error("the expression ended early");
    if (op === "pr") return (o) => get(o, attr) !== undefined && get(o, attr) !== null;
    const want = norm(value(toks[i++]));
    const cmp: Record<string, (a: any) => boolean> = {
      eq: (a) => norm(a) === want,
      ne: (a) => norm(a) !== want,
      gt: (a) => a !== undefined && a !== null && norm(a)! > (want as any),
      ge: (a) => a !== undefined && a !== null && norm(a)! >= (want as any),
      lt: (a) => a !== undefined && a !== null && norm(a)! < (want as any),
      le: (a) => a !== undefined && a !== null && norm(a)! <= (want as any),
      sw: (a) => typeof a === "string" && a.toLowerCase().startsWith(String(want)),
      ew: (a) => typeof a === "string" && a.toLowerCase().endsWith(String(want)),
      co: (a) => typeof a === "string" && a.toLowerCase().includes(String(want)),
    };
    const f = cmp[op];
    if (!f) throw new Error(`${op} is not an operator Okta knows`);
    return (o) => {
      const v = get(o, attr);
      return Array.isArray(v) ? v.some(f) : f(v);
    };
  };
  const and = () => {
    let left = primary();
    while (peek() === "and") {
      i++;
      const l = left;
      const r = primary();
      left = (o) => l(o) && r(o);
    }
    return left;
  };
  const or = (): ((o: any) => boolean) => {
    let left = and();
    while (peek() === "or") {
      i++;
      const l = left;
      const r = and();
      left = (o) => l(o) || r(o);
    }
    return left;
  };
  const f = or();
  if (i < toks.length) throw new Error(`unexpected "${toks[i]}"`);
  return f;
}
