/** What can be made to happen from outside: someone comments, and checking the webhook address. */
import { DOT, type Lk, type Trigger } from "../../define-app.js";
import { emitFeedComment, emitIgComment, handshake, canCall } from "./hooks.js";
import { COMMENT_LINES, NEIGHBORS, boot, makeComment, neighborId } from "./records.js";
import type { MetaState, PostRec } from "./state.js";

const clip = (s: string, n = 48) => (s.length > n ? `${s.slice(0, n - 1)}\u2026` : s);
const NOT_TOLD = "No webhook address is set, so your app was not told. Set \u201cWebhooks go to\u201d in Setup.";

/** The post a "someone comments" trigger lands on: the one asked for, or the newest published post. */
function targetPost(st: MetaState, id?: string): PostRec | undefined {
  const pool = st.posts.filter((p) => p.published && (id ? p.id === id : true));
  return pool.sort((a, b) => b.createdAt - a.createdAt)[0];
}

/** The next neighbor and what they say, so repeated runs don't repeat themselves. */
function nextVoice(st: MetaState, kind: "fb" | "ig") {
  const n = st.comments.filter((c) => c.kind === kind).length;
  return { who: NEIGHBORS[n % NEIGHBORS.length]!, line: COMMENT_LINES[n % COMMENT_LINES.length]! };
}

const commentOnPost: Trigger<MetaState> = {
  id: "comment.new",
  label: "Someone comments on a post",
  hint: (lk) => {
    boot(lk);
    const post = targetPost(lk.state);
    const page = post ? lk.state.pages.find((p) => p.id === post.pageId) : undefined;
    return post && page ? `Meta${DOT}${page.name}, \u201c${clip(post.message ?? "a post", 36)}\u201d` : `Meta${DOT}no post to comment on yet`;
  },
  run: (lk, params) => {
    boot(lk);
    const st = lk.state;
    const post = targetPost(st, params.post);
    if (!post) return { message: params.post ? `There is no published post ${params.post}.` : "The page has no published posts yet, so there is nothing to comment on." };
    const page = st.pages.find((p) => p.id === post.pageId)!;
    const { who, line } = nextVoice(st, "fb");
    const comment = makeComment(lk, post.id, { message: params.message?.trim() || line, fromId: neighborId(lk, who.key), fromName: who.name, at: lk.now() });
    const sent = emitFeedComment(lk, page, post, comment);
    return { message: `${who.name} commented on \u201c${clip(post.message ?? "a post")}\u201d on the ${page.name} page: \u201c${clip(comment.message, 60)}\u201d. ${sent.length ? "Sent a feed webhook to your app." : NOT_TOLD}` };
  },
};

/** What a passer-by comments on: a post or reel on the profile, not a story or one photo inside a carousel. */
const commentable = (st: MetaState) => st.media.filter((m) => !m.albumId && m.productType !== "STORY");

const commentOnInstagram: Trigger<MetaState> = {
  id: "ig.comment.new",
  label: "Someone comments on an Instagram photo",
  hint: (lk) => {
    boot(lk);
    const media = commentable(lk.state).sort((a, b) => b.createdAt - a.createdAt)[0];
    const ig = media ? lk.state.ig.find((g) => g.id === media.igId) : undefined;
    return media && ig ? `Meta${DOT}@${ig.username}, \u201c${clip(media.caption ?? "a photo", 36)}\u201d` : `Meta${DOT}no Instagram photo to comment on yet`;
  },
  run: (lk, params) => {
    boot(lk);
    const st = lk.state;
    const media = (params.media ? st.media.filter((m) => m.id === params.media) : commentable(st)).sort((a, b) => b.createdAt - a.createdAt)[0];
    if (!media) return { message: "There are no Instagram photos yet, so there is nothing to comment on. Publish one with media_publish first." };
    const ig = st.ig.find((g) => g.id === media.igId)!;
    const { who, line } = nextVoice(st, "ig");
    const comment = makeComment(lk, media.id, { message: params.message?.trim() || line, fromId: neighborId(lk, who.key), fromName: who.name, username: who.username, at: lk.now() });
    const sent = emitIgComment(lk, ig, media, comment);
    return { message: `${who.name} commented on an Instagram photo by @${ig.username}: \u201c${clip(comment.message, 60)}\u201d. ${sent.length ? "Sent a comments webhook to your app." : NOT_TOLD}` };
  },
};

/** Where the handshake goes: a registered callback, else the sandbox's "webhooks go to". */
function callbackFor(lk: Lk<MetaState>): { url: string; verifyToken: string } | null {
  const sub = lk.state.subs[0];
  if (sub) return { url: sub.callbackUrl, verifyToken: sub.verifyToken };
  const target = lk.webhookTarget();
  return target ? { url: target, verifyToken: String(lk.settings.verifyToken ?? "lookalyke-verify") } : null;
}

const verifyCallback: Trigger<MetaState> = {
  id: "webhook.verify",
  label: "Meta checks your webhook address",
  hint: (lk) => {
    const cb = callbackFor(lk);
    return cb ? `Meta${DOT}${cb.url}` : `Meta${DOT}no webhook address set`;
  },
  run: async (lk) => {
    const cb = callbackFor(lk);
    if (!cb) return { message: "No webhook address is set. Set \u201cWebhooks go to\u201d in Setup, or register one with POST /{app-id}/subscriptions." };
    if (!canCall(lk, cb.url)) return { message: `${cb.url} isn't an address this copy may call, so the handshake was not tried. Use the sandbox's \u201cWebhooks go to\u201d address.` };
    const h = await handshake(cb.url, cb.verifyToken);
    const sub = lk.state.subs.find((s) => s.callbackUrl === cb.url);
    if (sub) sub.verified = h.ok;
    return { message: h.ok ? `Meta sent your app the handshake (hub.mode=subscribe) and it answered with the challenge. The address is verified.` : `The handshake failed: ${h.detail} Answer GET with 200 and the hub.challenge when hub.verify_token is \u201c${cb.verifyToken}\u201d.` };
  },
};

export const metaTriggers: Trigger<MetaState>[] = [commentOnPost, commentOnInstagram, verifyCallback];
