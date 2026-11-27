/**
 * Small pieces every PayPal route uses: ids in PayPal's shapes, money (exact, in the currency's smallest unit),
 * PayPal's error format and its negative-testing header, and the HATEOAS links.
 */
import { randomBytes } from "node:crypto";
import { json, lkOf, type FakeContext, type Lk } from "../../define-app.js";

export type J = Record<string, any>;

const UPPER = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ";
const pick = (alphabet: string, n: number) => {
  const bytes = randomBytes(n);
  let out = "";
  for (let i = 0; i < n; i++) out += alphabet[bytes[i]! % alphabet.length];
  return out;
};
/** Order, capture, authorization, refund and webhook ids: 17 upper-case letters and digits (5O190127TN364715T). */
export const ppId = () => pick(UPPER, 17);
export const hex = (n: number) => randomBytes(Math.ceil(n / 2)).toString("hex").slice(0, n);
export const upper = (n: number) => pick(UPPER, n);
export const merchantId = () => pick("23456789ABCDEFGHJKLMNPQRSTUVWXYZ", 13);

/** PayPal's times: RFC 3339 with seconds, no fractions: 2018-04-01T21:20:49Z */
export const iso = (ms: number) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");
export const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v));
export const compact = (o: J): J => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined && v !== null));
/** A stored record as a caller sees it: no working fields (the ones that start with an underscore). */
export const strip = <T>(v: T): T => JSON.parse(JSON.stringify(v, (k, x) => (k.startsWith("_") ? undefined : x)));

/* ------------------------------------------------------------------ */
/* Money: exact, in minor units                                        */
/* ------------------------------------------------------------------ */

const ZERO_DECIMAL = new Set(["JPY", "HUF", "TWD"]);
export const CURRENCIES = new Set(["AUD", "BRL", "CAD", "CNY", "CZK", "DKK", "EUR", "HKD", "HUF", "ILS", "JPY", "MYR", "MXN", "TWD", "NZD", "NOK", "PHP", "PLN", "GBP", "RUB", "SGD", "SEK", "CHF", "THB", "USD"]);
export const decimals = (cur: string) => (ZERO_DECIMAL.has(cur) ? 0 : 2);
const MAX_MINOR = 99_999_999_999_999_999n;

/** "10.99" -> 1099n, with PayPal's own checks (syntax, precision) reported at `path`. */
export function parseAmount(value: unknown, currency: string, path: string): bigint {
  const s = typeof value === "number" ? String(value) : value;
  if (typeof s !== "string" || !/^-?([0-9]+)?(\.[0-9]+)?$/.test(s) || s === "" || s === "-" || s === ".") throw issue("INVALID_PARAMETER_SYNTAX", { field: path, value: String(value) });
  const neg = s.startsWith("-");
  const [whole = "0", frac = ""] = s.replace("-", "").split(".");
  const d = decimals(currency);
  if (frac.length > d && /[1-9]/.test(frac.slice(d))) throw issue("DECIMAL_PRECISION", { field: path, value: s });
  const minor = BigInt(whole || "0") * 10n ** BigInt(d) + BigInt((frac + "0".repeat(d)).slice(0, d) || "0");
  if (minor > MAX_MINOR) throw issue("MAX_VALUE_EXCEEDED", { field: path, value: s });
  return neg ? -minor : minor;
}

/** 1099n -> "10.99" (and "1099" for yen). */
export function fmt(minor: bigint, currency: string): string {
  const d = decimals(currency);
  const neg = minor < 0n;
  const abs = (neg ? -minor : minor).toString().padStart(d + 1, "0");
  const out = d ? `${abs.slice(0, -d)}.${abs.slice(-d)}` : abs;
  return neg ? `-${out}` : out;
}

export const money = (minor: bigint, currency: string): J => ({ currency_code: currency, value: fmt(minor, currency) });
export const minorOf = (m: J | undefined): bigint => (m ? parseAmount(m.value, m.currency_code, "amount") : 0n);
/** "$350.00" for USD, "350.00 EUR" otherwise. */
export function pretty(m: J | undefined | null): string {
  if (!m) return "$0.00";
  const [w = "0", f] = String(m.value).split(".");
  const whole = Number(w).toLocaleString("en-US");
  const n = f !== undefined ? `${whole}.${f}` : whole;
  return m.currency_code === "USD" ? `$${n}` : `${n} ${m.currency_code}`;
}

