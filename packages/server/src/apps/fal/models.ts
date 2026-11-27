/**
 * The models this fake knows, what each one needs and costs, and the answer it makes up. A model Lookalyke has never
 * heard of still answers, in a generic { output, seed, timings } shape. Answers are deterministic: the same input
 * always gives the same seed, the same pictures and the same price.
 */
import { createHash } from "node:crypto";
import type { Lk } from "../../define-app.js";
import { fileNameFor, mimeOf, parseFileName, renderImage, type ImageSpec } from "./images.js";

export type Family = "text-to-image" | "image-to-image" | "segment" | "single-image" | "generic";

/**
 * How the model's answer is laid out, as fal's own schemas have it. Each model publishes one at
 * https://fal.ai/api/openapi/queue/openapi.json?endpoint_id=<id>; the table below was checked against them on 2026-11-27.
 */
export type Shape =
  | "uso" // { images, timings, seed, has_nsfw_concepts, prompt }   FLUX, fast-sdxl
  | "images-seed" // { images, seed }                               Ideogram
  | "images" // { images }                                          Recraft
  | "nano" // { description, images }                                Nano Banana
  | "upscale" // { image, seed, timings }                            Clarity upscaler
  | "image" // { image }                                            SAM 2, Bria background removal
  | "sam3"; // { image, masks, metadata, scores, boxes }            SAM 3

export type OutputFormat = "jpeg" | "png" | "webp";

export interface ModelInfo {
  id: string;
  name: string;
  category: string;
  description: string;
  family: Family;
  /** Price per `unit`, in US dollars. */
  price: number;
  unit: "megapixels" | "images" | "requests";
  /** Fields the input must carry. */
  required: string[];
  /** The picture size when the input names none. */
  size: [number, number];
  /** The most `num_images` may ask for; 0 for a model whose input has no `num_images` (it makes one picture). */
  maxImages: number;
  /** About how long the real model takes for one picture, in seconds. */
  seconds: number;
  /** The picture format when the input names none. */
  format: "jpeg" | "png";
  /** What `output_format` may be (jpeg or png when not given here). */
  formats?: OutputFormat[];
  /** The group fal's model list files it under; some models have none. */
  group?: { key: string; label: string };
  shape: Shape;
}

const WITH_WEBP: OutputFormat[] = ["jpeg", "png", "webp"];
/** SAM 3's `max_masks` is 1 to 32 (3 when not given). */
export const SAM3_MAX_MASKS = 32;

const t2i = (id: string, name: string, price: number, unit: ModelInfo["unit"], seconds: number, group: ModelInfo["group"] | undefined, description: string, o: Partial<ModelInfo> = {}): ModelInfo => ({
  id,
  name,
  category: "text-to-image",
  description,
  family: "text-to-image",
  price,
  unit,
  required: ["prompt"],
  size: [1024, 768],
  maxImages: 4,
  seconds,
  format: "jpeg",
  ...(group ? { group } : {}),
  shape: "uso",
  ...o,
});

/**
 * Names, groups and categories are what GET api.fal.ai/v1/models answers for each id; prices are each model page's
 * (flux/dev $0.025 per megapixel, Nano Banana $0.0398 per image, SAM 3 $0.005 per request, ...). fal bills Stable
 * Diffusion XL and SAM 2 per compute second at a rate its pages round to $0, so the two figures here are stand-ins.
 */
