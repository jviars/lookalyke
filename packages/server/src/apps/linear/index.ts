import linearPlugin, { getLinearStore } from "@emulators/linear";
import type { Context } from "hono";
import { defineApp, json, type Lk } from "../../define-app.js";
import { emulateState } from "../../emulate-adapter.js";
import { dataPanel, foldBasicClient, mountPlugin, parseJson, withBody, withResponseBody } from "../kit.js";
import { describeLinear, LINEAR_EVENTS, operationOf } from "./describe.js";
import { captureWebhooks, giveWebhooksSecrets, pruneDeliveries, rememberArchive, restampLinear, signLinear } from "./hooks.js";
import { extendOAuth, invalidClient, linearOpen, oauthError, revokeRequest, tokenAnswer, tokenRequestProblem, TOKEN_NOT_FOUND, TOKEN_UNREADABLE } from "./oauth.js";
import { listLeft, prune, rootArgument, schemaOf } from "./prune.js";
import { busySpringWeek, DEFAULT_USER, tidySeed } from "./seed.js";
import { linearTriggers } from "./triggers.js";

const state = () => ({ ...emulateState(), seed: null as string | null });
export type LinearState = ReturnType<typeof state>;

/**
 * What Linear puts in `extensions` for each kind of failure. The `type` is what `@linear/sdk` picks its error class
 * by ("authentication error", "invalid input", "ratelimited", "internal error"...: the `errorMap` in the SDK's
 * error.ts). The codes for a bad key, a document that does not parse and one that does not validate are the ones
 * api.linear.app answers with (AUTHENTICATION_ERROR, GRAPHQL_PARSE_FAILED, GRAPHQL_VALIDATION_FAILED).
 */
function extensionsFor(status: number, message: string, validation = false): Record<string, unknown> {
  let type = "invalid input";
  let code = "INVALID_INPUT";
  if (validation) [type, code] = ["graphql error", /^Syntax Error\b/.test(message) ? "GRAPHQL_PARSE_FAILED" : "GRAPHQL_VALIDATION_FAILED"];
  else if (status === 401 || /authenticat|token (has been )?(revoked|expired)/i.test(message)) [type, code] = ["authentication error", "AUTHENTICATION_ERROR"];
  else if (status === 403 || /scope|forbidden|permission/i.test(message)) [type, code] = ["forbidden", "FORBIDDEN"];
  else if (status === 429) [type, code] = ["ratelimited", "RATELIMITED"];
  else if (status >= 500) [type, code] = ["internal error", "INTERNAL_SERVER_ERROR"];
  return { type, code, statusCode: status, userError: status < 500, userPresentableMessage: message };
}

/**
 * A refusal before the request reaches the fake (no sandbox found for it, the app turned off, Break things), in the
 * shape of whichever of Linear's endpoints was called: GraphQL's `errors`, or the OAuth endpoints' `error`.
 */
async function linearError(status: number, message: string, c: Context): Promise<Response> {
  const path = new URL(c.req.url).pathname;
  if (path.endsWith("/oauth/token")) return status === 401 ? invalidClient("Copy the client id and client secret from Connect.") : oauthError("Error", message, status);
  if (path.endsWith("/oauth/revoke")) {
    if (status !== 401) return json({ error: message }, status);
    // No sandbox could be found from the token: either it is not one of ours, or none was sent at all.
    let named = /^Bearer\s+\S/i.test(c.req.header("authorization") ?? "");
    if (!named) named = /(^|&)(token|access_token|refresh_token)=[^&]/.test(await c.req.text().catch(() => ""));
    return json(named ? TOKEN_NOT_FOUND : TOKEN_UNREADABLE, 401);
  }
  return json({ errors: [{ message, extensions: extensionsFor(status, message) }], data: null }, status);
}

/**
 * Linear: a GraphQL API at `POST /graphql` (viewer, organization, users, teams, workflow states, issues, comments, labels,
 * projects, cycles, webhooks, agent sessions; mutations for issues, comments, labels, webhooks and agent sessions),
 * Linear OAuth, and webhooks, answered by emulate's Linear plugin and kept per sandbox. Use `@linear/sdk` with
 * `apiUrl: "<address>/linear/graphql"` and the sandbox's key as the `apiKey`: the SDK's typed calls ask for every field
 * Linear has, so what the plugin does not have is cut from each document before the plugin sees it (prune.ts).
 */
