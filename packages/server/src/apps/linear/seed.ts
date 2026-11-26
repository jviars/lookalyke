/**
 * What a fresh Linear sandbox holds.
 *
 * The plugin's default seed makes a workspace, two people (admin and a developer), the ENG team with its states, two
 * labels, a project, a cycle, one issue, an example OAuth client and a test token. Lookalyke keeps the people, team and
 * issue, and drops the example client and test token (the sandbox's own key and client id replace them). The
 * "busy-spring-week" seed turns it into Maple Ridge's engineering and operations teams with a realistic backlog.
 */
import type { Store } from "@emulators/core";
import { getLinearStore, seedFromConfig } from "@emulators/linear";

/** The person the sandbox's key acts as (the plugin's admin). */
export const DEFAULT_USER = { login: "admin@linear.local", id: 1, scopes: ["admin", "read", "write", "issues:create", "comments:create"] };

/** The plugin writes linear.app addresses into workspaces and teams; point them at this fake instead. */
function localUrls(store: Store, baseUrl: string) {
  const ls = getLinearStore(store);
  for (const o of ls.organizations.all()) ls.organizations.update(o.id, { url: `${baseUrl}/${o.url_key}` });
  const key = ls.organizations.all()[0]?.url_key ?? "sandbox";
  for (const t of ls.teams.all()) ls.teams.update(t.id, { url: `${baseUrl}/${key}/team/${t.key}` });
}

export function tidySeed(store: Store, baseUrl: string) {
  const ls = getLinearStore(store);
  for (const app of ls.oauthApps.all()) ls.oauthApps.delete(app.id);
  for (const t of ls.tokens.all()) ls.tokens.delete(t.id);
  seedFromConfig(store, baseUrl, { organization: { name: "Sandbox", url_key: "sandbox" } });
  localUrls(store, baseUrl);
}

export function busySpringWeek(store: Store, baseUrl: string) {
  seedFromConfig(store, baseUrl, {
    organization: { name: "Maple Ridge", url_key: "maple-ridge" },
    users: [
      { email: "dana@example.com", name: "Dana Whitfield" },
      { email: "sam@example.com", name: "Sam Okafor" },
      { email: "priya@example.com", name: "Priya Raman" },
    ],
    teams: [{ key: "OPS", name: "Operations", description: "Crews, equipment and suppliers" }],
    labels: [
      { name: "Crew app", color: "#5b8def", team: "ENG" },
      { name: "Customer-facing", color: "#e08a4b" },
    ],
    projects: [
      { name: "Spring launch", description: "Everything that has to work before the first mow.", state: "started", team: "ENG" },
      { name: "Reminder texts", state: "planned", team: "ENG" },
    ],
    cycles: [{ team: "ENG", name: "Cycle 2", number: 2 }],
    issues: [
      { team: "ENG", title: "Fix local checkout test", description: "The checkout test fails on a clean clone because it reads last week's price list.", priority: 2, state: "In Progress", assignee: "sam@example.com", creator: "dana@example.com", project: "Spring launch", labels: ["Bug"] },
      { team: "ENG", title: "Reminder texts send twice", description: "Customers get two texts an hour apart.", priority: 1, state: "Todo", assignee: "dev@linear.local", creator: "dana@example.com", project: "Reminder texts", labels: ["Bug", "Customer-facing"] },
      { team: "ENG", title: "Add a reschedule link to reminder texts", priority: 3, state: "Backlog", creator: "priya@example.com", project: "Reminder texts", labels: ["Feature"] },
      { team: "ENG", title: "Crew app crashes when the phone is offline", description: "Seen on three crew phones on Tuesday.", priority: 1, state: "Todo", assignee: "sam@example.com", creator: "sam@example.com", labels: ["Bug", "Crew app"] },
      { team: "ENG", title: "Invoice PDF drops the logo", priority: 4, state: "Done", creator: "priya@example.com", labels: ["Bug"] },
      { team: "OPS", title: "Order spring mulch", description: "Forty yards, delivered Thursday.", priority: 2, state: "Todo", assignee: "dana@example.com", creator: "dana@example.com" },
      { team: "OPS", title: "Service the second mower", priority: 3, state: "In Progress", assignee: "dana@example.com", creator: "dana@example.com" },
    ],
    comments: [
      { issue: "Fix local checkout test", body: "It passes on my machine. I think the price list fixture is stale.", user: "sam@example.com" },
      { issue: "Reminder texts send twice", body: "Same customer, same job, 11:02 and 12:02.", user: "dana@example.com" },
    ],
  });
  localUrls(store, baseUrl);
}
