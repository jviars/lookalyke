/**
 * Square orders: create, get, update, pay, search, batch-retrieve. An order works out its own totals from its line
 * items, taxes, discounts and service charges, and keeps the payments made against it as `tenders`. Every payment
 * made without an `order_id` gets an order of its own, as Square does.
 */
import { json, readBody, type FakeApp } from "../../define-app.js";
import { findCatalogObject, findOrder, findPayment, mainLocation, type Lks } from "./state.js";
import { completePayment } from "./payments.js";
import { emitSquare } from "./webhooks.js";
import { asInt, clone, compact, E, idemGet, idemSet, iso, listBody, mixedId, money, paginate, parseMoney, route, sqError, usd, type J } from "./util.js";

const pct = (v: unknown) => {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
};
const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0);

/** Spread `total` over `parts` in proportion to `weights`, so the pieces add up to the total exactly. */
function allocate(total: number, weights: number[]): number[] {
  const all = sum(weights);
  if (!all || !total) return weights.map(() => 0);
  let left = total;
  return weights.map((w, i) => {
    const part = i === weights.length - 1 ? left : Math.round((total * w) / all);
    left -= part;
    return part;
  });
}

/** Fill in every total on an order, from its parts. The order keeps what Square keeps: money as { amount, currency }. */
export function computeTotals(lk: Lks, order: J) {
  const cur: string = order.total_money?.currency ?? order.line_items?.[0]?.base_price_money?.currency ?? mainLocation(lk.state).currency ?? "USD";
  const lines: J[] = order.line_items ?? [];
  const tenders: J[] = order.tenders ?? [];
  const tips = sum(tenders.map((t) => t.tip_money?.amount ?? 0));
  const paid = sum(tenders.map((t) => t.amount_money?.amount ?? 0));

  if (!lines.length && !(order.service_charges ?? []).length) {
    // A payment-only order has no line items: its total is what was charged.
    const total = order.total_money?.amount ?? paid;
    Object.assign(order, {
      total_money: money(total, cur),
      total_tax_money: money(0, cur),
      total_discount_money: money(0, cur),
      total_tip_money: money(tips, cur),
      total_service_charge_money: money(0, cur),
      net_amount_due_money: money(Math.max(0, total - paid), cur),
    });
    order.net_amounts = { total_money: order.total_money, tax_money: money(0, cur), discount_money: money(0, cur), tip_money: money(tips, cur), service_charge_money: money(0, cur) };
    return;
  }

  const gross = lines.map((l) => {
    const base = Math.round((l.base_price_money?.amount ?? 0) * pct(l.quantity ?? "1"));
    const mods = sum((l.modifiers ?? []).map((m: J) => (m.base_price_money?.amount ?? 0) * Math.max(1, pct(m.quantity ?? "1")))) * Math.max(1, pct(l.quantity ?? "1"));
    l.variation_total_price_money = money(base, cur);
    l.gross_sales_money = money(base + Math.round(mods), cur);
    l.applied_discounts = [];
    l.applied_taxes = [];
    return base + Math.round(mods);
  });
  const lineDiscount = lines.map(() => 0);
  const lineTax = lines.map(() => 0);
  const lineTaxAdded = lines.map(() => 0);

  // A discount or tax with scope LINE_ITEM only touches the lines that asked for it by uid.
  const asked = (l: J, kind: "discount" | "tax", uid: string) => ((kind === "discount" ? l._asked_discounts : l._asked_taxes) ?? []).includes(uid);
  const eligible = (scope: string, kind: "discount" | "tax", uid: string) => lines.map((_, i) => i).filter((i) => scope !== "LINE_ITEM" || asked(lines[i]!, kind, uid));

  for (const d of order.discounts ?? []) {
    const idx = eligible(d.scope === "LINE_ITEM" ? "LINE_ITEM" : "ORDER", "discount", d.uid);
    const base = sum(idx.map((i) => gross[i]! - lineDiscount[i]!));
    const amount = d.percentage !== undefined ? Math.round((base * pct(d.percentage)) / 100) : Math.min(d.amount_money?.amount ?? 0, base);
    const share = allocate(amount, idx.map((i) => gross[i]!));
    idx.forEach((i, k) => {
      lineDiscount[i]! += share[k]!;
      lines[i]!.applied_discounts.push({ uid: mixedId(12), discount_uid: d.uid, applied_money: money(share[k]!, cur) });
    });
    d.applied_money = money(amount, cur);
  }
  for (const t of order.taxes ?? []) {
    const idx = eligible(t.scope === "LINE_ITEM" ? "LINE_ITEM" : "ORDER", "tax", t.uid);
    const rate = pct(t.percentage);
    let total = 0;
    idx.forEach((i) => {
      const base = gross[i]! - lineDiscount[i]!;
      const tax = t.type === "INCLUSIVE" ? Math.round(base - base / (1 + rate / 100)) : Math.round((base * rate) / 100);
      lineTax[i]! += tax;
      if (t.type !== "INCLUSIVE") lineTaxAdded[i]! += tax;
      total += tax;
      lines[i]!.applied_taxes.push({ uid: mixedId(12), tax_uid: t.uid, applied_money: money(tax, cur) });
    });
    t.applied_money = money(total, cur);
  }
  lines.forEach((l, i) => {
    l.total_discount_money = money(lineDiscount[i]!, cur);
    l.total_tax_money = money(lineTax[i]!, cur);
    l.total_money = money(gross[i]! - lineDiscount[i]! + lineTaxAdded[i]!, cur);
    l.total_service_charge_money = money(0, cur);
    if (!l.applied_discounts.length) delete l.applied_discounts;
    if (!l.applied_taxes.length) delete l.applied_taxes;
  });

  const afterDiscount = sum(gross) - sum(lineDiscount);
  let serviceTotal = 0;
  for (const sc of order.service_charges ?? []) {
    const amount = sc.percentage !== undefined ? Math.round((afterDiscount * pct(sc.percentage)) / 100) : (sc.amount_money?.amount ?? 0);
    sc.applied_money = money(amount, cur);
    sc.total_money = money(amount, cur);
    sc.total_tax_money = money(0, cur);
    serviceTotal += amount;
  }
  const taxTotal = sum(lineTax);
  const base = afterDiscount + sum(lineTaxAdded) + serviceTotal;
  const total = base + tips;
  Object.assign(order, {
    total_money: money(total, cur),
    total_tax_money: money(taxTotal, cur),
    total_discount_money: money(sum(lineDiscount), cur),
    total_tip_money: money(tips, cur),
    total_service_charge_money: money(serviceTotal, cur),
    net_amount_due_money: money(Math.max(0, total - paid), cur),
  });
  order.net_amounts = { total_money: order.total_money, tax_money: order.total_tax_money, discount_money: order.total_discount_money, tip_money: order.total_tip_money, service_charge_money: order.total_service_charge_money };
}

