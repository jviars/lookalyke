import { ApiError, createFalClient, ValidationError } from "@fal-ai/client";
import crypto from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import type { RunningServer } from "../../src/index.js";
import { receiver, startTestServer, waitFor } from "../helpers.js";

let srv: RunningServer;
const base = () => `${srv.url}/fal`;
const key = () => srv.sandbox.secretKey;
const rows = () => srv.core.activity(srv.sandbox.id, { appId: "fal" });
const sentences = () => rows().map((r) => r.sentence);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** The SDK in its proxy mode: every call goes to <address>/fal, with the real fal address in x-fal-target-url. */
const proxied = () => createFalClient({ credentials: key(), proxyUrl: { url: base(), when: "always" } });

/** The SDK straight at fal's own addresses, with a fetch that sends them to the fake (the closest thing to a base-URL setting). */
const direct = () =>
  createFalClient({
    credentials: key(),
    fetch: ((input: any, init?: any) => {
      const u = new URL(String(input));
      const to = u.host === "queue.fal.run" ? `${base()}/queue${u.pathname}` : u.host === "fal.run" ? `${base()}${u.pathname}` : u.host === "rest.fal.ai" || u.host === "rest.alpha.fal.ai" ? `${base()}${u.pathname}` : u.host === "api.fal.ai" ? `${base()}${u.pathname}` : String(input);
      return fetch(to === String(input) ? input : `${to}${u.search}`, init);
    }) as typeof fetch,
  });

/** curl-style calls, with the key as `Authorization: Key ...` */
const call = (path: string, init: RequestInit & { json?: unknown; key?: string | null } = {}) => {
  const headers = new Headers(init.headers);
  if (init.key !== null) headers.set("authorization", `Key ${init.key ?? key()}`);
  if (init.json !== undefined) headers.set("content-type", "application/json");
  return fetch(`${base()}${path}`, { ...init, headers, body: init.json !== undefined ? JSON.stringify(init.json) : init.body });
};
const jcall = async (path: string, init: Parameters<typeof call>[1] = {}) => {
  const r = await call(path, init);
  const text = await r.text();
  let body: any = text;
  try {
    body = JSON.parse(text);
  } catch {
    /* plain text */
  }
  return { status: r.status, body, headers: r.headers };
};
const setDelay = (ms: number) =>
  srv.core.withLk(srv.sandbox.id, "fal", (lk) => {
    lk.settings.delayMs = ms;
  });
const pngSize = (b: Buffer) => ({ w: b.readUInt32BE(16), h: b.readUInt32BE(20) });
const jpegSize = (b: Buffer) => {
  let i = 2;
  while (i < b.length) {
    const marker = b[i + 1]!;
    if (marker === 0xc0) return { h: b.readUInt16BE(i + 5), w: b.readUInt16BE(i + 7) };
    i += 2 + b.readUInt16BE(i + 2);
  }
  throw new Error("no SOF");
};
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

beforeAll(async () => {
  srv = await startTestServer();
});
afterEach(async () => {
  setDelay(0);
  srv.core.store.setWebhookTarget(srv.sandbox.id, "fal", null);
});
afterAll(async () => {
  await waitFor(() => srv.core.store.listDeliveries(srv.sandbox.id, { limit: 500 }).every((d) => d.state !== "pending"), 3000).catch(() => {});
  await srv.stop();
});

