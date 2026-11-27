/**
 * Plain-English Activity sentences for AWS requests. The action an AWS request is for often lives in a header
 * (`X-Amz-Target`) the pipeline's describe hook never sees, so the app writes the sentence itself, as it answers.
 */
import type { Note } from "../../define-app.js";
import { plural, quote } from "../kit.js";
import { SERVICE_NAMES, type Service } from "./errors.js";
import { s3Path } from "./s3.js";
import { fmtBytes } from "./util.js";

export interface Said {
  service: Service;
  method: string;
  path: string;
  query: URLSearchParams;
  headers: Headers;
  body: Buffer;
  status: number;
  /** The answer as text (empty for an object's bytes). */
  res: string;
  resHeaders: Headers;
  presigned: boolean;
  /** How long a long poll waited, in seconds. */
  waited?: number;
}

/** The action an AWS request asks for: "PutObject", "SendMessage", "InitiateAuth" ... */
export function actionOf(service: Service, method: string, path: string, query: URLSearchParams, headers: Headers, body: Buffer): string {
  const target = headers.get("x-amz-target");
  if (target) return target.slice(target.indexOf(".") + 1);
  if (service === "sts" || service === "iam" || service === "sqs") return new URLSearchParams(body.toString("utf8")).get("Action") ?? query.get("Action") ?? "";
  if (service === "oauth") {
    const tail = path.split("/").slice(3).join("/");
    return tail === "oauth2/authorize" ? "Authorize" : tail === "oauth2/token" ? "Token" : tail === "oauth2/userInfo" ? "UserInfo" : tail === "logout" ? "Logout" : tail.startsWith(".well-known/jwks") ? "Jwks" : tail.startsWith(".well-known/openid") ? "Discovery" : tail;
  }
  if (service !== "s3") return "";
  const { bucket, key } = s3Path(path);
  if (!bucket) return "ListBuckets";
  if (!key) {
    if (method === "PUT") return "CreateBucket";
    if (method === "DELETE") return "DeleteBucket";
    if (method === "HEAD") return "HeadBucket";
    if (method === "POST") return query.has("delete") ? "DeleteObjects" : "PostObject";
    return query.has("location") ? "GetBucketLocation" : "ListObjects";
  }
  if (method === "PUT") return headers.get("x-amz-copy-source") ? "CopyObject" : "PutObject";
  if (method === "GET") return "GetObject";
  if (method === "HEAD") return "HeadObject";
  if (method === "DELETE") return "DeleteObject";
  return "";
}

const json = (s: string | Buffer): any => {
  try {
    return JSON.parse(String(s));
  } catch {
    return null;
  }
};
const tag = (xml: string, name: string) => new RegExp(`<${name}>([^<]*)</${name}>`).exec(xml)?.[1];
const tags = (xml: string, name: string) => [...xml.matchAll(new RegExp(`<${name}>([^<]*)</${name}>`, "g"))].map((m) => m[1]!);
const queueName = (u: unknown) => (typeof u === "string" ? (u.split("/").filter(Boolean).at(-1) ?? u) : "the queue");

/** The error code and message in any of the AWS error shapes. */
export function errorOf(res: string): string {
  const j = json(res);
  if (j) return [j.__type ?? j.error, j.message ?? j.error_description].filter(Boolean).join(": ");
  const code = tag(res, "Code");
  const msg = tag(res, "Message");
  return [code, msg].filter(Boolean).join(": ");
}

type Row = { title: string; ok: string; cant: string };

export function describeAws(s: Said): Note {
  const action = actionOf(s.service, s.method, s.path, s.query, s.headers, s.body);
  const name = SERVICE_NAMES[s.service];
  const row = sentence(action, s) ?? { title: `${name} ${action || s.method}`.trim(), ok: `${name} ${action || `${s.method} ${s.path}`}`, cant: `do ${name} ${action || s.method}` };
  if (s.status >= 400) {
    const why = s.method === "HEAD" ? "" : errorOf(s.res);
    return { title: row.title, sentence: `Couldn't ${row.cant}${why ? `: ${why}` : ""} (${name} answered ${s.status})`, attention: s.status >= 500 || undefined };
  }
  return { title: row.title, sentence: row.ok };
}

