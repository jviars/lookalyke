/**
 * Plain-English Activity sentences for GitHub requests: past tense, naming the repository, the issue, the person.
 * "Opened issue #12 \u201cGate code not working\u201d in maple-crew/web", "Listed 3 repositories for octocat".
 */
import { describer, plural, quote, type DescribeCtx } from "../kit.js";

const repo = (c: DescribeCtx) => `${c.params.owner}/${c.params.repo}`;
const count = (c: DescribeCtx) => (Array.isArray(c.res) ? c.res.length : 0);
const num = (c: DescribeCtx) => c.params.number ?? c.params.issue_number ?? c.params.pull_number ?? "";
const host = (u: unknown) => {
  try {
    return new URL(String(u)).host;
  } catch {
    return String(u ?? "an address");
  }
};
const who = (c: DescribeCtx) => c.actor ?? "the signed-in user";

export const describeGitHub = describer(
  "GitHub",
  [
    /* ----- sign in ----- */
    ["GET /login/oauth/authorize", () => ({ title: "Sign-in page", ok: "Showed the fake GitHub sign-in page", cant: "show the fake GitHub sign-in page" })],
    [
      "POST /login/oauth/callback",
      (c) => ({ title: "Sign in", ok: `Signed in as ${c.body.login ?? "an account"} on the fake GitHub sign-in page`, cant: "sign in on the fake GitHub sign-in page" }),
    ],
    [
      "POST /login/oauth/access_token",
      (c) => {
        const err = c.res?.error;
        if (err) return { title: "Sign-in token", ok: `GitHub refused to swap a sign-in code for a token (${err})`, cant: "swap a sign-in code for a token", attention: true };
        return { title: "Sign-in token", ok: "Swapped a sign-in code for an access token", cant: "swap a sign-in code for a token" };
      },
    ],

    /* ----- people ----- */
    ["GET /user", (c) => ({ title: "Signed-in user", ok: `Looked up the signed-in GitHub user ${c.res?.login ?? c.actor ?? ""}`.trim(), cant: "look up the signed-in user" })],
    ["PATCH /user", (c) => ({ title: "Update profile", ok: `Updated the GitHub profile of ${c.res?.login ?? who(c)}`, cant: "update the profile" })],
    ["GET /user/emails", (c) => ({ title: "Email addresses", ok: `Listed the email addresses of ${who(c)}`, cant: "list email addresses" })],
    ["GET /users/:username", (c) => ({ title: "Look up user", ok: `Looked up GitHub user ${c.params.username}`, cant: `look up user ${c.params.username}` })],
    ["GET /users", (c) => ({ title: "List users", ok: `Listed ${plural(count(c), "GitHub user")}`, cant: "list users" })],
    ["GET /users/:username/orgs", (c) => ({ title: "List organizations", ok: `Listed ${plural(count(c), "organization")} for ${c.params.username}`, cant: `list organizations for ${c.params.username}` })],
    ["GET /user/orgs", (c) => ({ title: "List organizations", ok: `Listed ${plural(count(c), "organization")} for ${who(c)}`, cant: "list organizations" })],

    /* ----- repositories ----- */
    ["GET /user/repos", (c) => ({ title: "List repositories", ok: `Listed ${plural(count(c), "repository", "repositories")} for ${who(c)}`, cant: "list repositories" })],
    ["GET /users/:username/repos", (c) => ({ title: "List repositories", ok: `Listed ${plural(count(c), "repository", "repositories")} for ${c.params.username}`, cant: `list repositories for ${c.params.username}` })],
    ["GET /orgs/:org/repos", (c) => ({ title: "List repositories", ok: `Listed ${plural(count(c), "repository", "repositories")} in ${c.params.org}`, cant: `list repositories in ${c.params.org}` })],
    ["POST /user/repos", (c) => ({ title: "Create repository", ok: `Created repository ${c.res?.full_name ?? c.body.name}`, cant: `create repository ${c.body.name ?? ""}`.trim() })],
    ["POST /orgs/:org/repos", (c) => ({ title: "Create repository", ok: `Created repository ${c.res?.full_name ?? `${c.params.org}/${c.body.name}`}`, cant: `create repository ${c.params.org}/${c.body.name ?? ""}` })],
    ["GET /repos/:owner/:repo", (c) => ({ title: "Read repository", ok: `Read repository ${repo(c)}`, cant: `read repository ${repo(c)}` })],
    ["PATCH /repos/:owner/:repo", (c) => ({ title: "Update repository", ok: `Updated repository ${repo(c)}`, cant: `update repository ${repo(c)}` })],
    ["DELETE /repos/:owner/:repo", (c) => ({ title: "Delete repository", ok: `Deleted repository ${repo(c)}`, cant: `delete repository ${repo(c)}` })],
    ["POST /repos/:owner/:repo/forks", (c) => ({ title: "Fork repository", ok: `Forked ${repo(c)} to ${c.res?.full_name ?? "a new repository"}`, cant: `fork ${repo(c)}` })],
    ["GET /repos/:owner/:repo/collaborators", (c) => ({ title: "List collaborators", ok: `Listed ${plural(count(c), "collaborator")} on ${repo(c)}`, cant: `list collaborators on ${repo(c)}` })],
    ["PUT /repos/:owner/:repo/collaborators/:username", (c) => ({ title: "Add collaborator", ok: `Added ${c.params.username} as a collaborator on ${repo(c)}`, cant: `add ${c.params.username} to ${repo(c)}` })],
    ["GET /repos/:owner/:repo/topics", (c) => ({ title: "Read topics", ok: `Read the topics of ${repo(c)}`, cant: `read the topics of ${repo(c)}` })],
    ["PUT /repos/:owner/:repo/topics", (c) => ({ title: "Set topics", ok: `Set the topics of ${repo(c)}`, cant: `set the topics of ${repo(c)}` })],

    /* ----- issues ----- */
    ["GET /repos/:owner/:repo/issues", (c) => ({ title: "List issues", ok: `Listed ${plural(count(c), "issue")} in ${repo(c)}`, cant: `list issues in ${repo(c)}` })],
    ["POST /repos/:owner/:repo/issues", (c) => ({ title: "Open issue", ok: `Opened issue #${c.res?.number ?? "?"} ${quote(c.res?.title ?? c.body.title)} in ${repo(c)}`, cant: `open an issue in ${repo(c)}` })],
    ["GET /repos/:owner/:repo/issues/:number", (c) => ({ title: "Read issue", ok: `Read issue #${num(c)} ${quote(c.res?.title)} in ${repo(c)}`, cant: `read issue #${num(c)} in ${repo(c)}` })],
    [
      "PATCH /repos/:owner/:repo/issues/:number",
      (c) => {
        const verb = c.body.state === "closed" ? "Closed" : c.body.state === "open" ? "Reopened" : "Updated";
        return { title: `${verb} issue`, ok: `${verb} issue #${num(c)} ${quote(c.res?.title)} in ${repo(c)}`, cant: `update issue #${num(c)} in ${repo(c)}` };
      },
    ],
    ["GET /repos/:owner/:repo/issues/:number/comments", (c) => ({ title: "List comments", ok: `Listed ${plural(count(c), "comment")} on #${num(c)} in ${repo(c)}`, cant: `list comments on #${num(c)} in ${repo(c)}` })],
    ["POST /repos/:owner/:repo/issues/:number/comments", (c) => ({ title: "Add comment", ok: `Commented on #${num(c)} in ${repo(c)}: ${quote(c.res?.body ?? c.body.body, 60)}`, cant: `comment on #${num(c)} in ${repo(c)}` })],
    ["POST /repos/:owner/:repo/issues/:number/labels", (c) => ({ title: "Add labels", ok: `Added ${plural(count(c) || 1, "label")} to #${num(c)} in ${repo(c)}`, cant: `add labels to #${num(c)} in ${repo(c)}` })],
    ["POST /repos/:owner/:repo/issues/:number/assignees", (c) => ({ title: "Assign issue", ok: `Assigned #${num(c)} in ${repo(c)}`, cant: `assign #${num(c)} in ${repo(c)}` })],
    ["GET /repos/:owner/:repo/labels", (c) => ({ title: "List labels", ok: `Listed ${plural(count(c), "label")} in ${repo(c)}`, cant: `list labels in ${repo(c)}` })],
    ["POST /repos/:owner/:repo/labels", (c) => ({ title: "Create label", ok: `Created label ${quote(c.res?.name ?? c.body.name, 40)} in ${repo(c)}`, cant: `create a label in ${repo(c)}` })],
    ["POST /repos/:owner/:repo/milestones", (c) => ({ title: "Create milestone", ok: `Created milestone ${quote(c.res?.title ?? c.body.title, 40)} in ${repo(c)}`, cant: `create a milestone in ${repo(c)}` })],

    /* ----- pull requests ----- */
    ["GET /repos/:owner/:repo/pulls", (c) => ({ title: "List pull requests", ok: `Listed ${plural(count(c), "pull request")} in ${repo(c)}`, cant: `list pull requests in ${repo(c)}` })],
    ["POST /repos/:owner/:repo/pulls", (c) => ({ title: "Open pull request", ok: `Opened pull request #${c.res?.number ?? "?"} ${quote(c.res?.title ?? c.body.title)} in ${repo(c)}`, cant: `open a pull request in ${repo(c)}` })],
    ["GET /repos/:owner/:repo/pulls/:number", (c) => ({ title: "Read pull request", ok: `Read pull request #${num(c)} ${quote(c.res?.title)} in ${repo(c)}`, cant: `read pull request #${num(c)} in ${repo(c)}` })],
    [
      "PATCH /repos/:owner/:repo/pulls/:number",
      (c) => {
        const verb = c.body.state === "closed" ? "Closed" : c.body.state === "open" ? "Reopened" : "Updated";
        return { title: `${verb} pull request`, ok: `${verb} pull request #${num(c)} in ${repo(c)}`, cant: `update pull request #${num(c)} in ${repo(c)}` };
      },
    ],
    ["PUT /repos/:owner/:repo/pulls/:number/merge", (c) => ({ title: "Merge pull request", ok: `Merged pull request #${num(c)} in ${repo(c)}`, cant: `merge pull request #${num(c)} in ${repo(c)}` })],
    ["POST /repos/:owner/:repo/pulls/:number/reviews", (c) => ({ title: "Review pull request", ok: `Reviewed pull request #${num(c)} in ${repo(c)}${c.res?.state ? ` (${String(c.res.state).toLowerCase().replace(/_/g, " ")})` : ""}`, cant: `review pull request #${num(c)} in ${repo(c)}` })],
    ["GET /repos/:owner/:repo/pulls/:number/files", (c) => ({ title: "List changed files", ok: `Listed ${plural(count(c), "changed file")} in pull request #${num(c)} of ${repo(c)}`, cant: `list files in pull request #${num(c)}` })],

    /* ----- webhooks ----- */
    ["GET /repos/:owner/:repo/hooks", (c) => ({ title: "List webhooks", ok: `Listed ${plural(count(c), "webhook")} on ${repo(c)}`, cant: `list webhooks on ${repo(c)}` })],
    ["POST /repos/:owner/:repo/hooks", (c) => ({ title: "Add webhook", ok: `Added webhook #${c.res?.id ?? "?"} on ${repo(c)} sending to ${host(c.res?.config?.url ?? c.body.config?.url)}`, cant: `add a webhook on ${repo(c)}` })],
    ["PATCH /repos/:owner/:repo/hooks/:id", (c) => ({ title: "Update webhook", ok: `Updated webhook #${c.params.id} on ${repo(c)}`, cant: `update webhook #${c.params.id} on ${repo(c)}` })],
    ["DELETE /repos/:owner/:repo/hooks/:id", (c) => ({ title: "Delete webhook", ok: `Deleted webhook #${c.params.id} from ${repo(c)}`, cant: `delete webhook #${c.params.id} from ${repo(c)}` })],
    ["POST /repos/:owner/:repo/hooks/:id/pings", (c) => ({ title: "Ping webhook", ok: `Pinged webhook #${c.params.id} on ${repo(c)}`, cant: `ping webhook #${c.params.id} on ${repo(c)}` })],
    ["GET /repos/:owner/:repo/hooks/:id/deliveries", (c) => ({ title: "List deliveries", ok: `Listed deliveries of webhook #${c.params.id} on ${repo(c)}`, cant: `list deliveries of webhook #${c.params.id}` })],
    ["POST /orgs/:org/hooks", (c) => ({ title: "Add webhook", ok: `Added webhook #${c.res?.id ?? "?"} for ${c.params.org} sending to ${host(c.res?.config?.url ?? c.body.config?.url)}`, cant: `add a webhook for ${c.params.org}` })],
    ["GET /orgs/:org/hooks", (c) => ({ title: "List webhooks", ok: `Listed ${plural(count(c), "webhook")} for ${c.params.org}`, cant: `list webhooks for ${c.params.org}` })],

    /* ----- files, commits, branches ----- */
    ["GET /repos/:owner/:repo/contents/*", (c) => ({ title: "Read file", ok: `Read ${c.path.replace(/^\/repos\/[^/]+\/[^/]+\/contents\//, "") || "the top folder"} in ${repo(c)}`, cant: `read a file in ${repo(c)}` })],
    ["GET /repos/:owner/:repo/readme", (c) => ({ title: "Read README", ok: `Read the README of ${repo(c)}`, cant: `read the README of ${repo(c)}` })],
    ["PUT /repos/:owner/:repo/contents/*", (c) => ({ title: "Commit file", ok: `Committed ${c.path.replace(/^\/repos\/[^/]+\/[^/]+\/contents\//, "")} to ${repo(c)}${c.body.message ? `: ${quote(c.body.message, 50)}` : ""}`, cant: `commit a file to ${repo(c)}` })],
    ["DELETE /repos/:owner/:repo/contents/*", (c) => ({ title: "Delete file", ok: `Deleted ${c.path.replace(/^\/repos\/[^/]+\/[^/]+\/contents\//, "")} from ${repo(c)}`, cant: `delete a file from ${repo(c)}` })],
    ["GET /repos/:owner/:repo/commits", (c) => ({ title: "List commits", ok: `Listed ${plural(count(c), "commit")} in ${repo(c)}`, cant: `list commits in ${repo(c)}` })],
    ["GET /repos/:owner/:repo/branches", (c) => ({ title: "List branches", ok: `Listed ${plural(count(c), "branch", "branches")} in ${repo(c)}`, cant: `list branches in ${repo(c)}` })],
    ["POST /repos/:owner/:repo/git/refs", (c) => ({ title: "Create branch", ok: `Created ${String(c.body.ref ?? "a ref").replace(/^refs\/(heads|tags)\//, "")} in ${repo(c)}`, cant: `create a branch in ${repo(c)}` })],
    ["GET /repos/:owner/:repo/releases", (c) => ({ title: "List releases", ok: `Listed ${plural(count(c), "release")} for ${repo(c)}`, cant: `list releases for ${repo(c)}` })],
    ["POST /repos/:owner/:repo/releases", (c) => ({ title: "Publish release", ok: `Published release ${c.res?.tag_name ?? c.body.tag_name ?? ""} for ${repo(c)}`.replace("  ", " "), cant: `publish a release for ${repo(c)}` })],

    /* ----- organizations ----- */
    ["GET /orgs/:org", (c) => ({ title: "Read organization", ok: `Read organization ${c.params.org}`, cant: `read organization ${c.params.org}` })],
    ["GET /orgs/:org/members", (c) => ({ title: "List members", ok: `Listed ${plural(count(c), "member")} of ${c.params.org}`, cant: `list members of ${c.params.org}` })],

    /* ----- search and odds and ends ----- */
    ["GET /search/repositories", (c) => ({ title: "Search repositories", ok: `Searched repositories for ${quote(c.query.get("q"), 50)} and found ${c.res?.total_count ?? 0}`, cant: "search repositories" })],
    ["GET /search/issues", (c) => ({ title: "Search issues", ok: `Searched issues for ${quote(c.query.get("q"), 50)} and found ${c.res?.total_count ?? 0}`, cant: "search issues" })],
    ["GET /search/users", (c) => ({ title: "Search users", ok: `Searched users for ${quote(c.query.get("q"), 50)} and found ${c.res?.total_count ?? 0}`, cant: "search users" })],
    ["GET /search/code", (c) => ({ title: "Search code", ok: `Searched code for ${quote(c.query.get("q"), 50)} and found ${c.res?.total_count ?? 0}`, cant: "search code" })],
    ["GET /rate_limit", () => ({ title: "Rate limit", ok: "Checked the GitHub rate limit", cant: "check the rate limit" })],
    ["GET /meta", () => ({ title: "Server info", ok: "Read GitHub's server information", cant: "read server information" })],
    ["GET /zen", () => ({ title: "Zen", ok: "Asked GitHub for a line of zen", cant: "ask for a line of zen" })],
  ],
  (c) => {
    const verb = c.method === "GET" ? "Read" : c.method === "DELETE" ? "Deleted" : c.method === "POST" ? "Sent a request to" : "Changed";
    return { title: `${verb === "Read" ? "Read" : verb === "Deleted" ? "Delete" : "Call"} ${c.path.split("/").filter(Boolean).slice(0, 2).join("/") || "/"}`.slice(0, 50), ok: `${verb} GitHub's ${c.path}`, cant: `${c.method === "GET" ? "read" : "change"} ${c.path}` };
  },
);

export const GITHUB_EVENTS = [
  "push",
  "ping",
  "issues.opened",
  "issues.closed",
  "issues.reopened",
  "issues.edited",
  "issues.labeled",
  "issues.assigned",
  "issue_comment.created",
  "pull_request.opened",
  "pull_request.closed",
  "pull_request.synchronize",
  "pull_request_review.submitted",
  "repository.created",
  "repository.deleted",
  "release.published",
  "create",
  "fork",
  "check_run.created",
  "workflow_run.completed",
];
