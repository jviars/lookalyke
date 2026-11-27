/**
 * Accounts, catalogue search, the account's usual items and item pictures, in the shapes ABC publishes:
 *
 *   POST /api/account/v1/search/accounts               the ship-to accounts this app may price for, with their branches
 *                                                      (apidocs.abcsupply.com/search-accounts)
 *   POST /api/product/v1/search/items                  items by description, number or family, at a branch
 *                                                      (apidocs.abcsupply.com/search-items)
 *   GET  /api/product/v1/items/:billTo/frequents       items the bill-to account buys again and again
 *   GET  /api/product/v1/items/:billTo/recents         items it bought lately
 *                                                      (apidocs.abcsupply.com/get-frequent-items, /get-recent-items)
 *   GET  /api/product/v1/items/:assetId/images         an item's picture (a PNG)
 */
import { json, lkOf, type FakeApp, type FakeContext, type Lk } from "../../define-app.js";
import { placeholderFor } from "../fal/images.js";
import { BRANCHES, ITEMS, MAIN_BRANCH, availableAt, branchName, findBranch, stockAt, type Branch, type Item } from "./data.js";
import { need } from "./oauth.js";
import { ACCOUNT, type AbcState } from "./state.js";
import { abcError, jsonBody, pageOf, say } from "./util.js";

/** The two yards the account ships to. Ship-to accounts hang off a bill-to, which hangs off the sold-to. */
export const SHIP_TOS = [
  { number: `${ACCOUNT.number}-001`, name: `${ACCOUNT.name} - Springfield yard`, line1: "1400 Commerce Rd", city: "Springfield", state: "OH", postal: "45504", home: MAIN_BRANCH.number },
  { number: `${ACCOUNT.number}-002`, name: `${ACCOUNT.name} - Dayton yard`, line1: "2260 Needmore Rd", city: "Dayton", state: "OH", postal: "45414", home: "1130" },
];

/** How often the account bought each item lately, before any order placed here (ABC counts its invoices). */
const USUAL: Record<string, number> = { "RF-30-CHAR": 6, "RF-UL-SYN": 4, "RF-IW-36": 3, "RF-25-WTHW": 1, "RF-UL-FELT30": 1 };

export const familyId = (i: Item) => (i.color ? i.itemNumber.replace(/-[^-]+$/, "") : i.itemNumber);
const assetId = (i: Item) => `${i.itemNumber}-1`;
const FAMILY_NAMES = [...new Set(ITEMS.map((i) => i.family))];
/** A stable little number for a made-up code (a colour, a category). */
const codeOf = (list: string[], name: string) => String(list.indexOf(name) + 1);
const COLORS = [...new Set(ITEMS.flatMap((i) => (i.color ? [i.color] : [])))];

export const branchLink = (lk: Lk<any>, number: string) => `${lk.appUrl}/api/location/v1/branches/${number}`;
export const itemLink = (lk: Lk<any>, itemNumber: string) => `${lk.appUrl}/api/product/v1/items/${itemNumber}`;

/** `embed=branches,variations`, `embed=[branches,variations]` (as ABC's Get Item example writes it) or a JSON array in a body. */
export const embedOf = (raw: unknown): Set<string> => new Set((Array.isArray(raw) ? raw.map(String) : String(raw ?? "").split(/[\s,[\]]+/)).map((s) => s.trim()).filter(Boolean));

export interface ItemOptions {
  embed?: Set<string>;
  /** `familyItems=true`: list the other items of the same family. Otherwise the field is null, as in Get All Items. */
  familyItems?: boolean;
}

/**
 * An item as the Product API shows it (apidocs.abcsupply.com/get-item). There is no price and no stock count on an
 * item: prices come from the Pricing API, and availability is a list of branches (`embed=branches`, or
 * GET /availability/items/{itemNumber}/branches). The catalogue here is a small made-up roofing range, so the parts
 * ABC fills from its product data (weights, specifications, Prop 65 warnings, length variations) are empty.
 */
