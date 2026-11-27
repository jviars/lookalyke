/**
 * Starting data and the dashboard's "Saved data" tab.
 *
 * "busy-spring-week": the Maple Crew page with a week of posts (a status, a link, two photos), neighbors' comments with
 * the page's replies, a post scheduled for tomorrow, a second page, and a few Instagram photos with comments. Ids come
 * from the sandbox's public key, the times from `lk.now()`, so the seed comes out the same shape every run.
 */
import type { DataPanel, Lk, SavedRecordDto } from "../../define-app.js";
import { COMMENT_LINES, NEIGHBORS, boot, makeComment, makeMedia, makePost, neighborId } from "./records.js";
import { addPage, freshNum, type MetaState, type PhotoRec } from "./state.js";

const HOUR = 3600_000;
const DAY = 24 * HOUR;

export function seedBusySpringWeek(lk: Lk<MetaState>) {
  const st = lk.state;
  // start from the first-use state, then add the week
  st.ready = false;
  st.pages = [];
  st.ig = [];
  st.posts = [];
  st.photos = [];
  st.comments = [];
  st.media = [];
  st.containers = [];
  st.subs = [];
  st.publishes = [];
  st.tokens = {};
  st.codes = {};
  boot(lk);
  const now = lk.now();
  const crew = st.pages[0]!;
  const who = (key: string) => {
    const n = NEIGHBORS.find((x) => x.key === key)!;
    return { fromId: neighborId(lk, key), fromName: n.name, username: n.username };
  };
  const photoPost = (message: string, at: number, likes: number) => {
    const photo: PhotoRec = { id: freshNum(15), pageId: crew.id, caption: message, url: "data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7", createdAt: at, postId: null };
    const post = makePost(lk, crew, { message, kind: "photo", photoId: photo.id, at, likes });
    photo.postId = post.id;
    st.photos.push(photo);
    return post;
  };

  const p1 = makePost(lk, crew, { message: "Spring is here! Book your free roof check this month. Message us or call (555) 010-0100.", at: now - 6 * DAY - 2 * HOUR, likes: 31 });
  const p2 = makePost(lk, crew, { message: "Our spring gutter guide: what to check before the rain.", link: "https://maplecrew.example/spring-gutters", at: now - 5 * DAY - 4 * HOUR, likes: 12 });
  const p3 = photoPost("Finished roof on Orchard Lane. Charcoal architectural shingles, 30-year warranty.", now - 4 * DAY - HOUR, 58);
  const p4 = photoPost("Crew photo from this morning at Maple Ridge HOA. Thanks for the coffee!", now - 2 * DAY - 3 * HOUR, 44);
  const p5 = makePost(lk, crew, { message: "Storm coming Thursday. Tarps and emergency repairs available, call any time.", at: now - DAY - 2 * HOUR, likes: 19 });
  const p6 = makePost(lk, crew, { message: "Thank you, Pine Court Dental, for the five-star review!", at: now - 5 * HOUR, likes: 9 });
  makePost(lk, crew, { message: "Reminder: free roof checks end Friday.", at: now - HOUR, published: false, scheduledAt: now + DAY, likes: 0 });

  // neighbors comment and the page answers some of them
  const talk = (post: typeof p1, key: string, line: string, ageMs: number, reply?: string) => {
    const c = makeComment(lk, post.id, { message: line, ...who(key), at: now - ageMs, likes: 2 });
    if (reply) makeComment(lk, c.id, { message: reply, fromId: crew.id, fromName: crew.name, at: now - ageMs + 25 * 60_000, likes: 1 });
  };
  talk(p1, "dana-whitfield", COMMENT_LINES[1]!, 6 * DAY, "Yes, send us the street and we will quote it together.");
  talk(p1, "marcus", COMMENT_LINES[4]!, 5 * DAY + 20 * HOUR, "Calling you this afternoon, Marcus.");
  talk(p3, "ortega", COMMENT_LINES[5]!, 4 * DAY - 2 * HOUR);
  talk(p3, "priya", COMMENT_LINES[3]!, 3 * DAY + 20 * HOUR, "Yes, 240 bundles on the shelf.");
  talk(p4, "harbor", "Best crew on the street. Come by for a loaf anytime.", 2 * DAY);
  talk(p5, "dana-whitfield", COMMENT_LINES[0]!, 22 * HOUR);
  talk(p5, "marcus", "Can you cover the shed too?", 20 * HOUR);
  talk(p6, "pine-court", COMMENT_LINES[2]!, 4 * HOUR);
  talk(p2, "priya", "Thank you, this is useful.", 5 * DAY);

  // a second page, with no Instagram
  addPage(lk, { key: "maple-crew-careers", name: "Maple Crew Careers", category: "Business Service", about: "Roofing crews wanted in Springfield, Ohio.", username: "maplecrewjobs", website: "https://maplecrew.example/careers", fans: 212, followers: 230 });

  // Instagram photos with comments
  const ig = st.ig[0]!;
  const m1 = makeMedia(lk, ig.id, { caption: "Orchard Lane, finished. #roofing #springfieldohio", url: "https://maplecrew.example/photos/orchard-lane.jpg", at: now - 4 * DAY, likes: 87 });
  const m2 = makeMedia(lk, ig.id, { caption: "Crew coffee at Maple Ridge.", url: "https://maplecrew.example/photos/maple-ridge.jpg", at: now - 2 * DAY, likes: 63 });
  makeMedia(lk, ig.id, { caption: "Before and after: the Harbor Street Bakery roof.", url: "https://maplecrew.example/photos/harbor-street.jpg", at: now - 8 * HOUR, likes: 41 });
  const igTalk = (media: typeof m1, key: string, line: string, ageMs: number) => makeComment(lk, media.id, { message: line, fromId: neighborId(lk, key), fromName: NEIGHBORS.find((n) => n.key === key)!.name, username: NEIGHBORS.find((n) => n.key === key)!.username, at: now - ageMs, likes: 1 });
  igTalk(m1, "ortega", "Clean lines!", 4 * DAY - HOUR);
  igTalk(m1, "priya", "Which color is that?", 3 * DAY);
  igTalk(m2, "harbor", "Thanks for stopping by.", 2 * DAY - 2 * HOUR);
}

