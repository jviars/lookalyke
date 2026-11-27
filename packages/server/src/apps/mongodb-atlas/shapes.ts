/**
 * Atlas's answer shapes, from its OpenAPI description (github.com/mongodb/openapi, openapi/v2.json), made from what the
 * plugin answers: Group, AtlasOrganization, CloudDatabaseUser, and a cluster in each resource version's shape
 * (LegacyAtlasCluster for 2023-01-01, AdvancedClusterDescription for 2023-02-01, ClusterDescription20240805 for
 * 2024-08-05 and later), each with its `links`, and lists as { links, results, totalCount } paged with `pageNum`,
 * `itemsPerPage` (default 100, at most 500) and `includeCount`.
 */
import { deriveHex } from "../../ids.js";

const iso = (s: unknown) => (typeof s === "string" ? s.replace(/\.\d{3}Z$/, "Z") : s);
const self = (href: string) => [{ href, rel: "self" }];

export function groupView(appUrl: string, g: any) {
  return {
    clusterCount: g.clusterCount ?? 0,
    created: iso(g.created),
    id: g.id,
    links: self(`${appUrl}/api/atlas/v2/groups/${g.id}`),
    name: g.name,
    orgId: g.orgId,
    tags: [],
    withDefaultAlertsSettings: true,
  };
}

export function orgView(appUrl: string, id: string, name: string) {
  return { id, isDeleted: false, links: self(`${appUrl}/api/atlas/v2/orgs/${id}`), name, skipDefaultAlertsSettings: false };
}

export function userView(appUrl: string, u: any, extra: Record<string, any> = {}) {
  const db = u.databaseName ?? "admin";
  return {
    awsIAMType: "NONE",
    databaseName: db,
    ...(extra.description ? { description: extra.description } : {}),
    groupId: u.groupId,
    labels: extra.labels ?? [],
    ldapAuthType: "NONE",
    links: self(`${appUrl}/api/atlas/v2/groups/${u.groupId}/databaseUsers/${encodeURIComponent(db)}/${encodeURIComponent(u.username)}`),
    oidcAuthType: "NONE",
    roles: u.roles ?? [],
    scopes: extra.scopes ?? [],
    username: u.username,
    x509Type: "NONE",
  };
}

/** A cluster as the version asked for shapes it. `c` is the plugin's answer. */
export function clusterView(appUrl: string, c: any, version: string, stateName?: string) {
  const ps = c.providerSettings ?? {};
  const links = self(`${appUrl}/api/atlas/v2/groups/${c.groupId}/clusters/${encodeURIComponent(c.name)}`);
  const major = String(c.mongoDBVersion ?? "8.0");
  const full = /^\d+\.\d+$/.test(major) ? `${major}.4` : major;
  const host = String(c.connectionStrings?.standardSrv ?? `mongodb+srv://${c.name}.emulate.mongodb.net`);
  const state = stateName ?? c.stateName ?? "IDLE";
  const common = {
    backupEnabled: false,
    biConnector: { enabled: false, readPreference: "secondary" },
    clusterType: c.clusterType ?? "REPLICASET",
    connectionStrings: { standard: c.connectionStrings?.standard, standardSrv: host },
    createDate: iso(c.created),
    encryptionAtRestProvider: "NONE",
    groupId: c.groupId,
    id: c.id,
    labels: [],
    links,
    mongoDBMajorVersion: major,
    mongoDBVersion: full,
    name: c.name,
    paused: false,
    pitEnabled: false,
    rootCertType: "ISRGROOTX1",
    stateName: state,
    tags: [],
    terminationProtectionEnabled: false,
    versionReleaseSystem: "LTS",
  };
  if (version === "2023-01-01") {
    return {
      ...common,
      autoScaling: { compute: { enabled: false, scaleDownEnabled: false }, diskGBEnabled: true },
      diskSizeGB: c.diskSizeGB ?? 10,
      mongoURI: c.connectionStrings?.standard?.replace(/^mongodb:\/\//, "mongodb://") ?? c.mongoURI,
      mongoURIUpdated: iso(c.created),
      numShards: 1,
      providerBackupEnabled: false,
      providerSettings: { providerName: ps.providerName ?? "AWS", instanceSizeName: ps.instanceSizeName ?? "M10", regionName: ps.regionName ?? "US_EAST_1" },
      replicationFactor: 3,
      srvAddress: host,
    };
  }
  const zone = deriveHex(`zone:${c.id}`, 24);
  const spec = (withDisk: boolean) => ({
    electableSpecs: { instanceSize: ps.instanceSizeName ?? "M10", nodeCount: 3, ...(withDisk ? { diskSizeGB: c.diskSizeGB ?? 10, diskIOPS: 3000, ebsVolumeType: "STANDARD" } : { diskIOPS: 3000, ebsVolumeType: "STANDARD" }) },
    readOnlySpecs: { instanceSize: ps.instanceSizeName ?? "M10", nodeCount: 0 },
    analyticsSpecs: { instanceSize: ps.instanceSizeName ?? "M10", nodeCount: 0 },
    autoScaling: { compute: { enabled: false, scaleDownEnabled: false }, diskGB: { enabled: true } },
    priority: 7,
    providerName: ps.providerName ?? "AWS",
    regionName: ps.regionName ?? "US_EAST_1",
  });
  if (version === "2023-02-01") {
    return { ...common, diskSizeGB: c.diskSizeGB ?? 10, replicationSpecs: [{ id: deriveHex(`spec:${c.id}`, 24), numShards: 1, regionConfigs: [spec(false)], zoneName: "Zone 1" }] };
  }
  return {
    ...common,
    configServerManagementMode: "ATLAS_MANAGED",
    configServerType: "EMBEDDED",
    diskWarmingMode: "FULLY_WARMED",
    featureCompatibilityVersion: major,
    globalClusterSelfManagedSharding: false,
    redactClientLogData: false,
    replicaSetScalingStrategy: "WORKLOAD_TYPE",
    replicationSpecs: [{ id: deriveHex(`spec:${c.id}`, 24), regionConfigs: [spec(true)], zoneId: zone, zoneName: "Zone 1" }],
  };
}

/** One page of a list, with Atlas's links (self, next, previous) and totalCount unless includeCount=false. */
export function page(appUrl: string, path: string, query: URLSearchParams, all: unknown[]) {
  const per = Math.min(500, Math.max(1, parseInt(query.get("itemsPerPage") ?? "100", 10) || 100));
  const num = Math.max(1, parseInt(query.get("pageNum") ?? "1", 10) || 1);
  const results = all.slice((num - 1) * per, num * per);
  const link = (n: number) => {
    const u = new URL(`${appUrl}${path}`);
    for (const [k, v] of query) if (k !== "pageNum") u.searchParams.set(k, v);
    u.searchParams.set("pageNum", String(n));
    u.searchParams.set("itemsPerPage", String(per));
    return u.toString();
  };
  const links = [{ href: link(num), rel: "self" }];
  if (num * per < all.length) links.push({ href: link(num + 1), rel: "next" });
  if (num > 1) links.push({ href: link(num - 1), rel: "previous" });
  const out: Record<string, unknown> = { links, results };
  if ((query.get("includeCount") ?? "true").toLowerCase() !== "false") out.totalCount = all.length;
  return out;
}
