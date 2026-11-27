/**
 * The Graph API's shared pieces: its error body, the headers every answer carries, how a request's parameters arrive
 * (query, form, JSON or multipart), who the access token says you are, `fields=` (with a little field expansion), and
 * the `{ data, paging: { cursors } }` list envelope.
 *
 * Error bodies, codes and messages were checked against graph.facebook.com for the cases that need no login.
 */
import { json, readBody, type FakeContext, type Lk, type Note } from "../../define-app.js";
import { randomBase62 } from "../../ids.js";
import { redactString } from "../../redact.js";
import { appIdOf, GRAPH_VERSION, GRAPH_VERSIONS, LATEST_GRAPH_VERSION, type MetaState, type PageRec, type TokenRec } from "./state.js";

/* ---------------------------------------------------------------------------------------------------------------- */
/* errors and headers                                                                                               */
/* ---------------------------------------------------------------------------------------------------------------- */

export interface GraphErrorOpts {
  type?: string;
  code: number;
  subcode?: number;
  transient?: boolean;
  userTitle?: string;
  userMsg?: string;
}

const fbtrace = () => `A${randomBase62(22)}`;
const asked = (path: string) => /^\/(v\d+\.\d+)(\/|$)/.exec(path)?.[1];
/**
 * The version a request is answered as (the `facebook-api-version` header): the one in the URL when Graph still
 * serves it, otherwise the oldest usable one (no version, or an expired one such as /v19.0/).
 */
export const versionOf = (path: string) => {
  const v = asked(path);
  return v && GRAPH_VERSIONS.includes(v) ? v : GRAPH_VERSION;
};
/** A version Graph has never had (/v28.0/ today, /v21.5/): it answers 400 "Unknown path components", not a default. */
export const unknownVersion = (path: string) => {
  const v = asked(path);
  return !!v && !GRAPH_VERSIONS.includes(v) && (Number(v.slice(1)) > Number(LATEST_GRAPH_VERSION.slice(1)) || !/^v\d+\.0$/.test(v) && Number(v.slice(1)) > Number(GRAPH_VERSION.slice(1)));
};
const VERSION_PREFIX = /^\/v\d+\.\d+(?=\/|$)/;
/** The path without its version: `/v27.0/me/accounts` -> `/me/accounts`. */
export const unversioned = (path: string) => path.replace(VERSION_PREFIX, "") || "/";

/** The headers Graph puts on every answer. `x-app-usage` is a made-up, low, jittering percentage. */
export function graphHeaders(version = GRAPH_VERSION): Record<string, string> {
  const n = () => 1 + Math.floor(Math.random() * 3);
  return {
    "content-type": "application/json; charset=UTF-8",
    "cache-control": "private, no-cache, no-store, must-revalidate",
    pragma: "no-cache",
    "facebook-api-version": version,
    "x-fb-trace-id": randomBase62(11),
    "x-fb-request-id": fbtrace(),
    "x-fb-rev": "1056350660",
    "x-app-usage": JSON.stringify({ call_count: n(), total_cputime: n(), total_time: n() }),
  };
}

/** `{ error: { message, type, code, error_subcode?, fbtrace_id } }`, the one error body Graph sends. */
export function graphError(status: number, message: string, o: GraphErrorOpts, version = GRAPH_VERSION): Response {
  const error: Record<string, unknown> = { message, type: o.type ?? "OAuthException", code: o.code };
  if (o.subcode !== undefined) error.error_subcode = o.subcode;
  if (o.transient !== undefined) error.is_transient = o.transient;
  if (o.userTitle) error.error_user_title = o.userTitle;
  if (o.userMsg) error.error_user_msg = o.userMsg;
  error.fbtrace_id = fbtrace();
  return json({ error }, status, graphHeaders(version));
}

/** A parameter is missing or wrong: HTTP 400, code 100. */
export const invalidParam = (message: string, version?: string) => graphError(400, message.startsWith("(#") ? message : `(#100) ${message}`, { code: 100 }, version);
export const missingParam = (name: string, version?: string) => invalidParam(`The parameter ${name} is required`, version);

/** "Unsupported get request. Object with ID '123' does not exist, ..." (code 100, subcode 33). */
export function unsupported(verb: string, id: string, version?: string): Response {
  return graphError(
    400,
    `Unsupported ${verb} request. Object with ID '${id}' does not exist, cannot be loaded due to missing permissions, or does not support this operation. Please read the Graph API documentation at https://developers.facebook.com/docs/graph-api`,
    { type: "GraphMethodException", code: 100, subcode: 33 },
    version,
  );
}

export const noField = (field: string, nodeType: string, version?: string) => invalidParam(`Tried accessing nonexisting field (${field}) on node type (${nodeType})`, version);

