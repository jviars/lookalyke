/**
 * GitHub webhooks, the way GitHub does them.
 *
 * The plugin keeps webhook subscriptions in a dispatcher that sends over the network itself. The adapter replaces that
 * with Lookalyke's engine, which is right, but its matching is simpler than GitHub's: a ping to a hook that did not
 * subscribe to "ping" is dropped, an organization event also reaches repository hooks, and a repository event never
 * reaches the organization's hooks. So the plugin's routes are handed this dispatcher instead (see `hooksFor`):
 *
 *   - a repository event goes to that repository's hooks AND its owner's organization-wide hooks;
 *   - an organization event goes to the organization's hooks only;
 *   - a ping goes to the hook that was pinged, whatever events it asked for;
 *   - each delivery is signed with that hook's own secret (config.secret), the way GitHub does, and a hook that has
 *     no secret gets no signature headers;
 *   - a hook that was just created is pinged;
 *   - the sandbox's own "webhooks go to" address, if set, also gets every event, signed with the sandbox's secret.
 *
 * Subscriptions live beside the store, not in it, so they are rebuilt from the store whenever it is restored.
 */
import type { Store, WebhookDispatcher } from "@emulators/core";
import { getGitHubStore } from "@emulators/github";
import type { SignArgs } from "../../define-app.js";
import { currentLk, hmac, uuidFrom, type EmulatorParts } from "../kit.js";
import { asPullRequest, INNER } from "./issues.js";

/** GitHub's timestamps have no fraction of a second ("2011-01-26T19:01:12Z"); the plugin's are `toISOString()`. */
export const wholeSeconds = (jsonText: string) => jsonText.replace(/"(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})\.\d{3}Z"/g, '"$1Z"');

/** Stands in for "this hook has no secret": GitHub sends X-Hub-Signature(-256) only "if the webhook is configured with a secret". */
const UNSIGNED = "\u0000no-secret";

/**
 * The plugin's push payload leaves out fields every push handler reads (`pusher`, `head_commit`, `created`...), and its
 * commits leave out what the `push` event's schema requires of each one: `tree_id`, `distinct`, `url` and `committer`
 * beside `id`, `message`, `timestamp` and `author` (webhook-push in github/rest-api-description). The plugin keeps no
 * tree per commit, so `tree_id` repeats the commit's id.
 */
function fillPush(payload: any): any {
  if (!payload || typeof payload !== "object") return payload;
  const zeros = "0".repeat(40);
  const before = String(payload.before ?? zeros);
  const after = String(payload.after ?? zeros);
  const who = { name: payload.sender?.login ?? null, email: payload.sender?.email ?? null };
  const commits = (Array.isArray(payload.commits) ? payload.commits : []).map((c: any) => {
    const author = { ...c?.author, username: c?.author?.username ?? payload.sender?.login };
    return { ...c, tree_id: c?.tree_id ?? c?.id, distinct: c?.distinct ?? true, url: c?.url ?? `${payload.repository?.html_url ?? ""}/commit/${c?.id}`, author, committer: c?.committer ?? author };
  });
  return {
    ref: payload.ref,
    before,
    after,
    created: before === zeros,
    deleted: after === zeros,
    forced: false,
    base_ref: null,
    compare: `${payload.repository?.html_url ?? ""}/compare/${before.slice(0, 12)}...${after.slice(0, 12)}`,
    ...payload,
    commits,
    head_commit: commits[commits.length - 1] ?? null,
    // `pusher.name` is required; the plugin's own pusher (on a test push) is a user object without one.
    pusher: typeof payload.pusher?.name === "string" ? payload.pusher : who,
  };
}

/** The organization as webhook payloads carry it. */
function organizationOf(org: any, api: string) {
  const at = `${api}/orgs/${org.login}`;
  return { login: org.login, id: org.id, node_id: org.node_id, url: at, repos_url: `${at}/repos`, events_url: `${at}/events`, hooks_url: `${at}/hooks`, issues_url: `${at}/issues`, members_url: `${at}/members{/member}`, public_members_url: `${at}/public_members{/member}`, avatar_url: org.avatar_url ?? "", description: org.description ?? null };
}

/** The API's address, read from a URL the payload already carries. */
const apiOf = (payload: any): string => String(payload?.repository?.url ?? payload?.hook?.url ?? payload?.sender?.url ?? "").replace(/\/(repos|orgs|users)\/.*$/, "");

