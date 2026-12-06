/** `lookalyke listen` itself (src/cli/listen.ts), run the way a person runs it, against a copy acting as a hosted one. */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Io } from "../src/cli/io.js";
import { isThisMachine, targetOf } from "../src/cli/listen.js";
import { isPrivateHost } from "../src/config.js";
import { runCli } from "../src/cli/main.js";
import type { RunningServer } from "../src/index.js";
import { receiver, startTestServer, waitFor } from "./helpers.js";

let srv: RunningServer;
let prevScale: string | undefined;

beforeAll(async () => {
  prevScale = process.env.LOOKALYKE_TEXT_DELAY_SCALE;
  process.env.LOOKALYKE_TEXT_DELAY_SCALE = "0.05";
  srv = await startTestServer({ retryScale: 100000 });
  // Bound to loopback, but acting as a hosted copy: a private address goes through a listener.
  srv.core.config.host = "0.0.0.0";
});
afterAll(async () => {
  if (prevScale === undefined) delete process.env.LOOKALYKE_TEXT_DELAY_SCALE;
  else process.env.LOOKALYKE_TEXT_DELAY_SCALE = prevScale;
  await srv.stop();
});

/** Starts `lookalyke listen …` with its printout kept; `stop()` ends it like Ctrl-C and gives the exit code. */
function listen(...args: string[]) {
  const lines: string[] = [];
  const abort = new AbortController();
  const io: Io = { out: (t) => lines.push(t), err: (t) => lines.push(t), env: {}, cwd: process.cwd(), columns: 100, signal: abort.signal };
  const done = runCli(["listen", "--url", srv.url, "--key", srv.sandbox.secretKey, ...args], io);
  return { lines, done, stop: async () => (abort.abort(), done) };
}

const setTarget = (url: string | null) => srv.core.store.setWebhookTarget(srv.sandbox.id, "quo", url);
/** A Quo text whose message.delivered goes to the sandbox's "Webhooks go to" address. */
const text = (to: string) =>
  fetch(`${srv.url}/quo/v1/messages`, { method: "POST", headers: { authorization: srv.sandbox.secretKey, "content-type": "application/json" }, body: JSON.stringify({ content: "Crew is on the way", from: "+15550100100", to: [to] }) });
const deliveries = () => srv.core.store.listDeliveries(srv.sandbox.id, { limit: 50 });

describe("lookalyke listen", () => {
  it("carries a webhook to the app on this machine, signature and bytes unchanged, and Lookalyke records the answer", async () => {
    const rx = await receiver();
    const l = listen();
    try {
      await waitFor(() => l.lines.some((x) => x.startsWith(`Listening for the "${srv.sandbox.id}" sandbox's webhooks`)), 4000);
      setTarget(`${rx.url}/hooks/quo`);
      await text("+15550104471");
      const hit = await waitFor(() => rx.hits.find((h) => h.url === "/hooks/quo"), 5000);
      expect(hit.headers["openphone-signature"]).toMatch(/^hmac;1;\d+;/);
      expect(JSON.parse(hit.body).type).toBe("message.delivered");
      const row = await waitFor(() => deliveries().find((d) => d.url === `${rx.url}/hooks/quo` && d.state === "delivered"), 4000);
      expect(row.statusCode).toBe(200);
      await waitFor(() => l.lines.some((x) => x.startsWith("→ quo message.delivered →") && x.includes("→ 200 in")), 2000);
    } finally {
      setTarget(null);
      expect(await l.stop()).toBe(0);
      await rx.close();
    }
    expect(l.lines.at(-1)).toBe("Stopped listening.");
  });

  it("won't post to an address that isn't this machine unless --allow-host names it, and says why", async () => {
    const l = listen();
    try {
      await waitFor(() => l.lines.some((x) => x.startsWith("Listening for")), 4000);
      setTarget("http://10.9.8.7:3000/hooks");
      await text("+15550104472");
      await waitFor(() => l.lines.some((x) => x.includes("not sent, 10.9.8.7:3000 isn't this machine (--allow-host 10.9.8.7:3000 sends there)")), 5000);
      const row = await waitFor(() => deliveries().find((d) => d.url === "http://10.9.8.7:3000/hooks" && d.error), 4000);
      expect(row.state).not.toBe("delivered");
      expect(row.error).toContain("--allow-host 10.9.8.7:3000");
    } finally {
      setTarget(null);
      await l.stop();
    }
  });

  it("--forward-to sends every webhook to that address, path and query kept", async () => {
    const rx = await receiver();
    const l = listen("--forward-to", rx.url);
    try {
      await waitFor(() => l.lines.some((x) => x.includes(`Sending them to ${rx.url}`)), 4000);
      setTarget("http://localhost:1/api/webhooks/quo/abc?x=1");
      await text("+15550104473");
      const hit = await waitFor(() => rx.hits.find((h) => h.url === "/api/webhooks/quo/abc?x=1"), 5000);
      expect(JSON.parse(hit.body).type).toBe("message.delivered");
    } finally {
      setTarget(null);
      await l.stop();
      await rx.close();
    }
  });

  it("a wrong key ends it with a sentence and exit code 1; a missing one is a usage error", async () => {
    const lines: string[] = [];
    const io: Io = { out: (t) => lines.push(t), err: (t) => lines.push(t), env: {}, cwd: process.cwd(), columns: 100 };
    expect(await runCli(["listen", "--url", srv.url, "--key", "lk_secret_nope"], io)).toBe(1);
    expect(lines.join("\n")).toContain("didn't take that key");
    expect(await runCli(["listen", "--url", srv.url], io)).toBe(2);
  });

  it("knows this machine's addresses, and where --forward-to sends a delivery", () => {
    for (const h of ["localhost", "127.0.0.1", "127.8.9.1", "[::1]", "app.localhost"]) expect(isThisMachine(h)).toBe(true);
    for (const h of ["10.0.0.5", "192.168.1.2", "example.com", "printer.local", "127.attacker.example"]) expect(isThisMachine(h)).toBe(false);
    for (const h of ["127.0.0.1", "10.1.2.3", "172.16.0.9", "192.168.4.4", "printer.local"]) expect(isPrivateHost(h), h).toBe(true);
    for (const h of ["127.attacker.example", "10.attacker.example", "172.16.attacker.example", "192.168.attacker.example", "8.8.8.8"]) expect(isPrivateHost(h), h).toBe(false);
    expect(targetOf("http://localhost:5183/api/hook?a=1", null).href).toBe("http://localhost:5183/api/hook?a=1");
    expect(targetOf("http://localhost:5183/api/hook?a=1", new URL("http://127.0.0.1:8788")).href).toBe("http://127.0.0.1:8788/api/hook?a=1");
  });
});
