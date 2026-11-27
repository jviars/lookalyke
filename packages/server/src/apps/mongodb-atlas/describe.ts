/**
 * Plain-English Activity sentences for MongoDB Atlas: "Created the cluster jobs-cluster (M10, AWS US_EAST_1) in
 * maple-ridge-jobs", "Found 3 documents in maple.jobs on jobs-cluster through the Atlas Data API (retired by MongoDB
 * on September 30, 2025)".
 */
import type { Lk } from "../../define-app.js";
import { describer, plural, type DescribeCtx } from "../kit.js";

const items = (lk: Lk<any>, k: string): any[] => lk.state?.emulate?.snapshot?.collections?.[`mongoatlas.${k}`]?.items ?? [];
const project = (c: DescribeCtx) => items(c.lk, "projects").find((p) => p.group_id === c.params.group)?.name ?? `project ${c.params.group}`;
const total = (c: DescribeCtx) => (typeof c.res?.totalCount === "number" ? c.res.totalCount : Array.isArray(c.res?.results) ? c.res.results.length : 0);
const RETIRED = " through the Atlas Data API (retired by MongoDB on September 30, 2025; new code should use a MongoDB driver)";
const ns = (c: DescribeCtx) => `${c.body.database ?? "?"}.${c.body.collection ?? "?"} on ${c.body.dataSource ?? "?"}`;

const dataApi = (action: string, c: DescribeCtx) => {
  const r = c.res ?? {};
  const said: Record<string, string> = {
    find: `Found ${plural(Array.isArray(r.documents) ? r.documents.length : 0, "document")} in ${ns(c)}`,
    findOne: `${r.document ? "Found a document" : "Found no document"} in ${ns(c)}`,
    insertOne: `Inserted a document into ${ns(c)}`,
    insertMany: `Inserted ${plural(Array.isArray(r.insertedIds) ? r.insertedIds.length : 0, "document")} into ${ns(c)}`,
    updateOne: `Updated ${plural(r.modifiedCount ?? 0, "document")} in ${ns(c)}${r.upsertedId ? " (upserted)" : ""}`,
    updateMany: `Updated ${plural(r.modifiedCount ?? 0, "document")} in ${ns(c)}${r.upsertedId ? " (upserted)" : ""}`,
    deleteOne: `Deleted ${plural(r.deletedCount ?? 0, "document")} from ${ns(c)}`,
    deleteMany: `Deleted ${plural(r.deletedCount ?? 0, "document")} from ${ns(c)}`,
    aggregate: `Ran an aggregation on ${ns(c)} (${plural(Array.isArray(r.documents) ? r.documents.length : 0, "result")})`,
  };
  return { title: `Data API ${action} (retired)`, ok: `${said[action] ?? `Ran ${action} on ${ns(c)}`}${RETIRED}`, cant: `run ${action} on ${ns(c)}${RETIRED}` };
};

