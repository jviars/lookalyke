/**
 * Cards: Stripe's test numbers and what each one does, the test PaymentMethod and token names (`pm_card_visa`,
 * `tok_chargeDeclined`), and how a card becomes a PaymentMethod.
 *
 * The full number is only ever read to work out brand, last4 and what the card does. It is never stored.
 */
import type { Lk } from "../../define-app.js";
import type { Rec, StripeState } from "./state.js";
import { bad, fail, fingerprint, isObj, newId, noSuch, secs, stamp, str, byId, int } from "./util.js";

/** What a card does when it is charged. */
export type CardOutcome = "ok" | "generic_decline" | "insufficient_funds" | "lost_card" | "stolen_card" | "fraudulent" | "expired_card" | "incorrect_cvc" | "processing_error" | "velocity_exceeded" | "live_mode_test_card";

export interface Decline {
  code: string;
  decline_code?: string;
  message: string;
  param?: string;
  /** The charge's `outcome`. */
  networkStatus: "declined_by_network" | "not_sent_to_network";
  outcomeType: "issuer_declined" | "blocked" | "invalid";
  reason: string;
  seller: string;
  risk: "normal" | "highest";
}

const bank = (code: string) => `The bank returned the decline code \`${code}\`.`;

export const DECLINES: Record<Exclude<CardOutcome, "ok">, Decline> = {
  generic_decline: { code: "card_declined", decline_code: "generic_decline", message: "Your card was declined.", networkStatus: "declined_by_network", outcomeType: "issuer_declined", reason: "generic_decline", seller: "The bank did not return any further details with this decline. This usually means that the bank does not want to authorize this payment.", risk: "normal" },
  insufficient_funds: { code: "card_declined", decline_code: "insufficient_funds", message: "Your card has insufficient funds.", networkStatus: "declined_by_network", outcomeType: "issuer_declined", reason: "insufficient_funds", seller: bank("insufficient_funds"), risk: "normal" },
  lost_card: { code: "card_declined", decline_code: "lost_card", message: "Your card was declined.", networkStatus: "declined_by_network", outcomeType: "issuer_declined", reason: "lost_card", seller: bank("lost_card"), risk: "normal" },
  stolen_card: { code: "card_declined", decline_code: "stolen_card", message: "Your card was declined.", networkStatus: "declined_by_network", outcomeType: "issuer_declined", reason: "stolen_card", seller: bank("stolen_card"), risk: "normal" },
  fraudulent: { code: "card_declined", decline_code: "fraudulent", message: "Your card was declined.", networkStatus: "not_sent_to_network", outcomeType: "blocked", reason: "highest_risk_level", seller: "Stripe blocked this payment as too risky.", risk: "highest" },
  expired_card: { code: "expired_card", message: "Your card has expired.", param: "exp_month", networkStatus: "declined_by_network", outcomeType: "issuer_declined", reason: "expired_card", seller: bank("expired_card"), risk: "normal" },
  incorrect_cvc: { code: "incorrect_cvc", message: "Your card's security code is incorrect.", param: "cvc", networkStatus: "declined_by_network", outcomeType: "issuer_declined", reason: "incorrect_cvc", seller: bank("incorrect_cvc"), risk: "normal" },
  processing_error: { code: "processing_error", message: "An error occurred while processing your card. Try again in a little bit.", networkStatus: "declined_by_network", outcomeType: "issuer_declined", reason: "processing_error", seller: "An error occurred while processing the card.", risk: "normal" },
  velocity_exceeded: { code: "card_declined", decline_code: "card_velocity_exceeded", message: "Your card was declined for making repeated attempts too frequently or exceeding its amount limit.", networkStatus: "declined_by_network", outcomeType: "issuer_declined", reason: "card_velocity_exceeded", seller: bank("card_velocity_exceeded"), risk: "normal" },
  live_mode_test_card: { code: "card_declined", decline_code: "live_mode_test_card", message: "Your card was declined. Your request was in test mode, but used a non-test (live) card. For a list of valid test cards, visit: https://docs.stripe.com/testing.", networkStatus: "not_sent_to_network", outcomeType: "invalid", reason: "generic_decline", seller: "The card number is a real card number. Use a test card number while testing.", risk: "normal" },
};

