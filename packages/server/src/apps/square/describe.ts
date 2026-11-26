/**
 * Plain-English Activity lines for the Square routes that did not describe themselves (mostly the ones that failed
 * before they got that far, and the quiet reads).
 */
import type { Note } from "../../define-app.js";

const WHAT: Array<[RegExp, string, string]> = [
  [/^POST \/v2\/payments$/, "a card payment", "Card payment"],
  [/^GET \/v2\/payments$/, "the payment list", "List payments"],
  [/^(GET|PUT) \/v2\/payments\/[^/]+$/, "a payment", "Payment"],
  [/^POST \/v2\/payments\/[^/]+\/complete$/, "capturing a payment", "Complete payment"],
  [/^POST \/v2\/payments\/[^/]+\/cancel$/, "canceling a payment", "Cancel payment"],
  [/^POST \/v2\/payments\/cancel$/, "canceling a payment", "Cancel payment"],
  [/^POST \/v2\/refunds$/, "a refund", "Refund payment"],
  [/^GET \/v2\/refunds(\/[^/]+)?$/, "a refund", "Read refund"],
  [/^POST \/v2\/customers$/, "a new customer", "Add customer"],
  [/^POST \/v2\/customers\/search$/, "a customer search", "Search customers"],
  [/^GET \/v2\/customers$/, "the customer list", "List customers"],
  [/^(GET|PUT|DELETE) \/v2\/customers\/[^/]+$/, "a customer", "Customer"],
  [/^POST \/v2\/customers\/bulk-/, "a bulk customer request", "Bulk customers"],
  [/^POST \/v2\/catalog\/(object|batch-upsert)$/, "a catalog change", "Save catalog"],
  [/^GET \/v2\/catalog\/object\/[^/]+$/, "a catalog object", "Read catalog object"],
  [/^DELETE \/v2\/catalog\/object\/[^/]+$/, "deleting a catalog object", "Delete catalog object"],
  [/^(GET|POST) \/v2\/catalog\//, "the catalog", "Catalog"],
  [/^POST \/v2\/orders$/, "a new order", "Create order"],
  [/^POST \/v2\/orders\/search$/, "an order search", "Search orders"],
  [/^POST \/v2\/orders\/[^/]+\/pay$/, "paying an order", "Pay order"],
  [/^(GET|PUT) \/v2\/orders\/[^/]+$/, "an order", "Order"],
  [/^(GET|POST) \/v2\/orders/, "orders", "Orders"],
  [/^POST \/v2\/cards$/, "saving a card", "Save card"],
  [/^(GET|POST) \/v2\/cards/, "a saved card", "Card"],
  [/^GET \/v2\/locations/, "locations", "Locations"],
  [/^GET \/v2\/merchants/, "the merchant", "Merchant"],
  [/^(GET|POST|PUT|DELETE) \/v2\/webhooks/, "a webhook subscription", "Webhook subscription"],
];

const first = (response: string | null): { code?: string; detail?: string } => {
  try {
    const e = JSON.parse(response ?? "")?.errors?.[0];
    return { code: e?.code, detail: e?.detail };
  } catch {
    return {};
  }
};

export function describeSquare(req: { method: string; path: string; status: number; response: string | null }): Note | void {
  const key = `${req.method} ${req.path}`;
  const hit = WHAT.find(([re]) => re.test(key));
  const what = hit?.[1] ?? "something";
  const title = hit?.[2] ?? `${req.method === "GET" ? "Read" : "Call"} ${req.path.split("/").filter(Boolean).slice(1, 3).join("/")}`.slice(0, 60);
  if (req.status >= 400) {
    const { code, detail } = first(req.response);
    const reason = req.status === 401 ? "Square didn't accept the access token" : detail ? detail.replace(/\.$/, "") : code ?? String(req.status);
    return {
      sentence: `Square turned down ${what}${req.status === 401 ? `: ${reason}` : code ? ` (${code}): ${reason}` : ""}`,
      title: `${title} failed`.slice(0, 60),
      attention: req.status === 401 || req.status === 403 || undefined,
      why: req.status === 401 ? { text: "The request carried a token Lookalyke doesn't know. Use this sandbox's access token (Connect shows it) as the Bearer token.", linkLabel: "See Connect", to: "/services/square" } : undefined,
    };
  }
  return { sentence: `${req.method === "GET" ? "Read" : "Called"} Square: ${what}`, title };
}
