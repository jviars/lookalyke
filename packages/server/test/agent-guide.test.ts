/**
 * `GET /_lookalyke/api/agent`: the guide an AI agent reads first. Its curl lines are run here, in the order it gives
 * them, with the variables it asks the agent to set, so the guide can't drift from the real routes.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { RunningServer } from "../src/index.js";
import { dash, withOwner, type Dash } from "./dash.js";

/** The shell words of one line: "double" (with $VARS expanded), 'single' (as is), and bare words (expanded). */
function words(line: string, vars: Record<string, string>): string[] {
  const expand = (s: string) => s.replace(/\$([A-Z_]+)/g, (_, k: string) => vars[k] ?? "");
  const out: string[] = [];
  const re = /"((?:[^"\\]|\\.)*)"|'([^']*)'|(\S+)/g;
  for (let m = re.exec(line); m; m = re.exec(line)) out.push(m[1] !== undefined ? expand(m[1]) : m[2] !== undefined ? m[2] : expand(m[3]!));
  return out;
}

/** Runs one `curl` line the way curl would: -X, -H, -d (a JSON body here), -s and -N ignored. */
async function curl(line: string, vars: Record<string, string>): Promise<{ status: number; body: any; type: string }> {
  const w = words(line, vars);
  expect(w[0]).toBe("curl");
  let method = "GET";
  let url = "";
  let body: string | undefined;
  const headers: Record<string, string> = {};
  for (let i = 1; i < w.length; i++) {
    const a = w[i]!;
    if (a === "-s" || a === "-N") continue;
    if (a === "-X") method = w[++i]!;
    else if (a === "-H") {
      const h = w[++i]!;
      const at = h.indexOf(":");
      headers[h.slice(0, at).trim().toLowerCase()] = h.slice(at + 1).trim();
    } else if (a === "-d") {
      body = w[++i]!;
      if (method === "GET") method = "POST";
    } else if (a.startsWith("-")) throw new Error(`The guide uses a curl option the test doesn't know: ${a}`);
    else url = a;
  }
  const res = await fetch(url, { method, headers, body });
  const type = res.headers.get("content-type") ?? "";
  const text = await res.text();
  return { status: res.status, body: type.includes("json") ? JSON.parse(text) : text, type };
}

/** The lines of every ```sh block. */
const shellLines = (md: string) => [...md.matchAll(/```sh\n([\s\S]*?)```/g)].flatMap((m) => m[1]!.split("\n").filter(Boolean));

