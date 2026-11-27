/**
 * The Graph API's objects as this fake keeps them: a person, pages, posts, photos, comments, Instagram accounts and
 * media. `findNode` finds one by id; `render` writes it with the fields asked for (and a little field expansion:
 * `comments.limit(2).summary(true){message,from}`).
 */
import type { Lk } from "../../define-app.js";
import { mintToken, PAGE_TASKS, type CommentRec, type ContainerRec, type IgMediaRec, type IgRec, type MetaState, type PageRec, type PhotoRec, type PostRec, type UserRec } from "./state.js";
import { GraphFail, graphError, gtime, noField, paginate, parseFields, project, silhouette, unix, type FieldSpec, type Getters } from "./util.js";

export type NodeRef =
  | { type: "user"; rec: UserRec }
  | { type: "page"; rec: PageRec }
  | { type: "post"; rec: PostRec }
  | { type: "photo"; rec: PhotoRec }
  | { type: "comment"; rec: CommentRec }
  | { type: "ig_user"; rec: IgRec }
  | { type: "ig_media"; rec: IgMediaRec }
  | { type: "ig_container"; rec: ContainerRec };

/** The name Graph uses for the node's type, in "Tried accessing nonexisting field (x) on node type (Page)". */
export const TYPE_NAMES: Record<NodeRef["type"], string> = { user: "User", page: "Page", post: "Post", photo: "Photo", comment: "Comment", ig_user: "IGUser", ig_media: "IGMedia", ig_container: "IGMediaContainer" };

export function findNode(st: MetaState, id: string): NodeRef | null {
  if (st.user.id && st.user.id === id) return { type: "user", rec: st.user };
  const page = st.pages.find((x) => x.id === id);
  if (page) return { type: "page", rec: page };
  const ig = st.ig.find((x) => x.id === id);
  if (ig) return { type: "ig_user", rec: ig };
  const post = st.posts.find((x) => x.id === id);
  if (post) return { type: "post", rec: post };
  const photo = st.photos.find((x) => x.id === id);
  if (photo) return { type: "photo", rec: photo };
  const comment = st.comments.find((x) => x.id === id);
  if (comment) return { type: "comment", rec: comment };
  const media = st.media.find((x) => x.id === id);
  if (media) return { type: "ig_media", rec: media };
  const box = st.containers.find((x) => x.id === id);
  if (box) return { type: "ig_container", rec: box };
  return null;
}

/** Which page a thing belongs to (so a page token can be kept to its own page). Null for the person. */
export function ownerPageId(st: MetaState, ref: NodeRef): string | null {
  switch (ref.type) {
    case "user":
      return null;
    case "page":
      return ref.rec.id;
    case "post":
    case "photo":
    case "ig_user":
      return ref.rec.pageId;
    case "ig_media":
    case "ig_container":
      return st.ig.find((x) => x.id === ref.rec.igId)?.pageId ?? null;
    case "comment": {
      const root = findNode(st, ref.rec.rootId);
      return root ? ownerPageId(st, root) : null;
    }
  }
}

const postPart = (id: string) => id.split("_")[1] ?? id;
const nameAndId = (name: string, id: string) => ({ name, id });
const pageOf = (st: MetaState, id: string) => st.pages.find((x) => x.id === id);

/** Who wrote a comment, as Graph shows `from`. */
const fromOf = (c: CommentRec) => (c.kind === "ig" ? { id: c.fromId, username: c.username ?? c.fromName } : nameAndId(c.fromName, c.fromId));

/** What a thing's list edges hold (comments on a post, a page's feed). Returns null when the edge doesn't exist on it. */
/** What `/media` lists: the account's posts and reels. A story is read from `/stories`, a carousel's photos from the album's `children`. */
export const listedMedia = (st: MetaState, igId: string) => st.media.filter((m) => m.igId === igId && !m.albumId && m.productType !== "STORY");
/** "Stories expire after 24 hours." */
const STORY_LIFE_MS = 24 * 3600_000;