export default defineApp<LinearState>({
  id: "linear",
  name: "Linear",
  path: "/linear",
  category: "Work tools",
  auth: [{ kind: "raw-authorization" }, { kind: "basic-pass" }],
  error: linearError,
  state,
  open: linearOpen,
  sign: signLinear,
  restamp: restampLinear,
  describe: describeLinear,
  events: LINEAR_EVENTS,
  routes(app) {
    mountPlugin(app, {
      plugin: linearPlugin,
      rateLimit: false,
      user: DEFAULT_USER,
      seed: (store, baseUrl, lk: Lk<LinearState>) => {
        if (lk.state.seed === "busy-spring-week") busySpringWeek(store, baseUrl);
      },
      tidySeed,
      actAs: (store, who) => {
        const ls = getLinearStore(store);
        const u = ls.users.findOneBy("email", who) ?? ls.users.all().find((x) => x.name === who);
        return u ? { login: u.email, id: u.id, scopes: DEFAULT_USER.scopes } : undefined;
      },
      extend: (parts) => {
        giveWebhooksSecrets(parts.store);
        rememberArchive(parts.store);
        parts.app.use("*", async (_c: any, next: () => Promise<void>) => {
          captureWebhooks(parts.store);
          try {
            await next();
          } finally {
            pruneDeliveries(parts.store);
          }
        });
        extendOAuth(parts);
      },
      wrapTokens: { paths: /^\/oauth\/token$/ },
      around: async (req, lk, run) => {
        const path = new URL(req.url).pathname;
        if (req.method === "POST" && path === "/oauth/token") return tokenRequestProblem(req) ?? tokenAnswer(await run(await foldBasicClient(req)));
        if (req.method === "POST" && path === "/oauth/revoke") {
          const asked = await revokeRequest(req);
          return asked instanceof Response ? asked : run(asked);
        }
        return path === "/graphql" ? answerGraphql(req, lk, run) : run(req);
      },
    });
    linearTriggers.attach(app);
  },
  seeds: {
    "busy-spring-week": (lk) => {
      lk.state.seed = "busy-spring-week";
    },
  },
  triggers: linearTriggers.list,
  data: dataPanel([
    {
      id: "issues",
      label: "Issues",
      key: "linear.issues",
      map: (i, all) => {
        const st = all("linear.workflow_states").find((s) => s.linear_id === i.state_id);
        const who = all("linear.users").find((u) => u.linear_id === i.assignee_id);
        return { primary: `${i.identifier} ${i.title}`, secondary: who ? who.name : "Unassigned", meta: st?.name ?? "", tone: st?.type === "completed" ? "ok" : st?.type === "started" ? "warn" : "muted" };
      },
    },
    { id: "teams", label: "Teams", key: "linear.teams", map: (t) => ({ primary: `${t.key} · ${t.name}`, secondary: t.description ?? "", meta: `${t.issue_sequence} issues` }) },
    { id: "projects", label: "Projects", key: "linear.projects", map: (p) => ({ primary: p.name, secondary: p.description ?? "", meta: p.state }) },
    { id: "users", label: "People", key: "linear.users", skip: (u) => u.app, map: (u) => ({ primary: u.name, secondary: u.email, meta: u.admin ? "admin" : "" }) },
    { id: "hooks", label: "Webhooks", key: "linear.webhooks", map: (w) => ({ primary: w.url, secondary: w.label, meta: `${(w.resource_types ?? []).join(", ")}${w.enabled ? "" : " · off"}` }) },
  ]),
  notes: [
    "Send the sandbox's key as `Authorization: <key>` (a personal API key) or `Authorization: Bearer <key>`; point @linear/sdk at `<address>/linear/graphql`. From version 95 the SDK refuses an `apiUrl` that is not https unless its host is `localhost`, `127.0.0.1` or `[::1]`, so a copy reached by another name (a Docker service name, a LAN address) needs https in front of it.",
    "This fake has a focused part of Linear's schema. @linear/sdk's typed calls (`client.issues()`, `client.issue(id)`, `client.teams()`...) ask for every field Linear has, so the fields, arguments and input fields this fake doesn't have are left out of the request before it is answered: they are simply absent from the answer, and Activity names them. A filter or sort it doesn't have is left out too, so check Activity before trusting a filtered list. A field that doesn't exist at the top of a query or mutation (`searchIssues`, a typo) is still refused with GRAPHQL_VALIDATION_FAILED.",
    "GraphQL errors raised while running an operation answer HTTP 200 with `errors` (and `data`); a query that doesn't parse or validate answers 400 (GRAPHQL_PARSE_FAILED or GRAPHQL_VALIDATION_FAILED, as api.linear.app does). Asking for one record that isn't there (`issue(id:)`, `team(id:)`...) is an error with `data: null`, because Linear's schema makes those fields non-null. `GET /graphql` without Apollo's preflight headers is refused with 400, as Linear's is.",
    "Webhooks are created with `webhookCreate` (which needs `resourceTypes`, and `teamId` unless `allPublicTeams` is true) and are sent by Lookalyke's webhook engine, signed with the webhook's own secret (`Linear-Signature`). One is made for you if you leave the secret out. Every try carries the time it is sent in `webhookTimestamp`, so a retry or Send again passes the SDK's one-minute check; Lookalyke's retry timing is its own, not Linear's 1 minute, 1 hour, 6 hours.",
    "OAuth: client id `lookalyke-<hex>` and client secret = the sandbox's secret key (both in Connect), with the user actor only (`actor=app` and the `client_credentials` grant are refused). The token endpoint takes a form, not JSON; an access token lasts 24 hours; a PKCE app can exchange and refresh without the secret. Revoke with `POST /oauth/revoke` and the token as the form field `token` or as the Bearer token.",
  ],
});

