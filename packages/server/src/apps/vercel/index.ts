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

/**
 * The plugin writes `null` for what a record doesn't have. Vercel's API description gives these fields no null (a
 * project with no Git repository has no `link` at all), so they are left out instead.
 */
function dropNulls<T extends Record<string, unknown>>(o: T, keys: string[]): T {
  const out: Record<string, unknown> = { ...o };
  for (const k of keys) if (out[k] === null) delete out[k];
  return out as T;
}
const PROJECT_NO_NULL = ["link", "tier", "webAnalytics", "speedInsights", "oidcTokenConfig", "autoAssignCustomDomainsUpdatedBy"];
const DEPLOYMENT_NO_NULL = ["gitSource", "errorCode", "canceledAt", "readySubstate"];
const ENV_NO_NULL = ["gitBranch"];
const fillEnv = (e: any) => (e && typeof e === "object" ? dropNulls({ securityIssues: [], ...e }, ENV_NO_NULL) : e);

/** Fields real Vercel always sends that the plugin leaves out, and that Vercel's own SDK refuses a project without. */
function fillProject(p: any): any {
  if (!p || typeof p !== "object" || typeof p.name !== "string" || typeof p.accountId !== "string") return p;
  return dropNulls(
    {
      alias: [],
      defaultResourceConfig: RESOURCE_CONFIG,
      resourceConfig: RESOURCE_CONFIG,
      deploymentExpiration: { expirationDays: 180, expirationDaysProduction: 365, expirationDaysCanceled: 30, expirationDaysErrored: 30 },
      ...p,
      // The plugin files a project under its plan ("hobby"); Vercel's `tier` is only ever "critical" or "priority".
      tier: p.tier === "critical" || p.tier === "priority" ? p.tier : null,
      // A project that never chose a region runs its functions in Vercel's default one.
      serverlessFunctionRegion: p.serverlessFunctionRegion ?? "iad1",
      env: Array.isArray(p.env) ? p.env.map(fillEnv) : [],
      latestDeployments: Array.isArray(p.latestDeployments) ? p.latestDeployments.map((r: any) => fillRef(r, p.name)) : p.latestDeployments,
      targets: p.targets && typeof p.targets === "object" ? Object.fromEntries(Object.entries(p.targets).map(([k, v]) => [k, fillRef(v, p.name)])) : p.targets,
    },
    PROJECT_NO_NULL,
  );
}

/**
 * A project's latest-deployment entries carry the fields Vercel lists them with: the project's name, the deployment's
 * host name without the domain, where it was made, and whether it is private. `creator` may be null there.
 */
function fillRef(r: any, projectName: string): any {
  if (!r || typeof r !== "object" || typeof r.id !== "string") return r;
  return { plan: "hobby", type: "LAMBDAS", readyState: r.state, name: projectName, private: true, createdIn: "iad1", creator: null, deploymentHostname: String(r.url ?? "").split(".")[0], ...r };
}

/**
 * A team as Vercel answers it in full (`limited: false`): its deployment-protection default for new projects
 * (Standard Protection when none was saved), where its directory sync comes from, and a `membership` that says when
 * the caller joined (`created` and `createdAt`, the same instant).
 */
function fillTeam(t: any): any {
  if (!t || typeof t !== "object" || typeof t.id !== "string" || typeof t.slug !== "string") return t;
  const out = { limited: false, directorySyncSource: "none", defaultDeploymentProtection: { passwordProtection: null, ssoProtection: { deploymentType: "prod_deployment_urls_and_all_previews" } }, ...t };
  if (!t.membership || typeof t.membership !== "object") return out;
  const joined = t.membership.createdAt ?? t.membership.created ?? t.createdAt ?? t.created;
  return typeof joined === "number" ? { ...out, membership: { created: joined, createdAt: joined, ...t.membership } } : out;
}

/** A row of GET /v6|v7/deployments: Vercel lists each with `createdAt` (the same instant as `created`) and an `inspectorUrl`. */
function fillListed(d: any): any {
  if (!d || typeof d !== "object" || typeof d.uid !== "string") return d;
  return { createdAt: d.created, inspectorUrl: null, ...(d.target === "preview" ? { ...d, target: null } : d) };
}

