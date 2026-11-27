/**
 * The account side of Resend: domains (with their DNS records), API keys, and webhook management.
 *
 * API keys made here work: the token carries the sandbox (see `Lk.token`), is kept only as a hash, and stops working
 * when the key is deleted. A `sending_access` key can send email and nothing else, as on Resend.
 */
import crypto from "node:crypto";
import { currentLk, isInternal, type EmulatorParts } from "../kit.js";
import { RESEND_EVENTS, emitEvent, newSigningSecret } from "./events.js";
import { releaseDueBroadcasts } from "./audience.js";
import { releaseDue } from "./emails.js";
import { db, type Db, type Domain, type Hook } from "./store.js";
import { badJson, fail, invalidId, isSending, isUuid, iso, jsonBody, list, notFound, paginate, pg, problem, sha256, validation } from "./util.js";

const REGIONS = ["us-east-1", "eu-west-1", "sa-east-1", "ap-northeast-1"];
const DOMAIN_OK = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/i;

/* ---------- the middleware every request passes ---------- */

/** Sends scheduled emails that are due, and checks keys made through `POST /api-keys`. */
export function registerGate({ app, store, baseUrl }: EmulatorParts) {
  app.use("*", async (c: any, next: () => Promise<void>) => {
    const lk = currentLk();
    if (!lk) return next();
    const d = db(store);
    releaseDue(lk, d);
    releaseDueBroadcasts(lk, d, baseUrl);
    const token = /^Bearer\s+(.+)$/i.exec(c.req.header("authorization") ?? "")?.[1]?.trim();
    if (token && !isInternal(lk) && token !== lk.sandbox.secretKey && token !== lk.sandbox.publicKey) {
      const sending = isSending(c.req.method, new URL(c.req.url).pathname);
      const key = d.keys.all().find((k) => k.token === sha256(token));
      if (!key) {
        lk.note({ sentence: "Resend turned away a request: its API key was deleted, or never made in this sandbox", attention: true, why: { text: "Keys made with POST /api-keys work until they are deleted. This one is not on the list.", linkLabel: "See Connect", to: "/services/resend" } });
        return fail(c, validation("API key is invalid. It was never made in this sandbox, or it was deleted.", sending ? 401 : 400));
      }
      d.keys.update(key.id, { last_used_at: iso(lk.now()) });
      if (key.permission === "sending_access" && !sending) {
        lk.note({ sentence: `Resend turned away a request: the API key "${key.name}" can only send email`, attention: true, why: { text: "Keys made with permission sending_access can call POST /emails and POST /emails/batch, and nothing else.", linkLabel: "See Connect", to: "/services/resend" } });
        return fail(c, problem(401, "restricted_api_key", "This API key is restricted to only send emails."));
      }
    }
    await next();
  });
}

/* ---------- domains ---------- */

function recordsFor(region: string, status: string, trackingSubdomain: string | null): Array<Record<string, unknown>> {
  const dkim = `p=MIGfMA0GCSqGSIb3DQEBAQUAA4GNADCBiQKBgQ${crypto.randomBytes(100).toString("base64")}QAB`;
  return [
    { record: "SPF", name: "send", type: "MX", ttl: "Auto", status, value: `feedback-smtp.${region}.amazonses.com`, priority: 10 },
    { record: "SPF", name: "send", value: "v=spf1 include:amazonses.com ~all", type: "TXT", ttl: "Auto", status },
    { record: "DKIM", name: "resend._domainkey", value: dkim, type: "TXT", status, ttl: "Auto" },
    ...(trackingSubdomain ? [{ record: "Tracking", name: trackingSubdomain, type: "CNAME", value: "links1.resend-dns.com", ttl: "Auto", status }] : []),
  ];
}

const domainRow = (x: Domain) => ({
  id: x.uuid,
  name: x.name,
  status: x.status,
  created_at: pg(x.created_at),
  region: x.region,
  open_tracking: x.open_tracking,
  click_tracking: x.click_tracking,
  capabilities: x.capabilities,
});

// tracking_subdomain is there only when one is set (the SDK's `tracking_subdomain?: string`), never null.
const domainFull = (x: Domain) => ({ object: "domain", ...domainRow(x), ...(x.tracking_subdomain ? { tracking_subdomain: x.tracking_subdomain } : {}), records: x.records });

const domainEvent = (x: Domain) => ({ id: x.uuid, name: x.name, status: x.status, created_at: x.created_at, region: x.region, records: x.records });

