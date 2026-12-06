/**
 * The dashboard and the server must never disagree about what Connect says. This runs the dashboard's own Connect code
 * (packages/dashboard/src/data/catalog.ts + connect.ts, plain TypeScript) next to src/connect.ts for all 28 apps and
 * checks that the .env text, the field labels, hints, order and values, and the try-it command come out the same.
 */
import { parseEnv } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { CATALOG } from "../../dashboard/src/data/catalog";
import { deriveHex as dashboardDeriveHex } from "../../dashboard/src/lib/ids";
import { buildEnv, connectScope, discordApplicationId as dashboardDiscordAppId, discordPublicKey as dashboardDiscordKey, resolveConnect } from "../../dashboard/src/data/connect";
import type { AppDef, Sandbox } from "../../dashboard/src/data/types";
import { connectAll, connectFor, SIGNING_APPS, type ConnectApp } from "../src/connect";
import { PARTS } from "../src/core";
import { deriveHex } from "../src/ids";
import type { RunningServer } from "../src/index";
import { BUILTIN_APPS } from "../src/registry";
import { signRequest } from "../src/apps/aws/sigv4";
import { discordApplicationId, discordPublicKey, signEd25519 } from "../src/apps/discord/ids";
import nodeCrypto from "node:crypto";
import { startTestServer } from "./helpers";

const BASE = "http://127.0.0.1:4100";

const serverApp = (id: string) => BUILTIN_APPS.find((a) => a.id === id)!;

function sandbox(name: string): Sandbox {
  return {
    id: name,
    name,
    usedBy: "this computer",
    appsOn: 10,
    active: true,
    secretKey: `lk_secret_${deriveHex(`${name}:secret`, 16)}`,
    publicKey: `lk_public_${deriveHex(`${name}:public`, 12).replace(/[a-f]/g, (c) => c.toUpperCase())}`,
    webhookSecrets: Object.fromEntries(CATALOG.map((a) => [a.id, `whsec_${deriveHex(`${name}:${a.id}`, 32)}`])),
    webhookTargets: Object.fromEntries(CATALOG.filter((a) => a.id !== "quickbooks").map((a) => [a.id, a.id === "google" ? "http://127.0.0.1:8787/api/auth/google/callback" : `http://127.0.0.1:8787/api/webhooks/${a.id}`])),
  };
}

/** What the dashboard computes for one app. */
function dashboardSays(app: AppDef, sb: Sandbox, partsOff: string[] = []) {
  const partsOn = app.parts?.filter((p) => !partsOff.includes(`${app.id}:${p.id}`)).map((p) => p.id);
  const resolved = resolveConnect(app, connectScope(BASE, app, sb), partsOn);
  return { resolved, env: buildEnv([resolved], BASE) };
}

const connectApp = (id: string): ConnectApp => {
  const def = serverApp(id);
  return { id, name: def.name, path: def.path, ...(PARTS[id] ? { parts: PARTS[id] } : {}) };
};

const info = (sb: Sandbox, partsOff: string[] = []) => ({ webhookSecrets: sb.webhookSecrets, webhookTargets: sb.webhookTargets, partsOff });

