/**
 * What a fresh Clerk sandbox holds.
 *
 * The plugin's default seed makes one user (Test User, test@example.com) and an example OAuth client. Lookalyke keeps
 * the user and drops the example client (the sandbox's own client id replaces it). "busy-spring-week" adds a crew of
 * users, including dana@example.com, and the Maple Crew organization.
 */
import type { Store } from "@emulators/core";
import { getClerkStore, seedFromConfig } from "@emulators/clerk";

export function tidySeed(store: Store) {
  const cs = getClerkStore(store);
  for (const app of cs.oauthApps.all()) cs.oauthApps.delete(app.id);
}

export function busySpringWeek(store: Store, baseUrl: string) {
  seedFromConfig(store, baseUrl, {
    users: [
      { email_addresses: ["dana@example.com"], first_name: "Dana", last_name: "Whitfield", username: "dana", password: "correct-horse-battery", public_metadata: { role: "scheduler" } },
      { email_addresses: ["sam@example.com"], first_name: "Sam", last_name: "Okafor", username: "sam", password: "correct-horse-battery", public_metadata: { role: "crew" } },
      { email_addresses: ["priya@example.com"], first_name: "Priya", last_name: "Raman", username: "priya", password: "correct-horse-battery", public_metadata: { role: "design" } },
      { email_addresses: ["leo@example.com", "leo.martin@example.org"], first_name: "Leo", last_name: "Martin", username: "leo", public_metadata: { role: "crew" } },
    ],
    organizations: [
      {
        name: "Maple Crew",
        slug: "maple-crew",
        public_metadata: { plan: "spring" },
        members: [
          { email: "dana@example.com", role: "admin" },
          { email: "sam@example.com", role: "member" },
          { email: "leo@example.com", role: "member" },
        ],
      },
    ],
  });
}
