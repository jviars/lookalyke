import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { AdminError, resetPassword } from "../src/admin.js";
import { COMMANDS, parseCli, UsageError } from "../src/cli/args.js";
import { clock, parseDelay } from "../src/cli/commands.js";
import type { Io } from "../src/cli/io.js";
import { table } from "../src/cli/io.js";
import { runCli } from "../src/cli/main.js";
import { buildStartOptions } from "../src/cli/start.js";
import { hashPassword, verifyPassword } from "../src/crypto.js";
import { resolveDashboardDir } from "../src/dashboard-dir.js";
import { openDb } from "../src/db.js";
import type { RunningServer } from "../src/index.js";
import { Store } from "../src/store.js";
import { VERSION } from "../src/version.js";
import { startTestServer, waitFor } from "./helpers.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const pkgRoot = path.resolve(here, "..");

const tmp: string[] = [];
const mkdtemp = (name = "cli") => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), `lookalyke-${name}-`));
  tmp.push(d);
  return d;
};
afterAll(() => {
  for (const d of tmp) fs.rmSync(d, { recursive: true, force: true });
});

/** An Io that collects what is printed and sees none of this machine's LOOKALYKE_* settings. */
function capture(over: Partial<Io> = {}) {
  const out: string[] = [];
  const err: string[] = [];
  const io: Io = { out: (t) => out.push(t), err: (t) => err.push(t), env: {}, cwd: mkdtemp("cwd"), columns: 140, ...over };
  return { io, out, err, text: () => out.join("\n"), errText: () => err.join("\n") };
}

describe("the version", () => {
  it("is the one in package.json", () => {
    expect(VERSION).toBe(JSON.parse(fs.readFileSync(path.join(pkgRoot, "package.json"), "utf8")).version);
  });
});

/* ------------------------------------------------------------------ */

describe("parsing the command line", () => {
  it("starts when no command is given, and reads the start flags", () => {
    const p = parseCli(["--apps", "stripe,quo,resend", "--seed", "busy-spring-week", "--memory", "--port=4200", "--no-sign-in"]);
    expect(p.command).toBe("start");
    expect(p.named).toBe(false);
    expect(p.args).toEqual([]);
    expect(p.flags).toMatchObject({ apps: "stripe,quo,resend", seed: "busy-spring-week", memory: true, port: "4200", "no-sign-in": true });
  });

  it("accepts an explicit start", () => {
    const p = parseCli(["start", "--data", "./.lookalyke", "--quiet"]);
    expect(p).toMatchObject({ command: "start", named: true, flags: { data: "./.lookalyke", quiet: true } });
  });

  it("knows every command in the handoff", () => {
    for (const c of ["apps", "keys", "env", "sandbox", "trigger", "text", "break", "reset", "reset-password", "seed", "activity", "status", "help", "version"]) {
      expect(COMMANDS).toContain(c);
      expect(parseCli([c]).command).toBe(c);
    }
  });

  it("splits a command from its words and flags, wherever the flags sit", () => {
    const p = parseCli(["--url", "http://x:1", "apps", "on", "quo", "--json", "stripe"]);
    expect(p).toMatchObject({ command: "apps", args: ["on", "quo", "stripe"], flags: { url: "http://x:1", json: true } });
  });

  it("reads text --from and the message", () => {
    const p = parseCli(["text", "quo", "--from", "+15550104471", "YES"]);
    expect(p).toMatchObject({ command: "text", args: ["quo", "YES"], flags: { from: "+15550104471" } });
    expect(parseCli(["text", "quo", "--from", "+1", "--", "-hello"]).args).toEqual(["quo", "-hello"]);
  });

  it("turns the flags after a trigger into its parameters (even ones other commands use)", () => {
    const p = parseCli(["trigger", "stripe", "payment.succeeded", "--invoice", "in_1043", "--amount=1200", "--from", "+1555", "--force"]);
    expect(p.command).toBe("trigger");
    expect(p.args).toEqual(["stripe", "payment.succeeded"]);
    expect(p.params).toEqual({ invoice: "in_1043", amount: "1200", from: "+1555", force: "true" });
    // The common flags still belong to the command.
    const q = parseCli(["trigger", "stripe", "payment.succeeded", "--json", "--sandbox", "ci", "--invoice", "in_1"]);
    expect(q.flags).toMatchObject({ json: true, sandbox: "ci" });
    expect(q.params).toEqual({ invoice: "in_1" });
  });

  it("refuses what it doesn't know, and says so as a usage error", () => {
    expect(() => parseCli(["frobnicate"])).toThrow(UsageError);
    expect(() => parseCli(["keys", "--nope"])).toThrow(/Unknown option --nope/);
    expect(() => parseCli(["--port"])).toThrow(/--port needs a value/);
  });

  it("reads -h and -v", () => {
    expect(parseCli(["-h"]).flags.help).toBe(true);
    expect(parseCli(["-v"]).flags.version).toBe(true);
  });

  it("reads delays and tables", () => {
    expect(parseDelay("3s")).toBe(3);
    expect(parseDelay("500ms")).toBe(0.5);
    expect(parseDelay("2")).toBe(2);
    expect(() => parseDelay("soon")).toThrow(UsageError);
    expect(() => parseDelay("61s")).toThrow(UsageError);
    expect(table([["a", "bb", "tail"], ["ccc", "d", "x"]], 80)).toEqual(["a    bb  tail", "ccc  d   x"]);
    expect(table([["a", "z".repeat(200)]], 50)[0]!.length).toBeLessThanOrEqual(50);
    expect(clock(new Date(2024, 0, 5, 9, 3, 7).getTime(), new Date(2024, 0, 5, 20).getTime())).toBe("09:03:07");
    expect(clock(new Date(2024, 0, 4, 9, 3, 7).getTime(), new Date(2024, 0, 5, 20).getTime())).toBe("Jan 4 09:03");
  });
});

