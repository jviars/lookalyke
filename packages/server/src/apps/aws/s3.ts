/**
 * S3 on top of emulate's plugin. The plugin answers buckets and objects (list, put, get, head, delete, copy, presigned
 * POST); Lookalyke adds what the AWS SDK of today sends and expects back:
 *
 *   - `aws-chunked` bodies (the SDK streams uploads as STREAMING-UNSIGNED-PAYLOAD-TRAILER with a CRC32 trailer) are
 *     read back into the object's real bytes before the plugin stores them;
 *   - checksums (`x-amz-checksum-crc32|crc32c|sha1|sha256|crc64nvme`, from a header, a trailer or a presigned URL's
 *     query) and `Content-MD5` are checked where they can be computed (a mismatch is S3's BadDigest), kept with the
 *     object, and returned by PutObject and by GetObject/HeadObject with `x-amz-checksum-mode: ENABLED`
 *     (docs.aws.amazon.com/AmazonS3/latest/API/API_GetObject.html: "only present if the checksum was uploaded with the
 *     object"; "Objects that you upload using PutObject use the full object checksum type");
 *   - user metadata on HeadObject, Content-Disposition / Cache-Control / Content-Encoding / Content-Language / Expires
 *     kept and returned, the `response-*` overrides of a presigned GET, `Range` requests, `x-amz-copy-source` decoded
 *     and `x-amz-metadata-directive: REPLACE`, DeleteObjects, GetBucketLocation;
 *   - presigned POST: the policy's signature, expiry and every condition (exact-match, `eq`, `starts-with`,
 *     `content-length-range`), `${filename}` in the key, x-amz-meta-* fields, `success_action_redirect`;
 *   - bucket names checked the way S3 does; sub-resources the plugin has no answer for are NotImplemented (501)
 *     instead of a wrong answer (a `PUT /bucket?cors` would otherwise "create" the bucket again).
 */
import crypto from "node:crypto";
import { getAwsStore } from "@emulators/aws";
import type { Lk } from "../../define-app.js";
import { currentLk, type EmulatorParts } from "../kit.js";
import { render, type AwsErr } from "./errors.js";
import { amzDateMs, MAX_PRESIGN_SECONDS, parseCredential, signingKey, sameHex } from "./sigv4.js";
import { CHECKSUMS, checksum, escapeXml, type ChecksumAlg } from "./util.js";

export const INNER = "x-lookalyke-inner";

/** What the outer check learnt about this request, for the part that runs inside the emulator. */
interface S3Info {
  checksum?: { alg: ChecksumAlg; value: string };
  headers: Record<string, string>;
  meta?: Record<string, string>;
}
const info = new WeakMap<Lk<any>, S3Info>();

const STORED_HEADERS = ["content-disposition", "cache-control", "content-encoding", "content-language", "expires"];
const BUCKET_QUERY = new Set(["list-type", "prefix", "delimiter", "max-keys", "continuation-token", "start-after", "encoding-type", "fetch-owner", "x-id", "location", "delete", "marker"]);
const OBJECT_QUERY = new Set(["x-id", "versionId", "response-content-type", "response-content-disposition", "response-cache-control", "response-content-encoding", "response-content-language", "response-expires", "partNumber"]);
/** Bucket names that would collide with the other services' paths here. */
export const RESERVED_BUCKETS = new Set(["sqs", "sts", "iam", "kms", "cognito-idp", "cognito-identity", "_inspector", "_emulate", "__lookalyke"]);

