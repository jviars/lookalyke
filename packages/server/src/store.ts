import type { Db } from "./db.js";
import { getMeta, now, setMeta } from "./db.js";
import { makeId, newPublicKey, newSecretKey, newSigningSecret, slugify } from "./ids.js";
import type { Mode, Tag, Tone } from "./define-app.js";

/* ------------------------------------------------------------------ */
/* Records                                                             */
/* ------------------------------------------------------------------ */

export interface SandboxRow {
  id: string;
  name: string;
  secretKey: string;
  publicKey: string;
  usedBy: string;
  empties: boolean;
  activeSeed: string;
  createdAt: number;
  lastUsed: number | null;
}

export interface BehaviorRow {
  mode: Mode;
  delaySec: number;
  errorStatus: number;
}

export interface RequestRow {
  id: string;
  sandboxId: string;
  appId: string;
  part: string | null;
  at: number;
  method: string;
  path: string;
  query: string | null;
  status: number | null;
  tookMs: number;
  sentence: string;
  title: string;
  attention: boolean;
  action: "bringUp" | "turnOn" | null;
  why: { text: string; linkLabel: string; to: string } | null;
  idem: string | null;
  fromAddr: string | null;
  reqBody: string | null;
  resBody: string | null;
  tag: Tag;
  refused: boolean;
  statusText: string | null;
  tone: Tone;
}

/** `waiting`: it goes through `lookalyke listen`, and none is connected yet. Not a failure; no tries are used. */
export type DeliveryState = "pending" | "delivered" | "failed" | "retrying" | "waiting";

export interface DeliveryRow {
  id: string;
  sandboxId: string;
  appId: string;
  part: string | null;
  requestId: string | null;
  event: string;
  url: string;
  payload: string;
  headers: Record<string, string>;
  contentType: string;
  state: DeliveryState;
  attempts: number;
  statusCode: number | null;
  responseBody: string | null;
  error: string | null;
  nextAt: number | null;
  createdAt: number;
  updatedAt: number;
  tookMs: number | null;
  secret: string | null;
  sentence: string | null;
  /** The machine whose `lookalyke listen` carried the last try, or null when Lookalyke sent it itself. */
  via: string | null;
}

export interface AccountRow {
  id: string;
  email: string;
  name: string;
  passwordHash: string | null;
  owner: boolean;
  prefs: Record<string, any>;
  createdAt: number;
  lastSeen: number | null;
}

/** An API key as stored: never the key itself, only its SHA-256 and a hint (the first and last four of its random part). */
export interface ApiKeyRow {
  id: string;
  name: string;
  keyHash: string;
  hint: string;
  /** The one sandbox it is for, or null for every sandbox. */
  sandboxId: string | null;
  /** An account id, "admin" (the admin token) or "local" (this computer), as for invites. */
  createdBy: string | null;
  createdAt: number;
  lastUsedAt: number | null;
}

const sandboxFrom = (r: any): SandboxRow => ({
  id: r.id,
  name: r.name,
  secretKey: r.secret_key,
  publicKey: r.public_key,
  usedBy: r.used_by,
  empties: !!r.empties,
  activeSeed: r.active_seed,
  createdAt: r.created_at,
  lastUsed: r.last_used,
});

const requestFrom = (r: any): RequestRow => ({
  id: r.id,
  sandboxId: r.sandbox_id,
  appId: r.app_id,
  part: r.part,
  at: r.at,
  method: r.method,
  path: r.path,
  query: r.query,
  status: r.status,
  tookMs: r.took_ms,
  sentence: r.sentence,
  title: r.title,
  attention: !!r.attention,
  action: r.action,
  why: r.why ? JSON.parse(r.why) : null,
  idem: r.idem,
  fromAddr: r.from_addr,
  reqBody: r.req_body,
  resBody: r.res_body,
  tag: r.tag,
  refused: !!r.refused,
  statusText: r.status_text,
  tone: r.tone,
});

