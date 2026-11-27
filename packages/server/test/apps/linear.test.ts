import { AuthenticationLinearError, InvalidInputLinearError, LinearClient } from "@linear/sdk";
import { LinearWebhookClient } from "@linear/sdk/webhooks";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { lkClientId } from "../../src/apps/kit.js";
import { operationOf } from "../../src/apps/linear/describe.js";
import linearApp from "../../src/apps/linear/index.js";
import { dropEmulators } from "../../src/emulate-adapter.js";
import { receiver, startTestServer, waitFor } from "../helpers.js";
import type { RunningServer } from "../../src/index.js";

let srv: RunningServer;
const base = () => `${srv.url}/linear`;
const key = () => srv.sandbox.secretKey;
const rows = () => srv.core.activity(srv.sandbox.id, { appId: "linear" });
const sentences = () => rows().map((r) => r.sentence);
const hex = (secret: string, body: string) => crypto.createHmac("sha256", secret).update(body).digest("hex");

/** A GraphQL call the way Linear's own clients make it: the key raw in Authorization. */
async function gql(query: string, variables?: Record<string, unknown>, auth: string = key()) {
  const r = await fetch(`${base()}/graphql`, { method: "POST", headers: { authorization: auth, "content-type": "application/json" }, body: JSON.stringify({ query, variables }) });
  return { status: r.status, json: (await r.json()) as any, headers: r.headers };
}
const CREATE = "mutation($input: IssueCreateInput!) { issueCreate(input: $input) { success issue { id identifier title state { name } } } }";
const create = (title: string, extra: Record<string, unknown> = {}) => gql(CREATE, { input: { teamId: "ENG", title, ...extra } });

/** Webhooks outlive a test (they live in the sandbox), and their receivers do not: delete them so nothing retries into a closed port. */
async function clearHooks() {
  const all = await gql("{ webhooks { nodes { id } } }");
  for (const w of all.json?.data?.webhooks?.nodes ?? []) await gql("mutation($id: String!) { webhookDelete(id: $id) { success } }", { id: w.id });
}

beforeAll(async () => {
  srv = await startTestServer({ apps: ["linear"] });
});
afterEach(async () => {
  await clearHooks();
});
afterAll(async () => {
  await waitFor(() => srv.core.store.listDeliveries(srv.sandbox.id, { limit: 500 }).every((d) => d.state !== "pending"), 3000).catch(() => {});
  await srv.stop();
});

describe("Linear: keys and reads", () => {
  it("@linear/sdk reads the viewer and the teams with the sandbox's key as its apiKey", async () => {
    const client = new LinearClient({ apiKey: key(), apiUrl: `${base()}/graphql` });
    const me = await client.viewer;
    expect(me.email).toBe("admin@linear.local");
    const teams = await client.teams();
    expect(teams.nodes.map((t) => t.key)).toEqual(["ENG"]);
    expect(sentences()).toContain("Looked up the signed-in Linear user Admin User");
    // a newer SDK asks for team fields this fake doesn't have, and the sentence then says what was left out
    expect(sentences().some((s) => s.startsWith("Listed 1 Linear team"))).toBe(true);
  });

  it("accepts the key raw (a personal API key) or as a Bearer token", async () => {
    expect((await gql("{ viewer { id } }")).status).toBe(200);
    expect((await gql("{ viewer { id } }", undefined, `Bearer ${key()}`)).status).toBe(200);
  });

  it("lists the plugin's starting issue", async () => {
    const r = await gql("{ issues { nodes { identifier title } } }");
    expect(r.json.data.issues.nodes[0]).toMatchObject({ identifier: "ENG-1", title: "Ship Linear emulator" });
  });

  it("does not ship the plugin's example client or test token", async () => {
    const lin = await gql("{ viewer { id } }", undefined, "lin_test_admin");
    expect(lin.status).toBe(401);
  });
});