export const describeAtlas = describer(
  "MongoDB Atlas",
  [
    ["POST /app/:app/endpoint/data/v1/action/:action", (c) => dataApi(c.params.action!, c)],
    ["POST /app/data-api/v1/action/:action", (c) => dataApi(c.params.action!, c)],
    ["GET /api/atlas/v2/orgs", (c) => ({ title: "Organizations", ok: `Listed ${plural(total(c), "Atlas organization")}`, cant: "list organizations" })],
    ["GET /api/atlas/v2/orgs/:org", (c) => ({ title: "Organization", ok: `Read the Atlas organization ${c.res?.name ?? c.params.org}`, cant: `read organization ${c.params.org}` })],
    ["GET /api/atlas/v2/orgs/:org/groups", (c) => ({ title: "Organization projects", ok: `Listed ${plural(total(c), "project")} in the organization`, cant: "list the organization's projects" })],
    ["GET /api/atlas/v2/groups", (c) => ({ title: "Projects", ok: `Listed ${plural(total(c), "Atlas project")}`, cant: "list projects" })],
    ["POST /api/atlas/v2/groups", (c) => ({ title: "Create a project", ok: `Created the Atlas project ${c.res?.name ?? c.body.name}`, cant: `create the Atlas project ${c.body.name ?? ""}`.trim() })],
    ["GET /api/atlas/v2/groups/:group", (c) => ({ title: "Project", ok: `Read the Atlas project ${c.res?.name ?? project(c)}`, cant: `read project ${c.params.group}` })],
    ["DELETE /api/atlas/v2/groups/:group", (c) => ({ title: "Delete a project", ok: `Deleted the Atlas project ${c.params.group}`, cant: `delete project ${project(c)}` })],
    ["GET /api/atlas/v2/groups/:group/clusters", (c) => ({ title: "Clusters", ok: `Listed ${plural(total(c), "cluster")} in ${project(c)}`, cant: "list clusters" })],
    [
      "POST /api/atlas/v2/groups/:group/clusters",
      (c) => {
        const rc = c.res?.replicationSpecs?.[0]?.regionConfigs?.[0];
        const size = rc?.electableSpecs?.instanceSize ?? c.res?.providerSettings?.instanceSizeName;
        const where = rc ? `${rc.providerName} ${rc.regionName}` : c.res?.providerSettings ? `${c.res.providerSettings.providerName} ${c.res.providerSettings.regionName}` : "";
        return { title: "Create a cluster", ok: `Created the cluster ${c.res?.name ?? c.body.name}${size ? ` (${size}, ${where})` : ""} in ${project(c)}`, cant: `create the cluster ${c.body.name ?? ""} in ${project(c)}` };
      },
    ],
    ["GET /api/atlas/v2/groups/:group/clusters/:name", (c) => ({ title: "Cluster", ok: `Read the cluster ${c.params.name} in ${project(c)} (${String(c.res?.stateName ?? "").toLowerCase()})`, cant: `read the cluster ${c.params.name}` })],
    ["PATCH /api/atlas/v2/groups/:group/clusters/:name", (c) => ({ title: "Change a cluster", ok: `Changed the cluster ${c.params.name} in ${project(c)}`, cant: `change the cluster ${c.params.name}` })],
    ["DELETE /api/atlas/v2/groups/:group/clusters/:name", (c) => ({ title: "Delete a cluster", ok: `Deleted the cluster ${c.params.name} from ${project(c)}`, cant: `delete the cluster ${c.params.name}` })],
    ["GET /api/atlas/v2/groups/:group/clusters/:name/databases", (c) => ({ title: "Databases", ok: `Listed ${plural(total(c), "database")} on ${c.params.name}`, cant: `list databases on ${c.params.name}` })],
    ["GET /api/atlas/v2/groups/:group/clusters/:name/databases/:db/collections", (c) => ({ title: "Collections", ok: `Listed ${plural(total(c), "collection")} in ${c.params.db} on ${c.params.name}`, cant: `list collections in ${c.params.db}` })],
    ["GET /api/atlas/v2/groups/:group/databaseUsers", (c) => ({ title: "Database users", ok: `Listed ${plural(total(c), "database user")} in ${project(c)}`, cant: "list database users" })],
    ["POST /api/atlas/v2/groups/:group/databaseUsers", (c) => ({ title: "Create a database user", ok: `Created the database user ${c.body.username} in ${project(c)} (${(c.body.roles ?? []).map((r: any) => `${r.roleName}@${r.databaseName}`).join(", ")})`, cant: `create the database user ${c.body.username ?? ""}`.trim() })],
    ["GET /api/atlas/v2/groups/:group/databaseUsers/:db/:user", (c) => ({ title: "Database user", ok: `Read the database user ${c.params.user} in ${project(c)}`, cant: `read the database user ${c.params.user}` })],
    ["PATCH /api/atlas/v2/groups/:group/databaseUsers/:db/:user", (c) => ({ title: "Change a database user", ok: `Changed the roles of the database user ${c.params.user} in ${project(c)}`, cant: `change the database user ${c.params.user}` })],
    ["DELETE /api/atlas/v2/groups/:group/databaseUsers/:db/:user", (c) => ({ title: "Delete a database user", ok: `Deleted the database user ${c.params.user} from ${project(c)}`, cant: `delete the database user ${c.params.user}` })],
  ],
  (c) => ({ title: `${c.method} ${c.path.split("/").filter(Boolean).slice(-1)[0] ?? ""}`.slice(0, 60), ok: `MongoDB Atlas answered ${c.method} ${c.path}`, cant: `${c.method} ${c.path}` }),
);
