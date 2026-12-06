import twilio from "twilio";
import RequestClient from "twilio/lib/base/RequestClient.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { deriveHex } from "../../src/ids.js";
import type { PhoneDto, PhonePanel } from "../../src/define-app.js";
import type { RunningServer } from "../../src/index.js";
import { api, receiver, startTestServer, waitFor } from "../helpers.js";

/**
 * The Twilio SDK has no base-URL setting. This is the small client an app would use to aim it at Lookalyke: it sends
 * everything for api / verify / lookups.twilio.com to <address>/twilio.
 */
class SandboxClient extends RequestClient {
  constructor(private origin: string) {
    super();
  }
  override request<T>(opts: any) {
    const u = new URL(opts.uri);
    return super.request<T>({ ...opts, uri: `${this.origin}/twilio${u.pathname}${u.search}` });
  }
}

let srv: RunningServer;
let acct: string;
let client: ReturnType<typeof twilio>;
let prevScale: string | undefined;

const DANA = "+15550104471";
const BUSINESS = "+15550100199";

beforeAll(async () => {
  prevScale = process.env.LOOKALYKE_TEXT_DELAY_SCALE;
  process.env.LOOKALYKE_TEXT_DELAY_SCALE = "0.05"; // a text finishes in ~70 ms instead of ~1.4 s
  srv = await startTestServer();
  acct = `AC${deriveHex(srv.sandbox.publicKey, 32)}`;
  client = twilio(acct, srv.sandbox.secretKey, { httpClient: new SandboxClient(srv.url) });
});
afterAll(async () => {
  if (prevScale === undefined) delete process.env.LOOKALYKE_TEXT_DELAY_SCALE;
  else process.env.LOOKALYKE_TEXT_DELAY_SCALE = prevScale;
  await srv.stop();
});

const rows = () => srv.core.activity(srv.sandbox.id, { appId: "twilio" });
const panel = (): PhonePanel => srv.core.apps.get("twilio")!.phone!;
const phones = (sb = srv.sandbox.id) => srv.core.withLk(sb, "twilio", (lk) => panel().list(lk));
const phoneAt = (number: string, sb = srv.sandbox.id) => phones(sb).find((p) => p.number === number.replace(/^\+1(\d{3})(\d{3})(\d{4})$/, "($1) $2-$3"))!;
const reply = (id: string, input: { text?: string; attachment?: { name: string; size: string } }) => srv.core.withLkAsync(srv.sandbox.id, "twilio", async (lk) => panel().send(lk, id, input));
const setPhone = (id: string, patch: Parameters<PhonePanel["update"]>[2]) => srv.core.withLk(srv.sandbox.id, "twilio", (lk) => panel().update(lk, id, patch));
const basic = (user = acct, pass = srv.sandbox.secretKey) => `Basic ${Buffer.from(`${user}:${pass}`).toString("base64")}`;
const raw = (path: string, init: RequestInit = {}) => fetch(`${srv.url}/twilio${path}`, { ...init, headers: { authorization: basic(), ...(init.headers as Record<string, string> | undefined) } });
const post = (path: string, fields: Record<string, string>) => raw(path, { method: "POST", body: new URLSearchParams(fields), headers: { "content-type": "application/x-www-form-urlencoded" } });
const fields = (body: string) => Object.fromEntries(new URLSearchParams(body)) as Record<string, string>;
const statusOf = (body: string) => fields(body).MessageStatus;
/** Like waitFor, for a check that has to ask the server (an async function). */
const eventually = async <T>(fn: () => Promise<T | null | undefined | false>, ms = 4000): Promise<T> => {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error("eventually timed out");
    await new Promise((r) => setTimeout(r, 20));
  }
};
const statusIs = (sid: string, status: string) => async () => (await client.messages(sid).fetch()).status === status;
/** What a receiver was sent about one message (texts finishing from earlier tests also post to the same address). */
const aboutMessage = (rx: Awaited<ReturnType<typeof receiver>>, sid: string, path?: string) => rx.hits.filter((h) => fields(h.body).MessageSid === sid && (!path || h.url === path));