/** A page token (or anything narrower) used on something it can't act on. */
export const permissionError = (version?: string) => graphError(403, "(#200) Permissions error", { code: 200 }, version);

/**
 * What the pipeline answers with for a missing or unknown key, a turned-off app, and Break things' Errors mode.
 * Graph answers 400 for a bad token and its own codes for the rest.
 */
export function pipelineError(status: number, message: string, path = "", clientId?: string | null): Response {
  const v = versionOf(path);
  const bare = unversioned(path);
  // Graph looks at the version before the token: one that doesn't exist is "Unknown path components" either way.
  if (status === 401 && unknownVersion(path)) return graphError(400, `Unknown path components: ${bare}`, { code: 2500 }, v);
  if (status === 401) {
    // a token exchange asks about the app, not an access token
    if (/^\/oauth\/access_token\/?$/.test(bare)) return clientId ? graphError(400, "Invalid Client ID", { code: 101 }, v) : graphError(400, "Missing client_id parameter.", { code: 101 }, v);
    if (/^No API key/i.test(message)) {
      if (isDebugToken(bare)) return debugTokenNeedsToken(v);
      return bare === "/me"
        ? graphError(400, "An active access token must be used to query information about the current user.", { code: 2500 }, v)
        : graphError(400, "An access token is required to request this resource.", { code: 104 }, v);
    }
    return graphError(400, "Invalid OAuth access token - Cannot parse access token", { code: 190 }, v);
  }
  if (status === 403) return permissionError(v);
  if (status === 404) return graphError(404, message, { type: "GraphMethodException", code: 100, subcode: 33 }, v);
  if (status === 429) return graphError(429, "(#4) Application request limit reached", { code: 4, transient: true, userTitle: "Calls to this api have exceeded the rate limit.", userMsg: "Too many calls were made. Try again later." }, v);
  if (status >= 500) return graphError(status, "An unexpected error has occurred. Please retry your request later.", { code: 2, transient: true }, v);
  return graphError(status, message, { code: 1 }, v);
}

/* ---------------------------------------------------------------------------------------------------------------- */
/* a request's parameters                                                                                           */
/* ---------------------------------------------------------------------------------------------------------------- */

export type Params = Record<string, any>;
const cache = new WeakMap<Request, Promise<Params>>();

/**
 * Everything the caller sent, query string and body together (Graph takes either): JSON, form fields, or multipart
 * (a photo upload's `source` is a File). Read once per request.
 */
export function paramsOf(c: FakeContext): Promise<Params> {
  const hit = cache.get(c.req.raw);
  if (hit) return hit;
  const p = (async () => {
    const out: Params = {};
    for (const [k, v] of new URL(c.req.url).searchParams) out[k] = v;
    if (c.req.method === "GET" || c.req.method === "HEAD") return out;
    const ct = (c.req.header("content-type") ?? "").toLowerCase();
    let body: Record<string, any> = {};
    try {
      body = ct.includes("multipart/form-data") ? ((await c.req.parseBody()) as Record<string, any>) : await readBody(c);
    } catch {
      body = {};
    }
    return { ...out, ...body };
  })();
  cache.set(c.req.raw, p);
  return p;
}

/** A parameter as text (a comma list may also have been sent as a JSON array). */
export const text = (p: Params, name: string): string | undefined => {
  const v = p[name];
  if (v === undefined || v === null) return undefined;
  return typeof v === "string" ? v : Array.isArray(v) ? v.join(",") : typeof v === "object" ? undefined : String(v);
};
export const truthy = (v: unknown, dflt = true) => (v === undefined || v === null || v === "" ? dflt : !(v === false || v === "false" || v === "0" || v === 0));

/* ---------------------------------------------------------------------------------------------------------------- */
/* who is asking                                                                                                    */
/* ---------------------------------------------------------------------------------------------------------------- */

/** The sandbox's secret key (or an app token) can do anything; a page token only its own page; a user token what Dana can. */
export type Actor = { kind: "root" } | { kind: "user"; token: TokenRec } | { kind: "page"; pageId: string; token: TokenRec };

/** The access token a request carried: Authorization: Bearer, `?access_token=`, or an `access_token` form field. */
export function tokenOf(c: FakeContext, p: Params): string | null {
  const auth = c.req.header("authorization") ?? "";
  const bearer = /^(?:Bearer|OAuth)\s+(.+)$/i.exec(auth);
  if (bearer) return bearer[1]!.trim();
  const t = text(p, "access_token");
  return t ?? null;
}

export const isDebugToken = (barePath: string) => /^\/debug_token\/?$/.test(barePath);
/** GET /debug_token with no access token of its own, word for word as graph.facebook.com answers it. */
export const debugTokenNeedsToken = (version?: string) => graphError(400, "(#100) You must provide an app access token, or a user access token that is an owner or developer of the app", { code: 100 }, version);

