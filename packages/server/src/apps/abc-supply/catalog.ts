/**
 * Products, branches and prices, in the shapes ABC publishes at apidocs.abcsupply.com:
 *
 *   GET  /api/product/v1/items/:itemNumber                         one item (get-item): ?embed=branches,variations &familyItems=true
 *   GET  /api/product/v1/items                                     the whole catalogue, paged (get-all-items)
 *   GET  /api/product/v1/availability/items/:itemNumber/branches   the branches where an item can be bought (get-item-availability)
 *   GET  /api/location/v1/branches                                 branches near a point (?lat&long&distance) or in a state (?state) (search-branches)
 *   GET  /api/location/v1/branches/:branchNumber                   one branch, with what it sells and the branches near it (get-branch)
 *   POST /api/pricing/v2/prices                                    price a list of items for a ship-to at a branch (price-items)
 */
import { json, lkOf, type FakeApp, type FakeContext, type Lk } from "../../define-app.js";
import { BRANCHES, FAMILIES, ITEMS, availableAt, branchName, findBranch, findItem, nearest, priceFor, stockAt, type Branch } from "./data.js";
import { need } from "./oauth.js";
import { branchLink, embedOf, rawItem } from "./search.js";
import type { AbcState } from "./state.js";
import { abcError, isObj, jsonBody, pageOf, plural, Problems, str, say } from "./util.js";

export const indexOf = (st: AbcState, itemNumber: string) => st.priceIndex[itemNumber] ?? 1;

const notFound = (what: string, field: string, value: string) => abcError(404, `${what} ${value} was not found`, [{ field, message: `${what} ${value} was not found` }]);

/** A branch named in a request body, noting what is wrong with it in `problems`. */
export function branchIn(raw: unknown, field: string, problems: Problems): Branch | null {
  const num = str(raw);
  if (!num) {
    problems.add(field, "is required");
    return null;
  }
  const b = findBranch(num);
  if (!b) problems.add(field, `Branch ${num} was not found`);
  return b ?? null;
}

/* ---------------------------------------------------------------------------------------------------------------- */
/* products                                                                                                         */
/* ---------------------------------------------------------------------------------------------------------------- */

function getItem(c: FakeContext): Response {
  const lk = lkOf<AbcState>(c);
  const denied = need(c, "product.read");
  if (denied) return denied;
  const num = decodeURIComponent(c.req.param("itemNumber") ?? "");
  const item = findItem(num);
  if (!item) {
    say(lk, { sentence: `Looked for item ${num} and ABC Supply doesn't have it`, title: `Look up ${num}`, why: { text: "There is no item with that number in the catalogue. The roofing range is listed under GET /api/product/v1/items.", linkLabel: "See Saved data", to: "/services/abc-supply" }, attention: true });
    return notFound("Item", "itemNumber", num);
  }
  const q = new URL(c.req.url).searchParams;
  say(lk, { sentence: `Looked up item ${item.itemNumber}: ${item.description}`, title: `Look up ${item.itemNumber}` });
  return json(rawItem(lk, item, { embed: embedOf(q.get("embed")), familyItems: q.get("familyItems") === "true" }));
}