describe("the agent guide", () => {
  let srv: RunningServer;
  let owner: Dash;
  let scopedKey: string;
  let allKey: string;
  beforeAll(async () => {
    // Sign-in required, as on a public copy: the key is the only way in.
    ({ srv, owner } = await withOwner());
    expect((await owner.post("/sandboxes", { name: "other" })).status).toBe(201);
    scopedKey = (await owner.post("/api-keys", { name: "Agent", sandbox: "main" })).body.key;
    allKey = (await owner.post("/api-keys", { name: "Everywhere", sandbox: null })).body.key;
  });
  afterAll(() => srv.stop());

  const read = async (key: string, sandbox?: string) => {
    const r = await fetch(`${srv.url}/_lookalyke/api/agent`, { headers: { authorization: `Bearer ${key}`, ...(sandbox ? { "x-lookalyke-sandbox": sandbox } : {}) } });
    return { status: r.status, type: r.headers.get("content-type") ?? "", text: await r.text() };
  };

  it("is Markdown, names the address and the key's sandbox, and gives the app's .env lines", async () => {
    const g = await read(scopedKey);
    expect(g.status).toBe(200);
    expect(g.type).toMatch(/^text\/markdown/);
    expect(g.text).toContain(`# Lookalyke at ${srv.url}`);
    expect(g.text).toContain("Your API key is for the sandbox `main` only.");
    expect(g.text).toContain(`export LOOKALYKE_URL=${srv.url}`);
    const env = (await dash(srv, { token: scopedKey }).get("/connect")).body.env as string;
    expect(g.text).toContain(env);
    expect(g.text).toContain(srv.sandbox.secretKey);
    // What a one-sandbox key can't do is said, and the sandbox routes it can't use are not offered.
    expect(g.text).toContain("## What this key can't do");
    expect(g.text).not.toContain("## Sandboxes");
  });

  it("never contains the API key itself, or another sandbox's keys", async () => {
    for (const [key, sandbox] of [[scopedKey, undefined], [allKey, undefined], [allKey, "other"]] as const) {
      const g = await read(key, sandbox);
      expect(g.text).not.toContain(key);
      expect(g.text).not.toContain(key.slice("lk_api_".length));
      expect(g.text).not.toContain(srv.adminToken);
    }
    expect((await read(scopedKey)).text).not.toContain(srv.core.store.getSandbox("other")!.secretKey);
  });

  it("for a key for all sandboxes, says how to pick one and shows the one asked for", async () => {
    const g = await read(allKey, "other");
    expect(g.text).toContain("Your API key works in every sandbox. This guide shows `other`.");
    expect(g.text).toContain(srv.core.store.getSandbox("other")!.secretKey);
    expect(g.text).toContain("## Sandboxes");
  });

  it("is refused to a one-sandbox key asking about another sandbox, and to nobody", async () => {
    expect((await read(scopedKey, "other")).status).toBe(403);
    expect((await fetch(`${srv.url}/_lookalyke/api/agent`)).status).toBe(401);
  });

  it("works for the admin token and a signed-in person too", async () => {
    expect((await fetch(`${srv.url}/_lookalyke/api/agent`, { headers: { authorization: `Bearer ${srv.adminToken}` } })).status).toBe(200);
    const r = await owner.get("/agent");
    expect(r.status).toBe(200);
    expect(r.body).toContain("You are signed in as a person.");
  });

  /** Runs every curl line of a guide in order. Returns what each answered. */
  async function runAll(key: string) {
    const g = await read(key);
    const vars: Record<string, string> = { LOOKALYKE_URL: srv.url, LOOKALYKE_API_KEY: key };
    // The set-up lines the guide gives, evaluated the way a shell would.
    for (const line of shellLines(g.text)) {
      const m = /^(?:export )?([A-Z_]+)=(.*)$/.exec(line);
      if (m && !m[2]!.includes("<")) vars[m[1]!] = words(m[2]!, vars).join(" ");
    }
    expect(vars.LK).toBe(`${srv.url}/_lookalyke/api`);
    expect(vars.AUTH).toBe(`Authorization: Bearer ${key}`);
    const ran: Array<{ line: string; status: number; body: any }> = [];
    for (const line of shellLines(g.text)) {
      if (!line.startsWith("curl ")) continue;
      if (line.includes("<")) continue; // a placeholder for something only the agent knows, like an Activity row's id
      const r = await curl(line, vars);
      ran.push({ line, ...r });
      // The guide says to send from the phone it just added.
      if (line.includes("/phones\"") && line.includes("-X POST") && r.status === 200) vars.PHONE_ID = r.body.id;
    }
    return ran;
  }

  it("every curl line in it works, run in the order it gives them, with a one-sandbox key", async () => {
    const ran = await runAll(scopedKey);
    for (const r of ran) expect(r.status, `${r.line}\n${JSON.stringify(r.body)}`).toBeLessThan(300);
    const routes = ran.map((r) => r.line);
    // The main things an agent does are all among them.
    for (const want of ["/connect", "-X PUT \"$LK/apps/stripe\"", "/seeds/busy-spring-week/load", "/apps/stripe/triggers/payment.succeeded", "/phones/$PHONE_ID/messages", "-X PUT \"$LK/behavior/stripe\"", "-X POST \"$LK/reset\"", "/activity?limit=20", "/apps/resend/inbox"]) {
      expect(routes.some((l) => l.includes(want)), want).toBe(true);
    }
    const paid = ran.find((r) => r.line.includes("/triggers/payment.succeeded"))!;
    expect(paid.body.message).toMatch(/^Paid invoice/);
    const text = ran.find((r) => r.line.includes("/messages"))!;
    expect(text.body.text).toBe("Is Tuesday still OK?");
    // It all happened in main.
    expect(srv.core.store.isAppEnabled("main", "stripe")).toBe(true);
    expect(srv.core.store.getSandbox("main")!.activeSeed).toBe("busy-spring-week");
  });

  it("every curl line works with a key for all sandboxes too, including making a sandbox", async () => {
    const ran = await runAll(allKey);
    for (const r of ran) expect(r.status, `${r.line}\n${JSON.stringify(r.body)}`).toBeLessThan(300);
    expect(ran.some((r) => r.line.includes("-X POST \"$LK/sandboxes\""))).toBe(true);
    expect(srv.core.store.getSandbox("agent-run-1")).not.toBeNull();
  });

  it("its CLI lines are commands the CLI has", async () => {
    const { COMMANDS } = await import("../src/cli/args.js");
    const g = await read(allKey);
    const cli = shellLines(g.text).filter((l) => l.startsWith("npx lookalyke "));
    expect(cli.length).toBeGreaterThan(8);
    for (const l of cli) expect(COMMANDS as readonly string[], l).toContain(l.split(" ")[2]);
  });
});
