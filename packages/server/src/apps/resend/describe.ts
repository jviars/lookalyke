/**
 * Plain-English Activity sentences for Resend routes that do not write their own: reads, and the failures of writes
 * ("Couldn't send an email: Missing `to` field. (Resend answered 422)").
 */
import { describer, plural, type DescribeCtx } from "../kit.js";
import { people, shortSubject } from "./util.js";

const n = (c: DescribeCtx) => (Array.isArray(c.res?.data) ? c.res.data.length : 0);
const more = (c: DescribeCtx) => (c.res?.has_more ? " (more on the next page)" : "");

export const describeResend = describer(
  "Resend",
  [
    /* ----- emails ----- */
    ["POST /emails", (c) => ({ title: "Send email", ok: `Sent "${shortSubject(c.body.subject)}" to ${people(asArray(c.body.to))}`, cant: `send "${shortSubject(c.body.subject ?? "an email")}"` })],
    ["POST /emails/batch", () => ({ title: "Send batch", ok: "Sent a batch of emails", cant: "send a batch of emails" })],
    ["GET /emails", (c) => ({ title: "List emails", ok: `Listed ${plural(n(c), "sent email")}${more(c)}`, cant: "list sent emails" })],
    ["GET /emails/receiving", () => ({ title: "List received emails", ok: "Looked for received emails (this fake receives none)", cant: "list received emails" })],
    [
      "GET /emails/:id",
      (c) => ({ title: "Read email", ok: `Looked up the email "${shortSubject(c.res?.subject)}" to ${people(asArray(c.res?.to))}${c.res?.last_event ? ` (${c.res.last_event})` : ""}`, cant: `look up email ${c.params.id}` }),
    ],
    ["PATCH /emails/:id", (c) => ({ title: "Reschedule email", ok: `Rescheduled email ${c.params.id}`, cant: `reschedule email ${c.params.id}` })],
    ["POST /emails/:id/cancel", (c) => ({ title: "Cancel email", ok: `Canceled email ${c.params.id}`, cant: `cancel email ${c.params.id}` })],
    ["GET /emails/:id/attachments", (c) => ({ title: "List attachments", ok: `Listed ${plural(n(c), "attachment")} of email ${c.params.id}`, cant: `list the attachments of email ${c.params.id}` })],
    ["GET /emails/:id/attachments/:att", (c) => ({ title: "Read attachment", ok: `Looked up the attachment ${c.res?.filename ?? c.params.att}`, cant: "look up an attachment" })],
    ["GET /emails/:id/attachments/:att/download", (c) => ({ title: "Download attachment", ok: `Downloaded an attachment of email ${c.params.id}`, cant: "download an attachment" })],

    /* ----- domains ----- */
    ["POST /domains", (c) => ({ title: "Add domain", ok: `Added the domain ${c.res?.name ?? c.body.name}`, cant: `add the domain ${c.body.name ?? ""}`.trim() })],
    ["GET /domains", (c) => ({ title: "List domains", ok: `Listed ${plural(n(c), "domain")}`, cant: "list domains" })],
    ["GET /domains/:id", (c) => ({ title: "Read domain", ok: `Looked up the domain ${c.res?.name ?? c.params.id} (${c.res?.status ?? "unknown"})`, cant: `look up domain ${c.params.id}` })],
    ["PATCH /domains/:id", (c) => ({ title: "Update domain", ok: `Changed the settings of domain ${c.params.id}`, cant: `update domain ${c.params.id}` })],
    ["POST /domains/:id/verify", (c) => ({ title: "Verify domain", ok: `Verified domain ${c.params.id}`, cant: `verify domain ${c.params.id}` })],
    ["DELETE /domains/:id", (c) => ({ title: "Delete domain", ok: `Deleted domain ${c.params.id}`, cant: `delete domain ${c.params.id}` })],

    /* ----- API keys ----- */
    ["POST /api-keys", (c) => ({ title: "Create API key", ok: `Made the API key "${c.body.name}"`, cant: "create an API key" })],
    ["GET /api-keys", (c) => ({ title: "List API keys", ok: `Listed ${plural(n(c), "API key")}`, cant: "list API keys" })],
    ["PATCH /api-keys/:id", (c) => ({ title: "Update API key", ok: `Renamed API key ${c.params.id}`, cant: `update API key ${c.params.id}` })],
    ["DELETE /api-keys/:id", (c) => ({ title: "Delete API key", ok: `Deleted API key ${c.params.id}`, cant: `delete API key ${c.params.id}` })],

    /* ----- webhooks ----- */
    ["POST /webhooks", () => ({ title: "Create webhook", ok: "Created a webhook", cant: "create a webhook" })],
    ["GET /webhooks", (c) => ({ title: "List webhooks", ok: `Listed ${plural(n(c), "webhook")}`, cant: "list webhooks" })],
    ["GET /webhooks/:id", (c) => ({ title: "Read webhook", ok: `Looked up webhook ${c.params.id}`, cant: `look up webhook ${c.params.id}` })],
    ["PATCH /webhooks/:id", (c) => ({ title: "Update webhook", ok: `Changed webhook ${c.params.id}`, cant: `update webhook ${c.params.id}` })],
    ["DELETE /webhooks/:id", (c) => ({ title: "Delete webhook", ok: `Deleted webhook ${c.params.id}`, cant: `delete webhook ${c.params.id}` })],

    /* ----- segments, contacts, broadcasts ----- */
    ["POST /segments", (c) => ({ title: "Create segment", ok: `Made the segment "${c.body.name}"`, cant: "create a segment" })],
    ["GET /segments", (c) => ({ title: "List segments", ok: `Listed ${plural(n(c), "segment")}`, cant: "list segments" })],
    ["GET /segments/:id", (c) => ({ title: "Read segment", ok: `Looked up the segment ${c.res?.name ?? c.params.id}`, cant: `look up segment ${c.params.id}` })],
    ["PATCH /segments/:id", (c) => ({ title: "Update segment", ok: `Renamed segment ${c.params.id}`, cant: `update segment ${c.params.id}` })],
    ["DELETE /segments/:id", (c) => ({ title: "Delete segment", ok: `Deleted segment ${c.params.id}`, cant: `delete segment ${c.params.id}` })],
    ["GET /segments/:id/contacts", (c) => ({ title: "List segment contacts", ok: `Listed ${plural(n(c), "contact")} in segment ${c.params.id}`, cant: `list the contacts of segment ${c.params.id}` })],
    ["POST /audiences", (c) => ({ title: "Create audience", ok: `Made the audience "${c.body.name}"`, cant: "create an audience" })],
    ["GET /audiences", (c) => ({ title: "List audiences", ok: `Listed ${plural(n(c), "audience")}`, cant: "list audiences" })],
    ["GET /audiences/:id", (c) => ({ title: "Read audience", ok: `Looked up the audience ${c.res?.name ?? c.params.id}`, cant: `look up audience ${c.params.id}` })],
    ["DELETE /audiences/:id", (c) => ({ title: "Delete audience", ok: `Deleted audience ${c.params.id}`, cant: `delete audience ${c.params.id}` })],
    ["POST /audiences/:aid/contacts", (c) => ({ title: "Add contact", ok: `Added ${c.body.email} to audience ${c.params.aid}`, cant: `add ${c.body.email ?? "a contact"} to audience ${c.params.aid}` })],
    ["GET /audiences/:aid/contacts", (c) => ({ title: "List contacts", ok: `Listed ${plural(n(c), "contact")} in audience ${c.params.aid}`, cant: `list the contacts of audience ${c.params.aid}` })],
    ["GET /audiences/:aid/contacts/:id", (c) => ({ title: "Read contact", ok: `Looked up the contact ${c.res?.email ?? c.params.id}`, cant: `look up contact ${c.params.id}` })],
    ["DELETE /audiences/:aid/contacts/:id", (c) => ({ title: "Delete contact", ok: `Removed contact ${c.params.id}`, cant: `remove contact ${c.params.id}` })],
    ["POST /contacts", (c) => ({ title: "Add contact", ok: `Added ${c.body.email} as a contact`, cant: `add ${c.body.email ?? "a contact"}` })],
    ["GET /contacts", (c) => ({ title: "List contacts", ok: `Listed ${plural(n(c), "contact")}${more(c)}`, cant: "list contacts" })],
    ["GET /contacts/:id", (c) => ({ title: "Read contact", ok: `Looked up the contact ${c.res?.email ?? c.params.id}`, cant: `look up contact ${c.params.id}` })],
    ["PATCH /contacts/:id", (c) => ({ title: "Update contact", ok: `Updated contact ${c.params.id}`, cant: `update contact ${c.params.id}` })],
    ["DELETE /contacts/:id", (c) => ({ title: "Delete contact", ok: `Removed contact ${c.params.id}`, cant: `remove contact ${c.params.id}` })],
    ["GET /contacts/:id/segments", (c) => ({ title: "List contact segments", ok: `Listed the segments of contact ${c.params.id}`, cant: "list a contact's segments" })],
    ["POST /broadcasts", (c) => ({ title: "Create broadcast", ok: `Made the broadcast "${c.body.name ?? c.body.subject}"`, cant: "create a broadcast" })],
    ["GET /broadcasts", (c) => ({ title: "List broadcasts", ok: `Listed ${plural(n(c), "broadcast")}`, cant: "list broadcasts" })],
    ["GET /broadcasts/:id", (c) => ({ title: "Read broadcast", ok: `Looked up the broadcast ${c.res?.name ?? c.params.id} (${c.res?.status ?? "unknown"})`, cant: `look up broadcast ${c.params.id}` })],
    ["PATCH /broadcasts/:id", (c) => ({ title: "Update broadcast", ok: `Changed broadcast ${c.params.id}`, cant: `update broadcast ${c.params.id}` })],
    ["POST /broadcasts/:id/send", (c) => ({ title: "Send broadcast", ok: `Sent broadcast ${c.params.id}`, cant: `send broadcast ${c.params.id}` })],
    ["DELETE /broadcasts/:id", (c) => ({ title: "Delete broadcast", ok: `Deleted broadcast ${c.params.id}`, cant: `delete broadcast ${c.params.id}` })],
  ],
  (c) => ({ title: `${c.method === "GET" ? "Read" : "Call"} ${c.path.split("/").filter(Boolean)[0] ?? "/"}`.slice(0, 50), ok: `${c.method === "GET" ? "Read" : "Called"} Resend's ${c.path}`, cant: `${c.method === "GET" ? "read" : "change"} ${c.path}` }),
);

const asArray = (v: unknown): string[] => (Array.isArray(v) ? v.map(String) : typeof v === "string" ? [v] : []);
