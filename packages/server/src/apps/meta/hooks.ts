/**
 * Webhooks, the way Meta does them.
 *
 *   POST /{app-id}/subscriptions   object=page|instagram, callback_url, fields=feed, verify_token  -> { success: true }
 *                                  (Meta first calls your callback with hub.mode=subscribe&hub.challenge=...&hub.verify_token=...
 *                                  and your app must answer 200 with the challenge; this does the same)
 *   GET/DELETE /{app-id}/subscriptions
 *   GET/POST/DELETE /{page-id}/subscribed_apps
 *
 * What is sent: { object: "page", entry: [{ id, time, changes: [{ field: "feed", value }] }] }, signed with
 * `X-Hub-Signature-256: sha256=<hex HMAC-SHA256 of the raw body, key = the app secret>` (and the older SHA-1
 * `X-Hub-Signature`). The app secret is the sandbox's signing secret for Meta.
 */
import { createHmac } from "node:crypto";
import type { FakeApp, FakeContext, Lk } from "../../define-app.js";
import { lkOf } from "../../define-app.js";
import { actorOf, refFor, reply, versionFrom } from "./graph.js";
import { TYPE_NAMES } from "./nodes.js";
import { appIdOf, GRAPH_VERSION, type CommentRec, type IgMediaRec, type IgRec, type MetaState, type PageRec, type PostRec } from "./state.js";
import { graphError, mayActOn, missingParam, noField, paramsOf, permissionError, text, unix, gtime, say } from "./util.js";

/** X-Hub-Signature-256 (and the older SHA-1 X-Hub-Signature), computed over the raw body with the app secret. */
export const signMeta = ({ secret, body }: { secret: string; body: string }): Record<string, string> => ({
  "x-hub-signature-256": `sha256=${createHmac("sha256", secret).update(body, "utf8").digest("hex")}`,
  "x-hub-signature": `sha1=${createHmac("sha1", secret).update(body, "utf8").digest("hex")}`,
});

/* ---------------------------------------------------------------------------------------------------------------- */
/* the handshake                                                                                                    */
/* ---------------------------------------------------------------------------------------------------------------- */

const isLoopback = (host: string) => /^(localhost|127\.\d+\.\d+\.\d+|\[?::1\]?)$/i.test(host) || host.toLowerCase().endsWith(".localhost");

/**
 * May the fake call this address itself? The fake only reaches out to a web address the owner has chosen (the sandbox's
 * "webhooks go to"), or to this machine when it is itself running on this machine. Anywhere else the callback is kept
 * but not called, so a public copy can't be pointed at somebody's network.
 */