describe("Linear: writes", () => {
  it("creates an issue with a mutation and says so in plain words", async () => {
    const r = await create("Fix local checkout test");
    expect(r.status).toBe(200);
    expect(r.json.data.issueCreate).toMatchObject({ success: true, issue: { identifier: "ENG-2", title: "Fix local checkout test", state: { name: "Todo" } } });
    expect(sentences()[0]).toBe("Created Linear issue ENG-2 \u201cFix local checkout test\u201d");
    expect(rows()[0]!.title).toBe("Create issue");
    const list = await gql("{ issues { nodes { identifier title } } }");
    expect(list.json.data.issues.nodes.map((i: any) => i.identifier)).toContain("ENG-2");
  });

  it("moves an issue to another state and comments on it", async () => {
    const states = await gql('{ workflowStates { nodes { id name } } }');
    const done = states.json.data.workflowStates.nodes.find((s: any) => s.name === "Done").id;
    const issue = await gql('{ issue(id: "ENG-2") { id } }');
    const moved = await gql("mutation($id: String!, $input: IssueUpdateInput!) { issueUpdate(id: $id, input: $input) { success issue { identifier title state { name } } } }", { id: issue.json.data.issue.id, input: { stateId: done } });
    expect(moved.json.data.issueUpdate.issue.state.name).toBe("Done");
    expect(sentences()[0]).toBe("Moved Linear issue ENG-2 \u201cFix local checkout test\u201d to Done");
    const c = await gql("mutation($input: CommentCreateInput!) { commentCreate(input: $input) { success comment { id body issue { identifier } } } }", { input: { issueId: issue.json.data.issue.id, body: "Fixed in the new build." } });
    expect(c.json.data.commentCreate.success).toBe(true);
    expect(sentences()[0]).toBe("Commented on Linear issue ENG-2: \u201cFixed in the new build.\u201d");
  });

  it("an error while running an operation is HTTP 200 with Linear's error shape; a malformed query is 400", async () => {
    const bad = await create("Nowhere", { teamId: "NOPE" });
    expect(bad.status).toBe(200);
    expect(bad.json.errors[0]).toMatchObject({ message: "Team not found: NOPE", extensions: { type: "invalid input", code: "INVALID_INPUT", userError: true } });
    expect(sentences()[0]).toBe("Couldn't create a Linear issue \u201cNowhere\u201d: Team not found: NOPE (Linear reported an error)");
    const malformed = await gql("{ nope }");
    expect(malformed.status).toBe(400);
    expect(malformed.json.errors[0].extensions).toMatchObject({ code: "GRAPHQL_VALIDATION_FAILED" });
    // a document that does not parse has its own code, as api.linear.app answers it
    const unparsable = await gql("{ viewer { id } ");
    expect(unparsable.status).toBe(400);
    expect(unparsable.json.errors[0].extensions).toMatchObject({ code: "GRAPHQL_PARSE_FAILED", type: "graphql error" });
  });

  it("reading one record that is not there is an error with data null (Linear's schema makes it non-null), and the SDK raises", async () => {
    const missing = await gql('{ issue(id: "ZZZ-9") { id } }');
    expect(missing.status).toBe(200);
    expect(missing.json.data).toBeNull();
    expect(missing.json.errors[0]).toMatchObject({ path: ["issue"], extensions: { type: "invalid input", userError: true, userPresentableMessage: "Could not find referenced Issue." } });
    expect(sentences()[0]).toBe("Couldn't read an issue: Could not find referenced Issue. (Linear reported an error)");
    const client = new LinearClient({ apiKey: key(), apiUrl: `${base()}/graphql` });
    await expect(client.team("NOPE")).rejects.toBeInstanceOf(InvalidInputLinearError);
  });

  it("GET /graphql is refused the way api.linear.app refuses it (Apollo's CSRF check)", async () => {
    const r = await fetch(`${base()}/graphql?query=${encodeURIComponent("{ viewer { id } }")}`, { headers: { authorization: key() } });
    expect(r.status).toBe(400);
    const j = (await r.json()) as any;
    expect(j.errors[0].extensions).toMatchObject({ code: "BAD_REQUEST", type: "graphql error" });
    expect(j.errors[0].message).toContain("Cross-Site Request Forgery");
  });
});

