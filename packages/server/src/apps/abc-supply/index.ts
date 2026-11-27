import { mountSearch } from "./search.js";
import { defineApp, lkOf, type Note } from "../../define-app.js";
import { consentError, htmlResponse } from "../kit.js";
import { mountCatalog } from "./catalog.js";
import { mountNotify } from "./notify.js";
import { abcOpen, authenticate, isAuthorizePath, mountOauth } from "./oauth.js";
import { mountOrders, settle } from "./orders.js";
import { abcData, abcTriggers, seedBusySpringWeek } from "./seed.js";
import { freshState, type AbcState } from "./state.js";
import { abcError, pipelineError } from "./util.js";

/**
 * ABC Supply: a roofing supplier's partner API, as ABC publishes it at apidocs.abcsupply.com. Look up products
 * (shingles, underlayment, ice and water shield, drip edge, ridge cap, nails, vents) and where they can be bought, find
 * branches, price a list for a ship-to at a branch, place orders and read them back as the branch moves them along,
 * and register webhooks that are told of every step.
 *
 * Auth: OAuth 2.0 on ABC's authorization server paths (/oauth2/<server>/v1/authorize and /v1/token): client
 * credentials, or the authorization code flow (with PKCE) and refresh tokens. The sandbox's secret key is the client
 * secret, and is also taken straight as the Bearer token. Basic is accepted at the token endpoint only.
 */
