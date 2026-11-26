/**
 * Cards on file: `POST /v2/cards` saves a card for a customer from a source token (a test nonce in the sandbox), and a
 * later payment names it as `source_id` (`ccof:...`).
 */
import { json, readBody, type FakeApp } from "../../define-app.js";
import { cardError, OUTCOME_WORDS, resolveSource } from "./sources.js";
import { customerName, findCard, findCustomer, type Lks } from "./state.js";
import { emitSquare } from "./webhooks.js";
import { clone, compact, E, idemGet, idemSet, iso, listBody, mixedId, need, paginate, route, sqError, SqError, type J } from "./util.js";

/** A card as the API shows it: no internal fields. */
const view = (c: J): J => {
  const v = clone(c);
  delete v.created_at;
  return v;
};

/** Save a card for a customer (used by the route, by seeds, and by triggers). */
export function createCard(lk: Lks, input: { sourceId: string; customerId: string; cardholderName?: string; billingAddress?: J; referenceId?: string }, opts: { silent?: boolean; at?: number } = {}): J {
  const customer = findCustomer(lk.state, input.customerId);
  if (!customer) throw sqError(404, "INVALID_REQUEST_ERROR", "CUSTOMER_NOT_FOUND", `The provided customer id \`${input.customerId}\` can't be found in the merchant's customers list.`, "card.customer_id");
  const r = resolveSource(lk, input.sourceId, { consumeSetting: !opts.silent });
  const bad = r.failed ?? r.fromSetting;
  if (bad) {
    const err = cardError(bad);
    err.meta = { outcome: bad, fromSetting: !!r.fromSetting, source: input.sourceId, customer: customerName(customer) };
    throw err;
  }
  const card: J = compact({
    id: `ccof:${mixedId(16)}`,
    state: "ENABLED",
    card_brand: r.card.card_brand,
    last_4: r.card.last_4,
    exp_month: r.card.exp_month,
    exp_year: r.card.exp_year,
    cardholder_name: input.cardholderName,
    billing_address: input.billingAddress,
    fingerprint: r.card.fingerprint,
    customer_id: input.customerId,
    merchant_id: lk.state.merchant.id,
    reference_id: input.referenceId,
    enabled: true,
    card_type: r.card.card_type,
    prepaid_type: "NOT_PREPAID",
    bin: r.card.bin,
    version: 1,
    created_at: iso(opts.at ?? lk.now()),
  });
  lk.state.cards.push(card);
  if (!opts.silent) emitSquare(lk, "card.created", "card", card.id, { card: view(card) }, `Sent card.created (${card.card_brand} ending ${card.last_4})`);
  return card;
}

export function mountCards(app: FakeApp) {
  app.post("/v2/cards", route(async (c, lk: Lks) => {
    const body = await readBody(c);
    need(body, "idempotency_key");
    need(body, "source_id");
    if (!body.card || typeof body.card !== "object") throw E.missing("card");
    if (!body.card.customer_id) throw E.missing("card.customer_id");
    const replay = idemGet(lk.state, "card", body.idempotency_key, body);
    if (replay?.id) {
      const found = findCard(lk.state, replay.id);
      if (found) return json({ card: view(found) });
    }
    const who = findCustomer(lk.state, body.card.customer_id);
    try {
      const card = createCard(lk, { sourceId: body.source_id, customerId: body.card.customer_id, cardholderName: body.card.cardholder_name, billingAddress: body.card.billing_address, referenceId: body.card.reference_id });
      idemSet(lk.state, "card", body.idempotency_key, body, { id: card.id });
      lk.note({ sentence: `Saved a ${card.card_brand.replace("_", " ").toLowerCase()} card ending ${card.last_4} for ${customerName(who)}`, title: `Save card for ${customerName(who)}`, idempotencyKey: body.idempotency_key, tag: "payments" });
      return json({ card: view(card) });
    } catch (e) {
      if (e instanceof SqError && e.meta?.outcome) {
        lk.note({
          sentence: `Square would not save the card for ${customerName(who)}: it ${OUTCOME_WORDS[e.meta.outcome as keyof typeof OUTCOME_WORDS]}`,
          title: "Card not saved",
          attention: true,
          tag: "payments",
          why: e.meta.fromSetting
            ? { text: "The next card in the Square settings was set to fail, so saving it failed.", linkLabel: "Change in Square settings", to: "/services/square" }
            : { text: `The test token ${e.meta.source} always ends this way in Square's sandbox.`, linkLabel: "See Square's test tokens", to: "/services/square" },
        });
      }
      throw e;
    }
  }));

  app.get("/v2/cards", route((c, lk: Lks) => {
    const q = new URL(c.req.url).searchParams;
    let list = lk.state.cards.filter((x) => {
      if (q.get("include_disabled") !== "true" && x.enabled === false) return false;
      if (q.get("customer_id") && x.customer_id !== q.get("customer_id")) return false;
      if (q.get("reference_id") && x.reference_id !== q.get("reference_id")) return false;
      return true;
    });
    list = [...list].sort((a, b) => String(a.created_at).localeCompare(String(b.created_at)));
    if (q.get("sort_order") === "DESC") list.reverse();
    const { items, cursor } = paginate(list, q.get("cursor"), q.get("limit"), 100);
    lk.note({ sentence: `Listed saved Square cards (${list.length} found)`, title: "List cards" });
    return json(listBody("cards", items.map(view), cursor));
  }));

  app.get("/v2/cards/:id", route((c, lk: Lks) => {
    const card = findCard(lk.state, c.req.param("id"));
    if (!card) throw E.notFound(`Card with id \`${c.req.param("id")}\` not found.`);
    return json({ card: view(card) });
  }));

  app.post("/v2/cards/:id/disable", route((c, lk: Lks) => {
    const card = findCard(lk.state, c.req.param("id"));
    if (!card) throw E.notFound(`Card with id \`${c.req.param("id")}\` not found.`);
    card.enabled = false;
    card.state = "DISABLED";
    card.version = (card.version ?? 1) + 1;
    emitSquare(lk, "card.disabled", "card", card.id, { card: view(card) }, `Sent card.disabled (${card.card_brand} ending ${card.last_4})`);
    lk.note({ sentence: `Disabled the ${card.card_brand.replace("_", " ").toLowerCase()} card ending ${card.last_4} on file`, title: "Disable card" });
    return json({ card: view(card) });
  }));
}
