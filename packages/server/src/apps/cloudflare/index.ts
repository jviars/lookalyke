import type { Context } from "hono";
import { defineApp, DOT, json, lkOf, type FakeApp, type FakeContext, type Lk, type SavedRecordDto } from "../../define-app.js";
import { randomHex } from "../../ids.js";
import { addRecord, bad, changeRecord, CfError, exportZone, parseZoneFile, removeRecord, type CfErrItem } from "./dns.js";
import { describeCloudflare } from "./describe.js";
import { busySpringWeek, SEED_ZONE } from "./seed.js";
import { ACCOUNT_NAME, article, freshState, makeZone, maskKeys, PROXIABLE, recordsOf, recordView, stamp, USER_EMAIL, zoneById, zoneView, type CfRecord, type CfState, type CfZone } from "./state.js";
import { defaultSettings, SETTING_NAMES, validSetting } from "./settings.js";
import { filterRecords, filterZones, paginate, sortRecords, sortZones } from "./query.js";

type S = CfState;

/* ------------------------------------------------------------------ */
/* The envelope: every answer Cloudflare gives has the same wrapper    */
/* ------------------------------------------------------------------ */

const ray = () => `${randomHex(16)}-IAD`;
const cfJson = (body: unknown, status = 200, headers: Record<string, string> = {}) => json(body, status, { "cf-ray": ray(), ...headers });

const ok = (result: unknown, extra: Record<string, unknown> = {}) => cfJson({ result, success: true, errors: [], messages: [], ...extra });
const fail = (status: number, errors: CfErrItem[], headers: Record<string, string> = {}) => cfJson({ result: null, success: false, errors, messages: [] }, status, headers);
const okList = (items: unknown[], info: { page: number; perPage: number; total: number; totalPages: number }) =>
  cfJson({ result: items, success: true, errors: [], messages: [], result_info: { page: info.page, per_page: info.perPage, count: items.length, total_count: info.total, total_pages: info.totalPages } });

/** What the pipeline says for a key that is wrong or missing, in Cloudflare's own words (checked against api.cloudflare.com). */
function authFailure(c: Context): Response {
  const auth = c.req.header("authorization");
  const xkey = c.req.header("x-auth-key");
  const xemail = c.req.header("x-auth-email");
  const verify = new URL(c.req.url).pathname.endsWith("/user/tokens/verify");
  const malformed = (code: number, message: string) => fail(400, [{ code: 6003, message: "Invalid request headers", error_chain: [{ code, message }] }]);
  if (auth !== undefined) {
    const m = /^Bearer\s+([A-Za-z0-9_.-]+)$/.exec(auth.trim());
    if (!m) return malformed(6111, "Invalid format for Authorization header");
    return verify ? fail(401, [{ code: 1000, message: "Invalid API Token" }]) : fail(403, [{ code: 9109, message: "Invalid access token" }]);
  }
  if (xkey !== undefined) {
    if (!/^[A-Za-z0-9_.-]+$/.test(xkey)) return malformed(6103, "Invalid format for X-Auth-Key header");
    if (verify) return fail(400, [{ code: 1001, message: 'Missing "Authorization" header' }]);
    if (!xemail) return fail(403, [{ code: 9106, message: "Missing X-Auth-Email header" }]);
    return fail(403, [{ code: 9103, message: "Unknown X-Auth-Key or X-Auth-Email" }]);
  }
  if (verify) return fail(400, [{ code: 1001, message: 'Missing "Authorization" header' }]);
  return fail(403, [
    { code: 9106, message: "Missing X-Auth-Email header" },
    { code: 9107, message: "Missing X-Auth-Key header" },
  ]);
}

/** The service's answer for everything the pipeline turns away before the fake's own routes. */
function pipelineError(status: number, message: string, c: Context): Response {
  if (/^(No|Invalid) API key/.test(message)) return authFailure(c);
  if (status === 401) return fail(401, [{ code: 1000, message }]);
  if (status === 403) return fail(403, [{ code: 10000, message }]);
  if (status === 404) return fail(404, [{ code: 10404, message }]);
  if (status === 429) return fail(429, [{ code: 971, message }], { "retry-after": "1" });
  if (status === 413) return fail(413, [{ code: 413, message }]);
  return fail(status, [{ code: status, message }]);
}

