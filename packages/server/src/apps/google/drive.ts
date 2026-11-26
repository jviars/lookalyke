/**
 * Google > Drive routes that live INSIDE the emulator, over the plugin's `driveItems` collection (shared with the
 * signed-in user's Calendar and Gmail).
 *
 * The plugin's Drive can list, get, create and rename. These routes answer first and add what real code leans on:
 * Drive's default of returning only kind/id/name/mimeType unless you ask for more with `fields`, a real query language
 * for `q` (and/or/not, contains, in parents, dates), 33-character ids and the My Drive root, uploads (media, multipart
 * and resumable), download and Google-Docs export, copy, trash and permanent delete, permissions, `about`.
 */
import crypto from "node:crypto";
import { getGoogleStore, type GoogleDriveItem } from "@emulators/google";
import type { Store } from "@emulators/core";
import { applyFields, gErr, parseFields } from "./shared.js";

type Item = GoogleDriveItem & { extra?: Record<string, any> };
export const FOLDER = "application/vnd.google-apps.folder";
const isNative = (m: string) => m.startsWith("application/vnd.google-apps.");

const newFileId = () => `1${crypto.randomBytes(24).toString("base64url").slice(0, 32)}`;
export const rootIdFor = (email: string) => `0A${crypto.createHash("sha256").update(email).digest("base64url").slice(0, 17)}`;
const unauth = () => gErr(401, "Request had invalid authentication credentials. Expected OAuth 2 access token, login cookie or other valid authentication credential. See https://developers.google.com/identity/sign-in/web/devconsole-project.", { reason: "authError" });
const fileNotFound = (id: string) => gErr(404, `File not found: ${id}.`, { reason: "notFound", location: "fileId" });

const DEFAULT_FIELDS = "kind,id,name,mimeType";
const LIST_DEFAULT = `kind,nextPageToken,incompleteSearch,files(${DEFAULT_FIELDS})`;

/* ------------------------------------------------------------------ */
/* The `q` query language                                              */
/* ------------------------------------------------------------------ */

type Pred = (i: Item, ctx: { email: string }) => boolean;
const tokenize = (s: string): string[] => {
  const out: string[] = [];
  const re = /\s*(?:'((?:\\.|[^'\\])*)'|(\()|(\))|(!=|>=|<=|=|>|<)|([^\s()'=<>!]+))/gy;
  let m: RegExpExecArray | null;
  while ((m = re.exec(s))) out.push(m[1] !== undefined ? `'${m[1].replace(/\\(.)/g, "$1")}` : (m[2] ?? m[3] ?? m[4] ?? m[5])!);
  return out;
};

export function compileQuery(q: string): Pred | null {
  const toks = tokenize(q);
  let i = 0;
  const peek = () => toks[i];
  const str = (t: string | undefined) => (t?.startsWith("'") ? t.slice(1) : t ?? "");
  const unary = (): Pred | null => {
    const t = peek();
    if (t === undefined) return null;
    if (t === "not") {
      i++;
      const inner = unary();
      return inner && ((x, c) => !inner(x, c));
    }
    if (t === "(") {
      i++;
      const inner = expr();
      if (peek() === ")") i++;
      return inner;
    }
    // 'id' in parents
    if (t.startsWith("'") && toks[i + 1] === "in") {
      const value = str(t);
      const field = toks[i + 2];
      i += 3;
      if (field === "parents") return (x, c) => x.parent_google_ids.includes(value === rootIdFor(c.email) ? "root" : value);
      if (field === "owners") return (x) => x.user_email === value;
      return () => true;
    }
    const field = t;
    const op = toks[i + 1];
    const raw = toks[i + 2];
    if (op === undefined || raw === undefined) return null;
    i += 3;
    const v = str(raw);
    const text = (x: Item): string | boolean | number | null => {
      switch (field) {
        case "name": return x.name;
        case "mimeType": return x.mime_type;
        case "trashed": return x.trashed;
        case "starred": return !!x.extra?.starred;
        case "fullText": return `${x.name} ${x.data && !isNative(x.mime_type) ? Buffer.from(x.data, "base64url").toString("utf8").slice(0, 20000) : ""}`;
        case "modifiedTime": return Date.parse(x.updated_at);
        case "createdTime": return Date.parse(x.created_at);
        case "sharedWithMe": return false;
        default: return null;
      }
    };
    return (x) => {
      const a = text(x);
      if (a === null) return true;
      if (typeof a === "boolean") return op === "!=" ? a !== (v === "true") : a === (v === "true");
      if (typeof a === "number") {
        const b = Date.parse(v);
        return op === ">" ? a > b : op === ">=" ? a >= b : op === "<" ? a < b : op === "<=" ? a <= b : op === "!=" ? a !== b : a === b;
      }
      if (op === "contains") return a.toLowerCase().includes(v.toLowerCase());
      return op === "!=" ? a !== v : a === v;
    };
  };
  const and = (): Pred | null => {
    let left = unary();
    while (left && peek() === "and") {
      i++;
      const right = unary();
      const l = left;
      left = right && ((x, c) => l(x, c) && right(x, c));
    }
    return left;
  };
  const expr = (): Pred | null => {
    let left = and();
    while (left && peek() === "or") {
      i++;
      const right = and();
      const l = left;
      left = right && ((x, c) => l(x, c) || right(x, c));
    }
    return left;
  };
  const p = expr();
  return p && i >= toks.length ? p : null;
}

