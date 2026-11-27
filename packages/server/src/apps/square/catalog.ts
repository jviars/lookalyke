/**
 * The Square catalog: items with their variations, categories, taxes, discounts and the rest. Objects are upserted
 * with `#temporary` ids that Square swaps for real ones (answered as `id_mappings`), versions are milliseconds, and
 * every change sends catalog.version.updated.
 */
import { json, readBody, type FakeApp } from "../../define-app.js";
import { allCatalogObjects, findCatalogObject, nextVersion, type Lks } from "./state.js";
import { emitSquare } from "./webhooks.js";
import { asInt, clone, compact, E, idemGet, idemSet, iso, listBody, paginate, parseMoney, parseTime, route, upperId, usd, type J } from "./util.js";

export const CATALOG_TYPES = ["ITEM", "ITEM_VARIATION", "CATEGORY", "DISCOUNT", "TAX", "MODIFIER", "MODIFIER_LIST", "IMAGE", "PRICING_RULE", "PRODUCT_SET", "TIME_PERIOD", "MEASUREMENT_UNIT", "ITEM_OPTION", "ITEM_OPTION_VAL", "CUSTOM_ATTRIBUTE_DEFINITION", "QUICK_AMOUNTS_SETTINGS", "SUBSCRIPTION_PLAN", "SUBSCRIPTION_PLAN_VARIATION", "AVAILABILITY_PERIOD"];
const dataKey = (type: string) => `${type.toLowerCase()}_data`;

/**
 * What ListCatalog and SearchCatalogObjects answer when no types are asked for: "objects of all the top level types
 * ... Object types that are nested onto other object types are not included in the defaults. At the current API version
 * the default object types are: ITEM, CATEGORY, TAX, DISCOUNT, MODIFIER_LIST, PRICING_RULE, PRODUCT_SET, TIME_PERIOD,
 * MEASUREMENT_UNIT, SUBSCRIPTION_PLAN, ITEM_OPTION, CUSTOM_ATTRIBUTE_DEFINITION, QUICK_AMOUNT_SETTINGS." So an item's
 * variations (and modifiers, images, option values) come back only when their type is named.
 */
const DEFAULT_TYPES = new Set(["ITEM", "CATEGORY", "TAX", "DISCOUNT", "MODIFIER_LIST", "PRICING_RULE", "PRODUCT_SET", "TIME_PERIOD", "MEASUREMENT_UNIT", "SUBSCRIPTION_PLAN", "ITEM_OPTION", "CUSTOM_ATTRIBUTE_DEFINITION", "QUICK_AMOUNTS_SETTINGS"]);
const wanted = (o: J, types: string[] | undefined) => (types?.length ? types.includes(o.type) : DEFAULT_TYPES.has(o.type));

/** A short phrase for Activity: item "Spring cleanup", category "Yard services". */
export function objectPhrase(o: J): string {
  const d = o[dataKey(o.type)] ?? {};
  const name = d.name ?? d.title;
  return `${o.type === "ITEM" ? "item" : o.type === "ITEM_VARIATION" ? "variation" : o.type.toLowerCase().replace(/_/g, " ")}${name ? ` \u201c${name}\u201d` : ""}`;
}

/** Swap every `#temporary` id (wherever it appears: ids and references) for the real one. */
function swap(v: any, map: Map<string, string>): any {
  if (typeof v === "string") return map.get(v) ?? v;
  if (Array.isArray(v)) return v.map((x) => swap(x, map));
  if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, swap(x, map)]));
  return v;
}

function collectTempIds(o: J, out: Set<string>) {
  if (typeof o.id === "string" && o.id.startsWith("#")) out.add(o.id);
  for (const v of o.item_data?.variations ?? []) collectTempIds(v, out);
  // references to a temporary id that is defined somewhere else in the same call are found by `swap`
}

