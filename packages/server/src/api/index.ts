/** The dashboard's API, `/_lookalyke/api/*` (contract: API.md), and the live stream. Split by what it is about. */
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import type { Auth } from "../auth.js";
import type { Core } from "../core.js";
import { mountActivity } from "./activity.js";
import { mountAgentGuide } from "./agent.js";
import { mountApps } from "./apps.js";
import { mountBootstrap } from "./bootstrap.js";
import { mountConnect } from "./connect.js";
import { keyGate, mountApiKeys } from "./keys.js";
import { mountPanels } from "./panels.js";
import { mountPeople } from "./people.js";
import { mountRelay } from "./relay.js";
import { mountSandboxes } from "./sandboxes.js";
import { mountSeeds } from "./seeds.js";
import { mountAccount, mountPublicAuth } from "./session.js";
import { mountStream } from "./stream.js";
import { onError } from "./util.js";
import { mountWebhooks } from "./webhooks.js";

export function mountApi(app: Hono, core: Core, auth: Auth) {
  const deps = { core, auth };
  const api = new Hono();

  api.onError(onError);
  api.use("*", async (c, next) => {
    await next();
    c.res.headers.set("cache-control", "no-store");
  });
  api.use("*", bodyLimit({ maxSize: 1024 * 1024, onError: (c) => c.json({ error: "That request is too large." }, 413) }));

  // Anyone may ask who they are and sign in; everything after the check below needs a session, the admin token, an
  // API key or local mode. An API key then gets only the routes on its allowlist (src/api/keys.ts): deny by default.
  mountPublicAuth(api, deps);
  api.use("*", auth.require());
  api.use("*", keyGate(() => api.routes, deps));

  mountAccount(api, deps);
  mountPeople(api, deps);
  mountBootstrap(api, deps);
  mountActivity(api, deps);
  mountApps(api, deps);
  mountPanels(api, deps);
  mountSeeds(api, deps);
  mountWebhooks(api, deps);
  mountConnect(api, deps);
  mountSandboxes(api, deps);
  mountApiKeys(api, deps);
  mountAgentGuide(api, deps);

  api.all("*", (c) => c.json({ error: "Lookalyke has nothing at that address." }, 404));
  app.route("/_lookalyke/api", api);
  mountStream(app, deps);
  mountRelay(app, deps);
}
