import http from "node:http";
import { start, type RunningServer, type StartOptions } from "../src/index.js";

/** A real server on a free port, in memory, with fast webhook retries. */
export async function startTestServer(opts: StartOptions = {}): Promise<RunningServer> {
  const srv = await start({ memory: true, port: 0, retryScale: 0.0005, quiet: true, ...opts });
  // `pnpm conformance` checks every answer against the vendors' API descriptions (test/conformance).
  (globalThis as any).__lookalykeConformance?.attach(srv);
  return srv;
}

/** Call a fake app with the sandbox's secret key the way a Bearer-token service expects. */
export function api(srv: RunningServer, appPath: string) {
  const base = `${srv.url}${appPath}`;
  return async (path: string, init: RequestInit & { json?: unknown; key?: string } = {}) => {
    const headers = new Headers(init.headers);
    if (!headers.has("authorization") && !headers.has("x-api-key")) headers.set("authorization", `Bearer ${init.key ?? srv.sandbox.secretKey}`);
    let body = init.body;
    if (init.json !== undefined) {
      body = JSON.stringify(init.json);
      headers.set("content-type", "application/json");
    }
    return fetch(`${base}${path}`, { ...init, headers, body });
  };
}

/**
 * A tiny HTTP server that records what it is sent, for checking webhooks. `respond` gives the status (the body is then
 * "ok" or "nope"), or a status and the exact body to answer with (a Slack modal acknowledgement is empty or JSON).
 */
export async function receiver(respond: (req: { headers: http.IncomingHttpHeaders; body: string; url: string }) => number | { status: number; body: string } = () => 200) {
  const hits: Array<{ headers: http.IncomingHttpHeaders; body: string; url: string }> = [];
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (d) => (body += d));
    req.on("end", () => {
      const hit = { headers: req.headers, body, url: req.url ?? "/" };
      hits.push(hit);
      const r = respond(hit);
      res.statusCode = typeof r === "number" ? r : r.status;
      res.end(typeof r === "number" ? (r < 300 ? "ok" : "nope") : r.body);
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  const port = (server.address() as any).port as number;
  return { hits, url: `http://127.0.0.1:${port}`, host: `127.0.0.1:${port}`, close: () => new Promise<void>((r) => server.close(() => r())) };
}

export const waitFor = async <T>(fn: () => T | undefined | null | false, ms = 3000, step = 20): Promise<T> => {
  const end = Date.now() + ms;
  for (;;) {
    const v = fn();
    if (v) return v as T;
    if (Date.now() > end) throw new Error("waitFor timed out");
    await new Promise((r) => setTimeout(r, step));
  }
};
