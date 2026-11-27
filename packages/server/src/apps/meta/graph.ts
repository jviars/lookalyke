/**
 * The Graph API's nodes and edges: the person, their pages, posts, photos and comments.
 *
 *   GET  /me, /{id}                      any node, with `fields=`
 *   GET  /me/accounts, /me/permissions   the pages Dana manages (each with its own page access token)
 *   GET  /{page-id}/feed|posts|published_posts|scheduled_posts|photos
 *   POST /{page-id}/feed|photos          a post, a photo
 *   GET/POST /{post-id}/comments         and on a comment (a reply)
 *   POST /{id}                           change a post or comment's message
 *   DELETE /{user-id}/permissions        disconnect the app -> { success: true }
 *   DELETE /{id}                         delete a post, photo or comment -> { success: true }
 *
 * All of it is also reachable under a version prefix (/v27.0/). Instagram is in instagram.ts, sign-in in oauth.ts.
 */
import type { Context } from "hono";
import { json, lkOf, type FakeApp, type FakeContext, type Lk } from "../../define-app.js";
import { edgeItems, findNode, ownerPageId, render, summaryFor, TYPE_NAMES, type NodeRef } from "./nodes.js";
import { makeComment, makePost } from "./records.js";
import { DEFAULT_SCOPES, freshNum, type MetaState, type PageRec, type PhotoRec } from "./state.js";
import {
  GraphFail,
  graphError,
  graphHeaders,
  invalidParam,
  mayActOn,
  missingParam,
  noField,
  paginate,
  paramsOf,
  permissionError,
  PLACEHOLDER_IMAGE,
  plural,
  text,
  tokenOf,
  truthy,
  unsupported,
  versionOf,
  type Actor, say } from "./util.js";

/** The version prefix every route also answers under (/v21.0/ ... /v27.0/; see versionOf for expired and unknown ones). Versioned routes are mounted first. */
export const VERSION = "/:ver{v[0-9]+\\.[0-9]+}";

/* ---------------------------------------------------------------------------------------------------------------- */
/* the request: who asks, what version                                                                              */
/* ---------------------------------------------------------------------------------------------------------------- */

const actors = new WeakMap<Request, Actor>();
export const setActor = (c: Context, a: Actor) => void actors.set(c.req.raw, a);
export const actorOf = (c: Context): Actor => actors.get(c.req.raw) ?? { kind: "root" };
export const versionFrom = (c: Context) => versionOf(new URL(c.req.url).pathname);
export const pathOf = (c: Context) => new URL(c.req.url).pathname;

/** A JSON answer with the headers Graph puts on every one (trace id, app usage, API version). */
export function reply(c: Context, body: unknown, status = 200): Response {
  return json(body, status, graphHeaders(versionFrom(c)));
}

/** The thing behind an id, as this caller may see it ("me" is the person, or the page if the token is the page's). */
export function refFor(lk: Lk<MetaState>, actor: Actor, id: string): NodeRef | null {
  const st = lk.state;
  if (id === "me") {
    if (actor.kind === "page") {
      const page = st.pages.find((p) => p.id === actor.pageId);
      return page ? { type: "page", rec: page } : null;
    }
    return { type: "user", rec: st.user };
  }
  const ref = findNode(st, id);
  if (!ref) return null;
  if (actor.kind === "page" && (ref.type === "user" || ownerPageId(st, ref) !== actor.pageId)) return null;
  return ref;
}

/** Runs a render and turns a bad field into Graph's answer. */
function safely(fn: () => Record<string, unknown>): Record<string, unknown> | Response {
  try {
    return fn();
  } catch (e) {
    if (e instanceof GraphFail) return e.res;
    throw e;
  }
}

const ownerPage = (lk: Lk<MetaState>, ref: NodeRef): PageRec | undefined => {
  const id = ownerPageId(lk.state, ref);
  return id ? lk.state.pages.find((p) => p.id === id) : undefined;
};
/** "the Maple Crew page", or "a page" when the owner can't be told. */
const onPage = (lk: Lk<MetaState>, ref: NodeRef) => {
  const p = ownerPage(lk, ref);
  return p ? `the ${p.name} page` : "a page";
};

