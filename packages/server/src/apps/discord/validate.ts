/**
 * Reading and checking what an app sends: a message (JSON, or multipart with `payload_json` and `files[n]`), its
 * embeds, components, allowed mentions and attachments, and application commands.
 *
 * The limits are Discord's (resources/message "Embed Limits", "Create Message"; components/reference;
 * interactions/application-commands). A broken rule is answered as Discord does: 400 with code 50035 "Invalid Form
 * Body" and the field's path in `errors` (reference "Error Messages"). Discord documents the envelope and a few of the
 * inner `code` strings (BASE_TYPE_REQUIRED, BASE_TYPE_CHOICES, APPLICATION_COMMAND_TOO_LARGE); for the other rules the
 * inner code and wording are Lookalyke's best match (see the app's notes).
 */
import type { Context } from "hono";
import { formError, iso, mergeErrors } from "./state.js";

export interface Upload {
  /** n in files[n]. */
  index: string;
  filename: string;
  contentType: string;
  bytes: Buffer;
}

export type Body = Record<string, any>;

/** The body of a message request: JSON, a form, or multipart with `payload_json` (or plain fields) and `files[n]`. */
export async function readMessageBody(c: Context): Promise<{ body: Body; files: Upload[] } | { bad: "json" | "content-type" }> {
  const ct = (c.req.header("content-type") ?? "").toLowerCase();
  if (ct.includes("multipart/form-data")) {
    let fd: FormData;
    try {
      fd = await c.req.raw.formData();
    } catch {
      return { bad: "content-type" };
    }
    const body: Body = {};
    const files: Upload[] = [];
    for (const [k, v] of fd) {
      if (typeof v !== "string") {
        const m = /^files\[(\d+)\]$/.exec(k) ?? /^file(\d*)$/.exec(k);
        files.push({ index: m ? m[1] || "0" : String(files.length), filename: (v as File).name || "file", contentType: (v as File).type || "application/octet-stream", bytes: Buffer.from(await (v as File).arrayBuffer()) });
      } else if (k === "payload_json") {
        try {
          Object.assign(body, JSON.parse(v));
        } catch {
          return { bad: "json" };
        }
      } else body[k] = v;
    }
    return { body, files };
  }
  const raw = await c.req.text();
  if (!raw) return { body: {}, files: [] };
  if (ct.includes("json") || /^\s*[{[]/.test(raw)) {
    try {
      const v = JSON.parse(raw);
      return { body: v && typeof v === "object" && !Array.isArray(v) ? v : {}, files: [] };
    } catch {
      return { bad: "json" };
    }
  }
  if (ct.includes("x-www-form-urlencoded")) return { body: Object.fromEntries(new URLSearchParams(raw)), files: [] };
  return { bad: "content-type" };
}

/* ------------------------------------------------------------------ */
/* Small error makers                                                  */
/* ------------------------------------------------------------------ */

type Path = Array<string | number>;
const required = (p: Path) => formError(p, "BASE_TYPE_REQUIRED", "This field is required");
const maxLen = (p: Path, n: number) => formError(p, "BASE_TYPE_MAX_LENGTH", `Must be ${n} or fewer in length.`);
const between = (p: Path, a: number, b: number) => formError(p, "BASE_TYPE_BAD_LENGTH", `Must be between ${a} and ${b} in length.`);
const choices = (p: Path, list: Array<string | number>) => formError(p, "BASE_TYPE_CHOICES", `Value must be one of (${list.map((x) => (typeof x === "string" ? `'${x}'` : x)).join(", ")}).`);
const badType = (p: Path, what: string) => formError(p, "BASE_TYPE_BAD_TYPE", `Must be ${what}.`);
const len = (s: unknown) => (typeof s === "string" ? [...s.trim()].length : 0);
const isObj = (v: unknown): v is Record<string, any> => !!v && typeof v === "object" && !Array.isArray(v);
const notInt = (p: Path, v: unknown) => formError(p, "NUMBER_TYPE_COERCE", `Value "${String(v)}" is not int.`);
/** Discord takes a number or its digits for an integer field (a form field is always text). */
const intOf = (v: unknown): number => (typeof v === "number" ? v : typeof v === "string" && /^-?\d+$/.test(v.trim()) ? Number(v) : NaN);
/** ...and true/false or their names for a boolean one. Null: neither. */
const boolOf = (v: unknown): boolean | null => (v === true || v === "true" || v === "True" || v === "1" || v === 1 ? true : v === false || v === "false" || v === "False" || v === "0" || v === 0 ? false : null);

/**
 * A URL field: well formed, with one of the schemes Discord takes there (http and https; `attachment` for an embed's
 * images, `discord` for a link button).
 */
function checkUrl(v: unknown, p: Path, errs: any[], schemes: string[] = ["http", "https"]): void {
  if (v === undefined || v === null) return;
  if (typeof v !== "string") return void errs.push(badType(p, "a string"));
  let scheme: string;
  try {
    const u = new URL(v.trim());
    scheme = u.protocol.slice(0, -1);
    if ((scheme === "http" || scheme === "https") && !u.hostname) throw new Error("no host");
  } catch {
    return void errs.push(formError(p, "URL_TYPE_INVALID_URL", "Not a well formed URL."));
  }
  if (!schemes.includes(scheme)) errs.push(formError(p, "URL_TYPE_INVALID_SCHEME", `Scheme "${scheme}" is not supported. Scheme must be one of (${schemes.map((x) => `'${x}'`).join(", ")}).`));
}

/* ------------------------------------------------------------------ */
/* Embeds                                                              */
/* ------------------------------------------------------------------ */

const EMBED_TOTAL = 6000;

export function checkEmbeds(embeds: unknown, errs: any[], base: Path = ["embeds"]): any[] | undefined {
  if (embeds === undefined || embeds === null) return undefined;
  if (!Array.isArray(embeds)) {
    errs.push(badType(base, "an array"));
    return undefined;
  }
  if (embeds.length > 10) errs.push(maxLen(base, 10));
  let total = 0;
  const out: any[] = [];
  embeds.slice(0, 10).forEach((e, i) => {
    const p = [...base, i];
    if (!isObj(e)) {
      errs.push(badType(p, "an object"));
      return;
    }
    const text = (k: string, max: number, path: Path = [...p, k], v: unknown = e[k]) => {
      if (v === undefined || v === null) return;
      if (typeof v !== "string") errs.push(badType(path, "a string"));
      else if (len(v) > max) errs.push(maxLen(path, max));
      total += len(v);
    };
    // An embed with nothing to show ({}; only a color, a url or a timestamp) is refused, and Discord names the description.
    if (!embedShows(e)) errs.push(required([...p, "description"]));
    text("title", 256);
    text("description", 4096);
    if (e.fields !== undefined) {
      if (!Array.isArray(e.fields)) errs.push(badType([...p, "fields"], "an array"));
      else {
        if (e.fields.length > 25) errs.push(maxLen([...p, "fields"], 25));
        e.fields.forEach((f: any, j: number) => {
          const fp = [...p, "fields", j];
          if (!isObj(f)) return errs.push(badType(fp, "an object"));
          if (f.name === undefined || f.name === null || f.name === "") errs.push(required([...fp, "name"]));
          else text("name", 256, [...fp, "name"], f.name);
          if (f.value === undefined || f.value === null || f.value === "") errs.push(required([...fp, "value"]));
          else text("value", 1024, [...fp, "value"], f.value);
        });
      }
    }
    const pictures = ["http", "https", "attachment"];
    checkUrl(e.url, [...p, "url"], errs);
    if (e.footer !== undefined && e.footer !== null) {
      if (!isObj(e.footer) || typeof e.footer.text !== "string" || !e.footer.text) errs.push(required([...p, "footer", "text"]));
      else text("text", 2048, [...p, "footer", "text"], e.footer.text);
      if (isObj(e.footer)) checkUrl(e.footer.icon_url, [...p, "footer", "icon_url"], errs, pictures);
    }
    if (e.author !== undefined && e.author !== null) {
      if (!isObj(e.author) || typeof e.author.name !== "string" || !e.author.name) errs.push(required([...p, "author", "name"]));
      else text("name", 256, [...p, "author", "name"], e.author.name);
      if (isObj(e.author)) {
        checkUrl(e.author.url, [...p, "author", "url"], errs);
        checkUrl(e.author.icon_url, [...p, "author", "icon_url"], errs, pictures);
      }
    }
    for (const k of ["image", "thumbnail"]) {
      if (e[k] === undefined || e[k] === null) continue;
      if (!isObj(e[k]) || e[k].url === undefined || e[k].url === null) errs.push(required([...p, k, "url"]));
      else checkUrl(e[k].url, [...p, k, "url"], errs, pictures);
    }
    if (e.color !== undefined && e.color !== null) {
      const color = intOf(e.color);
      if (!Number.isInteger(color)) errs.push(notInt([...p, "color"], e.color));
      else if (color < 0) errs.push(formError([...p, "color"], "NUMBER_TYPE_MIN", "int value should be greater than or equal to 0."));
      else if (color > 0xffffff) errs.push(formError([...p, "color"], "NUMBER_TYPE_MAX", "int value should be less than or equal to 16777215."));
      else e.color = color;
    }
    if (e.timestamp !== undefined && e.timestamp !== null && Number.isNaN(Date.parse(String(e.timestamp)))) errs.push(formError([...p, "timestamp"], "DATE_TIME_TYPE_PARSE", `Could not parse ${e.timestamp}. Should be ISO8601.`));
    out.push(e);
  });
  if (total > EMBED_TOTAL) errs.push(formError(base, "MAX_EMBED_SIZE_EXCEEDED", `Embed size exceeds maximum size of ${EMBED_TOTAL}`));
  return out;
}

/** An embed as Discord stores it: `type: "rich"`, images with a proxy address, fields with `inline`. */
export function shapeEmbed(e: any, resolveAttachment: (url: string) => string | null): any {
  const img = (x: any) => {
    if (!isObj(x) || typeof x.url !== "string") return undefined;
    const url = x.url.startsWith("attachment://") ? (resolveAttachment(x.url.slice(13)) ?? x.url) : x.url;
    return { url, proxy_url: url, ...(x.width ? { width: x.width } : {}), ...(x.height ? { height: x.height } : {}) };
  };
  const out: any = { type: "rich" };
  for (const k of ["url", "title", "description", "color"]) if (e[k] !== undefined && e[k] !== null) out[k] = typeof e[k] === "string" ? e[k].trim() : e[k];
  if (e.timestamp) out.timestamp = iso(Date.parse(String(e.timestamp)));
  if (Array.isArray(e.fields)) out.fields = e.fields.map((f: any) => ({ name: String(f.name).trim(), value: String(f.value).trim(), inline: !!f.inline }));
  if (isObj(e.author)) out.author = { name: e.author.name, ...(e.author.url ? { url: e.author.url } : {}), ...(e.author.icon_url ? { icon_url: e.author.icon_url, proxy_icon_url: e.author.icon_url } : {}) };
  if (isObj(e.footer)) out.footer = { text: e.footer.text, ...(e.footer.icon_url ? { icon_url: e.footer.icon_url, proxy_icon_url: e.footer.icon_url } : {}) };
  const image = img(e.image);
  if (image) out.image = image;
  const thumb = img(e.thumbnail);
  if (thumb) out.thumbnail = thumb;
  return out;
}

/* ------------------------------------------------------------------ */
/* Components (components/reference)                                   */
/* ------------------------------------------------------------------ */

const SELECTS = new Set([3, 5, 6, 7, 8]);
const V2_TYPES = new Set([9, 10, 11, 12, 13, 14, 17]);
export const IS_COMPONENTS_V2 = 1 << 15;

/**
 * Check a message's components and give each its numeric `id` (Discord numbers components that have none, in order).
 * Without IS_COMPONENTS_V2: up to 5 action rows, each with up to 5 buttons or one select menu. With it, the layout
 * components are accepted as sent (only their types and the interactive ones inside are checked).
 */
export function checkComponents(list: unknown, flags: number, errs: any[], where: "message" | "modal" = "message"): any[] | undefined {
  if (list === undefined || list === null) return undefined;
  if (!Array.isArray(list)) {
    errs.push(badType(["components"], "an array"));
    return undefined;
  }
  const v2 = (flags & IS_COMPONENTS_V2) !== 0;
  if (!v2 && list.length > 5) errs.push(maxLen(["components"], 5));
  const ids = new Set<string>();
  let next = 1;
  const taken = new Set<number>();
  const walk = (c: any): void => {
    if (!isObj(c)) return;
    if (Number.isInteger(c.id)) taken.add(c.id);
    for (const k of ["components", "accessory", "component"]) {
      const v = c[k];
      if (Array.isArray(v)) v.forEach(walk);
      else if (isObj(v)) walk(v);
    }
  };
  list.forEach(walk);
  const number = (c: any) => {
    if (!Number.isInteger(c.id)) {
      while (taken.has(next)) next++;
      c.id = next;
      taken.add(next++);
    }
  };
  const interactive = (c: any, p: Path) => {
    number(c);
    if (c.type === 2) {
      const style = c.style;
      if (![1, 2, 3, 4, 5, 6].includes(style)) errs.push(choices([...p, "style"], [1, 2, 3, 4, 5, 6]));
      if (style === 5) {
        if (typeof c.url !== "string" || !c.url) errs.push(required([...p, "url"]));
        else if ([...c.url].length > 512) errs.push(maxLen([...p, "url"], 512));
        else checkUrl(c.url, [...p, "url"], errs, ["http", "https", "discord"]);
        if (c.custom_id !== undefined) errs.push(formError([...p, "custom_id"], "BUTTON_COMPONENT_CUSTOM_ID_NOT_ALLOWED", "A link button cannot have a custom_id"));
      } else if (style !== 6) {
        if (typeof c.custom_id !== "string" || !c.custom_id) errs.push(required([...p, "custom_id"]));
        if (c.url !== undefined) errs.push(formError([...p, "url"], "BUTTON_COMPONENT_URL_NOT_ALLOWED", "Only a link button can have a url"));
      }
      if (c.label !== undefined && len(c.label) > 80) errs.push(maxLen([...p, "label"], 80));
      if (style !== 6 && (c.label === undefined || c.label === "") && !c.emoji) errs.push(formError([...p, "label"], "BUTTON_COMPONENT_LABEL_OR_EMOJI_REQUIRED", "A button needs a label or an emoji"));
    } else if (SELECTS.has(c.type)) {
      if (typeof c.custom_id !== "string" || !c.custom_id) errs.push(required([...p, "custom_id"]));
      if (c.placeholder !== undefined && len(c.placeholder) > 150) errs.push(maxLen([...p, "placeholder"], 150));
      for (const k of ["min_values", "max_values"]) if (c[k] !== undefined && (!Number.isInteger(c[k]) || c[k] < (k === "min_values" ? 0 : 1) || c[k] > 25)) errs.push(formError([...p, k], "NUMBER_TYPE_MAX", "int value should be less than or equal to 25."));
      if (c.type === 3) {
        if (!Array.isArray(c.options) || c.options.length === 0) errs.push(required([...p, "options"]));
        else if (c.options.length > 25) errs.push(maxLen([...p, "options"], 25));
        else
          c.options.forEach((o: any, j: number) => {
            if (!isObj(o) || typeof o.label !== "string" || !o.label) errs.push(required([...p, "options", j, "label"]));
            if (!isObj(o) || typeof o.value !== "string" || !o.value) errs.push(required([...p, "options", j, "value"]));
            else if (len(o.value) > 100) errs.push(maxLen([...p, "options", j, "value"], 100));
          });
      }
    } else if (c.type === 4) {
      if (where === "message") errs.push(formError([...p, "type"], "COMPONENT_TYPE_INVALID", "Text inputs can only be used in modals"));
      if (typeof c.custom_id !== "string" || !c.custom_id) errs.push(required([...p, "custom_id"]));
      if (![1, 2].includes(c.style)) errs.push(choices([...p, "style"], [1, 2]));
    } else if (c.type === 18 || c.type === 19 || c.type === 21 || c.type === 22 || c.type === 23) {
      if (c.type !== 18 && (typeof c.custom_id !== "string" || !c.custom_id)) errs.push(required([...p, "custom_id"]));
    }
    if (typeof c.custom_id === "string") {
      if (len(c.custom_id) > 100) errs.push(maxLen([...p, "custom_id"], 100));
      if (ids.has(c.custom_id)) errs.push(formError([...p, "custom_id"], "COMPONENT_CUSTOM_ID_DUPLICATED", "Component custom id cannot be duplicated"));
      ids.add(c.custom_id);
    }
  };
  const visit = (c: any, p: Path): unknown => {
    if (!isObj(c)) return errs.push(badType(p, "an object"));
    if (c.type === 1) {
      number(c);
      if (!Array.isArray(c.components) || c.components.length === 0) return errs.push(required([...p, "components"]));
      const buttons = c.components.filter((x: any) => x?.type === 2).length;
      const others = c.components.length - buttons;
      if (buttons > 5 || others > 1 || (buttons && others)) errs.push(formError([...p, "components"], "COMPONENT_LAYOUT_WIDTH_EXCEEDED", "The specified component exceeds the maximum width"));
      c.components.forEach((x: any, j: number) => {
        if (!isObj(x) || x.type === 1) return errs.push(formError([...p, "components", j, "type"], "UNION_TYPE_CHOICES", `Value of field "type" must be one of (2, 3, 4, 5, 6, 7, 8).`));
        interactive(x, [...p, "components", j]);
      });
      return;
    }
    if (where === "modal" && (c.type === 18 || c.type === 10)) {
      number(c);
      if (c.type === 18) {
        if (typeof c.label !== "string" || !c.label) errs.push(required([...p, "label"]));
        if (!isObj(c.component)) errs.push(required([...p, "component"]));
        else interactive(c.component, [...p, "component"]);
      }
      return;
    }
    if (v2 && V2_TYPES.has(c.type)) {
      number(c);
      if (Array.isArray(c.components)) c.components.forEach((x: any, j: number) => visit(x, [...p, "components", j]));
      if (isObj(c.accessory)) interactive(c.accessory, [...p, "accessory"]);
      return;
    }
    if (v2 && (c.type === 2 || SELECTS.has(c.type))) return interactive(c, p);
    errs.push(formError([...p, "type"], "UNION_TYPE_CHOICES", v2 ? `Value of field "type" must be one of (1, 9, 10, 12, 13, 14, 17).` : `Value of field "type" must be one of (1,).`));
  };
  list.forEach((c, i) => visit(c, ["components", i]));
  return list;
}

/** Every button and select in a message, flattened (for the "someone clicks" trigger). */
export function interactiveParts(components: any[]): any[] {
  const out: any[] = [];
  const walk = (c: any) => {
    if (!isObj(c)) return;
    if (c.type === 2 || SELECTS.has(c.type)) out.push(c);
    for (const k of ["components", "accessory", "component"]) {
      const v = c[k];
      if (Array.isArray(v)) v.forEach(walk);
      else if (isObj(v)) walk(v);
    }
  };
  components.forEach(walk);
  return out;
}

/* ------------------------------------------------------------------ */
/* Allowed mentions                                                    */
/* ------------------------------------------------------------------ */

export interface Mentions {
  parse: Set<string>;
  users: string[] | null;
  roles: string[] | null;
  replied_user: boolean;
}

/** resources/message "Allowed Mentions Object": no object means everything in the content may ping. */
export function checkAllowedMentions(am: unknown, errs: any[]): Mentions {
  const all: Mentions = { parse: new Set(["users", "roles", "everyone"]), users: null, roles: null, replied_user: false };
  if (am === undefined || am === null) return all;
  if (!isObj(am)) {
    errs.push(badType(["allowed_mentions"], "an object"));
    return all;
  }
  const parse = Array.isArray(am.parse) ? am.parse.map(String) : [];
  parse.forEach((v: string, i: number) => {
    if (!["users", "roles", "everyone"].includes(v)) errs.push(choices(["allowed_mentions", "parse", i], ["roles", "users", "everyone"]));
  });
  const users = Array.isArray(am.users) ? am.users.map(String) : null;
  const roles = Array.isArray(am.roles) ? am.roles.map(String) : null;
  if (parse.includes("users") && users?.length) errs.push(formError(["allowed_mentions"], "MESSAGE_ALLOWED_MENTIONS_PARSE_EXCLUSIVE", `parse:["users"] and users: [ids...] are mutually exclusive.`));
  if (parse.includes("roles") && roles?.length) errs.push(formError(["allowed_mentions"], "MESSAGE_ALLOWED_MENTIONS_PARSE_EXCLUSIVE", `parse:["roles"] and roles: [ids...] are mutually exclusive.`));
  if ((users?.length ?? 0) > 100) errs.push(maxLen(["allowed_mentions", "users"], 100));
  if ((roles?.length ?? 0) > 100) errs.push(maxLen(["allowed_mentions", "roles"], 100));
  return { parse: new Set(parse), users, roles, replied_user: am.replied_user === true };
}

/** Who and what the content mentions, after allowed_mentions. */
export function mentionsIn(content: string, am: Mentions, o: { knownUser: (id: string) => boolean; knownRole: (id: string) => boolean; mayEveryone: boolean }) {
  const users = new Set<string>();
  const roles = new Set<string>();
  for (const m of content.matchAll(/<@!?(\d{1,20})>/g)) {
    const id = m[1]!;
    if (!o.knownUser(id)) continue;
    if (am.parse.has("users") || am.users?.includes(id)) users.add(id);
  }
  for (const m of content.matchAll(/<@&(\d{1,20})>/g)) {
    const id = m[1]!;
    if (!o.knownRole(id)) continue;
    if (am.parse.has("roles") || am.roles?.includes(id)) roles.add(id);
  }
  const everyone = o.mayEveryone && am.parse.has("everyone") && /@(everyone|here)\b/.test(content);
  return { users: [...users], roles: [...roles], everyone };
}

/* ------------------------------------------------------------------ */
/* The message fields together                                         */
/* ------------------------------------------------------------------ */

/** Flags an app may set on a message (resources/message "Create Message"): SUPPRESS_EMBEDS, SUPPRESS_NOTIFICATIONS, IS_VOICE_MESSAGE, IS_COMPONENTS_V2; and EPHEMERAL on interaction responses and followups. */
export const SUPPRESS_EMBEDS = 1 << 2;
export const SETTABLE_FLAGS = SUPPRESS_EMBEDS | (1 << 12) | (1 << 13) | IS_COMPONENTS_V2;
export const EPHEMERAL = 1 << 6;
export const LOADING = 1 << 7;

export interface CheckedMessage {
  content?: string;
  embeds?: any[];
  components?: any[];
  mentions: Mentions;
  flags?: number;
  tts?: boolean;
  /** attachments[] as sent: which uploaded files to keep and their descriptions, or which existing ones to keep on an edit. */
  attachments?: Array<{ id: string; filename?: string; description?: string }>;
}

/**
 * Check the content fields every message route shares. On an edit, `existing` is the ids of the attachments the
 * message already has: an `attachments` entry has to name one of those or an uploaded file.
 */
export function checkMessage(body: Body, files: Upload[], errs: any[], o: { allowEphemeral?: boolean; existing?: string[] } = {}): CheckedMessage {
  const out: CheckedMessage = { mentions: checkAllowedMentions(body.allowed_mentions, errs) };
  if (body.content !== undefined && body.content !== null) {
    if (typeof body.content !== "string" && typeof body.content !== "number") errs.push(badType(["content"], "a string"));
    else {
      const s = String(body.content);
      if ([...s].length > 2000) errs.push(maxLen(["content"], 2000));
      out.content = s;
    }
  }
  if (body.flags !== undefined && body.flags !== null) {
    const f = intOf(body.flags);
    if (!Number.isInteger(f) || f < 0) errs.push(notInt(["flags"], body.flags));
    else out.flags = f & (SETTABLE_FLAGS | (o.allowEphemeral ? EPHEMERAL : 0));
  }
  out.embeds = checkEmbeds(body.embeds, errs);
  out.components = checkComponents(typeof body.components === "string" ? safeJson(body.components) : body.components, out.flags ?? 0, errs);
  if (body.tts !== undefined && body.tts !== null) {
    const tts = boolOf(body.tts);
    if (tts === null) errs.push(formError(["tts"], "BOOLEAN_TYPE_CONVERT", "Must be either true or false."));
    else out.tts = tts;
  }
  if (body.attachments !== undefined && body.attachments !== null) {
    if (!Array.isArray(body.attachments)) errs.push(badType(["attachments"], "an array"));
    else
      out.attachments = body.attachments.map((a: any, i: number) => {
        if (!isObj(a) || a.id === undefined || a.id === null) errs.push(required(["attachments", i, "id"]));
        // Each entry names an uploaded file (the n of files[n]) or, on an edit, an attachment to keep.
        else if (a.uploaded_filename === undefined && !files.some((f) => f.index === String(a.id)) && !o.existing?.includes(String(a.id))) errs.push(formError(["attachments", i], "ATTACHMENT_NOT_FOUND", "Attachment data not found"));
        if (isObj(a) && a.description !== undefined && len(a.description) > 1024) errs.push(maxLen(["attachments", i, "description"], 1024));
        return { id: String(a?.id ?? ""), ...(a?.filename ? { filename: String(a.filename) } : {}), ...(a?.description ? { description: String(a.description) } : {}) };
      });
  }
  if (out.flags !== undefined && out.flags & IS_COMPONENTS_V2 && (out.content || out.embeds?.length)) errs.push(formError(["content"], "MESSAGE_CANNOT_USE_LEGACY_FIELDS_WITH_COMPONENTS_V2", "The 'content' and 'embeds' fields cannot be used when using MessageFlags.IS_COMPONENTS_V2"));
  if (files.length > 10) errs.push(maxLen(["files"], 10));
  return out;
}

const safeJson = (s: string) => {
  try {
    return JSON.parse(s);
  } catch {
    return s;
  }
};

/** Does an embed have anything to show? `{}`, or one with only a color, a url or a timestamp, is nothing. */
export const embedShows = (e: unknown): boolean =>
  isObj(e) && (["title", "description"].some((k) => len(e[k]) > 0) || (Array.isArray(e.fields) && e.fields.length > 0) || ["author", "footer", "image", "thumbnail", "video", "provider"].some((k) => isObj(e[k])));

/**
 * At least one of content, embeds, components, files (and for a create, stickers or a poll) must be there. Content of
 * only spaces is no content, and neither is an embed with nothing in it.
 */
export const isEmpty = (m: CheckedMessage, files: Upload[]) => !m.content?.trim() && !m.embeds?.some(embedShows) && !m.components?.length && files.length === 0;

export { mergeErrors };

/* ------------------------------------------------------------------ */
/* Application commands                                                */
/* ------------------------------------------------------------------ */

/** interactions/application-commands: CHAT_INPUT names and option names, lowercase where a letter has a lowercase. */
const NAME = /^[-_ʼ\p{L}\p{N}\p{sc=Deva}\p{sc=Thai}]{1,32}$/u;

export function checkCommand(b: unknown, base: Path = []): { errs: any[]; cmd?: { type: number; name: string; description: string; options: any[]; default_member_permissions: string | null; contexts: number[] | null; integration_types: number[]; nsfw: boolean; name_localizations: any; description_localizations: any } } {
  const errs: any[] = [];
  if (!isObj(b)) return { errs: [badType(base, "an object")] };
  const type = b.type === undefined || b.type === null ? 1 : Number(b.type);
  if (![1, 2, 3, 4].includes(type)) errs.push(choices([...base, "type"], [1, 2, 3, 4]));
  const name = typeof b.name === "string" ? b.name : "";
  if (!name) errs.push(required([...base, "name"]));
  else if ([...name].length > 32) errs.push(between([...base, "name"], 1, 32));
  else if (type === 1 && (!NAME.test(name) || name !== name.toLowerCase())) errs.push(formError([...base, "name"], "APPLICATION_COMMAND_INVALID_NAME", "Command name is invalid"));
  const description = typeof b.description === "string" ? b.description : "";
  if (type === 1) {
    if (!description) errs.push(required([...base, "description"]));
    else if ([...description].length > 100) errs.push(between([...base, "description"], 1, 100));
  } else if (description) errs.push(formError([...base, "description"], "APPLICATION_COMMAND_CONTEXT_MENU_DESCRIPTION", "Context menu commands cannot have a description"));
  let options: any[] = [];
  if (b.options !== undefined && b.options !== null) {
    if (type !== 1) errs.push(formError([...base, "options"], "APPLICATION_COMMAND_OPTIONS_NOT_ALLOWED", "Only chat input commands can have options"));
    else options = checkOptions(b.options, [...base, "options"], errs, 0);
  }
  let perms: string | null = null;
  if (b.default_member_permissions !== undefined && b.default_member_permissions !== null) {
    if (!/^\d{1,20}$/.test(String(b.default_member_permissions))) errs.push(badType([...base, "default_member_permissions"], "a permission bit set"));
    else perms = String(b.default_member_permissions);
  }
  const contexts = Array.isArray(b.contexts) ? b.contexts.map(Number) : null;
  contexts?.forEach((v: number, i: number) => {
    if (![0, 1, 2].includes(v)) errs.push(choices([...base, "contexts", i], [0, 1, 2]));
  });
  const integration = Array.isArray(b.integration_types) ? b.integration_types.map(Number) : [0];
  integration.forEach((v: number, i: number) => {
    if (![0, 1].includes(v)) errs.push(choices([...base, "integration_types", i], [0, 1]));
  });
  if (errs.length) return { errs };
  return { errs, cmd: { type, name, description: type === 1 ? description : "", options, default_member_permissions: perms, contexts, integration_types: integration, nsfw: b.nsfw === true, name_localizations: b.name_localizations ?? null, description_localizations: b.description_localizations ?? null } };
}

function checkOptions(list: unknown, p: Path, errs: any[], depth: number): any[] {
  if (!Array.isArray(list)) {
    errs.push(badType(p, "an array"));
    return [];
  }
  if (list.length > 25) errs.push(maxLen(p, 25));
  const seen = new Set<string>();
  let optionalSeen = false;
  const out: any[] = [];
  list.forEach((o, i) => {
    const q = [...p, i];
    if (!isObj(o)) return errs.push(badType(q, "an object"));
    const t = Number(o.type);
    if (!Number.isInteger(t) || t < 1 || t > 11) errs.push(choices([...q, "type"], [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]));
    if (typeof o.name !== "string" || !o.name) errs.push(required([...q, "name"]));
    else if (!NAME.test(o.name) || o.name !== o.name.toLowerCase()) errs.push(formError([...q, "name"], "APPLICATION_COMMAND_INVALID_NAME", "Command name is invalid"));
    else if (seen.has(o.name)) errs.push(formError([...q, "name"], "APPLICATION_COMMAND_OPTION_NAME_ALREADY_EXISTS", "Option names must be unique"));
    seen.add(String(o.name));
    if (typeof o.description !== "string" || !o.description) errs.push(required([...q, "description"]));
    else if ([...o.description].length > 100) errs.push(between([...q, "description"], 1, 100));
    const sub = t === 1 || t === 2;
    if (sub) {
      if ((t === 2 && depth > 0) || (t === 1 && depth > 1)) errs.push(formError([...q, "type"], "APPLICATION_COMMAND_OPTION_TYPE_INVALID", "Sub-commands cannot be nested this deep"));
      const inner = o.options === undefined ? [] : checkOptions(o.options, [...q, "options"], errs, depth + 1);
      if (t === 2 && inner.some((x) => x.type !== 1)) errs.push(formError([...q, "options"], "APPLICATION_COMMAND_OPTION_TYPE_INVALID", "A sub-command group can only hold sub-commands"));
      out.push({ type: t, name: o.name, description: o.description, ...(inner.length ? { options: inner } : {}), ...(o.name_localizations ? { name_localizations: o.name_localizations } : {}), ...(o.description_localizations ? { description_localizations: o.description_localizations } : {}) });
      return;
    }
    const req = o.required === true;
    if (req && optionalSeen) errs.push(formError([...q, "required"], "APPLICATION_COMMAND_OPTIONS_REQUIRED_INVALID", "Required options must be placed before non-required options"));
    if (!req) optionalSeen = true;
    const shaped: any = { type: t, name: o.name, description: o.description, ...(req ? { required: true } : {}) };
    if (o.choices !== undefined && o.choices !== null) {
      if (![3, 4, 10].includes(t)) errs.push(formError([...q, "choices"], "APPLICATION_COMMAND_OPTION_CHOICES_NOT_ALLOWED", "Only string, integer and number options can have choices"));
      else if (!Array.isArray(o.choices)) errs.push(badType([...q, "choices"], "an array"));
      else {
        if (o.choices.length > 25) errs.push(maxLen([...q, "choices"], 25));
        o.choices.forEach((ch: any, j: number) => {
          if (!isObj(ch) || typeof ch.name !== "string" || !ch.name) errs.push(required([...q, "choices", j, "name"]));
          else if ([...ch.name].length > 100) errs.push(between([...q, "choices", j, "name"], 1, 100));
          const v = isObj(ch) ? ch.value : undefined;
          if (t === 3 ? typeof v !== "string" || [...v].length > 100 : typeof v !== "number" || (t === 4 && !Number.isInteger(v))) errs.push(badType([...q, "choices", j, "value"], t === 3 ? "a string of 100 or fewer characters" : t === 4 ? "an integer" : "a number"));
        });
        shaped.choices = o.choices.map((ch: any) => ({ name: ch?.name, value: ch?.value }));
      }
      if (o.autocomplete === true) errs.push(formError([...q, "autocomplete"], "APPLICATION_COMMAND_AUTOCOMPLETE_CHOICES", "Autocomplete cannot be enabled when choices are present"));
    }
    if (o.autocomplete === true) {
      if (![3, 4, 10].includes(t)) errs.push(formError([...q, "autocomplete"], "APPLICATION_COMMAND_AUTOCOMPLETE_INVALID", "Only string, integer and number options can autocomplete"));
      shaped.autocomplete = true;
    }
    for (const k of ["min_value", "max_value"]) if (o[k] !== undefined && o[k] !== null) shaped[k] = o[k];
    for (const k of ["min_length", "max_length"]) if (o[k] !== undefined && o[k] !== null) shaped[k] = o[k];
    if (Array.isArray(o.channel_types)) shaped.channel_types = o.channel_types;
    if (o.name_localizations) shaped.name_localizations = o.name_localizations;
    if (o.description_localizations) shaped.description_localizations = o.description_localizations;
    out.push(shaped);
  });
  return out;
}
