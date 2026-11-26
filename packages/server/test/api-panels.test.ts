import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { RunningServer } from "../src/index.js";
import { dash, type Dash } from "./dash.js";
import { api, receiver, startTestServer, waitFor } from "./helpers.js";

let srv: RunningServer;
let d: Dash;
let hook: Awaited<ReturnType<typeof receiver>>;

beforeAll(async () => {
  srv = await startTestServer();
  d = dash(srv, { token: srv.adminToken });
  hook = await receiver();
  await d.post("/seeds/busy-spring-week/load");
  for (const app of ["twilio", "quo"]) await d.put(`/apps/${app}/webhook-target`, { url: `${hook.url}/${app}` });
});
afterAll(async () => {
  await hook.close();
  await srv.stop();
});

describe("the customer's phone", () => {
  it("lists the phones with the business number, for Twilio and for Quo", async () => {
    for (const [app, business] of [["twilio", "(555) 010-0199"], ["quo", "(555) 010-0100"]] as const) {
      const r = await d.get(`/apps/${app}/phones`);
      expect(r.status).toBe(200);
      expect(r.body.businessNumber).toBe(business);
      const dana = r.body.phones.find((p: any) => p.name === "Dana Whitfield");
      expect(dana).toMatchObject({ number: "(555) 010-4471", optedOut: false, nextOutcome: "delivered", tint: "teal" });
      expect(dana.messages.length).toBeGreaterThan(3);
      expect(dana.messages[0]).toEqual(expect.objectContaining({ id: expect.any(String), from: "app", at: expect.any(Number), status: expect.any(String) }));
      expect(dana.textsFromApp + dana.repliesSent).toBe(dana.messages.length);
    }
  });

  it("adds, changes and removes a phone", async () => {
    const bad = await d.post("/apps/twilio/phones", { name: "Nobody", number: "banana" });
    expect(bad.status).toBe(400);
    expect(bad.body.error).toMatch(/doesn't look like a phone number/);
    expect((await d.post("/apps/twilio/phones", { name: "No number" })).status).toBe(400);

    const made = await d.post("/apps/twilio/phones", { name: "Test Customer", number: "(555) 010-9999" });
    expect(made.status).toBe(200);
    expect(made.body).toMatchObject({ name: "Test Customer", number: "(555) 010-9999", unread: false, optedOut: false, nextOutcome: "delivered", messages: [] });
    const id = made.body.id as string;

    const patched = await d.patch(`/apps/twilio/phones/${id}`, { name: "Renamed", nextOutcome: "fails", optedOut: true });
    expect(patched.body).toMatchObject({ id, name: "Renamed", nextOutcome: "fails", optedOut: true });
    expect((await d.patch(`/apps/twilio/phones/${id}`, { nextOutcome: "sometimes" })).status).toBe(400);
    expect((await d.patch(`/apps/twilio/phones/${id}`, { optedOut: "no" })).status).toBe(400);
    expect((await d.patch("/apps/twilio/phones/nope", { name: "x" })).status).toBe(404);

    expect((await d.del(`/apps/twilio/phones/${id}`)).body).toEqual({ ok: true });
    expect((await d.del(`/apps/twilio/phones/${id}`)).status).toBe(404);
    expect((await d.get("/apps/twilio/phones")).body.phones.some((p: any) => p.id === id)).toBe(false);
  });

  it("a reply from the customer reaches the app as a webhook, and the phone says how it answered", async () => {
    const phone = (await d.get("/apps/quo/phones")).body.phones.find((p: any) => p.name === "Dana Whitfield");
    const before = hook.hits.length;
    const sent = await d.post(`/apps/quo/phones/${phone.id}/messages`, { text: "Running 10 minutes late" });
    expect(sent.status).toBe(200);
    expect(sent.body).toMatchObject({ from: "you", text: "Running 10 minutes late" });
    await waitFor(() => hook.hits.length > before);
    const hit = hook.hits.find((h) => h.url === "/quo" && /Running 10 minutes late/.test(h.body));
    expect(hit).toBeTruthy();
    expect(hit!.headers["openphone-signature"]).toMatch(/^hmac;1;/);
    const again = (await d.get("/apps/quo/phones")).body.phones.find((p: any) => p.id === phone.id);
    const last = again.messages.at(-1);
    expect(last).toMatchObject({ from: "you", text: "Running 10 minutes late" });
    expect(last.status).toBe("Sent \u00b7 your app answered 200");
    expect(again.repliesSent).toBe(phone.repliesSent + 1);
  });

  it("takes a picture, refuses an empty message, and STOP opts the customer out", async () => {
    const phone = (await d.get("/apps/twilio/phones")).body.phones.find((p: any) => p.name === "Ortega Landscaping");
    const pic = await d.post(`/apps/twilio/phones/${phone.id}/messages`, { attachment: { name: "gate.jpg", size: "1.2 MB" } });
    expect(pic.body).toMatchObject({ from: "you", attachment: { name: "gate.jpg", size: "1.2 MB" } });
    expect((await d.post(`/apps/twilio/phones/${phone.id}/messages`, {})).status).toBe(400);
    expect((await d.post(`/apps/twilio/phones/${phone.id}/messages`, { text: "x", attachment: { name: 1 } })).status).toBe(400);
    expect((await d.post("/apps/twilio/phones/nope/messages", { text: "hi" })).status).toBe(404);
    await d.post(`/apps/twilio/phones/${phone.id}/messages`, { text: "STOP" });
    expect((await d.get("/apps/twilio/phones")).body.phones.find((p: any) => p.id === phone.id).optedOut).toBe(true);
  });

  it("marks a phone as read", async () => {
    const unread = (await d.get("/apps/twilio/phones")).body.phones.find((p: any) => p.unread);
    expect(unread).toBeTruthy();
    expect((await d.post(`/apps/twilio/phones/${unread.id}/read`)).body).toEqual({ ok: true });
    expect((await d.get("/apps/twilio/phones")).body.phones.find((p: any) => p.id === unread.id).unread).toBe(false);
  });

  it("an app with no phone has none to show", async () => {
    const r = await d.get("/apps/stripe/phones");
    expect(r.status).toBe(404);
    expect(r.body.error).toMatch(/Stripe has no customer's phone/);
    expect((await d.post("/apps/stripe/phones", { number: "5550100000" })).status).toBe(404);
  });

  it("keeps each sandbox's phones to itself", async () => {
    const other = (await d.post("/sandboxes", { name: "phones-other" })).body;
    const o = dash(srv, { token: srv.adminToken, sandbox: other.id });
    expect((await o.get("/apps/twilio/phones")).body.phones).toEqual([]);
    await d.del(`/sandboxes/${other.id}`);
  });
});

describe("the test inbox", () => {
  it("lists the emails newest first, with the app named", async () => {
    const seeded = (await d.get("/apps/resend/inbox")).body;
    expect(seeded.length).toBeGreaterThan(2);
    expect(seeded.every((m: any) => m.appId === "resend")).toBe(true);
    expect(seeded[0]).toEqual({ id: expect.any(String), appId: "resend", from: expect.any(String), to: expect.any(String), subject: expect.any(String), at: expect.any(Number), html: expect.any(String), text: expect.any(String), status: expect.stringMatching(/^(delivered|bounced)$/) });

    const call = api(srv, "/resend");
    const sent = await call("/emails", { method: "POST", json: { from: "Maple Crew <hello@maplecrew.example>", to: ["new@example.com"], subject: "Fresh from the test", html: "<p>Hello there</p>" } });
    expect(sent.status).toBe(200);
    const after = (await d.get("/apps/resend/inbox")).body;
    expect(after).toHaveLength(seeded.length + 1);
    expect(after[0]).toMatchObject({ to: "new@example.com", subject: "Fresh from the test", status: "delivered" });
    expect(after[0].html).toContain("Hello there");
    for (let i = 1; i < after.length; i++) expect(after[i - 1].at).toBeGreaterThanOrEqual(after[i].at);
  });

  it("an email that bounces shows as bounced", async () => {
    const r = await d.post("/apps/resend/triggers/email.bounced");
    expect(r.status).toBe(200);
    expect((await d.get("/apps/resend/inbox")).body.some((m: any) => m.status === "bounced")).toBe(true);
  });

  it("an app with no inbox has none to show", async () => {
    expect((await d.get("/apps/stripe/inbox")).status).toBe(404);
    expect((await d.get("/apps/nothing/inbox")).status).toBe(404);
  });
});