export function edgeItems(st: MetaState, ref: NodeRef, edge: string, now = Date.now()): NodeRef[] | null {
  const byNewest = <T extends { createdAt: number }>(xs: T[]) => [...xs].sort((a, b) => b.createdAt - a.createdAt);
  const byOldest = <T extends { createdAt: number }>(xs: T[]) => [...xs].sort((a, b) => a.createdAt - b.createdAt);
  switch (ref.type) {
    case "user":
      return edge === "accounts" ? st.pages.map((rec) => ({ type: "page" as const, rec })) : null;
    case "page":
      if (edge === "feed" || edge === "posts" || edge === "published_posts") return byNewest(st.posts.filter((p) => p.pageId === ref.rec.id && p.published)).map((rec) => ({ type: "post" as const, rec }));
      if (edge === "scheduled_posts") return byOldest(st.posts.filter((p) => p.pageId === ref.rec.id && !p.published && p.scheduledAt)).map((rec) => ({ type: "post" as const, rec }));
      if (edge === "photos") return byNewest(st.photos.filter((p) => p.pageId === ref.rec.id)).map((rec) => ({ type: "photo" as const, rec }));
      return null;
    case "post":
    case "comment":
      if (edge === "comments") return byOldest(st.comments.filter((c) => c.parentId === ref.rec.id)).map((rec) => ({ type: "comment" as const, rec }));
      if (edge === "likes" || edge === "reactions") return [];
      return null;
    case "photo":
      return edge === "likes" || edge === "reactions" ? [] : edge === "comments" ? [] : null;
    case "ig_user":
      if (edge === "media") return byNewest(listedMedia(st, ref.rec.id)).map((rec) => ({ type: "ig_media" as const, rec }));
      if (edge === "stories") return byNewest(st.media.filter((m) => m.igId === ref.rec.id && m.productType === "STORY" && now - m.createdAt < STORY_LIFE_MS)).map((rec) => ({ type: "ig_media" as const, rec }));
      return null;
    case "ig_media":
      if (edge === "comments") return byNewest(st.comments.filter((c) => c.parentId === ref.rec.id)).map((rec) => ({ type: "comment" as const, rec }));
      // a carousel's photos and videos, in the order they were given
      if (edge === "children") return st.media.filter((m) => m.albumId === ref.rec.id).map((rec) => ({ type: "ig_media" as const, rec }));
      return null;
    default:
      return null;
  }
}

/** Likes are counted, not listed (Graph hides who liked). */
export const likeCount = (ref: NodeRef): number => (ref.type === "post" || ref.type === "comment" || ref.type === "ig_media" ? ref.rec.likes : 0);

export const topLevelComments = (st: MetaState, id: string) => st.comments.filter((c) => c.parentId === id).length;

/** The summary Graph adds when you ask `summary=true`. */
export function summaryFor(st: MetaState, ref: NodeRef, edge: string): Record<string, unknown> {
  if (edge === "comments") return { order: "chronological", total_count: topLevelComments(st, ref.rec.id), can_comment: true };
  return { total_count: likeCount(ref), can_like: true, has_liked: false };
}

/* ---------------------------------------------------------------------------------------------------------------- */
/* how each kind of thing is written                                                                                */
/* ---------------------------------------------------------------------------------------------------------------- */

interface Shape {
  getters: Getters;
  defaults: string[];
}

/**
 * Fields a Page post lost in Graph v3.3 (developers.facebook.com/docs/graph-api/changelog/version3.3: "Get these
 * fields' information using the attachments field instead"). Every version Graph still serves is past v3.3, so asking
 * for one is an error. The wording, "(#12) type field is deprecated for versions v3.3 and higher", is as developers
 * report it; Meta's pages don't print it.
 */
const DEPRECATED_POST_FIELDS = ["caption", "description", "link", "name", "object_id", "source", "type"];
const deprecatedField = (name: string, version: string): never => {
  throw new GraphFail(graphError(400, `(#12) ${name} field is deprecated for versions v3.3 and higher`, { code: 12 }, version));
};

const ATTACHMENT_FIELDS = ["description", "media", "media_type", "target", "title", "type", "unshimmed_url", "url"];
/** What Graph sends for `attachments` with no sub-fields; media_type and unshimmed_url are sent when asked for. */
const ATTACHMENT_DEFAULTS = ["description", "media", "target", "title", "type", "url"];

/**
 * `attachments{media_type,type,url,unshimmed_url,title,description}`: where a post's link or photo is read since v3.3.
 * A link post has one "share" attachment (`url` goes through Facebook's l.php redirect, `unshimmed_url` is the address
 * as posted); a photo post one "photo" attachment. A plain status has none, and the field is left out. The fake does
 * not fetch the linked page, so a link has no title or description.
 */
