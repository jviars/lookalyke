/**
 * Google > Calendar routes that live INSIDE the emulator, next to emulate's Google plugin, so they read and write the
 * same store (the plugin's calendars and events, shared with Gmail and Drive through the signed-in user).
 *
 * The plugin ships only a thin slice of Calendar (list events, insert, delete, free/busy). These routes are registered
 * before the plugin's, so they answer first, and add what an app actually needs: get, patch and update an event; real
 * event ids; Google's list envelope (summary, timeZone, accessRole, updated, nextSyncToken); paging, search, time
 * windows and incremental sync (deleted events stay as `cancelled` until a sync has seen them); calendars and the
 * calendar list; Google Meet links; free/busy with merged busy blocks.
 */
import crypto from "node:crypto";
import { getGoogleStore, type GoogleCalendar, type GoogleCalendarEvent } from "@emulators/google";
import type { Store } from "@emulators/core";
import { gErr } from "./shared.js";

type EventRow = GoogleCalendarEvent & { extra?: Record<string, any> };
const EXTRA_KEYS = ["reminders", "colorId", "visibility", "recurrence", "extendedProperties", "source", "guestsCanInviteOthers", "guestsCanModify", "guestsCanSeeOtherGuests", "anyoneCanAddSelf", "attachments", "originalStartTime", "eventType", "birthdayProperties", "workingLocationProperties", "outOfOfficeProperties", "focusTimeProperties", "privateCopy", "locked", "endTimeUnspecified"];

const B32 = "0123456789abcdefghijklmnopqrstuv";
const newEventId = () => Array.from(crypto.randomBytes(26), (b) => B32[b % 32]).join("");
const ms = (s?: string | null, date?: string | null) => (s ? Date.parse(s) : date ? Date.parse(`${date}T00:00:00Z`) : NaN);
const iso = (t: number) => new Date(t).toISOString();
const etagOf = (iso8601: string) => `"${Date.parse(iso8601) * 1000}"`;

const notFound = () => gErr(404, "Not Found", { reason: "notFound" });

