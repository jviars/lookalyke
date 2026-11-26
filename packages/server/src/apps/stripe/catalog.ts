/**
 * Products and prices: what a business sells and what it costs.
 */
import type { FakeApp, Lk } from "../../define-app.js";
import { changed, emitEvent } from "./hooks.js";
import { show, showList } from "./render.js";
import { route } from "./routes.js";
import type { Rec, StripeState } from "./state.js";
import { arr, bad, bool, byId, currency, expandOf, fail, int, isObj, listOf, meta, money, need, newId, noSuch, params, pid, searchOf, secs, stamp, str } from "./util.js";

export function insertProduct(lk: Lk<StripeState>, o: { name: string; id?: string; active?: boolean; description?: string | null; metadata?: Record<string, string>; images?: string[]; type?: string; unitLabel?: string | null; url?: string | null; statementDescriptor?: string | null; created?: number }): Rec {
  const st = lk.state;
  const now = o.created ?? secs(lk.now());
  const prod: Rec = stamp(st, {
    id: o.id ?? newId("prod"),
    object: "product",
    active: o.active ?? true,
    created: now,
    default_price: null,
    description: o.description ?? null,
    images: o.images ?? [],
    livemode: false,
    marketing_features: [],
    metadata: o.metadata ?? {},
    name: o.name,
    package_dimensions: null,
    shippable: null,
    statement_descriptor: o.statementDescriptor ?? null,
    tax_code: null,
    type: o.type ?? "service",
    unit_label: o.unitLabel ?? null,
    updated: now,
    url: o.url ?? null,
  });
  st.products.push(prod);
  return prod;
}

export interface PriceInit {
  product: string;
  currency: string;
  unitAmount: number | null;
  recurring?: { interval: string; interval_count: number; usage_type?: string; trial_period_days?: number | null } | null;
  nickname?: string | null;
  lookupKey?: string | null;
  metadata?: Record<string, string>;
  active?: boolean;
  taxBehavior?: string;
  billingScheme?: string;
  created?: number;
}

export function insertPrice(lk: Lk<StripeState>, o: PriceInit): Rec {
  const st = lk.state;
  const price: Rec = stamp(st, {
    id: newId("price"),
    object: "price",
    active: o.active ?? true,
    billing_scheme: o.billingScheme ?? "per_unit",
    created: o.created ?? secs(lk.now()),
    currency: o.currency,
    custom_unit_amount: null,
    livemode: false,
    lookup_key: o.lookupKey ?? null,
    metadata: o.metadata ?? {},
    nickname: o.nickname ?? null,
    product: o.product,
    recurring: o.recurring ? { interval: o.recurring.interval, interval_count: o.recurring.interval_count, meter: null, trial_period_days: o.recurring.trial_period_days ?? null, usage_type: o.recurring.usage_type ?? "licensed" } : null,
    tax_behavior: o.taxBehavior ?? "unspecified",
    tiers_mode: null,
    transform_quantity: null,
    type: o.recurring ? "recurring" : "one_time",
    unit_amount: o.unitAmount,
    unit_amount_decimal: o.unitAmount === null ? null : String(o.unitAmount),
  });
  st.prices.push(price);
  return price;
}

function recurring(v: unknown): PriceInit["recurring"] {
  if (v === undefined || v === "") return null;
  if (!isObj(v)) return bad("Invalid object: recurring", "recurring", "parameter_invalid_empty");
  const interval = str(need(v.interval, "recurring[interval]"), "recurring[interval]") as string;
  if (!["day", "week", "month", "year"].includes(interval)) bad("Invalid recurring[interval]: must be one of day, week, month, or year", "recurring[interval]");
  const count = int(v.interval_count, "recurring[interval_count]") ?? 1;
  if (count < 1) bad("Invalid positive integer", "recurring[interval_count]", "parameter_invalid_integer");
  return { interval, interval_count: count, usage_type: str(v.usage_type, "recurring[usage_type]") ?? "licensed", trial_period_days: int(v.trial_period_days, "recurring[trial_period_days]") ?? null };
}

