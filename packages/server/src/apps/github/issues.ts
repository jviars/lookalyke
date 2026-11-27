/**
 * Pull requests are issues too. "GitHub's REST API considers every pull request an issue... 'Issues' endpoints may
 * return both issues and pull requests in the response. You can identify pull requests by the `pull_request` key."
 * (the descriptions of issues/list-for-repo and issues/get in github/rest-api-description).
 *
 * The plugin keeps an issue record for every pull request (labels and comments already work through it) but leaves
 * pull requests out of the list and answers 404 for `GET` / `PATCH /repos/{owner}/{repo}/issues/{number}` and the
 * assignees endpoints when the number is a pull request's. Here those calls are answered by the plugin's own issue
 * routes, with the pull request's record briefly shown to them as an issue, and the answer is given GitHub's
 * `pull_request` object ({ url, html_url, diff_url, patch_url, merged_at }).
 */
import { getGitHubStore } from "@emulators/github";
import type { EmulatorParts } from "../kit.js";

type Next = () => Promise<void>;

/** A marker on the wrapper's own calls into the plugin, so they pass straight through the wrapper's routes. */
export const INNER = "x-lookalyke-inner";

/** GitHub's `pull_request` object on an issue that is a pull request. */
export function asPullRequest(issue: any, mergedAt: string | null): any {
  if (!issue || typeof issue !== "object" || typeof issue.url !== "string") return issue;
  const html = String(issue.html_url ?? "").replace(/\/issues\/(\d+)$/, "/pull/$1");
  return { ...issue, html_url: html, pull_request: { url: issue.url.replace(/\/issues\/(\d+)$/, "/pulls/$1"), html_url: html, diff_url: `${html}.diff`, patch_url: `${html}.patch`, merged_at: mergedAt } };
}

export function extendIssues({ app, store }: EmulatorParts) {
  const gh = getGitHubStore(store);
  const repoOf = (c: any) => gh.repos.findOneBy("full_name", `${c.req.param("owner")}/${c.req.param("repo")}`);
  const pullsOf = (repoId: number) => gh.pullRequests.findBy("repo_id", repoId);

  /** Ask the plugin's own route, with the pull requests' issue records shown as plain issues for the length of the call. */
  const asIssues = async (c: any, rows: Array<{ id: number }>, init: { method?: string; body?: string } = {}): Promise<Response> => {
    const headers = new Headers(c.req.raw.headers);
    headers.set(INNER, "1");
    headers.delete("content-length");
    for (const r of rows) gh.issues.update(r.id, { is_pull_request: false } as any);
    try {
      return await app.fetch(new Request(c.req.url, { method: init.method ?? c.req.method, headers, body: init.body }));
    } finally {
      for (const r of rows) gh.issues.update(r.id, { is_pull_request: true } as any);
    }
  };
  const mergedAt = (repoId: number, number: number) => (pullsOf(repoId).find((p) => p.number === number) as any)?.merged_at ?? null;
  const answer = async (res: Response, map: (j: any) => any): Promise<Response> => {
    if (!(res.headers.get("content-type") ?? "").includes("json") || res.status >= 300) return res;
    const h = new Headers(res.headers);
    h.delete("content-length");
    return new Response(JSON.stringify(map(await res.json())), { status: res.status, headers: h });
  };

  // GET /repos/{owner}/{repo}/issues: issues and pull requests together, as GitHub lists them.
  app.use("/repos/:owner/:repo/issues", async (c: any, next: Next) => {
    if (c.req.method !== "GET" || c.req.header(INNER)) return next();
    const repo = repoOf(c);
    if (!repo) return next();
    const rows = gh.issues.findBy("repo_id", repo.id).filter((i) => i.is_pull_request);
    if (!rows.length) return next();
    const pulls = new Set(rows.map((r) => r.number));
    return answer(await asIssues(c, rows), (list) => (Array.isArray(list) ? list.map((i) => (pulls.has(i?.number) ? asPullRequest(i, mergedAt(repo.id, i.number)) : i)) : list));
  });

  // GET and PATCH /repos/{owner}/{repo}/issues/{issue_number}, and its assignees, for a pull request's number.
  const one = async (c: any, next: Next) => {
    if (c.req.header(INNER)) return next();
    const repo = repoOf(c);
    const number = Number(c.req.param("issue_number"));
    const row = repo ? gh.issues.findBy("repo_id", repo.id).find((i) => i.number === number && i.is_pull_request) : undefined;
    if (!repo || !row) return next();
    const body = c.req.method === "GET" || c.req.method === "HEAD" ? undefined : await c.req.raw.text();
    const res = await asIssues(c, [row], { body });
    if (c.req.method === "PATCH" && res.status === 200) {
      // The title, body and state are the pull request's too: keep its own record in step (and let the plugin send
      // the `pull_request` event for the change; the `issues` event the plugin made for it is dropped in hooks.ts).
      let sent: any = {};
      try {
        sent = JSON.parse(body ?? "{}");
      } catch {
        /* the plugin has already refused it */
      }
      const same = Object.fromEntries(["title", "body", "state"].filter((k) => k in sent).map((k) => [k, sent[k]]));
      if (Object.keys(same).length) {
        const headers = new Headers(c.req.raw.headers);
        headers.set(INNER, "1");
        headers.delete("content-length");
        await app.fetch(new Request(c.req.url.replace(/\/issues\/(\d+)(\?.*)?$/, "/pulls/$1"), { method: "PATCH", headers, body: JSON.stringify(same) }));
      }
    }
    return answer(res, (j) => asPullRequest(j, mergedAt(repo.id, number)));
  };
  app.use("/repos/:owner/:repo/issues/:issue_number", async (c: any, next: Next) => (c.req.method === "GET" || c.req.method === "PATCH" ? one(c, next) : next()));
  app.use("/repos/:owner/:repo/issues/:issue_number/assignees", async (c: any, next: Next) => (c.req.method === "POST" || c.req.method === "DELETE" ? one(c, next) : next()));

  /**
   * `state_reason: "duplicate"` (issues/update lists completed, not_planned, duplicate and reopened). The plugin keeps
   * the first, second and last and silently ignores this one, so it is written after the plugin has closed the issue.
   */
  app.use("/repos/:owner/:repo/issues/:issue_number", async (c: any, next: Next) => {
    if (c.req.method !== "PATCH") return next();
    let sent: any = null;
    try {
      sent = JSON.parse(await c.req.raw.clone().text());
    } catch {
      /* not JSON: the plugin says so */
    }
    await next();
    if (sent?.state_reason !== "duplicate") return undefined;
    const repo = repoOf(c);
    const row = repo ? gh.issues.findBy("repo_id", repo.id).find((i) => i.number === Number(c.req.param("issue_number"))) : undefined;
    if (!row || row.state !== "closed") return undefined;
    gh.issues.update(row.id, { state_reason: "duplicate" } as any);
    const headers = new Headers(c.req.raw.headers);
    headers.set(INNER, "1");
    headers.delete("content-length");
    return app.fetch(new Request(c.req.url, { headers }));
  });
}
