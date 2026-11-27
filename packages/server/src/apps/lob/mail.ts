/**
 * Postcards and letters: create, retrieve, list, cancel, and the tracking events a piece collects on its way.
 *
 *   POST/GET /v1/postcards, GET/DELETE /v1/postcards/:id        psc_...
 *   POST/GET /v1/letters,   GET/DELETE /v1/letters/:id          ltr_...
 *
 * The answer has the same keys, in the same order, as Lob's own (checked against its test mode), and passes the
 * official SDK's strict checks (id shapes, signed asset links). Like Lob's test mode, a new piece has no tracking
 * events; "A postcard is delivered" (a trigger) adds them one scan at a time and sends each one's webhook.
 */
import { json, lkOf, type FakeApp, type FakeContext, type Lk } from "../../define-app.js";
import { addressLabel, findAddress, formatAddress, makeAddress, readAddress, type AddressFields } from "./addresses.js";
import { emitMailEvent } from "./hooks.js";
import { MAIL_TYPES, POSTCARD_SIZES, STEPS, type AddressRec, type LobState, type MailRec, type TrackingRec } from "./state.js";
import { DAY_MS, asObject, assetUrl, bodyOf, dayOf, filterOf, invalid, iso, isObj, listResponse, lobError, newId, notFound, parseSendDate, plural, stableId } from "./util.js";
import { inDateRange } from "./addresses.js";

type Kind = MailRec["kind"];
const FOLDER = { postcard: "postcards", letter: "letters" } as const;
const PREFIX = { postcard: "psc", letter: "ltr" } as const;
const CLIP = 4000;
const JSON_TYPE = { "content-type": "application/json; charset=utf-8" };

/* ---------------------------------------------------------------------------------------------------------------- */
/* how a piece looks over the API                                                                                   */
/* ---------------------------------------------------------------------------------------------------------------- */

const isTemplate = (s: string | null) => !!s && /^tmpl_[A-Za-z0-9]+$/.test(s);
const versionOf = (lk: Lk<LobState>, m: MailRec, side: string) => `vrsn_${stableId(lk, "x", `${m.id}:${side}`).slice(2)}`;

function formatTracking(t: TrackingRec) {
  return { id: t.id, type: "normal", name: t.name, details: null, location: t.location, time: iso(t.time), date_created: iso(t.createdAt), date_modified: iso(t.createdAt), object: "tracking_event" };
}

/** A piece's PDF is "processed" for a moment and then "rendered", as Lob's is. */
const statusOf = (lk: Lk<LobState>, m: MailRec) => (lk.now() - m.createdAt < 3000 ? "processed" : "rendered");