export default defineApp<AbcState>({
  id: "abc-supply",
  name: "ABC Supply",
  path: "/abc-supply",
  category: "Suppliers",
  // Bearer for the API; the password of an HTTP Basic header too, which only the token endpoint accepts (client_secret_basic).
  auth: [{ kind: "bearer" }, { kind: "basic-pass" }],
  error: (status, message, c) => {
    const path = new URL(c.req.url).pathname.replace(/^\/abc-supply(?=\/|$)/, "");
    // The sign-in page is opened by a person: an unknown client id gets a page, not JSON.
    if (status === 401 && isAuthorizePath(path)) return htmlResponse(consentError("ABC Supply", "Unknown client", "That client_id does not belong to a sandbox here. For the sign-in page the Client ID is the one Connect shows."), 400);
    return pipelineError(status, message, path);
  },
  state: freshState,
  open: abcOpen,
  events: ["ORDER_UPDATE"],

  routes(app) {
    app.use("*", async (c, next) => {
      settle(lkOf<AbcState>(c));
      return authenticate(c, next);
    });
    mountOauth(app);
    mountSearch(app);
    mountCatalog(app);
    mountOrders(app);
    mountNotify(app);
    app.all("*", (c) => {
      const lk = lkOf<AbcState>(c);
      const path = new URL(c.req.url).pathname;
      lk.note({ sentence: `Your app asked ABC Supply for something this fake doesn't have (${c.req.method} ${path})`, title: "Unknown ABC Supply request", attention: true });
      return abcError(404, `No resource at ${c.req.method} ${path}`, [{ field: "path", message: "not found" }]);
    });
  },

  /**
   * ABC does not sign a webhook's body. Registering a webhook gives back a `secret`, and "this secret appears in the
   * Authorization header of every Order Update Event" (apidocs.abcsupply.com/order-update-event). `secret` here is
   * that webhook's own, or the sandbox's signing secret for the "Webhooks go to" address.
   */
  sign: ({ secret }) => ({ authorization: secret }),

  triggers: abcTriggers,
  seeds: { "busy-spring-week": seedBusySpringWeek },
  data: abcData,

  describe({ method, path, status, response }): Note | void {
    const about = /\/availability\//.test(path) ? "where an item is available" : /\/items/.test(path) ? "products" : /\/prices/.test(path) ? "prices" : /\/branches/.test(path) ? "branches" : /\/orders/.test(path) ? "orders" : /\/webhooks/.test(path) ? "webhooks" : /\/accounts/.test(path) ? "accounts" : /^\/oauth2/.test(path) ? "an access token" : "ABC Supply";
    const title = `${method === "GET" ? "Read" : method === "POST" ? "Send" : method === "DELETE" ? "Remove" : "Change"} ${about}`.slice(0, 60);
    if (status < 400) return { sentence: `Your app asked ABC Supply about ${about}`, title };
    let message = "";
    try {
      const j = JSON.parse(response ?? "{}");
      message = String(j.message ?? j.error_description ?? "").slice(0, 140);
    } catch {
      /* not JSON */
    }
    // ABC also answers 401 for a branch or account the user may not use; only a token problem points at Connect.
    const tokenTrouble = status === 401 && /access token|Client authentication/i.test(message);
    return {
      sentence: `ABC Supply turned down a request about ${about}${message ? `: ${message}` : ` (${status})`}`,
      title,
      ...(tokenTrouble ? { why: { text: "The access token was missing, expired or wasn't issued by this sandbox. Use the API key from Connect, or a token from /oauth2/token.", linkLabel: "See Connect", to: "/services/abc-supply" } } : {}),
      ...(status >= 500 ? { attention: true } : {}),
    };
  },

  notes: [
    "Checked against ABC's public developer guide (apidocs.abcsupply.com): the paths, the request and response fields, the status names, the scopes, the token lifetime and the webhook's Authorization header all follow its pages. Not checked, because ABC doesn't publish them: the body of an error (this fake answers { code, message, errors: [{ field, message }] } with ABC's documented HTTP statuses), the body of the 202 Get Order gives for an order the branch hasn't taken up, what a requestId sent again in a later request does, and the token endpoint's answer (the standard OAuth one here). The catalogue, branches, prices and the flat 7.25% tax are made up.",
    "Auth, as on ABC's authorization server: POST /oauth2/<server>/v1/token (or /oauth2/token) with the Client ID and secret in an HTTP Basic header or the form body. grant_type=client_credentials takes any Client ID; the secret is the sandbox's secret key. Or send the key straight as Authorization: Bearer <key>. Access tokens last 30 minutes and carry the scopes asked for (location.read, product.read, account.read, pricing.read, order.read, allOrder.read, order.write, notification.read, notification.write, invoice.read, invoice.history.read, offline_access); a call that needs one the token lacks is a 403. Either order.read or allOrder.read reads any order here.",
    "The authorization code flow, with or without PKCE (S256): GET /oauth2/<server>/v1/authorize?client_id=<the Client ID from Connect>&response_type=code&redirect_uri=...&state=...&scope=... shows a page marked “Lookalyke · fake ABC Supply sign-in”, then returns to redirect_uri with code and state. Trade the code at the token endpoint (grant_type=authorization_code, the same redirect_uri, code_verifier if the link had a code_challenge). With offline_access in the scope the answer has a refresh_token; grant_type=refresh_token gives a new access token and a new refresh token, the old one stops working, and one unused for 30 days is dead. ABC lets a third-party aggregator price only with a user token; the fake can't tell an aggregator's client from a contractor's, so a client-credentials token with pricing.read may price.",
    "Products: POST /api/product/v1/search/items (filters on itemDescription and itemNumber with contains, itemNumber, branchNumber and productFamilyId with equals; embed: [\"branches\"]; ?familyItems=true), GET /api/product/v1/items/{itemNumber}, GET /api/product/v1/items (the whole catalogue, { pagination, items }), GET /api/product/v1/items/{billTo}/frequents and /recents, GET /api/product/v1/items/{assetId}/images. As at ABC an item carries no price and no stock count: familyItems (only with ?familyItems=true) lists each colour as a string, uoms say “stocking” or “estimate” in lower case, and where an item can be bought is embed=branches or GET /api/product/v1/availability/items/{itemNumber}/branches. Unit codes are BD (bundle), SQ, CT (carton), EA, RL, BX and PLT; the last three are the fake's own.",
    "Prices: POST /api/pricing/v2/prices needs branchNumber, shipToNumber, purpose (estimating, quoting or ordering) and up to 50 lines; a line with no uom is priced in the item's stocking unit. Each line answers unitPrice, currency { code: \"USD\", symbol: \"$\" } and status { code: \"OK\" | \"Error\", message }; a line that can't be priced has unitPrice 0 and the request is still a 200. Prices are the list price times the branch's factor (Springfield is 1.00): a Square of 30-year shingles is 3 bundles, a Square of a 10-square underlayment roll is 0.1 roll. A price change (trigger) multiplies an item's price for everything asked for afterwards; orders already placed keep theirs.",
    "Orders: POST /api/order/v2/orders takes a LIST of orders ([ { requestId, purchaseOrder, branchNumber, deliveryService, typeCode: \"SO\", currency, shipTo: { name, number, address, contacts }, lines: [{ id, itemNumber, itemDescription, orderedQty: { value, uom }, unitPrice: { value, uom, instructions } }] } ]) and answers 202 with { request: { batchId, recievedTime, ordersReceived, ordersFailed, ordersSucceded }, orders: [{ requestId, confirmationNumber, message }] }, spelled as ABC spells it. deliveryService is COM, CPU, EXP, OTR, OTG, OTW or TPC. A missing or malformed field is a 400 for the whole request and an unknown branch a 401; an order the branch can't take (a requestId used twice in the request, 100 lines or more, an item it doesn't carry) fails alone with confirmationNumber null and the reason in message. A PO number longer than 16 characters is accepted and cut to 16. A requestId seen in an earlier request gives back that order's confirmation number.",
    "Reading orders: GET /api/order/v2/orders?confirmationNumber=C10-..., GET /api/order/v2/orders/{orderNumber} ({ salesOrder, dates, deliveryAppointment, orderAmounts, soldTo, billTo, shipTo, branch, lines, shipments }) and GET /api/order/v2/orders/orderHistory?startDate&endDate&itemsPerPage&pageNumber. Until the branch takes an order up, Get Order answers 202 and the order has no number; then a delivery is Requested, Scheduled, Delivered, a customer pickup (CPU) In Progress, Picked Up, and an express pickup (EXP) In Progress, Ready For Pickup, Picked Up. The branch does that by itself at 2, 6 and 20 minutes after the order is placed (LOOKALYKE_ORDER_DELAY_SCALE=0 makes it instant; every request catches up what is due), or at once from the triggers. ABC's API has no call to change or cancel an order: the “An order is canceled” trigger is the branch doing it (status Canceled). Partial, Attempted, Pending and Backordered are ABC statuses nothing here causes.",
    "Webhooks: POST /api/notification/v2/webhooks { name, type: \"ORDER\", events: [\"ORDER_UPDATE\"], url } answers { id, name, secret, status: \"REGISTERED\", links: { self } }; GET lists them (404 when there are none), PATCH and DELETE /{id} change and remove one, and five is the most. Each time an order changes status, ABC posts the order (Get Order's shape, plus salesOrder.trackingId, the requestId) to every webhook registered for ORDER_UPDATE. It is not signed: the webhook's secret is the Authorization header, as at ABC. The sandbox's “Webhooks go to” address gets the event too, with the sandbox's signing secret as its Authorization header. ORDER_INVOICED can be registered but is never sent (there are no invoices).",
    "Branches: GET /api/location/v1/branches?lat=..&long=..&distance=<miles> (nearest first, with branch.distance) or ?state=OH answers a bare list of { branch, address, locale, contact, manager, hoursOfOperation, links }; with neither it lists all six (1124 Springfield, 1130 Dayton, 1137 and 1141 Columbus, 1152 Cincinnati, 1160 Lima). GET /api/location/v1/branches/{branchNumber} adds products, services and nearByBranches. Accounts: POST /api/account/v1/search/accounts answers { pagination, shipTos } for sold-to 7654321 with two ship-to yards; any ship-to number is accepted on a price request or an order.",
  ],
});