/* ------------------------------------------------------------------ */
/* Reading a request                                                   */
/* ------------------------------------------------------------------ */

/** The JSON body as an object. Cloudflare answers a body it can't read with 400, not with an empty one. */
async function bodyOf(c: Context): Promise<Record<string, any>> {
  const raw = maskKeys(lkOf(c as FakeContext), await c.req.text());
  if (!raw.trim()) return {};
  try {
    const v = JSON.parse(raw);
    if (v && typeof v === "object" && !Array.isArray(v)) return v;
  } catch {
    /* fall through */
  }
  throw bad(9207, "Request body is invalid.");
}

const ID = /^[0-9a-f]{32}$/;
const routeError = (c: Context) => fail(404, [{ code: 7003, message: `Could not route to ${new URL(c.req.url).pathname}, perhaps your object identifier is invalid?` }]);
/** A zone (or account) the token can't see looks the same as one that doesn't exist: "Authentication error". */
const authError = () => fail(403, [{ code: 10000, message: "Authentication error" }]);

type Handler = (c: FakeContext, lk: Lk<S>) => Response | Promise<Response>;
const guard = (fn: Handler) => async (c: FakeContext): Promise<Response> => {
  try {
    return await fn(c, lkOf<S>(c));
  } catch (e) {
    if (e instanceof CfError) return fail(e.status, e.errors);
    throw e;
  }
};

/** The zone named in the address, or the answer to give instead. */
function withZone(fn: (c: FakeContext, lk: Lk<S>, zone: CfZone) => Response | Promise<Response>): Handler {
  return (c, lk) => {
    const id = c.req.param("zone") ?? "";
    if (!ID.test(id)) return routeError(c);
    const zone = zoneById(lk.state, id);
    return zone ? fn(c, lk, zone) : authError();
  };
}

const sameFile = (u: unknown) => (typeof u === "string" ? u : (u as any)?.url);

/* ------------------------------------------------------------------ */
/* The app                                                             */
/* ------------------------------------------------------------------ */

const V = "/client/v4";

