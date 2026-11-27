/**
 * A fresh sandbox's Atlas: the Maple Ridge Builders organization, its project maple-ridge-jobs, one M10 cluster
 * (jobs-cluster, AWS us-east-1), a database user for the app (jobs-app, readWrite on maple), and a little data: the
 * `maple.jobs` collection with three jobs, so the data explorer and the Data API have something to show.
 */
import crypto from "node:crypto";
import type { Store } from "@emulators/core";
import { getMongoAtlasStore } from "@emulators/mongoatlas";
import type { Lk } from "../../define-app.js";
import { orgIdFor } from "./shared.js";

const hex24 = () => crypto.randomBytes(12).toString("hex");
const objectId = (t: number) => Math.floor(t / 1000).toString(16).padStart(8, "0") + crypto.randomBytes(8).toString("hex");

export const SEED_PROJECT = "maple-ridge-jobs";
export const SEED_CLUSTER = "jobs-cluster";

export function seedAtlas(store: Store, lk: Lk<any>) {
  const ms = getMongoAtlasStore(store);
  // The plugin's placeholders: Project0, Cluster0, its admin user and its test.items collection.
  for (const k of ["documents", "collections", "databases", "users", "clusters", "projects"] as const) for (const r of ms[k].all()) ms[k].delete(r.id);

  const groupId = hex24();
  ms.projects.insert({ group_id: groupId, name: SEED_PROJECT, org_id: orgIdFor(lk.sandbox.publicKey), cluster_count: 1 });
  const clusterId = hex24();
  ms.clusters.insert({
    cluster_id: clusterId,
    name: SEED_CLUSTER,
    group_id: groupId,
    state: "IDLE",
    mongo_uri: `mongodb+srv://${SEED_CLUSTER}.emulate.mongodb.net`,
    connection_strings: { standard: `mongodb://${SEED_CLUSTER}.emulate.mongodb.net:27017`, standard_srv: `mongodb+srv://${SEED_CLUSTER}.emulate.mongodb.net` },
    provider_settings: { provider_name: "AWS", instance_size_name: "M10", region_name: "US_EAST_1" },
    cluster_type: "REPLICASET",
    disk_size_gb: 10,
    mongodb_version: "8.0",
  });
  ms.users.insert({ user_id: hex24(), username: "jobs-app", group_id: groupId, roles: [{ database_name: "maple", role_name: "readWrite" }] });
  ms.databases.insert({ cluster_id: clusterId, name: "maple" });
  ms.collections.insert({ cluster_id: clusterId, database: "maple", name: "jobs" });
  ms.collections.insert({ cluster_id: clusterId, database: "maple", name: "crews" });
  const now = lk.now();
  const jobs = [
    { title: "Deck rebuild, 14 Orchard Lane", status: "scheduled", crew: "Marcus's crew", quoteCents: 1_240_000, start: "2026-12-02" },
    { title: "Gutter replacement, Maple Ridge HOA", status: "quoted", crew: null, quoteCents: 386_500, start: null },
    { title: "Kitchen cabinets, 9 Birch Court", status: "in_progress", crew: "Priya's crew", quoteCents: 2_980_000, start: "2026-11-18" },
  ];
  jobs.forEach((j, i) => {
    const _id = objectId(now - (3 - i) * 86_400_000);
    ms.documents.insert({ cluster_id: clusterId, database: "maple", collection: "jobs", doc_id: _id, data: { _id, ...j } });
  });
  for (const c of [{ name: "Marcus's crew", lead: "Marcus Oyelaran", size: 4 }, { name: "Priya's crew", lead: "Priya Nandakumar", size: 3 }]) {
    const _id = objectId(now);
    ms.documents.insert({ cluster_id: clusterId, database: "maple", collection: "crews", doc_id: _id, data: { _id, ...c } });
  }
}
