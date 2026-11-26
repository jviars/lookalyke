/**
 * PayPal's sign-in: the client-credentials token (`POST /v1/oauth2/token`, Basic client id : client secret), the
 * user-info call, the buyer-approval page that an order's `approve` link opens, and the webhook certificate.
 *
 * The client id is the sandbox's public key; the client secret is its secret key. The access token that comes back is
 * the only thing the other calls accept as a Bearer token (a secret key as a Bearer token is refused, as PayPal does).
 */
import { json, lkOf, readBody, type AppDefinition, type FakeApp, type FakeContext } from "../../define-app.js";
import { approveOrder, orderTotal } from "./orders.js";
import { certResponse, CERT_PATH } from "./webhooks.js";
import { BUYERS, findOrder, tokenHash, type Lks } from "./state.js";
import { hex, iso, unauthorized, errorResponse, pretty, route } from "./util.js";
import { createHash } from "node:crypto";

const TOKEN_LIFETIME = 32400; // 9 hours, as PayPal's
const SCOPE =
  "https://uri.paypal.com/services/invoicing https://uri.paypal.com/services/vault/payment-tokens/read https://uri.paypal.com/services/disputes/read-buyer https://uri.paypal.com/services/payments/realtimepayment https://uri.paypal.com/services/disputes/update-seller https://uri.paypal.com/services/payments/payment/authcapture openid https://uri.paypal.com/services/disputes/read-seller Braintree:Vault https://uri.paypal.com/services/payments/refund https://api.paypal.com/v1/vault/credit-card https://api.paypal.com/v1/payments/.* https://uri.paypal.com/payments/payouts https://uri.paypal.com/services/vault/payment-tokens/readwrite https://api.paypal.com/v1/vault/credit-card/.* https://uri.paypal.com/services/subscriptions https://uri.paypal.com/services/applications/webhooks";

/** Paths that carry no Bearer token: the token call itself, and the two a browser or a library opens. */
export const isKeyless = (path: string) => path === "/v1/oauth2/token" || path === "/checkoutnow" || CERT_PATH.test(path);

/** Browser-facing paths, found by the sandbox id in the address (the approve link and certificate address say which sandbox). */
export const paypalOpen: NonNullable<AppDefinition["open"]> = {
  match(method, path) {
    return (path === "/checkoutnow" && (method === "GET" || method === "POST")) || (method === "GET" && CERT_PATH.test(path));
  },
  sandboxId({ path, query, form, sandboxes }) {
    const cert = CERT_PATH.exec(path);
    const id = cert ? cert[1] : (query.get("sb") ?? form.sb ?? null);
    return id && sandboxes.some((s) => s.id === id) ? id : null;
  },
};

/** Check the Bearer token on every call but the keyless ones. */
export function checkBearer(c: FakeContext): Response | null {
  const path = new URL(c.req.url).pathname;
  if (isKeyless(path)) return null;
  const lk = lkOf<Lks["state"]>(c) as Lks;
  const token = /^Bearer\s+(.+)$/i.exec(c.req.header("authorization") ?? "")?.[1]?.trim();
  const why = (text: string) => lk.note({ sentence: "PayPal turned away a call: it needs an access token", why: { text, linkLabel: "See Connect", to: "/services/paypal" }, attention: true });
  if (!token) {
    why("PayPal calls carry an access token as Authorization: Bearer. Get one from POST /v1/oauth2/token with the client ID and client secret first.");
    return errorResponse(unauthorized());
  }
  if (!token.startsWith("A21AAK") || !token.includes("lkt_")) {
    why("That Bearer value isn't an access token. PayPal takes the token from POST /v1/oauth2/token (client ID and client secret as Basic auth), not the client secret itself.");
    return errorResponse(unauthorized());
  }
  const known = lk.state.tokens.find((t) => t.hash === tokenHash(token));
  if (known && known.expires < lk.now()) {
    why("That access token expired (they last 9 hours). Ask POST /v1/oauth2/token for a new one.");
    return errorResponse(unauthorized());
  }
  return null;
}

const page = (title: string, body: string, status = 200) =>
  new Response(
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)}</title><style>body{font:16px/1.5 system-ui,sans-serif;background:#f5f7fa;margin:0;display:grid;place-items:center;min-height:100vh}main{background:#fff;border:1px solid #d9dee5;border-radius:12px;padding:28px;max-width:420px;width:calc(100% - 32px)}h1{font-size:20px;margin:0 0 4px}.fake{font-size:12px;color:#5a6472;border-top:1px solid #e6e9ee;margin-top:20px;padding-top:12px}.amt{font-size:32px;font-weight:600;margin:14px 0}label{display:block;font-size:13px;color:#445;margin:12px 0 4px}select,button{font:inherit;width:100%;padding:10px;border-radius:8px;border:1px solid #b9c1cc;background:#fff}button.go{background:#0b5fff;color:#fff;border-color:#0b5fff;margin-top:16px;cursor:pointer}button.no{margin-top:8px;cursor:pointer}</style></head><body><main>${body}<p class="fake">This is Lookalyke's stand-in for the PayPal approval window. It is not PayPal.</p></main></body></html>`,
    { status, headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } },
  );
const esc = (s: unknown) => String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");

/** Only web addresses and an app's own scheme: never script. */
const safeRedirect = (u: string | undefined): u is string => {
  if (!u) return false;
  try {
    return !/^(javascript|data|vbscript|file|blob|about):$/i.test(new URL(u).protocol);
  } catch {
    return false;
  }
};

const back = (url: string, params: Record<string, string>) => {
  const u = new URL(url);
  for (const [k, v] of Object.entries(params)) u.searchParams.set(k, v);
  return new Response(null, { status: 303, headers: { location: u.toString() } });
};

