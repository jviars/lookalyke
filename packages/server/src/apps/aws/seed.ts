/**
 * What a fresh AWS sandbox holds.
 *
 * The plugin's own default seed makes a bucket, a queue, an IAM user `admin` with AWS's documentation example key pair,
 * a KMS key aliased `alias/emulate-default`, and a Cognito user pool, app client and identity pool with fixed ids.
 * Lookalyke keeps the pool, client and identity pool but gives them the sandbox's own ids (see cognito.ts), and swaps
 * the rest for a small contracting business's setup:
 *
 *   S3       maple-ridge-job-photos, maple-ridge-documents
 *   SQS      job-reminders
 *   IAM      lookalyke (the user the sandbox's keys act as), roles photo-uploader and signed-in-crew
 *   KMS      a key aliased alias/maple-ridge-documents
 *   Cognito  the "Maple Ridge crew" user pool with Dana Whitfield (dana / MapleRidge1!)
 *
 * The "busy-spring-week" seed adds job photos, estimates, reminders waiting on the queue and two more crew members.
 */
import { getAwsStore, getCognitoStore, seedFromConfig } from "@emulators/aws";
import type { Store } from "@emulators/core";
import crypto from "node:crypto";
import type { Lk } from "../../define-app.js";
import { ensureIds } from "./cognito.js";
import { PLUGIN_ACCOUNT, png, REGION } from "./util.js";

/** The IAM user the sandbox's own keys sign as (GetCallerIdentity names it). */
export const KEY_USER = { login: "lookalyke", id: 1, scopes: ["*"] };
export const PASSWORD = "MapleRidge1!";
export const BUCKETS = { photos: "maple-ridge-job-photos", documents: "maple-ridge-documents" };
export const QUEUE = "job-reminders";
export const KMS_ALIAS = "alias/maple-ridge-documents";

const TRUST_COGNITO = JSON.stringify({ Version: "2012-10-17", Statement: [{ Effect: "Allow", Principal: { Federated: "cognito-identity.amazonaws.com" }, Action: "sts:AssumeRoleWithWebIdentity" }] });
const TRUST_ACCOUNT = JSON.stringify({ Version: "2012-10-17", Statement: [{ Effect: "Allow", Principal: { AWS: `arn:aws:iam::${PLUGIN_ACCOUNT}:root` }, Action: "sts:AssumeRole" }] });

export function baseSeed(store: Store, baseUrl: string, lk: Lk<any>) {
  const aws = getAwsStore(store);
  // Out with the plugin's placeholders.
  for (const b of aws.s3Buckets.findBy("bucket_name", "emulate-default")) aws.s3Buckets.delete(b.id);
  for (const q of aws.sqsQueues.findBy("queue_name", "emulate-default-queue")) aws.sqsQueues.delete(q.id);
  for (const u of aws.iamUsers.findBy("user_name", "admin")) aws.iamUsers.delete(u.id);
  for (const a of aws.kmsAliases.findBy("alias_name", "alias/emulate-default")) {
    for (const k of aws.kmsKeys.findBy("key_id", a.target_key_id)) aws.kmsKeys.delete(k.id);
    aws.kmsAliases.delete(a.id);
  }
  ensureIds(store, lk);
  const cs = getCognitoStore(store);
  for (const p of cs.pools.all()) cs.pools.update(p.id, { name: "Maple Ridge crew" });
  for (const c of cs.clients.all()) cs.clients.update(c.id, { client_name: "Maple Ridge app", redirect_uris: ["http://localhost:3000/callback"] } as any);
  for (const p of cs.identityPools.all()) cs.identityPools.update(p.id, { name: "Maple Ridge crew" });
  const pool = cs.pools.all()[0]!.pool_id;

  seedFromConfig(store, baseUrl, {
    region: REGION,
    s3: { buckets: [{ name: BUCKETS.photos }, { name: BUCKETS.documents }] },
    sqs: { queues: [{ name: QUEUE }] },
    iam: {
      users: [{ user_name: KEY_USER.login }],
      roles: [
        { role_name: "photo-uploader", description: "Lets the job app put photos in maple-ridge-job-photos.", assume_role_policy: TRUST_ACCOUNT },
        { role_name: "signed-in-crew", description: "What a crew member signed in through Cognito may do.", assume_role_policy: TRUST_COGNITO },
      ],
    },
    kms: { keys: [{ description: "Maple Ridge signed estimates and contracts", aliases: [KMS_ALIAS] }] },
    cognito: {
      user_pools: [{ id: pool, name: "Maple Ridge crew", users: [{ username: "dana", password: PASSWORD, attributes: { email: "dana@example.com", email_verified: "true", name: "Dana Whitfield" } }] }],
    },
  });
}

