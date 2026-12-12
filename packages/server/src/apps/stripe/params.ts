/**
 * Which parameters each endpoint takes, so a misspelled or made-up one is refused the way Stripe refuses it:
 * 400 `parameter_unknown`, "Received unknown parameter: colour". Only top-level names are checked; what is inside an
 * object (`card[...]`, `metadata[...]`) is not. `expand` is taken everywhere.
 *
 * The lists are Stripe's own: generated from Stripe's OpenAPI description (github.com/stripe/openapi, MIT) for
 * 2026-11-18.endive, the version this fake answers as, for exactly the routes this fake has. Parameters Stripe takes and
 * this fake ignores (tax, Connect, other payment method types) are accepted, as Stripe accepts them.
 */
import type { Lk } from "../../define-app.js";
import type { Rec, StripeState } from "./state.js";
import { API_VERSION, fail, reqInfo } from "./util.js";

const KNOWN: Record<string, string> = {
  "GET /v1/account": "",
  "GET /v1/accounts/:id": "",
  "POST /v1/accounts/:id": "account_token business_profile business_type capabilities company default_currency documents email external_account groups individual metadata settings tos_acceptance",
  "DELETE /v1/accounts/:id": "",
  "GET /v1/accounts": "created ending_before limit starting_after",
  "POST /v1/accounts": "account_token bank_account business_profile business_type capabilities company controller country default_currency documents email external_account groups individual metadata settings tos_acceptance type",
  "POST /v1/account_links": "account collect collection_options refresh_url return_url type",
  "GET /v1/balance_transactions/:id": "",
  "GET /v1/balance_transactions": "created currency ending_before limit payout source starting_after type",
  "GET /v1/balance": "",
  "POST /v1/charges/:id/capture": "amount application_fee application_fee_amount receipt_email statement_descriptor statement_descriptor_suffix transfer_data transfer_group",
  "GET /v1/charges/:id": "",
  "POST /v1/charges/:id": "customer description fraud_details metadata receipt_email shipping transfer_group",
  "GET /v1/charges/search": "limit page query",
  "GET /v1/charges": "created customer ending_before limit payment_intent starting_after transfer_group",
  "POST /v1/charges": "amount application_fee application_fee_amount capture card currency customer description destination metadata on_behalf_of radar_options receipt_email shipping source statement_descriptor statement_descriptor_suffix transfer_data transfer_group",
  "POST /v1/checkout/sessions/:id/expire": "",
  "GET /v1/checkout/sessions/:id/line_items": "ending_before limit starting_after",
  "GET /v1/checkout/sessions/:id": "",
  "GET /v1/checkout/sessions": "created customer customer_account customer_details ending_before limit payment_intent payment_link starting_after status subscription",
  "POST /v1/checkout/sessions": "adaptive_pricing after_expiration allow_promotion_codes allowed_payment_method_types automatic_tax billing_address_collection branding_settings cancel_url client_reference_id consent_collection currency custom_fields custom_text customer customer_account customer_creation customer_email customer_update discounts excluded_payment_method_types expires_at integration_identifier invoice_creation line_items locale managed_payments metadata mode name_collection optional_items origin_context payment_intent_data payment_method_collection payment_method_configuration payment_method_data payment_method_options permissions phone_number_collection redirect_on_completion return_url saved_payment_method_options setup_intent_data shipping_address_collection shipping_options submit_type subscription_data success_url tax_id_collection ui_mode wallet_options",
  "POST /v1/customer_sessions": "components customer customer_account",
  "GET /v1/customers/:id/payment_methods/:pm": "",
  "GET /v1/customers/:id/payment_methods": "allow_redisplay ending_before limit starting_after type",
  "DELETE /v1/customers/:id": "",
  "GET /v1/customers/:id": "",
  "POST /v1/customers/:id": "address balance bank_account business_name card cash_balance default_alipay_account default_bank_account default_card default_source description email individual_name invoice_prefix invoice_settings metadata name next_invoice_sequence phone preferred_locales shipping source tax tax_exempt",
  "GET /v1/customers/search": "limit page query",
  "GET /v1/customers": "created email ending_before limit starting_after test_clock",
  "POST /v1/customers": "address balance business_name cash_balance description email individual_name invoice_prefix invoice_settings metadata name next_invoice_sequence payment_method phone preferred_locales shipping source tax tax_exempt tax_id_data test_clock",
  "POST /v1/ephemeral_keys": "customer issuing_card nonce verification_session",
  "GET /v1/events/:id": "",
  "GET /v1/events": "created delivery_success ending_before limit starting_after type types",
  "GET /v1/invoice_payments/:id": "",
  "GET /v1/invoice_payments": "created ending_before invoice limit payment starting_after status",
  "DELETE /v1/invoiceitems/:id": "",
  "GET /v1/invoiceitems/:id": "",
  "POST /v1/invoiceitems/:id": "amount description discountable discounts invoicing_rules metadata period price_data pricing quantity quantity_decimal tax_behavior tax_code tax_rates unit_amount_decimal",
  "GET /v1/invoiceitems": "created customer customer_account ending_before invoice limit pending starting_after",
  "POST /v1/invoiceitems": "amount currency customer customer_account description discountable discounts invoice metadata period price_data pricing quantity quantity_decimal subscription tax_behavior tax_code tax_rates unit_amount_decimal",
  "POST /v1/invoices/:id/finalize": "auto_advance",
  "GET /v1/invoices/:id/lines": "ending_before limit starting_after",
  "POST /v1/invoices/:id/mark_uncollectible": "",
  "POST /v1/invoices/:id/pay": "forgive mandate off_session paid_out_of_band payment_method source",
  "POST /v1/invoices/:id/send": "",
  "POST /v1/invoices/:id/void": "",
  "DELETE /v1/invoices/:id": "",
  "GET /v1/invoices/:id": "",
  "POST /v1/invoices/:id": "account_tax_ids application_fee_amount auto_advance automatic_tax automatically_finalizes_at collection_method custom_fields days_until_due default_payment_method default_source default_tax_rates description discounts due_date effective_at footer issuer metadata number on_behalf_of payment_settings rendering shipping_cost shipping_details statement_descriptor transfer_data",
  "GET /v1/invoices/search": "limit page query",
  "GET /v1/invoices": "collection_method created customer customer_account due_date ending_before limit starting_after status subscription",
  "POST /v1/invoices": "account_tax_ids application_fee_amount auto_advance automatic_tax automatically_finalizes_at collection_method currency custom_fields customer customer_account days_until_due default_payment_method default_source default_tax_rates description discounts due_date effective_at footer from_invoice issuer metadata number on_behalf_of payment_settings pending_invoice_items_behavior rendering shipping_cost shipping_details statement_descriptor subscription transfer_data",
  "POST /v1/payment_intents/:id/cancel": "cancellation_reason",
  "POST /v1/payment_intents/:id/capture": "amount_details amount_to_capture application_fee_amount final_capture hooks metadata payment_details statement_descriptor statement_descriptor_suffix transfer_data",
  "POST /v1/payment_intents/:id/confirm": "allowed_payment_method_types amount_details amount_to_confirm capture_method client_secret confirmation_token error_on_requires_action excluded_payment_method_types hooks mandate mandate_data off_session payment_details payment_method payment_method_data payment_method_options radar_options receipt_email return_url setup_future_usage shipping use_stripe_sdk",
  "GET /v1/payment_intents/:id": "client_secret",
  "POST /v1/payment_intents/:id": "allowed_payment_method_types amount amount_details application_fee_amount capture_method currency customer customer_account description excluded_payment_method_types hooks metadata payment_details payment_method payment_method_configuration payment_method_data payment_method_options receipt_email setup_future_usage shipping statement_descriptor statement_descriptor_suffix transfer_data transfer_group",
  "GET /v1/payment_intents/search": "limit page query",
  "GET /v1/payment_intents": "created customer customer_account ending_before limit starting_after",
  "POST /v1/payment_intents": "allowed_payment_method_types amount amount_details application_fee_amount automatic_payment_methods capture_method confirm confirmation_method confirmation_token currency customer customer_account description error_on_requires_action excluded_payment_method_types hooks mandate mandate_data metadata off_session on_behalf_of payment_details payment_method payment_method_configuration payment_method_data payment_method_options radar_options receipt_email return_url setup_future_usage shipping statement_descriptor statement_descriptor_suffix transfer_data transfer_group use_stripe_sdk",
  "POST /v1/payment_methods/:id/attach": "customer customer_account",
  "POST /v1/payment_methods/:id/detach": "",
  "GET /v1/payment_methods/:id": "",
  "POST /v1/payment_methods/:id": "allow_redisplay billing_details card metadata us_bank_account",
  "GET /v1/payment_methods": "allow_redisplay customer customer_account ending_before limit starting_after type",
  "POST /v1/payment_methods": "acss_debit affirm afterpay_clearpay alipay allow_redisplay alma amazon_pay au_becs_debit bacs_debit bancontact billie billing_details bizum blik boleto card cashapp crypto custom customer customer_balance eps fpx giropay grabpay ideal interac_present kakao_pay klarna konbini kr_card link mb_way metadata mobilepay multibanco naver_pay nz_bank_account oxxo p24 pay_by_bank payco payment_method paynow paypal paypay payto pix promptpay radar_options revolut_pay samsung_pay satispay scalapay sepa_debit sequra sofort sunbit swish twint type upi us_bank_account wechat_pay zip",
  "POST /v1/payouts/:id/cancel": "",
  "GET /v1/payouts/:id": "",
  "POST /v1/payouts/:id": "metadata",
  "GET /v1/payouts": "arrival_date created destination ending_before limit starting_after status",
  "POST /v1/payouts": "amount currency description destination metadata method payout_method source_type statement_descriptor",
  "GET /v1/prices/:id": "",
  "POST /v1/prices/:id": "active currency_options lookup_key metadata nickname tax_behavior transfer_lookup_key",
  "GET /v1/prices/search": "limit page query",
  "GET /v1/prices": "active created currency ending_before limit lookup_keys product recurring starting_after type",
  "POST /v1/prices": "active billing_scheme currency currency_options custom_unit_amount lookup_key metadata nickname product product_data recurring tax_behavior tiers tiers_mode transfer_lookup_key transform_quantity unit_amount unit_amount_decimal",
  "DELETE /v1/products/:id": "",
  "GET /v1/products/:id": "",
  "POST /v1/products/:id": "active default_price description images marketing_features metadata name package_dimensions shippable statement_descriptor tax_code tax_details unit_label url",
  "GET /v1/products/search": "limit page query",
  "GET /v1/products": "active created ending_before ids limit shippable starting_after url",
  "POST /v1/products": "active default_price_data description id images marketing_features metadata name package_dimensions shippable statement_descriptor tax_code tax_details unit_label url",
  "POST /v1/refunds/:id/cancel": "",
  "GET /v1/refunds/:id": "",
  "POST /v1/refunds/:id": "metadata",
  "GET /v1/refunds": "charge created ending_before limit payment_intent starting_after",
  "POST /v1/refunds": "amount charge currency customer instructions_email metadata origin payment_intent reason refund_application_fee reverse_transfer",
  "POST /v1/setup_intents/:id/cancel": "cancellation_reason",
  "POST /v1/setup_intents/:id/confirm": "allowed_payment_method_types client_secret confirmation_token mandate_data payment_method payment_method_data payment_method_options return_url use_stripe_sdk",
  "GET /v1/setup_intents/:id": "client_secret",
  "POST /v1/setup_intents/:id": "allowed_payment_method_types attach_to_self customer customer_account description excluded_payment_method_types flow_directions metadata payment_method payment_method_configuration payment_method_data payment_method_options",
  "GET /v1/setup_intents": "attach_to_self created customer customer_account ending_before limit payment_method starting_after",
  "POST /v1/setup_intents": "allowed_payment_method_types attach_to_self automatic_payment_methods confirm confirmation_token customer customer_account description excluded_payment_method_types flow_directions mandate_data metadata on_behalf_of payment_method payment_method_configuration payment_method_data payment_method_options return_url single_use usage use_stripe_sdk",
  "GET /v1/subscription_items/:id": "",
  "GET /v1/subscription_items": "ending_before limit starting_after subscription",
  "DELETE /v1/subscriptions/:id": "cancellation_details invoice_now prorate",
  "GET /v1/subscriptions/:id": "",
  "POST /v1/subscriptions/:id": "add_invoice_items application_fee_percent automatic_tax billing_cycle_anchor billing_schedules billing_thresholds cancel_at cancel_at_period_end cancellation_details collection_method days_until_due default_payment_method default_source default_tax_rates description discounts invoice_settings items metadata off_session on_behalf_of pause_collection payment_behavior payment_settings pending_invoice_item_interval proration_behavior proration_date transfer_data trial_end trial_from_plan trial_settings",
  "GET /v1/subscriptions/search": "limit page query",
  "GET /v1/subscriptions": "automatic_tax collection_method created current_period_end current_period_start customer customer_account ending_before limit price starting_after status test_clock",
  "POST /v1/subscriptions": "add_invoice_items application_fee_percent automatic_tax backdate_start_date billing_cycle_anchor billing_cycle_anchor_config billing_mode billing_schedules billing_thresholds cancel_at cancel_at_period_end collection_method currency customer customer_account days_until_due default_payment_method default_source default_tax_rates description discounts invoice_settings items metadata off_session on_behalf_of payment_behavior payment_settings pending_invoice_item_interval proration_behavior transfer_data trial_end trial_from_plan trial_period_days trial_settings",
  "GET /v1/tokens/:id": "",
  "GET /v1/transfers/:id/reversals/:rev": "",
  "POST /v1/transfers/:id/reversals/:rev": "metadata",
  "GET /v1/transfers/:id/reversals": "ending_before limit starting_after",
  "POST /v1/transfers/:id/reversals": "amount description metadata refund_application_fee",
  "GET /v1/transfers/:id": "",
  "POST /v1/transfers/:id": "description metadata",
  "GET /v1/transfers": "created destination ending_before limit starting_after transfer_group",
  "POST /v1/transfers": "amount currency description destination metadata source_transaction source_type transfer_group",
  "POST /v1/tokens": "account bank_account card customer cvc_update person pii",
  "DELETE /v1/webhook_endpoints/:id": "",
  "GET /v1/webhook_endpoints/:id": "",
  "POST /v1/webhook_endpoints/:id": "description disabled enabled_events metadata url",
  "GET /v1/webhook_endpoints": "ending_before limit starting_after",
  "POST /v1/webhook_endpoints": "api_version connect description enabled_events metadata url",
};

