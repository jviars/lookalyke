import vercelPlugin, { getVercelStore } from "@emulators/vercel";
import { defineApp, json, type Lk } from "../../define-app.js";
import { emulateState } from "../../emulate-adapter.js";
import { currentLk, dataPanel, isInternal, mountPlugin, withResponseBody } from "../kit.js";
import { describeVercel } from "./describe.js";
import { deploymentPayload, emitFor, emitVercel, extendWebhookApi, signVercel, VERCEL_EVENTS, type VercelHook } from "./hooks.js";
import { addDeployment, busySpringWeek, DEFAULT_USER } from "./seed.js";
import { vercelTriggers } from "./triggers.js";

const state = () => ({ ...emulateState(), seed: null as string | null, hooks: [] as VercelHook[] });
export type VercelState = ReturnType<typeof state>;

const CODES: Record<number, string> = { 400: "bad_request", 401: "not_authenticated", 403: "forbidden", 404: "not_found", 409: "conflict", 429: "rate_limited" };
const codeFor = (status: number) => CODES[status] ?? (status >= 500 ? "internal_server_error" : "bad_request");

const RESOURCE_CONFIG = { fluid: false, functionDefaultTimeout: 10, functionDefaultMemoryType: "standard", functionZeroConfigFailover: false, elasticConcurrencyEnabled: false, buildMachineType: "standard", functionDefaultRegions: ["iad1"] };

/** Fields real Vercel always sends that the plugin leaves out, and that Vercel's own SDK refuses a project without. */
function fillProject(p: any): any {
  if (!p || typeof p !== "object" || typeof p.name !== "string" || typeof p.accountId !== "string") return p;
  return {
    alias: [],
    defaultResourceConfig: RESOURCE_CONFIG,
    resourceConfig: RESOURCE_CONFIG,
    deploymentExpiration: { expirationDays: 180, expirationDaysProduction: 365, expirationDaysCanceled: 30, expirationDaysErrored: 30 },
    env: [],
    ...p,
    tier: p.tier === "critical" || p.tier === "priority" ? p.tier : null,
    latestDeployments: Array.isArray(p.latestDeployments) ? p.latestDeployments.map(fillRef) : p.latestDeployments,
    targets: p.targets && typeof p.targets === "object" ? Object.fromEntries(Object.entries(p.targets).map(([k, v]) => [k, fillRef(v)])) : p.targets,
  };
}

/** A project's latest-deployment entries carry the fields Vercel lists them with. */
function fillRef(r: any): any {
  return r && typeof r === "object" && typeof r.id === "string" ? { plan: "hobby", type: "LAMBDAS", readyState: r.state, ...r } : r;
}

/** Same for a deployment (`status`, `build`, `env`, `projectSettings`); a preview deployment has `target: null`, as on Vercel. */
function fillDeployment(d: any): any {
  if (!d || typeof d !== "object" || typeof d.readyState !== "string" || typeof d.url !== "string") return d;
  const start = d.buildingAt ?? d.createdAt;
  const end = d.readyAt ?? undefined;
  if (d.target === "preview") d = { ...d, target: null };
  return { status: d.readyState, duration: { startTime: start, ...(end ? { endTime: end, timeToReady: end - start } : {}) }, build: { env: [] }, env: [], projectSettings: {}, public: false, ownerId: d.creator?.uid ?? null, isInSystemBuildsQueue: false, createdIn: d.regions?.[0] ?? "iad1", ...d };
}

/**
 * Vercel: users and teams, projects, deployments (they go READY at once), domains, environment variables, API keys,
 * Blob, and webhooks, answered by emulate's Vercel plugin and kept per sandbox. Use `@vercel/sdk` with
 * `serverURL: "<address>/vercel"` and the sandbox's key as the `bearerToken`.
 *
 * What Lookalyke adds: webhooks (`POST /v1/webhooks` and the events a deployment, project or domain makes, signed with
 * `x-vercel-signature`), and the "busy-spring-week" data with deployments.
 */