interface TestCard {
  brand: string;
  funding: "credit" | "debit" | "prepaid";
  outcome: CardOutcome;
  /** Attaching it to a customer (or saving it with a SetupIntent) is refused: Stripe checks the card first. */
  attachFails?: boolean;
  country?: string;
}

/** The numbers from Stripe's testing page. */
const TEST_CARDS: Record<string, TestCard> = {
  "4242424242424242": { brand: "visa", funding: "credit", outcome: "ok" },
  "4000056655665556": { brand: "visa", funding: "debit", outcome: "ok" },
  "5555555555554444": { brand: "mastercard", funding: "credit", outcome: "ok" },
  "2223003122003222": { brand: "mastercard", funding: "credit", outcome: "ok" },
  "5200828282828210": { brand: "mastercard", funding: "debit", outcome: "ok" },
  "5105105105105100": { brand: "mastercard", funding: "prepaid", outcome: "ok" },
  "378282246310005": { brand: "amex", funding: "credit", outcome: "ok" },
  "371449635398431": { brand: "amex", funding: "credit", outcome: "ok" },
  "6011111111111117": { brand: "discover", funding: "credit", outcome: "ok" },
  "6011000990139424": { brand: "discover", funding: "credit", outcome: "ok" },
  "3056930009020004": { brand: "diners", funding: "credit", outcome: "ok" },
  "36227206271667": { brand: "diners", funding: "credit", outcome: "ok" },
  "3566002020360505": { brand: "jcb", funding: "credit", outcome: "ok" },
  "6200000000000005": { brand: "unionpay", funding: "credit", outcome: "ok" },
  "4000000000000077": { brand: "visa", funding: "credit", outcome: "ok" },
  "4000002500003155": { brand: "visa", funding: "credit", outcome: "ok" },
  "4000000000003220": { brand: "visa", funding: "credit", outcome: "ok" },
  "4000000000000002": { brand: "visa", funding: "credit", outcome: "generic_decline", attachFails: true },
  "4000000000009995": { brand: "visa", funding: "credit", outcome: "insufficient_funds", attachFails: true },
  "4000000000009987": { brand: "visa", funding: "credit", outcome: "lost_card", attachFails: true },
  "4000000000009979": { brand: "visa", funding: "credit", outcome: "stolen_card", attachFails: true },
  "4000000000000069": { brand: "visa", funding: "credit", outcome: "expired_card", attachFails: true },
  "4000000000000127": { brand: "visa", funding: "credit", outcome: "incorrect_cvc", attachFails: true },
  "4000000000000119": { brand: "visa", funding: "credit", outcome: "processing_error", attachFails: true },
  "4100000000000019": { brand: "visa", funding: "credit", outcome: "fraudulent", attachFails: true },
  "4000000000006975": { brand: "visa", funding: "credit", outcome: "velocity_exceeded", attachFails: true },
  // Saving it works; charging it never does.
  "4000000000000341": { brand: "visa", funding: "credit", outcome: "generic_decline" },
};

/** `pm_card_<name>` and `tok_<name>` -> the number they stand for. */
const NAMED: Record<string, string> = {
  visa: "4242424242424242",
  visa_debit: "4000056655665556",
  mastercard: "5555555555554444",
  mastercard_debit: "5200828282828210",
  mastercard_prepaid: "5105105105105100",
  amex: "378282246310005",
  discover: "6011111111111117",
  diners: "3056930009020004",
  jcb: "3566002020360505",
  unionpay: "6200000000000005",
  bypassPending: "4000000000000077",
  authenticationRequired: "4000002500003155",
  threeDSecure2Required: "4000000000003220",
  chargeDeclined: "4000000000000002",
  visa_chargeDeclined: "4000000000000002",
  chargeDeclinedInsufficientFunds: "4000000000009995",
  chargeDeclinedLostCard: "4000000000009987",
  chargeDeclinedStolenCard: "4000000000009979",
  chargeDeclinedExpiredCard: "4000000000000069",
  chargeDeclinedIncorrectCvc: "4000000000000127",
  chargeDeclinedProcessingError: "4000000000000119",
  chargeDeclinedFraudulent: "4100000000000019",
  chargeCustomerFail: "4000000000000341",
  // Stripe's current names put the brand first.
  visa_chargeDeclinedInsufficientFunds: "4000000000009995",
  visa_chargeDeclinedLostCard: "4000000000009987",
  visa_chargeDeclinedStolenCard: "4000000000009979",
  visa_chargeDeclinedExpiredCard: "4000000000000069",
  visa_chargeDeclinedIncorrectCvc: "4000000000000127",
  visa_chargeDeclinedProcessingError: "4000000000000119",
  visa_chargeDeclinedFraudulent: "4100000000000019",
  visa_chargeDeclinedVelocityLimitExceeded: "4000000000006975",
  visa_debit_chargeDeclinedInsufficientFunds: "4000000000009995",
  visa_chargeCustomerFail: "4000000000000341",
  chargeDeclinedVelocityLimitExceeded: "4000000000006975",
};

