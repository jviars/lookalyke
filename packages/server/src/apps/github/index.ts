import githubPlugin, { getGitHubStore } from "@emulators/github";
import { defineApp, json, type Lk } from "../../define-app.js";
import { emulateState } from "../../emulate-adapter.js";
import { describeGitHub, GITHUB_EVENTS } from "./describe.js";
import { hooksFor, pingNewHooks, resubscribe, signGitHub, wholeSeconds } from "./hooks.js";
import { extendIssues } from "./issues.js";
import { dataPanel, mountPlugin } from "../kit.js";
import { aroundToken, extendOAuth, githubOpen } from "./oauth.js";
import { baseSeed, busySpringWeek, DEFAULT_USER } from "./seed.js";
import { githubTriggers } from "./triggers.js";

const state = () => ({ ...emulateState(), seed: null as string | null });
export type GitHubState = ReturnType<typeof state>;

const DOCS = "https://docs.github.com/rest";

/**
 * The REST API versions GitHub supports today (`GET https://api.github.com/versions`). What this fake answers is the
 * 2022-11-28 shape, which is what a request without `X-GitHub-Api-Version` gets ("Requests without the
 * X-GitHub-Api-Version header will default to use the 2022-11-28 version") and so what Octokit gets: 2026-03-10 takes
 * away fields that are still served here (an issue's and pull request's singular `assignee`, `merge_commit_sha`,
 * `has_downloads`, `rate` in /rate_limit).
 */
const API_VERSIONS = ["2026-03-10", "2022-11-28"];
const SERVED_VERSION = "2022-11-28";

/**
 * GitHub: repositories, issues, pull requests, comments, reviews, labels, milestones, branches and git data, releases,
 * organizations and teams, webhooks, search, Actions and checks, and "Sign in with GitHub", answered by emulate's
 * GitHub plugin and kept per sandbox. Point Octokit (or `GITHUB_API_URL`) at `<address>/github`.
 *
 * What Lookalyke adds: the sandbox's key is the token for the account `octocat` (Bearer or `token`); webhooks go out
 * through the webhook engine, signed like GitHub (`X-Hub-Signature-256`) with each hook's own secret; hooks, tokens and
 * records survive a restart; the sign-in page is our own card, labelled as fake.
 */
export default defineApp<GitHubState>({
  id: "github",
  name: "GitHub",
  path: "/github",
  category: "Sign-in",
  auth: [{ kind: "bearer" }, { kind: "authorization-prefix", prefix: "token " }, { kind: "basic-pass" }],
  // A token GitHub does not know is "Bad credentials", and that is all its body says (api.github.com's own 401).
  error: (status, message) => json({ message: status === 401 && message.startsWith("Invalid API key") ? "Bad credentials" : message, documentation_url: DOCS, status: String(status) }, status),
  state,
  open: githubOpen,
  sign: signGitHub,
  describe: describeGitHub,
  events: GITHUB_EVENTS,
  routes(app) {
    mountPlugin(app, {
      plugin: githubPlugin,
      user: DEFAULT_USER,
      seed: (store, baseUrl, lk: Lk<GitHubState>) => {
        baseSeed(store, baseUrl);
        if (lk.state.seed === "busy-spring-week") busySpringWeek(store, baseUrl);
      },
      persistTokens: true,
      actAs: (store, who) => {
        const u = getGitHubStore(store).users.findOneBy("login", who);
        return u ? { login: u.login, id: u.id, scopes: ["*"] } : undefined;
      },
      webhooks: (real, store) => hooksFor(real, store),
      afterRestore: ({ store, real }) => resubscribe(store, real),
      extend: (parts) => {
        parts.app.get("/versions", (c: any) => c.json(API_VERSIONS));
        extendOAuth(parts);
        extendIssues(parts);
        pingNewHooks(parts);
      },
      wrapTokens: { paths: /^\/login\/oauth\/access_token$/ },
      around: async (req, lk, run) => {
        const path = new URL(req.url).pathname;
        // A version GitHub does not have is refused before anything else, in api.github.com's own words.
        const version = req.headers.get("x-github-api-version");
        if (version && !API_VERSIONS.includes(version)) {
          const errors = `The version you specified in the "X-GitHub-API-Version" request header, "${version}", is not a supported version. The following versions are currently supported: "${API_VERSIONS[0]}" (most recent) and "${API_VERSIONS[1]}".`;
          return json({ message: "Bad Request", errors, documentation_url: DOCS, status: "400" }, 400, { "content-type": "application/json; charset=utf-8" });
        }
        const sent = req.method === "POST" && /^\/repos\/[^/]+\/[^/]+\/(issues|labels)$/.test(path) ? await req.clone().text() : null;
        const res = req.method === "POST" && path === "/login/oauth/access_token" ? await aroundToken(req, run) : await run(req);
        return shape(res, lk, { path, sent, version });
      },
    });
    githubTriggers.attach(app);
  },
  seeds: {
    "busy-spring-week": (lk) => {
      lk.state.seed = "busy-spring-week";
    },
  },
  triggers: githubTriggers.list,
  data: dataPanel([
    { id: "repos", label: "Repositories", key: "github.repos", map: (r) => ({ primary: r.full_name, secondary: r.description ?? r.language ?? "", meta: `${r.open_issues_count} open ${r.open_issues_count === 1 ? "issue" : "issues"}${r.private ? " \u00b7 private" : ""}` }) },
    {
      id: "issues",
      label: "Issues",
      key: "github.issues",
      skip: (i) => i.is_pull_request,
      map: (i, all) => {
        const repo = all("github.repos").find((r) => r.id === i.repo_id);
        return { primary: `#${i.number} ${i.title}`, secondary: repo?.full_name ?? "", meta: i.state, tone: i.state === "open" ? "ok" : "muted" };
      },
    },
    {
      id: "pulls",
      label: "Pull requests",
      key: "github.pull_requests",
      map: (p, all) => ({ primary: `#${p.number} ${p.title}`, secondary: all("github.repos").find((r) => r.id === p.repo_id)?.full_name ?? "", meta: p.merged ? "merged" : p.state, tone: p.merged ? "ok" : p.state === "open" ? "warn" : "muted" }),
    },
    { id: "hooks", label: "Webhooks", key: "github.webhooks", map: (w, all) => ({ primary: w.config?.url ?? "", secondary: (w.repo_id !== null ? all("github.repos").find((r) => r.id === w.repo_id)?.full_name : all("github.orgs").find((o) => o.id === w.org_id)?.login) ?? "", meta: `${(w.events ?? []).join(", ")}${w.active ? "" : " \u00b7 paused"}` }) },
    { id: "users", label: "People", key: "github.users", skip: (u) => u.login === "ghost", map: (u) => ({ primary: u.login, secondary: u.name ?? "", meta: u.email ?? "" }) },
  ]),
  notes: [
    "The sandbox's secret key is the token for the account octocat. Send it as `Authorization: Bearer <key>` or `token <key>`; GITHUB_API_URL is `<address>/github`.",
    "The answers are the REST API's 2022-11-28 version: what a request with no `X-GitHub-Api-Version` gets, which is what Octokit sends. `X-GitHub-Api-Version: 2026-03-10` is accepted but answered in the same shape; a version GitHub doesn't have is a 400, and `GET /versions` lists both.",
    "Pull requests are issues too: the issues list includes them (with `pull_request`), and `GET` / `PATCH /issues/{number}` and its assignees work for a pull request's number.",
    "Webhooks you register through the API are signed with that hook's own secret, and a hook without a secret gets no signature headers, as on GitHub. A new hook is sent a `ping`. A repository's events also go to its organization's hooks, and carry `organization`. Lookalyke retries a failed delivery; GitHub does not.",
    "Sign in with GitHub: client id `lookalyke-<hex>` and client secret = the sandbox's secret key (both in Connect). `redirect_uri` is required (a sandbox has no registered callback URL to fall back on) and any http(s) or app-scheme address is accepted; the token answer lists scopes comma-separated; a `code_challenge` on the sign-in link makes `code_verifier` required at the exchange.",
    "Not covered: GitHub App JWT/installation flows are not wired to the sandbox keys, hook deliveries are not listed through the API (Activity shows them), webhook payloads are always JSON (a hook's `content_type` reads `json` even when it was created without one, where GitHub's default is `form`), GraphQL.",
  ],
});

