import crypto from "node:crypto";
import { GoogleGenAI, Type } from "@google/genai";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { clientIdFor, partOf } from "../../src/apps/google/shared.js";
import { startTestServer } from "../helpers.js";
import type { RunningServer } from "../../src/index.js";

let srv: RunningServer;
const base = () => `${srv.url}/google`;
const key = () => srv.sandbox.secretKey;
const rows = () => srv.core.activity(srv.sandbox.id, { appId: "google" });
const latest = () => rows()[0]!;
const CLIENT = () => clientIdFor(srv.sandbox.publicKey);
const REDIRECT = "http://localhost:3000/api/auth/callback/google";

/** A call with the sandbox's secret key (or another credential) the way a Google client sends it. */
const call = (p: string, init: RequestInit & { json?: unknown; token?: string; headers?: Record<string, string> } = {}) => {
  const headers = new Headers(init.headers);
  if (!headers.has("authorization") && !headers.has("x-goog-api-key")) headers.set("authorization", `Bearer ${init.token ?? key()}`);
  if (init.json !== undefined) headers.set("content-type", "application/json");
  return fetch(`${base()}${p}`, { ...init, headers, body: init.json !== undefined ? JSON.stringify(init.json) : init.body });
};
const jsonOf = async (r: Response) => (await r.json()) as any;
const form = (o: Record<string, string>) => new URLSearchParams(o).toString();

/** Walk the browser part of sign-in (no key on any of it) and return the code the app is sent back with. */
async function authorize(o: { email?: string; scope?: string; offline?: boolean; state?: string; nonce?: string; challenge?: string; method?: string; other?: string } = {}) {
  const q = new URLSearchParams({ client_id: CLIENT(), redirect_uri: REDIRECT, response_type: "code", scope: o.scope ?? "openid email profile", state: o.state ?? "st-1", ...(o.offline ? { access_type: "offline" } : {}), ...(o.nonce ? { nonce: o.nonce } : {}), ...(o.challenge ? { code_challenge: o.challenge, code_challenge_method: o.method ?? "S256" } : {}) });
  const page = await fetch(`${base()}/o/oauth2/v2/auth?${q}`);
  expect(page.status).toBe(200);
  const decision = await fetch(`${base()}/o/oauth2/v2/auth/decision`, { method: "POST", redirect: "manual", headers: { "content-type": "application/x-www-form-urlencoded" }, body: form({ ...Object.fromEntries(q), user: o.email ?? "dana@example.com", other_email: o.other ?? "", decision: "allow" }) });
  expect(decision.status).toBe(302);
  const back = new URL(decision.headers.get("location")!);
  return { back, code: back.searchParams.get("code")!, state: back.searchParams.get("state") };
}
const exchange = (code: string, extra: Record<string, string> = {}) =>
  fetch(`${base()}/oauth2/token`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: form({ grant_type: "authorization_code", code, redirect_uri: REDIRECT, client_id: CLIENT(), client_secret: key(), ...extra }) });

async function signIn(o: Parameters<typeof authorize>[0] = {}) {
  const { code } = await authorize(o);
  const r = await exchange(code);
  expect(r.status).toBe(200);
  return (await jsonOf(r)) as { access_token: string; refresh_token?: string; id_token?: string; expires_in: number; scope: string; token_type: string };
}

beforeAll(async () => {
  srv = await startTestServer({ apps: ["google", "openai"] });
  srv.core.loadSeed(srv.sandbox.id, "busy-spring-week");
});
afterAll(() => srv.stop());

/* ------------------------------------------------------------------ */

describe("Google Sign-in", () => {
  it("shows our own page, plainly labelled as fake, with the test users and the permissions in plain words", async () => {
    const q = new URLSearchParams({ client_id: CLIENT(), redirect_uri: REDIRECT, response_type: "code", scope: "openid email https://www.googleapis.com/auth/calendar.readonly", state: "abc" });
    const r = await fetch(`${base()}/o/oauth2/v2/auth?${q}`);
    expect(r.status).toBe(200);
    expect(r.headers.get("content-type")).toContain("text/html");
    const html = await r.text();
    expect(html).toContain("Lookalyke \u00b7 fake Google sign-in");
    expect(html).toContain('<meta name="robots" content="noindex">');
    expect(html).toContain("prefers-color-scheme");
    expect(html).toContain("Dana Whitfield");
    expect(html).toContain("dana@example.com");
    expect(html).toContain("alex@example.com");
    expect(html).toContain("Use another email");
    expect(html).toContain("Confirm who is signing in");
    expect(html).toContain("Read calendars and events");
    expect(html).toContain(REDIRECT);
    // it does not imitate Google's page
    expect(html).not.toMatch(/Sign in with Google|gstatic|accounts\.google\.com\/signin/i);
    expect(latest().sentence).toBe("Showed the fake Google sign-in page for 3 permissions");
  });

  it("turns away a client id that is not this sandbox's, and a link with no redirect address", async () => {
    const bad = await fetch(`${base()}/o/oauth2/v2/auth?${new URLSearchParams({ client_id: "nope.apps.googleusercontent.com", redirect_uri: REDIRECT, response_type: "code", scope: "openid" })}`);
    expect(bad.status).toBe(401);
    expect(await bad.text()).toContain("invalid_client");
    const none = await fetch(`${base()}/o/oauth2/v2/auth?${new URLSearchParams({ client_id: CLIENT(), response_type: "code", scope: "openid" })}`);
    expect(none.status).toBe(400);
    expect(await none.text()).toContain("redirect_uri");
  });

  it("sends the browser back with code and state, then gives the app tokens (3599 s, no refresh token unless offline)", async () => {
    const { back, code, state } = await authorize({ state: "xyz" });
    expect(back.origin + back.pathname).toBe(REDIRECT);
    expect(state).toBe("xyz");
    expect(code).toMatch(/^4\/0A/);
    expect(back.searchParams.get("scope")).toBe("openid https://www.googleapis.com/auth/userinfo.email https://www.googleapis.com/auth/userinfo.profile");
    const r = await exchange(code);
    expect(r.status).toBe(200);
    expect(r.headers.get("cache-control")).toBe("no-store");
    const t = await jsonOf(r);
    expect(t).toMatchObject({ expires_in: 3599, token_type: "Bearer", scope: "openid https://www.googleapis.com/auth/userinfo.email https://www.googleapis.com/auth/userinfo.profile" });
    expect(t.access_token).toMatch(/^ya29\./);
    expect(t.access_token).toContain(`lkt_${srv.sandbox.id}_`); // carries the sandbox
    expect(t.refresh_token).toBeUndefined();
    expect(latest().sentence).toBe("Signed in dana@example.com with Google");
  });

  it("a code works once", async () => {
    const { code } = await authorize();
    expect((await exchange(code)).status).toBe(200);
    const again = await exchange(code);
    expect(again.status).toBe(400);
    expect(await jsonOf(again)).toMatchObject({ error: "invalid_grant" });
  });

  it("the id token is a real RS256 JWT, signed with the sandbox's key published at /oauth2/v3/certs", async () => {
    const t = await signIn({ nonce: "n-123" });
    const [h, p, s] = t.id_token!.split(".");
    const header = JSON.parse(Buffer.from(h!, "base64url").toString());
    const claims = JSON.parse(Buffer.from(p!, "base64url").toString());
    expect(header).toMatchObject({ alg: "RS256", typ: "JWT" });
    expect(claims).toMatchObject({ iss: "https://accounts.google.com", aud: CLIENT(), azp: CLIENT(), email: "dana@example.com", email_verified: true, name: "Dana Whitfield", given_name: "Dana", family_name: "Whitfield", nonce: "n-123" });
    expect(claims.sub).toMatch(/^\d{21}$/);
    expect(claims.picture).toContain("/google/photo/");
    expect(claims.exp - claims.iat).toBe(3600);

    const certs = await fetch(`${base()}/oauth2/v3/certs?client_id=${CLIENT()}`);
    expect(certs.status).toBe(200);
    const jwks = await jsonOf(certs);
    const jwk = jwks.keys.find((k: any) => k.kid === header.kid);
    expect(jwk).toMatchObject({ kty: "RSA", alg: "RS256", use: "sig" });
    const ok = crypto.verify("RSA-SHA256", Buffer.from(`${h}.${p}`), crypto.createPublicKey({ key: jwk, format: "jwk" }), Buffer.from(s!, "base64url"));
    expect(ok).toBe(true);
    // a keyless request for the keys falls back to the main sandbox
    expect((await fetch(`${base()}/oauth2/v3/certs`)).status).toBe(200);
  });

  it("gives a refresh token when the app asks for offline access, and a refresh makes a new access token", async () => {
    const t = await signIn({ offline: true });
    expect(t.refresh_token).toMatch(/^1\/\/0g/);
    const r = await fetch(`${base()}/oauth2/token`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: form({ grant_type: "refresh_token", refresh_token: t.refresh_token!, client_id: CLIENT(), client_secret: key() }) });
    expect(r.status).toBe(200);
    const fresh = await jsonOf(r);
    expect(fresh.access_token).not.toBe(t.access_token);
    expect(fresh).toMatchObject({ expires_in: 3599, token_type: "Bearer" });
    expect(fresh.refresh_token).toBeUndefined();
    expect(latest().sentence).toBe("Refreshed dana@example.com's Google access");
  });

  it("checks the client: a wrong secret and an unknown client are invalid_client; Basic client auth works too", async () => {
    const { code } = await authorize();
    const wrong = await fetch(`${base()}/oauth2/token`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: form({ grant_type: "authorization_code", code, redirect_uri: REDIRECT, client_id: CLIENT(), client_secret: "lk_secret_0000000000000000" }) });
    expect(wrong.status).toBe(401);
    expect(await jsonOf(wrong)).toMatchObject({ error: "invalid_client" });
    const unknown = await fetch(`${base()}/oauth2/token`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: form({ grant_type: "authorization_code", code, client_id: "other.apps.googleusercontent.com", client_secret: key() }) });
    expect(unknown.status).toBe(401);
    // the code was not spent by the refused attempts
    const basic = await fetch(`${base()}/oauth2/token`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", authorization: `Basic ${Buffer.from(`${CLIENT()}:${key()}`).toString("base64")}` }, body: form({ grant_type: "authorization_code", code, redirect_uri: REDIRECT }) });
    expect(basic.status).toBe(200);
  });

  it("checks PKCE (S256) and the redirect address", async () => {
    const verifier = "a-long-random-verifier-0123456789-abcdefghijklmnopqrstuvwxyz";
    const challenge = crypto.createHash("sha256").update(verifier).digest("base64url");
    const { code } = await authorize({ challenge });
    expect(await jsonOf(await exchange(code, { code_verifier: "wrong" }))).toMatchObject({ error: "invalid_grant" });
    const { code: code2 } = await authorize({ challenge });
    expect((await exchange(code2, { code_verifier: verifier })).status).toBe(200);
    const { code: code3 } = await authorize();
    expect(await jsonOf(await exchange(code3, { redirect_uri: "http://localhost:9/else" }))).toMatchObject({ error: "redirect_uri_mismatch" });
  });

  it("Cancel sends error=access_denied with the state, exactly as Google does", async () => {
    const q = { client_id: CLIENT(), redirect_uri: REDIRECT, response_type: "code", scope: "openid", state: "keep-me" };
    const r = await fetch(`${base()}/o/oauth2/v2/auth/decision`, { method: "POST", redirect: "manual", headers: { "content-type": "application/x-www-form-urlencoded" }, body: form({ ...q, decision: "deny" }) });
    expect(r.status).toBe(302);
    const back = new URL(r.headers.get("location")!);
    expect(back.searchParams.get("error")).toBe("access_denied");
    expect(back.searchParams.get("state")).toBe("keep-me");
    expect(back.searchParams.get("code")).toBeNull();
  });

  it("answers userinfo for a token (Bearer or ?access_token=), limited by the scopes", async () => {
    const full = await signIn();
    const r = await fetch(`${base()}/userinfo`, { headers: { authorization: `Bearer ${full.access_token}` } });
    const oidc = await jsonOf(r);
    expect(oidc).toMatchObject({ email: "dana@example.com", email_verified: true, name: "Dana Whitfield", given_name: "Dana", family_name: "Whitfield" });
    // Google stopped sending `locale`; its discovery document no longer lists the claim.
    expect(oidc).not.toHaveProperty("locale");
    const viaQuery = await fetch(`${base()}/oauth2/v2/userinfo?access_token=${encodeURIComponent(full.access_token)}`);
    const legacy = await jsonOf(viaQuery);
    expect(legacy).toMatchObject({ email: "dana@example.com", verified_email: true });
    // The OAuth2 v2 API has its own names (`id`, `verified_email`), not the OpenID Connect claims.
    expect(legacy.id).toBe(oidc.sub);
    expect(legacy).not.toHaveProperty("sub");
    expect(legacy).not.toHaveProperty("email_verified");
    const idOnly = await signIn({ scope: "openid" });
    const slim = await jsonOf(await fetch(`${base()}/userinfo`, { headers: { authorization: `Bearer ${idOnly.access_token}` } }));
    expect(slim.sub).toMatch(/^\d{21}$/);
    expect(slim.email).toBeUndefined();
    expect(latest().sentence).toBe("Read dana@example.com's Google profile");
    const bad = await fetch(`${base()}/userinfo`, { headers: { authorization: "Bearer ya29.lkt_main_NotARealTokenAtAll1234567890" } });
    expect(bad.status).toBe(401);
    expect((await jsonOf(bad)).error.status).toBe("UNAUTHENTICATED");
  });

  it("lets another email sign in (a new test user), and tokeninfo and revoke work", async () => {
    const t = await signIn({ other: "Priya.Nair@Example.com", scope: "openid email" });
    const info = await jsonOf(await fetch(`${base()}/oauth2/v3/tokeninfo?access_token=${encodeURIComponent(t.access_token)}`));
    expect(info).toMatchObject({ email: "priya.nair@example.com", email_verified: "true" });
    const page = await (await fetch(`${base()}/o/oauth2/v2/auth?${new URLSearchParams({ client_id: CLIENT(), redirect_uri: REDIRECT, response_type: "code", scope: "openid" })}`)).text();
    expect(page).toContain("priya.nair@example.com"); // now one of the sandbox's test users
    const gone = await fetch(`${base()}/oauth2/revoke`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: form({ token: t.access_token }) });
    expect(gone.status).toBe(200);
    expect(latest().sentence).toBe("Revoked priya.nair@example.com's Google access");
    expect((await fetch(`${base()}/userinfo`, { headers: { authorization: `Bearer ${t.access_token}` } })).status).toBe(401);
  });

  it("needs no key on /revoke and /tokeninfo, and answers a token it doesn't know as Google does", async () => {
    const revoke = await fetch(`${base()}/revoke?${new URLSearchParams({ token: "1//0gNotOneOfOurs" })}`, { method: "POST" });
    expect(revoke.status).toBe(400);
    expect(await jsonOf(revoke)).toEqual({ error: "invalid_token", error_description: "Token expired or revoked" });
    const info = await fetch(`${base()}/tokeninfo?access_token=ya29.NotOneOfOurs`);
    expect(info.status).toBe(400);
    expect(await jsonOf(info)).toEqual({ error: "invalid_token", error_description: "Invalid Value" });
    const stale = await fetch(`${base()}/oauth2/v3/tokeninfo?access_token=ya29.lkt_main_NotARealTokenAtAll1234567890`);
    expect(await jsonOf(stale)).toEqual({ error: "invalid_token", error_description: "Invalid Value" });
  });

  it("answers Google's own /tokeninfo and /revoke, with the token in the query string as Crewtavo sends it", async () => {
    const t = await signIn({ scope: "openid email" });
    const info = await jsonOf(await fetch(`${base()}/tokeninfo?access_token=${encodeURIComponent(t.access_token)}`));
    expect(info).toMatchObject({ aud: CLIENT(), azp: CLIENT() });
    const gone = await fetch(`${base()}/revoke?${new URLSearchParams({ token: t.refresh_token ?? t.access_token })}`, { method: "POST" });
    expect(gone.status).toBe(200);
    expect((await fetch(`${base()}/userinfo`, { headers: { authorization: `Bearer ${t.access_token}` } })).status).toBe(401);
  });

  it("serves the discovery document, naming Google as the issuer and pointing at this sandbox", async () => {
    const d = await jsonOf(await fetch(`${base()}/.well-known/openid-configuration`));
    expect(d.issuer).toBe("https://accounts.google.com");
    expect(d.authorization_endpoint).toBe(`${base()}/o/oauth2/v2/auth`);
    expect(d.token_endpoint).toBe(`${base()}/oauth2/token`);
    expect(d.jwks_uri).toBe(`${base()}/oauth2/v3/certs`);
    expect(d.id_token_signing_alg_values_supported).toEqual(["RS256"]);
  });

  it("settings can list the redirect addresses; any other is Google's redirect_uri_mismatch", async () => {
    srv.core.withLk(srv.sandbox.id, "google", (lk) => {
      lk.settings.redirectUris = [REDIRECT];
    });
    const other = await fetch(`${base()}/o/oauth2/v2/auth?${new URLSearchParams({ client_id: CLIENT(), redirect_uri: "https://evil.example/cb", response_type: "code", scope: "openid" })}`);
    expect(other.status).toBe(400);
    expect(await other.text()).toContain("redirect_uri_mismatch");
    srv.core.withLk(srv.sandbox.id, "google", (lk) => {
      lk.settings.redirectUris = [];
    });
  });
});