/**
 * Square's two rules for what an upsert is (UpsertCatalogObject reference and the "Update catalog objects" guide):
 *   - "For creates, the object ID must start with #." An id that is not a `#temporary` one has to be an object that
 *     exists. (The code Square answers for one that doesn't is not documented; this fake says NOT_FOUND.)
 *   - "To update an object, you must specify the object ID, version number, and type", and "you must provide the
 *     version number you received from Square. Otherwise, Square returns a 'version mismatch' error". Real Square
 *     first tries to merge a stale write and only fails when both sides changed the same field; this fake has no
 *     history to merge with, so any version but the current one is the mismatch. The HTTP status of that error is not
 *     documented either: the 409 this fake always used is kept.
 */
function checkWrite(raw: J, prev: J | undefined, fresh: Set<string>, at: string) {
  if (!prev) {
    if (!fresh.has(raw.id)) throw E.notFound(`Catalog object with ID \`${String(raw.id)}\` not found. To create an object, give it a temporary ID that starts with #.`, `${at}.id`);
    return;
  }
  if (raw.version === undefined || raw.version === null || asInt(raw.version) !== prev.version) throw E.conflict("VERSION_MISMATCH", "Object version does not match latest database version.", `${at}.version`);
}

function normalizeVariation(lk: Lks, raw: J, itemId: string, ordinal: number, prev: J | undefined, now: number, at: string): J {
  const d: J = { ...(raw.item_variation_data ?? {}) };
  if (!raw.item_variation_data) throw E.missing(`${at}.item_variation_data`);
  if (d.price_money) d.price_money = parseMoney(d.price_money, `${at}.item_variation_data.price_money`);
  const out: J = {
    type: "ITEM_VARIATION",
    id: raw.id,
    updated_at: iso(now),
    created_at: prev?.created_at ?? iso(now),
    version: nextVersion(lk),
    is_deleted: false,
    present_at_all_locations: raw.present_at_all_locations ?? true,
    ...(raw.absent_at_location_ids ? { absent_at_location_ids: raw.absent_at_location_ids } : {}),
    item_variation_data: {
      ...d,
      item_id: itemId,
      name: d.name ?? "Regular",
      ordinal: d.ordinal ?? ordinal,
      pricing_type: d.pricing_type ?? (d.price_money ? "FIXED_PRICING" : "VARIABLE_PRICING"),
      sellable: d.sellable ?? true,
      stockable: d.stockable ?? true,
    },
  };
  return compact(out);
}

/** Make or change one object (with the variations an item carries). `at` is the field path used in error messages. */
function upsertOne(lk: Lks, raw: J, at: string, now: number, fresh: Set<string>): J {
  if (!raw || typeof raw !== "object") throw E.missing(at);
  const type = String(raw.type ?? "");
  if (!type) throw E.missing(`${at}.type`);
  if (!CATALOG_TYPES.includes(type)) throw E.invalid(`${at}.type`, `Unknown catalog object type ${type}.`);
  if (!raw.id) throw E.missing(`${at}.id`);
  if (type === "ITEM_VARIATION") return upsertVariation(lk, raw, at, now, fresh);
  const data: J | undefined = raw[dataKey(type)];
  if (!data || typeof data !== "object") throw E.missing(`${at}.${dataKey(type)}`);
  if (["ITEM", "CATEGORY", "DISCOUNT", "TAX", "MODIFIER_LIST", "MODIFIER"].includes(type) && !String(data.name ?? "").trim()) throw E.missing(`${at}.${dataKey(type)}.name`);

  const prev = lk.state.catalog.find((o) => o.id === raw.id);
  if (prev && prev.type !== type) throw E.bad(`Object ${raw.id} is a ${prev.type}, not a ${type}.`, `${at}.type`);
  checkWrite(raw, prev, fresh, at);

  const out: J = {
    type,
    id: raw.id,
    updated_at: iso(now),
    created_at: prev?.created_at ?? iso(now),
    version: nextVersion(lk),
    is_deleted: false,
    present_at_all_locations: raw.present_at_all_locations ?? true,
    ...(raw.absent_at_location_ids ? { absent_at_location_ids: raw.absent_at_location_ids } : {}),
  };
  if (type === "ITEM") {
    const vars: J[] = data.variations ?? [];
    if (!vars.length) throw E.bad("An item must have at least one variation.", `${at}.item_data.variations`);
    const prevVars: J[] = prev?.item_data?.variations ?? [];
    out.item_data = {
      is_taxable: true,
      visibility: "PUBLIC",
      product_type: "REGULAR",
      skip_modifier_screen: false,
      ...data,
      variations: vars.map((v, i) => {
        if (!v.id) throw E.missing(`${at}.item_data.variations[${i}].id`);
        if (v.type && v.type !== "ITEM_VARIATION") throw E.invalid(`${at}.item_data.variations[${i}].type`, "Variations must be of type ITEM_VARIATION.");
        return normalizeVariation(lk, v, raw.id, i + 1, prevVars.find((p) => p.id === v.id), now, `${at}.item_data.variations[${i}]`);
      }),
    };
  } else {
    out[dataKey(type)] = type === "TAX" ? { calculation_phase: "TAX_SUBTOTAL_PHASE", inclusion_type: "ADDITIVE", enabled: true, ...data } : type === "DISCOUNT" ? { discount_type: data.percentage ? "FIXED_PERCENTAGE" : "FIXED_AMOUNT", ...data } : data;
    if (type === "DISCOUNT" && out.discount_data.amount_money) out.discount_data.amount_money = parseMoney(out.discount_data.amount_money, `${at}.discount_data.amount_money`);
  }
  if (prev) lk.state.catalog[lk.state.catalog.indexOf(prev)] = out;
  else lk.state.catalog.push(out);
  return out;
}