/** GET /items: the full catalogue. `sinceLastModifiedDateTime` asks only for what changed since then (at most 7 days back). */
function listItems(c: FakeContext): Response {
  const lk = lkOf<AbcState>(c);
  const denied = need(c, "product.read");
  if (denied) return denied;
  const q = new URL(c.req.url).searchParams;
  let items = ITEMS;
  const since = q.get("sinceLastModifiedDateTime");
  if (since !== null) {
    const t = Date.parse(since);
    if (!Number.isFinite(t) || !/^\d{4}-\d{2}-\d{2}T/.test(since)) return abcError(400, "Request validation failed", [{ field: "sinceLastModifiedDateTime", message: "must be an ISO 8601 date-time like 2025-12-31T13:00:00.000Z" }]);
    if (t < lk.now() - 7 * 24 * 3600_000) return abcError(400, "Request validation failed", [{ field: "sinceLastModifiedDateTime", message: "must be 7 days in the past or less" }]);
    items = []; // this catalogue never changes, so nothing has been modified since
  }
  // "The maximum allowed value is 1000."
  const page = pageOf(items, { itemsPerPage: q.get("itemsPerPage"), pageNumber: q.get("pageNumber") }, { dflt: 20, max: 1000 });
  if ("error" in page) return page.error;
  const options = { embed: embedOf(q.get("embed")), familyItems: q.get("familyItems") === "true" };
  say(lk, { sentence: since !== null ? `Asked which ABC Supply items changed since ${since.slice(0, 10)} (none)` : `Listed ABC Supply items (${plural(page.items.length, "item")} of ${items.length})`, title: "List items" });
  return json({ pagination: page.pagination, items: page.items.map((i) => rawItem(lk, i, options)) });
}

/** The branches where an item can be bought today. An item nobody carries, or no such item, is an empty list (200), as ABC documents it. */
function itemAvailability(c: FakeContext): Response {
  const lk = lkOf<AbcState>(c);
  const denied = need(c, "product.read");
  if (denied) return denied;
  const num = decodeURIComponent(c.req.param("itemNumber") ?? "");
  const item = findItem(num);
  const at = item ? BRANCHES.filter((b) => availableAt(item, b)) : [];
  say(lk, { sentence: item ? `Checked where ${item.itemNumber} is available (${plural(at.length, "branch", "branches")})` : `Checked where ${num} is available: ABC Supply has no such item`, title: `Availability of ${num}`, ...(item ? {} : { attention: true }) });
  return json({ branches: at.map((b) => ({ number: b.number, links: { self: branchLink(lk, b.number) }, isDimensional: false, variations: [] })) });
}

/* ---------------------------------------------------------------------------------------------------------------- */
/* branches                                                                                                         */
/* ---------------------------------------------------------------------------------------------------------------- */

/** A branch as the Location API shows it. `miles` is set when it was found by distance from a point. */
export function formatBranch(lk: Lk<any>, b: Branch, o: { miles?: number; detail?: boolean } = {}) {
  const website = `https://www.abcsupply.com/locations/location/?id=${b.number}`;
  const email = (who: string) => `${who}@abcsupply.example`;
  const hours = [{ type: "Branch Hours", days: "Mon - Fri", open: b.weekdays[0], close: b.weekdays[1], notes: "Weekday Hours" }];
  if (b.saturday) hours.push({ type: "Branch Hours", days: "Sat", open: b.saturday[0], close: b.saturday[1], notes: "Weekend Hours" });
  const out: Record<string, unknown> = {
    branch: { number: b.number, name: branchName(b), storefront: "abc", ...(o.miles !== undefined ? { distance: Math.round(o.miles * 100) / 100 } : {}), status: "open", type: "Branch" },
    address: { addressLine1: b.line1, addressLine2: null, addressLine3: null, city: b.city, state: b.state, postal: b.postalCode, country: "USA" },
    locale: { lat: String(b.latitude), long: String(b.longitude), timeZoneCode: "ET", timeZoneDescription: "America/New_York" },
    contact: { phones: [b.phone], emails: [email(`branch${b.number}`)], fax: null },
    manager: { firstName: b.manager[0], lastName: b.manager[1], email: email(`${b.manager[0]}.${b.manager[1]}`.toLowerCase()), title: "ABC Branch Manager", pictureUrl: null },
    hoursOfOperation: hours,
  };
  if (!o.detail) {
    out.links = { self: branchLink(lk, b.number), website };
    return out;
  }
  // Get Branch adds what the branch sells and offers, and the branches near it.
  const carried = FAMILIES.filter((f) => ITEMS.some((i) => i.family === f && stockAt(i, b) !== null));
  out.products = [{ productGroup: { name: "Roofing", description: "Roofing" }, categories: carried.map((name) => ({ name, description: name })) }];
  out.services = [{ type: "local", name: "Local Services", value: ["Next-Day Delivery Available", "Express Pickup"] }];
  out.links = { website };
  out.nearByBranches = nearest(b.latitude, b.longitude)
    .filter((n) => n.branch.number !== b.number)
    .slice(0, 3)
    .map((n) => ({ number: n.branch.number, name: branchName(n.branch), storefront: "abc", distance: n.miles, status: "open", links: { self: branchLink(lk, n.branch.number), website: `https://www.abcsupply.com/locations/location/?id=${n.branch.number}` } }));
  return out;
}