/* ------------------------------------------------------------------ */

const monthWindow = () => {
  const d = new Date();
  return { timeMin: new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1)).toISOString(), timeMax: new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1)).toISOString() };
};

describe("Google Calendar", () => {
  it("reads the Office calendar: 14 events this month, with Google's list envelope", async () => {
    const r = await call(`/calendar/v3/calendars/primary/events?${new URLSearchParams({ ...monthWindow(), singleEvents: "true", orderBy: "startTime" })}`);
    expect(r.status).toBe(200);
    const b = await jsonOf(r);
    expect(b).toMatchObject({ kind: "calendar#events", summary: "Office", timeZone: "America/Vancouver", accessRole: "owner" });
    expect(b.items).toHaveLength(14);
    const names = b.items.map((e: any) => e.summary);
    expect(names).toContain("Estimate: Pine Court");
    expect(names).toContain("Crew meeting");
    // sorted by start time
    const starts = b.items.map((e: any) => Date.parse(e.start.dateTime));
    expect([...starts].sort((a, c) => a - c)).toEqual(starts);
    expect(b.items[0]).toMatchObject({ kind: "calendar#event", status: "confirmed", organizer: { self: true }, reminders: { useDefault: true } });
    expect(b.items[0].id).toMatch(/^[a-v0-9]{26}$/);
    expect(b.nextSyncToken).toBeTruthy();
    expect(latest().sentence).toBe("Read 14 events from the office calendar");
    expect(latest().part).toBe("calendar");
  });

  it("pages with maxResults and nextPageToken, and searches with q", async () => {
    const first = await jsonOf(await call(`/calendar/v3/calendars/primary/events?maxResults=5`));
    expect(first.items).toHaveLength(5);
    expect(first.nextPageToken).toBeTruthy();
    const seen = new Set(first.items.map((e: any) => e.id));
    let token = first.nextPageToken as string | undefined;
    let total = 5;
    while (token) {
      const page = await jsonOf(await call(`/calendar/v3/calendars/primary/events?maxResults=5&pageToken=${encodeURIComponent(token)}`));
      for (const e of page.items) expect(seen.has(e.id)).toBe(false);
      for (const e of page.items) seen.add(e.id);
      total += page.items.length;
      token = page.nextPageToken;
    }
    expect(total).toBe(14);
    const found = await jsonOf(await call(`/calendar/v3/calendars/primary/events?q=estimate`));
    expect(found.items.map((e: any) => e.summary).sort()).toEqual(["Estimate: 14 Orchard Lane", "Estimate: Maple Ridge HOA fence", "Estimate: Pine Court"]);
    expect(latest().sentence).toBe("Searched the office calendar for \u201cestimate\u201d and found 3 events");
  });

  it("adds, reads, changes and removes an event", async () => {
    const made = await call("/calendar/v3/calendars/primary/events", { method: "POST", json: { summary: "Estimate: Cedar Row", location: "8 Cedar Row", start: { dateTime: "2099-03-04T10:00:00-08:00", timeZone: "America/Vancouver" }, end: { dateTime: "2099-03-04T11:30:00-08:00" }, attendees: [{ email: "priya.nair@example.com" }] } });
    expect(made.status).toBe(200);
    const ev = await jsonOf(made);
    expect(ev).toMatchObject({ kind: "calendar#event", summary: "Estimate: Cedar Row", status: "confirmed", sequence: 0, start: { dateTime: "2099-03-04T10:00:00-08:00" } });
    expect(ev.id).toMatch(/^[a-v0-9]{26}$/);
    expect(ev.attendees[0]).toMatchObject({ email: "priya.nair@example.com", responseStatus: "needsAction" });
    expect(latest().sentence).toBe("Added \u201cEstimate: Cedar Row\u201d to the office calendar");

    const got = await jsonOf(await call(`/calendar/v3/calendars/primary/events/${ev.id}`));
    expect(got.summary).toBe("Estimate: Cedar Row");
    expect(latest().sentence).toBe("Read \u201cEstimate: Cedar Row\u201d on the office calendar");

    const patched = await jsonOf(await call(`/calendar/v3/calendars/primary/events/${ev.id}`, { method: "PATCH", json: { summary: "Estimate: Cedar Row (moved)", location: null } }));
    expect(patched).toMatchObject({ summary: "Estimate: Cedar Row (moved)", sequence: 1 });
    expect(patched.location).toBeUndefined();
    expect(patched.start.dateTime).toBe("2099-03-04T10:00:00-08:00"); // untouched
    const put = await jsonOf(await call(`/calendar/v3/calendars/primary/events/${ev.id}`, { method: "PUT", json: { summary: "Replaced", start: { dateTime: "2099-03-05T09:00:00Z" }, end: { dateTime: "2099-03-05T10:00:00Z" } } }));
    expect(put.attendees).toBeUndefined();
    expect(put.sequence).toBe(2);

    const gone = await call(`/calendar/v3/calendars/primary/events/${ev.id}`, { method: "DELETE" });
    expect(gone.status).toBe(204);
    expect(latest().sentence).toBe("Removed \u201cReplaced\u201d from the office calendar");
    expect((await call(`/calendar/v3/calendars/primary/events/${ev.id}`, { method: "DELETE" })).status).toBe(410);
    const list = await jsonOf(await call(`/calendar/v3/calendars/primary/events?q=Replaced`));
    expect(list.items).toHaveLength(0);
  });

  it("answers with Google's error shape: missing times, a bad time range, an unknown event", async () => {
    const noEnd = await call("/calendar/v3/calendars/primary/events", { method: "POST", json: { summary: "x", start: { dateTime: "2099-01-01T10:00:00Z" } } });
    expect(noEnd.status).toBe(400);
    const e = (await jsonOf(noEnd)).error;
    expect(e).toMatchObject({ code: 400, message: "Missing end time.", status: "INVALID_ARGUMENT" });
    expect(e.errors[0]).toMatchObject({ domain: "global", reason: "required" });
    const empty = await call("/calendar/v3/calendars/primary/events", { method: "POST", json: { summary: "x", start: { dateTime: "2099-01-01T10:00:00Z" }, end: { dateTime: "2099-01-01T10:00:00Z" } } });
    expect((await jsonOf(empty)).error.message).toBe("The specified time range is empty.");
    const missing = await call("/calendar/v3/calendars/primary/events/doesnotexist");
    expect(missing.status).toBe(404);
    expect((await jsonOf(missing)).error).toMatchObject({ code: 404, message: "Not Found", status: "NOT_FOUND" });
    const badOrder = await call("/calendar/v3/calendars/primary/events?orderBy=startTime");
    expect(badOrder.status).toBe(400);
  });

  it("keeps a client-chosen event id, and refuses one that already exists", async () => {
    const body = { id: "abcde12345", summary: "Crew meeting", start: { date: "2099-02-02" }, end: { date: "2099-02-03" } };
    const a = await call("/calendar/v3/calendars/primary/events", { method: "POST", json: body });
    expect((await jsonOf(a)).id).toBe("abcde12345");
    const b = await call("/calendar/v3/calendars/primary/events", { method: "POST", json: body });
    expect(b.status).toBe(409);
    expect((await jsonOf(b)).error.errors[0].reason).toBe("duplicate");
    expect((await call("/calendar/v3/calendars/primary/events", { method: "POST", json: { ...body, id: "NOT-VALID!" } })).status).toBe(400);
    await call("/calendar/v3/calendars/primary/events/abcde12345", { method: "DELETE" });
  });

  it("creates a Google Meet link when asked, and lists calendars", async () => {
    const ev = await jsonOf(await call("/calendar/v3/calendars/primary/events?conferenceDataVersion=1", { method: "POST", json: { summary: "Call", start: { dateTime: "2099-05-01T10:00:00Z" }, end: { dateTime: "2099-05-01T10:30:00Z" }, conferenceData: { createRequest: { requestId: "req-1" } } } }));
    expect(ev.hangoutLink).toMatch(/^https:\/\/meet\.google\.com\/[a-z]{3}-[a-z]{4}-[a-z]{3}$/);
    expect(ev.conferenceData.createRequest.status.statusCode).toBe("success");
    await call(`/calendar/v3/calendars/primary/events/${ev.id}`, { method: "DELETE" });
    const cals = await jsonOf(await call("/calendar/v3/users/me/calendarList"));
    expect(cals.items[0]).toMatchObject({ kind: "calendar#calendarListEntry", id: "dana@example.com", summary: "Office", primary: true, accessRole: "owner" });
    expect(latest().sentence).toBe("Listed 1 calendar for dana@example.com");
  });

  it("answers free/busy with merged busy blocks, and syncs incrementally (a removed event comes back as cancelled)", async () => {
    const w = monthWindow();
    const fb = await jsonOf(await call("/calendar/v3/freeBusy", { method: "POST", json: { ...w, items: [{ id: "primary" }, { id: "nope@group.calendar.google.com" }] } }));
    expect(fb.kind).toBe("calendar#freeBusy");
    expect(fb.calendars.primary.busy.length).toBe(14);
    expect(fb.calendars["nope@group.calendar.google.com"].errors[0].reason).toBe("notFound");
    expect(latest().sentence).toBe("Checked when the office and primary calendars are busy (14 busy blocks)");

    const full = await jsonOf(await call("/calendar/v3/calendars/primary/events?maxResults=2500"));
    const token = full.nextSyncToken as string;
    await new Promise((r) => setTimeout(r, 5));
    const added = await jsonOf(await call("/calendar/v3/calendars/primary/events", { method: "POST", json: { summary: "Sync me", start: { dateTime: "2099-06-01T10:00:00Z" }, end: { dateTime: "2099-06-01T11:00:00Z" } } }));
    await call(`/calendar/v3/calendars/primary/events/${full.items[0].id}`, { method: "DELETE" });
    const inc = await jsonOf(await call(`/calendar/v3/calendars/primary/events?syncToken=${encodeURIComponent(token)}`));
    expect(inc.items.map((e: any) => e.id).sort()).toEqual([added.id, full.items[0].id].sort());
    expect(inc.items.find((e: any) => e.id === full.items[0].id)).toMatchObject({ status: "cancelled" });
    expect((await call(`/calendar/v3/calendars/primary/events?syncToken=garbage-token`)).status).toBe(410);
    await call(`/calendar/v3/calendars/primary/events/${added.id}`, { method: "DELETE" });
  });

  it("an access token carries only what the person allowed: read-only cannot add events, calendar can", async () => {
    const ro = await signIn({ scope: "openid email https://www.googleapis.com/auth/calendar.readonly" });
    const read = await call("/calendar/v3/calendars/primary/events?maxResults=1", { token: ro.access_token });
    expect(read.status).toBe(200);
    const write = await call("/calendar/v3/calendars/primary/events", { method: "POST", token: ro.access_token, json: { summary: "no", start: { dateTime: "2099-01-01T10:00:00Z" }, end: { dateTime: "2099-01-01T11:00:00Z" } } });
    expect(write.status).toBe(403);
    const err = (await jsonOf(write)).error;
    expect(err).toMatchObject({ code: 403, status: "PERMISSION_DENIED", message: "Request had insufficient authentication scopes." });
    expect(err.details[0].reason).toBe("ACCESS_TOKEN_SCOPE_INSUFFICIENT");
    expect(latest().attention).toBe(true);
    const full = await signIn({ scope: "openid https://www.googleapis.com/auth/calendar" });
    const ok = await call("/calendar/v3/calendars/primary/events", { method: "POST", token: full.access_token, json: { summary: "yes", start: { dateTime: "2099-01-01T10:00:00Z" }, end: { dateTime: "2099-01-01T11:00:00Z" } } });
    expect(ok.status).toBe(200);
    await call(`/calendar/v3/calendars/primary/events/${(await jsonOf(ok)).id}`, { method: "DELETE" });
    // a token that signed in only for the profile cannot read the calendar at all
    const profileOnly = await signIn({ scope: "openid email profile" });
    expect((await call("/calendar/v3/users/me/calendarList", { token: profileOnly.access_token })).status).toBe(403);
  });

  it("refuses a bad or revoked token in Google's UNAUTHENTICATED shape; the key on its own acts as the default user", async () => {
    const bad = await call("/calendar/v3/users/me/calendarList", { token: "ya29.lkt_main_NotARealTokenAtAll1234567890" });
    expect(bad.status).toBe(401);
    expect((await jsonOf(bad)).error).toMatchObject({ code: 401, status: "UNAUTHENTICATED" });
    const t = await signIn({ scope: "openid https://www.googleapis.com/auth/calendar.readonly", offline: true });
    await fetch(`${base()}/oauth2/revoke`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: form({ token: t.refresh_token! }) });
    expect((await call("/calendar/v3/users/me/calendarList", { token: t.access_token })).status).toBe(401);
    // x-goog-api-key and ?key= carry the secret key too
    expect((await fetch(`${base()}/calendar/v3/users/me/calendarList`, { headers: { "x-goog-api-key": key() } })).status).toBe(200);
    expect((await fetch(`${base()}/calendar/v3/users/me/calendarList?key=${key()}`)).status).toBe(200);
    // the public key is not for Calendar
    expect((await call("/calendar/v3/users/me/calendarList", { token: srv.sandbox.publicKey })).status).toBe(403);
  });
});