/* ---------------------------------------------------------------------------------------------------------------- */
/* reading                                                                                                          */
/* ---------------------------------------------------------------------------------------------------------------- */

const SENTENCE: Record<NodeRef["type"], (lk: Lk<MetaState>, ref: NodeRef) => string> = {
  user: (_lk, r) => `Looked up who the access token belongs to (${(r.rec as { name: string }).name})`,
  page: (_lk, r) => `Read the ${(r.rec as PageRec).name} page`,
  post: (lk, r) => `Read a post on ${onPage(lk, r)}`,
  photo: (lk, r) => `Read a photo on ${onPage(lk, r)}`,
  comment: (lk, r) => (r.type === "comment" && r.rec.kind === "ig" ? "Read an Instagram comment" : `Read a comment on ${onPage(lk, r)}`),
  ig_user: (_lk, r) => `Read the Instagram account @${(r.rec as { username: string }).username}`,
  ig_media: (_lk, r) => `Read an Instagram post${(r.rec as { caption: string | null }).caption ? `: \u201c${(r.rec as { caption: string }).caption.slice(0, 40)}\u201d` : ""}`,
  ig_container: () => "Checked whether an Instagram post is ready to publish",
};

async function getNode(c: FakeContext): Promise<Response> {
  const lk = lkOf<MetaState>(c);
  const v = versionFrom(c);
  const id = c.req.param("id")!;
  const ref = refFor(lk, actorOf(c), id);
  if (!ref) return unsupported("get", id, v);
  const p = await paramsOf(c);
  const body = safely(() => render(lk, ref, text(p, "fields"), v));
  if (body instanceof Response) return body;
  say(lk, { sentence: SENTENCE[ref.type](lk, ref), title: ref.type === "user" || id === "me" ? "Read /me" : `Read ${TYPE_NAMES[ref.type]} ${id}` });
  return reply(c, body);
}

const ACCOUNT_FIELDS = "access_token,category,category_list,name,id,tasks";