describe("fal: keys, in fal's own error shapes", () => {
  it("a model call with no key says authentication is required, naming the app", async () => {
    const r = await jcall("/fal-ai/flux/dev", { method: "POST", json: { prompt: "x" }, key: null });
    expect(r.status).toBe(401);
    expect(r.body).toEqual({ detail: 'Cannot access application "fal-ai/flux". Authentication is required to access this application.' });
    expect(r.headers.get("x-fal-request-id")).toMatch(UUID);
    const q = await jcall("/queue/fal-ai/flux/requests/00000000-0000-0000-0000-000000000000/status", { key: null });
    expect(q.status).toBe(401);
    expect(q.body.detail).toContain('"fal-ai/flux"');
  });

  it("a wrong key is \"invalid key credentials\"", async () => {
    const r = await jcall("/fal-ai/flux/dev", { method: "POST", json: { prompt: "x" }, key: "lk_secret_deadbeefdeadbeef" });
    expect(r.status).toBe(401);
    expect(r.body).toEqual({ detail: "invalid key credentials" });
  });

  it("the platform API and file storage have their own shapes", async () => {
    const none = await jcall("/v1/models/pricing?endpoint_id=fal-ai/flux/dev", { key: null });
    expect(none.status).toBe(401);
    expect(none.body).toEqual({ error: { type: "authorization_error", message: "API key authentication required" } });
    const wrong = await jcall("/v1/models", { key: "lk_secret_deadbeefdeadbeef" });
    expect(wrong.body).toEqual({ error: { type: "authorization_error", message: "Invalid API key" } });
    const upload = await jcall("/storage/upload/initiate", { method: "POST", json: { content_type: "image/png", file_name: "a.png" }, key: null });
    expect(upload.status).toBe(401);
    expect(upload.body).toEqual({ detail: "Authorization header is required" });
    // rest.fal.ai has its own words for a key it doesn't know
    const badUpload = await jcall("/storage/upload/initiate", { method: "POST", json: { content_type: "image/png", file_name: "a.png" }, key: "lk_secret_deadbeefdeadbeef" });
    expect(badUpload.status).toBe(401);
    expect(badUpload.body).toEqual({ detail: "No user found for Key ID and Secret" });
  });

  it("through the client's proxy a wrong key is refused the same way, and the SDK raises ApiError", async () => {
    const fal = createFalClient({ credentials: "lk_secret_deadbeefdeadbeef", proxyUrl: { url: base(), when: "always" } });
    const err = await fal.run("fal-ai/flux/dev", { input: { prompt: "x" } }).catch((e) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect(err.status).toBe(401);
    expect(err.body).toEqual({ detail: "invalid key credentials" });
  });

  it("a proxied request must name a fal address", async () => {
    const r = await jcall("/", { method: "POST", json: { prompt: "x" }, headers: { "x-fal-target-url": "https://example.com/fal-ai/flux/dev" } });
    expect(r.status).toBe(400);
    expect(r.body.detail).toMatch(/must be a fal address/);
    expect(rows().some((x) => x.sentence === "A request named a target address that isn't fal's" && x.attention)).toBe(true);
  });
});

describe("fal: running a model directly (fal.run)", () => {
  it("makes images in the shape fal's FLUX models answer, honouring image_size, num_images and seed", async () => {
    const r = await jcall("/fal-ai/flux/dev", { method: "POST", json: { prompt: "A tidy roof, drone photo", image_size: "landscape_16_9", num_images: 2, seed: 4242 } });
    expect(r.status).toBe(200);
    expect(r.headers.get("x-fal-request-id")).toMatch(UUID);
    expect(Object.keys(r.body).sort()).toEqual(["has_nsfw_concepts", "images", "prompt", "seed", "timings"]);
    expect(r.body.seed).toBe(4242);
    expect(r.body.prompt).toBe("A tidy roof, drone photo");
    expect(r.body.has_nsfw_concepts).toEqual([false, false]);
    expect(r.body.timings.inference).toBeGreaterThan(0);
    expect(r.body.images).toHaveLength(2);
    for (const img of r.body.images) {
      expect(img).toEqual({ url: expect.stringMatching(new RegExp(`^${srv.url}/fal/files/main/g-1024x576-[0-9a-z]+-[0-9a-f]{4}\\.jpg$`)), width: 1024, height: 576, content_type: "image/jpeg" });
    }
    expect(r.body.images[0].url).not.toBe(r.body.images[1].url);
  });

  it("is deterministic: the same input gives the same answer, and a different seed another picture", async () => {
    const a = await jcall("/fal-ai/flux/schnell", { method: "POST", json: { prompt: "same" } });
    const b = await jcall("/fal-ai/flux/schnell", { method: "POST", json: { prompt: "same" } });
    expect(b.body.images).toEqual(a.body.images);
    expect(b.body.seed).toBe(a.body.seed);
    const c = await jcall("/fal-ai/flux/schnell", { method: "POST", json: { prompt: "same", seed: 1 } });
    expect(c.body.images[0].url).not.toBe(a.body.images[0].url);
    // an object image_size, and the default size of the model
    const sized = await jcall("/fal-ai/flux/dev", { method: "POST", json: { prompt: "x", image_size: { width: 640, height: 360 } } });
    expect(sized.body.images[0]).toMatchObject({ width: 640, height: 360 });
    const dflt = await jcall("/fal-ai/flux/dev", { method: "POST", json: { prompt: "x" } });
    expect(dflt.body.images[0]).toMatchObject({ width: 1024, height: 768 });
  });

  it("serves the pictures without a key, as real files of the size the answer claims", async () => {
    const jpg = await jcall("/fal-ai/flux/dev", { method: "POST", json: { prompt: "x", image_size: { width: 333, height: 211 } } });
    const jr = await fetch(jpg.body.images[0].url);
    expect(jr.status).toBe(200);
    expect(jr.headers.get("content-type")).toBe("image/jpeg");
    const jb = Buffer.from(await jr.arrayBuffer());
    expect(jb.subarray(0, 3).toString("hex")).toBe("ffd8ff");
    expect(jb.subarray(-2).toString("hex")).toBe("ffd9");
    expect(jpegSize(jb)).toEqual({ w: 333, h: 211 });
    expect(Number(jr.headers.get("content-length"))).toBe(jb.length);

    const png = await jcall("/fal-ai/flux/dev", { method: "POST", json: { prompt: "x", output_format: "png", image_size: "square" } });
    expect(png.body.images[0]).toMatchObject({ content_type: "image/png", width: 512, height: 512 });
    expect(png.body.images[0].url).toMatch(/\.png$/);
    const pr = await fetch(png.body.images[0].url);
    expect(pr.headers.get("content-type")).toBe("image/png");
    const pb = Buffer.from(await pr.arrayBuffer());
    expect(pb.subarray(0, 8).toString("hex")).toBe("89504e470d0a1a0a");
    expect(pngSize(pb)).toEqual({ w: 512, h: 512 });
    // the same address again is the same picture
    expect(Buffer.from(await (await fetch(png.body.images[0].url)).arrayBuffer()).equals(pb)).toBe(true);
    // nothing in the picture or its address is the key
    expect(png.body.images[0].url).not.toContain(key());
    expect((await fetch(`${base()}/files/main/nonsense.png`)).status).toBe(404);
  });

  it("answers other kinds of model in the shapes fal's own schemas give them", async () => {
    const run = (model: string, body: unknown) => jcall(`/${model}`, { method: "POST", json: body });
    // Segment Anything 2: { image } (the mask) and nothing else, as fal's SAM2ImageOutput has it
    const sam = await run("fal-ai/sam2/image", { image_url: "https://example.com/roof.jpg" });
    expect(sam.status).toBe(200);
    expect(sam.body.image).toMatchObject({ content_type: "image/png", width: 1024, height: 768, url: expect.stringContaining("/fal/files/main/m-1024x768-") });
    expect(sam.body.image.file_name).toMatch(/^m-1024x768/);
    expect(Object.keys(sam.body)).toEqual(["image"]);
    const mask = Buffer.from(await (await fetch(sam.body.image.url)).arrayBuffer());
    expect(pngSize(mask)).toEqual({ w: 1024, h: 768 });
    // SAM 3: the preview image, the masks, and per-mask metadata; scores and boxes only when asked for
    const sam3 = await run("fal-ai/sam-3/image", { image_url: "https://example.com/roof.jpg", prompt: "roof", return_multiple_masks: true, max_masks: 3, include_scores: true });
    expect(sam3.body.masks).toHaveLength(3);
    expect(sam3.body.image).toEqual(sam3.body.masks[0]);
    expect(sam3.body.scores).toHaveLength(3);
    expect(sam3.body).not.toHaveProperty("boxes");
    expect(sam3.body).not.toHaveProperty("images"); // SAM3ImageOutput has image, masks, metadata, scores, boxes
    expect(sam3.body.metadata[0]).toMatchObject({ index: 0, score: expect.any(Number), box: expect.any(Array) });
    // max_masks goes up to fal's documented 32; the 40 Crewtavo asks for is turned down, as fal's schema says
    const most = await run("fal-ai/sam-3/image", { image_url: "https://example.com/roof.jpg", prompt: "stall", return_multiple_masks: true, max_masks: 32, include_scores: true, include_boxes: true });
    expect(most.body.masks).toHaveLength(32);
    expect(most.body.scores.every((n: number) => n > 0 && n <= 1)).toBe(true);
    expect(most.body.boxes.every((b: number[]) => b.every((n) => n >= 0 && n <= 1))).toBe(true);
    const tooMany = await run("fal-ai/sam-3/image", { image_url: "https://example.com/roof.jpg", prompt: "stall", return_multiple_masks: true, max_masks: 40 });
    expect(tooMany.status).toBe(422);
    expect(tooMany.body).toEqual({ detail: [{ loc: ["body", "max_masks"], msg: "Input should be less than or equal to 32", type: "less_than_equal", ctx: { le: 32 } }] });
    expect((await run("fal-ai/sam-3/image", { image_url: "https://example.com/roof.jpg", max_masks: 0 })).body.detail[0]).toMatchObject({ loc: ["body", "max_masks"], type: "greater_than_equal" });
    // the deprecated text_prompt still works next to prompt
    const old = await run("fal-ai/sam-3/image", { image_url: "https://example.com/roof.jpg", text_prompt: "gutter" });
    expect(old.status).toBe(200);
    expect(sentences()).toContain("Traced the gutter on a photo with fal-ai/sam-3/image (about $0.005)");
    // background removal: { image } and nothing else
    const bria = await run("fal-ai/bria/background/remove", { image_url: "https://example.com/a.jpg" });
    expect(Object.keys(bria.body)).toEqual(["image"]);
    expect(bria.body.image.url).toContain("/files/main/g-");
    // an upscaler: { image, seed, timings }
    const up = await run("fal-ai/clarity-upscaler", { image_url: "https://example.com/a.jpg" });
    expect(Object.keys(up.body).sort()).toEqual(["image", "seed", "timings"]);
    expect(up.body.image).toMatchObject({ width: 2048, height: 1536 });
    // Ideogram: { images, seed }, up to 8 pictures; Nano Banana: { description, images }
    const ideo = await run("fal-ai/ideogram/v3", { prompt: "a logo", num_images: 8 });
    expect(Object.keys(ideo.body).sort()).toEqual(["images", "seed"]);
    expect(ideo.body.images).toHaveLength(8);
    expect(ideo.body.images[0]).toMatchObject({ content_type: "image/jpeg", file_name: expect.stringMatching(/^g-1024x1024/) });
    const nano = await run("fal-ai/nano-banana", { prompt: "a roof" });
    expect(Object.keys(nano.body).sort()).toEqual(["description", "images"]);
    expect(nano.body.images[0].content_type).toBe("image/png");
    // Recraft V3: { images } alone, and one picture (its input has no num_images, so one that is sent is not looked at)
    const recraft = await run("fal-ai/recraft-v3", { prompt: "a logo", num_images: 3 });
    expect(recraft.status).toBe(200);
    expect(Object.keys(recraft.body)).toEqual(["images"]);
    expect(recraft.body.images).toHaveLength(1);
    // Stable Diffusion XL (fal-ai/fast-sdxl): square_hd when no size is given, and up to 8 pictures
    const sdxl = await run("fal-ai/fast-sdxl", { prompt: "a roof", num_images: 8 });
    expect(sdxl.body.images).toHaveLength(8);
    expect(sdxl.body.images[0]).toMatchObject({ width: 1024, height: 1024 });
    expect((await run("fal-ai/fast-sdxl", { prompt: "a roof", num_images: 9 })).body.detail[0]).toMatchObject({ loc: ["body", "num_images"], type: "less_than_equal", ctx: { le: 8 } });
    // fal-ai/imagen4/preview is gone from fal, so it is a model like any other this fake has never heard of
    const gone = await run("fal-ai/imagen4/preview", { prompt: "a roof" });
    expect(Object.keys(gone.body).sort()).toEqual(["output", "seed", "timings"]);
    // anything else: { output, seed, timings }
    const anything = await run("someone/new-model", { prompt: "hello", seed: 9 });
    expect(anything.status).toBe(200);
    expect(Object.keys(anything.body).sort()).toEqual(["output", "seed", "timings"]);
    expect(anything.body.seed).toBe(9);
    expect(typeof anything.body.output).toBe("string");
  });

  it("with sync_mode the pictures come as data URIs that decode", async () => {
    const r = await jcall("/fal-ai/flux/schnell", { method: "POST", json: { prompt: "inline", seed: 5, sync_mode: true, image_size: { width: 128, height: 64 } } });
    const url = r.body.images[0].url as string;
    expect(url).toMatch(/^data:image\/jpeg;base64,/);
    const bytes = Buffer.from(url.split(",")[1]!, "base64");
    expect(jpegSize(bytes)).toEqual({ w: 128, h: 64 });
    const plain = await jcall("/fal-ai/flux/schnell", { method: "POST", json: { prompt: "inline", seed: 5, image_size: { width: 128, height: 64 } } });
    expect(plain.body.images[0].url).toMatch(/^http/);
    // and it is the same picture
    expect(Buffer.from(await (await fetch(plain.body.images[0].url)).arrayBuffer()).equals(bytes)).toBe(true);
  });

  it("turns down input the way fal does: 422 with a list of { loc, msg, type }", async () => {
    const noPrompt = await jcall("/fal-ai/flux/dev", { method: "POST", json: { image_size: "square" } });
    expect(noPrompt.status).toBe(422);
    expect(noPrompt.body).toEqual({ detail: [{ loc: ["body", "prompt"], msg: "Field required", type: "missing" }] });
    expect(noPrompt.headers.get("x-fal-request-id")).toMatch(UUID);
    const many = await jcall("/fal-ai/flux/dev", { method: "POST", json: { prompt: "x", num_images: 9, image_size: "huge", seed: "abc" } });
    expect(many.status).toBe(422);
    const types = many.body.detail.map((d: any) => `${d.loc.join(".")}:${d.type}`);
    expect(types).toEqual(expect.arrayContaining(["body.num_images:less_than_equal", "body.image_size:enum", "body.seed:int_type"]));
    const noImage = await jcall("/fal-ai/sam2/image", { method: "POST", json: {} });
    expect(noImage.body.detail[0]).toMatchObject({ loc: ["body", "image_url"], type: "missing" });
    const notJson = await call("/fal-ai/flux/dev", { method: "POST", body: "{nope", headers: { "content-type": "application/json" } });
    expect(notJson.status).toBe(422);
    expect(((await notJson.json()) as any).detail[0]).toMatchObject({ type: "json_invalid" });
    const edit = await jcall("/fal-ai/flux-pro/kontext", { method: "POST", json: { prompt: "make it spring" } });
    expect(edit.body.detail.map((d: any) => d.loc[1])).toEqual(["image_url"]);
  });

  it("checks output_format and a custom image_size against each model's own schema", async () => {
    const run = (model: string, body: unknown) => jcall(`/${model}`, { method: "POST", json: body });
    // Nano Banana and Segment Anything take webp; the picture itself is a PNG (Lookalyke draws no WebP)
    const nano = await run("fal-ai/nano-banana", { prompt: "a roof", output_format: "webp" });
    expect(nano.status).toBe(200);
    expect(nano.body.images[0].content_type).toBe("image/png");
    expect((await run("fal-ai/nano-banana/edit", { prompt: "greener", image_urls: ["https://example.com/a.jpg"], output_format: "webp" })).status).toBe(200);
    expect((await run("fal-ai/sam2/image", { image_url: "https://example.com/a.jpg", output_format: "webp" })).status).toBe(200);
    expect((await run("fal-ai/sam-3/image", { image_url: "https://example.com/a.jpg", output_format: "webp" })).status).toBe(200);
    const tiff = await run("fal-ai/sam-3/image", { image_url: "https://example.com/a.jpg", output_format: "tiff" });
    expect(tiff.body.detail[0]).toMatchObject({ loc: ["body", "output_format"], msg: "Input should be 'jpeg', 'png' or 'webp'", type: "enum" });
    // the FLUX models take jpeg or png only
    const flux = await run("fal-ai/flux/dev", { prompt: "x", output_format: "webp" });
    expect(flux.status).toBe(422);
    expect(flux.body.detail[0]).toMatchObject({ loc: ["body", "output_format"], msg: "Input should be 'jpeg' or 'png'", type: "enum" });
    // a custom size is any width and height above 0, up to 14142
    const small = await run("fal-ai/flux/dev", { prompt: "x", image_size: { width: 32, height: 16 } });
    expect(small.status).toBe(200);
    expect(small.body.images[0]).toMatchObject({ width: 32, height: 16 });
    expect(jpegSize(Buffer.from(await (await fetch(small.body.images[0].url)).arrayBuffer()))).toEqual({ w: 32, h: 16 });
    const zero = await run("fal-ai/flux/dev", { prompt: "x", image_size: { width: 0, height: 20000 } });
    expect(zero.body.detail.map((d: any) => `${d.loc.join(".")}:${d.type}`)).toEqual(["body.image_size.width:greater_than", "body.image_size.height:less_than_equal"]);
  });

  it("only takes POST, and wants owner/model", async () => {
    const get = await jcall("/fal-ai/flux/dev");
    expect(get.status).toBe(405);
    expect(get.body).toEqual({ detail: "Method Not Allowed" });
    const one = await jcall("/lonely", { method: "POST", json: {} });
    expect(one.status).toBe(404);
    expect(one.body.detail).toMatch(/not found/);
  });
});

describe("fal: the queue, called directly", () => {
  it("accepts a job, and with no delay the first status check already says COMPLETED", async () => {
    const sub = await jcall("/queue/fal-ai/flux/dev", { method: "POST", json: { prompt: "a gate", seed: 5 } });
    expect(sub.status).toBe(200);
    const id = sub.body.request_id as string;
    expect(id).toMatch(UUID);
    expect(sub.body).toMatchObject({
      status: "IN_QUEUE",
      gateway_request_id: id,
      queue_position: 0,
      response_url: `${base()}/queue/fal-ai/flux/requests/${id}`,
      status_url: `${base()}/queue/fal-ai/flux/requests/${id}/status`,
      cancel_url: `${base()}/queue/fal-ai/flux/requests/${id}/cancel`,
    });
    expect(sub.headers.get("x-fal-request-id")).toBe(id);
    // the status URL from the answer works as it is (the subpath "dev" is not part of it, as at fal)
    const st = await fetch(sub.body.status_url, { headers: { authorization: `Key ${key()}` } });
    expect(st.status).toBe(200);
    const sj = (await st.json()) as any;
    expect(sj).toMatchObject({ status: "COMPLETED", request_id: id, logs: null });
    expect(sj.metrics.inference_time).toBeGreaterThan(0);
    const res = await fetch(sub.body.response_url, { headers: { authorization: `Key ${key()}` } });
    expect(res.status).toBe(200);
    expect(res.headers.get("x-fal-request-id")).toBe(id);
    const out = (await res.json()) as any;
    expect(out.seed).toBe(5);
    expect(out.images[0].url).toContain("/files/main/g-1024x768-5-");
  });

  it("walks IN_QUEUE, IN_PROGRESS, COMPLETED over the delay setting, with logs when asked, and holds the result back until then", async () => {
    setDelay(600);
    const sub = await jcall("/queue/fal-ai/flux/dev", { method: "POST", json: { prompt: "slow" } });
    const id = sub.body.request_id as string;
    const status = (logs = false) => jcall(`/queue/fal-ai/flux/requests/${id}/status${logs ? "?logs=1" : ""}`);
    const first = await status(true);
    expect(first.status).toBe(202);
    expect(first.body).toMatchObject({ status: "IN_QUEUE", queue_position: 0, logs: [] });
    const early = await jcall(`/queue/fal-ai/flux/requests/${id}`);
    expect(early.status).toBe(400);
    expect(early.body).toEqual({ detail: "Request is still in progress" });
    await sleep(250);
    const mid = await status(true);
    expect(mid.status).toBe(202);
    expect(mid.body.status).toBe("IN_PROGRESS");
    expect(mid.body.logs).toHaveLength(1);
    expect(mid.body.logs[0]).toMatchObject({ message: expect.stringContaining("fal-ai/flux/dev"), level: "INFO", source: "USER" });
    expect(mid.body).not.toHaveProperty("queue_position");
    expect((await status()).body.logs).toBeNull();
    await waitFor(async () => false, 1).catch(() => {});
    await sleep(450);
    const done = await status(true);
    expect(done.status).toBe(200);
    expect(done.body.status).toBe("COMPLETED");
    expect(done.body.logs).toHaveLength(2);
    expect((await jcall(`/queue/fal-ai/flux/requests/${id}`)).status).toBe(200);
  });

  it("cancels: OK in the queue, CANCELLATION_REQUESTED while running, ALREADY_COMPLETED when done, NOT_FOUND for a stranger", async () => {
    setDelay(800);
    const queued = (await jcall("/queue/fal-ai/flux/dev", { method: "POST", json: { prompt: "a" } })).body.request_id as string;
    const c1 = await jcall(`/queue/fal-ai/flux/requests/${queued}/cancel`, { method: "PUT" });
    expect(c1.status).toBe(200);
    expect(c1.body).toEqual({ status: "OK" });
    // a canceled request is COMPLETED, with an error, and its result is 499
    const after = await jcall(`/queue/fal-ai/flux/requests/${queued}/status`);
    expect(after.body).toMatchObject({ status: "COMPLETED", error: "Request cancelled", error_type: "client_cancelled" });
    const result = await jcall(`/queue/fal-ai/flux/requests/${queued}`);
    expect(result.status).toBe(499);

    const running = (await jcall("/queue/fal-ai/flux/dev", { method: "POST", json: { prompt: "b" } })).body.request_id as string;
    await sleep(300);
    const c2 = await jcall(`/queue/fal-ai/flux/requests/${running}/cancel`, { method: "PUT" });
    expect(c2.status).toBe(202);
    expect(c2.body).toEqual({ status: "CANCELLATION_REQUESTED" });

    setDelay(0);
    const finished = (await jcall("/queue/fal-ai/flux/dev", { method: "POST", json: { prompt: "c" } })).body.request_id as string;
    const c3 = await jcall(`/queue/fal-ai/flux/requests/${finished}/cancel`, { method: "PUT" });
    expect(c3.status).toBe(400);
    expect(c3.body).toEqual({ status: "ALREADY_COMPLETED" });

    const ghost = "00000000-0000-4000-8000-000000000000";
    const c4 = await jcall(`/queue/fal-ai/flux/requests/${ghost}/cancel`, { method: "PUT" });
    expect(c4.status).toBe(404);
    expect(c4.body).toEqual({ status: "NOT_FOUND", detail: "Request not found" });
    const s = await jcall(`/queue/fal-ai/flux/requests/${ghost}/status`);
    expect(s.status).toBe(404);
    expect(s.body).toEqual({ status: "NOT_FOUND", detail: "Request not found" });
    const r = await jcall(`/queue/fal-ai/flux/requests/${ghost}`);
    expect(r.status).toBe(404);
    expect(r.body).toEqual({ detail: "Request not found" });
    expect(sentences()).toContain(`Canceled fal request ${queued.slice(0, 8)}\u2026 for fal-ai/flux/dev`);
    expect(rows().find((x) => x.sentence.startsWith("Tried to cancel fal request"))?.detail.whyFailed?.linkLabel).toBe("See the saved requests");
  });

  it("a queue address with the whole model id in it is 405, as fal's docs say; workflows/ and comfy/ keep three parts", async () => {
    const id = (await jcall("/queue/fal-ai/flux/dev", { method: "POST", json: { prompt: "a" } })).body.request_id as string;
    for (const [tail, method] of [["/status", "GET"], ["", "GET"], ["/cancel", "PUT"]] as const) {
      const r = await jcall(`/queue/fal-ai/flux/dev/requests/${id}${tail}`, { method });
      expect(r.status).toBe(405);
      expect(r.body).toEqual({ detail: "Method Not Allowed" });
    }
    const row = rows().find((x) => x.title === "Wrong queue address")!;
    expect(row.sentence).toBe("Your app asked fal about a request with the whole model id in the address (fal-ai/flux/dev)");
    expect(row.detail.whyFailed?.text).toContain("fal-ai/flux/requests/");
    expect((await jcall(`/queue/fal-ai/flux/requests/${id}/status`)).status).toBe(200);
    // the official client puts a namespace in front of owner/alias, and the addresses a submit answers do the same
    const fal = proxied();
    const sub = await fal.queue.submit("workflows/acme/roof-report", { input: { prompt: "a report" } });
    expect(sub.response_url).toBe(`${base()}/queue/workflows/acme/roof-report/requests/${sub.request_id}`);
    expect((await fal.queue.status("workflows/acme/roof-report", { requestId: sub.request_id })).status).toBe("COMPLETED");
    expect(((await fal.queue.result("workflows/acme/roof-report", { requestId: sub.request_id })).data as any).seed).toEqual(expect.any(Number));
    expect((await jcall(`/queue/workflows/acme/roof-report/extra/requests/${sub.request_id}/status`)).status).toBe(405);
  });

  it("accepts a job with bad input, and the 422 arrives with the result (and the status says it failed)", async () => {
    const sub = await jcall("/queue/fal-ai/flux/dev", { method: "POST", json: { image_size: "square" } });
    expect(sub.status).toBe(200);
    const id = sub.body.request_id as string;
    const st = await jcall(`/queue/fal-ai/flux/requests/${id}/status`);
    expect(st.body).toMatchObject({ status: "COMPLETED", error: "Invalid status code: 422", error_type: "http_error" });
    const res = await jcall(`/queue/fal-ai/flux/requests/${id}`);
    expect(res.status).toBe(422);
    expect(res.body).toEqual({ detail: [{ loc: ["body", "prompt"], msg: "Field required", type: "missing" }] });
  });

  it("follows the status as server-sent events until COMPLETED", async () => {
    setDelay(300);
    const id = (await jcall("/queue/fal-ai/flux/dev", { method: "POST", json: { prompt: "s" } })).body.request_id as string;
    const r = await call(`/queue/fal-ai/flux/requests/${id}/status/stream?logs=1`);
    expect(r.status).toBe(200);
    expect(r.headers.get("content-type")).toContain("text/event-stream");
    const text = await r.text();
    const events = text.split("\n\n").filter(Boolean).map((e) => JSON.parse(e.replace(/^data: /, "")));
    expect(events.map((e) => e.status)).toEqual(["IN_QUEUE", "IN_PROGRESS", "COMPLETED"]);
    expect(events.at(-1).logs).toHaveLength(2);
    expect(sentences().some((s) => s.startsWith("Followed fal request") && s.endsWith("until it finished"))).toBe(true);
  });
});

describe("fal: the official @fal-ai/client in proxy mode", () => {
  it("run: sends the key as `Authorization: Key`, the real address in x-fal-target-url, and gets the data and request id back", async () => {
    const fal = proxied();
    const out = await fal.run("fal-ai/flux/dev", { input: { prompt: "Roof of a grey two-storey house", image_size: "square_hd", num_images: 2, seed: 7 } });
    expect(out.requestId).toMatch(UUID);
    const data = out.data as any;
    expect(data.seed).toBe(7);
    expect(data.images).toHaveLength(2);
    expect(data.images[0]).toMatchObject({ width: 1024, height: 1024, content_type: "image/jpeg" });
    expect(data.images[0].url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/fal\/files\/main\/g-1024x1024-7-/);
    expect(sentences()).toContain("Made 2 images with fal-ai/flux/dev (about $0.05)");
    const row = rows().find((r) => r.sentence === "Made 2 images with fal-ai/flux/dev (about $0.05)")!;
    expect(row.tag).toBe("ai");
    expect(row.title).toBe("Make an image");
    expect(row.method).toBe("POST");
    expect(row.path).toBe("/");
  });

  it("run: a missing field raises the SDK's ValidationError with the field errors", async () => {
    const fal = proxied();
    const err = await fal.run("fal-ai/flux/dev", { input: { image_size: "square" } as any }).catch((e) => e);
    expect(err).toBeInstanceOf(ValidationError);
    expect(err.status).toBe(422);
    expect(err.fieldErrors).toEqual([{ loc: ["body", "prompt"], msg: "Field required", type: "missing" }]);
    expect(err.getFieldErrors("prompt")).toHaveLength(1);
    const row = rows().find((r) => r.sentence === "fal turned down fal-ai/flux/dev: it needs prompt")!;
    expect(row.status.text).toBe("422");
    expect(row.detail.whyFailed).toEqual({ text: "fal-ai/flux/dev needs \u201cprompt\u201d and the request didn't have it.", linkLabel: "See the saved requests", to: "/services/fal" });
  });

  it("run on a segmentation model says what it traced", async () => {
    const fal = proxied();
    const out = await fal.run("fal-ai/sam-3/image", { input: { image_url: "https://example.com/house.jpg", prompt: "roof" } });
    expect((out.data as any).image.content_type).toBe("image/png");
    expect(sentences()).toContain("Traced the roof on a photo with fal-ai/sam-3/image (about $0.005)");
    expect(rows().find((r) => r.sentence.startsWith("Traced the roof"))?.tag).toBe("ai");
  });

  it("queue.submit, status, result and cancel", async () => {
    const fal = proxied();
    setDelay(400);
    const sub = await fal.queue.submit("fal-ai/flux/dev", { input: { prompt: "queued through the proxy" } });
    expect(sub.status).toBe("IN_QUEUE");
    expect(sub.request_id).toMatch(UUID);
    const s1 = await fal.queue.status("fal-ai/flux/dev", { requestId: sub.request_id, logs: true });
    expect(["IN_QUEUE", "IN_PROGRESS"]).toContain(s1.status);
    const gone = await fal.queue.cancel("fal-ai/flux/dev", { requestId: sub.request_id });
    expect(gone).toBeUndefined();
    const s2 = await fal.queue.status("fal-ai/flux/dev", { requestId: sub.request_id });
    expect(s2.status).toBe("COMPLETED");
    const err = await fal.queue.result("fal-ai/flux/dev", { requestId: sub.request_id }).catch((e) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect(err.status).toBe(499);
    // a finished one can't be canceled
    setDelay(0);
    const quick = await fal.queue.submit("fal-ai/flux/schnell", { input: { prompt: "quick" } });
    const result = await fal.queue.result("fal-ai/flux/schnell", { requestId: quick.request_id });
    expect(result.requestId).toBe(quick.request_id);
    expect((result.data as any).images).toHaveLength(1);
    const late = await fal.queue.cancel("fal-ai/flux/schnell", { requestId: quick.request_id }).catch((e) => e);
    expect(late.status).toBe(400);
    expect(late.body).toEqual({ status: "ALREADY_COMPLETED" });
    expect(sentences().some((s) => s.startsWith("Queued an image on fal-ai/flux/dev"))).toBe(true);
    expect(sentences().some((s) => s.startsWith("Collected the result of fal request") && s.includes("(about $0.003)"))).toBe(true);
  });

  it("subscribe: polls the status (IN_QUEUE, IN_PROGRESS, COMPLETED with logs) and returns the result", async () => {
    setDelay(500);
    const fal = proxied();
    const seen: string[] = [];
    const logs: string[] = [];
    const out = await fal.subscribe("fal-ai/flux/dev", {
      input: { prompt: "subscribed" },
      logs: true,
      pollInterval: 40,
      onQueueUpdate: (u) => {
        if (seen.at(-1) !== u.status) seen.push(u.status);
        if ("logs" in u) for (const l of u.logs ?? []) if (!logs.includes(l.message)) logs.push(l.message);
      },
    });
    expect(seen).toEqual(["IN_QUEUE", "IN_PROGRESS", "COMPLETED"]);
    expect(logs.some((m) => m.includes("fal-ai/flux/dev"))).toBe(true);
    expect((out.data as any).images[0].content_type).toBe("image/jpeg");
  });

  it("subscribe in streaming mode follows the same statuses", async () => {
    setDelay(300);
    const fal = proxied();
    const seen: string[] = [];
    const out = await fal.subscribe("fal-ai/flux/schnell", {
      input: { prompt: "streamed" },
      mode: "streaming",
      onQueueUpdate: (u) => {
        if (seen.at(-1) !== u.status) seen.push(u.status);
      },
    });
    expect(seen.at(-1)).toBe("COMPLETED");
    expect(seen[0]).toBe("IN_QUEUE");
    expect((out.data as any).images).toHaveLength(1);
  });

  it("subscribe on a model that turns the input down raises ValidationError from the result", async () => {
    const fal = proxied();
    const err = await fal.subscribe("fal-ai/flux/dev", { input: {} as any }).catch((e) => e);
    expect(err).toBeInstanceOf(ValidationError);
    expect(err.fieldErrors[0]).toMatchObject({ loc: ["body", "prompt"], type: "missing" });
  });

  it("storage.upload: gets an address, uploads, and the file address works as an input for a model", async () => {
    const fal = proxied();
    const file = new Blob([new Uint8Array(2048)], { type: "image/png" });
    const url = await fal.storage.upload(Object.assign(file, { name: "roof.png" }) as any);
    expect(url).toMatch(new RegExp(`^${srv.url}/fal/files/main/u-[0-9a-z]+\\.png$`));
    expect(sentences()).toContain("Asked fal for an address to upload roof.png to");
    expect(sentences()).toContain("Uploaded roof.png (2.0 KB) to fal");
    const back = await fetch(url);
    expect(back.status).toBe(200);
    expect(back.headers.get("content-type")).toBe("image/png");
    expect(Buffer.from(await back.arrayBuffer()).subarray(1, 4).toString()).toBe("PNG");
    const traced = await fal.run("fal-ai/sam2/image", { input: { image_url: url } });
    expect((traced.data as any).image.url).toContain("/files/main/m-");
    // a Blob inside the input is uploaded for you
    const out = await fal.run("fal-ai/bria/background/remove", { input: { image_url: new Blob([new Uint8Array(10)], { type: "image/jpeg" }) } });
    expect((out.data as any).image.width).toBe(1024);
    const nothing = await fetch(`${base()}/storage/upload/main/u-neverissued`, { method: "PUT", body: "x" });
    expect(nothing.status).toBe(404);
  });

  it("storage.upload sends a file over 90 MB in parts: initiate-multipart, a PUT per part, then complete", async () => {
    const fal = proxied();
    const big = Object.assign(new Blob([new Uint8Array(91 * 1024 * 1024)], { type: "video/mp4" }), { name: "walkthrough.mp4" });
    const progress: number[] = [];
    const url = await fal.storage.upload(big as any, { multipart: { chunkSize: 24 * 1024 * 1024 }, onUploadProgress: (p: any) => progress.push(p.partNumber) } as any);
    expect(url).toMatch(new RegExp(`^${srv.url}/fal/files/main/u-[0-9a-z]+\\.mp4$`));
    expect(progress).toEqual([1, 2, 3, 4]);
    expect(sentences()).toContain("Asked fal for an address to upload walkthrough.mp4 to in parts");
    expect(sentences()).toContain("Uploaded part 4 of walkthrough.mp4 (19.0 MB) to fal");
    expect(sentences()).toContain("Finished uploading walkthrough.mp4 (91.0 MB) to fal in parts");
    expect((await fetch(url)).status).toBe(200);
    // a part for an upload nobody started is unknown
    expect((await fetch(`${base()}/storage/upload/main/u-neverissued/1`, { method: "PUT", body: "x" })).status).toBe(404);
    expect((await fetch(`${base()}/storage/upload/main/u-neverissued/complete`, { method: "POST", body: "{}" })).status).toBe(404);
  });
});

describe("fal: the official client straight at fal's addresses (rewritten to the fake)", () => {
  it("run and subscribe work on direct REST", async () => {
    const fal = direct();
    const out = await fal.run("fal-ai/flux/dev", { input: { prompt: "direct", seed: 3 } });
    expect((out.data as any).seed).toBe(3);
    const sub = await fal.subscribe("fal-ai/flux/schnell", { input: { prompt: "direct queue" } });
    expect((sub.data as any).images).toHaveLength(1);
    const status = await fal.queue.status("fal-ai/flux/dev", { requestId: (await fal.queue.submit("fal-ai/flux/dev", { input: { prompt: "p" } })).request_id });
    expect(status.status).toBe("COMPLETED");
    const url = await fal.storage.upload(new Blob([new Uint8Array(100)], { type: "image/jpeg" }));
    expect(url).toMatch(/\/fal\/files\/main\/u-[0-9a-z]+\.jpe?g$/);
  });
});

describe("fal: webhooks (fal_webhook)", () => {
  it("posts { request_id, gateway_request_id, status: OK, payload } to the address on the submit, signed", async () => {
    const rx = await receiver();
    try {
      const fal = proxied();
      const sub = await fal.queue.submit("fal-ai/flux/dev", { input: { prompt: "hooked", seed: 11 }, webhookUrl: `${rx.url}/fal-hook` });
      const hit = await waitFor(() => rx.hits[0]);
      expect(hit.url).toBe("/fal-hook");
      const body = JSON.parse(hit.body);
      expect(body).toMatchObject({ request_id: sub.request_id, gateway_request_id: sub.request_id, status: "OK" });
      expect(body.payload.seed).toBe(11);
      expect(body.payload.images[0]).toMatchObject({ width: 1024, height: 768, content_type: "image/jpeg" });
      // signed in fal's headers, with the sandbox's signing secret
      const secret = srv.core.store.webhookConfig(srv.sandbox.id, "fal").secret;
      const ts = String(hit.headers["x-fal-webhook-timestamp"]);
      const digest = crypto.createHash("sha256").update(hit.body).digest("hex");
      expect(hit.headers["x-fal-webhook-request-id"]).toBe(sub.request_id);
      expect(hit.headers["x-fal-webhook-signature"]).toBe(crypto.createHmac("sha256", secret).update([sub.request_id, "lookalyke", ts, digest].join("\n")).digest("hex"));
      // and recorded against the request that caused it, without the sandbox's own "webhooks go to" address being used
      await waitFor(() => rows().find((r) => r.sentence.startsWith("Queued an image on"))?.detail.webhooks.some((w) => w.answered === 200));
      expect(rx.hits).toHaveLength(1);
      expect(sentences().some((s) => s.startsWith("Sent the result of fal-ai/flux/dev") && s.includes(`127.0.0.1:${new URL(rx.url).port}`))).toBe(true);
    } finally {
      await rx.close();
    }
  });

  it("says ERROR with the detail when the input was turned down", async () => {
    const rx = await receiver();
    try {
      const r = await jcall(`/queue/fal-ai/flux/dev?fal_webhook=${encodeURIComponent(`${rx.url}/err`)}`, { method: "POST", json: { image_size: "square" } });
      const hit = await waitFor(() => rx.hits[0]);
      expect(JSON.parse(hit.body)).toEqual({ request_id: r.body.request_id, gateway_request_id: r.body.request_id, status: "ERROR", error: "Invalid status code: 422", payload: { detail: [{ loc: ["body", "prompt"], msg: "Field required", type: "missing" }] } });
    } finally {
      await rx.close();
    }
  });

  it("waits for the delay, and a canceled job sends nothing", async () => {
    const rx = await receiver();
    try {
      setDelay(300);
      const kept = await jcall(`/queue/fal-ai/flux/dev?fal_webhook=${encodeURIComponent(`${rx.url}/later`)}`, { method: "POST", json: { prompt: "kept" } });
      const dropped = await jcall(`/queue/fal-ai/flux/dev?fal_webhook=${encodeURIComponent(`${rx.url}/never`)}`, { method: "POST", json: { prompt: "dropped" } });
      await jcall(`/queue/fal-ai/flux/requests/${dropped.body.request_id}/cancel`, { method: "PUT" });
      await sleep(120);
      expect(rx.hits).toHaveLength(0);
      const hit = await waitFor(() => rx.hits[0], 2000);
      expect(hit.url).toBe("/later");
      expect(JSON.parse(hit.body).request_id).toBe(kept.body.request_id);
      await sleep(250);
      expect(rx.hits.map((h) => h.url)).toEqual(["/later"]);
    } finally {
      await rx.close();
    }
  });

  it("refuses a fal_webhook that isn't a web address", async () => {
    const r = await jcall("/queue/fal-ai/flux/dev?fal_webhook=not-a-url", { method: "POST", json: { prompt: "x" } });
    expect(r.status).toBe(400);
    expect(r.body).toEqual({ request_id: null, error: "fal_webhook must be an http or https URL" });
  });
});

describe("fal: the platform API (models and prices)", () => {
  it("looks a model up the way api.fal.ai/v1/models answers", async () => {
    const r = await jcall("/v1/models?endpoint_id=fal-ai/flux/dev");
    expect(r.status).toBe(200);
    expect(Object.keys(r.body).sort()).toEqual(["has_more", "models", "next_cursor"]);
    expect(r.body.has_more).toBe(false);
    expect(r.body.next_cursor).toBeNull();
    expect(r.body.models).toHaveLength(1);
    expect(r.body.models[0]).toMatchObject({
      endpoint_id: "fal-ai/flux/dev",
      metadata: { display_name: "FLUX.1 [dev]", category: "text-to-image", status: "active", kind: "inference", license_type: "commercial", group: { key: "flux-1" } },
      retires_at: null,
      replacement: null,
    });
    // the address the dashboard's "Try it" uses
    const tryIt = await fetch(`${base()}/v1/models`, { headers: { authorization: `Key ${key()}` } });
    expect(tryIt.status).toBe(200);
  });

  it("pages and searches the list", async () => {
    const first = await jcall("/v1/models?limit=2");
    expect(first.body.models).toHaveLength(2);
    expect(first.body.has_more).toBe(true);
    expect(first.body.next_cursor).toBe("Mg");
    const second = await jcall(`/v1/models?limit=2&cursor=${first.body.next_cursor}`);
    expect(second.body.models.map((m: any) => m.endpoint_id)).not.toContain(first.body.models[0].endpoint_id);
    const sam = await jcall("/v1/models?q=segment");
    expect(sam.body.models.map((m: any) => m.endpoint_id)).toEqual(expect.arrayContaining(["fal-ai/sam2/image", "fal-ai/sam-3/image"]));
    const cat = await jcall("/v1/models?category=text-to-image&limit=100");
    expect(cat.body.models.every((m: any) => m.metadata.category === "text-to-image")).toBe(true);
    // asked for by id, a model the list doesn't have is fal's 404 (also when only one of several is unknown)
    const none = await jcall("/v1/models?endpoint_id=nobody/nothing");
    expect(none.status).toBe(404);
    expect(none.body).toEqual({ error: { type: "not_found", message: "Endpoint(s) not found" } });
    expect((await jcall("/v1/models?endpoint_id=fal-ai/flux/dev,fal-ai/imagen4/preview")).status).toBe(404);
  });

  it("names and groups the models the way fal's own list does", async () => {
    const r = await jcall("/v1/models?limit=100");
    const by = Object.fromEntries(r.body.models.map((m: any) => [m.endpoint_id, m.metadata]));
    expect(by["fal-ai/fast-sdxl"]).toMatchObject({ display_name: "Stable Diffusion XL", group: { key: "stable-diffusion-xl", label: "Text to Image" } });
    expect(by["fal-ai/ideogram/v3"]).toMatchObject({ display_name: "Ideogram Text to Image", group: { key: "ideogram-v3", label: "Text to Image" } });
    expect(by["fal-ai/sam-3/image"]).toMatchObject({ display_name: "Segment Anything Model 3", group: { key: "sam3", label: "Image to Image" } });
    expect(by["fal-ai/bria/background/remove"]).toMatchObject({ display_name: "Bria RMBG 2.0", group: { key: "bria", label: "Remove Background" } });
    expect(by["fal-ai/nano-banana/edit"]).toMatchObject({ display_name: "Nano Banana", group: { key: "nano-banana", label: "Image Editing" } });
    expect(by["fal-ai/flux-pro/kontext"].group).toEqual({ key: "flux-pro-kontext", label: "Kontext [pro] -- Editing" });
    // Recraft V3 and the Clarity upscaler are in no group
    expect(by["fal-ai/recraft-v3"]).not.toHaveProperty("group");
    expect(by["fal-ai/clarity-upscaler"]).not.toHaveProperty("group");
    expect(by).not.toHaveProperty("fal-ai/imagen4/preview");
  });

  it("answers the model list and /v1/meta without a key, as fal does; prices still need one", async () => {
    const list = await jcall("/v1/models?endpoint_id=fal-ai/flux/dev", { key: null });
    expect(list.status).toBe(200);
    expect(list.body.models[0].endpoint_id).toBe("fal-ai/flux/dev");
    expect(list.body.models[0].metadata.is_favorited).toBeNull();
    const meta = await jcall("/v1/meta", { key: null });
    expect(meta.status).toBe(200);
    expect(meta.body).toEqual({ webhook_ip_ranges: ["127.0.0.1/32", "::1/128"] });
    expect((await jcall("/v1/meta")).status).toBe(200);
    // a key that is sent is still checked
    expect((await jcall("/v1/models", { key: "lk_secret_deadbeefdeadbeef" })).status).toBe(401);
    expect((await jcall("/v1/models/pricing?endpoint_id=fal-ai/flux/dev", { key: null })).status).toBe(401);
  });

  it("gives unit prices for one model, several (comma or repeated), and says what is missing", async () => {
    const one = await jcall("/v1/models/pricing?endpoint_id=fal-ai/flux/dev");
    expect(one.status).toBe(200);
    expect(one.body).toEqual({ prices: [{ endpoint_id: "fal-ai/flux/dev", unit_price: 0.025, unit: "megapixels", currency: "USD" }], next_cursor: null, has_more: false });
    const csv = await jcall("/v1/models/pricing?endpoint_id=fal-ai/flux/dev,fal-ai/flux/schnell");
    expect(csv.body.prices.map((p: any) => [p.endpoint_id, p.unit_price])).toEqual([["fal-ai/flux/dev", 0.025], ["fal-ai/flux/schnell", 0.003]]);
    const rep = await jcall("/v1/models/pricing?endpoint_id=fal-ai/flux-pro/v1.1&endpoint_id=fal-ai/nano-banana");
    expect(rep.body.prices.map((p: any) => p.unit_price)).toEqual([0.04, 0.0398]);
    // SAM 3 is billed per request
    const sam3 = await jcall("/v1/models/pricing?endpoint_id=fal-ai/sam-3/image");
    expect(sam3.body.prices).toEqual([{ endpoint_id: "fal-ai/sam-3/image", unit_price: 0.005, unit: "requests", currency: "USD" }]);
    const missing = await jcall("/v1/models/pricing");
    expect(missing.status).toBe(400);
    expect(missing.body.error.type).toBe("validation_error");
    // through the SDK's proxy mode the platform API is reached the same way
    const viaProxy = await jcall("/", { headers: { "x-fal-target-url": "https://api.fal.ai/v1/models/pricing?endpoint_id=fal-ai/flux/dev" } });
    expect(viaProxy.body.prices[0].unit_price).toBe(0.025);
    expect(sentences()).toContain("Looked up the price of fal-ai/flux/dev ($0.025 per megapixel)");
  });

  it("estimates what a number of calls would cost", async () => {
    const r = await jcall("/v1/models/pricing/estimate", { method: "POST", json: { estimate_type: "unit_price", endpoints: { "fal-ai/flux/dev": { unit_quantity: 40 }, "fal-ai/nano-banana": { unit_quantity: 10 } } } });
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ estimate_type: "unit_price", total_cost: 1.398, currency: "USD" });
    expect((await jcall("/v1/models/pricing/estimate", { method: "POST", json: {} })).status).toBe(400);
  });

  it("a platform route it doesn't have is 404 in the platform's shape, and flagged", async () => {
    const r = await jcall("/v1/models/usage");
    expect(r.status).toBe(404);
    expect(r.body).toEqual({ error: { type: "not_found", message: "Not found" } });
    expect(rows().find((x) => x.sentence.startsWith("Your app asked fal for something this fake doesn't have"))?.attention).toBe(true);
  });
});