describe("Twilio messages through the official SDK", () => {
  it("creates a text and answers with the Message resource exactly as Twilio does", async () => {
    const msg = await client.messages.create({ to: DANA, from: BUSINESS, body: "Hi Dana, your crew is about 15 minutes away." });
    expect(msg.sid).toMatch(/^SM[0-9a-f]{32}$/);
    expect(msg.accountSid).toBe(acct);
    expect(msg.apiVersion).toBe("2010-04-01");
    expect(msg.status).toBe("queued");
    expect(msg.direction).toBe("outbound-api");
    expect(msg.to).toBe(DANA);
    expect(msg.from).toBe(BUSINESS);
    expect(msg.numMedia).toBe("0");
    expect(msg.dateCreated).toBeInstanceOf(Date);
    expect(msg.dateSent).toBeNull();
    expect(msg.errorCode).toBeNull();
    expect(msg.messagingServiceSid).toBeNull();
    expect(msg.subresourceUris.media).toBe(`/2010-04-01/Accounts/${acct}/Messages/${msg.sid}/Media.json`);
    expect(msg.uri).toBe(`/2010-04-01/Accounts/${acct}/Messages/${msg.sid}.json`);

    // The raw JSON has the very same keys Twilio sends, and RFC 2822 dates.
    const res = await raw(`/2010-04-01/Accounts/${acct}/Messages/${msg.sid}.json`);
    expect(res.headers.get("content-type")).toContain("application/json");
    const j = (await res.json()) as any;
    expect(Object.keys(j).sort()).toEqual(["account_sid", "api_version", "body", "date_created", "date_sent", "date_updated", "direction", "error_code", "error_message", "from", "messaging_service_sid", "num_media", "num_segments", "price", "price_unit", "sid", "status", "subresource_uris", "to", "uri"]);
    expect(j.date_created).toMatch(/^[A-Z][a-z]{2}, \d{2} [A-Z][a-z]{2} \d{4} \d{2}:\d{2}:\d{2} \+0000$/);
    expect(j.price_unit).toBe("USD");
    await eventually(statusIs(msg.sid, "delivered"));
  });

  it("says in plain words what happened, in Activity", async () => {
    await client.messages.create({ to: DANA, from: BUSINESS, body: "Hi Dana, your crew is about 15 minutes away." });
    const row = rows().find((r) => r.kind === "request" && r.method === "POST" && r.path.endsWith("/Messages.json"))!;
    expect(row.sentence).toBe("Texted (555) 010-4471: \u201cHi Dana, your crew is about 15 minutes away.\u201d");
    expect(row.title).toBe("Text (555) 010-4471");
    expect(row.tag).toBe("texts");
    expect(row.httpStatus).toBe(201);
    // the key never shows in what is logged
    expect(JSON.stringify(row)).not.toContain(srv.sandbox.secretKey);
  });

  it("the text shows up on the customer's phone, unread, and ends Delivered", async () => {
    const dana = phoneAt(DANA);
    expect(dana.name).toBe("(555) 010-4471");
    expect(dana.unread).toBe(true);
    expect(dana.tint).toBe("teal");
    expect(dana.messages.at(-1)).toMatchObject({ from: "app", text: "Hi Dana, your crew is about 15 minutes away." });
    await waitFor(() => phoneAt(DANA).messages.every((m) => m.status === "Delivered"), 4000);
    expect(phoneAt(DANA).textsFromApp).toBeGreaterThanOrEqual(2);
    srv.core.withLk(srv.sandbox.id, "twilio", (lk) => panel().markRead(lk, phoneAt(DANA).id));
    expect(phoneAt(DANA).unread).toBe(false);
  });

  it("assigns a sender after accepting a Messaging Service text without From", async () => {
    const messagingServiceSid = `MG${"1".repeat(32)}`;
    const implicit = await client.messages.create({ to: "+15550104470", body: "Implicit sender", messagingServiceSid });
    expect(implicit).toMatchObject({ status: "accepted", from: null, numSegments: "0" });
    await eventually(statusIs(implicit.sid, "delivered"));
    expect(await client.messages(implicit.sid).fetch()).toMatchObject({ from: BUSINESS, numSegments: "1" });

    const explicit = await client.messages.create({ to: "+15550104470", from: BUSINESS, body: "Explicit sender", messagingServiceSid });
    expect(explicit).toMatchObject({ status: "queued", from: BUSINESS, numSegments: "1" });
  });

  it("lists, filters and pages like Twilio, and the SDK follows the next page", async () => {
    for (let i = 1; i <= 3; i++) await client.messages.create({ to: "+15550102290", from: BUSINESS, body: `Reminder ${i}` });
    const filtered = await client.messages.list({ to: "+15550102290" });
    expect(filtered).toHaveLength(3);
    expect(filtered[0]!.body).toBe("Reminder 3"); // newest first
    const page = await client.messages.page({ to: "+15550102290", pageSize: 2 });
    expect(page.instances).toHaveLength(2);
    expect(page.nextPageUrl).toBeTruthy();
    const all = await client.messages.list({ to: "+15550102290", pageSize: 2, limit: 10 });
    expect(all.map((m) => m.body)).toEqual(["Reminder 3", "Reminder 2", "Reminder 1"]);
    const j = (await (await raw(`/2010-04-01/Accounts/${acct}/Messages.json?To=%2B15550102290&PageSize=2`)).json()) as any;
    expect(j).toMatchObject({ page: 0, page_size: 2, start: 0, end: 1, previous_page_uri: null });
    expect(j.next_page_uri).toBe(`/2010-04-01/Accounts/${acct}/Messages.json?To=%2B15550102290&PageSize=2&Page=1`);
    expect(j.first_page_uri).toBe(`/2010-04-01/Accounts/${acct}/Messages.json?To=%2B15550102290&PageSize=2&Page=0`);
    expect(j.messages).toHaveLength(2);
    const none = await client.messages.list({ dateSentBefore: new Date("2001-01-01T00:00:00Z"), to: "+15550102290" });
    expect(none).toHaveLength(0);
    const sentAfter = await eventually(async () => {
      const l = await client.messages.list({ dateSentAfter: new Date("2001-01-01T00:00:00Z"), to: "+15550102290" });
      return l.length === 3 ? l : null;
    });
    expect(sentAfter).toHaveLength(3);
    // Twilio filters by GMT day, not by second: the day's last second finds every text sent that day.
    const day = Math.floor(sentAfter[0]!.dateSent!.getTime() / 86_400_000) * 86_400_000;
    const onDay = await client.messages.list({ dateSent: new Date(day + 86_399_000), to: "+15550102290" });
    expect(onDay).toHaveLength(3);
    const dayBefore = await client.messages.list({ dateSentBefore: new Date(day - 1000), to: "+15550102290" });
    expect(dayBefore).toHaveLength(0);
  });

  it("updates (Body='' erases the words), and deletes; a deleted text is 404 with Twilio's error", async () => {
    const msg = await client.messages.create({ to: "+15550103367", from: BUSINESS, body: "Your estimate is ready to look at." });
    const erased = await client.messages(msg.sid).update({ body: "" });
    expect(erased.body).toBe("");
    const bad = await post(`/2010-04-01/Accounts/${acct}/Messages/${msg.sid}.json`, { Body: "something else" });
    expect(bad.status).toBe(400);
    await client.messages(msg.sid).remove();
    const err: any = await client.messages(msg.sid).fetch().catch((e) => e);
    expect(err.status).toBe(404);
    expect(err.code).toBe(20404);
    expect(err.moreInfo).toBe("https://www.twilio.com/docs/errors/20404");
    expect(err.message).toContain("was not found");
  });
});

describe("Twilio's errors", () => {
  it("validates the common mistakes in Twilio's own format", async () => {
    const cases: Array<[Record<string, string>, number]> = [
      [{ From: BUSINESS, Body: "hi" }, 21604], // the texting error; 21201 is the one for a call with no To
      [{ To: "12", From: BUSINESS, Body: "hi" }, 21211],
      [{ To: DANA, Body: "hi" }, 21603],
      [{ To: DANA, From: "+15550999999", Body: "hi" }, 21606],
      [{ To: DANA, From: BUSINESS }, 21619],
      [{ To: BUSINESS, From: BUSINESS, Body: "hi" }, 21266],
      [{ To: DANA, From: BUSINESS, Body: "x".repeat(1601) }, 21617],
      [{ To: DANA, From: BUSINESS, Body: "hi", StatusCallback: "not a url" }, 21609],
      [{ To: DANA, From: "+15005550008", Body: "hi" }, 21611],
      [{ To: "+15005550009", From: "+15005550006", Body: "hi" }, 21614],
    ];
    for (const [form, code] of cases) {
      const res = await post(`/2010-04-01/Accounts/${acct}/Messages.json`, form);
      const j = (await res.json()) as any;
      expect(res.status, JSON.stringify(form)).toBe(400);
      expect(j.code, JSON.stringify(form)).toBe(code);
      expect(j.more_info).toBe(`https://www.twilio.com/docs/errors/${code}`);
      expect(j.status).toBe(400);
      expect(typeof j.message).toBe("string");
    }
    const sdk: any = await client.messages.create({ to: "12", from: BUSINESS, body: "hi" }).catch((e) => e);
    expect(sdk.status).toBe(400);
    expect(sdk.code).toBe(21211);
  });

  it("a wrong auth token is 401 / 20003; a different Account SID in the URL is 404 / 20404", async () => {
    const wrongToken = await fetch(`${srv.url}/twilio/2010-04-01/Accounts/${acct}/Messages.json`, { headers: { authorization: basic(acct, "lk_secret_0000000000000000") } });
    expect(wrongToken.status).toBe(401);
    expect(await wrongToken.json()).toMatchObject({ code: 20003, status: 401, more_info: "https://www.twilio.com/docs/errors/20003" });
    expect(wrongToken.headers.get("www-authenticate")).toBe('Basic realm="Twilio API"');
    // the three answers below are api.twilio.com's own, word for word: no `detail`, and the two headers
    const noAuth = await fetch(`${srv.url}/twilio/2010-04-01/Accounts/${acct}/Messages.json`);
    expect(noAuth.status).toBe(401);
    expect(noAuth.headers.get("www-authenticate")).toBe('Basic realm="Twilio API"');
    expect(noAuth.headers.get("x-twilio-error-code")).toBe("20003");
    expect(await noAuth.json()).toEqual({ code: 20003, message: "Authentication Error - No credentials provided", more_info: "https://www.twilio.com/docs/errors/20003", status: 401 });
    const notASid = await fetch(`${srv.url}/twilio/2010-04-01/Accounts/${acct}/Messages.json`, { headers: { authorization: basic("bob") } });
    expect(await notASid.json()).toEqual({ code: 20003, message: "Authentication Error - invalid username", more_info: "https://www.twilio.com/docs/errors/20003", status: 401 });
    const badKey = await fetch(`${srv.url}/twilio/2010-04-01/Accounts/${acct}/Messages.json`, { headers: { authorization: basic(`SK${"0".repeat(32)}`, "wrong") } });
    expect(badKey.status).toBe(401);
    expect(badKey.headers.get("x-twilio-error-code")).toBe("70051");
    expect(await badKey.json()).toEqual({ code: 70051, message: "The authorization with Key failed", more_info: "https://www.twilio.com/docs/errors/70051", status: 401 });
    const other = await raw(`/2010-04-01/Accounts/AC${"0".repeat(32)}/Messages.json`);
    expect(other.status).toBe(404);
    expect(await other.json()).toMatchObject({ code: 20404, status: 404 });
    const wrongUser = await fetch(`${srv.url}/twilio/2010-04-01/Accounts/${acct}/Messages.json`, { headers: { authorization: basic(`AC${"1".repeat(32)}`) } });
    expect(wrongUser.status).toBe(401);
    expect(((await wrongUser.json()) as any).message).toBe(`auth account AC${"1".repeat(32)} does not exist`);
    // and the key is never in any answer
    expect(JSON.stringify(await (await raw(`/2010-04-01/Accounts/${acct}.json`)).json())).not.toContain(srv.sandbox.secretKey);
  });

  it("Break things: Errors answers in Twilio's format so the SDK raises its own error", async () => {
    srv.core.setBehavior(srv.sandbox.id, "twilio", { mode: "errors", errorStatus: 503 });
    const err: any = await client.messages.create({ to: DANA, from: BUSINESS, body: "x" }).catch((e) => e);
    srv.core.setBehavior(srv.sandbox.id, "twilio", { mode: "normal" });
    expect(err.status).toBe(503);
    expect(err.code).toBe(20503);
    const auth: any = await twilio(acct, "wrong", { httpClient: new SandboxClient(srv.url) }).messages.list().catch((e) => e);
    expect(auth.status).toBe(401);
    expect(auth.code).toBe(20003);
  });
});