describe("Linear: @linear/sdk's typed calls (what this fake doesn't have is left out of the request)", () => {
  const sdk = () => new LinearClient({ apiKey: key(), apiUrl: `${base()}/graphql` });

  it("issues: list, read one, create and read back, a team's issues", async () => {
    const client = sdk();
    const all = await client.issues({ first: 10 });
    expect(all.nodes.map((i) => i.identifier)).toContain("ENG-1");
    // Activity says what was asked for and not answered
    expect(sentences()[0]).toMatch(/^Listed \d+ Linear issues?\. Left out \d+ things this fake doesn't have: .*Issue\.\w+/);
    const one = await client.issue("ENG-1");
    expect(one).toMatchObject({ identifier: "ENG-1", title: "Ship Linear emulator", priorityLabel: "Medium" });
    expect((await one.state)?.name).toBe("Todo");
    expect((await one.team)?.key).toBe("ENG");
    const made = await client.createIssue({ teamId: "ENG", title: "Made with the SDK", priority: 2 });
    expect(made.success).toBe(true);
    expect((await made.issue)?.title).toBe("Made with the SDK");
    const team = await client.team("ENG");
    expect((await team.issues()).nodes.map((i) => i.title)).toContain("Made with the SDK");
    expect((await client.updateIssue(one.id, { title: "Ship Linear emulator" })).success).toBe(true);
  });

  it("the workspace, people, teams and workflow states", async () => {
    const client = sdk();
    expect((await client.organization).urlKey).toBeTruthy();
    const users = await client.users();
    expect(users.nodes.map((u) => u.email)).toContain("admin@linear.local");
    expect((await client.user(users.nodes[0]!.id)).email).toBe(users.nodes[0]!.email);
    expect((await client.teams()).nodes.map((t) => t.key)).toContain("ENG");
    const states = await client.workflowStates();
    expect(states.nodes.map((s) => s.name)).toContain("Todo");
    expect((await client.workflowState(states.nodes[0]!.id)).name).toBe(states.nodes[0]!.name);
  });

  it("comments, labels, projects and cycles", async () => {
    const client = sdk();
    const said = await client.createComment({ issueId: "ENG-1", body: "From the SDK" });
    const comment = await said.comment;
    expect(comment?.body).toBe("From the SDK");
    expect((await client.comments()).nodes.map((c) => c.body)).toContain("From the SDK");
    expect((await client.comment({ id: comment!.id })).body).toBe("From the SDK");
    const labels = await client.issueLabels();
    expect(labels.nodes.map((l) => l.name)).toContain("Bug");
    expect((await client.issueLabel(labels.nodes[0]!.id)).name).toBe(labels.nodes[0]!.name);
    expect((await client.projects()).nodes.length).toBeGreaterThan(0);
    expect((await client.cycles()).nodes.length).toBeGreaterThan(0);
  });

  it("webhooks: create, list, read, delete", async () => {
    const client = sdk();
    const made = await client.createWebhook({ url: "http://127.0.0.1:9/sdk", resourceTypes: ["Issue"], allPublicTeams: true });
    const hook = await made.webhook;
    expect(hook?.secret).toMatch(/^lin_wh_/);
    expect((await client.webhooks()).nodes.map((w) => w.url)).toContain("http://127.0.0.1:9/sdk");
    expect((await client.webhook(hook!.id)).enabled).toBe(true);
    expect((await client.deleteWebhook(hook!.id)).success).toBe(true);
  });

  it("a field this fake doesn't have is left out and named in Activity; one that doesn't exist at the top is still refused", async () => {
    const r = await gql('{ issue(id: "ENG-1") { id title botActor { id name } trashed } }');
    expect(r.status).toBe(200);
    expect(r.json.data.issue).toEqual({ id: expect.any(String), title: "Ship Linear emulator" });
    expect(sentences()[0]).toBe("Read Linear issue \u201cShip Linear emulator\u201d. Left out 2 things this fake doesn't have: Issue.botActor, Issue.trashed");
    // an argument and an input field it doesn't have
    const listed = await gql("query($sort: [IssueSortInput!]) { issues(first: 1, includeArchived: true, sort: $sort) { nodes { id } } }", { sort: [] });
    expect(listed.json.data.issues.nodes).toHaveLength(1);
    expect(sentences()[0]).toContain("Query.issues(includeArchived:)");
    expect(sentences()[0]).toContain("Query.issues(sort:)");
    const typo = await gql("{ isues { nodes { id } } }");
    expect(typo.status).toBe(400);
    expect(typo.json.errors[0].extensions).toMatchObject({ code: "GRAPHQL_VALIDATION_FAILED" });
    const client = sdk();
    await expect(client.searchIssues("ship")).rejects.toMatchObject({ status: 400 });
  });
});

describe("Linear: errors", () => {
  it("a wrong key is refused in Linear's shape, and the SDK raises its authentication error", async () => {
    const r = await gql("{ viewer { id } }", undefined, "lk_secret_deadbeefdeadbeef");
    expect(r.status).toBe(401);
    expect(r.json.errors[0]).toMatchObject({ message: expect.stringContaining("Invalid API key"), extensions: { type: "authentication error", code: "AUTHENTICATION_ERROR", statusCode: 401 } });
    const bad = new LinearClient({ apiKey: "nope", apiUrl: `${base()}/graphql` });
    await expect(bad.viewer).rejects.toBeInstanceOf(AuthenticationLinearError);
  });

  it("Break things: Errors answers the chosen status in Linear's shape", async () => {
    srv.core.setBehavior(srv.sandbox.id, "linear", { mode: "errors", errorStatus: 500 });
    try {
      const r = await gql("{ viewer { id } }");
      expect(r.status).toBe(500);
      // "internal error" is the type @linear/sdk maps to its InternalLinearError
      expect(r.json.errors[0].extensions).toMatchObject({ code: "INTERNAL_SERVER_ERROR", type: "internal error" });
      srv.core.setBehavior(srv.sandbox.id, "linear", { mode: "errors", errorStatus: 429 });
      const limited = await gql("{ viewer { id } }");
      expect(limited.status).toBe(429);
      expect(limited.json.errors[0].extensions).toMatchObject({ code: "RATELIMITED" });
    } finally {
      srv.core.setBehavior(srv.sandbox.id, "linear", { mode: "normal" });
    }
    expect((await gql("{ viewer { id } }")).status).toBe(200);
  });
});

describe("Linear: records survive a rebuild", () => {
  it("an issue is still there after the emulator is dropped and rebuilt from the saved snapshot", async () => {
    await create("Keep me");
    dropEmulators(srv.sandbox.id);
    const r = await gql("{ issues { nodes { title } } }");
    expect(r.json.data.issues.nodes.map((i: any) => i.title)).toContain("Keep me");
    const next = await create("After the rebuild");
    expect(next.json.data.issueCreate.issue.identifier).toMatch(/^ENG-\d+$/);
  });

  it("and across a real restart of the server (same data folder)", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lk-linear-"));
    const first = await startTestServer({ memory: false, dataDir: dir, apps: ["linear"] });
    const k = first.sandbox.secretKey;
    const call = (s: RunningServer, query: string) => fetch(`${s.url}/linear/graphql`, { method: "POST", headers: { authorization: k, "content-type": "application/json" }, body: JSON.stringify({ query }) }).then((r) => r.json() as Promise<any>);
    await call(first, 'mutation { issueCreate(input: {teamId: "ENG", title: "Before the restart"}) { success } }');
    await first.stop();
    dropEmulators(first.sandbox.id); // a new process has no emulators in memory: everything comes back from the saved snapshot
    const second = await startTestServer({ memory: false, dataDir: dir, apps: ["linear"] });
    try {
      const r = await call(second, "{ issues { nodes { title } } }");
      expect(r.data.issues.nodes.map((i: any) => i.title)).toContain("Before the restart");
    } finally {
      await second.stop();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("the snapshot never holds the sandbox's key", () => {
    expect(JSON.stringify(srv.core.store.loadDoc(srv.sandbox.id, "linear"))).not.toContain(key());
  });
});

describe("Linear: webhooks", () => {
  const HOOK = "mutation($input: WebhookCreateInput!) { webhookCreate(input: $input) { success webhook { id url secret enabled resourceTypes } } }";

  it("a webhook created through the API gets a signed delivery when an issue is created, with Linear's headers", async () => {
    const rx = await receiver();
    try {
      const made = await gql(HOOK, { input: { url: `${rx.url}/linear`, teamId: "ENG", resourceTypes: ["Issue", "Comment"], secret: "my-linear-secret" } });
      expect(made.json.data.webhookCreate.webhook).toMatchObject({ url: `${rx.url}/linear`, secret: "my-linear-secret" });
      expect(sentences()[0]).toBe(`Added a Linear webhook sending to ${rx.host}`);
      await create("Webhook me");
      const hit = await waitFor(() => rx.hits.find((h) => h.headers["linear-event"] === "Issue"));
      expect(JSON.parse(hit.body)).toMatchObject({ action: "create", type: "Issue", data: { title: "Webhook me", identifier: expect.stringMatching(/^ENG-/) }, organizationId: expect.any(String), webhookId: made.json.data.webhookCreate.webhook.id });
      expect(hit.headers["linear-signature"]).toBe(hex("my-linear-secret", hit.body));
      expect(String(hit.headers["linear-delivery"])).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
      expect(String(hit.headers["user-agent"])).toBe("Linear-Webhook");
      expect(hit.headers["linear-timestamp"]).toBe(String(JSON.parse(hit.body).webhookTimestamp));
      // Activity: the delivery is a row of its own, in plain words, answered 200.
      await waitFor(() => srv.core.activity(srv.sandbox.id).find((e) => e.kind === "webhook" && e.sentence.startsWith("Sent Linear Issue create: ENG-") && e.sentence.includes("It answered 200")));
    } finally {
      await rx.close();
    }
  });

  it("a webhook made without a secret is given one, like Linear does, and signed with it", async () => {
    const rx = await receiver();
    try {
      const made = await gql(HOOK, { input: { url: `${rx.url}/auto`, allPublicTeams: true, resourceTypes: ["Issue"] } });
      const secret = made.json.data.webhookCreate.webhook.secret as string;
      expect(secret).toMatch(/^lin_wh_[0-9A-Za-z]{36}$/);
      await create("Signed with the made-up secret");
      const hit = await waitFor(() => rx.hits[0]);
      expect(hit.headers["linear-signature"]).toBe(hex(secret, hit.body));
    } finally {
      await rx.close();
    }
  });

  it("webhooks survive a rebuild", async () => {
    const rx = await receiver();
    try {
      await gql(HOOK, { input: { url: `${rx.url}/after`, allPublicTeams: true, resourceTypes: ["Issue"], secret: "s" } });
      dropEmulators(srv.sandbox.id);
      await create("After the rebuild, again");
      const hit = await waitFor(() => rx.hits[0]);
      expect(hit.headers["linear-signature"]).toBe(hex("s", hit.body));
    } finally {
      await rx.close();
    }
  });

  it("the server never calls the address itself: one that is not allowed is recorded as not sent", async () => {
    await gql(HOOK, { input: { url: "http://169.254.169.254/latest/meta-data", allPublicTeams: true, resourceTypes: ["Issue"], secret: "x" } });
    await create("Aim at the metadata address");
    const row = await waitFor(() => srv.core.activity(srv.sandbox.id).find((e) => e.kind === "webhook" && e.status.text === "Not sent"));
    expect(row.sentence).toMatch(/Didn't send Issue\.create: 169\.254\.169\.254 isn't on the allowed list/);
  });

  it("webhookCreate needs resourceTypes, and a teamId unless allPublicTeams is true, as Linear's schema says", async () => {
    const noTypes = await gql(HOOK, { input: { url: "http://127.0.0.1:9/x", allPublicTeams: true } });
    expect(noTypes.status).toBe(400);
    expect(noTypes.json.errors[0]).toMatchObject({ message: expect.stringContaining("WebhookCreateInput.resourceTypes"), extensions: { code: "GRAPHQL_VALIDATION_FAILED" } });
    const noTeam = await gql(HOOK, { input: { url: "http://127.0.0.1:9/x", resourceTypes: ["Issue"] } });
    expect(noTeam.status).toBe(200);
    expect(noTeam.json.errors[0].message).toMatch(/teamId unless allPublicTeams/);
    expect((await gql("{ webhooks { nodes { id } } }")).json.data.webhooks.nodes).toHaveLength(0);
  });

  it("payloads carry what Linear's webhook payload types require: the actor's type and url, an issue's number and team, a comment's url", async () => {
    const rx = await receiver();
    try {
      await gql(HOOK, { input: { url: `${rx.url}/full`, allPublicTeams: true, resourceTypes: ["Issue", "Comment", "IssueLabel"], secret: "s" } });
      const made = await create("Every required field", { priority: 1 });
      const id = made.json.data.issueCreate.issue.id as string;
      const issue = JSON.parse((await waitFor(() => rx.hits.find((h) => h.headers["linear-event"] === "Issue"))).body);
      expect(issue.actor).toEqual({ id: expect.any(String), name: "Admin User", email: "admin@linear.local", url: expect.stringContaining("/profiles/"), type: "user" });
      expect(issue.data).toMatchObject({ number: expect.any(Number), priorityLabel: "Urgent", sortOrder: expect.any(Number), prioritySortOrder: expect.any(Number), previousIdentifiers: [], reactionData: [], subscriberIds: expect.any(Array), labelIds: [], labels: [], creatorId: issue.actor.id, team: { id: issue.data.teamId, key: "ENG", name: "Engineering" } });
      expect(issue.data.identifier).toBe(`ENG-${issue.data.number}`);
      await gql("mutation($input: CommentCreateInput!) { commentCreate(input: $input) { success } }", { input: { issueId: id, body: "On it." } });
      const comment = JSON.parse((await waitFor(() => rx.hits.find((h) => h.headers["linear-event"] === "Comment"))).body);
      expect(comment.data).toMatchObject({ body: "On it.", reactionData: [], issueId: id, issue: { id, title: "Every required field", team: { key: "ENG" } }, user: { email: "admin@linear.local" } });
      expect(comment.url).toBe(`${issue.url}#comment-${comment.data.id}`);
      await gql('mutation { issueLabelCreate(input: { name: "Needs a look" }) { success } }');
      const label = JSON.parse((await waitFor(() => rx.hits.find((h) => h.headers["linear-event"] === "IssueLabel"))).body);
      expect(label.data).toMatchObject({ name: "Needs a look", isGroup: false });
      // Linear documents create, update and remove: archiving is an update of archivedAt
      await gql("mutation($id: String!) { issueArchive(id: $id) { success } }", { id });
      const archived = JSON.parse((await waitFor(() => rx.hits.find((h) => h.headers["linear-event"] === "Issue" && JSON.parse(h.body).data.archivedAt))).body);
      expect(archived).toMatchObject({ action: "update", updatedFrom: { archivedAt: null } });
    } finally {
      await rx.close();
    }
  });

  it("every try carries the time it is sent, so Send again a minute later still passes the SDK's check", async () => {
    const rx = await receiver();
    try {
      await gql(HOOK, { input: { url: `${rx.url}/again`, allPublicTeams: true, resourceTypes: ["Issue"], secret: "again" } });
      await create("Sent twice");
      const first = await waitFor(() => rx.hits[0]);
      const hook = new LinearWebhookClient("again");
      expect(hook.parseData(Buffer.from(first.body), String(first.headers["linear-signature"]), String(first.headers["linear-timestamp"]))).toMatchObject({ type: "Issue", action: "create" });
      const delivery = srv.core.store.listDeliveries(srv.sandbox.id, { limit: 50 }).find((d) => d.url === `${rx.url}/again`)!;
      vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 61_000 });
      try {
        await srv.core.engine.resend(delivery.id);
        const second = rx.hits[1]!;
        expect(JSON.parse(second.body).webhookTimestamp).toBeGreaterThan(JSON.parse(first.body).webhookTimestamp + 60_000);
        expect(second.headers["linear-timestamp"]).toBe(String(JSON.parse(second.body).webhookTimestamp));
        expect(second.headers["linear-signature"]).toBe(hex("again", second.body));
        expect(second.headers["linear-delivery"]).toBe(first.headers["linear-delivery"]);
        // the first body, a minute on, is refused; the one just sent is accepted
        expect(() => hook.parseData(Buffer.from(first.body), String(first.headers["linear-signature"]), String(first.headers["linear-timestamp"]))).toThrow(/timestamp/);
        expect(hook.parseData(Buffer.from(second.body), String(second.headers["linear-signature"]), String(second.headers["linear-timestamp"]))).toMatchObject({ type: "Issue" });
      } finally {
        vi.useRealTimers();
      }
    } finally {
      await rx.close();
    }
  });

  it("restamp leaves a body without a webhookTimestamp alone", () => {
    expect(linearApp.restamp!({ body: '{"a":1}', payload: { a: 1 }, contentType: "application/json", event: "x", attempt: 2, nowMs: 5 })).toBe('{"a":1}');
    expect(JSON.parse(linearApp.restamp!({ body: "{}", payload: { type: "Issue", webhookTimestamp: 1 }, contentType: "application/json", event: "Issue.create", attempt: 2, nowMs: 5 }))).toEqual({ type: "Issue", webhookTimestamp: 5 });
  });

  it("signs exactly like Linear (the app's own sign function)", () => {
    const out = linearApp.sign!({ secret: "k", url: "http://x", body: '{"a":1}', payload: { webhookTimestamp: 1700000000000 }, contentType: "application/json", event: "Comment.create", deliveryId: "whd_1", timestamp: 1 });
    expect(out["Linear-Event"]).toBe("Comment");
    expect(out["Linear-Signature"]).toBe(hex("k", '{"a":1}'));
    expect(out["Linear-Timestamp"]).toBe("1700000000000");
  });
});

describe("Linear: the Busy spring week data", () => {
  it("has two teams, the crew and a backlog that includes 'Fix local checkout test'", async () => {
    srv.core.loadSeed(srv.sandbox.id, "busy-spring-week");
    const r = await gql("{ organization { name urlKey } teams { nodes { key } } users { nodes { email } } issues { nodes { identifier title state { name } assignee { name } } } }");
    expect(r.json.data.organization).toMatchObject({ name: "Maple Ridge", urlKey: "maple-ridge" });
    expect(r.json.data.teams.nodes.map((t: any) => t.key).sort()).toEqual(["ENG", "OPS"]);
    expect(r.json.data.users.nodes.map((u: any) => u.email)).toContain("dana@example.com");
    const fix = r.json.data.issues.nodes.find((i: any) => i.title === "Fix local checkout test");
    expect(fix).toMatchObject({ state: { name: "In Progress" }, assignee: { name: "Sam Okafor" } });
    expect(r.json.data.issues.nodes.length).toBeGreaterThanOrEqual(8);
  });
});

describe("Linear: OAuth", () => {
  const redirect = "http://localhost:3000/api/auth/callback/linear";
  const clientId = () => lkClientId(srv.sandbox.publicKey);
  const authorize = () => fetch(`${base()}/oauth/authorize?client_id=${clientId()}&redirect_uri=${encodeURIComponent(redirect)}&response_type=code&scope=read,write&state=st8`);

  async function code(email: string, extra: Record<string, string> = {}) {
    const page = await (await authorize()).text();
    const users = [...page.matchAll(/name="user_ref" value="([^"]+)"/g)].map((m) => m[1]!);
    expect(users.length).toBeGreaterThan(1);
    // pick the person by email through the plugin's own users query
    const who = await gql(`{ users { nodes { id email } } }`);
    const id = who.json.data.users.nodes.find((u: any) => u.email === email).id;
    expect(users).toContain(id);
    const cb = await fetch(`${base()}/oauth/authorize/callback`, {
      method: "POST",
      redirect: "manual",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ actor: "user", redirect_uri: redirect, scope: "read write", state: "st8", client_id: clientId(), user_ref: id, ...extra }),
    });
    expect(cb.status).toBe(302);
    const loc = new URL(cb.headers.get("location")!);
    expect(loc.searchParams.get("state")).toBe("st8");
    return loc.searchParams.get("code")!;
  }

  async function exchange(c: string) {
    const tok = await fetch(`${base()}/oauth/token`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ grant_type: "authorization_code", code: c, redirect_uri: redirect, client_id: clientId(), client_secret: key() }) });
    expect(tok.status).toBe(200);
    return (await tok.json()) as { access_token: string; refresh_token: string };
  }

  it("the sign-in page is plainly labelled as Lookalyke's fake and lists the sandbox's people", async () => {
    const r = await authorize();
    expect(r.status).toBe(200);
    const html = await r.text();
    expect(html).toContain("Lookalyke \u00b7 <b>fake Linear sign-in</b>");
    expect(html).toContain('<meta name="robots" content="noindex, nofollow">');
    expect(html).toContain("Dana Whitfield");
    expect(html).not.toMatch(/emulate/i);
    expect(sentences()).toContain("Showed the fake Linear sign-in page");
  });

  it("a client id from another sandbox cannot reach this one", async () => {
    const r = await fetch(`${base()}/oauth/authorize?client_id=lookalyke-000000000000&redirect_uri=${encodeURIComponent(redirect)}`);
    expect(r.status).toBe(401);
    expect(((await r.json()) as any).errors[0].extensions.code).toBe("AUTHENTICATION_ERROR");
  });

  it("swaps a code for tokens (client secret in the body), signs in as that person, and refreshes", async () => {
    const c = await code("dana@example.com");
    const tok = await fetch(`${base()}/oauth/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "authorization_code", code: c, redirect_uri: redirect, client_id: clientId(), client_secret: key() }),
    });
    expect(tok.status).toBe(200);
    const t = (await tok.json()) as any;
    // Linear's access tokens last 24 hours
    expect(t).toMatchObject({ token_type: "Bearer", scope: "read write", expires_in: 86399 });
    expect(t.access_token).toMatch(/^lkt_main_/);
    expect(t.refresh_token).toMatch(/^lkt_main_/);
    const me = await new LinearClient({ accessToken: t.access_token, apiUrl: `${base()}/graphql` }).viewer;
    expect(me.email).toBe("dana@example.com");
    expect(sentences()).toContain("Swapped a sign-in code for a Linear access token");
    expect(JSON.stringify(rows())).not.toContain(t.access_token);
    expect(JSON.stringify(rows())).not.toContain(key());
    // still works after the emulator is rebuilt
    dropEmulators(srv.sandbox.id);
    expect((await gql("{ viewer { email } }", undefined, `Bearer ${t.access_token}`)).json.data.viewer.email).toBe("dana@example.com");
    const refreshed = await fetch(`${base()}/oauth/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: t.refresh_token, client_id: clientId(), client_secret: key() }),
    });
    const r2 = (await refreshed.json()) as any;
    expect(r2.access_token).toMatch(/^lkt_main_/);
    expect(r2.access_token).not.toBe(t.access_token);
    expect(sentences()).toContain("Refreshed a Linear access token");
  });

  it("accepts the client secret as a Basic header, and a PKCE app with no secret", async () => {
    const basicCode = await code("sam@example.com");
    const basic = await fetch(`${base()}/oauth/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", authorization: `Basic ${Buffer.from(`${clientId()}:${key()}`).toString("base64")}` },
      body: new URLSearchParams({ grant_type: "authorization_code", code: basicCode, redirect_uri: redirect }),
    });
    expect(basic.status).toBe(200);
    expect(((await basic.json()) as any).access_token).toMatch(/^lkt_main_/);

    const verifier = "a-long-random-verifier-string-1234567890-abcdefghij";
    const challenge = crypto.createHash("sha256").update(verifier).digest("base64url");
    const pkceCode = await code("sam@example.com", { code_challenge: challenge, code_challenge_method: "S256" });
    const pkce = await fetch(`${base()}/oauth/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "authorization_code", code: pkceCode, redirect_uri: redirect, client_id: clientId(), code_verifier: verifier }),
    });
    expect(pkce.status).toBe(200);
    const first = (await pkce.json()) as any;
    expect(first.access_token).toMatch(/^lkt_main_/);
    // "client_secret is also optional for PKCE-generated tokens": refresh without it, twice (the new token keeps the right)
    const refresh = (refresh_token: string) => fetch(`${base()}/oauth/token`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ grant_type: "refresh_token", refresh_token, client_id: clientId() }) });
    const again = await refresh(first.refresh_token);
    expect(again.status).toBe(200);
    const second = (await again.json()) as any;
    expect((await refresh(second.refresh_token)).status).toBe(200);
  });

  it("a token that did not come from a PKCE exchange cannot be refreshed without the secret", async () => {
    const tok = await exchange(await code("dana@example.com"));
    const bad = await fetch(`${base()}/oauth/token`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: tok.refresh_token, client_id: clientId() }) });
    expect(bad.status).toBe(400);
    expect(await bad.json()).toMatchObject({ error: "invalid_client" });
  });

  it("the token endpoint answers like api.linear.app: a form only, 400 invalid_client, no client_credentials", async () => {
    const asJson = await fetch(`${base()}/oauth/token`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ grant_type: "authorization_code", code: "x", client_id: clientId(), client_secret: key(), redirect_uri: redirect }) });
    expect(asJson.status).toBe(400);
    expect(await asJson.json()).toEqual({ error: "invalid_request", error_description: "Invalid request: content must be application/x-www-form-urlencoded" });
    const form = (fields: Record<string, string>) => fetch(`${base()}/oauth/token`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(fields) });
    const stranger = await form({ grant_type: "authorization_code", code: "x", client_id: "nope", client_secret: "nope", redirect_uri: redirect });
    expect(stranger.status).toBe(400);
    expect(await stranger.json()).toMatchObject({ error: "invalid_client", error_description: expect.stringMatching(/^Invalid client: client is invalid/) });
    const app = await form({ grant_type: "client_credentials", scope: "read", client_id: clientId(), client_secret: key() });
    expect(app.status).toBe(400);
    expect(await app.json()).toEqual({ error: "Error", error_description: "Client does not support the client_credentials grant type" });
  });

  it("revokes a token named in the form or as the Bearer token, and answers 401 for one it does not know", async () => {
    const viewer = (token: string) => gql("{ viewer { email } }", undefined, `Bearer ${token}`);
    const revoke = (init: RequestInit) => fetch(`${base()}/oauth/revoke`, { method: "POST", ...init });
    const a = await exchange(await code("dana@example.com"));
    expect((await viewer(a.access_token)).status).toBe(200);
    // the documented way: the token as the form field, nothing else
    expect((await revoke({ headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ token: a.access_token }) })).status).toBe(200);
    expect((await viewer(a.access_token)).status).toBe(401);
    expect(sentences()).toContain("Revoked a Linear token");
    // the older way: the token as the Bearer token
    const b = await exchange(await code("dana@example.com"));
    expect((await revoke({ headers: { authorization: `Bearer ${b.access_token}` } })).status).toBe(200);
    expect((await viewer(b.access_token)).status).toBe(401);
    // a refresh token can be revoked too
    expect((await revoke({ headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ token: b.refresh_token, token_type_hint: "refresh_token" }) })).status).toBe(200);
    const unknown = await revoke({ headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ token: "nope" }) });
    expect(unknown.status).toBe(401);
    expect(await unknown.json()).toEqual({ error: "Token not found" });
    const ours = await revoke({ headers: { "content-type": "application/x-www-form-urlencoded", authorization: key() }, body: new URLSearchParams({ token: "lkt_main_000000000000000000000000000000" }) });
    expect(ours.status).toBe(401);
    expect(await ours.json()).toEqual({ error: "Token not found" });
    const none = await revoke({});
    expect(none.status).toBe(401);
    expect(((await none.json()) as any).error).toMatch(/^Unable to read token/);
  });

  it("refuses a wrong client secret", async () => {
    const c = await code("dana@example.com");
    const bad = await fetch(`${base()}/oauth/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "authorization_code", code: c, redirect_uri: redirect, client_id: clientId(), client_secret: "nope" }),
    });
    // HTTP 400 and Linear's words, as api.linear.app answers a client it does not know
    expect(bad.status).toBe(400);
    expect(await bad.json()).toMatchObject({ error: "invalid_client", error_description: expect.stringMatching(/^Invalid client: client is invalid/) });
  });

  it("refuses a redirect address that is not an address", async () => {
    const r = await fetch(`${base()}/oauth/authorize?client_id=${clientId()}&redirect_uri=javascript:alert(1)`);
    expect(r.status).toBe(400);
  });
});

describe("Linear: things that happen from outside (triggers) and Saved data", () => {
  it("a teammate creates an issue: the record changes and a signed webhook arrives", async () => {
    srv.core.loadSeed(srv.sandbox.id, "busy-spring-week");
    const rx = await receiver();
    try {
      await gql(HOOK_FOR_TRIGGER, { input: { url: `${rx.url}/t`, allPublicTeams: true, resourceTypes: ["Issue", "Comment"], secret: "trig" } });
      const trigger = linearApp.triggers!.find((t) => t.id === "issue-created")!;
      const out = await srv.core.withLkAsync(srv.sandbox.id, "linear", async (lk) => trigger.run(lk, { team: "ENG", title: "Gate sensor offline", by: "dana@example.com" }));
      expect(out.message).toMatch(/^Dana Whitfield created Linear issue ENG-\d+ \u201cGate sensor offline\u201d\. Sent to 1 address\.$/);
      const hit = await waitFor(() => rx.hits.find((h) => h.headers["linear-event"] === "Issue"));
      const body = JSON.parse(hit.body);
      expect(body).toMatchObject({ action: "create", data: { title: "Gate sensor offline" }, actor: { email: "dana@example.com" } });
      expect(hit.headers["linear-signature"]).toBe(hex("trig", hit.body));
      const c = linearApp.triggers!.find((t) => t.id === "comment-created")!;
      await srv.core.withLkAsync(srv.sandbox.id, "linear", async (lk) => c.run(lk, { issue: body.data.identifier }));
      const comment = await waitFor(() => rx.hits.find((h) => h.headers["linear-event"] === "Comment"));
      expect(JSON.parse(comment.body).action).toBe("create");
    } finally {
      await rx.close();
    }
  });

  it("lists issues, teams and people from the snapshot", () => {
    const lk = srv.core.withLk(srv.sandbox.id, "linear", (l) => l);
    const groups = linearApp.data!.collections(lk);
    expect(groups.map((g) => g.id)).toEqual(["issues", "teams", "projects", "users", "hooks"]);
    expect(groups[0]!.records.some((r) => r.primary.includes("Fix local checkout test"))).toBe(true);
  });
});

const HOOK_FOR_TRIGGER = "mutation($input: WebhookCreateInput!) { webhookCreate(input: $input) { success webhook { id } } }";

describe("Linear: reading what was asked", () => {
  it("finds the top-level fields of an operation, aliases and fragments included", () => {
    expect(operationOf("{ me: viewer { id } teams(first: 5) { nodes { id } } }")).toEqual({ op: "query", fields: [{ field: "viewer", key: "me" }, { field: "teams", key: "teams" }] });
    expect(operationOf('mutation Make($i: IssueCreateInput!) { issueCreate(input: $i) { issue { id } } }').fields).toEqual([{ field: "issueCreate", key: "issueCreate" }]);
    expect(operationOf("query A { viewer { id } } query B { teams { nodes { id } } }", "B").fields).toEqual([{ field: "teams", key: "teams" }]);
    expect(operationOf('{ issue(id: "x { y }") { ...F } } fragment F on Issue { id }').fields).toEqual([{ field: "issue", key: "issue" }]);
  });
});