const deliveryFrom = (r: any): DeliveryRow => ({
  id: r.id,
  sandboxId: r.sandbox_id,
  appId: r.app_id,
  part: r.part,
  requestId: r.request_id,
  event: r.event,
  url: r.url,
  payload: r.payload,
  headers: JSON.parse(r.headers || "{}"),
  contentType: r.content_type,
  state: r.state,
  attempts: r.attempts,
  statusCode: r.status_code,
  responseBody: r.response_body,
  error: r.error,
  nextAt: r.next_at,
  createdAt: r.created_at,
  updatedAt: r.updated_at,
  tookMs: r.took_ms,
  secret: r.secret,
  sentence: r.sentence,
  via: r.via ?? null,
});

const apiKeyFrom = (r: any): ApiKeyRow => ({
  id: r.id,
  name: r.name,
  keyHash: r.key_hash,
  hint: r.hint,
  sandboxId: r.sandbox_id,
  createdBy: r.created_by,
  createdAt: r.created_at,
  lastUsedAt: r.last_used_at,
});

const accountFrom = (r: any): AccountRow => ({
  id: r.id,
  email: r.email,
  name: r.name,
  passwordHash: r.password_hash,
  owner: !!r.owner,
  prefs: JSON.parse(r.prefs || "{}"),
  createdAt: r.created_at,
  lastSeen: r.last_seen,
});

/* ------------------------------------------------------------------ */
/* The store                                                           */
/* ------------------------------------------------------------------ */

export class Store {
  constructor(readonly db: Db) {}

  /* ----- sandboxes ----- */

  listSandboxes(): SandboxRow[] {
    return (this.db.prepare("select * from sandboxes order by created_at, name").all() as any[]).map(sandboxFrom);
  }
  getSandbox(id: string): SandboxRow | null {
    const r = this.db.prepare("select * from sandboxes where id = ?").get(id);
    return r ? sandboxFrom(r) : null;
  }
  findByKey(key: string): { sandbox: SandboxRow; kind: "secret" | "public" } | null {
    const s = this.db.prepare("select * from sandboxes where secret_key = ?").get(key);
    if (s) return { sandbox: sandboxFrom(s), kind: "secret" };
    const p = this.db.prepare("select * from sandboxes where public_key = ?").get(key);
    return p ? { sandbox: sandboxFrom(p), kind: "public" } : null;
  }
  createSandbox(input: { name: string; usedBy?: string; empties?: boolean; secretKey?: string; publicKey?: string; apps?: string[]; activeSeed?: string }): SandboxRow {
    const base = slugify(input.name) || "sandbox";
    let id = base;
    for (let n = 2; this.getSandbox(id); n++) id = `${base}-${n}`;
    const t = now();
    this.db
      .prepare("insert into sandboxes(id,name,secret_key,public_key,used_by,empties,active_seed,created_at,last_used) values(?,?,?,?,?,?,?,?,?)")
      .run(id, id, input.secretKey ?? newSecretKey(), input.publicKey ?? newPublicKey(), input.usedBy ?? "this computer", input.empties ? 1 : 0, input.activeSeed ?? "empty", t, null);
    for (const appId of input.apps ?? []) this.setAppEnabled(id, appId, true);
    return this.getSandbox(id)!;
  }
  renameSandbox(id: string, name: string): SandboxRow | "taken" | "invalid" | null {
    const slug = slugify(name);
    if (!slug) return "invalid";
    if (slug === id) return this.getSandbox(id);
    if (this.getSandbox(slug)) return "taken";
    if (!this.getSandbox(id)) return null;
    // Child tables reference the id, so move them with it.
    const tx = this.db.transaction(() => {
      this.db.pragma("defer_foreign_keys = ON");
      for (const t of ["sandbox_apps", "behavior", "app_state", "webhook_config", "requests", "deliveries", "api_keys", "saved_seeds"]) this.db.prepare(`update ${t} set sandbox_id = ? where sandbox_id = ?`).run(slug, id);
      this.db.prepare("update sandboxes set id = ?, name = ? where id = ?").run(slug, slug, id);
    });
    tx();
    return this.getSandbox(slug);
  }
  deleteSandbox(id: string) {
    this.db.prepare("delete from sandboxes where id = ?").run(id);
    // Starting data saved from it stays (people may have loaded it elsewhere), but no longer belongs to a sandbox, so a
    // later sandbox with the same name doesn't inherit it.
    this.db.prepare("update saved_seeds set sandbox_id = null where sandbox_id = ?").run(id);
  }
  rotateKeys(id: string): SandboxRow | null {
    this.db.prepare("update sandboxes set secret_key = ?, public_key = ? where id = ?").run(newSecretKey(), newPublicKey(), id);
    return this.getSandbox(id);
  }
  setSandboxUsedBy(id: string, usedBy: string) {
    this.db.prepare("update sandboxes set used_by = ? where id = ?").run(usedBy, id);
  }
  touchSandbox(id: string) {
    this.db.prepare("update sandboxes set last_used = ? where id = ?").run(now(), id);
  }
  setActiveSeed(id: string, seed: string) {
    this.db.prepare("update sandboxes set active_seed = ? where id = ?").run(seed, id);
  }

