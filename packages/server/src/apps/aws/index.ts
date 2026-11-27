import { awsPlugin } from "@emulators/aws";
import { defineApp, type Lk } from "../../define-app.js";
import { emulateState } from "../../emulate-adapter.js";
import { consentError, dataPanel, htmlResponse, isInternal, mountPlugin, withResponseBody } from "../kit.js";
import { pruneTemp, verify, type TempCred } from "./auth.js";
import { cognitoSandbox, extendCognito, PUBLIC_IDENTITY, PUBLIC_IDP } from "./cognito.js";
import { actionOf, describeAws, refusalNote } from "./describe.js";
import { forStatus, missingAuth, render, rootService, serviceOf, unknownKey, type AwsErr, type Service } from "./errors.js";
import { afterPresignedPost, extendS3, presignedPost, s3After, s3Before, s3Path } from "./s3.js";
import { BUCKETS, baseSeed, busySpringWeek, KEY_USER, QUEUE } from "./seed.js";
import { extendSqs } from "./sqs.js";
import { awsTriggers, extendTriggers } from "./triggers.js";
import { accountId, jwtClaims, PLUGIN_ACCOUNT } from "./util.js";

const state = () => ({ ...emulateState(), seed: null as string | null, temp: {} as Record<string, TempCred> });
export type AwsState = ReturnType<typeof state>;

const PREFIX_FREE = new Set<Service>(["sqs", "sts", "iam", "kms"]);
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** The paths this app may have been reached under: the client signed the whole path, prefix included. */
const prefixes = (lk: Lk<any>) => [...new Set([new URL(lk.appUrl).pathname.replace(/\/$/, ""), "/aws"])];

const subOf = (pathname: string) => pathname.replace(/^\/aws(?=\/|$)/, "") || "/";

/** Which unsigned calls AWS answers: the ones the SDK itself sends with no signature. */
function unsignedAllowed(service: Service, req: Request, body: Buffer): boolean {
  const target = (req.headers.get("x-amz-target") ?? "").replace(/^[^.]*\./, "");
  if (service === "oauth") return true;
  if (service === "cognito-idp") return PUBLIC_IDP.has(target);
  if (service === "cognito-identity") return PUBLIC_IDENTITY.has(target);
  if (service === "sts") return ["AssumeRoleWithWebIdentity"].includes(new URLSearchParams(body.toString("utf8")).get("Action") ?? "");
  if (service === "s3") {
    const { bucket, key } = s3Path(new URL(req.url).pathname);
    return req.method === "POST" && !!bucket && !key && /multipart\/form-data/i.test(req.headers.get("content-type") ?? "");
  }
  return false;
}

function formFields(body: Buffer, ct: string): Promise<Record<string, string>> {
  return new Response(new Uint8Array(body), { headers: { "content-type": ct } })
    .formData()
    .then((fd) => {
      const o: Record<string, string> = {};
      for (const [k, v] of fd) if (typeof v === "string") o[k.toLowerCase()] = v;
      return o;
    })
    .catch(() => ({}));
}

/** Temporary keys the plugin made: swap their id for one that names this sandbox, and remember the pair. */
function keepTemp(lk: Lk<AwsState>, _id: string, secret: string, token: string, expiresAt: number, arn: string, userId: string): string {
  const mine = lk.token("ASIA");
  lk.state.temp ??= {};
  lk.state.temp[mine] = { secret, token, expiresAt, arn, userId };
  return mine;
}