/** A variation sent on its own goes into the item it names. */
function upsertVariation(lk: Lks, raw: J, at: string, now: number, fresh: Set<string>): J {
  const itemId = raw.item_variation_data?.item_id;
  const item = lk.state.catalog.find((o) => o.id === itemId && o.type === "ITEM");
  if (!item) throw E.notFound(`Item \`${String(itemId)}\` was not found.`, `${at}.item_variation_data.item_id`);
  const vars: J[] = item.item_data.variations;
  const i = vars.findIndex((v) => v.id === raw.id);
  checkWrite(raw, vars[i], fresh, at);
  const made = normalizeVariation(lk, raw, item.id, i >= 0 ? vars[i]!.item_variation_data.ordinal : vars.length + 1, vars[i], now, at);
  if (i >= 0) vars[i] = made;
  else vars.push(made);
  item.version = nextVersion(lk);
  item.updated_at = iso(now);
  return made;
}

/** The catalog changed: say so, once per call. */
function touched(lk: Lks, now: number, silent = false) {
  lk.state.catalogUpdatedAt = now;
  if (silent) return;
  emitSquare(lk, "catalog.version.updated", "catalog_version", "catalog_version", { catalog_version: { updated_at: iso(now) } }, "Sent catalog.version.updated");
}

export function upsertObjects(lk: Lks, objects: J[], prefix: (i: number) => string, silent = false): { objects: J[]; id_mappings: J[] } {
  const temps = new Set<string>();
  for (const o of objects) if (o && typeof o === "object") collectTempIds(o, temps);
  const map = new Map<string, string>();
  for (const t of temps) map.set(t, upperId(24));
  const now = lk.now();
  const fresh = new Set(map.values());
  const made = objects.map((o, i) => upsertOne(lk, swap(o, map), prefix(i), now, fresh));
  touched(lk, now, silent);
  return { objects: made.map(clone), id_mappings: [...map].map(([client_object_id, object_id]) => ({ client_object_id, object_id })) };
}

/* ------------------------------------------------------------------ */
/* Reading                                                             */
/* ------------------------------------------------------------------ */

function related(lk: Lks, objs: J[]): J[] {
  const ids = new Set<string>();
  for (const o of objs) {
    if (o.type === "ITEM") {
      const d = o.item_data;
      if (d.category_id) ids.add(d.category_id);
      for (const c of d.categories ?? []) ids.add(c.id);
      for (const t of d.tax_ids ?? []) ids.add(t);
      for (const m of d.modifier_list_info ?? []) ids.add(m.modifier_list_id);
    } else if (o.type === "ITEM_VARIATION") ids.add(o.item_variation_data.item_id);
  }
  const have = new Set(objs.map((o) => o.id));
  return [...ids].filter((i) => !have.has(i)).map((i) => findCatalogObject(lk.state, i)).filter(Boolean).map((o) => clone(o as J));
}

