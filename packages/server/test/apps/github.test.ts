import { Octokit } from "@octokit/rest";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { lkClientId } from "../../src/apps/kit.js";
import githubApp from "../../src/apps/github/index.js";
import { dropEmulators } from "../../src/emulate-adapter.js";
import { receiver, startTestServer, waitFor } from "../helpers.js";
import type { RunningServer } from "../../src/index.js";

let srv: RunningServer;
let gh: Octokit;
const base = () => `${srv.url}/github`;
const key = () => srv.sandbox.secretKey;
const rows = () => srv.core.activity(srv.sandbox.id, { appId: "github" });
const sentences = () => rows().map((r) => r.sentence);
const sign = (secret: string, body: string) => `sha256=${crypto.createHmac("sha256", secret).update(body).digest("hex")}`;
const quiet = { debug() {}, info() {}, warn() {}, error() {} };
const call = (p: string, init: RequestInit & { json?: unknown; token?: string; scheme?: string } = {}) => {
  const headers = new Headers(init.headers);
  headers.set("authorization", `${init.scheme ?? "Bearer"} ${init.token ?? key()}`);
  if (init.json !== undefined) headers.set("content-type", "application/json");
  return fetch(`${base()}${p}`, { ...init, headers, body: init.json !== undefined ? JSON.stringify(init.json) : init.body });
};

beforeAll(async () => {
  srv = await startTestServer({ apps: ["github"] });
  gh = new Octokit({ auth: key(), baseUrl: base(), log: quiet });
});
afterAll(async () => {
  // let in-flight webhook deliveries finish before the database closes
  await waitFor(() => srv.core.store.listDeliveries(srv.sandbox.id, { limit: 500 }).every((d) => d.state !== "pending"), 3000).catch(() => {});
  await srv.stop();
});

describe("GitHub: keys and reads", () => {
  it("answers as the account octocat to a Bearer key, a `token` key and Octokit", async () => {
    const viaBearer: any = await (await call("/user")).json();
    expect(viaBearer).toMatchObject({ login: "octocat", id: 3 });
    const viaToken: any = await (await call("/user", { scheme: "token" })).json();
    expect(viaToken.login).toBe("octocat");
    const { data, headers } = await gh.rest.users.getAuthenticated();
    expect(data.login).toBe("octocat");
    expect(headers["x-ratelimit-limit"]).toBe("5000");
    expect(data.html_url).toContain("/github/octocat");
  });

  it("says in plain words what was asked", async () => {
    await gh.rest.users.getAuthenticated();
    const row = rows()[0]!;
    expect(row.sentence).toBe("Looked up the signed-in GitHub user octocat");
    expect(row.title).toBe("Signed-in user");
  });

  it("accepts the key as a Basic password too (git over HTTPS, curl -u)", async () => {
    const r = await fetch(`${base()}/user`, { headers: { authorization: `Basic ${Buffer.from(`x-access-token:${key()}`).toString("base64")}` } });
    expect(r.status).toBe(200);
    expect(((await r.json()) as any).login).toBe("octocat");
  });
});

describe("GitHub: writes", () => {
  it("creates a repository and an issue, and Activity names them", async () => {
    const repo = await gh.rest.repos.createForAuthenticatedUser({ name: "gate-codes", description: "Gate codes", auto_init: true });
    expect(repo.data.full_name).toBe("octocat/gate-codes");
    const issue = await gh.rest.issues.create({ owner: "octocat", repo: "gate-codes", title: "Gate code not working", body: "Still last week's code." });
    expect(issue.data.number).toBe(1);
    expect(issue.data.state).toBe("open");
    const list = await gh.rest.issues.listForRepo({ owner: "octocat", repo: "gate-codes" });
    expect(list.data.map((i) => i.title)).toEqual(["Gate code not working"]);
    const s = sentences();
    expect(s).toContain("Created repository octocat/gate-codes");
    expect(s).toContain("Opened issue #1 \u201cGate code not working\u201d in octocat/gate-codes");
    expect(s).toContain("Listed 1 issue in octocat/gate-codes");
    expect(rows().find((r) => r.sentence.startsWith("Opened issue"))!.title).toBe("Open issue");
  });

  it("closes an issue and comments, in plain words", async () => {
    await gh.rest.issues.update({ owner: "octocat", repo: "gate-codes", issue_number: 1, state: "closed" });
    await gh.rest.issues.createComment({ owner: "octocat", repo: "gate-codes", issue_number: 1, body: "Fixed in the new build." });
    expect(sentences()).toContain("Closed issue #1 \u201cGate code not working\u201d in octocat/gate-codes");
    expect(sentences()).toContain("Commented on #1 in octocat/gate-codes: \u201cFixed in the new build.\u201d");
  });

  it("lists repositories for the signed-in user (\"Listed 3 repositories for octocat\")", async () => {
    await gh.rest.repos.createForAuthenticatedUser({ name: "two" });
    await gh.rest.repos.createForAuthenticatedUser({ name: "three" });
    const repos = await gh.paginate(gh.rest.repos.listForAuthenticatedUser, { per_page: 1 });
    expect(repos.map((r) => r.name).sort()).toEqual(["gate-codes", "three", "two"]);
    expect(sentences()).toContain("Listed 1 repository for octocat");
  });

  it("pagination links point back at this app, so following them works", async () => {
    const r = await call("/user/repos?per_page=1");
    const link = r.headers.get("link")!;
    expect(link).toContain(`${base()}/user/repos?`);
    const next = /<([^>]+)>; rel="next"/.exec(link)![1]!;
    const r2 = await call(next.replace(base(), ""));
    expect(r2.status).toBe(200);
    expect(((await r2.json()) as any[]).length).toBe(1);
  });
});

