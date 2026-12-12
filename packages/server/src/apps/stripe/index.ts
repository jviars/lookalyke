/**
 * Stripe: customers, saved cards, payment and setup intents, charges and refunds, products and prices, invoices,
 * subscriptions, Checkout, balance and payouts, Connect transfers, webhook endpoints and events, in the shapes the real API answers with.
 * Use the official `stripe` package with the sandbox's key (see `notes` for how to point it here).
 *
 *   state.ts       what is kept for a sandbox          util.ts      ids, errors, parameters, lists, expand, search
 *   cards.ts       test cards and what they do         render.ts    how records are shown, names for sentences
 *   customers.ts   customers and their cards           methods.ts   payment methods, tokens, setup intents
 *   payments.ts    payment intents, charges, refunds   invoices.ts  invoices and invoice items
 *   subs.ts        subscriptions                       checkout.ts  Checkout sessions    hosted.ts   the pages they link to
 *   money.ts       balance and payouts                 hooks.ts     events, webhook endpoints, signing
 *   transfers.ts   Connect: connected accounts, transfers to them, reversals
 *   seed.ts        busy-spring-week, card-trouble      triggers.ts, data.ts, describe.ts   what the dashboard shows
 */
import crypto from "node:crypto";
import { defineApp, json, lkOf, type FakeContext } from "../../define-app.js";
import { mountCatalogRoutes } from "./catalog.js";
import { mountCheckoutRoutes } from "./checkout.js";
import { stripeData } from "./data.js";
import { describeStripe } from "./describe.js";
import { mountHostedPages } from "./hosted.js";
import { busySpringWeek, cardTrouble } from "./seed.js";
import { mountSubscriptionRoutes } from "./subs.js";
import { stripeTriggers } from "./triggers.js";
import { mountCustomerRoutes } from "./customers.js";
import { mountMethodRoutes } from "./methods.js";
import { mountInvoiceRoutes } from "./invoices.js";
import { mountMoneyRoutes, settlePayouts } from "./money.js";
import { mountPaymentRoutes } from "./payments.js";
import { mountTransferRoutes } from "./transfers.js";
import { mountWebhookRoutes, signStripe, STRIPE_EVENTS } from "./hooks.js";
import { errorResponse } from "./routes.js";
import { boot, defaultSettings, freshState, type StripeState } from "./state.js";
import { API_VERSION, errorBody, params, setReqInfo, StripeError } from "./util.js";

/** Stripe's masking of a key it does not know: `sk_test_********************1234`. */
function mask(key: string): string {
  if (key.length <= 12) return `${key.slice(0, 3)}${"*".repeat(Math.max(0, key.length - 3))}`;
  return `${key.slice(0, 8)}${"*".repeat(key.length - 12)}${key.slice(-4)}`;
}

function keyFrom(c: FakeContext | { req: { header: (n: string) => string | undefined } }): string {
  const auth = c.req.header("authorization") ?? "";
  const bearer = /^Bearer\s+(.+)$/i.exec(auth);
  if (bearer) return bearer[1]!.trim();
  const basic = /^Basic\s+(.+)$/i.exec(auth);
  if (basic) {
    try {
      const dec = Buffer.from(basic[1]!, "base64").toString("utf8");
      return dec.slice(0, dec.indexOf(":") < 0 ? undefined : dec.indexOf(":"));
    } catch {
      return "";
    }
  }
  return "";
}

const STRIPE_HEADERS = { "stripe-version": API_VERSION };

/** What a publishable key may do: make card tokens and payment methods, and use a payment or setup intent's client secret. */
const PUBLIC_OK: Array<[string, RegExp]> = [
  ["POST", /^\/v1\/tokens$/],
  ["POST", /^\/v1\/payment_methods$/],
  ["GET", /^\/v1\/(payment|setup)_intents\/[^/]+$/],
  ["POST", /^\/v1\/(payment|setup)_intents\/[^/]+\/(confirm|cancel)$/],
];