/** How PayPal words an amount in an event summary: "$ 100.0 USD". */
export function summaryAmount(m: J): string {
  const n = String(Number(m.value));
  const v = n.includes(".") ? n : `${n}.0`;
  return m.currency_code === "USD" ? `$ ${v} USD` : `${v} ${m.currency_code}`;
}

/* ------------------------------------------------------------------ */
/* Errors, in PayPal's own format                                      */
/* ------------------------------------------------------------------ */

export interface Detail {
  field?: string;
  value?: string;
  location?: string;
  issue: string;
  description: string;
}

/** Thrown by anything that cannot go on; the route turns it into PayPal's error body. */
export class PpError extends Error {
  /** What Lookalyke knows about why (for Activity, never sent). */
  meta?: J;
  constructor(
    public status: number,
    public body: J,
  ) {
    super(String(body.details?.[0]?.description ?? body.message ?? body.name));
  }
  get issue(): string {
    return String(this.body.details?.[0]?.issue ?? this.body.name ?? "");
  }
}

const MESSAGES: Record<string, string> = {
  INVALID_REQUEST: "Request is not well-formed, syntactically incorrect, or violates schema.",
  UNPROCESSABLE_ENTITY: "The requested action could not be performed, semantically incorrect, or failed business validation.",
  RESOURCE_NOT_FOUND: "The specified resource does not exist.",
  AUTHENTICATION_FAILURE: "Authentication failed due to invalid authentication credentials or a missing Authorization header.",
  NOT_AUTHORIZED: "Authorization failed due to insufficient permissions.",
  RESOURCE_CONFLICT: "The server has detected a conflict while processing this request.",
  INTERNAL_SERVER_ERROR: "An internal server error has occurred.",
  RATE_LIMIT_REACHED: "Too many requests. Blocked due to rate limitations.",
  SERVICE_UNAVAILABLE: "Service Unavailable.",
};
const STATUS_OF: Record<string, number> = { INVALID_REQUEST: 400, AUTHENTICATION_FAILURE: 401, NOT_AUTHORIZED: 403, RESOURCE_NOT_FOUND: 404, RESOURCE_CONFLICT: 409, UNPROCESSABLE_ENTITY: 422, RATE_LIMIT_REACHED: 429, INTERNAL_SERVER_ERROR: 500, SERVICE_UNAVAILABLE: 503 };