function sentence(action: string, s: Said): Row | undefined {
  const { bucket, key } = s3Path(s.path);
  const via = s.presigned ? " with a presigned URL" : "";
  const form = new URLSearchParams(s.body.toString("utf8"));
  const input = json(s.body) ?? {};
  const out = json(s.res) ?? {};
  switch (action) {
    /* S3 */
    case "ListBuckets":
      return { title: "List buckets", ok: `Listed ${plural(tags(s.res, "Name").length, "S3 bucket")}`, cant: "list S3 buckets" };
    case "CreateBucket":
      return { title: "Create bucket", ok: `Created S3 bucket ${bucket}`, cant: `create S3 bucket ${bucket}` };
    case "DeleteBucket":
      return { title: "Delete bucket", ok: `Deleted S3 bucket ${bucket}`, cant: `delete S3 bucket ${bucket}` };
    case "HeadBucket":
      return { title: "Check bucket", ok: `Checked that S3 bucket ${bucket} exists`, cant: `find S3 bucket ${bucket}` };
    case "GetBucketLocation":
      return { title: "Bucket region", ok: `Looked up the region of S3 bucket ${bucket}`, cant: `look up S3 bucket ${bucket}` };
    case "ListObjects": {
      const prefix = s.query.get("prefix");
      return { title: "List objects", ok: `Listed ${plural(tags(s.res, "Key").length, "object")} in ${bucket}${prefix ? ` under ${prefix}` : ""}`, cant: `list the objects in ${bucket}` };
    }
    case "PutObject": {
      const size = Number(s.headers.get("x-amz-decoded-content-length") ?? s.headers.get("content-length") ?? s.body.length);
      return { title: "Upload object", ok: `Uploaded ${key} (${fmtBytes(size)}) to ${bucket}${via}`, cant: `upload ${key} to ${bucket}` };
    }
    case "PostObject": {
      const raw = s.body.toString("utf8");
      const file = /name="file"; filename="([^"]*)"/i.exec(raw)?.[1] ?? "";
      const k = (/name="key"\r\n\r\n([^\r]*)/i.exec(raw)?.[1] ?? "a file").replace("${filename}", file);
      return { title: "Browser upload", ok: `A browser uploaded ${k} to ${bucket} with a presigned POST`, cant: `take a browser upload of ${k} to ${bucket}` };
    }
    case "CopyObject": {
      const src = (s.headers.get("x-amz-copy-source") ?? "").replace(/^\//, "");
      return { title: "Copy object", ok: `Copied ${decodeURIComponent(src)} to ${bucket}/${key}`, cant: `copy ${src} to ${bucket}/${key}` };
    }
    case "GetObject": {
      const size = Number(s.resHeaders.get("content-length") ?? 0);
      return { title: "Download object", ok: `Downloaded ${key} from ${bucket}${size ? ` (${fmtBytes(size)})` : ""}${via}`, cant: `download ${key} from ${bucket}` };
    }
    case "HeadObject":
      return { title: "Check object", ok: `Checked ${key} in ${bucket}${via}`, cant: `find ${key} in ${bucket}` };
    case "DeleteObject":
      return { title: "Delete object", ok: `Deleted ${key} from ${bucket}`, cant: `delete ${key} from ${bucket}` };
    case "DeleteObjects":
      return { title: "Delete objects", ok: `Deleted ${plural([...s.body.toString("utf8").matchAll(/<Key>/g)].length, "object")} from ${bucket}`, cant: `delete objects from ${bucket}` };
    /* SQS */
    case "CreateQueue":
      return { title: "Create queue", ok: `Created SQS queue ${input.QueueName ?? form.get("QueueName")}`, cant: `create SQS queue ${input.QueueName ?? form.get("QueueName")}` };
    case "DeleteQueue":
      return { title: "Delete queue", ok: `Deleted SQS queue ${queueName(input.QueueUrl ?? form.get("QueueUrl"))}`, cant: `delete SQS queue ${queueName(input.QueueUrl ?? form.get("QueueUrl"))}` };
    case "ListQueues":
      return { title: "List queues", ok: `Listed ${plural((out.QueueUrls ?? tags(s.res, "QueueUrl")).length, "SQS queue")}`, cant: "list SQS queues" };
    case "GetQueueUrl":
      return { title: "Find queue", ok: `Looked up the URL of SQS queue ${input.QueueName ?? form.get("QueueName")}`, cant: `find SQS queue ${input.QueueName ?? form.get("QueueName")}` };
    case "GetQueueAttributes":
      return { title: "Queue attributes", ok: `Read the attributes of SQS queue ${queueName(input.QueueUrl ?? form.get("QueueUrl"))}`, cant: `read SQS queue ${queueName(input.QueueUrl ?? form.get("QueueUrl"))}` };
    case "SendMessage": {
      const q = queueName(input.QueueUrl ?? form.get("QueueUrl"));
      return { title: "Send message", ok: `Sent a message to ${q}: ${quote(input.MessageBody ?? form.get("MessageBody"))}`, cant: `send a message to ${q}` };
    }
    case "SendMessageBatch":
      return { title: "Send messages", ok: `Sent ${plural((out.Successful ?? []).length, "message")} to ${queueName(input.QueueUrl)}${out.Failed?.length ? ` (${out.Failed.length} failed)` : ""}`, cant: `send messages to ${queueName(input.QueueUrl)}` };
    case "ReceiveMessage": {
      const n = (out.Messages ?? tags(s.res, "MessageId")).length;
      const q = queueName(input.QueueUrl ?? form.get("QueueUrl"));
      const waited = s.waited ? ` after waiting ${s.waited} s` : "";
      return { title: "Receive messages", ok: n ? `Received ${plural(n, "message")} from ${q}${waited}` : `Received no messages from ${q}: it is empty${waited}`, cant: `receive messages from ${q}` };
    }
    case "DeleteMessage":
      return { title: "Delete message", ok: `Deleted a message from ${queueName(input.QueueUrl ?? form.get("QueueUrl"))}`, cant: `delete a message from ${queueName(input.QueueUrl ?? form.get("QueueUrl"))}` };
    case "DeleteMessageBatch":
      return { title: "Delete messages", ok: `Deleted ${plural((out.Successful ?? []).length, "message")} from ${queueName(input.QueueUrl)}`, cant: `delete messages from ${queueName(input.QueueUrl)}` };
    case "ChangeMessageVisibility":
    case "ChangeMessageVisibilityBatch":
      return { title: "Message visibility", ok: `Changed how long a message on ${queueName(input.QueueUrl)} stays hidden`, cant: `change a message's visibility on ${queueName(input.QueueUrl)}` };
    case "PurgeQueue":
      return { title: "Purge queue", ok: `Emptied SQS queue ${queueName(input.QueueUrl ?? form.get("QueueUrl"))}`, cant: `empty SQS queue ${queueName(input.QueueUrl ?? form.get("QueueUrl"))}` };
    /* STS */
    case "GetCallerIdentity":
      return { title: "Who am I", ok: `Asked STS who these keys are: ${tag(s.res, "Arn") ?? "?"}`, cant: "ask STS who these keys are" };
    case "AssumeRole":
      return { title: "Assume role", ok: `Assumed role ${(form.get("RoleArn") ?? "").split("/").at(-1)} as ${form.get("RoleSessionName")}: temporary keys for an hour`, cant: `assume role ${form.get("RoleArn")}` };
    case "AssumeRoleWithWebIdentity":
      return { title: "Assume role (web identity)", ok: `Swapped a sign-in token for temporary keys in role ${(form.get("RoleArn") ?? "").split("/").at(-1)}`, cant: `swap a sign-in token for role ${form.get("RoleArn")}` };
    /* IAM */
    case "CreateUser":
    case "GetUser":
    case "DeleteUser":
      if (s.service === "iam") return { title: action.replace(/([a-z])([A-Z])/g, "$1 $2"), ok: `${action === "CreateUser" ? "Created" : action === "DeleteUser" ? "Deleted" : "Looked up"} IAM user ${form.get("UserName")}`, cant: `${action === "CreateUser" ? "create" : action === "DeleteUser" ? "delete" : "find"} IAM user ${form.get("UserName")}` };
      return cognitoRow(action, input, out);
    case "ListUsers":
      if (s.service === "iam") return { title: "List users", ok: `Listed ${plural(tags(s.res, "UserName").length, "IAM user")}`, cant: "list IAM users" };
      return { title: "List users", ok: `Listed ${plural((out.Users ?? []).length, "user")} in the Cognito user pool`, cant: "list the Cognito user pool's users" };
    case "CreateRole":
    case "GetRole":
    case "DeleteRole":
      return { title: action.replace(/([a-z])([A-Z])/g, "$1 $2"), ok: `${action === "CreateRole" ? "Created" : action === "DeleteRole" ? "Deleted" : "Looked up"} IAM role ${form.get("RoleName")}`, cant: `${action === "CreateRole" ? "create" : action === "DeleteRole" ? "delete" : "find"} IAM role ${form.get("RoleName")}` };
    case "ListRoles":
      return { title: "List roles", ok: `Listed ${plural(tags(s.res, "RoleName").length, "IAM role")}`, cant: "list IAM roles" };
    case "CreateAccessKey":
    case "ListAccessKeys":
    case "DeleteAccessKey":
      return { title: action.replace(/([a-z])([A-Z])/g, "$1 $2"), ok: `${action === "CreateAccessKey" ? "Made an access key for" : action === "DeleteAccessKey" ? "Deleted an access key of" : "Listed the access keys of"} IAM user ${form.get("UserName")}`, cant: `manage the access keys of ${form.get("UserName")}` };
    /* KMS */
    case "Encrypt":
      return { title: "Encrypt", ok: `Encrypted ${fmtBytes(Buffer.from(String(input.Plaintext ?? ""), "base64").length)} with KMS key ${input.KeyId}`, cant: `encrypt with KMS key ${input.KeyId}` };
    case "Decrypt":
      return { title: "Decrypt", ok: `Decrypted ${fmtBytes(Buffer.from(String(out.Plaintext ?? ""), "base64").length)} with KMS key ${String(out.KeyId ?? input.KeyId ?? "").split("/").at(-1)}`, cant: "decrypt with KMS" };
    case "CreateKey":
      return { title: "Create key", ok: `Created KMS key ${out.KeyMetadata?.KeyId ?? ""}${input.Description ? ` (${quote(input.Description)})` : ""}`, cant: "create a KMS key" };
    case "DescribeKey":
      return { title: "Describe key", ok: `Looked up KMS key ${input.KeyId}`, cant: `find KMS key ${input.KeyId}` };
    case "ListKeys":
      return { title: "List keys", ok: `Listed ${plural((out.Keys ?? []).length, "KMS key")}`, cant: "list KMS keys" };
    /* Cognito identity pools */
    case "GetId":
      return { title: "Get identity", ok: `Found the identity-pool identity for ${input.Logins ? "a signed-in user" : "a guest"}: ${out.IdentityId ?? ""}`, cant: "get an identity-pool identity" };
    case "GetCredentialsForIdentity":
      return { title: "Identity credentials", ok: `Gave identity ${input.IdentityId} temporary AWS keys for an hour`, cant: `give identity ${input.IdentityId} AWS keys` };
    /* Hosted UI */
    case "Authorize":
      return { title: "Hosted UI sign-in", ok: s.method === "GET" ? "Showed the Cognito sign-in page" : `Signed ${form.get("username")} in on the Cognito sign-in page and sent them back to the app`, cant: "show the Cognito sign-in page" };
    case "Token":
      return { title: "Token exchange", ok: `Swapped ${form.get("grant_type") === "refresh_token" ? "a refresh token" : "a sign-in code"} for Cognito tokens`, cant: "swap a code for Cognito tokens" };
    case "UserInfo":
      return { title: "User info", ok: `Read the signed-in user's profile (${out.username ?? out.sub ?? "?"})`, cant: "read the signed-in user's profile" };
    case "Jwks":
      return { title: "Signing keys", ok: "Fetched the user pool's token signing keys (JWKS)", cant: "fetch the user pool's signing keys" };
    case "Discovery":
      return { title: "OpenID discovery", ok: "Read the user pool's OpenID configuration", cant: "read the user pool's OpenID configuration" };
    case "Logout":
      return { title: "Sign out", ok: "Signed out on the Cognito hosted UI", cant: "sign out on the Cognito hosted UI" };
    default:
      return s.service === "cognito-idp" ? cognitoRow(action, input, out) : undefined;
  }
}