/* ------------------------------------------------------------------ */

const FOLDER = "application/vnd.google-apps.folder";
const multipart = (meta: object, data: string | Buffer, type = "text/plain") => {
  const b = "lkboundary123";
  const body = Buffer.concat([Buffer.from(`--${b}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(meta)}\r\n--${b}\r\nContent-Type: ${type}\r\n\r\n`), Buffer.from(data), Buffer.from(`\r\n--${b}--`)]);
  return { body, headers: { "content-type": `multipart/related; boundary=${b}` } };
};

describe("Google Drive", () => {
  it("lists My Drive: folders Docs, Estimates and Photos, and by default only kind, id, name and mimeType (as Drive does)", async () => {
    const all = await jsonOf(await call("/drive/v3/files"));
    expect(all).toMatchObject({ kind: "drive#fileList", incompleteSearch: false });
    expect(all.files).toHaveLength(9);
    expect(Object.keys(all.files[0]).sort()).toEqual(["id", "kind", "mimeType", "name"]);
    expect(latest().sentence).toBe("Listed 9 files in Drive");
    expect(latest().part).toBe("drive");
    const folders = await jsonOf(await call(`/drive/v3/files?${new URLSearchParams({ q: `mimeType = '${FOLDER}' and trashed = false`, orderBy: "name" })}`));
    expect(folders.files.map((f: any) => f.name)).toEqual(["Docs", "Estimates", "Photos"]);
    for (const f of folders.files) expect(f.id).toMatch(/^1[A-Za-z0-9_-]{32}$/);
  });

  it("answers `fields`, q with parents / name / or / not, pageSize and pageToken", async () => {
    const root = await jsonOf(await call(`/drive/v3/files?${new URLSearchParams({ q: "'root' in parents", fields: "files(id,name,mimeType,parents)" })}`));
    expect(root.files).toHaveLength(3);
    expect(Object.keys(root.files[0]).sort()).toEqual(["id", "mimeType", "name", "parents"]);
    const est = root.files.find((f: any) => f.name === "Estimates");
    const inside = await jsonOf(await call(`/drive/v3/files?${new URLSearchParams({ q: `'${est.id}' in parents`, fields: "files(name)", orderBy: "name" })}`));
    expect(inside.files).toEqual([{ name: "Estimate - 14 Orchard Lane.pdf" }, { name: "Estimate - Pine Court.pdf" }]);
    expect(latest().sentence).toBe("Listed 2 files in the Estimates folder on Drive");
    const text = await jsonOf(await call(`/drive/v3/files?${new URLSearchParams({ q: "name contains 'orchard' and not mimeType = 'image/jpeg'", fields: "files(name)" })}`));
    expect(text.files).toEqual([{ name: "Estimate - 14 Orchard Lane.pdf" }]);
    expect(latest().sentence).toBe("Searched Drive for \u201corchard\u201d and found 1 file");
    const either = await jsonOf(await call(`/drive/v3/files?${new URLSearchParams({ q: "name = 'Docs' or name = 'Photos'", fields: "files(name)", orderBy: "name" })}`));
    expect(either.files).toEqual([{ name: "Docs" }, { name: "Photos" }]);
    const p1 = await jsonOf(await call("/drive/v3/files?pageSize=4&fields=nextPageToken,files(id)"));
    expect(p1.files).toHaveLength(4);
    const p2 = await jsonOf(await call(`/drive/v3/files?pageSize=4&pageToken=${encodeURIComponent(p1.nextPageToken)}&fields=nextPageToken,files(id)`));
    const p3 = await jsonOf(await call(`/drive/v3/files?pageSize=4&pageToken=${encodeURIComponent(p2.nextPageToken)}&fields=nextPageToken,files(id)`));
    expect(p1.files.length + p2.files.length + p3.files.length).toBe(9);
    expect(p3.nextPageToken).toBeUndefined();
    expect((await call("/drive/v3/files?q=this%20is%20not%20valid")).status).toBe(400);
  });

  it("creates a folder, uploads a file (multipart), downloads it back, and describes each step", async () => {
    const folder = await jsonOf(await call("/drive/v3/files?fields=id,name,mimeType,parents", { method: "POST", json: { name: "Receipts", mimeType: FOLDER } }));
    expect(folder).toMatchObject({ name: "Receipts", mimeType: FOLDER });
    expect(folder.parents).toHaveLength(1);
    expect(latest().sentence).toBe("Created the folder \u201cReceipts\u201d in Drive");
    const up = multipart({ name: "March receipt.txt", parents: [folder.id] }, "Total: $1,240.00\n");
    const made = await jsonOf(await call("/upload/drive/v3/files?uploadType=multipart&fields=id,name,mimeType,size,parents,md5Checksum", { method: "POST", body: up.body, headers: up.headers }));
    expect(made).toMatchObject({ name: "March receipt.txt", mimeType: "text/plain", size: "17", parents: [folder.id] });
    expect(made.md5Checksum).toBe(crypto.createHash("md5").update("Total: $1,240.00\n").digest("hex"));
    expect(latest().sentence).toBe("Uploaded \u201cMarch receipt.txt\u201d to Drive");
    const dl = await call(`/drive/v3/files/${made.id}?alt=media`);
    expect(dl.status).toBe(200);
    expect(dl.headers.get("content-type")).toBe("text/plain");
    expect(await dl.text()).toBe("Total: $1,240.00\n");
    expect(latest().sentence).toBe("Downloaded \u201cMarch receipt.txt\u201d from Drive");
    // a folder cannot be downloaded
    const notFile = await call(`/drive/v3/files/${folder.id}?alt=media`);
    expect(notFile.status).toBe(403);
    expect((await jsonOf(notFile)).error.errors[0].reason).toBe("fileNotDownloadable");
  });

  it("uploads binary data byte for byte, as media and as a resumable upload (one chunk and several)", async () => {
    const bytes = Buffer.from(Array.from({ length: 300 }, (_, i) => (i * 7) % 256));
    const media = await jsonOf(await call("/upload/drive/v3/files?uploadType=media&fields=id,size,mimeType", { method: "POST", body: bytes, headers: { "content-type": "application/octet-stream" } }));
    expect(media).toMatchObject({ size: "300", mimeType: "application/octet-stream" });
    expect(Buffer.from(await (await call(`/drive/v3/files/${media.id}?alt=media`)).arrayBuffer())).toEqual(bytes);

    const start = await call("/upload/drive/v3/files?uploadType=resumable", { method: "POST", json: { name: "photo.bin", mimeType: "application/octet-stream" } });
    expect(start.status).toBe(200);
    const session = start.headers.get("location")!;
    expect(session).toContain(`${base()}/upload/drive/v3/files?uploadType=resumable&upload_id=`);
    const put = await fetch(session, { method: "PUT", headers: { authorization: `Bearer ${key()}`, "content-type": "application/octet-stream" }, body: bytes });
    const made = await jsonOf(put);
    expect(made).toMatchObject({ name: "photo.bin", kind: "drive#file" });

    const s2 = (await call("/upload/drive/v3/files?uploadType=resumable", { method: "POST", json: { name: "chunked.bin" } })).headers.get("location")!;
    const first = await fetch(s2, { method: "PUT", headers: { authorization: `Bearer ${key()}`, "content-range": "bytes 0-149/300" }, body: bytes.subarray(0, 150) });
    expect(first.status).toBe(308);
    expect(first.headers.get("range")).toBe("bytes=0-149");
    const second = await fetch(s2, { method: "PUT", headers: { authorization: `Bearer ${key()}`, "content-range": "bytes 150-299/300" }, body: bytes.subarray(150) });
    const chunked = await jsonOf(second);
    expect(Buffer.from(await (await call(`/drive/v3/files/${chunked.id}?alt=media`)).arrayBuffer())).toEqual(bytes);
  });

  it("renames, moves, trashes, restores, copies and deletes", async () => {
    const list = await jsonOf(await call(`/drive/v3/files?${new URLSearchParams({ q: "name = 'Estimate - Pine Court.pdf'", fields: "files(id,parents)" })}`));
    const file = list.files[0];
    const docs = (await jsonOf(await call(`/drive/v3/files?${new URLSearchParams({ q: "name = 'Docs'", fields: "files(id)" })}`))).files[0];
    const renamed = await jsonOf(await call(`/drive/v3/files/${file.id}?fields=name,version`, { method: "PATCH", json: { name: "Pine Court estimate v2.pdf" } }));
    expect(renamed).toMatchObject({ name: "Pine Court estimate v2.pdf", version: "2" });
    expect(latest().sentence).toBe("Renamed \u201cEstimate - Pine Court.pdf\u201d to \u201cPine Court estimate v2.pdf\u201d in Drive");
    const moved = await jsonOf(await call(`/drive/v3/files/${file.id}?${new URLSearchParams({ addParents: docs.id, removeParents: file.parents[0], fields: "parents" })}`, { method: "PATCH", json: {} }));
    expect(moved.parents).toEqual([docs.id]);
    expect(latest().sentence).toBe("Moved \u201cPine Court estimate v2.pdf\u201d to another folder in Drive");
    await call(`/drive/v3/files/${file.id}`, { method: "PATCH", json: { trashed: true } });
    expect(latest().sentence).toBe("Moved \u201cPine Court estimate v2.pdf\u201d to the Drive trash");
    const visible = await jsonOf(await call(`/drive/v3/files?q=${encodeURIComponent("name contains 'v2'")}&fields=files(id)`));
    expect(visible.files).toEqual([]);
    const trashed = await jsonOf(await call(`/drive/v3/files?q=${encodeURIComponent("trashed = true")}&fields=files(id,trashed)`));
    expect(trashed.files).toEqual([{ id: file.id, trashed: true }]);
    await call(`/drive/v3/files/${file.id}`, { method: "PATCH", json: { trashed: false } });
    expect(latest().sentence).toBe("Restored \u201cPine Court estimate v2.pdf\u201d from the Drive trash");
    const copy = await jsonOf(await call(`/drive/v3/files/${file.id}/copy?fields=id,name`, { method: "POST", json: { name: "Copy for HOA.pdf" } }));
    expect(copy.name).toBe("Copy for HOA.pdf");
    const gone = await call(`/drive/v3/files/${copy.id}`, { method: "DELETE" });
    expect(gone.status).toBe(204);
    expect(latest().sentence).toBe("Deleted \u201cCopy for HOA.pdf\u201d from Drive");
    const missing = await call(`/drive/v3/files/${copy.id}`);
    expect(missing.status).toBe(404);
    expect((await jsonOf(missing)).error).toMatchObject({ code: 404, message: `File not found: ${copy.id}.`, status: "NOT_FOUND" });
  });

  it("exports a Google Sheet as CSV, reads the root and `about`, and keeps scopes: drive.readonly cannot upload", async () => {
    const sheet = (await jsonOf(await call(`/drive/v3/files?${new URLSearchParams({ q: "name = 'Pricing sheet'", fields: "files(id)" })}`))).files[0];
    const csv = await call(`/drive/v3/files/${sheet.id}/export?mimeType=text/csv`);
    expect(csv.status).toBe(200);
    expect(await csv.text()).toContain("Gutter cleaning");
    expect(latest().sentence).toBe("Exported \u201cPricing sheet\u201d from Drive as csv");
    expect((await call(`/drive/v3/files/${sheet.id}/export?mimeType=image/png`)).status).toBe(403);
    const root = await jsonOf(await call("/drive/v3/files/root?fields=id,name,mimeType"));
    expect(root).toMatchObject({ name: "My Drive", mimeType: FOLDER });
    expect((await call("/drive/v3/about")).status).toBe(400); // fields is required
    const about = await jsonOf(await call("/drive/v3/about?fields=user,storageQuota"));
    expect(about.user).toMatchObject({ emailAddress: "dana@example.com", displayName: "Dana Whitfield", me: true });
    expect(Number(about.storageQuota.usage)).toBeGreaterThan(0);

    const ro = await signIn({ scope: "openid https://www.googleapis.com/auth/drive.readonly" });
    expect((await call("/drive/v3/files?pageSize=1", { token: ro.access_token })).status).toBe(200);
    const denied = await call("/upload/drive/v3/files?uploadType=media", { method: "POST", token: ro.access_token, body: "x", headers: { "content-type": "text/plain" } });
    expect(denied.status).toBe(403);
  });

  it("shares a file with a permission", async () => {
    const f = (await jsonOf(await call(`/drive/v3/files?${new URLSearchParams({ q: "name = 'Crew handbook.pdf'", fields: "files(id)" })}`))).files[0];
    const perm = await jsonOf(await call(`/drive/v3/files/${f.id}/permissions`, { method: "POST", json: { role: "reader", type: "user", emailAddress: "alex@example.com" } }));
    expect(perm).toMatchObject({ kind: "drive#permission", role: "reader", type: "user" });
    expect(latest().sentence).toBe("Shared \u201cCrew handbook.pdf\u201d on Drive");
    const listed = await jsonOf(await call(`/drive/v3/files/${f.id}/permissions`));
    expect(listed.permissions).toHaveLength(2);
    expect((await call(`/drive/v3/files/${f.id}/permissions/${perm.id}`, { method: "DELETE" })).status).toBe(204);
  });
});

