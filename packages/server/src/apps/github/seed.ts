/**
 * What a fresh GitHub sandbox holds.
 *
 * The plugin's own default seed makes two accounts (ghost and admin). On top of that every sandbox gets `octocat`,
 * the account the sandbox's keys act as, so `GET /user` works the moment the app is on. The "busy-spring-week" seed
 * adds a small crew: three more people, the maple-crew organization, three repositories and a handful of issues.
 */
import type { Store } from "@emulators/core";
import { getGitHubStore, seedFromConfig } from "@emulators/github";

/** The account the sandbox's keys act as. It is the third user the plugin makes (ghost 1, admin 2), so its id is fixed. */
export const DEFAULT_USER = { login: "octocat", id: 3, scopes: ["*"] };

export function baseSeed(store: Store, baseUrl: string) {
  seedFromConfig(store, baseUrl, {
    users: [{ login: "octocat", name: "The Octocat", email: "octocat@example.com", bio: "The account this sandbox's token signs in as.", location: "Your computer" }],
  });
  const me = getGitHubStore(store).users.findOneBy("login", DEFAULT_USER.login);
  if (me?.id !== DEFAULT_USER.id) throw new Error(`GitHub fake: expected ${DEFAULT_USER.login} to be user ${DEFAULT_USER.id}, got ${me?.id}`);
}

const nodeId = (type: string, id: number) => Buffer.from(`0:${type}${id}`).toString("base64").replace(/=+$/, "");
const daysAgo = (n: number) => new Date(Date.now() - n * 86_400_000).toISOString();

interface SeedIssue {
  repo: string;
  title: string;
  body: string;
  by: string;
  daysAgo: number;
  labels?: string[];
  assignee?: string;
  closed?: boolean;
}

function addIssues(store: Store, issues: SeedIssue[]) {
  const gh = getGitHubStore(store);
  for (const i of issues) {
    const repo = gh.repos.findOneBy("full_name", i.repo);
    const author = gh.users.findOneBy("login", i.by);
    if (!repo || !author) continue;
    const labelIds = (i.labels ?? []).map((name) => {
      const have = gh.labels.findBy("repo_id", repo.id).find((l) => l.name === name);
      if (have) return have.id;
      const l = gh.labels.insert({ node_id: "", repo_id: repo.id, name, description: null, color: name === "bug" ? "d73a4a" : "a2eeef", default: true });
      gh.labels.update(l.id, { node_id: nodeId("Label", l.id) });
      return l.id;
    });
    const number = Math.max(0, ...gh.issues.findBy("repo_id", repo.id).map((x) => x.number), ...gh.pullRequests.findBy("repo_id", repo.id).map((x) => x.number)) + 1;
    const assignee = i.assignee ? gh.users.findOneBy("login", i.assignee) : undefined;
    const row = gh.issues.insert({
      node_id: "",
      number,
      repo_id: repo.id,
      title: i.title,
      body: i.body,
      state: i.closed ? "closed" : "open",
      state_reason: i.closed ? "completed" : null,
      locked: false,
      active_lock_reason: null,
      user_id: author.id,
      assignee_ids: assignee ? [assignee.id] : [],
      label_ids: labelIds,
      milestone_id: null,
      comments: 0,
      closed_at: i.closed ? daysAgo(Math.max(0, i.daysAgo - 1)) : null,
      closed_by_id: i.closed ? author.id : null,
      is_pull_request: false,
    });
    gh.issues.update(row.id, { node_id: nodeId("Issue", row.id), created_at: daysAgo(i.daysAgo), updated_at: daysAgo(Math.max(0, i.daysAgo - 1)) } as any);
    if (!i.closed) gh.repos.update(repo.id, { open_issues_count: repo.open_issues_count + 1 });
    const ev = gh.issueEvents.insert({ node_id: "", repo_id: repo.id, issue_number: number, event: "opened", actor_id: author.id, commit_id: null, commit_url: null, label_name: null, assignee_id: null, milestone_title: null, rename: null });
    gh.issueEvents.update(ev.id, { node_id: nodeId("IssueEvent", ev.id) });
  }
}

export function busySpringWeek(store: Store, baseUrl: string) {
  seedFromConfig(store, baseUrl, {
    users: [
      { login: "dana", name: "Dana Whitfield", email: "dana@example.com", bio: "Runs the crew schedule." },
      { login: "sam", name: "Sam Okafor", email: "sam@example.com", bio: "Mobile and a bit of everything." },
      { login: "priya", name: "Priya Raman", email: "priya@example.com", bio: "Design." },
    ],
    orgs: [
      {
        login: "maple-crew",
        name: "Maple Crew",
        description: "Lawn, snow and gutters for Maple Ridge.",
        members: [{ login: "octocat", role: "admin" }, { login: "dana" }, { login: "sam" }],
      },
    ],
    repos: [
      { owner: "maple-crew", name: "web", description: "The Maple Crew booking site", language: "TypeScript", topics: ["nextjs", "booking"], auto_init: true },
      { owner: "maple-crew", name: "crew-app", description: "The phone app the crews use on site", language: "Swift", topics: ["ios"], auto_init: true },
      { owner: "octocat", name: "hello-world", description: "My first repository", language: "JavaScript", auto_init: true },
    ],
  });
  // The crew can push to the organization's repositories.
  const gh = getGitHubStore(store);
  for (const full of ["maple-crew/web", "maple-crew/crew-app"]) {
    const repo = gh.repos.findOneBy("full_name", full);
    for (const login of ["dana", "sam"]) {
      const user = gh.users.findOneBy("login", login);
      if (repo && user) gh.collaborators.insert({ repo_id: repo.id, user_id: user.id, permission: "push" });
    }
  }
  addIssues(store, [
    { repo: "maple-crew/web", title: "Gate code not working", body: "The gate code shown on the job page is last week's. Customers are texting us.", by: "dana", daysAgo: 6, labels: ["bug"], assignee: "octocat" },
    { repo: "maple-crew/web", title: "Invoice PDF drops the logo", body: "The logo is missing on invoices opened from the customer link.", by: "priya", daysAgo: 4, labels: ["bug"] },
    { repo: "maple-crew/web", title: "Let customers reschedule from the text message", body: "A link in the reminder text that opens the reschedule page.", by: "dana", daysAgo: 3, labels: ["enhancement"] },
    { repo: "maple-crew/web", title: "Old booking form is still linked from the footer", body: "Removed in the redesign, the link is still there.", by: "sam", daysAgo: 9, closed: true },
    { repo: "maple-crew/crew-app", title: "Push notifications arrive twice", body: "On iOS 17 each job notification shows up two times.", by: "sam", daysAgo: 2, labels: ["bug"], assignee: "sam" },
  ]);
}