function cognitoRow(action: string, input: any, out: any): Row | undefined {
  const who = input.Username ?? input.AuthParameters?.USERNAME ?? input.ChallengeResponses?.USERNAME ?? "a user";
  const t = (title: string, ok: string, cant: string): Row => ({ title, ok, cant });
  switch (action) {
    case "SignUp":
      return t("Sign up", `Signed up ${who} to the Cognito user pool. Their confirmation code is ${out.CodeDeliveryDetails ? "123456" : "(none)"}: Cognito sends no email here`, `sign up ${who}`);
    case "ConfirmSignUp":
      return t("Confirm sign-up", `Confirmed ${who}'s sign-up`, `confirm ${who}'s sign-up`);
    case "ResendConfirmationCode":
      return t("Resend code", `"Sent" ${who} a new confirmation code: it is 123456 (no email goes out)`, `resend ${who}'s code`);
    case "InitiateAuth":
    case "AdminInitiateAuth":
      if (out.ChallengeName) return t("Sign in", `${who} signed in and must now answer ${out.ChallengeName}`, `sign ${who} in`);
      return t("Sign in", input.AuthFlow?.startsWith("REFRESH") ? "Refreshed a Cognito session's tokens" : `${who} signed in to the Cognito user pool (${input.AuthFlow})`, `sign ${who} in`);
    case "RespondToAuthChallenge":
    case "AdminRespondToAuthChallenge":
      return t("Answer challenge", `${who} set a new password and is signed in`, `finish ${who}'s sign-in`);
    case "GetUser":
      return t("Signed-in user", `Read the signed-in Cognito user ${out.Username ?? ""}`.trim(), "read the signed-in Cognito user");
    case "ForgotPassword":
      return t("Forgot password", `Started a password reset for ${who}: the code is 123456 (no email goes out)`, `start a password reset for ${who}`);
    case "ConfirmForgotPassword":
      return t("Reset password", `Reset ${who}'s password`, `reset ${who}'s password`);
    case "ChangePassword":
      return t("Change password", "The signed-in user changed their password", "change the password");
    case "GlobalSignOut":
      return t("Sign out", "Signed the user out everywhere", "sign the user out");
    case "RevokeToken":
      return t("Revoke token", "Revoked a refresh token", "revoke a refresh token");
    case "AdminCreateUser":
      return t("Create user", `Created Cognito user ${who} with a temporary password`, `create Cognito user ${who}`);
    case "AdminGetUser":
      return t("Get user", `Looked up Cognito user ${who}`, `find Cognito user ${who}`);
    case "AdminDeleteUser":
      return t("Delete user", `Deleted Cognito user ${who}`, `delete Cognito user ${who}`);
    case "AdminConfirmSignUp":
      return t("Confirm user", `Confirmed Cognito user ${who}`, `confirm Cognito user ${who}`);
    case "AdminSetUserPassword":
      return t("Set password", `Set ${who}'s password`, `set ${who}'s password`);
    case "AdminDisableUser":
    case "AdminEnableUser":
      return t(action === "AdminDisableUser" ? "Disable user" : "Enable user", `${action === "AdminDisableUser" ? "Disabled" : "Enabled"} Cognito user ${who}`, `${action === "AdminDisableUser" ? "disable" : "enable"} ${who}`);
    default:
      return undefined;
  }
}

/** For a request turned away before it was answered (a bad signature, an unknown key). */
export function refusalNote(service: Service, code: string, message: string): Note {
  const name = SERVICE_NAMES[service];
  const text = /Signature|InvalidSignature/.test(code)
    ? "The signature did not match. The secret access key must be the sandbox's secret key, signing the same address the request went to."
    : /InvalidAccessKeyId|InvalidClientTokenId|UnrecognizedClient/.test(code)
      ? "The access key id is not this sandbox's. Use the sandbox's public key (lk_public_...) as the access key id."
      : message;
  return { title: `${name} refused`, sentence: `${name} turned a request away: ${code}`, why: { text, linkLabel: "See the keys in Setup", to: "/setup" }, attention: true };
}