  /* ----- which apps are on ----- */

  enabledApps(sandboxId: string): string[] {
    return (this.db.prepare("select app_id from sandbox_apps where sandbox_id = ? and enabled = 1 order by rowid").all(sandboxId) as any[]).map((r) => r.app_id);
  }
  isAppEnabled(sandboxId: string, appId: string): boolean {
    const r = this.db.prepare("select enabled from sandbox_apps where sandbox_id = ? and app_id = ?").get(sandboxId, appId) as any;
    return !!r?.enabled;
  }
  setAppEnabled(sandboxId: string, appId: string, on: boolean) {
    this.db
      .prepare("insert into sandbox_apps(sandbox_id,app_id,enabled) values(?,?,?) on conflict(sandbox_id,app_id) do update set enabled = excluded.enabled")
      .run(sandboxId, appId, on ? 1 : 0);
  }
  partsOff(sandboxId: string, appId: string): string[] {
    const r = this.db.prepare("select parts_off from sandbox_apps where sandbox_id = ? and app_id = ?").get(sandboxId, appId) as any;
    return r ? JSON.parse(r.parts_off) : [];
  }
  setPartsOff(sandboxId: string, appId: string, off: string[]) {
    this.db.prepare("update sandbox_apps set parts_off = ? where sandbox_id = ? and app_id = ?").run(JSON.stringify(off), sandboxId, appId);
  }

  /* ----- Break things ----- */

  getBehavior(sandboxId: string, key: string): BehaviorRow {
    const r = this.db.prepare("select * from behavior where sandbox_id = ? and key = ?").get(sandboxId, key) as any;
    return r ? { mode: r.mode, delaySec: r.delay_sec, errorStatus: r.error_status } : { mode: "normal", delaySec: 3, errorStatus: 500 };
  }
  allBehavior(sandboxId: string): Record<string, BehaviorRow> {
    const out: Record<string, BehaviorRow> = {};
    for (const r of this.db.prepare("select * from behavior where sandbox_id = ?").all(sandboxId) as any[]) out[r.key] = { mode: r.mode, delaySec: r.delay_sec, errorStatus: r.error_status };
    return out;
  }
  setBehavior(sandboxId: string, key: string, b: BehaviorRow) {
    this.db
      .prepare("insert into behavior(sandbox_id,key,mode,delay_sec,error_status) values(?,?,?,?,?) on conflict(sandbox_id,key) do update set mode=excluded.mode, delay_sec=excluded.delay_sec, error_status=excluded.error_status")
      .run(sandboxId, key, b.mode, b.delaySec, b.errorStatus);
  }
  clearBehavior(sandboxId: string, keyPrefix?: string) {
    if (!keyPrefix) this.db.prepare("delete from behavior where sandbox_id = ?").run(sandboxId);
    else this.db.prepare("delete from behavior where sandbox_id = ? and (key = ? or key like ?)").run(sandboxId, keyPrefix, `${keyPrefix}:%`);
  }

  /* ----- each app's records ----- */

