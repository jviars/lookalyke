/**
 * Plain-English Activity sentences for Linear. Everything goes to `POST /graphql`, so the sentence comes from what was
 * asked (the operation's top-level fields) and what came back: "Created Linear issue ENG-14 \u201cFix local checkout test\u201d".
 */
import type { Note } from "../../define-app.js";
import { describer, parseJson, plural, quote, type Described } from "../kit.js";

/** The operation's type and the top-level fields it selects, with their aliases: `{ me: viewer { id } }` -> viewer as me. */
export function operationOf(query: string, operationName?: string): { op: "query" | "mutation" | "subscription"; fields: Array<{ field: string; key: string }> } {
  const src = query.replace(/#[^\n]*/g, "").replace(/"""[\s\S]*?"""/g, '""').replace(/"(?:\\.|[^"\\])*"/g, '""');
  let start = 0;
  let op: "query" | "mutation" | "subscription" = "query";
  const heads = [...src.matchAll(/(?:^|[}\s])(query|mutation|subscription)\b\s*([A-Za-z_]\w*)?/g)];
  const head = (operationName && heads.find((m) => m[2] === operationName)) || heads[0];
  if (head) {
    op = head[1] as typeof op;
    start = head.index! + head[0].length;
  }
  // find the `{` that opens the operation body: skip variable definitions in (...) and directives
  let depthParen = 0;
  let i = start;
  for (; i < src.length; i++) {
    const ch = src[i];
    if (ch === "(") depthParen++;
    else if (ch === ")") depthParen--;
    else if (ch === "{" && depthParen === 0) break;
  }
  const fields: Array<{ field: string; key: string }> = [];
  let depth = 0;
  let paren = 0;
  for (; i < src.length; i++) {
    const ch = src[i]!;
    if (ch === "{") depth++;
    else if (ch === "}") {
      depth--;
      if (depth === 0) break;
    } else if (ch === "(") paren++;
    else if (ch === ")") paren--;
    else if (depth === 1 && paren === 0 && /[A-Za-z_]/.test(ch)) {
      const m = /^[A-Za-z_]\w*/.exec(src.slice(i))!;
      const name = m[0];
      const prevEnd = src.slice(Math.max(0, i - 3), i);
      i += name.length - 1;
      if (prevEnd.endsWith("...") || name === "on") continue;
      const after = /^\s*:\s*([A-Za-z_]\w*)/.exec(src.slice(i + 1));
      if (after) {
        fields.push({ field: after[1]!, key: name });
        i += after[0].length;
      } else fields.push({ field: name, key: name });
    }
  }
  return { op, fields };
}

const issue = (i: any) => (i?.identifier ? `${i.identifier}${i.title ? ` ${quote(i.title)}` : ""}` : i?.title ? quote(i.title) : "an issue");
const nodes = (d: any) => (Array.isArray(d?.nodes) ? d.nodes.length : Array.isArray(d) ? d.length : 0);
const host = (u: unknown) => {
  try {
    return new URL(String(u)).host;
  } catch {
    return String(u ?? "an address");
  }
};