export default defineApp<VercelState>({
  id: "vercel",
  name: "Vercel",
  path: "/vercel",
  category: "Domains and hosting",
  auth: [{ kind: "bearer" }],
  error: (status, message) => json({ error: { code: codeFor(status), message, ...(status === 401 ? { invalidToken: true } : {}) } }, status),
  state,
  sign: signVercel,
  describe: describeVercel,
  events: VERCEL_EVENTS.slice(0, 11),
  routes(app) {
    mountPlugin(app, {
      plugin: vercelPlugin,
      rateLimit: false,
      user: DEFAULT_USER,
      seed: (store, baseUrl, lk: Lk<VercelState>) => {
        if (lk.state.seed === "busy-spring-week") busySpringWeek(store, baseUrl);
      },
      extend: (parts) => {
        extendWebhookApi(parts);
        const vs = getVercelStore(parts.store);
        // Reachable only from inside (a trigger): add a deployment in a given state and send its events.
        parts.app.post("/__lookalyke/deployments", async (c: any) => {
          const lk = currentLk();
          if (!isInternal(lk)) return c.json({ error: { code: "not_found", message: "Not found" } }, 404);
          const body = await c.req.json();
          const dep = addDeployment(parts.store, parts.baseUrl, { project: body.project, target: body.target, state: body.state, message: body.message, minutesAgo: 0 });
          if (!dep) return c.json({ error: { code: "not_found", message: "Project not found" } }, 404);
          const creator = vs.users.findOneBy("uid", dep.creatorId);
          const view = { ...dep, id: dep.uid, creator: creator ? { uid: creator.uid } : null };
          const about = `${dep.name} (${dep.target ?? "preview"})`;
          const p = deploymentPayload(lk!, view);
          emitVercel(lk!, "deployment.created", dep.projectId, p, about);
          if (dep.state === "READY") {
            emitVercel(lk!, "deployment.succeeded", dep.projectId, p, about);
            emitVercel(lk!, "deployment.ready", dep.projectId, p, about);
          } else if (dep.state === "ERROR") emitVercel(lk!, "deployment.error", dep.projectId, p, about);
          return c.json({ id: dep.uid, name: dep.name, url: dep.url, state: dep.state });
        });
      },
      around: async (req, lk, run) => {
        const url = new URL(req.url);
        const res = await run(req);
        // Vercel's error body is { error: { code, message } }; the plugin's own "no such route" is not.
        if (res.status >= 400 && (res.headers.get("content-type") ?? "").includes("json")) {
          try {
            const j = JSON.parse(await res.clone().text());
            if (j && typeof j.message === "string" && !j.error) return withResponseBody(res, JSON.stringify({ error: { code: codeFor(res.status), message: j.message } }));
          } catch {
            /* leave it */
          }
          return res;
        }
        if (res.status >= 200 && res.status < 300 && req.method !== "GET" && !url.pathname.startsWith("/__lookalyke/")) emitFor(lk, req.method, url.pathname, url.searchParams, await res.clone().text());
        return fillShapes(res, req.method, url.pathname);
      },
    });
    vercelTriggers.attach(app);
  },
  seeds: {
    "busy-spring-week": (lk) => {
      lk.state.seed = "busy-spring-week";
    },
  },
  triggers: vercelTriggers.list,
  data: dataPanel([
    {
      id: "projects",
      label: "Projects",
      key: "vercel.projects",
      map: (p) => ({ primary: p.name, secondary: p.framework ?? "no framework", meta: p.latestDeployments?.[0] ? `latest: ${String(p.latestDeployments[0].state).toLowerCase()}` : "no deployments" }),
    },
    {
      id: "deployments",
      label: "Deployments",
      key: "vercel.deployments",
      map: (d) => ({ id: d.uid, primary: `${d.name} \u00b7 ${d.target ?? "preview"}`, secondary: d.url, meta: String(d.state).toLowerCase(), tone: d.state === "READY" ? "ok" : d.state === "ERROR" ? "error" : "muted" }),
    },
    { id: "env", label: "Environment variables", key: "vercel.env_vars", map: (e, all) => ({ id: e.uid, primary: e.key, secondary: all("vercel.projects").find((p) => p.uid === e.projectId)?.name ?? "", meta: (e.target ?? []).join(", ") }) },
    { id: "domains", label: "Domains", key: "vercel.domains", map: (d) => ({ id: d.uid, primary: d.name, secondary: d.verified ? "verified" : "not verified", meta: "", tone: d.verified ? "ok" : "warn" }) },
    { id: "users", label: "People", key: "vercel.users", map: (u) => ({ id: u.uid, primary: u.username, secondary: u.name ?? "", meta: u.email }) },
  ]),
  notes: [
    "The sandbox's secret key is the Vercel token for the account `admin` (`Authorization: Bearer <key>`); use `serverURL: <address>/vercel` with @vercel/sdk. Deployments are READY the moment they are created.",
    "Webhooks: `POST /v1/webhooks` with a url and events, and Vercel's own header `x-vercel-signature` (hex HMAC-SHA1 of the raw body, keyed with the hook's secret). Events: deployment.created, deployment.succeeded, deployment.ready, deployment.canceled, deployment.error (from the trigger), project.created, project.removed, domain.created.",
    "Not covered: Sign in with Vercel / integration OAuth, builds that really run, team invitations by email, log drains.",
  ],
});

async function fillShapes(res: Response, method: string, path: string): Promise<Response> {
  if (res.status !== 200 || !(res.headers.get("content-type") ?? "").includes("json")) return res;
  const projectRoute = /^\/(v\d+)\/projects(\/[^/]+)?$/.test(path);
  const deploymentRoute = /^\/v13\/deployments(\/[^/]+)?$/.test(path);
  const deploymentList = /^\/v(6|7)\/deployments$/.test(path);
  const envRoute = /^\/v10\/projects\/[^/]+\/env$/.test(path);
  if (!projectRoute && !deploymentRoute && !deploymentList && !envRoute) return res;
  let j: any;
  try {
    j = JSON.parse(await res.clone().text());
  } catch {
    return res;
  }
  if (projectRoute) j = Array.isArray(j?.projects) ? { ...j, projects: j.projects.map(fillProject) } : fillProject(j);
  else if (deploymentList) j = Array.isArray(j?.deployments) ? { ...j, deployments: j.deployments.map((d: any) => (d?.target === "preview" ? { ...d, target: null } : d)) } : j;
  else if (envRoute && method === "POST" && Array.isArray(j?.envs)) {
    // Creating variables answers 201 with { created, failed } (one object for one variable, a list for several).
    const made = j.envs.map((e: any) => ({ securityIssues: [], ...e }));
    return new Response(JSON.stringify({ created: made.length === 1 ? made[0] : made, failed: [] }), { status: 201, headers: res.headers });
  } else if (envRoute) j = Array.isArray(j?.envs) ? { ...j, envs: j.envs.map((e: any) => ({ securityIssues: [], ...e })) } : j;
  else j = fillDeployment(j);
  return withResponseBody(res, JSON.stringify(j));
}