describe("status callbacks and signatures", () => {
  it("a StatusCallback with connection overrides in its #fragment is signed without the fragment, as Twilio does", async () => {
    const rx = await receiver();
    try {
      const msg = await client.messages.create({ to: "+15550104401", from: BUSINESS, body: "Hello", statusCallback: `${rx.url}/cb2?a=1#rc=2&rp=all` });
      const hit = await waitFor(() => aboutMessage(rx, msg.sid, "/cb2?a=1").find((h) => statusOf(h.body) === "delivered"), 5000);
      // the app never sees the fragment, so it validates with the URL it was called at
      expect(twilio.validateRequest(srv.sandbox.secretKey, String(hit.headers["x-twilio-signature"]), `${rx.url}/cb2?a=1`, fields(hit.body))).toBe(true);
      expect(twilio.validateRequest(srv.sandbox.secretKey, String(hit.headers["x-twilio-signature"]), `${rx.url}/cb2?a=1#rc=2&rp=all`, fields(hit.body))).toBe(false);
    } finally {
      await rx.close();
    }
  });

  it("each step is posted, form-encoded and signed, to the StatusCallback AND the sandbox's address", async () => {
    const rx = await receiver();
    srv.core.store.setWebhookTarget(srv.sandbox.id, "twilio", `${rx.url}/hook`);
    try {
      const msg = await client.messages.create({ to: "+15550104400", from: BUSINESS, body: "Hello", statusCallback: `${rx.url}/cb` });
      await waitFor(() => aboutMessage(rx, msg.sid).filter((h) => statusOf(h.body) === "delivered").length >= 2, 5000);
      for (const path of ["/hook", "/cb"]) {
        expect(aboutMessage(rx, msg.sid, path).map((h) => statusOf(h.body))).toEqual(["sent", "delivered"]);
      }
      const hit = aboutMessage(rx, msg.sid, "/hook").find((h) => statusOf(h.body) === "delivered")!;
      expect(hit.headers["content-type"]).toBe("application/x-www-form-urlencoded");
      const p = fields(hit.body);
      expect(p).toMatchObject({ MessageSid: msg.sid, SmsSid: msg.sid, MessageStatus: "delivered", SmsStatus: "delivered", AccountSid: acct, From: BUSINESS, To: "+15550104400", ApiVersion: "2010-04-01" });
      expect(p.ErrorCode).toBeUndefined();
      // Twilio's own SDK accepts the signature, for both addresses, and refuses it for a wrong token or a changed field
      for (const h of rx.hits) {
        const params = fields(h.body); // every post, including other texts finishing at the same time, is signed
        expect(twilio.validateRequest(srv.sandbox.secretKey, String(h.headers["x-twilio-signature"]), `${rx.url}${h.url}`, params)).toBe(true);
      }
      const sig = String(hit.headers["x-twilio-signature"]);
      expect(twilio.validateRequest("wrong-token", sig, `${rx.url}/hook`, p)).toBe(false);
      expect(twilio.validateRequest(srv.sandbox.secretKey, sig, `${rx.url}/hook`, { ...p, To: "+15550000000" })).toBe(false);
      expect(twilio.validateRequest(srv.sandbox.secretKey, sig, `${rx.url}/other`, p)).toBe(false);

      // the message itself now reads delivered, with a send date and a price
      const done = await client.messages(msg.sid).fetch();
      expect(done.status).toBe("delivered");
      expect(done.dateSent).toBeInstanceOf(Date);
      expect(done.numSegments).toBe("1");
      expect(done.price).toMatch(/^-0\.\d+$/);

      // Activity: the callbacks are recorded against the request that caused them
      const req = rows().find((r) => r.sentence.startsWith("Texted (555) 010-4400"))!;
      await waitFor(() => rows().find((r) => r.id === req.id)!.detail.webhooks.filter((w) => w.answered === 200).length >= 4, 4000);
      expect(rows().find((r) => r.kind === "webhook" && r.sentence.startsWith("Told your app the text to (555) 010-4400 was delivered"))).toBeTruthy();
    } finally {
      srv.core.store.setWebhookTarget(srv.sandbox.id, "twilio", null);
      await rx.close();
    }
  });
});

