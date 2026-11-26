/**
 * Plain-English Activity sentences for Clerk: "Looked up user dana@example.com in Clerk", "Created user ... in Clerk".
 */
import { describer, plural, quote, type DescribeCtx } from "../kit.js";

const emailOf = (u: any): string => u?.email_addresses?.find((e: any) => e.id === u.primary_email_address_id)?.email_address ?? u?.email_addresses?.[0]?.email_address ?? u?.username ?? u?.id ?? "a user";
const list = (c: DescribeCtx): any[] => (Array.isArray(c.res) ? c.res : Array.isArray(c.res?.data) ? c.res.data : []);
const total = (c: DescribeCtx): number => (typeof c.res?.total_count === "number" ? c.res.total_count : list(c).length);
const org = (c: DescribeCtx) => c.res?.name ?? c.res?.organization?.name ?? c.params.orgId;

export const describeClerk = describer(
  "Clerk",
  [
    /* ----- users ----- */
    [
      "GET /v1/users",
      (c) => {
        const emails = c.query.getAll("email_address");
        const q = c.query.get("query");
        if (emails.length === 1) return { title: "Look up user", ok: list(c).length ? `Looked up user ${emails[0]} in Clerk` : `Looked up user ${emails[0]} in Clerk and found nobody`, cant: `look up user ${emails[0]} in Clerk` };
        if (q) return { title: "Search users", ok: `Searched Clerk users for ${quote(q, 40)} and found ${total(c)}`, cant: "search users in Clerk" };
        return { title: "List users", ok: `Listed ${plural(list(c).length, "user")} in Clerk`, cant: "list users in Clerk" };
      },
    ],
    ["GET /v1/users/count", (c) => ({ title: "Count users", ok: `Counted ${plural(c.res?.total_count ?? 0, "user")} in Clerk`, cant: "count users in Clerk" })],
    ["GET /v1/users/:userId", (c) => ({ title: "Look up user", ok: `Looked up user ${emailOf(c.res)} in Clerk`, cant: `look up user ${c.params.userId} in Clerk` })],
    ["POST /v1/users", (c) => ({ title: "Create user", ok: `Created user ${emailOf(c.res)} in Clerk`, cant: `create a user${c.body.email_address ? ` for ${[].concat(c.body.email_address)[0]}` : ""} in Clerk` })],
    ["PATCH /v1/users/:userId", (c) => ({ title: "Update user", ok: `Updated user ${emailOf(c.res)} in Clerk`, cant: `update user ${c.params.userId} in Clerk` })],
    ["PATCH /v1/users/:userId/metadata", (c) => ({ title: "Update metadata", ok: `Updated the metadata of ${emailOf(c.res)} in Clerk`, cant: `update the metadata of ${c.params.userId} in Clerk` })],
    ["PUT /v1/users/:userId/metadata", (c) => ({ title: "Replace metadata", ok: `Replaced the metadata of ${emailOf(c.res)} in Clerk`, cant: `replace the metadata of ${c.params.userId} in Clerk` })],
    ["DELETE /v1/users/:userId", (c) => ({ title: "Delete user", ok: `Deleted user ${c.params.userId} from Clerk`, cant: `delete user ${c.params.userId} from Clerk` })],
    ["POST /v1/users/:userId/ban", (c) => ({ title: "Ban user", ok: `Banned ${emailOf(c.res)} in Clerk`, cant: `ban user ${c.params.userId}` })],
    ["POST /v1/users/:userId/unban", (c) => ({ title: "Unban user", ok: `Unbanned ${emailOf(c.res)} in Clerk`, cant: `unban user ${c.params.userId}` })],
    ["POST /v1/users/:userId/lock", (c) => ({ title: "Lock user", ok: `Locked ${emailOf(c.res)} in Clerk`, cant: `lock user ${c.params.userId}` })],
    ["POST /v1/users/:userId/unlock", (c) => ({ title: "Unlock user", ok: `Unlocked ${emailOf(c.res)} in Clerk`, cant: `unlock user ${c.params.userId}` })],
    ["POST /v1/users/:userId/verify_password", (c) => ({ title: "Check password", ok: c.res?.verified ? `Checked the password of ${c.params.userId} in Clerk: it matched` : `Checked the password of ${c.params.userId} in Clerk: it did not match`, cant: "check a password" })],
    ["POST /v1/email_addresses", (c) => ({ title: "Add email address", ok: `Added email address ${c.res?.email_address ?? ""} to a user in Clerk`.replace("  ", " "), cant: "add an email address" })],
    ["GET /v1/email_addresses/:emailId", (c) => ({ title: "Read email address", ok: `Read email address ${c.res?.email_address ?? c.params.emailId} in Clerk`, cant: "read an email address" })],
    ["DELETE /v1/email_addresses/:emailId", () => ({ title: "Remove email address", ok: "Removed an email address in Clerk", cant: "remove an email address" })],

    /* ----- organizations ----- */
    ["GET /v1/organizations", (c) => ({ title: "List organizations", ok: `Listed ${plural(list(c).length, "organization")} in Clerk`, cant: "list organizations in Clerk" })],
    ["GET /v1/organizations/:orgId", (c) => ({ title: "Read organization", ok: `Read organization ${quote(org(c), 40)} in Clerk`, cant: `read organization ${c.params.orgId} in Clerk` })],
    ["POST /v1/organizations", (c) => ({ title: "Create organization", ok: `Created organization ${quote(c.res?.name ?? c.body.name, 40)} in Clerk`, cant: "create an organization in Clerk" })],
    ["PATCH /v1/organizations/:orgId", (c) => ({ title: "Update organization", ok: `Updated organization ${quote(org(c), 40)} in Clerk`, cant: `update organization ${c.params.orgId} in Clerk` })],
    ["DELETE /v1/organizations/:orgId", (c) => ({ title: "Delete organization", ok: `Deleted organization ${c.params.orgId} from Clerk`, cant: `delete organization ${c.params.orgId} from Clerk` })],
    ["GET /v1/organizations/:orgId/memberships", (c) => ({ title: "List members", ok: `Listed ${plural(list(c).length, "member")} of ${quote(list(c)[0]?.organization?.name ?? c.params.orgId, 40)} in Clerk`, cant: `list the members of ${c.params.orgId}` })],
    ["POST /v1/organizations/:orgId/memberships", (c) => ({ title: "Add member", ok: `Added ${c.res?.public_user_data?.identifier ?? c.body.user_id} to ${quote(org(c), 40)} in Clerk as ${String(c.res?.role ?? c.body.role ?? "org:member").replace(/^org:/, "")}`, cant: `add a member to ${c.params.orgId}` })],
    ["PATCH /v1/organizations/:orgId/memberships/:userId", (c) => ({ title: "Change member", ok: `Changed ${c.res?.public_user_data?.identifier ?? c.params.userId} in ${quote(org(c), 40)} to ${String(c.res?.role ?? "").replace(/^org:/, "")}`, cant: `change a member of ${c.params.orgId}` })],
    ["DELETE /v1/organizations/:orgId/memberships/:userId", (c) => ({ title: "Remove member", ok: `Removed ${c.res?.public_user_data?.identifier ?? c.params.userId} from ${quote(org(c), 40)} in Clerk`, cant: `remove a member from ${c.params.orgId}` })],
    ["POST /v1/organizations/:orgId/invitations", (c) => ({ title: "Invite to organization", ok: `Invited ${c.res?.email_address ?? c.body.email_address} to organization ${c.params.orgId} in Clerk`, cant: `invite someone to ${c.params.orgId}` })],
    ["POST /v1/organizations/:orgId/invitations/:invitationId/revoke", (c) => ({ title: "Revoke invitation", ok: `Revoked the invitation for ${c.res?.email_address ?? "someone"} in Clerk`, cant: "revoke an invitation" })],

    /* ----- sessions ----- */
    ["GET /v1/sessions", (c) => ({ title: "List sessions", ok: `Listed ${plural(list(c).length, "session")} in Clerk`, cant: "list sessions in Clerk" })],
    ["GET /v1/sessions/:sessionId", (c) => ({ title: "Read session", ok: `Read session ${c.params.sessionId} in Clerk`, cant: `read session ${c.params.sessionId}` })],
    ["POST /v1/sessions", (c) => ({ title: "Create session", ok: `Created a session for ${c.res?.user_id ?? c.body.user_id} in Clerk`, cant: "create a session in Clerk" })],
    ["POST /v1/sessions/:sessionId/revoke", (c) => ({ title: "Revoke session", ok: `Revoked session ${c.params.sessionId} in Clerk`, cant: `revoke session ${c.params.sessionId}` })],
    ["POST /v1/sessions/:sessionId/tokens", (c) => ({ title: "Session token", ok: `Made a session token for ${c.params.sessionId} in Clerk`, cant: `make a session token for ${c.params.sessionId}` })],
    ["POST /v1/sessions/:sessionId/tokens/:template", (c) => ({ title: "Session token", ok: `Made a ${c.params.template} token for session ${c.params.sessionId} in Clerk`, cant: "make a session token" })],
    ["GET /v1/jwks", () => ({ title: "Signing keys", ok: "Read Clerk's signing keys", cant: "read the signing keys" })],

    /* ----- browser side (the publishable key) ----- */
    ["GET /v1/environment", () => ({ title: "Environment", ok: "A browser read the Clerk environment with the publishable key", cant: "read the Clerk environment" })],
    ["GET /v1/client", () => ({ title: "Browser client", ok: "A browser read its Clerk client with the publishable key", cant: "read the Clerk client" })],

    /* ----- sign in ----- */
    ["GET /oauth/authorize", () => ({ title: "Sign-in page", ok: "Showed the fake Clerk sign-in page", cant: "show the fake Clerk sign-in page" })],
    ["POST /oauth/authorize/callback", () => ({ title: "Sign in", ok: "Signed in on the fake Clerk sign-in page", cant: "sign in on the fake Clerk sign-in page" })],
    ["POST /oauth/token", (c) => ({ title: "Sign-in token", ok: "Swapped a sign-in code for a Clerk access token", cant: "swap a sign-in code for a token", attention: !!c.res?.error || undefined })],
    ["GET /oauth/userinfo", (c) => ({ title: "Who signed in", ok: `Looked up who signed in${c.res?.email ? `: ${c.res.email}` : ""}`, cant: "look up who signed in" })],
  ],
  (c) => ({ title: `${c.method === "GET" ? "Read" : "Call"} ${c.path.split("/").filter(Boolean).slice(0, 2).join("/")}`.slice(0, 50), ok: `${c.method === "GET" ? "Read" : "Called"} Clerk's ${c.path}`, cant: `${c.method === "GET" ? "read" : "change"} ${c.path}` }),
);

export const CLERK_EVENTS = [
  "user.created",
  "user.updated",
  "user.deleted",
  "session.created",
  "session.revoked",
  "organization.created",
  "organization.updated",
  "organization.deleted",
  "organizationMembership.created",
  "organizationMembership.updated",
  "organizationMembership.deleted",
  "organizationInvitation.created",
  "organizationInvitation.revoked",
];
