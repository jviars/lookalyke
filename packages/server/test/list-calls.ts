/**
 * Prints the calls each built-in fake answers, as JSON, for the website's service pages (its src/data/calls.json is
 * this output): `pnpm --filter lookalyke calls`. For each fake: `calls` ({ method, path, note? }, paths relative to
 * the fake's own address), `detail` (what a path cannot show, such as GraphQL fields and AWS actions) and
 * `notCovered` (the fake's own "Not covered:" note).
 *
 * The calls are read from the route tables: the routes a fake registers itself and, for a fake built on an emulate
 * plugin, the plugin's routes with what the fake adds inside it. A fake can also answer, or refuse, ahead of its
 * plugin, with no route to read; EDITS holds those, each found in the fake's code. Change it when such a fake changes.
 */
import { Hono } from "hono";
import { createServer } from "@emulators/core";
import { mountedEmulators } from "../src/emulate-adapter.js";
import { BUILTIN_APPS } from "../src/registry.js";

export type Call = { method: string; path: string; note?: string };
export type Coverage = { calls: Call[]; detail?: string[]; notCovered?: string };

/** Lookalyke's own controls (triggers call them) and the plugins' own pages: not calls an app makes. */
const INTERNAL = /^\/(__lookalyke|_emulate|_ai|_slack|_inspector)(\/|$)/;
/** Middleware and catch-alls are registered for every method on a wildcard path; everything else is a call. */
const isCall = (r: Call) => !(r.method === "ALL" && r.path.includes("*")) && !INTERNAL.test(r.path);
/** Hono's `:key{.+}` is `:key` to a reader. */
const plain = (path: string) => path.replace(/\{[^}]*\}/g, "");

type Edit = { add?: Array<[method: string, path: string, note?: string]>; hide?: string[]; detail?: string[] };

const GEMINI = ["generateContent", "streamGenerateContent", "countTokens", "embedContent", "batchEmbedContents"];
const FAL_QUEUE = "/queue/:owner/:app/requests/:id";

