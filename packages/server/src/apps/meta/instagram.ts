/**
 * Instagram content publishing, the two-step way the Graph API does it:
 *
 *   POST /{ig-user-id}/media           image_url (or video_url), caption  -> { id }   a media container, status FINISHED
 *   POST /{ig-user-id}/media_publish   creation_id                        -> { id }   the published media
 *
 * Linking is read with GET /{page-id}?fields=instagram_business_account; the container's state with
 * GET /{container-id}?fields=status_code. Reading media and comments is in graph.ts.
 */
import { lkOf, type FakeApp, type FakeContext } from "../../define-app.js";
import { makeMedia } from "./records.js";
import { freshNum, type MetaState } from "./state.js";
import { actorOf, refFor, reply, versionFrom } from "./graph.js";
import { graphError, invalidParam, mayActOn, missingParam, noField, paramsOf, permissionError, text, unsupported, say } from "./util.js";
import { ownerPageId, TYPE_NAMES } from "./nodes.js";

const CAPTION_MAX = 2200;
const PUBLISH_LIMIT = 100;
const DAY = 24 * 3600_000;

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

async function createContainer(c: FakeContext): Promise<Response> {
  const lk = lkOf<MetaState>(c);
  const v = versionFrom(c);
  const got = igFor(c);
  if ("error" in got) return got.error;
  const ig = got.ig;
  const p = await paramsOf(c);
  const type = (text(p, "media_type") ?? "").toUpperCase();
  if (type && !["IMAGE", "VIDEO", "REELS", "STORIES", "CAROUSEL"].includes(type)) return invalidParam("Invalid parameter", v);
  const isVideo = type === "VIDEO" || type === "REELS";
  const url = isVideo ? text(p, "video_url") : text(p, "image_url");
  if (!url) return missingParam(isVideo ? "video_url" : "image_url", v);
  if (!/^https?:\/\/\S+$/i.test(url)) {
    return graphError(400, "The media could not be fetched from this URI: " + url, { code: 9004, subcode: 2207052, transient: false, userTitle: "Media upload has failed", userMsg: `The media could not be fetched from this URI: ${url}` }, v);
  }
  const caption = text(p, "caption") ?? null;
  if (caption && caption.length > CAPTION_MAX) {
    return graphError(400, "Invalid parameter", { code: 100, subcode: 2207023, transient: false, userTitle: "Caption is too long", userMsg: `The caption is ${caption.length} characters; Instagram allows ${CAPTION_MAX}.` }, v);
  }
  const box = { id: freshNum(17, "179"), igId: ig.id, mediaType: type || "IMAGE", url, caption, createdAt: lk.now(), status: "FINISHED" as const, mediaId: null };
  lk.state.containers.push(box);
  // keep the saved state small: old containers that were never used fall away
  if (lk.state.containers.length > 200) lk.state.containers.splice(0, lk.state.containers.length - 200);
  say(lk, { sentence: `Prepared an Instagram ${isVideo ? "video" : "photo"} for @${ig.username} (not published yet)`, title: "Prepare an Instagram post" });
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
  if (!box) {
    return graphError(400, "Invalid parameter", { code: 100, subcode: 2207006, transient: false, userTitle: "Media ID is not available", userMsg: `The media with ID ${creation} is not available. It may have expired or belong to another account.` }, v);
  }
  if (box.status === "PUBLISHED") {
    return graphError(400, "Media ID is not available", { code: 9007, subcode: 2207027, transient: false, userTitle: "Media ID is not available", userMsg: "This media has already been published." }, v);
  }
  const used = st.publishes.filter((t) => lk.now() - t < DAY);
  if (used.length >= PUBLISH_LIMIT) {
    return graphError(400, "The maximum number of posts for 24 hours has been reached", { code: 9, subcode: 2207042, transient: false, userTitle: "Publishing limit reached", userMsg: `This account can publish ${PUBLISH_LIMIT} posts in 24 hours.` }, v);
  }
  const reel = box.mediaType === "REELS";
  const media = makeMedia(lk, ig.id, { caption: box.caption, url: box.url, productType: reel ? "REELS" : "FEED", mediaType: reel || box.mediaType === "VIDEO" ? "VIDEO" : "IMAGE", at: lk.now() });
  box.status = "PUBLISHED";
  box.mediaId = media.id;
  st.publishes = [...used, lk.now()];
  say(lk, { sentence: `Published ${box.caption ? `\u201c${box.caption.slice(0, 40)}${box.caption.length > 40 ? "\u2026" : ""}\u201d ` : "a photo "}to Instagram as @${ig.username}`, title: "Publish to Instagram" });
  return reply(c, { id: media.id });
}

export function mountInstagram(app: FakeApp, prefix: string) {
  app.post(`${prefix}/:id/media`, createContainer);
  app.post(`${prefix}/:id/media_publish`, publish);
}