/**
 * Names older API versions took that a later one dropped: the names, the version that dropped them (a request that
 * names an older Stripe-Version may still send them), and the error code Stripe refuses them with from then on, where
 * its changelog names one.
 */
interface Dropped {
  names: string[];
  /** The first version that no longer takes them. */
  since: string;
  code?: string;
  message?: string;
}

/**
 * 2026-09-30.endive, "Removes the payment method types parameter from Payment Intents and Setup Intents": gone from
 * PaymentIntent create, update and confirm and SetupIntent create and update. "Passing `payment_method_types` on this
 * API version returns a 400 error with the code `payment_method_types_no_longer_supported`."
 */
const PAYMENT_METHOD_TYPES: Dropped = {
  names: ["payment_method_types"],
  since: "2026-09-30",
  code: "payment_method_types_no_longer_supported",
  message: "`payment_method_types` is no longer supported on this API version. Use dynamic payment methods, or `allowed_payment_method_types` and `excluded_payment_method_types`, instead.",
};
/** The same release took it from Checkout Session create ("now returns a `400` error"; its changelog names no code). */
const CHECKOUT_PAYMENT_METHOD_TYPES: Dropped = { names: ["payment_method_types"], since: "2026-09-30" };
/** Invoice items: the names older versions used for `pricing` and `unit_amount_decimal`, taken on any version before this fake's own. */
const INVOICE_ITEM_PRICE: Dropped = { names: ["price", "unit_amount"], since: API_VERSION.slice(0, 10) };