const attr = (o: J, name: string): unknown => {
  const d = o[dataKey(o.type)] ?? {};
  if (name in d) return d[name];
  if (name === "category_id" && o.type === "ITEM") return d.category_id ?? d.categories?.[0]?.id;
  return o[name];
};
const same = (a: unknown, b: unknown) => (typeof a === "string" && typeof b === "string" ? a.toLowerCase() === b.toLowerCase() : JSON.stringify(a) === JSON.stringify(b));
const searchable = (o: J) => [attr(o, "name"), attr(o, "description"), attr(o, "sku"), ...(o.type === "ITEM" ? (o.item_data.variations ?? []).flatMap((v: J) => [v.item_variation_data?.name, v.item_variation_data?.sku]) : [])].filter(Boolean).join(" ").toLowerCase();

function runSearch(lk: Lks, body: J): J[] {
  const types: string[] | undefined = Array.isArray(body.object_types) && body.object_types.length ? body.object_types : undefined;
  const begin = parseTime(body.begin_time, "begin_time");
  const q: J = body.query ?? {};
  let list = allCatalogObjects(lk.state).filter((o) => wanted(o, types) && (begin === null || Date.parse(o.updated_at) > begin));
  if (q.exact_query) list = list.filter((o) => same(attr(o, q.exact_query.attribute_name), q.exact_query.attribute_value));
  if (q.prefix_query) list = list.filter((o) => String(attr(o, q.prefix_query.attribute_name) ?? "").toLowerCase().startsWith(String(q.prefix_query.attribute_prefix ?? "").toLowerCase()));
  if (q.set_query) list = list.filter((o) => (q.set_query.attribute_values ?? []).some((v: unknown) => same(attr(o, q.set_query.attribute_name), v)));
  if (q.range_query) list = list.filter((o) => {
    const n = Number(attr(o, q.range_query.attribute_name));
    return Number.isFinite(n) && (q.range_query.attribute_min_value === undefined || n >= q.range_query.attribute_min_value) && (q.range_query.attribute_max_value === undefined || n <= q.range_query.attribute_max_value);
  });
  if (q.text_query) list = list.filter((o) => (q.text_query.keywords ?? []).every((k: string) => searchable(o).includes(String(k).toLowerCase())));
  if (q.items_for_tax_query) list = list.filter((o) => o.type === "ITEM" && (q.items_for_tax_query.tax_ids ?? []).some((t: string) => (o.item_data.tax_ids ?? []).includes(t)));
  if (q.sorted_attribute_query) {
    const { attribute_name: name, sort_order: order } = q.sorted_attribute_query;
    list = [...list].sort((a, b) => String(attr(a, name) ?? "").localeCompare(String(attr(b, name) ?? "")));
    if (order === "DESC") list.reverse();
  }
  return list;
}

function describeUpsert(objs: J[]): string {
  if (objs.length === 1) {
    const o = objs[0]!;
    const price = o.type === "ITEM" ? o.item_data.variations?.[0]?.item_variation_data?.price_money : undefined;
    return `Saved ${objectPhrase(o)}${price ? ` (${usd(price)})` : ""} to the Square catalog`;
  }
  const items = objs.filter((o) => o.type === "ITEM").length;
  return `Saved ${objs.length} catalog objects${items ? ` (${items} item${items === 1 ? "" : "s"})` : ""} to Square`;
}