export function hooksFor(real: WebhookDispatcher, store: Store): WebhookDispatcher {
  const gh = getGitHubStore(store);
  const dispatch = async (event: string, action: string | undefined, raw: any, owner: string, repo?: string) => {
    const lk = currentLk();
    if (!lk) return;
    let payload = event === "push" ? fillPush(raw) : raw;
    const repoRow = repo ? gh.repos.findOneBy("full_name", `${owner}/${repo}`) : undefined;
    const org = gh.orgs.findOneBy("login", owner);
    // A pull request is an issue too (see issues.ts): what happens to it is a `pull_request` event, never an `issues`
    // one, and an `issue_comment` on it says so with `issue.pull_request`.
    const number = payload?.issue?.number;
    const pull = repoRow && typeof number === "number" ? gh.pullRequests.findBy("repo_id", repoRow.id).find((p) => p.number === number) : undefined;
    if (pull && event === "issues") return;
    if (pull && payload.issue && !payload.issue.pull_request) payload = { ...payload, issue: asPullRequest(payload.issue, (pull as any).merged_at ?? null) };
    // "Webhook payloads contain the organization property when the webhook is configured for an organization, or when
    // the event occurs from activity in a repository owned by an organization."
    if (org && payload && typeof payload === "object" && !payload.organization && apiOf(payload)) payload = { ...payload, organization: organizationOf(org, apiOf(payload)) };
    if (payload && typeof payload === "object") payload = JSON.parse(wholeSeconds(JSON.stringify(payload)));
    const type = action ? `${event}.${action}` : event;
    const subs = real
      .getSubscriptions(owner)
      .filter((s) => s.active && (repo === undefined ? s.repo === undefined : s.repo === undefined || s.repo === repo))
      .filter((s) => (event === "ping" ? (typeof payload?.hook_id === "number" ? s.id === payload.hook_id : true) : s.events.includes("*") || s.events.includes(event)));
    const where = repo ? `${owner}/${repo}` : owner;
    const sentence = `Sent GitHub ${action && event !== "push" ? `${event} (${action})` : event} for ${where}`;
    for (const s of subs) {
      // Which hook this is, and what it is installed on (the "Delivery headers" on docs.github.com's webhook events page).
      const on = s.repo ? gh.repos.findOneBy("full_name", `${owner}/${s.repo}`) : org;
      const headers = { "X-GitHub-Hook-ID": String(s.id), "X-GitHub-Hook-Installation-Target-Type": s.repo ? "repository" : "organization", ...(on ? { "X-GitHub-Hook-Installation-Target-ID": String(on.id) } : {}) };
      lk.emit({ type, payload, targets: [{ url: s.url, secret: s.secret || UNSIGNED }], onlyTargets: true, headers, sentence });
    }
    const target = lk.webhookTarget();
    if (target && event !== "ping" && !subs.some((s) => s.url === target)) lk.emit({ type, payload, onlyTargets: false, sentence });
  };
  // The plugin wraps `dispatch` once more at registration (for GitHub Apps). Nothing here uses Apps, so that wrapper is
  // ignored and this one stays.
  return new Proxy(real, {
    get(target, prop) {
      if (prop === "dispatch") return dispatch;
      const v = Reflect.get(target, prop, target);
      return typeof v === "function" ? v.bind(target) : v;
    },
    set(target, prop, value) {
      if (prop === "dispatch") return true;
      (target as any)[prop] = value;
      return true;
    },
  });
}

/**
 * "After you create a new webhook, GitHub will send you a simple ping event to let you know you've set up the webhook
 * correctly" (docs.github.com, Creating webhooks). The plugin only pings when asked, so a hook that was just made is
 * pinged through the plugin's own ping route.
 */
export function pingNewHooks({ app, store }: EmulatorParts) {
  const gh = getGitHubStore(store);
  const made = async (c: any, next: () => Promise<void>) => {
    if (c.req.method !== "POST" || c.req.header(INNER)) return next();
    const before = new Set(gh.webhooks.all().map((w) => w.id));
    await next();
    const hook = gh.webhooks.all().find((w) => !before.has(w.id));
    if (!hook) return;
    const headers = new Headers(c.req.raw.headers);
    headers.set(INNER, "1");
    headers.delete("content-length");
    headers.delete("content-type");
    const url = new URL(c.req.url);
    url.pathname = `${url.pathname.replace(/\/$/, "")}/${hook.id}/pings`;
    await app.fetch(new Request(url, { method: "POST", headers }));
  };
  app.use("/repos/:owner/:repo/hooks", made);
  app.use("/orgs/:org/hooks", made);
}

/** Put every hook the store holds back into the dispatcher (after a restart, a reset or a seed load). */
export function resubscribe(store: Store, real: WebhookDispatcher) {
  const gh = getGitHubStore(store);
  for (const s of real.getSubscriptions()) real.unregister(s.id);
  for (const wh of gh.webhooks.all()) {
    let owner: string | undefined;
    let repoName: string | undefined;
    if (wh.repo_id !== null) {
      const repo = gh.repos.get(wh.repo_id);
      if (!repo) continue;
      [owner, repoName] = repo.full_name.split("/");
    } else if (wh.org_id !== null) {
      owner = gh.orgs.get(wh.org_id)?.login;
    }
    if (!owner) continue;
    real.register({ id: wh.id, url: wh.config.url, events: wh.events, active: wh.active, secret: wh.config.secret, owner, repo: repoName });
  }
}

/**
 * GitHub's headers: the event name, a delivery id, and the signature over the exact body, `sha256=<hex>`. The two
 * signature headers are only there when the hook has a secret.
 */
export function signGitHub({ secret, body, event, deliveryId }: SignArgs): Record<string, string> {
  return {
    "user-agent": "GitHub-Hookshot/lookalyke",
    "X-GitHub-Event": event.split(".")[0]!,
    "X-GitHub-Delivery": uuidFrom(deliveryId),
    ...(secret === UNSIGNED ? {} : { "X-Hub-Signature": `sha1=${hmac("sha1", secret, body)}`, "X-Hub-Signature-256": `sha256=${hmac("sha256", secret, body)}` }),
  };
}
