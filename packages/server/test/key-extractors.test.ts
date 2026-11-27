import { describe, expect, it } from "vitest";
import { candidatesFor } from "../src/pipeline.js";
import type { KeyExtractor } from "../src/define-app.js";

/** Just enough of Hono's context for candidatesFor: the request's headers and URL. */
const ctx = (url: string, headers: Record<string, string> = {}) => {
  const h = new Headers(headers);
  return { req: { url, header: (n: string) => h.get(n) ?? undefined } } as any;
};
const keys = (extractors: KeyExtractor[], url: string, headers?: Record<string, string>) => candidatesFor(ctx(url, headers), extractors);

describe("AWS Signature Version 4", () => {
  const sig = [{ kind: "aws-sigv4" }] as KeyExtractor[];

  it("reads the access key id from the Authorization header, as the AWS SDK sends it", () => {
    const auth = "AWS4-HMAC-SHA256 Credential=lk_public_abcDEF123456/20261127/us-east-1/s3/aws4_request, SignedHeaders=host;x-amz-content-sha256;x-amz-date, Signature=0f3c";
    expect(keys(sig, "http://x/aws/photos/a.jpg", { authorization: auth })).toEqual(["lk_public_abcDEF123456"]);
  });

  it("reads it from a presigned URL's X-Amz-Credential", () => {
    const url = "http://x/aws/photos/a.jpg?X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Credential=lk_public_abcDEF123456%2F20261127%2Fus-east-1%2Fs3%2Faws4_request&X-Amz-Signature=ab";
    expect(keys(sig, url)).toEqual(["lk_public_abcDEF123456"]);
  });

  it("finds nothing in other Authorization schemes", () => {
    expect(keys(sig, "http://x/aws/", { authorization: "Bearer lk_secret_0123456789abcdef" })).toEqual([]);
    expect(keys(sig, "http://x/aws/")).toEqual([]);
  });
});

describe("HTTP Digest", () => {
  const dig = [{ kind: "digest-user" }] as KeyExtractor[];

  it("reads the username, wherever it sits among the parameters", () => {
    const first = 'Digest username="lk_public_abcDEF123456", realm="MMS Public API", nonce="n", uri="/api/atlas/v2/groups", response="r", qop=auth, nc=00000001, cnonce="c"';
    const later = 'Digest realm="MMS Public API", username="lk_public_abcDEF123456", nonce="n", response="r"';
    expect(keys(dig, "http://x/mongodb-atlas/api/atlas/v2/groups", { authorization: first })).toEqual(["lk_public_abcDEF123456"]);
    expect(keys(dig, "http://x/mongodb-atlas/api/atlas/v2/groups", { authorization: later })).toEqual(["lk_public_abcDEF123456"]);
  });

  it("finds nothing without a Digest header", () => {
    expect(keys(dig, "http://x/mongodb-atlas/", { authorization: "Basic dXNlcjpwYXNz" })).toEqual([]);
  });
});

describe("Basic credentials sent form-encoded (RFC 6749 section 2.3.1)", () => {
  it("tries the decoded form too, as openid-client and Auth.js encode `_` as %5F", () => {
    const basic = `Basic ${Buffer.from("0oa123:lk%5Fsecret%5F0123456789abcdef").toString("base64")}`;
    expect(keys([{ kind: "basic-pass" }], "http://x/okta/oauth2/v1/token", { authorization: basic })).toEqual(["lk%5Fsecret%5F0123456789abcdef", "lk_secret_0123456789abcdef"]);
  });
  it("adds nothing when the value was not encoded", () => {
    const basic = `Basic ${Buffer.from("api:lk_secret_0123456789abcdef").toString("base64")}`;
    expect(keys([{ kind: "basic-pass" }], "http://x/mailgun/v3/domains", { authorization: basic })).toEqual(["lk_secret_0123456789abcdef"]);
  });
});