export function mountCatalog(app: FakeApp) {
  app.post("/v2/catalog/object", route(async (c, lk: Lks) => {
    const body = await readBody(c);
    if (!body.idempotency_key) throw E.missing("idempotency_key");
    if (!body.object) throw E.missing("object");
    const replay = idemGet(lk.state, "catalog", body.idempotency_key, body);
    if (replay?.body) return json(replay.body);
    const { objects, id_mappings } = upsertObjects(lk, [body.object], () => "object");
    const reply = compact({ catalog_object: objects[0], id_mappings: id_mappings.length ? id_mappings : undefined });
    idemSet(lk.state, "catalog", body.idempotency_key, body, { body: reply });
    lk.note({ sentence: describeUpsert(objects), title: "Save catalog object", idempotencyKey: body.idempotency_key });
    return json(reply);
  }));

  app.post("/v2/catalog/batch-upsert", route(async (c, lk: Lks) => {
    const body = await readBody(c);
    if (!body.idempotency_key) throw E.missing("idempotency_key");
    if (!Array.isArray(body.batches) || !body.batches.length) throw E.missing("batches");
    const replay = idemGet(lk.state, "catalog", body.idempotency_key, body);
    if (replay?.body) return json(replay.body);
    const flat: J[] = [];
    const at: string[] = [];
    body.batches.forEach((b: J, bi: number) => (b?.objects ?? []).forEach((o: J, oi: number) => (flat.push(o), at.push(`batches[${bi}].objects[${oi}]`))));
    if (!flat.length) throw E.missing("batches[0].objects");
    const { objects, id_mappings } = upsertObjects(lk, flat, (i) => at[i]!);
    const reply = compact({ objects, updated_at: iso(lk.now()), id_mappings: id_mappings.length ? id_mappings : undefined });
    idemSet(lk.state, "catalog", body.idempotency_key, body, { body: reply });
    lk.note({ sentence: describeUpsert(objects), title: "Save catalog objects", idempotencyKey: body.idempotency_key });
    return json(reply);
  }));

  app.get("/v2/catalog/list", route((c, lk: Lks) => {
    const q = new URL(c.req.url).searchParams;
    const types = q.get("types")?.split(",").map((t) => t.trim().toUpperCase()).filter(Boolean);
    for (const t of types ?? []) if (!CATALOG_TYPES.includes(t)) throw E.invalid("types", `Unknown catalog object type ${t}.`);
    const list = allCatalogObjects(lk.state).filter((o) => wanted(o, types));
    const { items, cursor } = paginate(list, q.get("cursor"), undefined, 100);
    lk.note({ sentence: `Listed the Square catalog${types?.length ? ` (${types.join(", ").toLowerCase()})` : ""}: ${list.length} object${list.length === 1 ? "" : "s"}`, title: "List catalog" });
    return json(listBody("objects", items.map(clone), cursor));
  }));

  app.get("/v2/catalog/object/:id", route((c, lk: Lks) => {
    const o = findCatalogObject(lk.state, c.req.param("id"));
    if (!o) throw E.notFound(`Object with id \`${c.req.param("id")}\` not found.`);
    const withRelated = new URL(c.req.url).searchParams.get("include_related_objects") === "true";
    const rel = withRelated ? related(lk, [o]) : [];
    lk.note({ sentence: `Read ${objectPhrase(o)} from the Square catalog`, title: "Read catalog object" });
    return json(compact({ object: clone(o), related_objects: rel.length ? rel : undefined }));
  }));

  const remove = (lk: Lks, ids: string[]) => {
    const gone: string[] = [];
    for (const id of ids) {
      const top = lk.state.catalog.findIndex((o) => o.id === id);
      if (top >= 0) {
        const o = lk.state.catalog[top]!;
        gone.push(id, ...(o.type === "ITEM" ? (o.item_data.variations ?? []).map((v: J) => v.id) : []));
        lk.state.catalog.splice(top, 1);
        continue;
      }
      const item = lk.state.catalog.find((o) => o.type === "ITEM" && (o.item_data.variations ?? []).some((v: J) => v.id === id));
      if (item) {
        item.item_data.variations = item.item_data.variations.filter((v: J) => v.id !== id);
        item.version = nextVersion(lk);
        gone.push(id);
      }
    }
    const now = lk.now();
    if (gone.length) touched(lk, now);
    return { deleted_object_ids: gone, deleted_at: iso(now) };
  };

  app.delete("/v2/catalog/object/:id", route((c, lk: Lks) => {
    const o = findCatalogObject(lk.state, c.req.param("id"));
    if (!o) throw E.notFound(`Object with id \`${c.req.param("id")}\` not found.`);
    const phrase = objectPhrase(o);
    const reply = remove(lk, [o.id]);
    lk.note({ sentence: `Deleted ${phrase} from the Square catalog`, title: "Delete catalog object" });
    return json(reply);
  }));

  app.post("/v2/catalog/batch-delete", route(async (c, lk: Lks) => {
    const body = await readBody(c);
    if (!Array.isArray(body.object_ids) || !body.object_ids.length) throw E.missing("object_ids");
    const reply = remove(lk, body.object_ids);
    lk.note({ sentence: `Deleted ${reply.deleted_object_ids.length} object${reply.deleted_object_ids.length === 1 ? "" : "s"} from the Square catalog`, title: "Delete catalog objects" });
    return json(listBody("deleted_object_ids", reply.deleted_object_ids, undefined, { deleted_at: reply.deleted_at }));
  }));

  app.post("/v2/catalog/batch-retrieve", route(async (c, lk: Lks) => {
    const body = await readBody(c);
    if (!Array.isArray(body.object_ids) || !body.object_ids.length) throw E.missing("object_ids");
    const objs = body.object_ids.map((i: string) => findCatalogObject(lk.state, i)).filter(Boolean) as J[];
    const rel = body.include_related_objects ? related(lk, objs) : [];
    return json(listBody("objects", objs.map(clone), undefined, rel.length ? { related_objects: rel } : {}));
  }));

  app.post("/v2/catalog/search", route(async (c, lk: Lks) => {
    const body = await readBody(c);
    const list = runSearch(lk, body);
    const { items, cursor } = paginate(list, body.cursor, body.limit, 1000);
    const rel = body.include_related_objects ? related(lk, items) : [];
    lk.note({ sentence: `Searched the Square catalog (${list.length} found)`, title: "Search catalog" });
    return json(compact({ ...listBody("objects", items.map(clone), cursor), ...(rel.length ? { related_objects: rel } : {}), latest_time: lk.state.catalogUpdatedAt ? iso(lk.state.catalogUpdatedAt) : undefined }));
  }));

  /** The newer item search: text, categories, product types. Answers items, and which of their variations matched. */
  app.post("/v2/catalog/search-catalog-items", route(async (c, lk: Lks) => {
    const body = await readBody(c);
    const words = String(body.text_filter ?? "").toLowerCase().split(/\s+/).filter(Boolean);
    let list = lk.state.catalog.filter((o) => o.type === "ITEM");
    if (words.length) list = list.filter((o) => words.every((w) => searchable(o).includes(w)));
    if (Array.isArray(body.category_ids) && body.category_ids.length) list = list.filter((o) => body.category_ids.some((id: string) => o.item_data.category_id === id || (o.item_data.categories ?? []).some((c2: J) => c2.id === id)));
    if (Array.isArray(body.product_types) && body.product_types.length) list = list.filter((o) => body.product_types.includes(o.item_data.product_type));
    list = [...list].sort((a, b) => String(a.item_data.name).localeCompare(String(b.item_data.name)));
    if (body.sort_order === "DESC") list.reverse();
    const { items, cursor } = paginate(list, body.cursor, body.limit, 100);
    lk.note({ sentence: `Searched Square items${body.text_filter ? ` for \u201c${body.text_filter}\u201d` : ""} (${list.length} found)`, title: "Search items" });
    return json(listBody("items", items.map(clone), cursor, { matched_variation_ids: items.flatMap((o) => o.item_data.variations.map((v: J) => v.id)) }));
  }));

  app.get("/v2/catalog/info", route(() => json({ limits: { batch_upsert_max_objects_per_batch: 1000, batch_upsert_max_total_objects: 10000, batch_retrieve_max_object_ids: 1000, search_max_page_limit: 1000, batch_delete_max_object_ids: 200, update_item_taxes_max_item_ids: 100, update_item_taxes_max_taxes_to_enable: 360, update_item_taxes_max_taxes_to_disable: 360, update_item_modifier_lists_max_item_ids: 100, update_item_modifier_lists_max_modifier_lists_to_enable: 100, update_item_modifier_lists_max_modifier_lists_to_disable: 100 } })));
}