/** api.linear.app's answer to a GET (or any request a browser could send cross-site without a preflight): Apollo Server's CSRF check. */
const CSRF_MESSAGE =
  "This operation has been blocked as a potential Cross-Site Request Forgery (CSRF). Please either specify a 'content-type' header (with a type that is not one of application/x-www-form-urlencoded, multipart/form-data, text/plain) or provide a non-empty value for one of the following headers: x-apollo-operation-name, apollo-require-preflight\n";

function blockedAsCsrf(req: Request): boolean {
  const type = (req.headers.get("content-type") ?? "").split(";")[0]!.trim().toLowerCase();
  const simple = !type || ["application/x-www-form-urlencoded", "multipart/form-data", "text/plain"].includes(type);
  return simple && !req.headers.get("x-apollo-operation-name") && !req.headers.get("apollo-require-preflight");
}

/**
 * Reading one record by id: Linear's schema makes each of these fields non-null (`issue(id: String!): Issue!`), so a
 * record that is not there cannot be answered as null. It is an error, and `data` is null. The plugin answers null.
 */
const ONE: Record<string, string> = { issue: "Issue", user: "User", team: "Team", workflowState: "WorkflowState", comment: "Comment", issueLabel: "IssueLabel", project: "Project", cycle: "Cycle", webhook: "Webhook", agentSession: "AgentSession", agentActivity: "AgentActivity" };

const graphqlAnswer = (body: unknown, status: number) => json(body, status, { "content-type": "application/json; charset=utf-8" });

/**
 * `webhookCreate` the way Linear's schema has it: `resourceTypes: [String!]!` is required, and `teamId` is "Required
 * unless allPublicTeams is true". The plugin fills both in when they are missing, which would hide a call that Linear
 * refuses. (The first is a validation error in Linear, so it is one here; the second is refused while running.)
 */
function webhookCreateProblem(sent: { query: string; operationName?: string; variables?: Record<string, unknown> }): Response | null {
  if (!/\bwebhookCreate\b/.test(sent.query)) return null;
  const input = rootArgument(sent.query, sent.operationName, "webhookCreate", "input", sent.variables);
  if (!input || typeof input !== "object") return null;
  const i = input as Record<string, unknown>;
  if (!Array.isArray(i.resourceTypes)) {
    const message = 'Field "WebhookCreateInput.resourceTypes" of required type "[String!]!" was not provided.';
    return graphqlAnswer({ errors: [{ message, extensions: extensionsFor(400, message, true) }] }, 400);
  }
  if (!i.teamId && i.allPublicTeams !== true) {
    const message = "A webhook needs a teamId unless allPublicTeams is true.";
    return graphqlAnswer({ errors: [{ message, path: ["webhookCreate"], extensions: extensionsFor(400, message) }], data: null }, 200);
  }
  return null;
}

