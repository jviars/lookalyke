import crypto from "node:crypto";
import http from "node:http";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mintToken } from "../../src/apps/meta/state.js";
import type { RunningServer } from "../../src/index.js";
import { receiver, startTestServer, waitFor } from "../helpers.js";

/**
 * Meta's Graph API through plain fetch, written the way Meta's docs write it: GET /me?fields=..., POST /{page-id}/feed,
 * Authorization: Bearer or ?access_token=.
 */
let srv: RunningServer;
let KEY: string;
let PAGE: any; // the first page from /me/accounts, with its own access token
let IG: string; // its Instagram account id
const base = () => `${srv.url}/meta`;

/** A Graph call. Bearer by default; `token: null` sends none. */
async function g(path: string, init: RequestInit & { json?: unknown; form?: Record<string, string>; token?: string | null } = {}) {
  const headers = new Headers(init.headers);
  const token = init.token === undefined ? KEY : init.token;
  if (token && !headers.has("authorization")) headers.set("authorization", `Bearer ${token}`);
  let body = init.body;
  if (init.json !== undefined) {
    body = JSON.stringify(init.json);
    headers.set("content-type", "application/json");
  }
  if (init.form) {
    body = new URLSearchParams(init.form);
    headers.set("content-type", "application/x-www-form-urlencoded");
  }
  return fetch(`${base()}${path}`, { ...init, headers, body });
}
const j = async (res: Response) => (await res.json()) as any;
const rows = () => srv.core.activity(srv.sandbox.id, { appId: "meta" });
const trigger = (id: string) => srv.core.apps.get("meta")!.triggers!.find((t) => t.id === id)!;
const run = (id: string, params: Record<string, string | undefined> = {}, sandbox = srv.sandbox.id) => srv.core.withLkAsync(sandbox, "meta", async (lk) => trigger(id).run(lk, params));

beforeAll(async () => {
  srv = await startTestServer({ apps: ["meta"] });
  srv.core.store.setAppEnabled(srv.sandbox.id, "meta", true);
  KEY = srv.sandbox.secretKey;
  const accounts = await j(await g("/v19.0/me/accounts"));
  PAGE = accounts.data[0];
  IG = (await j(await g(`/v19.0/${PAGE.id}?fields=instagram_business_account`))).instagram_business_account.id;
});
afterAll(() => srv.stop());

describe("access tokens and Graph's error shape", () => {
  it("DELETE /{user-id}/permissions answers { success: true } and the person's tokens stop working", async () => {
    const saved = srv.core.withLk(srv.sandbox.id, "meta", (lk) => ({ ...lk.state.tokens }));
    const userTok = srv.core.withLk(srv.sandbox.id, "meta", (lk) => mintToken(lk as any, "user")) as string;
    expect((await g("/v19.0/me", { token: userTok })).status).toBe(200);
    const userId = (await j(await g("/v19.0/me"))).id;
    expect(await j(await g(`/v19.0/${userId}/permissions`, { method: "DELETE" }))).toEqual({ success: true });
    expect((await j(await g("/v19.0/me", { token: userTok }))).error.code).toBe(190);
    srv.core.withLk(srv.sandbox.id, "meta", (lk) => void (lk.state.tokens = saved)); // the other tests use the seeded tokens
  });

  it("answers a missing token the way Graph does (HTTP 400, code 2500 on /me, 104 elsewhere)", async () => {
    const me = await fetch(`${base()}/v19.0/me`);
    expect(me.status).toBe(400);
    const body = await j(me);
    expect(body.error).toMatchObject({ message: "An active access token must be used to query information about the current user.", type: "OAuthException", code: 2500 });
    expect(body.error.fbtrace_id).toMatch(/^A[\w-]{22}$/);
    const other = await j(await fetch(`${base()}/v19.0/${PAGE.id}/feed`));
    expect(other.error).toMatchObject({ message: "An access token is required to request this resource.", type: "OAuthException", code: 104 });
  });

  it("answers a wrong token with code 190 and carries Graph's headers", async () => {
    const r = await g("/v19.0/me", { token: "EAAnotatoken" });
    expect(r.status).toBe(400);
    expect((await j(r)).error).toMatchObject({ message: "Invalid OAuth access token - Cannot parse access token", type: "OAuthException", code: 190 });
    expect(r.headers.get("x-fb-trace-id")).toMatch(/^[\w-]{11}$/);
    expect(r.headers.get("facebook-api-version")).toBe("v19.0");
    const usage = JSON.parse(r.headers.get("x-app-usage")!);
    expect(Object.keys(usage)).toEqual(["call_count", "total_cputime", "total_time"]);
    expect(r.headers.get("content-type")).toContain("application/json");
  });

  it("takes the token as Bearer, as ?access_token=, or as an access_token form field", async () => {
    expect((await g("/v19.0/me", { token: null, headers: { authorization: `Bearer ${KEY}` } })).status).toBe(200);
    expect((await fetch(`${base()}/v19.0/me?access_token=${KEY}`)).status).toBe(200);
    const post = await fetch(`${base()}/v19.0/${PAGE.id}/feed`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ message: "Token in the body", access_token: KEY }) });
    expect(post.status).toBe(200);
    expect((await j(post)).id).toMatch(new RegExp(`^${PAGE.id}_\\d+$`));
    // the same form with a wrong token is a 190
    const bad = await fetch(`${base()}/v19.0/${PAGE.id}/feed`, { method: "POST", body: new URLSearchParams({ message: "x", access_token: "EAAnope" }) });
    expect(bad.status).toBe(400);
  });

  it("answers under /v19.0/, /v21.0/ and with no version", async () => {
    for (const p of ["/v19.0/me", "/v21.0/me", "/me"]) expect((await g(p)).status).toBe(200);
    expect((await g("/v21.0/me")).headers.get("facebook-api-version")).toBe("v21.0");
  });

  it("a thing that does not exist is code 100, subcode 33, as Graph says it", async () => {
    const r = await g("/v19.0/123456789012345");
    expect(r.status).toBe(400);
    const e = (await j(r)).error;
    expect(e).toMatchObject({ type: "GraphMethodException", code: 100, error_subcode: 33 });
    expect(e.message).toBe("Unsupported get request. Object with ID '123456789012345' does not exist, cannot be loaded due to missing permissions, or does not support this operation. Please read the Graph API documentation at https://developers.facebook.com/docs/graph-api");
  });

  it("a longer path nobody handles is \"Unknown path components\", and a verb it doesn't do is \"Unsupported put request\"", async () => {
    const r = await g(`/v19.0/${PAGE.id}/foo/bar`);
    expect(r.status).toBe(400);
    expect((await j(r)).error).toMatchObject({ message: "Unknown path components: /foo/bar", type: "OAuthException", code: 2500 });
    const put = await g(`/v19.0/${PAGE.id}`, { method: "PUT", json: { x: 1 } });
    const err = (await j(put)).error;
    expect(err).toMatchObject({ type: "GraphMethodException", code: 100, error_subcode: 33 });
    expect(err.message).toMatch(/^Unsupported put request\. Object with ID /);
  });

  it("a field that does not exist is Graph's \"Tried accessing nonexisting field\"", async () => {
    const r = await g("/v19.0/me?fields=id,nope");
    expect(r.status).toBe(400);
    expect((await j(r)).error).toMatchObject({ message: "(#100) Tried accessing nonexisting field (nope) on node type (User)", type: "OAuthException", code: 100 });
  });

  it("says in plain words why a call failed, with a link", async () => {
    await g("/v19.0/me", { token: "EAAnotatoken" }).catch(() => undefined);
    // a bad token never reaches the sandbox's log (the key finds the sandbox); a missing page does
    await g("/v19.0/99999999999");
    const row = rows().find((r) => r.path.includes("99999999999"))!;
    expect(row.sentence).toContain("Meta turned down a request");
    expect(row.detail.whyFailed).toMatchObject({ linkLabel: "See Saved data", to: "/services/meta" });
  });
});

