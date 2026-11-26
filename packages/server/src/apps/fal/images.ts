/**
 * The pictures fal's models "make": small, real, deterministic images (a PNG or a JPEG) with the size the answer
 * claims, so an app that downloads one gets something it can decode. The picture is worked out from its own file
 * name (kind, size, seed), so nothing is stored.
 *
 *   g-1024x768-3f9a1c-a1b2.jpg   a soft diagonal gradient (a generated picture)
 *   m-1024x768-3f9a1c-a1b2.png   a white shape on black (a segmentation mask)
 *
 * Pictures wider or taller than 2048 pixels are drawn smaller (same proportions) to keep answers quick.
 */
import { createHash } from "node:crypto";
import zlib from "node:zlib";

export interface ImageSpec {
  kind: "g" | "m";
  w: number;
  h: number;
  seed: number;
  ext: "png" | "jpg";
}

const MAX_SIDE = 2048;

export const mimeOf = (ext: string) => (ext === "jpg" || ext === "jpeg" ? "image/jpeg" : ext === "png" ? "image/png" : "application/octet-stream");

/** The file name for a picture. `salt` keeps two pictures of the same size and seed apart. */
export function fileNameFor(spec: ImageSpec, salt: string): string {
  const tag = createHash("sha256").update(salt).digest("hex").slice(0, 4);
  return `${spec.kind}-${spec.w}x${spec.h}-${Math.abs(Math.trunc(spec.seed)).toString(36)}-${tag}.${spec.ext}`;
}

export function parseFileName(name: string): ImageSpec | null {
  const m = /^([gm])-(\d{1,5})x(\d{1,5})-([0-9a-z]{1,12})-[0-9a-f]{4}\.(png|jpg)$/.exec(name);
  if (!m) return null;
  const w = Number(m[2]);
  const h = Number(m[3]);
  const seed = parseInt(m[4]!, 36);
  return w > 0 && h > 0 && Number.isFinite(seed) ? { kind: m[1] as "g" | "m", w, h, seed, ext: m[5] as "png" | "jpg" } : null;
}

/* ---------- colour ---------- */

const hsl = (h: number, s: number, l: number): [number, number, number] => {
  const a = s * Math.min(l, 1 - l);
  const f = (n: number) => {
    const k = (n + h / 30) % 12;
    return Math.round(255 * (l - a * Math.max(-1, Math.min(k - 3, 9 - k, 1))));
  };
  return [f(0), f(8), f(4)];
};

/** Two colours from the seed: a light one for the top left and a deeper one for the bottom right. */
function palette(seed: number): { from: [number, number, number]; to: [number, number, number] } {
  const h1 = seed % 360;
  const h2 = (h1 + 35 + (Math.floor(seed / 7) % 70)) % 360;
  return { from: hsl(h1, 0.55, 0.68), to: hsl(h2, 0.6, 0.36) };
}

const lerp = (a: [number, number, number], b: [number, number, number], t: number): [number, number, number] => [Math.round(a[0] + (b[0] - a[0]) * t), Math.round(a[1] + (b[1] - a[1]) * t), Math.round(a[2] + (b[2] - a[2]) * t)];

/** Where the white shape of a mask sits, from the seed (fractions of the picture). */
function maskShape(seed: number) {
  const r = (n: number) => ((Math.floor(seed / (n + 1)) * 2654435761) % 1000) / 1000;
  return { cx: 0.3 + 0.4 * r(1), cy: 0.3 + 0.4 * r(2), rx: 0.12 + 0.18 * r(3), ry: 0.1 + 0.18 * r(4) };
}

/* ---------- PNG ---------- */

function chunk(type: string, data: Buffer): Buffer {
  const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(zlib.crc32(body) >>> 0);
  return Buffer.concat([len, body, crc]);
}

/** An 8-bit palette PNG: `pixel(x, y)` gives each pixel's palette entry. */
function png(w: number, h: number, pal: Buffer, row: (y: number, out: Buffer, offset: number) => void): Buffer {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 3; // palette
  const raw = Buffer.alloc((w + 1) * h);
  for (let y = 0; y < h; y++) {
    const o = y * (w + 1);
    raw[o] = 0; // no filter
    row(y, raw, o + 1);
  }
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", ihdr), chunk("PLTE", pal), chunk("IDAT", zlib.deflateSync(raw, { level: 6 })), chunk("IEND", Buffer.alloc(0))]);
}

function gradientPng(w: number, h: number, seed: number): Buffer {
  const { from, to } = palette(seed);
  const pal = Buffer.alloc(256 * 3);
  for (let i = 0; i < 256; i++) {
    const c = lerp(from, to, i / 255);
    pal[i * 3] = c[0];
    pal[i * 3 + 1] = c[1];
    pal[i * 3 + 2] = c[2];
  }
  const invW = 1 / w;
  return png(w, h, pal, (y, out, o) => {
    const yy = y / h;
    for (let x = 0; x < w; x++) out[o + x] = Math.min(255, ((x * invW + yy) * 127.5) | 0);
  });
}

function maskPng(w: number, h: number, seed: number): Buffer {
  const { cx, cy, rx, ry } = maskShape(seed);
  const pal = Buffer.from([0, 0, 0, 255, 255, 255]);
  return png(w, h, pal, (y, out, o) => {
    const dy = (y / h - cy) / ry;
    for (let x = 0; x < w; x++) {
      const dx = (x / w - cx) / rx;
      out[o + x] = dx * dx + dy * dy <= 1 ? 1 : 0;
    }
  });
}