  loadDoc(sandboxId: string, appId: string): { state: any; settings: any } | null {
    const r = this.db.prepare("select doc from app_state where sandbox_id = ? and app_id = ?").get(sandboxId, appId) as any;
    return r ? JSON.parse(r.doc) : null;
  }
  saveDoc(sandboxId: string, appId: string, doc: { state: any; settings: any }) {
    this.db
      .prepare("insert into app_state(sandbox_id,app_id,doc,updated_at) values(?,?,?,?) on conflict(sandbox_id,app_id) do update set doc=excluded.doc, updated_at=excluded.updated_at")
      .run(sandboxId, appId, JSON.stringify(doc), now());
  }
  hasDoc(sandboxId: string, appId: string): boolean {
    return !!this.db.prepare("select 1 from app_state where sandbox_id = ? and app_id = ?").get(sandboxId, appId);
  }
  deleteDoc(sandboxId: string, appId?: string) {
    if (appId) this.db.prepare("delete from app_state where sandbox_id = ? and app_id = ?").run(sandboxId, appId);
    else this.db.prepare("delete from app_state where sandbox_id = ?").run(sandboxId);
  }
  allDocs(sandboxId: string): Record<string, { state: any; settings: any }> {
    const out: Record<string, any> = {};
    for (const r of this.db.prepare("select app_id, doc from app_state where sandbox_id = ?").all(sandboxId) as any[]) out[r.app_id] = JSON.parse(r.doc);
    return out;
  }

  /* ----- webhook addresses and secrets ----- */

  webhookConfig(sandboxId: string, appId: string): { target: string | null; secret: string } {
    const r = this.db.prepare("select target, secret from webhook_config where sandbox_id = ? and app_id = ?").get(sandboxId, appId) as any;
    if (r) return { target: r.target, secret: r.secret };
    const secret = newSigningSecret();
    this.db.prepare("insert into webhook_config(sandbox_id,app_id,target,secret) values(?,?,?,?)").run(sandboxId, appId, null, secret);
    return { target: null, secret };
  }
  setWebhookTarget(sandboxId: string, appId: string, target: string | null) {
    this.webhookConfig(sandboxId, appId); // make sure the row (and its secret) exists
    this.db.prepare("update webhook_config set target = ? where sandbox_id = ? and app_id = ?").run(target, sandboxId, appId);
  }
  setWebhookSecret(sandboxId: string, appId: string, secret: string) {
    this.webhookConfig(sandboxId, appId);
    this.db.prepare("update webhook_config set secret = ? where sandbox_id = ? and app_id = ?").run(secret, sandboxId, appId);
  }
  allWebhookConfig(sandboxId: string): Record<string, { target: string | null; secret: string }> {
    const out: Record<string, any> = {};
    for (const r of this.db.prepare("select app_id, target, secret from webhook_config where sandbox_id = ?").all(sandboxId) as any[]) out[r.app_id] = { target: r.target, secret: r.secret };
    return out;
  }

  /* ----- the request log ----- */