describe("the customer's phone", () => {
  it("a reply posts the inbound-message webhook, signed, and the phone says how your app answered", async () => {
    const rx = await receiver();
    srv.core.store.setWebhookTarget(srv.sandbox.id, "twilio", `${rx.url}/inbound`);
    try {
      await client.messages.create({ to: DANA, from: BUSINESS, body: "Reply YES to confirm Tuesday at 9 AM." });
      const phone = phoneAt(DANA);
      const sent = await reply(phone.id, { text: "YES" });
      expect(sent).toMatchObject({ from: "you", text: "YES" });
      expect(sent!.status).toBe("Sending\u2026");
      const hit = await waitFor(() => rx.hits.find((h) => h.url === "/inbound" && fields(h.body).Body === "YES"), 4000);
      const p = fields(hit.body);
      expect(p).toMatchObject({ From: DANA, To: BUSINESS, Body: "YES", NumMedia: "0", NumSegments: "1", AccountSid: acct, SmsStatus: "received", ApiVersion: "2010-04-01" });
      expect(p.MessageSid).toMatch(/^SM[0-9a-f]{32}$/);
      expect(p.SmsSid).toBe(p.MessageSid);
      expect(p.SmsMessageSid).toBe(p.MessageSid);
      expect(twilio.validateRequest(srv.sandbox.secretKey, String(hit.headers["x-twilio-signature"]), `${rx.url}/inbound`, p)).toBe(true);
      await waitFor(() => phoneAt(DANA).messages.at(-1)!.status === "Sent \u00b7 your app answered 200", 4000);
      expect(phoneAt(DANA).repliesSent).toBe(1);
      expect(phoneAt(DANA).unread).toBe(false);
      // the reply is in the account's log as an inbound message
      const inbound = (await client.messages.list({ from: DANA })).find((m) => m.sid === p.MessageSid)!;
      expect(inbound.direction).toBe("inbound");
      expect(inbound.status).toBe("received");
      expect(inbound.to).toBe(BUSINESS);
      expect(inbound.body).toBe("YES");
    } finally {
      srv.core.store.setWebhookTarget(srv.sandbox.id, "twilio", null);
      await rx.close();
    }
  });

  it("when your app answers 500, the phone says so; with no webhook address it says that", async () => {
    const rx = await receiver(() => 500);
    srv.core.store.setWebhookTarget(srv.sandbox.id, "twilio", `${rx.url}/broken`);
    const phone = phoneAt("+15550104400");
    await reply(phone.id, { text: "Hello?" });
    await waitFor(() => phoneAt("+15550104400").messages.at(-1)!.status === "Sent \u00b7 your app answered 500", 4000);
    srv.core.store.setWebhookTarget(srv.sandbox.id, "twilio", null);
    await rx.close();
    await reply(phone.id, { text: "Anyone there?" });
    expect(phoneAt("+15550104400").messages.at(-1)!.status).toBe("Sent \u00b7 no webhook address set");
    const gone = await receiver();
    srv.core.store.setWebhookTarget(srv.sandbox.id, "twilio", `${gone.url}/x`);
    await gone.close(); // nothing is listening now
    await reply(phone.id, { text: "Hello again" });
    await waitFor(() => phoneAt("+15550104400").messages.at(-1)!.status === "Sent \u00b7 no answer", 4000);
    srv.core.store.setWebhookTarget(srv.sandbox.id, "twilio", null);
  });

  it("a photo reply carries NumMedia, MediaUrl0 and MediaContentType0, and the picture can be fetched", async () => {
    const rx = await receiver();
    srv.core.store.setWebhookTarget(srv.sandbox.id, "twilio", `${rx.url}/photo`);
    try {
      await reply(phoneAt(DANA).id, { attachment: { name: "gate.jpg", size: "1.2 MB" } });
      const hit = await waitFor(() => rx.hits.find((h) => h.url === "/photo" && /NumMedia=1/.test(h.body)), 4000);
      const p = fields(hit.body);
      expect(p).toMatchObject({ NumMedia: "1", Body: "", MediaContentType0: "image/jpeg" });
      expect(p.MessageSid).toMatch(/^MM[0-9a-f]{32}$/);
      expect(p.MediaUrl0).toContain(`/twilio/2010-04-01/Accounts/${acct}/Messages/${p.MessageSid}/Media/ME`);
      const pic = await fetch(p.MediaUrl0!, { headers: { authorization: basic() } });
      expect(pic.status).toBe(200);
      expect(pic.headers.get("content-type")).toBe("image/jpeg");
      expect(new Uint8Array(await pic.arrayBuffer()).slice(0, 2)).toEqual(new Uint8Array([0xff, 0xd8]));
      const media = await client.messages(p.MessageSid!).media.list();
      expect(media).toHaveLength(1);
      expect(media[0]!.contentType).toBe("image/jpeg");
      expect(media[0]!.parentSid).toBe(p.MessageSid);
      expect(phoneAt(DANA).messages.at(-1)!.attachment).toEqual({ name: "gate.jpg", size: "1.2 MB" });
    } finally {
      srv.core.store.setWebhookTarget(srv.sandbox.id, "twilio", null);
      await rx.close();
    }
  });

  it("sends a text with a picture (an MM sid and Media.json), and the phone shows the attachment", async () => {
    const msg = await client.messages.create({ to: "+15550104455", from: BUSINESS, body: "Your estimate", mediaUrl: ["https://example.com/estimate.pdf", "https://example.com/photo.png"] });
    expect(msg.sid).toMatch(/^MM/);
    expect(msg.numMedia).toBe("2");
    const media = await client.messages(msg.sid).media.list();
    expect(media.map((m) => m.contentType)).toEqual(["application/pdf", "image/png"]);
    expect(phoneAt("+15550104455").messages[0]!.attachment!.name).toBe("estimate.pdf");
    expect(rows().find((r) => r.sentence.startsWith("Texted (555) 010-4455"))!.sentence).toBe("Texted (555) 010-4455 with a picture: \u201cYour estimate\u201d");
  });

  it("STOP opts out: the next text is refused with 21610, and START opts back in", async () => {
    const number = "+15550108812";
    await client.messages.create({ to: number, from: BUSINESS, body: "Maple Crew: your estimate is ready. Reply STOP to opt out." });
    const phone = phoneAt(number);
    const stop = await reply(phone.id, { text: "stop" });
    expect(stop!.text).toBe("stop");
    expect(phoneAt(number).optedOut).toBe(true);
    const err: any = await client.messages.create({ to: number, from: BUSINESS, body: "Still there?" }).catch((e) => e);
    expect(err.status).toBe(400);
    expect(err.code).toBe(21610);
    expect(err.message).toBe("Attempt to send to unsubscribed recipient");
    expect(err.moreInfo).toBe("https://www.twilio.com/docs/errors/21610");
    const row = rows().find((r) => r.sentence.startsWith("Twilio refused a text to (555) 010-8812"))!;
    expect(row.sentence).toBe("Twilio refused a text to (555) 010-8812: that person replied STOP");
    expect(row.detail.whyFailed).toMatchObject({ linkLabel: "Change on the customer's phone", to: "/services/twilio" });
    expect(row.attention).toBe(true);
    // the refused text never reached the phone
    expect(phoneAt(number).textsFromApp).toBe(1);
    await reply(phone.id, { text: "START" });
    expect(phoneAt(number).optedOut).toBe(false);
    const ok = await client.messages.create({ to: number, from: BUSINESS, body: "Welcome back." });
    expect(ok.status).toBe("queued");
  });

  it("every STOP word opts out; the dashboard can set and clear it too", async () => {
    const number = "+15550107001";
    const id = phoneAt(number)?.id ?? srv.core.withLk(srv.sandbox.id, "twilio", (lk) => panel().add(lk, { name: "Pat", number: "(555) 010-7001" })).id;
    for (const word of ["STOP", "STOPALL", "UNSUBSCRIBE", "CANCEL", "END", "QUIT", "REVOKE", "OPTOUT"]) {
      setPhone(id, { optedOut: false });
      await reply(id, { text: `  ${word}  ` });
      expect(phoneAt(number).optedOut, word).toBe(true);
    }
    for (const word of ["START", "YES", "UNSTOP"]) {
      setPhone(id, { optedOut: true });
      await reply(id, { text: word });
      expect(phoneAt(number).optedOut, word).toBe(false);
    }
    await reply(id, { text: "please stop texting me" }); // not the keyword by itself
    expect(phoneAt(number).optedOut).toBe(false);
    expect(setPhone(id, { name: "Pat Lee", optedOut: true })).toMatchObject({ name: "Pat Lee", optedOut: true });
    expect(phoneAt(number).name).toBe("Pat Lee");
    setPhone(id, { optedOut: false });
  });

  it("the next text's outcome: fails ends Failed with error 30003 and says why; then it is back to delivered", async () => {
    const rx = await receiver();
    srv.core.store.setWebhookTarget(srv.sandbox.id, "twilio", `${rx.url}/hook`);
    try {
      const id = srv.core.withLk(srv.sandbox.id, "twilio", (lk) => panel().add(lk, { name: "Dana Whitfield", number: "+15550104499" })).id;
      setPhone(id, { nextOutcome: "fails" });
      const msg = await client.messages.create({ to: "+15550104499", from: BUSINESS, body: "Will this arrive?" });
      await eventually(statusIs(msg.sid, "undelivered"));
      const failed = await client.messages(msg.sid).fetch();
      expect(failed.errorCode).toBe(30003);
      expect(failed.errorMessage).toBe("Unreachable destination handset");
      const hit = await waitFor(() => aboutMessage(rx, msg.sid).find((h) => statusOf(h.body) === "undelivered"), 4000);
      expect(fields(hit.body)).toMatchObject({ MessageSid: msg.sid, MessageStatus: "undelivered", SmsStatus: "undelivered", ErrorCode: "30003" });
      await waitFor(() => phoneAt("+15550104499").messages.at(-1)!.status === "Failed", 4000);
      const row = rows().find((r) => r.sentence.startsWith("Texted (555) 010-4499"))!;
      expect(row.detail.whyFailed).toEqual({ text: "Dana's phone was set so the next text fails.", linkLabel: "Change on the customer's phone", to: "/services/twilio" });
      expect(row.attention).toBe(true);
      expect(phoneAt("+15550104499").nextOutcome).toBe("delivered"); // it applied to ONE text
      const next = await client.messages.create({ to: "+15550104499", from: BUSINESS, body: "And this one?" });
      await eventually(statusIs(next.sid, "delivered"));
    } finally {
      srv.core.store.setWebhookTarget(srv.sandbox.id, "twilio", null);
      await rx.close();
    }
  });

  it("the next text's outcome: never stays queued, shows Sending\u2026, and sends no callbacks", async () => {
    const rx = await receiver();
    srv.core.store.setWebhookTarget(srv.sandbox.id, "twilio", `${rx.url}/hook`);
    try {
      const id = srv.core.withLk(srv.sandbox.id, "twilio", (lk) => panel().add(lk, { number: "+15550104488" })).id;
      setPhone(id, { nextOutcome: "never" });
      const msg = await client.messages.create({ to: "+15550104488", from: BUSINESS, body: "Lost in the mail" });
      await new Promise((r) => setTimeout(r, 400)); // long past when a delivered text would have finished
      expect(aboutMessage(rx, msg.sid)).toHaveLength(0);
      expect((await client.messages(msg.sid).fetch()).status).toBe("queued");
      expect(phoneAt("+15550104488").messages.at(-1)!.status).toBe("Sending\u2026");
      expect(rows().find((r) => r.sentence.startsWith("Texted (555) 010-4488"))!.detail.whyFailed!.text).toBe("(555) 010-4488's phone was set so the next text never arrives.");
    } finally {
      srv.core.store.setWebhookTarget(srv.sandbox.id, "twilio", null);
      await rx.close();
    }
  });
});