export const MODELS: ModelInfo[] = [
  t2i("fal-ai/flux/dev", "FLUX.1 [dev]", 0.025, "megapixels", 1.8, { key: "flux-1", label: "Text to Image [dev]" }, "FLUX.1 [dev] is a 12 billion parameter flow transformer that generates high-quality images from text."),
  t2i("fal-ai/flux/schnell", "FLUX.1 [schnell]", 0.003, "megapixels", 0.5, { key: "flux-1", label: "Text to Image [schnell]" }, "FLUX.1 [schnell] is a fast 12 billion parameter flow transformer that generates images from text in 1 to 4 steps."),
  t2i("fal-ai/flux-pro/v1.1", "FLUX1.1 [pro]", 0.04, "megapixels", 3, { key: "flux-pro", label: "FLUX 1.1 [pro]" }, "FLUX1.1 [pro] is an enhanced version of FLUX.1 [pro] with improved image generation."),
  t2i("fal-ai/flux-pro/v1.1-ultra", "FLUX1.1 [pro] ultra", 0.06, "images", 5, { key: "flux-pro", label: "FLUX 1.1 [pro] (ultra)" }, "FLUX1.1 [pro] ultra generates images at up to 2K resolution, with an aspect ratio of your choice.", { size: [1024, 576], maxImages: 4 }),
  t2i("fal-ai/flux-lora", "FLUX.1 [dev] with LoRAs", 0.035, "megapixels", 2.5, { key: "flux-lora", label: "Text to Image" }, "Super fast endpoint for the FLUX.1 [dev] model with LoRA support."),
  // Stable Diffusion XL: up to 8 pictures, square_hd when no size is given.
  t2i("fal-ai/fast-sdxl", "Stable Diffusion XL", 0.0025, "megapixels", 1.2, { key: "stable-diffusion-xl", label: "Text to Image" }, "Run SDXL at the speed of light.", { size: [1024, 1024], maxImages: 8 }),
  // Recraft V3 has no num_images and answers { images } alone.
  t2i("fal-ai/recraft-v3", "Recraft V3", 0.04, "images", 6, undefined, "Recraft V3 creates images, documents and brand-style art.", { size: [1024, 1024], maxImages: 0, shape: "images" }),
  t2i("fal-ai/ideogram/v3", "Ideogram Text to Image", 0.06, "images", 6, { key: "ideogram-v3", label: "Text to Image" }, "Generate high-quality images, posters, and logos with Ideogram V3.", { size: [1024, 1024], maxImages: 8, shape: "images-seed" }),
  t2i("fal-ai/nano-banana", "Nano Banana", 0.0398, "images", 4, { key: "nano-banana", label: "Text to Image" }, "Google's famous original image generation and editing model.", { size: [1024, 1024], format: "png", formats: WITH_WEBP, shape: "nano" }),
  {
    id: "fal-ai/nano-banana/edit",
    name: "Nano Banana",
    category: "image-to-image",
    description: "Google's famous original image generation and editing model.",
    family: "image-to-image",
    price: 0.0398,
    unit: "images",
    required: ["prompt", "image_urls"],
    size: [1024, 1024],
    maxImages: 4,
    seconds: 5,
    format: "png",
    formats: WITH_WEBP,
    group: { key: "nano-banana", label: "Image Editing" },
    shape: "nano",
  },
  {
    id: "fal-ai/flux-pro/kontext",
    name: "FLUX.1 Kontext [pro]",
    category: "image-to-image",
    description: "Edit an image with a text instruction while keeping the rest of it.",
    family: "image-to-image",
    price: 0.04,
    unit: "images",
    required: ["prompt", "image_url"],
    size: [1024, 1024],
    maxImages: 4,
    seconds: 4,
    format: "jpeg",
    group: { key: "flux-pro-kontext", label: "Kontext [pro] -- Editing" },
    shape: "uso",
  },
  {
    id: "fal-ai/sam2/image",
    name: "Segment Anything Model 2",
    category: "image-to-image",
    description: "SAM 2 is a model for segmenting images, finding the outline of what you point at.",
    family: "segment",
    price: 0.005,
    unit: "images",
    required: ["image_url"],
    size: [1024, 768],
    maxImages: 1,
    seconds: 1.1,
    format: "png",
    formats: WITH_WEBP,
    group: { key: "sam2", label: "Image to Image" },
    shape: "image",
  },
  {
    id: "fal-ai/sam-3/image",
    name: "Segment Anything Model 3",
    category: "image-to-image",
    description: "SAM 3 segments a photo: it finds and outlines every object a text prompt describes.",
    family: "segment",
    price: 0.005,
    unit: "requests",
    required: ["image_url"],
    size: [1024, 768],
    maxImages: 1,
    seconds: 1.4,
    format: "png",
    formats: WITH_WEBP,
    group: { key: "sam3", label: "Image to Image" },
    shape: "sam3",
  },
  {
    id: "fal-ai/bria/background/remove",
    name: "Bria RMBG 2.0",
    category: "image-to-image",
    description: "Remove the background of a picture.",
    family: "single-image",
    price: 0.018,
    unit: "images",
    required: ["image_url"],
    size: [1024, 1024],
    maxImages: 1,
    seconds: 1,
    format: "png",
    group: { key: "bria", label: "Remove Background" },
    shape: "image",
  },
  {
    id: "fal-ai/clarity-upscaler",
    name: "Clarity Upscaler",
    category: "image-to-image",
    description: "Upscale a picture and add detail.",
    family: "single-image",
    price: 0.03,
    unit: "megapixels",
    required: ["image_url"],
    size: [2048, 1536],
    maxImages: 1,
    seconds: 8,
    format: "png",
    shape: "upscale",
  },
];