export function canCall(lk: Lk<MetaState>, rawUrl: string): boolean {
  let u: URL;
  try {
    u = new URL(rawUrl);
  } catch {
    return false;
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") return false;
  const target = lk.webhookTarget();
  if (target) {
    try {
      if (new URL(target).origin === u.origin) return true;
    } catch {
      /* not an address */
    }
  }
  try {
    return isLoopback(new URL(lk.publicUrl).hostname) && isLoopback(u.hostname);
  } catch {
    return false;
  }
}

export interface Handshake {
  ok: boolean;
  status: number | null;
  detail: string;
}

/** GET <callback>?hub.mode=subscribe&hub.challenge=<n>&hub.verify_token=<token>: the app must answer 200 with the challenge. */
export async function handshake(callbackUrl: string, verifyToken: string): Promise<Handshake> {
  const challenge = String(1_000_000_000 + Math.floor(Math.random() * 1_000_000_000));
  const u = new URL(callbackUrl);
  u.searchParams.set("hub.mode", "subscribe");
  u.searchParams.set("hub.challenge", challenge);
  u.searchParams.set("hub.verify_token", verifyToken);
  try {
    const res = await fetch(u, { headers: { "user-agent": "facebookplatform/1.0 (+http://developers.facebook.com)" }, redirect: "manual", signal: AbortSignal.timeout(8000) });
    const body = (await res.text()).trim();
    if (res.status === 200 && body === challenge) return { ok: true, status: 200, detail: "Your app sent the challenge back." };
    if (res.status === 200) return { ok: false, status: 200, detail: `Your app answered 200 but not with the challenge (it said \u201c${body.slice(0, 60)}\u201d).` };
    return { ok: false, status: res.status, detail: `Your app answered ${res.status} instead of 200.` };
  } catch (e: any) {
    const code = e?.cause?.code ?? e?.code;
    return { ok: false, status: null, detail: code === "ECONNREFUSED" ? "Nothing is listening at that address." : e?.name === "TimeoutError" ? "Your app didn't answer within 8 seconds." : "Couldn't reach your app." };
  }
}

/* ---------------------------------------------------------------------------------------------------------------- */
/* subscriptions                                                                                                    */
/* ---------------------------------------------------------------------------------------------------------------- */

const OBJECTS = ["page", "instagram", "user", "permissions", "application", "whatsapp_business_account"];
const fieldList = (raw: string | undefined) => (raw ?? "").split(",").map((x) => x.trim()).filter(Boolean);

const subJson = (s: MetaState["subs"][number]) => ({ object: s.object, callback_url: s.callbackUrl, active: true, fields: s.fields.map((name) => ({ name, version: s.version ?? GRAPH_VERSION })) });

/** An id that isn't one of the sandbox's pages, posts and so on is taken as the app id (Connect shows none, so any is fine). */
const isAppId = (lk: Lk<MetaState>, id: string) => id === appIdOf(lk) || id === lk.sandbox.publicKey || !refFor(lk, { kind: "root" }, id);

async function postSubscription(c: FakeContext): Promise<Response> {
  const lk = lkOf<MetaState>(c);
  const st = lk.state;
  const v = versionFrom(c);
  const id = c.req.param("id")!;
  if (!isAppId(lk, id)) return noField("subscriptions", TYPE_NAMES[refFor(lk, { kind: "root" }, id)!.type], v);
  const p = await paramsOf(c);
  const object = text(p, "object");
  if (!object) return missingParam("object", v);
  if (!OBJECTS.includes(object)) return graphError(400, `(#100) The parameter object is invalid. It must be one of: ${OBJECTS.slice(0, 4).join(", ")}...`, { code: 100 }, v);
  const callbackUrl = text(p, "callback_url");
  if (!callbackUrl) return missingParam("callback_url", v);
  const fields = fieldList(text(p, "fields"));
  if (!fields.length) return missingParam("fields", v);
  const verifyToken = text(p, "verify_token") ?? "";

  let verified: boolean | null = null;
  if (canCall(lk, callbackUrl)) {
    const h = await handshake(callbackUrl, verifyToken);
    if (!h.ok) {
      say(lk, {
        sentence: `Meta couldn't verify the webhook address ${callbackUrl}`,
        title: "Register a webhook",
        attention: true,
        why: { text: h.detail + " Your callback must answer GET with 200 and the hub.challenge it was sent when hub.verify_token matches.", linkLabel: "See Setup", to: "/setup" },
      });
      return graphError(400, `(#2200) callback verification failed with the following errors: HTTP Status Code = ${h.status ?? "none"}; ${h.detail}`, { code: 2200 }, v);
    }
    verified = true;
  }
  const rec = { object, callbackUrl, verifyToken, fields, verified, version: v };
  const i = st.subs.findIndex((s) => s.object === object);
  if (i >= 0) st.subs[i] = rec;
  else st.subs.push(rec);
  say(lk, {
    sentence: verified ? `Registered ${callbackUrl} for ${object} ${fields.join(", ")} webhooks (it answered the handshake)` : `Registered ${callbackUrl} for ${object} ${fields.join(", ")} webhooks (not called: it isn't a sandbox address)`,
    title: "Register a webhook",
    ...(verified ? {} : { attention: true, why: { text: "This address isn't the sandbox's \u201cWebhooks go to\u201d, so the fake did not call it. Webhooks are only sent to addresses you've allowed.", linkLabel: "See Setup", to: "/setup" } }),
  });
  return reply(c, { success: true });
}

function getSubscriptions(c: FakeContext): Response {
  const lk = lkOf<MetaState>(c);
  const id = c.req.param("id")!;
  const v = versionFrom(c);
  if (!isAppId(lk, id)) return noField("subscriptions", TYPE_NAMES[refFor(lk, { kind: "root" }, id)!.type], v);
  say(lk, { sentence: `Listed the webhook subscriptions (${lk.state.subs.length})`, title: "List webhook subscriptions" });
  return reply(c, { data: lk.state.subs.map(subJson) });
}

async function deleteSubscription(c: FakeContext): Promise<Response> {
  const lk = lkOf<MetaState>(c);
  const id = c.req.param("id")!;
  const v = versionFrom(c);
  if (!isAppId(lk, id)) return noField("subscriptions", TYPE_NAMES[refFor(lk, { kind: "root" }, id)!.type], v);
  const p = await paramsOf(c);
  const object = text(p, "object");
  const field = text(p, "fields");
  lk.state.subs = lk.state.subs.flatMap((s) => {
    if (object && s.object !== object) return [s];
    if (!field) return [];
    const left = s.fields.filter((f) => !fieldList(field).includes(f));
    return left.length ? [{ ...s, fields: left }] : [];
  });
  say(lk, { sentence: object ? `Removed the ${object} webhook subscription` : "Removed every webhook subscription", title: "Remove a webhook subscription" });
  return reply(c, { success: true });
}

/** POST/GET/DELETE /{page-id}/subscribed_apps: which fields of this page the app wants. */
async function pageSubscribed(c: FakeContext): Promise<Response> {
  const lk = lkOf<MetaState>(c);
  const v = versionFrom(c);
  const id = c.req.param("id")!;
  const actor = actorOf(c);
  const page: PageRec | undefined = lk.state.pages.find((x) => x.id === id);
  if (!page) return graphError(400, `Unsupported ${c.req.method.toLowerCase()} request. Object with ID '${id}' does not exist, cannot be loaded due to missing permissions, or does not support this operation. Please read the Graph API documentation at https://developers.facebook.com/docs/graph-api`, { type: "GraphMethodException", code: 100, subcode: 33 }, v);
  if (!mayActOn(actor, page.id)) return permissionError(v);
  if (c.req.method === "GET") {
    say(lk, { sentence: `Checked which webhooks the ${page.name} page sends`, title: "Read page webhooks" });
    return reply(c, { data: page.subscribed.length ? [{ category: "Business", link: lk.state.pages.length ? "https://maplecrew.example" : "", name: "Maple Crew", id: appIdOf(lk), subscribed_fields: page.subscribed }] : [] });
  }
  if (c.req.method === "DELETE") {
    page.subscribed = [];
    say(lk, { sentence: `Stopped webhooks for the ${page.name} page`, title: "Unsubscribe a page" });
    return reply(c, { success: true });
  }
  const p = await paramsOf(c);
  const fields = fieldList(text(p, "subscribed_fields"));
  if (!fields.length) return missingParam("subscribed_fields", v);
  page.subscribed = [...new Set([...page.subscribed, ...fields])];
  say(lk, { sentence: `Subscribed the app to ${fields.join(", ")} on the ${page.name} page`, title: "Subscribe a page" });
  return reply(c, { success: true });
}

export function mountHooks(app: FakeApp, prefix: string) {
  app.post(`${prefix}/:id/subscriptions`, postSubscription);
  app.get(`${prefix}/:id/subscriptions`, getSubscriptions);
  app.delete(`${prefix}/:id/subscriptions`, deleteSubscription);
  app.post(`${prefix}/:id/subscribed_apps`, pageSubscribed);
  app.get(`${prefix}/:id/subscribed_apps`, pageSubscribed);
  app.delete(`${prefix}/:id/subscribed_apps`, pageSubscribed);
}

/* ---------------------------------------------------------------------------------------------------------------- */
/* what is sent                                                                                                     */
/* ---------------------------------------------------------------------------------------------------------------- */

/** Where a registered subscription wants this field sent. With none registered, the sandbox's own address gets it. */
const urlsFor = (lk: Lk<MetaState>, object: string, field: string) => lk.state.subs.filter((s) => s.object === object && s.fields.includes(field)).map((s) => ({ url: s.callbackUrl }));
const HEADERS = { "user-agent": "facebookexternalua" };

/** A new comment on a page post, the way the `feed` field reports it. */
export function emitFeedComment(lk: Lk<MetaState>, page: PageRec, post: PostRec, comment: CommentRec) {
  const photo = post.photoId ? true : false;
  const payload = {
    object: "page",
    entry: [
      {
        id: page.id,
        time: unix(lk.now()),
        changes: [
          {
            field: "feed",
            value: {
              from: { id: comment.fromId, name: comment.fromName },
              post: { status_type: photo ? "added_photos" : post.kind === "link" ? "shared_story" : "mobile_status_update", is_published: true, updated_time: gtime(post.updatedAt), permalink_url: `https://www.facebook.com/${page.id}/posts/${post.id.split("_")[1]}`, promotion_status: "inactive", id: post.id },
              message: comment.message,
              post_id: post.id,
              comment_id: comment.id,
              created_time: unix(comment.createdAt),
              item: "comment",
              parent_id: comment.parentId,
              verb: "add",
            },
          },
        ],
      },
    ],
  };
  const targets = urlsFor(lk, "page", "feed");
  return lk.emit({ type: "feed", payload, targets, onlyTargets: targets.length > 0, headers: HEADERS, sentence: `Told your app that ${comment.fromName} commented on a post on the ${page.name} page` });
}

/** A new comment on an Instagram post (`comments` field of the instagram object). */
export function emitIgComment(lk: Lk<MetaState>, ig: IgRec, media: IgMediaRec, comment: CommentRec) {
  const payload = {
    object: "instagram",
    entry: [
      {
        id: ig.id,
        time: unix(lk.now()),
        changes: [{ field: "comments", value: { from: { id: comment.fromId, username: comment.username ?? comment.fromName }, media: { id: media.id, media_product_type: media.productType }, id: comment.id, text: comment.message } }],
      },
    ],
  };
  const targets = urlsFor(lk, "instagram", "comments");
  return lk.emit({ type: "comments", payload, targets, onlyTargets: targets.length > 0, headers: HEADERS, sentence: `Told your app that ${comment.fromName} commented on an Instagram post by @${ig.username}` });
}