/**
 * Search Branches: by a point (`lat`, `long`, and `distance` in miles) or by `state`. The answer is a bare list, not a
 * page. ABC documents only those two ways to ask; with neither the fake lists every branch.
 */
function listBranches(c: FakeContext): Response {
  const lk = lkOf<AbcState>(c);
  const denied = need(c, "location.read");
  if (denied) return denied;
  const q = new URL(c.req.url).searchParams;
  const problems = new Problems();
  const num = (name: string, min: number, max: number) => {
    const raw = q.get(name);
    if (raw === null || raw.trim() === "") return undefined;
    const n = Number(raw);
    if (!Number.isFinite(n) || n < min || n > max) problems.add(name, `must be a number from ${min} to ${max}`);
    return n;
  };
  const lat = num("lat", -90, 90);
  const long = num("long", -180, 180);
  const distance = num("distance", 0, 25000);
  if ((lat === undefined) !== (long === undefined)) problems.add(lat === undefined ? "lat" : "long", "lat and long go together");
  const state = (q.get("state") ?? "").trim().toUpperCase();
  if (state && !/^[A-Z]{2}$/.test(state)) problems.add("state", "must be a two-letter state abbreviation, like OH");
  if (problems.any) return problems.response();

  if (lat !== undefined && long !== undefined) {
    const found = nearest(lat, long).filter((n) => distance === undefined || n.miles <= distance);
    say(lk, { sentence: `Found the ABC Supply branches ${distance === undefined ? "nearest" : `within ${distance} miles of`} ${lat}, ${long} (${found.length ? `${found[0]!.branch.name} first` : "none"})`, title: "Find branches near a point" });
    return json(found.map((n) => formatBranch(lk, n.branch, { miles: n.miles })));
  }
  const list = state ? BRANCHES.filter((b) => b.state === state) : BRANCHES;
  say(lk, { sentence: state ? `Listed ABC Supply branches in ${state} (${list.length})` : `Listed ABC Supply branches (${list.length})`, title: state ? `Find branches in ${state}` : "List branches" });
  return json(list.map((b) => formatBranch(lk, b)));
}

function getBranch(c: FakeContext): Response {
  const lk = lkOf<AbcState>(c);
  const denied = need(c, "location.read");
  if (denied) return denied;
  const num = c.req.param("branchNumber") ?? "";
  const b = findBranch(num);
  if (!b) return notFound("Branch", "branchNumber", num);
  say(lk, { sentence: `Looked up the ${b.name} branch`, title: `Look up branch ${b.number}` });
  return json(formatBranch(lk, b, { detail: true }));
}

/* ---------------------------------------------------------------------------------------------------------------- */
/* prices                                                                                                           */
/* ---------------------------------------------------------------------------------------------------------------- */

const PURPOSES = ["estimating", "quoting", "ordering"];
/** "there is a limit of 50 objects in the lines array" (since ABC's 2025-05-07 release). */
const MAX_PRICE_LINES = 50;
const USD = { code: "USD", symbol: "$" };

/**
 * POST /api/pricing/v2/prices. "The request must include branch number, Ship-To account number, request purpose, item
 * number, and quantity to price." A line that can't be priced still answers 200: its unitPrice is 0.00 and its status
 * says why ("HTTP status code 200 will be returned regardless of errors within line items").
 */
