import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { RunningServer } from "../src/index.js";
import { cookieLine, dash, SoftPasskey, withOwner, type Dash } from "./dash.js";

describe("passkeys", () => {
  let srv: RunningServer;
  let owner: Dash;
  let origin: string;
  beforeAll(async () => {
    ({ srv, owner } = await withOwner());
    origin = srv.url;
  });
  afterAll(() => srv.stop());

  const rpID = () => new URL(origin).hostname;

  it("registers a passkey, then signs in with it and nothing else", async () => {
    const key = new SoftPasskey(origin, rpID());
    const opts = await owner.post("/account/passkeys/options");
    expect(opts.status).toBe(200);
    expect(opts.body.rp).toMatchObject({ id: rpID(), name: "Lookalyke" });
    expect(opts.body.authenticatorSelection).toMatchObject({ residentKey: "required", userVerification: "required" });
    expect(cookieLine(opts, "lk_challenge")).toMatch(/HttpOnly/i);

    const added = await owner.post("/account/passkeys/verify", { response: key.register(opts.body), label: "Test laptop" });
    expect(added.status).toBe(200);
    expect(added.body).toMatchObject({ label: "Test laptop" });
    expect(typeof added.body.addedAt).toBe("number");
    expect((await owner.get("/session")).body.passkeys).toEqual([{ id: added.body.id, label: "Test laptop", addedAt: added.body.addedAt }]);

    // Signing in: the options never say whose passkey it should be.
    const anon = dash(srv, { origin });
    const login = await anon.post("/auth/passkey/login/options", { email: "alex@example.com" });
    expect(login.status).toBe(200);
    expect(login.body.rpId).toBe(rpID());
    expect(login.body.allowCredentials ?? []).toEqual([]);
    const ok = await anon.post("/auth/passkey/login/verify", { response: key.assert(login.body) });
    expect(ok.status).toBe(200);
    expect(ok.body.person.email).toBe("alex@example.com");
    expect(cookieLine(ok, "lk_session")).toMatch(/HttpOnly/i);
    expect((await anon.get("/bootstrap")).status).toBe(200);
    expect(srv.core.store.passkeyByCredential(Buffer.from(key.credentialId).toString("base64url"))!.counter).toBe(1);

    // A challenge works once.
    const replay = dash(srv, { origin });
    const again = await replay.post("/auth/passkey/login/options");
    expect((await replay.post("/auth/passkey/login/verify", { response: key.assert(again.body) })).status).toBe(200);
    expect((await replay.post("/auth/passkey/login/verify", { response: key.assert(again.body) })).status).toBe(400);
  });

  it("refuses a bad signature, a wrong origin and an unknown passkey", async () => {
    const key = new SoftPasskey(origin, rpID());
    const opts = await owner.post("/account/passkeys/options");
    await owner.post("/account/passkeys/verify", { response: key.register(opts.body), label: "Second" });

    const anon = dash(srv, { origin });
    let login = await anon.post("/auth/passkey/login/options");
    expect((await anon.post("/auth/passkey/login/verify", { response: key.assert(login.body, { tamper: true }) })).status).toBe(401);
    login = await anon.post("/auth/passkey/login/options");
    expect((await anon.post("/auth/passkey/login/verify", { response: key.assert(login.body, { origin: "https://evil.example" }) })).status).toBe(401);
    login = await anon.post("/auth/passkey/login/options");
    const stranger = new SoftPasskey(origin, rpID());
    expect((await anon.post("/auth/passkey/login/verify", { response: stranger.assert(login.body) })).status).toBe(401);
    // No challenge asked for at all.
    expect((await dash(srv, { origin }).post("/auth/passkey/login/verify", { response: key.assert({ challenge: "AAAA" }) })).status).toBe(400);
    expect((await dash(srv, { origin }).get("/bootstrap")).status).toBe(401);
  });

  it("refuses a registration made for a different challenge, and removes a passkey", async () => {
    const key = new SoftPasskey(origin, rpID());
    const opts = await owner.post("/account/passkeys/options");
    const bad = await owner.post("/account/passkeys/verify", { response: key.register({ challenge: "bm90LXRoZS1jaGFsbGVuZ2U" }), label: "x" });
    expect(bad.status).toBe(400);
    // The challenge is spent by a failed try, so start again.
    const opts2 = await owner.post("/account/passkeys/options");
    expect(opts2.body.challenge).not.toBe(opts.body.challenge);
    const good = await owner.post("/account/passkeys/verify", { response: key.register(opts2.body), label: "Third" });
    expect(good.status).toBe(200);
    expect((await owner.del(`/account/passkeys/${good.body.id}`)).body).toEqual({ ok: true });
    expect((await owner.del(`/account/passkeys/${good.body.id}`)).status).toBe(404);
    // The same passkey cannot be added twice.
    const o3 = await owner.post("/account/passkeys/options");
    const dup = new SoftPasskey(origin, rpID());
    const first = await owner.post("/account/passkeys/verify", { response: dup.register(o3.body), label: "Dup" });
    expect(first.status).toBe(200);
    const o4 = await owner.post("/account/passkeys/options");
    expect((await owner.post("/account/passkeys/verify", { response: dup.register(o4.body), label: "Dup" })).status).toBe(409);
  });

  it("needs an account to add one", async () => {
    expect((await dash(srv, { origin }).post("/account/passkeys/options")).status).toBe(401);
    const admin = dash(srv, { token: srv.adminToken, origin });
    expect((await admin.post("/account/passkeys/options")).status).toBe(403);
  });
});

