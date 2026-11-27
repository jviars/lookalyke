/**
 * Something that happens at Atlas without your app asking: a cluster alert opens. Atlas sends alert notifications to a
 * project's webhook integration as the Alerts resource's body, with `X-MMS-Event` naming the alert's state and
 * `X-MMS-Signature` the base64 HMAC-SHA1 of the body (mongodb.com/docs/atlas/tutorial/webhook-integration).
 */
import crypto from "node:crypto";
import type { FakeApp, Lk, Trigger } from "../../define-app.js";
import { plural } from "../kit.js";

const items = (lk: Lk<any>, k: string): any[] => lk.state?.emulate?.snapshot?.collections?.[`mongoatlas.${k}`]?.items ?? [];
const stamp = (ms: number) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");

export const atlasTriggers = {
  attach(_app: FakeApp) {},
  list: [
    {
      id: "cluster-alert",
      label: "A cluster alert fires",
      hint: (lk) => `MongoDB Atlas · ${items(lk, "clusters")[0]?.name ?? "no clusters yet"} · disk space`,
      run(lk, params) {
        const clusters = items(lk, "clusters");
        const cluster = params.cluster ? clusters.find((c) => c.name === params.cluster) : clusters[0];
        if (!cluster) throw new Error(params.cluster ? `There is no cluster ${params.cluster} in this sandbox.` : "There is no cluster yet. Create one and try again.");
        const projectName = items(lk, "projects").find((p) => p.group_id === cluster.group_id)?.name ?? "";
        const used = Number(params.percent ?? 95.2);
        const now = stamp(lk.now());
        const payload = {
          id: crypto.randomBytes(12).toString("hex"),
          groupId: cluster.group_id,
          alertConfigId: crypto.randomBytes(12).toString("hex"),
          eventTypeName: "OUTSIDE_METRIC_THRESHOLD",
          status: "OPEN",
          created: now,
          updated: now,
          lastNotified: now,
          clusterName: cluster.name,
          hostnameAndPort: `${cluster.name}-shard-00-00.emulate.mongodb.net:27017`,
          replicaSetName: `atlas-${cluster.cluster_id.slice(0, 6)}-shard-0`,
          metricName: "DISK_PARTITION_SPACE_USED_DATA",
          currentValue: { number: used, units: "RAW" },
          humanReadable: `Disk space used on data partition is ${used}%. Project: ${projectName} Organization: ${lk.state.orgName ?? "Maple Ridge Builders"}`,
          links: [{ href: `${lk.appUrl}/api/atlas/v2/groups/${cluster.group_id}/alerts`, rel: "self" }],
        };
        const sent = lk.emit({ type: "alert.open", payload, headers: { "x-mms-event": "alert.open" }, sentence: `Atlas sent an alert: disk space on ${cluster.name} is at ${used}%` });
        return { message: `An alert opened for ${cluster.name}: disk space used is ${used}%.${sent.length ? ` Sent to ${plural(sent.length, "address", "addresses")}.` : " Nothing was sent: no address is set in Webhooks."}` };
      },
    },
  ] satisfies Trigger<any>[],
};