async function around(req: Request, lk: Lk<AwsState>, run: (req: Request) => Promise<Response>): Promise<Response> {
  if (isInternal(lk)) return run(req);
  const url = new URL(req.url);
  let sub = url.pathname;
  let service = serviceOf(sub, req.method);
  const ct = req.headers.get("content-type") ?? "";
  const raw = req.method === "GET" || req.method === "HEAD" ? Buffer.alloc(0) : Buffer.from(await req.arrayBuffer());
  // One address for every service (AWS_ENDPOINT_URL): a POST to the root goes to the service it is for.
  const rooted = sub === "/" && req.method === "POST" ? rootService(req.headers, raw.toString("utf8")) : null;
  if (rooted) service = rooted;
  const refuse = (e: AwsErr) => {
    lk.note(refusalNote(service, e.code, e.message));
    return render(service, req.method, ct, e);
  };
  // emulate's own pages (its inspector, its fonts) are not AWS's.
  if (/^\/(_inspector|_emulate|__lookalyke)(\/|$)/.test(sub)) return render("s3", req.method, ct, { status: 404, code: "NoSuchBucket", message: "The specified bucket does not exist.", extra: { BucketName: sub.split("/")[1]! } });
  pruneTemp(lk.state);
  const v = verify(req, lk, service, raw, prefixes(lk));
  if (v.kind === "error") return refuse(v.error);
  if (v.kind === "none" && !unsignedAllowed(service, req, raw)) return refuse(missingAuth(service, "This call needs a Signature Version 4 signature: sign it with the sandbox's public key as the access key id and its secret key as the secret access key."));
  let body = v.body;
  if (rooted) {
    url.pathname = `/${rooted}/`;
    sub = url.pathname;
  }
  const headers = new Headers(req.headers);
  headers.delete("content-length");
  // The plugin knows the sandbox's key as its bearer token (the IAM user `lookalyke`); a checked signature stands for it.
  if (v.kind === "signed") headers.set("authorization", `Bearer ${lk.sandbox.secretKey}`);
  const acct = accountId(lk.sandbox.publicKey);
  const action = actionOf(service, req.method, sub, url.searchParams, req.headers, body);
  let forward: Request;
  let postForm: Record<string, string> | null = null;
  const { bucket } = s3Path(sub);

  if (service === "s3" && v.kind === "none") {
    postForm = await formFields(body, ct);
    const r = await presignedPost(new Request(url, { method: "POST", headers, body: new Uint8Array(body) }), lk, body, bucket!);
    if ("code" in r && !(r instanceof Response)) return refuse(r);
    forward = r as Request;
  } else if (service === "s3") {
    const r = await s3Before(new Request(url, { method: req.method, headers, body: raw.length ? new Uint8Array(raw) : undefined }), lk, body, v.kind === "signed" ? v.trailers : {}, v.kind === "signed" && v.streaming);
    if (!(r instanceof Request)) return refuse(r);
    forward = r;
  } else if (PREFIX_FREE.has(service)) {
    // The plugin writes one account id everywhere; this sandbox has its own.
    const text = body.toString("utf8").split(acct).join(PLUGIN_ACCOUNT);
    const target = new URL(url);
    target.pathname = target.pathname.split(acct).join(PLUGIN_ACCOUNT);
    body = Buffer.from(text, "utf8");
    forward = new Request(target, { method: req.method, headers, body: body.length ? text : undefined });
  } else forward = new Request(url, { method: req.method, headers, body: body.length ? new Uint8Array(body) : undefined });

  const sqsJson = service === "sqs" && /x-amz-json-1\.0/i.test(ct);
  let res = await run(forward);
  let waited = 0;
  // Long polling: "If a message is available, the call returns sooner than WaitTimeSeconds" (up to 20 seconds).
  if (sqsJson && action === "ReceiveMessage" && res.status === 200) {
    let input: any = {};
    try {
      input = JSON.parse(body.toString("utf8"));
    } catch {
      /* the plugin already answered it */
    }
    const wait = Math.min(20, Number(input.WaitTimeSeconds) || 0);
    const started = Date.now();
    const has = async (r: Response) => {
      try {
        return JSON.parse(await r.clone().text()).Messages?.length > 0;
      } catch {
        return true;
      }
    };
    while (wait > 0 && !(await has(res)) && Date.now() - started < wait * 1000) {
      await sleep(Math.min(200, wait * 1000 - (Date.now() - started)));
      res = await run(new Request(forward.url, { method: "POST", headers, body: body.toString("utf8") }));
      if (res.status !== 200) break;
    }
    waited = Math.round((Date.now() - started) / 1000);
  }

  if (service === "s3") {
    res = await s3After(req, res);
    if (postForm) res = afterPresignedPost(res, postForm, bucket!);
  } else if (PREFIX_FREE.has(service) || service === "cognito-identity") {
    let text = await res.text();
    text = text.split(PLUGIN_ACCOUNT).join(acct);
    // Queue URLs point at this sandbox's address as it is now.
    text = text.replace(new RegExp(`https?:\\/\\/[^"<\\s]*?\\/sqs\\/${acct}\\/`, "g"), `${lk.appUrl}/sqs/${acct}/`);
    if (service === "sts" && res.status === 200) {
      if (action === "AssumeRole") {
        // AWS names the session `arn:aws:sts::<account>:assumed-role/<role name>/<session name>`.
        text = text.replace(/<Arn>arn:aws:iam::(\d{12}):role\/(?:[^<]*\/)?([^/<]+)\/([^<]+)<\/Arn>/, (_m, a, role, session) => `<Arn>arn:aws:sts::${a}:assumed-role/${role}/${session}</Arn>`);
      }
      if (action === "AssumeRole" || action === "AssumeRoleWithWebIdentity") {
        const arn = /<AssumedRoleUser>\s*<Arn>([^<]+)<\/Arn>\s*<AssumedRoleId>([^<]+)<\/AssumedRoleId>/.exec(text);
        text = text.replace(/<AccessKeyId>([^<]+)<\/AccessKeyId>(\s*)<SecretAccessKey>([^<]+)<\/SecretAccessKey>(\s*)<SessionToken>([^<]+)<\/SessionToken>(\s*)<Expiration>([^<]+)<\/Expiration>/, (_m, id, s1, secret, s2, token, s3, exp) => {
          const mine = keepTemp(lk, id, secret, token, Date.parse(exp), arn?.[1] ?? "", arn?.[2] ?? "");
          return `<AccessKeyId>${mine}</AccessKeyId>${s1}<SecretAccessKey>${secret}</SecretAccessKey>${s2}<SessionToken>${token}</SessionToken>${s3}<Expiration>${exp}</Expiration>`;
        });
      }
      if (action === "GetCallerIdentity" && v.kind === "signed" && v.temp) {
        text = text.replace(/<Arn>[^<]*<\/Arn>/, `<Arn>${v.temp.arn}</Arn>`).replace(/<UserId>[^<]*<\/UserId>/, `<UserId>${v.temp.userId}</UserId>`);
      }
    }
    if (service === "cognito-identity" && action === "GetCredentialsForIdentity" && res.status === 200) {
      try {
        const j = JSON.parse(text);
        const c = j.Credentials;
        if (c?.AccessKeyId) {
          const session = "CognitoIdentityCredentials";
          c.AccessKeyId = keepTemp(lk, c.AccessKeyId, c.SecretKey, c.SessionToken, Number(c.Expiration) * 1000, `arn:aws:sts::${acct}:assumed-role/signed-in-crew/${session}`, `AROA${accountId(`${lk.sandbox.publicKey}:role`).slice(0, 12)}:${session}`);
          text = JSON.stringify(j);
        }
      } catch {
        /* leave it */
      }
    }
    res = withResponseBody(res, text);
  }

  const resText = res.headers.get("content-type")?.match(/xml|json|text/) && (res.status >= 400 || !(service === "s3" && action === "GetObject")) ? await res.clone().text() : "";
  lk.note(describeAws({ service, method: req.method, path: sub, query: url.searchParams, headers: req.headers, body, status: res.status, res: resText, resHeaders: res.headers, presigned: v.kind === "signed" && v.how === "query", waited }));
  return res;
}