export function formatMail(lk: Lk<LobState>, m: MailRec): Record<string, unknown> {
  const st = lk.state;
  const to = findAddress(st, m.toId);
  const from = m.fromId ? findAddress(st, m.fromId) : undefined;
  const folder = FOLDER[m.kind];
  const thumbs = (n: number) => Array.from({ length: n }, (_x, i) => ({ small: assetUrl(lk, folder, m.id, `_thumb_small_${i + 1}.png`), medium: assetUrl(lk, folder, m.id, `_thumb_medium_${i + 1}.png`), large: assetUrl(lk, folder, m.id, `_thumb_large_${i + 1}.png`) }));
  const common = {
    status: statusOf(lk, m),
    failure_reason: null,
    url: assetUrl(lk, folder, m.id, ".pdf"),
    raw_url: assetUrl(lk, folder, m.id, "_raw.pdf"),
  };
  const tail = {
    expected_delivery_date: dayOf(m.sendDate + (m.mailType === "usps_standard" ? 12 : 8) * DAY_MS),
    date_created: iso(m.createdAt),
    date_modified: iso(m.modifiedAt),
    completed_at: null,
    send_date: iso(m.sendDate),
    to_be_expunged_date: iso(m.sendDate + 90 * DAY_MS),
    use_type: m.useType,
    qr_code: null,
    usps_campaign_id: null,
    is_creative_proof: false,
    fsc: false,
    lob_credits_funding_status: null,
    is_dashboard: false,
    print_speed: "core",
  };
  const events = m.events.map(formatTracking);
  const out: Record<string, unknown> =
    m.kind === "postcard"
      ? {
          id: m.id,
          description: m.description,
          metadata: m.metadata,
          to: to ? formatAddress(to, "to") : null,
          ...(from ? { from: formatAddress(from, "from") } : {}),
          ...common,
          front_template_id: isTemplate(m.front) ? m.front : null,
          back_template_id: isTemplate(m.back) ? m.back : null,
          front_template_version_id: isTemplate(m.front) ? versionOf(lk, m, "front") : null,
          back_template_version_id: isTemplate(m.back) ? versionOf(lk, m, "back") : null,
          campaign_id: null,
          carrier: "USPS",
          tracking_events: events,
          thumbnails: thumbs(2),
          merge_variables: m.mergeVariables,
          size: m.size,
          mail_type: m.mailType,
          ...tail,
        }
      : {
          id: m.id,
          description: m.description,
          metadata: m.metadata,
          to: to ? formatAddress(to, "to") : null,
          from: from ? formatAddress(from, "from") : null,
          color: m.color,
          double_sided: m.doubleSided,
          address_placement: m.addressPlacement,
          return_envelope: m.returnEnvelope,
          perforated_page: null,
          custom_envelope: null,
          extra_service: m.extraService,
          mail_type: m.mailType,
          ...common,
          merge_variables: m.mergeVariables,
          // Only a letter made from a saved HTML template names one (Lob's own letter example has neither field).
          ...(isTemplate(m.file) ? { template_id: m.file, template_version_id: versionOf(lk, m, "file") } : {}),
          campaign_id: null,
          carrier: "USPS",
          tracking_number: m.extraService ? `9407${stableId(lk, "x", m.id).replace(/\D/g, "").padEnd(18, "0").slice(0, 18)}` : null,
          tracking_events: events,
          thumbnails: thumbs(1),
          ...tail,
        };
  if (m.deleted) out.deleted = true;
  out.object = m.kind;
  return out;
}

/** "postcard to Maple Ridge HOA": what Activity and the triggers call a piece. */
export function mailLabel(lk: Lk<LobState>, m: MailRec): string {
  const to = findAddress(lk.state, m.toId);
  return `${m.kind} to ${to ? addressLabel(to) : "someone"}`;
}

/* ---------------------------------------------------------------------------------------------------------------- */
/* tracking                                                                                                         */
/* ---------------------------------------------------------------------------------------------------------------- */

/** The scan this piece gets next, or null when it has been delivered. */
export const nextStep = (m: MailRec) => STEPS[m.events.length] ?? null;

/** Give a piece its next scan. Returns the scan and its event name, or null when there is nothing left. */
export function advance(lk: Lk<LobState>, m: MailRec): { step: (typeof STEPS)[number]; tracking: TrackingRec } | null {
  const step = nextStep(m);
  if (!step) return null;
  const now = lk.now();
  const to = findAddress(lk.state, m.toId);
  const tracking: TrackingRec = { id: newId("evnt"), name: step.name, location: to && /^\d{5}/.test(to.zip) ? to.zip.slice(0, 5) : null, time: now, createdAt: now };
  m.events.push(tracking);
  m.modifiedAt = now;
  return { step, tracking };
}

/* ---------------------------------------------------------------------------------------------------------------- */
/* creating                                                                                                         */
/* ---------------------------------------------------------------------------------------------------------------- */

const IDEM_WINDOW = DAY_MS;

function idempotencyKeyOf(c: FakeContext): { key: string | null } | { error: Response } {
  const url = new URL(c.req.url);
  const h = c.req.header("idempotency-key") ?? null;
  const q = url.searchParams.get("idempotency_key") ?? url.searchParams.get("idempotency-key");
  if (h && q && h !== q) return { error: invalid("Only one idempotency key may be provided, in the Idempotency-Key header or the idempotency_key query parameter") };
  const key = h ?? q;
  if (key && key.length > 256) return { error: invalid("idempotency_key length must be less than or equal to 256 characters long") };
  return { key: key || null };
}

function artwork(value: unknown, field: string): { value: string } | { error: Response } {
  if (value === undefined || value === null || value === "") return { error: invalid(`${field} is required`) };
  if (typeof value !== "string") return { error: invalid("invalid payload") };
  const v = value.trim();
  if (/^tmpl_[A-Za-z0-9]+$/.test(v) || /^https?:\/\/\S+$/i.test(v) || /<[a-z!/][^>]*>/i.test(v)) return { value: v.slice(0, CLIP) };
  return { error: invalid("invalid payload") };
}

