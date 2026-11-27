import { mountSearch } from "./search.js";
import { defineApp, lkOf, type Note } from "../../define-app.js";
import { mountCatalog } from "./catalog.js";
import { abcOpen, authenticate, mountOauth } from "./oauth.js";
import { mountOrders, settle } from "./orders.js";
import { abcData, abcTriggers, seedBusySpringWeek } from "./seed.js";
import { freshState, type AbcState } from "./state.js";
import { abcError, pipelineError } from "./util.js";

/**
 * ABC Supply: a roofing supplier's partner API. Look up products (shingles, underlayment, ice and water shield, drip
 * edge, ridge cap, nails, vents) with the unit conversions and stock at each branch, find branches, price a list for a
 * branch, and place, read, change and cancel orders that move Received, Confirmed, Scheduled, Delivered.
 *
 * Auth: OAuth 2.0 client credentials (POST /oauth2/token), or the sandbox's secret key sent straight as the Bearer token.
 * The Basic header with the key as the password is accepted at the token endpoint only.
 */
export default defineApp<AbcState>({
  id: "abc-supply",
  name: "ABC Supply",
  path: "/abc-supply",
  category: "Suppliers",
  // Bearer for the API; the password of an HTTP Basic header too, which only the token endpoint accepts (client_secret_basic).
  auth: [{ kind: "bearer" }, { kind: "basic-pass" }],
  error: (status, message, c) => pipelineError(status, message, new URL(c.req.url).pathname.replace(/^\/abc-supply(?=\/|$)/, "")),
  state: freshState,
  open: abcOpen,

  routes(app) {
    app.use("*", async (c, next) => {
      settle(lkOf<AbcState>(c));
      return authenticate(c, next);
    });
    mountOauth(app);
    mountSearch(app);
    mountCatalog(app);
    mountOrders(app);
    app.all("*", (c) => {
      const lk = lkOf<AbcState>(c);
      const path = new URL(c.req.url).pathname;
      lk.note({ sentence: `Your app asked ABC Supply for something this fake doesn't have (${c.req.method} ${path})`, title: "Unknown ABC Supply request", attention: true });
      return abcError(404, `No resource at ${c.req.method} ${path}`, [{ field: "path", message: "not found" }]);
    });
  },

  triggers: abcTriggers,
  seeds: { "busy-spring-week": seedBusySpringWeek },
  data: abcData,

  describe({ method, path, status, response }): Note | void {
    const about = /\/items/.test(path) ? "products" : /\/prices/.test(path) ? "prices" : /\/branches/.test(path) ? "branches" : /\/orders/.test(path) ? "orders" : /^\/oauth2/.test(path) ? "an access token" : "ABC Supply";
    const title = `${method === "GET" ? "Read" : method === "POST" ? "Send" : method === "DELETE" ? "Cancel" : "Change"} ${about}`.slice(0, 60);
    if (status < 400) return { sentence: `Your app asked ABC Supply about ${about}`, title };
    let message = "";
    try {
      const j = JSON.parse(response ?? "{}");
      message = String(j.message ?? j.error_description ?? "").slice(0, 140);
    } catch {
      /* not JSON */
    }
    return {
      sentence: `ABC Supply turned down a request about ${about}${message ? `: ${message}` : ` (${status})`}`,
      title,
      ...(status === 401 ? { why: { text: "The access token was missing, expired or wasn't issued by this sandbox. Use the API key from Connect, or a token from /oauth2/token.", linkLabel: "See Connect", to: "/services/abc-supply" } } : {}),
      ...(status >= 500 ? { attention: true } : {}),
    };
  },

  notes: [
    "POST /api/account/v1/search/accounts, POST /api/product/v1/search/items, GET /api/product/v1/items/{account}/frequents and /recents, and GET /api/product/v1/items/{assetId}/images answer from the seeded catalogue in the shapes Crewtavo's client sends and reads (itemDescription, supplierName, familyId, shipTos), not ABC's docs, which aren't public.",
    "ABC Supply's partner API is not public (developer.abcsupply.com is not reachable without a partner login), so these shapes are modelled from what is known of it and from how Maple Crew uses it: the paths are the ones the dashboard shows, the bodies are a faithful minimum. Check a field name against your partner docs before relying on it.",
    "Auth: send the sandbox's key as Authorization: Bearer <key> (what Connect's curl does), or sign in the partner way: POST /oauth2/token with grant_type=client_credentials and client_id + client_secret (form body, or HTTP Basic). The secret is the sandbox's key; the client id is accepted as it comes. Tokens last an hour and carry scopes (location.read, product.read, pricing.read, order.read, order.write); a missing one is a 403.",
    "Errors are { code, message, errors: [{ field, message }] }: 400 for a request that doesn't validate (every problem is listed), 401 for a bad or expired token, 403 for a missing scope, 404 for an item, branch or order that doesn't exist, 409 for changing or cancelling an order that is no longer Received. The token endpoint answers in OAuth's own shape ({ error, error_description }).",
    "Prices are the list price times the branch's factor (Springfield is 1.00), per unit of measure: a Square of 30-year shingles is 3 bundles, a Square of a 10-square underlayment roll is 0.1 roll. A price change (trigger) multiplies an item's price for everything asked for afterwards; orders already placed keep theirs. A line for an item a branch doesn't carry is NotAvailable. Tax on an order is a flat 7.25%.",
    "Orders move Received, Confirmed, Scheduled, Delivered on their own at 2, 6 and 20 minutes after they are placed (LOOKALYKE_ORDER_DELAY_SCALE=0 makes it instant; every request catches up what is due), or at once from \u201cAn order is delivered\u201d. A pickup follows the same steps and ends Delivered too. A repeated requestId gives back the same order. There are no webhooks: poll the order.",
    "Branch numbers must come from /api/location/v1/branches (1124 Springfield, 1130 Dayton, 1137 and 1141 Columbus, 1152 Cincinnati, 1160 Lima); any accountNumber is accepted and echoed. Nearest-branch order for ?postalCode= goes by how close the ZIP numbers are, not by distance.",
  ],
});
