import { CognitoIdentityClient, GetCredentialsForIdentityCommand, GetIdCommand } from "@aws-sdk/client-cognito-identity";
import { AdminCreateUserCommand, CognitoIdentityProviderClient, ConfirmSignUpCommand, GetUserCommand, InitiateAuthCommand, ListUsersCommand, SignUpCommand } from "@aws-sdk/client-cognito-identity-provider";
import { CreateRoleCommand, CreateUserCommand, IAMClient, ListUsersCommand as IamListUsersCommand } from "@aws-sdk/client-iam";
import { DecryptCommand, EncryptCommand, KMSClient } from "@aws-sdk/client-kms";
import { CopyObjectCommand, CreateBucketCommand, DeleteObjectCommand, DeleteObjectsCommand, GetObjectCommand, GetObjectTaggingCommand, HeadObjectCommand, ListBucketsCommand, ListObjectsV2Command, PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { ChangeMessageVisibilityCommand, CreateQueueCommand, DeleteMessageBatchCommand, DeleteMessageCommand, GetQueueUrlCommand, ReceiveMessageCommand, SendMessageBatchCommand, SendMessageCommand, SQSClient } from "@aws-sdk/client-sqs";
import { AssumeRoleCommand, AssumeRoleWithWebIdentityCommand, GetCallerIdentityCommand, STSClient } from "@aws-sdk/client-sts";
import { createPresignedPost } from "@aws-sdk/s3-presigned-post";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { createRemoteJWKSet, jwtVerify } from "jose";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import awsApp from "../../src/apps/aws/index.js";
import { signRequest } from "../../src/apps/aws/sigv4.js";
import { accountId, appClientId, identityPoolId, userPoolId } from "../../src/apps/aws/util.js";
import { dropEmulators } from "../../src/emulate-adapter.js";
import { startTestServer } from "../helpers.js";
import type { RunningServer } from "../../src/index.js";

let srv: RunningServer;
const region = "us-east-1";
type Creds = { accessKeyId: string; secretAccessKey: string; sessionToken?: string };
const creds = (): Creds => ({ accessKeyId: srv.sandbox.publicKey, secretAccessKey: srv.sandbox.secretKey });
const base = () => `${srv.url}/aws`;
const s3 = (over: Partial<Creds> = {}, extra: Record<string, unknown> = {}) => new S3Client({ endpoint: base(), forcePathStyle: true, region, credentials: { ...creds(), ...over }, ...extra });
const sqs = (over: Partial<Creds> = {}) => new SQSClient({ endpoint: `${base()}/sqs`, region, credentials: { ...creds(), ...over } });
const sts = (over: Partial<Creds> = {}) => new STSClient({ endpoint: `${base()}/sts`, region, credentials: { ...creds(), ...over } });
const iam = () => new IAMClient({ endpoint: `${base()}/iam`, region, credentials: creds() });
const kms = (over: Partial<Creds> = {}) => new KMSClient({ endpoint: `${base()}/kms`, region, credentials: { ...creds(), ...over } });
const idp = (signed = false) => new CognitoIdentityProviderClient({ endpoint: `${base()}/cognito-idp`, region, ...(signed ? { credentials: creds() } : { credentials: { accessKeyId: "unused", secretAccessKey: "unused" } }) });
const identity = () => new CognitoIdentityClient({ endpoint: `${base()}/cognito-identity`, region, credentials: { accessKeyId: "unused", secretAccessKey: "unused" } });
const rows = () => srv.core.activity(srv.sandbox.id, { appId: "aws" });
const sentences = () => rows().map((r) => r.sentence);
const acct = () => accountId(srv.sandbox.publicKey);
const pool = () => userPoolId(srv.sandbox.publicKey);
const client = () => appClientId(srv.sandbox.publicKey);
const PHOTOS = "maple-ridge-job-photos";
const DOCS = "maple-ridge-documents";

beforeAll(async () => {
  srv = await startTestServer({ apps: ["aws"] });
});
afterAll(async () => {
  await srv.stop();
});

describe("AWS: keys", () => {
  it("derives vendor-shaped ids from the public key", () => {
    expect(acct()).toMatch(/^\d{12}$/);
    expect(pool()).toMatch(/^us-east-1_[0-9A-Za-z]{9}$/);
    expect(client()).toMatch(/^[a-z0-9]{26}$/);
    expect(identityPoolId(srv.sandbox.publicKey)).toMatch(/^us-east-1:[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(userPoolId("lk_public_other")).not.toBe(pool());
  });

  it("a wrong secret key is SignatureDoesNotMatch in each service's own format", async () => {
    const wrong = { secretAccessKey: "lk_secret_0000000000000000" };
    await expect(s3(wrong).send(new ListBucketsCommand({}))).rejects.toMatchObject({ name: "SignatureDoesNotMatch", $metadata: { httpStatusCode: 403 } });
    await expect(sts(wrong).send(new GetCallerIdentityCommand({}))).rejects.toMatchObject({ name: "SignatureDoesNotMatch", $metadata: { httpStatusCode: 403 } });
    await expect(sqs(wrong).send(new GetQueueUrlCommand({ QueueName: "job-reminders" }))).rejects.toMatchObject({ name: "SignatureDoesNotMatch" });
    await expect(kms(wrong).send(new EncryptCommand({ KeyId: "alias/maple-ridge-documents", Plaintext: Buffer.from("x") }))).rejects.toMatchObject({ name: "InvalidSignatureException", $metadata: { httpStatusCode: 400 } });
    expect(rows()[0]!.sentence).toBe("KMS turned a request away: InvalidSignatureException");
    expect(rows()[0]!.detail.whyFailed?.text).toContain("secret access key");
  });

  it("an access key id that is not the sandbox's is refused as unknown; the secret key as the id is refused too", async () => {
    await expect(s3({ accessKeyId: "AKIAIOSFODNN7EXAMPLE" }).send(new ListBucketsCommand({}))).rejects.toMatchObject({ name: "InvalidAccessKeyId", $metadata: { httpStatusCode: 403 } });
    await expect(sts({ accessKeyId: "AKIAIOSFODNN7EXAMPLE" }).send(new GetCallerIdentityCommand({}))).rejects.toMatchObject({ name: "InvalidClientTokenId" });
    await expect(kms({ accessKeyId: "AKIAIOSFODNN7EXAMPLE" }).send(new EncryptCommand({ KeyId: "alias/maple-ridge-documents", Plaintext: Buffer.from("x") }))).rejects.toMatchObject({ name: "UnrecognizedClientException" });
    await expect(s3({ accessKeyId: srv.sandbox.secretKey }).send(new ListBucketsCommand({}))).rejects.toMatchObject({ name: "InvalidAccessKeyId" });
  });

  it("raw wire: S3's XML error body, and an unsigned call is AccessDenied", async () => {
    const r = await fetch(`${base()}/${PHOTOS}`);
    expect(r.status).toBe(403);
    expect(r.headers.get("content-type")).toContain("application/xml");
    const xml = await r.text();
    expect(xml).toMatch(/^<\?xml version="1.0" encoding="UTF-8"\?>\n<Error><Code>AccessDenied<\/Code><Message>/);
    expect(xml).toContain("<RequestId>");
    const q = await fetch(`${base()}/sts/`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: "Action=GetCallerIdentity&Version=2011-06-15" });
    expect(q.status).toBe(403);
    expect(await q.text()).toContain("<ErrorResponse><Error><Type>Sender</Type><Code>MissingAuthenticationToken</Code>");
  });

  it("a request signed more than 15 minutes ago is RequestTimeTooSkewed", async () => {
    const c = s3({}, { systemClockOffset: -20 * 60_000 });
    await expect(c.send(new ListBucketsCommand({}))).rejects.toMatchObject({ $metadata: { httpStatusCode: 403 } });
    expect(rows()[0]!.sentence).toBe("S3 turned a request away: RequestTimeTooSkewed");
  });

  it("curl's own SigV4 signing (the Connect try-it) lists the buckets and the queues", async () => {
    const curl = async (args: string[]) => (await promisify(execFile)("curl", ["-sS", "--max-time", "10", "--user", `${srv.sandbox.publicKey}:${srv.sandbox.secretKey}`, ...args], { encoding: "utf8" })).stdout;
    let out: string;
    try {
      out = await curl(["--aws-sigv4", "aws:amz:us-east-1:s3", `${base()}/`]);
    } catch (e: any) {
      if (e.code === "ENOENT") return; // no curl on this machine
      throw e;
    }
    expect(out).toContain("<Name>maple-ridge-job-photos</Name>");
    const sq = await curl(["--aws-sigv4", "aws:amz:us-east-1:sqs", "-H", "content-type: application/x-amz-json-1.0", "-H", "x-amz-target: AmazonSQS.ListQueues", "-d", "{}", `${base()}/sqs/`]);
    expect(JSON.parse(sq).QueueUrls).toContain(`${base()}/sqs/${acct()}/job-reminders`);
  });

  it("one address for every service (AWS_ENDPOINT_URL=<address>/aws): calls to the root find their service", async () => {
    const one = { endpoint: base(), region, credentials: creds() };
    const me = await new STSClient(one).send(new GetCallerIdentityCommand({}));
    expect(me.Account).toBe(acct());
    const { QueueUrl } = await new SQSClient(one).send(new GetQueueUrlCommand({ QueueName: "job-reminders" }));
    expect(QueueUrl).toBe(`${base()}/sqs/${acct()}/job-reminders`);
    const enc = await new KMSClient(one).send(new EncryptCommand({ KeyId: "alias/maple-ridge-documents", Plaintext: Buffer.from("x") }));
    expect(enc.CiphertextBlob).toBeTruthy();
    const users = await new IAMClient(one).send(new IamListUsersCommand({}));
    expect(users.Users?.map((u) => u.UserName)).toContain("lookalyke");
    const auth = await new CognitoIdentityProviderClient({ endpoint: base(), region, credentials: { accessKeyId: "x", secretAccessKey: "x" } }).send(new InitiateAuthCommand({ ClientId: client(), AuthFlow: "USER_PASSWORD_AUTH", AuthParameters: { USERNAME: "dana", PASSWORD: "MapleRidge1!" } }));
    expect(auth.AuthenticationResult?.IdToken).toBeTruthy();
    await expect(new SQSClient({ ...one, credentials: { ...creds(), secretAccessKey: "lk_secret_bad" } }).send(new GetQueueUrlCommand({ QueueName: "job-reminders" }))).rejects.toMatchObject({ name: "SignatureDoesNotMatch" });
  });

  it("signRequest (for Connect's try-it runner) signs a plain fetch the way curl --aws-sigv4 does", async () => {
    const url = `${base()}/sqs/`;
    const body = "{}";
    const headers = signRequest({ method: "POST", url, headers: { "content-type": "application/x-amz-json-1.0", "x-amz-target": "AmazonSQS.ListQueues" }, body, accessKeyId: srv.sandbox.publicKey, secret: srv.sandbox.secretKey, region, service: "sqs" });
    const r = await fetch(url, { method: "POST", headers, body });
    expect(r.status).toBe(200);
    const list = await fetch(`${base()}/`, { headers: signRequest({ method: "GET", url: `${base()}/`, accessKeyId: srv.sandbox.publicKey, secret: srv.sandbox.secretKey, region, service: "s3" }) });
    expect(await list.text()).toContain("<Name>maple-ridge-documents</Name>");
  });

  it("emulate's inspector is not served", async () => {
    const r = await fetch(`${base()}/_inspector`);
    expect(r.status).not.toBe(200);
    expect(await r.text()).not.toMatch(/emulate/i);
  });

  it("Break things: Errors answers in each service's format", async () => {
    srv.core.setBehavior(srv.sandbox.id, "aws", { mode: "errors", errorStatus: 503 });
    try {
      await expect(s3().send(new ListBucketsCommand({}))).rejects.toMatchObject({ name: "ServiceUnavailable", $metadata: { httpStatusCode: 503 } });
      await expect(sqs().send(new GetQueueUrlCommand({ QueueName: "job-reminders" }))).rejects.toMatchObject({ name: "ServiceUnavailable", $metadata: { httpStatusCode: 503 } });
      await expect(kms().send(new EncryptCommand({ KeyId: "alias/maple-ridge-documents", Plaintext: Buffer.from("x") }))).rejects.toMatchObject({ name: "ServiceUnavailable" });
      const r = await fetch(`${base()}/sts/`, { method: "POST", headers: { authorization: "AWS4-HMAC-SHA256 Credential=" + srv.sandbox.publicKey + "/20260101/us-east-1/sts/aws4_request, SignedHeaders=host, Signature=" + "0".repeat(64), "content-type": "application/x-www-form-urlencoded" }, body: "Action=GetCallerIdentity" });
      expect(await r.text()).toContain("<Code>ServiceUnavailable</Code>");
    } finally {
      srv.core.setBehavior(srv.sandbox.id, "aws", { mode: "normal" });
    }
  });
});

describe("AWS: S3", () => {
  it("lists the seeded buckets and puts, reads, copies, lists and deletes objects, and says so", async () => {
    const c = s3();
    const list = await c.send(new ListBucketsCommand({}));
    expect(list.Buckets?.map((b) => b.Name)).toEqual(expect.arrayContaining([PHOTOS, DOCS]));
    expect(list.Buckets?.map((b) => b.Name)).not.toContain("emulate-default");
    const put = await c.send(new PutObjectCommand({ Bucket: PHOTOS, Key: "jobs/1043/a b.txt", Body: "hello world", ContentType: "text/plain", Metadata: { crew: "dana" }, ContentDisposition: "attachment" }));
    expect(put.ETag).toBe(`"${crypto.createHash("md5").update("hello world").digest("hex")}"`);
    expect(put.ChecksumCRC32).toBeTruthy();
    const got = await c.send(new GetObjectCommand({ Bucket: PHOTOS, Key: "jobs/1043/a b.txt" }));
    expect(await got.Body!.transformToString()).toBe("hello world");
    expect(got.ContentType).toBe("text/plain");
    expect(got.ContentDisposition).toBe("attachment");
    expect(got.Metadata).toEqual({ crew: "dana" });
    const head = await c.send(new HeadObjectCommand({ Bucket: PHOTOS, Key: "jobs/1043/a b.txt" }));
    expect(head.ContentLength).toBe(11);
    expect(head.Metadata).toEqual({ crew: "dana" });
    await c.send(new CopyObjectCommand({ Bucket: DOCS, Key: "copy.txt", CopySource: `${PHOTOS}/jobs/1043/a%20b.txt` }));
    expect(await (await c.send(new GetObjectCommand({ Bucket: DOCS, Key: "copy.txt" }))).Body!.transformToString()).toBe("hello world");
    const listed = await c.send(new ListObjectsV2Command({ Bucket: PHOTOS, Prefix: "jobs/1043/" }));
    expect(listed.Contents?.map((o) => o.Key)).toEqual(["jobs/1043/a b.txt"]);
    await c.send(new DeleteObjectCommand({ Bucket: DOCS, Key: "copy.txt" }));
    await expect(c.send(new HeadObjectCommand({ Bucket: DOCS, Key: "copy.txt" }))).rejects.toMatchObject({ name: "NotFound", $metadata: { httpStatusCode: 404 } });
    await expect(c.send(new GetObjectCommand({ Bucket: DOCS, Key: "copy.txt" }))).rejects.toMatchObject({ name: "NoSuchKey" });
    const s = sentences();
    expect(s).toContain("Uploaded jobs/1043/a b.txt (11 bytes) to maple-ridge-job-photos");
    expect(s).toContain("Downloaded jobs/1043/a b.txt from maple-ridge-job-photos (11 bytes)");
    expect(s).toContain("Copied maple-ridge-job-photos/jobs/1043/a b.txt to maple-ridge-documents/copy.txt");
    expect(s).toContain("Listed 1 object in maple-ridge-job-photos under jobs/1043/");
    expect(s).toContain("Deleted copy.txt from maple-ridge-documents");
    expect(s.some((x) => x.startsWith("Listed ") && x.endsWith(" S3 buckets"))).toBe(true);
    expect(s).toContain("Couldn't download copy.txt from maple-ridge-documents: NoSuchKey: The specified key does not exist. (S3 answered 404)");
  });

  it("stores the real bytes of a streamed (aws-chunked) upload, and gives its CRC32 back", async () => {
    const c = s3();
    const bytes = crypto.randomBytes(70_000);
    await c.send(new PutObjectCommand({ Bucket: PHOTOS, Key: "stream.bin", Body: Readable.from([bytes.subarray(0, 30_000), bytes.subarray(30_000)]), ContentLength: bytes.length }));
    const got = await c.send(new GetObjectCommand({ Bucket: PHOTOS, Key: "stream.bin", ChecksumMode: "ENABLED" }));
    expect(Buffer.from(await got.Body!.transformToByteArray()).equals(bytes)).toBe(true);
    expect(got.ChecksumCRC32).toBeTruthy();
    expect(got.ContentLength).toBe(70_000);
  });

  it("a body signed chunk by chunk (STREAMING-AWS4-HMAC-SHA256-PAYLOAD) is stored; a tampered chunk is refused", async () => {
    const h = (k: Buffer | string, d: string) => crypto.createHmac("sha256", k).update(d).digest();
    const hex = (d: Buffer | string) => crypto.createHash("sha256").update(d).digest("hex");
    const put = async (tamper: boolean) => {
      const now = new Date();
      const amz = now.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");
      const day = amz.slice(0, 8);
      const scope = `${day}/us-east-1/s3/aws4_request`;
      const key = h(h(h(h(`AWS4${srv.sandbox.secretKey}`, day), "us-east-1"), "s3"), "aws4_request");
      const chunks = [Buffer.alloc(8192, "a"), Buffer.from("tail"), Buffer.alloc(0)];
      const decoded = 8192 + 4;
      const u = new URL(`${base()}/${PHOTOS}/signed-chunks.txt`);
      const headers: Record<string, string> = { host: u.host, "x-amz-content-sha256": "STREAMING-AWS4-HMAC-SHA256-PAYLOAD", "x-amz-date": amz, "x-amz-decoded-content-length": String(decoded), "content-encoding": "aws-chunked" };
      const names = Object.keys(headers).sort();
      const canonical = ["PUT", u.pathname, "", names.map((n) => `${n}:${headers[n]}\n`).join(""), names.join(";"), "STREAMING-AWS4-HMAC-SHA256-PAYLOAD"].join("\n");
      let prev = h(key, ["AWS4-HMAC-SHA256", amz, scope, hex(canonical)].join("\n")).toString("hex");
      const seed = prev;
      const parts: Buffer[] = [];
      for (const c of chunks) {
        const sig = h(key, ["AWS4-HMAC-SHA256-PAYLOAD", amz, scope, prev, hex(""), hex(c)].join("\n")).toString("hex");
        prev = sig;
        const data = tamper && c.length === 4 ? Buffer.from("TAIL") : c;
        parts.push(Buffer.from(`${c.length.toString(16)};chunk-signature=${sig}\r\n`), data, Buffer.from("\r\n"));
      }
      const { host: _h, ...sent } = headers;
      return fetch(u, { method: "PUT", headers: { ...sent, authorization: `AWS4-HMAC-SHA256 Credential=${srv.sandbox.publicKey}/${scope}, SignedHeaders=${names.join(";")}, Signature=${seed}` }, body: Buffer.concat(parts) });
    };
    expect((await put(false)).status).toBe(200);
    const got = await s3().send(new GetObjectCommand({ Bucket: PHOTOS, Key: "signed-chunks.txt" }));
    expect((await got.Body!.transformToString()).length).toBe(8196);
    const bad = await put(true);
    expect(bad.status).toBe(403);
    expect(await bad.text()).toContain("<Code>SignatureDoesNotMatch</Code>");
  });

  it("binary bytes survive, Range reads a part, DeleteObjects deletes several", async () => {
    const c = s3();
    const bytes = Buffer.from([0, 1, 2, 255, 254, 10, 13, 0]);
    await c.send(new PutObjectCommand({ Bucket: PHOTOS, Key: "bin/a", Body: bytes }));
    await c.send(new PutObjectCommand({ Bucket: PHOTOS, Key: "bin/b", Body: "b" }));
    const part = await c.send(new GetObjectCommand({ Bucket: PHOTOS, Key: "bin/a", Range: "bytes=2-4" }));
    expect([...(await part.Body!.transformToByteArray())]).toEqual([2, 255, 254]);
    expect(part.ContentRange).toBe("bytes 2-4/8");
    const del = await c.send(new DeleteObjectsCommand({ Bucket: PHOTOS, Delete: { Objects: [{ Key: "bin/a" }, { Key: "bin/b" }] } }));
    expect(del.Deleted?.map((d) => d.Key).sort()).toEqual(["bin/a", "bin/b"]);
    expect((await c.send(new ListObjectsV2Command({ Bucket: PHOTOS, Prefix: "bin/" }))).KeyCount).toBe(0);
  });

  it("a checksum that does not match the bytes is BadDigest", async () => {
    const r = s3().send(new PutObjectCommand({ Bucket: PHOTOS, Key: "bad.txt", Body: "hello", ChecksumCRC32: "AAAAAA==" }));
    await expect(r).rejects.toMatchObject({ name: "BadDigest", $metadata: { httpStatusCode: 400 } });
  });

  it("presigned GET and PUT; an expired one is AccessDenied; the SDK's default checksum in a presigned PUT is BadDigest, as on S3", async () => {
    const c = s3({}, { requestChecksumCalculation: "WHEN_REQUIRED" });
    const put = await getSignedUrl(c, new PutObjectCommand({ Bucket: DOCS, Key: "up.txt", ContentType: "text/plain" }), { expiresIn: 60 });
    expect(new URL(put).searchParams.get("X-Amz-Credential")!.startsWith(srv.sandbox.publicKey)).toBe(true);
    const r = await fetch(put, { method: "PUT", body: "uploaded", headers: { "content-type": "text/plain" } });
    expect(r.status).toBe(200);
    const get = await getSignedUrl(c, new GetObjectCommand({ Bucket: DOCS, Key: "up.txt", ResponseContentDisposition: 'attachment; filename="estimate.txt"' }), { expiresIn: 60 });
    const g = await fetch(get);
    expect(await g.text()).toBe("uploaded");
    expect(g.headers.get("content-disposition")).toBe('attachment; filename="estimate.txt"');
    expect(sentences()).toContain("Downloaded up.txt from maple-ridge-documents (8 bytes) with a presigned URL");
    // tampered
    const bad = new URL(get);
    bad.searchParams.set("X-Amz-Signature", "0".repeat(64));
    const t = await fetch(bad);
    expect(t.status).toBe(403);
    expect(await t.text()).toContain("<Code>SignatureDoesNotMatch</Code>");
    // expired
    const old = await getSignedUrl(c, new GetObjectCommand({ Bucket: DOCS, Key: "up.txt" }), { expiresIn: 60, signingDate: new Date(Date.now() - 5 * 60_000) });
    const e = await fetch(old);
    expect(e.status).toBe(403);
    const ex = await e.text();
    expect(ex).toContain("<Code>AccessDenied</Code><Message>Request has expired</Message>");
    // longer than a week
    const long = await getSignedUrl(c, new GetObjectCommand({ Bucket: DOCS, Key: "up.txt" }), { expiresIn: 604_800 });
    expect((await fetch(long)).status).toBe(200);
    const def = await getSignedUrl(s3(), new PutObjectCommand({ Bucket: DOCS, Key: "up2.txt" }), { expiresIn: 60 });
    const d = await fetch(def, { method: "PUT", body: "not empty" });
    expect(d.status).toBe(400);
    expect(await d.text()).toContain("<Code>BadDigest</Code>");
  });

  it("presigned POST: a browser form upload with its policy checked", async () => {
    const c = s3();
    const post = await createPresignedPost(c, { Bucket: PHOTOS, Key: "uploads/${filename}", Conditions: [["content-length-range", 0, 1000], ["starts-with", "$key", "uploads/"], ["starts-with", "$x-amz-meta-job", ""]], Fields: { "Content-Type": "image/png" }, Expires: 600 });
    const form = (fields: Record<string, string>, body = "png bytes") => {
      const fd = new FormData();
      for (const [k, v] of Object.entries(fields)) fd.append(k, v);
      fd.append("file", new Blob([body], { type: "image/png" }), "front-yard.png");
      return fd;
    };
    const ok = await fetch(post.url, { method: "POST", body: form({ ...post.fields, "x-amz-meta-job": "1043" }) });
    expect(ok.status).toBe(204);
    const got = await c.send(new GetObjectCommand({ Bucket: PHOTOS, Key: "uploads/front-yard.png" }));
    expect(await got.Body!.transformToString()).toBe("png bytes");
    expect(got.Metadata).toEqual({ job: "1043" });
    expect(sentences()).toContain("A browser uploaded uploads/front-yard.png to maple-ridge-job-photos with a presigned POST");
    const extra = await fetch(post.url, { method: "POST", body: form({ ...post.fields, "x-amz-meta-job": "1", acl: "public-read" }) });
    expect(extra.status).toBe(403);
    expect(await extra.text()).toContain("Extra input fields: acl");
    const big = await fetch(post.url, { method: "POST", body: form({ ...post.fields, "x-amz-meta-job": "1" }, "x".repeat(2000)) });
    expect(big.status).toBe(400);
    expect(await big.text()).toContain("EntityTooLarge");
    const forged = await fetch(post.url, { method: "POST", body: form({ ...post.fields, "x-amz-meta-job": "1", Policy: Buffer.from(JSON.stringify({ expiration: "2099-01-01T00:00:00Z", conditions: [] })).toString("base64") }) });
    expect(forged.status).toBe(403);
    expect(await forged.text()).toContain("SignatureDoesNotMatch");
  });

  it("answers NotImplemented for sub-resources it does not do, and refuses bad bucket names", async () => {
    const c = s3();
    await expect(c.send(new CreateBucketCommand({ Bucket: "Bad_Name" }))).rejects.toMatchObject({ name: "InvalidBucketName" });
    await expect(c.send(new CreateBucketCommand({ Bucket: "sqs" }))).rejects.toMatchObject({ name: "InvalidBucketName" });
    await expect(c.send(new GetObjectTaggingCommand({ Bucket: PHOTOS, Key: "x" }))).rejects.toMatchObject({ name: "NotImplemented", $metadata: { httpStatusCode: 501 } });
  });
});

describe("AWS: SQS (JSON protocol)", () => {
  it("creates a queue, sends with attributes, receives, changes visibility and deletes", async () => {
    const c = sqs();
    const { QueueUrl } = await c.send(new CreateQueueCommand({ QueueName: "photo-processing" }));
    expect(QueueUrl).toBe(`${base()}/sqs/${acct()}/photo-processing`);
    const sent = await c.send(new SendMessageCommand({ QueueUrl, MessageBody: "resize jobs/1043/a.png", MessageAttributes: { job: { DataType: "String", StringValue: "1043" } } }));
    expect(sent.MessageId).toBeTruthy();
    const got = await c.send(new ReceiveMessageCommand({ QueueUrl, MaxNumberOfMessages: 10, MessageAttributeNames: ["All"], MessageSystemAttributeNames: ["ApproximateReceiveCount"] }));
    expect(got.Messages).toHaveLength(1);
    const m = got.Messages![0]!;
    expect(m.Body).toBe("resize jobs/1043/a.png");
    expect(m.MessageAttributes).toEqual({ job: { DataType: "String", StringValue: "1043" } });
    expect(m.Attributes).toEqual({ ApproximateReceiveCount: "1" });
    expect((await c.send(new ReceiveMessageCommand({ QueueUrl }))).Messages ?? []).toHaveLength(0);
    await c.send(new ChangeMessageVisibilityCommand({ QueueUrl, ReceiptHandle: m.ReceiptHandle, VisibilityTimeout: 0 }));
    const again = await c.send(new ReceiveMessageCommand({ QueueUrl }));
    expect(again.Messages).toHaveLength(1);
    await c.send(new DeleteMessageCommand({ QueueUrl, ReceiptHandle: again.Messages![0]!.ReceiptHandle }));
    await expect(c.send(new ChangeMessageVisibilityCommand({ QueueUrl, ReceiptHandle: "nope", VisibilityTimeout: 0 }))).rejects.toMatchObject({ name: "ReceiptHandleIsInvalid" });
    const s = sentences();
    expect(s).toContain("Created SQS queue photo-processing");
    expect(s).toContain("Sent a message to photo-processing: “resize jobs/1043/a.png”");
    expect(s).toContain("Received 1 message from photo-processing");
    expect(s).toContain("Received no messages from photo-processing: it is empty");
    expect(s).toContain("Deleted a message from photo-processing");
  });

  it("batches, a queue URL found by name, and a missing queue in SQS's words", async () => {
    const c = sqs();
    const QueueUrl = `https://sqs.us-east-1.amazonaws.com/${acct()}/job-reminders`;
    const b = await c.send(new SendMessageBatchCommand({ QueueUrl, Entries: [{ Id: "a", MessageBody: "one" }, { Id: "b", MessageBody: "two" }] }));
    expect(b.Successful?.map((x) => x.Id)).toEqual(["a", "b"]);
    const got = await c.send(new ReceiveMessageCommand({ QueueUrl: `${base()}/sqs/${acct()}/job-reminders`, MaxNumberOfMessages: 10 }));
    expect(got.Messages?.map((m) => m.Body).sort()).toEqual(["one", "two"]);
    const del = await c.send(new DeleteMessageBatchCommand({ QueueUrl, Entries: got.Messages!.map((m, i) => ({ Id: String(i), ReceiptHandle: m.ReceiptHandle })) }));
    expect(del.Successful).toHaveLength(2);
    await expect(c.send(new GetQueueUrlCommand({ QueueName: "nope" }))).rejects.toMatchObject({ name: "QueueDoesNotExist" });
  });

  it("long polling waits for a message that arrives meanwhile", async () => {
    const c = sqs();
    const { QueueUrl } = await c.send(new GetQueueUrlCommand({ QueueName: "job-reminders" }));
    const started = Date.now();
    const waiting = c.send(new ReceiveMessageCommand({ QueueUrl, WaitTimeSeconds: 5 }));
    setTimeout(() => void c.send(new SendMessageCommand({ QueueUrl, MessageBody: "late" })), 400);
    const got = await waiting;
    expect(got.Messages?.[0]?.Body).toBe("late");
    expect(Date.now() - started).toBeLessThan(4000);
    await c.send(new DeleteMessageCommand({ QueueUrl, ReceiptHandle: got.Messages![0]!.ReceiptHandle }));
  });
});

describe("AWS: STS, IAM, KMS", () => {
  it("GetCallerIdentity names the sandbox's account and user", async () => {
    const me = await sts().send(new GetCallerIdentityCommand({}));
    expect(me.Account).toBe(acct());
    expect(me.Arn).toBe(`arn:aws:iam::${acct()}:user/lookalyke`);
    expect(me.UserId).toMatch(/^AIDA/);
    expect(sentences()).toContain(`Asked STS who these keys are: arn:aws:iam::${acct()}:user/lookalyke`);
  });

  it("AssumeRole gives temporary keys that sign requests, and are refused without their session token", async () => {
    const r = await sts().send(new AssumeRoleCommand({ RoleArn: `arn:aws:iam::${acct()}:role/photo-uploader`, RoleSessionName: "nightly" }));
    expect(r.AssumedRoleUser?.Arn).toBe(`arn:aws:sts::${acct()}:assumed-role/photo-uploader/nightly`);
    const temp = { accessKeyId: r.Credentials!.AccessKeyId!, secretAccessKey: r.Credentials!.SecretAccessKey!, sessionToken: r.Credentials!.SessionToken! };
    expect(temp.accessKeyId).toMatch(/^ASIA/);
    const who = await new STSClient({ endpoint: `${base()}/sts`, region, credentials: temp }).send(new GetCallerIdentityCommand({}));
    expect(who.Arn).toBe(`arn:aws:sts::${acct()}:assumed-role/photo-uploader/nightly`);
    const list = await new S3Client({ endpoint: base(), forcePathStyle: true, region, credentials: temp }).send(new ListBucketsCommand({}));
    expect(list.Buckets?.length).toBeGreaterThan(0);
    await expect(new S3Client({ endpoint: base(), forcePathStyle: true, region, credentials: { ...temp, sessionToken: undefined } }).send(new ListBucketsCommand({}))).rejects.toMatchObject({ name: "InvalidAccessKeyId" });
    await expect(sts().send(new AssumeRoleCommand({ RoleArn: `arn:aws:iam::${acct()}:role/nope`, RoleSessionName: "x" }))).rejects.toMatchObject({ $metadata: { httpStatusCode: 404 } });
  });

  it("IAM users and roles", async () => {
    const c = iam();
    const u = await c.send(new CreateUserCommand({ UserName: "crew-tablet" }));
    expect(u.User?.Arn).toBe(`arn:aws:iam::${acct()}:user/crew-tablet`);
    const users = await c.send(new IamListUsersCommand({}));
    expect(users.Users?.map((x) => x.UserName)).toEqual(expect.arrayContaining(["lookalyke", "crew-tablet"]));
    const role = await c.send(new CreateRoleCommand({ RoleName: "invoice-mailer", AssumeRolePolicyDocument: "{}" }));
    expect(role.Role?.Arn).toBe(`arn:aws:iam::${acct()}:role/invoice-mailer`);
    expect(sentences()).toContain("Created IAM user crew-tablet");
  });

  it("KMS encrypts and decrypts with the seeded alias", async () => {
    const c = kms();
    const enc = await c.send(new EncryptCommand({ KeyId: "alias/maple-ridge-documents", Plaintext: Buffer.from("gate code 4417"), EncryptionContext: { job: "1043" } }));
    expect(enc.KeyId).toMatch(new RegExp(`^arn:aws:kms:us-east-1:${acct()}:key/`));
    const dec = await c.send(new DecryptCommand({ CiphertextBlob: enc.CiphertextBlob, EncryptionContext: { job: "1043" } }));
    expect(Buffer.from(dec.Plaintext!).toString()).toBe("gate code 4417");
    await expect(c.send(new DecryptCommand({ CiphertextBlob: enc.CiphertextBlob, EncryptionContext: { job: "9" } }))).rejects.toMatchObject({ name: "InvalidCiphertextException" });
    expect(sentences()).toContain("Encrypted 14 bytes with KMS key alias/maple-ridge-documents");
  });
});

describe("AWS: Cognito", () => {
  const jwks = () => createRemoteJWKSet(new URL(`${base()}/cognito-idp/${pool()}/.well-known/jwks.json`));
  const issuer = () => `${base()}/cognito-idp/${pool()}`;

  it("signs up, confirms with 123456, signs in; the id token verifies against the pool's JWKS", async () => {
    const c = idp();
    const up = await c.send(new SignUpCommand({ ClientId: client(), Username: "sam", Password: "Gutters2026!", UserAttributes: [{ Name: "email", Value: "sam@example.com" }, { Name: "name", Value: "Sam Ortiz" }] }));
    expect(up.UserConfirmed).toBe(false);
    await expect(c.send(new InitiateAuthCommand({ ClientId: client(), AuthFlow: "USER_PASSWORD_AUTH", AuthParameters: { USERNAME: "sam", PASSWORD: "Gutters2026!" } }))).rejects.toMatchObject({ name: "UserNotConfirmedException" });
    await c.send(new ConfirmSignUpCommand({ ClientId: client(), Username: "sam", ConfirmationCode: "123456" }));
    const auth = await c.send(new InitiateAuthCommand({ ClientId: client(), AuthFlow: "USER_PASSWORD_AUTH", AuthParameters: { USERNAME: "sam", PASSWORD: "Gutters2026!" } }));
    const { payload } = await jwtVerify(auth.AuthenticationResult!.IdToken!, jwks(), { issuer: issuer(), audience: client() });
    expect(payload).toMatchObject({ token_use: "id", "cognito:username": "sam", email: "sam@example.com", email_verified: true });
    const me = await c.send(new GetUserCommand({ AccessToken: auth.AuthenticationResult!.AccessToken! }));
    expect(me.Username).toBe("sam");
    const s = sentences();
    expect(s).toContain("Signed up sam to the Cognito user pool. Their confirmation code is 123456: Cognito sends no email here");
    expect(s).toContain("sam signed in to the Cognito user pool (USER_PASSWORD_AUTH)");
    expect(s).toContain("Couldn't sign sam in: UserNotConfirmedException: User is not confirmed. (Cognito answered 400)");
  });

  it("the seeded user signs in; an unknown app client is refused", async () => {
    const auth = await idp().send(new InitiateAuthCommand({ ClientId: client(), AuthFlow: "USER_PASSWORD_AUTH", AuthParameters: { USERNAME: "dana", PASSWORD: "MapleRidge1!" } }));
    expect(auth.AuthenticationResult?.IdToken).toBeTruthy();
    await expect(idp().send(new InitiateAuthCommand({ ClientId: "emulateclient", AuthFlow: "USER_PASSWORD_AUTH", AuthParameters: { USERNAME: "dana", PASSWORD: "MapleRidge1!" } }))).rejects.toMatchObject({ name: "ResourceNotFoundException" });
  });

  it("admin calls need a signature", async () => {
    await expect(idp().send(new ListUsersCommand({ UserPoolId: pool() }))).rejects.toMatchObject({ name: "UnrecognizedClientException" });
    const raw = await fetch(`${base()}/cognito-idp/`, { method: "POST", headers: { "content-type": "application/x-amz-json-1.1", "x-amz-target": "AWSCognitoIdentityProviderService.AdminDeleteUser", }, body: JSON.stringify({ UserPoolId: pool(), Username: "dana", ClientId: client() }) });
    expect(raw.status).toBe(400);
    expect(await raw.json()).toMatchObject({ __type: "MissingAuthenticationTokenException" });
    const listed = await idp(true).send(new ListUsersCommand({ UserPoolId: pool() }));
    expect(listed.Users?.map((u) => u.Username)).toContain("dana");
    const made = await idp(true).send(new AdminCreateUserCommand({ UserPoolId: pool(), Username: "temp-crew", TemporaryPassword: "Temporary1!" }));
    expect(made.User?.UserStatus).toBe("FORCE_CHANGE_PASSWORD");
  });

  it("hosted UI: Lookalyke's sign-in card, a code, PKCE, tokens, userInfo", async () => {
    const verifier = crypto.randomBytes(32).toString("base64url");
    const challenge = crypto.createHash("sha256").update(verifier).digest("base64url");
    const redirect = "http://localhost:5173/auth/callback";
    const q = new URLSearchParams({ client_id: client(), response_type: "code", redirect_uri: redirect, scope: "openid email profile", state: "s1", nonce: "n1", code_challenge: challenge, code_challenge_method: "S256" });
    const disc = (await (await fetch(`${issuer()}/.well-known/openid-configuration`)).json()) as any;
    expect(disc.issuer).toBe(issuer());
    const page = await fetch(`${disc.authorization_endpoint}?${q}`);
    expect(page.status).toBe(200);
    const html = await page.text();
    expect(html).toContain("fake Cognito sign-in");
    expect(html).toContain("Dana Whitfield");
    expect(html).not.toMatch(/emulate/i);
    const back = await fetch(`${issuer()}/oauth2/authorize`, { method: "POST", redirect: "manual", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ ...Object.fromEntries(q), username: "dana" }) });
    expect(back.status).toBe(302);
    const loc = new URL(back.headers.get("location")!);
    expect(loc.origin + loc.pathname).toBe(redirect);
    expect(loc.searchParams.get("state")).toBe("s1");
    const code = loc.searchParams.get("code")!;
    const bad = await fetch(disc.token_endpoint, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ grant_type: "authorization_code", client_id: client(), code, redirect_uri: redirect, code_verifier: "x".repeat(43) }) });
    expect(bad.status).toBe(400);
    // the wrong verifier used the code up? Cognito's codes are single-use only once exchanged; start again
    const back2 = await fetch(`${issuer()}/oauth2/authorize`, { method: "POST", redirect: "manual", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ ...Object.fromEntries(q), username: "dana" }) });
    const code2 = new URL(back2.headers.get("location")!).searchParams.get("code")!;
    const tok = await fetch(disc.token_endpoint, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ grant_type: "authorization_code", client_id: client(), code: code2, redirect_uri: redirect, code_verifier: verifier }) });
    expect(tok.status).toBe(200);
    const t = (await tok.json()) as any;
    const { payload } = await jwtVerify(t.id_token, jwks(), { issuer: issuer(), audience: client() });
    expect(payload).toMatchObject({ "cognito:username": "dana", nonce: "n1", email: "dana@example.com" });
    const info = (await (await fetch(disc.userinfo_endpoint, { headers: { authorization: `Bearer ${t.access_token}` } })).json()) as any;
    expect(info).toMatchObject({ username: "dana", email: "dana@example.com", name: "Dana Whitfield" });
    const stranger = await fetch(`${base()}/cognito-idp/us-east-1_NoSuchOne/oauth2/authorize?${q}`);
    expect(stranger.status).toBe(400);
    expect(await stranger.text()).toContain("fake Cognito sign-in");
    const evil = await fetch(`${issuer()}/oauth2/authorize?${new URLSearchParams({ ...Object.fromEntries(q), redirect_uri: "javascript:alert(1)" })}`);
    expect(evil.status).toBe(400);
  });

  it("identity pool keys and AssumeRoleWithWebIdentity, both unsigned, give keys that sign S3 requests", async () => {
    const auth = await idp().send(new InitiateAuthCommand({ ClientId: client(), AuthFlow: "USER_PASSWORD_AUTH", AuthParameters: { USERNAME: "dana", PASSWORD: "MapleRidge1!" } }));
    const idToken = auth.AuthenticationResult!.IdToken!;
    const Logins = { [`cognito-idp.us-east-1.amazonaws.com/${pool()}`]: idToken };
    const { IdentityId } = await identity().send(new GetIdCommand({ IdentityPoolId: identityPoolId(srv.sandbox.publicKey), Logins }));
    const c = await identity().send(new GetCredentialsForIdentityCommand({ IdentityId, Logins }));
    const temp = { accessKeyId: c.Credentials!.AccessKeyId!, secretAccessKey: c.Credentials!.SecretKey!, sessionToken: c.Credentials!.SessionToken! };
    await new S3Client({ endpoint: base(), forcePathStyle: true, region, credentials: temp }).send(new PutObjectCommand({ Bucket: PHOTOS, Key: "from-the-browser.txt", Body: "hi" }));
    const web = await new STSClient({ endpoint: `${base()}/sts`, region, credentials: { accessKeyId: "x", secretAccessKey: "x" } }).send(new AssumeRoleWithWebIdentityCommand({ RoleArn: `arn:aws:iam::${acct()}:role/signed-in-crew`, RoleSessionName: "dana", WebIdentityToken: idToken }));
    expect(web.AssumedRoleUser?.Arn).toBe(`arn:aws:sts::${acct()}:assumed-role/signed-in-crew/dana`);
    const who = await new STSClient({ endpoint: `${base()}/sts`, region, credentials: { accessKeyId: web.Credentials!.AccessKeyId!, secretAccessKey: web.Credentials!.SecretAccessKey!, sessionToken: web.Credentials!.SessionToken! } }).send(new GetCallerIdentityCommand({}));
    expect(who.Arn).toBe(`arn:aws:sts::${acct()}:assumed-role/signed-in-crew/dana`);
  });
});

