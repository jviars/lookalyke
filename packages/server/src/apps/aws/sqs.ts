/**
 * SQS on top of emulate's plugin. The plugin answers CreateQueue, ListQueues, GetQueueUrl, GetQueueAttributes,
 * SendMessage, ReceiveMessage, DeleteMessage, PurgeQueue and DeleteQueue in both the AWS JSON 1.0 protocol (what the AWS
 * SDKs send since 2023: `X-Amz-Target: AmazonSQS.<Action>`) and the older Query protocol. Lookalyke adds, for the JSON
 * protocol:
 *
 *   - a queue URL is found by its queue name, whatever address it carries (the plugin compares the whole URL, so one
 *     saved before a port change, or the real `https://sqs.us-east-1.amazonaws.com/<account>/<name>` form, would miss);
 *   - SendMessageBatch, DeleteMessageBatch, ChangeMessageVisibility and ChangeMessageVisibilityBatch, each entry run
 *     through the plugin's own single-message action;
 *   - ReceiveMessage gives back the message attributes asked for (`MessageAttributeNames`, with MD5OfMessageAttributes
 *     computed the way SQS documents it) and only the system attributes asked for (`MessageSystemAttributeNames`).
 *   - (outside, in index.ts) `WaitTimeSeconds` long polling: an empty answer waits for a message, up to 20 seconds.
 */
import crypto from "node:crypto";
import { getAwsStore } from "@emulators/aws";
import type { EmulatorParts } from "../kit.js";
import { INNER } from "./s3.js";
import { PLUGIN_ACCOUNT } from "./util.js";

const jsonHeaders = (extra: Record<string, string> = {}) => ({ "content-type": "application/x-amz-json-1.0", "x-amzn-requestid": crypto.randomUUID(), ...extra });
const sqsErr = (code: string, message: string, queryCode = code) => new Response(JSON.stringify({ __type: code, message }), { status: 400, headers: jsonHeaders({ "x-amzn-query-error": `${queryCode};Sender` }) });

/**
 * MD5 of message attributes as SQS computes it: for each attribute in name order, the name, the data type (each as a
 * 4-byte big-endian length then UTF-8 bytes), one byte for the transport type (1 string, 2 binary), then the value
 * (length-prefixed the same way).
 */
export function md5OfAttributes(attrs: Record<string, { DataType: string; StringValue?: string; BinaryValue?: string }>): string {
  const parts: Buffer[] = [];
  const lp = (b: Buffer) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(b.length);
    parts.push(len, b);
  };
  for (const name of Object.keys(attrs).sort()) {
    const a = attrs[name]!;
    lp(Buffer.from(name, "utf8"));
    lp(Buffer.from(a.DataType, "utf8"));
    if (a.BinaryValue !== undefined) {
      parts.push(Buffer.from([2]));
      lp(Buffer.from(a.BinaryValue, "base64"));
    } else {
      parts.push(Buffer.from([1]));
      lp(Buffer.from(a.StringValue ?? "", "utf8"));
    }
  }
  return crypto.createHash("md5").update(Buffer.concat(parts)).digest("hex");
}