/* ------------------------------------------------------------------ */
/* Uploads                                                             */
/* ------------------------------------------------------------------ */

function parseRelated(buf: Buffer, contentType: string): { meta: Record<string, any>; media: { type: string; data: Buffer } } | null {
  const boundary = /boundary="?([^";]+)"?/i.exec(contentType)?.[1];
  if (!boundary) return null;
  const delim = Buffer.from(`--${boundary}`);
  const parts: Buffer[] = [];
  let at = buf.indexOf(delim);
  while (at >= 0) {
    const next = buf.indexOf(delim, at + delim.length);
    if (next < 0) break;
    parts.push(buf.subarray(at + delim.length, next));
    at = next;
  }
  const split = (p: Buffer) => {
    let body = p;
    if (body.subarray(0, 2).toString() === "\r\n") body = body.subarray(2);
    else if (body[0] === 10) body = body.subarray(1);
    const sep = body.indexOf("\r\n\r\n");
    const sepLen = sep >= 0 ? 4 : 2;
    const cut = sep >= 0 ? sep : body.indexOf("\n\n");
    if (cut < 0) return null;
    let data = body.subarray(cut + sepLen);
    if (data.subarray(data.length - 2).toString() === "\r\n") data = data.subarray(0, data.length - 2);
    else if (data[data.length - 1] === 10) data = data.subarray(0, data.length - 1);
    return { headers: body.subarray(0, cut).toString("utf8").toLowerCase(), data };
  };
  const [a, b] = parts.map(split);
  if (!a || !b) return null;
  let meta: Record<string, any> = {};
  try {
    meta = JSON.parse(a.data.toString("utf8"));
  } catch {
    return null;
  }
  return { meta, media: { type: /content-type:\s*([^\r\n;]+)/.exec(b.headers)?.[1]?.trim() ?? "application/octet-stream", data: b.data } };
}

/** Chunks of resumable uploads still in flight (kept in memory; a restart cancels them, as an expired session would). */
const partials = new Map<string, Buffer[]>();
const keepPartial = (id: string, chunks: Buffer[]) => {
  partials.set(id, chunks);
  while (partials.size > 50) partials.delete(partials.keys().next().value!);
};