/* ------------------------------------------------------------------ */

const rfc822 = (o: { to: string; subject: string; text: string; from?: string; bcc?: string }) => Buffer.from(`From: ${o.from ?? "dana@example.com"}\r\nTo: ${o.to}\r\n${o.bcc ? `Bcc: ${o.bcc}\r\n` : ""}Subject: ${o.subject}\r\nDate: Tue, 3 Mar 2099 10:00:00 +0000\r\nContent-Type: text/plain; charset=utf-8\r\n\r\n${o.text}`).toString("base64url");
const header = (m: any, name: string) => m.payload.headers.find((h: any) => h.name.toLowerCase() === name.toLowerCase())?.value;

describe("Google Gmail", () => {
  it("lists the inbox: 6 messages, newest first, as ids and thread ids", async () => {
    const r = await jsonOf(await call("/gmail/v1/users/me/messages?labelIds=INBOX"));
    expect(r.messages).toHaveLength(6);
    expect(r.resultSizeEstimate).toBe(6);
    expect(r.messages[0]).toEqual({ id: expect.stringMatching(/^[0-9a-f]{16}$/), threadId: expect.stringMatching(/^[0-9a-f]{16}$/) });
    expect(latest().sentence).toBe("Listed 6 messages in the Gmail inbox");
    expect(latest().part).toBe("gmail");
    const small = await jsonOf(await call("/gmail/v1/users/me/messages?maxResults=4"));
    expect(small.messages).toHaveLength(4);
    const rest = await jsonOf(await call(`/gmail/v1/users/me/messages?maxResults=4&pageToken=${encodeURIComponent(small.nextPageToken)}`));
    expect(rest.messages).toHaveLength(2);
    expect(rest.nextPageToken).toBeUndefined();
  });

  it("reads a message in full, with headers, a decoded body and Gmail's own shape", async () => {
    const found = await jsonOf(await call(`/gmail/v1/users/me/messages?q=${encodeURIComponent("subject:Invoice")}`));
    expect(found.messages).toHaveLength(1);
    expect(latest().sentence).toBe("Searched Gmail for \u201csubject:Invoice\u201d and found 1 message");
    const m = await jsonOf(await call(`/gmail/v1/users/me/messages/${found.messages[0].id}`));
    expect(m).toMatchObject({ id: found.messages[0].id, labelIds: expect.arrayContaining(["INBOX", "UNREAD"]), snippet: expect.stringContaining("Invoice 1043") });
    expect(header(m, "Subject")).toBe("Invoice 1043");
    expect(header(m, "From")).toBe("Maple Ridge HOA <billing@mapleridgehoa.example>");
    const body = Buffer.from(m.payload.body.data ?? m.payload.parts?.[0]?.body?.data, "base64url").toString("utf8");
    expect(body).toContain("$1,240.00");
    expect(latest().sentence).toBe("Read \u201cInvoice 1043\u201d in Gmail");
    const meta = await jsonOf(await call(`/gmail/v1/users/me/messages/${m.id}?format=metadata&metadataHeaders=Subject`));
    expect(meta.payload.headers).toEqual([{ name: "Subject", value: "Invoice 1043" }]);
    const gone = await call("/gmail/v1/users/me/messages/ffffffffffffffff");
    expect(gone.status).toBe(404);
    expect((await jsonOf(gone)).error).toMatchObject({ code: 404, status: "NOT_FOUND" });
  });

  it("marks read, archives and stars with modify; trash and untrash; the profile counts messages", async () => {
    const inbox = (await jsonOf(await call("/gmail/v1/users/me/messages?labelIds=INBOX&labelIds=UNREAD"))).messages as any[];
    const id = inbox[0].id;
    const mod = await jsonOf(await call(`/gmail/v1/users/me/messages/${id}/modify`, { method: "POST", json: { removeLabelIds: ["UNREAD"] } }));
    expect(mod.labelIds).not.toContain("UNREAD");
    expect(latest().sentence).toMatch(/^Marked \u201c.+\u201d as read in Gmail$/);
    await call(`/gmail/v1/users/me/messages/${id}/modify`, { method: "POST", json: { removeLabelIds: ["INBOX"], addLabelIds: ["STARRED"] } });
    expect(latest().sentence).toMatch(/^Starred /);
    const trashed = await call(`/gmail/v1/users/me/messages/${id}/trash`, { method: "POST" });
    expect(trashed.status).toBe(200);
    expect(latest().sentence).toMatch(/^Moved \u201c.+\u201d to the Gmail trash$/);
    await call(`/gmail/v1/users/me/messages/${id}/untrash`, { method: "POST" });
    const profile = await jsonOf(await call("/gmail/v1/users/me/profile"));
    expect(profile).toMatchObject({ emailAddress: "dana@example.com", messagesTotal: 6 });
    expect(profile.historyId).toBeTruthy();
    expect(latest().sentence).toBe("Read dana@example.com's Gmail profile");
    const bad = await call(`/gmail/v1/users/me/messages/${id}/modify`, { method: "POST", json: { addLabelIds: ["Label_does_not_exist"] } });
    expect(bad.status).toBe(400);
  });

  it("sends a message the way Gmail answers, and it lands in another test user's inbox", async () => {
    const sent = await call("/gmail/v1/users/me/messages/send", { method: "POST", json: { raw: rfc822({ to: "alex@example.com", subject: "Pine Court walkthrough", text: "Thursday at 2." }) } });
    expect(sent.status).toBe(200);
    const s = await jsonOf(sent);
    expect(s).toEqual({ id: expect.stringMatching(/^[0-9a-f]{16}$/), threadId: expect.any(String), labelIds: ["SENT"] });
    expect(latest().sentence).toBe("Sent \u201cPine Court walkthrough\u201d to alex@example.com from Gmail");
    const stored = await jsonOf(await call(`/gmail/v1/users/me/messages/${s.id}?format=minimal`));
    expect(stored.labelIds).toEqual(["SENT"]);
    // Alex signs in and finds it
    const alex = await signIn({ email: "alex@example.com", scope: "openid https://www.googleapis.com/auth/gmail.readonly" });
    const inbox = await jsonOf(await call("/gmail/v1/users/me/messages?q=walkthrough", { token: alex.access_token }));
    expect(inbox.messages).toHaveLength(1);
    const got = await jsonOf(await call(`/gmail/v1/users/me/messages/${inbox.messages[0].id}`, { token: alex.access_token }));
    expect(header(got, "Subject")).toBe("Pine Court walkthrough");
    expect(got.labelIds).toContain("INBOX");
    // Alex cannot send with a read-only token, and Dana's mail is not Alex's
    expect((await call("/gmail/v1/users/me/messages/send", { method: "POST", token: alex.access_token, json: { raw: rfc822({ to: "dana@example.com", subject: "x", text: "y" }) } })).status).toBe(403);
    const danaInbox = await jsonOf(await call("/gmail/v1/users/me/messages?labelIds=INBOX", { token: alex.access_token }));
    expect(danaInbox.messages.length).toBe(1);
  });

  it("refuses a message with no recipient or no raw, with Gmail's messages", async () => {
    const none = await call("/gmail/v1/users/me/messages/send", { method: "POST", json: { raw: Buffer.from("Subject: hi\r\n\r\nbody").toString("base64url") } });
    expect(none.status).toBe(400);
    expect((await jsonOf(none)).error.message).toBe("Recipient address required");
    const empty = await call("/gmail/v1/users/me/messages/send", { method: "POST", json: {} });
    expect(empty.status).toBe(400);
  });

  it("keeps threads, labels and drafts, and describes them", async () => {
    const threads = await jsonOf(await call("/gmail/v1/users/me/threads?maxResults=3"));
    expect(threads.threads.length).toBeGreaterThan(0);
    const t = await jsonOf(await call(`/gmail/v1/users/me/threads/${threads.threads[0].id}`));
    expect(t.messages.length).toBeGreaterThan(0);
    expect(latest().sentence).toMatch(/^Read the conversation \u201c.+\u201d \(\d+ messages?\) in Gmail$/);
    const label = await jsonOf(await call("/gmail/v1/users/me/labels", { method: "POST", json: { name: "Estimates", labelListVisibility: "labelShow", messageListVisibility: "show" } }));
    expect(label).toMatchObject({ name: "Estimates", type: "user" });
    expect(latest().sentence).toBe("Created the Gmail label \u201cEstimates\u201d");
    const labels = await jsonOf(await call("/gmail/v1/users/me/labels"));
    expect(labels.labels.map((l: any) => l.name)).toEqual(expect.arrayContaining(["INBOX", "SENT", "Estimates"]));
    const draft = await jsonOf(await call("/gmail/v1/users/me/drafts", { method: "POST", json: { message: { raw: rfc822({ to: "priya.nair@example.com", subject: "Your estimate", text: "Attached." }) } } }));
    expect(draft.id).toBeTruthy();
    expect(latest().sentence).toBe("Saved a draft \u201cYour estimate\u201d in Gmail");
    const list = await jsonOf(await call("/gmail/v1/users/me/drafts"));
    expect(list.drafts.length).toBe(1);
  });

  it("gmail.readonly can read but not change; a token cannot reach someone else's mailbox by name", async () => {
    const ro = await signIn({ scope: "openid https://www.googleapis.com/auth/gmail.readonly" });
    expect((await call("/gmail/v1/users/me/messages?maxResults=1", { token: ro.access_token })).status).toBe(200);
    const inbox = (await jsonOf(await call("/gmail/v1/users/me/messages?maxResults=1", { token: ro.access_token }))).messages;
    const mod = await call(`/gmail/v1/users/me/messages/${inbox[0].id}/modify`, { method: "POST", token: ro.access_token, json: { addLabelIds: ["STARRED"] } });
    expect(mod.status).toBe(403);
    const other = await call("/gmail/v1/users/alex@example.com/messages", { token: ro.access_token });
    expect(other.status).toBe(404);
  });
});