describe("fal: Break things", () => {
  it("Errors answers the chosen status in fal's shape (and the SDK raises it)", async () => {
    srv.core.setBehavior(srv.sandbox.id, "fal", { mode: "errors", errorStatus: 500 });
    try {
      const r = await jcall("/fal-ai/flux/dev", { method: "POST", json: { prompt: "x" } });
      expect(r.status).toBe(500);
      expect(r.body).toEqual({ detail: expect.stringContaining("Break things") });
      const platformErr = await jcall("/v1/models");
      expect(platformErr.body).toEqual({ error: { type: "server_error", message: expect.stringContaining("Break things") } });
      const err = await proxied().run("fal-ai/flux/dev", { input: { prompt: "x" } }).catch((e) => e);
      expect(err).toBeInstanceOf(ApiError);
      expect(err.status).toBe(500);
      const row = rows().find((x) => x.status.text === "500")!;
      expect(row.attention).toBe(true);
      expect(row.detail.whyFailed?.linkLabel).toBe("Change in Break things");
      srv.core.setBehavior(srv.sandbox.id, "fal", { mode: "errors", errorStatus: 429 });
      const limited = await jcall("/fal-ai/flux/dev", { method: "POST", json: { prompt: "x" } });
      expect(limited.status).toBe(429);
    } finally {
      srv.core.setBehavior(srv.sandbox.id, "fal", { mode: "normal" });
    }
    expect((await jcall("/fal-ai/flux/dev", { method: "POST", json: { prompt: "x" } })).status).toBe(200);
  });

  it("Down drops the connection", async () => {
    srv.core.setBehavior(srv.sandbox.id, "fal", { mode: "down" });
    try {
      await expect(call("/fal-ai/flux/dev", { method: "POST", json: { prompt: "x" } })).rejects.toThrow();
    } finally {
      srv.core.setBehavior(srv.sandbox.id, "fal", { mode: "normal" });
    }
  });

  it("turned off, it says so in fal's shape", async () => {
    srv.core.store.setAppEnabled(srv.sandbox.id, "fal", false);
    try {
      const r = await jcall("/fal-ai/flux/dev", { method: "POST", json: { prompt: "x" } });
      expect(r.status).toBe(404);
      expect(r.body.detail).toMatch(/turned off/);
    } finally {
      srv.core.store.setAppEnabled(srv.sandbox.id, "fal", true);
    }
  });
});

