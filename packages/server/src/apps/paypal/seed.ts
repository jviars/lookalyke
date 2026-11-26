/**
 * "Busy spring week" for PayPal: a week of orders from four buyers (one refunded in part, one in full), an
 * authorization still held, an order waiting for its buyer, and one capture PayPal turned down. Nothing here sends a
 * webhook.
 */
import { approveOrder, authorizeOrder, captureOrder, createOrder } from "./orders.js";
import { denyOrderCapture, refundCapture } from "./payments.js";
import { BUYERS, freshState, findCapture, type Lks } from "./state.js";
import type { J } from "./util.js";

const HOUR = 3_600_000;

interface Sale {
  who: number;
  ago: number;
  description: string;
  items: Array<[string, number]>;
  intent?: "CAPTURE" | "AUTHORIZE";
}

const money = (cents: number) => (cents / 100).toFixed(2);

function order(lk: Lks, s: Sale): J {
  const total = s.items.reduce((n, [, c]) => n + c, 0);
  const at = lk.now() - s.ago;
  const o = createOrder(
    lk,
    {
      intent: s.intent ?? "CAPTURE",
      purchase_units: [
        {
          reference_id: "default",
          description: s.description,
          invoice_id: `INV-${1000 + lk.state.orders.length + 40}`,
          amount: { currency_code: "USD", value: money(total), breakdown: { item_total: { currency_code: "USD", value: money(total) } } },
          items: s.items.map(([name, cents]) => ({ name, quantity: "1", unit_amount: { currency_code: "USD", value: money(cents) }, category: "DIGITAL_GOODS" })),
        },
      ],
    },
    { at },
  );
  return o;
}

export function busySpringWeek(lk: Lks) {
  const keep = { appId: lk.state.appId, merchant: lk.state.merchant };
  Object.assign(lk.state, freshState(), keep, { seed: "busy-spring-week" });

  const paid = (s: Sale) => {
    const o = order(lk, s);
    approveOrder(lk, o, { buyer: BUYERS[s.who]!, silent: true });
    captureOrder(lk, o, {}, { silent: true, at: lk.now() - s.ago, ignoreSetting: true });
    return o;
  };

  paid({ who: 0, ago: 5 * 24 * HOUR, description: "Spring cleanup and mulch", items: [["Spring cleanup, standard lot", 27000], ["Mulch delivery", 4500]] });
  const gutters = paid({ who: 1, ago: 4 * 24 * HOUR, description: "Gutter cleaning", items: [["Gutter cleaning, single story", 18000]] });
  const aeration = paid({ who: 2, ago: 3 * 24 * HOUR, description: "Lawn aeration", items: [["Lawn aeration", 12000]] });
  paid({ who: 3, ago: 2 * 24 * HOUR, description: "Spring cleanup, large lot", items: [["Spring cleanup, large lot", 52000]] });
  paid({ who: 0, ago: 24 * HOUR, description: "5-yard mulch load", items: [["Mulch, 5-yard load", 20000]] });

  const gut = findCapture(lk.state, gutters.purchase_units[0].payments.captures[0].id)!;
  refundCapture(lk, gut, { amount: { currency_code: "USD", value: "30.00" }, note_to_payer: "Skipped the back gutters" }, { silent: true, at: lk.now() - 3 * 24 * HOUR });
  const aer = findCapture(lk.state, aeration.purchase_units[0].payments.captures[0].id)!;
  refundCapture(lk, aer, {}, { silent: true, at: lk.now() - 2 * 24 * HOUR });

  // a hold that has not been captured yet
  const held = order(lk, { who: 1, ago: 6 * HOUR, description: "Snow plowing, season deposit", items: [["Snow plowing, season", 60000]], intent: "AUTHORIZE" });
  approveOrder(lk, held, { buyer: BUYERS[1]!, silent: true });
  authorizeOrder(lk, held, {}, { silent: true, at: lk.now() - 6 * HOUR });

  // a capture PayPal turned down
  const denied = order(lk, { who: 3, ago: 20 * HOUR, description: "Gutter guard install, deposit", items: [["Gutter guard deposit", 8500]] });
  approveOrder(lk, denied, { buyer: BUYERS[3]!, silent: true });
  denyOrderCapture(lk, denied, { silent: true });

  // an order whose buyer has not approved it yet
  order(lk, { who: 0, ago: 30 * 60_000, description: "Gutter cleaning, two story", items: [["Gutter cleaning, two story", 26000]] });
}