export function rawItem(lk: Lk<any>, i: Item, o: ItemOptions = {}) {
  const embed = o.embed ?? new Set<string>();
  const out: Record<string, unknown> = {
    itemNumber: i.itemNumber,
    familyId: familyId(i),
    familyName: i.color ? i.description.replace(/,\s*[^,]+$/, "") : i.description,
    supplierName: i.manufacturer,
    itemDescription: i.description,
    marketingDescription: null,
    isDimensional: false,
    status: "Active",
    // "familyItems[].color: string" in ABC's field table: the colour's name, not an object
    familyItems: o.familyItems ? ITEMS.filter((x) => familyId(x) === familyId(i)).map((x) => ({ itemNumber: x.itemNumber, itemDescription: x.description, color: x.color })) : null,
    color: i.color ? { description: "Product Color", code: codeOf(COLORS, i.color), name: i.color } : { description: null, code: null, name: null },
    finish: { description: null, code: null, name: null },
    weights: [],
    // each unit with what it is used for: ABC writes "stocking", "costing" and "estimate" in lower case
    uoms: i.uoms.map((u) => ({ name: u.description, code: u.code, description: u.code === i.baseUom ? "stocking" : "estimate" })),
    dimensions: { width: { value: null, uom: null, description: "Width" }, thickness: { value: null, uom: null, description: "Thickness" }, height: {}, ...(embed.has("variations") ? { variations: [] } : {}) },
    specifications: [],
    prop65Warnings: [],
    images: [{ assetId: assetId(i), type: "PrimaryProductImage", href: `${lk.appUrl}/api/product/v1/items/${assetId(i)}/images` }],
    hierarchy: { productGroup: { name: "Roofing", code: "1000", label: "Roofing", description: "Roofing", category: { name: i.family, code: codeOf(FAMILY_NAMES, i.family), label: i.family, description: i.family } } },
  };
  if (embed.has("branches")) out.branches = BRANCHES.filter((b) => availableAt(i, b)).map((b) => ({ number: b.number, links: { self: branchLink(lk, b.number) } }));
  return out;
}

type Filter = { key?: string; condition?: string; values?: unknown[] };

async function searchAccounts(c: FakeContext): Promise<Response> {
  const lk = lkOf<AbcState>(c);
  const denied = need(c, "account.read");
  if (denied) return denied;
  const got = await jsonBody(c);
  if ("error" in got) return got.error;
  const account = (suffix: string, kind: string) => ({ number: `${ACCOUNT.number}${suffix}`, name: ACCOUNT.name, status: "active", isSellable: true, links: { self: `${lk.appUrl}/api/account/v1/${kind}/${ACCOUNT.number}${suffix}` } });
  const shipTos = SHIP_TOS.map((s) => ({
    name: s.name,
    number: s.number,
    status: "active",
    isSellable: true,
    address: { line1: s.line1, line2: "", line3: "", city: s.city, state: s.state, postal: s.postal, country: "USA" },
    contacts: { links: { self: `${lk.appUrl}/api/account/v1/shiptos/${s.number}/contacts` } },
    paymentTerms: { code: "", description: "" },
    tax: { exemptCode: "", taxQualifiers: [{ locationTypeCode: "" }] },
    billTo: account("", "billtos"),
    soldTo: account("", "soldtos"),
    branches: BRANCHES.map((b) => ({ homeBranch: b.number === s.home, number: b.number, name: branchName(b), address: { street: b.line1, city: b.city, state: b.state, postalCode: b.postalCode }, storefront: "abc", status: "active", type: "Branch", links: { self: branchLink(lk, b.number) } })),
  }));
  const page = pageOf(shipTos, got.body.pagination ?? {}, { dflt: 20 });
  if ("error" in page) return page.error;
  say(lk, { sentence: `Listed ${ACCOUNT.name}'s ${shipTos.length} ship-to accounts`, title: "Search accounts" });
  return json({ pagination: page.pagination, shipTos: page.items });
}

