/**
 * Things that happen on AWS without your app asking: another system puts a message on a queue, or a customer's
 * browser drops a file in a bucket. Each one changes the fake's records the way the real call would, so your worker
 * or your app finds it on its next ReceiveMessage or ListObjectsV2.
 */
import crypto from "node:crypto";
import { getAwsStore } from "@emulators/aws";
import type { FakeApp, Lk, Trigger } from "../../define-app.js";
import { currentLk, internalCall, isInternal, quote, type EmulatorParts } from "../kit.js";
import { BUCKETS, QUEUE } from "./seed.js";
import { fmtBytes, PLUGIN_ACCOUNT, png } from "./util.js";

let router: FakeApp | null = null;

const items = (lk: Lk<any>, key: string): any[] => (lk.state as any).emulate?.snapshot?.collections?.[key]?.items ?? [];
const queues = (lk: Lk<any>) => items(lk, "aws.sqs_queues").map((q) => q.queue_name as string);
const buckets = (lk: Lk<any>) => items(lk, "aws.s3_buckets").map((b) => b.bucket_name as string);
const md5 = (b: Buffer | string) => crypto.createHash("md5").update(b).digest("hex");
const notFound = (message: string) => new Response(JSON.stringify({ message }), { status: 404, headers: { "content-type": "application/json" } });

/** Routes only a trigger can reach (an outside request to them is answered as an unknown bucket). */
export function extendTriggers({ app, store }: EmulatorParts) {
  const aws = () => getAwsStore(store);
  app.post("/__lookalyke/sqs-send", async (c: any) => {
    if (!isInternal(currentLk())) return notFound("Not found");
    const { queue, body } = await c.req.json();
    const q = aws().sqsQueues.findOneBy("queue_name", queue);
    if (!q) return notFound(`There is no queue called ${queue}.`);
    const now = Date.now();
    const id = crypto.randomUUID();
    aws().sqsMessages.insert({ queue_name: q.queue_name, message_id: id, receipt_handle: crypto.randomBytes(48).toString("base64url"), body, md5_of_body: md5(body), attributes: { SentTimestamp: String(now), ApproximateReceiveCount: "0", ApproximateFirstReceiveTimestamp: "", SenderId: PLUGIN_ACCOUNT }, message_attributes: {}, visible_after: now + q.delay_seconds * 1000, sent_timestamp: now, receive_count: 0 });
    return c.json({ queue: q.queue_name, messageId: id });
  });
  app.post("/__lookalyke/s3-put", async (c: any) => {
    if (!isInternal(currentLk())) return notFound("Not found");
    const { bucket, key } = await c.req.json();
    if (!aws().s3Buckets.findOneBy("bucket_name", bucket)) return notFound(`There is no bucket called ${bucket}.`);
    const bytes = png(6, 4, [120, 150, 110]);
    const existing = aws().s3Objects.findBy("bucket_name", bucket).find((o) => o.key === key);
    const row = { bucket_name: bucket, key, body_base64: bytes.toString("base64"), content_type: "image/png", content_length: bytes.length, etag: md5(bytes), last_modified: new Date().toISOString(), metadata: { "uploaded-by": "customer" } };
    if (existing) aws().s3Objects.update(existing.id, row);
    else aws().s3Objects.insert(row);
    return c.json({ bucket, key, size: bytes.length });
  });
}

export const awsTriggers = {
  attach(app: FakeApp) {
    router = app;
  },
  list: [
    {
      id: "sqs-message",
      label: "A message arrives on a queue",
      hint: (lk) => `AWS SQS · ${queues(lk).includes(QUEUE) ? QUEUE : (queues(lk)[0] ?? "no queues yet")}`,
      async run(lk, params) {
        const queue = params.queue || (queues(lk).includes(QUEUE) ? QUEUE : queues(lk)[0]);
        if (!queue) throw new Error("There is no queue yet. Create one (CreateQueue) and try again.");
        const body = params.body || JSON.stringify({ type: "job.reminder", job: 1043, customer: "Maple Ridge HOA", at: new Date(Date.now() + 86_400_000).toISOString() });
        const r = await internalCall(router!, lk, "POST", "/__lookalyke/sqs-send", { json: { queue, body } });
        if (r.status !== 200) throw new Error(r.json?.message ?? `SQS answered ${r.status}`);
        return { message: `A message is waiting on ${queue}: ${quote(body)}. Your app gets it with its next ReceiveMessage.` };
      },
    },
    {
      id: "s3-upload",
      label: "A customer uploads a photo",
      hint: (lk) => `AWS S3 · ${buckets(lk).includes(BUCKETS.photos) ? BUCKETS.photos : (buckets(lk)[0] ?? "no buckets yet")}`,
      async run(lk, params) {
        const bucket = params.bucket || (buckets(lk).includes(BUCKETS.photos) ? BUCKETS.photos : buckets(lk)[0]);
        if (!bucket) throw new Error("There is no bucket yet. Create one (CreateBucket) and try again.");
        const key = params.key || `uploads/customer-${new Date().toISOString().slice(0, 19).replace(/[:T]/g, "-")}.png`;
        const r = await internalCall(router!, lk, "POST", "/__lookalyke/s3-put", { json: { bucket, key } });
        if (r.status !== 200) throw new Error(r.json?.message ?? `S3 answered ${r.status}`);
        return { message: `${key} (${fmtBytes(r.json.size)}) is now in ${bucket}, as if a customer's browser had uploaded it.` };
      },
    },
  ] satisfies Trigger<any>[],
};