  insertRequest(r: RequestRow) {
    this.db
      .prepare(
        `insert into requests(id,sandbox_id,app_id,part,at,method,path,query,status,took_ms,sentence,title,attention,action,why,idem,from_addr,req_body,res_body,tag,refused,status_text,tone)
         values(@id,@sandbox_id,@app_id,@part,@at,@method,@path,@query,@status,@took_ms,@sentence,@title,@attention,@action,@why,@idem,@from_addr,@req_body,@res_body,@tag,@refused,@status_text,@tone)`,
      )
      .run({
        id: r.id,
        sandbox_id: r.sandboxId,
        app_id: r.appId,
        part: r.part,
        at: r.at,
        method: r.method,
        path: r.path,
        query: r.query,
        status: r.status,
        took_ms: r.tookMs,
        sentence: r.sentence,
        title: r.title,
        attention: r.attention ? 1 : 0,
        action: r.action,
        why: r.why ? JSON.stringify(r.why) : null,
        idem: r.idem,
        from_addr: r.fromAddr,
        req_body: r.reqBody,
        res_body: r.resBody,
        tag: r.tag,
        refused: r.refused ? 1 : 0,
        status_text: r.statusText,
        tone: r.tone,
      });
  }
  getRequest(id: string): RequestRow | null {
    const r = this.db.prepare("select * from requests where id = ?").get(id);
    return r ? requestFrom(r) : null;
  }
  listRequests(sandboxId: string, opts: { limit?: number; appId?: string; before?: number } = {}): RequestRow[] {
    const args: any[] = [sandboxId];
    let sql = "select * from requests where sandbox_id = ?";
    if (opts.appId) {
      sql += " and app_id = ?";
      args.push(opts.appId);
    }
    if (opts.before) {
      sql += " and at < ?";
      args.push(opts.before);
    }
    sql += " order by at desc, rowid desc limit ?";
    args.push(opts.limit ?? 500);
    return (this.db.prepare(sql).all(...args) as any[]).map(requestFrom);
  }
  clearRequests(sandboxId: string, appId?: string) {
    if (appId) {
      this.db.prepare("delete from requests where sandbox_id = ? and app_id = ?").run(sandboxId, appId);
      this.db.prepare("delete from deliveries where sandbox_id = ? and app_id = ?").run(sandboxId, appId);
    } else {
      this.db.prepare("delete from requests where sandbox_id = ?").run(sandboxId);
      this.db.prepare("delete from deliveries where sandbox_id = ?").run(sandboxId);
    }
  }
  countRequestsByApp(sandboxId: string): Record<string, number> {
    const out: Record<string, number> = {};
    for (const r of this.db.prepare("select app_id, count(*) c from requests where sandbox_id = ? group by app_id").all(sandboxId) as any[]) out[r.app_id] = r.c;
    return out;
  }
  countRequestsByPart(sandboxId: string): Record<string, number> {
    const out: Record<string, number> = {};
    for (const r of this.db.prepare("select app_id, part, count(*) c from requests where sandbox_id = ? and part is not null group by app_id, part").all(sandboxId) as any[]) out[`${r.app_id}:${r.part}`] = r.c;
    return out;
  }
  /**
   * Activity rows since a time, per app and per part ("google:gemini"): requests plus the webhooks each app sent, the
   * same rows Activity lists, so the sidebar's count and a live update (+1 per new row) always agree.
   */
  countRequestsSince(sandboxId: string, since: number): Record<string, number> {
    const out: Record<string, number> = {};
    const add = (k: string, n: number) => (out[k] = (out[k] ?? 0) + n);
    for (const r of this.db.prepare("select app_id, count(*) c from requests where sandbox_id = ? and at >= ? group by app_id").all(sandboxId, since) as any[]) add(r.app_id, r.c);
    for (const r of this.db.prepare("select app_id, part, count(*) c from requests where sandbox_id = ? and at >= ? and part is not null group by app_id, part").all(sandboxId, since) as any[]) add(`${r.app_id}:${r.part}`, r.c);
    for (const r of this.db.prepare("select app_id, count(*) c from deliveries where sandbox_id = ? and created_at >= ? group by app_id").all(sandboxId, since) as any[]) add(r.app_id, r.c);
    for (const r of this.db.prepare("select app_id, part, count(*) c from deliveries where sandbox_id = ? and created_at >= ? and part is not null group by app_id, part").all(sandboxId, since) as any[]) add(`${r.app_id}:${r.part}`, r.c);
    return out;
  }
  /** Keep a limited number of days. */
  pruneRequests(olderThan: number) {
    this.db.prepare("delete from requests where at < ?").run(olderThan);
    this.db.prepare("delete from deliveries where created_at < ?").run(olderThan);
  }
  dismissAttention(id: string) {
    this.db.prepare("update requests set attention = 0, action = null where id = ?").run(id);
  }
  /** "Turn on" rows stop asking for attention once the app is on. */
  dismissTurnedAway(sandboxId: string, appId: string) {
    this.db.prepare("update requests set attention = 0, action = null where sandbox_id = ? and app_id = ? and action = 'turnOn'").run(sandboxId, appId);
  }
  dismissRefused(sandboxId: string, appId: string) {
    this.db.prepare("update requests set attention = 0, action = null where sandbox_id = ? and app_id = ? and refused = 1").run(sandboxId, appId);
  }

  /* ----- webhook deliveries ----- */

