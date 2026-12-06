/** Assembles the one Hono app: the fakes, the dashboard's API, the live stream, and the dashboard itself. */
import { Hono } from "hono";
import fs from "node:fs";
import path from "node:path";
import { Auth } from "./auth.js";
import { mountApi } from "./api/index.js";
import type { Core } from "./core.js";
import { mountHealth } from "./health.js";
import { mountFakes } from "./pipeline.js";
import { hostGuard, noindex, originGuard } from "./security.js";

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
  ".woff": "font/woff",
  ".json": "application/json",
  ".map": "application/json",
  ".txt": "text/plain; charset=utf-8",
};

export function createApp(core: Core, getPort: () => number = () => core.config.port) {
  const app = new Hono();
  const auth = new Auth(core);

  app.use("*", noindex);
  app.get("/robots.txt", (c) => c.text("User-agent: *\nDisallow: /\n"));
  // Public and stateless, and ahead of the host guard so a platform's health probe (its own Host name) gets through.
  mountHealth(app);

  // The dashboard, its API and its live stream answer only to this copy's own host names, and refuse other web pages.
  app.use("/_lookalyke/*", hostGuard(core.config, getPort));
  app.use("/_lookalyke/*", originGuard(core.config, getPort));
  mountApi(app, core, auth);

  // Fake apps: /stripe/v1/..., /twilio/2010-04-01/...
  mountFakes(app, core);

  // The dashboard: a single-page app with a fallback to index.html.
  const dir = core.config.dashboardDir;
  if (dir && fs.existsSync(path.join(dir, "index.html"))) {
    const html = () => fs.readFileSync(path.join(dir, "index.html"));
    // With the separator, so a decoded "../dist-old/x" can't pass as inside "dist".
    const root = path.resolve(dir) + path.sep;
    app.use("*", hostGuard(core.config, getPort));
    app.get("*", (c) => {
      let rel: string;
      try {
        rel = decodeURIComponent(new URL(c.req.url).pathname).replace(/^\/+/, "");
      } catch {
        return c.notFound(); // a broken %-escape
      }
      const file = path.join(root, rel);
      if (rel && file.startsWith(root) && fs.existsSync(file) && fs.statSync(file).isFile()) {
        const body = fs.readFileSync(file);
        return new Response(body, { headers: { "content-type": MIME[path.extname(file)] ?? "application/octet-stream", "cache-control": rel.startsWith("assets/") ? "public, max-age=31536000, immutable" : "no-cache" } });
      }
      // Anything that is not a file is the dashboard's own route (/apps, /break, /services/stripe, ...).
      if (/\.[a-z0-9]{2,5}$/i.test(rel)) return c.notFound();
      return new Response(html(), { headers: { "content-type": MIME[".html"]!, "cache-control": "no-cache" } });
    });
  } else {
    app.get("/", (c) => c.json({ name: "Lookalyke", message: "The server is running. The dashboard isn't built here; run `pnpm build` in packages/dashboard, or start the dashboard's dev server.", api: "/_lookalyke/api/bootstrap" }));
  }

  app.notFound((c) => c.json({ error: "Not found." }, 404));
  return { app, auth };
}
