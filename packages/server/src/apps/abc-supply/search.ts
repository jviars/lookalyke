/**
 * Accounts, catalogue search, the account's usual items and item pictures.
 *
 *   POST /api/account/v1/search/accounts               the ship-to accounts this app may price for, with their branches
 *   POST /api/product/v1/search/items                  items by description, number or family, at a branch
 *   GET  /api/product/v1/items/:account/frequents      items the bill-to account buys again and again
 *   GET  /api/product/v1/items/:account/recents        items it bought lately
 *   GET  /api/product/v1/items/:assetId/images         an item's picture (a PNG)
 *
 * These shapes follow Crewtavo's client (apps/api/src/integrations/abcSupply.ts), which works against ABC's real API.
 */
import { json, lkOf, type FakeApp, type FakeContext } from "../../define-app.js";
import { placeholderFor } from "../fal/images.js";
import { BRANCHES, ITEMS, MAIN_BRANCH, findBranch, stockAt, type Item } from "./data.js";
import { need } from "./oauth.js";
import { ACCOUNT, type AbcState } from "./state.js";
import { abcError, jsonBody, say } from "./util.js";

const SHIP_TOS = [
  { number: `${ACCOUNT.number}-001`, name: `${ACCOUNT.name} - Springfield yard`, city: "Springfield", state: "OH", home: MAIN_BRANCH.number },
  { number: `${ACCOUNT.number}-002`, name: `${ACCOUNT.name} - Dayton yard`, city: "Dayton", state: "OH", home: "1130" },
];

/** How often the account bought each item lately, before any order placed here (ABC counts its invoices). */
const USUAL: Record<string, number> = { "RF-30-CHAR": 6, "RF-UL-SYN": 4, "RF-IW-36": 3, "RF-25-WTHW": 1, "RF-UL-FELT30": 1 };

export const familyId = (i: Item) => (i.color ? i.itemNumber.replace(/-[^-]+$/, "") : i.itemNumber);
const assetId = (i: Item) => `${i.itemNumber}-1`;

/** An item the way Crewtavo's parser reads it (itemDescription, supplierName, familyId, uoms with a role, images). */
export function rawItem(i: Item) {
  return {
    itemNumber: i.itemNumber,
    itemDescription: i.description,
    marketingDescription: null,
    familyId: familyId(i),
    familyName: i.color ? i.description.replace(/,\s*[^,]+$/, "") : i.description,
    supplierName: i.manufacturer,
    status: "Active",
    isDimensional: false,
    color: i.color ? { name: i.color } : null,
    uoms: i.uoms.map((u) => ({ code: u.code, name: u.description, description: u.code === i.baseUom ? "Stocking" : "Estimate", conversion: { quantity: u.per, uom: i.baseUom } })),
    images: [{ assetId: assetId(i), type: "Primary" }],
    hierarchy: { productGroup: { name: "Roofing", category: { name: i.family } } },
  };
}

type Filter = { key?: string; condition?: string; values?: unknown[] };

async function searchAccounts(c: FakeContext): Promise<Response> {
  const lk = lkOf<AbcState>(c);
  const denied = need(c, "account.read");
  if (denied) return denied;
  const got = await jsonBody(c);
  if ("error" in got) return got.error;
  const shipTos = SHIP_TOS.map((s) => ({
    number: s.number,
    name: s.name,
    status: "Active",
    address: { city: s.city, state: s.state },
    billTo: { number: ACCOUNT.number },
    branches: BRANCHES.map((b) => ({ number: b.number, name: `ABC Supply ${b.name}`, homeBranch: b.number === s.home, status: "Active" })),
  }));
  say(lk, { sentence: `Listed ${ACCOUNT.name}'s ${shipTos.length} ship-to accounts`, title: "Search accounts" });
  return json({ shipTos, pagination: { itemsPerPage: 100, pageNumber: 1, totalItems: shipTos.length } });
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
  const per = Math.max(1, Math.min(100, Number(got.body.pagination?.itemsPerPage) || 30));
  const page = Math.max(1, Number(got.body.pagination?.pageNumber) || 1);
  const items = hits.slice((page - 1) * per, page * per).map(rawItem);
  say(lk, { sentence: `Searched the catalogue${branch ? ` at the ${branch.name} branch` : ""} and found ${items.length} item${items.length === 1 ? "" : "s"}`, title: "Search items" });
  return json({ items, pagination: { itemsPerPage: per, pageNumber: page, totalItems: hits.length } });
}

function usual(kind: "frequents" | "recents") {
  return (c: FakeContext): Response => {
    const lk = lkOf<AbcState>(c);
    const denied = need(c, "product.read");
    if (denied) return denied;
    const account = decodeURIComponent(c.req.param("account") ?? "");
    if (account !== ACCOUNT.number) return abcError(404, `Account ${account} was not found`, [{ field: "accountNumber", message: "not found" }]);
    const branch = findBranch(new URL(c.req.url).searchParams.get("branchNumber") ?? "") ?? null;
    const counts = { ...USUAL };
    for (const o of lk.state.orders) for (const l of o.lines) counts[l.itemNumber] = (counts[l.itemNumber] ?? 0) + 1;
    const items = Object.entries(counts)
      .filter(([, n]) => (kind === "frequents" ? n >= 2 : n < 2))
      .sort((a, b) => b[1] - a[1])
      .flatMap(([num, count]) => {
        const i = ITEMS.find((x) => x.itemNumber === num);
        const uom = i?.uoms.find((u) => u.code === i.baseUom);
        return i ? [{ itemNumber: i.itemNumber, itemDescription: i.description, uom: `${i.baseUom} - ${(uom?.description ?? i.baseUom).toUpperCase()}`, count, isAvailableForBranch: branch ? stockAt(i, branch) !== null : true }] : [];
      });
    say(lk, { sentence: `Listed the ${kind === "frequents" ? "items" : "recent items"} ${ACCOUNT.name} buys (${items.length})`, title: kind === "frequents" ? "Frequent items" : "Recent items" });
    return json({ items, pagination: { itemsPerPage: 50, pageNumber: 1, totalItems: items.length } });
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