/* ---------- JPEG (every 8x8 block one flat colour: valid baseline JPEG, tiny to write) ---------- */

const DC_COUNTS = [0, 1, 5, 1, 1, 1, 1, 1, 1, 0, 0, 0, 0, 0, 0, 0];
const DC_SYMBOLS = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11];
// AC: the only symbol ever written is "end of block" (0x00), given the 1-bit code 0.
const AC_COUNTS = [1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0];
const AC_SYMBOLS = [0];

function codesOf(counts: number[], symbols: number[]): Map<number, { code: number; len: number }> {
  const out = new Map<number, { code: number; len: number }>();
  let code = 0;
  let k = 0;
  for (let len = 1; len <= 16; len++) {
    for (let i = 0; i < counts[len - 1]!; i++) out.set(symbols[k++]!, { code: code++, len });
    code <<= 1;
  }
  return out;
}

const DC_CODES = codesOf(DC_COUNTS, DC_SYMBOLS);

function segment(marker: number, body: Buffer): Buffer {
  const head = Buffer.alloc(4);
  head[0] = 0xff;
  head[1] = marker;
  head.writeUInt16BE(body.length + 2, 2);
  return Buffer.concat([head, body]);
}

function jpeg(w: number, h: number, color: (x: number, y: number) => [number, number, number]): Buffer {
  const bytes: number[] = [];
  let acc = 0;
  let nbits = 0;
  const put = (bits: number, len: number) => {
    for (let i = len - 1; i >= 0; i--) {
      acc = (acc << 1) | ((bits >> i) & 1);
      if (++nbits === 8) {
        bytes.push(acc);
        if (acc === 0xff) bytes.push(0);
        acc = 0;
        nbits = 0;
      }
    }
  };
  const bw = Math.ceil(w / 8);
  const bh = Math.ceil(h / 8);
  const prev = [0, 0, 0];
  for (let by = 0; by < bh; by++) {
    for (let bx = 0; bx < bw; bx++) {
      const [r, g, b] = color(Math.min(w - 1, bx * 8 + 4), Math.min(h - 1, by * 8 + 4));
      const ycc = [0.299 * r + 0.587 * g + 0.114 * b, 128 - 0.168736 * r - 0.331264 * g + 0.5 * b, 128 + 0.5 * r - 0.418688 * g - 0.081312 * b];
      for (let c = 0; c < 3; c++) {
        const v = Math.max(-128, Math.min(127, Math.round(ycc[c]! - 128)));
        const diff = v - prev[c]!;
        prev[c] = v;
        let n = 0;
        for (let a = Math.abs(diff); a; a >>= 1) n++;
        const dc = DC_CODES.get(n)!;
        put(dc.code, dc.len);
        if (n) put(diff >= 0 ? diff : diff + (1 << n) - 1, n);
        put(0, 1); // end of block
      }
    }
  }
  while (nbits !== 0) put(1, 1);

  const dqt = Buffer.concat([Buffer.from([0]), Buffer.alloc(64, 8)]);
  const sof = Buffer.alloc(15);
  sof[0] = 8;
  sof.writeUInt16BE(h, 1);
  sof.writeUInt16BE(w, 3);
  sof[5] = 3;
  [1, 2, 3].forEach((id, i) => {
    sof[6 + i * 3] = id;
    sof[7 + i * 3] = 0x11;
    sof[8 + i * 3] = 0;
  });
  const dht = (cls: number, counts: number[], symbols: number[]) => segment(0xc4, Buffer.concat([Buffer.from([cls]), Buffer.from(counts), Buffer.from(symbols)]));
  const sos = Buffer.from([3, 1, 0x00, 2, 0x00, 3, 0x00, 0, 63, 0]);
  return Buffer.concat([
    Buffer.from([0xff, 0xd8]),
    segment(0xe0, Buffer.from([0x4a, 0x46, 0x49, 0x46, 0, 1, 1, 0, 0, 1, 0, 1, 0, 0])),
    segment(0xdb, dqt),
    segment(0xc0, sof),
    dht(0x00, DC_COUNTS, DC_SYMBOLS),
    dht(0x10, AC_COUNTS, AC_SYMBOLS),
    segment(0xda, sos),
    Buffer.from(bytes),
    Buffer.from([0xff, 0xd9]),
  ]);
}

/* ---------- the picture for a file name ---------- */

export function renderImage(spec: ImageSpec): Buffer {
  const scale = Math.min(1, MAX_SIDE / Math.max(spec.w, spec.h));
  const w = Math.max(1, Math.round(spec.w * scale));
  const h = Math.max(1, Math.round(spec.h * scale));
  if (spec.kind === "m") {
    // a mask is flat black and white: a PNG
    return maskPng(w, h, spec.seed);
  }
  if (spec.ext === "jpg") {
    const { from, to } = palette(spec.seed);
    return jpeg(w, h, (x, y) => lerp(from, to, Math.min(1, (x / w + y / h) / 2)));
  }
  return gradientPng(w, h, spec.seed);
}

/** The stand-in for a file somebody uploaded: Lookalyke keeps a record of it, not its bytes. */
export function placeholderFor(id: string): Buffer {
  const seed = createHash("sha256").update(id).digest().readUInt32BE(0);
  return gradientPng(512, 512, seed);
}