/** Where a `to` or `from` points: an address id, or an inline address to make. */
function readParty(lk: Lk<LobState>, raw: unknown, field: "to" | "from"): { id: string } | { fields: AddressFields } | { error: Response } {
  if (typeof raw === "string") {
    const rec = lk.state.addresses.find((a) => a.id === raw && !a.deleted);
    return rec ? { id: rec.id } : { error: notFound(`${field} address`) };
  }
  if (isObj(raw)) {
    const read = readAddress(raw, `${field}.`);
    return "error" in read ? read : { fields: read.fields };
  }
  return { error: invalid(`${field} must be one of [object, string]`) };
}

async function create(c: FakeContext, kind: Kind): Promise<Response> {
  const lk = lkOf<LobState>(c);
  const st = lk.state;
  const body = await bodyOf(c);
  const noun = kind === "postcard" ? "postcard" : "letter";
  const refuse = (res: Response, why: string) => {
    lk.note({ sentence: `Lob turned down a ${noun}`, title: kind === "postcard" ? "Mail a postcard" : "Send a letter", why: { text: why, linkLabel: "See how Lob answers", to: "/services/lob" }, attention: true });
    return res;
  };

  /* an idempotency key that was already used gives back the same piece */
  const idem = idempotencyKeyOf(c);
  if ("error" in idem) return refuse(idem.error, "Both an Idempotency-Key header and an idempotency_key parameter were sent, and they differ.");
  const idemKey = idem.key ? `${kind}:${idem.key}` : null;
  if (idemKey) {
    for (const [k, v] of Object.entries(st.idem)) if (lk.now() - v.at > IDEM_WINDOW) delete st.idem[k];
    const seen = st.idem[idemKey];
    const again = seen ? st.mail.find((m) => m.id === seen.id) : undefined;
    if (again) {
      lk.note({ sentence: `Sent back the ${mailLabel(lk, again)} that this idempotency key already made`, title: kind === "postcard" ? "Mail a postcard" : "Send a letter", idempotencyKey: idem.key ?? undefined });
      return json(formatMail(lk, again), 200, JSON_TYPE);
    }
  }

  /* what it needs, in the order Lob checks it */
  if (body.to === undefined || body.to === null || body.to === "") return refuse(invalid("to is required"), "The request has no `to`: an address id or an address.");
  const to = readParty(lk, body.to, "to");
  if ("error" in to) return refuse(to.error, "The `to` address wasn't valid or wasn't found.");
  let from: ReturnType<typeof readParty> | null = null;
  if (kind === "letter" && (body.from === undefined || body.from === null || body.from === "")) return refuse(invalid("from is required"), "A letter needs a `from` address.");
  if (body.from !== undefined && body.from !== null && body.from !== "") {
    from = readParty(lk, body.from, "from");
    if ("error" in from) return refuse(from.error, "The `from` address wasn't valid or wasn't found.");
  }
  let front: string | null = null;
  let back: string | null = null;
  let file: string | null = null;
  if (kind === "postcard") {
    const f = artwork(body.front, "front");
    if ("error" in f) return refuse(f.error, "The front of the postcard is missing, or isn't HTML, a link or a template id.");
    const b = artwork(body.back, "back");
    if ("error" in b) return refuse(b.error, "The back of the postcard is missing, or isn't HTML, a link or a template id.");
    front = f.value;
    back = b.value;
  } else {
    const f = artwork(body.file, "file");
    if ("error" in f) return refuse(f.error, "The letter has no `file`, or it isn't HTML, a link or a template id.");
    file = f.value;
    if (typeof body.color !== "boolean" && body.color !== "true" && body.color !== "false") return refuse(invalid("color is required"), "A letter needs `color` set to true or false.");
  }
  const size = kind === "postcard" ? (body.size === undefined || body.size === "" ? "4x6" : String(body.size)) : "";
  if (kind === "postcard" && !POSTCARD_SIZES.includes(size)) return refuse(invalid("size must be a valid postcard size"), "Postcards come in 4x6, 6x9 and 6x11.");
  const mailType = body.mail_type === undefined || body.mail_type === "" ? "usps_first_class" : String(body.mail_type);
  if (!MAIL_TYPES.includes(mailType)) return refuse(invalid(`mail_type must be one of [${MAIL_TYPES.join(", ")}]`), "mail_type is usps_first_class or usps_standard.");

  const now = lk.now();
  let sendDate = now;
  if (body.send_date !== undefined && body.send_date !== null && body.send_date !== "") {
    const t = parseSendDate(body.send_date);
    if (t === null) return refuse(invalid("send_date must be in ISO 8601 date format"), "send_date is a date like 2026-12-06 or a date and time.");
    const dateOnly = !/T/.test(String(body.send_date));
    if (dateOnly ? dayOf(t) < dayOf(now) : t < now - 60_000) return refuse(invalid("send_date cannot be in the past"), "send_date was a time that has already gone by.");
    if (t > now + 180 * DAY_MS) return refuse(invalid("send_date must not exceed 180 days from now"), "Lob schedules up to 180 days ahead.");
    sendDate = t;
  }
  const description = body.description === undefined || body.description === null || body.description === "" ? null : String(body.description);
  if (description && description.length > 255) return refuse(invalid("description length must be less than or equal to 255 characters long"), "description is limited to 255 characters.");
  const metaIn = asObject(body.metadata);
  const metadata: Record<string, string> = {};
  if (metaIn) {
    const entries = Object.entries(metaIn);
    if (entries.length > 20) return refuse(invalid("metadata must have 20 or fewer key-value pairs"), "metadata holds up to 20 pairs.");
    for (const [k, v] of entries) {
      if (typeof v !== "string") return refuse(invalid("!!metadata must contain string values"), "metadata values must be text.");
      metadata[k] = v;
    }
  }
  const mergeIn = asObject(body.merge_variables);
  if (mergeIn && JSON.stringify(mergeIn).length > 25000) return refuse(invalid("merge_variables must be less than or equal to 25000 characters"), "merge_variables is limited to 25,000 characters.");
  const useType = body.use_type === "marketing" || body.use_type === "operational" ? (body.use_type as string) : (typeof lk.settings.defaultUseType === "string" ? lk.settings.defaultUseType : null);
  if ((body.use_type === undefined || body.use_type === null || body.use_type === "") && !useType) {
    return refuse(
      invalid('Mail use_type must be one of "marketing" or "operational". Alternatively, an account admin can set the account default use type in Account Settings (see https://dashboard.lob.com/settings/account).', "mail_use_type_can_not_be_null"),
      "The request has no use_type and this sandbox has no default for it. Send use_type: \"marketing\" or \"operational\".",
    );
  }

  /* all good: make the addresses (inline ones are kept out of the address book) and the piece */
  const toRec: AddressRec = "id" in to ? findAddress(st, to.id)! : makeAddress(lk, to.fields, { inline: true });
  const fromRec: AddressRec | null = from ? ("id" in from ? findAddress(st, from.id)! : makeAddress(lk, from.fields, { inline: true })) : null;
  const m: MailRec = {
    kind,
    id: newId(PREFIX[kind]),
    createdAt: now,
    modifiedAt: now,
    description,
    metadata,
    toId: toRec.id,
    fromId: fromRec?.id ?? null,
    size,
    front,
    back,
    file,
    color: body.color === true || body.color === "true",
    doubleSided: body.double_sided === undefined ? true : body.double_sided === true || body.double_sided === "true",
    addressPlacement: typeof body.address_placement === "string" ? body.address_placement : "top_first_page",
    extraService: typeof body.extra_service === "string" && body.extra_service ? body.extra_service : null,
    returnEnvelope: body.return_envelope === true || body.return_envelope === "true",
    mailType,
    mergeVariables: mergeIn ?? null,
    sendDate,
    useType,
    deleted: false,
    events: [],
  };
  st.mail.push(m);
  if (idemKey) st.idem[idemKey] = { kind, id: m.id, at: now };

  const label = addressLabel(toRec);
  const scheduled = sendDate > now + 60_000;
  lk.note({
    sentence: scheduled ? `Scheduled a ${noun} to ${label} for ${dayOf(sendDate)}` : `Mailed a ${noun} to ${label}`,
    title: kind === "postcard" ? `Mail a postcard to ${label}` : `Send a letter to ${label}`,
    idempotencyKey: idem.key ?? undefined,
  });
  const resource = formatMail(lk, m);
  emitMailEvent(lk, m, "created", resource, `Told your app the ${noun} to ${label} was created`);
  return json(resource, 200, JSON_TYPE);
}