/** Every issue PayPal names that this fake can raise: [error name, description]. */
const ISSUES: Record<string, [string, string]> = {
  MISSING_REQUIRED_PARAMETER: ["INVALID_REQUEST", "A required field / parameter is missing."],
  INVALID_PARAMETER_VALUE: ["INVALID_REQUEST", "The value of a field is invalid."],
  INVALID_PARAMETER_SYNTAX: ["INVALID_REQUEST", "The value of a field does not conform to the expected format."],
  INVALID_ARRAY_MIN_ITEMS: ["INVALID_REQUEST", "The number of items in an array parameter is too small."],
  INVALID_STRING_LENGTH: ["INVALID_REQUEST", "The value of a field is either too short or too long."],
  MALFORMED_REQUEST_JSON: ["INVALID_REQUEST", "The request JSON is not well formed."],
  INVALID_PATCH_OPERATION: ["INVALID_REQUEST", "The operation cannot be honored. Cannot add a property that's already present, use replace. Cannot remove a property thats not present, use add. Cannot replace a property thats not present, use add."],
  WEBHOOK_URL_ALREADY_EXISTS: ["INVALID_REQUEST", "Webhook URL already exists."],
  INVALID_RESOURCE_ID: ["RESOURCE_NOT_FOUND", "Specified resource ID does not exist. Please check the resource ID and try again."],
  PERMISSION_DENIED: ["NOT_AUTHORIZED", "You do not have permission to access or perform operations on this resource."],
  PREVIOUS_REQUEST_IN_PROGRESS: ["RESOURCE_CONFLICT", "A previous request on this resource is currently in progress. Please wait for some time and try again. It is best to space out the initial and the subsequent request(s) to avoid receiving this error."],
  AMOUNT_MISMATCH: ["UNPROCESSABLE_ENTITY", "Should equal item_total + tax_total + shipping + handling + insurance - shipping_discount - discount."],
  ITEM_TOTAL_MISMATCH: ["UNPROCESSABLE_ENTITY", "Should equal sum of (unit_amount * quantity) across all items for a given purchase_unit."],
  ITEM_TOTAL_REQUIRED: ["UNPROCESSABLE_ENTITY", "If item details are specified (items.unit_amount and items.quantity) corresponding amount.breakdown.item_total is required."],
  DECIMAL_PRECISION: ["UNPROCESSABLE_ENTITY", "If the currency supports decimals, only two decimal place precision is supported."],
  CANNOT_BE_ZERO_OR_NEGATIVE: ["UNPROCESSABLE_ENTITY", "Must be greater than zero. If the currency supports decimals, only two decimal place precision is supported."],
  CANNOT_BE_NEGATIVE: ["UNPROCESSABLE_ENTITY", "Must be greater than or equal to 0. If the currency supports decimals, only two decimal place precision is supported."],
  INVALID_CURRENCY_CODE: ["UNPROCESSABLE_ENTITY", "Currency code is invalid or is not currently supported."],
  MULTI_CURRENCY_ORDER: ["UNPROCESSABLE_ENTITY", "Multiple differing values of currency_code are not supported. Entire Order request must have the same currency_code."],
  DUPLICATE_REFERENCE_ID: ["UNPROCESSABLE_ENTITY", "reference_id must be unique if multiple purchase_unit are provided."],
  REFERENCE_ID_REQUIRED: ["UNPROCESSABLE_ENTITY", "'reference_id' is required for each 'purchase_unit' if multiple 'purchase_unit' are provided."],
  MAX_VALUE_EXCEEDED: ["UNPROCESSABLE_ENTITY", "Should be less than or equal to 999999999999999.99."],
  ORDER_ALREADY_CAPTURED: ["UNPROCESSABLE_ENTITY", "Order already captured.If 'intent=CAPTURE' only one capture per order is allowed."],
  ORDER_ALREADY_AUTHORIZED: ["UNPROCESSABLE_ENTITY", "Order already authorized.If 'intent=AUTHORIZE' only one authorization per order is allowed."],
  ORDER_NOT_APPROVED: ["UNPROCESSABLE_ENTITY", "Payer has not yet approved the Order for payment. Please redirect the payer to the 'rel':'approve' url returned as part of the HATEOAS links within the Create Order call or provide a valid `payment_source` in the request."],
  ORDER_ALREADY_COMPLETED: ["UNPROCESSABLE_ENTITY", "The order cannot be patched after it is completed."],
  ACTION_DOES_NOT_MATCH_INTENT: ["UNPROCESSABLE_ENTITY", "Order was created with an intent to 'CAPTURE'. Please use v2/checkout/orders/order_id/capture to complete the transaction or alternately Create an order with an intent of 'AUTHORIZE'."],
  INSTRUMENT_DECLINED: ["UNPROCESSABLE_ENTITY", "The instrument presented was either declined by the processor or bank, or it can't be used for this payment."],
  TRANSACTION_REFUSED: ["UNPROCESSABLE_ENTITY", "The request was refused."],
  DUPLICATE_INVOICE_ID: ["UNPROCESSABLE_ENTITY", "Duplicate Invoice ID detected. To avoid a potential duplicate transaction your account setting requires that Invoice Id be unique for each transaction."],
  PAYER_ACCOUNT_RESTRICTED: ["UNPROCESSABLE_ENTITY", "PAYER_ACCOUNT_RESTRICTED"],
  PAYER_ACCOUNT_LOCKED_OR_CLOSED: ["UNPROCESSABLE_ENTITY", "The payer account cannot be used for this transaction."],
  PAYER_CANNOT_PAY: ["UNPROCESSABLE_ENTITY", "Combination of payer and payee settings mean that this buyer cannot pay this seller."],
  PAYEE_ACCOUNT_RESTRICTED: ["UNPROCESSABLE_ENTITY", "The merchant account is restricted."],
  PAYEE_ACCOUNT_LOCKED_OR_CLOSED: ["UNPROCESSABLE_ENTITY", "The merchant account is locked or closed."],
  PAYEE_ACCOUNT_INVALID: ["UNPROCESSABLE_ENTITY", "Payee account specified is invalid. Please check the `payee.email_address` or `payee.merchant_id` specified and try again."],
  TRANSACTION_LIMIT_EXCEEDED: ["UNPROCESSABLE_ENTITY", "Total payment amount exceeded transaction limit."],
  TRANSACTION_RECEIVING_LIMIT_EXCEEDED: ["UNPROCESSABLE_ENTITY", "The transaction exceeds the receiver's receiving limit."],
  AUTH_CAPTURE_NOT_ENABLED: ["UNPROCESSABLE_ENTITY", "Authorization and Capture feature is not enabled for the merchant. Make sure that the recipient of the funds is a verified business account."],
  MAX_NUMBER_OF_PAYMENT_ATTEMPTS_EXCEEDED: ["UNPROCESSABLE_ENTITY", "You have exceeded the maximum number of payment attempts."],
  NOT_ENABLED_FOR_CARD_PROCESSING: ["UNPROCESSABLE_ENTITY", "The API Caller account is not setup to be able to process card payments. Please contact PayPal customer support."],
  COMPLIANCE_VIOLATION: ["UNPROCESSABLE_ENTITY", "Transaction is declined due to compliance violation."],
  PAYMENT_DENIED: ["UNPROCESSABLE_ENTITY", "PayPal has declined to process this transaction."],
  PAYEE_BLOCKED_TRANSACTION: ["UNPROCESSABLE_ENTITY", "Declined by fraud tool (Fraud Protection/Chargeback Protection) due to potential fraud risk. Please review your fraud settings."],
  TRANSACTION_BLOCKED_BY_PAYEE: ["UNPROCESSABLE_ENTITY", "Transaction blocked by Payee\u2019s Fraud Protection settings."],
  CAPTURE_FULLY_REFUNDED: ["UNPROCESSABLE_ENTITY", "The capture has already been fully refunded."],
  REFUND_AMOUNT_EXCEEDED: ["UNPROCESSABLE_ENTITY", "The refund amount must be less than or equal to the capture amount that has not yet been refunded."],
  REFUND_CAPTURE_CURRENCY_MISMATCH: ["UNPROCESSABLE_ENTITY", "The currency of the refund amount should be the same as the capture amount currency."],
  REFUND_FAILED_INSUFFICIENT_FUNDS: ["UNPROCESSABLE_ENTITY", "The refund failed because the merchant's account has insufficient funds."],
  REFUND_TIME_LIMIT_EXCEEDED: ["UNPROCESSABLE_ENTITY", "Time limit to refund this transaction has been exceeded."],
  REFUND_NOT_ALLOWED: ["UNPROCESSABLE_ENTITY", "The refund is not allowed for this transaction."],
  // Not in PayPal's Payments v2 error list (the nearest there is REFUND_NOT_ALLOWED, "Capture cannot be refunded.").
  // Which one PayPal answers for a capture that is not completed is unconfirmed, so this one is left as it was.
  CAPTURE_NOT_COMPLETED: ["UNPROCESSABLE_ENTITY", "Only a completed capture can be refunded."],
  AUTH_CAPTURE_CURRENCY_MISMATCH: ["UNPROCESSABLE_ENTITY", "Currency of capture must be the same as currency of authorization."],
  // The authorization errors below are worded as in the Payments v2 reference's error list and 422 samples.
  AUTHORIZATION_ALREADY_CAPTURED: ["UNPROCESSABLE_ENTITY", "Authorization has already been captured."],
  AUTHORIZATION_EXPIRED: ["UNPROCESSABLE_ENTITY", "An expired authorization cannot be captured."],
  MAX_CAPTURE_AMOUNT_EXCEEDED: ["UNPROCESSABLE_ENTITY", "Capture amount specified exceeded allowable limit. You can only capture up to the original authorization amount."],
  PREVIOUSLY_CAPTURED: ["UNPROCESSABLE_ENTITY", "Authorization has been previously captured and hence cannot be voided."],
  PREVIOUSLY_VOIDED: ["UNPROCESSABLE_ENTITY", "Authorization has been previously voided and hence cannot be voided again."],
  CANNOT_BE_VOIDED: ["UNPROCESSABLE_ENTITY", "A reauthorization cannot be voided. Please void the original parent authorization."],
  AUTHORIZATION_VOIDED: ["UNPROCESSABLE_ENTITY", "A voided authorization cannot be captured or reauthorized."],
  AUTHORIZATION_AMOUNT_EXCEEDED: ["UNPROCESSABLE_ENTITY", "Authorization amount specified exceeded allowable limit. Specify a different amount and try the request again. Alternately, contact Customer Support to increase your limits. Local regulations (e.g. in PSD2 countries) prohibit overages above the amount authorized by the payer."],
  AUTH_CURRENCY_MISMATCH: ["UNPROCESSABLE_ENTITY", "The currency specified during reauthorization should be the same as the currency specified in the original authorization. Please check the currency of the authorization for which you are trying to reauthorize and try again."],
  REAUTHORIZATION_TOO_SOON: ["UNPROCESSABLE_ENTITY", "Re-authorization is not allowed within the three-day honor period."],
  REAUTHORIZATION_NOT_SUPPORTED: ["UNPROCESSABLE_ENTITY", "A reauthorize cannot be attempted on an authorization_id that is the result of a prior reauthorization or on an authorization made on an Order saved using the `v2/orders/id/save` API."],
  FIELD_NOT_PATCHABLE: ["INVALID_REQUEST", "Field cannot be patched."],
  PATCH_VALUE_REQUIRED: ["UNPROCESSABLE_ENTITY", "Please specify a 'value' to for the field that is being patched."],
  PATCH_PATH_REQUIRED: ["UNPROCESSABLE_ENTITY", "Please specify a 'path' for the field for which the operation needs to be performed."],
  REFERENCE_ID_NOT_FOUND: ["UNPROCESSABLE_ENTITY", "Filter expression value is incorrect. Please check the value of the reference_id and try again."],
  CANNOT_MODIFY_INTENT: ["UNPROCESSABLE_ENTITY", "The value of 'intent' cannot be changed. Please create a new order."],
  INTERNAL_SERVER_ERROR: ["INTERNAL_SERVER_ERROR", "An internal server error has occurred."],
  INTERNAL_SERVICE_ERROR: ["INTERNAL_SERVER_ERROR", "An internal service error has occurred."],
};

