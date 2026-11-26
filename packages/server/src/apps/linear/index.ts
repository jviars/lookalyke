import linearPlugin, { getLinearStore } from "@emulators/linear";
import { defineApp, json, type Lk } from "../../define-app.js";
import { emulateState } from "../../emulate-adapter.js";
import { dataPanel, foldBasicClient, mountPlugin, withResponseBody } from "../kit.js";
import { describeLinear, LINEAR_EVENTS } from "./describe.js";
import { captureWebhooks, giveWebhooksSecrets, pruneDeliveries, signLinear } from "./hooks.js";
import { extendOAuth, linearOpen } from "./oauth.js";
import { busySpringWeek, DEFAULT_USER, tidySeed } from "./seed.js";
import { linearTriggers } from "./triggers.js";

const state = () => ({ ...emulateState(), seed: null as string | null });
export type LinearState = ReturnType<typeof state>;

/** What Linear puts in `extensions` for each kind of failure. */
function extensionsFor(status: number, message: string, validation = false): Record<string, unknown> {
  let type = "invalid input";
  let code = "INVALID_INPUT";
  if (validation) [type, code] = ["graphql error", "GRAPHQL_VALIDATION_FAILED"];
  else if (status === 401 || /authenticat|token (has been )?(revoked|expired)/i.test(message)) [type, code] = ["authentication error", "AUTHENTICATION_ERROR"];
  else if (status === 403 || /scope|forbidden|permission/i.test(message)) [type, code] = ["forbidden", "FORBIDDEN"];
  else if (status === 429) [type, code] = ["ratelimited", "RATELIMITED"];
  else if (status >= 500) [type, code] = ["internal server error", "INTERNAL_SERVER_ERROR"];
  return { type, code, statusCode: status, userError: status < 500, userPresentableMessage: message };
}

const linearError = (status: number, message: string) => json({ errors: [{ message, extensions: extensionsFor(status, message) }], data: null }, status);

/**
 * Linear: a GraphQL API at `POST /graphql` (viewer, organization, users, teams, workflow states, issues, comments, labels,
 * projects, cycles, webhooks, agent sessions; mutations for issues, comments, labels, webhooks and agent sessions),
 * Linear OAuth, and webhooks, answered by emulate's Linear plugin and kept per sandbox. Use `@linear/sdk` with
 * `apiUrl: "<address>/linear/graphql"` and the sandbox's key as the `apiKey`.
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
      around: async (req, _lk, run) => {
        const path = new URL(req.url).pathname;
        if (req.method === "POST" && path === "/oauth/token") return run(await foldBasicClient(req));
        const res = await run(req);
        return path === "/graphql" ? shapeGraphql(res) : res;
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
    { id: "teams", label: "Teams", key: "linear.teams", map: (t) => ({ primary: `${t.key} \u00b7 ${t.name}`, secondary: t.description ?? "", meta: `${t.issue_sequence} issues` }) },
    { id: "projects", label: "Projects", key: "linear.projects", map: (p) => ({ primary: p.name, secondary: p.description ?? "", meta: p.state }) },
    { id: "users", label: "People", key: "linear.users", skip: (u) => u.app, map: (u) => ({ primary: u.name, secondary: u.email, meta: u.admin ? "admin" : "" }) },
    { id: "hooks", label: "Webhooks", key: "linear.webhooks", map: (w) => ({ primary: w.url, secondary: w.label, meta: `${(w.resource_types ?? []).join(", ")}${w.enabled ? "" : " \u00b7 off"}` }) },
  ]),
  notes: [
    "Send the sandbox's key as `Authorization: <key>` (a personal API key) or `Authorization: Bearer <key>`; point @linear/sdk at `<address>/linear/graphql`.",
    "GraphQL errors raised while running an operation answer HTTP 200 with `errors` (and `data`), as Linear does; a malformed query answers 400.",
    "Webhooks are created with `webhookCreate` and are sent by Lookalyke's webhook engine, signed with the webhook's own secret (`Linear-Signature`). One is made for you if you leave the secret out.",
    "OAuth: client id `lookalyke-<hex>` and client secret = the sandbox's secret key (both in Connect), with the user actor only. The plugin supports a focused part of Linear's schema; other fields answer a GraphQL error.",
  ],
});

/** Linear's answer shapes: execution errors are HTTP 200 with the usual `errors[].extensions`; a bad query is 400. */
async function shapeGraphql(res: Response): Promise<Response> {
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
  if (!Array.isArray(j.errors)) return res;
  const executed = "data" in j;
  j.errors = j.errors.map((e: any) => ({ ...e, extensions: e?.extensions ?? extensionsFor(executed ? 400 : 400, String(e?.message ?? ""), !executed) }));
  const out = withResponseBody(res, JSON.stringify(j));
  return executed ? new Response(out.body, { status: 200, statusText: "OK", headers: out.headers }) : out;
}