type Make = (d: any, v: Record<string, any>, input: any) => Described;
const FIELDS: Record<string, Make> = {
  viewer: (d) => ({ title: "Signed-in user", ok: `Looked up the signed-in Linear user ${d?.name ?? d?.email ?? ""}`.trim(), cant: "look up the signed-in user" }),
  organization: (d) => ({ title: "Workspace", ok: `Looked up the Linear workspace ${d?.name ?? ""}`.trim(), cant: "look up the workspace" }),
  users: (d) => ({ title: "List users", ok: `Listed ${plural(nodes(d), "Linear user")}`, cant: "list users" }),
  user: (d) => ({ title: "Look up user", ok: `Looked up Linear user ${d?.name ?? d?.email ?? ""}`.trim(), cant: "look up a user" }),
  teams: (d) => ({ title: "List teams", ok: `Listed ${plural(nodes(d), "Linear team")}`, cant: "list teams" }),
  team: (d) => ({ title: "Read team", ok: `Read Linear team ${d?.key ?? d?.name ?? ""}`.trim(), cant: "read a team" }),
  workflowStates: (d) => ({ title: "List states", ok: `Listed ${plural(nodes(d), "Linear workflow state")}`, cant: "list workflow states" }),
  issues: (d) => ({ title: "List issues", ok: `Listed ${plural(nodes(d), "Linear issue")}`, cant: "list issues" }),
  issue: (d) => ({ title: "Read issue", ok: `Read Linear issue ${issue(d)}`, cant: "read an issue" }),
  comments: (d) => ({ title: "List comments", ok: `Listed ${plural(nodes(d), "Linear comment")}`, cant: "list comments" }),
  issueLabels: (d) => ({ title: "List labels", ok: `Listed ${plural(nodes(d), "Linear label")}`, cant: "list labels" }),
  projects: (d) => ({ title: "List projects", ok: `Listed ${plural(nodes(d), "Linear project")}`, cant: "list projects" }),
  cycles: (d) => ({ title: "List cycles", ok: `Listed ${plural(nodes(d), "Linear cycle")}`, cant: "list cycles" }),
  webhooks: (d) => ({ title: "List webhooks", ok: `Listed ${plural(nodes(d), "Linear webhook")}`, cant: "list webhooks" }),
  agentSessions: (d) => ({ title: "List agent sessions", ok: `Listed ${plural(nodes(d), "Linear agent session")}`, cant: "list agent sessions" }),
  issueCreate: (d, _v, input) => ({ title: "Create issue", ok: `Created Linear issue ${issue(d?.issue ?? input)}`, cant: `create a Linear issue${input?.title ? ` ${quote(input.title)}` : ""}` }),
  issueUpdate: (d, _v, input) => {
    const moved = d?.issue?.state?.name && input?.stateId;
    return { title: moved ? "Move issue" : "Update issue", ok: moved ? `Moved Linear issue ${issue(d.issue)} to ${d.issue.state.name}` : `Updated Linear issue ${issue(d?.issue)}`, cant: "update a Linear issue" };
  },
  issueArchive: (d) => ({ title: "Archive issue", ok: `Archived Linear issue ${issue(d?.entity)}`.trim(), cant: "archive a Linear issue" }),
  issueDelete: (d) => ({ title: "Delete issue", ok: `Deleted Linear issue ${issue(d?.entity)}`.trim(), cant: "delete a Linear issue" }),
  commentCreate: (d, _v, input) => ({ title: "Add comment", ok: `Commented on Linear issue ${d?.comment?.issue?.identifier ?? ""}: ${quote(d?.comment?.body ?? input?.body, 60)}`.replace("issue : ", "issue: "), cant: "comment on a Linear issue" }),
  issueLabelCreate: (d, _v, input) => ({ title: "Create label", ok: `Created Linear label ${quote(d?.issueLabel?.name ?? input?.name, 40)}`, cant: "create a label" }),
  issueAddLabel: (d) => ({ title: "Add label", ok: `Added a label to Linear issue ${issue(d?.issue)}`, cant: "add a label" }),
  issueRemoveLabel: (d) => ({ title: "Remove label", ok: `Removed a label from Linear issue ${issue(d?.issue)}`, cant: "remove a label" }),
  webhookCreate: (d, _v, input) => ({ title: "Add webhook", ok: `Added a Linear webhook sending to ${host(d?.webhook?.url ?? input?.url)}`, cant: "add a webhook" }),
  webhookDelete: () => ({ title: "Delete webhook", ok: "Deleted a Linear webhook", cant: "delete a webhook" }),
  agentSessionCreateOnIssue: () => ({ title: "Start agent session", ok: "Started a Linear agent session on an issue", cant: "start an agent session" }),
  agentActivityCreate: () => ({ title: "Agent activity", ok: "Added a Linear agent activity", cant: "add an agent activity" }),
};

/** One-record reads without a sentence of their own above: what was being read, for "Couldn't read a comment: ...". */
const ONE: Record<string, string> = { workflowState: "workflow state", comment: "comment", issueLabel: "label", project: "project", cycle: "cycle", webhook: "webhook", agentSession: "agent session" };

const errorsOf = (res: any): any[] => (Array.isArray(res?.errors) ? res.errors : []);