/** The model for an endpoint id, or a stand-in: anything that looks like Segment Anything is treated as that, the rest answers generically. */
export function modelFor(endpoint: string): { info: ModelInfo | null; family: Family } {
  const info = MODELS.find((m) => m.id === endpoint) ?? MODELS.find((m) => endpoint.startsWith(`${m.id}/`));
  if (info) return { info, family: info.family };
  if (/(^|\/)sam[-\d]/.test(endpoint)) return { info: null, family: "segment" };
  return { info: null, family: "generic" };
}

/* ---------- the price ---------- */

/** "$0.025", "$0.04", "$0.003": two decimals at least, more when the amount is small. */
export function usd(n: number): string {
  const s = n.toFixed(4).replace(/0+$/, "");
  const [whole, frac = ""] = s.split(".");
  return `$${whole}.${frac.padEnd(2, "0")}`;
}

export const unitLabel = (unit: ModelInfo["unit"]) => (unit === "megapixels" ? "per megapixel" : unit === "images" ? "per image" : "per request");

/** What a run costs: per megapixel is rounded up to the next whole megapixel for each picture, as fal bills it. */
export function costOf(info: ModelInfo | null, pictures: Array<[number, number]>): number | null {
  if (!info) return null;
  if (info.unit === "megapixels") return round(pictures.reduce((sum, [w, h]) => sum + Math.max(1, Math.ceil((w * h) / MEGAPIXEL)) * info.price, 0));
  if (info.unit === "images") return round(pictures.length * info.price);
  return info.price;
}
const round = (n: number) => Math.round(n * 1e6) / 1e6;
/** A "megapixel" at fal: 1024 x 1024, so a 1024 x 1024 picture is exactly one. */
const MEGAPIXEL = 1024 * 1024;

/* ---------- reading the input ---------- */

export interface FieldError {
  loc: Array<string | number>;
  msg: string;
  type: string;
  ctx?: Record<string, unknown>;
}

export const SIZE_PRESETS: Record<string, [number, number]> = {
  square_hd: [1024, 1024],
  square: [512, 512],
  portrait_4_3: [768, 1024],
  portrait_16_9: [576, 1024],
  landscape_4_3: [1024, 768],
  landscape_16_9: [1024, 576],
};

const missing = (field: string): FieldError => ({ loc: ["body", field], msg: "Field required", type: "missing" });
const isInt = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v);