describe("the dashboard's Connect and the server's agree", () => {
  it("both know the same 28 apps, in the same order, with the same names", () => {
    expect(CATALOG).toHaveLength(28);
    expect(BUILTIN_APPS).toHaveLength(28);
    expect(CATALOG.map((a) => a.id)).toEqual(BUILTIN_APPS.map((a) => a.id));
    expect(CATALOG.map((a) => a.name)).toEqual(BUILTIN_APPS.map((a) => a.name));
  });

  it("they answer at the same path", () => {
    for (const app of CATALOG) expect(serverApp(app.id).path, app.id).toBe(app.path);
  });

  it("each app's parts are the ones the dashboard shows", () => {
    for (const app of CATALOG) expect(PARTS[app.id] ?? [], app.id).toEqual(app.parts?.map((p) => p.id) ?? []);
  });

  for (const sbName of ["main", "invoice-redesign"]) {
    describe(`sandbox ${sbName}`, () => {
      const sb = sandbox(sbName);
      for (const app of CATALOG) {
        it(`${app.name}: .env text, fields and try-it command`, () => {
          const mine = connectFor(connectApp(app.id), sb, BASE, info(sb));
          const theirs = dashboardSays(app, sb);
          expect(mine.env).toBe(theirs.env);
          expect(mine.tryIt).toBe(theirs.resolved.tryIt);
          expect(mine.tryNote).toBe(theirs.resolved.tryNote);
          expect(mine.appId).toBe(theirs.resolved.appId);
          expect(mine.appName).toBe(theirs.resolved.appName);
          expect(mine.appPath).toBe(theirs.resolved.appPath);
          expect(mine.usesSharedUrl).toBe(theirs.resolved.usesSharedUrl);
          expect(mine.fields.map((f) => f.label)).toEqual(theirs.resolved.fields.map((f) => f.label));
          expect(mine.fields.map((f) => f.value)).toEqual(theirs.resolved.fields.map((f) => f.value));
          // Every field, key for key (the dashboard leaves a missing hint or env as undefined; the server leaves it out).
          expect(mine.fields).toEqual(JSON.parse(JSON.stringify(theirs.resolved.fields)));
        });
      }
    });
  }

  it("a part that is turned off drops its fields on both sides", () => {
    const sb = sandbox("main");
    const google = CATALOG.find((a) => a.id === "google")!;
    for (const off of [["google:maps"], ["google:gemini", "google:maps"], ["google:signin"]]) {
      const mine = connectFor(connectApp("google"), sb, BASE, info(sb, off));
      const theirs = dashboardSays(google, sb, off);
      expect(mine.env, off.join()).toBe(theirs.env);
      expect(mine.fields.map((f) => f.id)).toEqual(theirs.resolved.fields.map((f) => f.id));
    }
    expect(connectFor(connectApp("google"), sb, BASE, info(sb, ["google:maps", "google:gemini", "google:signin"])).fields.map((f) => f.id)).toEqual(["address"]);
  });

  it("the .env for several apps, with its comments and LOOKALYKE_URL line, is the same", () => {
    const sb = sandbox("main");
    const ten = ["stripe", "twilio", "quo", "resend", "openai", "anthropic", "cloudflare", "fal", "abc-supply", "google"];
    const mine = connectAll(ten.map(connectApp), sb, BASE, info(sb));
    const theirs = buildEnv(ten.map((id) => dashboardSays(CATALOG.find((a) => a.id === id)!, sb).resolved), BASE);
    expect(mine.env).toBe(theirs);
    expect(mine.apps.map((a) => a.appId)).toEqual(ten);
    const everything = connectAll(CATALOG.map((a) => connectApp(a.id)), sb, BASE, info(sb));
    expect(everything.env).toBe(buildEnv(CATALOG.map((a) => dashboardSays(a, sb).resolved), BASE));
    expect(everything.env.startsWith("# One address for every app. Your code adds each app's path.\nLOOKALYKE_URL=http://127.0.0.1:4100\n")).toBe(true);
  });

  it("a .env reader gets back every value, Apple's multi-line private key included", () => {
    const sb = sandbox("main");
    for (const app of CATALOG) {
      const c = connectFor(connectApp(app.id), sb, BASE, info(sb));
      const read = parseEnv(c.env);
      for (const f of c.fields.filter((f) => f.env)) expect(read[f.env!], `${app.id} ${f.env}`).toBe(f.value);
    }
    const apple = connectFor(connectApp("apple"), sb, BASE, info(sb));
    expect(apple.fields.find((f) => f.env === "APPLE_PRIVATE_KEY")!.value).toContain("\n-----END PRIVATE KEY-----");
    expect(apple.env.split("\n").every((l) => /^(#.*|[A-Z0-9_]+=.*)$/.test(l))).toBe(true);
  });

  it("an address with a trailing slash or on https reads the same on both sides", () => {
    const sb = sandbox("main");
    const mine = connectFor(connectApp("stripe"), sb, "https://lookalyke.example.com/", info(sb));
    expect(mine.fields.find((f) => f.id === "address")!.value).toBe("https://lookalyke.example.com/stripe");
    expect(mine.env).toContain("LOOKALYKE_URL=https://lookalyke.example.com\n");
    expect(mine.tryIt).toBe(`curl https://lookalyke.example.com/stripe/v1/customers \\\n  -u ${sb.secretKey}:`);
  });

  it("every app that has a signing field gets a signing secret on the server", () => {
    for (const app of CATALOG) {
      const has = app.connect.fields.some((f) => f.id === "whsec");
      expect(SIGNING_APPS.has(app.id), app.id).toBe(has);
    }
  });

  it("an app with no declaration of its own (a community app) still gets an address and a key", () => {
    const sb = sandbox("main");
    const c = connectFor({ id: "acme", name: "Acme Cloud", path: "/acme" }, sb, BASE, info(sb));
    expect(c.fields.map((f) => f.label)).toEqual(["Address", "API key"]);
    expect(c.env).toBe(`# One address for every app. Your code adds /acme.\nLOOKALYKE_URL=${BASE}\nACME_CLOUD_API_KEY=${sb.secretKey}`);
    expect(c.tryIt).toContain(`${BASE}/acme`);
  });

  it("Discord's public key and application id: the dashboard's @noble/ed25519 and the server's node:crypto agree", () => {
    for (const whsec of ["whsec_00000000000000000000000000000000", `whsec_${deriveHex("discord-a", 32)}`, `whsec_${deriveHex("discord-b", 32)}`]) {
      const sb = { ...sandbox("main"), webhookSecrets: { discord: whsec } };
      const scope = connectScope(BASE, CATALOG.find((a) => a.id === "discord")!, sb);
      const fromDashboard = dashboardDiscordKey(scope);
      expect(fromDashboard).toMatch(/^[0-9a-f]{64}$/);
      expect(fromDashboard).toBe(discordPublicKey(whsec));
      // And it is the key the server signs interactions with: a signature checks out against it.
      const spki = Buffer.concat([Buffer.from("302a300506032b6570032100", "hex"), Buffer.from(fromDashboard, "hex")]);
      const pub = nodeCrypto.createPublicKey({ key: spki, format: "der", type: "spki" });
      expect(nodeCrypto.verify(null, Buffer.from("1733500000{\"type\":1}"), pub, Buffer.from(signEd25519(whsec, "1733500000{\"type\":1}"), "hex"))).toBe(true);
      expect(dashboardDiscordAppId(scope)).toBe(discordApplicationId(sb.publicKey));
    }
    // No signing secret yet: no public key, rather than a made-up one.
    expect(dashboardDiscordKey(connectScope(BASE, CATALOG.find((a) => a.id === "discord")!, { ...sandbox("main"), webhookSecrets: {} }))).toBe("");
  });

  it("the Twilio account SID, Google client ID and QuickBooks company ID come from the same formula on both sides", () => {
    for (const seed of ["lk_public_7Hq2Xc9Lm4Rt", "lk_public_AAAAAAAAAAAA", "x"]) {
      for (const n of [4, 8, 12, 32, 40, 64]) expect(dashboardDeriveHex(seed, n), `${seed} ${n}`).toBe(deriveHex(seed, n));
    }
    const sb = sandbox("main");
    const twilio = connectFor(connectApp("twilio"), sb, BASE, info(sb));
    expect(twilio.fields.find((f) => f.id === "sid")!.value).toBe(`AC${deriveHex(sb.publicKey, 32)}`);
  });
});

/** Splits a copied command like a shell would: spaces separate words, quotes group, a backslash at a line end joins lines. */
function words(cmd: string): string[] {
  const out: string[] = [];
  const text = cmd.replace(/\\\n/g, " ");
  const re = /"((?:[^"\\]|\\.)*)"|'([^']*)'|(\S+)/g;
  for (let m = re.exec(text); m; m = re.exec(text)) out.push(m[1] ?? m[2] ?? m[3]!);
  return out;
}

