/** The library entry point: `import { start } from "lookalyke"`. */
import { serve, type ServerType } from "@hono/node-server";
import type { AddressInfo } from "node:net";
import { Core } from "./core.js";
import { startDemo } from "./demo.js";
import { resolveConfig, type ServerConfig } from "./config.js";
import { openDb } from "./db.js";
import type { AppDefinition } from "./define-app.js";
import { BUILTIN_APPS } from "./registry.js";
import { createApp } from "./server.js";

export { defineApp, lkOf, json, readBody, parseForm } from "./define-app.js";
export type { AppDefinition, Lk, Note, Trigger, WebhookEvent } from "./define-app.js";
export type { ServerConfig } from "./config.js";

export interface RunningServer {
  /** http://127.0.0.1:4100 */
  url: string;
  port: number;
  core: Core;
  /** The sandbox every copy starts with, and its keys: what a test needs to call the fakes. */
  sandbox: { id: string; name: string; secretKey: string; publicKey: string };
  /** What the CLI and scripts send as `Authorization: Bearer ...`. Also in `<dataDir>/admin-token` (memory mode: `<tmp>/lookalyke-<port>.admin-token`). */
  adminToken: string;
  /** The server's own fetch, for calling it without a network (tests). */
  fetch: (req: Request) => Response | Promise<Response>;
  stop(): Promise<void>;
}

export interface StartOptions extends Partial<ServerConfig> {
  /** Extra apps on top of the built-in ones (community apps). */
  extraApps?: AppDefinition<any>[];
  /** Apps to turn on in the first sandbox (default: the ten in the handoff). */
  apps?: string[];
  /** Do not listen on a port: use `.fetch` (tests). */
  listen?: boolean;
}

export async function start(options: StartOptions = {}): Promise<RunningServer> {
  const { extraApps = [], listen = true, ...cfg } = options;
  const config = resolveConfig(cfg);
  const db = openDb({ dataDir: config.memory ? ":memory:" : config.dataDir });
  const core = new Core({ db, config, apps: [...BUILTIN_APPS, ...extraApps], port: config.port });
  const sandbox = core.ensureMainSandbox();
  const { app, auth } = createApp(core, () => port);
  let port = config.port;
  let server: ServerType | null = null;

  if (listen) {
    server = serve({ fetch: app.fetch, port: config.port, hostname: config.host });
    await new Promise<void>((resolve, reject) => {
      server!.once("listening", () => resolve());
      server!.once("error", reject);
    });
    port = (server.address() as AddressInfo).port;
    core.setPort(port);
  }
  if (listen) auth.publishAdminToken(port); // the file is named by port, and a server with no port has no one to read it
  core.start();
  const fetchIn = (req: Request) => app.fetch(req, {});
  if (config.demo) core.onStop(await startDemo({ core, sandbox, fetch: fetchIn }));

  return {
    url: core.publicUrl,
    port,
    core,
    sandbox: { id: sandbox.id, name: sandbox.name, secretKey: sandbox.secretKey, publicKey: sandbox.publicKey },
    adminToken: auth.adminToken,
    fetch: fetchIn,
    async stop() {
      core.stop();
      if (server) {
        // An open live stream would keep the port busy until its page closed.
        (server as { closeAllConnections?: () => void }).closeAllConnections?.();
        await new Promise<void>((r) => server!.close(() => r()));
      }
      db.close();
    },
  };
}
