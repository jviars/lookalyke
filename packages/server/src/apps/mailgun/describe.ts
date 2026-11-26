/**
 * Plain-English Activity sentences for Mailgun routes that do not write their own: reads, and failures.
 */
import { describer, plural, type DescribeCtx } from "../kit.js";

const items = (c: DescribeCtx) => (Array.isArray(c.res?.items) ? c.res.items.length : 0);
const total = (c: DescribeCtx) => (typeof c.res?.total_count === "number" ? c.res.total_count : items(c));

export const describeMailgun = describer(
  "Mailgun",
  [
    ["POST /v3/:domain/messages", (c) => ({ title: "Send email", ok: `Sent an email through ${c.params.domain}`, cant: `send an email through ${c.params.domain}` })],
    ["POST /v3/:domain/messages.mime", (c) => ({ title: "Send MIME email", ok: `Sent a raw message through ${c.params.domain}`, cant: `send a raw message through ${c.params.domain}` })],
    ["GET /v3/domains/:domain/messages/:key", (c) => ({ title: "Read stored message", ok: `Read the stored message "${c.res?.subject ?? c.params.key}" of ${c.params.domain}`, cant: "read a stored message" })],

    ["GET /v3/domains", (c) => ({ title: "List domains", ok: `Listed ${plural(total(c), "domain")}`, cant: "list domains" })],
    ["GET /v4/domains", (c) => ({ title: "List domains", ok: `Listed ${plural(total(c), "domain")}`, cant: "list domains" })],
    ["GET /v3/domains/:name", (c) => ({ title: "Read domain", ok: `Looked up the domain ${c.res?.domain?.name ?? c.params.name} (${c.res?.domain?.state ?? "unknown"})`, cant: `look up the domain ${c.params.name}` })],
    ["GET /v4/domains/:name", (c) => ({ title: "Read domain", ok: `Looked up the domain ${c.res?.domain?.name ?? c.params.name} (${c.res?.domain?.state ?? "unknown"})`, cant: `look up the domain ${c.params.name}` })],
    ["POST /v3/domains", () => ({ title: "Add domain", ok: `Added a domain`, cant: "add a domain" })],
    ["POST /v4/domains", () => ({ title: "Add domain", ok: `Added a domain`, cant: "add a domain" })],

    ["GET /v3/:domain/events", (c) => ({ title: "List events", ok: `Read ${plural(items(c), "event")} of ${c.params.domain}${c.query.get("event") ? ` (${c.query.get("event")})` : ""}`, cant: `read the events of ${c.params.domain}` })],
    ["GET /v3/:domain/events/:page", (c) => ({ title: "List events", ok: `Read the next ${plural(items(c), "event")} of ${c.params.domain}`, cant: `read the events of ${c.params.domain}` })],
    ["GET /v3/:domain/stats/total", (c) => ({ title: "Read stats", ok: `Read the delivery statistics of ${c.params.domain} (${c.query.getAll("event").join(", ") || "no events"})`, cant: `read the statistics of ${c.params.domain}` })],
    ["GET /v3/stats/total", (c) => ({ title: "Read stats", ok: `Read the account's delivery statistics (${c.query.getAll("event").join(", ") || "no events"})`, cant: "read the account's statistics" })],

    ["GET /v3/:domain/bounces", (c) => ({ title: "List bounces", ok: `Listed ${plural(items(c), "bounced address", "bounced addresses")} of ${c.params.domain}`, cant: `list the bounces of ${c.params.domain}` })],
    ["GET /v3/:domain/bounces/:address", (c) => ({ title: "Read bounce", ok: `Checked whether ${c.params.address} bounced on ${c.params.domain}: it did`, cant: `check ${c.params.address} on the bounce list` })],
    ["GET /v3/:domain/complaints", (c) => ({ title: "List complaints", ok: `Listed ${plural(items(c), "spam complaint")} of ${c.params.domain}`, cant: `list the complaints of ${c.params.domain}` })],
    ["GET /v3/:domain/complaints/:address", (c) => ({ title: "Read complaint", ok: `Checked whether ${c.params.address} complained on ${c.params.domain}: it did`, cant: `check ${c.params.address} on the complaint list` })],
    ["GET /v3/:domain/unsubscribes", (c) => ({ title: "List unsubscribes", ok: `Listed ${plural(items(c), "unsubscribed address", "unsubscribed addresses")} of ${c.params.domain}`, cant: `list the unsubscribes of ${c.params.domain}` })],
    ["GET /v3/:domain/unsubscribes/:address", (c) => ({ title: "Read unsubscribe", ok: `Checked whether ${c.params.address} unsubscribed from ${c.params.domain}: it did`, cant: `check ${c.params.address} on the unsubscribe list` })],
    ["POST /v3/:domain/bounces", (c) => ({ title: "Add to bounces", ok: `Added addresses to ${c.params.domain}'s bounce list`, cant: `add to the bounce list of ${c.params.domain}` })],
    ["POST /v3/:domain/complaints", (c) => ({ title: "Add to complaints", ok: `Added addresses to ${c.params.domain}'s complaint list`, cant: `add to the complaint list of ${c.params.domain}` })],
    ["POST /v3/:domain/unsubscribes", (c) => ({ title: "Add to unsubscribes", ok: `Added addresses to ${c.params.domain}'s unsubscribe list`, cant: `add to the unsubscribe list of ${c.params.domain}` })],

    ["GET /v3/routes", (c) => ({ title: "List routes", ok: `Listed ${plural(total(c), "route")}`, cant: "list routes" })],
    ["GET /v3/routes/match", (c) => ({ title: "Match route", ok: `Looked for the route that matches ${c.query.get("address") ?? "an address"}`, cant: "look for a matching route" })],
    ["GET /v3/routes/:id", (c) => ({ title: "Read route", ok: `Looked up the route ${c.params.id}`, cant: `look up route ${c.params.id}` })],
    ["POST /v3/routes", () => ({ title: "Create route", ok: "Made a route", cant: "create a route" })],
    ["PUT /v3/routes/:id", (c) => ({ title: "Update route", ok: `Changed route ${c.params.id}`, cant: `change route ${c.params.id}` })],
    ["DELETE /v3/routes/:id", (c) => ({ title: "Delete route", ok: `Deleted route ${c.params.id}`, cant: `delete route ${c.params.id}` })],

    ["GET /v3/domains/:domain/webhooks", (c) => ({ title: "List webhooks", ok: `Listed the webhooks of ${c.params.domain}`, cant: `list the webhooks of ${c.params.domain}` })],
    ["GET /v3/domains/:domain/webhooks/:id", (c) => ({ title: "Read webhook", ok: `Looked up the ${c.params.id} webhook of ${c.params.domain}`, cant: `look up the ${c.params.id} webhook` })],
    ["POST /v3/domains/:domain/webhooks", (c) => ({ title: "Create webhook", ok: `Created a webhook on ${c.params.domain}`, cant: `create a webhook on ${c.params.domain}` })],

    ["GET /v4/address/validate", (c) => ({ title: "Validate address", ok: `Checked ${c.query.get("address") ?? "an address"}: ${c.res?.result ?? "unknown"}`, cant: "validate an address" })],
    ["GET /v3/address/validate", (c) => ({ title: "Validate address", ok: `Checked ${c.query.get("address") ?? "an address"}: ${c.res?.is_valid ? "valid" : "not valid"}`, cant: "validate an address" })],
  ],
  (c) => ({ title: `${c.method === "GET" ? "Read" : "Call"} ${c.path.split("/").filter(Boolean)[1] ?? "/"}`.slice(0, 50), ok: `${c.method === "GET" ? "Read" : "Called"} Mailgun's ${c.path}`, cant: `${c.method === "GET" ? "read" : "change"} ${c.path}` }),
);