/**
 * Who a token says you are, or Graph's code 190 with the subcode that says why not
 * (developers.facebook.com/docs/graph-api/guides/error-handling: 458 "App Not Installed", 463 "Expired",
 * 467 "Invalid Access Token"; 460 is "Password Changed", which never happens here).
 */
export function whoAsks(lk: Lk<MetaState>, token: string | null, version: string): Actor | Response {
  if (!token) return graphError(400, "An access token is required to request this resource.", { code: 104 }, version);
  if (token === lk.sandbox.secretKey) return { kind: "root" };
  const rec = lk.state.tokens[token];
  if (rec?.revokedAt) {
    // The person removed the app (DELETE /{user-id}/permissions). The subcode is from Meta's table; the sentence is
    // the one developers report with it and is not printed in Meta's docs.
    return graphError(400, `Error validating access token: The user has not authorized application ${appIdOf(lk)}.`, { code: 190, subcode: 458 }, version);
  }
  if (!rec) {
    return /lkt_/.test(token)
      ? graphError(400, "Error validating access token: The session is invalid because the user logged out.", { code: 190, subcode: 467 }, version)
      : graphError(400, "Invalid OAuth access token - Cannot parse access token", { code: 190 }, version);
  }
  if (rec.expiresAt && rec.expiresAt <= lk.now()) {
    const when = new Date(rec.expiresAt).toUTCString();
    return graphError(400, `Error validating access token: Session has expired on ${when}. The current time is ${new Date(lk.now()).toUTCString()}.`, { code: 190, subcode: 463 }, version);
  }
  if (rec.kind === "app") return { kind: "root" };
  return rec.kind === "page" ? { kind: "page", pageId: rec.pageId!, token: rec } : { kind: "user", token: rec };
}

/** The page this actor can see under that id, if any. */
export function pageFor(st: MetaState, actor: Actor, id: string): PageRec | undefined {
  const page = st.pages.find((p) => p.id === id);
  if (!page) return undefined;
  return actor.kind === "page" && actor.pageId !== page.id ? undefined : page;
}

/** A page token may act only on its own page's things. True when this actor may touch something that belongs to `pageId`. */
export const mayActOn = (actor: Actor, pageId: string) => actor.kind !== "page" || actor.pageId === pageId;

/* ---------------------------------------------------------------------------------------------------------------- */
/* fields=, and a little field expansion (comments.limit(2).summary(true){message})                                  */
/* ---------------------------------------------------------------------------------------------------------------- */

export interface FieldSpec {
  name: string;
  mods: Record<string, string>;
  sub: string | null;
}

