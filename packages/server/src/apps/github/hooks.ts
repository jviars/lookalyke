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
 *   - each delivery is signed with that hook's own secret (config.secret), the way GitHub does;
 *   - the sandbox's own "webhooks go to" address, if set, also gets every event, signed with the sandbox's secret.
 *
 * Subscriptions live beside the store, not in it, so they are rebuilt from the store whenever it is restored.
 */
import type { Store, WebhookDispatcher } from "@emulators/core";
import { getGitHubStore } from "@emulators/github";
import type { SignArgs } from "../../define-app.js";
import { currentLk, hmac, uuidFrom } from "../kit.js";

/** The plugin's push payload leaves out fields every push handler reads (`pusher`, `head_commit`, `created`...). */
function fillPush(payload: any): any {
  if (!payload || typeof payload !== "object") return payload;
  const zeros = "0".repeat(40);
  const commits = Array.isArray(payload.commits) ? payload.commits : [];
  const before = String(payload.before ?? zeros);
  const after = String(payload.after ?? zeros);
  return {
    ref: payload.ref,
    before,
    after,
    created: before === zeros,
    deleted: after === zeros,
    forced: false,
    base_ref: null,
    compare: `${payload.repository?.html_url ?? ""}/compare/${before.slice(0, 12)}...${after.slice(0, 12)}`,
    commits,
    head_commit: commits[commits.length - 1] ?? null,
    pusher: { name: payload.sender?.login ?? null, email: payload.sender?.email ?? null },
    ...payload,
  };
}

export function hooksFor(real: WebhookDispatcher): WebhookDispatcher {
  const dispatch = async (event: string, action: string | undefined, raw: any, owner: string, repo?: string) => {
    const lk = currentLk();
    if (!lk) return;
    const payload = event === "push" ? fillPush(raw) : raw;
    const type = action ? `${event}.${action}` : event;
    const subs = real
      .getSubscriptions(owner)
      .filter((s) => s.active && (repo === undefined ? s.repo === undefined : s.repo === undefined || s.repo === repo))
      .filter((s) => (event === "ping" ? (typeof payload?.hook_id === "number" ? s.id === payload.hook_id : true) : s.events.includes("*") || s.events.includes(event)));
    const where = repo ? `${owner}/${repo}` : owner;
    const sentence = `Sent GitHub ${action && event !== "push" ? `${event} (${action})` : event} for ${where}`;
    for (const s of subs) {
      lk.emit({ type, payload, targets: [{ url: s.url, secret: s.secret }], onlyTargets: true, headers: { "X-GitHub-Hook-ID": String(s.id) }, sentence });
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

/** GitHub's headers: the event name, a delivery id, and the signature over the exact body, `sha256=<hex>`. */
export function signGitHub({ secret, body, event, deliveryId }: SignArgs): Record<string, string> {
  return {
    "user-agent": "GitHub-Hookshot/lookalyke",
    "X-GitHub-Event": event.split(".")[0]!,
    "X-GitHub-Delivery": uuidFrom(deliveryId),
    "X-Hub-Signature": `sha1=${hmac("sha1", secret, body)}`,
    "X-Hub-Signature-256": `sha256=${hmac("sha256", secret, body)}`,
  };
}