/** Keep only what Square lets a caller set on a line, a tax, a discount, a service charge. */
function cleanLine(raw: J, i: number, lk: Lks): J {
  const field = `order.line_items[${i}]`;
  if (raw.quantity === undefined || raw.quantity === null || raw.quantity === "") throw E.missing(`${field}.quantity`);
  if (!/^\d+(\.\d{1,5})?$/.test(String(raw.quantity))) throw E.invalid(`${field}.quantity`, "Quantity must be a positive number with at most five decimal places.");
  const line: J = { uid: raw.uid ?? mixedId(12), quantity: String(raw.quantity), item_type: "ITEM" };
  if (raw.catalog_object_id) {
    const v = findCatalogObject(lk.state, raw.catalog_object_id);
    if (!v || v.type !== "ITEM_VARIATION") throw E.notFound(`Catalog object \`${raw.catalog_object_id}\` was not found.`, `${field}.catalog_object_id`);
    const item = lk.state.catalog.find((o) => o.id === v.item_variation_data?.item_id);
    line.name = raw.name ?? item?.item_data?.name ?? v.item_variation_data?.name;
    line.variation_name = v.item_variation_data?.name;
    line.catalog_object_id = v.id;
    line.catalog_version = v.version;
    if (v.item_variation_data?.price_money) line.base_price_money = clone(v.item_variation_data.price_money);
  }
  if (raw.name !== undefined) line.name = raw.name;
  if (raw.variation_name !== undefined) line.variation_name = raw.variation_name;
  if (raw.base_price_money) line.base_price_money = parseMoney(raw.base_price_money, `${field}.base_price_money`);
  if (!line.name) throw E.missing(`${field}.name`);
  if (!line.base_price_money) throw E.missing(`${field}.base_price_money`);
  if (raw.note) line.note = raw.note;
  if (raw.metadata) line.metadata = raw.metadata;
  if (Array.isArray(raw.modifiers)) line.modifiers = raw.modifiers.map((m: J) => compact({ uid: m.uid ?? mixedId(12), name: m.name, base_price_money: m.base_price_money ? parseMoney(m.base_price_money, `${field}.modifiers`) : undefined, quantity: m.quantity ?? "1" }));
  line._asked_discounts = (raw.applied_discounts ?? []).map((a: J) => a.discount_uid);
  line._asked_taxes = (raw.applied_taxes ?? []).map((a: J) => a.tax_uid);
  return line;
}

