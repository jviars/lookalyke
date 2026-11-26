import fs from "node:fs";
import path from "node:path";
import { defineConfig } from "tsdown";

/** Where the dashboard's `vite build` puts its files, and where they go inside this package. */
const DASHBOARD_DIST = path.resolve(import.meta.dirname, "../dashboard/dist");
const PACKAGED = path.resolve(import.meta.dirname, "dist/dashboard");

export default defineConfig({
  // The command line and the library. The CLI is the only entry with a shebang; tsdown keeps it and makes it executable.
  entry: ["src/cli.ts", "src/index.ts"],
  format: "esm",
  platform: "node",
  target: "node22",
  clean: true,
  // dist/cli.js and dist/index.js, as package.json says (the package is "type": "module").
  fixedExtension: false,
  // Types for `import { start } from "lookalyke"`.
  dts: true,
  tsconfig: "tsconfig.build.json",
  deps: {
    // `dependencies` stay external (hono, better-sqlite3 with its native binary, @emulators/*). Nothing from
    // node_modules may be bundled by accident: a devDependency imported from src/ would be missing for users.
    onlyBundle: [],
  },
  async onSuccess() {
    if (!fs.existsSync(path.join(DASHBOARD_DIST, "index.html"))) {
      throw new Error(`The dashboard isn't built (no ${path.join(DASHBOARD_DIST, "index.html")}). Run \`pnpm build\` from the repository root, or \`pnpm --filter @lookalyke/dashboard build\` first.`);
    }
    fs.rmSync(PACKAGED, { recursive: true, force: true });
    fs.cpSync(DASHBOARD_DIST, PACKAGED, { recursive: true });
    const cli = path.resolve(import.meta.dirname, "dist/cli.js");
    // The shebang file must be runnable by `npx lookalyke` and `lookalyke` (tsdown does this too; this makes sure).
    fs.chmodSync(cli, 0o755);
    // Only the library has types worth shipping.
    fs.rmSync(path.resolve(import.meta.dirname, "dist/cli.d.ts"), { force: true });
  },
});