describe("the person and their pages", () => {
  it("GET /me is Dana Reyes, with the fields asked for and id last when not asked", async () => {
    expect(await j(await g("/v19.0/me"))).toEqual({ name: "Dana Reyes", id: expect.stringMatching(/^\d{16}$/) });
    const full = await j(await g("/v19.0/me?fields=id,name,email"));
    expect(Object.keys(full)).toEqual(["id", "name", "email"]);
    expect(full).toMatchObject({ name: "Dana Reyes", email: "dana.reyes@maplecrew.example" });
    expect(Object.keys(await j(await g("/v19.0/me?fields=name,email")))).toEqual(["name", "email", "id"]);
    const pic = await j(await g("/v19.0/me?fields=picture"));
    expect(pic.picture.data).toMatchObject({ is_silhouette: true, height: 50, width: 50 });
  });

  it("GET /me/accounts lists the pages with their own access tokens, category and tasks", async () => {
    const r = await j(await g("/v19.0/me/accounts"));
    expect(r.data).toHaveLength(1);
    expect(Object.keys(r.data[0])).toEqual(["access_token", "category", "category_list", "name", "id", "tasks"]);
    expect(r.data[0]).toMatchObject({ name: "Maple Crew", category: "Roofing Service", tasks: expect.arrayContaining(["CREATE_CONTENT", "MANAGE"]) });
    expect(r.data[0].access_token).toMatch(/^EAA/);
    expect(r.data[0].access_token).not.toBe(KEY);
    expect(r.paging.cursors).toEqual({ before: expect.any(String), after: expect.any(String) });
    expect(r.paging.next).toBeUndefined();
  });

  it("/me?fields=accounts{...} expands the pages in place", async () => {
    const r = await j(await g("/v19.0/me?fields=name,accounts{name,category}"));
    expect(r.name).toBe("Dana Reyes");
    expect(r.accounts.data).toEqual([{ name: "Maple Crew", category: "Roofing Service", id: PAGE.id }]);
    expect(r.accounts.paging.cursors.after).toEqual(expect.any(String));
  });

  it("GET /{page-id} has Graph's default fields and the ones asked for", async () => {
    expect(await j(await g(`/v19.0/${PAGE.id}`))).toEqual({ name: "Maple Crew", id: PAGE.id });
    const r = await j(await g(`/v19.0/${PAGE.id}?fields=name,about,category,fan_count,followers_count,link,username,instagram_business_account`));
    expect(r).toMatchObject({ name: "Maple Crew", category: "Roofing Service", username: "maplecrew", link: "https://www.facebook.com/maplecrew", instagram_business_account: { id: IG } });
    expect(typeof r.fan_count).toBe("number");
    expect(IG).toMatch(/^17841\d{12}$/);
  });

  it("a page token is that page's: /me is the page, and other pages are out of reach", async () => {
    const asPage = await j(await g("/v19.0/me", { token: PAGE.access_token }));
    expect(asPage).toEqual({ name: "Maple Crew", id: PAGE.id });
    // /me/accounts is a person's edge, not a page's
    expect((await j(await g("/v19.0/me/accounts", { token: PAGE.access_token }))).error.message).toMatch(/nonexisting field \(accounts\) on node type \(Page\)/);
  });
});