  insertDelivery(d: DeliveryRow) {
    this.db
      .prepare(
        `insert into deliveries(id,sandbox_id,app_id,part,request_id,event,url,payload,headers,content_type,state,attempts,status_code,response_body,error,next_at,created_at,updated_at,took_ms,secret,sentence,via)
         values(@id,@sandbox_id,@app_id,@part,@request_id,@event,@url,@payload,@headers,@content_type,@state,@attempts,@status_code,@response_body,@error,@next_at,@created_at,@updated_at,@took_ms,@secret,@sentence,@via)`,
      )
      .run({
        id: d.id,
        sandbox_id: d.sandboxId,
        app_id: d.appId,
        part: d.part,
        request_id: d.requestId,
        event: d.event,
        url: d.url,
        payload: d.payload,
        headers: JSON.stringify(d.headers),
        content_type: d.contentType,
        state: d.state,
        attempts: d.attempts,
        status_code: d.statusCode,
        response_body: d.responseBody,
        error: d.error,
        next_at: d.nextAt,
        created_at: d.createdAt,
        updated_at: d.updatedAt,
        took_ms: d.tookMs,
        secret: d.secret,
        sentence: d.sentence,
        via: d.via,
      });
  }
  updateDelivery(id: string, patch: Partial<Pick<DeliveryRow, "state" | "attempts" | "statusCode" | "responseBody" | "error" | "nextAt" | "tookMs" | "headers" | "via">>) {
    const cur = this.getDelivery(id);
    if (!cur) return;
    const n = { ...cur, ...patch, updatedAt: now() };
    this.db
      .prepare("update deliveries set state=?, attempts=?, status_code=?, response_body=?, error=?, next_at=?, took_ms=?, headers=?, via=?, updated_at=? where id=?")
      .run(n.state, n.attempts, n.statusCode, n.responseBody, n.error, n.nextAt, n.tookMs, JSON.stringify(n.headers), n.via, n.updatedAt, id);
  }
  getDelivery(id: string): DeliveryRow | null {
    const r = this.db.prepare("select * from deliveries where id = ?").get(id);
    return r ? deliveryFrom(r) : null;
  }
  deliveriesForRequest(requestId: string): DeliveryRow[] {
    return (this.db.prepare("select * from deliveries where request_id = ? order by created_at").all(requestId) as any[]).map(deliveryFrom);
  }
  listDeliveries(sandboxId: string, opts: { limit?: number; appId?: string } = {}): DeliveryRow[] {
    const args: any[] = [sandboxId];
    let sql = "select * from deliveries where sandbox_id = ?";
    if (opts.appId) {
      sql += " and app_id = ?";
      args.push(opts.appId);
    }
    sql += " order by created_at desc, rowid desc limit ?";
    args.push(opts.limit ?? 500);
    return (this.db.prepare(sql).all(...args) as any[]).map(deliveryFrom);
  }
  waitingDeliveries(sandboxId: string): DeliveryRow[] {
    return (this.db.prepare("select * from deliveries where sandbox_id = ? and state = 'waiting' order by created_at").all(sandboxId) as any[]).map(deliveryFrom);
  }
  dueDeliveries(t: number): DeliveryRow[] {
    return (this.db.prepare("select * from deliveries where state = 'retrying' and next_at is not null and next_at <= ? order by next_at limit 50").all(t) as any[]).map(deliveryFrom);
  }

  /* ----- saved seeds ----- */

  /** Saved starting data, oldest first. `sandboxId` is the sandbox it was saved from (null if that wasn't recorded, or the sandbox is gone). */
  listSavedSeeds(): Array<{ id: string; name: string; blurb: string; sandboxId: string | null }> {
    return (this.db.prepare("select id, name, blurb, sandbox_id from saved_seeds order by created_at").all() as any[]).map((r) => ({ id: r.id, name: r.name, blurb: r.blurb, sandboxId: r.sandbox_id ?? null }));
  }
  saveSeed(name: string, blurb: string, data: unknown, sandboxId: string | null = null): { id: string; name: string; blurb: string } {
    const id = `saved-${slugify(name) || makeId("s", 6)}`;
    this.db
      .prepare("insert into saved_seeds(id,name,blurb,data,created_at,sandbox_id) values(?,?,?,?,?,?) on conflict(id) do update set data=excluded.data, blurb=excluded.blurb, sandbox_id=excluded.sandbox_id")
      .run(id, name, blurb, JSON.stringify(data), now(), sandboxId);
    return { id, name, blurb };
  }
  getSavedSeed(id: string): { name: string; data: any } | null {
    const r = this.db.prepare("select name, data from saved_seeds where id = ?").get(id) as any;
    return r ? { name: r.name, data: JSON.parse(r.data) } : null;
  }

  /* ----- accounts ----- */

