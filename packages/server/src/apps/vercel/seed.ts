/**
 * What a fresh Vercel sandbox holds.
 *
 * The plugin's default seed makes one account, `admin`, which the sandbox's token acts as. The "busy-spring-week" seed
 * adds a teammate, the maple-crew team, projects (maple-web with environment variables, crew-api, maple-marketing on
 * the team) and a few deployments, so lists and "latest deployment" have something to show.
 */
import type { Store } from "@emulators/core";
import { getVercelStore, seedFromConfig, type VercelDeployment } from "@emulators/vercel";
import { randomBase62 } from "../../ids.js";

/** The account the sandbox's token acts as: the plugin's own default user. */
export const DEFAULT_USER = { login: "admin", id: 1, scopes: ["*"] };

const uid = (prefix: string) => `${prefix}_${randomBase62(20)}`;
const hostOf = (baseUrl: string) => {
  try {
    const u = new URL(baseUrl);
    if (u.hostname && u.hostname !== "localhost" && u.hostname !== "127.0.0.1") return u.hostname;
  } catch {
    /* fall through */
  }
  return "vercel.app";
};

export interface NewDeployment {
  project: string;
  target?: "production" | "preview" | "staging";
  state?: VercelDeployment["state"];
  by?: string;
  /** How long ago it was made, so lists have an order. */
  minutesAgo?: number;
  message?: string;
  branch?: string;
  errorMessage?: string;
}

/**
 * Add a deployment the way the plugin's `POST /v13/deployments` does (the deployment, its alias, a build, its log, and
 * the project's latest-deployment references). Returns it, or null if there is no such project.
 */
export function addDeployment(store: Store, baseUrl: string, o: NewDeployment): VercelDeployment | null {
  const vs = getVercelStore(store);
  const project = vs.projects.findOneBy("name", o.project);
  const creator = vs.users.findOneBy("username", o.by ?? "admin") ?? vs.users.all()[0];
  if (!project || !creator) return null;
  const id = uid("dpl");
  const url = `${o.project}-${id.slice(4, 12).toLowerCase()}.${hostOf(baseUrl)}`;
  const at = Date.now() - (o.minutesAgo ?? 0) * 60_000;
  const state = o.state ?? "READY";
  const target = o.target ?? "preview";
  const dep = vs.deployments.insert({
    uid: id,
    name: o.project,
    url,
    projectId: project.uid,
    source: o.message ? "git" : "cli",
    target,
    readyState: state,
    readySubstate: null,
    state,
    creatorId: creator.uid,
    inspectorUrl: `${baseUrl.replace(/\/$/, "")}/deployments/${id}`,
    meta: o.message ? { githubCommitMessage: o.message, githubCommitRef: o.branch ?? "main" } : {},
    gitSource: o.message ? { type: "github", ref: o.branch ?? "main", sha: randomBase62(40).toLowerCase(), repoId: "1", org: "maple-crew", repo: o.project, message: o.message, authorName: creator.name ?? creator.username, commitAuthorName: creator.name ?? creator.username } : null,
    buildingAt: at,
    readyAt: state === "READY" ? at + 1000 : null,
    canceledAt: state === "CANCELED" ? at : null,
    errorCode: state === "ERROR" ? "BUILD_FAILED" : null,
    errorMessage: state === "ERROR" ? (o.errorMessage ?? "Command \"npm run build\" exited with 1") : null,
    regions: ["iad1"],
    functions: null,
    routes: null,
    plan: "hobby",
    aliasAssigned: state === "READY",
    aliasError: null,
    bootedAt: state === "READY" ? at + 1000 : null,
  });
  vs.deployments.update(dep.id, { created_at: new Date(at).toISOString() } as any);
  vs.deploymentAliases.insert({ uid: uid("als"), alias: url, deploymentId: id, projectId: project.uid });
  if (target === "production") vs.deploymentAliases.insert({ uid: uid("als"), alias: `${o.project}.${hostOf(baseUrl)}`, deploymentId: id, projectId: project.uid });
  vs.builds.insert({ uid: uid("bld"), deploymentId: id, entrypoint: "api/index.ts", readyState: state === "READY" ? "READY" : "ERROR", output: [], readyStateAt: at, fingerprint: uid("fgp") });
  const lines = state === "ERROR" ? [["created", "Deployment created"], ["building", "Building"], ["error", o.errorMessage ?? "Build failed"]] : [["created", "Deployment created"], ["building", "Building"], ["ready", "Deployment ready"]];
  lines.forEach(([type, text], i) => vs.deploymentEvents.insert({ deploymentId: id, type: type!, payload: { text: text! }, date: at, serial: String(i + 1) }));
  // the project's latest-deployment references, as the plugin keeps them
  const fresh = vs.projects.get(project.id)!;
  const entry = { id, url, state, createdAt: at };
  const key = target === "production" ? "production" : target === "staging" ? "staging" : "preview";
  vs.projects.update(project.id, { latestDeployments: [entry, ...fresh.latestDeployments.filter((d) => d.id !== id)], targets: { ...fresh.targets, [key]: entry } });
  return vs.deployments.get(dep.id)!;
}

export function busySpringWeek(store: Store, baseUrl: string) {
  seedFromConfig(store, baseUrl, {
    users: [{ username: "dana", email: "dana@example.com", name: "Dana Whitfield" }],
    teams: [{ slug: "maple-crew", name: "Maple Crew", description: "Lawn, snow and gutters for Maple Ridge." }],
    projects: [
      {
        name: "maple-web",
        framework: "nextjs",
        nodeVersion: "20.x",
        envVars: [
          { key: "DATABASE_URL", value: "postgres://maple:secret@db.example.internal/maple", type: "encrypted", target: ["production", "preview"] },
          { key: "NEXT_PUBLIC_SITE_URL", value: "https://maple-ridge.example.com", type: "plain", target: ["production", "preview", "development"] },
          { key: "REMINDER_TEXTS_ENABLED", value: "true", type: "plain", target: ["production"] },
        ],
      },
      { name: "crew-api", framework: null as any, nodeVersion: "20.x" },
      { name: "maple-marketing", team: "maple-crew", framework: "astro" },
    ],
  });
  addDeployment(store, baseUrl, { project: "maple-web", target: "production", minutesAgo: 60 * 24 * 3, message: "Move reminder texts to the new queue", branch: "main" });
  addDeployment(store, baseUrl, { project: "maple-web", target: "production", minutesAgo: 60 * 26, message: "Fix the gate code on the job page", branch: "main", by: "dana" });
  addDeployment(store, baseUrl, { project: "maple-web", target: "preview", minutesAgo: 120, message: "Reschedule link in reminder texts", branch: "feature/reschedule-link" });
  addDeployment(store, baseUrl, { project: "crew-api", target: "production", minutesAgo: 60 * 30 });
}
