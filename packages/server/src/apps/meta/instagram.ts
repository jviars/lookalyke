/**
 * Instagram content publishing, the two-step way the Graph API does it:
 *
 *   POST /{ig-user-id}/media           image_url (or video_url), caption  -> { id }   a media container, status FINISHED
 *   POST /{ig-user-id}/media_publish   creation_id                        -> { id }   the published media
 *
 * What a container can be (developers.facebook.com/docs/instagram-platform/instagram-graph-api/reference/ig-user/media):
 * a photo (`image_url`, no media_type), a video or reel (`media_type=VIDEO|REELS` with `video_url`), a story
 * (`media_type=STORIES` with either), or a carousel (`media_type=CAROUSEL` with `children`, the ids of containers made
 * with `is_carousel_item=true`). A carousel is published as one CAROUSEL_ALBUM whose photos are its `children`; a story
 * is media_product_type STORY and is read from /{ig-user-id}/stories, not /media.
 *
 * Linking is read with GET /{page-id}?fields=instagram_business_account; the container's state with
 * GET /{container-id}?fields=status_code. Reading media and comments is in graph.ts.
 */
import { lkOf, type FakeApp, type FakeContext } from "../../define-app.js";
import { makeMedia } from "./records.js";
import { freshNum, type ContainerRec, type MetaState } from "./state.js";
import { actorOf, refFor, reply, versionFrom } from "./graph.js";
import { graphError, mayActOn, missingParam, noField, paramsOf, permissionError, text, truthy, unsupported, say } from "./util.js";
import { ownerPageId, TYPE_NAMES } from "./nodes.js";

const CAPTION_MAX = 2200;
const PUBLISH_LIMIT = 100;
const DAY = 24 * 3600_000;
/**
 * A carousel holds 2 to 20 photos and videos. The endpoint reference says `children` takes "up to 20 container IDs";
 * the error table's sentence for subcode 2207028 still says "no more than 10", and is sent as Meta prints it.
 */
const CAROUSEL_MIN = 2;
const CAROUSEL_MAX = 20;
const MEDIA_TYPES = ["IMAGE", "VIDEO", "REELS", "STORIES", "CAROUSEL"];

/**
 * Instagram's publishing errors, from its error table
 * (developers.facebook.com/docs/instagram-platform/instagram-graph-api/reference/error-codes): HTTP 400, each with its
 * own code and subcode. The titles are this fake's words; the table gives only the message.
 */
const notFound = (id: string, v: string) => graphError(400, `The media with ${id} cannot be found`, { code: 24, subcode: 2207006, transient: false, userTitle: "Media ID is not available", userMsg: `The media with ID ${id} is not available. It may have expired or belong to another account.` }, v);

/** A person/app may use an Instagram account only through the page it is linked to. */
function igFor(c: FakeContext): { ig: MetaState["ig"][number] } | { error: Response } {
  const lk = lkOf<MetaState>(c);
  const v = versionFrom(c);
  const id = c.req.param("id")!;
  const actor = actorOf(c);
  const ref = refFor(lk, actor, id);
  if (!ref) return { error: unsupported("post", id, v) };
  if (ref.type !== "ig_user") return { error: noField(c.req.path.endsWith("media_publish") ? "media_publish" : "media", TYPE_NAMES[ref.type], v) };
  const pageId = ownerPageId(lk.state, ref);
  if (pageId && !mayActOn(actor, pageId)) return { error: permissionError(v) };
  return { ig: ref.rec };
}