describe("fal: starting data, settings and what is saved", () => {
  it("has nothing to seed: Busy spring week leaves it empty and working", async () => {
    const other = srv.core.createSandbox({ name: "spring" });
    srv.core.store.setAppEnabled(other.id, "fal", true);
    expect(srv.core.loadSeed(other.id, "busy-spring-week")).toBe(true);
    const def = srv.core.apps.get("fal")!;
    const cols = srv.core.withLk(other.id, "fal", (lk) => def.data!.collections(lk));
    expect(cols.map((c) => [c.id, c.records.length])).toEqual([["requests", 0], ["results", 0], ["uploads", 0]]);
    const r = await fetch(`${base()}/fal-ai/flux/schnell`, { method: "POST", headers: { authorization: `Key ${other.secretKey}`, "content-type": "application/json" }, body: JSON.stringify({ prompt: "x" }) });
    expect(r.status).toBe(200);
    // the first sandbox's requests are not in the other one's list
    const after = srv.core.withLk(other.id, "fal", (lk) => def.data!.collections(lk));
    expect(after[0]!.records).toHaveLength(1);
  });

  it("lists requests, results and uploads in the Saved data tab, and counts what the requests would cost", async () => {
    const def = srv.core.apps.get("fal")!;
    const cols = srv.core.withLk(srv.sandbox.id, "fal", (lk) => def.data!.collections(lk));
    const [requests, results, uploads] = cols;
    expect(requests!.records.length).toBeGreaterThan(5);
    const flux = requests!.records.find((r) => r.primary === "fal-ai/flux/dev" && r.secondary.startsWith("Roof of a grey"))!;
    expect(flux).toBeTruthy();
    expect(flux.meta).toMatch(/direct call.*done.*\$0\.05/);
    expect(flux.tone).toBe("ok");
    expect(requests!.records.some((r) => r.tone === "error" && r.meta.includes("input turned down"))).toBe(true);
    expect(results!.records.some((r) => r.primary.includes("/fal/files/main/g-") && r.secondary.includes("seed 7"))).toBe(true);
    expect(uploads!.records.some((r) => r.primary === "roof.png")).toBe(true);
    const spent = srv.core.withLk(srv.sandbox.id, "fal", (lk) => lk.state.spent as number);
    expect(spent).toBeGreaterThan(0.1);
  });

  it("the delay setting holds a direct call back too", async () => {
    setDelay(250);
    const t = Date.now();
    const r = await jcall("/fal-ai/flux/schnell", { method: "POST", json: { prompt: "slow call" } });
    expect(Date.now() - t).toBeGreaterThanOrEqual(240);
    expect(r.status).toBe(200);
  });
});

