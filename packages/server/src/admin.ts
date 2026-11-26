/**
 * Things the owner can do from a terminal on the machine that holds the data, with the server running or not.
 * They open the SQLite file directly, so they work when nobody can sign in.
 */
import fs from "node:fs";
import path from "node:path";
import { hashPassword, randomToken } from "./crypto.js";
import { openDb } from "./db.js";
import { Store } from "./store.js";

/** A refusal with a sentence fit to print. */
export class AdminError extends Error {}

export const MIN_PASSWORD = 10;

export interface ResetPasswordOptions {
  /** The folder with lookalyke.db. Never ":memory:": there is nothing to open. */
  dataDir: string;
  email: string;
  /** Leave out to get a strong random one. */
  password?: string;
}

export interface ResetPasswordResult {
  email: string;
  name: string;
  password: string;
  /** True when we made the password up, so the caller must show it. */
  generated: boolean;
  sessionsEnded: number;
}

export function resetPassword(opts: ResetPasswordOptions): ResetPasswordResult {
  if (opts.dataDir === ":memory:") throw new AdminError("There is no data folder to open: nothing is saved with --memory.");
  const dataDir = path.resolve(opts.dataDir);
  if (!fs.existsSync(path.join(dataDir, "lookalyke.db"))) {
    throw new AdminError(`No Lookalyke data in ${dataDir}. Point at the folder with lookalyke.db using --data (or LOOKALYKE_DATA).`);
  }
  const email = opts.email.trim();
  if (!email) throw new AdminError("Say whose password: lookalyke reset-password <email>");
  if (opts.password !== undefined && opts.password.length < MIN_PASSWORD) throw new AdminError(`A password needs at least ${MIN_PASSWORD} characters.`);

  const db = openDb({ dataDir });
  try {
    const store = new Store(db);
    const account = store.getAccountByEmail(email);
    if (!account) {
      const n = store.countAccounts();
      throw new AdminError(n === 0 ? "There are no accounts yet. Visit the dashboard and create the owner account." : `No account for ${email}. ${n === 1 ? "There is one account" : `There are ${n} accounts`}; check the spelling.`);
    }
    const generated = opts.password === undefined;
    const password = opts.password ?? randomToken(18);
    const sessionsEnded = (db.prepare("select count(*) c from sessions where account_id = ?").get(account.id) as { c: number }).c;
    store.updateAccount(account.id, { passwordHash: hashPassword(password) });
    store.deleteSessionsFor(account.id);
    return { email: account.email, name: account.name, password, generated, sessionsEnded };
  } finally {
    db.close();
  }
}
