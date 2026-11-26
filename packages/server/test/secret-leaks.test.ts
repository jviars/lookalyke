/**
 * The sandbox's secret key reaches a fake in many places (a Bearer header, Basic auth, a query string, a form body) and
 * must come out in none of the places Lookalyke keeps or shows things: the request log, webhook deliveries, each app's
 * saved records, or the Activity the dashboard reads.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { connectAll } from "../src/connect.js";
import { PARTS } from "../src/core.js";
import type { RunningServer } from "../src/index.js";
import { BUILTIN_APPS } from "../src/registry.js";
import { startTestServer } from "./helpers.js";

const words = (text: string): string[] => {
  const out: string[] = [];
  const re = /"((?:[^"\\]|\\.)*)"|'([^']*)'|(\S+)/g;
  for (let m = re.exec(text); m; m = re.exec(text)) out.push(m[1] ?? m[2] ?? m[3]!);
  return out.filter((w) => w !== "\\");
};

async function runCurl(cmd: string): Promise<Response> {
  const w = words(cmd);
  const headers: Record<string, string> = {};
  let url = "";
  let body: string | undefined;
  for (let i = 1; i < w.length; i++) {
    if (w[i] === "-u") headers.authorization = `Basic ${Buffer.from(w[++i]!).toString("base64")}`;
    else if (w[i] === "-H") {
      const [k, ...v] = w[++i]!.split(":");
      headers[k!.trim().toLowerCase()] = v.join(":").trim();
    } else if (w[i] === "-d") {
      body = (body === undefined ? "" : `${body}&`) + w[++i]!;
      headers["content-type"] ??= "application/x-www-form-urlencoded";
    } else url = w[i]!;
  }
  return fetch(url, { method: body === undefined ? "GET" : "POST", headers, body });
}

describe("the secret key never lands in what Lookalyke keeps or shows", () => {
  let srv: RunningServer;
  let stateAtRest: Array<Record<string, unknown>> = [];
  beforeAll(async () => {
    srv = await startTestServer({ apps: BUILTIN_APPS.map((a) => a.id) });
    const sb = srv.core.store.getSandbox("main")!;
    const secrets = Object.fromEntries(BUILTIN_APPS.map((a) => [a.id, srv.core.store.webhookConfig(sb.id, a.id).secret]));
    const apps = BUILTIN_APPS.map((a) => ({ id: a.id, name: a.name, path: a.path, ...(PARTS[a.id] ? { parts: PARTS[a.id] } : {}) }));
    for (const c of connectAll(apps, sb, srv.url, { webhookSecrets: secrets, webhookTargets: {} }).apps) await runCurl(c.tryIt);
    // The key where a service carries it: a header, Basic auth (the try-it commands above) and a query string.
    const key = sb.secretKey;
    await fetch(`${srv.url}/meta/v19.0/me?access_token=${key}`);
    await fetch(`${srv.url}/google/maps/api/geocode/json?address=1+Main+St&key=${key}`);
    // What the fakes keep as records is what the app sent them, so this is checked before a request puts the key into a
    // data field on purpose (a customer's description is the person's own data, shown back to them in Saved data).
    stateAtRest = srv.core.store.db.prepare("select app_id, doc from app_state").all() as Array<Record<string, unknown>>;
    // The key typed into data fields and search boxes: the log, deliveries and Activity still must not show it.
    await fetch(`${srv.url}/stripe/v1/customers`, { method: "POST", headers: { authorization: `Bearer ${key}`, "content-type": "application/x-www-form-urlencoded" }, body: `name=${key}&description=key+${key}&metadata[k]=${key}` });
    await fetch(`${srv.url}/resend/emails`, { method: "POST", headers: { authorization: `Bearer ${key}`, "content-type": "application/json" }, body: JSON.stringify({ from: "a@example.com", to: "b@example.com", subject: `subject ${key}`, text: `body ${key}` }) });
    await fetch(`${srv.url}/zoho/books/v3/contacts?organization_id=1&search_text=${key}`, { headers: { authorization: `Zoho-oauthtoken ${key}` } });
    await fetch(`${srv.url}/quickbooks/v3/company/1/query?query=${encodeURIComponent(`select * from Customer where DisplayName = '${key}'`)}`, { headers: { authorization: `Bearer ${key}` } });
  });
  afterAll(() => srv.stop());

  const scan = (rows: Array<Record<string, unknown>>) => {
    const key = srv.sandbox.secretKey;
    const bad: string[] = [];
    for (const r of rows) for (const [col, v] of Object.entries(r)) if (typeof v === "string" && v.includes(key)) bad.push(`${col}: ${v.slice(Math.max(0, v.indexOf(key) - 40), v.indexOf(key) + 60)}`);
    return bad;
  };

  it("the request log", () => {
    const rows = srv.core.store.db.prepare("select * from requests").all() as Array<Record<string, unknown>>;
    expect(rows.length).toBeGreaterThan(20);
    expect(scan(rows)).toEqual([]);
  });

  it("webhook deliveries", () => {
    const rows = srv.core.store.db.prepare("select * from deliveries").all() as Array<Record<string, unknown>>;
    expect(scan(rows)).toEqual([]);
  });

  it("each app's saved records (after calls that carry the key only where a service carries it)", () => {
    expect(stateAtRest.length).toBeGreaterThan(5);
    expect(scan(stateAtRest)).toEqual([]);
  });

  it("the Activity the dashboard reads", async () => {
    const res = await fetch(`${srv.url}/_lookalyke/api/activity?limit=500`, { headers: { host: new URL(srv.url).host } });
    const text = await res.text();
    expect(res.status).toBe(200);
    expect(text).not.toContain(srv.sandbox.secretKey);
  });
});