describe("posting to a page", () => {
  let postId: string;

  it("POST /{page-id}/feed returns { id: <page>_<post> }, and says so in plain words", async () => {
    const r = await g(`/v19.0/${PAGE.id}/feed`, { method: "POST", json: { message: "Free roof checks all week." } });
    expect(r.status).toBe(200);
    const body = await j(r);
    expect(Object.keys(body)).toEqual(["id"]);
    expect(body.id).toMatch(new RegExp(`^${PAGE.id}_\\d{15}$`));
    postId = body.id;
    expect(rows().find((x) => x.method === "POST" && x.path.endsWith("/feed"))!.sentence).toBe("Posted to the Maple Crew page");
  });

  it("takes a form body, a link, and the page's own token", async () => {
    const form = await g(`/v19.0/${PAGE.id}/feed`, { method: "POST", form: { message: "From a form", link: "https://maplecrew.example/spring" }, token: PAGE.access_token });
    expect(form.status).toBe(200);
    const id = (await j(form)).id;
    const got = await j(await g(`/v19.0/${id}?fields=message,link,type,status_type,permalink_url,is_published,from`));
    expect(got).toMatchObject({ message: "From a form", link: "https://maplecrew.example/spring", type: "link", status_type: "shared_story", is_published: true, from: { name: "Maple Crew", id: PAGE.id } });
    expect(got.permalink_url).toBe(`https://www.facebook.com/${PAGE.id}/posts/${id.split("_")[1]}`);
  });

  it("GET /{post-id} and the feed show it, with Graph's default fields and time format", async () => {
    const one = await j(await g(`/v19.0/${postId}`));
    expect(Object.keys(one)).toEqual(["created_time", "message", "id"]);
    expect(one.created_time).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\+0000$/);
    for (const edge of ["feed", "posts", "published_posts"]) {
      const list = await j(await g(`/v19.0/${PAGE.id}/${edge}`));
      expect(list.data[0]).toMatchObject({ id: expect.stringMatching(/_/), created_time: expect.any(String) });
      expect(list.data.some((p: any) => p.id === postId)).toBe(true);
    }
  });

  it("refuses a post with nothing in it, and a page token on another page's feed", async () => {
    const empty = await g(`/v19.0/${PAGE.id}/feed`, { method: "POST", json: {} });
    expect(empty.status).toBe(400);
    expect((await j(empty)).error).toMatchObject({ message: "(#100) The parameter message is required", type: "OAuthException", code: 100 });
    const other = srv.core.withLk(srv.sandbox.id, "meta", (lk) => {
      lk.state.pages.push({ ...lk.state.pages[0]!, id: "999000111222333", name: "Other Page", username: "other", igId: null, token: "" });
      return lk.state.pages[1]!.id;
    });
    const denied = await g(`/v19.0/${other}/feed`, { method: "POST", json: { message: "no" }, token: PAGE.access_token });
    expect(denied.status).toBe(403);
    expect((await j(denied)).error).toMatchObject({ message: "(#200) Permissions error", code: 200 });
    const notVisible = await g(`/v19.0/${other}`, { token: PAGE.access_token });
    expect((await j(notVisible)).error).toMatchObject({ code: 100, error_subcode: 33 });
    srv.core.withLk(srv.sandbox.id, "meta", (lk) => void (lk.state.pages = lk.state.pages.filter((p: { id: string }) => p.id !== other)));
  });

  it("pages with limit, paging.next and after, and keeps the token out of next unless it came in the query", async () => {
    for (let i = 0; i < 3; i++) await g(`/v19.0/${PAGE.id}/feed`, { method: "POST", json: { message: `paging ${i}` } });
    const first = await j(await g(`/v19.0/${PAGE.id}/feed?limit=2`));
    expect(first.data).toHaveLength(2);
    expect(first.paging.next).toContain("after=");
    expect(first.paging.next).not.toContain(KEY);
    const second = await j(await fetch(`${first.paging.next}`, { headers: { authorization: `Bearer ${KEY}` } }));
    expect(second.data.length).toBeGreaterThan(0);
    expect(second.data[0].id).not.toBe(first.data[0].id);
    expect(second.paging.previous).toContain("before=");
    const viaQuery = await j(await fetch(`${base()}/v19.0/${PAGE.id}/feed?limit=1&access_token=${KEY}`));
    expect(viaQuery.paging.next).toContain("access_token=");
  });

  it("schedules a post (published=false with scheduled_publish_time) and lists it apart", async () => {
    const when = Math.floor(Date.now() / 1000) + 3 * 3600;
    const r = await g(`/v19.0/${PAGE.id}/feed`, { method: "POST", form: { message: "Scheduled for later", published: "false", scheduled_publish_time: String(when) } });
    expect(r.status).toBe(200);
    const id = (await j(r)).id;
    expect((await j(await g(`/v19.0/${PAGE.id}/feed?limit=100`))).data.some((p: any) => p.id === id)).toBe(false);
    const sched = await j(await g(`/v19.0/${PAGE.id}/scheduled_posts?fields=message,scheduled_publish_time,is_published`));
    expect(sched.data.find((p: any) => p.id === id)).toMatchObject({ message: "Scheduled for later", scheduled_publish_time: when, is_published: false });
    const tooSoon = await g(`/v19.0/${PAGE.id}/feed`, { method: "POST", form: { message: "x", published: "false", scheduled_publish_time: String(Math.floor(Date.now() / 1000) + 60) } });
    expect(tooSoon.status).toBe(400);
  });

  it("DELETE /{post-id} answers { success: true } and the post is gone (code 100, subcode 33)", async () => {
    const id = (await j(await g(`/v19.0/${PAGE.id}/feed`, { method: "POST", json: { message: "delete me" } }))).id;
    const del = await g(`/v19.0/${id}`, { method: "DELETE" });
    expect(await j(del)).toEqual({ success: true });
    expect((await j(await g(`/v19.0/${id}`))).error).toMatchObject({ code: 100, error_subcode: 33 });
    expect(rows().find((x) => x.method === "DELETE" && x.path.endsWith(id))!.sentence).toBe("Deleted a post on the Maple Crew page");
  });

  it("changes a post's text with POST /{post-id}", async () => {
    const id = (await j(await g(`/v19.0/${PAGE.id}/feed`, { method: "POST", json: { message: "typo" } }))).id;
    expect(await j(await g(`/v19.0/${id}`, { method: "POST", json: { message: "fixed" } }))).toEqual({ success: true });
    expect((await j(await g(`/v19.0/${id}?fields=message`))).message).toBe("fixed");
  });
});

describe("photos", () => {
  it("POST /{page-id}/photos with a url answers { id, post_id } and makes a photo post", async () => {
    const r = await j(await g(`/v19.0/${PAGE.id}/photos`, { method: "POST", form: { url: "https://maplecrew.example/photos/roof.jpg", caption: "Finished roof" } }));
    expect(r.id).toMatch(/^\d{15}$/);
    expect(r.post_id).toMatch(new RegExp(`^${PAGE.id}_\\d+$`));
    const post = await j(await g(`/v19.0/${r.post_id}?fields=type,message,full_picture`));
    expect(post).toMatchObject({ type: "photo", message: "Finished roof", full_picture: "https://maplecrew.example/photos/roof.jpg" });
    const photo = await j(await g(`/v19.0/${r.id}?fields=name,images,link`));
    expect(photo.name).toBe("Finished roof");
    expect(photo.images[0].source).toBe("https://maplecrew.example/photos/roof.jpg");
    expect((await j(await g(`/v19.0/${PAGE.id}/photos`))).data.some((p: any) => p.id === r.id)).toBe(true);
  });

  it("takes a multipart upload, and without a picture answers (#324)", async () => {
    const fd = new FormData();
    fd.append("source", new Blob([new Uint8Array([137, 80, 78, 71])], { type: "image/png" }), "crew.png");
    fd.append("caption", "Crew at work");
    fd.append("published", "false");
    const r = await g(`/v19.0/${PAGE.id}/photos`, { method: "POST", body: fd });
    expect(r.status).toBe(200);
    const body = await j(r);
    expect(body.post_id).toBeUndefined(); // unpublished: no post
    const none = await g(`/v19.0/${PAGE.id}/photos`, { method: "POST", json: { caption: "no picture" } });
    expect(none.status).toBe(400);
    expect((await j(none)).error).toMatchObject({ message: "(#324) Missing or invalid image file", code: 324 });
  });
});

describe("comments", () => {
  let postId: string;

  it("POST /{post-id}/comments answers { id } and GET lists it with Graph's default fields", async () => {
    postId = (await j(await g(`/v19.0/${PAGE.id}/feed`, { method: "POST", json: { message: "Comment on me" } }))).id;
    const r = await g(`/v19.0/${postId}/comments`, { method: "POST", json: { message: "Thanks for asking!" } });
    expect(r.status).toBe(200);
    const body = await j(r);
    expect(body.id).toMatch(new RegExp(`^${postId.split("_")[1]}_\\d+$`));
    const list = await j(await g(`/v19.0/${postId}/comments`));
    expect(Object.keys(list.data[0])).toEqual(["created_time", "from", "message", "id"]);
    expect(list.data[0]).toMatchObject({ message: "Thanks for asking!", from: { name: "Maple Crew", id: PAGE.id }, id: body.id });
    expect(rows().find((x) => x.method === "POST" && x.path.endsWith("/comments"))!.sentence).toBe("Commented on a post on the Maple Crew page");
  });

  it("a person's own token comments as the person; replies thread; summary counts", async () => {
    const code = await signIn();
    const token = (await exchange(code)).access_token;
    const mine = await j(await g(`/v19.0/${postId}/comments`, { method: "POST", form: { message: "From Dana herself" }, token }));
    const one = await j(await g(`/v19.0/${mine.id}?fields=message,from,like_count,can_remove,parent`));
    expect(one).toMatchObject({ message: "From Dana herself", from: { name: "Dana Reyes" }, like_count: 0, can_remove: true });
    expect(one.parent).toBeUndefined();
    const reply = await j(await g(`/v19.0/${mine.id}/comments`, { method: "POST", json: { message: "Replying" } }));
    const asked = await j(await g(`/v19.0/${reply.id}?fields=message,parent`));
    expect(asked.parent).toMatchObject({ id: mine.id, message: "From Dana herself" });
    const withSummary = await j(await g(`/v19.0/${postId}/comments?summary=true&limit=1`));
    expect(withSummary.summary).toMatchObject({ order: "chronological", total_count: 2, can_comment: true });
    expect(withSummary.data).toHaveLength(1);
    expect(withSummary.paging.next).toContain("after=");
    // field expansion on the post
    const expanded = await j(await g(`/v19.0/${postId}?fields=message,comments.limit(1).summary(true){message,from}`));
    expect(expanded.comments.data).toEqual([{ message: "Thanks for asking!", from: { name: "Maple Crew", id: PAGE.id }, id: expect.any(String) }]);
    expect(expanded.comments.summary.total_count).toBe(2);
  });

  it("needs a message, and deleting a comment takes its replies with it", async () => {
    const none = await g(`/v19.0/${postId}/comments`, { method: "POST", json: {} });
    expect((await j(none)).error.message).toBe("(#100) The parameter message is required");
    const parent = (await j(await g(`/v19.0/${postId}/comments`, { method: "POST", json: { message: "parent" } }))).id;
    const child = (await j(await g(`/v19.0/${parent}/comments`, { method: "POST", json: { message: "child" } }))).id;
    expect(await j(await g(`/v19.0/${parent}`, { method: "DELETE" }))).toEqual({ success: true });
    expect((await j(await g(`/v19.0/${child}`))).error.code).toBe(100);
  });
});

