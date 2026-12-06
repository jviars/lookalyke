/**
 * One SQLite file (or memory, for CI). Everything Lookalyke remembers lives here: accounts, sandboxes, each app's
 * records, the request log, webhook deliveries. better-sqlite3 to start, as the handoff says; the rest of the
 * code only sees this wrapper, so moving to node:sqlite later touches one file.
 */
import Database from "better-sqlite3";
import fs from "node:fs";
import path from "node:path";

export type Db = Database.Database;

const SCHEMA = `
create table if not exists meta (key text primary key, value text not null);

create table if not exists accounts (
  id text primary key,
  email text not null unique collate nocase,
  name text not null,
  password_hash text,
  owner integer not null default 0,
  prefs text not null default '{}',
  created_at integer not null,
  last_seen integer
);
create table if not exists sessions (
  id text primary key,
  account_id text not null references accounts(id) on delete cascade,
  token_hash text not null unique,
  created_at integer not null,
  expires_at integer not null
);
create table if not exists invites (
  id text primary key,
  token_hash text not null unique,
  created_by text,
  created_at integer not null,
  expires_at integer not null,
  used_by text
);
create table if not exists passkeys (
  id text primary key,
  account_id text not null references accounts(id) on delete cascade,
  credential_id text not null unique,
  public_key blob not null,
  counter integer not null default 0,
  transports text,
  label text not null,
  created_at integer not null
);

create table if not exists sandboxes (
  id text primary key,
  name text not null,
  secret_key text not null unique,
  public_key text not null unique,
  used_by text not null default 'this computer',
  empties integer not null default 0,
  active_seed text not null default 'empty',
  created_at integer not null,
  last_used integer
);
-- API keys for scripts and AI agents (lk_api_...). Only the SHA-256 of a key is kept; sandbox_id null means every sandbox.
create table if not exists api_keys (
  id text primary key,
  name text not null,
  key_hash text not null unique,
  hint text not null,
  sandbox_id text references sandboxes(id) on delete cascade,
  created_by text,
  created_at integer not null,
  last_used_at integer
);
create table if not exists sandbox_apps (
  sandbox_id text not null references sandboxes(id) on delete cascade,
  app_id text not null,
  enabled integer not null default 1,
  parts_off text not null default '[]',
  primary key (sandbox_id, app_id)
);
create table if not exists behavior (
  sandbox_id text not null references sandboxes(id) on delete cascade,
  key text not null,
  mode text not null default 'normal',
  delay_sec real not null default 3,
  error_status integer not null default 500,
  primary key (sandbox_id, key)
);
create table if not exists app_state (
  sandbox_id text not null references sandboxes(id) on delete cascade,
  app_id text not null,
  doc text not null,
  updated_at integer not null,
  primary key (sandbox_id, app_id)
);
create table if not exists webhook_config (
  sandbox_id text not null references sandboxes(id) on delete cascade,
  app_id text not null,
  target text,
  secret text not null,
  primary key (sandbox_id, app_id)
);
create table if not exists saved_seeds (
  id text primary key,
  name text not null,
  blurb text not null default '',
  data text not null,
  created_at integer not null,
  sandbox_id text
);

create table if not exists requests (
  id text primary key,
  sandbox_id text not null references sandboxes(id) on delete cascade,
  app_id text not null,
  part text,
  at integer not null,
  method text not null,
  path text not null,
  query text,
  status integer,
  took_ms integer not null default 0,
  sentence text not null,
  title text not null,
  attention integer not null default 0,
  action text,
  why text,
  idem text,
  from_addr text,
  req_body text,
  res_body text,
  tag text not null default 'other',
  refused integer not null default 0,
  status_text text,
  tone text not null default 'ok'
);
create index if not exists requests_sb_at on requests(sandbox_id, at desc);
create index if not exists requests_app on requests(sandbox_id, app_id, at desc);

create table if not exists deliveries (
  id text primary key,
  sandbox_id text not null references sandboxes(id) on delete cascade,
  app_id text not null,
  part text,
  request_id text,
  event text not null,
  url text not null,
  payload text not null,
  headers text not null default '{}',
  content_type text not null default 'application/json',
  state text not null default 'pending',
  attempts integer not null default 0,
  status_code integer,
  response_body text,
  error text,
  next_at integer,
  created_at integer not null,
  updated_at integer not null,
  took_ms integer,
  secret text,
  sentence text,
  via text
);
create index if not exists deliveries_sb on deliveries(sandbox_id, created_at desc);
create index if not exists deliveries_due on deliveries(state, next_at);
`;

export interface DbOptions {
  /** A folder, or ":memory:". */
  dataDir: string | ":memory:";
}

export function openDb({ dataDir }: DbOptions): Db {
  // Older Node 22 releases can crash when loading the SQLite prebuild on macOS ARM64.
  const [major = 0, minor = 0] = process.versions.node.split(".").map(Number);
  if (major < 22 || (major === 22 && minor < 14)) {
    throw new Error(`Lookalyke requires Node.js 22.14.0 or later. This process is running Node.js ${process.versions.node}.`);
  }
  let db: Db;
  if (dataDir === ":memory:") {
    db = new Database(":memory:");
  } else {
    fs.mkdirSync(dataDir, { recursive: true });
    db = new Database(path.join(dataDir, "lookalyke.db"));
    db.pragma("journal_mode = WAL");
  }
  db.pragma("foreign_keys = ON");
  db.pragma("synchronous = NORMAL");
  db.exec(SCHEMA);
  // Columns added after a table was first made: `create table if not exists` leaves an older table as it was.
  const cols = new Set((db.prepare("pragma table_info(deliveries)").all() as Array<{ name: string }>).map((c) => c.name));
  if (!cols.has("via")) db.exec("alter table deliveries add column via text");
  // Which sandbox a piece of starting data was saved from (null for ones saved before this was recorded).
  const seedCols = new Set((db.prepare("pragma table_info(saved_seeds)").all() as Array<{ name: string }>).map((c) => c.name));
  if (!seedCols.has("sandbox_id")) db.exec("alter table saved_seeds add column sandbox_id text");
  return db;
}

export const now = () => Date.now();

export function getMeta(db: Db, key: string): string | null {
  const row = db.prepare("select value from meta where key = ?").get(key) as { value: string } | undefined;
  return row?.value ?? null;
}
export function setMeta(db: Db, key: string, value: string) {
  db.prepare("insert into meta(key,value) values(?,?) on conflict(key) do update set value=excluded.value").run(key, value);
}