const EDITS: Record<string, Edit> = {
  // apps/openai: the shared AI engine answers these by the end of the path (ai-shared.ts), with no route here.
  openai: {
    add: [
      ["POST", "/v1/chat/completions"],
      ["POST", "/v1/responses"],
      ["GET", "/v1/responses/:id"],
      ["DELETE", "/v1/responses/:id"],
      ["POST", "/v1/images/generations"],
      ["POST", "/v1/images/edits"],
      ["POST", "/v1/audio/speech"],
      ["POST", "/v1/audio/transcriptions"],
      ["POST", "/v1/audio/translations"],
    ],
  },
  // apps/fal/index.ts: one catch-all that reads the path itself.
  fal: {
    add: [
      ["POST", "/:owner/:model", "Runs a model and answers when it is done. A model id with more parts (fal-ai/flux/dev) works the same way."],
      ["POST", "/queue/:owner/:model", "Queues a run."],
      ["GET", `${FAL_QUEUE}/status`, "The state of a queued run."],
      ["GET", `${FAL_QUEUE}/status/stream`, "The same, as a stream of events."],
      ["GET", FAL_QUEUE, "The result of a queued run."],
      ["PUT", `${FAL_QUEUE}/cancel`, "Cancels a queued run."],
      ["POST", "/storage/upload/initiate", "Starts a file upload and answers the address to send the file to."],
      ["POST", "/storage/upload/initiate-multipart", "The same, for an upload in parts."],
      ["GET", "/files/:sandbox/:name", "A picture or file an answer points to. Needs no key."],
      ["GET", "/v1/models", "The model catalog."],
      ["GET", "/v1/models/pricing"],
      ["POST", "/v1/models/pricing/estimate"],
      ["GET", "/v1/meta"],
    ],
    detail: ["fal's client library sends every request to one proxy address with the real one in an `x-fal-target-url` header. The emulator answers that form too, for the same calls."],
  },
  // apps/google/gemini.ts and maps.ts take the action from the last part of the path.
  google: {
    hide: ["GET /:version/models/*", "POST /:version/models/*", "POST /v1/:action", "POST /directions/:action", "POST /distancematrix/:action"],
    add: [
      ["GET", "/:version/models/:model"],
      ...GEMINI.map((a): [string, string] => ["POST", `/:version/models/:model:${a}`]),
      ["POST", "/v1/places:searchText"],
      ["POST", "/v1/places:searchNearby"],
      ["POST", "/v1/places:autocomplete"],
      ["POST", "/directions/v2:computeRoutes"],
      ["POST", "/distancematrix/v2:computeRouteMatrix"],
    ],
    detail: ["For Gemini, `:version` is `v1beta`, `v1` or `v1alpha`."],
  },
  // apps/clerk/backend.ts answers these in middleware.
  clerk: { add: [["PUT", "/v1/users/:userId/metadata"], ["PUT", "/v1/organizations/:orgId/metadata"]] },
  // The plugin has sign-in routes; the fake's notes say Sign in with Vercel is not covered.
  vercel: { hide: ["POST /login/oauth/token", "GET /login/oauth/userinfo", "GET /oauth/authorize", "POST /oauth/authorize/callback", "GET /registration"] },
  // GET / is the plugin's own page; a plain GET /graphql is refused (apps/linear/index.ts).
  linear: {
    hide: ["GET /", "GET /graphql"],
    detail: [
      "Linear's API is GraphQL, so every query and mutation is a `POST /graphql`.",
      "Queries: viewer, organization, users, user, teams, team, workflowStates, workflowState, issues, issue, comments, comment, issueLabels, issueLabel, projects, project, cycles, cycle, webhooks, webhook, agentSessions, agentSession, agentActivities, agentActivity.",
      "Mutations: issueCreate, issueUpdate, issueDelete, issueArchive, issueUnarchive, commentCreate, commentUpdate, commentDelete, issueLabelCreate, issueLabelUpdate, issueLabelDelete, issueAddLabel, issueRemoveLabel, webhookCreate, webhookDelete, agentSessionCreateOnIssue, agentSessionCreateOnComment, agentSessionUpdate, agentSessionUpdateExternalUrl, agentActivityCreate.",
    ],
  },
  // apps/aws/index.ts sends a POST to the root to the service its signature, target or version names.
  aws: {
    add: [["POST", "/", "SQS, STS, IAM, KMS and Cognito, as the AWS SDKs call them: the service is read from the request's signature, `X-Amz-Target` or `Version`."]],
    detail: [
      "Most AWS services name the action in the request, not the path. The actions answered are:",
      "S3: buckets and objects at the paths below, with GetBucketLocation (`?location`), DeleteObjects (`?delete`) and CopyObject (`x-amz-copy-source`). Other sub-resources, such as `?tagging` or `?uploads`, answer 501.",
      "SQS: CreateQueue, DeleteQueue, ListQueues, GetQueueUrl, GetQueueAttributes, SendMessage, SendMessageBatch, ReceiveMessage, DeleteMessage, DeleteMessageBatch, ChangeMessageVisibility, ChangeMessageVisibilityBatch, PurgeQueue.",
      "STS: GetCallerIdentity, AssumeRole, AssumeRoleWithWebIdentity.",
      "IAM: CreateUser, GetUser, DeleteUser, ListUsers, CreateAccessKey, ListAccessKeys, DeleteAccessKey, CreateRole, GetRole, DeleteRole, ListRoles.",
      "KMS: CreateKey, DescribeKey, ListKeys, Encrypt, Decrypt.",
      "Cognito user pools: AdminCreateUser, AdminGetUser, AdminConfirmSignUp, AdminSetUserPassword, AdminDisableUser, AdminEnableUser, AdminDeleteUser, AdminInitiateAuth, AdminRespondToAuthChallenge, ListUsers, InitiateAuth, RespondToAuthChallenge, GetUser, ChangePassword, GlobalSignOut, RevokeToken, SignUp, ConfirmSignUp, ResendConfirmationCode, ForgotPassword, ConfirmForgotPassword.",
      "Cognito identity pools: GetId, GetCredentialsForIdentity.",
    ],
  },
  // apps/slack/index.ts: the addresses Slack hands out carry the sandbox, and two plugin routes are refused.
  slack: {
    hide: ["GET /", "POST /api/views.generateTriggerId", "POST /upload/v1/:fileId"],
    add: [
      ["POST", "/upload/v1/:sandbox/:fileId", "The upload address files.getUploadURLExternal answers."],
      ["POST", "/actions/:sandbox/:id", "The response_url sent with a slash command or a button press."],
    ],
    detail: ["Every `/api/` method also answers a GET with its arguments in the query string."],
  },
  // apps/microsoft/index.ts takes the tenant off the path and has no revocation endpoint (Entra has none); graph.ts adds to Graph.
  microsoft: {
    hide: ["POST /oauth2/v2.0/revoke"],
    add: [
      ["GET", "/:tenant/oauth2/v2.0/authorize"],
      ["POST", "/:tenant/oauth2/v2.0/token"],
      ["GET", "/:tenant/oauth2/v2.0/logout"],
      ["GET", "/v1.0/users"],
      ["POST", "/v1.0/me/revokeSignInSessions"],
      ["POST", "/v1.0/users/:id/revokeSignInSessions"],
    ],
  },
  // apps/okta/oauth.ts answers the OAuth discovery document from the OpenID one.
  okta: { add: [["GET", "/.well-known/oauth-authorization-server"], ["GET", "/oauth2/:authServerId/.well-known/oauth-authorization-server"]] },
  // apps/mongodb-atlas/index.ts answers these ahead of the plugin.
  "mongodb-atlas": {
    add: [
      ["GET", "/api/atlas/v2/orgs"],
      ["GET", "/api/atlas/v2/orgs/:orgId"],
      ["GET", "/api/atlas/v2/orgs/:orgId/groups"],
      ["POST", "/api/oauth/token"],
      ["POST", "/api/oauth/revoke"],
      ["POST", "/app/:appId/endpoint/data/v1/action/:action", "The Data API, which MongoDB retired in 2025: find, findOne, insertOne, insertMany, updateOne, updateMany, deleteOne, deleteMany, aggregate."],
    ],
  },
  // apps/discord/index.ts answers API v9 and unversioned paths by sending them on to the v10 routes.
  discord: { detail: ["Every `/api/v10/` call also answers at `/api/v9/` and at `/api/` (unversioned)."] },
  // apps/resend/index.ts refuses the plugin's inbox, and received email is a stub (the fake's notes: not covered).
  resend: { hide: ["GET /inbox", "GET /inbox/:id", "GET /emails/receiving"] },
};