export const KNOWN_ISSUES = Object.keys(ISSUES);

const infoLink = (issueName?: string) => ({ href: issueName ? `https://developer.paypal.com/docs/api/orders/v2/#error-${issueName}` : "https://developer.paypal.com/docs/api/overview/#error", rel: "information_link", method: "GET" });

/** A PayPal error of a given name and message, with an optional list of details. */
export function ppError(name: string, details: Detail[] = [], message?: string): PpError {
  const body = compact({ name, message: message ?? MESSAGES[name] ?? name, debug_id: hex(13), details: details.length ? details : undefined, links: [infoLink(details[0]?.issue)] });
  return new PpError(STATUS_OF[name] ?? 400, body);
}

/** One of PayPal's named issues: the error name, status and description come with it. */
export function issue(code: string, o: { field?: string; value?: string; location?: string } = {}): PpError {
  const [name, description] = ISSUES[code] ?? ["INVALID_REQUEST", code];
  return ppError(name, [compact({ field: o.field, value: o.value, location: o.location ?? (o.field ? "body" : undefined), issue: code, description }) as Detail]);
}

export const notFound = () => issue("INVALID_RESOURCE_ID");
export const missing = (field: string, value = "") => issue("MISSING_REQUIRED_PARAMETER", { field, value });
export const unauthorized = () => ppError("AUTHENTICATION_FAILURE");

