/**
 * Webhooks with a token in the address (resources/webhook): an incoming webhook (Get, Modify and Delete with Token,
 * Execute, and its messages), and the same paths with an application id and an interaction token, which are an
 * interaction's followups and original response (interactions.ts). They take no Authorization header: the token is
 * the secret, so the sandbox is found from it (index.ts `open`).
 */
import type { Context } from "hono";
import { json, lkOf, type FakeApp } from "../../define-app.js";
import { BOT, webhookTokenOk } from "./ids.js";
import { followup } from "./interactions.js";
import { deleteMessage, editMessage, emptyAfterEdit, postMessage } from "./messages.js";
import { describeContent, V, webhookPatch, readJson } from "./routes.js";
import { appId, channelName, dErr, E, findChannel, formError, invalidForm, isThread, mergeErrors, messageObj, webhookObj, type DiscordState, type DLk, type DWebhook } from "./state.js";
import { checkMessage, interactiveParts, isEmpty, readMessageBody } from "./validate.js";

const L = (c: Context) => lkOf<DiscordState>(c as any) as DLk;
const bool = (v: string | undefined) => v === "true" || v === "True" || v === "1";

/** The webhook for this id and token, or Discord's answer: 404 Unknown Webhook (10015), 401 Invalid Webhook Token (50027). */
function hook(lk: DLk, id: string, token: string): { w: DWebhook } | { res: Response } {
  const w = lk.state.webhooks.find((x) => x.id === id);
  if (!w) return { res: E.unknownWebhook() };
  const ok = w.token ? w.token === token : webhookTokenOk(lk.sandbox.secretKey, id, token);
  return ok ? { w } : { res: E.invalidWebhookToken() };
}

async function execute(c: Context, lk: DLk, w: DWebhook): Promise<Response> {
  const read = await readMessageBody(c);
  if ("bad" in read) return read.bad === "json" ? dErr(400, 50109, "The request body contains invalid JSON.") : invalidForm({});
  const { body, files } = read;
  let ch = findChannel(lk, w.channel_id);
  if (!ch) return E.unknownChannel();
  const threadId = c.req.query("thread_id");
  if (threadId) {
    const t = findChannel(lk, threadId);
    if (!t || !isThread(t) || t.parent_id !== w.channel_id) return E.unknownChannel();
    if (t.thread_metadata?.locked) return dErr(403, 160005, "Thread is locked");
    ch = t;
  }
  const errs: any[] = [];
  // A webhook the app made can always send components. Anyone else's has them ignored unless it asks with
  // ?with_components=true, and then only ones nobody can click (resources/webhook "Execute Webhook").
  const owned = w.creator === BOT;
  const withComponents = owned || bool(c.req.query("with_components"));
  const m = checkMessage(withComponents ? body : { ...body, components: undefined }, files, errs);
  // Discord's docs give the rule, not the error it answers: the 400 here is Lookalyke's wording of it.
  if (!owned && m.components && interactiveParts(m.components).some((x) => !(x.type === 2 && x.style === 5))) {
    errs.push(formError(["components"], "INTERACTIVE_COMPONENTS_NOT_ALLOWED", "Only a webhook your application owns can send buttons and select menus. Others can send link buttons and display components."));
  }
  const username = body.username;
  if (username !== undefined && username !== null) {
    if (typeof username !== "string" || !username || [...username].length > 80) errs.push(formError(["username"], "BASE_TYPE_BAD_LENGTH", "Must be between 1 and 80 in length."));
    else if (/clyde|discord/i.test(username)) errs.push(formError(["username"], "USERNAME_INVALID_CONTAINS", `Username cannot contain "${/clyde/i.test(username) ? "clyde" : "discord"}"`));
  }
  if (errs.length) return invalidForm(mergeErrors(errs));
  if (isEmpty(m, files)) return E.emptyMessage();
  const msg = postMessage(lk, ch, `webhook:${w.id}`, m, files, { webhook: { id: w.id, name: typeof username === "string" && username ? username : w.name, avatar: typeof body.avatar_url === "string" ? body.avatar_url : w.avatar, application: owned } });
  lk.note({ sentence: `The webhook “${w.name}” posted ${describeContent(msg)} in ${channelName(lk, ch.id)}${typeof username === "string" && username ? ` as “${username}”` : ""}`, title: "Execute webhook" });
  return bool(c.req.query("wait")) ? json(messageObj(lk, msg)) : new Response(null, { status: 204 });
}

export function mountWebhooks(app: FakeApp) {
  const handler = async (c: Context) => {
    const lk = L(c);
    const id = c.req.param("webhook")!;
    const token = c.req.param("token")!;
    const rest = c.req.path.replace(/^.*?\/webhooks\/[^/]+\/[^/]+/, "");
    if (id === appId(lk)) return followup(c, token, rest);
    const h = hook(lk, id, token);
    if ("res" in h) return h.res;
    const w = h.w;
    const method = c.req.method;
    if (rest === "") {
      if (method === "POST") return execute(c, lk, w);
      if (method === "GET") return json(webhookObj(lk, w, { withToken: true, withUser: false }));
      if (method === "PATCH") {
        const b = await readJson(c);
        if (b instanceof Response) return b;
        const err = webhookPatch(lk, w, b, false);
        if (err) return err;
        lk.note({ sentence: `Changed the webhook “${w.name}” with its token`, title: "Edit webhook" });
        return json(webhookObj(lk, w, { withToken: true, withUser: false }));
      }
      if (method === "DELETE") {
        lk.state.webhooks = lk.state.webhooks.filter((x) => x !== w);
        lk.note({ sentence: `Deleted the webhook “${w.name}” with its token`, title: "Delete webhook" });
        return new Response(null, { status: 204 });
      }
      return dErr(405, 0, "405: Method Not Allowed");
    }
    const mm = /^\/messages\/(\d+)$/.exec(rest);
    if (!mm) return rest === "/messages/@original" ? E.unknownMessage() : E.notFound();
    const threadId = c.req.query("thread_id");
    const msg = lk.state.messages.find((x) => x.id === mm[1] && x.webhook?.id === w.id && (!threadId || x.channel_id === threadId));
    if (!msg) return E.unknownMessage();
    if (method === "GET") return json(messageObj(lk, msg));
    if (method === "DELETE") {
      deleteMessage(lk, msg);
      lk.note({ sentence: `The webhook “${w.name}” deleted its message in ${channelName(lk, msg.channel_id)}`, title: "Delete webhook message" });
      return new Response(null, { status: 204 });
    }
    if (method === "PATCH") {
      const read = await readMessageBody(c);
      if ("bad" in read) return read.bad === "json" ? dErr(400, 50109, "The request body contains invalid JSON.") : invalidForm({});
      const errs: any[] = [];
      const m = checkMessage(read.body, read.files, errs, { existing: msg.attachments.map((a) => a.id) });
      if (errs.length) return invalidForm(mergeErrors(errs));
      if (emptyAfterEdit(msg, read.body, m, read.files)) return E.emptyMessage();
      editMessage(lk, msg, read.body, m, read.files);
      lk.note({ sentence: `The webhook “${w.name}” edited its message to ${describeContent(msg)}`, title: "Edit webhook message" });
      return json(messageObj(lk, msg));
    }
    return dErr(405, 0, "405: Method Not Allowed");
  };
  app.on(["GET", "POST", "PATCH", "DELETE"], `${V}/webhooks/:webhook/:token`, handler);
  app.on(["GET", "PATCH", "DELETE"], `${V}/webhooks/:webhook/:token/messages/:message`, handler);
}