/** `pm_card_us`, `pm_card_gb_debit`, `pm_card_br`: a Visa from that country. */
function namedCountry(name: string): { number: string; country: string; funding: "credit" | "debit" } | null {
  const m = /^([a-z]{2})(_debit)?$/.exec(name);
  return m ? { number: m[2] ? "4000056655665556" : "4242424242424242", country: m[1]!.toUpperCase(), funding: m[2] ? "debit" : "credit" } : null;
}

export const BRAND_NAMES: Record<string, { display: string; legacy: string }> = {
  visa: { display: "visa", legacy: "Visa" },
  mastercard: { display: "mastercard", legacy: "MasterCard" },
  amex: { display: "american_express", legacy: "American Express" },
  discover: { display: "discover", legacy: "Discover" },
  diners: { display: "diners_club", legacy: "Diners Club" },
  jcb: { display: "jcb", legacy: "JCB" },
  unionpay: { display: "unionpay", legacy: "UnionPay" },
  unknown: { display: "unknown", legacy: "Unknown" },
};

export function brandOf(number: string): string {
  if (/^4/.test(number)) return "visa";
  if (/^(5[1-5]|2[2-7])/.test(number)) return "mastercard";
  if (/^3[47]/.test(number)) return "amex";
  if (/^(6011|65|64[4-9])/.test(number)) return "discover";
  if (/^3(0[0-5]|[689])/.test(number)) return "diners";
  if (/^35/.test(number)) return "jcb";
  if (/^62/.test(number)) return "unionpay";
  return "unknown";
}

function luhn(number: string): boolean {
  let sum = 0;
  let flip = false;
  for (let i = number.length - 1; i >= 0; i--) {
    let d = number.charCodeAt(i) - 48;
    if (flip) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    sum += d;
    flip = !flip;
  }
  return sum % 10 === 0;
}

const cardErr = (message: string, code: string, param: string): never => fail(402, "card_error", message, { code, param });

export interface CardInput {
  number?: unknown;
  exp_month?: unknown;
  exp_year?: unknown;
  cvc?: unknown;
  token?: unknown;
  name?: unknown;
}

/** What the number says: brand, last4, funding and what the card does (an unknown real-looking number does not work in test mode). */
export function readNumber(raw: unknown): { number: string; brand: string; last4: string; funding: string; outcome: CardOutcome; attachFails: boolean; country: string } {
  const number = String(raw ?? "").replace(/[\s-]/g, "");
  if (!/^\d{12,19}$/.test(number) || !luhn(number)) return cardErr("Your card number is incorrect.", "incorrect_number", "number");
  const known = TEST_CARDS[number];
  if (known) return { number, brand: known.brand, last4: number.slice(-4), funding: known.funding, outcome: known.outcome, attachFails: !!known.attachFails, country: known.country ?? "US" };
  return { number, brand: brandOf(number), last4: number.slice(-4), funding: "credit", outcome: "live_mode_test_card", attachFails: true, country: "US" };
}