  countAccounts(): number {
    return (this.db.prepare("select count(*) c from accounts").get() as any).c;
  }
  listAccounts(): AccountRow[] {
    return (this.db.prepare("select * from accounts order by owner desc, created_at").all() as any[]).map(accountFrom);
  }
  getAccount(id: string): AccountRow | null {
    const r = this.db.prepare("select * from accounts where id = ?").get(id);
    return r ? accountFrom(r) : null;
  }
  getAccountByEmail(email: string): AccountRow | null {
    const r = this.db.prepare("select * from accounts where email = ?").get(email);
    return r ? accountFrom(r) : null;
  }
  createAccount(a: { email: string; name: string; passwordHash: string | null; owner: boolean }): AccountRow {
    const id = makeId("acct", 10);
    this.db.prepare("insert into accounts(id,email,name,password_hash,owner,prefs,created_at,last_seen) values(?,?,?,?,?,?,?,?)").run(id, a.email, a.name, a.passwordHash, a.owner ? 1 : 0, "{}", now(), now());
    return this.getAccount(id)!;
  }
  updateAccount(id: string, patch: { email?: string; name?: string; passwordHash?: string | null; prefs?: Record<string, any>; lastSeen?: number }) {
    const cur = this.getAccount(id);
    if (!cur) return;
    this.db
      .prepare("update accounts set email=?, name=?, password_hash=?, prefs=?, last_seen=? where id=?")
      .run(patch.email ?? cur.email, patch.name ?? cur.name, patch.passwordHash === undefined ? cur.passwordHash : patch.passwordHash, JSON.stringify(patch.prefs ?? cur.prefs), patch.lastSeen ?? cur.lastSeen, id);
  }
  deleteAccount(id: string) {
    this.db.prepare("delete from accounts where id = ?").run(id);
  }

  /* ----- sessions, invites, passkeys ----- */

  createSession(accountId: string, tokenHash: string, expiresAt: number) {
    this.db.prepare("insert into sessions(id,account_id,token_hash,created_at,expires_at) values(?,?,?,?,?)").run(makeId("ses", 10), accountId, tokenHash, now(), expiresAt);
  }
  sessionAccount(tokenHash: string): AccountRow | null {
    return this.sessionInfo(tokenHash)?.account ?? null;
  }
  sessionInfo(tokenHash: string): { account: AccountRow; expiresAt: number } | null {
    const r = this.db.prepare("select a.*, s.expires_at as session_expires from sessions s join accounts a on a.id = s.account_id where s.token_hash = ? and s.expires_at > ?").get(tokenHash, now()) as any;
    return r ? { account: accountFrom(r), expiresAt: r.session_expires } : null;
  }
  extendSession(tokenHash: string, expiresAt: number) {
    this.db.prepare("update sessions set expires_at = ? where token_hash = ?").run(expiresAt, tokenHash);
  }
  deleteSession(tokenHash: string) {
    this.db.prepare("delete from sessions where token_hash = ?").run(tokenHash);
  }
  /** Sessions and unused invites that have run out. */
  pruneExpired(at: number) {
    this.db.prepare("delete from sessions where expires_at <= ?").run(at);
    this.db.prepare("delete from invites where used_by is null and expires_at <= ?").run(at);
  }
  deleteSessionsFor(accountId: string, exceptTokenHash?: string) {
    if (exceptTokenHash) this.db.prepare("delete from sessions where account_id = ? and token_hash != ?").run(accountId, exceptTokenHash);
    else this.db.prepare("delete from sessions where account_id = ?").run(accountId);
  }

  createInvite(tokenHash: string, createdBy: string | null, expiresAt: number): string {
    const id = makeId("inv", 8);
    this.db.prepare("insert into invites(id,token_hash,created_by,created_at,expires_at,used_by) values(?,?,?,?,?,null)").run(id, tokenHash, createdBy, now(), expiresAt);
    return id;
  }
  listInvites(): Array<{ id: string; createdBy: string | null; expiresAt: number }> {
    return (this.db.prepare("select id, created_by, expires_at from invites where used_by is null and expires_at > ? order by created_at desc").all(now()) as any[]).map((r) => ({ id: r.id, createdBy: r.created_by, expiresAt: r.expires_at }));
  }
  findInvite(tokenHash: string): { id: string; expiresAt: number; createdBy: string | null } | null {
    const r = this.db.prepare("select id, expires_at, created_by from invites where token_hash = ? and used_by is null and expires_at > ?").get(tokenHash, now()) as any;
    return r ? { id: r.id, expiresAt: r.expires_at, createdBy: r.created_by } : null;
  }
  useInvite(id: string, accountId: string) {
    this.db.prepare("update invites set used_by = ? where id = ?").run(accountId, id);
  }
  deleteInvite(id: string) {
    this.db.prepare("delete from invites where id = ?").run(id);
  }