async function getEdge(c: FakeContext): Promise<Response> {
  const lk = lkOf<MetaState>(c);
  const st = lk.state;
  const v = versionFrom(c);
  const id = c.req.param("id")!;
  const edge = c.req.param("edge")!;
  const actor = actorOf(c);
  const ref = refFor(lk, actor, id);
  if (!ref) return unsupported("get", id, v);
  const p = await paramsOf(c);
  const ctx = { lk, path: pathOf(c), params: p, token: tokenOf(c, p) };

  if (ref.type === "user" && edge === "accounts") {
    const pages = st.pages;
    const out = safely(() => paginate(ctx, pages, (page) => render(lk, { type: "page", rec: page }, text(p, "fields") ?? ACCOUNT_FIELDS, v)));
    if (out instanceof Response) return out;
    say(lk, { sentence: `Listed the pages ${st.user.name} manages (${plural(pages.length, "page")})`, title: "List pages" });
    return reply(c, out);
  }
  if (ref.type === "user" && edge === "permissions") {
    const scopes = actor.kind === "user" ? actor.token.scopes : DEFAULT_SCOPES;
    say(lk, { sentence: "Listed the permissions this access token has", title: "List permissions" });
    return reply(c, { data: scopes.map((permission) => ({ permission, status: "granted" })) });
  }
  if (ref.type === "ig_user" && edge === "content_publishing_limit") {
    // "If omitted, the quota_usage field will be returned by default": `config` comes only with fields=config, and
    // `since` (a Unix time) counts from then instead of from 24 hours ago.
    // developers.facebook.com/docs/instagram-platform/instagram-graph-api/reference/ig-user/content_publishing_limit
    const since = Number(text(p, "since"));
    const from = Number.isFinite(since) && since > 0 ? since * 1000 : lk.now() - 24 * 3600_000;
    const used = st.publishes.filter((t) => t >= from).length;
    const asked = text(p, "fields")?.split(",").map((f) => f.trim()).filter(Boolean) ?? ["quota_usage"];
    const row: Record<string, unknown> = {};
    for (const f of asked) {
      if (f === "quota_usage") row.quota_usage = used;
      if (f === "config") row.config = { quota_total: 100, quota_duration: 86400 };
    }
    say(lk, { sentence: `Checked the Instagram publishing limit (${used} of 100 used)`, title: "Check publishing limit" });
    return reply(c, { data: [row] });
  }

  const items = edgeItems(st, ref, edge, lk.now());
  if (items === null) return noField(edge, TYPE_NAMES[ref.type], v);
  let list = items;
  if (text(p, "order") === "reverse_chronological" && edge === "comments") list = [...items].reverse();
  const wantSummary = truthy(p.summary, false);
  const out = safely(() => paginate(ctx, list, (child) => render(lk, child, text(p, "fields"), v), wantSummary ? { summary: summaryFor(st, ref, edge) } : {}));
  if (out instanceof Response) return out;
  const n = list.length;
  const where = ownerPage(lk, ref)?.name;
  const what: Record<string, string> = {
    feed: `Read the ${where} page's feed`,
    posts: `Read the ${where} page's posts`,
    published_posts: `Read the ${where} page's posts`,
    scheduled_posts: `Read the ${where} page's scheduled posts`,
    photos: `Read the ${where} page's photos`,
    comments: ref.type === "ig_media" ? "Read the comments on an Instagram post" : `Read the comments on a post on ${onPage(lk, ref)}`,
    likes: "Counted the likes on a post",
    reactions: "Counted the reactions on a post",
    media: `Listed the Instagram posts of @${ref.type === "ig_user" ? ref.rec.username : ""}`,
    stories: `Listed the Instagram stories of @${ref.type === "ig_user" ? ref.rec.username : ""}`,
    children: "Read the photos in an Instagram carousel",
  };
  say(lk, { sentence: `${what[edge] ?? `Read ${edge}`} (${plural(n, "item")})`, title: `Read ${edge}` });
  return reply(c, out);
}

/* ---------------------------------------------------------------------------------------------------------------- */
/* posting                                                                                                          */
/* ---------------------------------------------------------------------------------------------------------------- */

/** A page the request may post to, or the answer to give instead. */
function pageToPostTo(c: FakeContext, lk: Lk<MetaState>): { page: PageRec } | { error: Response } {
  const v = versionFrom(c);
  const id = c.req.param("id")!;
  const actor = actorOf(c);
  const direct = lk.state.pages.find((x) => x.id === id);
  if (!direct) return { error: unsupported("post", id, v) };
  if (!mayActOn(actor, direct.id)) return { error: permissionError(v) };
  return { page: direct };
}

async function postFeed(c: FakeContext): Promise<Response> {
  const lk = lkOf<MetaState>(c);
  const p = await paramsOf(c);
  const found = pageToPostTo(c, lk);
  if ("error" in found) return found.error;
  const page = found.page;
  const message = text(p, "message");
  const link = text(p, "link");
  if (!message?.trim() && !link?.trim()) return missingParam("message", versionFrom(c));
  const published = truthy(p.published, true);
  let scheduledAt: number | null = null;
  const sched = text(p, "scheduled_publish_time");
  if (sched !== undefined) {
    const t = /^\d+$/.test(sched) ? Number(sched) * 1000 : Date.parse(sched);
    if (!Number.isFinite(t) || t < lk.now() + 10 * 60_000 || t > lk.now() + 75 * 24 * 3600_000) return invalidParam("The scheduled publish time must be between 10 minutes and 75 days from now.", versionFrom(c));
    if (published) return invalidParam("A post with a scheduled publish time must also have published=false.", versionFrom(c));
    scheduledAt = t;
  }
  const post = makePost(lk, page, { message: message?.trim() ? message : null, link: link ?? null, published: published && scheduledAt === null, scheduledAt });
  say(lk, { sentence: scheduledAt ? `Scheduled a post on the ${page.name} page for ${new Date(scheduledAt).toISOString().slice(0, 10)}` : published ? `Posted to the ${page.name} page` : `Saved an unpublished post on the ${page.name} page`, title: `Post to ${page.name}` });
  return reply(c, { id: post.id });
}

