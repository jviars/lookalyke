/**
 * Starts a real Lookalyke for the e2e tests, from the server's own source (through tsx), serving the built dashboard.
 *
 *   node ../server/node_modules/tsx/dist/cli.mjs tests/server.mjs demo      demo data, no sign-in
 *   node ../server/node_modules/tsx/dist/cli.mjs tests/server.mjs live      no data, no sign-in, real clock
 *   node ../server/node_modules/tsx/dist/cli.mjs tests/server.mjs signin    no data, sign-in required, no accounts yet
 *   node ../server/node_modules/tsx/dist/cli.mjs tests/server.mjs extra     like live, plus an app added through `extraApps`
 *
 * Env: PORT (required), LOOKALYKE_DEMO_NOW (demo mode; an ISO time the replayed day is built around).
 * It keeps everything in memory and stops on SIGTERM / SIGINT. The ports and times live in tests/constants.ts, which
 * playwright.config.ts passes in.
 */
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const { start } = await import(pathToFileURL(path.resolve(here, "../../server/src/index.ts")).href);

const mode = process.argv[2] ?? "demo";
const port = Number(process.env.PORT);
if (!port) throw new Error("PORT is needed");

// The example app docs/writing-an-app.md builds: what someone's own app looks like to the dashboard.
const extraApps = mode === "extra" ? [(await import(pathToFileURL(path.resolve(here, "../../server/test/fixtures/acme-app.ts")).href)).default] : [];

const server = await start({
  extraApps,
  memory: true,
  host: "127.0.0.1",
  port,
  quiet: true,
  demo: mode === "demo",
  requireSignIn: mode === "signin",
  // The built dashboard: the tests run against what ships, not against Vite's dev server.
  dashboardDir: path.resolve(here, "../dist"),
  // A failed webhook retries after milliseconds in demo and sign-in mode. On the live server it keeps the real timing
  // ("tries again in 1 min"), so a test that sees a failure sees it stay put until it presses Send again.
  retryScale: mode === "live" || mode === "extra" ? 1 : 0.001,
  // Tests receive webhooks on random local ports.
  allowedWebhookHosts: ["127.0.0.1", "localhost"],
});

console.log(`Lookalyke (${mode}) ready at ${server.url}`);

const stop = async () => {
  await server.stop().catch(() => {});
  process.exit(0);
};
process.on("SIGTERM", stop);
process.on("SIGINT", stop);