function attachmentsOf(p: PostRec, photo: PhotoRec | undefined, spec: FieldSpec, version: string): unknown {
  let full: Record<string, unknown> | null = null;
  if (photo) {
    const url = `https://www.facebook.com/photo.php?fbid=${photo.id}`;
    full = { description: p.message ?? undefined, media: { image: { height: 720, src: photo.url, width: 960 } }, media_type: "photo", target: { id: photo.id, url }, type: "photo", unshimmed_url: url, url };
  } else if (p.link) {
    full = { media_type: "link", target: { url: p.link }, type: "share", unshimmed_url: p.link, url: `https://l.facebook.com/l.php?u=${encodeURIComponent(p.link)}` };
  }
  const names = spec.sub ? parseFields(spec.sub).map((f) => f.name) : ATTACHMENT_DEFAULTS;
  for (const name of names) if (!ATTACHMENT_FIELDS.includes(name)) throw new GraphFail(noField(name, "StoryAttachment", version));
  if (!full) return undefined;
  return { data: [Object.fromEntries(names.map((name) => [name, full![name]]))] };
}

function shapeOf(lk: Lk<MetaState>, ref: NodeRef, version: string): Shape {
  const st = lk.state;
  const edge = (spec: FieldSpec, name: string) => {
    const items = edgeItems(st, ref, name, lk.now()) ?? [];
    const n = Number(spec.mods.limit);
    const params: Record<string, unknown> = { limit: Number.isInteger(n) && n >= 0 ? String(n) : undefined };
    const out = paginate({ lk, path: "", params: params as any, token: null }, items, (child) => render(lk, child, spec.sub, version), spec.mods.summary !== undefined && spec.mods.summary !== "false" ? { summary: summaryFor(st, ref, name) } : {});
    const paging = out.paging as Record<string, unknown> | undefined;
    if (paging) {
      delete paging.next;
      delete paging.previous;
    }
    return out;
  };
  const edges = (names: string[]): Getters => Object.fromEntries(names.map((n) => [n, (spec: FieldSpec) => edge(spec, n)]));

  switch (ref.type) {
    case "user": {
      const u = ref.rec;
      return {
        defaults: ["name"],
        getters: {
          id: () => u.id,
          name: () => u.name,
          first_name: () => u.firstName,
          last_name: () => u.lastName,
          short_name: () => u.firstName,
          name_format: () => `{first} {last}`,
          email: () => u.email,
          picture: () => silhouette(),
          link: () => `https://www.facebook.com/app_scoped_user_id/${u.id}/`,
          ...edges(["accounts"]),
        },
      };
    }
    case "page": {
      const p = ref.rec;
      return {
        defaults: ["name"],
        getters: {
          id: () => p.id,
          name: () => p.name,
          about: () => p.about,
          category: () => p.category,
          category_list: () => p.categoryList,
          fan_count: () => p.fans,
          followers_count: () => p.followers,
          talking_about_count: () => 0,
          link: () => `https://www.facebook.com/${p.username || p.id}`,
          username: () => p.username,
          website: () => p.website,
          // After the person removed the app its page tokens are dead; signing in again hands out new ones.
          access_token: () => {
            const rec = st.tokens[p.token];
            if (!rec || rec.revokedAt) p.token = mintToken(lk, "page", { pageId: p.id });
            return p.token;
          },
          tasks: () => PAGE_TASKS,
          is_published: () => true,
          verification_status: () => "not_verified",
          picture: () => silhouette(),
          instagram_business_account: () => (p.igId ? { id: p.igId } : undefined),
          ...edges(["feed", "posts", "published_posts", "scheduled_posts", "photos"]),
        },
      };
    }
    case "post": {
      const p = ref.rec;
      const page = pageOf(st, p.pageId);
      const photo = p.photoId ? st.photos.find((x) => x.id === p.photoId) : undefined;
      return {
        defaults: ["created_time", "message"],
        getters: {
          id: () => p.id,
          message: () => p.message ?? undefined,
          story: () => undefined,
          created_time: () => gtime(p.createdAt),
          updated_time: () => gtime(p.updatedAt),
          from: () => nameAndId(page?.name ?? "", p.pageId),
          permalink_url: () => `https://www.facebook.com/${p.pageId}/posts/${postPart(p.id)}`,
          status_type: () => (p.kind === "photo" ? "added_photos" : p.kind === "link" ? "shared_story" : "mobile_status_update"),
          ...Object.fromEntries(DEPRECATED_POST_FIELDS.map((name) => [name, () => deprecatedField(name, version)])),
          attachments: (spec) => attachmentsOf(p, photo, spec, version),
          full_picture: () => photo?.url,
          picture: () => photo?.url,
          is_published: () => p.published,
          scheduled_publish_time: () => (p.scheduledAt ? unix(p.scheduledAt) : undefined),
          shares: () => ({ count: 0 }),
          ...edges(["comments", "likes", "reactions"]),
        },
      };
    }
    case "photo": {
      const p = ref.rec;
      const page = pageOf(st, p.pageId);
      return {
        defaults: ["created_time", "name"],
        getters: {
          id: () => p.id,
          created_time: () => gtime(p.createdAt),
          updated_time: () => gtime(p.createdAt),
          name: () => p.caption ?? undefined,
          link: () => `https://www.facebook.com/photo.php?fbid=${p.id}`,
          images: () => [{ height: 720, source: p.url, width: 960 }],
          picture: () => p.url,
          width: () => 960,
          height: () => 720,
          from: () => nameAndId(page?.name ?? "", p.pageId),
          page_story_id: () => p.postId ?? undefined,
          ...edges(["likes", "reactions"]),
        },
      };
    }
    case "comment": {
      const c = ref.rec;
      const parent = c.parentId !== c.rootId ? st.comments.find((x) => x.id === c.parentId) : undefined;
      if (c.kind === "ig") {
        return {
          defaults: ["text", "timestamp"],
          getters: {
            id: () => c.id,
            text: () => c.message,
            timestamp: () => gtime(c.createdAt),
            username: () => c.username ?? c.fromName,
            like_count: () => c.likes,
            from: () => fromOf(c),
            hidden: () => c.hidden,
            media: () => ({ id: c.rootId }),
            parent_id: () => (parent ? parent.id : undefined),
            ...edges(["replies"]),
          },
        };
      }
      return {
        defaults: ["created_time", "from", "message"],
        getters: {
          id: () => c.id,
          message: () => c.message,
          created_time: () => gtime(c.createdAt),
          from: () => fromOf(c),
          like_count: () => c.likes,
          comment_count: () => st.comments.filter((x) => x.parentId === c.id).length,
          can_remove: () => true,
          can_comment: () => true,
          can_hide: () => true,
          can_like: () => true,
          is_hidden: () => c.hidden,
          user_likes: () => false,
          permalink_url: () => `https://www.facebook.com/${c.rootId.split("_")[0]}/posts/${postPart(c.rootId)}?comment_id=${postPart(c.id)}`,
          parent: () => (parent ? { created_time: gtime(parent.createdAt), from: fromOf(parent), message: parent.message, id: parent.id } : undefined),
          ...edges(["comments"]),
        },
      };
    }
    case "ig_user": {
      const g = ref.rec;
      return {
        defaults: [],
        getters: {
          id: () => g.id,
          username: () => g.username,
          name: () => g.name,
          biography: () => g.biography,
          website: () => g.website,
          followers_count: () => g.followers,
          follows_count: () => g.follows,
          media_count: () => g.mediaBase + listedMedia(st, g.id).length,
          profile_picture_url: () => silhouette(320).data.url,
          ig_id: () => Number(g.id.slice(-10)),
          ...edges(["media", "stories"]),
        },
      };
    }
    case "ig_media": {
      const m = ref.rec;
      const ig = st.ig.find((x) => x.id === m.igId);
      return {
        defaults: [],
        getters: {
          id: () => m.id,
          caption: () => m.caption ?? undefined,
          media_type: () => m.mediaType,
          media_product_type: () => m.productType,
          media_url: () => m.url,
          thumbnail_url: () => (m.mediaType === "VIDEO" ? m.url : undefined),
          // "Some fields, such as permalink, cannot be used on photos within albums (children)."
          permalink: () => (m.albumId ? undefined : `https://www.instagram.com/${m.productType === "REELS" ? "reel" : "p"}/${m.shortcode}/`),
          shortcode: () => m.shortcode,
          timestamp: () => gtime(m.createdAt),
          like_count: () => m.likes,
          // Every comment on the media, replies included (the IG Media reference: the count "includes replies").
          comments_count: () => st.comments.filter((c) => c.rootId === m.id).length,
          username: () => ig?.username,
          owner: () => ({ id: m.igId }),
          is_comment_enabled: () => true,
          ...edges(["comments", "children"]),
        },
      };
    }
    case "ig_container": {
      const b = ref.rec;
      return {
        defaults: [],
        getters: {
          id: () => b.id,
          status_code: () => b.status,
          status: () => (b.status === "PUBLISHED" ? "Published: Media has been published." : "Finished: Media has been processed and is ready to publish."),
        },
      };
    }
  }
}

/** The thing as JSON, with the fields asked for (or its default fields). Throws GraphFail for a field it doesn't have. */
export function render(lk: Lk<MetaState>, ref: NodeRef, fields: string | null | undefined, version: string, defaultsOverride?: string[]): Record<string, unknown> {
  const { getters, defaults } = shapeOf(lk, ref, version);
  return project(getters, defaultsOverride ?? defaults, fields, TYPE_NAMES[ref.type], version);
}