const md5 = (b: Buffer | string) => crypto.createHash("md5").update(b).digest("hex");

function putObject(store: Store, bucket: string, key: string, body: Buffer, contentType: string, daysAgo: number, metadata: Record<string, string> = {}) {
  getAwsStore(store).s3Objects.insert({ bucket_name: bucket, key, body_base64: body.toString("base64"), content_type: contentType, content_length: body.length, etag: md5(body), last_modified: new Date(Date.now() - daysAgo * 86_400_000).toISOString(), metadata });
}

export function busySpringWeek(store: Store, baseUrl: string) {
  putObject(store, BUCKETS.photos, "jobs/1043/before-gutters.png", png(4, 3, [96, 110, 92]), "image/png", 3, { job: "1043", crew: "dana" });
  putObject(store, BUCKETS.photos, "jobs/1043/after-gutters.png", png(4, 3, [140, 170, 120]), "image/png", 3, { job: "1043", crew: "dana" });
  putObject(store, BUCKETS.photos, "jobs/1051/storm-damage.png", png(4, 3, [80, 80, 90]), "image/png", 1, { job: "1051", crew: "marcus" });
  putObject(store, BUCKETS.documents, "estimates/1043-maple-ridge-hoa.txt", Buffer.from("Estimate #1043 for Maple Ridge HOA\nGutter cleaning, 14 units: $1,240.00\nValid for 30 days.\n"), "text/plain", 5);
  putObject(store, BUCKETS.documents, "estimates/1051-oak-street.txt", Buffer.from("Estimate #1051 for 22 Oak Street\nStorm cleanup and fence repair: $860.00\n"), "text/plain", 1);

  const aws = getAwsStore(store);
  const now = Date.now();
  const reminders = ["Reminder: gutter cleaning at Maple Ridge HOA tomorrow, 8:00 AM", "Reminder: fence repair at 22 Oak Street on Thursday, 1:00 PM", "Reminder: spring cleanup at 9 Birch Lane on Friday, 9:30 AM"];
  reminders.forEach((body, i) => {
    const sent = now - (reminders.length - i) * 3_600_000;
    aws.sqsMessages.insert({
      queue_name: QUEUE,
      message_id: crypto.randomUUID(),
      receipt_handle: crypto.randomBytes(48).toString("base64url"),
      body,
      md5_of_body: md5(body),
      attributes: { SentTimestamp: String(sent), ApproximateReceiveCount: "0", ApproximateFirstReceiveTimestamp: "", SenderId: PLUGIN_ACCOUNT },
      message_attributes: { job: { DataType: "String", StringValue: String(1043 + i * 4) } },
      visible_after: sent,
      sent_timestamp: sent,
      receive_count: 0,
    });
  });

  const cs = getCognitoStore(store);
  const pool = cs.pools.all()[0]?.pool_id;
  if (pool)
    seedFromConfig(store, baseUrl, {
      cognito: {
        user_pools: [
          {
            id: pool,
            name: "Maple Ridge crew",
            users: [
              { username: "marcus", password: PASSWORD, attributes: { email: "marcus@example.com", email_verified: "true", name: "Marcus Bell" } },
              { username: "priya", password: PASSWORD, status: "UNCONFIRMED", attributes: { email: "priya@example.com", email_verified: "false", name: "Priya Shah" } },
            ],
          },
        ],
      },
    });
}