export default defineApp<S>({
  id: "cloudflare",
  name: "Cloudflare",
  path: "/cloudflare",
  category: "Domains and hosting",
  auth: [{ kind: "bearer" }, { kind: "header", name: "x-auth-key" }],
  error: pipelineError,
  state: freshState,
  settings: () => ({ activateNewZones: false }),
  describe: (req) => {
    try {
      return describeCloudflare(req);
    } catch {
      return undefined;
    }
  },

  routes(app: FakeApp) {
    // The Global API Key (X-Auth-Key) goes with an X-Auth-Email, as at Cloudflare.
    app.use("*", async (c, next) => {
      if (!/^Bearer\s+\S/i.test(c.req.header("authorization") ?? "") && !c.req.header("x-auth-email")) return fail(403, [{ code: 9106, message: "Missing X-Auth-Email header" }]);
      await next();
    });

    /* ----- the token, the user, the account ----- */

    app.get(`${V}/user/tokens/verify`, guard((c, lk) => {
      // Only a bearer token can be verified, as at Cloudflare.
      if (!/^Bearer\s+\S/i.test(c.req.header("authorization") ?? "")) return fail(400, [{ code: 1001, message: 'Missing "Authorization" header' }]);
      return cfJson({ result: { id: lk.state.tokenId, status: "active" }, success: true, errors: [], messages: [{ code: 10000, message: "This API Token is valid and active", type: null }] });
    }));

    app.get(`${V}/user`, guard((_c, lk) =>
      ok({
        id: lk.state.userId,
        email: USER_EMAIL,
        first_name: "Dana",
        last_name: "Whitfield",
        username: "dana-whitfield",
        telephone: null,
        country: null,
        zipcode: null,
        created_on: stamp(lk.now() - 400 * 86_400_000),
        modified_on: stamp(lk.now() - 30 * 86_400_000),
        two_factor_authentication_enabled: false,
        two_factor_authentication_locked: false,
        suspended: false,
        organizations: [],
        has_pro_zones: false,
        has_business_zones: false,
        has_enterprise_zones: false,
      }),
    ));

    const accountView = (lk: Lk<S>) => ({
      id: lk.state.accountId,
      name: ACCOUNT_NAME,
      type: "standard",
      // What the API description lists today. `use_account_custom_ns_by_default` and `default_nameservers` moved to
      // the DNS settings endpoints (deprecated here March 2025); an abuse contact that isn't set is left out.
      settings: { enforce_twofactor: false },
      legacy_flags: { enterprise_zone_quota: { maximum: 0, current: 0, available: 0 } },
      created_on: stamp(lk.now() - 400 * 86_400_000),
    });

    app.get(`${V}/accounts`, guard((c, lk) => {
      const name = c.req.query("name");
      const all = !name || ACCOUNT_NAME.toLowerCase().includes(name.toLowerCase().replace(/^contains:/, "")) ? [accountView(lk)] : [];
      const p = paginate(all, c, { perPage: 20, min: 5, max: 50 });
      return okList(p.items, p);
    }));
    app.get(`${V}/accounts/:account`, guard((c, lk) => {
      const id = c.req.param("account") ?? "";
      if (!ID.test(id)) return routeError(c);
      return id === lk.state.accountId ? ok(accountView(lk)) : authError();
    }));

    /* ----- zones ----- */

    app.get(`${V}/zones`, guard((c, lk) => {
      const q = Object.fromEntries(new URL(c.req.url).searchParams);
      const sorted = sortZones(filterZones(lk.state.zones, q), q.order, q.direction);
      const p = paginate(sorted, c, { perPage: 20, min: 5, max: 50 });
      return okList(p.items.map((z) => zoneView(lk.state, z)), p);
    }));

    app.post(`${V}/zones`, guard(async (c, lk) => {
      const b = await bodyOf(c);
      const name = String(b.name ?? "").trim().toLowerCase().replace(/\.$/, "");
      if (!name) throw bad(1049, "Missing required field: name");
      if (!/^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/.test(name) || name.length > 253) throw bad(1049, `${name} is not a valid hostname.`);
      if (b.type !== undefined && !["full", "partial", "secondary", "internal"].includes(b.type)) throw bad(1004, "Invalid zone type: must be full, partial, secondary or internal");
      if (lk.state.zones.some((z) => z.name === name)) throw bad(1061, `${name} already exists`);
      const zone = makeZone(lk.state, name, lk.now(), { status: lk.settings.activateNewZones ? "active" : "pending", type: b.type });
      lk.note({
        sentence: zone.status === "active" ? `Added domain ${name} to Cloudflare (active)` : `Added domain ${name} to Cloudflare, waiting for its nameservers to change`,
        title: "Add domain",
      });
      return ok(zoneView(lk.state, zone));
    }));

    app.get(`${V}/zones/:zone`, guard(withZone((_c, lk, zone) => ok(zoneView(lk.state, zone)))));

    app.patch(`${V}/zones/:zone`, guard(withZone(async (c, lk, zone) => {
      const b = await bodyOf(c);
      if (b.paused !== undefined) {
        if (typeof b.paused !== "boolean") throw bad(1004, "Invalid value for paused: must be true or false");
        zone.paused = b.paused;
      }
      if (b.type !== undefined) {
        if (!["full", "partial", "secondary", "internal"].includes(b.type)) throw bad(1004, "Invalid zone type: must be full, partial, secondary or internal");
        zone.type = b.type;
      }
      zone.modifiedOn = lk.now();
      lk.note({
        sentence: b.paused === true ? `Paused Cloudflare for ${zone.name}` : b.paused === false ? `Resumed Cloudflare for ${zone.name}` : `Changed domain ${zone.name} on Cloudflare`,
        title: "Change domain",
      });
      return ok(zoneView(lk.state, zone));
    })));

    app.delete(`${V}/zones/:zone`, guard(withZone((_c, lk, zone) => {
      const n = recordsOf(lk.state, zone.id).length;
      lk.state.zones.splice(lk.state.zones.indexOf(zone), 1);
      lk.state.records = lk.state.records.filter((r) => r.zoneId !== zone.id);
      lk.state.purges = lk.state.purges.filter((p) => p.zoneId !== zone.id);
      lk.note({ sentence: `Removed domain ${zone.name} from Cloudflare${n ? ` along with its ${n} DNS record${n === 1 ? "" : "s"}` : ""}`, title: "Remove domain" });
      return ok({ id: zone.id });
    })));

    // Recheck the nameservers. The fake is generous: a domain that was waiting becomes active at once.
    app.put(`${V}/zones/:zone/activation_check`, guard(withZone((_c, lk, zone) => {
      if (zone.status === "pending") activate(zone, lk.now());
      lk.note({ sentence: `Asked Cloudflare to recheck the nameservers for ${zone.name}${zone.status === "active" ? ", and it is active" : ""}`, title: "Recheck nameservers" });
      return ok({ id: zone.id });
    })));

    /* ----- DNS records ----- */

    app.get(`${V}/zones/:zone/dns_records`, guard(withZone((c, lk, zone) => {
      const q = Object.fromEntries(new URL(c.req.url).searchParams);
      const sorted = sortRecords(filterRecords(recordsOf(lk.state, zone.id), q), q.order, q.direction);
      const p = paginate(sorted, c, { perPage: 100, min: 1, max: 5_000_000 });
      return okList(p.items.map((r) => recordView(r)), p);
    })));

    app.post(`${V}/zones/:zone/dns_records`, guard(withZone(async (c, lk, zone) => {
      const rec = addRecord(lk.state, zone, await bodyOf(c), lk.now());
      lk.note({ sentence: `Added ${article(rec.type)} ${rec.type} record for ${rec.name}`, title: `Add ${rec.type} record` });
      return ok(recordView(rec));
    })));

    app.post(`${V}/zones/:zone/dns_records/batch`, guard(withZone(async (c, lk, zone) => {
      const b = await bodyOf(c);
      for (const k of ["deletes", "patches", "puts", "posts"]) if (b[k] !== undefined && !Array.isArray(b[k])) throw bad(9207, "Request body is invalid.");
      const before = structuredClone(lk.state.records);
      const out = { deletes: [] as unknown[], patches: [] as unknown[], puts: [] as unknown[], posts: [] as unknown[] };
      const find = (id: unknown) => {
        const r = lk.state.records.find((x) => x.zoneId === zone.id && x.id === id);
        if (!r) throw bad(81044, "Record does not exist.", 404);
        return r;
      };
      try {
        // Always in this order, and all or nothing.
        for (const d of b.deletes ?? []) {
          const r = find(d?.id);
          out.deletes.push(recordView(r));
          removeRecord(lk.state, r);
        }
        for (const p of b.patches ?? []) out.patches.push(recordView(changeRecord(lk.state, zone, find(p?.id), p, "patch", lk.now())));
        for (const p of b.puts ?? []) out.puts.push(recordView(changeRecord(lk.state, zone, find(p?.id), p, "put", lk.now())));
        for (const p of b.posts ?? []) out.posts.push(recordView(addRecord(lk.state, zone, p, lk.now())));
      } catch (e) {
        lk.state.records = before;
        throw e;
      }
      const bits = [["added", out.posts.length], ["changed", out.patches.length + out.puts.length], ["deleted", out.deletes.length]].filter(([, n]) => (n as number) > 0).map(([w, n]) => `${w} ${n}`);
      lk.note({ sentence: `Changed DNS records for ${zone.name} in one batch${bits.length ? ` (${bits.join(", ")})` : ""}`, title: "Batch DNS changes" });
      return ok(out);
    })));

    app.get(`${V}/zones/:zone/dns_records/export`, guard(withZone((_c, lk, zone) =>
      new Response(exportZone(zone, recordsOf(lk.state, zone.id), lk.now()), { status: 200, headers: { "content-type": "text/plain; charset=utf-8", "cf-ray": ray() } }),
    )));

    app.post(`${V}/zones/:zone/dns_records/import`, guard(withZone(async (c, lk, zone) => {
      let form: FormData;
      try {
        form = await c.req.formData();
      } catch {
        throw bad(9207, "Request body is invalid.");
      }
      const file = form.get("file");
      if (file === null) throw bad(9207, "Missing required field: file");
      const text = maskKeys(lk, typeof file === "string" ? file : await (file as File).text());
      const proxied = String(form.get("proxied") ?? "") === "true";
      const { parsed, inputs } = parseZoneFile(text, zone);
      let added = 0;
      for (const input of inputs) {
        try {
          addRecord(lk.state, zone, { ...input, proxied: proxied && PROXIABLE.has(String(input.type)) }, lk.now());
          added++;
        } catch (e) {
          if (!(e instanceof CfError)) throw e;
        }
      }
      lk.note({ sentence: `Imported a zone file into ${zone.name}: ${added} of ${parsed} records added`, title: "Import DNS records" });
      return ok({ recs_added: added, total_records_parsed: parsed });
    })));

    const recordOf = (c: FakeContext, lk: Lk<S>, zone: CfZone): CfRecord => {
      const rid = c.req.param("record") ?? "";
      const rec = ID.test(rid) ? lk.state.records.find((r) => r.zoneId === zone.id && r.id === rid) : undefined;
      if (!rec) throw bad(81044, "Record does not exist.", 404);
      return rec;
    };

    app.get(`${V}/zones/:zone/dns_records/:record`, guard(withZone((c, lk, zone) => ok(recordView(recordOf(c, lk, zone))))));

    for (const method of ["patch", "put"] as const) {
      app[method](`${V}/zones/:zone/dns_records/:record`, guard(withZone(async (c, lk, zone) => {
        const rec = recordOf(c, lk, zone);
        const was = `${rec.type} record for ${rec.name}`;
        changeRecord(lk.state, zone, rec, await bodyOf(c), method, lk.now());
        const now = `${rec.type} record for ${rec.name}`;
        lk.note({ sentence: was === now ? `Changed the ${now} (now ${rec.content})` : `Renamed the ${was} to ${rec.name}`, title: `Change ${rec.type} record` });
        return ok(recordView(rec));
      })));
    }

    app.delete(`${V}/zones/:zone/dns_records/:record`, guard(withZone((c, lk, zone) => {
      const rec = recordOf(c, lk, zone);
      removeRecord(lk.state, rec);
      lk.note({ sentence: `Deleted the ${rec.type} record for ${rec.name}`, title: `Delete ${rec.type} record` });
      return ok({ id: rec.id });
    })));

    /* ----- cache ----- */

    app.post(`${V}/zones/:zone/purge_cache`, guard(withZone(async (c, lk, zone) => {
      const b = await bodyOf(c);
      const kinds = ["purge_everything", "files", "tags", "hosts", "prefixes"].filter((k) => b[k] !== undefined);
      if (!kinds.length) throw bad(1012, 'Request must contain one of "files", "tags", "hosts" or "purge_everything"');
      if (kinds.length > 1 && kinds.includes("purge_everything")) throw bad(1013, 'You can only purge everything on its own; "purge_everything" cannot be combined with other fields');
      for (const k of kinds.filter((k) => k !== "purge_everything")) {
        if (!Array.isArray(b[k]) || !b[k].length || (k !== "files" && b[k].some((x: unknown) => typeof x !== "string")) || (k === "files" && b[k].some((x: unknown) => typeof sameFile(x) !== "string"))) throw bad(1013, `"${k}" must be a non-empty list`);
      }
      if (kinds.includes("purge_everything") && b.purge_everything !== true) throw bad(1013, '"purge_everything" must be true');
      const what = kinds.includes("purge_everything") ? "everything" : kinds.map((k) => `${b[k].length} ${k === "files" ? (b[k].length === 1 ? "URL" : "URLs") : k}`).join(", ");
      const id = randomHex(32);
      lk.state.purges.unshift({ id, zoneId: zone.id, at: lk.now(), what });
      lk.state.purges.length = Math.min(lk.state.purges.length, 50);
      lk.note({ sentence: kinds.includes("purge_everything") ? `Cleared Cloudflare's whole cache for ${zone.name}` : `Cleared ${what} from Cloudflare's cache for ${zone.name}`, title: "Purge cache" });
      return ok({ id });
    })));

    /* ----- zone settings ----- */

    const settingView = (zone: CfZone, name: string) => {
      const set = zone.settings[name];
      return { id: name, value: set ? set.value : defaultSettings[name], editable: true, modified_on: set ? stamp(set.at) : null };
    };

    app.get(`${V}/zones/:zone/settings`, guard(withZone((_c, _lk, zone) => ok(SETTING_NAMES.map((n) => settingView(zone, n))))));

    app.patch(`${V}/zones/:zone/settings`, guard(withZone(async (c, lk, zone) => {
      const b = await bodyOf(c);
      if (!Array.isArray(b.items) || !b.items.length) throw bad(1006, 'Request must contain "items", a list of { id, value }');
      for (const item of b.items) validSetting(String(item?.id), item?.value);
      for (const item of b.items) zone.settings[item.id] = { value: item.value, at: lk.now() };
      lk.note({ sentence: `Changed ${b.items.length} zone settings of ${zone.name} (${b.items.map((i: any) => i.id).join(", ")})`, title: "Change zone settings" });
      return ok(b.items.map((i: any) => settingView(zone, i.id)));
    })));

    app.get(`${V}/zones/:zone/settings/:name`, guard(withZone((c, _lk, zone) => {
      const name = c.req.param("name") ?? "";
      if (!SETTING_NAMES.includes(name)) throw bad(1006, `Unknown zone setting: ${name}`);
      return ok(settingView(zone, name));
    })));

    app.patch(`${V}/zones/:zone/settings/:name`, guard(withZone(async (c, lk, zone) => {
      const name = c.req.param("name") ?? "";
      const b = await bodyOf(c);
      validSetting(name, b.value);
      zone.settings[name] = { value: b.value, at: lk.now() };
      lk.note({ sentence: `Changed the ${name} setting of ${zone.name} to ${typeof b.value === "object" ? JSON.stringify(b.value) : b.value}`, title: "Change zone setting" });
      return ok(settingView(zone, name));
    })));

    // Anything else: Cloudflare's own "no such route".
    app.all("*", () => fail(404, [{ code: 10404, message: "No route for that URI" }]));
  },

  triggers: [
    {
      id: "domain.active",
      label: "A domain's nameservers are updated",
      hint: (lk) => `Cloudflare${DOT}${lk.state.zones.find((z) => z.status === "pending")?.name ?? "no domain is waiting"}`,
      run(lk, params) {
        const wanted = params.domain?.trim().toLowerCase();
        const zone = wanted ? lk.state.zones.find((z) => z.name === wanted) : lk.state.zones.find((z) => z.status === "pending");
        if (!zone) throw new Error(wanted ? `There is no domain called ${wanted} yet.` : "No domain is waiting for its nameservers. Add one with POST /zones and try again.");
        if (zone.status === "active") return { message: `${zone.name} was already active.` };
        activate(zone, lk.now());
        return { message: `${zone.name} is now active on Cloudflare.` };
      },
    },
  ],

  seeds: { "busy-spring-week": busySpringWeek },

  data: {
    collections(lk) {
      const st = lk.state;
      const many = st.zones.length > 1;
      const zones: SavedRecordDto[] = st.zones.map((z) => ({
        id: z.id,
        primary: z.name,
        secondary: `${z.status}${z.paused ? `${DOT}paused` : ""}${DOT}${z.nameServers[0]}`,
        meta: `${recordsOf(st, z.id).length} DNS records`,
        tone: z.status === "active" && !z.paused ? "ok" : "warn",
      }));
      const records: SavedRecordDto[] = st.records.flatMap((r) => {
        const z = zoneById(st, r.zoneId);
        if (!z) return [];
        return [{ id: r.id, primary: `${r.type}${DOT}${r.name}`, secondary: `${r.priority !== undefined && r.type === "MX" ? `${r.priority} ` : ""}${r.content}`, meta: `${r.proxied ? "proxied" : "DNS only"}${DOT}ttl ${r.ttl === 1 ? "auto" : r.ttl}${many ? `${DOT}${z.name}` : ""}`, tone: (r.proxied ? "ok" : "muted") as SavedRecordDto["tone"] }];
      });
      const purges: SavedRecordDto[] = st.purges.map((p) => ({ id: p.id, primary: `Cache purge${DOT}${zoneById(st, p.zoneId)?.name ?? "removed domain"}`, secondary: p.what, meta: new Date(p.at).toISOString().replace("T", " ").replace(/\..*/, ""), tone: "muted" }));
      return [
        { id: "zones", label: "Domains", records: zones },
        { id: "records", label: "DNS records", records },
        { id: "purges", label: "Cache purges", records: purges },
      ];
    },
  },

  notes: [
    "Use the official `cloudflare` SDK with `new Cloudflare({ apiToken: <key>, baseURL: \"<address>/cloudflare/client/v4\" })`. The sandbox's secret key is the API token; the Global API Key style (`X-Auth-Key` with `X-Auth-Email`) works too. `GET /user/tokens/verify` answers an active token.",
    "Answers keep Cloudflare's envelope: { result, success, errors, messages } and, for lists, result_info with page, per_page, count, total_count and total_pages. A missing token answers 403 (9106/9107), a wrong one 403 (9109, or 401 1000 on the verify call), a badly formatted Authorization header 400 (6003). Any token-shaped text counts as well-formed here; the real service also wants 40 characters.",
    "Covered: zones (list with filters, add, read, change, remove, activation check), DNS records (list with filters, add, read, change, overwrite, delete, batch, import and export), cache purge, zone settings, accounts, the user, and the token check. Everything else answers 404 with code 10404.",
    "A zone id Lookalyke doesn't know answers 403 \"Authentication error\" (10000) and an id that isn't 32 letters and numbers answers 404 (7003), as at Cloudflare. A missing record is 404 (81044). A CNAME beside an A, AAAA or CNAME is 400 (81053/81054) and an exact copy of a record 400 (81058). Validation problems are 400 with 1004 and the detail in error_chain; the 9xxx detail codes are close to the real ones but not all verified.",
    "DNS records answer in today's shape: no `zone_id`, `zone_name` or `locked` (Cloudflare removed them in 2024) and an empty `meta`. A PATCH or PUT that would change a record's type is refused with 400, since Cloudflare ended in-place type changes on June 30, 2026; delete and re-create, or send both in one POST /dns_records/batch. Cloudflare's notice gives no error code for this, so the 9002 here is a stand-in.",
    "A new domain starts as pending, like the real one. It becomes active when your app calls PUT /zones/{id}/activation_check (the fake says yes at once), when you press the \"A domain's nameservers are updated\" trigger, or straight away if the activateNewZones setting is on.",
    "Domains sit in the sandbox's single account. Nothing is really served: DNS records, proxying and cache purges are only remembered. Plan, permissions and name servers are made up (two names like `anna.ns.cloudflare.com`). Zone settings keep their values; the list is the common ones.",
  ],
});

function activate(zone: CfZone, now: number) {
  zone.status = "active";
  zone.activatedOn = now;
  zone.modifiedOn = now;
}

/** Kept for the tests: the domain the Busy spring week data holds. */
export { SEED_ZONE };