describe("Instagram content publishing", () => {
  it("shows the linked account and its fields", async () => {
    const ig = await j(await g(`/v19.0/${IG}?fields=id,username,name,biography,followers_count,follows_count,media_count`));
    expect(ig).toMatchObject({ id: IG, username: "maplecrew.roofing", name: "Maple Crew" });
    expect(ig.media_count).toBe(37);
    expect(Object.keys(await j(await g(`/v19.0/${IG}`)))).toEqual(["id"]);
  });

  it("publishes in two steps: a container, then media_publish", async () => {
    const box = await g(`/v19.0/${IG}/media`, { method: "POST", form: { image_url: "https://maplecrew.example/photos/new-roof.jpg", caption: "New roof, Elm Street #roofing" } });
    expect(box.status).toBe(200);
    const container = (await j(box)).id as string;
    expect(container).toMatch(/^179\d{14}$/);
    expect(await j(await g(`/v19.0/${container}?fields=status_code`))).toEqual({ status_code: "FINISHED", id: container });
    const pub = await g(`/v19.0/${IG}/media_publish`, { method: "POST", form: { creation_id: container } });
    expect(pub.status).toBe(200);
    const mediaId = (await j(pub)).id as string;
    expect(mediaId).not.toBe(container);
    const media = await j(await g(`/v19.0/${mediaId}?fields=id,caption,media_type,media_product_type,media_url,permalink,timestamp,username,like_count,comments_count`));
    expect(media).toMatchObject({ id: mediaId, caption: "New roof, Elm Street #roofing", media_type: "IMAGE", media_product_type: "FEED", media_url: "https://maplecrew.example/photos/new-roof.jpg", username: "maplecrew.roofing", like_count: 0, comments_count: 0 });
    expect(media.permalink).toMatch(/^https:\/\/www\.instagram\.com\/p\/[\w-]{11}\/$/);
    expect(await j(await g(`/v19.0/${container}?fields=status_code`))).toMatchObject({ status_code: "PUBLISHED" });
    expect((await j(await g(`/v19.0/${IG}?fields=media_count`))).media_count).toBe(38);
    const list = await j(await g(`/v19.0/${IG}/media?fields=id,caption`));
    expect(list.data[0]).toMatchObject({ id: mediaId, caption: "New roof, Elm Street #roofing" });
    expect(rows().find((x) => x.path.endsWith("/media_publish"))!.sentence).toContain("to Instagram as @maplecrew.roofing");
    // a media comment, as Instagram writes it
    const cm = await j(await g(`/v19.0/${mediaId}/comments`, { method: "POST", form: { message: "Thank you!" } }));
    const comments = await j(await g(`/v19.0/${mediaId}/comments?fields=id,text,username,timestamp`));
    expect(comments.data[0]).toMatchObject({ id: cm.id, text: "Thank you!", username: "maplecrew.roofing" });
    // publishing the same container again is refused
    const again = await g(`/v19.0/${IG}/media_publish`, { method: "POST", form: { creation_id: container } });
    expect(again.status).toBe(400);
    expect((await j(again)).error).toMatchObject({ code: 9007, error_subcode: 2207027 });
  });

  it("checks the request: image_url, a fetchable address, creation_id, the daily limit", async () => {
    const noUrl = await g(`/v19.0/${IG}/media`, { method: "POST", json: { caption: "no image" } });
    expect((await j(noUrl)).error).toMatchObject({ message: "(#100) The parameter image_url is required", code: 100 });
    const badUrl = await g(`/v19.0/${IG}/media`, { method: "POST", json: { image_url: "not a url" } });
    expect((await j(badUrl)).error).toMatchObject({ type: "OAuthException", code: 9004, error_subcode: 2207052 });
    const noId = await g(`/v19.0/${IG}/media_publish`, { method: "POST", json: {} });
    expect((await j(noId)).error.message).toBe("(#100) The parameter creation_id is required");
    const unknown = await g(`/v19.0/${IG}/media_publish`, { method: "POST", json: { creation_id: "17900000000000000" } });
    expect((await j(unknown)).error).toMatchObject({ code: 100, error_subcode: 2207006 });
    const lim = await j(await g(`/v19.0/${IG}/content_publishing_limit`));
    expect(lim.data[0]).toMatchObject({ quota_usage: 1, config: { quota_total: 100, quota_duration: 86400 } });
    srv.core.withLk(srv.sandbox.id, "meta", (lk) => void (lk.state.publishes = Array.from({ length: 100 }, () => lk.now())));
    const box = (await j(await g(`/v19.0/${IG}/media`, { method: "POST", json: { image_url: "https://maplecrew.example/x.jpg" } }))).id;
    const over = await g(`/v19.0/${IG}/media_publish`, { method: "POST", json: { creation_id: box } });
    expect((await j(over)).error).toMatchObject({ code: 9, error_subcode: 2207042 });
    srv.core.withLk(srv.sandbox.id, "meta", (lk) => void (lk.state.publishes = []));
  });

  it("a page token for another page can't publish to this account", async () => {
    const other = srv.core.withLk(srv.sandbox.id, "meta", (lk) => {
      lk.state.pages.push({ ...lk.state.pages[0]!, id: "999000111222444", name: "Second", igId: null, token: "" });
      return lk.state.pages[1]!.id;
    });
    const tok = srv.core.withLk(srv.sandbox.id, "meta", (lk) => {
      const t = lk.token("EAA");
      lk.state.tokens[t] = { kind: "page", pageId: other, scopes: [], issuedAt: lk.now(), expiresAt: 0 };
      return t;
    });
    const r = await g(`/v19.0/${IG}/media`, { method: "POST", json: { image_url: "https://maplecrew.example/y.jpg" }, token: tok });
    expect((await j(r)).error).toMatchObject({ code: 100, error_subcode: 33 });
    srv.core.withLk(srv.sandbox.id, "meta", (lk) => void (lk.state.pages = lk.state.pages.filter((p: { id: string }) => p.id !== other)));
  });
});