/* ------------------------------------------------------------------ */

const gemini = (opts: { apiKey?: string; apiVersion?: string } = {}) => new GoogleGenAI({ apiKey: opts.apiKey ?? key(), httpOptions: { baseUrl: base(), ...(opts.apiVersion ? { apiVersion: opts.apiVersion } : {}), retryOptions: { attempts: 1 } } as any });

/** Write a reply rule into the shared engine's saved records, the way ai.test.ts does. */
async function setRules(rules: unknown[]) {
  const sb = srv.core.store.getSandbox(srv.sandbox.id)!;
  const doc = srv.core.doc(sb, srv.core.apps.get("openai")!);
  const { seedFromConfig, aiPlugin } = await import("@emulators/ai");
  const { createServer } = await import("@emulators/core");
  const probe = createServer(aiPlugin, { baseUrl: "http://x" } as any);
  if (doc.state.emulate?.snapshot) probe.store.restore(doc.state.emulate.snapshot);
  seedFromConfig(probe.store, "http://x", { rules } as any);
  doc.state.emulate = { rev: `rules-${Date.now()}`, snapshot: probe.store.snapshot() };
  srv.core.persist(sb.id, "openai", doc);
}

describe("Google Gemini (through @google/genai)", () => {
  it("generates content: text, usage and a plain sentence for Activity", async () => {
    const ai = gemini();
    const r = await ai.models.generateContent({ model: "gemini-3.8-flash", contents: "Summarize this estimate: roof repair, $5,420" });
    expect(r.text).toContain("roof repair");
    expect(r.candidates?.[0]?.finishReason).toBe("STOP");
    expect(r.candidates?.[0]?.content?.role).toBe("model");
    expect(r.usageMetadata?.promptTokenCount).toBeGreaterThan(0);
    expect(r.usageMetadata?.totalTokenCount).toBe((r.usageMetadata?.promptTokenCount ?? 0) + (r.usageMetadata?.candidatesTokenCount ?? 0));
    expect(r.modelVersion).toBe("gemini-3.8-flash");
    const row = latest();
    expect(row.sentence).toMatch(/^Gemini answered in \d\.\d s$/);
    expect(row.title).toBe("Generate content");
    expect(row.tag).toBe("ai");
    expect(row.part).toBe("gemini");
    expect(row.path).toMatch(/^\/v1(beta)?\/models\/gemini-3\.8-flash:generateContent$/); // the SDK picks the API version
    expect(row.detail.sent).toContain("roof repair");
    expect(JSON.stringify(row)).not.toContain(key());
  });

  it("takes a system instruction and a conversation", async () => {
    const r = await gemini().models.generateContent({
      model: "gemini-3.8-flash",
      contents: [
        { role: "user", parts: [{ text: "My name is Dana." }] },
        { role: "model", parts: [{ text: "Nice to meet you, Dana." }] },
        { role: "user", parts: [{ text: "What is my name?" }] },
      ],
      config: { systemInstruction: "Answer in one line.", maxOutputTokens: 200 },
    });
    expect(r.text).toContain("What is my name?");
  });

  it("streams over server-sent events, and logs when the stream ends", async () => {
    const stream = await gemini().models.generateContentStream({ model: "gemini-3.8-flash", contents: "hello there from a crew chief" });
    let text = "";
    let last: any;
    for await (const chunk of stream) {
      text += chunk.text ?? "";
      last = chunk;
    }
    expect(text).toContain("hello there");
    expect(last.candidates[0].finishReason).toBe("STOP");
    expect(last.usageMetadata.totalTokenCount).toBeGreaterThan(0);
    const row = rows().find((r) => /streamed an answer/.test(r.sentence))!;
    expect(row.sentence).toMatch(/^Gemini streamed an answer in \d\.\d s$/);
    expect(row.path).toContain(":streamGenerateContent");
    expect(row.detail.answered).toContain("data:");
  });

  it("one reply rule drives OpenAI, Anthropic and Gemini: a tool call comes back as a functionCall", async () => {
    await setRules([{ id: "find", match: { textContains: "find the client", tool: "find_client", hasToolResult: false }, reply: [{ type: "tool_call", name: "find_client", arguments: { name: "Dana" } }] }]);
    const tools = [{ functionDeclarations: [{ name: "find_client", description: "Look up a client", parameters: { type: Type.OBJECT, properties: { name: { type: Type.STRING } }, required: ["name"] } }] }];
    const r = await gemini().models.generateContent({ model: "gemini-3.8-flash", contents: "please find the client", config: { tools } });
    // Gemini 3 and later give every functionCall an id, and the part a thoughtSignature to send back untouched
    expect(r.functionCalls).toEqual([{ id: expect.any(String), name: "find_client", args: { name: "Dana" } }]);
    const callId = r.functionCalls![0]!.id!;
    expect(callId).not.toBe("");
    const callPart = r.candidates![0]!.content!.parts![0]!;
    expect(Buffer.from(callPart.thoughtSignature!, "base64").toString()).toBe(`emulate:${callId}`);
    expect(r.candidates?.[0]?.finishReason).toBe("STOP");
    expect(latest().sentence).toMatch(/^Gemini answered in \d\.\d s and asked to run find_client$/);
    // the answer to the tool goes back as a functionResponse and the model finishes
    const done = await gemini().models.generateContent({
      model: "gemini-3.8-flash",
      contents: [
        { role: "user", parts: [{ text: "please find the client" }] },
        { role: "model", parts: [{ functionCall: { name: "find_client", args: { name: "Dana" } } }] },
        { role: "user", parts: [{ functionResponse: { name: "find_client", response: { id: 7 } } }] },
      ],
      config: { tools },
    });
    expect(done.text).toContain("find_client");
    expect(done.functionCalls).toBeUndefined();
    // with the id, as Google asks: the model's turn goes back as it came, and the functionResponse names the call
    const byId = await gemini().models.generateContent({
      model: "gemini-3.8-flash",
      contents: [{ role: "user", parts: [{ text: "please find the client" }] }, r.candidates![0]!.content!, { role: "user", parts: [{ functionResponse: { id: callId, name: "find_client", response: { id: 7 } } }] }],
      config: { tools },
    });
    expect(byId.text).toContain("find_client");
    expect(byId.functionCalls).toBeUndefined();
  });

  it("streams a function call with its id and thoughtSignature", async () => {
    await setRules([{ id: "find", match: { textContains: "find the client", tool: "find_client", hasToolResult: false }, reply: [{ type: "tool_call", name: "find_client", arguments: { name: "Dana" } }] }]);
    const tools = [{ functionDeclarations: [{ name: "find_client", description: "Look up a client", parameters: { type: Type.OBJECT, properties: { name: { type: Type.STRING } }, required: ["name"] } }] }];
    const stream = await gemini().models.generateContentStream({ model: "gemini-3.8-flash", contents: "please find the client", config: { tools } });
    const parts: any[] = [];
    for await (const chunk of stream) parts.push(...(chunk.candidates?.[0]?.content?.parts ?? []));
    const call = parts.find((p) => p.functionCall);
    expect(call.functionCall).toEqual({ id: expect.any(String), name: "find_client", args: { name: "Dana" } });
    expect(Buffer.from(call.thoughtSignature, "base64").toString()).toBe(`emulate:${call.functionCall.id}`);
  });

  it("returns JSON that fits a responseSchema", async () => {
    const r = await gemini().models.generateContent({
      model: "gemini-3.8-flash",
      contents: "total the estimate",
      config: { responseMimeType: "application/json", responseSchema: { type: Type.OBJECT, properties: { total: { type: Type.NUMBER }, client: { type: Type.STRING } }, required: ["total", "client"] } },
    });
    const parsed = JSON.parse(r.text!);
    expect(typeof parsed.total).toBe("number");
    expect(typeof parsed.client).toBe("string");
  });

  it("counts tokens, makes repeatable embeddings, and lists models", async () => {
    const ai = gemini();
    const c = await ai.models.countTokens({ model: "gemini-3.8-flash", contents: "How many tokens is this sentence?" });
    expect(c.totalTokens).toBeGreaterThan(3);
    expect(latest().sentence).toBe(`Gemini counted ${c.totalTokens} tokens for gemini-3.8-flash`);
    const e = await ai.models.embedContent({ model: "gemini-embedding-001", contents: ["roof repair", "gutter install"], config: { outputDimensionality: 16 } });
    expect(e.embeddings).toHaveLength(2);
    expect(e.embeddings![0]!.values).toHaveLength(16);
    const again = await ai.models.embedContent({ model: "gemini-embedding-001", contents: "roof repair", config: { outputDimensionality: 16 } });
    expect(again.embeddings![0]!.values).toEqual(e.embeddings![0]!.values);
    // gemini-embedding-2 is multimodal: the SDK sends a list as the parts of one content, so one vector comes back (3072 numbers by default)
    const multi = await ai.models.embedContent({ model: "gemini-embedding-2", contents: ["roof repair", "gutter install"] });
    expect(multi.embeddings).toHaveLength(1);
    expect(multi.embeddings![0]!.values).toHaveLength(3072);
    const norm = Math.sqrt(e.embeddings![0]!.values!.reduce((s, x) => s + x * x, 0));
    expect(norm).toBeCloseTo(1, 5);
    expect(latest().sentence).toMatch(/^Gemini turned 1 text into embeddings/);
    const models = await ai.models.list();
    const names: string[] = [];
    for await (const m of models) names.push(m.name!);
    // what Google serves today, and nothing it has shut down or is about to route elsewhere
    expect(names).toEqual(["gemini-4-carbon", "gemini-4-neon", "gemini-4-hydrogen", "gemini-4-argon", "gemini-3.8-flash", "gemini-3.6-flash", "gemini-3.5-flash-lite", "gemini-3.1-flash-lite", "gemini-2.5-flash-lite", "gemini-embedding-2", "gemini-embedding-001"].map((n) => `models/${n}`));
    const one = await ai.models.get({ model: "gemini-3.8-flash" });
    expect(one).toMatchObject({ name: "models/gemini-3.8-flash", displayName: "Gemini 3.8 Flash", inputTokenLimit: 1048576, outputTokenLimit: 65536, thinking: true });
    // only the methods this fake answers are advertised
    expect(one.supportedActions).toEqual(["generateContent", "countTokens"]);
    expect(latest().sentence).toBe("Read the Gemini model \u201cgemini-3.8-flash\u201d");
    expect((await ai.models.get({ model: "gemini-embedding-2" })).supportedActions).toEqual(["embedContent", "countTokens"]);
  });

  it("takes the key as ?key= too, refuses the public key and a wrong key", async () => {
    const body = JSON.stringify({ contents: [{ parts: [{ text: "hi" }] }] });
    const viaQuery = await fetch(`${base()}/v1beta/models/gemini-3.8-flash:generateContent?key=${key()}`, { method: "POST", headers: { "content-type": "application/json" }, body });
    expect(viaQuery.status).toBe(200);
    // the same call under the v1beta version the older SDKs use
    const beta = await gemini({ apiVersion: "v1beta" }).models.generateContent({ model: "gemini-3.8-flash", contents: "beta path" });
    expect(beta.text).toContain("beta path");
    expect(latest().path).toBe("/v1beta/models/gemini-3.8-flash:generateContent");
    const pub = await fetch(`${base()}/v1beta/models/gemini-3.8-flash:generateContent?key=${srv.sandbox.publicKey}`, { method: "POST", headers: { "content-type": "application/json" }, body });
    expect(pub.status).toBe(403);
    expect((await jsonOf(pub)).error).toMatchObject({ code: 403, status: "PERMISSION_DENIED" });
    const wrong = new GoogleGenAI({ apiKey: "nope", httpOptions: { baseUrl: base(), retryOptions: { attempts: 1 } } as any });
    await expect(wrong.models.generateContent({ model: "gemini-3.8-flash", contents: "hi" })).rejects.toMatchObject({ status: 400 });
  });

  it("answers an unknown field and a malformed body in Google's error shape", async () => {
    const r = await fetch(`${base()}/v1beta/models/gemini-3.8-flash:generateContent`, { method: "POST", headers: { "x-goog-api-key": key(), "content-type": "application/json" }, body: JSON.stringify({}) });
    expect(r.status).toBe(400);
    expect((await jsonOf(r)).error).toMatchObject({ code: 400, status: "INVALID_ARGUMENT" });
    const nope = await fetch(`${base()}/v1beta/models/not-a-model!:generateContent`, { method: "POST", headers: { "x-goog-api-key": key(), "content-type": "application/json" }, body: JSON.stringify({ contents: [] }) });
    expect(nope.status).toBe(404);
    expect(latest().sentence).toMatch(/^Gemini refused the request \(404\)/);
  });

  it("a rule that injects an error comes back as Google's error, and the SDK raises it", async () => {
    await setRules([{ id: "slow-down", match: { textContains: "trigger a rate limit" }, error: { status: 429, message: "Quota exceeded for this model" } }]);
    await expect(gemini().models.generateContent({ model: "gemini-3.8-flash", contents: "please trigger a rate limit" })).rejects.toMatchObject({ status: 429 });
    expect(latest().sentence).toMatch(/^Gemini refused the request \(429\)/);
  });
});