const cleanTax = (t: J, i: number): J => {
  if (t.percentage === undefined) throw E.missing(`order.taxes[${i}].percentage`);
  return compact({ uid: t.uid ?? mixedId(12), name: t.name ?? "Tax", type: t.type ?? "ADDITIVE", percentage: String(t.percentage), scope: t.scope ?? "ORDER", catalog_object_id: t.catalog_object_id });
};
const cleanDiscount = (d: J, i: number): J => {
  const base = { uid: d.uid ?? mixedId(12), name: d.name ?? "Discount", scope: d.scope ?? "ORDER", catalog_object_id: d.catalog_object_id };
  if (d.percentage !== undefined) return compact({ ...base, type: "FIXED_PERCENTAGE", percentage: String(d.percentage) });
  if (d.amount_money) return compact({ ...base, type: "FIXED_AMOUNT", amount_money: parseMoney(d.amount_money, `order.discounts[${i}].amount_money`) });
  throw E.missing(`order.discounts[${i}].percentage`);
};
const cleanCharge = (s: J, i: number): J => {
  const base = { uid: s.uid ?? mixedId(12), name: s.name ?? "Service charge", calculation_phase: s.calculation_phase ?? "SUBTOTAL_PHASE", taxable: !!s.taxable };
  if (s.percentage !== undefined) return { ...base, type: "CUSTOM", percentage: String(s.percentage) };
  if (s.amount_money) return { ...base, type: "CUSTOM", amount_money: parseMoney(s.amount_money, `order.service_charges[${i}].amount_money`) };
  throw E.missing(`order.service_charges[${i}].percentage`);
};

/** What a caller sees: the order without the working fields. */
export const orderView = (o: J): J => {
  const v = clone(o);
  for (const l of v.line_items ?? []) {
    delete l._asked_discounts;
    delete l._asked_taxes;
  }
  return v;
};

const orderEvent = (kind: "created" | "updated", o: J) => ({
  [`order_${kind}`]: compact({ created_at: o.created_at, ...(kind === "updated" ? { updated_at: o.updated_at } : {}), location_id: o.location_id, order_id: o.id, state: o.state, version: o.version }),
});

export function emitOrder(lk: Lks, kind: "created" | "updated", o: J) {
  emitSquare(lk, `order.${kind}`, `order_${kind}`, o.id, orderEvent(kind, o), `Sent order.${kind}`);
}

/** Make an order. `build` is Square's `order` object. */
export function createOrder(lk: Lks, build: J, opts: { silent?: boolean; at?: number } = {}): J {
  const locationId = build.location_id;
  if (!locationId) throw E.missing("order.location_id");
  if (!lk.state.locations.some((l) => l.id === locationId)) throw E.notFound(`Location \`${locationId}\` was not found.`, "order.location_id");
  if (build.customer_id && !lk.state.customers.some((c) => c.id === build.customer_id)) throw sqError(404, "INVALID_REQUEST_ERROR", "CUSTOMER_NOT_FOUND", `The provided customer id \`${build.customer_id}\` can't be found in the merchant's customers list.`, "order.customer_id");
  if (build.state && !["OPEN", "DRAFT"].includes(build.state)) throw E.invalid("order.state", "A new order must be OPEN or DRAFT.");
  const now = opts.at ?? lk.now();
  const order: J = compact({
    id: mixedId(28),
    location_id: locationId,
    reference_id: build.reference_id,
    source: { name: `Sandbox for ${lk.state.applicationId}` },
    customer_id: build.customer_id,
    line_items: (build.line_items ?? []).map((l: J, i: number) => cleanLine(l, i, lk)),
    taxes: build.taxes?.map(cleanTax),
    discounts: build.discounts?.map(cleanDiscount),
    service_charges: build.service_charges?.map(cleanCharge),
    fulfillments: build.fulfillments?.map((f: J) => ({ uid: mixedId(12), type: f.type, state: f.state ?? "PROPOSED", ...compact({ pickup_details: f.pickup_details, shipment_details: f.shipment_details }) })),
    ticket_name: build.ticket_name,
    metadata: build.metadata,
    created_at: iso(now),
    updated_at: iso(now),
    state: build.state ?? "OPEN",
    version: 1,
  });
  if (!order.line_items.length) delete order.line_items;
  computeTotals(lk, order);
  lk.state.orders.push(order);
  if (!opts.silent) emitOrder(lk, "created", order);
  return order;
}