/* ---------------------------------------------------------------------------------------------------------------- */
/* routes                                                                                                           */
/* ---------------------------------------------------------------------------------------------------------------- */

function cancelWindowMs(lk: Lk<LobState>): number {
  const min = Number(lk.settings.cancellationWindowMinutes);
  return (Number.isFinite(min) && min >= 0 ? min : 5) * 60_000;
}

export function mountMail(app: FakeApp, kind: Kind) {
  const path = `/v1/${FOLDER[kind]}`;
  const noun = kind;

  app.post(path, (c) => create(c, kind));

  app.get(`${path}/:id`, (c) => {
    const lk = lkOf<LobState>(c);
    const m = lk.state.mail.find((x) => x.kind === kind && x.id === c.req.param("id"));
    if (!m) return notFound(noun);
    lk.note({ sentence: `Looked up the ${mailLabel(lk, m)}${m.events.length ? ` (${m.events[m.events.length - 1]!.name})` : ""}`, title: `Read ${noun} ${m.id}` });
    return json(formatMail(lk, m), 200, JSON_TYPE);
  });

  app.delete(`${path}/:id`, (c) => {
    const lk = lkOf<LobState>(c);
    const m = lk.state.mail.find((x) => x.kind === kind && x.id === c.req.param("id"));
    if (!m) return notFound(noun);
    const now = lk.now();
    const open = now < m.sendDate || (now - m.createdAt < cancelWindowMs(lk) && m.sendDate <= m.createdAt + 1000);
    if (m.deleted || m.events.length > 0 || !open) {
      const mins = cancelWindowMs(lk) / 60_000;
      lk.note({
        sentence: `Lob wouldn't cancel the ${mailLabel(lk, m)}`,
        title: `Cancel ${noun} ${m.id}`,
        why: {
          text: m.deleted ? "It was already canceled." : m.events.length ? "It is already on its way (it has tracking events)." : `The cancellation window is ${plural(mins, "minute")} and it has passed. Schedule with send_date to keep a longer window.`,
          linkLabel: "See how Lob answers",
          to: "/services/lob",
        },
        attention: true,
      });
      return lobError(422, `${noun} cannot be deleted`, "not_deletable");
    }
    m.deleted = true;
    m.modifiedAt = now;
    lk.note({ sentence: `Canceled the ${mailLabel(lk, m)}`, title: `Cancel ${noun} ${m.id}` });
    emitMailEvent(lk, m, "deleted", { id: m.id, deleted: true }, `Told your app the ${mailLabel(lk, m)} was canceled`);
    return json({ id: m.id, deleted: true }, 200, JSON_TYPE);
  });

  app.get(path, (c) => {
    const lk = lkOf<LobState>(c);
    const url = new URL(c.req.url);
    const meta = filterOf(url, "metadata");
    const created = filterOf(url, "date_created");
    const sendDate = filterOf(url, "send_date");
    const sizes = [...url.searchParams].flatMap(([k, v]) => (k === "size" || k === "size[]" ? v.replace(/[[\]"]/g, "").split(",").filter(Boolean) : []));
    const mailTypeFilter = url.searchParams.get("mail_type");
    const all = lk.state.mail.filter((m) => m.kind === kind && !m.deleted);
    const res = listResponse(
      lk,
      c,
      path,
      all,
      (m) => formatMail(lk, m),
      (m) => Object.entries(meta).every(([k, v]) => m.metadata[k] === v) && inDateRange(m.createdAt, created) && inDateRange(m.sendDate, sendDate) && (!sizes.length || sizes.includes(m.size)) && (!mailTypeFilter || m.mailType === mailTypeFilter),
    );
    if (res.status === 200) lk.note({ sentence: `Listed ${noun}s (${all.length} in all)`, title: `List ${noun}s` });
    return res;
  });
}
