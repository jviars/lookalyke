/**
 * Google > Calendar, Drive and Gmail: emulate's Google plugin, mounted through the adapter, ONE emulator instance per
 * sandbox shared by all three parts (so Dana's calendar, Drive and mailbox belong to the same account).
 *
 * What stands between the request and the plugin (this file is the "outside"; calendar.ts, drive.ts and gmail.ts are
 * routes added "inside", next to the plugin's, so they share its store):
 *
 *   1. who is calling: the sandbox's secret key (acts as the default test user) or an access token issued by the fake
 *      sign-in (acts as that user, limited to the scopes the person allowed);
 *   2. do the token's scopes cover this call? (real Google answers 403 insufficient scopes; settings.checkScopes);
 *   3. the call goes to the emulator as that user, with the key and token removed (the plugin never sees them);
 *   4. the answer is described for Activity ("Read 14 events from the office calendar").
 */
import { getGoogleStore, googlePlugin } from "@emulators/google";
import type { ServicePlugin } from "@emulators/core";
import { Hono } from "hono";
import { lkOf, type FakeApp, type FakeContext, type FakeEnv, type Lk } from "../../define-app.js";
import { mountEmulator } from "../../emulate-adapter.js";
import { registerCalendar } from "./calendar.js";
import { describeWorkspace, snapshotOf } from "./describe.js";
import { registerDrive } from "./drive.js";
import { registerGmail } from "./gmail.js";
import { lookupAccess } from "./signin.js";
import { ensureStoreUser, seedBusySpringWeek } from "./seed.js";
import { G, gErr, hasAnyScope, parseJson, partOf, type GoogleState } from "./shared.js";

/* ------------------------------------------------------------------ */
/* The emulator                                                        */
/* ------------------------------------------------------------------ */

const workspacePlugin: ServicePlugin = {
  name: "google",
  rateLimit: false,
  formatError: (err, _c, status) => {
    const message = (err as any)?.message || (status === 404 ? "Not Found" : "Error");
    return gErr(status, message);
  },
  register(app, store, webhooks, baseUrl, tokenMap, options) {
    // Who is calling is decided outside (see `forward`) and handed over in a header only this file sets.
    app.use(async (c: any, next: () => Promise<void>) => {
      const email = c.req.header("x-lk-user");
      if (email) {
        const profile = parseJson(Buffer.from(c.req.header("x-lk-profile") ?? "", "base64url").toString("utf8")) ?? {};
        ensureStoreUser(store, { sub: profile.sub ?? email, email, name: profile.name ?? email, given_name: profile.given_name ?? "", family_name: profile.family_name ?? "", hd: profile.hd ?? null });
        const user = getGoogleStore(store).users.findOneBy("email", email);
        c.set("authUser", { login: email, id: user?.id ?? 1, scopes: ["*"] });
        c.set("authToken", "lookalyke");
        c.set("authScopes", ["*"]);
      }
      await next();
    });
    registerCalendar(app, store);
    registerDrive(app, store);
    registerGmail(app, store);
    googlePlugin.register(app, store, webhooks, baseUrl, tokenMap, options);
  },
};

/* ------------------------------------------------------------------ */
/* Which scopes a call needs                                           */
/* ------------------------------------------------------------------ */

const CAL = ["calendar", "calendar.readonly"];
const MAIL_READ = ["https://mail.google.com/", "gmail.modify", "gmail.readonly"];
const MAIL_WRITE = ["https://mail.google.com/", "gmail.modify"];
const DRIVE_READ = ["drive", "drive.readonly", "drive.file", "drive.metadata", "drive.metadata.readonly"];
const DRIVE_CONTENT = ["drive", "drive.readonly", "drive.file"];
const DRIVE_WRITE = ["drive", "drive.file"];