export default defineApp<StripeState>({
  id: "stripe",
  name: "Stripe",
  path: "/stripe",
  category: "Payments",
  auth: [{ kind: "bearer" }, { kind: "basic-user" }],
  error: (status, message, c) => {
    let msg = message;
    let type = status >= 500 ? "api_error" : "invalid_request_error";
    const extra: Record<string, unknown> = {};
    if (status === 401) {
      const key = keyFrom(c as any);
      if (/^No API key provided/.test(message) || !key) msg = "You did not provide an API key. You need to provide your API key in the Authorization header, using Bearer auth (e.g. 'Authorization: Bearer YOUR_SECRET_KEY'). See https://stripe.com/docs/api#authentication for details, or we can help at https://support.stripe.com/.";
      else if (/^Invalid API key provided/i.test(message)) msg = `Invalid API Key provided: ${mask(key)}`;
    }
    if (status === 429) extra.code = "rate_limit";
    if (status === 404 && /turned off/.test(message)) type = "invalid_request_error";
    return json({ error: { ...extra, message: msg, type } }, status, { ...STRIPE_HEADERS });
  },
  state: freshState,
  settings: defaultSettings,
  sign: signStripe,
  events: STRIPE_EVENTS,
  describe: describeStripe,
  triggers: stripeTriggers,
  seeds: { "busy-spring-week": busySpringWeek, "card-trouble": cardTrouble },
  data: stripeData,

  notes: [
    "Built from scratch (not on emulate's Stripe plugin): that plugin has no payment-method, setup-intent, invoice, refund, payout, event, webhook-endpoint or idempotency support, and its objects cannot carry the links between a customer, a saved card, an invoice, its payment and the balance.",
    "stripe-node v23 always calls /v1/... on the host you give it and has no path setting, so give it an httpClient that puts /stripe in front of the path: `new Stripe(key, { host: \"127.0.0.1\", port: 4100, protocol: \"http\", httpClient: Stripe.createFetchHttpClient((url, init) => fetch(String(url).replace(\"/v1/\", \"/stripe/v1/\"), init)) })` (the tests show one). stripe-python, stripe-ruby, stripe-go and stripe-php take a base address instead (`<address>/stripe`), and curl works as `curl -u <key>: <address>/stripe/v1/customers`.",
    "The sandbox's secret key is the Stripe secret key (Bearer, or Basic with the key as the user name). The publishable key (lk_public_...) can only make card tokens and payment methods, and read or confirm a payment or setup intent with its client_secret; anything else answers Stripe's own 401 \"cannot be made with a publishable API key\".",
    "Cards: every card number on Stripe's testing page (docs.stripe.com/testing, as of November 2026) is known, and so are its pm_card_... and tok_... names (two tokens with no number on the page, tok_visa_chargeCustomerFailLostCard and ...StolenCard, are not). 4242... and the other brand, co-branded and by-country cards succeed (pm_card_gb is a UK Visa, and so on); 4000000000000002 declines; ...9995 not enough money; ...0069 expired; ...0127 wrong security code, when a CVC is sent (without one Stripe skips the check, and so does this); ...0119 processing error; ...0341 saves fine and declines when charged. The cards Stripe uses to act out Radar, disputes, later-settling refunds, 3D Secure, captcha and PIN prompts are taken as ordinary cards: they succeed (or decline, where the page says the payment is declined even after authentication) and none of that is acted out. A card number that is not on the page is declined (card_declined, with decline_code live_mode_test_card and Stripe's message about using a real card in test mode). Card numbers are never stored.",
    "How a charge ends: a trigger can force it; otherwise the card decides (a declining test card, or a saved card past its date); a card that would have worked meets the dashboard's \"next card payment\" setting (settings.cardOutcome: success, declined, insufficient_funds or expired; settings.cardScope: next or every).",
    "Invoices are numbered account-wide (Stripe's default is per customer): <8 characters>-<4 digits>, from 1001 (the busy-spring-week data leaves the next at 1043), and the number is given when the invoice is finalized, as on Stripe. Nothing happens on a timer: auto_advance is recorded but an invoice never finalizes or charges by itself, subscriptions do not renew, and Smart Retries and dunning emails are not run. Payouts made through the API land after two minutes.",
    "Money: a successful charge is available at once (no two-day wait), the fee is 2.9% + 30 cents, and refunds do not return the fee.",
    "Webhooks: POST /v1/webhook_endpoints answers with its signing secret once (whsec_...); every event goes to each endpoint that asked for it with that endpoint's secret, and to the sandbox's \"webhooks go to\" address with the sandbox's secret. `Stripe-Signature` is t=<seconds>,v1=<HMAC-SHA256 of \"<t>.<body>\">, so stripe.webhooks.constructEvent accepts it. Retries follow Lookalyke's schedule (1 min, 5 min, 30 min, 2 h), not Stripe's. The last 300 events can be listed.",
    "Idempotency-Key: the same key with the same request replays the first answer (Idempotent-Replayed: true); the same key with different parameters is Stripe's 400 idempotency_error. An error is replayed too once the call began to run (a decline, a missing object, something its state does not allow, a 5xx); a 400 about the request's own parameters, a 401 and a 429 are not kept, as on Stripe. Keys are kept for 24 hours, up to the latest 200 (stripe-node sends a fresh one with every POST).",
    "The API version is the one stripe-node sends (default 2026-11-18.endive); a Stripe-Version older than 2025-03-31 gets the fields that later versions dropped (invoice.payment_intent, invoice.paid, subscription.current_period_end, ...), and canceling an uncaptured payment marks its charge refunded and sends charge.refunded only for those older versions. payment_method_types on payment and setup intents answers 400 payment_method_types_no_longer_supported from 2026-09-30 on. Events are written in the account's version (the newest), whatever Stripe-Version the request that caused them named; a webhook endpoint made with its own api_version gets them written in that version.",
    "Lists and search: starting_after and ending_before cannot be used together, expand[] goes at most four levels deep, and search takes metadata[\"key\"]:\"value\" or metadata['key']:'value' with AND, OR and NULL in any letter case. Search matches a whole value (or part of one with ~); Stripe's word-by-word matching is not copied.",
    "The hosted invoice page (hosted_invoice_url, with its PDF), the receipt page (receipt_url) and Checkout (checkout.session url) are Lookalyke's own pages, plainly labelled \"fake Stripe\"; they take a test card number. Checkout works for payment, setup and subscription modes; embedded Checkout and payment links do not.",
    "Connect: connected accounts (POST /v1/accounts, Standard, Express or Custom) are ready the moment they are made, with no onboarding to finish: every capability asked for is active at once, and an account link (POST /v1/account_links) goes straight to its return_url. Transfers (POST /v1/transfers) need a destination with the transfers capability; one with a source_transaction may use that charge's captured money (less refunds and earlier transfers from it) before it is available, and one without needs that much in the available balance. Reversals (POST /v1/transfers/:id/reversals) take some or all of a transfer back. Events: transfer.created, transfer.updated, transfer.reversed, account.updated. What a connected account does with the money (its own balance, payouts, charges made on it with Stripe-Account) is not kept, and Accounts v2 (/v2/core/accounts) is not covered.",
    "Not covered: other Connect flows (destination charges, application fees, Stripe-Account requests), tax, coupons and discounts, shipping, disputes, Radar, 3D Secure (a payment never stops at requires_action: 4000000000003220, 4000002500003155 and the other 3D Secure cards go straight through), bank debits, wallets and other non-card payment methods, test clocks, credit notes, quotes, files and upcoming-invoice previews. A misspelled or made-up top-level parameter is refused as on Stripe (400 parameter_unknown); names inside an object (card[...], metadata[...]) are not checked.",
  ],

  // The hosted invoice, receipt and Checkout pages carry no key. Their address names the sandbox: /i/<sandbox>/<token>.
  open: {
    match: (method, path) => (method === "GET" && /^\/(i\/[^/]+\/[^/]+(\/pdf)?|receipt\/[^/]+\/[^/]+|c\/pay\/[^/]+\/[^/]+)$/.test(path)) || (method === "POST" && /^\/(i\/[^/]+\/[^/]+\/pay|c\/pay\/[^/]+\/[^/]+)$/.test(path)),
    sandboxId: ({ path, sandboxes }) => {
      const id = /^\/(?:i|receipt|c\/pay)\/([^/]+)\//.exec(path)?.[1];
      return id && sandboxes.some((s) => s.id === id) ? id : null;
    },
  },

  // A publishable key is checked per request in the gate below (it answers Stripe's own 401), so the pipeline lets it through.
  publicKeyAllows: () => true,

  routes(app) {
    app.use("/v1/*", async (c, next) => {
      const lk = lkOf<StripeState>(c);
      boot(lk);
      settlePayouts(lk);
      const path = new URL(c.req.url).pathname;
      const method = c.req.method;

      // Stripe-Version: echoed back; a version the request names decides a few fields (see render.ts).
      const asked = c.req.header("stripe-version");
      if (asked && !/^\d{4}-\d{2}-\d{2}(\.[a-z_]+)?$/.test(asked)) {
        return errorResponse(lk, new StripeError(400, { type: "invalid_request_error", message: `Invalid Stripe-Version header: ${asked.slice(0, 40)}. Stripe API versions look like ${API_VERSION}.` }));
      }
      const version = asked ?? API_VERSION;
      const idem = c.req.header("idempotency-key") ?? null;
      setReqInfo(lk, { version, idempotencyKey: idem, requestId: lk.requestId ?? "" });
      const headers = (res: Response, replayed?: { original: string }) => {
        if (lk.requestId) res.headers.set("request-id", lk.requestId);
        res.headers.set("stripe-version", version);
        if (idem) res.headers.set("idempotency-key", idem);
        if (replayed) {
          res.headers.set("idempotent-replayed", "true");
          res.headers.set("original-request", replayed.original);
        }
        res.headers.set("cache-control", "no-cache, no-store");
        return res;
      };

      // A publishable key is for the browser.
      if (lk.keyKind === "public" && !PUBLIC_OK.some(([m, re]) => m === method && re.test(path))) {
        lk.note({
          sentence: `A publishable key was used for ${method} ${path}, which only a secret key may do`,
          title: "Publishable key refused",
          attention: true,
          why: { text: "Publishable keys can only make card tokens and payment methods, and use a payment's client secret.", linkLabel: "See Connect", to: "/services/stripe" },
        });
        return headers(errorResponse(lk, new StripeError(401, { type: "invalid_request_error", message: "This API call cannot be made with a publishable API key. Please use a secret API key. You can find a list of your API keys at https://dashboard.stripe.com/account/apikeys." })));
      }

      // Idempotency-Key: the same key with the same request replays the first answer; with a different one it is refused.
      if (method === "POST" && idem) {
        if (idem.length > 255) return headers(errorResponse(lk, new StripeError(400, { type: "invalid_request_error", message: "Keys for idempotent requests can only be up to 255 characters." })));
        const st = lk.state;
        // A hash, not the parameters: they may hold a card number, and the fake never keeps one.
        const fp = crypto.createHash("sha256").update(JSON.stringify([path, sorted(await params(c))])).digest("hex");
        const prev = st.idempotency[idem];
        if (prev) {
          if (prev.fp !== fp) {
            lk.note({ sentence: `Idempotency key ${idem} was used again for a different request`, title: "Idempotency key reused", attention: true, why: { text: "A key can only be used again for the same request.", linkLabel: "See Activity", to: "/activity" } });
            return headers(errorResponse(lk, new StripeError(400, { type: "idempotency_error", message: `Keys for idempotent requests can only be used with the same parameters they were first used with. Try using a key other than '${idem}' if you meant to execute a different request.` })));
          }
          lk.note({ sentence: `Replayed the answer to an earlier request (same idempotency key ${idem})`, title: "Idempotent replay" });
          return headers(new Response(prev.body, { status: prev.status, headers: { "content-type": "application/json" } }), { original: prev.requestId });
        }
        await next();
        const res = c.res;
        if (await beganToRun(res)) {
          st.idempotency[idem] = { fp, status: res.status, body: await res.clone().text(), at: lk.now(), requestId: lk.requestId ?? "" };
          // Stripe keeps a key for 24 hours; this fake keeps the latest 200 of those.
          const now = lk.now();
          for (const [k, v] of Object.entries(st.idempotency)) if (now - v.at > 24 * 3600_000) delete st.idempotency[k];
          const keys = Object.keys(st.idempotency);
          if (keys.length > 200) for (const k of keys.sort((a, b) => st.idempotency[a]!.at - st.idempotency[b]!.at).slice(0, keys.length - 200)) delete st.idempotency[k];
        }
        headers(res);
        return;
      }
      await next();
      headers(c.res);
    });

    mountHostedPages(app);
    mountCustomerRoutes(app);
    mountMethodRoutes(app);
    mountPaymentRoutes(app);
    mountInvoiceRoutes(app);
    mountCatalogRoutes(app);
    mountMoneyRoutes(app);
    mountTransferRoutes(app);
    mountSubscriptionRoutes(app);
    mountCheckoutRoutes(app);
    mountWebhookRoutes(app);

    app.all("*", (c) => {
      const lk = lkOf<StripeState>(c);
      const url = new URL(c.req.url);
      lk.note({ sentence: `Your app asked Stripe for something this fake doesn't have (${c.req.method} ${url.pathname})`, title: "Unknown Stripe request", attention: true });
      const res = new Response(JSON.stringify(errorBody(new StripeError(404, { type: "invalid_request_error", message: `Unrecognized request URL (${c.req.method}: ${url.pathname}). Please see https://stripe.com/docs or we can help at https://support.stripe.com/.` }))), { status: 404, headers: { "content-type": "application/json", "stripe-version": API_VERSION } });
      if (lk.requestId) res.headers.set("request-id", lk.requestId);
      return res;
    });
  },
});