describe("AWS: data, triggers, seeds, restarts", () => {
  it("triggers put a message on a queue and a photo in a bucket", async () => {
    const msg = awsApp.triggers!.find((t) => t.id === "sqs-message")!;
    const out = await srv.core.withLkAsync(srv.sandbox.id, "aws", async (lk) => msg.run(lk, { body: "from outside" }));
    expect(out.message).toBe("A message is waiting on job-reminders: “from outside”. Your app gets it with its next ReceiveMessage.");
    const { QueueUrl } = await sqs().send(new GetQueueUrlCommand({ QueueName: "job-reminders" }));
    const got = await sqs().send(new ReceiveMessageCommand({ QueueUrl, MaxNumberOfMessages: 10 }));
    expect(got.Messages?.map((m) => m.Body)).toContain("from outside");
    const up = awsApp.triggers!.find((t) => t.id === "s3-upload")!;
    const o = await srv.core.withLkAsync(srv.sandbox.id, "aws", async (lk) => up.run(lk, { key: "uploads/customer.png" }));
    expect(o.message).toContain("uploads/customer.png");
    const head = await s3().send(new HeadObjectCommand({ Bucket: PHOTOS, Key: "uploads/customer.png" }));
    expect(head.ContentType).toBe("image/png");
    expect((await fetch(`${base()}/__lookalyke/sqs-send`, { method: "POST" })).status).not.toBe(200);
  });

  it("the Saved data tab shows buckets, objects, queues, users, roles and keys with the sandbox's account", () => {
    const lk = srv.core.withLk(srv.sandbox.id, "aws", (l) => l);
    const groups = awsApp.data!.collections(lk);
    expect(groups.map((g) => g.id)).toEqual(["buckets", "objects", "queues", "messages", "cognito-users", "iam-roles", "kms-keys"]);
    expect(groups[0]!.records.map((r) => r.primary)).toContain(PHOTOS);
    expect(groups.find((g) => g.id === "cognito-users")!.records.map((r) => r.primary)).toContain("Dana Whitfield (dana)");
    expect(groups.find((g) => g.id === "kms-keys")!.records[0]!.meta).toContain(acct());
  });

  it("Busy spring week: photos, estimates, waiting reminders and more crew", async () => {
    const other = srv.core.createSandbox({ name: "spring" });
    srv.core.setAppEnabled(other.id, "aws", true);
    srv.core.loadSeed(other.id, "busy-spring-week");
    const c = new S3Client({ endpoint: base(), forcePathStyle: true, region, credentials: { accessKeyId: other.publicKey, secretAccessKey: other.secretKey } });
    const photos = await c.send(new ListObjectsV2Command({ Bucket: PHOTOS }));
    expect(photos.Contents?.map((o) => o.Key)).toContain("jobs/1043/before-gutters.png");
    const png = await c.send(new GetObjectCommand({ Bucket: PHOTOS, Key: "jobs/1043/before-gutters.png" }));
    expect(Buffer.from(await png.Body!.transformToByteArray()).subarray(1, 4).toString()).toBe("PNG");
    const q = new SQSClient({ endpoint: `${base()}/sqs`, region, credentials: { accessKeyId: other.publicKey, secretAccessKey: other.secretKey } });
    const { QueueUrl } = await q.send(new GetQueueUrlCommand({ QueueName: "job-reminders" }));
    expect(QueueUrl).toContain(accountId(other.publicKey));
    const got = await q.send(new ReceiveMessageCommand({ QueueUrl, MaxNumberOfMessages: 10, MessageAttributeNames: ["job"] }));
    expect(got.Messages).toHaveLength(3);
    expect(got.Messages![0]!.MessageAttributes?.job?.StringValue).toBe("1043");
    // and this sandbox's own pool and client
    const auth = await new CognitoIdentityProviderClient({ endpoint: `${base()}/cognito-idp`, region, credentials: { accessKeyId: "x", secretAccessKey: "x" } }).send(new InitiateAuthCommand({ ClientId: appClientId(other.publicKey), AuthFlow: "USER_PASSWORD_AUTH", AuthParameters: { USERNAME: "marcus", PASSWORD: "MapleRidge1!" } }));
    expect(auth.AuthenticationResult?.IdToken).toBeTruthy();
  });

  it("new keys: the pool and client are renamed to match, and the old secret stops working", async () => {
    const sb = srv.core.createSandbox({ name: "rotating" });
    srv.core.setAppEnabled(sb.id, "aws", true);
    const old = new CognitoIdentityProviderClient({ endpoint: `${base()}/cognito-idp`, region, credentials: { accessKeyId: "x", secretAccessKey: "x" } });
    await old.send(new InitiateAuthCommand({ ClientId: appClientId(sb.publicKey), AuthFlow: "USER_PASSWORD_AUTH", AuthParameters: { USERNAME: "dana", PASSWORD: "MapleRidge1!" } }));
    const fresh = srv.core.rotateKeys(sb.id)!;
    const auth = await old.send(new InitiateAuthCommand({ ClientId: appClientId(fresh.publicKey), AuthFlow: "USER_PASSWORD_AUTH", AuthParameters: { USERNAME: "dana", PASSWORD: "MapleRidge1!" } }));
    const { payload } = await jwtVerify(auth.AuthenticationResult!.IdToken!, createRemoteJWKSet(new URL(`${base()}/cognito-idp/${userPoolId(fresh.publicKey)}/.well-known/jwks.json`)));
    expect(payload.aud).toBe(appClientId(fresh.publicKey));
    await expect(new S3Client({ endpoint: base(), forcePathStyle: true, region, credentials: { accessKeyId: sb.publicKey, secretAccessKey: sb.secretKey } }).send(new ListBucketsCommand({}))).rejects.toMatchObject({ name: "InvalidAccessKeyId" });
  });

  it("records survive the emulator being rebuilt, and a real restart", async () => {
    await s3().send(new PutObjectCommand({ Bucket: DOCS, Key: "keep.txt", Body: "still here" }));
    dropEmulators(srv.sandbox.id);
    expect(await (await s3().send(new GetObjectCommand({ Bucket: DOCS, Key: "keep.txt" }))).Body!.transformToString()).toBe("still here");

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lk-aws-"));
    const first = await startTestServer({ memory: false, dataDir: dir, apps: ["aws"] });
    const c1 = { accessKeyId: first.sandbox.publicKey, secretAccessKey: first.sandbox.secretKey };
    await new S3Client({ endpoint: `${first.url}/aws`, forcePathStyle: true, region, credentials: c1 }).send(new PutObjectCommand({ Bucket: DOCS, Key: "restart.txt", Body: "before the restart" }));
    await new CognitoIdentityProviderClient({ endpoint: `${first.url}/aws/cognito-idp`, region, credentials: { accessKeyId: "x", secretAccessKey: "x" } }).send(new SignUpCommand({ ClientId: appClientId(first.sandbox.publicKey), Username: "kept", Password: "KeptPass1!" }));
    await first.stop();
    dropEmulators(first.sandbox.id);
    const second = await startTestServer({ memory: false, dataDir: dir, apps: ["aws"] });
    try {
      const c2 = { accessKeyId: second.sandbox.publicKey, secretAccessKey: second.sandbox.secretKey };
      const got = await new S3Client({ endpoint: `${second.url}/aws`, forcePathStyle: true, region, credentials: c2 }).send(new GetObjectCommand({ Bucket: DOCS, Key: "restart.txt" }));
      expect(await got.Body!.transformToString()).toBe("before the restart");
      const idp2 = new CognitoIdentityProviderClient({ endpoint: `${second.url}/aws/cognito-idp`, region, credentials: { accessKeyId: "x", secretAccessKey: "x" } });
      await idp2.send(new ConfirmSignUpCommand({ ClientId: appClientId(second.sandbox.publicKey), Username: "kept", ConfirmationCode: "123456" }));
    } finally {
      await second.stop();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("the saved state never holds the sandbox's keys", () => {
    const text = JSON.stringify(srv.core.store.loadDoc(srv.sandbox.id, "aws"));
    expect(text).not.toContain(srv.sandbox.secretKey);
    expect(text).not.toContain(srv.sandbox.publicKey);
  });
});
