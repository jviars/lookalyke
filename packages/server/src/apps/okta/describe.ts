/**
 * Plain-English Activity sentences for Okta: "Created Okta user Jordan Reyes (jordan.reyes@mapleridge.example)",
 * "Added Marcus Oyelaran to the Okta group Crew leads", "Signed in as dana.whitfield@... on the fake Okta sign-in page".
 */
import type { Lk } from "../../define-app.js";
import { describer, plural, quote, type DescribeCtx } from "../kit.js";

const items = (lk: Lk<any>, key: string): any[] => lk.state?.emulate?.snapshot?.collections?.[key]?.items ?? [];
const userName = (c: DescribeCtx, ref?: string) => {
  const r = ref ?? c.params.id;
  if (c.res?.profile?.login) return personOf(c.res);
  const u = items(c.lk, "okta.users").find((x) => x.okta_id === r || x.login === r || x.email === r);
  return u ? `${`${u.first_name ?? ""} ${u.last_name ?? ""}`.trim() || u.display_name || u.login} (${u.login})` : `user ${r}`;
};
const personOf = (u: any) => `${[u.profile?.firstName, u.profile?.lastName].filter(Boolean).join(" ") || u.profile?.login} (${u.profile?.login})`;
const groupName = (c: DescribeCtx, ref?: string) => {
  const r = ref ?? c.params.id;
  return c.res?.profile?.name && !c.res?.profile?.login ? c.res.profile.name : (items(c.lk, "okta.groups").find((g) => g.okta_id === r)?.name ?? `group ${r}`);
};
const appName = (c: DescribeCtx, ref?: string) => {
  const r = ref ?? c.params.id;
  return c.res?.label ?? items(c.lk, "okta.apps").find((a) => a.okta_id === r)?.label ?? `app ${r}`;
};
const server = (c: DescribeCtx) => (c.params.as ? `the ${c.params.as} authorization server` : "the org authorization server");
const count = (c: DescribeCtx) => (Array.isArray(c.res) ? c.res.length : 0);
const LIFECYCLE: Record<string, [string, string]> = {
  activate: ["Activated", "activate"],
  deactivate: ["Deactivated", "deactivate"],
  suspend: ["Suspended", "suspend"],
  unsuspend: ["Unsuspended", "unsuspend"],
  reactivate: ["Sent a new activation to", "reactivate"],
};

const signin = (prefix: string) =>
  [
    [`GET ${prefix}/authorize`, (c: DescribeCtx) => ({ title: "Sign-in page", ok: `Showed the fake Okta sign-in page (${server(c)})`, cant: "show the fake Okta sign-in page" })],
    [`POST ${prefix}/authorize/callback`, (c: DescribeCtx) => ({ title: "Sign in", ok: `Signed in as ${userName(c, c.body.user_ref)} on the fake Okta sign-in page`, cant: "sign in on the fake Okta sign-in page" })],
    [
      `POST ${prefix}/token`,
      (c: DescribeCtx) => {
        const g = c.body.grant_type;
        if (g === "refresh_token") return { title: "Refresh token", ok: `Refreshed an Okta access token on ${server(c)}`, cant: "refresh an access token" };
        if (g === "client_credentials") return { title: "Service token", ok: `Issued an Okta access token for ${c.res?.scope ?? c.body.scope ?? "no scopes"} to a service app (client credentials, ${server(c)})`, cant: `get a client-credentials token from ${server(c)}` };
        return { title: "Sign-in token", ok: `Swapped a sign-in code for Okta tokens on ${server(c)}${c.res?.refresh_token ? ", with a refresh token" : ""}`, cant: "swap a sign-in code for tokens" };
      },
    ],
    [`GET ${prefix}/userinfo`, (c: DescribeCtx) => ({ title: "User info", ok: `Read who is signed in: ${c.res?.preferred_username ?? c.res?.sub ?? "a user"}`, cant: "read the signed-in user's info" })],
    [`POST ${prefix}/introspect`, (c: DescribeCtx) => ({ title: "Check a token", ok: `Checked an Okta token: ${c.res?.active ? `active, for ${c.res.username ?? c.res.client_id}` : "not active"}`, cant: "check a token" })],
    [`POST ${prefix}/revoke`, (c: DescribeCtx) => ({ title: "Revoke a token", ok: `Revoked an Okta token on ${server(c)}`, cant: "revoke a token" })],
    [`GET ${prefix}/keys`, (c: DescribeCtx) => ({ title: "Signing keys", ok: `Read the signing keys of ${server(c)}`, cant: "read the signing keys" })],
    [`GET ${prefix}/logout`, () => ({ title: "Sign out", ok: "Signed out of the fake Okta", cant: "sign out" })],
  ] as const;