function readCapabilities(v: unknown, base = { sending: "enabled", receiving: "disabled" }): { value: { sending: string; receiving: string } } | { message: string } {
  if (v === undefined || v === null) return { value: base };
  if (typeof v !== "object") return { message: "Invalid `capabilities` field. It must be an object." };
  const c = v as Record<string, unknown>;
  const out = { sending: String(c.sending ?? base.sending), receiving: String(c.receiving ?? base.receiving) };
  if (![out.sending, out.receiving].every((x) => x === "enabled" || x === "disabled")) return { message: "Invalid `capabilities` field. Each capability must be `enabled` or `disabled`." };
  if (out.sending === "disabled" && out.receiving === "disabled") return { message: "At least one capability must be enabled." };
  return { value: out };
}

export function registerDomains({ app, store }: EmulatorParts) {
  const here = () => ({ lk: currentLk()!, d: db(store) });
  const find = (c: any, d: Db): { x?: Domain; err?: Response } => {
    const id = c.req.param("id");
    if (!isUuid(id)) return { err: fail(c, invalidId("id")) };
    const x = d.domains.findOneBy("uuid", id.toLowerCase());
    return x ? { x } : { err: fail(c, notFound("Domain")) };
  };

  app.post("/domains", async (c: any) => {
    const { lk, d } = here();
    const body = await jsonBody(c);
    if (!body) return fail(c, badJson());
    if (!body.name) return fail(c, problem(422, "missing_required_field", "Missing `name` field."));
    const name = String(body.name).trim().toLowerCase();
    if (!DOMAIN_OK.test(name)) return fail(c, validation("Invalid `name` field. It must be a domain name such as `example.com`."));
    const region = body.region === undefined ? "us-east-1" : String(body.region);
    if (!REGIONS.includes(region)) return fail(c, problem(422, "invalid_region", `Invalid \`region\` field. It must be one of: ${REGIONS.join(", ")}.`));
    if (d.domains.findOneBy("name", name)) return fail(c, validation(`The \`${name}\` domain has been registered already.`, 403));
    const caps = readCapabilities(body.capabilities);
    if ("message" in caps) return fail(c, validation(caps.message));
    const tracking = typeof body.tracking_subdomain === "string" && body.tracking_subdomain ? body.tracking_subdomain : null;
    const made = d.domains.insert({
      uuid: crypto.randomUUID(),
      name,
      status: "not_started",
      region,
      records: recordsFor(region, "not_started", tracking),
      open_tracking: body.open_tracking ?? true,
      click_tracking: body.click_tracking ?? false,
      tracking_subdomain: tracking,
      tls: body.tls === "enforced" ? "enforced" : "opportunistic",
      capabilities: caps.value,
    } as any);
    d.domains.update(made.id, { created_at: iso(lk.now()) });
    const x = d.domains.get(made.id)!;
    emitEvent(lk, d, "domain.created", domainEvent(x), `Sent domain.created to your app for ${name}`);
    lk.note({ sentence: `Added the domain ${name} to Resend. Its DNS records are waiting to be verified`, title: "Add domain" });
    const { object: _o, ...rest } = domainFull(x);
    return c.json(rest, 201);
  });

  app.get("/domains", (c: any) => {
    const { d } = here();
    const page = paginate([...d.domains.all()].reverse(), new URL(c.req.url).searchParams, "all");
    return c.json(list(page.data.map(domainRow), page.has_more));
  });

  app.get("/domains/:id", (c: any) => {
    const f = find(c, here().d);
    return f.err ?? c.json(domainFull(f.x!));
  });

  app.patch("/domains/:id", async (c: any) => {
    const { lk, d } = here();
    const f = find(c, d);
    if (f.err) return f.err;
    const body = await jsonBody(c);
    if (!body) return fail(c, badJson());
    const caps = readCapabilities(body.capabilities, f.x!.capabilities);
    if ("message" in caps) return fail(c, validation(caps.message));
    const tracking = typeof body.tracking_subdomain === "string" && body.tracking_subdomain ? body.tracking_subdomain : f.x!.tracking_subdomain;
    d.domains.update(f.x!.id, {
      open_tracking: body.open_tracking ?? f.x!.open_tracking,
      click_tracking: body.click_tracking ?? f.x!.click_tracking,
      tls: body.tls === "enforced" || body.tls === "opportunistic" ? body.tls : f.x!.tls,
      capabilities: caps.value,
      tracking_subdomain: tracking,
    });
    const x = d.domains.get(f.x!.id)!;
    emitEvent(lk, d, "domain.updated", domainEvent(x), `Sent domain.updated to your app for ${x.name}`);
    lk.note({ sentence: `Changed the settings of ${x.name} on Resend`, title: "Update domain" });
    return c.json({ object: "domain", id: x.uuid });
  });

  app.post("/domains/:id/verify", (c: any) => {
    const { lk, d } = here();
    const f = find(c, d);
    if (f.err) return f.err;
    d.domains.update(f.x!.id, { status: "verified", records: f.x!.records.map((r) => ({ ...r, status: "verified" })) });
    const x = d.domains.get(f.x!.id)!;
    emitEvent(lk, d, "domain.updated", domainEvent(x), `Sent domain.updated to your app for ${x.name}`);
    lk.note({ sentence: `Verified the domain ${x.name} on Resend (the fake checks DNS for you: it is verified at once)`, title: "Verify domain" });
    return c.json({ object: "domain", id: x.uuid });
  });

  app.delete("/domains/:id", (c: any) => {
    const { lk, d } = here();
    const f = find(c, d);
    if (f.err) return f.err;
    d.domains.delete(f.x!.id);
    emitEvent(lk, d, "domain.deleted", domainEvent(f.x!), `Sent domain.deleted to your app for ${f.x!.name}`);
    lk.note({ sentence: `Removed the domain ${f.x!.name} from Resend`, title: "Delete domain" });
    return c.json({ object: "domain", id: f.x!.uuid, deleted: true });
  });
}

