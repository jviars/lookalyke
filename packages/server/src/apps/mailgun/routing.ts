/**
 * Routes (`/v3/routes`): the rules Mailgun uses for INBOUND mail. They are stored and answered as Mailgun does, and
 * `GET /v3/routes/match?address=` says which one an address would hit. This fake does not receive mail, so a route never
 * fires on its own.
 */
import type { FakeApp } from "../../define-app.js";
import { lkOf } from "../../define-app.js";
import { randomHex } from "../../ids.js";
import { rfc, type MailgunState, type MgRoute } from "./state.js";
import { fieldsOf, problemBody } from "./util.js";

const view = (r: MgRoute) => ({ actions: r.actions, created_at: rfc(r.created_at), description: r.description, expression: r.expression, id: r.id, priority: r.priority });

/** Does an expression hold for a recipient? Understands `match_recipient("regex")`, `catch_all()`, and `and` / `or` between them. */
function matches(expression: string, address: string): boolean {
  const parts = expression.split(/\s+(?:and|&&)\s+/i);
  return parts.every((part) => {
    if (/^\s*catch_all\(\)\s*$/i.test(part)) return true;
    const m = /^\s*match_recipient\(\s*["'](.*)["']\s*\)\s*$/i.exec(part);
    if (!m) return false;
    try {
      return new RegExp(`^(?:${m[1]})$`, "i").test(address);
    } catch {
      return false;
    }
  });
}

function readRoute(f: Record<string, string[]>): { route: Omit<MgRoute, "id" | "created_at"> } | { error: string } {
  const expression = f.expression?.[0];
  const actions = f.action ?? f.actions ?? [];
  if (!expression) return { error: "Missing required parameter: expression" };
  if (!actions.length) return { error: "Missing required parameter: action" };
  const priority = f.priority?.[0] === undefined ? 0 : Number.parseInt(f.priority[0], 10);
  if (Number.isNaN(priority)) return { error: "priority must be a number" };
  return { route: { expression, actions, priority, description: f.description?.[0] ?? "" } };
}

export function registerRoutes(app: FakeApp) {
  app.get("/v3/routes", (c) => {
    const lk = lkOf<MailgunState>(c);
    const q = new URL(c.req.url).searchParams;
    const limit = Math.min(1000, Math.max(1, Number.parseInt(q.get("limit") ?? "100", 10) || 100));
    const skip = Math.max(0, Number.parseInt(q.get("skip") ?? "0", 10) || 0);
    const all = [...lk.state.routes].sort((a, b) => a.priority - b.priority || a.created_at - b.created_at);
    return c.json({ total_count: all.length, items: all.slice(skip, skip + limit).map(view) });
  });

  app.get("/v3/routes/match", (c) => {
    const lk = lkOf<MailgunState>(c);
    const address = new URL(c.req.url).searchParams.get("address") ?? "";
    if (!address) return problemBody(c, 400, "Missing required parameter: address");
    const hit = [...lk.state.routes].sort((a, b) => a.priority - b.priority).find((r) => matches(r.expression, address));
    return hit ? c.json({ route: view(hit) }) : problemBody(c, 404, "Route not found");
  });

  app.get("/v3/routes/:id", (c) => {
    const lk = lkOf<MailgunState>(c);
    const r = lk.state.routes.find((x) => x.id === c.req.param("id"));
    return r ? c.json({ route: view(r) }) : problemBody(c, 404, "Route not found");
  });

  app.post("/v3/routes", async (c) => {
    const lk = lkOf<MailgunState>(c);
    const read = readRoute(await fieldsOf(c));
    if ("error" in read) {
      lk.note({ sentence: `Mailgun turned down a route: ${read.error}`, title: "Create route" });
      return problemBody(c, 400, read.error);
    }
    const route: MgRoute = { id: randomHex(24), created_at: lk.now(), ...read.route };
    lk.state.routes.push(route);
    lk.note({ sentence: `Made a Mailgun route for ${route.expression}${route.description ? ` (${route.description})` : ""}`, title: "Create route" });
    return c.json({ message: "Route has been created", route: view(route) });
  });

  app.put("/v3/routes/:id", async (c) => {
    const lk = lkOf<MailgunState>(c);
    const r = lk.state.routes.find((x) => x.id === c.req.param("id"));
    if (!r) return problemBody(c, 404, "Route not found");
    const f = await fieldsOf(c);
    if (f.expression?.[0] !== undefined) r.expression = f.expression[0];
    if (f.action || f.actions) r.actions = f.action ?? f.actions!;
    if (f.description?.[0] !== undefined) r.description = f.description[0];
    if (f.priority?.[0] !== undefined) r.priority = Number.parseInt(f.priority[0], 10) || 0;
    lk.note({ sentence: `Changed the Mailgun route ${r.id}`, title: "Update route" });
    return c.json({ ...view(r), message: "Route has been updated" });
  });

  app.delete("/v3/routes/:id", (c) => {
    const lk = lkOf<MailgunState>(c);
    const i = lk.state.routes.findIndex((x) => x.id === c.req.param("id"));
    if (i < 0) return problemBody(c, 404, "Route not found");
    const [gone] = lk.state.routes.splice(i, 1);
    lk.note({ sentence: `Deleted the Mailgun route ${gone!.id}`, title: "Delete route" });
    return c.json({ id: gone!.id, message: "Route has been deleted" });
  });
}