/** Add a payment to an order as a tender, and close the order when nothing is left to pay. */
export function attachTender(lk: Lks, order: J, payment: J, opts: { silent?: boolean; at?: number } = {}) {
  const when = iso(opts.at ?? lk.now());
  const tenders: J[] = (order.tenders ??= []);
  const existing = tenders.find((t) => t.payment_id === payment.id);
  const tender: J = compact({
    id: payment.id,
    location_id: payment.location_id,
    created_at: payment.created_at,
    amount_money: clone(payment.total_money),
    tip_money: payment.tip_money ? clone(payment.tip_money) : undefined,
    processing_fee_money: payment.processing_fee?.[0]?.amount_money,
    customer_id: payment.customer_id,
    type: payment.source_type === "CARD" ? "CARD" : "OTHER",
    card_details: payment.card_details ? { status: payment.card_details.status, card: clone(payment.card_details.card), entry_method: payment.card_details.entry_method } : undefined,
    payment_id: payment.id,
  });
  if (existing) Object.assign(existing, tender);
  else tenders.push(tender);
  computeTotals(lk, order);
  order.updated_at = when;
  order.version = (order.version ?? 1) + 1;
  const wasOpen = order.state === "OPEN";
  if (wasOpen && order.net_amount_due_money.amount === 0 && tenders.every((t) => t.card_details?.status !== "AUTHORIZED")) {
    order.state = "COMPLETED";
    order.closed_at = when;
  }
  if (!opts.silent) emitOrder(lk, "updated", order);
}