/** The scopes (any one will do) a call needs, or null for a call nobody guards. */
export function scopesFor(part: string, method: string, path: string, query: URLSearchParams): string[] | null {
  const read = method === "GET" || method === "HEAD";
  if (part === "calendar") {
    if (/\/freeBusy$/.test(path)) return ["calendar", "calendar.readonly", "calendar.freebusy"];
    if (/\/calendarList/.test(path)) return read ? [...CAL, "calendar.calendarlist", "calendar.calendarlist.readonly"] : ["calendar", "calendar.calendarlist"];
    if (/\/events/.test(path)) return read ? [...CAL, "calendar.events", "calendar.events.readonly"] : ["calendar", "calendar.events"];
    return read ? [...CAL, "calendar.calendars", "calendar.calendars.readonly"] : ["calendar", "calendar.calendars"];
  }
  if (part === "drive") {
    if (/\/about$/.test(path)) return [...DRIVE_READ, "drive.appdata"];
    if (!read) return /\/permissions/.test(path) || method === "DELETE" ? ["drive", "drive.file"] : DRIVE_WRITE;
    if (query.get("alt") === "media" || /\/export$/.test(path)) return DRIVE_CONTENT;
    return DRIVE_READ;
  }
  if (part === "gmail") {
    if (/\/settings\//.test(path)) return read ? ["https://mail.google.com/", "gmail.settings.basic", "gmail.modify", "gmail.readonly"] : ["https://mail.google.com/", "gmail.settings.basic"];
    if (/\/messages\/send$/.test(path)) return ["https://mail.google.com/", "gmail.modify", "gmail.compose", "gmail.send"];
    if (/\/drafts/.test(path)) return read ? [...MAIL_READ, "gmail.compose"] : ["https://mail.google.com/", "gmail.modify", "gmail.compose"];
    if (/\/labels/.test(path)) return read ? [...MAIL_READ, "gmail.labels", "gmail.metadata"] : [...MAIL_WRITE, "gmail.labels"];
    if (/\/messages\/batchDelete$/.test(path) || (method === "DELETE" && /\/(messages|threads)\//.test(path))) return ["https://mail.google.com/"];
    if (/\/(modify|trash|untrash|batchModify)$/.test(path) || /\/messages\/(import|insert)$/.test(path) || /\/(watch|stop)$/.test(path)) return MAIL_WRITE;
    if (/\/profile$/.test(path) || /\/history$/.test(path)) return [...MAIL_READ, "gmail.metadata", "gmail.compose", "gmail.send"];
    // Reading a message: the metadata-only scope covers only the headers, not the body or a search.
    const metaOnly = ["metadata", "minimal"].includes(query.get("format") ?? "full") && !query.get("q");
    return metaOnly ? [...MAIL_READ, "gmail.metadata"] : MAIL_READ;
  }
  return null;
}

/* ------------------------------------------------------------------ */
/* Who is calling                                                      */
/* ------------------------------------------------------------------ */

const WWW = "Request had invalid authentication credentials. Expected OAuth 2 access token, login cookie or other valid authentication credential. See https://developers.google.com/identity/sign-in/web/devconsole-project.";

type Caller = { email: string; scope: string[] | null; how: "key" | "token" };

function identify(c: FakeContext, lk: Lk<GoogleState>): Caller | Response {
  const url = new URL(c.req.url);
  const bearer = /^Bearer\s+(.+)$/i.exec(c.req.header("authorization") ?? "")?.[1]?.trim();
  const carried = [bearer, c.req.header("x-goog-api-key"), url.searchParams.get("key"), url.searchParams.get("access_token")].filter((x): x is string => !!x);
  for (const k of carried) {
    if (k === lk.sandbox.secretKey) {
      const users = lk.state.users;
      const u = users.find((x) => x.email === lk.settings.defaultUser) ?? users[0];
      if (u) return { email: u.email, scope: null, how: "key" };
    }
    const rec = lookupAccess(lk, k);
    if (rec) return { email: rec.email, scope: rec.scope, how: "token" };
  }
  const expired = carried.some((k) => lk.state.oauth.access[k]);
  lk.note({ sentence: expired ? "Refused a Google request: the sign-in token has expired or been revoked" : "Refused a Google request: the token is not one this sandbox issued", title: "Refused request", attention: true });
  return gErr(401, WWW, { reason: "authError", status: "UNAUTHENTICATED", details: [{ "@type": "type.googleapis.com/google.rpc.ErrorInfo", reason: expired ? "ACCESS_TOKEN_EXPIRED" : "CREDENTIALS_MISSING", domain: "googleapis.com", metadata: { method: `${c.req.method} ${url.pathname}` } }] });
}

/* ------------------------------------------------------------------ */
/* The mount                                                           */
/* ------------------------------------------------------------------ */

export function workspaceRoutes(app: FakeApp) {
  const inner = new Hono<FakeEnv>();
  mountEmulator(inner, {
    plugin: workspacePlugin,
    baseUrl: (lk) => lk.appUrl,
    seed: (store, _baseUrl, lk) => {
      const s = lk.state as GoogleState;
      for (const u of s.users) ensureStoreUser(store, u);
      if (s.seed?.name === "busy-spring-week") seedBusySpringWeek(store, s.users[0]?.email ?? "dana@example.com", s.seed.at);
    },
  });

  const forward = async (c: FakeContext) => {
    const lk = lkOf<GoogleState>(c);
    const url = new URL(c.req.url);
    const part = partOf(url.pathname) ?? "calendar";

    const who = identify(c, lk);
    if (who instanceof Response) return who;

    if (who.how === "token" && lk.settings.checkScopes !== false && who.scope) {
      const need = scopesFor(part, c.req.method, url.pathname, url.searchParams);
      if (need && !hasAnyScope(who.scope, need)) {
        const have = who.scope.filter((s) => s !== "openid");
        lk.note({ sentence: `Refused ${who.email}: the sign-in token does not allow this (${have.length ? `it allows ${have.map((s) => s.replace(G, "")).join(", ")}` : "it has no Google API scopes"})`, title: "Missing permission", attention: true });
        return gErr(403, "Request had insufficient authentication scopes.", {
          reason: "insufficientPermissions",
          status: "PERMISSION_DENIED",
          details: [{ "@type": "type.googleapis.com/google.rpc.ErrorInfo", reason: "ACCESS_TOKEN_SCOPE_INSUFFICIENT", domain: "googleapis.com", metadata: { service: `${part === "gmail" ? "gmail" : part}.googleapis.com`, method: `${c.req.method} ${url.pathname}` } }],
        });
      }
    }

    const profile = lk.state.users.find((u) => u.email === who.email);
    const headers = new Headers(c.req.raw.headers);
    for (const h of ["authorization", "x-goog-api-key", "x-api-key", "x-lk-user", "x-lk-profile", "x-lk-app-url"]) headers.delete(h);
    headers.set("x-lk-user", who.email);
    if (profile) headers.set("x-lk-profile", Buffer.from(JSON.stringify(profile)).toString("base64url"));
    headers.set("x-lk-app-url", lk.appUrl);
    url.searchParams.delete("key");
    url.searchParams.delete("access_token");
    const hasBody = !["GET", "HEAD"].includes(c.req.method);
    const body = hasBody ? await c.req.arrayBuffer() : undefined;
    const before = snapshotOf(lk);

    const res = await inner.fetch(new Request(url, { method: c.req.method, headers, body }), c.env);

    const ct = res.headers.get("content-type") ?? "";
    const resText = /json/.test(ct) ? await res.clone().text() : null;
    const reqText = body && /json|form|text/.test(c.req.header("content-type") ?? "") ? Buffer.from(body).toString("utf8") : null;
    lk.note(describeWorkspace({ part, method: c.req.method, path: url.pathname, query: url.searchParams, reqBody: parseJson(reqText), status: res.status, resBody: parseJson(resText), lk, email: who.email, before }));
    // Calendar, Drive and Gmail agree on how a refusal looks; an unknown path is Google's 404.
    if (res.status === 404 && !resText) return gErr(404, "Not Found");
    return res;
  };
  for (const p of ["/calendar/*", "/discovery/*", "/drive/*", "/upload/drive/*", "/gmail/*", "/upload/gmail/*"]) app.all(p, forward);
}