/* ---------------------------------------------------------------------------------------------------------------- */
/* the "Saved data" tab                                                                                             */
/* ---------------------------------------------------------------------------------------------------------------- */

const day = (ms: number) => new Date(ms).toISOString().slice(0, 10);
const clip = (s: string, n = 64) => (s.length > n ? `${s.slice(0, n - 1)}\u2026` : s);
const hostOf = (u: string) => {
  try {
    return new URL(u).host;
  } catch {
    return u;
  }
};

export const metaData: DataPanel<MetaState> = {
  collections(lk) {
    boot(lk);
    const st = lk.state;
    const pageName = (id: string) => st.pages.find((p) => p.id === id)?.name ?? "a page";
    const posts: SavedRecordDto[] = [...st.posts]
      .sort((a, b) => b.createdAt - a.createdAt)
      .map((p) => {
        const comments = st.comments.filter((c) => c.parentId === p.id).length;
        const what = p.message ? clip(p.message) : p.kind === "link" ? (p.link ?? "A link") : "A post";
        return { id: p.id, primary: what, secondary: `${pageName(p.pageId)}${"\u2009\u00b7\u2009"}${p.published ? day(p.createdAt) : `scheduled for ${day(p.scheduledAt ?? p.createdAt)}`}`, meta: `${comments} ${comments === 1 ? "comment" : "comments"}`, ...(p.published ? {} : { tone: "warn" as const }) };
      });
    const comments: SavedRecordDto[] = st.comments
      .filter((c) => c.kind === "fb")
      .sort((a, b) => b.createdAt - a.createdAt)
      .map((c) => ({ id: c.id, primary: clip(c.message), secondary: `${c.fromName}${"\u2009\u00b7\u2009"}${day(c.createdAt)}`, meta: c.parentId === c.rootId ? "On a post" : "A reply" }));
    const instagram: SavedRecordDto[] = st.media
      .filter((m) => !m.albumId) // a carousel is one row; its photos are inside it
      .sort((a, b) => b.createdAt - a.createdAt)
      .map((m) => ({ id: m.id, primary: clip(m.caption ?? (m.mediaType === "CAROUSEL_ALBUM" ? "Carousel" : m.productType === "STORY" ? "Story" : m.mediaType === "VIDEO" ? "Video" : "Photo")), secondary: `@${st.ig.find((g) => g.id === m.igId)?.username ?? "instagram"}${"\u2009\u00b7\u2009"}${day(m.createdAt)}`, meta: `${m.likes} likes` }));
    const webhooks: SavedRecordDto[] = st.subs.map((s) => ({ id: `${s.object}:${s.callbackUrl}`, primary: hostOf(s.callbackUrl), secondary: `${s.object}${"\u2009\u00b7\u2009"}${s.fields.join(", ")}`, meta: s.verified === true ? "Verified" : s.verified === false ? "Not verified" : "Not checked", ...(s.verified === false ? { tone: "error" as const } : {}) }));
    return [
      { id: "pages", label: "Pages", records: st.pages.map((p) => ({ id: p.id, primary: p.name, secondary: `${p.category}${p.igId ? `${"\u2009\u00b7\u2009"}Instagram @${st.ig.find((g) => g.id === p.igId)?.username}` : ""}`, meta: `${p.followers.toLocaleString("en-US")} followers` })) },
      { id: "posts", label: "Posts", records: posts },
      { id: "comments", label: "Comments", records: comments },
      { id: "instagram", label: "Instagram photos", records: instagram },
      { id: "webhooks", label: "Webhook callbacks", records: webhooks },
    ];
  },
};
