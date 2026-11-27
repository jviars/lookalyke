/** What the ABC Supply fake keeps for a sandbox. Plain JSON only: it is saved after every request. */

/**
 * The delivery services an order can ask for (apidocs.abcsupply.com/place-orders): "COM": Common Carrier, "CPU":
 * Customer Pickup, "EXP": Express Pickup, "OTR": Our Truck Roof, "OTG": Our Truck Ground, "OTW": Our Truck Window,
 * "TPC": Third-Party Carrier.
 */
export const DELIVERY_SERVICES = ["COM", "CPU", "EXP", "OTR", "OTG", "OTW", "TPC"] as const;
export type DeliveryService = (typeof DELIVERY_SERVICES)[number];

/**
 * ABC's order statuses (apidocs.abcsupply.com/order-update-event, "Available Order Statuses"). The fake walks the plain
 * path of each kind of order; Partial, Attempted, Pending and Backordered exist at ABC but nothing here causes them.
 *
 * "Submitted" is not one of ABC's: it is the fake's name for an order the branch has not taken up yet. ABC has no name
 * for it either; Get Order answers 202 for such an order and it has no order number until the branch accepts it.
 */
export type OrderStatus = "Submitted" | "Requested" | "Scheduled" | "Delivered" | "In Progress" | "Ready For Pickup" | "Picked Up" | "Canceled";

export type OrderKind = "delivery" | "pickup" | "express";
export const kindOf = (service: DeliveryService): OrderKind => (service === "CPU" ? "pickup" : service === "EXP" ? "express" : "delivery");

/** The order a purchase moves through, one step at a time, for each kind of order. The last one is final (unless canceled). */
export const STATUS_FLOW: Record<OrderKind, OrderStatus[]> = {
  delivery: ["Submitted", "Requested", "Scheduled", "Delivered"],
  pickup: ["Submitted", "In Progress", "Picked Up"],
  express: ["Submitted", "In Progress", "Ready For Pickup", "Picked Up"],
};
export const flowOf = (o: Pick<OrderRec, "deliveryService">) => STATUS_FLOW[kindOf(o.deliveryService)];
export const isFinal = (o: Pick<OrderRec, "deliveryService" | "status">) => o.status === "Canceled" || o.status === flowOf(o).at(-1);

export interface OrderAddress {
  line1: string;
  line2: string;
  line3: string;
  city: string;
  state: string;
  postal: string;
  country: string;
}

export interface OrderContact {
  name: string;
  functionCode: string;
  email: string;
  phones: Array<{ number: string; type: string; ext: string }>;
}

export interface OrderLine {
  id: string;
  itemNumber: string;
  itemDescription: string;
  orderedQty: { value: number; uom: string };
  /** The branch's price for one of `uom` when the order was placed (what the app sent is not trusted). */
  unitPrice: { value: number; uom: string };
  amount: number;
  comment: string | null;
}

export interface OrderRec {
  /** "C10-14880418": what Place Orders answers with, and all the app has until the branch accepts the order. */
  confirmationNumber: string;
  /** ABC's order number. Kept from the start, shown once the branch has accepted the order. */
  orderNumber: string;
  requestId: string | null;
  /** As it is kept: ABC's systems cut a PO number to 16 characters. */
  purchaseOrder: string;
  branchNumber: string;
  deliveryService: DeliveryService;
  currency: string;
  deliveryRequestedFor: string | null;
  deliveryAppointment: { instructionsTypeCode: string; instructions: string; fromTime: string; toTime: string } | null;
  shipTo: { name: string; number: string; address: OrderAddress; contacts: OrderContact[] };
  orderComments: Array<{ code: string; description: string }>;
  status: OrderStatus;
  lines: OrderLine[];
  createdAt: number;
  modifiedAt: number;
  history: Array<{ status: OrderStatus; at: number }>;
  /** What will happen to it by itself, in order (a time-based catch-up like Twilio's texts). */
  steps: Array<{ status: OrderStatus; due: number }>;
}

