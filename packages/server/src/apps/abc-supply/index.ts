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
 * Auth: OAuth 2.0 client credentials (POST /oauth2/<server>/v1/token, any Client ID with the sandbox's secret key as the
 * client secret), or the secret key sent straight as the Bearer token. Basic is accepted at the token endpoint only.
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
    "These shapes follow Crewtavo's client, which works against ABC's real partner API: POST /api/account/v1/search/accounts (shipTos with billTo and branches), POST /api/product/v1/search/items (filters on itemDescription, itemNumber, productFamilyId and branchNumber), GET /api/product/v1/items/{itemNumber} (itemDescription, familyId, familyName, supplierName, color.name, uoms with their role, images, hierarchy, familyItems), GET /api/product/v1/items/{billTo}/frequents and /recents, GET /api/product/v1/items/{assetId}/images, and POST /api/pricing/v2/prices (lines answered with unitPrice and status.code OK or Error). Branch lookups and orders are modelled, not checked against ABC.",
    "Auth: sign in the partner way, as Crewtavo does: POST /oauth2/<server>/v1/token (or /oauth2/token) with grant_type=client_credentials, the Client ID and secret in an HTTP Basic header or the form body. Any Client ID is accepted; the secret is the sandbox's secret key. Or send the key straight as Authorization: Bearer <key>. Tokens last an hour and carry scopes (account.read, location.read, product.read, pricing.read, order.read, order.write); a missing one is a 403.",
    "Errors are { code, message, errors: [{ field, message }] }: 400 for a request that doesn't validate (every problem is listed), 401 for a bad or expired token, 403 for a missing scope, 404 for an item, branch or order that doesn't exist, 409 for changing or cancelling an order that is no longer Received. The token endpoint answers in OAuth's own shape ({ error, error_description }).",
    "Prices are the list price times the branch's factor (Springfield is 1.00), per unit of measure: a Square of 30-year shingles is 3 bundles, a Square of a 10-square underlayment roll is 0.1 roll. A price change (trigger) multiplies an item's price for everything asked for afterwards; orders already placed keep theirs. A line for an item a branch doesn't carry is NotAvailable. Tax on an order is a flat 7.25%.",
    "Orders move Received, Confirmed, Scheduled, Delivered on their own at 2, 6 and 20 minutes after they are placed (LOOKALYKE_ORDER_DELAY_SCALE=0 makes it instant; every request catches up what is due), or at once from \u201cAn order is delivered\u201d. A pickup follows the same steps and ends Delivered too. A repeated requestId gives back the same order. There are no webhooks: poll the order.",
    "Branch numbers must come from /api/location/v1/branches (1124 Springfield, 1130 Dayton, 1137 and 1141 Columbus, 1152 Cincinnati, 1160 Lima); any accountNumber is accepted and echoed. Nearest-branch order for ?postalCode= goes by how close the ZIP numbers are, not by distance.",
  ],
});