async function searchItems(c: FakeContext): Promise<Response> {
  const lk = lkOf<AbcState>(c);
  const denied = need(c, "product.read");
  if (denied) return denied;
  const got = await jsonBody(c);
  if ("error" in got) return got.error;
  const filters: Filter[] = Array.isArray(got.body.filters) ? got.body.filters : [];
  const values = (f: Filter) => (Array.isArray(f.values) ? f.values.map((v) => String(v).trim().toLowerCase()) : []);
  const branchFilter = filters.find((f) => f.key === "branchNumber");
  const branch = branchFilter ? findBranch(values(branchFilter)[0] ?? "") : null;
  if (branchFilter && !branch) return abcError(404, "Branch was not found", [{ field: "branchNumber", message: "not found" }]);
  const hits = ITEMS.filter((i) => {
    if (branch && stockAt(i, branch) === null) return false;
    return filters.every((f) => {
      const want = values(f);
      const field = f.key === "itemDescription" ? i.description : f.key === "itemNumber" ? i.itemNumber : f.key === "productFamilyId" ? familyId(i) : null;
      if (field === null) return true;
      const have = field.toLowerCase();
      return f.condition === "contains" ? want.some((w) => have.includes(w)) : want.includes(have);
    });
  });
  // "a maximum of 1000 items per page may be requested per response"
  const page = pageOf(hits, got.body.pagination ?? {}, { dflt: 20, max: 1000 });
  if ("error" in page) return page.error;
  const options: ItemOptions = { embed: embedOf(got.body.embed), familyItems: new URL(c.req.url).searchParams.get("familyItems") === "true" };
  say(lk, { sentence: `Searched the catalogue${branch ? ` at the ${branch.name} branch` : ""} and found ${page.items.length} item${page.items.length === 1 ? "" : "s"}`, title: "Search items" });
  return json({ pagination: page.pagination, items: page.items.map((i) => rawItem(lk, i, options)) });
}

function usual(kind: "frequents" | "recents") {
  return (c: FakeContext): Response => {
    const lk = lkOf<AbcState>(c);
    const denied = need(c, "product.read");
    if (denied) return denied;
    const account = decodeURIComponent(c.req.param("account") ?? "");
    // 401: "Ensure the provided account is a valid Bill-To account for the user."
    if (account !== ACCOUNT.number) return abcError(401, `Account ${account} is not a Bill-To account this user can read. Use a billTo number from Search Accounts.`, [{ field: "billToNumber", message: "not a Bill-To account of this user" }]);
    const q = new URL(c.req.url).searchParams;
    const branch: Branch | null = findBranch(q.get("branchNumber") ?? "") ?? null;
    const counts = { ...USUAL };
    for (const o of lk.state.orders) for (const l of o.lines) counts[l.itemNumber] = (counts[l.itemNumber] ?? 0) + 1;
    const all = Object.entries(counts)
      .filter(([, n]) => (kind === "frequents" ? n >= 2 : n < 2))
      .sort((a, b) => b[1] - a[1])
      .flatMap(([num, count]) => {
        const i = ITEMS.find((x) => x.itemNumber === num);
        if (!i) return [];
        const uom = i.uoms.find((u) => u.code === i.baseUom);
        const zero = (description: string) => ({ value: 0, uom: null, description });
        return [{ itemNumber: i.itemNumber, ...(branch ? { branchNumber: Number(branch.number) } : {}), familyId: familyId(i), isAvailableForBranch: branch ? availableAt(i, branch) : true, isFavorite: false, count, itemDescription: i.description, uom: `${i.baseUom} - ${uom?.description ?? i.baseUom}`, dimensions: [{ width: zero("Width"), thickness: zero("Thickness") }] }];
      });
    const page = pageOf(all, { itemsPerPage: q.get("itemsPerPage"), pageNumber: q.get("pageNumber") }, { dflt: 20 });
    if ("error" in page) return page.error;
    say(lk, { sentence: `Listed the ${kind === "frequents" ? "items" : "recent items"} ${ACCOUNT.name} buys (${all.length})`, title: kind === "frequents" ? "Frequent items" : "Recent items" });
    // these two lists name their paging differently from the rest of the Product API
    return json({ pagination: { pageNumber: page.pagination.pageNumber, pageCount: page.pagination.totalPages, pageSize: page.pagination.itemsPerPage, totalCount: page.pagination.totalItems }, items: page.items });
  };
}

function image(c: FakeContext): Response {
  const denied = need(c, "product.read");
  if (denied) return denied;
  const id = decodeURIComponent(c.req.param("assetId") ?? "");
  const item = ITEMS.find((i) => assetId(i) === id);
  if (!item) return abcError(404, `Image ${id} was not found`, [{ field: "assetId", message: "not found" }]);
  say(lkOf<AbcState>(c), { sentence: `Sent the picture of ${item.description}`, title: "Item picture" });
  return new Response(new Uint8Array(placeholderFor(id)), { headers: { "content-type": "image/png" } });
}

export function mountSearch(app: FakeApp) {
  app.post("/api/account/v1/search/accounts", searchAccounts);
  app.post("/api/product/v1/search/items", searchItems);
  app.get("/api/product/v1/items/:account/frequents", usual("frequents"));
  app.get("/api/product/v1/items/:account/recents", usual("recents"));
  app.get("/api/product/v1/items/:assetId/images", image);
}
