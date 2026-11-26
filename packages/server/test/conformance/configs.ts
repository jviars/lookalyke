/** Finding the per-app conformance configs, and where reports go. Safe to import outside vitest. */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { AppConformance, Issue } from "./types.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const APPS_DIR = path.join(HERE, "apps");
export const REPORT_DIR = path.join(HERE, ".report");

export interface ReportLine {
  app: string;
  kind: "response" | "webhook";
  /** "GET /v1/customers/{customer}" for a response the spec knows; "webhook invoice.paid" for a webhook. */
  op: string | null;
  method?: string;
  path?: string;
  status?: number;
  spec?: string;
  /** Which documented response was used ("200", "4XX", "default"), or null if none. */
  documented?: string | null;
  issues: Issue[];
  test?: string;
}

export async function loadConfigs(only?: string[]): Promise<AppConformance[]> {
  if (!fs.existsSync(APPS_DIR)) return [];
  const out: AppConformance[] = [];
  for (const f of fs.readdirSync(APPS_DIR).filter((f) => /\.ts$/.test(f)).sort()) {
    const mod = await import(pathToFileURL(path.join(APPS_DIR, f)).href);
    const cfg = mod.default as AppConformance;
    if (!cfg?.app) throw new Error(`${f} must default-export an AppConformance`);
    if (!only || only.includes(cfg.app)) out.push(cfg);
  }
  return out;
}