/* ---------- API keys ---------- */

export function registerKeys({ app, store }: EmulatorParts) {
  const here = () => ({ lk: currentLk()!, d: db(store) });

  app.post("/api-keys", async (c: any) => {
    const { lk, d } = here();
    const body = await jsonBody(c);
    if (!body) return fail(c, badJson());
    if (!body.name) return fail(c, problem(422, "missing_required_field", "Missing `name` field."));
    const name = String(body.name);
    if (name.length > 50) return fail(c, validation("Invalid `name` field. It can be at most 50 characters."));
    const permission = body.permission ?? "full_access";
    if (permission !== "full_access" && permission !== "sending_access") return fail(c, validation("Invalid `permission` field. It must be `full_access` or `sending_access`."));
    const token = lk.token("re_");
    const made = d.keys.insert({ uuid: crypto.randomUUID(), name, token: sha256(token), permission, domain_id: typeof body.domain_id === "string" ? body.domain_id : null, last_used_at: null });
    d.keys.update(made.id, { created_at: iso(lk.now()) });
    lk.note({ sentence: `Made the Resend API key "${name}"${permission === "sending_access" ? " (it can only send email)" : ""}. It works against this sandbox`, title: "Create API key" });
    return c.json({ id: made.uuid, object: "api_key", token }, 201);
  });

  app.get("/api-keys", (c: any) => {
    const { d } = here();
    const page = paginate([...d.keys.all()].reverse(), new URL(c.req.url).searchParams, "all");
    return c.json(list(page.data.map((k) => ({ id: k.uuid, name: k.name, created_at: pg(k.created_at), last_used_at: pg(k.last_used_at) })), page.has_more));
  });

  app.patch("/api-keys/:id", async (c: any) => {
    const { d } = here();
    const id = c.req.param("id");
    if (!isUuid(id)) return fail(c, invalidId("id"));
    const k = d.keys.findOneBy("uuid", id.toLowerCase());
    if (!k) return fail(c, notFound("API key"));
    const body = await jsonBody(c);
    if (!body) return fail(c, badJson());
    if (typeof body.name === "string" && body.name) d.keys.update(k.id, { name: body.name });
    return c.json({ object: "api_key", id: k.uuid });
  });

  app.delete("/api-keys/:id", (c: any) => {
    const { lk, d } = here();
    const id = c.req.param("id");
    if (!isUuid(id)) return fail(c, invalidId("id"));
    const k = d.keys.findOneBy("uuid", id.toLowerCase());
    if (!k) return fail(c, notFound("API key"));
    d.keys.delete(k.id);
    lk.note({ sentence: `Deleted the Resend API key "${k.name}". It stops working now`, title: "Delete API key" });
    return c.json({});
  });
}

/* ---------- webhook management ---------- */

const hookRow = (h: Hook) => ({ id: h.uuid, created_at: pg(h.created_at), status: h.status, endpoint: h.endpoint, events: h.events });