/** Runs a `curl` line the way curl would, for the few flags Connect uses: -u, -H and -d. */
async function runCurl(cmd: string): Promise<Response> {
  const w = words(cmd);
  expect(w[0]).toBe("curl");
  const headers: Record<string, string> = {};
  let url = "";
  let body: string | undefined;
  let user: string | undefined;
  let sigv4: string | undefined;
  for (let i = 1; i < w.length; i++) {
    if (w[i] === "-u" || w[i] === "--user") user = w[++i]!;
    else if (w[i] === "--aws-sigv4") sigv4 = w[++i]!;
    else if (w[i] === "-H") {
      const [k, ...v] = w[++i]!.split(":");
      headers[k!.trim().toLowerCase()] = v.join(":").trim();
    } else if (w[i] === "-d") {
      body = (body === undefined ? "" : `${body}&`) + w[++i]!;
      headers["content-type"] ??= "application/x-www-form-urlencoded";
    } else url = w[i]!;
  }
  const method = body === undefined ? "GET" : "POST";
  if (user !== undefined && sigv4) {
    // curl --aws-sigv4 "aws:amz:<region>:<service>" --user "<access key id>:<secret>": sign it as curl would.
    const [, , region, service] = sigv4.split(":");
    const i = user.indexOf(":");
    Object.assign(headers, signRequest({ method, url, headers, body, accessKeyId: user.slice(0, i), secret: user.slice(i + 1), region: region!, service: service! }));
  } else if (user !== undefined) headers.authorization = `Basic ${Buffer.from(user).toString("base64")}`;
  return fetch(url, { method, headers, body });
}

describe("the try-it command on every Connect panel works against the real fake", () => {
  let srv: RunningServer;
  beforeAll(async () => {
    srv = await startTestServer({ apps: BUILTIN_APPS.map((a) => a.id) });
  });
  afterAll(() => srv.stop());

  for (const app of BUILTIN_APPS) {
    it(`${app.name}`, async () => {
      const sb = srv.core.store.getSandbox("main")!;
      const secrets = Object.fromEntries(BUILTIN_APPS.map((a) => [a.id, srv.core.store.webhookConfig(sb.id, a.id).secret]));
      const c = connectFor(connectApp(app.id), sb, srv.url, { webhookSecrets: secrets, webhookTargets: {} });
      const res = await runCurl(c.tryIt);
      const text = await res.text();
      expect(res.status, `${c.tryIt}\n${text.slice(0, 200)}`).toBeLessThan(400);
    });
  }
});