  listPasskeys(accountId: string): Array<{ id: string; label: string; createdAt: number }> {
    return (this.db.prepare("select id, label, created_at from passkeys where account_id = ? order by created_at").all(accountId) as any[]).map((r) => ({ id: r.id, label: r.label, createdAt: r.created_at }));
  }
  addPasskey(p: { accountId: string; credentialId: string; publicKey: Buffer; counter: number; transports: string[] | undefined; label: string }): { id: string; label: string; addedAt: number } {
    const id = makeId("pk", 8);
    const addedAt = now();
    this.db.prepare("insert into passkeys(id,account_id,credential_id,public_key,counter,transports,label,created_at) values(?,?,?,?,?,?,?,?)").run(id, p.accountId, p.credentialId, p.publicKey, p.counter, p.transports ? JSON.stringify(p.transports) : null, p.label, addedAt);
    return { id, label: p.label, addedAt };
  }
  passkeyByCredential(credentialId: string): { id: string; accountId: string; publicKey: Buffer; counter: number; transports: string[] | undefined } | null {
    const r = this.db.prepare("select * from passkeys where credential_id = ?").get(credentialId) as any;
    return r ? { id: r.id, accountId: r.account_id, publicKey: r.public_key, counter: r.counter, transports: r.transports ? JSON.parse(r.transports) : undefined } : null;
  }
  passkeysForAccount(accountId: string): Array<{ credentialId: string; transports: string[] | undefined }> {
    return (this.db.prepare("select credential_id, transports from passkeys where account_id = ?").all(accountId) as any[]).map((r) => ({ credentialId: r.credential_id, transports: r.transports ? JSON.parse(r.transports) : undefined }));
  }
  updatePasskeyCounter(id: string, counter: number) {
    this.db.prepare("update passkeys set counter = ? where id = ?").run(counter, id);
  }
  removePasskey(accountId: string, id: string) {
    this.db.prepare("delete from passkeys where account_id = ? and id = ?").run(accountId, id);
  }

  /* ----- API keys ----- */

  createApiKey(k: { name: string; keyHash: string; hint: string; sandboxId: string | null; createdBy: string | null }): ApiKeyRow {
    const id = makeId("key", 10);
    this.db.prepare("insert into api_keys(id,name,key_hash,hint,sandbox_id,created_by,created_at,last_used_at) values(?,?,?,?,?,?,?,null)").run(id, k.name, k.keyHash, k.hint, k.sandboxId, k.createdBy, now());
    return this.getApiKey(id)!;
  }
  getApiKey(id: string): ApiKeyRow | null {
    const r = this.db.prepare("select * from api_keys where id = ?").get(id);
    return r ? apiKeyFrom(r) : null;
  }
  /** The key with this hash. A key whose sandbox was deleted went with it (on delete cascade). */
  findApiKey(keyHash: string): ApiKeyRow | null {
    const r = this.db.prepare("select * from api_keys where key_hash = ?").get(keyHash);
    return r ? apiKeyFrom(r) : null;
  }
  listApiKeys(): ApiKeyRow[] {
    return (this.db.prepare("select * from api_keys order by created_at desc, rowid desc").all() as any[]).map(apiKeyFrom);
  }
  countApiKeys(): number {
    return (this.db.prepare("select count(*) c from api_keys").get() as any).c;
  }
  touchApiKey(id: string, at: number) {
    this.db.prepare("update api_keys set last_used_at = ? where id = ?").run(at, id);
  }
  deleteApiKey(id: string): boolean {
    return this.db.prepare("delete from api_keys where id = ?").run(id).changes > 0;
  }
  /** The keys a person made, when they are removed: their access ends with them. */
  deleteApiKeysBy(createdBy: string): number {
    return this.db.prepare("delete from api_keys where created_by = ?").run(createdBy).changes;
  }

  /* ----- global settings ----- */

  meta(key: string): string | null {
    return getMeta(this.db, key);
  }
  setMeta(key: string, value: string) {
    setMeta(this.db, key, value);
  }
}