describe("GitHub: errors", () => {
  it("a wrong key is refused in GitHub's error shape", async () => {
    const r = await call("/user", { token: "lk_secret_deadbeefdeadbeef" });
    expect(r.status).toBe(401);
    // exactly api.github.com's body for a token it does not know
    expect(await r.json()).toEqual({ message: "Bad credentials", documentation_url: "https://docs.github.com/rest", status: "401" });
    const bad = new Octokit({ auth: "nope", baseUrl: base(), log: quiet });
    await expect(bad.rest.users.getAuthenticated()).rejects.toMatchObject({ status: 401 });
  });

  it("answers the 2022-11-28 version, lists the versions GitHub has, and refuses one it doesn't", async () => {
    expect(await (await call("/versions")).json()).toEqual(["2026-03-10", "2022-11-28"]);
    const plain = await call("/user");
    expect(plain.headers.get("x-github-api-version-selected")).toBe("2022-11-28");
    expect((await call("/user", { headers: { "x-github-api-version": "2026-03-10" } })).status).toBe(200);
    const old = await call("/user", { headers: { "x-github-api-version": "1999-01-01" } });
    expect(old.status).toBe(400);
    expect(await old.json()).toEqual({
      message: "Bad Request",
      errors: 'The version you specified in the "X-GitHub-API-Version" request header, "1999-01-01", is not a supported version. The following versions are currently supported: "2026-03-10" (most recent) and "2022-11-28".',
      documentation_url: "https://docs.github.com/rest",
      status: "400",
    });
  });

  it("a failed validation is GitHub's 422 with an errors list, and timestamps have no milliseconds", async () => {
    const noTitle = await call("/repos/octocat/gate-codes/issues", { method: "POST", json: {} });
    expect(noTitle.status).toBe(422);
    expect(await noTitle.json()).toMatchObject({ message: "Validation Failed", errors: [{ resource: "Issue", field: "title", code: "missing_field" }], status: "422" });
    await call("/repos/octocat/gate-codes/labels", { method: "POST", json: { name: "twice", color: "ededed" } });
    const twice = await call("/repos/octocat/gate-codes/labels", { method: "POST", json: { name: "twice", color: "ededed" } });
    expect(twice.status).toBe(422);
    expect(((await twice.json()) as any).errors).toEqual([{ resource: "Label", code: "already_exists", field: "name" }]);
    const repo = (await (await call("/repos/octocat/gate-codes")).json()) as any;
    expect(repo.created_at).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
  });

  it("no key at all is refused the same way", async () => {
    const r = await fetch(`${base()}/user`);
    expect(r.status).toBe(401);
    expect(((await r.json()) as any).message).toMatch(/No API key/);
  });

  it("a missing repository is GitHub's 404, and Activity says what failed", async () => {
    const r = await call("/repos/octocat/nope");
    expect(r.status).toBe(404);
    expect(await r.json()).toMatchObject({ message: "Not Found", documentation_url: "https://docs.github.com/rest", status: "404" });
    expect(sentences()[0]).toBe("Couldn't read repository octocat/nope: Not Found (GitHub answered 404)");
  });

  it("Break things: Errors answers the chosen status in GitHub's shape, and Octokit raises it", async () => {
    srv.core.setBehavior(srv.sandbox.id, "github", { mode: "errors", errorStatus: 500 });
    try {
      const client = new Octokit({ auth: key(), baseUrl: base(), log: quiet });
      await expect(client.rest.users.getAuthenticated()).rejects.toMatchObject({ status: 500, response: { data: { message: expect.stringContaining("Break things"), documentation_url: "https://docs.github.com/rest", status: "500" } } });
      srv.core.setBehavior(srv.sandbox.id, "github", { mode: "errors", errorStatus: 429 });
      await expect(client.rest.users.getAuthenticated()).rejects.toMatchObject({ status: 429 });
    } finally {
      srv.core.setBehavior(srv.sandbox.id, "github", { mode: "normal" });
    }
    expect((await call("/user")).status).toBe(200);
  });
});