/** Everything wrong with the input, in the 422 shape the real service uses (a list of { loc, msg, type }). */
export function checkInput(info: ModelInfo | null, family: Family, input: unknown): FieldError[] {
  if (!input || typeof input !== "object" || Array.isArray(input)) return [{ loc: ["body"], msg: "Input should be a valid dictionary or object to extract fields from", type: "model_attributes_type" }];
  // A model Lookalyke has never heard of takes whatever it is sent.
  if (family === "generic") return [];
  const b = input as Record<string, unknown>;
  const errors: FieldError[] = [];
  for (const f of info?.required ?? (family === "segment" ? ["image_url"] : [])) {
    if (b[f] === undefined || b[f] === null) errors.push(missing(f));
  }
  for (const f of ["prompt", "image_url", "text_prompt", "negative_prompt"]) {
    if (b[f] !== undefined && b[f] !== null && typeof b[f] !== "string") errors.push({ loc: ["body", f], msg: "Input should be a valid string", type: "string_type" });
  }
  if (b.image_urls !== undefined && (!Array.isArray(b.image_urls) || b.image_urls.some((u) => typeof u !== "string"))) errors.push({ loc: ["body", "image_urls"], msg: "Input should be a valid list of strings", type: "list_type" });
  if (b.image_urls !== undefined && Array.isArray(b.image_urls) && !b.image_urls.length) errors.push({ loc: ["body", "image_urls"], msg: "List should have at least 1 item after validation, not 0", type: "too_short", ctx: { field_type: "List", min_length: 1, actual_length: 0 } });
  if (family === "text-to-image" || family === "image-to-image") {
    const max = info?.maxImages ?? 4;
    // A model whose input has no num_images (max 0) doesn't look at it.
    if (max > 0 && b.num_images !== undefined) {
      if (!isInt(b.num_images)) errors.push({ loc: ["body", "num_images"], msg: "Input should be a valid integer", type: "int_type" });
      else if (b.num_images < 1) errors.push({ loc: ["body", "num_images"], msg: "Input should be greater than or equal to 1", type: "greater_than_equal", ctx: { ge: 1 } });
      else if (b.num_images > max) errors.push({ loc: ["body", "num_images"], msg: `Input should be less than or equal to ${max}`, type: "less_than_equal", ctx: { le: max } });
    }
    const size = b.image_size;
    if (size !== undefined && size !== null) {
      if (typeof size === "string") {
        if (!(size in SIZE_PRESETS)) errors.push({ loc: ["body", "image_size"], msg: `Input should be ${Object.keys(SIZE_PRESETS).map((k) => `'${k}'`).join(", ")}`, type: "enum" });
      } else if (typeof size === "object" && !Array.isArray(size)) {
        const { width, height } = size as Record<string, unknown>;
        for (const [k, v] of [["width", width], ["height", height]] as const) {
          // fal's ImageSize: width and height are integers above 0 and at most 14142.
          if (!isInt(v)) errors.push({ loc: ["body", "image_size", k], msg: v === undefined ? "Field required" : "Input should be a valid integer", type: v === undefined ? "missing" : "int_type" });
          else if (v <= 0) errors.push({ loc: ["body", "image_size", k], msg: "Input should be greater than 0", type: "greater_than", ctx: { gt: 0 } });
          else if (v > 14142) errors.push({ loc: ["body", "image_size", k], msg: "Input should be less than or equal to 14142", type: "less_than_equal", ctx: { le: 14142 } });
        }
      } else errors.push({ loc: ["body", "image_size"], msg: "Input should be a valid string or an object with width and height", type: "model_attributes_type" });
    }
  }
  if (family !== "single-image") {
    // Nano Banana and Segment Anything take webp as well; the FLUX models take jpeg or png.
    const formats: OutputFormat[] = info?.formats ?? (family === "segment" ? WITH_WEBP : ["jpeg", "png"]);
    if (b.output_format !== undefined && !formats.includes(b.output_format as OutputFormat)) {
      const quoted = formats.map((f) => `'${f}'`);
      errors.push({ loc: ["body", "output_format"], msg: `Input should be ${quoted.slice(0, -1).join(", ")} or ${quoted.at(-1)}`, type: "enum", ctx: { expected: `${quoted.slice(0, -1).join(", ")} or ${quoted.at(-1)}` } });
    }
  }
  if (family === "segment" && (info?.shape ?? "sam3") === "sam3" && b.max_masks !== undefined) {
    // fal's schema for SAM 3: max_masks is an integer from 1 to 32.
    if (!isInt(b.max_masks)) errors.push({ loc: ["body", "max_masks"], msg: "Input should be a valid integer", type: "int_type" });
    else if (b.max_masks < 1) errors.push({ loc: ["body", "max_masks"], msg: "Input should be greater than or equal to 1", type: "greater_than_equal", ctx: { ge: 1 } });
    else if (b.max_masks > SAM3_MAX_MASKS) errors.push({ loc: ["body", "max_masks"], msg: `Input should be less than or equal to ${SAM3_MAX_MASKS}`, type: "less_than_equal", ctx: { le: SAM3_MAX_MASKS } });
  }
  if (b.seed !== undefined && b.seed !== null && !isInt(b.seed)) errors.push({ loc: ["body", "seed"], msg: "Input should be a valid integer", type: "int_type" });
  return errors;
}

/** The sandbox's own keys, if an app put them in a prompt, are never kept or sent back. */
export const scrub = (lk: Lk<any>, text: string) => text.split(lk.sandbox.secretKey).join("\u2022\u2022\u2022\u2022").split(lk.sandbox.publicKey).join("\u2022\u2022\u2022\u2022");

