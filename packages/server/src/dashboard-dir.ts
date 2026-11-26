/**
 * Where the built dashboard is. First match wins:
 *   1. --dashboard-dir
 *   2. LOOKALYKE_DASHBOARD_DIR
 *   3. dist/dashboard next to the CLI file (the published package, and the Docker image)
 *   4. ../dashboard/dist from the package folder (this repository, after `pnpm build`)
 *   5. none: the server answers only the API and the fakes
 * A folder counts only if it has an index.html. One you name yourself that has none is an error, not a silent skip.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export interface DashboardDirOptions {
  /** --dashboard-dir */
  flag?: string;
  env?: NodeJS.ProcessEnv;
  /** The file asking (`import.meta.url`); tests move it. */
  fromUrl?: string;
}

/** The folder of this package (the nearest package.json named lookalyke above `fromUrl`), or null. */
export function packageRoot(fromUrl: string = import.meta.url): string | null {
  let dir = path.dirname(fileURLToPath(fromUrl));
  for (let i = 0; i < 6; i++) {
    try {
      if (JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8")).name === "lookalyke") return dir;
    } catch {
      /* no package.json here, or not readable: keep climbing */
    }
    const up = path.dirname(dir);
    if (up === dir) break;
    dir = up;
  }
  return null;
}

const hasIndex = (dir: string) => fs.existsSync(path.join(dir, "index.html"));

export function resolveDashboardDir(opts: DashboardDirOptions = {}): string | null {
  const env = opts.env ?? process.env;
  for (const [given, where] of [
    [opts.flag, "--dashboard-dir"],
    [env.LOOKALYKE_DASHBOARD_DIR, "LOOKALYKE_DASHBOARD_DIR"],
  ] as const) {
    if (!given) continue;
    const dir = path.resolve(given);
    if (!hasIndex(dir)) throw new Error(`${where} points at ${dir}, which has no index.html. Build the dashboard (pnpm build) or point it at a folder that has one.`);
    return dir;
  }

  const here = path.dirname(fileURLToPath(opts.fromUrl ?? import.meta.url));
  const root = packageRoot(opts.fromUrl);
  const candidates = [
    path.join(here, "dashboard"),
    ...(root ? [path.join(root, "dist", "dashboard"), path.resolve(root, "..", "dashboard", "dist")] : []),
  ];
  for (const dir of candidates) if (hasIndex(dir)) return dir;
  return null;
}