/* ------------------------------------------------------------------ */

const maps = (p: string, init: RequestInit & { json?: unknown; mask?: string; apiKey?: string } = {}) => {
  const headers = new Headers(init.headers);
  if (init.mask) headers.set("x-goog-fieldmask", init.mask);
  if (init.json !== undefined) headers.set("content-type", "application/json");
  const url = init.apiKey === undefined && !headers.has("x-goog-api-key") && !p.includes("key=") ? `${base()}${p}${p.includes("?") ? "&" : "?"}key=${key()}` : `${base()}${p}`;
  if (init.apiKey) headers.set("x-goog-api-key", init.apiKey);
  return fetch(url, { ...init, headers, body: init.json !== undefined ? JSON.stringify(init.json) : init.body });
};
const polyDecode = (s: string) => {
  const out: Array<[number, number]> = [];
  let i = 0;
  let lat = 0;
  let lng = 0;
  const next = () => {
    let r = 0;
    let sh = 0;
    let b: number;
    do {
      b = s.charCodeAt(i++) - 63;
      r |= (b & 0x1f) << sh;
      sh += 5;
    } while (b >= 0x20);
    return r & 1 ? ~(r >> 1) : r >> 1;
  };
  while (i < s.length) {
    lat += next();
    lng += next();
    out.push([lat / 1e5, lng / 1e5]);
  }
  return out;
};
const km = (a: [number, number], b: [number, number]) => {
  const rad = (x: number) => (x * Math.PI) / 180;
  const h = Math.sin(rad(b[0] - a[0]) / 2) ** 2 + Math.cos(rad(a[0])) * Math.cos(rad(b[0])) * Math.sin(rad(b[1] - a[1]) / 2) ** 2;
  return 2 * 6371.0088 * Math.asin(Math.sqrt(h));
};