/** `children` as a list of ids: a comma list, or a JSON array (sent as JSON or as its text in a form field). */
const idList = (raw: string | undefined) => (raw ?? "").split(/[\s,[\]"']+/).filter(Boolean);

async function createContainer(c: FakeContext): Promise<Response> {
  const lk = lkOf<MetaState>(c);
  const st = lk.state;
  const v = versionFrom(c);
  const got = igFor(c);
  if ("error" in got) return got.error;
  const ig = got.ig;
  const p = await paramsOf(c);
  const type = (text(p, "media_type") ?? "").toUpperCase();
  if (type && !MEDIA_TYPES.includes(type)) {
    return graphError(400, `The media type ${type} is unknown.`, { code: 100, subcode: 2207023, transient: false, userTitle: "Unknown media type", userMsg: `The media type ${type} is unknown. Use CAROUSEL, REELS or STORIES, or leave media_type out for a photo.` }, v);
  }
  const caption = text(p, "caption") ?? null;
  if (caption && caption.length > CAPTION_MAX) {
    const message = `The submitted image's caption was ${caption.length} characters long. The maximum number of characters permitted for a caption is ${CAPTION_MAX}. Please submit media with a shorter caption.`;
    return graphError(400, message, { code: 36004, subcode: 2207010, transient: false, userTitle: "Caption is too long", userMsg: message }, v);
  }
  const base = { id: freshNum(17, "179"), igId: ig.id, mediaType: type || "IMAGE", caption, createdAt: lk.now(), status: "FINISHED" as const, mediaId: null };
  let box: ContainerRec;

  if (type === "CAROUSEL") {
    const raw = text(p, "children");
    if (raw === undefined) return missingParam("children", v);
    const ids = idList(raw);
    if (ids.length < CAROUSEL_MIN || ids.length > CAROUSEL_MAX) {
      const message = "Your post won't work as a carousel. Carousels need at least 2 photos/videos and no more than 10 photos/videos.";
      return graphError(400, message, { code: 100, subcode: 2207028, transient: false, userTitle: "Can't make a carousel", userMsg: message }, v);
    }
    const items = ids.map((id) => st.containers.find((b) => b.id === id && b.igId === ig.id && b.status === "FINISHED" && b.mediaType !== "CAROUSEL"));
    const missing = ids.find((_, i) => !items[i]);
    if (missing) return notFound(missing, v);
    box = { ...base, url: items[0]!.url, children: ids };
  } else {
    const wantsVideo = type === "VIDEO" || type === "REELS";
    const video = text(p, "video_url");
    const image = text(p, "image_url");
    // A story is a photo or a video; anything else is one or the other.
    const url = wantsVideo ? video : type === "STORIES" ? (video ?? image) : image;
    if (!url) return missingParam(wantsVideo ? "video_url" : "image_url", v);
    if (!/^https?:\/\/\S+$/i.test(url)) {
      return graphError(400, "The media could not be fetched from this URI: " + url, { code: 9004, subcode: 2207052, transient: false, userTitle: "Media upload has failed", userMsg: `The media could not be fetched from this URI: ${url}` }, v);
    }
    const isVideo = wantsVideo || (type === "STORIES" && video !== undefined);
    const carouselItem = truthy(p.is_carousel_item, false);
    // "Not supported on images or videos in carousels": a carousel item keeps no caption of its own.
    box = { ...base, caption: carouselItem ? null : caption, url, ...(isVideo ? { video: true } : {}), ...(carouselItem ? { carouselItem: true } : {}) };
  }
  st.containers.push(box);
  // keep the saved state small: old containers that were never used fall away
  if (st.containers.length > 200) st.containers.splice(0, st.containers.length - 200);
  const what = type === "CAROUSEL" ? `carousel of ${box.children!.length}` : type === "STORIES" ? "story" : box.video ? "video" : "photo";
  say(lk, { sentence: `Prepared an Instagram ${what} for @${ig.username} (not published yet)`, title: "Prepare an Instagram post" });
  return reply(c, { id: box.id });
}

async function publish(c: FakeContext): Promise<Response> {
  const lk = lkOf<MetaState>(c);
  const st = lk.state;
  const v = versionFrom(c);
  const got = igFor(c);
  if ("error" in got) return got.error;
  const ig = got.ig;
  const p = await paramsOf(c);
  const creation = text(p, "creation_id");
  if (!creation) return missingParam("creation_id", v);
  const box = st.containers.find((b) => b.id === creation && b.igId === ig.id);
  if (!box) return notFound(creation, v);
  if (box.status === "PUBLISHED") {
    return graphError(400, "Media ID is not available", { code: 9007, subcode: 2207027, transient: false, userTitle: "Media ID is not available", userMsg: "This media has already been published." }, v);
  }
  const used = st.publishes.filter((t) => lk.now() - t < DAY);
  if (used.length >= PUBLISH_LIMIT) {
    return graphError(400, "The maximum number of posts for 24 hours has been reached", { code: 9, subcode: 2207042, transient: false, userTitle: "Publishing limit reached", userMsg: `This account can publish ${PUBLISH_LIMIT} posts in 24 hours.` }, v);
  }
  const now = lk.now();
  const kindOf = (b: ContainerRec): "VIDEO" | "IMAGE" => (b.video || b.mediaType === "VIDEO" || b.mediaType === "REELS" ? "VIDEO" : "IMAGE");
  let media;
  if (box.mediaType === "CAROUSEL") {
    // One album; each of its containers becomes a photo or video inside it. A carousel counts as a single post.
    const items = (box.children ?? []).map((id) => st.containers.find((b) => b.id === id && b.igId === ig.id)).filter((b): b is ContainerRec => !!b);
    media = makeMedia(lk, ig.id, { caption: box.caption, url: items[0]?.url ?? box.url, productType: "FEED", mediaType: "CAROUSEL_ALBUM", at: now });
    for (const item of items) {
      const child = makeMedia(lk, ig.id, { caption: null, url: item.url, productType: "FEED", mediaType: kindOf(item), at: now, albumId: media.id });
      item.status = "PUBLISHED";
      item.mediaId = child.id;
    }
  } else {
    const productType = box.mediaType === "REELS" ? "REELS" : box.mediaType === "STORIES" ? "STORY" : "FEED";
    media = makeMedia(lk, ig.id, { caption: box.caption, url: box.url, productType, mediaType: kindOf(box), at: now });
  }
  box.status = "PUBLISHED";
  box.mediaId = media.id;
  st.publishes = [...used, now];
  const noun = box.mediaType === "CAROUSEL" ? "a carousel " : box.mediaType === "STORIES" ? "a story " : box.video ? "a video " : "a photo ";
  say(lk, { sentence: `Published ${box.caption ? `“${box.caption.slice(0, 40)}${box.caption.length > 40 ? "…" : ""}” ` : noun}to Instagram as @${ig.username}`, title: "Publish to Instagram" });
  return reply(c, { id: media.id });
}

export function mountInstagram(app: FakeApp, prefix: string) {
  app.post(`${prefix}/:id/media`, createContainer);
  app.post(`${prefix}/:id/media_publish`, publish);
}
