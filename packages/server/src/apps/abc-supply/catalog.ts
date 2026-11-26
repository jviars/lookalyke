/**
 * Products, branches and prices.
 *
 *   GET  /api/product/v1/items/:itemNumber           one item: units and their conversions, stock at each branch
 *   GET  /api/product/v1/items?search=&family=       the catalogue, paged
 *   GET  /api/location/v1/branches?postalCode=       branches, nearest first when a postal code is given
 *   GET  /api/location/v1/branches/:branchNumber
 *   POST /api/pricing/v2/prices                      price a list of items for a branch
 *
 * ABC Supply's partner API is not public, so these shapes are modelled from what is known of it and from how the
 * dashboard uses it; the notes say so.
 */
import { json, lkOf, type FakeApp, type FakeContext } from "../../define-app.js";
import { BRANCHES, FAMILIES, ITEMS, MAIN_BRANCH, availabilityStatus, findBranch, findItem, nearest, priceFor, stockAt, type Branch, type Item } from "./data.js";
import { need } from "./oauth.js";
import type { AbcState } from "./state.js";
import { abcError, isObj, jsonBody, paged, plural, Problems, str, say } from "./util.js";

export const indexOf = (st: AbcState, itemNumber: string) => st.priceIndex[itemNumber] ?? 1;

const uomJson = (item: Item) => item.uoms.map((u) => ({ code: u.code, description: u.description, conversion: { quantity: u.per, uom: item.baseUom } }));

/** An item as the Product API shows it. `branch` limits branchAvailability to one branch; with none, all of them. */
export function formatItem(st: AbcState, item: Item, branch?: Branch | null, withAvailability = true) {
  const main = stockAt(item, branch ?? MAIN_BRANCH);
  const out: Record<string, unknown> = {
    itemNumber: item.itemNumber,
    description: item.description,
    family: item.family,
    manufacturer: item.manufacturer,
    color: item.color,
    status: "Active",
    uom: item.baseUom,
    uoms: uomJson(item),
    unitPrice: priceFor(item, branch ?? MAIN_BRANCH, item.baseUom, indexOf(st, item.itemNumber)),
    available: main ?? 0,
  };
  if (withAvailability) {
    out.branchAvailability = (branch ? [branch] : BRANCHES).map((b) => {
      const qty = stockAt(item, b);
      return { branchNumber: b.number, branchName: b.name, uom: item.baseUom, available: qty ?? 0, status: availabilityStatus(qty) };
    });
  }
  return out;
}

export function formatBranch(b: Branch) {
  return {
    branchNumber: b.number,
    name: `ABC Supply ${b.name}`,
    address: { addressLine1: b.line1, city: b.city, state: b.state, postalCode: b.postalCode, country: "US" },
    phone: b.phone,
    hours: b.hours,
    latitude: b.latitude,
    longitude: b.longitude,
  };
}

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

/** A branch named in a query string, or the 400 / 404 to answer. */
export function branchOrError(raw: unknown, field: string): Branch | Response {
  const num = str(raw);
  if (!num) return abcError(400, "Request validation failed", [{ field, message: "is required" }]);
  return findBranch(num) ?? notFound("Branch", field, num);
}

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
  const q = new URL(c.req.url).searchParams.get("branchNumber");
  let branch: Branch | null = null;
  if (q) {
    const b = branchOrError(q, "branchNumber");
    if (b instanceof Response) return b;
    branch = b;
  }
  say(lk, { sentence: `Looked up item ${item.itemNumber}: ${item.description}${branch ? ` at the ${branch.name} branch` : ""}`, title: `Look up ${item.itemNumber}` });
  return json(formatItem(lk.state, item, branch));
}

function listItems(c: FakeContext): Response {
  const lk = lkOf<AbcState>(c);
  const denied = need(c, "product.read");
  if (denied) return denied;
  const q = new URL(c.req.url).searchParams;
  const search = (q.get("search") ?? q.get("q") ?? "").trim();
  const family = (q.get("family") ?? "").trim().toLowerCase();
  const words = search.toLowerCase().split(/\s+/).filter(Boolean);
  const hits = ITEMS.filter((i) => {
    const hay = `${i.itemNumber} ${i.description} ${i.family} ${i.color ?? ""}`.toLowerCase();
    return words.every((w) => hay.includes(w)) && (!family || i.family.toLowerCase() === family);
  });
  let branch: Branch | null = null;
  if (q.get("branchNumber")) {
    const b = branchOrError(q.get("branchNumber"), "branchNumber");
    if (b instanceof Response) return b;
    branch = b;
  }
  const page = paged(c, hits.map((i) => formatItem(lk.state, i, branch, !!branch)), "items");
  if ("error" in page) return page.error;
  say(lk, { sentence: search ? `Searched ABC Supply items for \u201c${search}\u201d (${plural(hits.length, "item")} found)` : `Listed ABC Supply items${family ? ` in ${q.get("family")}` : ""} (${plural(hits.length, "item")})`, title: search ? `Search items for ${search}` : "List items" });
  return json({ ...page.body, families: FAMILIES });
}