export const errorResponse = (e: PpError) => json(e.body, e.status);

/** The error the pipeline sends for a refused key, an app that is off, and Break things' Errors mode. */
export function pipelineError(status: number, message: string, path: string): Response {
  // These answers never reach the app's own routes, so the debug id header every PayPal answer has is put on here.
  const debugId = hex(13);
  const headers = { "paypal-debug-id": debugId };
  if (path.endsWith("/v1/oauth2/token")) {
    if (status === 401 || status === 403) return json({ error: "invalid_client", error_description: "Client Authentication failed" }, 401, headers);
    return json({ error: status >= 500 ? "server_error" : "invalid_request", error_description: message }, status, headers);
  }
  const name = status === 401 ? "AUTHENTICATION_FAILURE" : status === 403 ? "NOT_AUTHORIZED" : status === 404 ? "RESOURCE_NOT_FOUND" : status === 429 ? "RATE_LIMIT_REACHED" : status === 503 ? "SERVICE_UNAVAILABLE" : status >= 500 ? "INTERNAL_SERVER_ERROR" : "INVALID_REQUEST";
  void message; // PayPal's own wording is kept; Lookalyke's hint goes in Activity
  return json(compact({ name, message: MESSAGES[name], debug_id: debugId, links: [infoLink()] }), status, headers);
}