/* ------------------------------------------------------------------ */

describe("start flags", () => {
  const opts = (argv: string[], env: NodeJS.ProcessEnv = {}) => buildStartOptions(parseCli(argv), { env, cwd: "/work" });

  it("turns flags into start options", () => {
    const o = opts(["--port", "4300", "--host", "0.0.0.0", "--apps", "stripe, quo", "--seed", "card-trouble", "--memory", "--demo", "--public-url", "https://lk.example.com", "--allowed-webhook-hosts", "a.test,b.test:3000", "--require-sign-in", "--auto-sandboxes", "--quiet"]);
    expect(o).toMatchObject({
      port: 4300,
      host: "0.0.0.0",
      apps: ["stripe", "quo"],
      seed: "card-trouble",
      memory: true,
      demo: true,
      publicUrl: "https://lk.example.com",
      allowedWebhookHosts: ["a.test", "b.test:3000"],
      requireSignIn: true,
      autoCreateSandboxes: true,
      quiet: true,
    });
  });

  it("leaves out what was not given, so the environment and defaults apply", () => {
    const o = opts([]);
    for (const k of ["port", "host", "apps", "seed", "memory", "demo", "publicUrl", "dataDir", "requireSignIn"]) expect(o).not.toHaveProperty(k);
  });

  it("puts --data next to where you ran it, and --no-sign-in as false", () => {
    expect(opts(["--data", "./d"]).dataDir).toBe(path.resolve("/work", "d"));
    expect(opts(["--no-sign-in"]).requireSignIn).toBe(false);
  });

  it("takes apps and seed from the environment when no flag says otherwise", () => {
    const o = opts([], { LOOKALYKE_APPS: "stripe,resend", LOOKALYKE_SEED: "busy-spring-week" });
    expect(o.apps).toEqual(["stripe", "resend"]);
    expect(o.seed).toBe("busy-spring-week");
    expect(opts(["--apps", "quo"], { LOOKALYKE_APPS: "stripe" }).apps).toEqual(["quo"]);
  });

  it("refuses bad values before starting anything", () => {
    expect(() => opts(["--port", "99999"])).toThrow(/--port/);
    expect(() => opts(["--port", "abc"])).toThrow(/--port/);
    expect(() => opts(["--apps", "stripe,nope"])).toThrow(/No app called "nope"/);
    expect(() => opts(["--seed", "nope"])).toThrow(/No starting data called "nope"/);
    expect(() => opts(["--memory", "--data", "x"])).toThrow(/--memory/);
    expect(() => opts(["--no-sign-in", "--require-sign-in"])).toThrow(/opposite/);
    expect(() => opts(["--public-url", "lookalyke.example.com"])).toThrow(/--public-url/);
    expect(() => opts(["--dashboard-dir", "/definitely/not/here"])).toThrow(/no index.html/);
  });

  it("turns sign-in on when the address people use isn't this machine (a proxy reaches us from 127.0.0.1)", () => {
    expect(opts(["--public-url", "https://my-laptop.tailnet.ts.net"]).requireSignIn).toBe(true);
    expect(opts([], { LOOKALYKE_PUBLIC_URL: "https://lk.example.com" }).requireSignIn).toBe(true);
    expect(opts([], { RAILWAY_PUBLIC_DOMAIN: "lookalyke.up.railway.app" }).requireSignIn).toBe(true);
    // Unless you said otherwise, in either place.
    expect(opts(["--public-url", "https://lk.example.com", "--no-sign-in"]).requireSignIn).toBe(false);
    expect(opts(["--public-url", "https://lk.example.com"], { LOOKALYKE_REQUIRE_SIGN_IN: "0" })).not.toHaveProperty("requireSignIn");
    // A public URL that is this machine changes nothing.
    expect(opts(["--public-url", "http://localhost:4100"])).not.toHaveProperty("requireSignIn");
    expect(opts(["--public-url", "http://127.0.0.1:4100"])).not.toHaveProperty("requireSignIn");
  });

  it("keeps a saved seed's name without knowing it", () => {
    expect(opts(["--seed", "saved-my-data"]).seed).toBe("saved-my-data");
  });
});

/* ------------------------------------------------------------------ */