/** A short line about the input for the saved data and Activity: the prompt, or the photo it was given. */
export function summarize(input: unknown): string {
  if (!input || typeof input !== "object") return "";
  const b = input as Record<string, unknown>;
  const text = [b.prompt, b.text_prompt].find((v) => typeof v === "string" && v.trim()) as string | undefined;
  if (text) return text.replace(/\s+/g, " ").trim().slice(0, 140);
  const url = typeof b.image_url === "string" ? b.image_url : Array.isArray(b.image_urls) && typeof b.image_urls[0] === "string" ? (b.image_urls[0] as string) : "";
  if (url.startsWith("data:")) return "a photo sent inline";
  return url ? url.replace(/^https?:\/\//, "").slice(0, 120) : "";
}

/* ---------- the answer ---------- */

export interface RunResult {
  output: Record<string, unknown>;
  /** Pictures made, as [width, height]. */
  pictures: Array<[number, number]>;
  cost: number | null;
  seconds: number;
  seed: number;
}

const hash32 = (s: string) => createHash("sha256").update(s).digest().readUInt32BE(0);

/** The picture size the input asks for: image_size, an aspect_ratio ("16:9"), or the model's own. */
function sizeFor(info: ModelInfo | null, family: Family, b: Record<string, unknown>): [number, number] {
  const size = b.image_size;
  if (typeof size === "string" && size in SIZE_PRESETS) return SIZE_PRESETS[size]!;
  if (size && typeof size === "object") {
    const { width, height } = size as { width?: number; height?: number };
    if (isInt(width) && isInt(height)) return [width, height];
  }
  const ar = typeof b.aspect_ratio === "string" ? /^(\d+):(\d+)$/.exec(b.aspect_ratio) : null;
  if (ar && Number(ar[1]) > 0 && Number(ar[2]) > 0) {
    const [aw, ah] = [Number(ar[1]), Number(ar[2])];
    const long = Math.max(...(info?.size ?? [1024, 1024]));
    return aw >= ah ? [long, Math.round((long * ah) / aw)] : [Math.round((long * aw) / ah), long];
  }
  return info?.size ?? (family === "segment" ? [1024, 768] : [1024, 1024]);
}

/** Make up the model's answer. The input has already passed `checkInput`. */
export function runModel(lk: Lk<any>, endpoint: string, input: Record<string, unknown>): RunResult {
  const { info, family } = modelFor(endpoint);
  const seed = isInt(input.seed) ? input.seed : hash32(`${endpoint}\n${JSON.stringify(input)}`);
  const prompt = typeof input.prompt === "string" ? scrub(lk, input.prompt) : undefined;
  const n = (family === "text-to-image" || family === "image-to-image") && (info?.maxImages ?? 4) > 0 && isInt(input.num_images) ? input.num_images : 1;
  const jitter = 0.8 + ((seed >>> 0) % 40) / 100;
  const seconds = Math.round((info?.seconds ?? 1) * jitter * Math.max(1, n) * 1000) / 1000;
  const timings = { inference: seconds };

  if (family === "generic") {
    return { output: { output: `Lookalyke made this up for ${endpoint}${prompt ? `: ${prompt.slice(0, 100)}` : ""}`, seed, timings }, pictures: [], cost: costOf(info, []), seconds, seed };
  }

  const [w, h] = sizeFor(info, family, input);
  // webp is accepted where fal accepts it, but Lookalyke draws no WebP: such a picture is answered as a PNG.
  const format = input.output_format === "webp" ? "png" : input.output_format === "png" || input.output_format === "jpeg" ? input.output_format : (info?.format ?? "jpeg");
  const ext: ImageSpec["ext"] = format === "png" ? "png" : "jpg";
  const shape: Shape = info?.shape ?? (family === "segment" ? "sam3" : "uso");
  /** A file the way fal lists one: address, type, name, size and (for pictures) width and height. */
  const file = (kind: ImageSpec["kind"], i: number) => {
    const spec: ImageSpec = { kind, w, h, seed: seed + i, ext: kind === "m" ? "png" : ext };
    const name = fileNameFor(spec, `${endpoint}:${i}`);
    return { url: `${lk.appUrl}/files/${lk.sandbox.id}/${name}`, content_type: mimeOf(spec.ext), file_name: name, file_size: Math.round(w * h * 0.12), width: w, height: h };
  };
  const plain = (f: ReturnType<typeof file>) => ({ url: f.url, width: f.width, height: f.height, content_type: f.content_type });
  const picture: [number, number] = [w, h];
  const done = (output: Record<string, unknown>, pictures: Array<[number, number]>): RunResult => ({ output, pictures, cost: costOf(info, pictures), seconds, seed });
  const many = Array.from({ length: n }, (_, i) => file("g", i));
  const pics = many.map(() => picture);

  switch (shape) {
    case "uso":
      return done({ images: many.map(plain), timings, seed, has_nsfw_concepts: many.map(() => false), prompt: prompt ?? "" }, pics);
    case "images-seed":
      return done({ images: many, seed }, pics);
    case "images":
      return done({ images: many }, pics);
    case "nano":
      return done({ description: "", images: many }, pics);
    case "upscale":
      return done({ image: file("g", 0), seed, timings }, [picture]);
    case "image":
      // Segment Anything 2 answers its mask as { image }, and nothing else.
      return done({ image: file(family === "segment" ? "m" : "g", 0) }, [picture]);
    case "sam3": {
      // As many masks as max_masks asks for (1 to 32, checked in checkInput; 3 when not given), or one.
      const count = input.return_multiple_masks === true ? (isInt(input.max_masks) ? input.max_masks : 3) : 1;
      const masks = Array.from({ length: count }, (_, i) => file("m", i));
      const scores = masks.map((_, i) => Math.max(0.05, Math.round((0.97 - i * 0.03) * 1000) / 1000));
      const boxes = masks.map((_, i) => [Math.round((0.5 - (i % 8) * 0.05) * 1000) / 1000, 0.5, 0.3, 0.25]);
      const out: Record<string, unknown> = { image: masks[0], masks, metadata: masks.map((_, i) => ({ index: i, score: scores[i], box: boxes[i] })) };
      if (input.include_scores === true) out.scores = scores;
      if (input.include_boxes === true) out.boxes = boxes;
      return done(out, [picture]);
    }
  }
}

/**
 * With `sync_mode: true` fal answers pictures as data URIs instead of CDN addresses. Pictures Lookalyke made are
 * drawn from their address, so the same swap is done here, on the way out (the saved answer keeps the short address).
 */
export function inlineFiles(lk: Lk<any>, value: unknown): unknown {
  if (Array.isArray(value)) return value.map((v) => inlineFiles(lk, v));
  if (value && typeof value === "object") {
    const o = value as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(o)) {
      if (k === "url" && typeof v === "string" && v.startsWith(`${lk.appUrl}/files/`)) {
        const spec = parseFileName(decodeURIComponent(v.slice(v.lastIndexOf("/") + 1)));
        out[k] = spec ? `data:${spec.kind === "m" ? "image/png" : mimeOf(spec.ext)};base64,${renderImage(spec).toString("base64")}` : v;
      } else out[k] = inlineFiles(lk, v);
    }
    return out;
  }
  return value;
}