export const describeOkta = describer(
  "Okta",
  [
    ...(signin("/oauth2/v1") as any),
    ...(signin("/oauth2/:as/v1") as any),
    ["GET /.well-known/:doc", () => ({ title: "Discovery", ok: "Read the org authorization server's discovery document", cant: "read the discovery document" })],
    ["GET /oauth2/:as/.well-known/:doc", (c) => ({ title: "Discovery", ok: `Read the discovery document of ${server(c)}`, cant: "read the discovery document" })],

    /* ----- users ----- */
    ["GET /api/v1/users", (c) => ({ title: "List users", ok: `Listed ${plural(count(c), "Okta user")}${c.query.get("search") || c.query.get("filter") || c.query.get("q") ? ` matching ${quote(c.query.get("search") ?? c.query.get("filter") ?? c.query.get("q"))}` : ""}`, cant: "list users" })],
    ["POST /api/v1/users", (c) => ({ title: "Create a user", ok: `Created Okta user ${personOf(c.res ?? {})}${c.res?.status ? `, ${String(c.res.status).toLowerCase()}` : ""}`, cant: `create the Okta user ${c.body?.profile?.login ?? ""}`.trim() })],
    ["GET /api/v1/users/me", (c) => ({ title: "Signed-in user", ok: `Looked up the signed-in Okta user ${userName(c)}`, cant: "look up the signed-in user" })],
    ["GET /api/v1/users/:id", (c) => ({ title: "Read a user", ok: `Read Okta user ${userName(c)}`, cant: `read Okta user ${c.params.id}` })],
    ["POST /api/v1/users/:id", (c) => ({ title: "Update a user", ok: `Updated the profile of Okta user ${userName(c)}`, cant: `update Okta user ${c.params.id}` })],
    ["PUT /api/v1/users/:id", (c) => ({ title: "Replace a user", ok: `Replaced the profile of Okta user ${userName(c)}`, cant: `replace Okta user ${c.params.id}` })],
    ["DELETE /api/v1/users/:id", (c) => ({ title: "Delete a user", ok: items(c.lk, "okta.users").some((u) => u.okta_id === c.params.id || u.login === c.params.id) ? `Deactivated Okta user ${userName(c)} (deleting a user deactivates it first; delete again to remove it)` : `Deleted Okta user ${c.params.id}`, cant: `delete Okta user ${c.params.id}` })],
    ["GET /api/v1/users/:id/groups", (c) => ({ title: "A user's groups", ok: `Listed the ${plural(count(c), "group")} ${userName(c)} is in`, cant: "list a user's groups" })],
    ["POST /api/v1/users/:id/lifecycle/:op", (c) => ({ title: `${(LIFECYCLE[c.params.op!]?.[1] ?? c.params.op!).replace(/^./, (x) => x.toUpperCase())} a user`, ok: `${LIFECYCLE[c.params.op!]?.[0] ?? c.params.op} Okta user ${userName(c)}`, cant: `${LIFECYCLE[c.params.op!]?.[1] ?? c.params.op} Okta user ${userName(c)}` })],
    ["DELETE /api/v1/users/:id/sessions", (c) => ({ title: "End sessions", ok: `Ended the Okta sessions of ${userName(c)}${c.query.get("oauthTokens") === "true" ? " and revoked their tokens" : ""}`, cant: "end a user's sessions" })],

    /* ----- groups ----- */
    ["GET /api/v1/groups", (c) => ({ title: "List groups", ok: `Listed ${plural(count(c), "Okta group")}`, cant: "list groups" })],
    ["POST /api/v1/groups", (c) => ({ title: "Create a group", ok: `Created the Okta group ${c.res?.profile?.name ?? c.body?.profile?.name}`, cant: `create the Okta group ${c.body?.profile?.name ?? ""}`.trim() })],
    ["GET /api/v1/groups/:id", (c) => ({ title: "Read a group", ok: `Read the Okta group ${groupName(c)}`, cant: `read group ${c.params.id}` })],
    ["PUT /api/v1/groups/:id", (c) => ({ title: "Update a group", ok: `Updated the Okta group ${groupName(c)}`, cant: `update group ${c.params.id}` })],
    ["DELETE /api/v1/groups/:id", (c) => ({ title: "Delete a group", ok: `Deleted the Okta group ${c.params.id}`, cant: `delete group ${c.params.id}` })],
    ["GET /api/v1/groups/:id/users", (c) => ({ title: "Group members", ok: `Listed the ${plural(count(c), "member")} of the Okta group ${groupName(c)}`, cant: "list a group's members" })],
    ["PUT /api/v1/groups/:id/users/:user", (c) => ({ title: "Add to group", ok: `Added ${userName(c, c.params.user)} to the Okta group ${groupName(c)}`, cant: `add a user to group ${c.params.id}` })],
    ["DELETE /api/v1/groups/:id/users/:user", (c) => ({ title: "Remove from group", ok: `Removed ${userName(c, c.params.user)} from the Okta group ${groupName(c)}`, cant: `remove a user from group ${c.params.id}` })],

    /* ----- apps and servers ----- */
    ["GET /api/v1/apps", (c) => ({ title: "List apps", ok: `Listed ${plural(count(c), "Okta app")}`, cant: "list apps" })],
    ["POST /api/v1/apps", (c) => ({ title: "Create an app", ok: `Created the Okta app ${c.res?.label ?? c.body?.label} (${c.res?.signOnMode ?? c.body?.signOnMode})`, cant: `create the Okta app ${c.body?.label ?? ""}`.trim() })],
    ["GET /api/v1/apps/:id", (c) => ({ title: "Read an app", ok: `Read the Okta app ${appName(c)}`, cant: `read app ${c.params.id}` })],
    ["PUT /api/v1/apps/:id", (c) => ({ title: "Update an app", ok: `Updated the Okta app ${appName(c)}`, cant: `update app ${c.params.id}` })],
    ["DELETE /api/v1/apps/:id", (c) => ({ title: "Delete an app", ok: `Deleted the Okta app ${c.params.id}`, cant: `delete app ${c.params.id}` })],
    ["POST /api/v1/apps/:id/lifecycle/:op", (c) => ({ title: `${c.params.op === "activate" ? "Activate" : "Deactivate"} an app`, ok: `${c.params.op === "activate" ? "Activated" : "Deactivated"} the Okta app ${appName(c)}`, cant: `${c.params.op} app ${c.params.id}` })],
    ["GET /api/v1/apps/:id/users", (c) => ({ title: "App assignments", ok: `Listed the ${plural(count(c), "person", "people")} assigned to ${appName(c)}`, cant: "list an app's assignments" })],
    ["PUT /api/v1/apps/:id/users/:user", (c) => ({ title: "Assign to app", ok: `Assigned ${userName(c, c.params.user)} to the Okta app ${appName(c)}`, cant: "assign a person to an app" })],
    ["DELETE /api/v1/apps/:id/users/:user", (c) => ({ title: "Unassign from app", ok: `Unassigned ${userName(c, c.params.user)} from the Okta app ${appName(c)}`, cant: "unassign a person from an app" })],
    ["POST /api/v1/apps/:id/credentials/jwks", (c) => ({ title: "Add a public key", ok: `Added a public key for private_key_jwt to the Okta app ${appName(c)}`, cant: "add a public key to an app" })],
    ["GET /api/v1/authorizationServers", (c) => ({ title: "Authorization servers", ok: `Listed ${plural(count(c), "authorization server")}`, cant: "list authorization servers" })],
    ["POST /api/v1/authorizationServers", (c) => ({ title: "Create a server", ok: `Created the authorization server ${c.res?.name ?? c.body?.name}`, cant: "create an authorization server" })],
    ["GET /api/v1/authorizationServers/:id", (c) => ({ title: "Read a server", ok: `Read the authorization server ${c.res?.name ?? c.params.id}`, cant: `read authorization server ${c.params.id}` })],

    /* ----- event hooks ----- */
    ["GET /api/v1/eventHooks", (c) => ({ title: "Event hooks", ok: `Listed ${plural(count(c), "event hook")}`, cant: "list event hooks" })],
    ["POST /api/v1/eventHooks", (c) => ({ title: "Create an event hook", ok: `Created the Okta event hook ${quote(c.res?.name ?? c.body?.name)} for ${plural((c.res?.events?.items ?? []).length, "event type")} (verify it next)`, cant: "create an event hook" })],
    ["POST /api/v1/eventHooks/:id/lifecycle/verify", () => ({ title: "Verify event hook", ok: "Verified an Okta event hook", cant: "verify the event hook" })],
    ["POST /api/v1/eventHooks/:id/lifecycle/:op", (c) => ({ title: `${c.params.op === "activate" ? "Activate" : "Deactivate"} event hook`, ok: `${c.params.op === "activate" ? "Activated" : "Deactivated"} the Okta event hook ${quote(c.res?.name ?? c.params.id)}`, cant: `${c.params.op} an event hook` })],
    ["PUT /api/v1/eventHooks/:id", (c) => ({ title: "Update event hook", ok: `Updated the Okta event hook ${quote(c.res?.name ?? c.params.id)}`, cant: "update an event hook" })],
    ["DELETE /api/v1/eventHooks/:id", () => ({ title: "Delete event hook", ok: "Deleted an Okta event hook", cant: "delete an event hook" })],
  ],
  (c) => ({ title: `${c.method} ${c.path.split("/").filter(Boolean).slice(-1)[0] ?? ""}`.slice(0, 60), ok: `Okta answered ${c.method} ${c.path}`, cant: `${c.method} ${c.path}` }),
);