export function mountOrders(app: FakeApp) {
  app.post("/v2/orders", route(async (c, lk: Lks) => {
    const body = await readBody(c);
    if (!body.order || typeof body.order !== "object") throw E.missing("order");
    const replay = idemGet(lk.state, "order", body.idempotency_key, body);
    if (replay?.id) {
      const found = findOrder(lk.state, replay.id);
      if (found) return json({ order: orderView(found) });
    }
    const order = createOrder(lk, body.order);
    idemSet(lk.state, "order", body.idempotency_key, body, { id: order.id });
    lk.note({ sentence: `Opened an order for ${usd(order.total_money)}${order.line_items ? ` (${order.line_items.length} item${order.line_items.length === 1 ? "" : "s"})` : ""} in Square`, title: "Create order" });
    return json({ order: orderView(order) });
  }));

  app.get("/v2/orders/:id", route((c, lk: Lks) => {
    const order = findOrder(lk.state, c.req.param("id"));
    if (!order) throw E.notFound(`Order with id \`${c.req.param("id")}\` not found.`);
    lk.note({ sentence: `Looked up a Square order for ${usd(order.total_money)} (${order.state.toLowerCase()})`, title: "Read order" });
    return json({ order: orderView(order) });
  }));

  app.put("/v2/orders/:id", route(async (c, lk: Lks) => {
    const order = findOrder(lk.state, c.req.param("id"));
    if (!order) throw E.notFound(`Order with id \`${c.req.param("id")}\` not found.`);
    const body = await readBody(c);
    const patch: J = body.order ?? {};
    if (patch.version === undefined) throw E.missing("order.version");
    if (asInt(patch.version) !== order.version) throw E.conflict("CONFLICT", `Order version ${String(patch.version)} does not match the current version ${order.version}.`, "order.version");
    if (!["OPEN", "DRAFT"].includes(order.state)) throw E.bad(`A ${order.state} order can't be updated.`);
    for (const k of ["reference_id", "customer_id", "ticket_name"]) if (patch[k] !== undefined) order[k] = patch[k];
    if (patch.metadata) order.metadata = { ...(order.metadata ?? {}), ...patch.metadata };
    if (patch.state) {
      if (!["OPEN", "CANCELED", "DRAFT"].includes(patch.state)) throw E.invalid("order.state", "An order can be moved to OPEN or CANCELED.");
      order.state = patch.state;
      if (patch.state === "CANCELED") order.closed_at = iso(lk.now());
    }
    const merge = (key: string, make: (x: J, i: number) => J) => {
      if (!Array.isArray(patch[key])) return;
      const list: J[] = (order[key] ??= []);
      patch[key].forEach((raw: J, i: number) => {
        const at = raw.uid ? list.findIndex((x) => x.uid === raw.uid) : -1;
        if (at >= 0) list[at] = make({ ...list[at], ...raw }, i);
        else list.push(make(raw, i));
      });
    };
    merge("line_items", (l, i) => cleanLine(l, i, lk));
    merge("taxes", cleanTax);
    merge("discounts", cleanDiscount);
    merge("service_charges", cleanCharge);
    for (const f of body.fields_to_clear ?? []) {
      const m = /^(line_items|taxes|discounts|service_charges)\[([^\]]+)\]$/.exec(String(f));
      if (m) order[m[1]!] = (order[m[1]!] ?? []).filter((x: J) => x.uid !== m[2]);
      else delete order[String(f)];
    }
    for (const k of ["line_items", "taxes", "discounts", "service_charges"]) if (order[k] && !order[k].length) delete order[k];
    computeTotals(lk, order);
    order.updated_at = iso(lk.now());
    order.version += 1;
    emitOrder(lk, "updated", order);
    lk.note({ sentence: `Changed a Square order (now ${usd(order.total_money)}, ${order.state.toLowerCase()})`, title: "Update order" });
    return json({ order: orderView(order) });
  }));

  /** Pay an order with payments that were made for it (delayed-capture payments are completed). */
  app.post("/v2/orders/:id/pay", route(async (c, lk: Lks) => {
    const order = findOrder(lk.state, c.req.param("id"));
    if (!order) throw E.notFound(`Order with id \`${c.req.param("id")}\` not found.`);
    const body = await readBody(c);
    if (body.order_version !== undefined && asInt(body.order_version) !== order.version) throw E.conflict("CONFLICT", "Order version does not match the current version.", "order_version");
    if (order.state !== "OPEN") throw E.bad(`The order is ${order.state} and can't be paid.`, "order_id");
    const ids: string[] = Array.isArray(body.payment_ids) ? body.payment_ids : [];
    for (const id of ids) {
      const p = findPayment(lk.state, id);
      if (!p) throw E.notFound(`Payment \`${id}\` was not found.`, "payment_ids");
      if (p.order_id && p.order_id !== order.id) throw E.bad(`Payment \`${id}\` belongs to another order.`, "payment_ids");
      p.order_id = order.id;
      if (p.status === "APPROVED") completePayment(lk, p);
      else attachTender(lk, order, p);
    }
    if (!ids.length && order.net_amount_due_money.amount === 0) {
      order.state = "COMPLETED";
      order.closed_at = iso(lk.now());
      order.version += 1;
      emitOrder(lk, "updated", order);
    }
    lk.note({ sentence: `Paid a Square order (${usd(order.total_money)})`, title: "Pay order" });
    return json({ order: orderView(order) });
  }));

  app.post("/v2/orders/search", route(async (c, lk: Lks) => {
    const body = await readBody(c);
    const f: J = body.query?.filter ?? {};
    const sort: J = body.query?.sort ?? {};
    const locs: string[] | undefined = Array.isArray(body.location_ids) && body.location_ids.length ? body.location_ids : undefined;
    let list = lk.state.orders.filter((o) => {
      if (locs && !locs.includes(o.location_id)) return false;
      if (f.state_filter?.states?.length && !f.state_filter.states.includes(o.state)) return false;
      if (f.customer_filter?.customer_ids?.length && !f.customer_filter.customer_ids.includes(o.customer_id)) return false;
      for (const [k, field] of [["created_at", "created_at"], ["updated_at", "updated_at"], ["closed_at", "closed_at"]] as const) {
        const r = f.date_time_filter?.[k];
        if (!r) continue;
        const t = Date.parse(o[field] ?? "");
        if (Number.isNaN(t) || (r.start_at && t < Date.parse(r.start_at)) || (r.end_at && t >= Date.parse(r.end_at))) return false;
      }
      return true;
    });
    const field = sort.sort_field === "UPDATED_AT" ? "updated_at" : sort.sort_field === "CLOSED_AT" ? "closed_at" : "created_at";
    list = [...list].sort((a, b) => String(a[field] ?? "").localeCompare(String(b[field] ?? "")));
    if (sort.sort_order !== "ASC") list.reverse();
    const { items, cursor } = paginate(list, body.cursor, body.limit, 500);
    lk.note({ sentence: `Searched Square orders (${list.length} found)`, title: "Search orders" });
    return json(listBody("orders", items.map(orderView), cursor));
  }));

  app.post("/v2/orders/batch-retrieve", route(async (c, lk: Lks) => {
    const body = await readBody(c);
    if (!Array.isArray(body.order_ids) || !body.order_ids.length) throw E.missing("order_ids");
    const orders = (body.order_ids as string[]).map((id) => findOrder(lk.state, id)).filter((o): o is J => !!o).map((o) => orderView(o));
    return json(listBody("orders", orders));
  }));
}
