import githubPlugin, { getGitHubStore } from "@emulators/github";
import { defineApp, json, type Lk } from "../../define-app.js";
import { emulateState } from "../../emulate-adapter.js";
import { describeGitHub, GITHUB_EVENTS } from "./describe.js";
import { hooksFor, resubscribe, signGitHub } from "./hooks.js";
import { dataPanel, mountPlugin, withResponseBody } from "../kit.js";
import { aroundToken, extendOAuth, githubOpen } from "./oauth.js";
import { baseSeed, busySpringWeek, DEFAULT_USER } from "./seed.js";
import { githubTriggers } from "./triggers.js";

const state = () => ({ ...emulateState(), seed: null as string | null });
export type GitHubState = ReturnType<typeof state>;

const DOCS = "https://docs.github.com/rest";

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
  error: (status, message) => json({ message, documentation_url: DOCS, status: String(status) }, status),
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
      webhooks: (real) => hooksFor(real),
      afterRestore: ({ store, real }) => resubscribe(store, real),
      extend: extendOAuth,
      wrapTokens: { paths: /^\/login\/oauth\/access_token$/ },
      around: async (req, lk, run) => {
        const path = new URL(req.url).pathname;
        const res = req.method === "POST" && path === "/login/oauth/access_token" ? await aroundToken(req, run) : await run(req);
        return shape(res, lk);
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
    "Webhooks you register through the API are signed with that hook's own secret; with none, with the sandbox's webhook secret. A repository's events also go to its organization's hooks.",
    "Sign in with GitHub: client id `lookalyke-<hex>` and client secret = the sandbox's secret key (both in Connect). Any http(s) or app-scheme redirect address is accepted.",
    "Not covered: GitHub App JWT/installation flows are not wired to the sandbox keys, hook deliveries are not listed through the API (Activity shows them), webhook payloads are always JSON.",
  ],
});

/** GitHub's answer shapes: pagination links that point back at this app, and its JSON error body. */
async function shape(res: Response, lk: Lk<any>): Promise<Response> {
  let out = res;
  const link = res.headers.get("link");
  if (link) {
    const origin = `${lk.publicUrl}/`;
    const fixed = link.replace(/<([^>]+)>/g, (m, u: string) => (u.startsWith(origin) && !u.startsWith(`${lk.appUrl}/`) ? `<${lk.appUrl}/${u.slice(origin.length)}>` : m));
    if (fixed !== link) {
      const h = new Headers(res.headers);
      h.set("link", fixed);
      out = new Response(res.body, { status: res.status, statusText: res.statusText, headers: h });
    }
  }
  if (out.status >= 400 && (out.headers.get("content-type") ?? "").includes("json")) {
    try {
      const j = JSON.parse(await out.clone().text());
      if (j && typeof j === "object" && typeof j.message === "string") {
        if (typeof j.documentation_url !== "string" || j.documentation_url.startsWith("https://emulate.dev")) j.documentation_url = DOCS;
        j.status ??= String(out.status);
        return withResponseBody(out, JSON.stringify(j));
      }
    } catch {
      /* not JSON after all */
    }
  }
  return out;
}
