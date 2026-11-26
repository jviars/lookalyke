import { Vercel } from "@vercel/sdk";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import vercelApp from "../../src/apps/vercel/index.js";
import { dropEmulators } from "../../src/emulate-adapter.js";
import { receiver, startTestServer, waitFor } from "../helpers.js";
import type { RunningServer } from "../../src/index.js";

let srv: RunningServer;
let vercel: Vercel;
const base = () => `${srv.url}/vercel`;
const key = () => srv.sandbox.secretKey;
const rows = () => srv.core.activity(srv.sandbox.id, { appId: "vercel" });
const sentences = () => rows().map((r) => r.sentence);
const sha1 = (secret: string, body: string) => crypto.createHmac("sha1", secret).update(body).digest("hex");
const call = (p: string, init: RequestInit & { json?: unknown; token?: string } = {}) => {
  const headers = new Headers(init.headers);
  headers.set("authorization", `Bearer ${init.token ?? key()}`);
  if (init.json !== undefined) headers.set("content-type", "application/json");
  return fetch(`${base()}${p}`, { ...init, headers, body: init.json !== undefined ? JSON.stringify(init.json) : init.body });
};
const jcall = async (p: string, init: Parameters<typeof call>[1] = {}) => {
  const r = await call(p, init);
  const text = await r.text();
  return { status: r.status, json: text ? JSON.parse(text) : null };
};

/** Webhooks outlive a test (they live in the sandbox) and their receivers do not: delete them so nothing retries into a closed port. */
async function clearHooks() {
  const all = await jcall("/v1/webhooks");
  for (const h of all.json ?? []) await call(`/v1/webhooks/${h.id}`, { method: "DELETE" });
  srv.core.store.setWebhookTarget(srv.sandbox.id, "vercel", null);
}

beforeAll(async () => {
  srv = await startTestServer({ apps: ["vercel"] });
  vercel = new Vercel({ bearerToken: key(), serverURL: base() });
});
afterEach(async () => {
  await clearHooks();
});
afterAll(async () => {
  await waitFor(() => srv.core.store.listDeliveries(srv.sandbox.id, { limit: 500 }).every((d) => d.state !== "pending"), 3000).catch(() => {});
  await srv.stop();
});

describe("Vercel: keys and reads", () => {
  it("@vercel/sdk reads the signed-in user with the sandbox's key as its bearer token", async () => {
    const me = await vercel.user.getAuthUser();
    expect((me as any).user.username).toBe("admin");
    expect(sentences()).toContain("Looked up the signed-in Vercel user admin");
    expect(rows()[0]!.title).toBe("Signed-in user");
  });
});

