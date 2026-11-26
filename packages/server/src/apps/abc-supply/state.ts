/** What the ABC Supply fake keeps for a sandbox. Plain JSON only: it is saved after every request. */

export type OrderStatus = "Received" | "Confirmed" | "Scheduled" | "Delivered" | "Cancelled";

/** The order a purchase moves through, one step at a time. */
export const STATUS_FLOW: OrderStatus[] = ["Received", "Confirmed", "Scheduled", "Delivered"];

export interface ShipTo {
  name: string | null;
  addressLine1: string;
  addressLine2: string | null;
  city: string;
  state: string;
  postalCode: string;
}

export interface OrderLine {
  id: string;
  itemNumber: string;
  description: string;
  quantity: number;
  uom: string;
  unitPrice: number;
  extendedPrice: number;
  status: "Valid";
}

export interface OrderRec {
  orderNumber: string;
  requestId: string | null;
  purchaseOrder: string | null;
  branchNumber: string;
  accountNumber: string;
  deliveryService: "Delivery" | "Pickup";
  requestedDate: string;
  scheduledDate: string | null;
  shipTo: ShipTo | null;
  comments: string | null;
  status: OrderStatus;
  lines: OrderLine[];
  createdAt: number;
  modifiedAt: number;
  history: Array<{ status: OrderStatus; at: number }>;
  /** What will happen to it by itself, in order (a time-based catch-up like Twilio's texts). */
  steps: Array<{ status: OrderStatus; due: number }>;
}

export interface TokenRec {
  scope: string;
  issuedAt: number;
  expiresAt: number;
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
  /** Counter for order numbers. */
  seq: number;
  /** itemNumber -> multiplier. A price change multiplies it. */
  priceIndex: Record<string, number>;
  priceChanges: PriceChange[];
  /** Access tokens this sandbox issued (the secret key itself needs no entry). */
  tokens: Record<string, TokenRec>;
  /** requestId -> orderNumber, so a repeated requestId gives back the same order. */
  requestIds: Record<string, string>;
}

export const freshState = (): AbcState => ({ orders: [], seq: 417, priceIndex: {}, priceChanges: [], tokens: {}, requestIds: {} });

/** The account every call is made for. ABC Supply's real account numbers are the customer's own; any accountNumber is accepted and echoed. */
export const ACCOUNT = { number: "7654321", name: "Maple Crew Roofing" };

export const SCOPES = ["location.read", "product.read", "pricing.read", "order.read", "order.write", "account.read"];
export const TAX_RATE = 0.0725;
