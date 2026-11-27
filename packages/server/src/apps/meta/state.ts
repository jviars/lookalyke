/** What the Meta fake keeps for a sandbox. Plain JSON only: it is saved after every request. */
import type { Lk } from "../../define-app.js";
import { deriveHex, randomHex } from "../../ids.js";

export interface UserRec {
  id: string;
  name: string;
  firstName: string;
  lastName: string;
  email: string;
}

export interface PageRec {
  id: string;
  name: string;
  category: string;
  categoryList: Array<{ id: string; name: string }>;
  about: string;
  username: string;
  website: string;
  fans: number;
  followers: number;
  /** The page's own access token (what /me/accounts hands out). */
  token: string;
  /** The Instagram business account linked to this page, if any. */
  igId: string | null;
  /** What POST /{page-id}/subscribed_apps asked for. */
  subscribed: string[];
  createdAt: number;
}

export interface PostRec {
  /** <page id>_<post id>, as Facebook writes it. */
  id: string;
  pageId: string;
  message: string | null;
  link: string | null;
  kind: "status" | "link" | "photo";
  photoId: string | null;
  createdAt: number;
  updatedAt: number;
  published: boolean;
  scheduledAt: number | null;
  likes: number;
}

export interface PhotoRec {
  id: string;
  pageId: string;
  caption: string | null;
  url: string;
  createdAt: number;
  postId: string | null;
}

export interface CommentRec {
  /** <post id>_<comment id> */
  id: string;
  /** What it was written on: a post (fb), a comment it replies to, or an Instagram media id. */
  parentId: string;
  /** The post or media at the top of the thread, for counting and cleaning up. */
  rootId: string;
  kind: "fb" | "ig";
  message: string;
  fromId: string;
  fromName: string;
  /** Instagram only. */
  username: string | null;
  createdAt: number;
  likes: number;
  hidden: boolean;
}

export interface IgRec {
  id: string;
  pageId: string;
  username: string;
  name: string;
  biography: string;
  website: string;
  followers: number;
  follows: number;
  /** Posts that existed before this sandbox (media_count adds the ones published here). */
  mediaBase: number;
}

export interface IgMediaRec {
  id: string;
  igId: string;
  caption: string | null;
  mediaType: "IMAGE" | "VIDEO" | "CAROUSEL_ALBUM";
  productType: "FEED" | "REELS" | "STORY";
  url: string;
  shortcode: string;
  createdAt: number;
  likes: number;
  /** A photo or video inside a carousel: the id of the album it belongs to. It is read through the album's `children`, not listed on its own. */
  albumId?: string;
}

export interface ContainerRec {
  id: string;
  igId: string;
  mediaType: string;
  url: string;
  caption: string | null;
  createdAt: number;
  /** "FINISHED" until it is published, then "PUBLISHED". */
  status: "FINISHED" | "PUBLISHED";
  mediaId: string | null;
  /** Made with is_carousel_item=true: it is published as part of a carousel, through that container's `children`. */
  carouselItem?: boolean;
  /** A CAROUSEL container's items: the ids of the containers it was made from, in order. */
  children?: string[];
  /** Made from a video_url (a STORIES container can hold either a photo or a video). */
  video?: boolean;
}

export interface TokenRec {
  kind: "user" | "page" | "app";
  pageId?: string;
  scopes: string[];
  issuedAt: number;
  /** 0 = does not expire (a page token from a long-lived user token). */
  expiresAt: number;
  /** When the person removed the app (DELETE /{user-id}/permissions). The token is kept a day so it can be told from one that never existed. */
  revokedAt?: number;
}

export interface CodeRec {
  redirectUri: string;
  scopes: string[];
  at: number;
  used: boolean;
}

export interface SubRec {
  object: string;
  callbackUrl: string;
  verifyToken: string;
  fields: string[];
  /** Whether the handshake with the callback was done and answered, or null when it was not tried. */
  verified: boolean | null;
  /** The Graph version the subscription was made under: its notifications are in that version's format. */
  version?: string;
}

export interface MetaState {
  ready: boolean;
  user: UserRec;
  pages: PageRec[];
  ig: IgRec[];
  posts: PostRec[];
  photos: PhotoRec[];
  comments: CommentRec[];
  media: IgMediaRec[];
  containers: ContainerRec[];
  tokens: Record<string, TokenRec>;
  codes: Record<string, CodeRec>;
  subs: SubRec[];
  /** When Instagram posts were published (for the 100 per 24 hours limit). */
  publishes: number[];
}

export const freshState = (): MetaState => ({
  ready: false,
  user: { id: "", name: "", firstName: "", lastName: "", email: "" },
  pages: [],
  ig: [],
  posts: [],
  photos: [],
  comments: [],
  media: [],
  containers: [],
  tokens: {},
  codes: {},
  subs: [],
  publishes: [],
});

