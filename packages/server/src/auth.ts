/**
 * Who is calling the dashboard's API, and how people get in: cookie sessions, the first owner, password sign-in,
 * invites, passkeys, local mode, and the admin token the CLI uses.
 *
 * Four kinds of caller (see API.md): `local` (this machine, sign-in off), `account` (a cookie session), `admin`
 * (Authorization: Bearer lk_admin_...) and `apikey` (Authorization: Bearer lk_api_..., made in the dashboard, for scripts
 * and AI agents; what it may do is in src/api/keys.ts). Anything else is `anonymous` and is turned away with 401.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Context, MiddlewareHandler } from "hono";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import { isLoopback } from "./config.js";
import type { Core } from "./core.js";
import { hashPassword, randomToken, safeEqual, sha256, verifyPassword } from "./crypto.js";
import { HttpError } from "./errors.js";
import { Passkeys } from "./passkeys.js";
import { AttemptLimiter, clientIp } from "./security.js";
import type { AccountRow } from "./store.js";

export type AuthMode = "local" | "account" | "admin" | "apikey" | "anonymous";

export interface Caller {
  mode: AuthMode;
  person: AccountRow | null;
  /** The hash of the cookie this caller used (account mode), so "sign out the others" can spare it. */
  tokenHash: string | null;
  /** The API key this caller used (apikey mode): which one, and the sandbox it is for (null: every sandbox). */
  apiKey?: { id: string; name: string; sandboxId: string | null };
  /** An `lk_api_` key was sent and is not one Lookalyke has (never made, or revoked). */
  badKey?: true;
}

export interface Person {
  id: string;
  name: string;
  email: string;
  owner?: true;
  lastSeen: string;
}

export interface Prefs {
  sidebarCollapsed: boolean | null;
  lastSandbox?: string;
}

export interface SessionDto {
  mode: AuthMode;
  person: Person | null;
  /** apikey mode only: the key's name and its sandbox (null: every sandbox). */
  apiKey?: { name: string; sandbox: string | null };
  hasPassword: boolean;
  passkeys: Array<{ id: string; label: string; addedAt: number }>;
  prefs: Prefs;
}

export const SESSION_COOKIE = "lk_session";
const SESSION_MS = 30 * 24 * 3600_000;
/** A session's expiry slides forward, but only when at least this much of it has been used (so reads do not write). */
const SLIDE_AFTER_MS = 3600_000;
const INVITE_MS = 7 * 24 * 3600_000;
/** An API key's "last used" is written at most this often, so a busy agent does not write on every call. */
const KEY_TOUCH_MS = 60_000;
export const MIN_PASSWORD = 10;

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const LOCAL_NAMES = new Set(["localhost", "127.0.0.1", "::1"]);
const isLocalAddress = (a: string) => a === "local" || a === "::1" || a === "localhost" || /^127\./.test(a);

/**
 * Where tries are counted from. Behind a proxy (Railway, Tailscale) every request arrives from the proxy, so counting
 * by the peer would let one person's tries lock everyone out; count by the address the proxy names (the last it added).
 * A caller who sets these headers itself only spreads its tries: the per-email limit is keyed by the real peer.
 */
const triesFrom = (c: Context): string => c.req.header("x-forwarded-for")?.split(",").at(-1)?.trim() || c.req.header("x-real-ip")?.trim() || clientIp(c);

export const normEmail = (v: unknown): string => (typeof v === "string" ? v.trim().toLowerCase() : "");

/** "just now", "5 min ago", "3 hours ago", "yesterday", "3 days ago". */
export function ago(ms: number | null, now = Date.now()): string {
  if (!ms) return "never";
  const s = Math.max(0, Math.round((now - ms) / 1000));
  if (s < 60) return "just now";
  const m = Math.round(s / 60);
  if (m < 60) return `${m} min ago`;
  const h = Math.round(m / 60);
  if (h < 24) return `${h} ${h === 1 ? "hour" : "hours"} ago`;
  const d = Math.round(h / 24);
  return d === 1 ? "yesterday" : `${d} days ago`;
}

