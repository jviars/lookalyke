/**
 * A small client for the running server's API (see API.md). It finds the admin token, sends it, and turns every way
 * a call can go wrong into one plain sentence.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { dataDirOf, type Io } from "./io.js";

/** Something went wrong that the person should read. Exit code 1. */
export class CliError extends Error {}

export const DEFAULT_URL = "http://127.0.0.1:4100";
const API = "/_lookalyke/api";
const TIMEOUT_MS = 30_000;

export function normalizeUrl(input: string): string {
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(input) ? input : `http://${input}`;
  let u: URL;
  try {
    u = new URL(withScheme);
  } catch {
    throw new CliError(`"${input}" isn't an address. Try something like ${DEFAULT_URL}`);
  }
  return `${u.protocol}//${u.host}`;
}

export interface TokenSource {
  token: string;
  where: string;
}

/**
 * Where the admin token might be, best first: --token, LOOKALYKE_ADMIN_TOKEN, <data dir>/admin-token, then the file a
 * --memory server leaves in the temp folder. The first two are what the person said; the files are guesses, so a
 * guess that the server turns down is dropped and the next one tried.
 */
export function tokenSources(opts: { token?: string; url: string; dataFlag?: string }, io: Pick<Io, "env" | "cwd">): { explicit: boolean; sources: TokenSource[] } {
  const given = opts.token ?? io.env.LOOKALYKE_ADMIN_TOKEN;
  if (given?.trim()) return { explicit: true, sources: [{ token: given.trim(), where: opts.token ? "--token" : "LOOKALYKE_ADMIN_TOKEN" }] };
  const sources: TokenSource[] = [];
  const read = (file: string) => {
    try {
      const t = fs.readFileSync(file, "utf8").trim();
      if (t && !sources.some((s) => s.token === t)) sources.push({ token: t, where: file });
    } catch {
      /* not there */
    }
  };
  read(path.join(dataDirOf(opts.dataFlag, io), "admin-token"));
  const u = new URL(opts.url);
  read(path.join(os.tmpdir(), `lookalyke-${u.port || (u.protocol === "https:" ? "443" : "80")}.admin-token`));
  return { explicit: false, sources };
}

export interface ClientOptions {
  url: string;
  sandbox?: string;
  token?: string;
  dataFlag?: string;
}

export class Client {
  readonly url: string;
  private sources: TokenSource[];
  private explicit: boolean;
  private sandbox?: string;
  private doFetch: typeof fetch;
  /** Where the tokens the server turned down came from, for the error. */
  private rejected: string[] = [];

  constructor(opts: ClientOptions, io: Io) {
    this.url = normalizeUrl(opts.url);
    const found = tokenSources({ token: opts.token, url: this.url, dataFlag: opts.dataFlag }, io);
    this.sources = found.sources;
    this.explicit = found.explicit;
    this.sandbox = opts.sandbox;
    this.doFetch = io.fetch ?? fetch;
  }

  get<T = any>(route: string): Promise<T> {
    return this.call<T>("GET", route);
  }
  post<T = any>(route: string, body?: unknown): Promise<T> {
    return this.call<T>("POST", route, body ?? {});
  }
  put<T = any>(route: string, body?: unknown): Promise<T> {
    return this.call<T>("PUT", route, body ?? {});
  }
  del<T = any>(route: string): Promise<T> {
    return this.call<T>("DELETE", route);
  }

  /** A call to the dashboard API. `route` is relative to /_lookalyke/api. */
  async call<T = any>(method: string, route: string, body?: unknown): Promise<T> {
    return this.raw<T>(method, `${API}${route}`, body);
  }

  /** The same, for a path from the server's root (the public routes outside the API). */
  async raw<T = any>(method: string, pathname: string, body?: unknown): Promise<T> {
    let attempt = 0;
    for (;;) {
      const token = this.sources[0];
      const res = await this.send(method, pathname, body, token?.token);
      // A token we only guessed at (a leftover file) may belong to another run: try the next guess, then none.
      if (res.status === 401 && !this.explicit && token) {
        this.rejected.push(this.sources.shift()!.where);
        if (++attempt < 5) continue;
      }
      return this.read<T>(res, token ? [token.where] : this.rejected);
    }
  }

  private async send(method: string, pathname: string, body: unknown, token?: string): Promise<Response> {
    const headers: Record<string, string> = { accept: "application/json" };
    if (token) headers.authorization = `Bearer ${token}`;
    if (this.sandbox) headers["x-lookalyke-sandbox"] = this.sandbox;
    let payload: string | undefined;
    if (body !== undefined && method !== "GET" && method !== "DELETE") {
      headers["content-type"] = "application/json";
      payload = JSON.stringify(body);
    }
    try {
      return await this.doFetch(`${this.url}${pathname}`, { method, headers, body: payload, signal: AbortSignal.timeout(TIMEOUT_MS) });
    } catch (err) {
      throw this.unreachable(err);
    }
  }

  private unreachable(err: unknown): CliError {
    const e = err as { name?: string; code?: string; cause?: { code?: string; errors?: Array<{ code?: string }>; message?: string } };
    const codes = [e.code, e.cause?.code, ...(e.cause?.errors ?? []).map((x) => x.code)];
    if (codes.includes("ECONNREFUSED")) return new CliError(`Lookalyke isn't running at ${this.url}. Start it with: npx lookalyke`);
    if (e.name === "TimeoutError" || e.name === "AbortError") return new CliError(`Lookalyke at ${this.url} didn't answer within ${TIMEOUT_MS / 1000} seconds.`);
    if (codes.includes("ENOTFOUND") || codes.includes("EAI_AGAIN")) return new CliError(`Can't find ${new URL(this.url).host}. Check the address you gave with --url.`);
    return new CliError(`Couldn't reach Lookalyke at ${this.url}: ${e.cause?.message ?? (err as Error).message}`);
  }

  private async read<T>(res: Response, rejected: string[]): Promise<T> {
    const text = await res.text();
    let data: any;
    try {
      data = text ? JSON.parse(text) : {};
    } catch {
      throw new CliError(`${this.url} answered, but not the way Lookalyke does (HTTP ${res.status}, ${res.headers.get("content-type") ?? "no content type"}). Is --url right?`);
    }
    if (res.ok) return data as T;
    const said = typeof data?.error === "string" && data.error ? data.error : `The server answered HTTP ${res.status}.`;
    if (res.status === 401) {
      const how = "Pass --token, or set LOOKALYKE_ADMIN_TOKEN (the server keeps its token in <data folder>/admin-token).";
      if (rejected.length) throw new CliError(`${said} The admin token from ${rejected.join(" and ")} wasn't accepted. ${how}`);
      if (data?.firstRun) throw new CliError(`${said} Nobody has made the owner account yet: open ${this.url} in a browser to create it. ${how}`);
      throw new CliError(`${said} No admin token was found. ${how}`);
    }
    throw new CliError(said);
  }
}