describe("Vercel: writes", () => {
  it("creates a project and deploys it to production, and says so in plain words", async () => {
    const project = await vercel.projects.createProject({ requestBody: { name: "maple-web", framework: "nextjs" } });
    expect(project.name).toBe("maple-web");
    const dep = await vercel.deployments.createDeployment({ requestBody: { name: "maple-web", project: "maple-web", target: "production" } });
    expect(dep.readyState).toBe("READY");
    expect((dep as any).url).toMatch(/^maple-web-[\w-]+\./);
    const preview = await vercel.deployments.createDeployment({ requestBody: { name: "maple-web", project: "maple-web" } });
    expect(preview.target ?? null).toBeNull();
    const list = await vercel.deployments.getDeployments({ app: "maple-web" });
    expect(list.deployments).toHaveLength(2);
    const got = await vercel.projects.getProject({ idOrName: "maple-web" });
    expect(got.latestDeployments?.length).toBe(2);
    const s = sentences();
    expect(s).toContain("Created Vercel project maple-web");
    expect(s).toContain("Deployed maple-web to production on Vercel");
    expect(s).toContain("Deployed maple-web as a preview on Vercel");
    expect(s).toContain("Listed 2 deployments of maple-web on Vercel");
    expect(rows().find((r) => r.sentence === "Deployed maple-web to production on Vercel")!.title).toBe("Deploy to production");
  });

  it("adds an environment variable and a domain", async () => {
    await vercel.projects.createProjectEnv({ idOrName: "maple-web", requestBody: { key: "REMINDERS", value: "on", type: "plain", target: ["production"] } as any });
    const envs = await vercel.projects.filterProjectEnvs({ idOrName: "maple-web" });
    expect((envs as any).envs.map((e: any) => e.key)).toContain("REMINDERS");
    await vercel.projects.addProjectDomain({ idOrName: "maple-web", requestBody: { name: "maple-ridge.example.com" } });
    expect(sentences()).toContain("Added environment variable REMINDERS to Vercel project maple-web");
    expect(sentences()).toContain("Added domain maple-ridge.example.com to Vercel project maple-web");
    expect(sentences()).toContain("Listed 1 environment variable of Vercel project maple-web");
  });

  it("a duplicate project is Vercel's 409, in Vercel's shape", async () => {
    const r = await jcall("/v11/projects", { method: "POST", json: { name: "maple-web" } });
    expect(r.status).toBe(409);
    expect(r.json).toEqual({ error: { code: "project_already_exists", message: "A project with this name already exists" } });
    expect(sentences()[0]).toBe("Couldn't create project maple-web: A project with this name already exists (Vercel answered 409)");
  });
});

describe("Vercel: errors", () => {
  it("a wrong token is refused in Vercel's shape", async () => {
    const r = await jcall("/v2/user", { token: "lk_secret_deadbeefdeadbeef" });
    expect(r.status).toBe(401);
    expect(r.json).toEqual({ error: { code: "not_authenticated", message: expect.stringContaining("Invalid API key"), invalidToken: true } });
    const bad = new Vercel({ bearerToken: "nope", serverURL: base() });
    await expect(bad.user.getAuthUser()).rejects.toMatchObject({ statusCode: 401 });
  });

  it("no token at all is refused the same way", async () => {
    const r = await fetch(`${base()}/v2/user`);
    expect(r.status).toBe(401);
    expect(((await r.json()) as any).error.code).toBe("not_authenticated");
  });

  it("a path the fake does not have answers Vercel's not_found shape", async () => {
    const r = await jcall("/v99/nothing-here");
    expect(r.status).toBe(404);
    expect(r.json).toEqual({ error: { code: "not_found", message: "Not Found" } });
  });

  it("Break things: Errors answers the chosen status in Vercel's shape", async () => {
    srv.core.setBehavior(srv.sandbox.id, "vercel", { mode: "errors", errorStatus: 500 });
    try {
      const r = await jcall("/v2/user");
      expect(r.status).toBe(500);
      expect(r.json).toEqual({ error: { code: "internal_server_error", message: expect.stringContaining("Break things") } });
      srv.core.setBehavior(srv.sandbox.id, "vercel", { mode: "errors", errorStatus: 429 });
      const limited = await jcall("/v2/user");
      expect(limited.status).toBe(429);
      expect(limited.json.error.code).toBe("rate_limited");
    } finally {
      srv.core.setBehavior(srv.sandbox.id, "vercel", { mode: "normal" });
    }
    expect((await call("/v2/user")).status).toBe(200);
  });
});