/* ---------- plain English ---------- */

const trim = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}\u2026` : s);

/** "Made 2 images with fal-ai/flux/dev", "Traced the roof on a photo with fal-ai/sam-3/image". */
export function describeRun(endpoint: string, input: unknown, result: RunResult | null, queued = false): { sentence: string; title: string } {
  const { family } = modelFor(endpoint);
  const b = (input && typeof input === "object" ? input : {}) as Record<string, unknown>;
  const n = result?.pictures.length ?? (isInt(b.num_images) ? b.num_images : 1);
  const price = result?.cost != null ? ` (about ${usd(result.cost)})` : "";
  const prompt = typeof b.prompt === "string" ? b.prompt : typeof b.text_prompt === "string" ? b.text_prompt : "";
  const what = prompt && prompt.length <= 40 ? `the ${prompt.replace(/^(a|an|the)\s+/i, "")}` : "the outline";
  switch (family) {
    case "text-to-image":
      return { sentence: queued ? `Queued ${n === 1 ? "an image" : `${n} images`} on ${endpoint}${price}` : `Made ${n} image${n === 1 ? "" : "s"} with ${endpoint}${price}`, title: queued ? "Queue an image" : "Make an image" };
    case "image-to-image":
      return { sentence: `${queued ? `Queued an edit of ${n === 1 ? "a photo" : `${n} photos`} on` : `Edited ${n === 1 ? "a photo" : `${n} photos`} with`} ${endpoint}${price}`, title: queued ? "Queue a photo edit" : "Edit a photo" };
    case "segment":
      return { sentence: `${queued ? `Queued a trace of ${what} on` : `Traced ${what} on a photo with`} ${endpoint}${price}`, title: queued ? "Queue a trace" : "Trace on a photo" };
    case "single-image":
      return { sentence: `${queued ? "Queued a photo clean-up on" : "Cleaned up a photo with"} ${endpoint}${price}`, title: queued ? "Queue a photo job" : "Clean up a photo" };
    default:
      return { sentence: `${queued ? "Queued a job on" : "Ran"} ${endpoint}${prompt ? ` (${trim(prompt, 40)})` : ""}${price}`, title: queued ? "Queue a fal job" : "Run a fal model" };
  }
}