function listBranches(c: FakeContext): Response {
  const lk = lkOf<AbcState>(c);
  const denied = need(c, "location.read");
  if (denied) return denied;
  const q = new URL(c.req.url).searchParams;
  const zip = (q.get("postalCode") ?? "").trim();
  if (zip && !/^\d{5}(-\d{4})?$/.test(zip)) return abcError(400, "Request validation failed", [{ field: "postalCode", message: "must be a 5-digit ZIP or ZIP+4" }]);
  const list = zip ? nearest(zip) : BRANCHES;
  const page = paged(c, list.map(formatBranch), "branches");
  if ("error" in page) return page.error;
  const first = list[0];
  say(lk, { sentence: zip ? `Found the ABC Supply branches nearest ${zip} (${first?.name} first)` : `Listed ABC Supply branches (${list.length})`, title: zip ? `Find branches near ${zip}` : "List branches" });
  return json(page.body);
}

function getBranch(c: FakeContext): Response {
  const lk = lkOf<AbcState>(c);
  const denied = need(c, "location.read");
  if (denied) return denied;
  const num = c.req.param("branchNumber") ?? "";
  const b = findBranch(num);
  if (!b) return notFound("Branch", "branchNumber", num);
  say(lk, { sentence: `Looked up the ${b.name} branch`, title: `Look up branch ${b.number}` });
  return json(formatBranch(b));
}

/** POST /api/pricing/v2/prices: price each line for a branch; a line that can't be priced says why, the rest are still answered. */
async function postPrices(c: FakeContext): Promise<Response> {
  const lk = lkOf<AbcState>(c);
  const denied = need(c, "pricing.read");
  if (denied) return denied;
  const read = await jsonBody(c);
  if ("error" in read) return read.error;
  const body = read.body;
  const problems = new Problems();
  const branch = branchIn(body.branchNumber, "branchNumber", problems);
  const lines = Array.isArray(body.lines) ? body.lines : null;
  if (!lines || !lines.length) problems.add("lines", "must contain at least one line");
  else if (lines.length > 100) problems.add("lines", "must contain no more than 100 lines");
  if (problems.any || !branch || !lines) {
    say(lk, { sentence: "ABC Supply turned down a price request", title: "Look up prices", why: { text: problems.list.map((p) => `${p.field} ${p.message}`).join("; ") || "The request wasn't valid.", linkLabel: "See Connect", to: "/services/abc-supply" }, attention: true });
    return problems.response();
  }
  const out = lines.map((raw: unknown, i: number) => {
    const line = isObj(raw) ? raw : {};
    const id = str(line.id) || String(i + 1);
    const itemNumber = str(line.itemNumber);
    const uom = str(line.uom).toUpperCase();
    const quantity = Number(line.quantity);
    const base = { id, itemNumber, quantity: Number.isFinite(quantity) ? quantity : null, uom: uom || null };
    const na = (message: string) => ({ ...base, unitPrice: null, extendedPrice: null, status: "NotAvailable", message });
    if (!itemNumber) return na("itemNumber is required");
    if (!Number.isFinite(quantity) || quantity <= 0) return na("quantity must be greater than 0");
    const item = findItem(itemNumber);
    if (!item) return na(`Item ${itemNumber} was not found`);
    if (!uom) return na("uom is required");
    if (stockAt(item, branch) === null) return na(`Item ${item.itemNumber} is not stocked at the ${branch.name} branch`);
    const unit = priceFor(item, branch, uom, indexOf(lk.state, item.itemNumber));
    if (unit === null) return na(`Unit of measure ${uom} is not available for ${item.itemNumber}. Use ${item.uoms.map((u) => u.code).join(", ")}.`);
    return { ...base, itemNumber: item.itemNumber, uom, unitPrice: unit, extendedPrice: Math.round(unit * quantity * 100) / 100, status: "Valid" };
  });
  const ok = out.filter((l) => l.status === "Valid").length;
  const one = out.length === 1 ? out[0]! : null;
  say(lk, {
    sentence: one ? `Looked up price for ${one.itemNumber || "an item"} at ${branch.name} branch` : `Looked up prices for ${plural(out.length, "item")} at ${branch.name} branch${ok < out.length ? ` (${out.length - ok} not available)` : ""}`,
    title: one ? `Price ${one.itemNumber}` : "Look up prices",
  });
  const res: Record<string, unknown> = { requestId: typeof body.requestId === "string" ? body.requestId : null, accountNumber: str(body.accountNumber) || "7654321", branchNumber: branch.number, priceDate: new Date(lk.now()).toISOString().slice(0, 10), lines: out };
  return json(res);
}

export function mountCatalog(app: FakeApp) {
  app.get("/api/product/v1/items/:itemNumber", getItem);
  app.get("/api/product/v1/items", listItems);
  app.get("/api/location/v1/branches/:branchNumber", getBranch);
  app.get("/api/location/v1/branches", listBranches);
  app.post("/api/pricing/v2/prices", postPrices);
}