const LEGACY: Record<string, Dropped[]> = {
  "POST /v1/payment_intents": [PAYMENT_METHOD_TYPES],
  "POST /v1/payment_intents/:id": [PAYMENT_METHOD_TYPES],
  "POST /v1/payment_intents/:id/confirm": [PAYMENT_METHOD_TYPES],
  "POST /v1/setup_intents": [PAYMENT_METHOD_TYPES],
  "POST /v1/setup_intents/:id": [PAYMENT_METHOD_TYPES],
  "POST /v1/checkout/sessions": [CHECKOUT_PAYMENT_METHOD_TYPES],
  "POST /v1/invoiceitems": [INVOICE_ITEM_PRICE],
  "POST /v1/invoiceitems/:id": [INVOICE_ITEM_PRICE],
};

/** Stripe.js (with a publishable key) also cancels an intent with its client secret. */
const CLIENT_SECRET = new Set(["POST /v1/payment_intents/:id/cancel", "POST /v1/setup_intents/:id/cancel"]);

const sets = new Map<string, Set<string>>();
/** What the route takes on the request's version: today's names, plus the dropped ones that version still had. */
function known(route: string, version: string): Set<string> | null {
  const still = (LEGACY[route] ?? []).filter((d) => version < d.since).flatMap((d) => d.names);
  const key = `${route} ${still.join(",")}`;
  let s = sets.get(key);
  if (!s) {
    const names = KNOWN[route];
    if (names === undefined) return null;
    s = new Set(["expand", ...names.split(" ").filter(Boolean), ...still, ...(CLIENT_SECRET.has(route) ? ["client_secret"] : [])]);
    sets.set(key, s);
  }
  return s;
}

/**
 * Refuse parameters the endpoint does not take. A publishable key is let through: Stripe.js adds fields of its own
 * (`key`, `payment_user_agent`, `time_on_page`, `guid`, ...) that the API description does not list.
 */
export function checkParams(lk: Lk<StripeState>, route: string, p: Rec): void {
  if (lk.keyKind === "public") return;
  const ok = known(route, reqInfo(lk).version.slice(0, 10));
  if (!ok) return;
  const unknown = Object.keys(p).filter((k) => !ok.has(k));
  if (!unknown.length) return;
  // A name Stripe took away with an error code of its own says so, rather than "unknown parameter".
  const dropped = (LEGACY[route] ?? []).find((d) => d.code && d.names.includes(unknown[0]!));
  if (dropped) fail(400, "invalid_request_error", dropped.message ?? `Received unknown parameter: ${unknown[0]}`, { code: dropped.code, param: unknown[0] });
  const message = unknown.length === 1 ? `Received unknown parameter: ${unknown[0]}` : `Received unknown parameters: ${unknown.join(", ")}`;
  fail(400, "invalid_request_error", message, { code: "parameter_unknown", param: unknown[0] });
}