describe("GitHub: sandboxes and the on/off switch", () => {
  it("a second sandbox has its own repositories, its own token and its own sign-in client", async () => {
    const other = srv.core.createSandbox({ name: "other" });
    srv.core.store.setAppEnabled(other.id, "github", true);
    const theirs = new Octokit({ auth: other.secretKey, baseUrl: base(), log: quiet });
    expect((await theirs.rest.users.getAuthenticated()).data.login).toBe("octocat");
    await theirs.rest.repos.createForAuthenticatedUser({ name: "only-theirs" });
    expect((await theirs.rest.repos.listForAuthenticatedUser()).data.map((r) => r.name)).toEqual(["only-theirs"]);
    expect((await gh.rest.repos.listForAuthenticatedUser({ per_page: 100 })).data.map((r) => r.name)).not.toContain("only-theirs");
    // the main sandbox's client id does not find the other sandbox's people (and vice versa)
    expect(lkClientId(other.publicKey)).not.toBe(lkClientId(srv.sandbox.publicKey));
    const r = await fetch(`${base()}/login/oauth/authorize?client_id=${lkClientId(other.publicKey)}&redirect_uri=http://localhost:3000/cb`);
    expect(r.status).toBe(200);
    expect(await r.text()).not.toContain("maple-crew");
  });

  it("an app that is turned off answers in GitHub's shape and says so in Activity", async () => {
    srv.core.store.setAppEnabled(srv.sandbox.id, "github", false);
    try {
      const r = await call("/user");
      expect(r.status).toBe(404);
      expect(await r.json()).toMatchObject({ message: expect.stringContaining("turned off"), documentation_url: "https://docs.github.com/rest", status: "404" });
      expect(rows()[0]!.sentence).toMatch(/turned off/);
    } finally {
      srv.core.store.setAppEnabled(srv.sandbox.id, "github", true);
    }
    expect((await call("/user")).status).toBe(200);
  });
});