/** Same for a deployment (`status`, `build`, `env`, `projectSettings`); a preview deployment has `target: null`, as on Vercel. */
function fillDeployment(d: any): any {
  if (!d || typeof d !== "object" || typeof d.readyState !== "string" || typeof d.url !== "string") return d;
  const start = d.buildingAt ?? d.createdAt;
  const end = d.readyAt ?? undefined;
  if (d.target === "preview") d = { ...d, target: null };
  return dropNulls({ status: d.readyState, duration: { startTime: start, ...(end ? { endTime: end, timeToReady: end - start } : {}) }, build: { env: [] }, env: [], projectSettings: {}, public: false, ownerId: d.creator?.uid ?? null, isInSystemBuildsQueue: false, isInConcurrentBuildsQueue: false, buildSkipped: false, version: 2, createdIn: d.regions?.[0] ?? "iad1", ...d }, DEPLOYMENT_NO_NULL);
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
        // Vercel lists each deployment with `id` (the same as `uid`), the account that owns it (`ownerId`), and its `team`.
        // A personal account's deployments name the account itself, as its Hobby team.
        // (emulate's router gives a middleware no answer to change, so this asks the plugin's own list and fills that in.)
        const inner = new WeakSet<Request>();
        const owned = async (c: any, next: () => Promise<void>) => {
          if (c.req.method !== "GET" || inner.has(c.req.raw)) return next();
          const req = new Request(c.req.raw.url, { headers: c.req.raw.headers });
          inner.add(req);
          const res: Response = await parts.app.fetch(req);
          const j: any = res.status === 200 ? await res.clone().json().catch(() => null) : null;
          if (!Array.isArray(j?.deployments)) return res;
          j.deployments = j.deployments.map((d: any) => {
            const owner = vs.projects.findOneBy("uid", d.projectId)?.accountId;
            const team = owner ? vs.teams.findOneBy("uid", owner) : undefined;
            const user = owner && !team ? vs.users.findOneBy("uid", owner) : undefined;
            const scope = team ? { id: team.uid, name: team.name, slug: team.slug, avatar: team.avatar } : user ? { id: user.uid, name: user.name ?? user.username, slug: user.username, avatar: user.avatar } : null;
            return { id: d.uid, ...(owner ? { ownerId: owner } : {}), ...(scope ? { team: dropNulls(scope, ["avatar"]) } : {}), ...d };
          });
          return withResponseBody(res, JSON.stringify(j));
        };
        parts.app.use("/v6/deployments", owned);
        parts.app.use("/v7/deployments", owned);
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
  const userRoute = path === "/v2/user";
  const teamRoute = /^\/v2\/teams(\/[^/]+)?$/.test(path);
  if (!projectRoute && !deploymentRoute && !deploymentList && !envRoute && !userRoute && !teamRoute) return res;
  let j: any;
  try {
    j = JSON.parse(await res.clone().text());
  } catch {
    return res;
  }
  if (projectRoute) j = Array.isArray(j?.projects) ? { ...j, projects: j.projects.map(fillProject) } : fillProject(j);
  else if (deploymentList) j = Array.isArray(j?.deployments) ? { ...j, deployments: j.deployments.map(fillListed) } : j;
  // Vercel's user always says whether a paid-plan trial is on offer.
  else if (userRoute) j = j?.user && typeof j.user === "object" ? { ...j, user: { hasTrialAvailable: false, ...j.user } } : j;
  else if (teamRoute) j = Array.isArray(j?.teams) ? { ...j, teams: j.teams.map(fillTeam) } : fillTeam(j);
  else if (envRoute && method === "POST" && Array.isArray(j?.envs)) {
    // Creating variables answers 201 with { created, failed } (one object for one variable, a list for several).
    const made = j.envs.map(fillEnv);
    return new Response(JSON.stringify({ created: made.length === 1 ? made[0] : made, failed: [] }), { status: 201, headers: res.headers });
  } else if (envRoute) j = Array.isArray(j?.envs) ? { ...j, envs: j.envs.map(fillEnv) } : j;
  else j = fillDeployment(j);
  return withResponseBody(res, JSON.stringify(j));
}
