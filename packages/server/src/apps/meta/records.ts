/**
 * Making the things the fake holds: the person and their first page on first use, posts, comments, Instagram media.
 * Routes, triggers and the seed all go through these so an id and a count always mean the same thing.
 */
import type { Lk } from "../../define-app.js";
import { addPage, freshNum, shortcode, stableNum, type CommentRec, type IgMediaRec, type MetaState, type PageRec, type PostRec } from "./state.js";

/** First-use setup: Dana Reyes, who manages one page ("Maple Crew") with an Instagram account. Safe to call every time. */
export function boot(lk: Lk<MetaState>): void {
  const st = lk.state;
  if (st.ready) return;
  st.ready = true;
  st.user = { id: stableNum(lk, "user", 16, "10"), name: "Dana Reyes", firstName: "Dana", lastName: "Reyes", email: "dana.reyes@maplecrew.example" };
  if (!st.pages.length) {
    addPage(lk, {
      key: "maple-crew",
      name: "Maple Crew",
      category: "Roofing Service",
      about: "Roofs, gutters and spring clean-ups in Springfield, Ohio.",
      username: "maplecrew",
      website: "https://maplecrew.example",
      fans: 1240,
      followers: 1315,
      ig: { username: "maplecrew.roofing", name: "Maple Crew", biography: "Roofs, gutters, clean-ups. Springfield, OH.", followers: 842, follows: 190, mediaBase: 37 },
    });
  }
}

/** The people who comment on the page's posts: fake Facebook users with stable ids. */
export const NEIGHBORS: Array<{ key: string; name: string; username: string }> = [
  { key: "dana-whitfield", name: "Dana Whitfield", username: "dana.whitfield" },
  { key: "ortega", name: "Ortega Landscaping", username: "ortega.landscaping" },
  { key: "priya", name: "Priya Nair", username: "priya.nair" },
  { key: "marcus", name: "Marcus Bell", username: "marcusbell" },
  { key: "pine-court", name: "Pine Court Dental", username: "pinecourtdental" },
  { key: "harbor", name: "Harbor Street Bakery", username: "harborstreetbakery" },
];

export const neighborId = (lk: Lk<MetaState>, key: string) => stableNum(lk, `person:${key}`, 16, "10");

export const COMMENT_LINES = [
  "How soon can you start? We have a leak over the garage.",
  "Do you do free estimates for a whole street?",
  "Thanks for fixing our gutters last week, they look great!",
  "Is the 30-year shingle in charcoal still in stock?",
  "Can someone call me about the quote? I sent a message too.",
  "Love the new roof on Orchard Lane.",
];

export function makePost(lk: Lk<MetaState>, page: PageRec, o: { message?: string | null; link?: string | null; kind?: PostRec["kind"]; photoId?: string | null; at?: number; published?: boolean; scheduledAt?: number | null; likes?: number }): PostRec {
  const at = o.at ?? lk.now();
  const post: PostRec = {
    id: `${page.id}_${freshNum(15)}`,
    pageId: page.id,
    message: o.message ?? null,
    link: o.link ?? null,
    kind: o.kind ?? (o.link ? "link" : "status"),
    photoId: o.photoId ?? null,
    createdAt: at,
    updatedAt: at,
    published: o.published ?? true,
    scheduledAt: o.scheduledAt ?? null,
    likes: o.likes ?? 0,
  };
  lk.state.posts.push(post);
  return post;
}

/** A comment on a post, a reply to a comment, or a comment on an Instagram photo. */
export function makeComment(
  lk: Lk<MetaState>,
  parentId: string,
  o: { message: string; fromId: string; fromName: string; username?: string | null; at?: number; likes?: number },
): CommentRec {
  const st = lk.state;
  const parentComment = st.comments.find((c) => c.id === parentId);
  const rootId = parentComment ? parentComment.rootId : parentId;
  const kind: CommentRec["kind"] = st.media.some((m) => m.id === rootId) ? "ig" : "fb";
  const part = parentId.includes("_") ? (parentId.split("_")[1] ?? parentId) : parentId;
  const at = o.at ?? lk.now();
  const c: CommentRec = {
    id: kind === "ig" ? freshNum(17, "179") : `${part}_${freshNum(15)}`,
    parentId,
    rootId,
    kind,
    message: o.message,
    fromId: o.fromId,
    fromName: o.fromName,
    username: o.username ?? null,
    createdAt: at,
    likes: o.likes ?? 0,
    hidden: false,
  };
  st.comments.push(c);
  const root = st.posts.find((p) => p.id === rootId);
  if (root) root.updatedAt = Math.max(root.updatedAt, at);
  return c;
}

export function makeMedia(lk: Lk<MetaState>, igId: string, o: { caption?: string | null; url: string; at?: number; likes?: number; productType?: IgMediaRec["productType"]; mediaType?: IgMediaRec["mediaType"]; albumId?: string }): IgMediaRec {
  const m: IgMediaRec = {
    id: freshNum(17, "179"),
    igId,
    caption: o.caption ?? null,
    mediaType: o.mediaType ?? "IMAGE",
    productType: o.productType ?? "FEED",
    url: o.url,
    shortcode: shortcode(),
    createdAt: o.at ?? lk.now(),
    likes: o.likes ?? 0,
    ...(o.albumId ? { albumId: o.albumId } : {}),
  };
  lk.state.media.push(m);
  return m;
}