describe("GitHub: records survive a rebuild", () => {
  it("a repository and its issue are still there after the emulator is dropped and rebuilt from the saved snapshot", async () => {
    await gh.rest.repos.createForAuthenticatedUser({ name: "keep-me" });
    await gh.rest.issues.create({ owner: "octocat", repo: "keep-me", title: "Still here?" });
    dropEmulators(srv.sandbox.id);
    const issue = await gh.rest.issues.get({ owner: "octocat", repo: "keep-me", issue_number: 1 });
    expect(issue.data.title).toBe("Still here?");
    const next = await gh.rest.issues.create({ owner: "octocat", repo: "keep-me", title: "Second" });
    expect(next.data.number).toBe(2);
  });

  it("and across a real restart of the server (same data folder)", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lk-github-"));
    const first = await startTestServer({ memory: false, dataDir: dir, apps: ["github"] });
    const k = first.sandbox.secretKey;
    const hdr = { authorization: `Bearer ${k}`, "content-type": "application/json" };
    await fetch(`${first.url}/github/user/repos`, { method: "POST", headers: hdr, body: JSON.stringify({ name: "survivor" }) });
    await fetch(`${first.url}/github/repos/octocat/survivor/issues`, { method: "POST", headers: hdr, body: JSON.stringify({ title: "Before the restart" }) });
    await first.stop();
    dropEmulators(first.sandbox.id); // a new process has no emulators in memory: everything comes back from the saved snapshot
    const second = await startTestServer({ memory: false, dataDir: dir, apps: ["github"] });
    try {
      expect(second.sandbox.secretKey).toBe(k);
      const r = await fetch(`${second.url}/github/repos/octocat/survivor/issues/1`, { headers: { authorization: `Bearer ${k}` } });
      expect(r.status).toBe(200);
      expect(((await r.json()) as any).title).toBe("Before the restart");
    } finally {
      await second.stop();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("the snapshot never holds the sandbox's keys", async () => {
    const doc = srv.core.store.loadDoc(srv.sandbox.id, "github");
    const text = JSON.stringify(doc);
    expect(text).not.toContain(key());
    expect(text).not.toContain(srv.sandbox.publicKey);
  });
});

describe("GitHub: webhooks", () => {
  it("a repository hook registered through the API gets a signed `issues` delivery, with GitHub's headers", async () => {
    const rx = await receiver();
    try {
      const hook = await gh.rest.repos.createWebhook({ owner: "octocat", repo: "gate-codes", config: { url: `${rx.url}/hook`, secret: "s3cret-for-this-hook", content_type: "json" }, events: ["issues", "push"] });
      expect(hook.data.id).toBeGreaterThan(0);
      expect(sentences()).toContain(`Added webhook #${hook.data.id} on octocat/gate-codes sending to ${rx.host}`);
      await gh.rest.issues.create({ owner: "octocat", repo: "gate-codes", title: "Webhook me", body: "x" });
      const hit = await waitFor(() => rx.hits.find((h) => h.headers["x-github-event"] === "issues"));
      expect(JSON.parse(hit.body)).toMatchObject({ action: "opened", issue: { title: "Webhook me" }, repository: { full_name: "octocat/gate-codes" }, sender: { login: "octocat" } });
      expect(hit.headers["x-hub-signature-256"]).toBe(sign("s3cret-for-this-hook", hit.body));
      expect(hit.headers["x-hub-signature"]).toBe(`sha1=${crypto.createHmac("sha1", "s3cret-for-this-hook").update(hit.body).digest("hex")}`);
      expect(String(hit.headers["x-github-delivery"])).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
      expect(hit.headers["x-github-hook-id"]).toBe(String(hook.data.id));
      expect(hit.headers["content-type"]).toContain("application/json");
      expect(String(hit.headers["user-agent"])).toMatch(/^GitHub-Hookshot/);
      // Activity: the delivery is visible, with a plain sentence, and linked to the request that caused it.
      await waitFor(() => srv.core.activity(srv.sandbox.id).find((e) => e.kind === "webhook" && e.sentence.startsWith("Sent GitHub issues (opened) for octocat/gate-codes. It answered 200")));
      // A hook that did not ask for `issue_comment` does not get it.
      await gh.rest.issues.createComment({ owner: "octocat", repo: "gate-codes", issue_number: 1, body: "quiet" });
      await new Promise((r) => setTimeout(r, 150));
      expect(rx.hits.some((h) => h.headers["x-github-event"] === "issue_comment")).toBe(false);
      // Ping goes to the pinged hook even though it never asked for ping.
      await gh.rest.repos.pingWebhook({ owner: "octocat", repo: "gate-codes", hook_id: hook.data.id });
      const ping = await waitFor(() => rx.hits.find((h) => h.headers["x-github-event"] === "ping"));
      expect(JSON.parse(ping.body)).toMatchObject({ hook_id: hook.data.id, zen: expect.any(String) });
      expect(ping.headers["x-hub-signature-256"]).toBe(sign("s3cret-for-this-hook", ping.body));
    } finally {
      await rx.close();
    }
  });

  it("hooks survive a rebuild (the plugin keeps them beside the store)", async () => {
    const rx = await receiver();
    try {
      await gh.rest.repos.createWebhook({ owner: "octocat", repo: "keep-me", config: { url: `${rx.url}/after`, secret: "again", content_type: "json" }, events: ["issues"] });
      dropEmulators(srv.sandbox.id);
      await gh.rest.issues.create({ owner: "octocat", repo: "keep-me", title: "After the rebuild" });
      const hit = await waitFor(() => rx.hits.find((h) => h.headers["x-github-event"] === "issues"));
      expect(hit.headers["x-hub-signature-256"]).toBe(sign("again", hit.body));
      expect(JSON.parse(hit.body).issue.title).toBe("After the rebuild");
    } finally {
      await rx.close();
    }
  });

  it("an organization hook is pinged when made, gets its repositories' events with `organization`, and with no secret is not signed", async () => {
    srv.core.loadSeed(srv.sandbox.id, "busy-spring-week");
    const rx = await receiver();
    try {
      const made = await gh.request("POST /orgs/{org}/hooks", { org: "maple-crew", name: "web", config: { url: `${rx.url}/org`, content_type: "json" }, events: ["issues"] });
      // "After you create a new webhook, GitHub will send you a simple ping event"
      const ping = await waitFor(() => rx.hits.find((h) => h.headers["x-github-event"] === "ping"));
      expect(JSON.parse(ping.body)).toMatchObject({ zen: expect.any(String), hook_id: made.data.id, hook: { id: made.data.id }, organization: { login: "maple-crew" } });
      await gh.rest.issues.create({ owner: "maple-crew", repo: "crew-app", title: "Crash on launch" });
      const hit = await waitFor(() => rx.hits.find((h) => h.headers["x-github-event"] === "issues"));
      const body = JSON.parse(hit.body);
      expect(body.repository.full_name).toBe("maple-crew/crew-app");
      expect(body.organization).toMatchObject({ login: "maple-crew", id: expect.any(Number), url: expect.stringMatching(/\/orgs\/maple-crew$/) });
      expect(body.issue.created_at).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
      // which hook, and what it is installed on
      expect(hit.headers["x-github-hook-id"]).toBe(String(made.data.id));
      expect(hit.headers["x-github-hook-installation-target-type"]).toBe("organization");
      expect(hit.headers["x-github-hook-installation-target-id"]).toBe(String(body.organization.id));
      // the signature headers are only sent "if the webhook is configured with a secret"
      expect(hit.headers["x-hub-signature-256"]).toBeUndefined();
      expect(hit.headers["x-hub-signature"]).toBeUndefined();
      expect(hit.headers["x-github-delivery"]).toBeTruthy();
    } finally {
      await rx.close();
    }
  });

  it("a push carries what GitHub's push event requires of each commit, and a pusher with a name", async () => {
    const rx = await receiver();
    try {
      const hook = await gh.rest.repos.createWebhook({ owner: "maple-crew", repo: "web", config: { url: `${rx.url}/push`, secret: "p", content_type: "json" }, events: ["push"] });
      await gh.request("POST /repos/{owner}/{repo}/hooks/{hook_id}/tests", { owner: "maple-crew", repo: "web", hook_id: hook.data.id });
      const push = JSON.parse((await waitFor(() => rx.hits.find((h) => h.headers["x-github-event"] === "push"))).body);
      expect(typeof push.pusher.name).toBe("string");
      for (const c of push.commits) expect(c).toMatchObject({ id: expect.any(String), tree_id: expect.any(String), distinct: expect.any(Boolean), message: expect.any(String), timestamp: expect.any(String), url: expect.stringContaining("/commit/"), author: { name: expect.any(String) }, committer: { name: expect.any(String) } });
      expect(push.head_commit ?? null).toEqual(push.commits.at(-1) ?? null);
      expect(rx.hits.find((h) => h.headers["x-github-event"] === "push")!.headers["x-github-hook-installation-target-type"]).toBe("repository");
    } finally {
      await rx.close();
    }
  });

  it("a pull request is an issue too: listed with `pull_request`, read and changed through the issues endpoints", async () => {
    const rx = await receiver();
    try {
      await gh.rest.repos.createWebhook({ owner: "maple-crew", repo: "web", config: { url: `${rx.url}/pr`, secret: "pr", content_type: "json" }, events: ["issues", "issue_comment", "pull_request"] });
      const base_branch = (await gh.rest.repos.get({ owner: "maple-crew", repo: "web" })).data.default_branch;
      const main = await gh.rest.repos.getBranch({ owner: "maple-crew", repo: "web", branch: base_branch });
      await gh.rest.git.createRef({ owner: "maple-crew", repo: "web", ref: "refs/heads/pr-as-issue", sha: main.data.commit.sha });
      const pr = await gh.rest.pulls.create({ owner: "maple-crew", repo: "web", title: "Both things at once", head: "pr-as-issue", base: base_branch });
      const number = pr.data.number;
      const list = await gh.rest.issues.listForRepo({ owner: "maple-crew", repo: "web", state: "all", per_page: 100 });
      const listed = list.data.find((i) => i.number === number)!;
      expect(listed.pull_request).toMatchObject({ url: expect.stringMatching(new RegExp(`/pulls/${number}$`)), html_url: expect.stringMatching(new RegExp(`/pull/${number}$`)), diff_url: expect.stringMatching(/\.diff$/), patch_url: expect.stringMatching(/\.patch$/), merged_at: null });
      expect(list.data.some((i) => !i.pull_request)).toBe(true);
      const one = await gh.rest.issues.get({ owner: "maple-crew", repo: "web", issue_number: number });
      expect(one.data).toMatchObject({ number, title: "Both things at once", pull_request: { merged_at: null } });
      const renamed = await gh.rest.issues.update({ owner: "maple-crew", repo: "web", issue_number: number, title: "Renamed as an issue" });
      expect(renamed.data.title).toBe("Renamed as an issue");
      expect((await gh.rest.pulls.get({ owner: "maple-crew", repo: "web", pull_number: number })).data.title).toBe("Renamed as an issue");
      const assigned = await gh.rest.issues.addAssignees({ owner: "maple-crew", repo: "web", issue_number: number, assignees: ["octocat"] });
      expect(assigned.data.assignees?.map((a) => a.login)).toEqual(["octocat"]);
      await gh.rest.issues.createComment({ owner: "maple-crew", repo: "web", issue_number: number, body: "On the pull request" });
      const comment = JSON.parse((await waitFor(() => rx.hits.find((h) => h.headers["x-github-event"] === "issue_comment"))).body);
      expect(comment.issue.pull_request).toMatchObject({ url: expect.stringMatching(new RegExp(`/pulls/${number}$`)) });
      // what happens to a pull request is a `pull_request` event, never an `issues` one
      await new Promise((r) => setTimeout(r, 150));
      expect(rx.hits.filter((h) => h.headers["x-github-event"] === "issues").map((h) => JSON.parse(h.body).issue.number)).not.toContain(number);
    } finally {
      await rx.close();
    }
  });

  it("closes an issue as a duplicate", async () => {
    const made = await gh.rest.issues.create({ owner: "maple-crew", repo: "web", title: "Seen before" });
    const closed = await gh.rest.issues.update({ owner: "maple-crew", repo: "web", issue_number: made.data.number, state: "closed", state_reason: "duplicate" });
    expect(closed.data).toMatchObject({ state: "closed", state_reason: "duplicate" });
    expect((await gh.rest.issues.get({ owner: "maple-crew", repo: "web", issue_number: made.data.number })).data.state_reason).toBe("duplicate");
  });

  it("the sandbox's own webhook address gets every event too, signed with its secret", async () => {
    const rx = await receiver();
    try {
      srv.core.store.setWebhookTarget(srv.sandbox.id, "github", `${rx.url}/sandbox`);
      await gh.rest.issues.create({ owner: "maple-crew", repo: "web", title: "From the sandbox address" });
      const hit = await waitFor(() => rx.hits.find((h) => h.url === "/sandbox"));
      expect(hit.headers["x-github-event"]).toBe("issues");
      expect(hit.headers["x-hub-signature-256"]).toBe(sign(srv.core.store.webhookConfig(srv.sandbox.id, "github").secret, hit.body));
    } finally {
      srv.core.store.setWebhookTarget(srv.sandbox.id, "github", null);
      await rx.close();
    }
  });

  it("signs exactly like GitHub (the app's own sign function)", () => {
    const out = githubApp.sign!({ secret: "k", url: "http://x", body: '{"a":1}', payload: {}, contentType: "application/json", event: "pull_request.opened", deliveryId: "whd_1", timestamp: 1 });
    expect(out["X-GitHub-Event"]).toBe("pull_request");
    expect(out["X-Hub-Signature-256"]).toBe(sign("k", '{"a":1}'));
  });

  it("PKCE: a sign-in that sent a code_challenge needs the matching code_verifier at the exchange", async () => {
    const verifier = "a-long-random-verifier-string-1234567890-abcdefghij";
    const challenge = crypto.createHash("sha256").update(verifier).digest("base64url");
    const client = lkClientId(srv.sandbox.publicKey);
    const redirectUri = "http://localhost:3000/cb";
    const page = await (await fetch(`${base()}/login/oauth/authorize?client_id=${client}&redirect_uri=${encodeURIComponent(redirectUri)}&code_challenge=${challenge}&code_challenge_method=S256`)).text();
    expect(page).toContain(`name="code_challenge" value="${challenge}"`);
    const code = async () => {
      const cb = await fetch(`${base()}/login/oauth/callback`, { method: "POST", redirect: "manual", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ login: "octocat", redirect_uri: redirectUri, scope: "", state: "", client_id: client, code_challenge: challenge, code_challenge_method: "S256" }) });
      return new URL(cb.headers.get("location")!).searchParams.get("code")!;
    };
    const exchange = async (c: string, extra: Record<string, string>) => (await (await fetch(`${base()}/login/oauth/access_token`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" }, body: new URLSearchParams({ code: c, client_id: client, client_secret: key(), redirect_uri: redirectUri, ...extra }) })).json()) as any;
    expect(await exchange(await code(), {})).toMatchObject({ error: "bad_verification_code" });
    expect(await exchange(await code(), { code_verifier: "not-the-one" })).toMatchObject({ error: "bad_verification_code" });
    expect((await exchange(await code(), { code_verifier: verifier })).access_token).toMatch(/^lkt_main_/);
  });
});

describe("GitHub: the Busy spring week data", () => {
  it("has the crew, the organization, the repositories and the issues", async () => {
    srv.core.loadSeed(srv.sandbox.id, "busy-spring-week");
    const orgRepos = await gh.rest.repos.listForOrg({ org: "maple-crew" });
    expect(orgRepos.data.map((r) => r.name).sort()).toEqual(["crew-app", "web"]);
    const issues = await gh.rest.issues.listForRepo({ owner: "maple-crew", repo: "web", state: "all" });
    expect(issues.data.map((i) => i.title)).toContain("Gate code not working");
    expect(sentences()).toContain("Listed 2 repositories in maple-crew");
    const readme = await gh.rest.repos.getReadme({ owner: "maple-crew", repo: "web" });
    expect(readme.status).toBe(200);
    const members = await gh.rest.orgs.listMembers({ org: "maple-crew" });
    expect(members.data.map((m) => m.login).sort()).toEqual(["dana", "octocat", "sam"]);
  });
});

describe("GitHub: Sign in with GitHub", () => {
  const redirect = "http://localhost:3000/api/auth/callback/github";
  const authorize = (extra = "") => fetch(`${base()}/login/oauth/authorize?client_id=${lkClientId(srv.sandbox.publicKey)}&redirect_uri=${encodeURIComponent(redirect)}&scope=read:user%20user:email&state=abc123${extra}`);

  async function signIn(login: string, opts: { json?: boolean } = {}) {
    const cb = await fetch(`${base()}/login/oauth/callback`, {
      method: "POST",
      redirect: "manual",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ login, redirect_uri: redirect, scope: "read:user user:email", state: "abc123", client_id: lkClientId(srv.sandbox.publicKey) }),
    });
    expect(cb.status).toBe(302);
    const loc = new URL(cb.headers.get("location")!);
    expect(loc.origin + loc.pathname).toBe(redirect);
    expect(loc.searchParams.get("state")).toBe("abc123");
    const code = loc.searchParams.get("code")!;
    const tok = await fetch(`${base()}/login/oauth/access_token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", ...(opts.json ? { accept: "application/json" } : {}) },
      body: new URLSearchParams({ client_id: lkClientId(srv.sandbox.publicKey), client_secret: key(), code, redirect_uri: redirect }),
    });
    return { code, tok };
  }

  it("the sign-in page is plainly labelled as Lookalyke's fake, not GitHub's look, and lists the sandbox's people", async () => {
    const r = await authorize();
    expect(r.status).toBe(200);
    expect(r.headers.get("content-type")).toContain("text/html");
    const html = await r.text();
    expect(html).toContain("Lookalyke \u00b7 <b>fake GitHub sign-in</b>");
    expect(html).toContain("<title>Lookalyke \u00b7 fake GitHub sign-in</title>");
    expect(html).toContain('<meta name="robots" content="noindex, nofollow">');
    expect(html).toContain("prefers-color-scheme:dark");
    expect(html).toContain("octocat");
    expect(html).not.toMatch(/emulate/i);
    expect(html).toContain(`action="${base()}/login/oauth/callback"`);
    expect(rows().find((r) => r.sentence === "Showed the fake GitHub sign-in page")).toBeTruthy();
  });

  it("a client id from another sandbox cannot reach this one", async () => {
    const r = await fetch(`${base()}/login/oauth/authorize?client_id=lookalyke-000000000000&redirect_uri=${encodeURIComponent(redirect)}`);
    expect(r.status).toBe(401);
    expect(((await r.json()) as any).documentation_url).toBe("https://docs.github.com/rest");
  });

  it("refuses a redirect address that is not an address", async () => {
    const r = await fetch(`${base()}/login/oauth/authorize?client_id=${lkClientId(srv.sandbox.publicKey)}&redirect_uri=javascript:alert(1)`);
    expect(r.status).toBe(400);
    expect(await r.text()).toContain("web address");
  });

  it("signs in end to end: code, then a token (form-encoded like GitHub, or JSON when asked), then the API as that person", async () => {
    srv.core.loadSeed(srv.sandbox.id, "busy-spring-week");
    const { tok } = await signIn("dana");
    expect(tok.headers.get("content-type")).toContain("application/x-www-form-urlencoded");
    const form = new URLSearchParams(await tok.text());
    const token = form.get("access_token")!;
    expect(token).toMatch(/^lkt_main_/);
    expect(form.get("token_type")).toBe("bearer");
    // asked for space-delimited, answered comma-separated, as GitHub does ("scope":"repo,gist")
    expect(form.get("scope")).toBe("read:user,user:email");
    const me: any = await (await call("/user", { token })).json();
    expect(me.login).toBe("dana");
    const asToken: any = await (await call("/user", { token, scheme: "token" })).json();
    expect(asToken.login).toBe("dana");
    expect(((await call("/user/emails", { token }).then((r) => r.json())) as any)[0].email).toBe("dana@example.com");
    expect(sentences()).toContain("Signed in as dana on the fake GitHub sign-in page");
    expect(sentences()).toContain("Swapped a sign-in code for an access token");
    expect(sentences()).toContain("Looked up the signed-in GitHub user dana");
    // the log never shows the token or the sandbox's secret key (the token request carried it as client_secret)
    expect(JSON.stringify(rows())).not.toContain(token);
    expect(JSON.stringify(rows())).not.toContain(key());
    // JSON when the app asks for it (Auth.js, Octokit)
    const second = await signIn("octocat", { json: true });
    const j = (await second.tok.json()) as any;
    expect(j).toMatchObject({ token_type: "bearer", scope: "read:user,user:email" });
    expect(j.access_token).toMatch(/^lkt_main_/);
  });

  it("a signed-in token keeps working after the emulator is rebuilt", async () => {
    const { tok } = await signIn("dana", { json: true });
    const token = ((await tok.json()) as any).access_token as string;
    dropEmulators(srv.sandbox.id);
    expect(((await (await call("/user", { token })).json()) as any).login).toBe("dana");
  });

  it("refuses a wrong client secret and a used code, in GitHub's words", async () => {
    const { code } = await signIn("dana");
    const bad = await fetch(`${base()}/login/oauth/access_token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
      body: new URLSearchParams({ client_id: lkClientId(srv.sandbox.publicKey), client_secret: "not-the-key", code, redirect_uri: redirect }),
    });
    expect(await bad.json()).toMatchObject({ error: "incorrect_client_credentials" });
    const again = await fetch(`${base()}/login/oauth/access_token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
      body: new URLSearchParams({ client_id: lkClientId(srv.sandbox.publicKey), client_secret: key(), code, redirect_uri: redirect }),
    });
    expect(await again.json()).toMatchObject({ error: "bad_verification_code" });
    expect(sentences()[0]).toBe("GitHub refused to swap a sign-in code for a token (bad_verification_code)");
    expect(rows()[0]!.attention).toBe(true);
  });

  it("the callback refuses a person who is not in the sandbox", async () => {
    const cb = await fetch(`${base()}/login/oauth/callback`, {
      method: "POST",
      redirect: "manual",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ login: "nobody-here", redirect_uri: redirect, client_id: lkClientId(srv.sandbox.publicKey) }),
    });
    expect(cb.status).toBe(400);
  });
});

describe("GitHub: things that happen from outside (triggers)", () => {
  it("someone opens an issue: the record changes and a signed webhook arrives", async () => {
    srv.core.loadSeed(srv.sandbox.id, "busy-spring-week");
    const rx = await receiver();
    try {
      await gh.rest.repos.createWebhook({ owner: "maple-crew", repo: "web", config: { url: `${rx.url}/t`, secret: "trig", content_type: "json" }, events: ["issues", "push", "issue_comment"] });
      const trigger = githubApp.triggers!.find((t) => t.id === "issue-opened")!;
      expect(trigger.hint(srv.core.withLk(srv.sandbox.id, "github", (lk) => lk))).toMatch(/GitHub \u00b7 maple-crew\//);
      const out = await srv.core.withLkAsync(srv.sandbox.id, "github", async (lk) => trigger.run(lk, { repo: "maple-crew/web", title: "Parking lot gate is stuck", by: "dana" }));
      expect(out.message).toBe("dana opened issue #5 \u201cParking lot gate is stuck\u201d in maple-crew/web. Sent to 1 address.");
      const hit = await waitFor(() => rx.hits.find((h) => h.headers["x-github-event"] === "issues"));
      expect(JSON.parse(hit.body)).toMatchObject({ action: "opened", sender: { login: "dana" }, issue: { number: 5 } });
      expect(hit.headers["x-hub-signature-256"]).toBe(sign("trig", hit.body));
      const issue = await gh.rest.issues.get({ owner: "maple-crew", repo: "web", issue_number: 5 });
      expect(issue.data.user?.login).toBe("dana");
      // and a push
      const push = githubApp.triggers!.find((t) => t.id === "push")!;
      await srv.core.withLkAsync(srv.sandbox.id, "github", async (lk) => push.run(lk, { repo: "maple-crew/web", by: "sam" }));
      const pushed = await waitFor(() => rx.hits.find((h) => h.headers["x-github-event"] === "push"));
      expect(JSON.parse(pushed.body)).toMatchObject({ pusher: { name: "sam" }, ref: "refs/heads/main", created: false, deleted: false, head_commit: { message: "Add a note" }, repository: { full_name: "maple-crew/web" } });
    } finally {
      await rx.close();
    }
  });
});

describe("GitHub: Saved data", () => {
  it("lists repositories, issues and people from the snapshot", () => {
    const doc = srv.core.doc(srv.core.store.getSandbox(srv.sandbox.id)!, srv.core.apps.get("github")!);
    void doc;
    const lk = srv.core.withLk(srv.sandbox.id, "github", (l) => l);
    const groups = githubApp.data!.collections(lk);
    expect(groups.map((g) => g.id)).toEqual(["repos", "issues", "pulls", "hooks", "users"]);
    expect(groups[0]!.records.map((r) => r.primary)).toContain("maple-crew/web");
    expect(groups[1]!.records.some((r) => r.primary.includes("Gate code not working"))).toBe(true);
  });
});