/** Month and year of a card: two-digit years mean 20xx. Past dates are refused when the card is made. */
export function readExpiry(month: unknown, year: unknown, nowMs: number, checkPast = true): { month: number; year: number } {
  const m = int(month, "card[exp_month]");
  let y = int(year, "card[exp_year]");
  if (m === undefined) return bad("Missing required param: card[exp_month].", "card[exp_month]", "parameter_missing");
  if (y === undefined) return bad("Missing required param: card[exp_year].", "card[exp_year]", "parameter_missing");
  if (y < 100) y += 2000;
  if (m < 1 || m > 12) return cardErr("Your card's expiration month is invalid.", "invalid_expiry_month", "exp_month");
  const now = new Date(nowMs);
  const cy = now.getUTCFullYear();
  const cm = now.getUTCMonth() + 1;
  if (checkPast && y < cy) return cardErr("Your card's expiration year is invalid.", "invalid_expiry_year", "exp_year");
  if (checkPast && y === cy && m < cm) return cardErr("Your card's expiration month is invalid.", "invalid_expiry_month", "exp_month");
  if (y > cy + 50) return cardErr("Your card's expiration year is invalid.", "invalid_expiry_year", "exp_year");
  return { month: m, year: y };
}

export function readCvc(cvc: unknown): string | null {
  if (cvc === undefined || cvc === null || cvc === "") return null;
  const s = String(cvc);
  if (!/^\d{3,4}$/.test(s)) return cardErr("Your card's security code is invalid.", "invalid_cvc", "cvc");
  return s;
}

/** True when a saved card's date has passed. Stripe tells you the card has expired when you try to charge it. */
export function isExpired(pm: Rec, nowMs: number): boolean {
  const c = pm.card;
  if (!c) return false;
  const now = new Date(nowMs);
  return c.exp_year < now.getUTCFullYear() || (c.exp_year === now.getUTCFullYear() && c.exp_month < now.getUTCMonth() + 1);
}

export function billingDetails(v: unknown): Rec {
  const b = isObj(v) ? v : {};
  const a = isObj(b.address) ? b.address : {};
  return {
    address: { city: str(a.city, "billing_details[address][city]") ?? null, country: str(a.country, "billing_details[address][country]") ?? null, line1: str(a.line1, "billing_details[address][line1]") ?? null, line2: str(a.line2, "billing_details[address][line2]") ?? null, postal_code: str(a.postal_code, "billing_details[address][postal_code]") ?? null, state: str(a.state, "billing_details[address][state]") ?? null },
    email: str(b.email, "billing_details[email]") ?? null,
    name: str(b.name, "billing_details[name]") ?? null,
    phone: str(b.phone, "billing_details[phone]") ?? null,
    tax_id: null,
  };
}

export interface NewCard {
  brand: string;
  last4: string;
  funding: string;
  country: string;
  exp_month: number;
  exp_year: number;
  fingerprint: string;
  outcome: CardOutcome;
  attachFails: boolean;
  cvcFails: boolean;
  /** Where it came from: a token, so it is used once. */
  fromToken?: string;
}

/** Work out a card from `card[number]...` (or a `card[token]`). */
export function cardFrom(lk: Lk<StripeState>, input: CardInput): NewCard {
  if (typeof input.token === "string" && input.token) return cardFromToken(lk, input.token);
  if (input.number === undefined) return bad("Missing required param: card[number].", "card[number]", "parameter_missing");
  const n = readNumber(input.number);
  const e = readExpiry(input.exp_month, input.exp_year, lk.now());
  readCvc(input.cvc);
  return { brand: n.brand, last4: n.last4, funding: n.funding, country: n.country, exp_month: e.month, exp_year: e.year, fingerprint: fingerprint(n.number), outcome: n.outcome, attachFails: n.attachFails, cvcFails: n.outcome === "incorrect_cvc" };
}