describe("the life of a text, in detail", () => {
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

  it("a text catches up if its timers were lost, and the timers then do nothing twice", async () => {
    const saved = process.env.LOOKALYKE_TEXT_DELAY_SCALE;
    process.env.LOOKALYKE_TEXT_DELAY_SCALE = "1";
    const rx = await receiver();
    srv.core.store.setWebhookTarget(srv.sandbox.id, "twilio", `${rx.url}/late`);
    try {
      const msg = await client.messages.create({ to: "+15550104420", from: BUSINESS, body: "Slow lane" });
      expect(msg.status).toBe("queued");
      const real = srv.core.clock;
      srv.core.clock = () => Date.now() + 60_000; // a minute passes
      try {
        expect((await client.messages(msg.sid).fetch()).status).toBe("delivered");
      } finally {
        srv.core.clock = real;
      }
      await waitFor(() => aboutMessage(rx, msg.sid).length >= 2, 3000);
      await sleep(1600); // the original timers fire and find nothing left to do
      expect(aboutMessage(rx, msg.sid).map((h) => statusOf(h.body))).toEqual(["sent", "delivered"]);
    } finally {
      process.env.LOOKALYKE_TEXT_DELAY_SCALE = saved;
      srv.core.store.setWebhookTarget(srv.sandbox.id, "twilio", null);
      await rx.close();
    }
  });

  it("a text whose records were reset does not come back to life", async () => {
    const saved = process.env.LOOKALYKE_TEXT_DELAY_SCALE;
    process.env.LOOKALYKE_TEXT_DELAY_SCALE = "1";
    const sb = srv.core.createSandbox({ name: "reset me" });
    const rx = await receiver();
    srv.core.store.setWebhookTarget(sb.id, "twilio", `${rx.url}/ghost`);
    try {
      const c = twilio(`AC${deriveHex(sb.publicKey, 32)}`, sb.secretKey, { httpClient: new SandboxClient(srv.url) });
      await c.messages.create({ to: DANA, from: BUSINESS, body: "About to vanish" });
      srv.core.resetApp(sb.id, "twilio");
      await sleep(1700);
      expect(rx.hits).toHaveLength(0);
      expect(await c.messages.list()).toHaveLength(0);
    } finally {
      process.env.LOOKALYKE_TEXT_DELAY_SCALE = saved;
      await rx.close();
    }
  });

  it("a text sent through a Messaging Service has no 'from' in the answer, but callbacks and replies carry the service", async () => {
    const rx = await receiver();
    srv.core.store.setWebhookTarget(srv.sandbox.id, "twilio", `${rx.url}/svc`);
    const service = `MG${"ab".repeat(16)}`;
    try {
      const msg = await client.messages.create({ to: "+15550104430", messagingServiceSid: service, body: "Via the service" });
      expect(msg.from).toBeNull();
      expect(msg.messagingServiceSid).toBe(service);
      const hit = await waitFor(() => aboutMessage(rx, msg.sid)[0], 3000);
      expect(fields(hit.body)).toMatchObject({ MessagingServiceSid: service, From: BUSINESS, To: "+15550104430" });
      await reply(phoneAt("+15550104430").id, { text: "Thanks" });
      const inbound = await waitFor(() => rx.hits.find((h) => fields(h.body).Body === "Thanks"), 3000);
      expect(fields(inbound.body)).toMatchObject({ MessagingServiceSid: service, To: BUSINESS });
      const bad: any = await client.messages.create({ to: DANA, messagingServiceSid: "nope", body: "x" }).catch((e) => e);
      expect(bad.status).toBe(400);
    } finally {
      srv.core.store.setWebhookTarget(srv.sandbox.id, "twilio", null);
      await rx.close();
    }
  });

  it("an inbound STOP or START carries OptOutType when a Messaging Service is in use; an ordinary YES does not", async () => {
    const rx = await receiver();
    srv.core.store.setWebhookTarget(srv.sandbox.id, "twilio", `${rx.url}/opt`);
    try {
      const id = srv.core.withLk(srv.sandbox.id, "twilio", (lk) => panel().add(lk, { number: "+15550107100" })).id;
      const seen = async (text: string) => {
        rx.hits.length = 0;
        await reply(id, { text });
        return fields((await waitFor(() => rx.hits.filter((h) => fields(h.body).Body === text).at(-1), 3000)).body);
      };
      // a plain number: OptOutType is an Advanced Opt-Out field, which only a Messaging Service has
      expect((await seen("STOP")).OptOutType).toBeUndefined();
      expect(phoneAt("+15550107100").optedOut).toBe(true);
      expect((await seen("START")).OptOutType).toBeUndefined();
      // the same person, texted through a Messaging Service
      await client.messages.create({ to: "+15550107100", messagingServiceSid: `MG${"cd".repeat(16)}`, body: "Reply STOP to opt out." });
      const yes = await seen("YES");
      expect(yes.MessagingServiceSid).toBe(`MG${"cd".repeat(16)}`);
      expect(yes.OptOutType).toBeUndefined(); // not opted out, so nothing to opt back in to
      expect((await seen("STOP")).OptOutType).toBe("STOP");
      expect((await seen("START")).OptOutType).toBe("START");
    } finally {
      srv.core.store.setWebhookTarget(srv.sandbox.id, "twilio", null);
      await rx.close();
    }
  });

  it("describes a request nobody described", () => {
    const def = srv.core.apps.get("twilio")!;
    const base = { query: new URLSearchParams(), body: null, response: null, tookMs: 1, lk: {} as any };
    expect(def.describe!({ ...base, method: "GET", path: "/2010-04-01/Accounts/AC1/Messages.json", status: 200 })).toMatchObject({ sentence: "Your app asked Twilio about texts" });
    expect(def.describe!({ ...base, method: "POST", path: "/v2/Services/VA1/Verifications", status: 429 })).toMatchObject({ sentence: "Twilio turned down a request about phone verification (429)" });
  });
});