describe("Google Maps", () => {
  it("geocodes a seeded address in Google's shape, and Activity names what it found", async () => {
    const r = await jsonOf(await maps(`/maps/api/geocode/json?address=${encodeURIComponent("14 Orchard Lane, Maple Ridge")}`));
    expect(r.status).toBe("OK");
    const hit = r.results[0];
    expect(hit.formatted_address).toBe("14 Orchard Lane, Maple Ridge, BC V2X 3H4, Canada");
    expect(hit.geometry.location).toEqual({ lat: 49.2194, lng: -122.5984 });
    expect(hit.geometry.location_type).toBe("ROOFTOP");
    expect(hit.geometry.viewport.northeast.lat).toBeGreaterThan(hit.geometry.location.lat);
    expect(hit.place_id).toMatch(/^ChIJ[A-Za-z0-9_-]{23}$/);
    expect(hit.types).toEqual(["street_address"]);
    expect(hit.address_components).toEqual(expect.arrayContaining([{ long_name: "14", short_name: "14", types: ["street_number"] }, { long_name: "Maple Ridge", short_name: "Maple Ridge", types: ["locality", "political"] }, { long_name: "Canada", short_name: "CA", types: ["country", "political"] }]));
    expect(latest().sentence).toBe("Found 14 Orchard Lane, Maple Ridge");
    expect(latest().part).toBe("maps");
    // the same place by another spelling
    const again = await jsonOf(await maps(`/maps/api/geocode/json?address=${encodeURIComponent("14 orchard ln maple ridge bc")}`));
    expect(again.results[0].place_id).toBe(hit.place_id);
  });

  it("makes up the same coordinates for any other address, every time, and echoes it back tidied", async () => {
    const q = "  742 evergreen terrace ,springfield, OR 97477 ";
    const a = await jsonOf(await maps(`/maps/api/geocode/json?address=${encodeURIComponent(q)}`));
    const b = await jsonOf(await maps(`/maps/api/geocode/json?address=${encodeURIComponent("742 Evergreen Terrace, Springfield, OR 97477")}`));
    expect(a.status).toBe("OK");
    expect(a.results[0].formatted_address).toBe("742 Evergreen Terrace, Springfield, OR 97477, United States");
    expect(a.results[0].geometry.location).toEqual(b.results[0].geometry.location);
    expect(a.results[0].place_id).toBe(b.results[0].place_id);
    const other = await jsonOf(await maps(`/maps/api/geocode/json?address=${encodeURIComponent("743 Evergreen Terrace, Springfield, OR 97477")}`));
    expect(other.results[0].geometry.location).not.toEqual(a.results[0].geometry.location);
    expect(a.results[0].address_components.find((c: any) => c.types.includes("postal_code")).long_name).toBe("97477");
  });

  it("answers ZERO_RESULTS, INVALID_REQUEST, and reverse geocodes (a seeded place, then any coordinates the same way twice)", async () => {
    const none = await jsonOf(await maps("/maps/api/geocode/json?address=zzzzzzzz"));
    expect(none).toEqual({ results: [], status: "ZERO_RESULTS" });
    expect(latest().sentence).toBe("Found nothing for \u201czzzzzzzz\u201d");
    const bad = await maps("/maps/api/geocode/json");
    expect(bad.status).toBe(200); // legacy services answer 200 with a status
    expect(await jsonOf(bad)).toMatchObject({ status: "INVALID_REQUEST", error_message: expect.stringContaining("address") });
    const rev = await jsonOf(await maps("/maps/api/geocode/json?latlng=49.2194,-122.5984"));
    expect(rev.status).toBe("OK");
    expect(rev.results[0].formatted_address).toBe("14 Orchard Lane, Maple Ridge, BC V2X 3H4, Canada");
    expect(rev.results.length).toBeGreaterThan(1);
    expect(latest().sentence).toBe("Looked up 49.2194, -122.5984: 14 Orchard Lane, Maple Ridge");
    const r1 = await jsonOf(await maps("/maps/api/geocode/json?latlng=49.3,-122.7"));
    const r2 = await jsonOf(await maps("/maps/api/geocode/json?latlng=49.3,-122.7"));
    expect(r1.results[0].formatted_address).toBe(r2.results[0].formatted_address);
    expect(await jsonOf(await maps("/maps/api/geocode/json?latlng=abc"))).toMatchObject({ status: "INVALID_REQUEST" });
    // forward then reverse comes back to the same address
    const fwd = await jsonOf(await maps(`/maps/api/geocode/json?address=${encodeURIComponent("55 Birch Way, Vancouver, BC")}`));
    const loc = fwd.results[0].geometry.location;
    const back = await jsonOf(await maps(`/maps/api/geocode/json?latlng=${loc.lat},${loc.lng}`));
    expect(back.results[0].formatted_address).toBe(fwd.results[0].formatted_address);
  });

  it("finds, searches and describes places (legacy Places)", async () => {
    const find = await jsonOf(await maps(`/maps/api/place/findplacefromtext/json?${new URLSearchParams({ input: "Pine Court Dental", inputtype: "textquery", fields: "name,place_id,geometry" })}`));
    expect(find.status).toBe("OK");
    expect(find.candidates[0]).toMatchObject({ name: "Pine Court Dental", place_id: expect.stringMatching(/^ChIJ/) });
    const text = await jsonOf(await maps(`/maps/api/place/textsearch/json?query=${encodeURIComponent("dentist in Maple Ridge")}`));
    expect(text.status).toBe("OK");
    expect(text.results).toHaveLength(1);
    expect(text.results[0]).toMatchObject({ name: "Pine Court Dental", business_status: "OPERATIONAL", rating: 4.8, user_ratings_total: 212, types: expect.arrayContaining(["dentist"]) });
    expect(text.html_attributions).toEqual([]);
    expect(latest().sentence).toBe("Searched places for \u201cdentist in Maple Ridge\u201d and found 1 place");
    const near = await jsonOf(await maps("/maps/api/place/nearbysearch/json?location=49.2194,-122.5984&radius=1500&type=bakery"));
    expect(near.results.map((p: any) => p.name)).toEqual(["Harbor Street Bakery"]);
    expect(near.results[0].vicinity).toBe("11590 Harbor Street, Maple Ridge");
    expect(latest().sentence).toBe("Found 1 place near 49.219, -122.598");
    const all = await jsonOf(await maps("/maps/api/place/nearbysearch/json?location=49.2194,-122.5984&rankby=distance"));
    expect(all.results.length).toBeGreaterThan(3);
    const details = await jsonOf(await maps(`/maps/api/place/details/json?place_id=${text.results[0].place_id}`));
    expect(details.result).toMatchObject({ name: "Pine Court Dental", formatted_phone_number: "(604) 555-0142", website: "https://pinecourtdental.example", utc_offset: -480 });
    expect(details.result.opening_hours.weekday_text[0]).toBe("Monday: 8:00 AM \u2013 5:00 PM");
    expect(details.result.address_components.length).toBeGreaterThan(3);
    expect(latest().sentence).toBe("Read the details for Pine Court Dental");
    const some = await jsonOf(await maps(`/maps/api/place/details/json?place_id=${text.results[0].place_id}&fields=name,rating`));
    expect(Object.keys(some.result).sort()).toEqual(["name", "rating"]);
    expect(await jsonOf(await maps("/maps/api/place/details/json?place_id=ChIJdoesnotexist000000000"))).toMatchObject({ status: "NOT_FOUND" });
    expect(await jsonOf(await maps("/maps/api/place/textsearch/json?query=submarine%20repair"))).toMatchObject({ status: "ZERO_RESULTS", results: [] });
  });

  it("autocompletes as you type", async () => {
    const r = await jsonOf(await maps("/maps/api/place/autocomplete/json?input=harbor"));
    expect(r.status).toBe("OK");
    expect(r.predictions[0]).toMatchObject({ description: expect.stringContaining("Harbor Street Bakery"), structured_formatting: { main_text: "Harbor Street Bakery" }, matched_substrings: [{ offset: 0, length: 6 }] });
    expect(r.predictions[0].place_id).toMatch(/^ChIJ/);
    expect(latest().sentence).toMatch(/^Suggested \d+ places? for \u201charbor\u201d$/);
  });

  it("Places (New): needs a field mask, honours it, and answers searchText, searchNearby, autocomplete and get", async () => {
    const noMask = await maps("/v1/places:searchText", { method: "POST", json: { textQuery: "bakery" } });
    expect(noMask.status).toBe(400);
    expect((await jsonOf(noMask)).error).toMatchObject({ code: 400, status: "INVALID_ARGUMENT" });
    const r = await jsonOf(await maps("/v1/places:searchText", { method: "POST", mask: "places.id,places.displayName,places.formattedAddress,places.location", json: { textQuery: "bakery in Maple Ridge" } }));
    expect(r.places).toHaveLength(1);
    expect(r.places[0]).toEqual({ id: expect.stringMatching(/^ChIJ/), displayName: { text: "Harbor Street Bakery", languageCode: "en" }, formattedAddress: "11590 Harbor Street, Maple Ridge, BC V2X 6C2, Canada", location: { latitude: 49.2162, longitude: -122.5927 } });
    expect(latest().sentence).toBe("Searched places for \u201cbakery in Maple Ridge\u201d and found 1 place");
    expect(await jsonOf(await maps("/v1/places:searchText", { method: "POST", mask: "places.id", json: { textQuery: "submarine repair" } }))).toEqual({});
    const near = await jsonOf(await maps("/v1/places:searchNearby", { method: "POST", mask: "places.displayName", json: { includedTypes: ["hardware_store"], maxResultCount: 5, locationRestriction: { circle: { center: { latitude: 49.22, longitude: -122.6 }, radius: 3000 } } } }));
    expect(near.places).toEqual([{ displayName: { text: "ABC Supply Haney Place", languageCode: "en" } }]);
    const one = await jsonOf(await maps(`/v1/places/${r.places[0].id}`, { mask: "id,displayName,rating,currentOpeningHours.weekdayDescriptions,priceLevel" }));
    expect(one).toMatchObject({ id: r.places[0].id, rating: 4.6, priceLevel: "PRICE_LEVEL_INEXPENSIVE" });
    expect(one.currentOpeningHours.weekdayDescriptions).toHaveLength(7);
    expect(latest().sentence).toBe("Read the details for Harbor Street Bakery");
    expect((await maps("/v1/places/ChIJnope", { mask: "id" })).status).toBe(404);
    const auto = await jsonOf(await maps("/v1/places:autocomplete", { method: "POST", json: { input: "pine" } }));
    expect(auto.suggestions[0].placePrediction).toMatchObject({ text: { text: expect.stringContaining("Pine Court Dental") }, structuredFormat: { mainText: { text: "Pine Court Dental" } } });
  });

  it("plans a route: distance is the straight line times 1.3, time at 45 km/h, a real encoded polyline, and steps", async () => {
    const r = await jsonOf(await maps(`/maps/api/directions/json?${new URLSearchParams({ origin: "14 Orchard Lane, Maple Ridge", destination: "Whonnock Lumber Yard, Maple Ridge", units: "imperial" })}`));
    expect(r.status).toBe("OK");
    expect(r.geocoded_waypoints).toHaveLength(2);
    const leg = r.routes[0].legs[0];
    const straight = km([49.2194, -122.5984], [49.2216, -122.4876]) * 1000;
    expect(leg.distance.value).toBe(Math.round(straight * 1.3));
    expect(leg.duration.value).toBe(Math.round((straight * 1.3) / 12.5));
    expect(leg.distance.text).toMatch(/^\d+\.\d mi$/);
    expect(leg.duration.text).toMatch(/^\d+ mins?$/);
    expect(leg.start_address).toBe("14 Orchard Lane, Maple Ridge, BC V2X 3H4, Canada");
    expect(leg.end_location).toEqual({ lat: 49.2216, lng: -122.4876 });
    expect(leg.steps.length).toBeGreaterThanOrEqual(3);
    expect(leg.steps.reduce((t: number, s: any) => t + s.distance.value, 0)).toBe(leg.distance.value);
    expect(leg.steps[0].html_instructions).toMatch(/^Head <b>\w+<\/b> on <b>/);
    expect(leg.steps.at(-1).html_instructions).toContain("Destination will be on the");
    const pts = polyDecode(r.routes[0].overview_polyline.points);
    expect(pts.length).toBeGreaterThan(2);
    expect(pts[0]![0]).toBeCloseTo(49.2194, 4);
    expect(pts.at(-1)![1]).toBeCloseTo(-122.4876, 4);
    expect(r.routes[0].bounds.northeast.lat).toBeGreaterThanOrEqual(r.routes[0].bounds.southwest.lat);
    const miles = (leg.distance.value / 1609.344).toFixed(1);
    expect(latest().sentence).toBe(`Planned a ${miles} mile drive in ${Math.max(1, Math.round(leg.duration.value / 60))} min`);
    // walking is slower than driving; alternatives add a route
    const walk = await jsonOf(await maps(`/maps/api/directions/json?${new URLSearchParams({ origin: "14 Orchard Lane, Maple Ridge", destination: "Harbor Street Bakery", mode: "walking", alternatives: "true" })}`));
    expect(walk.routes).toHaveLength(2);
    expect(walk.routes[0].legs[0].steps[0].travel_mode).toBe("WALKING");
    expect(latest().sentence).toMatch(/^Planned a [\d.]+ mile walk in \d+ min$/);
    expect(await jsonOf(await maps("/maps/api/directions/json?origin=a"))).toMatchObject({ status: "INVALID_REQUEST" });
    expect(await jsonOf(await maps("/maps/api/directions/json?origin=zzzzzzzz&destination=14%20Orchard%20Lane"))).toMatchObject({ status: "NOT_FOUND", routes: [] });
  });

  it("measures a distance matrix, and Routes API computeRoutes and computeRouteMatrix with their field masks", async () => {
    const m = await jsonOf(await maps(`/maps/api/distancematrix/json?${new URLSearchParams({ origins: "14 Orchard Lane, Maple Ridge|Harbor Street Bakery", destinations: "Pine Court Dental|ABC Supply Haney Place|zzzzzzzz" })}`));
    expect(m.status).toBe("OK");
    expect(m.rows).toHaveLength(2);
    expect(m.rows[0].elements).toHaveLength(3);
    expect(m.rows[0].elements[0]).toMatchObject({ status: "OK", distance: { value: expect.any(Number) }, duration: { value: expect.any(Number) } });
    expect(m.rows[0].elements[2]).toEqual({ status: "NOT_FOUND" });
    expect(m.origin_addresses[1]).toContain("Harbor Street");
    expect(latest().sentence).toMatch(/^Measured 6 trips between 2 starts and 3 destinations/);

    expect((await maps("/directions/v2:computeRoutes", { method: "POST", json: {} })).status).toBe(400);
    const routes = await jsonOf(await maps("/directions/v2:computeRoutes", { method: "POST", mask: "routes.duration,routes.distanceMeters,routes.polyline.encodedPolyline,routes.legs.steps.navigationInstruction", json: { origin: { address: "14 Orchard Lane, Maple Ridge" }, destination: { location: { latLng: { latitude: 49.2216, longitude: -122.4876 } } }, travelMode: "DRIVE" } }));
    const route = routes.routes[0];
    expect(Object.keys(route).sort()).toEqual(["distanceMeters", "duration", "legs", "polyline"]);
    expect(route.duration).toMatch(/^\d+s$/);
    expect(polyDecode(route.polyline.encodedPolyline).length).toBeGreaterThan(2);
    expect(route.legs[0].steps[0].navigationInstruction).toMatchObject({ maneuver: "DEPART", instructions: expect.stringMatching(/^Head \w+ on /) });
    const old = await jsonOf(await maps(`/maps/api/directions/json?${new URLSearchParams({ origin: "14 Orchard Lane, Maple Ridge", destination: "49.2216,-122.4876" })}`));
    expect(route.distanceMeters).toBe(old.routes[0].legs[0].distance.value);
    expect(latest().sentence).toMatch(/^Planned a [\d.]+ mile drive in \d+ min$/);
    const matrix = await jsonOf(await maps("/distancematrix/v2:computeRouteMatrix", { method: "POST", mask: "originIndex,destinationIndex,distanceMeters,duration,condition", json: { origins: [{ waypoint: { address: "14 Orchard Lane, Maple Ridge" } }], destinations: [{ waypoint: { address: "Pine Court Dental" } }, { waypoint: { address: "Harbor Street Bakery" } }], travelMode: "DRIVE" } }));
    expect(matrix).toHaveLength(2);
    expect(matrix[0]).toMatchObject({ originIndex: 0, destinationIndex: 0, condition: "ROUTE_EXISTS", distanceMeters: expect.any(Number) });
  });

  it("a public key works for Maps (even POST reads) but not for anything else; a bad key is REQUEST_DENIED over HTTP 200 on the legacy services", async () => {
    const pub = srv.sandbox.publicKey;
    const ok = await fetch(`${base()}/maps/api/geocode/json?address=14%20Orchard%20Lane&key=${pub}`);
    expect(ok.status).toBe(200);
    expect((await jsonOf(ok)).status).toBe("OK");
    const post = await fetch(`${base()}/v1/places:searchText`, { method: "POST", headers: { "x-goog-api-key": pub, "x-goog-fieldmask": "places.id", "content-type": "application/json" }, body: JSON.stringify({ textQuery: "bakery" }) });
    expect(post.status).toBe(200);
    expect(JSON.stringify(latest())).not.toContain(pub);
    expect((await fetch(`${base()}/calendar/v3/users/me/calendarList?key=${pub}`)).status).toBe(403);
    expect((await fetch(`${base()}/drive/v3/files?key=${pub}`)).status).toBe(403);

    const bad = await fetch(`${base()}/maps/api/geocode/json?address=x&key=AIza-nope`);
    expect(bad.status).toBe(200);
    expect(await jsonOf(bad)).toMatchObject({ status: "REQUEST_DENIED", results: [], error_message: expect.stringContaining("Invalid API key") });
    const dir = await jsonOf(await fetch(`${base()}/maps/api/directions/json?origin=a&destination=b&key=nope`));
    expect(dir).toMatchObject({ status: "REQUEST_DENIED", routes: [] });
    const none = await jsonOf(await fetch(`${base()}/maps/api/geocode/json?address=x`));
    expect(none).toMatchObject({ status: "REQUEST_DENIED", error_message: expect.stringContaining("No API key") });
    // the newer APIs use Google's error shape and a real status
    const newBad = await fetch(`${base()}/v1/places:searchText`, { method: "POST", headers: { "x-goog-api-key": "nope", "x-goog-fieldmask": "places.id", "content-type": "application/json" }, body: "{}" });
    expect(newBad.status).toBe(400);
    expect((await jsonOf(newBad)).error).toMatchObject({ code: 400, status: "INVALID_ARGUMENT", details: [expect.objectContaining({ reason: "API_KEY_INVALID" })] });
  });
});

/* ------------------------------------------------------------------ */