/** A token (`tok_...` made by POST /v1/tokens, or `tok_visa` and the other test names) to the card it holds. */
export function cardFromToken(lk: Lk<StripeState>, id: string): NewCard {
  const st = lk.state;
  const made = byId(st.tokens, id);
  if (made) {
    if (made._used) return bad(`You cannot use a Stripe token more than once: ${id}.`, "source", "token_already_used");
    made._used = true;
    return { ...made._card, fromToken: id };
  }
  const named = /^tok_(.+)$/.exec(id)?.[1];
  const test = named ? testCard(named) : null;
  if (test) {
    const n = readNumber(test.number);
    const now = new Date(lk.now());
    return { brand: n.brand, last4: n.last4, funding: test.funding ?? n.funding, country: test.country ?? n.country, exp_month: 12, exp_year: now.getUTCFullYear() + 3, fingerprint: fingerprint(test.number), outcome: n.outcome, attachFails: n.attachFails, cvcFails: n.outcome === "incorrect_cvc" };
  }
  return noSuch("token", id, "source");
}

export function cardObject(c: NewCard): Rec {
  const names = BRAND_NAMES[c.brand] ?? BRAND_NAMES.unknown!;
  return {
    brand: c.brand,
    checks: { address_line1_check: null, address_postal_code_check: null, cvc_check: c.cvcFails ? "fail" : "pass" },
    country: c.country,
    display_brand: names.display,
    exp_month: c.exp_month,
    exp_year: c.exp_year,
    fingerprint: c.fingerprint,
    funding: c.funding,
    generated_from: null,
    last4: c.last4,
    networks: { available: [c.brand], preferred: null },
    regulated_status: "unregulated",
    three_d_secure_usage: { supported: true },
    wallet: null,
  };
}

/** Make a PaymentMethod from a card. It belongs to nobody until it is attached. */
export function insertPaymentMethod(lk: Lk<StripeState>, c: NewCard, o: { billing?: Rec; metadata?: Record<string, string>; customer?: string | null; created?: number; legacy?: boolean } = {}): Rec {
  const st = lk.state;
  const pm: Rec = stamp(st, {
    id: newId("pm"),
    object: "payment_method",
    allow_redisplay: "unspecified",
    billing_details: o.billing ?? billingDetails({}),
    card: cardObject(c),
    created: o.created ?? secs(lk.now()),
    customer: o.customer ?? null,
    customer_account: null,
    livemode: false,
    metadata: o.metadata ?? {},
    type: "card",
    _card: { outcome: c.outcome, attachFails: c.attachFails },
  });
  if (o.legacy) pm._cardId = newId("card");
  st.paymentMethods.push(pm);
  return pm;
}

/** The card a test name (`visa`, `chargeDeclined`, `gb_debit`) stands for. */
function testCard(name: string): { number: string; country?: string; funding?: "credit" | "debit" } | null {
  if (NAMED[name]) return { number: NAMED[name]! };
  return namedCountry(name);
}

/**
 * A payment method named in a request: one in this sandbox, a Stripe test name (`pm_card_visa`, which makes a new
 * PaymentMethod each time it is used), a token, or a legacy `card_...` id.
 */
export function resolvePaymentMethod(lk: Lk<StripeState>, ref: unknown, param = "payment_method"): Rec {
  const id = str(ref, param);
  if (!id) return missing_(param);
  const st = lk.state;
  const hit = byId(st.paymentMethods, id) ?? st.paymentMethods.find((p) => p._cardId === id);
  if (hit) return hit;
  if (/^pm_card_/.test(id) && testCard(id.slice(8))) return insertPaymentMethod(lk, cardFromToken(lk, `tok_${id.slice(8)}`));
  if (/^tok_/.test(id)) return insertPaymentMethod(lk, cardFromToken(lk, id));
  return noSuch("PaymentMethod", id, param);
}

const missing_ = (param: string): never => bad(`Missing required param: ${param}.`, param, "parameter_missing");

/** The error Stripe answers a card with when it is checked while saving it (to a customer, or with a SetupIntent). */
export function attachError(pm: Rec): { status: number; body: Rec } | null {
  const o = pm._card?.outcome as CardOutcome | undefined;
  if (!o || o === "ok" || !pm._card?.attachFails) return null;
  const d = DECLINES[o as Exclude<CardOutcome, "ok">];
  return { status: 402, body: { type: "card_error", code: d.code, ...(d.decline_code ? { decline_code: d.decline_code } : {}), message: d.message, ...(d.param ? { param: d.param } : {}) } };
}