export function s3Path(sub: string): { bucket?: string; key?: string } {
  const rest = sub.replace(/^\//, "");
  if (!rest) return {};
  const i = rest.indexOf("/");
  const dec = (s: string) => {
    try {
      return decodeURIComponent(s);
    } catch {
      return s;
    }
  };
  if (i < 0) return { bucket: dec(rest) };
  const key = rest.slice(i + 1);
  return { bucket: dec(rest.slice(0, i)), key: key ? dec(key) : undefined };
}

const err = (status: number, code: string, message: string, extra?: Record<string, string>): AwsErr => ({ status, code, message, extra });

/** S3's rule: 3 to 63 characters, lowercase letters, digits, dots and hyphens, starting and ending with a letter or digit. */
export function badBucketName(name: string): string | null {
  if (RESERVED_BUCKETS.has(name)) return `The bucket name "${name}" is valid on S3 but is taken here by Lookalyke's path for another AWS service. Pick another name.`;
  if (!/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(name) || name.includes("..") || /^\d+\.\d+\.\d+\.\d+$/.test(name)) return "The specified bucket is not valid.";
  return null;
}

const userQuery = (url: URL) => [...url.searchParams.keys()].filter((k) => !/^x-amz-/i.test(k));

/**
 * Before the plugin: the body's real bytes, checksums, and requests it would answer wrongly. Returns the request to
 * hand on, or an S3 error.
 */
export async function s3Before(req: Request, lk: Lk<any>, body: Buffer, trailers: Record<string, string>, streaming: boolean): Promise<Request | AwsErr> {
  const url = new URL(req.url);
  const { bucket, key } = s3Path(url.pathname);
  const m = req.method;
  const q = userQuery(url);
  if (bucket && !key && q.some((k) => !BUCKET_QUERY.has(k))) return err(501, "NotImplemented", `Lookalyke's S3 does not do the ?${q.find((k) => !BUCKET_QUERY.has(k))} sub-resource yet.`);
  if (bucket && key && q.some((k) => !OBJECT_QUERY.has(k))) return err(501, "NotImplemented", `Lookalyke's S3 does not do the ?${q.find((k) => !OBJECT_QUERY.has(k))} sub-resource yet (multipart uploads, tagging and ACLs are not covered).`);
  if (m === "PUT" && bucket && !key) {
    const bad = badBucketName(bucket);
    if (bad) return err(400, "InvalidBucketName", bad, { BucketName: bucket });
  }
  const headers = new Headers(req.headers);
  if (m === "PUT" && bucket && key) {
    const copy = headers.get("x-amz-copy-source");
    if (copy) {
      // "The value must be URL-encoded"; a version id may follow.
      headers.set("x-amz-copy-source", decodeURIComponent(copy.split("?")[0]!));
      info.set(lk, { headers: {} });
      return new Request(req.url, { method: m, headers, body: undefined });
    }
    const md5 = headers.get("content-md5");
    if (md5) {
      if (!/^[A-Za-z0-9+/]{22}==$/.test(md5)) return err(400, "InvalidDigest", "The Content-MD5 you specified was invalid.");
      if (crypto.createHash("md5").update(body).digest("base64") !== md5) return err(400, "BadDigest", "The Content-MD5 you specified did not match what we received.");
    }
    let sum: S3Info["checksum"];
    for (const alg of CHECKSUMS) {
      const sent = headers.get(`x-amz-checksum-${alg}`) ?? trailers[`x-amz-checksum-${alg}`] ?? url.searchParams.get(`x-amz-checksum-${alg}`);
      if (!sent) continue;
      const want = checksum(alg, body);
      if (want !== null && want !== sent) return err(400, "BadDigest", `The ${alg.toUpperCase()} you specified did not match the calculated checksum.`);
      sum = { alg, value: sent };
    }
    const keep: Record<string, string> = {};
    for (const h of STORED_HEADERS) {
      let v = headers.get(h);
      if (h === "content-encoding" && v) v = v.split(",").map((s) => s.trim()).filter((s) => s && s !== "aws-chunked").join(", ");
      if (v) keep[h] = v;
    }
    info.set(lk, { checksum: sum, headers: keep });
    if (streaming) {
      for (const h of ["content-encoding", "x-amz-decoded-content-length", "x-amz-trailer", "transfer-encoding"]) headers.delete(h);
    }
    headers.delete("content-length");
    return new Request(req.url, { method: m, headers, body: new Uint8Array(body) });
  }
  if (m === "GET" || m === "HEAD" || m === "DELETE") return new Request(req.url, { method: m, headers });
  headers.delete("content-length");
  return new Request(req.url, { method: m, headers, body: body.length ? new Uint8Array(body) : undefined });
}

/* ------------------------------------------------------------------ */
/* Presigned POST (a browser form, no Authorization header)            */
/* ------------------------------------------------------------------ */

/**
 * Check a browser form upload against its policy, then hand the plugin a form it can store. S3's rules: the form
 * carries X-Amz-Algorithm, X-Amz-Credential, X-Amz-Date, Policy (base64 JSON) and X-Amz-Signature, the hex HMAC of
 * the base64 policy with the SigV4 signing key; the policy has an expiration and conditions, and every field except
 * the policy, the signature, the file and `x-ignore-*` ones must be named by a condition.
 */
export async function presignedPost(req: Request, lk: Lk<any>, body: Buffer, bucket: string): Promise<Request | Response | AwsErr> {
  let fd: FormData;
  try {
    fd = await new Response(new Uint8Array(body), { headers: { "content-type": req.headers.get("content-type") ?? "" } }).formData();
  } catch {
    return err(400, "MalformedPOSTRequest", "The body of your POST request is not well-formed multipart/form-data.");
  }
  const fields: Record<string, string> = {};
  let file: File | null = null;
  for (const [k, v] of fd) {
    if (typeof v === "string") fields[k.toLowerCase()] = v;
    else if (k.toLowerCase() === "file") file = v as File;
  }
  const cred = parseCredential(fields["x-amz-credential"] ?? "");
  if (!cred || cred.accessKeyId !== lk.sandbox.publicKey) return err(403, "InvalidAccessKeyId", "The AWS Access Key Id you provided does not exist in our records.");
  if ((fields["x-amz-algorithm"] ?? "") !== "AWS4-HMAC-SHA256" || !fields.policy || !fields["x-amz-signature"] || !fields["x-amz-date"]) return err(400, "InvalidArgument", "Bucket POST must contain the fields X-Amz-Algorithm, X-Amz-Credential, X-Amz-Date, Policy and X-Amz-Signature.");
  const want = crypto.createHmac("sha256", signingKey(lk.sandbox.secretKey, cred.date, cred.region, cred.service)).update(fields.policy).digest("hex");
  if (!sameHex(fields["x-amz-signature"], want)) return err(403, "SignatureDoesNotMatch", "The request signature we calculated does not match the signature you provided. Check your key and signing method.");
  let policy: any;
  try {
    policy = JSON.parse(Buffer.from(fields.policy, "base64").toString("utf8"));
  } catch {
    return err(400, "InvalidPolicyDocument", "Invalid Policy: Invalid JSON.");
  }
  if (typeof policy?.expiration !== "string") return err(400, "InvalidPolicyDocument", "Invalid Policy: Policy missing expiration.");
  if (!(Date.parse(policy.expiration) > Date.now())) return err(403, "AccessDenied", "Invalid according to Policy: Policy expired.");
  if (!Number.isFinite(amzDateMs(fields["x-amz-date"]))) return err(400, "InvalidArgument", "X-Amz-Date must be in the ISO8601 Long Format \"yyyyMMdd'T'HHmmss'Z'\".");
  if (!file) return err(400, "InvalidArgument", "POST requires exactly one file upload per request.");
  const fileName = file.name || "";
  const value = (name: string) => (name === "bucket" ? bucket : (fields[name] ?? ""));
  const covered = new Set<string>(["bucket"]);
  const failed = (c: unknown) => err(403, "AccessDenied", `Invalid according to Policy: Policy Condition failed: ${JSON.stringify(c)}`);
  for (const c of Array.isArray(policy.conditions) ? policy.conditions : []) {
    if (Array.isArray(c)) {
      const [op, rawField, arg] = c as [string, string, any];
      if (op === "content-length-range") {
        if (file.size < Number(rawField) || file.size > Number(arg)) return err(400, "EntityTooLarge", "Your proposed upload exceeds the maximum allowed size.");
        continue;
      }
      const name = String(rawField ?? "").replace(/^\$/, "").toLowerCase();
      covered.add(name);
      const v = name === "key" ? value("key").replace("${filename}", fileName) : value(name);
      if (op === "eq" && v !== String(arg)) return failed(c);
      if (op === "starts-with" && !v.startsWith(String(arg ?? ""))) return failed(c);
    } else if (c && typeof c === "object") {
      for (const [k, v] of Object.entries(c)) {
        const name = k.toLowerCase();
        covered.add(name);
        if (value(name) !== String(v)) return failed(c);
      }
    }
  }
  const extra = Object.keys(fields).filter((k) => !covered.has(k) && !["policy", "x-amz-signature", "file"].includes(k) && !k.startsWith("x-ignore-"));
  if (extra.length) return err(403, "AccessDenied", `Invalid according to Policy: Extra input fields: ${extra.join(", ")}`);

  // Hand the plugin the form it understands: the key with ${filename} filled in, the file last.
  const out = new FormData();
  for (const [k, v] of fd) {
    if (typeof v !== "string") continue;
    out.append(k, k.toLowerCase() === "key" ? v.replace("${filename}", fileName) : v);
  }
  out.append("file", file, fileName || "file");
  const meta: Record<string, string> = {};
  for (const [k, v] of Object.entries(fields)) if (k.startsWith("x-amz-meta-")) meta[k.slice("x-amz-meta-".length)] = v;
  const keep: Record<string, string> = {};
  for (const h of STORED_HEADERS) if (fields[h]) keep[h] = fields[h]!;
  info.set(lk, { headers: keep, meta });
  const headers = new Headers(req.headers);
  headers.delete("content-type");
  headers.delete("content-length");
  return new Request(req.url, { method: "POST", headers, body: out });
}

/** S3 sends the browser on to `success_action_redirect` with the bucket, key and ETag in its query. */
export function afterPresignedPost(res: Response, form: Record<string, string>, bucket: string): Response {
  const to = form["success_action_redirect"] ?? form["redirect"];
  if (!to || res.status >= 300) return res;
  try {
    const u = new URL(to);
    if (!/^https?:$/.test(u.protocol)) return res;
    u.searchParams.set("bucket", bucket);
    u.searchParams.set("key", form.key ?? "");
    u.searchParams.set("etag", res.headers.get("etag") ?? "");
    return new Response(null, { status: 303, headers: { location: u.toString() } });
  } catch {
    return res;
  }
}

/* ------------------------------------------------------------------ */
/* After the plugin, outside: Range and the response-* overrides        */
/* ------------------------------------------------------------------ */

export async function s3After(req: Request, res: Response): Promise<Response> {
  const url = new URL(req.url);
  const { bucket, key } = s3Path(url.pathname);
  if (req.method !== "GET" || !bucket || !key || res.status !== 200) return res;
  const headers = new Headers(res.headers);
  for (const [q, h] of [["response-content-type", "content-type"], ["response-content-disposition", "content-disposition"], ["response-cache-control", "cache-control"], ["response-content-encoding", "content-encoding"], ["response-content-language", "content-language"], ["response-expires", "expires"]] as const) {
    const v = url.searchParams.get(q);
    if (v) headers.set(h, v);
  }
  headers.set("accept-ranges", "bytes");
  const range = /^bytes=(\d*)-(\d*)$/.exec(req.headers.get("range")?.trim() ?? "");
  if (!range || (!range[1] && !range[2])) return new Response(res.body, { status: 200, headers });
  const all = Buffer.from(await res.arrayBuffer());
  let start = range[1] ? Number(range[1]) : Math.max(0, all.length - Number(range[2]));
  let end = range[1] ? (range[2] ? Math.min(Number(range[2]), all.length - 1) : all.length - 1) : all.length - 1;
  if (start >= all.length || start > end) {
    return render("s3", "GET", "", { status: 416, code: "InvalidRange", message: "The requested range is not satisfiable", extra: { RangeRequested: req.headers.get("range") ?? "", ActualObjectSize: String(all.length) } });
  }
  headers.set("content-range", `bytes ${start}-${end}/${all.length}`);
  headers.set("content-length", String(end - start + 1));
  // A part of an object has no whole-object checksum.
  for (const alg of CHECKSUMS) headers.delete(`x-amz-checksum-${alg}`);
  return new Response(new Uint8Array(all.subarray(start, end + 1)), { status: 206, headers });
}

/* ------------------------------------------------------------------ */
/* Inside the emulator (where the store is)                            */
/* ------------------------------------------------------------------ */

const xml = (body: string, status = 200) => new Response(`<?xml version="1.0" encoding="UTF-8"?>\n${body}`, { status, headers: { "content-type": "application/xml" } });

export function extendS3({ app, store }: EmulatorParts) {
  const aws = () => getAwsStore(store);
  const find = (bucket: string, key: string) => aws().s3Objects.findBy("bucket_name", bucket).find((o) => o.key === key);

  app.use("*", async (c: any, next: () => Promise<void>) => {
    const req: Request = c.req.raw;
    if (req.headers.get(INNER)) return next();
    const url = new URL(req.url);
    const first = url.pathname.split("/")[1] ?? "";
    if (first === "__lookalyke" || (RESERVED_BUCKETS.has(first) && (req.method === "POST" || first === "cognito-idp"))) return next();
    const { bucket, key } = s3Path(url.pathname);
    const lk = currentLk();
    if (!bucket || !lk) return next();
    const m = req.method;

    // GetBucketLocation: an empty LocationConstraint means us-east-1.
    if (m === "GET" && !key && url.searchParams.has("location")) {
      if (!aws().s3Buckets.findOneBy("bucket_name", bucket)) return render("s3", m, "", err(404, "NoSuchBucket", "The specified bucket does not exist.", { BucketName: bucket }));
      return xml(`<LocationConstraint xmlns="http://s3.amazonaws.com/doc/2006-03-01/"/>`);
    }
    // DeleteObjects: POST /bucket?delete with <Delete><Object><Key>..</Key></Object>..<Quiet>true</Quiet></Delete>.
    if (m === "POST" && !key && url.searchParams.has("delete")) {
      if (!aws().s3Buckets.findOneBy("bucket_name", bucket)) return render("s3", m, "", err(404, "NoSuchBucket", "The specified bucket does not exist.", { BucketName: bucket }));
      const text = await req.clone().text();
      const quiet = /<Quiet>\s*true\s*<\/Quiet>/i.test(text);
      const unxml = (s: string) => s.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&#(\d+);/g, (_m, d) => String.fromCharCode(Number(d))).replace(/&amp;/g, "&");
      const keys = [...text.matchAll(/<Object>[\s\S]*?<Key>([\s\S]*?)<\/Key>[\s\S]*?<\/Object>/g)].map((x) => unxml(x[1]!));
      if (keys.length > 1000) return render("s3", m, "", err(400, "MalformedXML", "The XML you provided was not well-formed or did not validate against our published schema."));
      for (const k of keys) {
        const o = find(bucket, k);
        if (o) aws().s3Objects.delete(o.id);
      }
      return xml(`<DeleteResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/">${quiet ? "" : keys.map((k) => `<Deleted><Key>${escapeXml(k)}</Key></Deleted>`).join("")}</DeleteResult>`);
    }
    if (!key && !(m === "POST")) return next();
    const mine = info.get(lk);
    const res: Response = await app.fetch(new Request(req.url, { method: m, headers: [...[...req.headers].filter(([h]) => h !== "content-length"), [INNER, "1"]], body: m === "GET" || m === "HEAD" ? undefined : await req.clone().arrayBuffer() }));
    const headers = new Headers(res.headers);
    const ok = res.status >= 200 && res.status < 300;

    if (m === "PUT" && key && ok) {
      const o = find(bucket, key);
      if (o) {
        const copy = req.headers.get("x-amz-copy-source");
        let extra: any = { checksum: mine?.checksum, headers: mine?.headers ?? {} };
        const patch: Record<string, unknown> = {};
        if (copy) {
          const n = copy.replace(/^\//, "");
          const src = find(n.slice(0, n.indexOf("/")), n.slice(n.indexOf("/") + 1));
          extra = (src as any)?.lk ?? { headers: {} };
          if ((req.headers.get("x-amz-metadata-directive") ?? "").toUpperCase() === "REPLACE") {
            const meta: Record<string, string> = {};
            for (const [h, v] of req.headers) if (h.startsWith("x-amz-meta-")) meta[h.slice(11)] = v;
            patch.metadata = meta;
            if (req.headers.get("content-type")) patch.content_type = req.headers.get("content-type");
            const keep: Record<string, string> = {};
            for (const h of STORED_HEADERS) if (req.headers.get(h)) keep[h] = req.headers.get(h)!;
            extra = { ...extra, headers: keep };
          }
        }
        aws().s3Objects.update(o.id, { ...patch, lk: extra } as any);
        if (extra.checksum) {
          headers.set(`x-amz-checksum-${extra.checksum.alg}`, extra.checksum.value);
          headers.set("x-amz-checksum-type", "FULL_OBJECT");
        }
      }
    } else if (m === "POST" && !key && ok) {
      // A presigned POST: keep its x-amz-meta-* fields and content headers.
      const form = mine?.meta ? mine : null;
      if (form) {
        const k = (await formKey(req)) ?? "";
        const o = find(bucket, k);
        if (o) aws().s3Objects.update(o.id, { metadata: form.meta ?? {}, lk: { headers: form.headers } } as any);
        if (o) headers.set("etag", `"${o.etag}"`);
      }
    } else if ((m === "GET" || m === "HEAD") && key && res.status === 200) {
      const o: any = find(bucket, key);
      if (o) {
        for (const [h, v] of Object.entries((o.lk?.headers ?? {}) as Record<string, string>)) headers.set(h, v);
        for (const [k2, v] of Object.entries((o.metadata ?? {}) as Record<string, string>)) headers.set(`x-amz-meta-${k2}`, v);
        const mode = (req.headers.get("x-amz-checksum-mode") ?? url.searchParams.get("x-amz-checksum-mode") ?? "").toUpperCase();
        if (mode === "ENABLED" && o.lk?.checksum) {
          headers.set(`x-amz-checksum-${o.lk.checksum.alg}`, o.lk.checksum.value);
          headers.set("x-amz-checksum-type", "FULL_OBJECT");
        }
        if (m === "HEAD") headers.set("content-type", o.content_type);
        headers.set("accept-ranges", "bytes");
      }
    } else if ((m === "GET" || m === "HEAD") && key && res.status === 404 && m === "HEAD") {
      return new Response(null, { status: 404, headers: { "content-type": "application/xml" } });
    }
    return new Response(m === "HEAD" ? null : res.body, { status: res.status, statusText: res.statusText, headers });
  });
}

async function formKey(req: Request): Promise<string | null> {
  try {
    const fd = await req.clone().formData();
    for (const [k, v] of fd) if (k.toLowerCase() === "key" && typeof v === "string") return v;
  } catch {
    /* not a form */
  }
  return null;
}

export { MAX_PRESIGN_SECONDS };