/** Splits at commas that are not inside (...) or {...}. */
function splitTop(raw: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let cur = "";
  for (const ch of raw) {
    if (ch === "(" || ch === "{") depth++;
    if (ch === ")" || ch === "}") depth--;
    if (ch === "," && depth === 0) {
      if (cur.trim()) out.push(cur.trim());
      cur = "";
    } else cur += ch;
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}

export function parseFields(raw: string): FieldSpec[] {
  return splitTop(raw).map((piece) => {
    const m = /^([A-Za-z_][\w]*)/.exec(piece);
    const name = m?.[1] ?? piece;
    let rest = piece.slice(name.length);
    const mods: Record<string, string> = {};
    let sub: string | null = null;
    while (rest) {
      if (rest.startsWith(".")) {
        const mm = /^\.([A-Za-z_]\w*)/.exec(rest);
        if (!mm) break;
        rest = rest.slice(mm[0].length);
        if (rest.startsWith("(")) {
          let depth = 0;
          let i = 0;
          for (; i < rest.length; i++) {
            if (rest[i] === "(") depth++;
            if (rest[i] === ")" && --depth === 0) break;
          }
          mods[mm[1]!] = rest.slice(1, i);
          rest = rest.slice(i + 1);
        } else mods[mm[1]!] = "";
      } else if (rest.startsWith("{")) {
        sub = rest.slice(1, rest.lastIndexOf("}") >= 0 ? rest.lastIndexOf("}") : undefined);
        rest = "";
      } else break;
    }
    return { name, mods, sub };
  });
}

/** Thrown from inside a field (a bad sub-field) to answer the whole request with that error. */
export class GraphFail extends Error {
  constructor(public res: Response) {
    super("graph error");
  }
}

export type Getters = Record<string, (spec: FieldSpec) => unknown>;

/**
 * Builds a node's JSON: the fields asked for, in that order, then `id` (Graph always adds it). With no `fields=` you get
 * the node's default fields. A field the node doesn't have is Graph's "Tried accessing nonexisting field".
 */
export function project(getters: Getters, defaults: string[], raw: string | null | undefined, nodeType: string, version: string): Record<string, unknown> {
  const specs = raw && raw.trim() ? parseFields(raw) : defaults.map((name) => ({ name, mods: {}, sub: null }));
  const out: Record<string, unknown> = {};
  for (const spec of specs) {
    const get = getters[spec.name];
    if (!get) throw new GraphFail(noField(spec.name, nodeType, version));
    out[spec.name] = get(spec);
  }
  if (getters.id && !("id" in out)) out.id = getters.id({ name: "id", mods: {}, sub: null });
  return out;
}

/* ---------------------------------------------------------------------------------------------------------------- */
/* lists                                                                                                            */
/* ---------------------------------------------------------------------------------------------------------------- */

const cursorOf = (i: number) => Buffer.from(`lk:${i}`).toString("base64url");
const indexOf = (cursor: string | undefined): number | null => {
  if (!cursor) return null;
  const m = /^lk:(\d+)$/.exec(Buffer.from(cursor, "base64url").toString("utf8"));
  return m ? Number(m[1]) : null;
};

/** What a list needs to know about the request that asked for it. */
export interface ListCtx {
  lk: Lk<any>;
  /** The request's path, as the app sees it (`/v19.0/123/feed`). */
  path: string;
  params: Params;
  /** Put access_token in `paging.next` only if the caller sent it in the query (Graph repeats it). */
  token: string | null;
}

/** `{ data, paging: { cursors: { before, after }, next?, previous? } }`, 25 to a page, `limit`, `after`, `before`. */
export function paginate<T>(ctx: ListCtx, items: T[], format: (x: T) => unknown, extra: Record<string, unknown> = {}, dflt = 25): Record<string, unknown> {
  const n = Number(text(ctx.params, "limit"));
  const limit = Number.isInteger(n) && n >= 0 ? Math.min(n, 100) : dflt;
  const after = indexOf(text(ctx.params, "after"));
  const before = indexOf(text(ctx.params, "before"));
  let start = 0;
  if (after !== null) start = after + 1;
  else if (before !== null) start = Math.max(0, before - limit);
  const page = items.slice(start, start + limit);
  const out: Record<string, unknown> = { data: page.map(format), ...extra };
  if (page.length) {
    const paging: Record<string, unknown> = { cursors: { before: cursorOf(start), after: cursorOf(start + page.length - 1) } };
    const link = (key: "after" | "before", i: number) => {
      const q = new URLSearchParams();
      const fromQuery = typeof ctx.params.access_token === "string" && ctx.token === ctx.params.access_token;
      if (fromQuery) q.set("access_token", ctx.token!);
      for (const k of ["fields", "limit", "summary", "filter", "order", "type"]) if (ctx.params[k] !== undefined) q.set(k, String(ctx.params[k]));
      q.set(key, cursorOf(i));
      return `${ctx.lk.appUrl}${ctx.path}?${q.toString()}`;
    };
    if (start + page.length < items.length) paging.next = link("after", start + page.length - 1);
    if (start > 0) paging.previous = link("before", start);
    out.paging = paging;
  }
  return out;
}

/* ---------------------------------------------------------------------------------------------------------------- */
/* dates and pictures                                                                                               */
/* ---------------------------------------------------------------------------------------------------------------- */

/** "2024-03-12T16:03:41+0000", the way Graph writes a time. */
export const gtime = (ms: number) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, "+0000");
export const unix = (ms: number) => Math.floor(ms / 1000);

const AVATAR = `data:image/svg+xml;utf8,${encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="50" height="50"><rect width="50" height="50" fill="#d9d3c5"/><circle cx="25" cy="19" r="9" fill="#8a867d"/><ellipse cx="25" cy="46" rx="16" ry="14" fill="#8a867d"/></svg>')}`;
/** A picture node. There is no photo to show, so it is a silhouette (a small data: image), flagged as one. */
export const silhouette = (size = 50) => ({ data: { height: size, is_silhouette: true, url: AVATAR, width: size } });
/** A 1x1 placeholder for an uploaded photo, whose bytes are not kept. */
export const PLACEHOLDER_IMAGE = "data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7";

export const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/**
 * `lk.note` for Activity, with the sandbox's own keys blanked out of what is written: a post, a caption or a callback
 * address the caller typed goes into a sentence, and a key pasted there by mistake must not reach the dashboard.
 */
export function say(lk: Lk<any>, n: Note): void {
  const secrets = [lk.sandbox.secretKey, lk.sandbox.publicKey, lk.webhookSecret()];
  const clean = (t: string | undefined) => (t === undefined ? t : redactString(t, secrets));
  lk.note({ ...n, sentence: clean(n.sentence), title: clean(n.title), ...(n.why ? { why: { ...n.why, text: clean(n.why.text)! } } : {}) });
}
