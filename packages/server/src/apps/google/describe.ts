/**
 * Plain-English Activity sentences for Calendar, Drive and Gmail: "Read 14 events from the office calendar",
 * "Listed 6 files in Drive", "Read \u201cInvoice 1043\u201d in Gmail". Past tense, naming the things.
 *
 * The workspace forwarder calls this right after the emulator answers (it has the request, the answer and the records
 * from just before the call, so a delete can still name what it deleted); `describe` in index.ts calls it again as the
 * fallback for any route that did not set a sentence.
 */
import type { Lk, Note } from "../../define-app.js";
import { curly, plural, type GoogleState, type GooglePartId, PART_LABEL } from "./shared.js";

export interface WorkspaceCall {
  part: GooglePartId;
  method: string;
  /** Path relative to /google. */
  path: string;
  query: URLSearchParams;
  reqBody: any;
  status: number;
  resBody: any;
  lk: Lk<GoogleState>;
  /** Whose mailbox, calendar and Drive this was. */
  email: string;
  /** The emulator's records from before the call. */
  before: Snapshot;
}

export type Snapshot = (collection: string) => any[];

export const snapshotOf = (lk: Lk<GoogleState>): Snapshot => {
  const snap = (lk.state.emulate?.snapshot ?? null) as any;
  return (name) => snap?.collections?.[`google.${name}`]?.items ?? [];
};

/** "office" for a calendar called Office, "primary" for the one named after its owner. */
export function calendarLabel(summary: string | undefined, email: string): string {
  if (!summary || summary === email) return "primary";
  const s = summary.replace(/\s+calendar$/i, "");
  return /^[A-Z][a-z]+$/.test(s) ? s.toLowerCase() : s;
}

const errorText = (b: any): string => {
  const m = b?.error?.message ?? b?.error_description ?? b?.message ?? "";
  return String(m).replace(/\s+/g, " ").slice(0, 140);
};