describe("finding the dashboard", () => {
  const withIndex = (dir: string) => {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "index.html"), "<!doctype html>");
    return dir;
  };
  const fakePackage = (root: string) => {
    fs.mkdirSync(path.join(root, "dist"), { recursive: true });
    fs.mkdirSync(path.join(root, "src"), { recursive: true });
    fs.writeFileSync(path.join(root, "package.json"), JSON.stringify({ name: "lookalyke" }));
    return { dist: pathToFileURL(path.join(root, "dist", "cli.js")).href, src: pathToFileURL(path.join(root, "src", "cli.ts")).href };
  };

  it("prefers --dashboard-dir, then LOOKALYKE_DASHBOARD_DIR", () => {
    const a = withIndex(mkdtemp("a"));
    const b = withIndex(mkdtemp("b"));
    expect(resolveDashboardDir({ flag: a, env: { LOOKALYKE_DASHBOARD_DIR: b } })).toBe(a);
    expect(resolveDashboardDir({ env: { LOOKALYKE_DASHBOARD_DIR: b } })).toBe(b);
  });

  it("says so when a folder you named has no dashboard", () => {
    expect(() => resolveDashboardDir({ flag: mkdtemp("empty"), env: {} })).toThrow(/--dashboard-dir .* no index.html/);
    expect(() => resolveDashboardDir({ env: { LOOKALYKE_DASHBOARD_DIR: mkdtemp("empty") } })).toThrow(/LOOKALYKE_DASHBOARD_DIR/);
  });

  it("finds dist/dashboard next to the built CLI", () => {
    const root = mkdtemp("pkg");
    const { dist } = fakePackage(root);
    const dash = withIndex(path.join(root, "dist", "dashboard"));
    expect(resolveDashboardDir({ env: {}, fromUrl: dist })).toBe(dash);
  });

  it("finds the monorepo's dashboard build from the package folder, and from source", () => {
    const root = mkdtemp("mono");
    const { dist, src } = fakePackage(path.join(root, "packages", "server"));
    expect(resolveDashboardDir({ env: {}, fromUrl: dist })).toBeNull();
    const dash = withIndex(path.join(root, "packages", "dashboard", "dist"));
    expect(resolveDashboardDir({ env: {}, fromUrl: dist })).toBe(dash);
    expect(resolveDashboardDir({ env: {}, fromUrl: src })).toBe(dash);
    // A packaged copy wins over the monorepo's.
    const packaged = withIndex(path.join(root, "packages", "server", "dist", "dashboard"));
    expect(resolveDashboardDir({ env: {}, fromUrl: src })).toBe(packaged);
  });

  it("serves only files inside it: a broken escape is a 404, and a folder named like it stays out", async () => {
    const root = mkdtemp("serve");
    const dash = withIndex(path.join(root, "dist"));
    fs.mkdirSync(path.join(root, "dist-old"));
    fs.writeFileSync(path.join(root, "dist-old", "secret.txt"), "not for you");
    const srv = await startTestServer({ dashboardDir: dash });
    try {
      expect((await fetch(`${srv.url}/index.html`)).status).toBe(200);
      expect((await fetch(`${srv.url}/%E0%A4%A`)).status).toBe(404);
      const sneak = await fetch(`${srv.url}/..%2fdist-old%2fsecret.txt`);
      expect(await sneak.text()).not.toContain("not for you");
    } finally {
      await srv.stop();
    }
  });
});

/* ------------------------------------------------------------------ */

describe("reset-password (works on the data folder)", () => {
  /** A data folder with an owner and a second person, each with a session. */
  function dataFolder() {
    const dir = mkdtemp("data");
    const db = openDb({ dataDir: dir });
    const store = new Store(db);
    const owner = store.createAccount({ email: "owner@example.com", name: "Owner", passwordHash: hashPassword("old password 1"), owner: true });
    const other = store.createAccount({ email: "dana@example.com", name: "Dana", passwordHash: hashPassword("dana password 1"), owner: false });
    store.createSession(owner.id, "hash-a", Date.now() + 1e6);
    store.createSession(owner.id, "hash-b", Date.now() + 1e6);
    store.createSession(other.id, "hash-c", Date.now() + 1e6);
    db.close();
    return dir;
  }
  const read = (dir: string) => {
    const db = openDb({ dataDir: dir });
    const store = new Store(db);
    return { store, db, done: () => db.close() };
  };

  it("makes a strong password when none is given, and signs that account out", () => {
    const dir = dataFolder();
    const r = resetPassword({ dataDir: dir, email: "OWNER@example.com" });
    expect(r.generated).toBe(true);
    expect(r.password.length).toBeGreaterThanOrEqual(20);
    expect(r.sessionsEnded).toBe(2);
    const { store, done } = read(dir);
    expect(verifyPassword(r.password, store.getAccountByEmail("owner@example.com")!.passwordHash)).toBe(true);
    expect(verifyPassword("old password 1", store.getAccountByEmail("owner@example.com")!.passwordHash)).toBe(false);
    expect(store.sessionAccount("hash-a")).toBeNull();
    expect(store.sessionAccount("hash-b")).toBeNull();
    // Someone else stays signed in and keeps their password.
    expect(store.sessionAccount("hash-c")?.email).toBe("dana@example.com");
    expect(verifyPassword("dana password 1", store.getAccountByEmail("dana@example.com")!.passwordHash)).toBe(true);
    done();
  });

  it("two generated passwords are different", () => {
    const dir = dataFolder();
    expect(resetPassword({ dataDir: dir, email: "owner@example.com" }).password).not.toBe(resetPassword({ dataDir: dir, email: "owner@example.com" }).password);
  });

  it("uses the password you give", () => {
    const dir = dataFolder();
    const r = resetPassword({ dataDir: dir, email: "dana@example.com", password: "a brand new one" });
    expect(r).toMatchObject({ generated: false, password: "a brand new one" });
    const { store, done } = read(dir);
    expect(verifyPassword("a brand new one", store.getAccountByEmail("dana@example.com")!.passwordHash)).toBe(true);
    done();
  });

  it("refuses with a sentence when it can't", () => {
    const dir = dataFolder();
    expect(() => resetPassword({ dataDir: dir, email: "nobody@example.com" })).toThrow(/No account for nobody@example.com/);
    expect(() => resetPassword({ dataDir: dir, email: "dana@example.com", password: "short" })).toThrow(/at least 10/);
    expect(() => resetPassword({ dataDir: mkdtemp("nothing"), email: "a@b.c" })).toThrow(/No Lookalyke data/);
    expect(() => resetPassword({ dataDir: ":memory:", email: "a@b.c" })).toThrow(AdminError);
    // Looking in an empty folder must not leave a database behind.
    const empty = mkdtemp("nothing2");
    try {
      resetPassword({ dataDir: empty, email: "a@b.c" });
    } catch {
      /* expected */
    }
    expect(fs.readdirSync(empty)).toEqual([]);
  });

  it("works from the command, with --data or LOOKALYKE_DATA", async () => {
    const dir = dataFolder();
    const a = capture();
    expect(await runCli(["reset-password", "owner@example.com", "--data", dir], a.io)).toBe(0);
    expect(a.text()).toMatch(/New password for owner@example.com/);
    const shown = a.out.find((l) => /^\s{2}\S{20,}$/.test(l))!.trim();
    expect(shown).toBeTruthy();
    expect(a.text()).toMatch(/Signed out 2 sessions/);

    const b = capture({ env: { LOOKALYKE_DATA: dir } });
    expect(await runCli(["reset-password", "dana@example.com", "--password", "my own password"], b.io)).toBe(0);
    expect(b.text()).toBe("Password changed for dana@example.com.\nSigned out 1 session.");
    expect(b.text()).not.toContain("my own password");

    const { store, done } = read(dir);
    expect(verifyPassword(shown, store.getAccountByEmail("owner@example.com")!.passwordHash)).toBe(true);
    done();
  });

  it("exits 2 for --memory or no email, and 1 for a folder with nothing in it", async () => {
    const a = capture();
    expect(await runCli(["reset-password", "a@b.c", "--memory"], a.io)).toBe(2);
    expect(a.errText()).toMatch(/--memory/);
    expect(await runCli(["reset-password"], capture().io)).toBe(2);
    const c = capture();
    expect(await runCli(["reset-password", "a@b.c", "--data", mkdtemp("none")], c.io)).toBe(1);
    expect(c.errText()).toMatch(/No Lookalyke data/);
  });
});