/**
 * The Graph API versions that answer today (developers.facebook.com/docs/graph-api/changelog): v21.0, the oldest still
 * usable, through v27.0 (November 4, 2026). A request with no version, or with one that has expired (v19.0 went in May
 * 2026, v20.0 in September), is answered as the oldest usable one, which is what graph.facebook.com does.
 */
export const GRAPH_VERSIONS = ["v21.0", "v22.0", "v23.0", "v24.0", "v25.0", "v26.0", "v27.0"];
export const GRAPH_VERSION = GRAPH_VERSIONS[0]!;
export const LATEST_GRAPH_VERSION = GRAPH_VERSIONS.at(-1)!;
/** What a fresh long-lived user token can do. The secret key can do all of it. */
export const DEFAULT_SCOPES = ["pages_show_list", "pages_read_engagement", "pages_manage_posts", "pages_manage_engagement", "pages_manage_metadata", "instagram_basic", "instagram_content_publish", "instagram_manage_comments", "public_profile", "email"];
export const PAGE_TASKS = ["ANALYZE", "ADVERTISE", "MESSAGING", "MODERATE", "CREATE_CONTENT", "MANAGE"];

/* ---------------------------------------------------------------------------------------------------------------- */
/* ids: Facebook's are long numbers                                                                                 */
/* ---------------------------------------------------------------------------------------------------------------- */

/** n digits that do not start with 0, from a seed (the same seed always gives the same number). */
export function digitsFrom(seed: string, n: number, lead = ""): string {
  const hex = deriveHex(seed, n + 8);
  let out = lead;
  for (let i = 0; out.length < n; i++) out += String(parseInt(hex[i]!, 16) % 10);
  if (!lead && out[0] === "0") out = `1${out.slice(1)}`;
  return out.slice(0, n);
}

export const stableNum = (lk: Lk<any>, label: string, n = 15, lead = "") => digitsFrom(`${lk.sandbox.publicKey}:meta:${label}`, n, lead);
export const freshNum = (n = 15, lead = "") => digitsFrom(randomHex(40), n, lead);

/** A sandbox's Meta app id: 15 digits worked out from its public key (so a keyless sign-in page can tell whose it is). */
export const appIdFromKey = (publicKey: string) => digitsFrom(`${publicKey}:meta:app`, 15, "1");
export const appIdOf = (lk: Lk<any>) => appIdFromKey(lk.sandbox.publicKey);

/** An Instagram shortcode: 11 characters from the url-safe alphabet. */
export const shortcode = () => Buffer.from(randomHex(16), "hex").toString("base64url").slice(0, 11);

/* ---------------------------------------------------------------------------------------------------------------- */
/* making records (routes, triggers and the seed share these)                                                       */
/* ---------------------------------------------------------------------------------------------------------------- */

/** An access token this sandbox issues. It carries the sandbox's id (so the pipeline knows whose it is), never a key. */
export function mintToken(lk: Lk<MetaState>, kind: TokenRec["kind"], o: { pageId?: string; scopes?: string[]; expiresInMs?: number } = {}): string {
  const st = lk.state;
  const now = lk.now();
  // old, expired tokens fall away so a loop of sign-ins cannot grow the saved state for ever
  for (const [k, v] of Object.entries(st.tokens)) if ((v.expiresAt && v.expiresAt < now - 24 * 3600_000) || (v.revokedAt && v.revokedAt < now - 24 * 3600_000)) delete st.tokens[k];
  const token = lk.token("EAA");
  st.tokens[token] = { kind, ...(o.pageId ? { pageId: o.pageId } : {}), scopes: o.scopes ?? DEFAULT_SCOPES, issuedAt: now, expiresAt: o.expiresInMs ? now + o.expiresInMs : 0 };
  return token;
}

export interface PageInput {
  key: string;
  name: string;
  category: string;
  about: string;
  username: string;
  website: string;
  fans: number;
  followers: number;
  ig?: { username: string; name: string; biography: string; followers: number; follows: number; mediaBase: number };
}

/** A page the person manages, with its own token, and its linked Instagram account if it has one. */
export function addPage(lk: Lk<MetaState>, o: PageInput): PageRec {
  const st = lk.state;
  const id = stableNum(lk, `page:${o.key}`, 15, "1");
  const page: PageRec = {
    id,
    name: o.name,
    category: o.category,
    categoryList: [{ id: stableNum(lk, `cat:${o.category}`, 15, "1"), name: o.category }],
    about: o.about,
    username: o.username,
    website: o.website,
    fans: o.fans,
    followers: o.followers,
    token: "",
    igId: null,
    subscribed: [],
    createdAt: lk.now() - 400 * 24 * 3600_000,
  };
  page.token = mintToken(lk, "page", { pageId: id });
  if (o.ig) {
    const igId = stableNum(lk, `ig:${o.key}`, 17, "17841");
    st.ig.push({ id: igId, pageId: id, username: o.ig.username, name: o.ig.name, biography: o.ig.biography, website: o.website, followers: o.ig.followers, follows: o.ig.follows, mediaBase: o.ig.mediaBase });
    page.igId = igId;
  }
  st.pages.push(page);
  return page;
}
