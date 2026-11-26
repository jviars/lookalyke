/** Session, sign-in, first run, invites to join, passkeys, and "your account". */
import type { Hono } from "hono";
import { VERSION } from "../version.js";
import { HttpError } from "../errors.js";
import { bodyOf, optBool, optStr, type Deps } from "./util.js";
import type { Caller } from "../auth.js";

/** What `GET /session` and every sign-in answer with: the Session plus what the dashboard needs to draw its first screen. */
export function sessionBody({ core, auth }: Deps, caller: Caller) {
  return {
    ...auth.session(caller),
    firstRun: caller.mode === "anonymous" && auth.firstRun(),
    requireSignIn: core.config.requireSignIn,
    version: VERSION,
    address: new URL(core.publicUrl).host,
    publicUrl: core.publicUrl,
  };
}

/** Routes anyone may call (before the sign-in check). */
export function mountPublicAuth(api: Hono, deps: Deps) {
  const { core, auth } = deps;

  api.get("/session", (c) => c.json(sessionBody(deps, auth.resolve(c))));

  api.post("/auth/first-run", async (c) => {
    const b = await bodyOf(c);
    const account = auth.firstRunAccount({ name: b.name, email: b.email, password: b.password });
    core.hub.changedAll("people");
    return c.json(sessionBody(deps, auth.startSession(c, account.id)));
  });

  api.post("/auth/sign-in", async (c) => {
    const b = await bodyOf(c);
    const account = auth.signIn(c, b.email, b.password);
    return c.json(sessionBody(deps, auth.startSession(c, account.id)));
  });

  // Signing out never fails: with a stale cookie it still clears it.
  api.post("/auth/sign-out", (c) => {
    auth.endSession(c);
    return c.json({ ok: true });
  });

  api.get("/auth/invite/:token", (c) => {
    const info = auth.inviteInfo(c.req.param("token"));
    if (!info) return c.json({ valid: false, error: "This invite link has been used or has run out. Ask for a new one." }, 404);
    return c.json({ valid: true, ...info });
  });

  api.post("/auth/invite/:token/accept", async (c) => {
    const b = await bodyOf(c);
    const account = auth.acceptInvite(c.req.param("token"), { name: b.name, email: b.email, password: b.password });
    core.hub.changedAll("people");
    return c.json(sessionBody(deps, auth.startSession(c, account.id)));
  });

  // Passkeys: the options never say which emails exist, so `email` is accepted and not needed.
  api.post("/auth/passkey/login/options", async (c) => {
    auth.throttleIp(c);
    await bodyOf(c);
    return c.json(await auth.passkeys.loginOptions(c));
  });

  api.post("/auth/passkey/login/verify", async (c) => {
    auth.throttleIp(c);
    const b = await bodyOf(c);
    if (!b.response || typeof b.response !== "object") throw new HttpError(400, "The passkey's answer is missing.");
    const accountId = await auth.passkeys.login(c, b.response as any);
    return c.json(sessionBody(deps, auth.startSession(c, accountId)));
  });
}

/** Routes for the signed-in person's own account (after the sign-in check). */
export function mountAccount(api: Hono, deps: Deps) {
  const { core, auth } = deps;
  const store = core.store;

  api.post("/account/passkeys/options", async (c) => {
    const person = auth.needPerson(c);
    return c.json(await auth.passkeys.registrationOptions(c, person));
  });

  api.post("/account/passkeys/verify", async (c) => {
    const person = auth.needPerson(c);
    const b = await bodyOf(c);
    if (!b.response || typeof b.response !== "object") throw new HttpError(400, "The passkey's answer is missing.");
    const label = optStr(b, "label", { max: 60 }) || "Passkey";
    return c.json(await auth.passkeys.register(c, person, b.response as any, label));
  });

  api.delete("/account/passkeys/:id", (c) => {
    const person = auth.needPerson(c);
    const mine = store.listPasskeys(person.id);
    if (!mine.some((p) => p.id === c.req.param("id"))) throw new HttpError(404, "You don't have a passkey like that.");
    if (!person.passwordHash && mine.length < 2) throw new HttpError(400, "That passkey is your only way to sign in. Set a password first.");
    store.removePasskey(person.id, c.req.param("id"));
    return c.json({ ok: true });
  });

  api.patch("/account", async (c) => {
    const person = auth.needPerson(c);
    const b = await bodyOf(c);
    const patch: { name?: string; email?: string } = {};
    const name = optStr(b, "name", { max: 80, label: "Your name" });
    if (name !== undefined) {
      if (!name) throw new HttpError(400, "Your name can't be empty.");
      patch.name = name;
    }
    if (b.email !== undefined) {
      patch.email = auth.checkEmail(b.email);
      const other = store.getAccountByEmail(patch.email);
      if (other && other.id !== person.id) throw new HttpError(409, "Someone else already uses that email.");
    }
    store.updateAccount(person.id, patch);
    core.hub.changedAll("people");
    return c.json(auth.person(store.getAccount(person.id)!));
  });

  api.post("/account/password", async (c) => {
    const person = auth.needPerson(c);
    const b = await bodyOf(c);
    auth.changePassword({ ...auth.resolve(c), person }, b.current, b.next);
    return c.json({ ok: true });
  });

  api.patch("/account/prefs", async (c) => {
    const caller = auth.resolve(c);
    const b = await bodyOf(c);
    const patch: { sidebarCollapsed?: boolean | null; lastSandbox?: string } = {};
    if (b.sidebarCollapsed === null) patch.sidebarCollapsed = null;
    else {
      const v = optBool(b, "sidebarCollapsed", "sidebarCollapsed");
      if (v !== undefined) patch.sidebarCollapsed = v;
    }
    const last = optStr(b, "lastSandbox", { max: 60 });
    if (last !== undefined) {
      if (!store.getSandbox(last)) throw new HttpError(404, `There's no sandbox called "${last}".`);
      patch.lastSandbox = last;
    }
    return c.json(auth.setPrefs(caller, patch));
  });
}