export function registerDrive(app: any, store: Store) {
  const gs = getGoogleStore(store);
  const who = (c: any): string | null => c.get("authUser")?.login ?? null;
  const appUrl = (c: any): string => c.req.header("x-lk-app-url") ?? new URL(c.req.url).origin;

  const mine = (email: string) => gs.driveItems.findBy("user_email", email) as Item[];
  const byId = (email: string, id: string) => (id === "root" || id === rootIdFor(email) ? undefined : mine(email).find((i) => i.google_id === id));
  const outId = (email: string, id: string) => (id === "root" ? rootIdFor(email) : id);
  const inId = (email: string, id: string) => (id === rootIdFor(email) ? "root" : id);
  const nameOf = (email: string) => gs.users.findOneBy("email", email)?.name ?? email;

  const person = (email: string) => ({ kind: "drive#user", displayName: nameOf(email), me: true, permissionId: crypto.createHash("sha256").update(email).digest("hex").slice(0, 20).replace(/[a-f]/g, (d) => String(d.charCodeAt(0) % 10)), emailAddress: email });
  const decode = (i: Item) => (i.data ? Buffer.from(i.data, "base64url") : Buffer.alloc(0));
  const ext = (name: string) => (name.includes(".") ? name.split(".").pop()! : undefined);

  const resource = (i: Item, email: string) => {
    const x = i.extra ?? {};
    const folder = i.mime_type === FOLDER;
    const native = isNative(i.mime_type);
    const bytes = !folder && !native ? decode(i) : null;
    const perms: any[] = x.permissions ?? [];
    return {
      kind: "drive#file",
      id: i.google_id,
      name: i.name,
      mimeType: i.mime_type,
      ...(x.description ? { description: x.description } : {}),
      starred: !!x.starred,
      trashed: i.trashed,
      explicitlyTrashed: i.trashed,
      parents: i.parent_google_ids.map((p) => outId(email, p)),
      ...(x.properties ? { properties: x.properties } : {}),
      ...(x.appProperties ? { appProperties: x.appProperties } : {}),
      spaces: ["drive"],
      version: String(x.version ?? 1),
      ...(bytes ? { webContentLink: `https://drive.google.com/uc?id=${i.google_id}&export=download` } : {}),
      webViewLink: folder ? `https://drive.google.com/drive/folders/${i.google_id}` : native ? `https://docs.google.com/${i.mime_type.split(".").pop()}s/d/${i.google_id}/edit?usp=drivesdk` : `https://drive.google.com/file/d/${i.google_id}/view?usp=drivesdk`,
      iconLink: "https://drive-thirdparty.googleusercontent.com/16/type/" + i.mime_type,
      hasThumbnail: false,
      thumbnailVersion: "0",
      viewedByMe: false,
      createdTime: i.created_at,
      modifiedTime: i.updated_at,
      modifiedByMeTime: i.updated_at,
      modifiedByMe: true,
      owners: [person(i.user_email)],
      lastModifyingUser: person(i.user_email),
      shared: perms.length > 0,
      ownedByMe: true,
      capabilities: { canEdit: true, canCopy: !folder, canComment: true, canShare: true, canDelete: true, canDownload: !folder && !native, canRename: true, canTrash: true, canAddChildren: folder, canListChildren: folder },
      viewersCanCopyContent: true,
      copyRequiresWriterPermission: false,
      writersCanShare: true,
      ...(bytes ? { originalFilename: i.name, ...(ext(i.name) ? { fileExtension: ext(i.name), fullFileExtension: ext(i.name) } : {}), md5Checksum: crypto.createHash("md5").update(bytes).digest("hex"), size: String(bytes.length), quotaBytesUsed: String(bytes.length) } : {}),
      headRevisionId: `${i.google_id.slice(0, 6)}${x.version ?? 1}`,
      isAppAuthorized: false,
    };
  };

  const shape = (body: any, c: any, fallback = DEFAULT_FIELDS) => c.json(applyFields(body, parseFields(c.req.query("fields") || fallback)));
  const rootFolder = (email: string) => ({ kind: "drive#file", id: rootIdFor(email), name: "My Drive", mimeType: FOLDER, parents: undefined, ownedByMe: true, owners: [person(email)], capabilities: { canAddChildren: true, canListChildren: true } });

  /* ----- list / read ----- */
  app.get("/drive/v3/files", (c: any) => {
    const email = who(c);
    if (!email) return unauth();
    const qs = c.req.query("q");
    let pred: Pred | null = null;
    if (qs) {
      pred = compileQuery(qs);
      if (!pred) return gErr(400, "Invalid Value", { reason: "invalid", location: "q" });
    }
    const sizeRaw = c.req.query("pageSize");
    const size = sizeRaw === undefined ? 100 : Number(sizeRaw);
    if (!Number.isInteger(size) || size < 1 || size > 1000) return gErr(400, "Invalid value for: pageSize", { reason: "invalid", location: "pageSize" });
    let list = mine(email);
    // Without a query Drive hides trashed files; a query decides for itself.
    if (!qs || !/trashed/.test(qs)) list = list.filter((i) => !i.trashed);
    if (pred) list = list.filter((i) => pred!(i, { email }));
    const order = (c.req.query("orderBy") ?? "modifiedTime desc").split(",").map((s: string) => s.trim().split(/\s+/));
    const key = (i: Item, k: string): string | number => (k === "name" || k === "name_natural" ? i.name.toLowerCase() : k === "createdTime" ? Date.parse(i.created_at) : k === "folder" ? (i.mime_type === FOLDER ? 0 : 1) : k === "quotaBytesUsed" ? i.size ?? 0 : k === "starred" ? (i.extra?.starred ? 0 : 1) : Date.parse(i.updated_at));
    list.sort((a, b) => {
      for (const [k, dir] of order) {
        const x = key(a, k!);
        const y = key(b, k!);
        if (x !== y) return ((x < y ? -1 : 1) * (dir === "desc" ? -1 : 1));
      }
      return a.id - b.id;
    });
    const offset = c.req.query("pageToken") ? Number(Buffer.from(c.req.query("pageToken"), "base64url").toString("utf8")) : 0;
    if (!Number.isInteger(offset) || offset < 0) return gErr(400, "Invalid Value", { reason: "invalid", location: "pageToken" });
    const page = list.slice(offset, offset + size);
    const more = offset + size < list.length;
    return shape({ kind: "drive#fileList", incompleteSearch: false, ...(more ? { nextPageToken: Buffer.from(String(offset + size)).toString("base64url") } : {}), files: page.map((i) => resource(i, email)) }, c, LIST_DEFAULT);
  });

  app.get("/drive/v3/files/generateIds", (c: any) => {
    const n = Math.min(1000, Math.max(1, Number(c.req.query("count") ?? 10) || 10));
    return c.json({ kind: "drive#generatedIds", space: c.req.query("space") ?? "drive", ids: Array.from({ length: n }, newFileId) });
  });

  const content = (i: Item, type = i.mime_type) => new Response(decode(i), { status: 200, headers: { "content-type": type, "content-length": String(decode(i).length), "content-disposition": `attachment; filename="${i.name.replace(/"/g, "")}"` } });

  app.get("/drive/v3/files/:fileId", (c: any) => {
    const email = who(c);
    if (!email) return unauth();
    const id = c.req.param("fileId");
    if (id === "root" || id === rootIdFor(email)) return shape(rootFolder(email), c);
    const item = byId(email, id);
    if (!item) return fileNotFound(id);
    if (c.req.query("alt") === "media") {
      if (item.mime_type === FOLDER || isNative(item.mime_type)) return gErr(403, "Only files with binary content can be downloaded. Use Export with Docs Editors files.", { reason: "fileNotDownloadable", location: "alt", locationType: "parameter" });
      return content(item);
    }
    return shape(resource(item, email), c);
  });

  const EXPORTS: Record<string, string[]> = {
    "application/vnd.google-apps.document": ["text/plain", "text/html", "application/pdf", "application/rtf", "application/epub+zip", "application/vnd.openxmlformats-officedocument.wordprocessingml.document", "application/vnd.oasis.opendocument.text"],
    "application/vnd.google-apps.spreadsheet": ["text/csv", "text/tab-separated-values", "application/pdf", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", "application/vnd.oasis.opendocument.spreadsheet"],
    "application/vnd.google-apps.presentation": ["text/plain", "application/pdf", "application/vnd.openxmlformats-officedocument.presentationml.presentation", "application/vnd.oasis.opendocument.presentation"],
  };
  app.get("/drive/v3/files/:fileId/export", (c: any) => {
    const email = who(c);
    if (!email) return unauth();
    const item = byId(email, c.req.param("fileId"));
    if (!item) return fileNotFound(c.req.param("fileId"));
    const want = c.req.query("mimeType");
    if (!want) return gErr(400, "Required parameter: mimeType", { reason: "required", location: "mimeType" });
    if (!isNative(item.mime_type) || item.mime_type === FOLDER) return gErr(403, "Export only supports Docs Editors files.", { reason: "fileNotExportable" });
    if (!(EXPORTS[item.mime_type] ?? []).includes(want)) return gErr(403, "The requested conversion is not supported.", { reason: "exportFormatNotSupported" });
    return content(item, want);
  });

  /* ----- create ----- */
  const place = (email: string, meta: any): { parents: string[] } | Response => {
    const given: string[] = Array.isArray(meta.parents) && meta.parents.length ? meta.parents : ["root"];
    const parents: string[] = [];
    for (const p of given) {
      const pid = inId(email, String(p));
      if (pid !== "root") {
        const parent = byId(email, pid);
        if (!parent) return fileNotFound(String(p));
        if (parent.mime_type !== FOLDER) return gErr(400, "The specified parent is not a folder.", { reason: "invalidParent", location: "parents" });
      }
      parents.push(pid);
    }
    return { parents };
  };

  const create = (email: string, meta: any, data: Buffer | null, mime: string | undefined, c: any) => {
    const placed = place(email, meta);
    if (placed instanceof Response) return placed;
    const mimeType = meta.mimeType ?? mime ?? "application/octet-stream";
    const extra: Record<string, any> = { version: 1 };
    for (const k of ["description", "properties", "appProperties", "starred"]) if (meta[k] !== undefined) extra[k] = meta[k];
    const row = gs.driveItems.insert({ google_id: meta.id && typeof meta.id === "string" ? meta.id : newFileId(), user_email: email, name: String(meta.name ?? "Untitled"), mime_type: mimeType, parent_google_ids: placed.parents, web_view_link: null, size: data && mimeType !== FOLDER ? data.length : null, trashed: false, data: data && data.length ? data.toString("base64url") : null, extra } as any) as Item;
    return shape(resource(row, email), c);
  };

  app.post("/drive/v3/files/:fileId/copy", async (c: any) => {
    const email = who(c);
    if (!email) return unauth();
    const src = byId(email, c.req.param("fileId"));
    if (!src) return fileNotFound(c.req.param("fileId"));
    if (src.mime_type === FOLDER) return gErr(403, "Folders cannot be copied.", { reason: "cannotCopyFile" });
    const b = (await c.req.json().catch(() => ({}))) ?? {};
    return create(email, { name: b.name ?? `Copy of ${src.name}`, parents: b.parents ?? src.parent_google_ids.map((p) => outId(email, p)), mimeType: src.mime_type, description: b.description ?? src.extra?.description }, src.mime_type === FOLDER ? null : decode(src), undefined, c);
  });

  app.post("/drive/v3/files", async (c: any) => {
    const email = who(c);
    if (!email) return unauth();
    const b = await c.req.json().catch(() => null);
    if (b === null && (await c.req.text().catch(() => "")) !== "") return gErr(400, "Invalid JSON payload received.", { reason: "parseError" });
    return create(email, b ?? {}, null, undefined, c);
  });

  const upload = async (c: any) => {
    const email = who(c);
    if (!email) return unauth();
    const kind = c.req.query("uploadType");
    const ct = c.req.header("content-type") ?? "";
    const fileId: string | undefined = c.req.param("fileId");
    const finish = (meta: Record<string, any>, data: Buffer, mime: string | undefined) => {
      if (fileId) {
        const item = byId(email, fileId);
        if (!item) return fileNotFound(fileId);
        const next = gs.driveItems.update(item.id, { ...(meta.name ? { name: String(meta.name) } : {}), ...(mime ? { mime_type: mime } : {}), size: data.length, data: data.toString("base64url"), extra: { ...item.extra, version: (item.extra?.version ?? 1) + 1 } } as any) as Item;
        return shape(resource(next, email), c);
      }
      return create(email, meta, data, mime, c);
    };

    if (kind === "multipart") {
      const parsed = parseRelated(Buffer.from(await c.req.arrayBuffer()), ct);
      if (!parsed) return gErr(400, "Multipart body does not contain 2 or more parts.", { reason: "badContent", location: "uploadType" });
      return finish(parsed.meta, parsed.media.data, parsed.meta.mimeType ?? parsed.media.type);
    }
    if (kind === "media") return finish({}, Buffer.from(await c.req.arrayBuffer()), ct.split(";")[0] || undefined);
    if (kind === "resumable") {
      const uploadId = c.req.query("upload_id");
      if (!uploadId) {
        const meta = (await c.req.json().catch(() => ({}))) ?? {};
        const session = Buffer.from(JSON.stringify({ u: email, m: meta, f: fileId ?? null, t: c.req.header("x-upload-content-type") ?? null })).toString("base64url");
        const base = `${appUrl(c)}/upload/drive/v3/files${fileId ? `/${fileId}` : ""}`;
        return new Response(null, { status: 200, headers: { location: `${base}?uploadType=resumable&upload_id=${session}`, "x-guploader-uploadid": session.slice(0, 40), "content-length": "0" } });
      }
      let session: { u: string; m: Record<string, any>; f: string | null; t: string | null };
      try {
        session = JSON.parse(Buffer.from(uploadId, "base64url").toString("utf8"));
      } catch {
        return gErr(400, "Invalid upload session.", { reason: "badRequest" });
      }
      if (session.u !== email) return gErr(403, "That upload session belongs to someone else.", { reason: "forbidden" });
      const chunk = Buffer.from(await c.req.arrayBuffer());
      const range = /^bytes\s+(?:(\d+)-(\d+)|\*)\/(\d+|\*)$/.exec(c.req.header("content-range") ?? "");
      let data = chunk;
      if (range && range[3] !== "*") {
        const total = Number(range[3]);
        const got = [...(partials.get(uploadId) ?? []), ...(range[1] !== undefined ? [chunk] : [])];
        const have = got.reduce((n, b) => n + b.length, 0);
        if (have < total) {
          keepPartial(uploadId, got);
          return new Response(null, { status: 308, headers: { range: `bytes=0-${have - 1}`, "content-length": "0" } });
        }
        partials.delete(uploadId);
        data = Buffer.concat(got);
      }
      const mime = session.m.mimeType ?? session.t ?? (ct.split(";")[0] || undefined);
      if (session.f) {
        const item = byId(email, session.f);
        if (!item) return fileNotFound(session.f);
        const next = gs.driveItems.update(item.id, { ...(session.m.name ? { name: String(session.m.name) } : {}), size: data.length, data: data.toString("base64url"), extra: { ...item.extra, version: (item.extra?.version ?? 1) + 1 } } as any) as Item;
        return shape(resource(next, email), c);
      }
      return create(email, session.m, data, mime, c);
    }
    return gErr(400, "Invalid uploadType. Use media, multipart or resumable.", { reason: "badRequest", location: "uploadType" });
  };
  app.post("/upload/drive/v3/files", upload);
  app.put("/upload/drive/v3/files", upload);
  app.patch("/upload/drive/v3/files/:fileId", upload);
  app.put("/upload/drive/v3/files/:fileId", upload);

  /* ----- change / delete ----- */
  const update = async (c: any) => {
    const email = who(c);
    if (!email) return unauth();
    const item = byId(email, c.req.param("fileId"));
    if (!item) return fileNotFound(c.req.param("fileId"));
    const b = (await c.req.json().catch(() => ({}))) ?? {};
    const parents = new Set(item.parent_google_ids);
    for (const p of String(c.req.query("addParents") ?? "").split(",").filter(Boolean)) {
      const pid = inId(email, p);
      if (pid !== "root" && !byId(email, pid)) return fileNotFound(p);
      parents.add(pid);
    }
    for (const p of String(c.req.query("removeParents") ?? "").split(",").filter(Boolean)) parents.delete(inId(email, p));
    const extra: Record<string, any> = { ...item.extra, version: (item.extra?.version ?? 1) + 1 };
    for (const k of ["description", "properties", "appProperties", "starred"]) if (b[k] !== undefined) extra[k] = b[k];
    const next = gs.driveItems.update(item.id, { ...(b.name !== undefined ? { name: String(b.name) } : {}), ...(b.mimeType ? { mime_type: b.mimeType } : {}), ...(b.trashed !== undefined ? { trashed: !!b.trashed } : {}), parent_google_ids: parents.size ? [...parents] : ["root"], extra } as any) as Item;
    return shape(resource(next, email), c);
  };
  app.patch("/drive/v3/files/:fileId", update);
  app.put("/drive/v3/files/:fileId", update);

  app.delete("/drive/v3/files/trash", (c: any) => {
    const email = who(c);
    if (!email) return unauth();
    for (const i of mine(email).filter((x) => x.trashed)) gs.driveItems.delete(i.id);
    return c.body(null, 204);
  });
  app.delete("/drive/v3/files/:fileId", (c: any) => {
    const email = who(c);
    if (!email) return unauth();
    const item = byId(email, c.req.param("fileId"));
    if (!item) return fileNotFound(c.req.param("fileId"));
    const drop = (i: Item) => {
      if (i.mime_type === FOLDER) for (const child of mine(email).filter((x) => x.parent_google_ids.includes(i.google_id))) drop(child);
      gs.driveItems.delete(i.id);
    };
    drop(item);
    return c.body(null, 204);
  });

  /* ----- sharing and account ----- */
  const permOf = (email: string, i: Item) => [{ kind: "drive#permission", id: "me", type: "user", role: "owner", emailAddress: email, displayName: nameOf(email) }, ...((i.extra?.permissions as any[]) ?? [])];
  app.get("/drive/v3/files/:fileId/permissions", (c: any) => {
    const email = who(c);
    if (!email) return unauth();
    const item = byId(email, c.req.param("fileId"));
    if (!item) return fileNotFound(c.req.param("fileId"));
    return shape({ kind: "drive#permissionList", permissions: permOf(email, item) }, c, "kind,permissions(id,type,role)");
  });
  app.post("/drive/v3/files/:fileId/permissions", async (c: any) => {
    const email = who(c);
    if (!email) return unauth();
    const item = byId(email, c.req.param("fileId"));
    if (!item) return fileNotFound(c.req.param("fileId"));
    const b = (await c.req.json().catch(() => ({}))) ?? {};
    if (!b.role || !b.type) return gErr(400, `The ${b.role ? "type" : "role"} field is required.`, { reason: "required" });
    const perm = { kind: "drive#permission", id: b.type === "anyone" ? "anyoneWithLink" : crypto.randomBytes(10).toString("hex").replace(/[a-f]/g, (d) => String(d.charCodeAt(0) % 10)), type: b.type, role: b.role, ...(b.emailAddress ? { emailAddress: b.emailAddress } : {}) };
    gs.driveItems.update(item.id, { extra: { ...item.extra, permissions: [...((item.extra?.permissions as any[]) ?? []), perm] } } as any);
    return shape(perm, c, "kind,id,type,role");
  });
  app.delete("/drive/v3/files/:fileId/permissions/:permissionId", (c: any) => {
    const email = who(c);
    if (!email) return unauth();
    const item = byId(email, c.req.param("fileId"));
    if (!item) return fileNotFound(c.req.param("fileId"));
    const left = ((item.extra?.permissions as any[]) ?? []).filter((p) => p.id !== c.req.param("permissionId"));
    gs.driveItems.update(item.id, { extra: { ...item.extra, permissions: left } } as any);
    return c.body(null, 204);
  });

  app.get("/drive/v3/about", (c: any) => {
    const email = who(c);
    if (!email) return unauth();
    if (!c.req.query("fields")) return gErr(400, "The 'fields' parameter is required for this method.", { reason: "required", location: "fields" });
    const used = mine(email).reduce((n, i) => n + (i.size ?? 0), 0);
    return shape({ kind: "drive#about", user: person(email), storageQuota: { limit: "16106127360", usage: String(used), usageInDrive: String(used), usageInDriveTrash: String(mine(email).filter((i) => i.trashed).reduce((n, i) => n + (i.size ?? 0), 0)) }, maxUploadSize: "5242880000", appInstalled: false }, c);
  });
}