export class Auth {
  /** The token the CLI and scripts send. Never put in a URL. */
  readonly adminToken: string;
  readonly passkeys: Passkeys;
  private readonly secure: boolean;
  private readonly signInLimiter = new AttemptLimiter(8, 10 * 60_000);
  private readonly ipLimiter = new AttemptLimiter(60, 10 * 60_000);
  private readonly cache = new WeakMap<Request, Caller>();
  private tokenFile: string | null = null;
  private tokenWasGenerated = false;
  private dummyHash: string | null = null;

  constructor(readonly core: Core) {
    this.secure = (core.config.publicUrl ?? "").startsWith("https:");
    this.passkeys = new Passkeys(core.store, this.secure);
    this.adminToken = this.loadAdminToken();
  }

  /* ------------------------------------------------------------------ */
  /* The admin token                                                     */
  /* ------------------------------------------------------------------ */

  private loadAdminToken(): string {
    const fromEnv = process.env.LOOKALYKE_ADMIN_TOKEN?.trim();
    if (fromEnv) {
      if (fromEnv.length < 16) throw new Error("LOOKALYKE_ADMIN_TOKEN must be at least 16 characters.");
      return fromEnv;
    }
    const make = () => `lk_admin_${randomToken(32)}`;
    if (this.core.config.memory) {
      this.tokenWasGenerated = true;
      return make();
    }
    const file = path.join(this.core.config.dataDir, "admin-token");
    try {
      const existing = fs.readFileSync(file, "utf8").trim();
      if (existing.length >= 16) {
        fs.chmodSync(file, 0o600);
        return existing;
      }
    } catch {
      /* first start */
    }
    const token = make();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, `${token}\n`, { mode: 0o600 });
    fs.chmodSync(file, 0o600);
    return token;
  }

  /** In memory mode there is no data folder, so the CLI finds the token in the temp folder, by port. Removed on stop. */
  publishAdminToken(port: number) {
    if (!this.tokenWasGenerated) return;
    const file = path.join(os.tmpdir(), `lookalyke-${port}.admin-token`);
    try {
      fs.writeFileSync(file, `${this.adminToken}\n`, { mode: 0o600 });
      fs.chmodSync(file, 0o600);
      this.tokenFile = file;
      this.core.onStop(() => this.unpublishAdminToken());
    } catch {
      /* no writable temp folder: the token still works, it just cannot be found by the CLI */
    }
  }
  unpublishAdminToken() {
    if (!this.tokenFile) return;
    try {
      fs.rmSync(this.tokenFile, { force: true });
    } catch {
      /* already gone */
    }
    this.tokenFile = null;
  }

  /* ------------------------------------------------------------------ */
  /* Who is calling                                                      */
  /* ------------------------------------------------------------------ */

  private cookieOpts(maxAgeSec: number) {
    return { httpOnly: true, sameSite: "Lax" as const, secure: this.secure, path: "/_lookalyke", maxAge: maxAgeSec };
  }

  /** True when the request is plainly from this machine, to a copy that is only reachable from this machine and has sign-in off. */
  private isLocal(c: Context): boolean {
    const cfg = this.core.config;
    if (cfg.requireSignIn || !isLoopback(cfg.host)) return false;
    if (!isLocalAddress(clientIp(c))) return false;
    // A proxy in front of a loopback copy would make everyone look local; the headers it adds give it away.
    if (c.req.header("x-forwarded-for") || c.req.header("forwarded") || c.req.header("x-real-ip")) return false;
    const host = (c.req.header("host") ?? "").toLowerCase().replace(/:\d+$/, "").replace(/^\[|\]$/g, "");
    return !host || LOCAL_NAMES.has(host);
  }

  resolve(c: Context): Caller {
    const cached = this.cache.get(c.req.raw);
    if (cached) return cached;
    const caller = this.lookup(c);
    this.cache.set(c.req.raw, caller);
    return caller;
  }

  private lookup(c: Context): Caller {
    const bearer = /^Bearer\s+(\S+)$/i.exec(c.req.header("authorization") ?? "")?.[1];
    if (bearer && safeEqual(bearer, this.adminToken)) return { mode: "admin", person: null, tokenHash: null };
    // An API key is looked up by its SHA-256, so what is compared is a hash the caller can't steer, never the key.
    // Only ever from the Authorization header: a key in a URL would end up in logs and browser history.
    if (bearer?.startsWith("lk_api_")) {
      const key = this.core.store.findApiKey(sha256(bearer));
      if (!key) return { mode: "anonymous", person: null, tokenHash: null, badKey: true };
      const t = Date.now();
      if (!key.lastUsedAt || t - key.lastUsedAt >= KEY_TOUCH_MS) this.core.store.touchApiKey(key.id, t);
      return { mode: "apikey", person: null, tokenHash: null, apiKey: { id: key.id, name: key.name, sandboxId: key.sandboxId } };
    }

    const cookie = getCookie(c, SESSION_COOKIE);
    if (cookie) {
      const hash = sha256(cookie);
      const found = this.core.store.sessionInfo(hash);
      if (found) {
        const t = Date.now();
        if (found.expiresAt - t < SESSION_MS - SLIDE_AFTER_MS) {
          this.core.store.extendSession(hash, t + SESSION_MS);
          setCookie(c, SESSION_COOKIE, cookie, this.cookieOpts(SESSION_MS / 1000));
        }
        if (!found.account.lastSeen || t - found.account.lastSeen > 60_000) this.core.store.updateAccount(found.account.id, { lastSeen: t });
        return { mode: "account", person: found.account, tokenHash: hash };
      }
    }
    if (this.isLocal(c)) return { mode: "local", person: null, tokenHash: null };
    return { mode: "anonymous", person: null, tokenHash: null };
  }

  /**
   * Is the sign-in this caller came with still good? For an answer that stays open (the live stream): an API key that
   * has since been revoked, or a session that has ended, must stop being served.
   */
  stillValid(caller: Caller): boolean {
    if (caller.apiKey) return !!this.core.store.getApiKey(caller.apiKey.id);
    if (caller.mode === "account") return !!caller.tokenHash && !!this.core.store.sessionInfo(caller.tokenHash);
    return true;
  }

  /** Middleware: anyone who is not local, signed in, or holding the admin token or an API key gets 401. */
  require(): MiddlewareHandler {
    return async (c, next) => {
      const caller = this.resolve(c);
      if (caller.badKey) throw new HttpError(401, "That API key doesn't work. It may have been revoked. Make a new one in the dashboard, under API keys.");
      if (caller.mode === "anonymous") throw this.signInFirst();
      await next();
    };
  }

  /** A small ceiling per address on the routes that let strangers try (passkey sign-in). */
  throttleIp(c: Context) {
    if (!this.ipLimiter.hit(`ip|${triesFrom(c)}`)) throw new HttpError(429, "Too many tries. Wait a few minutes and try again.", {}, { "Retry-After": "600" });
  }

  signInFirst(): HttpError {
    return new HttpError(401, "Sign in first.", this.firstRun() ? { firstRun: true } : {});
  }

  firstRun(): boolean {
    return this.core.store.countAccounts() === 0;
  }

  /** Signed in with an account (not local, not the admin token). */
  needPerson(c: Context): AccountRow {
    const caller = this.resolve(c);
    if (!caller.person) throw new HttpError(403, "This needs a signed-in account, and you're using Lookalyke without one.");
    return caller.person;
  }

  /* ------------------------------------------------------------------ */
  /* What the dashboard is told about a person                           */
  /* ------------------------------------------------------------------ */

  person(a: AccountRow): Person {
    return { id: a.id, name: a.name, email: a.email, ...(a.owner ? { owner: true as const } : {}), lastSeen: ago(a.lastSeen) };
  }

  prefsOf(caller: Caller): Prefs {
    // An API key has no preferences of its own, and is not told this computer's (they name sandboxes).
    if (caller.mode === "apikey") return { sidebarCollapsed: null };
    const raw = caller.person ? caller.person.prefs : this.localPrefs();
    return { sidebarCollapsed: typeof raw.sidebarCollapsed === "boolean" ? raw.sidebarCollapsed : null, ...(typeof raw.lastSandbox === "string" ? { lastSandbox: raw.lastSandbox } : {}) };
  }

  private localPrefs(): Record<string, any> {
    try {
      return JSON.parse(this.core.store.meta("local_prefs") ?? "{}");
    } catch {
      return {};
    }
  }

  setPrefs(caller: Caller, patch: Partial<Prefs>): Prefs {
    const current = caller.person ? { ...caller.person.prefs } : this.localPrefs();
    if (patch.sidebarCollapsed !== undefined) current.sidebarCollapsed = patch.sidebarCollapsed;
    if (patch.lastSandbox !== undefined) current.lastSandbox = patch.lastSandbox;
    if (caller.person) this.core.store.updateAccount(caller.person.id, { prefs: current });
    else this.core.store.setMeta("local_prefs", JSON.stringify(current));
    return this.prefsOf({ ...caller, person: caller.person ? this.core.store.getAccount(caller.person.id) : null });
  }

  session(caller: Caller): SessionDto {
    const store = this.core.store;
    return {
      mode: caller.mode,
      person: caller.person ? this.person(caller.person) : null,
      hasPassword: !!caller.person?.passwordHash,
      passkeys: caller.person ? store.listPasskeys(caller.person.id).map((p) => ({ id: p.id, label: p.label, addedAt: p.createdAt })) : [],
      // Strangers are not told this computer's preferences (they name sandboxes).
      prefs: caller.mode === "anonymous" ? { sidebarCollapsed: null } : this.prefsOf(caller),
      ...(caller.apiKey ? { apiKey: { name: caller.apiKey.name, sandbox: caller.apiKey.sandboxId } } : {}),
    };
  }

  /* ------------------------------------------------------------------ */
  /* Sessions                                                            */
  /* ------------------------------------------------------------------ */

  /** Signs the account in on this browser. Returns the new caller. */
  startSession(c: Context, accountId: string): Caller {
    const account = this.core.store.getAccount(accountId);
    if (!account) throw new HttpError(401, "That account no longer exists.");
    // Signing in again replaces this browser's old session rather than leaving it around.
    const old = getCookie(c, SESSION_COOKIE);
    if (old) this.core.store.deleteSession(sha256(old));
    const token = randomToken(32);
    const hash = sha256(token);
    this.core.store.createSession(accountId, hash, Date.now() + SESSION_MS);
    this.core.store.updateAccount(accountId, { lastSeen: Date.now() });
    setCookie(c, SESSION_COOKIE, token, this.cookieOpts(SESSION_MS / 1000));
    const caller: Caller = { mode: "account", person: this.core.store.getAccount(accountId), tokenHash: hash };
    this.cache.set(c.req.raw, caller);
    return caller;
  }

  endSession(c: Context) {
    const cookie = getCookie(c, SESSION_COOKIE);
    if (cookie) this.core.store.deleteSession(sha256(cookie));
    deleteCookie(c, SESSION_COOKIE, { path: "/_lookalyke" });
    this.cache.delete(c.req.raw);
  }

  /* ------------------------------------------------------------------ */
  /* Accounts                                                            */
  /* ------------------------------------------------------------------ */

  private checkName(v: unknown, email: string): string {
    const name = typeof v === "string" ? v.trim() : "";
    if (name.length > 80) throw new HttpError(400, "That name is too long. Use 80 characters or fewer.");
    return name || email.split("@")[0]!;
  }
  checkEmail(v: unknown): string {
    const email = normEmail(v);
    if (!EMAIL.test(email) || email.length > 254) throw new HttpError(400, "Enter a real email address, like you@example.com.");
    return email;
  }
  checkPassword(v: unknown): string {
    if (typeof v !== "string" || v.length < MIN_PASSWORD) throw new HttpError(400, `Use at least ${MIN_PASSWORD} characters for the password.`);
    if (v.length > 1024) throw new HttpError(400, "That password is too long. Use 1,024 characters or fewer.");
    return v;
  }

  /** The first account is the owner. Only while there are none. */
  firstRunAccount(input: { name?: unknown; email: unknown; password: unknown }): AccountRow {
    if (!this.firstRun()) throw new HttpError(409, "This Lookalyke already has an owner. Sign in, or ask them for an invite.");
    const email = this.checkEmail(input.email);
    const password = this.checkPassword(input.password);
    const name = this.checkName(input.name, email);
    return this.core.store.createAccount({ email, name, passwordHash: hashPassword(password), owner: true });
  }

  /** Password sign-in. The same answer for a wrong password and an unknown email, and the same work for both. */
  signIn(c: Context, emailIn: unknown, password: unknown): AccountRow {
    const email = normEmail(emailIn);
    const key = `${clientIp(c)}|${email}`;
    if (!this.ipLimiter.hit(triesFrom(c)) || !this.signInLimiter.hit(key)) {
      throw new HttpError(429, "Too many sign-in attempts. Wait a few minutes and try again.", {}, { "Retry-After": "600" });
    }
    const account = email ? this.core.store.getAccountByEmail(email) : null;
    this.dummyHash ??= hashPassword(randomToken(12));
    const ok = verifyPassword(typeof password === "string" ? password : "", account?.passwordHash ?? this.dummyHash);
    if (!account || !account.passwordHash || !ok) throw new HttpError(401, "That email and password don't match.");
    this.signInLimiter.reset(key);
    return account;
  }

  /** Change a password; every other session of the person is signed out. */
  changePassword(caller: Caller, current: unknown, next: unknown) {
    const person = caller.person!;
    const fresh = this.checkPassword(next);
    if (person.passwordHash) {
      if (!this.signInLimiter.hit(`pw|${person.id}`)) throw new HttpError(429, "Too many tries. Wait a few minutes and try again.", {}, { "Retry-After": "600" });
      if (typeof current !== "string" || !verifyPassword(current, person.passwordHash)) throw new HttpError(400, "Your current password isn't right.");
      this.signInLimiter.reset(`pw|${person.id}`);
    }
    this.core.store.updateAccount(person.id, { passwordHash: hashPassword(fresh) });
    this.core.store.deleteSessionsFor(person.id, caller.tokenHash ?? undefined);
  }

  /* ------------------------------------------------------------------ */
  /* Invites                                                             */
  /* ------------------------------------------------------------------ */

  /** What an invite or API key says it was made by: a person's name, or where it came from when there is no person. */
  creatorLabel(createdBy: string | null): string {
    if (createdBy === "admin") return "The command line";
    if (createdBy === "local" || !createdBy) return "This computer";
    return this.core.store.getAccount(createdBy)?.name ?? "Someone who has left";
  }

  /** Who to record as having made something: the person, else "admin" or "local". */
  creatorOf(caller: Caller): string {
    return caller.person?.id ?? (caller.mode === "admin" ? "admin" : "local");
  }

  createInvite(caller: Caller): { id: string; token: string; createdBy: string; expiresAt: number } {
    const token = randomToken(24);
    const expiresAt = Date.now() + INVITE_MS;
    const by = this.creatorOf(caller);
    const id = this.core.store.createInvite(sha256(token), by, expiresAt);
    return { id, token, createdBy: this.creatorLabel(by), expiresAt };
  }

  inviteInfo(token: string): { createdBy: string; expiresAt: number } | null {
    const found = this.core.store.findInvite(sha256(token));
    return found ? { createdBy: this.creatorLabel(found.createdBy), expiresAt: found.expiresAt } : null;
  }

  /** Makes the account and uses the invite up, together. */
  acceptInvite(token: string, input: { name?: unknown; email: unknown; password: unknown }): AccountRow {
    const store = this.core.store;
    const invite = store.findInvite(sha256(token));
    if (!invite) throw new HttpError(404, "This invite link has been used or has run out. Ask for a new one.", { valid: false });
    const email = this.checkEmail(input.email);
    const password = this.checkPassword(input.password);
    const name = this.checkName(input.name, email);
    if (store.getAccountByEmail(email)) throw new HttpError(409, "That email already has an account. Sign in instead.");
    return store.db.transaction(() => {
      const account = store.createAccount({ email, name, passwordHash: hashPassword(password), owner: false });
      store.useInvite(invite.id, account.id);
      return account;
    })();
  }
}