/** A token this sandbox issued. `user` marks one from the authorization code flow (it acts for a signed-in customer). */
export interface TokenRec {
  scope: string;
  issuedAt: number;
  expiresAt: number;
  user?: boolean;
}

export interface CodeRec {
  redirectUri: string;
  scope: string;
  /** PKCE: the code_challenge sent to /authorize, if any (S256 or plain). */
  challenge: string | null;
  challengeMethod: string | null;
  at: number;
  used: boolean;
}

export interface RefreshRec {
  scope: string;
  issuedAt: number;
  /** "If 30 days pass without the refresh token being used, the user will have to go through the authorization flow again." */
  lastUsedAt: number;
  /** Set when it was traded in: each refresh gives "a new access token and new refresh token". */
  usedAt?: number;
}

/** A webhook registered through the Notification API (apidocs.abcsupply.com/register-webhook). */
export interface WebhookRec {
  id: string;
  name: string;
  type: string;
  events: string[];
  url: string;
  /** Sent as the Authorization header of every event, so the app can tell it came from ABC. */
  secret: string;
  activeSince: number;
}

export interface PriceChange {
  itemNumber: string;
  /** What the price was and is, per base unit at the main branch. */
  from: number;
  to: number;
  percent: number;
  at: number;
}

export interface AbcState {
  orders: OrderRec[];
  /** Counter for order and confirmation numbers. */
  seq: number;
  /** Counter for batch ids ("B11558177"). */
  batchSeq: number;
  /** itemNumber -> multiplier. A price change multiplies it. */
  priceIndex: Record<string, number>;
  priceChanges: PriceChange[];
  /** Access tokens this sandbox issued (the secret key itself needs no entry). */
  tokens: Record<string, TokenRec>;
  /** Sign-in codes from /v1/authorize, each good once. */
  codes: Record<string, CodeRec>;
  refreshTokens: Record<string, RefreshRec>;
  /** requestId -> confirmationNumber, so a repeated requestId gives back the same order. */
  requestIds: Record<string, string>;
  webhooks: WebhookRec[];
}

export const freshState = (): AbcState => ({ orders: [], seq: 417, batchSeq: 11558100, priceIndex: {}, priceChanges: [], tokens: {}, codes: {}, refreshTokens: {}, requestIds: {}, webhooks: [] });

/**
 * The account every call is made for: a sold-to, its bill-to, and two ship-to yards. Any ship-to number an order or a
 * price request names is accepted and echoed (ABC checks it against the customer's own accounts).
 */
export const ACCOUNT = { number: "7654321", name: "Maple Crew Roofing" };

/**
 * The scopes ABC's authorization server knows (apidocs.abcsupply.com/authorization-methods). `order.read` is for
 * "orders placed through the integration" and `allOrder.read` for "all orders placed with the enrolled ABC account(s)";
 * here either one reads any order. `offline_access` asks for a refresh token and only means something in the code flow.
 */
export const SCOPES = ["location.read", "product.read", "account.read", "pricing.read", "order.read", "allOrder.read", "order.write", "notification.read", "notification.write", "invoice.read", "invoice.history.read", "offline_access"];
/** What a token gets when it asks for no scope, and what the sandbox's own key can do: everything but a refresh token. */
export const DEFAULT_SCOPES = SCOPES.filter((s) => s !== "offline_access");
export const TAX_RATE = 0.0725;

/* ---------------------------------------------------------------------------------------------------------------- */
/* state saved by an older copy                                                                                     */
/* ---------------------------------------------------------------------------------------------------------------- */

const OLD_STATUS: Record<string, OrderStatus> = { Received: "Submitted", Confirmed: "Requested", Scheduled: "Scheduled", Delivered: "Delivered", Cancelled: "Canceled" };
const OLD_UOM: Record<string, string> = { BDL: "BD", CTN: "CT" };

/**
 * A sandbox saved before the fake followed ABC's published contract kept orders in another shape (one status list,
 * "Delivery"/"Pickup", `requestedDate`, flat lines). They are rewritten in place the first time they are read, so an
 * upgrade keeps its orders; anything that can't be read as an order is dropped rather than left to break a request.
 */