describe("Vercel: records survive a rebuild", () => {
  it("a project and its deployments are still there after the emulator is dropped and rebuilt", async () => {
    await vercel.projects.createProject({ requestBody: { name: "keep-me" } });
    await vercel.deployments.createDeployment({ requestBody: { name: "keep-me", project: "keep-me", target: "production" } });
    dropEmulators(srv.sandbox.id);
    const p = await vercel.projects.getProject({ idOrName: "keep-me" });
    expect(p.name).toBe("keep-me");
    const deps = await vercel.deployments.getDeployments({ app: "keep-me" });
    expect(deps.deployments).toHaveLength(1);
  });

  it("and across a real restart of the server (same data folder), webhooks included", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lk-vercel-"));
    const first = await startTestServer({ memory: false, dataDir: dir, apps: ["vercel"] });
    const k = first.sandbox.secretKey;
    const h = { authorization: `Bearer ${k}`, "content-type": "application/json" };
    await fetch(`${first.url}/vercel/v11/projects`, { method: "POST", headers: h, body: JSON.stringify({ name: "survivor" }) });
    const hook = (await (await fetch(`${first.url}/vercel/v1/webhooks`, { method: "POST", headers: h, body: JSON.stringify({ url: "http://127.0.0.1:9/never", events: ["deployment.created"] }) })).json()) as any;
    await first.stop();
    dropEmulators(first.sandbox.id); // a new process has no emulators in memory: everything comes back from the saved snapshot
    const second = await startTestServer({ memory: false, dataDir: dir, apps: ["vercel"] });
    try {
      const r = await fetch(`${second.url}/vercel/v9/projects/survivor`, { headers: { authorization: `Bearer ${k}` } });
      expect(r.status).toBe(200);
      const hooks = (await (await fetch(`${second.url}/vercel/v1/webhooks`, { headers: { authorization: `Bearer ${k}` } })).json()) as any[];
      expect(hooks.map((x) => x.id)).toEqual([hook.id]);
    } finally {
      await second.stop();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("the snapshot never holds the sandbox's key", () => {
    expect(JSON.stringify(srv.core.store.loadDoc(srv.sandbox.id, "vercel"))).not.toContain(key());
  });
});

describe("Vercel: webhooks", () => {
  const make = (url: string, events: string[], extra: Record<string, unknown> = {}) => jcall("/v1/webhooks", { method: "POST", json: { url, events, ...extra } });

  it("a webhook created through the API gets signed deployment events, with Vercel's header", async () => {
    const rx = await receiver();
    try {
      const made = await make(`${rx.url}/vercel`, ["deployment.created", "deployment.succeeded"]);
      expect(made.status).toBe(200);
      expect(made.json).toMatchObject({ id: expect.stringMatching(/^account_hook_/), secret: expect.any(String), url: `${rx.url}/vercel`, events: ["deployment.created", "deployment.succeeded"], projectIds: [], ownerId: expect.any(String) });
      const secret = made.json.secret as string;
      // the secret is shown once: reading the hook back does not repeat it
      const back = await jcall(`/v1/webhooks/${made.json.id}`);
      expect(back.json.secret).toBeUndefined();
      expect((await jcall("/v1/webhooks")).json.map((h: any) => h.id)).toEqual([made.json.id]);
      expect(sentences()).toContain(`Created a Vercel webhook for 2 events sending to ${rx.host}`);

      await vercel.deployments.createDeployment({ requestBody: { name: "maple-web", project: "maple-web", target: "production" } });
      await waitFor(() => rx.hits.length >= 2);
      const types = rx.hits.map((h) => JSON.parse(h.body).type).sort();
      expect(types).toEqual(["deployment.created", "deployment.succeeded"]);
      const hit = rx.hits.find((h) => JSON.parse(h.body).type === "deployment.succeeded")!;
      expect(hit.headers["x-vercel-signature"]).toBe(sha1(secret, hit.body));
      const body = JSON.parse(hit.body);
      expect(body).toMatchObject({ id: expect.any(String), type: "deployment.succeeded", createdAt: expect.any(Number), payload: { name: "maple-web", target: "production", deployment: { id: expect.stringMatching(/^dpl_/), name: "maple-web", url: expect.stringMatching(/^maple-web-/) }, project: { id: expect.stringMatching(/^prj_/) }, regions: ["iad1"] } });
      // a hook did not ask for `deployment.ready`, so it did not get it
      expect(types).not.toContain("deployment.ready");
      await waitFor(() => srv.core.activity(srv.sandbox.id).find((e) => e.kind === "webhook" && e.sentence.startsWith("Sent Vercel deployment.succeeded for maple-web (production)") && e.sentence.includes("It answered 200")));
    } finally {
      await rx.close();
    }
  });

  it("refuses events Vercel does not have, and addresses that are not addresses", async () => {
    const bad = await make("https://example.com/hook", ["deployment.exploded"]);
    expect(bad.status).toBe(400);
    expect(bad.json.error.code).toBe("bad_request");
    expect(bad.json.error.message).toContain("`events[0]`");
    const noUrl = await make("not a url", ["deployment.created"]);
    expect(noUrl.status).toBe(400);
    expect((await make("https://example.com/hook", [])).status).toBe(400);
  });

  it("can be limited to some projects, and deleted", async () => {
    const rx = await receiver();
    try {
      const projects = (await jcall("/v10/projects")).json.projects;
      const maple = projects.find((p: any) => p.name === "maple-web");
      const keep = projects.find((p: any) => p.name === "keep-me");
      const made = await make(`${rx.url}/only`, ["deployment.created"], { projectIds: [keep.id] });
      await vercel.deployments.createDeployment({ requestBody: { name: "maple-web", project: maple.id } });
      await new Promise((r) => setTimeout(r, 150));
      expect(rx.hits).toHaveLength(0);
      await vercel.deployments.createDeployment({ requestBody: { name: "keep-me", project: keep.id } });
      await waitFor(() => rx.hits[0]);
      expect(JSON.parse(rx.hits[0]!.body).payload.project.id).toBe(keep.id);
      const del = await call(`/v1/webhooks/${made.json.id}`, { method: "DELETE" });
      expect(del.status).toBe(204);
      expect((await jcall(`/v1/webhooks/${made.json.id}`)).status).toBe(404);
      expect(sentences()).toContain(`Deleted Vercel webhook ${made.json.id}`);
    } finally {
      await rx.close();
    }
  });

  it("hooks survive a rebuild, and project events are sent too", async () => {
    const rx = await receiver();
    try {
      const made = await make(`${rx.url}/project`, ["project.created", "project.removed", "domain.created"]);
      dropEmulators(srv.sandbox.id);
      await vercel.projects.createProject({ requestBody: { name: "hooked-project" } });
      const created = await waitFor(() => rx.hits.find((h) => JSON.parse(h.body).type === "project.created"));
      expect(created.headers["x-vercel-signature"]).toBe(sha1(made.json.secret, created.body));
      expect(JSON.parse(created.body).payload.project.name).toBe("hooked-project");
      await vercel.projects.addProjectDomain({ idOrName: "hooked-project", requestBody: { name: "hooked.example.com" } });
      await waitFor(() => rx.hits.find((h) => JSON.parse(h.body).type === "domain.created"));
      await vercel.projects.deleteProject({ idOrName: "hooked-project" });
      const removed = await waitFor(() => rx.hits.find((h) => JSON.parse(h.body).type === "project.removed"));
      expect(JSON.parse(removed.body).payload.project.id).toBe("hooked-project");
    } finally {
      await rx.close();
    }
  });

  it("the sandbox's own webhook address gets every event too, signed with its secret", async () => {
    const rx = await receiver();
    try {
      srv.core.store.setWebhookTarget(srv.sandbox.id, "vercel", `${rx.url}/sandbox`);
      await vercel.deployments.createDeployment({ requestBody: { name: "keep-me", project: "keep-me", target: "production" } });
      const hit = await waitFor(() => rx.hits.find((h) => JSON.parse(h.body).type === "deployment.ready"));
      expect(hit.headers["x-vercel-signature"]).toBe(sha1(srv.core.store.webhookConfig(srv.sandbox.id, "vercel").secret, hit.body));
    } finally {
      await rx.close();
    }
  });

  it("signs exactly like Vercel (the app's own sign function)", () => {
    const out = vercelApp.sign!({ secret: "k", url: "http://x", body: '{"a":1}', payload: {}, contentType: "application/json", event: "deployment.created", deliveryId: "whd_1", timestamp: 1 });
    expect(out["x-vercel-signature"]).toBe(sha1("k", '{"a":1}'));
  });
});

describe("Vercel: the Busy spring week data", () => {
  it("has maple-web with environment variables and deployments, and a team", async () => {
    srv.core.loadSeed(srv.sandbox.id, "busy-spring-week");
    const projects: any = await vercel.projects.getProjects({});
    expect(projects.projects.map((p: any) => p.name).sort()).toEqual(["crew-api", "maple-web"]);
    const web = await vercel.projects.getProject({ idOrName: "maple-web" });
    expect(web.framework).toBe("nextjs");
    expect(web.targets?.production?.id).toMatch(/^dpl_/);
    const envs = await vercel.projects.filterProjectEnvs({ idOrName: "maple-web" });
    expect((envs as any).envs.map((e: any) => e.key).sort()).toEqual(["DATABASE_URL", "NEXT_PUBLIC_SITE_URL", "REMINDER_TEXTS_ENABLED"]);
    const deps = await vercel.deployments.getDeployments({ app: "maple-web" });
    expect(deps.deployments).toHaveLength(3);
    expect(deps.deployments.filter((d) => d.target === "production")).toHaveLength(2);
    const teams = await jcall("/v2/teams");
    expect(teams.json.teams.map((t: any) => t.slug)).toContain("maple-crew");
    expect((await jcall("/v10/projects?teamId=" + teams.json.teams[0].id)).json.projects.map((p: any) => p.name)).toEqual(["maple-marketing"]);
  });
});

describe("Vercel: things that happen from outside (triggers) and Saved data", () => {
  it("a deployment finishes, then one fails: records change and signed events arrive", async () => {
    const rx = await receiver();
    try {
      const made = await jcall("/v1/webhooks", { method: "POST", json: { url: `${rx.url}/t`, events: ["deployment.created", "deployment.succeeded", "deployment.error"] } });
      const ok = vercelApp.triggers!.find((t) => t.id === "deployment-ready")!;
      const out = await srv.core.withLkAsync(srv.sandbox.id, "vercel", async (lk) => ok.run(lk, { project: "maple-web" }));
      expect(out.message).toMatch(/^maple-web was deployed to production \(maple-web-[\w-]+\.vercel\.app\)\. Sent to 2 addresses\.$/);
      await waitFor(() => rx.hits.find((h) => JSON.parse(h.body).type === "deployment.succeeded"));
      const bad = vercelApp.triggers!.find((t) => t.id === "deployment-failed")!;
      const failed = await srv.core.withLkAsync(srv.sandbox.id, "vercel", async (lk) => bad.run(lk, { project: "maple-web", target: "preview" }));
      expect(failed.message).toBe("A preview deployment of maple-web failed to build. Sent to 2 addresses.");
      const err = await waitFor(() => rx.hits.find((h) => JSON.parse(h.body).type === "deployment.error"));
      expect(err.headers["x-vercel-signature"]).toBe(sha1(made.json.secret, err.body));
      const deps = await vercel.deployments.getDeployments({ app: "maple-web" });
      expect(deps.deployments.map((d) => d.state)).toContain("ERROR");
      // the internal route is not reachable from outside
      expect((await call("/__lookalyke/deployments", { method: "POST", json: { project: "maple-web" } })).status).toBe(404);
    } finally {
      await rx.close();
    }
  });

  it("lists projects, deployments and variables from the snapshot", () => {
    const lk = srv.core.withLk(srv.sandbox.id, "vercel", (l) => l);
    const groups = vercelApp.data!.collections(lk);
    expect(groups.map((g) => g.id)).toEqual(["projects", "deployments", "env", "domains", "users"]);
    expect(groups[0]!.records.map((r) => r.primary)).toContain("maple-web");
    expect(groups[1]!.records.some((r) => r.tone === "error")).toBe(true);
  });
});