/** A price made from request parameters (also used for `default_price_data`, `price_data` and Checkout). */
export function priceFromParams(lk: Lk<StripeState>, p: Rec, productId: string): Rec {
  const cur = currency(need(p.currency, "currency"))!;
  let unit: number | null;
  if (p.unit_amount !== undefined) {
    unit = int(p.unit_amount, "unit_amount")!;
    if (unit < 0) bad("Invalid non-negative integer", "unit_amount", "parameter_invalid_integer");
  } else if (p.unit_amount_decimal !== undefined) {
    const d = Number(p.unit_amount_decimal);
    if (!Number.isFinite(d)) bad(`Invalid number: ${String(p.unit_amount_decimal)}`, "unit_amount_decimal");
    unit = Math.round(d);
  } else if (isObj(p.custom_unit_amount) || p.tiers !== undefined) unit = null;
  else return bad("You must specify one of `unit_amount`, `unit_amount_decimal`, `custom_unit_amount` or `tiers`.", "unit_amount", "parameter_missing");
  return insertPrice(lk, {
    product: productId,
    currency: cur,
    unitAmount: unit,
    recurring: recurring(p.recurring),
    nickname: str(p.nickname, "nickname"),
    lookupKey: str(p.lookup_key, "lookup_key"),
    metadata: meta(p.metadata),
    active: bool(p.active),
    taxBehavior: str(p.tax_behavior, "tax_behavior") ?? undefined,
    billingScheme: str(p.billing_scheme, "billing_scheme") ?? undefined,
  });
}