/** What a failed validation was about, for the two the plugin answers without GitHub's `errors` list. */
function validationErrors(path: string, sent: string | null): Array<{ resource: string; code: string; field: string }> | undefined {
  if (sent === null) return undefined;
  let body: any = {};
  try {
    body = JSON.parse(sent || "{}");
  } catch {
    return undefined;
  }
  if (path.endsWith("/issues") && !body?.title) return [{ resource: "Issue", code: "missing_field", field: "title" }];
  if (path.endsWith("/labels") && typeof body?.name === "string") return [{ resource: "Label", code: "already_exists", field: "name" }];
  return undefined;
}

/**
 * GitHub's answer shapes: pagination links that point back at this app, timestamps to the second, which API version
 * answered, and its JSON error body (a 422 is "Validation Failed" with an `errors` list of { resource, field, code }).
 */
async function shape(res: Response, lk: Lk<any>, asked: { path: string; sent: string | null; version: string | null }): Promise<Response> {
  const h = new Headers(res.headers);
  h.set("x-github-api-version-selected", asked.version ?? SERVED_VERSION);
  const link = res.headers.get("link");
  if (link) {
    const origin = `${lk.publicUrl}/`;
    h.set("link", link.replace(/<([^>]+)>/g, (m, u: string) => (u.startsWith(origin) && !u.startsWith(`${lk.appUrl}/`) ? `<${lk.appUrl}/${u.slice(origin.length)}>` : m)));
  }
  if (!(res.headers.get("content-type") ?? "").includes("json")) return new Response(res.body, { status: res.status, statusText: res.statusText, headers: h });
  h.delete("content-length");
  let text = wholeSeconds(await res.text());
  if (res.status >= 400) {
    try {
      const j = JSON.parse(text);
      if (j && typeof j === "object" && typeof j.message === "string") {
        if (typeof j.documentation_url !== "string" || j.documentation_url.startsWith("https://emulate.dev")) j.documentation_url = DOCS;
        j.status ??= String(res.status);
        if (res.status === 422 && /^validation failed$/i.test(j.message)) {
          j.message = "Validation Failed";
          j.errors ??= validationErrors(asked.path, asked.sent);
        }
        text = JSON.stringify(j);
      }
    } catch {
      /* not JSON after all */
    }
  }
  return new Response(text, { status: res.status, statusText: res.statusText, headers: h });
}
