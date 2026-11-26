/**
 * Things that happen on GitHub without your app asking: someone opens an issue, comments, pushes. Each one is a real
 * call to the fake as another person, so the records change and your webhooks arrive exactly as they would.
 */
import type { FakeApp, Lk, Trigger } from "../../define-app.js";
import { internalCall, plural, quote } from "../kit.js";

let router: FakeApp | null = null;

const snapshot = (lk: Lk<any>) => (lk.state as any).emulate?.snapshot?.collections as Record<string, { items: any[] }> | undefined;
const repos = (lk: Lk<any>): string[] => (snapshot(lk)?.["github.repos"]?.items ?? []).filter((r) => r.owner_type === "Organization" || r.owner_id !== 1).map((r) => r.full_name as string);
const people = (lk: Lk<any>): string[] => (snapshot(lk)?.["github.users"]?.items ?? []).map((u) => u.login as string).filter((l) => !["ghost", "admin", "octocat"].includes(l));

const pick = (lk: Lk<any>, params: Record<string, string | undefined>) => {
  const repo = params.repo || repos(lk)[0];
  const by = params.by || people(lk)[0] || "octocat";
  if (!repo) throw new Error("There is no repository yet. Create one (or load the Busy spring week data) and try again.");
  return { repo, by };
};

const sentTo = (n: number) => (n ? ` Sent to ${plural(n, "address", "addresses")}.` : " Nothing was sent: no webhook is registered on that repository and no address is set in Webhooks.");

export const githubTriggers = {
  attach(app: FakeApp) {
    router = app;
  },
  list: [
    {
      id: "issue-opened",
      label: "Someone opens an issue",
      hint: (lk) => `GitHub \u00b7 ${repos(lk)[0] ?? "no repositories yet"}`,
      async run(lk, params) {
        const { repo, by } = pick(lk, params);
        const title = params.title || "Gate code not working";
        const r = await internalCall(router!, lk, "POST", `/repos/${repo}/issues`, { as: by, json: { title, body: params.body || "Opened from Lookalyke." } });
        if (r.status !== 201) throw new Error(r.json?.message ?? `GitHub answered ${r.status}`);
        return { message: `${by} opened issue #${r.json.number} ${quote(title)} in ${repo}.${sentTo(r.sent)}` };
      },
    },
    {
      id: "issue-commented",
      label: "Someone comments on an issue",
      hint: (lk) => `GitHub \u00b7 ${repos(lk)[0] ?? "no repositories yet"}`,
      async run(lk, params) {
        const { repo, by } = pick(lk, params);
        const number = params.number || "1";
        const r = await internalCall(router!, lk, "POST", `/repos/${repo}/issues/${number}/comments`, { as: by, json: { body: params.body || "Any update on this?" } });
        if (r.status !== 201) throw new Error(r.json?.message ?? `GitHub answered ${r.status}`);
        return { message: `${by} commented on #${number} in ${repo}.${sentTo(r.sent)}` };
      },
    },
    {
      id: "push",
      label: "Someone pushes a commit",
      hint: (lk) => `GitHub \u00b7 ${repos(lk)[0] ?? "no repositories yet"}`,
      async run(lk, params) {
        const { repo, by } = pick(lk, params);
        const path = params.path || `notes/${Date.now().toString(36)}.md`;
        const r = await internalCall(router!, lk, "PUT", `/repos/${repo}/contents/${path}`, { as: by, json: { message: params.message || "Add a note", content: Buffer.from("Added from Lookalyke.\n").toString("base64") } });
        if (r.status !== 201 && r.status !== 200) throw new Error(r.json?.message ?? `GitHub answered ${r.status}`);
        return { message: `${by} pushed ${path} to ${repo}.${sentTo(r.sent)}` };
      },
    },
  ] satisfies Trigger<any>[],
};