async function postPrices(c: FakeContext): Promise<Response> {
  const lk = lkOf<AbcState>(c);
  const denied = need(c, "pricing.read");
  if (denied) return denied;
  const read = await jsonBody(c);
  if ("error" in read) return read.error;
  const body = read.body;
  const problems = new Problems();
  const branch = branchIn(body.branchNumber, "branchNumber", problems);
  const shipToNumber = str(body.shipToNumber);
  if (!shipToNumber) problems.add("shipToNumber", "is required");
  const purpose = str(body.purpose);
  if (!purpose) problems.add("purpose", "is required");
  else if (!PURPOSES.includes(purpose)) problems.add("purpose", `must be one of ${PURPOSES.join(", ")}`);
  const lines = Array.isArray(body.lines) ? body.lines : null;
  if (!lines || !lines.length) problems.add("lines", "must contain at least one line");
  else if (lines.length > MAX_PRICE_LINES) problems.add("lines", `must contain no more than ${MAX_PRICE_LINES} lines`);
  if (problems.any || !branch || !lines) {
    say(lk, { sentence: "ABC Supply turned down a price request", title: "Look up prices", why: { text: problems.list.map((p) => `${p.field} ${p.message}`).join("; ") || "The request wasn't valid.", linkLabel: "See Connect", to: "/services/abc-supply" }, attention: true });
    return problems.response();
  }
  const out = lines.map((raw: unknown, i: number) => {
    const line = isObj(raw) ? raw : {};
    const id = str(line.id) || String(i + 1);
    const itemNumber = str(line.itemNumber);
    const quantity = Number(line.quantity);
    const item = itemNumber ? findItem(itemNumber) : undefined;
    // "If not provided, will default to the stocking unit of measure for the item."
    const uom = str(line.uom).toUpperCase() || item?.baseUom || null;
    const length = isObj(line.length) ? { length: line.length } : {};
    const base = { id, itemNumber: item?.itemNumber ?? itemNumber, quantity: Number.isFinite(quantity) ? quantity : null, uom };
    const na = (message: string) => ({ ...base, unitPrice: 0, currency: USD, ...length, status: { code: "Error", message } });
    if (!itemNumber) return na("itemNumber is required");
    if (!Number.isFinite(quantity) || quantity <= 0) return na("quantity must be greater than 0");
    // ABC's own words for an item it can't price: "Cannot price item AAE23AL?. Call for pricing."
    if (!item || stockAt(item, branch) === null) return na(`Cannot price item ${itemNumber}. Call for pricing.`);
    const unit = priceFor(item, branch, uom!, indexOf(lk.state, item.itemNumber));
    if (unit === null) return na(`Unit of measure ${uom} is not available for ${item.itemNumber}. Use ${item.uoms.map((u) => u.code).join(", ")}.`);
    return { ...base, unitPrice: unit, currency: USD, ...length, status: { code: "OK", message: "Priced Successfully" } };
  });
  const ok = out.filter((l) => l.status.code === "OK").length;
  const one = out.length === 1 ? out[0]! : null;
  say(lk, {
    sentence: one ? `Looked up price for ${one.itemNumber || "an item"} at ${branch.name} branch` : `Looked up prices for ${plural(out.length, "item")} at ${branch.name} branch${ok < out.length ? ` (${out.length - ok} not available)` : ""}`,
    title: one ? `Price ${one.itemNumber}` : "Look up prices",
  });
  // requestId "can only be returned if supplied in the request body"
  return json({ ...(typeof body.requestId === "string" ? { requestId: body.requestId } : {}), shipToNumber, branchNumber: branch.number, purpose, lines: out });
}

export function mountCatalog(app: FakeApp) {
  app.get("/api/product/v1/availability/items/:itemNumber/branches", itemAvailability);
  app.get("/api/product/v1/items/:itemNumber", getItem);
  app.get("/api/product/v1/items", listItems);
  app.get("/api/location/v1/branches/:branchNumber", getBranch);
  app.get("/api/location/v1/branches", listBranches);
  app.post("/api/pricing/v2/prices", postPrices);
}