/* ------------------------------------------------------------------ */

describe("help and version", () => {
  it("prints the version and the help, and exits 2 for a command it doesn't know", async () => {
    const v = capture();
    expect(await runCli(["--version"], v.io)).toBe(0);
    expect(v.text()).toBe(`lookalyke ${VERSION}`);
    const h = capture();
    expect(await runCli(["help"], h.io)).toBe(0);
    expect(h.text()).toContain("lookalyke trigger <app> <trigger>");
    expect(h.text()).toContain("Never point a live app at Lookalyke");
    const one = capture();
    expect(await runCli(["break", "--help"], one.io)).toBe(0);
    expect(one.text()).toContain("lookalyke break <app>");
    const bad = capture();
    expect(await runCli(["help", "nonsense"], bad.io)).toBe(2);
    expect(await runCli(["nonsense"], capture().io)).toBe(2);
  });

  it("says what is missing from a command", async () => {
    for (const argv of [["env"], ["text", "quo"], ["break", "stripe"], ["break", "stripe", "wobble"], ["trigger"], ["sandbox", "new"], ["apps", "on"], ["seed", "load"], ["activity", "--limit", "0"], ["reset", "stripe", "--keep-log"]]) {
      const c = capture();
      expect(await runCli(argv, c.io), argv.join(" ")).toBe(2);
      // A usage mistake must not need a server: it is found before any connection is tried.
      expect(c.errText()).not.toMatch(/isn't running/);
    }
  });
});

/* ------------------------------------------------------------------ */

describe("commands against a running server", () => {
  let srv: RunningServer;
  let prevScale: string | undefined;
  beforeAll(async () => {
    prevScale = process.env.LOOKALYKE_TEXT_DELAY_SCALE;
    process.env.LOOKALYKE_TEXT_DELAY_SCALE = "0.05";
    srv = await startTestServer();
  });
  afterAll(async () => {
    if (prevScale === undefined) delete process.env.LOOKALYKE_TEXT_DELAY_SCALE;
    else process.env.LOOKALYKE_TEXT_DELAY_SCALE = prevScale;
    await srv.stop();
  });
  beforeEach(() => {
    srv.core.loadSeed(srv.sandbox.id, "empty");
    srv.core.resetEverything(srv.sandbox.id);
    for (const id of ["stripe", "quo", "abc-supply"]) srv.core.store.setAppEnabled(srv.sandbox.id, id, true);
    for (const id of ["stripe", "quo", "abc-supply"]) srv.core.setBehavior(srv.sandbox.id, id, { mode: "normal" });
  });

  const run = async (...argv: string[]) => {
    const c = capture();
    const code = await runCli([...argv, "--url", srv.url], c.io);
    return { code, out: c.text(), err: c.errText(), lines: c.out };
  };

  it("status: is it up, where, and which apps are on", async () => {
    const r = await run("status");
    expect(r.code).toBe(0);
    expect(r.out).toContain(`Lookalyke ${VERSION} is running at ${srv.url}`);
    expect(r.out).toMatch(/Apps on: stripe, .*quo/);
    const j = JSON.parse((await run("status", "--json")).out);
    expect(j).toMatchObject({ up: true, sandbox: "main" });
    expect(j.apps).toContain("stripe");
  });

  it("keys prints the sandbox's secret and public keys", async () => {
    const r = await run("keys");
    expect(r.code).toBe(0);
    expect(r.out).toContain(srv.sandbox.secretKey);
    expect(r.out).toContain(srv.sandbox.publicKey);
    expect(JSON.parse((await run("keys", "--json")).out)).toEqual({ sandbox: "main", secretKey: srv.sandbox.secretKey, publicKey: srv.sandbox.publicKey });
  });

  it("apps lists, turns on and off", async () => {
    expect((await run("apps")).out).toMatch(/^on\s+stripe\s+Stripe/m);
    const off = await run("apps", "off", "quo", "abc-supply");
    expect(off.code).toBe(0);
    expect(off.out).toMatch(/Quo.*off/is);
    expect(srv.core.store.isAppEnabled("main", "quo")).toBe(false);
    expect(srv.core.store.isAppEnabled("main", "abc-supply")).toBe(false);
    expect((await run("apps")).out).toMatch(/^off\s+quo/m);
    expect((await run("apps", "on", "quo,abc-supply")).code).toBe(0);
    expect(srv.core.store.isAppEnabled("main", "quo")).toBe(true);
    const bad = await run("apps", "on", "nonesuch");
    expect(bad.code).toBe(1);
    expect(bad.err).toMatch(/no app called "nonesuch"/i);
  });

  it("env prints the Connect panel's lines, for one app or all that are on", async () => {
    const one = await run("env", "stripe");
    expect(one.code).toBe(0);
    expect(one.out).toContain(`STRIPE_SECRET_KEY=${srv.sandbox.secretKey}`);
    expect(one.out).not.toContain("TWILIO_");
    const all = await run("env", "--all");
    expect(all.out).toContain("STRIPE_SECRET_KEY=");
    expect(all.out).toContain("RESEND_API_KEY=");
    expect(all.out).toContain("LOOKALYKE_URL=");
    srv.core.store.setAppEnabled("main", "twilio", false);
    expect((await run("env", "--all")).out).not.toContain("TWILIO_AUTH_TOKEN");
    srv.core.store.setAppEnabled("main", "twilio", true);
    expect((await run("env", "stripe", "--json")).out).toContain('"env"');
  });

  it("sandboxes: new, list, keys, delete, and --sandbox", async () => {
    const made = await run("sandbox", "new", "Feature X");
    expect(made.code).toBe(0);
    expect(made.out).toContain("Made sandbox feature-x.");
    const fx = srv.core.store.getSandbox("feature-x")!;
    expect(made.out).toContain(fx.secretKey);
    expect((await run("sandbox", "new", "feature-x")).err).toMatch(/already a sandbox/i);

    const list = await run("sandbox", "list");
    expect(list.out).toMatch(/^main\b/m);
    expect(list.out).toMatch(/^feature-x\b/m);

    expect((await run("sandbox", "keys", "feature-x")).out).toContain(fx.secretKey);
    expect((await run("sandbox", "keys", "Feature X")).out).toContain(fx.secretKey);
    expect((await run("keys", "--sandbox", "feature-x")).out).toContain(fx.publicKey);
    expect((await run("keys", "--sandbox", "feature-x")).out).not.toContain(srv.sandbox.secretKey);
    expect((await run("sandbox", "keys")).out).toContain(srv.sandbox.secretKey);

    const del = await run("sandbox", "delete", "feature-x");
    expect(del.code).toBe(0);
    expect(srv.core.store.getSandbox("feature-x")).toBeNull();
    const gone = await run("sandbox", "delete", "feature-x");
    expect(gone.code).toBe(1);
    expect(gone.err).toMatch(/No sandbox called "feature-x"/);
  });

  it("trigger: lists an app's, runs one with parameters, and shows the server's reason when it can't", async () => {
    const list = await run("trigger", "quo");
    expect(list.code).toBe(0);
    expect(list.out).toMatch(/^text\.inbound\s+A customer texts back/m);

    const sent = await run("trigger", "quo", "text.inbound", "--from", "+15550104471", "--text", "YES");
    expect(sent.code).toBe(0);
    expect(sent.out).toMatch(/texted your business number/);
    expect(sent.out).toContain("YES");

    const none = await run("trigger", "stripe", "payment.succeeded");
    expect(none.code).toBe(1);
    expect(none.err).toMatch(/no open invoice/i);

    expect((await run("trigger", "quo", "nope")).err).toMatch(/no trigger called "nope"/i);
    expect((await run("trigger", "stripe", "payment.succeeded", "--json")).code).toBe(1);

    // With some data loaded, the same command pays an invoice.
    expect((await run("seed", "load", "busy-spring-week")).code).toBe(0);
    const paid = await run("trigger", "stripe", "payment.succeeded");
    expect(paid.code).toBe(0);
    expect(paid.out).toMatch(/Paid invoice/);
  });

  it("text: adds the phone if it is new, then sends the customer's message", async () => {
    const first = await run("text", "quo", "--from", "+15550104471", "YES");
    expect(first.code).toBe(0);
    expect(first.out).toMatch(/Added .*as a customer's phone/);
    expect(first.out).toContain("\u201cYES\u201d");
    const phones = srv.core.withLk("main", "quo", (lk) => srv.core.apps.get("quo")!.phone!.list(lk));
    expect(phones).toHaveLength(1);
    expect(phones[0]!.messages.some((m) => m.from === "you" && m.text === "YES")).toBe(true);

    // The same person written another way is found, not added again. A message can be several words.
    const again = await run("text", "quo", "--from", "(555) 010-4471", "yes", "please");
    expect(again.code).toBe(0);
    expect(again.out).not.toMatch(/Added/);
    const after = srv.core.withLk("main", "quo", (lk) => srv.core.apps.get("quo")!.phone!.list(lk));
    expect(after).toHaveLength(1);
    expect(after[0]!.messages.filter((m) => m.from === "you").map((m) => m.text)).toEqual(["YES", "yes please"]);

    expect((await run("text", "stripe", "--from", "+1555", "hi")).err).toMatch(/no customer's phone/i);
  });

  it("break: slow with a delay, errors with a status, down, and back to normal", async () => {
    const mode = (app: string) => srv.core.store.getBehavior("main", app);
    expect((await run("break", "abc-supply", "slow", "3s")).out).toBe("abc-supply now answers after 3s.");
    expect(mode("abc-supply")).toMatchObject({ mode: "slow", delaySec: 3 });
    await run("break", "abc-supply", "slow", "500ms");
    expect(mode("abc-supply").delaySec).toBe(0.5);
    expect((await run("break", "stripe", "errors", "429")).out).toBe("stripe now answers every call with 429.");
    expect(mode("stripe")).toMatchObject({ mode: "errors", errorStatus: 429 });
    await run("break", "stripe", "errors");
    expect(mode("stripe")).toMatchObject({ mode: "errors", errorStatus: 429 });
    expect((await run("break", "stripe", "down")).out).toBe("stripe is down.");
    expect(mode("stripe").mode).toBe("down");
    expect((await run("break", "stripe", "normal")).code).toBe(0);
    expect(mode("stripe").mode).toBe("normal");

    for (const argv of [["slow", "soon"], ["slow", "99s"], ["errors", "200"], ["down", "3s"], ["normal", "500"], ["bogus"]]) {
      expect((await run("break", "stripe", ...argv)).code, argv.join(" ")).toBe(2);
    }
    expect((await run("break", "nonesuch", "down")).err).toMatch(/no app called "nonesuch"/i);
  });

  it("activity: a compact table, newest last, filtered by app, or JSON", async () => {
    const call = (p: string, headers: Record<string, string>) => fetch(`${srv.url}${p}`, { headers });
    await call("/stripe/v1/customers", { authorization: `Bearer ${srv.sandbox.secretKey}` });
    await call("/quo/v1/phone-numbers", { authorization: srv.sandbox.secretKey });
    await waitFor(() => srv.core.activity("main", {}).length >= 2);

    const r = await run("activity");
    expect(r.code).toBe(0);
    expect(r.lines[0]).toMatch(/^time\s+app\s+status\s+what happened$/);
    const rows = r.lines.slice(1);
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatch(/\bstripe\b/);
    expect(rows[1]).toMatch(/\bquo\b/);
    expect(rows[0]).toMatch(/^\d\d:\d\d:\d\d\s/);

    const only = await run("activity", "--app", "quo");
    expect(only.lines).toHaveLength(2);
    expect(only.out).not.toMatch(/\bstripe\b/);
    expect((await run("activity", "--app", "twilio")).out).toBe("Nothing yet from twilio.");

    const json = JSON.parse((await run("activity", "--json", "--limit", "1")).out);
    expect(json).toHaveLength(1);
    expect(json[0]).toMatchObject({ appId: "quo" });
    expect(typeof json[0].sentence).toBe("string");

    expect((await run("reset")).code).toBe(0);
    expect((await run("activity")).out).toBe("Nothing has happened yet.");
  });

  it("reset: everything, or one app; seed list and load", async () => {
    await run("text", "quo", "--from", "+15550104471", "hello");
    const r = await run("reset", "quo");
    expect(r.code).toBe(0);
    expect(r.out).toMatch(/Quo is back to its starting data/);
    expect(srv.core.withLk("main", "quo", (lk) => srv.core.apps.get("quo")!.phone!.list(lk))).toHaveLength(0);
    expect((await run("reset", "--keep-log")).out).toMatch(/back to normal/i);

    const seeds = await run("seed", "list");
    expect(seeds.out).toMatch(/^busy-spring-week\s+Busy spring week/m);
    expect((await run("seed", "load", "card-trouble")).out).toMatch(/Card trouble/);
    expect(srv.core.store.getSandbox("main")!.activeSeed).toBe("card-trouble");
    expect((await run("seed", "load", "nonesuch")).err).toMatch(/no starting data/i);
  });

  it("says plainly when nothing is listening, and when the address isn't Lookalyke", async () => {
    // A port that was just free and has nothing on it.
    const probe = await startTestServer();
    const deadPort = probe.port;
    await probe.stop();
    const dead = capture();
    expect(await runCli(["status", "--url", `http://127.0.0.1:${deadPort}`], dead.io)).toBe(1);
    expect(dead.errText()).toBe(`Lookalyke isn't running at http://127.0.0.1:${deadPort}. Start it with: npx lookalyke`);

    const viaEnv = capture({ env: { LOOKALYKE_URL: `127.0.0.1:${deadPort}` } });
    expect(await runCli(["keys"], viaEnv.io)).toBe(1);
    expect(viaEnv.errText()).toContain(`isn't running at http://127.0.0.1:${deadPort}`);

    const other = await (async () => {
      const http = await import("node:http");
      const s = http.createServer((_q, res) => res.end("<html>hello</html>"));
      await new Promise<void>((r) => s.listen(0, "127.0.0.1", () => r()));
      const port = (s.address() as { port: number }).port;
      const c = capture();
      const code = await runCli(["status", "--url", `http://127.0.0.1:${port}`], c.io);
      await new Promise<void>((r) => s.close(() => r()));
      return { code, err: c.errText() };
    })();
    expect(other.code).toBe(1);
    expect(other.err).toMatch(/answered, but not the way Lookalyke does/);
  });

  it("finds the server by LOOKALYKE_PORT when no address is given (inside a container, for one)", async () => {
    const c = capture({ env: { LOOKALYKE_PORT: String(srv.port) } });
    expect(await runCli(["status"], c.io)).toBe(0);
    expect(c.text()).toContain("is running");
  });

  it("uses LOOKALYKE_SANDBOX and LOOKALYKE_URL", async () => {
    srv.core.createSandbox({ name: "from-env" });
    const sb = srv.core.store.getSandbox("from-env")!;
    const c = capture({ env: { LOOKALYKE_URL: srv.url, LOOKALYKE_SANDBOX: "from-env" } });
    expect(await runCli(["keys", "--json"], c.io)).toBe(0);
    expect(JSON.parse(c.text())).toMatchObject({ sandbox: "from-env", secretKey: sb.secretKey });
    srv.core.deleteSandbox("from-env");
  });
});

/* ------------------------------------------------------------------ */

describe("the admin token", () => {
  let srv: RunningServer;
  beforeAll(async () => {
    // Sign-in required: only an account or the admin token gets in, so the CLI needs its token.
    srv = await startTestServer({ requireSignIn: true });
  });
  afterAll(() => srv.stop());

  const run = async (argv: string[], over: Partial<Io> = {}) => {
    const c = capture(over);
    const code = await runCli([...argv, "--url", srv.url], c.io);
    return { code, out: c.text(), err: c.errText() };
  };

  it("is sent when given with --token or LOOKALYKE_ADMIN_TOKEN", async () => {
    const a = await run(["keys", "--token", srv.adminToken]);
    expect(a.code).toBe(0);
    expect(a.out).toContain(srv.sandbox.secretKey);
    const b = await run(["keys"], { env: { LOOKALYKE_ADMIN_TOKEN: srv.adminToken } });
    expect(b.code).toBe(0);
  });

  it("is refused when it is wrong, and the message says what to do", async () => {
    const r = await run(["keys", "--token", "lk_admin_wrong"]);
    expect(r.code).toBe(1);
    expect(r.err).toMatch(/Sign in first/);
    expect(r.err).toMatch(/--token wasn't accepted/);
    expect(r.err).toMatch(/LOOKALYKE_ADMIN_TOKEN/);
    // A wrong token you named is not quietly swapped for another.
    const viaEnv = await run(["keys"], { env: { LOOKALYKE_ADMIN_TOKEN: "lk_admin_wrong" } });
    expect(viaEnv.code).toBe(1);
  });

  it("is found in <data folder>/admin-token, and in the temp folder a --memory server writes", async () => {
    const cwd = mkdtemp("cwd");
    fs.mkdirSync(path.join(cwd, ".lookalyke"));
    fs.writeFileSync(path.join(cwd, ".lookalyke", "admin-token"), `${srv.adminToken}\n`);
    expect((await run(["keys"], { cwd })).code).toBe(0);

    const folder = mkdtemp("tokens");
    fs.writeFileSync(path.join(folder, "admin-token"), srv.adminToken);
    expect((await run(["keys", "--data", folder])).code).toBe(0);
    expect((await run(["keys"], { env: { LOOKALYKE_DATA: folder } })).code).toBe(0);

    // This server is in memory: it left its token where the client looks last.
    const left = path.join(os.tmpdir(), `lookalyke-${srv.port}.admin-token`);
    if (fs.existsSync(left)) expect((await run(["keys"])).code).toBe(0);
  });

  it("drops a leftover token that no longer fits and tries the next place", async () => {
    const folder = mkdtemp("stale");
    fs.writeFileSync(path.join(folder, "admin-token"), "lk_admin_leftover_from_another_run");
    const left = path.join(os.tmpdir(), `lookalyke-${srv.port}.admin-token`);
    // With the stale file first and no good token anywhere, the answer is the plain refusal.
    const fresh = await run(["keys", "--data", folder]);
    if (fs.existsSync(left)) expect(fresh.code).toBe(0);
    else {
      expect(fresh.code).toBe(1);
      expect(fresh.err).toMatch(/admin-token wasn't accepted/);
    }
  });

  it("is not needed on a server that skips sign-in on this machine, even with a stale file lying around", async () => {
    const local = await startTestServer();
    try {
      const folder = mkdtemp("stale2");
      fs.writeFileSync(path.join(folder, "admin-token"), "lk_admin_leftover_from_another_run");
      const c = capture();
      expect(await runCli(["keys", "--url", local.url, "--data", folder, "--json"], c.io)).toBe(0);
      expect(JSON.parse(c.text()).secretKey).toBe(local.sandbox.secretKey);
    } finally {
      await local.stop();
    }
  });
});

/* ------------------------------------------------------------------ */

describe("an API key (lk_api_...)", () => {
  let srv: RunningServer;
  let scoped: string;
  let all: string;
  beforeAll(async () => {
    // Sign-in required, as on a public copy: no cookie, no admin token, only the key.
    srv = await startTestServer({ requireSignIn: true });
    srv.core.createSandbox({ name: "other" });
    const make = async (sandbox: string | null) => {
      const r = await fetch(`${srv.url}/_lookalyke/api/api-keys`, { method: "POST", headers: { authorization: `Bearer ${srv.adminToken}`, "content-type": "application/json" }, body: JSON.stringify({ name: "CLI", sandbox }) });
      return ((await r.json()) as { key: string }).key;
    };
    scoped = await make("main");
    all = await make(null);
  });
  afterAll(() => srv.stop());

  const run = async (argv: string[], env: Record<string, string> = {}) => {
    const c = capture({ env: { LOOKALYKE_URL: srv.url, ...env } });
    const code = await runCli(argv, c.io);
    return { code, out: c.text(), err: c.errText() };
  };

  it("is read from LOOKALYKE_API_KEY, and drives the key's sandbox with no other setting", async () => {
    const on = await run(["apps", "on", "linear"], { LOOKALYKE_API_KEY: scoped });
    expect(on.code, on.err).toBe(0);
    expect(on.out).toBe("Linear turned on at /linear");
    expect(srv.core.store.isAppEnabled("main", "linear")).toBe(true);
    const keys = await run(["keys", "--json"], { LOOKALYKE_API_KEY: scoped });
    expect(JSON.parse(keys.out)).toMatchObject({ sandbox: "main", secretKey: srv.sandbox.secretKey });
    expect((await run(["env", "stripe"], { LOOKALYKE_API_KEY: scoped })).out).toContain(srv.sandbox.secretKey);
    expect((await run(["seed", "load", "busy-spring-week"], { LOOKALYKE_API_KEY: scoped })).code).toBe(0);
    const paid = await run(["trigger", "stripe", "payment.succeeded"], { LOOKALYKE_API_KEY: scoped });
    expect(paid.out).toMatch(/^Paid invoice/);
    const texted = await run(["text", "quo", "--from", "+15555550142", "Running late"], { LOOKALYKE_API_KEY: scoped });
    expect(texted.code, texted.err).toBe(0);
    expect((await run(["break", "stripe", "errors", "429"], { LOOKALYKE_API_KEY: scoped })).out).toBe("stripe now answers every call with 429.");
    expect((await run(["reset"], { LOOKALYKE_API_KEY: scoped })).out).toBe("Everything is back to normal");
    expect((await run(["activity"], { LOOKALYKE_API_KEY: scoped })).code).toBe(0);
  });

  it("says which key was accepted in status", async () => {
    const s = await run(["status"], { LOOKALYKE_API_KEY: scoped });
    expect(s.out).toContain("Sign-in is required; the API key \u201cCLI\u201d was accepted.");
    expect(s.out).toContain("The key is for the sandbox main only.");
    expect(s.out).toContain("Sandbox: main");
  });

  it("works with --token, which wins over the environment, and LOOKALYKE_API_KEY wins over LOOKALYKE_ADMIN_TOKEN", async () => {
    const t = await run(["keys", "--json", "--token", scoped], { LOOKALYKE_API_KEY: "lk_api_wrongwrongwrongwrongwrongwrong12", LOOKALYKE_ADMIN_TOKEN: "lk_admin_wrong" });
    expect(t.code, t.err).toBe(0);
    // The admin token can list sandboxes; a one-sandbox key can't, so this shows which one was sent.
    const order = await run(["sandbox", "list"], { LOOKALYKE_API_KEY: scoped, LOOKALYKE_ADMIN_TOKEN: srv.adminToken });
    expect(order.code).toBe(1);
    expect((await run(["sandbox", "list"], { LOOKALYKE_ADMIN_TOKEN: srv.adminToken })).code).toBe(0);
  });

  it("fails with the server's own sentence for what a key can't do", async () => {
    const list = await run(["sandbox", "list"], { LOOKALYKE_API_KEY: scoped });
    expect(list.code).toBe(1);
    expect(list.err).toBe("This API key is for one sandbox, so it can't list or make sandboxes. Make a key for all sandboxes in the dashboard.");
    const other = await run(["apps", "--sandbox", "other"], { LOOKALYKE_API_KEY: scoped });
    expect(other.code).toBe(1);
    expect(other.err).toMatch(/^This API key is for the sandbox "main" only\./);
    const del = await run(["sandbox", "delete", "other"], { LOOKALYKE_API_KEY: all });
    expect(del.code).toBe(1);
    expect(del.err).toMatch(/can't rename or delete a sandbox/);
  });

  it("a LOOKALYKE_SANDBOX left in the environment doesn't fight a key for one sandbox; --sandbox does", async () => {
    const r = await run(["keys", "--json"], { LOOKALYKE_API_KEY: scoped, LOOKALYKE_SANDBOX: "other" });
    expect(r.code, r.err).toBe(0);
    expect(JSON.parse(r.out).sandbox).toBe("main");
    // A key for all sandboxes follows it.
    const a = await run(["keys", "--json"], { LOOKALYKE_API_KEY: all, LOOKALYKE_SANDBOX: "other" });
    expect(JSON.parse(a.out).sandbox).toBe("other");
  });

  it("a key for all sandboxes can make one and use it", async () => {
    const made = await run(["sandbox", "new", "from-cli"], { LOOKALYKE_API_KEY: all });
    expect(made.code, made.err).toBe(0);
    expect((await run(["apps", "on", "linear", "--sandbox", "from-cli"], { LOOKALYKE_API_KEY: all })).code).toBe(0);
    expect(srv.core.store.isAppEnabled("from-cli", "linear")).toBe(true);
  });

  it("a revoked key gets a plain answer that says where keys come from", async () => {
    const r = await run(["keys"], { LOOKALYKE_API_KEY: `lk_api_${"z".repeat(32)}` });
    expect(r.code).toBe(1);
    expect(r.err).toMatch(/^That API key doesn't work\. It may have been revoked\./);
    expect(r.err).toMatch(/LOOKALYKE_API_KEY wasn't accepted/);
    expect(r.err).toMatch(/API keys/);
  });

  it("the help names it", async () => {
    const h = capture();
    await runCli(["help"], h.io);
    expect(h.text()).toContain("$LOOKALYKE_API_KEY");
    expect(h.text()).toContain("an API key (lk_api_...");
  });
});

/* ------------------------------------------------------------------ */

describe("lookalyke (start) as a process", () => {
  let child: ReturnType<typeof spawn> | null = null;
  afterEach(() => {
    child?.kill("SIGKILL");
    child = null;
  });

  it("starts in memory, prints where it is, answers, and stops cleanly on Ctrl-C", async () => {
    child = spawn(process.execPath, ["--import", "tsx", "src/cli.ts", "--memory", "--port", "0", "--apps", "stripe,quo", "--seed", "busy-spring-week"], { cwd: pkgRoot, env: { ...process.env, LOOKALYKE_PORT: undefined, PORT: undefined, LOOKALYKE_HOST: undefined, LOOKALYKE_REQUIRE_SIGN_IN: undefined }, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    child.stdout!.on("data", (d) => (out += d));
    child.stderr!.on("data", (d) => (out += d));
    const exited = new Promise<number | null>((r) => child!.once("exit", (code) => r(code)));

    const url = await waitFor(() => /(?:Dashboard|Address)\s+(http:\/\/127\.0\.0\.1:\d+)/.exec(out)?.[1], 20_000, 50);
    expect(out).toContain("Lookalyke ");
    expect(out).toMatch(/Apps on\s+stripe, quo\n/);
    expect(out).toMatch(/Starting data\s+busy-spring-week/);
    expect(out).toContain("nothing is saved (--memory)");
    expect(out).toMatch(/Secret key\s+lk_secret_/);
    expect(out).toContain("Never point a live app at Lookalyke");
    expect(out).toContain("Ctrl-C");

    const health = await fetch(`${url}/_lookalyke/health`);
    expect(await health.json()).toEqual({ ok: true, version: VERSION });

    child.kill("SIGINT");
    expect(await exited).toBe(0);
    expect(out).toContain("Stopping");
  }, 40_000);

  it("says plainly when the port is taken, and exits 1", async () => {
    const holder = await startTestServer();
    try {
      const c = capture();
      const code = await runCli(["--memory", "--quiet", "--port", String(holder.port)], c.io);
      expect(code).toBe(1);
      expect(c.errText()).toMatch(new RegExp(`Port ${holder.port} is already in use`));
    } finally {
      await holder.stop();
    }
  });
});