export function extendSqs({ app, store }: EmulatorParts) {
  const aws = () => getAwsStore(store);
  /** The stored URL of the queue a URL names (by its last path segment), if that queue is here. */
  const resolve = (u: unknown): string | undefined => {
    if (typeof u !== "string") return undefined;
    try {
      const segs = new URL(u).pathname.split("/").filter(Boolean);
      const name = segs.at(-1);
      const acct = segs.at(-2);
      if (!name || (acct && /^\d{12}$/.test(acct) && acct !== PLUGIN_ACCOUNT)) return undefined;
      return aws().sqsQueues.findOneBy("queue_name", name)?.queue_url;
    } catch {
      return undefined;
    }
  };

  app.use("*", async (c: any, next: () => Promise<void>) => {
    const req: Request = c.req.raw;
    const path = new URL(req.url).pathname;
    if (req.method !== "POST" || req.headers.get(INNER) || !(path === "/sqs" || path.startsWith("/sqs/"))) return next();
    if (!/application\/x-amz-json-1\.0/i.test(req.headers.get("content-type") ?? "")) return next();
    const op = (req.headers.get("x-amz-target") ?? "").replace(/^AmazonSQS\./, "");
    let input: any;
    try {
      input = JSON.parse((await req.clone().text()) || "{}");
    } catch {
      return next();
    }
    if (!input || typeof input !== "object") return next();
    if (input.QueueUrl !== undefined) input.QueueUrl = resolve(input.QueueUrl) ?? input.QueueUrl;
    const call = async (action: string, body: unknown) => {
      const h = new Headers(req.headers);
      h.delete("content-length");
      h.set("x-amz-target", `AmazonSQS.${action}`);
      h.set(INNER, "1");
      const res: Response = await app.fetch(new Request(req.url, { method: "POST", headers: h, body: JSON.stringify(body) }));
      const text = await res.text();
      let j: any = null;
      try {
        j = text ? JSON.parse(text) : {};
      } catch {
        /* not JSON */
      }
      return { status: res.status, json: j, res: new Response(text, { status: res.status, headers: res.headers }) };
    };
    const queue = () => (typeof input.QueueUrl === "string" ? aws().sqsQueues.findOneBy("queue_url", input.QueueUrl) : undefined);
    const noQueue = () => sqsErr("QueueDoesNotExist", "The specified queue does not exist.", "AWS.SimpleQueueService.NonExistentQueue");
    const entries = (): any[] => (Array.isArray(input.Entries) ? input.Entries : []);
    const batchCheck = () => {
      const list = entries();
      if (!list.length) return sqsErr("EmptyBatchRequest", "There should be at least one entry in the request.", "AWS.SimpleQueueService.EmptyBatchRequest");
      if (list.length > 10) return sqsErr("TooManyEntriesInBatchRequest", `Maximum number of entries per request are 10. You have sent ${list.length}.`, "AWS.SimpleQueueService.TooManyEntriesInBatchRequest");
      const ids = list.map((e) => e?.Id);
      if (new Set(ids).size !== ids.length) return sqsErr("BatchEntryIdsNotDistinct", "Two or more batch entries in the request have the same Id.", "AWS.SimpleQueueService.BatchEntryIdsNotDistinct");
      return null;
    };
    const failedEntry = (id: string, j: any) => ({ Id: id, SenderFault: true, Code: String(j?.__type ?? "InvalidParameterValue"), Message: String(j?.message ?? "") });
    const changeVisibility = (handle: unknown, seconds: unknown): { ok: true } | { code: string; message: string } => {
      const q = queue();
      if (!q) return { code: "QueueDoesNotExist", message: "The specified queue does not exist." };
      if (typeof seconds !== "number" || !Number.isInteger(seconds) || seconds < 0 || seconds > 43200) return { code: "InvalidParameterValue", message: "Value for parameter VisibilityTimeout is invalid. Reason: Must be between 0 and 43200." };
      const msg = aws().sqsMessages.findBy("queue_name", q.queue_name).find((m) => m.receipt_handle === handle);
      if (!msg) return { code: "ReceiptHandleIsInvalid", message: "The input receipt handle is invalid." };
      aws().sqsMessages.update(msg.id, { visible_after: Date.now() + seconds * 1000 });
      return { ok: true };
    };

    switch (op) {
      case "SendMessageBatch": {
        if (!queue()) return noQueue();
        const bad = batchCheck();
        if (bad) return bad;
        const Successful: any[] = [];
        const Failed: any[] = [];
        for (const e of entries()) {
          const r = await call("SendMessage", { QueueUrl: input.QueueUrl, MessageBody: e.MessageBody, MessageAttributes: e.MessageAttributes, DelaySeconds: e.DelaySeconds });
          if (r.status === 200) Successful.push({ Id: e.Id, MessageId: r.json.MessageId, MD5OfMessageBody: r.json.MD5OfMessageBody, ...(e.MessageAttributes ? { MD5OfMessageAttributes: md5OfAttributes(e.MessageAttributes) } : {}) });
          else Failed.push(failedEntry(e.Id, r.json));
        }
        return new Response(JSON.stringify({ Successful, Failed }), { status: 200, headers: jsonHeaders() });
      }
      case "DeleteMessageBatch": {
        if (!queue()) return noQueue();
        const bad = batchCheck();
        if (bad) return bad;
        const Successful: any[] = [];
        const Failed: any[] = [];
        for (const e of entries()) {
          const q = queue()!;
          if (!aws().sqsMessages.findBy("queue_name", q.queue_name).some((m) => m.receipt_handle === e.ReceiptHandle)) {
            Failed.push({ Id: e.Id, SenderFault: true, Code: "ReceiptHandleIsInvalid", Message: "The input receipt handle is invalid." });
            continue;
          }
          const r = await call("DeleteMessage", { QueueUrl: input.QueueUrl, ReceiptHandle: e.ReceiptHandle });
          if (r.status === 200) Successful.push({ Id: e.Id });
          else Failed.push(failedEntry(e.Id, r.json));
        }
        return new Response(JSON.stringify({ Successful, Failed }), { status: 200, headers: jsonHeaders() });
      }
      case "ChangeMessageVisibility": {
        const r = changeVisibility(input.ReceiptHandle, input.VisibilityTimeout);
        if ("code" in r) return r.code === "QueueDoesNotExist" ? noQueue() : sqsErr(r.code, r.message);
        return new Response("{}", { status: 200, headers: jsonHeaders() });
      }
      case "ChangeMessageVisibilityBatch": {
        if (!queue()) return noQueue();
        const bad = batchCheck();
        if (bad) return bad;
        const Successful: any[] = [];
        const Failed: any[] = [];
        for (const e of entries()) {
          const r = changeVisibility(e.ReceiptHandle, e.VisibilityTimeout);
          if ("code" in r) Failed.push({ Id: e.Id, SenderFault: true, Code: r.code, Message: r.message });
          else Successful.push({ Id: e.Id });
        }
        return new Response(JSON.stringify({ Successful, Failed }), { status: 200, headers: jsonHeaders() });
      }
      case "ReceiveMessage": {
        const r = await call("ReceiveMessage", input);
        if (r.status !== 200 || !Array.isArray(r.json?.Messages)) return r.res;
        const q = queue();
        const wantAttrs: string[] = [...(input.MessageSystemAttributeNames ?? []), ...(input.AttributeNames ?? [])];
        const wantMsgAttrs: string[] = input.MessageAttributeNames ?? [];
        const all = wantAttrs.includes("All");
        const msgs = r.json.Messages.map((m: any) => {
          const stored = q ? aws().sqsMessages.findBy("queue_name", q.queue_name).find((x) => x.message_id === m.MessageId) : undefined;
          const sys: Record<string, string> = { ...m.Attributes, SenderId: PLUGIN_ACCOUNT };
          const out: any = { MessageId: m.MessageId, ReceiptHandle: m.ReceiptHandle, MD5OfBody: m.MD5OfBody, Body: m.Body };
          const picked = Object.fromEntries(Object.entries(sys).filter(([k]) => all || wantAttrs.includes(k)));
          if (Object.keys(picked).length) out.Attributes = picked;
          const attrs = Object.fromEntries(
            Object.entries(stored?.message_attributes ?? {})
              .filter(([k]) => wantMsgAttrs.some((w) => w === "All" || w === ".*" || w === k || (w.endsWith(".*") && k.startsWith(w.slice(0, -2)))))
              .map(([k, v]) => [k, Object.fromEntries(Object.entries(v).filter(([, x]) => x !== undefined && x !== null))]),
          ) as Record<string, { DataType: string; StringValue?: string; BinaryValue?: string }>;
          if (Object.keys(attrs).length) {
            out.MessageAttributes = attrs;
            out.MD5OfMessageAttributes = md5OfAttributes(attrs);
          }
          return out;
        });
        return new Response(JSON.stringify(msgs.length ? { Messages: msgs } : {}), { status: 200, headers: r.res.headers });
      }
      case "SendMessage": {
        const r = await call("SendMessage", input);
        if (r.status === 200 && input.MessageAttributes && typeof input.MessageAttributes === "object") return new Response(JSON.stringify({ ...r.json, MD5OfMessageAttributes: md5OfAttributes(input.MessageAttributes) }), { status: 200, headers: r.res.headers });
        return r.res;
      }
      default:
        return (await call(op, input)).res;
    }
  });
}
