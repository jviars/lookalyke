/**
 * Webhook management for a domain (`/v3/domains/:domain/webhooks`): each event id (accepted, delivered, opened, clicked,
 * unsubscribed, complained, permanent_fail, temporary_fail) has up to three URLs. Mailgun events are sent to them as
 * signed JSON (see events.ts), and also to the sandbox's own "webhooks go to" address.
 */
import type { FakeApp } from "../../define-app.js";
import { lkOf } from "../../define-app.js";
import { WEBHOOK_IDS, type MailgunState } from "./state.js";
import { asArray, domainOr404, fieldsOf, problemBody } from "./util.js";

const MAX_URLS = 3;

const hostOf = (u: string) => {
  try {
    return new URL(u).host;
  } catch {
    return u;
  }
};

export function registerWebhooks(app: FakeApp) {
  const base = "/v3/domains/:domain/webhooks";

  app.get(base, (c) => {
    const lk = lkOf<MailgunState>(c);
    const found = domainOr404(c, c.req.param("domain"));
    if ("response" in found) return found.response;
    const webhooks: Record<string, { urls: string[] }> = {};
    for (const h of lk.state.hooks) if (h.domain === found.domain.name && h.urls.length) webhooks[h.id] = { urls: h.urls };
    return c.json({ webhooks });
  });

  app.get(`${base}/:id`, (c) => {
    const lk = lkOf<MailgunState>(c);
    const found = domainOr404(c, c.req.param("domain"));
    if ("response" in found) return found.response;
    const hook = lk.state.hooks.find((h) => h.domain === found.domain.name && h.id === c.req.param("id"));
    return hook?.urls.length ? c.json({ webhook: { urls: hook.urls } }) : problemBody(c, 404, "Webhook not found");
  });

  /** Check an id and a list of URLs; returns the problem, or nothing. */
  const check = (id: string, urls: string[]): string | null => {
    if (!WEBHOOK_IDS.includes(id)) return `Invalid webhook id: ${id}. Use one of ${WEBHOOK_IDS.join(", ")}`;
    if (!urls.length) return "url parameter is missing";
    if (urls.length > MAX_URLS) return `A webhook can have at most ${MAX_URLS} urls`;
    const bad = urls.find((u) => !/^https?:\/\/[^\s]+$/i.test(u));
    return bad ? `Invalid url: ${bad}` : null;
  };

  app.post(base, async (c) => {
    const lk = lkOf<MailgunState>(c);
    const found = domainOr404(c, c.req.param("domain"));
    if ("response" in found) return found.response;
    const f = await fieldsOf(c);
    const id = f.id?.[0] ?? "";
    const urls = [...asArray(f.url), ...asArray(f.urls)].flatMap((u) => u.split(",")).map((u) => u.trim()).filter(Boolean);
    const problem = check(id, urls);
    if (problem) {
      lk.note({ sentence: `Mailgun turned down a webhook: ${problem}`, title: "Create webhook" });
      return problemBody(c, 400, problem);
    }
    let hook = lk.state.hooks.find((h) => h.domain === found.domain.name && h.id === id);
    if (!hook) lk.state.hooks.push((hook = { domain: found.domain.name, id, urls: [] }));
    hook.urls = [...new Set([...hook.urls, ...urls])].slice(0, MAX_URLS);
    lk.note({ sentence: `Set the Mailgun ${id} webhook of ${found.domain.name} to ${urls.map(hostOf).join(", ")}`, title: "Create webhook" });
    return c.json({ message: "Webhook has been created", webhook: { urls: hook.urls } });
  });

  app.put(`${base}/:id`, async (c) => {
    const lk = lkOf<MailgunState>(c);
    const found = domainOr404(c, c.req.param("domain"));
    if ("response" in found) return found.response;
    const id = c.req.param("id");
    const f = await fieldsOf(c);
    const urls = [...asArray(f.url), ...asArray(f.urls)].flatMap((u) => u.split(",")).map((u) => u.trim()).filter(Boolean);
    const problem = check(id, urls);
    if (problem) return problemBody(c, 400, problem);
    let hook = lk.state.hooks.find((h) => h.domain === found.domain.name && h.id === id);
    if (!hook) lk.state.hooks.push((hook = { domain: found.domain.name, id, urls: [] }));
    hook.urls = urls;
    lk.note({ sentence: `Changed the Mailgun ${id} webhook of ${found.domain.name} to ${urls.map(hostOf).join(", ")}`, title: "Update webhook" });
    return c.json({ message: "Webhook has been updated", webhook: { urls: hook.urls } });
  });

  app.delete(`${base}/:id`, (c) => {
    const lk = lkOf<MailgunState>(c);
    const found = domainOr404(c, c.req.param("domain"));
    if ("response" in found) return found.response;
    const id = c.req.param("id");
    const i = lk.state.hooks.findIndex((h) => h.domain === found.domain.name && h.id === id && h.urls.length);
    if (i < 0) return problemBody(c, 404, "Webhook not found");
    const [gone] = lk.state.hooks.splice(i, 1);
    lk.note({ sentence: `Deleted the Mailgun ${id} webhook of ${found.domain.name}`, title: "Delete webhook" });
    return c.json({ message: "Webhook has been deleted", webhook: { urls: gone!.urls } });
  });
}
