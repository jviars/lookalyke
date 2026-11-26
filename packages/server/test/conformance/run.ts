/**
 * `pnpm conformance [--app stripe,twilio] [--fetch-only] [--keep] [vitest file filters...]`
 *
 * Downloads each app's pinned API description, runs the normal test suite with every fake's answers checked
 * against it, and prints, per app: the operations seen, every difference found (with a test that produced it), the
 * paths the vendor's description doesn't have, and the allowed differences with their reasons. Exits 1 when there is
 * a difference that isn't allowed.
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadConfigs, REPORT_DIR, type ReportLine } from "./configs.js";
import { fetchSpec } from "./spec.js";
import type { Allowed, AppConformance } from "./types.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const args = process.argv.slice(2);
const takeFlag = (name: string) => {
  const i = args.indexOf(name);
  if (i < 0) return false;
  args.splice(i, 1);
  return true;
};
const appIndex = args.indexOf("--app");
const appsArg = appIndex === -1 ? undefined : args.splice(appIndex, 2)[1];
if (appIndex !== -1 && (!appsArg?.trim() || appsArg.startsWith("-") || appsArg.split(",").some((app) => !app.trim()))) {
  console.error("Pass a comma-separated list of app IDs to --app.");
  process.exit(2);
}
const only = appsArg?.split(",").map((app) => app.trim());
const fetchOnly = takeFlag("--fetch-only");
const keep = takeFlag("--keep");
const verbose = takeFlag("--verbose");

const configs = await loadConfigs(only);
const unknown = only?.filter((app) => !configs.some((cfg) => cfg.app === app));
if (unknown?.length || !configs.length) {
  console.error(unknown?.length ? `No conformance config for ${unknown.join(", ")} in test/conformance/apps.` : "No conformance configs in test/conformance/apps.");
  process.exit(2);
}

/* 1. the descriptions */
const sources = new Map(configs.flatMap((c) => c.specs.map((s) => [s.source.name, s.source] as const)));
for (const src of sources.values()) {
  process.stdout.write(`  ${src.name} (${src.version}) ... `);
  await fetchSpec(src);
  process.stdout.write("ok\n");
}
if (fetchOnly) process.exit(0);

/* 2. the suite, watched */
if (!keep) fs.rmSync(REPORT_DIR, { recursive: true, force: true });
const run = spawnSync(process.execPath, [path.join(ROOT, "node_modules/vitest/vitest.mjs"), "run", "--config", "vitest.conformance.config.ts", ...args], {
  cwd: ROOT,
  stdio: verbose ? "inherit" : ["ignore", "pipe", "inherit"],
  env: { ...process.env, LOOKALYKE_CONFORMANCE: "1", ...(only ? { LOOKALYKE_CONFORMANCE_APPS: only.join(",") } : {}) },
  encoding: "utf8",
  maxBuffer: 256 * 1024 * 1024,
});
if (!verbose) {
  const tail = String(run.stdout ?? "").split("\n").filter((l) => /Test Files|Tests |FAIL|✗|×/.test(l));
  console.log(tail.slice(-12).join("\n"));
}
if (run.error) console.error(run.error);
if (run.status !== 0) console.log("\nThe test suite itself failed (above); the report below covers what ran.");

/* 3. the report */
const lines: ReportLine[] = fs.existsSync(REPORT_DIR)
  ? fs
      .readdirSync(REPORT_DIR)
      .filter((f) => f.endsWith(".jsonl"))
      .flatMap((f) => fs.readFileSync(path.join(REPORT_DIR, f), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as ReportLine))
  : [];

const allowedBy = (cfg: AppConformance, op: string | null, text: string): Allowed | undefined =>
  (cfg.allowed ?? []).find((a) => {
    const opOk = !a.op || (op !== null && (typeof a.op === "string" ? a.op === op : a.op.test(op)));
    const issueOk = !a.issue || a.issue.test(text);
    return opOk && issueOk;
  });

let failures = 0;
let appsWithoutChecks = 0;
const summary: Record<string, unknown> = {};
for (const cfg of configs) {
  const mine = lines.filter((l) => l.app === cfg.app);
  const ops = new Map<string, number>();
  const problems = new Map<string, { count: number; example: ReportLine; text: string }>();
  const unmatched = new Map<string, { count: number; example: ReportLine }>();
  const allowedUsed = new Map<string, { a: Allowed; count: number }>();
  for (const l of mine) {
    if (l.op) ops.set(l.op, (ops.get(l.op) ?? 0) + 1);
    for (const i of l.issues) {
      const isUnmatched = i.message === "unmatched";
      const text = isUnmatched ? "unmatched" : `${i.where || "/"}: ${i.message}`;
      const a = allowedBy(cfg, l.op ?? `${l.method} ${l.path?.split("?")[0]}`, text);
      if (a) {
        const k = a.why;
        allowedUsed.set(k, { a, count: (allowedUsed.get(k)?.count ?? 0) + 1 });
        continue;
      }
      if (isUnmatched) {
        const k = `${l.method} ${l.path?.split("?")[0]?.replace(/\/[A-Za-z0-9_-]*\d[A-Za-z0-9_-]*(?=\/|$)/g, "/:id")}`;
        unmatched.set(k, { count: (unmatched.get(k)?.count ?? 0) + 1, example: l });
        continue;
      }
      const k = `${l.op} ${l.status} ${text.replace(/\/\d+(?=\/|:)/g, "/n")}`;
      const cur = problems.get(k);
      problems.set(k, { count: (cur?.count ?? 0) + 1, example: cur?.example ?? l, text });
    }
  }
  const checked = mine.length;
  console.log(`\n${cfg.app}: ${checked} answers checked, ${ops.size} operations`);
  if (!checked) {
    appsWithoutChecks++;
    console.log("  (nothing reached this app: is it on in the tests, and do they use startTestServer?)");
  }
  for (const [k, p] of [...problems].sort((a, b) => b[1].count - a[1].count)) {
    failures++;
    console.log(`  ✗ ${p.example.op} → ${p.example.status}  ${p.text}  (${p.count}×, e.g. ${p.example.test ?? "?"})`);
    void k;
  }
  for (const [k, u] of [...unmatched].sort((a, b) => b[1].count - a[1].count)) {
    failures++;
    console.log(`  ? ${k} → ${u.example.status}: not in the vendor's description (${u.count}×, e.g. ${u.example.test ?? "?"})`);
  }
  for (const [, { a, count }] of allowedUsed) console.log(`  ~ allowed (${count}×): ${a.why}`);
  if (verbose) for (const [op, n] of [...ops].sort()) console.log(`    ${op}  ${n}×`);
  summary[cfg.app] = { checked, operations: [...ops.keys()].sort(), problems: [...problems.values()].map((p) => ({ op: p.example.op, status: p.example.status, issue: p.text, count: p.count, test: p.example.test })), unmatched: [...unmatched.keys()], allowed: [...allowedUsed.values()].map(({ a, count }) => ({ why: a.why, count })) };
}
fs.mkdirSync(REPORT_DIR, { recursive: true });
fs.writeFileSync(path.join(REPORT_DIR, "summary.json"), JSON.stringify(summary, null, 2));
console.log(`\n${failures} unexplained differences. Report: test/conformance/.report/summary.json`);
if (appsWithoutChecks) console.log(`${appsWithoutChecks} configured apps had no observations.`);
process.exit(failures || appsWithoutChecks || run.status !== 0 ? 1 : 0);