/* ---------------------------------------------------------------------------------------------------------------- */
/* Facebook Login                                                                                                   */
/* ---------------------------------------------------------------------------------------------------------------- */

const REDIRECT = "https://app.example/callback";
/** Run the sign-in the way a browser does: the dialog page, then the person's click. Returns the code. */
async function signIn(opts: { state?: string; scope?: string; redirect?: string } = {}): Promise<string> {
  const q = new URLSearchParams({ client_id: srv.sandbox.publicKey, redirect_uri: opts.redirect ?? REDIRECT, state: opts.state ?? "st-1", scope: opts.scope ?? "pages_show_list,pages_manage_posts", response_type: "code" });
  const page = await fetch(`${base()}/v19.0/dialog/oauth?${q}`);
  expect(page.status).toBe(200);
  const html = await page.text();
  expect(html).toContain("fake Meta sign-in");
  const decision = await fetch(`${base()}/v19.0/dialog/oauth/decision`, { method: "POST", redirect: "manual", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ client_id: srv.sandbox.publicKey, redirect_uri: opts.redirect ?? REDIRECT, state: opts.state ?? "st-1", scope: opts.scope ?? "pages_show_list,pages_manage_posts", response_type: "code", person: "approve" }) });
  expect(decision.status).toBe(302);
  const loc = new URL(decision.headers.get("location")!);
  expect(loc.origin + loc.pathname).toBe(opts.redirect ?? REDIRECT);
  expect(loc.searchParams.get("state")).toBe(opts.state ?? "st-1");
  expect(decision.headers.get("location")).toMatch(/#_=_$/);
  return loc.searchParams.get("code")!;
}
const exchange = async (code: string, extra: Record<string, string> = {}) =>
  j(await fetch(`${base()}/v19.0/oauth/access_token?${new URLSearchParams({ client_id: srv.sandbox.publicKey, client_secret: KEY, redirect_uri: REDIRECT, code, ...extra })}`));

describe("Facebook Login", () => {
  it("the dialog is plainly labelled as Lookalyke's, never Meta's look", async () => {
    const r = await fetch(`${base()}/dialog/oauth?client_id=${srv.sandbox.publicKey}&redirect_uri=${encodeURIComponent(REDIRECT)}&scope=email`);
    const html = await r.text();
    expect(r.headers.get("content-type")).toContain("text/html");
    expect(html).toContain("Lookalyke \u00b7 <b>fake Meta sign-in</b>");
    expect(html).toContain("Not the real thing");
    expect(html).toContain("Dana Reyes");
    expect(html).not.toContain(KEY);
  });

  it("works out the sandbox from the app id as well as the public key, and refuses an unknown client", async () => {
    const appId = (await j(await g(`/v19.0/debug_token?input_token=${KEY}`))).data.app_id as string;
    const byApp = await fetch(`${base()}/v19.0/dialog/oauth?client_id=${appId}&redirect_uri=${encodeURIComponent(REDIRECT)}`);
    expect(byApp.status).toBe(200);
    const nope = await fetch(`${base()}/v19.0/dialog/oauth?client_id=nope&redirect_uri=${encodeURIComponent(REDIRECT)}`);
    expect(nope.status).toBe(400);
    const noRedirect = await fetch(`${base()}/v19.0/dialog/oauth?client_id=${srv.sandbox.publicKey}`);
    expect(noRedirect.status).toBe(400);
    expect(await noRedirect.text()).toContain("redirect_uri");
  });

  it("exchanges the code for { access_token, token_type: bearer, expires_in }, once", async () => {
    const code = await signIn({ state: "abc" });
    const tok = await exchange(code);
    expect(tok).toEqual({ access_token: expect.stringMatching(/^EAA/), token_type: "bearer", expires_in: 7200 });
    expect(tok.access_token).not.toBe(KEY);
    // the token is Dana's: it reads /me and /me/accounts
    expect(await j(await g("/v19.0/me", { token: tok.access_token }))).toMatchObject({ name: "Dana Reyes" });
    expect((await j(await g("/v19.0/me/accounts", { token: tok.access_token }))).data[0].name).toBe("Maple Crew");
    const again = await exchange(code);
    expect(again.error).toMatchObject({ message: "This authorization code has been used.", type: "OAuthException", code: 100, error_subcode: 36009 });
  });

  it("checks the secret, the redirect_uri and the code, in Graph's words", async () => {
    const code = await signIn();
    const q = (extra: Record<string, string>) => fetch(`${base()}/v19.0/oauth/access_token?${new URLSearchParams({ client_id: srv.sandbox.publicKey, client_secret: KEY, redirect_uri: REDIRECT, code, ...extra })}`).then(j);
    expect((await fetch(`${base()}/v19.0/oauth/access_token`).then(j)).error).toMatchObject({ message: "Missing client_id parameter.", code: 101 });
    expect((await q({ client_secret: "wrong" })).error).toMatchObject({ message: "Error validating client secret.", code: 1 });
    expect((await q({ redirect_uri: "https://other.example/cb" })).error).toMatchObject({ code: 100, error_subcode: 36008 });
    expect((await q({ code: "AQnotacode" })).error).toMatchObject({ message: "Invalid verification code format.", code: 100, error_subcode: 36000 });
    // the signing secret is accepted as the app secret too
    const secret = srv.core.store.webhookConfig(srv.sandbox.id, "meta").secret;
    expect((await q({ client_secret: secret })).access_token).toMatch(/^EAA/);
  });

  it("cancelling sends the app back with Facebook's error parameters", async () => {
    const r = await fetch(`${base()}/v19.0/dialog/oauth/decision`, { method: "POST", redirect: "manual", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ client_id: srv.sandbox.publicKey, redirect_uri: REDIRECT, state: "xyz", person: "deny" }) });
    expect(r.status).toBe(302);
    const u = new URL(r.headers.get("location")!);
    expect(Object.fromEntries(u.searchParams)).toEqual({ error: "access_denied", error_code: "200", error_description: "Permissions error", error_reason: "user_denied", state: "xyz" });
  });

  it("swaps a short-lived token for a long-lived one (60 days)", async () => {
    const short = (await exchange(await signIn())).access_token;
    const long = await j(await fetch(`${base()}/v19.0/oauth/access_token?${new URLSearchParams({ grant_type: "fb_exchange_token", client_id: srv.sandbox.publicKey, client_secret: KEY, fb_exchange_token: short })}`));
    expect(long).toMatchObject({ token_type: "bearer", expires_in: 60 * 24 * 3600 });
    expect(long.access_token).not.toBe(short);
    const bad = await j(await fetch(`${base()}/v19.0/oauth/access_token?${new URLSearchParams({ grant_type: "fb_exchange_token", client_id: srv.sandbox.publicKey, client_secret: KEY, fb_exchange_token: "EAAnothing" })}`));
    expect(bad.error.code).toBe(190);
  });

  it("a token that expired answers 190 with subcode 463", async () => {
    const tok = (await exchange(await signIn())).access_token;
    const real = srv.core.clock;
    srv.core.clock = () => Date.now() + 3 * 3600_000;
    try {
      const r = await g("/v19.0/me", { token: tok });
      expect(r.status).toBe(400);
      const e = (await j(r)).error;
      expect(e).toMatchObject({ code: 190, error_subcode: 463, type: "OAuthException" });
      expect(e.message).toMatch(/^Error validating access token: Session has expired on /);
    } finally {
      srv.core.clock = real;
    }
  });

  it("debug_token says what a token is: user, page, invalid", async () => {
    const tok = (await exchange(await signIn({ scope: "pages_show_list" }))).access_token;
    const user = (await j(await g(`/v19.0/debug_token?input_token=${tok}`))).data;
    expect(user).toMatchObject({ type: "USER", is_valid: true, scopes: ["pages_show_list"], user_id: expect.stringMatching(/^\d{16}$/), application: "Maple Crew" });
    expect(user.app_id).toMatch(/^1\d{14}$/);
    expect(user.expires_at).toBeGreaterThan(Date.now() / 1000);
    expect(JSON.stringify(user)).not.toContain(tok);
    const page = (await j(await g(`/v19.0/debug_token?input_token=${PAGE.access_token}`))).data;
    expect(page).toMatchObject({ type: "PAGE", is_valid: true, profile_id: PAGE.id, expires_at: 0 });
    const key = (await j(await g(`/v19.0/debug_token?input_token=${KEY}`))).data;
    expect(key).toMatchObject({ type: "USER", is_valid: true });
    expect(JSON.stringify(key)).not.toContain(KEY);
    const invalid = await j(await g("/v19.0/debug_token?input_token=EAAdefinitelynotvalid"));
    expect(invalid.data).toEqual({ error: { code: 190, message: "Invalid OAuth access token.", subcode: 1 }, is_valid: false, scopes: [] });
    expect((await j(await g("/v19.0/debug_token"))).error.message).toBe("(#100) The parameter input_token is required");
  });

  it("an app token (client_credentials) works for debug_token and subscriptions", async () => {
    const app = await j(await fetch(`${base()}/v19.0/oauth/access_token?${new URLSearchParams({ grant_type: "client_credentials", client_id: srv.sandbox.publicKey, client_secret: KEY })}`));
    expect(app).toMatchObject({ token_type: "bearer" });
    const dbg = (await j(await g(`/v19.0/debug_token?input_token=${KEY}`, { token: app.access_token }))).data;
    expect(dbg.is_valid).toBe(true);
  });
});

