/**
 * Google > Gmail: the few endpoints that live INSIDE the emulator next to emulate's Gmail routes.
 *
 * emulate's plugin has messages, threads, labels, drafts, history and settings. It has no `users.getProfile`, and its
 * `messages.send` answers with a full message and a made-up id. These routes answer first: `profile`, and `send` with
 * Gmail's own answer ({id, threadId, labelIds}), 16-hex ids, the "Recipient address required" check, and delivery to
 * any other test user in the sandbox (send from Dana to Alex and it lands in Alex's inbox).
 */
import crypto from "node:crypto";
import { getGoogleStore, seedFromConfig } from "@emulators/google";
import type { Store } from "@emulators/core";
import { gErr } from "./shared.js";

const hex16 = () => crypto.randomBytes(8).toString("hex");
const unauth = () => gErr(401, "Request had invalid authentication credentials. Expected OAuth 2 access token, login cookie or other valid authentication credential. See https://developers.google.com/identity/sign-in/web/devconsole-project.", { reason: "authError" });

/** The header value of a raw RFC 822 message (first match, unfolded). */
function header(raw: string, name: string): string {
  const head = raw.split(/\r?\n\r?\n/)[0] ?? "";
  const m = new RegExp(`^${name}:[ \\t]*((?:.*(?:\\r?\\n[ \\t].*)*))`, "im").exec(head);
  return m ? m[1]!.replace(/\r?\n[ \t]+/g, " ").trim() : "";
}

export const addressesIn = (value: string): string[] => [...value.matchAll(/[^\s<>,;"']+@[^\s<>,;"']+/g)].map((m) => m[0].toLowerCase().replace(/[.,;]+$/, ""));

export function registerGmail(app: any, store: Store) {
  const gs = getGoogleStore(store);
  const who = (c: any): string | null => c.get("authUser")?.login ?? null;
  const mismatch = (c: any, email: string) => c.req.param("userId") !== "me" && c.req.param("userId") !== email;

  app.get("/gmail/v1/users/:userId/profile", (c: any) => {
    const email = who(c);
    if (!email) return unauth();
    if (mismatch(c, email)) return gErr(404, "Requested entity was not found.", { reason: "notFound" });
    const msgs = gs.messages.findBy("user_email", email);
    const newest = msgs.reduce((m, x) => (BigInt(x.history_id || "0") > m ? BigInt(x.history_id || "0") : m), 0n);
    return c.json({ emailAddress: email, messagesTotal: msgs.length, threadsTotal: new Set(msgs.map((m) => m.thread_id)).size, historyId: String(newest || 1n) });
  });

  app.post("/gmail/v1/users/:userId/messages/send", async (c: any) => sendMessage(c));
  app.post("/upload/gmail/v1/users/:userId/messages/send", async (c: any) => sendMessage(c));

  async function sendMessage(c: any) {
    const email = who(c);
    if (!email) return unauth();
    if (mismatch(c, email)) return gErr(404, "Requested entity was not found.", { reason: "notFound" });
    const ct = c.req.header("content-type") ?? "";
    let rawMime = "";
    let threadId: string | undefined;
    if (/^message\/rfc822/i.test(ct)) rawMime = await c.req.text();
    else {
      const b = await c.req.json().catch(() => null);
      if (!b || typeof b !== "object") return gErr(400, "Invalid JSON payload received.", { reason: "parseError" });
      if (typeof b.raw !== "string" || !b.raw) return gErr(400, "'raw' RFC822 payload message string or uploading message via /upload/* URL required", { reason: "invalidArgument" });
      if (!/^[A-Za-z0-9_\-+/=\s]*$/.test(b.raw)) return gErr(400, "Invalid value for ByteString", { reason: "invalidArgument" });
      rawMime = Buffer.from(b.raw, "base64url").toString("utf8");
      threadId = typeof b.threadId === "string" ? b.threadId : undefined;
    }
    const recipients = [...addressesIn(header(rawMime, "To")), ...addressesIn(header(rawMime, "Cc")), ...addressesIn(header(rawMime, "Bcc"))];
    if (!recipients.length) return gErr(400, "Recipient address required", { reason: "invalidArgument" });
    if (threadId && !gs.messages.findBy("user_email", email).some((m) => m.thread_id === threadId)) threadId = undefined;
    const id = hex16();
    // A reply joins the conversation it answers; anything else starts a new one, named like its first message (as Gmail does).
    const replyTo = (header(rawMime, "In-Reply-To") || header(rawMime, "References").split(/\s+/).pop() || "").trim();
    threadId ??= replyTo ? gs.messages.findBy("user_email", email).find((m) => m.message_id === replyTo)?.thread_id : undefined;
    threadId ??= id;
    const date = header(rawMime, "Date");
    const sent = rawMime.replace(/^(Bcc:.*\r?\n(?:[ \t].*\r?\n)*)/im, "");
    seedFromConfig(store, "", { messages: [{ id, thread_id: threadId, user_email: email, raw: Buffer.from(sent).toString("base64url"), label_ids: ["SENT"], ...(date && !Number.isNaN(Date.parse(date)) ? { date: new Date(date).toISOString() } : {}) }] });
    const row = gs.messages.findOneBy("gmail_id", id);
    // A copy lands in the inbox of any other test user the message is addressed to.
    for (const to of new Set(recipients)) {
      if (to === email || !gs.users.findOneBy("email", to)) continue;
      const copy = hex16();
      const theirs = replyTo ? gs.messages.findBy("user_email", to).find((m) => m.message_id === replyTo)?.thread_id : undefined;
      seedFromConfig(store, "", { messages: [{ id: copy, thread_id: theirs ?? copy, user_email: to, raw: Buffer.from(rawMime).toString("base64url"), label_ids: ["INBOX", "UNREAD"] }] });
    }
    return c.json({ id, threadId: row?.thread_id ?? id, labelIds: ["SENT"] });
  }
}
