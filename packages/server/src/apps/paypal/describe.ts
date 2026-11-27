/**
 * Plain-English Activity lines for the PayPal routes that did not describe themselves (mostly the ones that failed
 * before they got that far).
 */
import type { Lk, Note } from "../../define-app.js";
import { findAuthorization, findCapture, findOrder, type PayPalState } from "./state.js";
import { pretty } from "./util.js";

const WHAT: Array<[RegExp, (m: RegExpExecArray, lk: Lk<PayPalState>) => string, string]> = [
  [/^POST \/v1\/oauth2\/token$/, () => "a token request", "Get access token"],
  [/^POST \/v2\/checkout\/orders$/, () => "a new order", "Create order"],
  [/^POST \/v2\/checkout\/orders\/([^/]+)\/capture$/, (m, lk) => orderWords(lk, m[1], "the payment for"), "Capture order"],
  [/^POST \/v2\/checkout\/orders\/([^/]+)\/authorize$/, (m, lk) => orderWords(lk, m[1], "the hold for"), "Authorize order"],
  [/^(GET|PATCH) \/v2\/checkout\/orders\/([^/]+)$/, (m, lk) => orderWords(lk, m[2], "order"), "Order"],
  [/^GET \/v2\/payments\/captures\/([^/]+)$/, () => "a payment", "Show capture"],
  [/^POST \/v2\/payments\/captures\/([^/]+)\/refund$/, (m, lk) => `a refund of ${captureWords(lk, m[1])}`, "Refund payment"],
  [/^GET \/v2\/payments\/refunds\/([^/]+)$/, () => "a refund", "Show refund"],
  [/^GET \/v2\/payments\/authorizations\/([^/]+)$/, () => "an authorization", "Show authorization"],
  [/^POST \/v2\/payments\/authorizations\/([^/]+)\/capture$/, (m, lk) => `capturing ${authWords(lk, m[1])}`, "Capture authorization"],
  [/^POST \/v2\/payments\/authorizations\/([^/]+)\/void$/, (m, lk) => `voiding ${authWords(lk, m[1])}`, "Void authorization"],
  [/^POST \/v2\/payments\/authorizations\/([^/]+)\/reauthorize$/, () => "reauthorizing an authorization", "Reauthorize"],
  [/^POST \/v1\/notifications\/verify-webhook-signature$/, () => "a webhook signature check", "Verify webhook signature"],
  [/^(GET|POST|PATCH|DELETE) \/v1\/notifications\/webhooks/, () => "a webhook", "Webhook"],
  [/^GET \/v1\/notifications\/webhooks-events/, () => "webhook events", "Webhook events"],
  [/^GET \/v1\/identity\/oauth2\/userinfo$/, () => "the account details", "User info"],
];

function orderWords(lk: Lk<PayPalState>, id: string | undefined, what: string): string {
  const o = findOrder(lk.state, id);
  return o ? `${what} a ${pretty(o.purchase_units[0]?.amount)} order` : `${what} an order`;
}
const captureWords = (lk: Lk<PayPalState>, id: string | undefined) => {
  const c = findCapture(lk.state, id);
  return c ? `the ${pretty(c.item.amount)} payment` : "a payment";
};
const authWords = (lk: Lk<PayPalState>, id: string | undefined) => {
  const a = findAuthorization(lk.state, id);
  return a ? `the ${pretty(a.item.amount)} authorization` : "an authorization";
};

const first = (response: string | null): { issue?: string; description?: string; name?: string; error?: string } => {
  try {
    const j = JSON.parse(response ?? "");
    return { issue: j?.details?.[0]?.issue, description: j?.details?.[0]?.description, name: j?.name, error: typeof j?.error === "string" ? j.error : undefined };
  } catch {
    return {};
  }
};

export function describePayPal(req: { method: string; path: string; status: number; response: string | null; lk: Lk<PayPalState> }): Note | void {
  const key = `${req.method} ${req.path}`;
  for (const [re, words, title] of WHAT) {
    const m = re.exec(key);
    if (!m) continue;
    const what = words(m, req.lk);
    if (req.status >= 400) {
      const f = first(req.response);
      const code = f.issue ?? f.error ?? f.name ?? String(req.status);
      return {
        sentence: `PayPal turned down ${what}${code ? ` (${code})` : ""}${f.description ? `: ${f.description.replace(/\.$/, "")}` : ""}`,
        title: `${title} failed`.slice(0, 60),
        attention: req.status === 401 || req.status === 403 || f.issue === "INSTRUMENT_DECLINED" || undefined,
      };
    }
    return { sentence: `${req.method === "GET" ? "Read" : "Called"} PayPal: ${what}`, title };
  }
  if (req.status >= 400) return { sentence: `PayPal turned down ${req.method} ${req.path} (${req.status})`, title: "PayPal request failed", attention: req.status === 401 || undefined };
}
