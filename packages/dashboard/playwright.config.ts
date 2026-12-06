import path from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig } from "@playwright/test";
import { build } from "vite";
import { DEMO_NOW, DEMO_PORT, DEMO_URL, EXTRA_PORT, EXTRA_URL, LIVE_PORT, LIVE_URL, SIGNIN_PORT } from "./tests/constants";

/**
 * The e2e tests run against a REAL Lookalyke server (packages/server, started from source by tests/server.mjs)
 * that serves the BUILT dashboard, so they exercise the path a user gets: `vite build`, then the server's static
 * files, its API and its live stream. No Vite dev server, no mocks.
 *
 *   demo     http://127.0.0.1:4331   demo data (the replayed day), clock at DEMO_NOW, no sign-in   tests that only read it
 *   live     http://127.0.0.1:4333   empty, real clock, no sign-in                                tests that change things, each in a sandbox of its own
 *   sign-in  http://localhost:4332   empty, sign-in required, no accounts yet                      auth.spec.ts, which runs in order
 *   extra    http://127.0.0.1:4334   like live, with an app added through `extraApps`              extra-app.spec.ts
 *
 * Ports and the demo time are in tests/constants.ts. Specs say which server they use (`demo.go(page)`, `live.newBox()`). `pnpm e2e` (or `pnpm exec playwright test`) does the
 * build itself, once per run.
 */

// Build once, before any server starts. The config is loaded again in every worker, so the env flag keeps it to one build.
const here = path.dirname(fileURLToPath(import.meta.url));
if (!process.env.LOOKALYKE_E2E_BUILT) {
  process.env.LOOKALYKE_E2E_BUILT = "1";
  await build({ root: here, logLevel: "warn" });
}

const tsx = "node ../server/node_modules/tsx/dist/cli.mjs tests/server.mjs";

export default defineConfig({
  testDir: "./tests",
  fullyParallel: true,
  // Every test is a Chrome talking to a real server and its live stream; a few at a time keeps timings honest.
  workers: process.env.CI ? 2 : 4,
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 1 : 0,
  reporter: [["list"]],
  timeout: 30_000,
  expect: { timeout: 7_000 },
  use: {
    // Locally, use the Chrome that is already installed; CI runs `playwright install chromium`.
    channel: process.env.CI ? undefined : "chrome",
    viewport: { width: 1440, height: 1000 },
    locale: "en-US",
    timezoneId: "UTC",
    permissions: ["clipboard-read", "clipboard-write"],
    trace: "retain-on-failure",
  },
  webServer: [
    {
      command: `${tsx} demo`,
      env: { PORT: String(DEMO_PORT), LOOKALYKE_DEMO_NOW: DEMO_NOW },
      url: `${DEMO_URL}/_lookalyke/api/session`,
      reuseExistingServer: false,
      timeout: 60_000,
    },
    {
      command: `${tsx} live`,
      env: { PORT: String(LIVE_PORT) },
      url: `${LIVE_URL}/_lookalyke/api/session`,
      reuseExistingServer: false,
      timeout: 60_000,
    },
    {
      command: `${tsx} signin`,
      env: { PORT: String(SIGNIN_PORT) },
      url: `http://127.0.0.1:${SIGNIN_PORT}/_lookalyke/api/session`,
      reuseExistingServer: false,
      timeout: 60_000,
    },
    {
      command: `${tsx} extra`,
      env: { PORT: String(EXTRA_PORT) },
      url: `${EXTRA_URL}/_lookalyke/api/session`,
      reuseExistingServer: false,
      timeout: 60_000,
    },
  ],
});