describe("Make something happen: A text fails to deliver", () => {
  it("marks the most recent text undelivered (30003) and sends the status callback", async () => {
    const trigger = srv.core.apps.get("twilio")!.triggers!.find((t) => t.id === "text.failed")!;
    expect(trigger.label).toBe("A text fails to deliver");
    const rx = await receiver();
    srv.core.store.setWebhookTarget(srv.sandbox.id, "twilio", `${rx.url}/hook`);
    try {
      const msg = await client.messages.create({ to: "+15550104466", from: BUSINESS, body: "Crew is on the way" });
      await eventually(statusIs(msg.sid, "delivered"));
      const hint = srv.core.withLk(srv.sandbox.id, "twilio", (lk) => trigger.hint(lk));
      expect(hint.startsWith("Twilio\u2009\u00b7\u2009")).toBe(true);
      expect(hint).toContain("(555) 010-4466");
      rx.hits.length = 0;
      const result = await srv.core.withLkAsync(srv.sandbox.id, "twilio", async (lk) => trigger.run(lk, {}));
      expect(result.message).toContain("(555) 010-4466");
      expect(result.message).toContain("30003");
      const failed = await client.messages(msg.sid).fetch();
      expect(failed.status).toBe("undelivered");
      expect(failed.errorCode).toBe(30003);
      const hit = await waitFor(() => aboutMessage(rx, msg.sid).find((h) => statusOf(h.body) === "undelivered"), 4000);
      expect(fields(hit.body)).toMatchObject({ MessageSid: msg.sid, ErrorCode: "30003" });
      expect(twilio.validateRequest(srv.sandbox.secretKey, String(hit.headers["x-twilio-signature"]), `${rx.url}/hook`, fields(hit.body))).toBe(true);
      expect(phoneAt("+15550104466").messages.at(-1)!.status).toBe("Failed");
    } finally {
      srv.core.store.setWebhookTarget(srv.sandbox.id, "twilio", null);
      await rx.close();
    }
  });

  it("says so when there is no webhook address, and when nothing has been sent", async () => {
    const trigger = srv.core.apps.get("twilio")!.triggers![0]!;
    const fresh = srv.core.createSandbox({ name: "quiet" });
    const none = await srv.core.withLkAsync(fresh.id, "twilio", async (lk) => trigger.run(lk, {}));
    expect(none.message).toMatch(/hasn't sent any texts/);
    expect(srv.core.withLk(fresh.id, "twilio", (lk) => trigger.hint(lk))).toBe("Twilio\u2009\u00b7\u2009the last text sent");
    const key = fresh.secretKey;
    const freshAcct = `AC${deriveHex(fresh.publicKey, 32)}`;
    const c2 = twilio(freshAcct, key, { httpClient: new SandboxClient(srv.url) });
    await c2.messages.create({ to: DANA, from: BUSINESS, body: "hi" });
    const result = await srv.core.withLkAsync(fresh.id, "twilio", async (lk) => trigger.run(lk, {}));
    expect(result.message).toMatch(/No webhook address is set/);
  });
});

describe("account, phone numbers, calls", () => {
  it("fetches the account (and never shows the auth token)", async () => {
    const a = await client.api.v2010.accounts(acct).fetch();
    expect(a.sid).toBe(acct);
    expect(a.status).toBe("active");
    expect(a.type).toBe("Full");
    expect(a.authToken).toBeNull();
    const list = await client.api.v2010.accounts.list();
    expect(list.map((x) => x.sid)).toEqual([acct]);
  });

  it("the business number exists; numbers can be listed, bought, fetched, changed and released", async () => {
    const before = await client.incomingPhoneNumbers.list();
    expect(before.map((n) => n.phoneNumber)).toContain(BUSINESS);
    const biz = before.find((n) => n.phoneNumber === BUSINESS)!;
    expect(biz.sid).toMatch(/^PN[0-9a-f]{32}$/);
    expect(biz.friendlyName).toBe("(555) 010-0199");
    expect(biz.capabilities).toEqual({ fax: false, mms: true, sms: true, voice: true });
    const bought = await client.incomingPhoneNumbers.create({ phoneNumber: "+15550100150", smsUrl: "https://example.com/sms" });
    expect(bought.phoneNumber).toBe("+15550100150");
    expect(bought.smsUrl).toBe("https://example.com/sms");
    expect((await client.incomingPhoneNumbers(bought.sid).fetch()).phoneNumber).toBe("+15550100150");
    expect((await client.incomingPhoneNumbers(bought.sid).update({ friendlyName: "Crew line" })).friendlyName).toBe("Crew line");
    // a bought number can send
    expect((await client.messages.create({ to: DANA, from: "+15550100150", body: "from the crew line" })).from).toBe("+15550100150");
    const dup: any = await client.incomingPhoneNumbers.create({ phoneNumber: "+15550100150" }).catch((e) => e);
    expect(dup.status).toBe(400);
    const area = await client.incomingPhoneNumbers.create({ areaCode: "415" });
    expect(area.phoneNumber).toMatch(/^\+1415555\d{4}$/);
    await client.incomingPhoneNumbers(bought.sid).remove();
    const gone: any = await client.incomingPhoneNumbers(bought.sid).fetch().catch((e) => e);
    expect(gone.status).toBe(404);
    const wrongFrom: any = await client.messages.create({ to: DANA, from: "+15550100150", body: "after release" }).catch((e) => e);
    expect(wrongFrom.code).toBe(21606);
  });

  it("places a call that is queued and then completes", async () => {
    const call = await client.calls.create({ to: DANA, from: BUSINESS, url: "https://example.com/voice.xml" });
    expect(call.sid).toMatch(/^CA[0-9a-f]{32}$/);
    expect(call.status).toBe("queued");
    expect(call.direction).toBe("outbound-api");
    const done = await eventually(async () => {
      const c = await client.calls(call.sid).fetch();
      return c.status === "completed" ? c : null;
    }, 6000);
    expect(done.duration).toBe("1");
    expect((await client.calls.list({ to: DANA })).map((c) => c.sid)).toContain(call.sid);
    const missing: any = await raw(`/2010-04-01/Accounts/${acct}/Calls.json`, { method: "POST", body: new URLSearchParams({ To: DANA, From: BUSINESS }), headers: { "content-type": "application/x-www-form-urlencoded" } }).then((r) => r.json());
    expect(missing.code).toBe(21205);
  });

  it("Twilio's magic test numbers answer for calls and for buying a number, as with test credentials", async () => {
    const url = "https://example.com/voice.xml";
    // calls: +15005550006 is a valid caller for any account; the To numbers each have their own error
    expect((await client.calls.create({ to: DANA, from: "+15005550006", url })).status).toBe("queued");
    const calls: Array<[{ to: string; from: string }, number]> = [
      [{ to: DANA, from: "+15005550001" }, 21212],
      [{ to: "+15005550001", from: BUSINESS }, 21217],
      [{ to: "+15005550002", from: BUSINESS }, 21214],
      [{ to: "+15005550003", from: BUSINESS }, 21215],
      [{ to: "+15005550004", from: BUSINESS }, 21216],
    ];
    for (const [c, code] of calls) {
      const err: any = await client.calls.create({ ...c, url }).catch((e) => e);
      expect(err.status, JSON.stringify(c)).toBe(400);
      expect(err.code, JSON.stringify(c)).toBe(code);
    }
    // buying: +15005550006 is always available (and nothing is kept), +15005550000 never is, 533 has no numbers
    const first = await client.incomingPhoneNumbers.create({ phoneNumber: "+15005550006" });
    expect(first.phoneNumber).toBe("+15005550006");
    expect((await client.incomingPhoneNumbers.create({ phoneNumber: "+15005550006" })).phoneNumber).toBe("+15005550006");
    expect((await client.incomingPhoneNumbers.list()).map((n) => n.phoneNumber)).not.toContain("+15005550006");
    const buys: Array<[{ phoneNumber?: string; areaCode?: string }, number]> = [
      [{ phoneNumber: "+15005550000" }, 21422],
      [{ phoneNumber: "+15005550001" }, 21421],
      [{ areaCode: "533" }, 21452],
    ];
    for (const [b, code] of buys) {
      const err: any = await client.incomingPhoneNumbers.create(b as any).catch((e) => e);
      expect(err.status, JSON.stringify(b)).toBe(400);
      expect(err.code, JSON.stringify(b)).toBe(code);
    }
  });
});

describe("Verify and Lookups", () => {
  it("sends a code (123456), shows it on the customer's phone, and checks it", async () => {
    const service = await client.verify.v2.services.create({ friendlyName: "Maple Crew" });
    expect(service.sid).toMatch(/^VA[0-9a-f]{32}$/);
    expect(service.codeLength).toBe(6);
    expect(service.dateCreated).toBeInstanceOf(Date);
    expect((await client.verify.v2.services.list()).map((s) => s.sid)).toContain(service.sid);

    const v = await client.verify.v2.services(service.sid).verifications.create({ to: "+15550104477", channel: "sms" });
    expect(v.sid).toMatch(/^VE[0-9a-f]{32}$/);
    expect(v.status).toBe("pending");
    expect(v.valid).toBe(false);
    expect(v.channel).toBe("sms");
    expect(v.sendCodeAttempts).toHaveLength(1);
    const phone = phoneAt("+15550104477");
    expect(phone.messages.at(-1)).toMatchObject({ from: "app", text: "Your Maple Crew verification code is: 123456", status: "Delivered" });
    expect(phone.unread).toBe(true);

    const wrong = await client.verify.v2.services(service.sid).verificationChecks.create({ to: "+15550104477", code: "000000" });
    expect(wrong.status).toBe("pending");
    expect(wrong.valid).toBe(false);
    const right = await client.verify.v2.services(service.sid).verificationChecks.create({ to: "+15550104477", code: "123456" });
    expect(right.status).toBe("approved");
    expect(right.valid).toBe(true);
    expect(right.sid).toBe(v.sid);
    // an approved verification can't be used again
    const again: any = await client.verify.v2.services(service.sid).verificationChecks.create({ to: "+15550104477", code: "123456" }).catch((e) => e);
    expect(again.status).toBe(404);
    expect(again.code).toBe(20404);
    // ...and Twilio deletes it once approved: fetching or changing it is 404 / 20404 too
    const gone: any = await client.verify.v2.services(service.sid).verifications(v.sid).fetch().catch((e) => e);
    expect(gone.status).toBe(404);
    expect(gone.code).toBe(20404);
    const noChange: any = await client.verify.v2.services(service.sid).verifications(v.sid).update({ status: "canceled" }).catch((e) => e);
    expect(noChange.status).toBe(404);
    // one that is still waiting can be fetched, and canceled once; after that it is gone as well
    const waiting = await client.verify.v2.services(service.sid).verifications.create({ to: "+15550104476", channel: "sms" });
    expect((await client.verify.v2.services(service.sid).verifications(waiting.sid).fetch()).status).toBe("pending");
    expect((await client.verify.v2.services(service.sid).verifications(waiting.sid).update({ status: "canceled" })).status).toBe("canceled");
    const canceled: any = await client.verify.v2.services(service.sid).verifications(waiting.sid).fetch().catch((e) => e);
    expect(canceled.code).toBe(20404);
    expect(rows().find((r) => r.sentence === "Sent a verification code to (555) 010-4477")!.title).toBe("Send code to (555) 010-4477");
    expect(rows().find((r) => r.sentence === "Checked the code from (555) 010-4477: it was right")).toBeTruthy();
    expect(rows().find((r) => r.sentence === "Checked the code from (555) 010-4477: it was wrong")).toBeTruthy();
  });

  it("refuses too many tries, bad input and unknown services in Verify's own errors", async () => {
    const service = await client.verify.v2.services.create({ friendlyName: "Strict", codeLength: 4 });
    const to = "+15550104478";
    for (let i = 0; i < 5; i++) await client.verify.v2.services(service.sid).verifications.create({ to, channel: "sms" });
    const tooMany: any = await client.verify.v2.services(service.sid).verifications.create({ to, channel: "sms" }).catch((e) => e);
    expect(tooMany.status).toBe(429);
    expect(tooMany.code).toBe(60203);
    expect(phoneAt(to).messages.at(-1)!.text).toBe("Your Strict verification code is: 1234");
    for (let i = 0; i < 5; i++) await client.verify.v2.services(service.sid).verificationChecks.create({ to, code: "9999" });
    const locked: any = await client.verify.v2.services(service.sid).verificationChecks.create({ to, code: "1234" }).catch((e) => e);
    expect(locked.status).toBe(429);
    expect(locked.code).toBe(60202);
    const badTo: any = await client.verify.v2.services(service.sid).verifications.create({ to: "nope", channel: "sms" }).catch((e) => e);
    expect(badTo.status).toBe(400);
    expect(badTo.code).toBe(60200);
    const noService: any = await client.verify.v2.services("VA" + "0".repeat(32)).verifications.create({ to, channel: "sms" }).catch((e) => e);
    expect(noService.status).toBe(404);
    await client.verify.v2.services(service.sid).remove();
    expect((await client.verify.v2.services.list()).some((s) => s.sid === service.sid)).toBe(false);
  });

  it("the code can be changed in the app's settings", async () => {
    const lk = srv.core.store.getSandbox(srv.sandbox.id)!;
    const doc = srv.core.doc(lk, srv.core.apps.get("twilio")!);
    doc.settings.verifyCode = "424242";
    const service = await client.verify.v2.services.create({ friendlyName: "Custom" });
    await client.verify.v2.services(service.sid).verifications.create({ to: "+15550104479", channel: "sms" });
    expect(phoneAt("+15550104479").messages.at(-1)!.text).toBe("Your Custom verification code is: 424242");
    expect((await client.verify.v2.services(service.sid).verificationChecks.create({ to: "+15550104479", code: "424242" })).status).toBe("approved");
    doc.settings.verifyCode = "123456";
  });

  it("Lookups says whether a number is valid and formats it", async () => {
    const ok = await client.lookups.v2.phoneNumbers(DANA).fetch();
    expect(ok.valid).toBe(true);
    expect(ok.phoneNumber).toBe(DANA);
    expect(ok.nationalFormat).toBe("(555) 010-4471");
    expect(ok.countryCode).toBe("US");
    expect(ok.callingCountryCode).toBe("1");
    const local = await client.lookups.v2.phoneNumbers("(555) 010-2290").fetch();
    expect(local.phoneNumber).toBe("+15550102290");
    const bad = await client.lookups.v2.phoneNumbers("+1555").fetch();
    expect(bad.valid).toBe(false);
    expect(bad.validationErrors).toEqual(["TOO_SHORT"]);
    expect(rows().find((r) => r.sentence === "Looked up (555) 010-4471: a valid number")!.title).toBe("Look up +15550104471");
  });
});

describe("busy spring week", () => {
  it("fills the customer's phone with the week's conversations, and its texts are in the account's log", async () => {
    const sb = srv.core.createSandbox({ name: "busy" });
    srv.core.store.setActiveSeed(sb.id, "busy-spring-week");
    const list = phones(sb.id);
    expect(list.map((p) => p.number)).toEqual(["(555) 010-4471", "(555) 010-2290", "(555) 010-8812", "(555) 010-3367"]);
    expect(list.map((p) => p.name)).toEqual(["Dana Whitfield", "Ortega Landscaping", "(555) 010-8812", "Maple Ridge HOA"]);
    expect(list.map((p) => p.tint)).toEqual(["teal", "amber", "slate", "violet"]);
    const [dana, ortega, nobody, hoa] = list as [PhoneDto, PhoneDto, PhoneDto, PhoneDto];
    expect(dana.messages.map((m) => [m.from, m.text ?? m.attachment?.name])).toEqual([
      ["app", "Hi Dana, thanks for booking with Maple Crew!"],
      ["app", "Reply YES to confirm Tuesday at 9 AM."],
      ["you", "YES"],
      ["app", "Great, you are confirmed for Tuesday at 9 AM. See you then!"],
      ["you", "gate.jpg"],
      ["you", "Gate code is 4512. The dog is friendly."],
      ["app", "Thanks! Your crew is about 15 minutes away."],
    ]);
    expect(dana.messages[4]!.attachment).toEqual({ name: "gate.jpg", size: "1.2 MB" });
    expect(dana.messages.filter((m) => m.from === "app").every((m) => m.status === "Delivered")).toBe(true);
    expect(dana.messages.filter((m) => m.from === "you").every((m) => m.status === "Sent \u00b7 your app answered 200")).toBe(true);
    const times = dana.messages.map((m) => m.at);
    expect([...times].sort((a, b) => a - b)).toEqual(times);
    expect(times[2]! - times[0]!).toBeLessThan(60 * 60_000); // the first ones are minutes apart, days ago...
    expect(Date.now() - times[0]!).toBeGreaterThan(3 * 24 * 60 * 60_000);
    expect(Date.now() - times[6]!).toBeLessThan(60 * 60_000); // ...the last ones are recent
    expect(ortega.messages).toHaveLength(1);
    expect(ortega.messages[0]!.text).toBe("Reminder: your visit is tomorrow between 9 and 11 AM.");
    expect(nobody.optedOut).toBe(true);
    expect(nobody.messages.map((m) => m.text)).toEqual(["Maple Crew: your estimate is ready. Reply STOP to opt out.", "STOP"]);
    expect(hoa.messages.map((m) => m.text)).toEqual(["Your estimate is ready to look at."]);
    // three are waiting on a reply here; Quo has three more, which makes the dashboard's six
    expect(list.filter((p) => p.unread).map((p) => p.name)).toEqual(["Dana Whitfield", "Ortega Landscaping", "Maple Ridge HOA"]);
    expect(list.filter((p) => p.messages.at(-1)!.from === "app")).toHaveLength(3);

    // the same texts are in the account's log, with real-looking ids, and the opted-out number is refused
    const c = twilio(`AC${deriveHex(sb.publicKey, 32)}`, sb.secretKey, { httpClient: new SandboxClient(srv.url) });
    const log = await c.messages.list({ limit: 50 });
    expect(log).toHaveLength(11);
    expect(log.every((m) => /^(SM|MM)[0-9a-f]{32}$/.test(m.sid))).toBe(true);
    expect(log.filter((m) => m.direction === "inbound")).toHaveLength(4);
    const refused: any = await c.messages.create({ to: "+15550108812", from: BUSINESS, body: "ping" }).catch((e) => e);
    expect(refused.code).toBe(21610);
    // and the seed is repeatable
    const again = srv.core.createSandbox({ name: "busy again" });
    srv.core.store.setActiveSeed(again.id, "busy-spring-week");
    const second = phones(again.id);
    expect(second.map((p) => p.messages.map((m) => m.text ?? m.attachment?.name))).toEqual(list.map((p) => p.messages.map((m) => m.text ?? m.attachment?.name)));
  });
});

describe("the dashboard panel", () => {
  it("adds, renames, removes phones, and refuses a number that isn't one", () => {
    const add = (input: { name?: string; number: string }) => srv.core.withLk(srv.sandbox.id, "twilio", (lk) => panel().add(lk, input));
    const p = add({ name: "Sam", number: "555-010-6000" });
    expect(p).toMatchObject({ name: "Sam", number: "(555) 010-6000", unread: false, optedOut: false, nextOutcome: "delivered", messages: [], textsFromApp: 0, repliesSent: 0 });
    expect(add({ number: "(555) 010-6000" }).id).toBe(p.id); // the same number is the same phone
    expect(() => add({ number: "hello" })).toThrow(/doesn't look like a phone number/);
    expect(panel().businessNumber).toBe("(555) 010-0199");
    expect(setPhone(p.id, { name: "" })!.name).toBe("(555) 010-6000");
    expect(setPhone("nope", { name: "x" })).toBeNull();
    srv.core.withLk(srv.sandbox.id, "twilio", (lk) => panel().remove(lk, p.id));
    expect(phones().some((x) => x.id === p.id)).toBe(false);
    expect(srv.core.withLk(srv.sandbox.id, "twilio", (lk) => panel().send(lk, "nope", { text: "hi" }))).toBeNull();
  });

  it("falls back to a sentence for a route nobody described", async () => {
    const res = await raw(`/2010-04-01/Accounts/${acct}/Nothing.json`);
    expect(res.status).toBe(404);
    expect(await res.json()).toMatchObject({ code: 20404, status: 404 });
    const row = rows().find((r) => r.path.endsWith("/Nothing.json"))!;
    expect(row.sentence).toBe("Your app asked Twilio for something this fake doesn't have (GET /2010-04-01/Accounts/" + acct + "/Nothing.json)");
    expect(row.attention).toBe(true);
    // the pipeline's own helper works with the Basic-auth key too
    expect((await api(srv, "/twilio")(`/2010-04-01/Accounts/${acct}/Messages.json`, { headers: { authorization: basic() } })).status).toBe(200);
  });
});