export function upgrade(st: AbcState): void {
  st.codes ??= {};
  st.refreshTokens ??= {};
  st.webhooks ??= [];
  st.requestIds ??= {};
  st.batchSeq ??= 11558100;
  if (!Array.isArray(st.orders)) st.orders = [];
  if (st.orders.every((o) => o && typeof o.confirmationNumber === "string")) return;
  const byOldNumber = new Map<string, string>();
  st.orders = (st.orders as any[]).flatMap((o): OrderRec[] => {
    if (o && typeof o.confirmationNumber === "string") return [o as OrderRec];
    if (!o || typeof o.orderNumber !== "string" || !Array.isArray(o.lines)) return [];
    const pickup = o.deliveryService === "Pickup";
    // a pickup used to be Received, Confirmed, Scheduled, Delivered as well; ABC's pickups are In Progress, then Picked Up
    const map = (s: string): OrderStatus => (pickup ? ({ Received: "Submitted", Delivered: "Picked Up", Cancelled: "Canceled" } as Record<string, OrderStatus>)[s] ?? "In Progress" : OLD_STATUS[s] ?? "Submitted");
    const status = map(String(o.status));
    const history: OrderRec["history"] = [];
    for (const h of Array.isArray(o.history) ? o.history : []) {
      const s = map(String(h?.status));
      if (history.at(-1)?.status !== s) history.push({ status: s, at: Number(h?.at) || Number(o.createdAt) || 0 });
    }
    const confirmationNumber = `C10-${String(o.orderNumber).replace(/\D/g, "").slice(-8).padStart(8, "0")}`;
    byOldNumber.set(o.orderNumber, confirmationNumber);
    return [
      {
        confirmationNumber,
        orderNumber: String(o.orderNumber),
        requestId: typeof o.requestId === "string" ? o.requestId : null,
        purchaseOrder: String(o.purchaseOrder ?? "").slice(0, 16),
        branchNumber: String(o.branchNumber ?? ""),
        deliveryService: pickup ? "CPU" : "OTG",
        currency: "USD",
        deliveryRequestedFor: typeof o.requestedDate === "string" ? o.requestedDate : null,
        deliveryAppointment: null,
        shipTo: {
          name: String(o.shipTo?.name ?? ACCOUNT.name),
          number: `${String(o.accountNumber ?? ACCOUNT.number).replace(/-.*$/, "")}-001`,
          address: { line1: String(o.shipTo?.addressLine1 ?? ""), line2: String(o.shipTo?.addressLine2 ?? ""), line3: "", city: String(o.shipTo?.city ?? ""), state: String(o.shipTo?.state ?? ""), postal: String(o.shipTo?.postalCode ?? ""), country: "USA" },
          contacts: [],
        },
        orderComments: o.comments ? [{ code: "H", description: String(o.comments) }] : [],
        status,
        lines: (o.lines as any[]).map((l, i) => {
          const uom = OLD_UOM[String(l?.uom)] ?? String(l?.uom ?? "EA");
          return { id: String(l?.id ?? i + 1), itemNumber: String(l?.itemNumber ?? ""), itemDescription: String(l?.description ?? ""), orderedQty: { value: Number(l?.quantity) || 0, uom }, unitPrice: { value: Number(l?.unitPrice) || 0, uom }, amount: Number(l?.extendedPrice) || 0, comment: null };
        }),
        createdAt: Number(o.createdAt) || 0,
        modifiedAt: Number(o.modifiedAt) || Number(o.createdAt) || 0,
        history: history.length ? history : [{ status, at: Number(o.createdAt) || 0 }],
        // an old order that was still moving on stays where it is (its steps were in the old names); the triggers move it
        steps: [],
      },
    ];
  });
  for (const [k, v] of Object.entries(st.requestIds)) st.requestIds[k] = byOldNumber.get(v) ?? v;
}