export function mountCatalogRoutes(app: FakeApp) {
  const r = route(app);

  /* ----- products ----- */

  r.post("/v1/products", async (c, lk) => {
    const p = await params(c);
    const st = lk.state;
    const name = need(str(p.name, "name"), "name") as string;
    const id = str(p.id, "id") ?? undefined;
    if (id && (byId(st.products, id) || st.deleted[id])) fail(400, "invalid_request_error", "Product already exists.", { code: "resource_already_exists", param: "id" });
    const dp = isObj(p.default_price_data) ? p.default_price_data : undefined;
    // check the price first so a bad one leaves nothing behind
    if (dp) {
      currency(need(dp.currency, "default_price_data[currency]"), "default_price_data[currency]");
      if (dp.unit_amount === undefined && dp.unit_amount_decimal === undefined && dp.custom_unit_amount === undefined) bad("Missing required param: default_price_data[unit_amount].", "default_price_data[unit_amount]", "parameter_missing");
    }
    const prod = insertProduct(lk, { name, id, active: bool(p.active), description: str(p.description, "description"), metadata: meta(p.metadata), images: arr(p.images).map(String), type: str(p.type, "type") ?? undefined, unitLabel: str(p.unit_label, "unit_label"), url: str(p.url, "url"), statementDescriptor: str(p.statement_descriptor, "statement_descriptor") });
    if (dp) {
      const price = priceFromParams(lk, dp, prod.id);
      prod.default_price = price.id;
      emitEvent(lk, "price.created", price);
    }
    emitEvent(lk, "product.created", prod);
    lk.note({ sentence: `Added product ${name}${dp ? ` at ${money(Number(dp.unit_amount ?? 0), String(dp.currency))}` : ""}`, title: `Add ${name}` });
    return Response.json(show(lk, prod, expandOf(p)));
  });

  r.get("/v1/products/search", async (c, lk) => {
    const p = await params(c);
    return Response.json(showList(lk, searchOf(lk.state.products, p, "/v1/products/search", (x) => x), expandOf(p)));
  });

  r.get("/v1/products/:id", async (c, lk) => {
    const id = pid(c);
    const st = lk.state;
    if (!byId(st.products, id) && st.deleted[id] === "product") return Response.json({ id, object: "product", deleted: true });
    const prod = byId(st.products, id) ?? noSuch("product", id);
    const p = await params(c);
    lk.note({ sentence: `Looked up product ${prod.name}`, title: `Look up ${prod.name}` });
    return Response.json(show(lk, prod, expandOf(p)));
  });

  r.post("/v1/products/:id", async (c, lk) => {
    const st = lk.state;
    const prod = byId(st.products, pid(c)) ?? noSuch("product", pid(c));
    const p = await params(c);
    const before = structuredClone(prod);
    if (p.default_price !== undefined && p.default_price !== "") {
      const price = byId(st.prices, p.default_price) ?? noSuch("price", String(p.default_price), "default_price");
      if (price.product !== prod.id) bad("The default_price must belong to the product.", "default_price");
    }
    if (p.name !== undefined) prod.name = need(str(p.name, "name"), "name") as string;
    if (p.description !== undefined) prod.description = str(p.description, "description") ?? null;
    if (p.active !== undefined) prod.active = bool(p.active) ?? true;
    if (p.metadata !== undefined) prod.metadata = meta(p.metadata, prod.metadata) ?? prod.metadata;
    if (p.images !== undefined) prod.images = arr(p.images).map(String);
    if (p.unit_label !== undefined) prod.unit_label = str(p.unit_label, "unit_label") ?? null;
    if (p.url !== undefined) prod.url = str(p.url, "url") ?? null;
    if (p.statement_descriptor !== undefined) prod.statement_descriptor = str(p.statement_descriptor, "statement_descriptor") ?? null;
    if (p.default_price !== undefined) prod.default_price = p.default_price ? String(p.default_price) : null;
    prod.updated = secs(lk.now());
    emitEvent(lk, "product.updated", prod, { previous: changed(before, prod) });
    lk.note({ sentence: `Updated product ${prod.name}`, title: `Update ${prod.name}` });
    return Response.json(show(lk, prod, expandOf(p)));
  });

  r.delete("/v1/products/:id", async (c, lk) => {
    const st = lk.state;
    const prod = byId(st.products, pid(c)) ?? noSuch("product", pid(c));
    if (st.prices.some((x) => x.product === prod.id)) bad("This product cannot be deleted because it has one or more user-created prices.", undefined);
    st.products = st.products.filter((x) => x.id !== prod.id);
    st.deleted[prod.id] = "product";
    emitEvent(lk, "product.deleted", prod);
    lk.note({ sentence: `Deleted product ${prod.name}`, title: `Delete ${prod.name}` });
    return Response.json({ id: prod.id, object: "product", deleted: true });
  });

  r.get("/v1/products", async (c, lk) => {
    const p = await params(c);
    let rows = lk.state.products;
    const active = bool(p.active);
    const ids = arr(p.ids).map(String);
    if (active !== undefined) rows = rows.filter((x) => x.active === active);
    if (ids.length) rows = rows.filter((x) => ids.includes(x.id));
    return Response.json(showList(lk, listOf(rows, p, { url: "/v1/products", resource: "product" }), expandOf(p)));
  });

  /* ----- prices ----- */

  r.post("/v1/prices", async (c, lk) => {
    const p = await params(c);
    const st = lk.state;
    let productId = str(p.product, "product");
    if (productId && !byId(st.products, productId)) noSuch("product", productId, "product");
    if (!productId && !isObj(p.product_data)) return bad("Missing required param: product.", "product", "parameter_missing");
    if (productId && isObj(p.product_data)) bad("You may only specify one of these parameters: product, product_data.", "product", "parameters_exclusive");
    const lookup = str(p.lookup_key, "lookup_key");
    if (lookup && st.prices.some((x) => x.lookup_key === lookup)) bad(`A price with lookup_key \`${lookup}\` already exists. Use transfer_lookup_key to move it.`, "lookup_key");
    currency(need(p.currency, "currency"));
    if (!productId) {
      const d = p.product_data as Rec;
      const name = need(str(d.name, "product_data[name]"), "product_data[name]") as string;
      productId = insertProduct(lk, { name, metadata: meta(d.metadata), statementDescriptor: str(d.statement_descriptor, "product_data[statement_descriptor]"), unitLabel: str(d.unit_label, "product_data[unit_label]"), active: bool(d.active) }).id;
      emitEvent(lk, "product.created", byId(st.products, productId)!);
    }
    const resolved = productId as string;
    const price = priceFromParams(lk, p, resolved);
    const prod = byId(st.products, resolved)!;
    emitEvent(lk, "price.created", price);
    lk.note({ sentence: `Set a price for ${prod.name}: ${price.unit_amount === null ? "customer chooses" : money(price.unit_amount, price.currency)}${price.recurring ? ` every ${price.recurring.interval_count > 1 ? `${price.recurring.interval_count} ` : ""}${price.recurring.interval}${price.recurring.interval_count > 1 ? "s" : ""}` : ""}`, title: `Set a price for ${prod.name}` });
    return Response.json(show(lk, price, expandOf(p)));
  });

  r.get("/v1/prices/search", async (c, lk) => {
    const p = await params(c);
    return Response.json(showList(lk, searchOf(lk.state.prices, p, "/v1/prices/search", (x) => x), expandOf(p)));
  });

  r.get("/v1/prices/:id", async (c, lk) => {
    const price = byId(lk.state.prices, pid(c)) ?? noSuch("price", pid(c));
    const p = await params(c);
    return Response.json(show(lk, price, expandOf(p)));
  });

  r.post("/v1/prices/:id", async (c, lk) => {
    const st = lk.state;
    const price = byId(st.prices, pid(c)) ?? noSuch("price", pid(c));
    const p = await params(c);
    for (const k of ["unit_amount", "currency", "recurring", "product"]) if (p[k] !== undefined) bad(`Received unknown parameter: ${k}. A price's ${k.replace("_", " ")} cannot be changed once it exists; make a new price.`, k, "parameter_unknown");
    const lookup = str(p.lookup_key, "lookup_key");
    if (lookup && st.prices.some((x) => x.lookup_key === lookup && x.id !== price.id)) bad(`A price with lookup_key \`${lookup}\` already exists.`, "lookup_key");
    const before = structuredClone(price);
    if (p.active !== undefined) price.active = bool(p.active) ?? true;
    if (p.nickname !== undefined) price.nickname = str(p.nickname, "nickname") ?? null;
    if (p.metadata !== undefined) price.metadata = meta(p.metadata, price.metadata) ?? price.metadata;
    if (p.lookup_key !== undefined) price.lookup_key = lookup ?? null;
    if (p.tax_behavior !== undefined) price.tax_behavior = str(p.tax_behavior, "tax_behavior") ?? "unspecified";
    emitEvent(lk, "price.updated", price, { previous: changed(before, price) });
    lk.note({ sentence: `Updated a price for ${byId(st.products, price.product)?.name ?? price.product}`, title: "Update a price" });
    return Response.json(show(lk, price, expandOf(p)));
  });

  r.get("/v1/prices", async (c, lk) => {
    const p = await params(c);
    let rows = lk.state.prices;
    const active = bool(p.active);
    const cur = currency(p.currency);
    const product = str(p.product, "product");
    const type = str(p.type, "type");
    const keys = arr(p.lookup_keys).map(String);
    const interval = isObj(p.recurring) ? str(p.recurring.interval, "recurring[interval]") : undefined;
    if (active !== undefined) rows = rows.filter((x) => x.active === active);
    if (cur) rows = rows.filter((x) => x.currency === cur);
    if (product) rows = rows.filter((x) => x.product === product);
    if (type) rows = rows.filter((x) => x.type === type);
    if (keys.length) rows = rows.filter((x) => keys.includes(x.lookup_key));
    if (interval) rows = rows.filter((x) => x.recurring?.interval === interval);
    return Response.json(showList(lk, listOf(rows, p, { url: "/v1/prices", resource: "price" }), expandOf(p)));
  });
}