export function registerCalendar(app: any, store: Store) {
  const gs = getGoogleStore(store);
  const who = (c: any): string | null => c.get("authUser")?.login ?? null;
  const unauth = () => gErr(401, "Request had invalid authentication credentials. Expected OAuth 2 access token, login cookie or other valid authentication credential. See https://developers.google.com/identity/sign-in/web/devconsole-project.", { reason: "authError" });

  /* ----- calendars ----- */
  const calsOf = (email: string): GoogleCalendar[] => {
    let list = gs.calendars.findBy("user_email", email);
    if (!list.length) {
      gs.calendars.insert({ google_id: email, user_email: email, summary: email, description: null, time_zone: "UTC", primary: true, selected: true, access_role: "owner", background_color: null, foreground_color: null });
      list = gs.calendars.findBy("user_email", email);
    }
    return list;
  };
  const calOf = (email: string, id: string): GoogleCalendar | undefined => {
    const list = calsOf(email);
    if (id === "primary") return list.find((x) => x.primary) ?? list[0];
    return list.find((x) => x.google_id === id) ?? (id === email ? list.find((x) => x.primary) : undefined);
  };
  const calEntry = (cal: GoogleCalendar) => ({
    kind: "calendar#calendarListEntry",
    etag: etagOf(cal.updated_at),
    id: cal.google_id,
    summary: cal.summary,
    ...(cal.description ? { description: cal.description } : {}),
    timeZone: cal.time_zone,
    colorId: cal.primary ? "14" : "7",
    backgroundColor: cal.background_color ?? (cal.primary ? "#9fe1e7" : "#92e1c0"),
    foregroundColor: cal.foreground_color ?? "#000000",
    selected: cal.selected,
    accessRole: cal.access_role,
    defaultReminders: cal.primary ? [{ method: "popup", minutes: 10 }] : [],
    ...(cal.primary ? { primary: true } : {}),
    conferenceProperties: { allowedConferenceSolutionTypes: ["hangoutsMeet"] },
  });
  const calResource = (cal: GoogleCalendar) => ({ kind: "calendar#calendar", etag: etagOf(cal.updated_at), id: cal.google_id, summary: cal.summary, ...(cal.description ? { description: cal.description } : {}), timeZone: cal.time_zone, conferenceProperties: { allowedConferenceSolutionTypes: ["hangoutsMeet"] } });

  app.get("/calendar/v3/users/:userId/calendarList", (c: any) => {
    const email = who(c);
    if (!email) return unauth();
    const items = calsOf(email).sort((a, b) => Number(b.primary) - Number(a.primary) || a.summary.localeCompare(b.summary));
    return c.json({ kind: "calendar#calendarList", etag: `"${Date.now()}"`, nextSyncToken: Buffer.from(String(Date.now())).toString("base64url"), items: items.map(calEntry) });
  });
  app.get("/calendar/v3/users/:userId/calendarList/:calendarId", (c: any) => {
    const email = who(c);
    if (!email) return unauth();
    const cal = calOf(email, c.req.param("calendarId"));
    return cal ? c.json(calEntry(cal)) : notFound();
  });
  app.get("/calendar/v3/calendars/:calendarId", (c: any) => {
    const email = who(c);
    if (!email) return unauth();
    const cal = calOf(email, c.req.param("calendarId"));
    return cal ? c.json(calResource(cal)) : notFound();
  });
  app.post("/calendar/v3/calendars", async (c: any) => {
    const email = who(c);
    if (!email) return unauth();
    const b = await c.req.json().catch(() => ({}));
    if (!b?.summary) return gErr(400, "Missing summary.", { reason: "required" });
    const cal = gs.calendars.insert({ google_id: `${crypto.randomBytes(16).toString("hex")}@group.calendar.google.com`, user_email: email, summary: String(b.summary), description: b.description ?? null, time_zone: b.timeZone ?? "UTC", primary: false, selected: true, access_role: "owner", background_color: null, foreground_color: null });
    return c.json(calResource(cal));
  });
  const patchCalendar = async (c: any) => {
    const email = who(c);
    if (!email) return unauth();
    const cal = calOf(email, c.req.param("calendarId"));
    if (!cal) return notFound();
    const b = await c.req.json().catch(() => ({}));
    const next = gs.calendars.update(cal.id, { ...(b.summary !== undefined ? { summary: String(b.summary) } : {}), ...(b.description !== undefined ? { description: b.description } : {}), ...(b.timeZone ? { time_zone: b.timeZone } : {}) });
    return c.json(calResource(next ?? cal));
  };
  app.patch("/calendar/v3/calendars/:calendarId", patchCalendar);
  app.put("/calendar/v3/calendars/:calendarId", patchCalendar);
  app.delete("/calendar/v3/calendars/:calendarId", (c: any) => {
    const email = who(c);
    if (!email) return unauth();
    const cal = calOf(email, c.req.param("calendarId"));
    if (!cal) return notFound();
    if (cal.primary) return gErr(400, "Cannot delete the primary calendar.", { reason: "cannotDeletePrimaryCalendar" });
    for (const e of gs.calendarEvents.findBy("calendar_google_id", cal.google_id).filter((x) => x.user_email === email)) gs.calendarEvents.delete(e.id);
    gs.calendars.delete(cal.id);
    return c.body(null, 204);
  });

  /* ----- events ----- */
  const rowOf = (email: string, cal: GoogleCalendar, id: string) => gs.calendarEvents.findBy("calendar_google_id", cal.google_id).find((e) => e.user_email === email && e.google_id === id) as EventRow | undefined;

  const resource = (e: EventRow, cal: GoogleCalendar, email: string) => {
    if (e.status === "cancelled") return { kind: "calendar#event", etag: etagOf(e.updated_at), id: e.google_id, status: "cancelled" };
    const x = e.extra ?? {};
    const tz = (x.startTimeZone as string | undefined) ?? cal.time_zone;
    const range = (which: "start" | "end") => {
      const dt = which === "start" ? e.start_date_time : e.end_date_time;
      const d = which === "start" ? e.start_date : e.end_date;
      const zone = x[`${which}TimeZone`] ?? tz;
      return dt ? { dateTime: dt, timeZone: zone } : { date: d ?? undefined };
    };
    const conf = e.conference_entry_points.length
      ? { conferenceData: { ...(x.conferenceId ? { conferenceId: x.conferenceId, conferenceSolution: { key: { type: "hangoutsMeet" }, name: "Google Meet", iconUri: "" } } : {}), entryPoints: e.conference_entry_points.map((p) => ({ entryPointType: p.entry_point_type, uri: p.uri, ...(p.label ? { label: p.label } : {}) })), ...(x.createRequestId ? { createRequest: { requestId: x.createRequestId, conferenceSolutionKey: { type: "hangoutsMeet" }, status: { statusCode: "success" } } } : {}) } }
      : {};
    return {
      kind: "calendar#event",
      etag: etagOf(e.updated_at),
      id: e.google_id,
      status: e.status,
      htmlLink: `https://www.google.com/calendar/event?eid=${Buffer.from(`${e.google_id} ${cal.google_id}`).toString("base64url")}`,
      created: e.created_at,
      updated: e.updated_at,
      ...(e.summary ? { summary: e.summary } : {}),
      ...(e.description ? { description: e.description } : {}),
      ...(e.location ? { location: e.location } : {}),
      ...(x.colorId ? { colorId: x.colorId } : {}),
      creator: { email: x.creatorEmail ?? email, self: true },
      organizer: { email: cal.primary ? email : cal.google_id, ...(cal.primary ? {} : { displayName: cal.summary }), self: true },
      start: range("start"),
      end: range("end"),
      ...(x.endTimeUnspecified ? { endTimeUnspecified: true } : {}),
      ...(x.recurrence ? { recurrence: x.recurrence } : {}),
      ...(e.transparency ? { transparency: e.transparency } : {}),
      ...(x.visibility ? { visibility: x.visibility } : {}),
      iCalUID: `${e.google_id}@google.com`,
      sequence: x.sequence ?? 0,
      ...(e.attendees.length ? { attendees: e.attendees.map((a) => ({ email: a.email, ...(a.display_name ? { displayName: a.display_name } : {}), ...(a.organizer ? { organizer: true } : {}), ...(a.self ? { self: true } : {}), ...(x.optional?.[a.email] ? { optional: true } : {}), responseStatus: a.response_status ?? "needsAction" })) } : {}),
      ...(e.hangout_link ? { hangoutLink: e.hangout_link } : {}),
      ...conf,
      ...(x.extendedProperties ? { extendedProperties: x.extendedProperties } : {}),
      ...(x.source ? { source: x.source } : {}),
      ...(x.attachments ? { attachments: x.attachments } : {}),
      reminders: x.reminders ?? { useDefault: true },
      eventType: x.eventType ?? "default",
    };
  };

  /** Turn a request body into the fields the store keeps. Returns an error Response when it is not valid. */
  const fieldsFrom = (b: any, prev?: EventRow, replace = false): { fields: Partial<EventRow>; extra: Record<string, any> } | Response => {
    const pick = <T,>(key: string, fallback: T) => (b[key] !== undefined ? b[key] : replace || !prev ? fallback : (undefined as any));
    const fields: Record<string, any> = {};
    const extra: Record<string, any> = { ...(replace ? {} : prev?.extra) };
    const s = pick<string | null>("summary", "");
    if (s !== undefined) fields.summary = s ?? "";
    const d = pick<string | null>("description", null);
    if (d !== undefined) fields.description = d;
    const l = pick<string | null>("location", null);
    if (l !== undefined) fields.location = l;
    if (b.status !== undefined) fields.status = b.status;
    else if (!prev) fields.status = "confirmed";
    const t = pick<string | null>("transparency", null);
    if (t !== undefined) fields.transparency = t;
    for (const which of ["start", "end"] as const) {
      const v = b[which];
      if (v !== undefined) {
        if (!v || (typeof v !== "object")) return gErr(400, `Invalid value for ${which}.`, { reason: "invalid" });
        if (v.dateTime) {
          if (Number.isNaN(Date.parse(v.dateTime))) return gErr(400, `Invalid value for: ${which}.dateTime`, { reason: "invalid" });
          fields[`${which}_date_time`] = v.dateTime;
          fields[`${which}_date`] = null;
        } else if (v.date) {
          if (!/^\d{4}-\d{2}-\d{2}$/.test(v.date)) return gErr(400, `Invalid value for: ${which}.date`, { reason: "invalid" });
          fields[`${which}_date`] = v.date;
          fields[`${which}_date_time`] = null;
        } else return gErr(400, `Missing ${which} time.`, { reason: "required" });
        if (v.timeZone) extra[`${which}TimeZone`] = v.timeZone;
      }
    }
    if (b.attendees !== undefined || replace) {
      const given = Array.isArray(b.attendees) ? b.attendees : [];
      fields.attendees = given.filter((a: any) => a?.email).map((a: any) => ({ email: String(a.email), display_name: a.displayName ?? null, response_status: a.responseStatus ?? "needsAction", organizer: !!a.organizer, self: !!a.self }));
      const optional: Record<string, boolean> = {};
      for (const a of given) if (a?.optional && a.email) optional[a.email] = true;
      extra.optional = optional;
    }
    for (const k of EXTRA_KEYS) if (b[k] !== undefined) extra[k] = b[k];
    if (b.conferenceData?.createRequest?.requestId) {
      const code = () => Array.from(crypto.randomBytes(4), (x) => "abcdefghijklmnopqrstuvwxyz"[x % 26]).join("");
      const uri = `https://meet.google.com/${code().slice(0, 3)}-${code()}-${code().slice(0, 3)}`;
      fields.conference_entry_points = [{ entry_point_type: "video", uri, label: uri.replace("https://", "") }];
      fields.hangout_link = uri;
      extra.createRequestId = b.conferenceData.createRequest.requestId;
      extra.conferenceId = uri.split("/").pop();
    } else if (Array.isArray(b.conferenceData?.entryPoints)) {
      fields.conference_entry_points = b.conferenceData.entryPoints.filter((p: any) => p?.uri).map((p: any) => ({ entry_point_type: p.entryPointType ?? "video", uri: p.uri, label: p.label ?? null }));
    }
    return { fields: fields as Partial<EventRow>, extra };
  };

  const timeOf = (e: EventRow) => ms(e.start_date_time, e.start_date);
  const endOf = (e: EventRow) => ms(e.end_date_time, e.end_date);

  app.get("/calendar/v3/calendars/:calendarId/events", (c: any) => {
    const email = who(c);
    if (!email) return unauth();
    const cal = calOf(email, c.req.param("calendarId"));
    if (!cal) return notFound();
    const q = (n: string) => c.req.query(n) as string | undefined;
    const parseTime = (name: string) => {
      const v = q(name);
      if (v === undefined) return null;
      const t = Date.parse(v);
      return Number.isNaN(t) || !/[zZ]|[+-]\d{2}:?\d{2}$/.test(v) ? ({ bad: name } as const) : t;
    };
    const timeMin = parseTime("timeMin");
    const timeMax = parseTime("timeMax");
    const updatedMin = parseTime("updatedMin");
    for (const t of [timeMin, timeMax, updatedMin]) if (t && typeof t === "object") return gErr(400, "Bad Request", { reason: "badRequest", location: t.bad });
    const maxRaw = q("maxResults");
    const max = maxRaw === undefined ? 250 : Number(maxRaw);
    if (!Number.isInteger(max) || max < 1 || max > 2500) return gErr(400, "Invalid value for: maxResults", { reason: "invalid" });
    if (q("orderBy") === "startTime" && q("singleEvents") !== "true") return gErr(400, "The requested ordering is not available for the particular query.", { reason: "invalid" });

    let list = (gs.calendarEvents.findBy("calendar_google_id", cal.google_id).filter((e) => e.user_email === email) as EventRow[]);
    const sync = q("syncToken");
    if (sync) {
      const n = Number(Buffer.from(sync, "base64url").toString("utf8"));
      if (!Number.isFinite(n)) return gErr(410, "Sync token is no longer valid, a full sync is required.", { reason: "fullSyncRequired" });
      list = list.filter((e) => Date.parse(e.updated_at) > n);
    } else {
      if (q("showDeleted") !== "true") list = list.filter((e) => e.status !== "cancelled");
      if (timeMin !== null || timeMax !== null) list = list.filter((e) => e.status === "cancelled" || ((timeMin === null || endOf(e) > (timeMin as number)) && (timeMax === null || timeOf(e) < (timeMax as number))));
      if (updatedMin !== null) list = list.filter((e) => Date.parse(e.updated_at) >= (updatedMin as number));
      const needle = q("q")?.trim().toLowerCase();
      if (needle) list = list.filter((e) => [e.summary, e.description, e.location, ...e.attendees.flatMap((a) => [a.email, a.display_name])].filter(Boolean).join(" ").toLowerCase().includes(needle));
      const ical = q("iCalUID");
      if (ical) list = list.filter((e) => `${e.google_id}@google.com` === ical);
    }
    list.sort(q("orderBy") === "updated" ? (a, b) => Date.parse(a.updated_at) - Date.parse(b.updated_at) : (a, b) => (timeOf(a) || 0) - (timeOf(b) || 0));
    const offset = q("pageToken") ? Number(Buffer.from(q("pageToken")!, "base64url").toString("utf8")) : 0;
    if (!Number.isInteger(offset) || offset < 0) return gErr(400, "Invalid page token.", { reason: "invalid" });
    const page = list.slice(offset, offset + max);
    const more = offset + max < list.length;
    return c.json({
      kind: "calendar#events",
      etag: `"${Date.now() * 1000}"`,
      summary: cal.summary,
      ...(cal.description ? { description: cal.description } : {}),
      updated: iso(Math.max(0, ...list.map((e) => Date.parse(e.updated_at)), Date.parse(cal.updated_at))),
      timeZone: cal.time_zone,
      accessRole: cal.access_role,
      defaultReminders: cal.primary ? [{ method: "popup", minutes: 10 }] : [],
      ...(more ? { nextPageToken: Buffer.from(String(offset + max)).toString("base64url") } : { nextSyncToken: Buffer.from(String(Date.now())).toString("base64url") }),
      items: page.map((e) => resource(e, cal, email)),
    });
  });

  app.post("/calendar/v3/calendars/:calendarId/events", async (c: any) => {
    const email = who(c);
    if (!email) return unauth();
    const cal = calOf(email, c.req.param("calendarId"));
    if (!cal) return notFound();
    const b = await c.req.json().catch(() => null);
    if (!b || typeof b !== "object") return gErr(400, "Bad Request", { reason: "badRequest" });
    if (!b.start) return gErr(400, "Missing start time.", { reason: "required" });
    if (!b.end) return gErr(400, "Missing end time.", { reason: "required" });
    let id = newEventId();
    if (b.id !== undefined) {
      if (typeof b.id !== "string" || !/^[a-v0-9]{5,1024}$/.test(b.id)) return gErr(400, "Invalid resource id value.", { reason: "invalid" });
      if (rowOf(email, cal, b.id)) return gErr(409, "The requested identifier already exists.", { reason: "duplicate" });
      id = b.id;
    }
    const made = fieldsFrom(b, undefined, true);
    if (made instanceof Response) return made;
    const f = made.fields as any;
    const start = ms(f.start_date_time, f.start_date);
    const end = ms(f.end_date_time, f.end_date);
    if (!(end > start) && !(f.start_date && f.end_date && end >= start)) return gErr(400, "The specified time range is empty.", { reason: "timeRangeEmpty" });
    made.extra.sequence = 0;
    const row = gs.calendarEvents.insert({ google_id: id, user_email: email, calendar_google_id: cal.google_id, status: "confirmed", summary: "", description: null, location: null, html_link: null, hangout_link: null, start_date_time: null, start_date: null, end_date_time: null, end_date: null, attendees: [], conference_entry_points: [], transparency: null, ...f, extra: made.extra } as any) as EventRow;
    return c.json(resource(row, cal, email));
  });

  app.get("/calendar/v3/calendars/:calendarId/events/:eventId", (c: any) => {
    const email = who(c);
    if (!email) return unauth();
    const cal = calOf(email, c.req.param("calendarId"));
    if (!cal) return notFound();
    const row = rowOf(email, cal, c.req.param("eventId"));
    return row ? c.json(resource(row, cal, email)) : notFound();
  });

  const change = (replace: boolean) => async (c: any) => {
    const email = who(c);
    if (!email) return unauth();
    const cal = calOf(email, c.req.param("calendarId"));
    if (!cal) return notFound();
    const row = rowOf(email, cal, c.req.param("eventId"));
    if (!row) return notFound();
    if (row.status === "cancelled") return gErr(410, "Resource has been deleted", { reason: "deleted" });
    const b = await c.req.json().catch(() => null);
    if (!b || typeof b !== "object") return gErr(400, "Bad Request", { reason: "badRequest" });
    if (replace && (!b.start || !b.end)) return gErr(400, `Missing ${b.start ? "end" : "start"} time.`, { reason: "required" });
    const made = fieldsFrom(b, row, replace);
    if (made instanceof Response) return made;
    const merged: any = { ...row, ...made.fields };
    if (!(ms(merged.end_date_time, merged.end_date) > ms(merged.start_date_time, merged.start_date)) && !(merged.start_date && merged.end_date)) return gErr(400, "The specified time range is empty.", { reason: "timeRangeEmpty" });
    made.extra.sequence = (row.extra?.sequence ?? 0) + 1;
    if (replace) {
      merged.attendees ??= [];
    }
    const next = gs.calendarEvents.update(row.id, { ...made.fields, extra: made.extra } as any) as EventRow;
    return c.json(resource(next, cal, email));
  };
  app.patch("/calendar/v3/calendars/:calendarId/events/:eventId", change(false));
  app.put("/calendar/v3/calendars/:calendarId/events/:eventId", change(true));

  app.delete("/calendar/v3/calendars/:calendarId/events/:eventId", (c: any) => {
    const email = who(c);
    if (!email) return unauth();
    const cal = calOf(email, c.req.param("calendarId"));
    if (!cal) return notFound();
    const row = rowOf(email, cal, c.req.param("eventId"));
    if (!row) return notFound();
    if (row.status === "cancelled") return gErr(410, "Resource has been deleted", { reason: "deleted" });
    // Kept as a `cancelled` marker so an incremental sync can tell the app it went away.
    gs.calendarEvents.update(row.id, { status: "cancelled" });
    return c.body(null, 204);
  });

  /* ----- free / busy ----- */
  app.post("/calendar/v3/freeBusy", async (c: any) => {
    const email = who(c);
    if (!email) return unauth();
    const b = await c.req.json().catch(() => null);
    if (!b?.timeMin || !b?.timeMax) return gErr(400, "The specified time range is empty.", { reason: "badRequest" });
    const min = Date.parse(b.timeMin);
    const max = Date.parse(b.timeMax);
    if (Number.isNaN(min) || Number.isNaN(max)) return gErr(400, "Bad Request", { reason: "badRequest" });
    const out: Record<string, any> = {};
    for (const item of Array.isArray(b.items) ? b.items : []) {
      const cal = typeof item?.id === "string" ? calOf(email, item.id) : undefined;
      if (!cal) {
        out[item?.id ?? ""] = { errors: [{ domain: "global", reason: "notFound" }], busy: [] };
        continue;
      }
      const spans = (gs.calendarEvents.findBy("calendar_google_id", cal.google_id).filter((e) => e.user_email === email && e.status !== "cancelled" && e.transparency !== "transparent") as EventRow[])
        .map((e) => [Math.max(timeOf(e), min), Math.min(endOf(e), max)] as const)
        .filter(([s, e]) => e > s)
        .sort((x, y) => x[0] - y[0]);
      const merged: Array<[number, number]> = [];
      for (const [s, e] of spans) {
        const last = merged[merged.length - 1];
        if (last && s <= last[1]) last[1] = Math.max(last[1], e);
        else merged.push([s, e]);
      }
      out[item.id] = { busy: merged.map(([s, e]) => ({ start: iso(s), end: iso(e) })) };
    }
    return c.json({ kind: "calendar#freeBusy", timeMin: b.timeMin, timeMax: b.timeMax, calendars: out });
  });
}