export function listCalls(): Record<string, Coverage> {
  const out: Record<string, Coverage> = {};
  for (const def of BUILTIN_APPS) {
    const own = new Hono();
    mountedEmulators.length = 0;
    def.routes(own as any);
    const routes: Call[] = [...own.routes];
    for (const o of mountedEmulators) {
      // emulate's router keeps a route's path as `compiled.pattern`.
      const plugin = createServer(o.plugin, { baseUrl: `http://lookalyke.invalid${def.path}`, tokens: {} } as any).app as any;
      for (const r of plugin.routes) routes.push({ method: r.method, path: r.compiled.pattern });
    }
    const edit = EDITS[def.id] ?? {};
    const calls = new Map<string, Call>();
    const key = (c: Call) => `${c.method} ${c.path}`;
    for (const r of routes.filter(isCall)) {
      // `/kms/` beside `/kms` is the same call.
      const path = plain(r.path).replace(/(.)\/$/, "$1");
      const call = { method: r.method === "ALL" ? "ANY" : r.method, path };
      if (!edit.hide?.includes(key(call))) calls.set(key(call), call);
    }
    for (const h of edit.hide ?? []) if (!routes.some((r) => `${r.method} ${plain(r.path)}` === h)) throw new Error(`${def.id}: EDITS hides ${h}, which is no longer a route`);
    for (const [method, path, note] of edit.add ?? []) calls.set(`${method} ${path}`, { method, path, ...(note ? { note } : {}) });
    const notCovered = def.notes?.find((n) => n.startsWith("Not covered: "))?.slice("Not covered: ".length);
    out[def.id] = {
      calls: [...calls.values()].sort((a, b) => a.path.localeCompare(b.path) || a.method.localeCompare(b.method)),
      ...(edit.detail ? { detail: edit.detail } : {}),
      ...(notCovered ? { notCovered } : {}),
    };
  }
  return out;
}

if (process.argv[1]?.endsWith("list-calls.ts")) console.log(JSON.stringify(listCalls(), null, 1));