describe("fal: the key never shows up", () => {
  it("is absent from logged bodies, state, answers, file addresses and webhook payloads", async () => {
    const rx = await receiver();
    try {
      await jcall(`/queue/fal-ai/flux/dev?fal_webhook=${encodeURIComponent(`${rx.url}/k`)}`, { method: "POST", json: { prompt: `my key is ${key()}` } });
      await waitFor(() => rx.hits[0]);
      expect(rx.hits[0]!.body).not.toContain(key());
    } finally {
      await rx.close();
    }
    const all = JSON.stringify(rows());
    expect(all).not.toContain(key());
    const row = rows().find((r) => r.method === "POST" && r.path.startsWith("/queue/fal-ai/flux/dev?fal_webhook"))!;
    expect(row.detail.sent).not.toContain(key());
    const stored = JSON.stringify(srv.core.store.loadDoc(srv.sandbox.id, "fal"));
    expect(stored).not.toContain(key());
    expect(stored).not.toContain(srv.sandbox.publicKey);
    expect(stored).not.toContain("authorization");
    const models = await jcall("/v1/models");
    expect(JSON.stringify(models.body)).not.toContain(key());
  });
});

describe("fal: odd names", () => {
  it("an upload or file id like __proto__ is just unknown", async () => {
    const put = await fetch(`${base()}/storage/upload/main/__proto__`, { method: "PUT", body: "x" });
    expect(put.status).toBe(404);
    const get = await fetch(`${base()}/files/main/__proto__.png`);
    expect(get.status).toBe(404);
    expect(({} as any).size).toBeUndefined();
  });
});