describe("Google as one app made of six parts", () => {
  it("says which part answers each path (the pipeline uses this for the on/off switch and Break things)", () => {
    const map: Record<string, string | undefined> = {
      "/o/oauth2/v2/auth": "signin",
      "/oauth2/token": "signin",
      "/oauth2/v4/token": "signin",
      "/token": "signin",
      "/userinfo": "signin",
      "/oauth2/v2/userinfo": "signin",
      "/oauth2/v3/certs": "signin",
      "/oauth2/revoke": "signin",
      "/revoke": "signin",
      "/tokeninfo": "signin",
      "/.well-known/openid-configuration": "signin",
      "/calendar/v3/calendars/primary/events": "calendar",
      "/drive/v3/files": "drive",
      "/upload/drive/v3/files": "drive",
      "/gmail/v1/users/me/messages": "gmail",
      "/upload/gmail/v1/users/me/messages/send": "gmail",
      "/v1beta/models/gemini-2.5-flash:generateContent": "gemini",
      "/v1/models/gemini-2.5-flash:streamGenerateContent": "gemini",
      "/v1alpha/models": "gemini",
      "/maps/api/geocode/json": "maps",
      "/v1/places:searchText": "maps",
      "/v1/places/ChIJabc": "maps",
      "/directions/v2:computeRoutes": "maps",
      "/distancematrix/v2:computeRouteMatrix": "maps",
      "/nothing": undefined,
    };
    for (const [path, part] of Object.entries(map)) expect([path, partOf(path)]).toEqual([path, part]);
  });

  it("Gemini and Maps do not take just any token-shaped string: it has to be one this sandbox issued, with a scope that fits", async () => {
    const body = JSON.stringify({ contents: [{ parts: [{ text: "hi" }] }] });
    const url = `${base()}/v1beta/models/gemini-2.5-flash:generateContent`;
    // Signed for this sandbox (so it gets past the key check), but never issued by Google here.
    const unknown = srv.core.withLk(srv.sandbox.id, "google", (lk) => lk.token("ya29."));
    const fake = await fetch(url, { method: "POST", headers: { authorization: `Bearer ${unknown}`, "content-type": "application/json" }, body });
    expect(fake.status).toBe(401);
    expect((await jsonOf(fake)).error.status).toBe("UNAUTHENTICATED");
    const profileOnly = await signIn({ scope: "openid email profile" });
    const denied = await fetch(url, { method: "POST", headers: { authorization: `Bearer ${profileOnly.access_token}`, "content-type": "application/json" }, body });
    expect(denied.status).toBe(403);
    const ok = await signIn({ scope: "openid https://www.googleapis.com/auth/generative-language.retriever" });
    const allowed = await fetch(url, { method: "POST", headers: { authorization: `Bearer ${ok.access_token}`, "content-type": "application/json" }, body });
    expect(allowed.status).toBe(200);
    const legacy = await jsonOf(await fetch(`${base()}/maps/api/geocode/json?address=14%20Orchard%20Lane`, { headers: { authorization: `Bearer ${unknown}` } }));
    expect(legacy.status).toBe("REQUEST_DENIED");
  });

  it("accepts the form emulate's own sign-in page posts (/auth/callback with an email) as Allow", async () => {
    const r = await fetch(`${base()}/o/oauth2/v2/auth/callback`, { method: "POST", redirect: "manual", headers: { "content-type": "application/x-www-form-urlencoded" }, body: form({ email: "alex@example.com", redirect_uri: REDIRECT, scope: "openid email", state: "s9", client_id: CLIENT() }) });
    expect(r.status).toBe(302);
    const back = new URL(r.headers.get("location")!);
    expect(back.searchParams.get("state")).toBe("s9");
    const t = await jsonOf(await exchange(back.searchParams.get("code")!));
    expect(JSON.parse(Buffer.from(t.id_token.split(".")[1], "base64url").toString()).email).toBe("alex@example.com");
  });

  it("each request is counted under its part, with a plain sentence", async () => {
    await call("/calendar/v3/users/me/calendarList");
    await call("/drive/v3/files?pageSize=1");
    await call("/gmail/v1/users/me/profile");
    await maps("/maps/api/geocode/json?address=14%20Orchard%20Lane");
    await gemini().models.countTokens({ model: "gemini-2.5-flash", contents: "x" });
    await fetch(`${base()}/.well-known/openid-configuration`);
    const parts = new Set(rows().map((r) => r.part));
    expect([...parts].sort()).toEqual(["calendar", "drive", "gemini", "gmail", "maps", "signin"]);
    for (const r of rows()) {
      expect(r.sentence.length).toBeGreaterThan(8);
      expect(r.sentence).not.toMatch(/^(GET|POST|PUT|PATCH|DELETE) \//); // every request has a real sentence, not the bare route
    }
    // The key never appears in a sentence, a body or an answer. (The pipeline logs a `?key=` query as sent; see the report.)
    expect(rows().filter((r) => JSON.stringify({ ...r, path: "" }).includes(key())).map((r) => r.sentence)).toEqual([]);
  });

  it("turning one part off answers 404 for that part only", async () => {
    srv.core.store.setPartsOff(srv.sandbox.id, "google", ["maps"]);
    const off = await maps("/maps/api/geocode/json?address=14%20Orchard%20Lane");
    expect(off.status).toBe(200); // the legacy Maps services say so in `status`
    expect(await jsonOf(off)).toMatchObject({ status: "REQUEST_DENIED", error_message: expect.stringContaining("Google Maps is turned off") });
    const newOff = await maps("/v1/places:searchText", { method: "POST", mask: "places.id", json: { textQuery: "bakery" } });
    expect(newOff.status).toBe(404);
    expect((await jsonOf(newOff)).error).toMatchObject({ code: 404, status: "NOT_FOUND", message: expect.stringContaining("Google Maps is turned off") });
    expect((await call("/calendar/v3/users/me/calendarList")).status).toBe(200);
    expect(rows().some((r) => r.part === "maps" && /turned off/.test(r.sentence))).toBe(true);
    srv.core.store.setPartsOff(srv.sandbox.id, "google", ["gemini", "signin"]);
    await expect(gemini().models.generateContent({ model: "gemini-2.5-flash", contents: "hi" })).rejects.toMatchObject({ status: 404 });
    const page = await fetch(`${base()}/o/oauth2/v2/auth?${new URLSearchParams({ client_id: CLIENT(), redirect_uri: REDIRECT, response_type: "code", scope: "openid" })}`);
    expect(page.status).toBe(404);
    expect((await call("/drive/v3/files?pageSize=1")).status).toBe(200);
    srv.core.store.setPartsOff(srv.sandbox.id, "google", []);
    expect((await maps("/maps/api/geocode/json?address=14%20Orchard%20Lane")).status).toBe(200);
  });

  it("Break things works per part: Errors on Calendar leaves Drive alone, and answers Google's error shape", async () => {
    srv.core.setBehavior(srv.sandbox.id, "google:calendar", { mode: "errors", errorStatus: 503 });
    const down = await call("/calendar/v3/users/me/calendarList");
    expect(down.status).toBe(503);
    expect((await jsonOf(down)).error).toMatchObject({ code: 503, status: "UNAVAILABLE" });
    expect((await call("/drive/v3/files?pageSize=1")).status).toBe(200);
    srv.core.setBehavior(srv.sandbox.id, "google:calendar", { mode: "errors", errorStatus: 429 });
    const limited = await call("/calendar/v3/users/me/calendarList");
    expect((await jsonOf(limited)).error).toMatchObject({ code: 429, status: "RESOURCE_EXHAUSTED" });
    srv.core.setBehavior(srv.sandbox.id, "google:calendar", { mode: "normal" });

    // Gemini: the SDK raises the right error
    srv.core.setBehavior(srv.sandbox.id, "google:gemini", { mode: "errors", errorStatus: 429 });
    await expect(gemini().models.generateContent({ model: "gemini-2.5-flash", contents: "hi" })).rejects.toMatchObject({ status: 429 });
    srv.core.setBehavior(srv.sandbox.id, "google:gemini", { mode: "normal" });

    // The legacy Maps services answer 200 with a status; Slow still waits
    srv.core.setBehavior(srv.sandbox.id, "google:maps", { mode: "errors", errorStatus: 429 });
    const over = await maps("/maps/api/geocode/json?address=14%20Orchard%20Lane");
    expect(over.status).toBe(200);
    expect(await jsonOf(over)).toMatchObject({ status: "OVER_QUERY_LIMIT" });
    srv.core.setBehavior(srv.sandbox.id, "google:maps", { mode: "slow", delaySec: 0.2 });
    const t = Date.now();
    expect((await jsonOf(await maps("/maps/api/geocode/json?address=14%20Orchard%20Lane"))).status).toBe("OK");
    expect(Date.now() - t).toBeGreaterThanOrEqual(190);
    srv.core.setBehavior(srv.sandbox.id, "google:maps", { mode: "normal" });
  });

  it("sandboxes are separate: another sandbox has its own users, tokens, calendar and OAuth client", async () => {
    const other = srv.core.createSandbox({ name: "other" });
    srv.core.store.setAppEnabled(other.id, "google", true);
    const k = other.secretKey;
    const list = await jsonOf(await fetch(`${base()}/calendar/v3/calendars/primary/events`, { headers: { authorization: `Bearer ${k}` } }));
    expect(list.items).toEqual([]); // empty seed: Dana has an account, with nothing in it
    expect(clientIdFor(other.publicKey)).not.toBe(CLIENT());
    // this sandbox's client id does not open the other's sign-in page, and its token does not work there
    const t = await signIn({ scope: "openid https://www.googleapis.com/auth/calendar.readonly" });
    const mine = await call("/calendar/v3/users/me/calendarList", { token: t.access_token });
    expect(mine.status).toBe(200);
    const foreign = await fetch(`${base()}/calendar/v3/users/me/calendarList`, { headers: { authorization: `Bearer ${t.access_token}`, "x-goog-api-key": k } });
    expect(foreign.status).toBe(200); // the token names its own sandbox, so it is answered there
    const secretOfOther = await fetch(`${base()}/oauth2/token`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: form({ grant_type: "refresh_token", refresh_token: "1//0gnothing", client_id: clientIdFor(other.publicKey), client_secret: key() }) });
    expect(secretOfOther.status).toBe(401); // this sandbox's secret is not that client's secret
    const otherActivity = srv.core.activity(other.id, { appId: "google" });
    expect(otherActivity.length).toBeGreaterThan(0);
    expect(JSON.stringify(otherActivity)).not.toContain(key());
  });

  it("everything is kept: a restart loses no calendar, files, tokens or users", async () => {
    const t = await signIn({ scope: "openid https://www.googleapis.com/auth/calendar", other: "kept@example.com" });
    const made = await jsonOf(await call("/calendar/v3/calendars/primary/events", { method: "POST", json: { summary: "Survives a restart", start: { dateTime: "2099-09-09T10:00:00Z" }, end: { dateTime: "2099-09-09T11:00:00Z" } } }));
    const { dropEmulators } = await import("../../src/emulate-adapter.js");
    srv.core.invalidate(srv.sandbox.id); // forget the in-memory records: the next request reads the database
    dropEmulators(srv.sandbox.id);
    const got = await call(`/calendar/v3/calendars/primary/events/${made.id}`);
    expect((await jsonOf(got)).summary).toBe("Survives a restart");
    expect((await fetch(`${base()}/userinfo`, { headers: { authorization: `Bearer ${t.access_token}` } })).status).toBe(200); // still signed in
    const page = await (await fetch(`${base()}/o/oauth2/v2/auth?${new URLSearchParams({ client_id: CLIENT(), redirect_uri: REDIRECT, response_type: "code", scope: "openid" })}`)).text();
    expect(page).toContain("kept@example.com");
    await call(`/calendar/v3/calendars/primary/events/${made.id}`, { method: "DELETE" });
  });

  it("a fresh sandbox loads the busy-spring-week seed, and its saved data shows in the dashboard panel", async () => {
    const sb = srv.core.store.getSandbox(srv.sandbox.id)!;
    const def = srv.core.apps.get("google")!;
    const lk = srv.core.makeLk(sb, def, { keyKind: "secret", requestId: null });
    const sections = def.data!.collections(lk);
    expect(sections.map((s) => s.label)).toEqual(["Test users", "Calendar events", "Drive files", "Gmail messages"]);
    const byId = Object.fromEntries(sections.map((s) => [s.id, s.records]));
    expect(byId.users!.map((u) => u.secondary)).toEqual(expect.arrayContaining(["dana@example.com", "alex@example.com"]));
    expect(byId.events!.some((e) => e.primary === "Estimate: Pine Court")).toBe(true);
    expect(byId.files!.map((f) => f.primary)).toEqual(expect.arrayContaining(["Docs", "Estimates", "Photos"]));
    expect(byId.mail!.some((m) => m.primary === "Invoice 1043")).toBe(true);
  });

  it("an unknown path is Google's 404 in Google's shape, and says so in Activity", async () => {
    const r = await call("/nothing/here");
    expect(r.status).toBe(404);
    expect((await jsonOf(r)).error).toMatchObject({ code: 404, status: "NOT_FOUND" });
    expect(latest().sentence).toBe("Google has nothing at /nothing/here");
    const cal = await call("/calendar/v3/something/unknown");
    expect(cal.status).toBe(404);
    expect((await jsonOf(cal)).error.status).toBe("NOT_FOUND");
  });
});