/** One GraphQL request: refuse what Linear refuses, cut what the plugin doesn't have, and shape the answer. */
async function answerGraphql(req: Request, lk: Lk<LinearState>, run: (req: Request) => Promise<Response>): Promise<Response> {
  if (req.method === "GET" && blockedAsCsrf(req)) {
    return graphqlAnswer({ errors: [{ message: CSRF_MESSAGE, extensions: { http: { status: 400, headers: {} }, code: "BAD_REQUEST", type: "graphql error", userError: true } }] }, 400);
  }
  if (req.method !== "POST" || !(req.headers.get("content-type") ?? "").includes("json")) return shapeGraphql(await run(req), null);
  const text = await req.text();
  const sent = parseJson(text);
  if (!sent || typeof sent !== "object" || typeof sent.query !== "string") return shapeGraphql(await run(withBody(req, text)), null);
  const refused = webhookCreateProblem(sent);
  if (refused) return refused;
  const schema = await schemaOf((body) => run(withBody(req, body)));
  const cut = schema ? prune(schema, sent.query, sent.variables && typeof sent.variables === "object" ? sent.variables : undefined) : null;
  const res = await shapeGraphql(await run(withBody(req, cut ? JSON.stringify({ ...sent, query: cut.query, variables: cut.variables }) : text)), sent, cut?.fill);
  if (cut?.left.length) {
    // Say what this fake did not answer, after the usual sentence for the request.
    const said = describeLinear({ method: "POST", path: "/graphql", status: res.status, query: new URLSearchParams(), body: text, response: await res.clone().text(), tookMs: 0, lk }) ?? {};
    const many = cut.left.length > 1;
    lk.note({ ...said, sentence: `${said.sentence ?? "Answered a Linear GraphQL request"}. Left out ${many ? `${cut.left.length} things` : "one thing"} this fake doesn't have: ${listLeft(cut.left)}` });
  }
  return res;
}

/**
 * Linear's answer shapes: execution errors are HTTP 200 with the usual `errors[].extensions`; a bad query is 400; a
 * read of one record that is not there is an error (see ONE).
 */
async function shapeGraphql(res: Response, sent: { query: string; operationName?: string } | null, fill?: (data: unknown) => void): Promise<Response> {
  if (!(res.headers.get("content-type") ?? "").includes("json")) return res;
  let j: any;
  try {
    j = JSON.parse(await res.clone().text());
  } catch {
    return res;
  }
  if (!j || typeof j !== "object") return res;
  // The plugin's own authentication refusal (revoked or expired OAuth token) is not a GraphQL body.
  if (res.status === 401 && typeof j.message === "string" && !j.errors) {
    return withResponseBody(res, JSON.stringify({ errors: [{ message: j.message, extensions: extensionsFor(401, j.message) }], data: null }));
  }
  if (!Array.isArray(j.errors) && sent && j.data && typeof j.data === "object") {
    const asked = operationOf(sent.query, typeof sent.operationName === "string" ? sent.operationName : undefined);
    const missing = asked.op === "query" ? asked.fields.filter((f) => Object.hasOwn(ONE, f.field) && j.data[f.key] === null) : [];
    if (!missing.length) {
      if (!fill) return res;
      fill(j.data);
      return withResponseBody(res, JSON.stringify(j));
    }
    // The words are this fake's; that it is an error and that `data` is null is what the schema requires.
    j = {
      errors: missing.map((f) => {
        const message = `Entity not found: ${ONE[f.field]}`;
        return { message, path: [f.key], extensions: { ...extensionsFor(400, message), userPresentableMessage: `Could not find referenced ${ONE[f.field]}.` } };
      }),
      data: null,
    };
    return withResponseBody(res, JSON.stringify(j));
  }
  if (!Array.isArray(j.errors)) return res;
  const executed = "data" in j;
  j.errors = j.errors.map((e: any) => ({ ...e, extensions: e?.extensions ?? extensionsFor(400, String(e?.message ?? ""), !executed) }));
  const out = withResponseBody(res, JSON.stringify(j));
  return executed ? new Response(out.body, { status: 200, statusText: "OK", headers: out.headers }) : out;
}
