/**
 * What every spec shares: calling a server's API and its fake apps from the test, making a sandbox of its own,
 * and opening a dashboard page in it.
 *
 * There are three real servers (playwright.config.ts). `demo` has the replayed day and a clock fixed at DEMO_NOW:
 * tests only READ it, with the browser's clock pinned to the same instant. `live` is empty with a real clock: a test
 * that changes anything makes a sandbox there (`live.newBox()`), so tests run in parallel without touching each other.
 */
import { type Locator, type Page } from "@playwright/test";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { DEMO_NOW, DEMO_URL, EXTRA_URL, LIVE_URL } from "./constants";

export interface Box {
  id: string;
  name: string;
  secretKey: string;
  publicKey: string;
  webhookSecrets: Record<string, string>;
  webhookTargets: Record<string, string>;
}

let counter = 0;
const unique = () => `${Date.now().toString(36)}${(counter++).toString(36)}${Math.random().toString(36).slice(2, 5)}`;
export const slugOf = (name: string) => name.trim().toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");

const pinned = new WeakSet<Page>();

export class Server {
  constructor(readonly url: string) {}

  /** The dashboard's own API (`/_lookalyke/api`), called the way the CLI would (no browser, no cookies: local mode). */
  async api<T = any>(method: string, path: string, body?: unknown, sandbox?: string): Promise<T> {
    const res = await fetch(`${this.url}/_lookalyke/api${path}`, {
      method,
      headers: { "content-type": "application/json", ...(sandbox ? { "x-lookalyke-sandbox": sandbox } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    const data = text ? JSON.parse(text) : null;
    if (!res.ok) throw new Error(`${method} ${path} -> ${res.status} ${text}`);
    return data as T;
  }

  /** The first sandbox (in the demo: the day of activity). */
  async mainBox(): Promise<Box> {
    return (await this.api<Box[]>("GET", "/sandboxes")).find((b) => b.id === "main")!;
  }

  async boxOf(id: string): Promise<Box> {
    return (await this.api<Box[]>("GET", "/sandboxes")).find((b) => b.id === id)!;
  }

  /** A sandbox of its own: empty by default, or with the "Busy spring week" data (clients, invoices, phones, mail). */
  async newBox(o: { seed?: "busy-spring-week" | "card-trouble"; name?: string } = {}): Promise<Box> {
    const sb = await this.api<Box>("POST", "/sandboxes", { name: o.name ?? `t-${unique()}` });
    if (o.seed) await this.api("POST", `/seeds/${o.seed}/load`, {}, sb.id);
    return sb;
  }

  setTarget(box: Box, appId: string, url: string) {
    return this.api("PUT", `/apps/${appId}/webhook-target`, { url }, box.id);
  }

  /** Call a fake app the way your app would: `fake(box, "/stripe/v1/customers")`. A service set to Down drops the connection (null). */
  async fake(box: Box, path: string, init: { method?: string; body?: string | URLSearchParams; headers?: Record<string, string>; auth?: "bearer" | "basic" | "none" } = {}) {
    const auth = init.auth ?? "bearer";
    const headers: Record<string, string> = { ...(init.headers ?? {}) };
    if (auth === "bearer") headers.authorization = `Bearer ${box.secretKey}`;
    if (auth === "basic") headers.authorization = `Basic ${Buffer.from(`${box.secretKey}:`).toString("base64")}`;
    try {
      const res = await fetch(`${this.url}${path}`, { method: init.method ?? "GET", headers, body: init.body });
      return { status: res.status, text: await res.text() };
    } catch {
      return null;
    }
  }

  /**
   * Open a dashboard page.
   *   box   which sandbox the dashboard shows ("main" by default; pass the `Box` a test made for itself)
   *   pin   run the browser's clock at DEMO_NOW, for tests that read the demo's replayed day
   * The sandbox and the sidebar's width are set the way a returning visitor's browser has them, only when nothing is
   * saved yet, so a reload keeps whatever the test changed.
   */
  async go(page: Page, path = "/", o: { box?: Box | "main"; pin?: boolean } = {}) {
    const sandbox = o.box === undefined || o.box === "main" ? "main" : o.box.id;
    if (o.pin && !pinned.has(page)) {
      pinned.add(page);
      await page.clock.install({ time: new Date(DEMO_NOW) });
    }
    await page.addInitScript((id) => {
      try {
        if (!localStorage.getItem("lookalyke-sandbox")) localStorage.setItem("lookalyke-sandbox", id);
        if (!localStorage.getItem("lookalyke-sidebar")) localStorage.setItem("lookalyke-sidebar", "expanded");
      } catch {
        /* inside a sandboxed email frame */
      }
    }, sandbox);
    await page.goto(this.url + path);
  }
}

export const demo = new Server(DEMO_URL);
export const live = new Server(LIVE_URL);
/** Like `live`, with the example app from docs/writing-an-app.md added through `extraApps`. */
export const extra = new Server(EXTRA_URL);

/** A webhook receiver for your "app": answers with the status you set and remembers what it was sent. */
export async function receiver(status = 200) {
  let code = status;
  const hits: Array<{ path: string; body: string; headers: http.IncomingHttpHeaders }> = [];
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      hits.push({ path: req.url ?? "", body, headers: req.headers });
      res.statusCode = code;
      res.setHeader("content-type", "application/json");
      res.end('{"received":true}');
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as AddressInfo).port;
  return {
    url: `http://127.0.0.1:${port}/api/webhooks`,
    hits,
    answer: (n: number) => void (code = n),
    close: () => new Promise<void>((r) => server.close(() => r())),
  };
}

/** The sidebar. */
export const sidebar = (page: Page) => page.getByRole("complementary", { name: "Lookalyke" });

/** Read the clipboard. */
export const clipboard = (page: Page) => page.evaluate(() => navigator.clipboard.readText());

/** A secret as the screen shows it: the prefix and the last four, bullets between. */
export const mask = (secret: string) => {
  const cut = secret.lastIndexOf("_") + 1;
  const body = secret.slice(cut);
  return `${secret.slice(0, cut)}${"\u2022".repeat(body.length - 4)}${body.slice(-4)}`;
};

/** Text of a locator, trimmed. */
export const text = async (l: Locator) => (await l.innerText()).trim();