function readEvents(v: unknown): { events: string[] } | { message: string } {
  if (!Array.isArray(v) || v.length === 0 || v.some((e) => typeof e !== "string")) return { message: "Invalid `events` field. It must be a list of event names such as `email.delivered`." };
  const bad = (v as string[]).find((e) => !RESEND_EVENTS.includes(e));
  return bad ? { message: `Invalid event type \`${bad}\`. Use one of: ${RESEND_EVENTS.join(", ")}.` } : { events: [...new Set(v as string[])] };
}

export function registerWebhooks({ app, store }: EmulatorParts) {
  const here = () => ({ lk: currentLk()!, d: db(store) });
  const find = (c: any, d: Db): { h?: Hook; err?: Response } => {
    const id = c.req.param("id");
    if (!isUuid(id)) return { err: fail(c, invalidId("id")) };
    const h = d.hooks.findOneBy("uuid", id.toLowerCase());
    return h ? { h } : { err: fail(c, notFound("Webhook")) };
  };
  const hostOf = (u: string) => {
    try {
      return new URL(u).host;
    } catch {
      return u;
    }
  };

  app.post("/webhooks", async (c: any) => {
    const { lk, d } = here();
    const body = await jsonBody(c);
    if (!body) return fail(c, badJson());
    if (!body.endpoint) return fail(c, problem(422, "missing_required_field", "Missing `endpoint` field."));
    if (body.events === undefined) return fail(c, problem(422, "missing_required_field", "Missing `events` field."));
    if (typeof body.endpoint !== "string" || !/^https?:\/\/[^\s]+$/i.test(body.endpoint)) return fail(c, validation("Invalid `endpoint` field. It must be a URL such as `https://example.com/webhooks/resend`."));
    const read = readEvents(body.events);
    if ("message" in read) return fail(c, validation(read.message));
    const made = d.hooks.insert({ uuid: crypto.randomUUID(), endpoint: body.endpoint, events: read.events, status: "enabled", secret: newSigningSecret() });
    d.hooks.update(made.id, { created_at: iso(lk.now()) });
    lk.note({ sentence: `Created a Resend webhook to ${hostOf(body.endpoint)} for ${read.events.length} event${read.events.length === 1 ? "" : "s"}`, title: "Create webhook" });
    return c.json({ object: "webhook", id: made.uuid, signing_secret: made.secret }, 201);
  });

  app.get("/webhooks", (c: any) => {
    const { d } = here();
    const page = paginate([...d.hooks.all()].reverse(), new URL(c.req.url).searchParams, 20);
    return c.json(list(page.data.map(hookRow), page.has_more));
  });

  app.get("/webhooks/:id", (c: any) => {
    const f = find(c, here().d);
    return f.err ?? c.json({ object: "webhook", ...hookRow(f.h!), signing_secret: f.h!.secret });
  });

  app.patch("/webhooks/:id", async (c: any) => {
    const { lk, d } = here();
    const f = find(c, d);
    if (f.err) return f.err;
    const body = await jsonBody(c);
    if (!body) return fail(c, badJson());
    const patch: Partial<Hook> = {};
    if (body.endpoint !== undefined) {
      if (typeof body.endpoint !== "string" || !/^https?:\/\/[^\s]+$/i.test(body.endpoint)) return fail(c, validation("Invalid `endpoint` field. It must be a URL."));
      patch.endpoint = body.endpoint;
    }
    if (body.events !== undefined) {
      const read = readEvents(body.events);
      if ("message" in read) return fail(c, validation(read.message));
      patch.events = read.events;
    }
    if (body.status !== undefined) {
      if (body.status !== "enabled" && body.status !== "disabled") return fail(c, validation("Invalid `status` field. It must be `enabled` or `disabled`."));
      patch.status = body.status;
    }
    d.hooks.update(f.h!.id, patch);
    lk.note({ sentence: `Changed the Resend webhook to ${hostOf(patch.endpoint ?? f.h!.endpoint)}${patch.status ? ` (now ${patch.status})` : ""}`, title: "Update webhook" });
    return c.json({ object: "webhook", id: f.h!.uuid });
  });

  app.delete("/webhooks/:id", (c: any) => {
    const { lk, d } = here();
    const f = find(c, d);
    if (f.err) return f.err;
    d.hooks.delete(f.h!.id);
    lk.note({ sentence: `Deleted the Resend webhook to ${hostOf(f.h!.endpoint)}`, title: "Delete webhook" });
    return c.json({ object: "webhook", id: f.h!.uuid, deleted: true });
  });
}