/**
 * PayPal's negative-testing header: `PayPal-Mock-Response: {"mock_application_codes":"INSTRUMENT_DECLINED"}` makes the
 * call end with that error (before anything changes).
 */
export function mockError(c: FakeContext): PpError | null {
  const h = c.req.header("paypal-mock-response");
  if (!h) return null;
  let code: unknown;
  try {
    code = JSON.parse(h)?.mock_application_codes;
  } catch {
    return null;
  }
  if (typeof code !== "string" || !(code in ISSUES)) return null;
  const e = issue(code);
  e.meta = { mock: code };
  return e;
}

/** Wraps a route: a PpError becomes PayPal's error body, anything else is a real bug and goes on up. */
export function route(fn: (c: FakeContext, lk: Lk<any>) => Promise<Response> | Response, o: { mock?: boolean } = {}) {
  return async (c: FakeContext) => {
    try {
      if (o.mock !== false) {
        const mocked = mockError(c);
        if (mocked) throw mocked;
      }
      return await fn(c, lkOf(c));
    } catch (e) {
      if (e instanceof PpError) {
        const lk = lkOf(c);
        if (e.meta?.mock) lk.note({ attention: true, why: { text: `The PayPal-Mock-Response header asked for ${e.meta.mock}, so PayPal's sandbox ends the call that way before anything changes.`, linkLabel: "See PayPal's negative testing", to: "/services/paypal" } });
        else if (e.meta?.setting) lk.note({ attention: true, why: { text: e.meta.setting, linkLabel: "Change in PayPal settings", to: "/services/paypal" } });
        return errorResponse(e);
      }
      throw e;
    }
  };
}

/** `{ href, rel, method }` HATEOAS entries. */
export const link = (href: string, rel: string, method = "GET") => ({ href, rel, method });

/** Required string field of a request body. */
export function needString(body: J, field: string, path = `/${field}`): string {
  const v = body?.[field];
  if (typeof v !== "string" || !v.trim()) throw missing(path);
  return v;
}

/**
 * Idempotency, PayPal-style: the same `PayPal-Request-Id` on the same call does not run it again. `ref` is the id of
 * what the call made, so a repeat can show it as it is now (PayPal answers with the current state, not the first body).
 */
export interface IdemEntry {
  status: number;
  body: unknown;
  ref?: string;
}
export function idemGet(state: { idem: Record<string, IdemEntry> }, scope: string, id: string | undefined): IdemEntry | null {
  return id ? (state.idem[`${scope}:${id}`] ?? null) : null;
}
export function idemSet(state: { idem: Record<string, IdemEntry> }, scope: string, id: string | undefined, entry: IdemEntry) {
  if (!id) return;
  state.idem[`${scope}:${id}`] = entry;
  const keys = Object.keys(state.idem);
  if (keys.length > 200) for (const k of keys.slice(0, keys.length - 200)) delete state.idem[k];
}