/* ---------------------------------------------------------------------------------------------------------------- */
/* webhooks                                                                                                         */
/* ---------------------------------------------------------------------------------------------------------------- */

/** A callback that does what Meta's docs tell an app to do: echo hub.challenge when the verify token matches, and record the POSTs. */
async function callback(verifyToken: string, answer = true) {
  const posts: Array<{ headers: http.IncomingHttpHeaders; body: string }> = [];
  const gets: string[] = [];
  const server = http.createServer((req, res) => {
    if (req.method === "GET") {
      const u = new URL(req.url ?? "/", "http://x");
      gets.push(req.url ?? "");
      if (answer && u.searchParams.get("hub.mode") === "subscribe" && u.searchParams.get("hub.verify_token") === verifyToken) {
        res.statusCode = 200;
        return void res.end(u.searchParams.get("hub.challenge") ?? "");
      }
      res.statusCode = 403;
      return void res.end("Forbidden");
    }
    let body = "";
    req.on("data", (d) => (body += d));
    req.on("end", () => {
      posts.push({ headers: req.headers, body });
      res.statusCode = 200;
      res.end("EVENT_RECEIVED");
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  const port = (server.address() as any).port as number;
  return { url: `http://127.0.0.1:${port}/webhook`, posts, gets, close: () => new Promise<void>((r) => server.close(() => r())) };
}

describe("webhooks", () => {
  it("registers a callback, does Meta's handshake first, and lists it", async () => {
    const cb = await callback("my-verify-token");
    try {
      const r = await g("/v19.0/1234567890/subscriptions", { method: "POST", form: { object: "page", callback_url: cb.url, fields: "feed", verify_token: "my-verify-token" } });
      expect(r.status).toBe(200);
      expect(await j(r)).toEqual({ success: true });
      expect(cb.gets).toHaveLength(1);
      const u = new URL(cb.gets[0]!, "http://x");
      expect(u.searchParams.get("hub.mode")).toBe("subscribe");
      expect(u.searchParams.get("hub.challenge")).toMatch(/^\d{9,10}$/);
      expect(u.searchParams.get("hub.verify_token")).toBe("my-verify-token");
      const list = await j(await g("/v19.0/1234567890/subscriptions"));
      expect(list.data).toEqual([{ object: "page", callback_url: cb.url, active: true, fields: [{ name: "feed", version: "v19.0" }] }]);
      expect(rows().find((x) => x.sentence.startsWith("Registered") && x.sentence.includes(cb.url))!.sentence).toContain("answered the handshake");
    } finally {
      await g("/v19.0/1234567890/subscriptions?object=page", { method: "DELETE" });
      await cb.close();
    }
  });

  it("refuses a callback that does not answer the handshake (#2200) and keeps nothing", async () => {
    const cb = await callback("right-token");
    try {
      const r = await g("/v19.0/1234567890/subscriptions", { method: "POST", form: { object: "page", callback_url: cb.url, fields: "feed", verify_token: "wrong-token" } });
      expect(r.status).toBe(400);
      const e = (await j(r)).error;
      expect(e).toMatchObject({ type: "OAuthException", code: 2200 });
      expect(e.message).toMatch(/^\(#2200\) callback verification failed with the following errors: HTTP Status Code = 403/);
      expect((await j(await g("/v19.0/1234567890/subscriptions"))).data).toEqual([]);
      const row = rows().find((x) => x.sentence.startsWith("Meta couldn't verify the webhook address"))!;
      expect(row.attention).toBe(true);
      expect(row.detail.whyFailed!.text).toContain("403");
    } finally {
      await cb.close();
    }
  });

  it("needs object, callback_url and fields", async () => {
    const m = async (form: Record<string, string>) => (await j(await g("/v19.0/1234567890/subscriptions", { method: "POST", form }))).error.message;
    expect(await m({})).toBe("(#100) The parameter object is required");
    expect(await m({ object: "page" })).toBe("(#100) The parameter callback_url is required");
    expect(await m({ object: "page", callback_url: "http://127.0.0.1:1/x" })).toBe("(#100) The parameter fields is required");
  });

  it("\"Someone comments on a post\" sends a signed feed change to the registered callback", async () => {
    const cb = await callback("tok");
    try {
      await g("/v19.0/1234567890/subscriptions", { method: "POST", form: { object: "page", callback_url: cb.url, fields: "feed", verify_token: "tok" } });
      const postId = (await j(await g(`/v19.0/${PAGE.id}/feed`, { method: "POST", json: { message: "Webhook target post" } }))).id;
      expect(trigger("comment.new").label).toBe("Someone comments on a post");
      const hint = srv.core.withLk(srv.sandbox.id, "meta", (lk) => trigger("comment.new").hint(lk));
      expect(hint).toContain("Meta\u2009\u00b7\u2009Maple Crew");
      const result = await run("comment.new", { post: postId });
      expect(result.message).toContain("commented on");
      expect(result.message).toContain("Sent a feed webhook to your app.");
      const hit = await waitFor(() => cb.posts[0]);
      const secret = srv.core.store.webhookConfig(srv.sandbox.id, "meta").secret;
      expect(hit.headers["x-hub-signature-256"]).toBe(`sha256=${crypto.createHmac("sha256", secret).update(hit.body).digest("hex")}`);
      expect(hit.headers["x-hub-signature"]).toBe(`sha1=${crypto.createHmac("sha1", secret).update(hit.body).digest("hex")}`);
      expect(hit.headers["content-type"]).toContain("application/json");
      const body = JSON.parse(hit.body);
      expect(body.object).toBe("page");
      expect(body.entry).toHaveLength(1);
      expect(body.entry[0]).toMatchObject({ id: PAGE.id, time: expect.any(Number) });
      const change = body.entry[0].changes[0];
      expect(change.field).toBe("feed");
      expect(change.value).toMatchObject({ item: "comment", verb: "add", post_id: postId, parent_id: postId, message: expect.any(String) });
      expect(change.value.from).toMatchObject({ id: expect.stringMatching(/^\d+$/), name: expect.any(String) });
      expect(change.value.comment_id).toMatch(new RegExp(`^${postId.split("_")[1]}_\\d+$`));
      expect(change.value.post).toMatchObject({ id: postId, is_published: true, status_type: "mobile_status_update", promotion_status: "inactive" });
      expect(change.value.created_time).toBeGreaterThan(1_700_000_000);
      // the comment is really there
      const list = await j(await g(`/v19.0/${postId}/comments?fields=id,message,from`));
      expect(list.data.some((c: any) => c.id === change.value.comment_id && c.message === change.value.message)).toBe(true);
      // Activity shows the webhook against what caused it, and the delivery succeeds
      await waitFor(() => srv.core.activity(srv.sandbox.id, { appId: "meta" }).some((r) => r.kind === "webhook" && r.status.text === "200"));
    } finally {
      await g("/v19.0/1234567890/subscriptions?object=page", { method: "DELETE" });
      await cb.close();
    }
  });

  it("with no registration, webhooks go to the sandbox's address; and says so when there is none", async () => {
    const none = await run("comment.new");
    expect(none.message).toContain("No webhook address is set");
    const rx = await receiver();
    srv.core.store.setWebhookTarget(srv.sandbox.id, "meta", `${rx.url}/hook`);
    try {
      await run("comment.new");
      const hit = await waitFor(() => rx.hits[0]);
      expect(JSON.parse(hit.body).entry[0].changes[0].field).toBe("feed");
      expect(String(hit.headers["x-hub-signature-256"])).toMatch(/^sha256=[0-9a-f]{64}$/);
    } finally {
      srv.core.store.setWebhookTarget(srv.sandbox.id, "meta", null);
      await rx.close();
    }
  });

  it("an Instagram comment is an instagram object with a comments change", async () => {
    const cb = await callback("igtok");
    try {
      await g("/v19.0/1234567890/subscriptions", { method: "POST", form: { object: "instagram", callback_url: cb.url, fields: "comments", verify_token: "igtok" } });
      const container = (await j(await g(`/v19.0/${IG}/media`, { method: "POST", json: { image_url: "https://maplecrew.example/ig.jpg", caption: "For the webhook" } }))).id;
      const media = (await j(await g(`/v19.0/${IG}/media_publish`, { method: "POST", json: { creation_id: container } }))).id;
      const res = await run("ig.comment.new", { media });
      expect(res.message).toContain("Sent a comments webhook to your app.");
      const hit = await waitFor(() => cb.posts[0]);
      const body = JSON.parse(hit.body);
      expect(body.object).toBe("instagram");
      expect(body.entry[0].id).toBe(IG);
      expect(body.entry[0].changes[0]).toMatchObject({ field: "comments", value: { id: expect.any(String), text: expect.any(String), from: { id: expect.any(String), username: expect.any(String) }, media: { id: media, media_product_type: "FEED" } } });
      const comments = await j(await g(`/v19.0/${media}/comments?fields=id,text,username`));
      expect(comments.data[0].id).toBe(body.entry[0].changes[0].value.id);
    } finally {
      await g("/v19.0/1234567890/subscriptions?object=instagram", { method: "DELETE" });
      await cb.close();
    }
  });

  it("the trigger \"Meta checks your webhook address\" performs the GET handshake on demand", async () => {
    const cb = await callback("lookalyke-verify");
    srv.core.store.setWebhookTarget(srv.sandbox.id, "meta", cb.url);
    try {
      const ok = await run("webhook.verify");
      expect(ok.message).toContain("answered with the challenge");
      expect(cb.gets).toHaveLength(1);
      expect(new URL(cb.gets[0]!, "http://x").searchParams.get("hub.verify_token")).toBe("lookalyke-verify");
    } finally {
      srv.core.store.setWebhookTarget(srv.sandbox.id, "meta", null);
      await cb.close();
    }
    const down = await callback("something-else");
    srv.core.store.setWebhookTarget(srv.sandbox.id, "meta", down.url);
    try {
      expect((await run("webhook.verify")).message).toContain("The handshake failed");
    } finally {
      srv.core.store.setWebhookTarget(srv.sandbox.id, "meta", null);
      await down.close();
    }
    expect((await run("webhook.verify")).message).toContain("No webhook address is set");
  });

  it("subscribed_apps records which fields a page sends", async () => {
    expect(await j(await g(`/v19.0/${PAGE.id}/subscribed_apps`, { method: "POST", form: { subscribed_fields: "feed,mention" } }))).toEqual({ success: true });
    const list = await j(await g(`/v19.0/${PAGE.id}/subscribed_apps`));
    expect(list.data[0].subscribed_fields).toEqual(["feed", "mention"]);
    expect(await j(await g(`/v19.0/${PAGE.id}/subscribed_apps`, { method: "DELETE" }))).toEqual({ success: true });
    expect((await j(await g(`/v19.0/${PAGE.id}/subscribed_apps`))).data).toEqual([]);
  });
});

describe("Break things", () => {
  it("Errors answers in Graph's shape, with its status for rate limits and server errors", async () => {
    srv.core.setBehavior(srv.sandbox.id, "meta", { mode: "errors", errorStatus: 429 });
    const limited = await g("/v19.0/me");
    expect(limited.status).toBe(429);
    expect((await j(limited)).error).toMatchObject({ message: "(#4) Application request limit reached", type: "OAuthException", code: 4, is_transient: true });
    srv.core.setBehavior(srv.sandbox.id, "meta", { mode: "errors", errorStatus: 500 });
    const broke = await g("/v19.0/me");
    expect(broke.status).toBe(500);
    expect((await j(broke)).error).toMatchObject({ code: 2, is_transient: true });
    srv.core.setBehavior(srv.sandbox.id, "meta", { mode: "errors", errorStatus: 401 });
    const refused = await g("/v19.0/me");
    expect(refused.status).toBe(400);
    expect((await j(refused)).error.code).toBe(190);
    const row = rows().find((x) => x.httpStatus === 429)!;
    expect(row.detail.whyFailed?.linkLabel).toBe("Change in Break things");
  });

  it("Down drops the connection, and Normal brings it back", async () => {
    srv.core.setBehavior(srv.sandbox.id, "meta", { mode: "down" });
    await expect(g("/v19.0/me")).rejects.toThrow();
    srv.core.setBehavior(srv.sandbox.id, "meta", { mode: "normal" });
    expect((await g("/v19.0/me")).status).toBe(200);
  });

  it("Slow still answers, and the row shows the time", async () => {
    srv.core.setBehavior(srv.sandbox.id, "meta", { mode: "slow", delaySec: 0.2 });
    const t = Date.now();
    expect((await g("/v19.0/me")).status).toBe(200);
    expect(Date.now() - t).toBeGreaterThanOrEqual(190);
    srv.core.setBehavior(srv.sandbox.id, "meta", { mode: "normal" });
  });
});

describe("busy spring week", () => {
  it("gives the Maple Crew page a week of posts, comments, a scheduled post and Instagram photos", async () => {
    const sb = srv.core.createSandbox({ name: "meta-busy" });
    srv.core.store.setAppEnabled(sb.id, "meta", true);
    srv.core.store.setActiveSeed(sb.id, "busy-spring-week");
    const call = async (path: string) => j(await fetch(`${base()}${path}`, { headers: { authorization: `Bearer ${sb.secretKey}` } }));
    const accounts = await call("/v19.0/me/accounts");
    expect(accounts.data.map((p: any) => p.name)).toEqual(["Maple Crew", "Maple Crew Careers"]);
    const crew = accounts.data[0];
    const feed = await call(`/v19.0/${crew.id}/feed?fields=message,type,created_time&limit=100`);
    expect(feed.data).toHaveLength(6); // the scheduled one is not in the feed
    expect(feed.data.map((p: any) => p.type).sort()).toEqual(["link", "photo", "photo", "status", "status", "status"]);
    const times = feed.data.map((p: any) => Date.parse(p.created_time));
    expect([...times].sort((a, b) => b - a)).toEqual(times); // newest first
    const first = await call(`/v19.0/${feed.data.at(-1).id}/comments?fields=message,from&summary=true`);
    expect(first.summary.total_count).toBeGreaterThanOrEqual(2);
    expect(first.data[0].from.name).toBe("Dana Whitfield");
    const sched = await call(`/v19.0/${crew.id}/scheduled_posts?fields=message`);
    expect(sched.data).toHaveLength(1);
    const ig = (await call(`/v19.0/${crew.id}?fields=instagram_business_account`)).instagram_business_account.id;
    const media = await call(`/v19.0/${ig}/media?fields=caption,like_count,comments_count`);
    expect(media.data).toHaveLength(3);
    expect(media.data.reduce((n: number, m: any) => n + m.comments_count, 0)).toBe(3);
    expect((await call(`/v19.0/${accounts.data[1].id}?fields=instagram_business_account`)).instagram_business_account).toBeUndefined();

    const cols = srv.core.withLk(sb.id, "meta", (lk) => srv.core.apps.get("meta")!.data!.collections(lk));
    expect(cols.map((c) => [c.id, c.records.length])).toEqual([["pages", 2], ["posts", 7], ["comments", 12], ["instagram", 3], ["webhooks", 0]]);
    expect(cols[1]!.records.some((r) => r.tone === "warn" && r.secondary.includes("scheduled for"))).toBe(true);

    // repeatable: a second sandbox gets the same page and post ids (they come from the public key, so they differ per sandbox, but not per run)
    const again = srv.core.withLk(sb.id, "meta", (lk) => lk.state.pages.map((p: { id: string }) => p.id));
    expect(again).toEqual(accounts.data.map((p: any) => p.id));
    // and loading it into the main sandbox works
    expect(srv.core.loadSeed(srv.sandbox.id, "busy-spring-week")).toBe(true);
    const main = await j(await g("/v19.0/me/accounts"));
    expect(main.data).toHaveLength(2);
    PAGE = main.data[0];
    IG = (await j(await g(`/v19.0/${PAGE.id}?fields=instagram_business_account`))).instagram_business_account.id;
  });

  it("an empty sandbox still has Dana and one page, with no posts", async () => {
    const sb = srv.core.createSandbox({ name: "meta-empty" });
    srv.core.store.setAppEnabled(sb.id, "meta", true);
    const call = async (path: string) => j(await fetch(`${base()}${path}`, { headers: { authorization: `Bearer ${sb.secretKey}` } }));
    const accounts = await call("/v19.0/me/accounts");
    expect(accounts.data).toHaveLength(1);
    expect((await call(`/v19.0/${accounts.data[0].id}/feed`)).data).toEqual([]);
    const result = await run("comment.new", {}, sb.id);
    expect(result.message).toContain("no published posts yet");
  });
});

describe("secrets", () => {
  it("the key never appears in what Activity keeps in bodies and sentences, nor in the saved state", async () => {
    const sb = srv.core.createSandbox({ name: "meta-secrets" });
    srv.core.store.setAppEnabled(sb.id, "meta", true);
    const key = sb.secretKey;
    const call = (path: string, init: RequestInit & { form?: Record<string, string> } = {}) =>
      fetch(`${base()}${path}`, { ...init, headers: { authorization: `Bearer ${key}`, ...(init.form ? { "content-type": "application/x-www-form-urlencoded" } : {}) }, body: init.form ? new URLSearchParams(init.form) : init.body });
    const accounts = await j(await call("/v19.0/me/accounts"));
    const page = accounts.data[0];
    await call(`/v19.0/${page.id}/feed`, { method: "POST", form: { message: "Hello neighbors" } });
    await call(`/v19.0/debug_token?input_token=${page.access_token}`);
    // sign in and exchange the code with the key as the app secret, in a form body
    const dialog = await fetch(`${base()}/v19.0/dialog/oauth/decision`, { method: "POST", redirect: "manual", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ client_id: sb.publicKey, redirect_uri: REDIRECT, person: "approve", scope: "pages_show_list" }) });
    const code = new URL(dialog.headers.get("location")!).searchParams.get("code")!;
    const tok = await j(await fetch(`${base()}/v19.0/oauth/access_token`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ client_id: sb.publicKey, client_secret: key, redirect_uri: REDIRECT, code }) }));
    expect(tok.access_token).toMatch(/^EAA/);
    await call(`/v19.0/debug_token?input_token=${tok.access_token}`);
    const whsec = srv.core.store.webhookConfig(sb.id, "meta").secret;
    const mine = srv.core.activity(sb.id, { appId: "meta" });
    expect(mine.length).toBeGreaterThan(4);
    for (const r of mine) {
      for (const field of [r.sentence, r.title, r.detail.sent, r.detail.answered]) {
        expect(field).not.toContain(key);
        expect(field).not.toContain(whsec);
      }
    }
    const state = JSON.stringify(srv.core.withLk(sb.id, "meta", (lk) => lk.state));
    expect(state).not.toContain(key);
    expect(state).not.toContain(whsec);
    expect(JSON.stringify(accounts)).not.toContain(key);
    // and the sign-in answer carries the new token, not the key
    expect(JSON.stringify(tok)).not.toContain(key);
  });
});