async function postPhotos(c: FakeContext): Promise<Response> {
  const lk = lkOf<MetaState>(c);
  const p = await paramsOf(c);
  const found = pageToPostTo(c, lk);
  if ("error" in found) return found.error;
  const page = found.page;
  const url = text(p, "url");
  const source = p.source;
  const hasFile = typeof File !== "undefined" && source instanceof File ? source.size > 0 : false;
  if (!hasFile && !(url && /^https?:\/\//i.test(url))) return graphError(400, "(#324) Missing or invalid image file", { code: 324 }, versionFrom(c));
  const caption = text(p, "caption") ?? text(p, "message") ?? null;
  const published = truthy(p.published, true);
  const now = lk.now();
  const photo: PhotoRec = { id: freshNum(15), pageId: page.id, caption, url: hasFile ? PLACEHOLDER_IMAGE : url!, createdAt: now, postId: null };
  lk.state.photos.push(photo);
  const out: Record<string, unknown> = { id: photo.id };
  if (published) {
    const post = makePost(lk, page, { message: caption, kind: "photo", photoId: photo.id, at: now });
    photo.postId = post.id;
    out.post_id = post.id;
  }
  say(lk, { sentence: published ? `Posted a photo to the ${page.name} page` : `Uploaded a photo to the ${page.name} page without publishing it`, title: `Post a photo to ${page.name}` });
  return reply(c, out);
}

async function postComments(c: FakeContext): Promise<Response> {
  const lk = lkOf<MetaState>(c);
  const st = lk.state;
  const v = versionFrom(c);
  const id = c.req.param("id")!;
  const actor = actorOf(c);
  const ref = refFor(lk, actor, id);
  if (!ref) return unsupported("post", id, v);
  if (ref.type !== "post" && ref.type !== "comment" && ref.type !== "ig_media") return noField("comments", TYPE_NAMES[ref.type], v);
  const p = await paramsOf(c);
  const message = text(p, "message");
  if (!message?.trim()) return missingParam("message", v);
  const owner = ownerPage(lk, ref);
  if (owner && !mayActOn(actor, owner.id)) return permissionError(v);
  if (ref.type === "ig_media") {
    const ig = st.ig.find((g) => g.id === ref.rec.igId)!;
    const c1 = makeComment(lk, ref.rec.id, { message, fromId: ig.id, fromName: ig.name, username: ig.username, at: lk.now() });
    say(lk, { sentence: `Commented on an Instagram post by @${ig.username}`, title: "Comment on an Instagram post" });
    return reply(c, { id: c1.id });
  }
  // The secret key acts as the page that owns the post (an app answering its page's comments); a person's own token comments as the person.
  const asPage = actor.kind !== "user" && owner;
  const c1 = makeComment(lk, ref.rec.id, asPage ? { message, fromId: owner.id, fromName: owner.name, at: lk.now() } : { message, fromId: st.user.id, fromName: st.user.name, at: lk.now() });
  say(lk, { sentence: ref.type === "comment" ? `Replied to a comment on ${onPage(lk, ref)}` : `Commented on a post on ${onPage(lk, ref)}`, title: ref.type === "comment" ? "Reply to a comment" : "Comment on a post" });
  return reply(c, { id: c1.id });
}

/** POST /{id}: change a post's or a comment's message. */
async function postNode(c: FakeContext): Promise<Response> {
  const lk = lkOf<MetaState>(c);
  const v = versionFrom(c);
  const id = c.req.param("id")!;
  const actor = actorOf(c);
  const ref = refFor(lk, actor, id);
  if (!ref || (ref.type !== "post" && ref.type !== "comment")) return unsupported("post", id, v);
  const p = await paramsOf(c);
  const message = text(p, "message");
  if (message === undefined) return missingParam("message", v);
  const owner = ownerPage(lk, ref);
  if (owner && !mayActOn(actor, owner.id)) return permissionError(v);
  const now = lk.now();
  ref.rec.message = message;
  if (ref.type === "post") ref.rec.updatedAt = now;
  say(lk, { sentence: `Changed the text of a ${ref.type === "post" ? "post" : "comment"} on ${onPage(lk, ref)}`, title: `Edit ${ref.type}` });
  return reply(c, { success: true });
}

/**
 * DELETE /{user-id}/permissions: the person disconnects the app; every user and page token it holds stops working
 * (code 190, subcode 458, "App Not Installed"). The tokens are marked, not dropped, so they can be told from ones that
 * never existed; the next GET /me/accounts hands out new page tokens.
 */
function deletePermissions(c: FakeContext): Response {
  const lk = lkOf<MetaState>(c);
  const ref = refFor(lk, actorOf(c), c.req.param("id")!);
  if (!ref || ref.type !== "user") return unsupported("delete", c.req.param("id")!, versionFrom(c));
  const now = lk.now();
  for (const [k, t] of Object.entries(lk.state.tokens)) if (t.kind !== "app" && !t.revokedAt) lk.state.tokens[k] = { ...t, revokedAt: now };
  say(lk, { sentence: `${lk.state.user.name} disconnected the app (permissions removed)`, title: "Remove permissions" });
  return reply(c, { success: true });
}

function deleteNode(c: FakeContext): Response {
  const lk = lkOf<MetaState>(c);
  const st = lk.state;
  const v = versionFrom(c);
  const id = c.req.param("id")!;
  const actor = actorOf(c);
  const ref = refFor(lk, actor, id);
  if (!ref || (ref.type !== "post" && ref.type !== "photo" && ref.type !== "comment")) return unsupported("delete", id, v);
  const owner = ownerPage(lk, ref);
  if (owner && !mayActOn(actor, owner.id)) return permissionError(v);
  if (ref.type === "post") {
    st.comments = st.comments.filter((x) => x.rootId !== id);
    st.photos = st.photos.filter((x) => x.postId !== id);
    st.posts = st.posts.filter((x) => x.id !== id);
  } else if (ref.type === "photo") {
    st.posts = st.posts.filter((x) => x.photoId !== id);
    st.photos = st.photos.filter((x) => x.id !== id);
  } else {
    // a comment and every reply under it
    const gone = new Set([id]);
    for (let grew = true; grew; ) {
      grew = false;
      for (const x of st.comments) if (!gone.has(x.id) && gone.has(x.parentId)) gone.add(x.id), (grew = true);
    }
    st.comments = st.comments.filter((x) => !gone.has(x.id));
  }
  say(lk, { sentence: `Deleted a ${ref.type} on ${onPage(lk, ref)}`, title: `Delete ${ref.type}` });
  return reply(c, { success: true });
}

/* ---------------------------------------------------------------------------------------------------------------- */
/* routes                                                                                                           */
/* ---------------------------------------------------------------------------------------------------------------- */

export function mountGraph(app: FakeApp, prefix: string) {
  // the specific edges first, so they win over the generic ones
  app.post(`${prefix}/:id/feed`, postFeed);
  app.post(`${prefix}/:id/photos`, postPhotos);
  app.post(`${prefix}/:id/comments`, postComments);
  app.post(`${prefix}/:id/replies`, postComments);
  app.get(`${prefix}/:id/:edge`, getEdge);
  app.get(`${prefix}/:id`, getNode);
  app.post(`${prefix}/:id`, postNode);
  app.delete(`${prefix}/:id/permissions`, deletePermissions);
  app.delete(`${prefix}/:id`, deleteNode);
}