/**
 * AWS: S3, SQS, STS, IAM, KMS and Cognito (user pools, the hosted UI, identity pools), answered by emulate's AWS plugin
 * and kept per sandbox. Point each AWS SDK client at `<address>/aws` (S3, with `forcePathStyle: true`) or
 * `<address>/aws/<service>` (sqs, sts, iam, kms, cognito-idp, cognito-identity), with the sandbox's public key as the
 * access key id and its secret key as the secret access key.
 *
 * What Lookalyke adds: real SigV4 checking (headers, presigned URLs, presigned POST policies, signed chunks) in each
 * service's own error format; the bytes of streamed (aws-chunked) uploads and their checksums; a per-sandbox account
 * id, user pool, app client and identity pool; temporary keys from STS and identity pools that can sign requests;
 * SQS batches, visibility changes, message attributes and long polling; our own hosted-UI sign-in card; Activity
 * sentences, the Saved data tab, triggers and seed data.
 */
export default defineApp<AwsState>({
  id: "aws",
  name: "AWS",
  path: "/aws",
  category: "Storage and data",
  auth: [{ kind: "aws-sigv4" }],
  error: (status, message, c) => {
    const url = new URL(c.req.url);
    const sub = subOf(url.pathname);
    const service = (sub === "/" && c.req.method === "POST" ? rootService(new Headers(c.req.header()), "") : null) ?? serviceOf(sub, c.req.method);
    const hint = "Lookalyke: the access key id is the sandbox's public key (lk_public_...) and the secret access key is its secret key; Connect shows both.";
    let e = message.startsWith("Invalid API key") ? unknownKey(service, hint) : message.startsWith("No API key") ? missingAuth(service, hint) : forStatus(service, status, message);
    if (message.startsWith("No API key")) {
      // An unsigned call that names an app client, pool or identity pool no sandbox has.
      const target = (c.req.header("x-amz-target") ?? "").replace(/^[^.]*\./, "");
      const named = "Lookalyke: no sandbox has this app client, user pool or identity pool; copy the ids from Connect.";
      if ((service === "cognito-idp" && PUBLIC_IDP.has(target)) || (service === "cognito-identity" && PUBLIC_IDENTITY.has(target))) e = { status: 400, code: "ResourceNotFoundException", message: named };
      if (service === "oauth" && c.req.method === "GET" && /\/oauth2\/authorize$/.test(url.pathname)) return htmlResponse(consentError("Cognito", "Unknown user pool", named.replace("Lookalyke: n", "N")), 400);
      if (service === "oauth") e = { status: 400, code: "invalid_client", message: named };
    }
    return render(service, c.req.method, c.req.header("content-type") ?? "", e);
  },
  state,
  // Every signed request carries the PUBLIC key as its access key id; the signature, made with the secret key, is
  // checked before anything is answered (around, below).
  publicKeyAllows: () => true,
  open: {
    match: (method, path) => (method === "POST" && /^\/([^/]+\/?)?$/.test(path)) || ((method === "GET" || method === "POST") && /^\/cognito-idp\/[^/]+\/(oauth2\/(authorize|token|userInfo|revoke)|logout|\.well-known\/(openid-configuration|jwks\.json))$/.test(path)),
    sandboxId: ({ path: given, form, sandboxes }) => {
      // At the root, the body says which service an unsigned call is for.
      const path = given !== "/" ? given : typeof form.ClientId === "string" || typeof form.AccessToken === "string" ? "/cognito-idp/" : typeof form.IdentityPoolId === "string" || form.Logins ? "/cognito-identity/" : form.RoleArn ? "/sts/" : given;
      const service = serviceOf(path, "POST");
      if (service === "cognito-idp" || service === "oauth" || service === "cognito-identity") return cognitoSandbox(path, form, sandboxes, jwtClaims);
      if (service === "sts") {
        const role = /^arn:aws:iam::(\d{12}):/.exec(String(form.RoleArn ?? ""));
        if (role) return sandboxes.find((s) => accountId(s.publicKey) === role[1])?.id ?? null;
        return null;
      }
      if (service === "s3") {
        const cred = Object.entries(form).find(([k]) => k.toLowerCase() === "x-amz-credential")?.[1];
        const id = typeof cred === "string" ? cred.split("/")[0] : "";
        return sandboxes.find((s) => s.publicKey === id)?.id ?? null;
      }
      return null;
    },
  },
  routes(app) {
    mountPlugin(app, {
      plugin: awsPlugin,
      rateLimit: false,
      user: KEY_USER,
      seed: (store, baseUrl, lk: Lk<AwsState>) => {
        baseSeed(store, baseUrl, lk);
        if (lk.state.seed === "busy-spring-week") busySpringWeek(store, baseUrl);
      },
      extend: (parts) => {
        extendCognito(parts);
        // emulate can hand S3, SQS, IAM, STS and KMS to an outside AWS-compatible server (`aws.backend.url`). That is
        // never set here; if a saved snapshot ever carried it, it is dropped before the plugin looks.
        parts.app.use("*", async (_c: any, next: () => Promise<void>) => {
          if (parts.store.getData("aws.backend")) parts.store.setData("aws.backend", undefined);
          await next();
        });
        extendTriggers(parts);
        extendS3(parts);
        extendSqs(parts);
      },
      around: (req, lk, run) => around(req, lk as Lk<AwsState>, run),
    });
    awsTriggers.attach(app);
  },
  seeds: {
    "busy-spring-week": (lk) => {
      lk.state.seed = "busy-spring-week";
    },
  },
  triggers: awsTriggers.list,
  data: {
    collections(lk) {
      const acct = accountId(lk.sandbox.publicKey);
      const arn = (s: string) => String(s ?? "").split(PLUGIN_ACCOUNT).join(acct);
      return dataPanel([
        { id: "buckets", label: "S3 buckets", key: "aws.s3_buckets", map: (b, all) => ({ primary: b.bucket_name, secondary: `${all("aws.s3_objects").filter((o) => o.bucket_name === b.bucket_name).length} objects`, meta: b.region }) },
        { id: "objects", label: "S3 objects", key: "aws.s3_objects", map: (o) => ({ primary: o.key, secondary: o.bucket_name, meta: `${o.content_type} · ${o.content_length} bytes` }) },
        { id: "queues", label: "SQS queues", key: "aws.sqs_queues", map: (q, all) => ({ primary: q.queue_name, secondary: `${all("aws.sqs_messages").filter((m) => m.queue_name === q.queue_name).length} messages`, meta: arn(q.arn) }) },
        { id: "messages", label: "SQS messages", key: "aws.sqs_messages", map: (m) => ({ primary: String(m.body).slice(0, 120), secondary: m.queue_name, meta: m.visible_after > Date.now() ? "in flight" : `received ${m.receive_count}×`, tone: m.visible_after > Date.now() ? "muted" : "ok" }) },
        { id: "cognito-users", label: "Cognito users", key: "aws.cognito.users", map: (u) => ({ primary: u.attributes?.name ? `${u.attributes.name} (${u.username})` : u.username, secondary: u.attributes?.email ?? "", meta: `${u.status.toLowerCase().replace(/_/g, " ")}${u.enabled ? "" : " · disabled"}${u.status === "UNCONFIRMED" ? " · code 123456" : ""}`, tone: u.status === "CONFIRMED" && u.enabled ? "ok" : "warn" }) },
        { id: "iam-roles", label: "IAM roles", key: "aws.iam_roles", map: (r) => ({ primary: r.role_name, secondary: r.description ?? "", meta: arn(r.arn) }) },
        { id: "kms-keys", label: "KMS keys", key: "aws.kms_keys", map: (k, all) => ({ primary: all("aws.kms_aliases").filter((a) => a.target_key_id === k.key_id).map((a) => a.alias_name).join(", ") || k.key_id, secondary: k.description ?? "", meta: arn(k.arn) }) },
      ]).collections(lk);
    },
  },
  notes: [
    "Credentials: the access key id is the sandbox's public key (lk_public_...) and the secret access key is its secret key. Every request is checked the way AWS checks Signature Version 4 (the Authorization header, presigned URLs up to 7 days, presigned POST policies, signed upload chunks, the 15-minute clock window), and a wrong one is refused in the service's own format (S3's SignatureDoesNotMatch, InvalidAccessKeyId, AccessDenied \"Request has expired\"; STS/IAM/SQS's InvalidClientTokenId; KMS and Cognito's UnrecognizedClientException and InvalidSignatureException). The secret key never travels.",
    "Endpoints: S3 at `<address>/aws` with `forcePathStyle: true` (virtual-hosted bucket addresses are not served); the others at `<address>/aws/sqs`, `/aws/sts`, `/aws/iam`, `/aws/kms`, `/aws/cognito-idp`, `/aws/cognito-identity`. Any region in the signature is accepted; ARNs say us-east-1.",
    "Each sandbox has its own 12-digit account id (made from its public key; GetCallerIdentity, ARNs and queue URLs show it). The sandbox's keys act as the IAM user `lookalyke`.",
    `A fresh sandbox has buckets ${BUCKETS.photos} and ${BUCKETS.documents}, queue ${QUEUE}, IAM roles photo-uploader and signed-in-crew, a KMS key aliased alias/maple-ridge-documents, and a Cognito user pool with dana / MapleRidge1! (Dana Whitfield). "Busy spring week" adds job photos, estimates, three reminders waiting on the queue, marcus (same password) and an unconfirmed priya.`,
    "S3: buckets and objects (put, get with Range, head, delete, copy, list v2, DeleteObjects), user metadata, checksums (CRC32, CRC32C, SHA-1 and SHA-256 are checked; CRC64NVME is kept as sent), streamed aws-chunked uploads, presigned GET/PUT and presigned POST with its policy conditions. A checksum that does not match the bytes is S3's BadDigest, so a URL presigned with the SDK's default checksum (`x-amz-checksum-crc32` of an empty body) cannot upload a non-empty file, as on S3: presign with `requestChecksumCalculation: \"WHEN_REQUIRED\"`. Not covered: multipart uploads (so @aws-sdk/lib-storage for big files), versioning, tagging, ACLs and bucket policies (every signed request may do everything), CORS configuration (any origin is allowed), event notifications, and bucket names that are another service's path here (sqs, sts, iam, kms, cognito-idp, cognito-identity).",
    "SQS (JSON protocol, as the SDKs send it; the older Query protocol gets the plugin's basic actions only): queues, send (with message attributes), receive with long polling up to 20 seconds, delete, the batch actions, visibility changes, purge. A queue URL is found by its name. Not covered: FIFO ordering and deduplication, dead-letter queues, SetQueueAttributes, per-message DelaySeconds.",
    "STS: GetCallerIdentity, AssumeRole and AssumeRoleWithWebIdentity (unsigned, found by the role ARN's account; the token's signature and the role's trust policy are not checked). The temporary keys they give, and those from a Cognito identity pool's GetCredentialsForIdentity, sign requests here for an hour with their session token. IAM: users, roles and access keys as records (keys made with CreateAccessKey cannot sign requests here); no policy is ever evaluated.",
    "KMS: CreateKey, DescribeKey, ListKeys, Encrypt and Decrypt with symmetric keys (aliases come from the seed). Not covered: GenerateDataKey, signing keys, alias and key-state management.",
    "Cognito: the sandbox's user pool, app client and identity pool have ids made from its public key (Connect shows them; they change if the key does). SignUp, ConfirmSignUp (the code is always 123456 and no email or text is sent), USER_PASSWORD_AUTH and refresh-token sign-in, NEW_PASSWORD_REQUIRED, password reset, GetUser, the Admin* calls and ListUsers (these need a signature). Tokens are RS256 with the issuer `<address>/aws/cognito-idp/<pool id>` and its `/.well-known/jwks.json`; verify them with that issuer (libraries that build the amazonaws.com issuer from the pool id need it set). The hosted UI's `/oauth2/authorize` is Lookalyke's own sign-in card listing the pool's confirmed users; it accepts any http(s) or app-scheme redirect_uri (Cognito accepts only registered callback URLs) and PKCE S256. Not covered: SRP, MFA, social and SAML providers, Lambda triggers, user pool and app client management, ListUsers filters, identity pool role mapping.",
    "Lookalyke sends no webhooks for AWS: S3 and SQS events go to SNS, SQS, Lambda or EventBridge on AWS, not to an address. The triggers put a message on a queue, or a file in a bucket, as another system would. emulate's inspector page and its outside-backend forwarding are not served.",
  ],
});

