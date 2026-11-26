/**
 * Watches a test server's fakes while the normal test suite runs and checks every answer and webhook against the
 * app's conformance config (test/conformance/apps/<app>.ts). Results go to test/conformance/.report/*.jsonl, one
 * line per check; `run.ts` adds them up.
 */
import fs from "node:fs";
import path from "node:path";
import { expect } from "vitest";
import type { RunningServer } from "../../src/index.js";
import { REPORT_DIR, type ReportLine } from "./configs.js";
import { Spec } from "./spec.js";
import type { AppConformance, ResponseSeen, WebhookSeen } from "./types.js";

export { loadConfigs } from "./configs.js";

export class Collector {
  private file: string;

  constructor(private configs: AppConformance[]) {
    fs.mkdirSync(REPORT_DIR, { recursive: true });
    this.file = path.join(REPORT_DIR, `${process.pid}-${Math.random().toString(36).slice(2, 8)}.jsonl`);
  }

  attach(srv: RunningServer) {
    srv.core.observers.add((e) => {
      try {
        if (e.kind === "response") this.response(e);
        else this.webhook(e);
      } catch (error) {
        this.write({
          app: e.appId,
          kind: e.kind,
          op: e.kind === "response" ? `${e.method} ${e.path}` : `webhook ${e.event}`,
          issues: [{ where: "", message: `conformance check failed to run: ${error instanceof Error ? error.message : String(error)}` }],
        });
      }
    });
  }

  private write(line: ReportLine) {
    let test: string | undefined;
    try {
      const st = expect.getState();
      test = st ? `${path.basename(st.testPath ?? "")} > ${st.currentTestName ?? ""}` : undefined;
    } catch {
      /* outside a test */
    }
    fs.appendFileSync(this.file, `${JSON.stringify({ ...line, test })}\n`);
  }

  private response(e: ResponseSeen) {
    const cfg = this.configs.find((c) => c.app === e.appId);
    if (!cfg) return;
    let handled = false;
    const custom = cfg.check?.(e);
    if (custom) {
      handled = true;
      this.write({ app: e.appId, kind: "response", op: `${e.method} ${e.path.split("?")[0]}`, method: e.method, path: e.path, status: e.status, spec: "custom", documented: null, issues: custom });
    }
    for (const use of cfg.specs) {
      if (use.match && !use.match(e)) continue;
      const p = use.mapPath ? use.mapPath(e.path, e) : e.path;
      if (p === null) continue;
      handled = true;
      const spec = Spec.get(use.source);
      const v = spec.check(e.method, p, e.status, e.contentType, e.resBody);
      this.write({ app: e.appId, kind: "response", op: v.op, method: e.method, path: e.path, status: e.status, spec: use.source.name, documented: v.documented, issues: v.op ? v.issues : [{ where: "", message: "unmatched" }] });
      break;
    }
    if (!handled) this.write({ app: e.appId, kind: "response", op: null, method: e.method, path: e.path, status: e.status, spec: undefined, documented: null, issues: [{ where: "", message: "unmatched" }] });
  }

  private webhook(e: WebhookSeen) {
    const cfg = this.configs.find((c) => c.app === e.appId);
    if (!cfg?.checkWebhook) return;
    const issues = cfg.checkWebhook(e);
    if (issues) this.write({ app: e.appId, kind: "webhook", op: `webhook ${e.event}`, issues });
  }

}