export function mountOAuth(app: FakeApp) {
  app.post("/v1/oauth2/token", route(async (c, lk: Lks) => {
    const basic = /^Basic\s+(.+)$/i.exec(c.req.header("authorization") ?? "");
    const decoded = basic ? Buffer.from(basic[1]!, "base64").toString("utf8") : "";
    const user = decoded.slice(0, Math.max(0, decoded.indexOf(":")));
    if (user !== lk.sandbox.publicKey) {
      lk.note({ sentence: "PayPal refused a token request: the client ID wasn't this sandbox's", why: { text: "PayPal's client ID is the sandbox's public key (lk_public_...) and the client secret is its secret key. Connect shows both.", linkLabel: "See Connect", to: "/services/paypal" }, title: "Get access token", attention: true });
      return json({ error: "invalid_client", error_description: "Client Authentication failed" }, 401);
    }
    const form = await readBody(c);
    if (!form.grant_type) return json({ error: "invalid_request", error_description: "Grant type is required" }, 400);
    if (form.grant_type !== "client_credentials") return json({ error: "unsupported_grant_type", error_description: "Grant type is not supported" }, 400);
    const token = lk.token("A21AAK");
    const now = lk.now();
    lk.state.tokens = [...lk.state.tokens.filter((t) => t.expires > now).slice(-19), { hash: tokenHash(token), at: now, expires: now + TOKEN_LIFETIME * 1000 }];
    lk.note({ sentence: "Gave your app a PayPal access token (good for 9 hours)", title: "Get access token", tag: "other" });
    return json({ scope: SCOPE, access_token: token, token_type: "Bearer", app_id: lk.state.appId, expires_in: TOKEN_LIFETIME, nonce: `${iso(now)}${hex(43)}` });
  }, { mock: false }));

  app.get("/v1/identity/oauth2/userinfo", route((_c, lk: Lks) => {
    const m = lk.state.merchant;
    const id = createHash("sha256").update(m.merchant_id).digest("base64url").slice(0, 27);
    lk.note({ sentence: `Looked up the PayPal account ${m.business_name}`, title: "User info", tag: "other" });
    return json({ user_id: `https://www.paypal.com/webapps/auth/identity/user/${id}`, name: m.business_name, payer_id: m.merchant_id, emails: [{ value: m.email, primary: true, confirmed: true }], verified_account: "true", account_type: "BUSINESS" });
  }));

  /** The page an order's approve link opens. */
  app.get("/checkoutnow", route((c, lk: Lks) => {
    const id = new URL(c.req.url).searchParams.get("token") ?? "";
    const order = findOrder(lk.state, id);
    if (!order) return page("Order not found", `<h1>Order not found</h1><p>No PayPal order <code>${esc(id)}</code> in this sandbox.</p>`, 404);
    lk.note({ sentence: `Opened the approval page for a ${orderTotal(order)} PayPal order`, title: "Open approval page", tag: "payments" });
    if (order.status !== "CREATED" && order.status !== "PAYER_ACTION_REQUIRED") return page("Order already handled", `<h1>${esc(lk.state.merchant.business_name)}</h1><p>This order is ${esc(String(order.status).toLowerCase().replace(/_/g, " "))}, so there is nothing to approve.</p>`);
    const unit = order.purchase_units[0];
    return page(
      "Approve payment",
      `<h1>Pay ${esc(lk.state.merchant.business_name)}</h1><p>${esc(unit.description ?? order._brand ?? "Your order")}</p><div class="amt">${esc(pretty(unit.amount))}</div>
<form method="post" action="${esc(`${lk.appUrl}/checkoutnow`)}"><input type="hidden" name="token" value="${esc(id)}"><input type="hidden" name="sb" value="${esc(lk.sandbox.id)}">
<label for="buyer">Pay as</label><select id="buyer" name="buyer">${BUYERS.map((b) => `<option value="${esc(b.payer_id)}">${esc(`${b.given_name} ${b.surname}`)}</option>`).join("")}</select>
<button class="go" name="action" value="approve">Approve payment</button><button class="no" name="action" value="cancel">Cancel and go back</button></form>`,
    );
  }, { mock: false }));

  app.post("/checkoutnow", route(async (c, lk: Lks) => {
    const f = await readBody(c);
    const order = findOrder(lk.state, String(f.token ?? ""));
    if (!order) return page("Order not found", "<h1>Order not found</h1>", 404);
    if (f.action === "cancel") {
      lk.note({ sentence: `The buyer cancelled a ${orderTotal(order)} PayPal order at the approval page`, title: "Cancel at approval page", tag: "payments" });
      return safeRedirect(order._cancel_url) ? back(order._cancel_url, { token: order.id }) : page("Cancelled", "<h1>Cancelled</h1><p>You can close this window.</p>");
    }
    const buyer = BUYERS.find((b) => b.payer_id === f.buyer) ?? BUYERS[0]!;
    approveOrder(lk, order, { buyer });
    lk.note({ sentence: `${buyer.given_name} ${buyer.surname} approved a ${orderTotal(order)} PayPal order`, title: "Approve order", tag: "payments" });
    return safeRedirect(order._return_url) ? back(order._return_url, { token: order.id, PayerID: buyer.payer_id }) : page("Approved", `<h1>Approved</h1><p>The ${esc(orderTotal(order))} payment is approved. Your app can capture it now. You can close this window.</p>`);
  }, { mock: false }));

  app.get("/v1/notifications/certs/:id", route((_c, lk: Lks) => {
    lk.note({ sentence: "Sent the certificate PayPal webhooks are signed with", title: "Webhook certificate", tag: "webhook" });
    return certResponse();
  }, { mock: false }));
}