/**
 * Which answers an Idempotency-Key keeps: "Stripe caches the result after the API method begins execution, including
 * errors. Retrying a cached `400` response with the same key returns the same error. Errors that occur before execution
 * begins, such as invalid parameters, an invalid API key, or rate limiting, don't cache a result."
 * (docs.stripe.com/error-low-level)
 *
 * So a success, a decline, a missing object, a "you cannot do that to it now" and a 5xx are kept; a 400 about the
 * request's own parameters is not (a `parameter_...` code, an amount out of range, or a `param` with no code, which is
 * how this fake's parameter checks answer), and neither are 401, 403, 429 or a URL that is no API method.
 */
const PARAMETER_CODES = new Set(["url_invalid", "email_invalid", "amount_too_small", "amount_too_large", "payment_method_types_no_longer_supported"]);
async function beganToRun(res: Response): Promise<boolean> {
  if (res.status < 300 || res.status === 402 || res.status >= 500) return true;
  if (res.status === 401 || res.status === 403 || res.status === 429) return false;
  const e = ((await res.clone().json().catch(() => null)) as { error?: Record<string, unknown> } | null)?.error;
  if (!e || /^Unrecognized request URL/.test(String(e.message))) return false;
  const code = typeof e.code === "string" ? e.code : null;
  if (code) return !(code.startsWith("parameter") || PARAMETER_CODES.has(code));
  return e.param === undefined;
}

function sorted(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(sorted);
  if (v && typeof v === "object") return Object.fromEntries(Object.entries(v as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, x]) => [k, sorted(x)]));
  return v;
}

