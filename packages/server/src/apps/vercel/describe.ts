/**
 * Plain-English Activity sentences for Vercel: "Deployed maple-web to production on Vercel".
 */
import { describer, plural, quote, type DescribeCtx } from "../kit.js";

const count = (c: DescribeCtx, key: string) => (Array.isArray(c.res?.[key]) ? c.res[key].length : Array.isArray(c.res) ? c.res.length : 0);
const proj = (c: DescribeCtx) => c.res?.name ?? c.params.idOrName ?? c.params.projectId;
const host = (u: unknown) => {
  try {
    return new URL(String(u)).host;
  } catch {
    return String(u ?? "an address");
  }
};

export const describeVercel = describer(
  "Vercel",
  [
    /* ----- account ----- */
    ["GET /v2/user", (c) => ({ title: "Signed-in user", ok: `Looked up the signed-in Vercel user ${c.res?.user?.username ?? c.res?.username ?? c.actor ?? ""}`.trim(), cant: "look up the signed-in user" })],
    ["PATCH /v2/user", (c) => ({ title: "Update user", ok: `Updated the Vercel profile of ${c.res?.user?.username ?? c.actor ?? "the signed-in user"}`, cant: "update the profile" })],
    ["GET /v2/teams", (c) => ({ title: "List teams", ok: `Listed ${plural(count(c, "teams"), "Vercel team")}`, cant: "list teams" })],
    ["GET /v2/teams/:teamId", (c) => ({ title: "Read team", ok: `Read Vercel team ${c.res?.slug ?? c.params.teamId}`, cant: `read team ${c.params.teamId}` })],
    ["POST /v2/teams", (c) => ({ title: "Create team", ok: `Created Vercel team ${c.res?.slug ?? c.body.slug ?? ""}`.trim(), cant: "create a team" })],

    /* ----- projects ----- */
    ["POST /v11/projects", (c) => ({ title: "Create project", ok: `Created Vercel project ${c.res?.name ?? c.body.name}`, cant: `create project ${c.body.name ?? ""}`.trim() })],
    ["GET /v10/projects", (c) => ({ title: "List projects", ok: `Listed ${plural(count(c, "projects"), "Vercel project")}`, cant: "list projects" })],
    ["GET /v9/projects/:idOrName", (c) => ({ title: "Read project", ok: `Read Vercel project ${proj(c)}`, cant: `read project ${c.params.idOrName}` })],
    ["PATCH /v9/projects/:idOrName", (c) => ({ title: "Update project", ok: `Updated Vercel project ${proj(c)}`, cant: `update project ${c.params.idOrName}` })],
    ["DELETE /v9/projects/:idOrName", (c) => ({ title: "Delete project", ok: `Deleted Vercel project ${c.params.idOrName}`, cant: `delete project ${c.params.idOrName}` })],

    /* ----- deployments ----- */
    [
      "POST /v13/deployments",
      (c) => {
        const name = c.res?.name ?? c.body.name;
        const target = c.res?.target ?? c.body.target;
        const where = target === "production" ? "to production" : target === "staging" ? "to staging" : "as a preview";
        return { title: target === "production" ? "Deploy to production" : "Deploy", ok: `Deployed ${name} ${where} on Vercel`, cant: `deploy ${c.body.name ?? "a project"} on Vercel` };
      },
    ],
    ["GET /v13/deployments/:idOrUrl", (c) => ({ title: "Read deployment", ok: `Read the ${c.res?.target === "production" ? "production" : "preview"} deployment of ${c.res?.name ?? "a project"} (${c.res?.readyState ?? c.res?.state ?? "unknown"})`, cant: `read deployment ${c.params.idOrUrl}` })],
    ["GET /v6/deployments", (c) => ({ title: "List deployments", ok: `Listed ${plural(count(c, "deployments"), "deployment")}${c.query.get("app") ? ` of ${c.query.get("app")}` : ""} on Vercel`, cant: "list deployments" })],
    ["GET /v7/deployments", (c) => ({ title: "List deployments", ok: `Listed ${plural(count(c, "deployments"), "deployment")}${c.query.get("app") ? ` of ${c.query.get("app")}` : ""} on Vercel`, cant: "list deployments" })],
    ["DELETE /v13/deployments/:id", (c) => ({ title: "Delete deployment", ok: `Deleted deployment ${c.params.id} on Vercel`, cant: `delete deployment ${c.params.id}` })],
    ["PATCH /v12/deployments/:id/cancel", (c) => ({ title: "Cancel deployment", ok: `Canceled the deployment of ${c.res?.name ?? c.params.id} on Vercel`, cant: `cancel deployment ${c.params.id}` })],
    ["GET /v3/deployments/:idOrUrl/events", (c) => ({ title: "Read build log", ok: `Read the build log of deployment ${c.params.idOrUrl}`, cant: "read a build log" })],
    ["GET /v6/deployments/:id/files", (c) => ({ title: "List files", ok: `Listed the files of deployment ${c.params.id}`, cant: "list deployment files" })],
    ["GET /v2/deployments/:id/aliases", (c) => ({ title: "List aliases", ok: `Listed the aliases of deployment ${c.params.id}`, cant: "list aliases" })],
    ["POST /v2/files", () => ({ title: "Upload file", ok: "Uploaded a file for a Vercel deployment", cant: "upload a file" })],

    /* ----- domains and environment variables ----- */
    ["POST /v10/projects/:idOrName/domains", (c) => ({ title: "Add domain", ok: `Added domain ${c.res?.name ?? c.body.name} to Vercel project ${c.params.idOrName}`, cant: `add a domain to ${c.params.idOrName}` })],
    ["GET /v9/projects/:idOrName/domains", (c) => ({ title: "List domains", ok: `Listed ${plural(count(c, "domains"), "domain")} of Vercel project ${c.params.idOrName}`, cant: `list domains of ${c.params.idOrName}` })],
    ["POST /v9/projects/:idOrName/domains/:domain/verify", (c) => ({ title: "Verify domain", ok: `${c.res?.verified ? "Verified" : "Checked"} domain ${c.params.domain} on Vercel${c.res?.verified ? "" : ": not verified yet"}`, cant: `verify domain ${c.params.domain}` })],
    ["DELETE /v9/projects/:idOrName/domains/:domain", (c) => ({ title: "Remove domain", ok: `Removed domain ${c.params.domain} from Vercel project ${c.params.idOrName}`, cant: `remove domain ${c.params.domain}` })],
    ["GET /v10/projects/:idOrName/env", (c) => ({ title: "List env vars", ok: `Listed ${plural(count(c, "envs"), "environment variable")} of Vercel project ${c.params.idOrName}`, cant: `list environment variables of ${c.params.idOrName}` })],
    [
      "POST /v10/projects/:idOrName/env",
      (c) => {
        const keys = Array.isArray(c.body) ? c.body.map((e: any) => e?.key) : [c.body.key];
        return { title: "Add env var", ok: `Added environment variable${keys.length > 1 ? "s" : ""} ${keys.filter(Boolean).join(", ") || "?"} to Vercel project ${c.params.idOrName}`, cant: `add an environment variable to ${c.params.idOrName}` };
      },
    ],
    ["PATCH /v9/projects/:idOrName/env/:id", (c) => ({ title: "Update env var", ok: `Updated environment variable ${c.res?.key ?? c.params.id} of Vercel project ${c.params.idOrName}`, cant: "update an environment variable" })],
    ["DELETE /v9/projects/:idOrName/env/:id", (c) => ({ title: "Remove env var", ok: `Removed environment variable ${c.res?.key ?? c.params.id} from Vercel project ${c.params.idOrName}`, cant: "remove an environment variable" })],

    /* ----- webhooks ----- */
    ["POST /v1/webhooks", (c) => ({ title: "Create webhook", ok: `Created a Vercel webhook for ${plural((c.res?.events ?? c.body.events ?? []).length, "event")} sending to ${host(c.res?.url ?? c.body.url)}`, cant: "create a webhook" })],
    ["GET /v1/webhooks", (c) => ({ title: "List webhooks", ok: `Listed ${plural(Array.isArray(c.res) ? c.res.length : 0, "Vercel webhook")}`, cant: "list webhooks" })],
    ["GET /v1/webhooks/:id", (c) => ({ title: "Read webhook", ok: `Read Vercel webhook ${c.params.id}`, cant: `read webhook ${c.params.id}` })],
    ["DELETE /v1/webhooks/:id", (c) => ({ title: "Delete webhook", ok: `Deleted Vercel webhook ${c.params.id}`, cant: `delete webhook ${c.params.id}` })],

    /* ----- keys and blobs ----- */
    ["POST /v1/api-keys", (c) => ({ title: "Create API key", ok: `Created a Vercel API key ${quote(c.res?.name ?? c.body.name, 40)}`, cant: "create an API key" })],
    ["GET /v1/api-keys", (c) => ({ title: "List API keys", ok: `Listed ${plural(count(c, "apiKeys"), "Vercel API key")}`, cant: "list API keys" })],
    ["PUT /api/blob", () => ({ title: "Upload blob", ok: "Uploaded a file to Vercel Blob", cant: "upload to Vercel Blob" })],
    ["GET /api/blob", () => ({ title: "List blobs", ok: "Listed files in Vercel Blob", cant: "list Vercel Blob files" })],
  ],
  (c) => ({ title: `${c.method === "GET" ? "Read" : "Call"} ${c.path.split("/").filter(Boolean).slice(0, 2).join("/")}`.slice(0, 50), ok: `${c.method === "GET" ? "Read" : "Called"} Vercel's ${c.path}`, cant: `${c.method === "GET" ? "read" : "change"} ${c.path}` }),
);
