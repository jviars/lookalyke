/** The customer's phone (Quo, Twilio) and the test inbox (Resend, Mailgun). */
import type { Hono } from "hono";
import type { AppDefinition, PhonePanel, TextOutcome } from "../define-app.js";
import { HttpError, notFound } from "../errors.js";
import { hasRecords } from "./apps.js";
import { appOf, bodyOf, optBool, optStr, plain, reqStr, sandboxOf, type Deps } from "./util.js";

const OUTCOMES: TextOutcome[] = ["delivered", "fails", "never"];

export function mountPanels(api: Hono, deps: Deps) {
  const { core } = deps;

  const phonePanel = (def: AppDefinition<any>): PhonePanel<any> => {
    if (!def.phone) throw notFound(`${def.name} has no customer's phone.`);
    return def.phone;
  };
  const gone = () => notFound("There's no phone like that.");

  api.get("/apps/:id/phones", (c) => {
    const sb = sandboxOf(c, deps);
    const def = appOf(c, deps);
    const panel = phonePanel(def);
    if (!hasRecords(deps, sb, def)) return c.json({ businessNumber: panel.businessNumber, phones: [] });
    return c.json({ businessNumber: panel.businessNumber, phones: core.withLk(sb.id, def.id, (lk) => panel.list(lk)) });
  });

  api.post("/apps/:id/phones", async (c) => {
    const sb = sandboxOf(c, deps);
    const def = appOf(c, deps);
    const panel = phonePanel(def);
    const b = await bodyOf(c);
    const number = reqStr(b, "number", { max: 40, label: "The phone number" });
    const name = optStr(b, "name", { max: 80, label: "The name" });
    return c.json(await plain(() => core.withLk(sb.id, def.id, (lk) => panel.add(lk, { name, number }))));
  });

  api.patch("/apps/:id/phones/:phoneId", async (c) => {
    const sb = sandboxOf(c, deps);
    const def = appOf(c, deps);
    const panel = phonePanel(def);
    const b = await bodyOf(c);
    const patch: { name?: string; optedOut?: boolean; nextOutcome?: TextOutcome } = {};
    const name = optStr(b, "name", { max: 80, label: "The name" });
    if (name !== undefined) patch.name = name;
    const optedOut = optBool(b, "optedOut");
    if (optedOut !== undefined) patch.optedOut = optedOut;
    if (b.nextOutcome !== undefined) {
      if (!OUTCOMES.includes(b.nextOutcome as TextOutcome)) throw new HttpError(400, "nextOutcome has to be delivered, fails or never.");
      patch.nextOutcome = b.nextOutcome as TextOutcome;
    }
    const phone = await plain(() => core.withLk(sb.id, def.id, (lk) => panel.update(lk, c.req.param("phoneId"), patch)));
    if (!phone) throw gone();
    return c.json(phone);
  });

  api.delete("/apps/:id/phones/:phoneId", (c) => {
    const sb = sandboxOf(c, deps);
    const def = appOf(c, deps);
    const panel = phonePanel(def);
    const id = c.req.param("phoneId");
    const found = core.withLk(sb.id, def.id, (lk) => {
      if (!panel.list(lk).some((p) => p.id === id)) return false;
      panel.remove(lk, id);
      return true;
    });
    if (!found) throw gone();
    return c.json({ ok: true });
  });

  api.post("/apps/:id/phones/:phoneId/messages", async (c) => {
    const sb = sandboxOf(c, deps);
    const def = appOf(c, deps);
    const panel = phonePanel(def);
    const b = await bodyOf(c);
    const text = optStr(b, "text", { max: 1600, label: "The text" });
    let attachment: { name: string; size: string } | undefined;
    if (b.attachment !== undefined) {
      const a = b.attachment as Record<string, unknown> | null;
      if (!a || typeof a !== "object" || typeof a.name !== "string" || typeof a.size !== "string" || a.name.length > 120 || a.size.length > 20) throw new HttpError(400, "attachment has to be { name, size } as text.");
      attachment = { name: a.name, size: a.size };
    }
    if (!text && !attachment) throw new HttpError(400, "Send some text or a picture.");
    const sent = await plain(() => core.withLkAsync(sb.id, def.id, async (lk) => panel.send(lk, c.req.param("phoneId"), { text, attachment })));
    if (!sent) throw gone();
    return c.json(sent);
  });

  api.post("/apps/:id/phones/:phoneId/read", (c) => {
    const sb = sandboxOf(c, deps);
    const def = appOf(c, deps);
    const panel = phonePanel(def);
    core.withLk(sb.id, def.id, (lk) => panel.markRead(lk, c.req.param("phoneId")));
    return c.json({ ok: true });
  });

  api.get("/apps/:id/inbox", (c) => {
    const sb = sandboxOf(c, deps);
    const def = appOf(c, deps);
    if (!def.inbox) throw notFound(`${def.name} has no test inbox.`);
    if (!hasRecords(deps, sb, def)) return c.json([]);
    const mail = core.withLk(sb.id, def.id, (lk) => def.inbox!.list(lk));
    return c.json(mail.map((m) => ({ ...m, appId: def.id })).sort((a, b) => b.at - a.at));
  });
}