function describeGraphql(req: { status: number; body: string | null; query: URLSearchParams; response: string | null }): Note | void {
  const sent = parseJson(req.body) ?? (req.body ? Object.fromEntries(new URLSearchParams(req.body)) : {});
  if (!sent.query && req.query.get("query")) {
    sent.query = req.query.get("query");
    sent.operationName = req.query.get("operationName") ?? undefined;
    sent.variables = parseJson(req.query.get("variables")) ?? {};
  }
  if (typeof sent.variables === "string") sent.variables = parseJson(sent.variables) ?? {};
  const res = parseJson(req.response);
  const { op, fields } = operationOf(String(sent.query ?? ""), typeof sent.operationName === "string" ? sent.operationName : undefined);
  if (!fields.length) return { title: "GraphQL", sentence: req.status >= 400 ? `Linear refused a request that was not a GraphQL operation (${req.status})` : "Sent Linear an empty GraphQL request" };
  if (fields.every((f) => f.field.startsWith("__"))) return { title: "Read schema", sentence: "Read Linear's GraphQL schema" };
  const vars = sent.variables ?? {};
  const made = fields.map((f) => {
    const input = vars.input ?? vars[Object.keys(vars).find((k) => /input/i.test(k)) ?? ""] ?? undefined;
    const make = (Object.hasOwn(FIELDS, f.field) ? FIELDS[f.field] : undefined) ?? ((): Described => ({ title: op === "mutation" ? `Run ${f.field}` : `Read ${f.field}`, ok: `${op === "mutation" ? "Ran" : "Read"} Linear ${f.field}`, cant: `${op === "mutation" ? "run" : "read"} ${f.field}` }));
    const d = res?.data?.[f.key];
    // A record that is not there is an error in Linear (the field is non-null), so there is no "found nothing" sentence.
    const one = !Object.hasOwn(FIELDS, f.field) && Object.hasOwn(ONE, f.field) ? ONE[f.field]! : undefined;
    if (one) return { title: `Read ${one}`, ok: `Read a Linear ${one}`, cant: `read ${/^[aeiou]/.test(one) ? "an" : "a"} ${one}` };
    return make(d, vars, input);
  });
  const first = made[0]!;
  const more = made.length > 1 ? ` (and ${made.length - 1} more)` : "";
  const errs = errorsOf(res);
  if (req.status >= 400 || errs.length) {
    const msg = String(errs[0]?.extensions?.userPresentableMessage ?? errs[0]?.message ?? res?.message ?? "").replace(/\s+/g, " ");
    const server = req.status >= 500 || errs.some((e) => e?.extensions?.code === "INTERNAL_SERVER_ERROR");
    return { title: first.title, sentence: `Couldn't ${first.cant}${msg ? `: ${msg}` : ""}${more} (${req.status >= 400 ? `Linear answered ${req.status}` : "Linear reported an error"})`, attention: server || undefined };
  }
  return { title: first.title, sentence: `${first.ok}${more}` };
}

const oauth = describer("Linear", [
  ["GET /oauth/authorize", () => ({ title: "Sign-in page", ok: "Showed the fake Linear sign-in page", cant: "show the fake Linear sign-in page" })],
  ["POST /oauth/authorize/callback", () => ({ title: "Sign in", ok: "Signed in on the fake Linear sign-in page", cant: "sign in on the fake Linear sign-in page" })],
  [
    "POST /oauth/token",
    (c) => {
      const err = c.res?.error;
      const refresh = c.body.grant_type === "refresh_token";
      if (err) return { title: "Sign-in token", ok: `Linear refused the ${refresh ? "refresh" : "sign-in code"} (${err})`, cant: `${refresh ? "refresh" : "swap"} a token`, attention: true };
      return { title: refresh ? "Refresh token" : "Sign-in token", ok: refresh ? "Refreshed a Linear access token" : "Swapped a sign-in code for a Linear access token", cant: "get a token" };
    },
  ],
  ["POST /oauth/revoke", () => ({ title: "Revoke token", ok: "Revoked a Linear token", cant: "revoke a token" })],
]);

export const describeLinear: NonNullable<import("../../define-app.js").AppDefinition["describe"]> = (req) => {
  if (req.path !== "/graphql") return oauth(req);
  try {
    return describeGraphql(req);
  } catch {
    return undefined; // a sentence is a nicety; it must never break answering the request
  }
};


/** Every `<type>.<action>` this fake sends (an issue being archived or brought back is an `Issue.update`: see hooks.ts). */
export const LINEAR_EVENTS = ["Issue.create", "Issue.update", "Issue.remove", "Comment.create", "Comment.update", "Comment.remove", "IssueLabel.create", "IssueLabel.update", "IssueLabel.remove", "AgentSessionEvent.created", "AgentSessionEvent.prompted"];