export function describeWorkspace(call: WorkspaceCall): Note {
  const { part, method, path, query, status, resBody, lk, email, before } = call;
  const label = PART_LABEL[part];
  if (status >= 400) return { sentence: `${label} refused the request (${status})${errorText(resBody) ? `: ${errorText(resBody)}` : ""}`, title: "Refused request", attention: status >= 500 };
  const find = (collection: string, pred: (x: any) => boolean) => snapshotOf(lk)(collection).find(pred) ?? before(collection).find(pred);
  const was = (collection: string, pred: (x: any) => boolean) => before(collection).find(pred) ?? snapshotOf(lk)(collection).find(pred);
  const n = (list: unknown) => (Array.isArray(list) ? list.length : 0);

  if (part === "calendar") {
    const calOf = (id: string) => {
      const cal = find("calendars", (c) => c.user_email === email && (c.google_id === id || (id === "primary" && c.primary)));
      return calendarLabel(cal?.summary, email);
    };
    let m: RegExpExecArray | null;
    if ((m = /^\/calendar\/v3\/calendars\/([^/]+)\/events$/.exec(path))) {
      const name = calendarLabel(resBody?.summary, email) === "primary" && m[1] !== "primary" ? calOf(m[1]!) : calendarLabel(resBody?.summary, email);
      if (method === "GET") {
        const count = n(resBody?.items);
        const q = query.get("q");
        return { sentence: q ? `Searched the ${name} calendar for ${curly(q)} and found ${plural(count, "event")}` : `Read ${plural(count, "event")} from the ${name} calendar`, title: q ? "Search events" : "List events" };
      }
      if (method === "POST") return { sentence: `Added ${curly(resBody?.summary || "an event")} to the ${calOf(m[1]!)} calendar`, title: "Add event" };
    }
    if ((m = /^\/calendar\/v3\/calendars\/([^/]+)\/events\/([^/]+)$/.exec(path))) {
      const row = was("calendar_events", (e) => e.google_id === m![2] && e.user_email === email);
      const title = resBody?.summary || row?.summary || "an event";
      const name = calOf(m[1]!);
      if (method === "GET") return { sentence: `Read ${curly(title)} on the ${name} calendar`, title: "Read event" };
      if (method === "DELETE") return { sentence: `Removed ${curly(title)} from the ${name} calendar`, title: "Remove event" };
      return { sentence: `Updated ${curly(title)} on the ${name} calendar`, title: "Update event" };
    }
    if (/\/freeBusy$/.test(path)) {
      const cals = Object.values(resBody?.calendars ?? {}) as any[];
      const blocks = cals.reduce((t, c) => t + n(c.busy), 0);
      const names = (call.reqBody?.items ?? []).map((i: any) => calOf(String(i.id)));
      return { sentence: `Checked when ${names.length ? `the ${names.join(" and ")} ${names.length === 1 ? "calendar is" : "calendars are"}` : "the calendar is"} busy (${plural(blocks, "busy block")})`, title: "Check free/busy" };
    }
    if (/\/calendarList$/.test(path)) return { sentence: `Listed ${plural(n(resBody?.items), "calendar")} for ${email}`, title: "List calendars" };
    if (/\/calendarList\/|\/calendars\/[^/]+$/.test(path)) {
      const verb = method === "DELETE" ? "Deleted" : method === "GET" ? "Read" : method === "POST" ? "Created" : "Updated";
      return { sentence: `${verb} the ${resBody?.summary ? curly(resBody.summary) : "calendar"} calendar`, title: `${verb} calendar` };
    }
    if (/\/calendars$/.test(path) && method === "POST") return { sentence: `Created the ${curly(resBody?.summary ?? "new")} calendar`, title: "Create calendar" };
    if (/discovery/.test(path)) return { sentence: "Read Google Calendar's API description", title: "Discovery" };
  }

  if (part === "drive") {
    const fileName = (id: string) => (was("drive_items", (f) => f.google_id === id && f.user_email === email)?.name as string | undefined) ?? resBody?.name;
    let m: RegExpExecArray | null;
    if (/^\/drive\/v3\/files$/.test(path) && method === "GET") {
      const count = n(resBody?.files);
      const q = query.get("q") ?? "";
      const parent = /'([^']+)' in parents/.exec(q)?.[1];
      const folder = parent && parent !== "root" ? find("drive_items", (f) => f.google_id === parent)?.name : undefined;
      const text = /(?:name|fullText) contains '([^']+)'/.exec(q)?.[1];
      if (text) return { sentence: `Searched Drive for ${curly(text)} and found ${plural(count, "file")}`, title: "Search files" };
      return { sentence: folder ? `Listed ${plural(count, "file")} in the ${folder} folder on Drive` : `Listed ${plural(count, "file")} in Drive`, title: "List files" };
    }
    if (/^\/(upload\/)?drive\/v3\/files$/.test(path) && method === "POST") {
      const folder = resBody?.mimeType === "application/vnd.google-apps.folder";
      const isUpload = path.startsWith("/upload/");
      if (isUpload && !resBody?.id) return { sentence: "Started an upload to Drive", title: "Start upload" };
      return { sentence: folder ? `Created the folder ${curly(resBody?.name ?? "New folder")} in Drive` : isUpload ? `Uploaded ${curly(resBody?.name ?? "a file")} to Drive` : `Created ${curly(resBody?.name ?? "a file")} in Drive`, title: folder ? "Create folder" : isUpload ? "Upload file" : "Create file" };
    }
    if (/^\/upload\/drive\/v3\/files/.test(path) && (method === "PUT" || method === "PATCH")) return { sentence: `Uploaded new contents for ${curly(resBody?.name ?? fileName(path.split("/").pop() ?? "") ?? "a file")} on Drive`, title: "Upload file" };
    if (/^\/drive\/v3\/files\/trash$/.test(path)) return { sentence: "Emptied the Drive trash", title: "Empty trash" };
    if (/^\/drive\/v3\/files\/generateIds$/.test(path)) return { sentence: `Reserved ${plural(n(resBody?.ids), "Drive file id")}`, title: "Generate ids" };
    if ((m = /^\/drive\/v3\/files\/([^/]+)\/export$/.exec(path))) return { sentence: `Exported ${curly(fileName(m[1]!) ?? "a file")} from Drive as ${query.get("mimeType")?.split("/").pop() ?? "another format"}`, title: "Export file" };
    if ((m = /^\/drive\/v3\/files\/([^/]+)\/copy$/.exec(path))) return { sentence: `Copied ${curly(fileName(m[1]!) ?? "a file")} to ${curly(resBody?.name ?? "a new file")} in Drive`, title: "Copy file" };
    if ((m = /^\/drive\/v3\/files\/([^/]+)\/permissions/.exec(path))) {
      const verb = method === "POST" ? "Shared" : method === "DELETE" ? "Stopped sharing" : "Listed who can see";
      return { sentence: `${verb} ${curly(fileName(m[1]!) ?? "a file")} on Drive`, title: "Sharing" };
    }
    if ((m = /^\/drive\/v3\/files\/([^/]+)$/.exec(path))) {
      const id = m[1]!;
      const old = was("drive_items", (f) => f.google_id === id && f.user_email === email);
      const name = resBody?.name ?? old?.name ?? "a file";
      if (method === "GET") return { sentence: query.get("alt") === "media" ? `Downloaded ${curly(name)} from Drive` : `Read ${curly(name)} in Drive`, title: query.get("alt") === "media" ? "Download file" : "Read file" };
      if (method === "DELETE") return { sentence: `Deleted ${curly(old?.name ?? "a file")} from Drive`, title: "Delete file" };
      const b = call.reqBody ?? {};
      if (b.trashed === true) return { sentence: `Moved ${curly(name)} to the Drive trash`, title: "Trash file" };
      if (b.trashed === false) return { sentence: `Restored ${curly(name)} from the Drive trash`, title: "Restore file" };
      if (b.name && old && b.name !== old.name) return { sentence: `Renamed ${curly(old.name)} to ${curly(b.name)} in Drive`, title: "Rename file" };
      if (query.get("addParents")) return { sentence: `Moved ${curly(name)} to another folder in Drive`, title: "Move file" };
      return { sentence: `Updated ${curly(name)} in Drive`, title: "Update file" };
    }
    if (/\/about$/.test(path)) return { sentence: `Read ${email}'s Drive details and storage`, title: "About Drive" };
  }

  if (part === "gmail") {
    const sub = path.replace(/^\/(upload\/)?gmail\/v1\/users\/[^/]+/, "");
    const subject = (id: string | undefined) => {
      const row = id ? was("messages", (x) => x.gmail_id === id && x.user_email === email) : undefined;
      return curly(row?.subject || "(no subject)");
    };
    let m: RegExpExecArray | null;
    if (sub === "/profile") return { sentence: `Read ${email}'s Gmail profile`, title: "Gmail profile" };
    if (sub === "/messages" && method === "GET") {
      const count = n(resBody?.messages);
      const q = query.get("q");
      if (q) return { sentence: `Searched Gmail for ${curly(q)} and found ${plural(count, "message")}`, title: "Search email" };
      return { sentence: query.getAll("labelIds").includes("INBOX") ? `Listed ${plural(count, "message")} in the Gmail inbox` : `Listed ${plural(count, "message")} in Gmail`, title: "List email" };
    }
    if (sub === "/messages/send" && method === "POST") {
      const row = was("messages", (x) => x.gmail_id === resBody?.id);
      const to = String(row?.to ?? "").replace(/\s+/g, " ");
      return { sentence: `Sent ${curly(row?.subject || "(no subject)")}${to ? ` to ${to}` : ""} from Gmail`, title: "Send email" };
    }
    if (/^\/messages\/(import|insert)$/.test(sub) || sub === "/messages") return { sentence: `Added ${curly(was("messages", (x) => x.gmail_id === resBody?.id)?.subject || "a message")} to Gmail`, title: "Add email" };
    if (sub === "/messages/batchModify") return { sentence: `Changed the labels on ${plural(n(call.reqBody?.ids), "message")} in Gmail`, title: "Change labels" };
    if (sub === "/messages/batchDelete") return { sentence: `Deleted ${plural(n(call.reqBody?.ids), "message")} from Gmail`, title: "Delete email" };
    if ((m = /^\/messages\/([^/]+)\/attachments\/[^/]+$/.exec(sub))) return { sentence: `Downloaded an attachment from ${subject(m[1])} in Gmail`, title: "Read attachment" };
    if ((m = /^\/messages\/([^/]+)\/modify$/.exec(sub))) {
      const add: string[] = call.reqBody?.addLabelIds ?? [];
      const rem: string[] = call.reqBody?.removeLabelIds ?? [];
      const s = subject(m[1]);
      if (rem.includes("UNREAD") && !add.length) return { sentence: `Marked ${s} as read in Gmail`, title: "Mark read" };
      if (add.includes("UNREAD") && !rem.length) return { sentence: `Marked ${s} as unread in Gmail`, title: "Mark unread" };
      if (rem.includes("INBOX") && !add.length) return { sentence: `Archived ${s} in Gmail`, title: "Archive email" };
      if (add.includes("STARRED")) return { sentence: `Starred ${s} in Gmail`, title: "Star email" };
      return { sentence: `Changed the labels on ${s} in Gmail`, title: "Change labels" };
    }
    if ((m = /^\/messages\/([^/]+)\/(trash|untrash)$/.exec(sub))) return { sentence: m[2] === "trash" ? `Moved ${subject(m[1])} to the Gmail trash` : `Moved ${subject(m[1])} out of the Gmail trash`, title: m[2] === "trash" ? "Trash email" : "Restore email" };
    if ((m = /^\/messages\/([^/]+)$/.exec(sub))) return method === "DELETE" ? { sentence: `Deleted ${subject(m[1])} from Gmail`, title: "Delete email" } : { sentence: `Read ${subject(m[1])} in Gmail`, title: "Read email" };
    if (sub === "/threads" && method === "GET") return { sentence: `Listed ${plural(n(resBody?.threads), "conversation")} in Gmail`, title: "List conversations" };
    if ((m = /^\/threads\/([^/]+)$/.exec(sub))) {
      if (method === "DELETE") return { sentence: "Deleted a conversation from Gmail", title: "Delete conversation" };
      const first = resBody?.messages?.[0]?.payload?.headers?.find?.((h: any) => h.name?.toLowerCase() === "subject")?.value ?? was("messages", (x) => x.thread_id === m![1])?.subject;
      return { sentence: `Read the conversation ${curly(first || "(no subject)")} (${plural(n(resBody?.messages), "message")}) in Gmail`, title: "Read conversation" };
    }
    if (/^\/threads\/[^/]+\/(modify|trash|untrash)$/.test(sub)) return { sentence: "Changed a conversation in Gmail", title: "Change conversation" };
    if (sub === "/labels" && method === "GET") return { sentence: `Listed ${plural(n(resBody?.labels), "Gmail label")}`, title: "List labels" };
    if (sub === "/labels" && method === "POST") return { sentence: `Created the Gmail label ${curly(resBody?.name ?? "new label")}`, title: "Create label" };
    if (/^\/labels\//.test(sub)) return { sentence: `${method === "GET" ? "Read" : method === "DELETE" ? "Deleted" : "Updated"} the Gmail label ${curly(resBody?.name ?? "a label")}`, title: "Label" };
    if (sub === "/drafts" && method === "GET") return { sentence: `Listed ${plural(n(resBody?.drafts), "draft")} in Gmail`, title: "List drafts" };
    if (sub === "/drafts" && method === "POST") return { sentence: `Saved a draft ${curly(resBody?.message?.payload?.headers?.find?.((h: any) => h.name === "Subject")?.value ?? "(no subject)")} in Gmail`, title: "Save draft" };
    if (sub === "/drafts/send") return { sentence: "Sent a draft from Gmail", title: "Send draft" };
    if (/^\/drafts\//.test(sub)) return { sentence: `${method === "GET" ? "Read" : method === "DELETE" ? "Deleted" : "Updated"} a draft in Gmail`, title: "Draft" };
    if (sub === "/history") return { sentence: `Read ${plural(n(resBody?.history), "Gmail change")} since history id ${query.get("startHistoryId") ?? "the start"}`, title: "Read history" };
    if (sub === "/watch" || sub === "/stop") return { sentence: sub === "/watch" ? "Started watching the Gmail inbox for changes" : "Stopped watching the Gmail inbox", title: "Watch inbox" };
    if (/^\/settings\//.test(sub)) return { sentence: `Read Gmail settings (${sub.split("/").pop()})`, title: "Gmail settings" };
  }

  return { sentence: `${method} ${path} on Google ${label}`, title: `${label} request` };
}
