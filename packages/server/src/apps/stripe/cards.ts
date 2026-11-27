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
  /** A co-branded card's networks (`card.networks.available`). */
  networks?: string[];
  /** "If you provide a CVC number, the CVC check fails": the card still works, its `cvc_check` says fail. */
  cvcCheckFails?: boolean;
}

/**
 * The numbers from Stripe's testing page (docs.stripe.com/testing), as of November 2026: every card number on it is
 * here. What a number does is what that page says the charge does. The things it says happen around or after the
 * charge are not acted out: Radar's risk levels and rules (the "highest risk", "elevated risk" and address-check cards
 * are ordinary cards here), disputes and early fraud warnings, refunds that settle later, and 3D Secure, captcha and
 * PIN prompts (a card that asks for one goes straight through, or straight to the decline the page gives it).
 */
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

  // More brands. (BCcard and DinaCard run on Discover's network; the brand Stripe reports for that number is not on the page.)
  "6011981111111113": { brand: "discover", funding: "debit", outcome: "ok" },
  "6555900000604105": { brand: "discover", funding: "credit", outcome: "ok" },
  "6200000000000047": { brand: "unionpay", funding: "debit", outcome: "ok" },
  "6205500000000000004": { brand: "unionpay", funding: "credit", outcome: "ok" },
  // Co-branded: Cartes Bancaires (France) and eftpos (Australia), with Visa or Mastercard.
  "4000002500001001": { brand: "visa", funding: "credit", outcome: "ok", country: "FR", networks: ["cartes_bancaires", "visa"] },
  "5555552500001001": { brand: "mastercard", funding: "credit", outcome: "ok", country: "FR", networks: ["cartes_bancaires", "mastercard"] },
  "4000050360000001": { brand: "visa", funding: "debit", outcome: "ok", country: "AU", networks: ["eftpos_au", "visa"] },
  "5555050360000080": { brand: "mastercard", funding: "debit", outcome: "ok", country: "AU", networks: ["eftpos_au", "mastercard"] },
  // HSA and FSA cards.
  "4000051230000072": { brand: "visa", funding: "debit", outcome: "ok" },
  "5200828282828897": { brand: "mastercard", funding: "debit", outcome: "ok" },
  // Funds go straight to the available balance (as every charge's do here).
  "4000003720000278": { brand: "visa", funding: "credit", outcome: "ok" },
  // Fraud prevention: the charge works unless a Radar rule of yours blocks it (Radar is not acted out).
  "4000000000004954": { brand: "visa", funding: "credit", outcome: "ok" },
  "4000000000009235": { brand: "visa", funding: "credit", outcome: "ok" },
  "4000008400000407": { brand: "visa", funding: "credit", outcome: "ok" },
  "4000008400000159": { brand: "visa", funding: "credit", outcome: "ok" },
  "4000008400001017": { brand: "visa", funding: "credit", outcome: "ok" },
  "4001858821843804": { brand: "visa", funding: "credit", outcome: "ok" },
  "4000008405600003": { brand: "visa", funding: "credit", outcome: "ok" },
  "4000000000000101": { brand: "visa", funding: "credit", outcome: "ok", cvcCheckFails: true },
  "4000058400307872": { brand: "visa", funding: "debit", outcome: "ok", cvcCheckFails: true },
  "4000000000000036": { brand: "visa", funding: "credit", outcome: "ok" },
  "4000058400306072": { brand: "visa", funding: "debit", outcome: "ok" },
  "4000000000000028": { brand: "visa", funding: "credit", outcome: "ok" },
  "4000000000000010": { brand: "visa", funding: "credit", outcome: "ok" },
  "4000000000000044": { brand: "visa", funding: "credit", outcome: "ok" },
  // Disputes, early fraud warnings and dispute prevention: "charge succeeds, only to be disputed" (no dispute is made here).
  "4061219946393810": { brand: "visa", funding: "credit", outcome: "ok" },
  "4000000000000259": { brand: "visa", funding: "credit", outcome: "ok" },
  "6026507838377928": { brand: "discover", funding: "credit", outcome: "ok" },
  "4000000000002685": { brand: "visa", funding: "credit", outcome: "ok" },
  "4000000000001976": { brand: "visa", funding: "credit", outcome: "ok" },
  "4000000000005423": { brand: "visa", funding: "credit", outcome: "ok" },
  "4000000404000079": { brand: "visa", funding: "credit", outcome: "ok" },
  "4000000404000038": { brand: "visa", funding: "credit", outcome: "ok" },
  "4000008400000779": { brand: "visa", funding: "credit", outcome: "ok" },
  "5105008400000002": { brand: "mastercard", funding: "credit", outcome: "ok" },
  "4000000001000043": { brand: "visa", funding: "credit", outcome: "ok" },
  "4000008400000795": { brand: "visa", funding: "credit", outcome: "ok" },
  "4000000404004816": { brand: "visa", funding: "credit", outcome: "ok" },
  "4000000404005649": { brand: "visa", funding: "credit", outcome: "ok" },
  "5105000300000018": { brand: "mastercard", funding: "credit", outcome: "ok" },
  // Refunds that settle later on Stripe (a refund here succeeds at once).
  "4000000000007726": { brand: "visa", funding: "credit", outcome: "ok" },
  "4000000000005126": { brand: "visa", funding: "credit", outcome: "ok" },
  // 3D Secure: the cards that end well once authenticated go straight through; the three the page declines "even after
  // being successfully authenticated" are declined with the code it gives.
  "4000002760003184": { brand: "visa", funding: "credit", outcome: "ok" },
  "4000003800000446": { brand: "visa", funding: "credit", outcome: "ok" },
  "4000008260003178": { brand: "visa", funding: "credit", outcome: "insufficient_funds" },
  "4000008400000027": { brand: "visa", funding: "credit", outcome: "ok" },
  "4000008400001629": { brand: "visa", funding: "credit", outcome: "generic_decline" },
  "4000008400001280": { brand: "visa", funding: "credit", outcome: "generic_decline" },
  "4000000000003055": { brand: "visa", funding: "credit", outcome: "ok" },
  "4000000000003097": { brand: "visa", funding: "credit", outcome: "ok" },
  "4000000032200000": { brand: "visa", funding: "credit", outcome: "ok" },
  "4000582600000094": { brand: "visa", funding: "credit", outcome: "ok" },
  "4000582600000045": { brand: "visa", funding: "credit", outcome: "ok" },
  "4000582600000102": { brand: "visa", funding: "credit", outcome: "ok" },
  "4000582600000110": { brand: "visa", funding: "credit", outcome: "ok" },
  // Captcha challenge, and in-person PIN cards.
  "4000000000001208": { brand: "visa", funding: "credit", outcome: "ok" },
  "4000000000003725": { brand: "visa", funding: "credit", outcome: "ok" },
  "4001007020000002": { brand: "visa", funding: "credit", outcome: "ok" },
  "4000008260000075": { brand: "visa", funding: "credit", outcome: "ok" },
  "4001000360000005": { brand: "visa", funding: "credit", outcome: "ok" },
  "4000002760000008": { brand: "visa", funding: "credit", outcome: "ok" },
};

/** "Simulate a payment by country": [number, country, brand (Visa unless said), funding (credit unless said)]. All succeed. */
const COUNTRY_CARDS: Array<[string, string, string?, ("credit" | "debit")?]> = [
  ["4242424242424242", "US"], ["4000000320000021", "AR"], ["4000000760000002", "BR"], ["4000001240000000", "CA"], ["4000001520000001", "CL"],
  // (Carnet, the second Mexican card, is not one of the brands the API names: it is left as "unknown".)
  ["4000001700000003", "CO"], ["4000001880000005", "CR"], ["4000002180000000", "EC"], ["4000004840008001", "MX"], ["5062210000000009", "MX", "unknown"],
  ["4000005910000000", "PA"], ["4000006000000066", "PY"], ["4000006040000068", "PE"], ["4000008580000003", "UY"], ["4000007840000001", "AE"],
  ["5200007840000022", "AE", "mastercard"], ["4000000400000008", "AT"], ["4000000560000004", "BE"], ["4000001000000000", "BG"],
  ["4000001120000005", "BY"], ["4000001910000009", "HR"], ["4000001960000008", "CY"], ["4000002030000002", "CZ"], ["4000002080000001", "DK"],
  ["4000002330000009", "EE"], ["4000002460000001", "FI"], ["4000002500000003", "FR"], ["4000002760000016", "DE"], ["4000002920000005", "GI"],
  ["4000003000000030", "GR"], ["4000003480000005", "HU"], ["4000003720000005", "IE"], ["4000003800000008", "IT"], ["4000004280000005", "LV"],
  ["4000004380000004", "LI"], ["4000004400000000", "LT"], ["4000004420000006", "LU"], ["4000004700000007", "MT"], ["4000005280000002", "NL"],
  ["4000005780000007", "NO"], ["4000006160000005", "PL"], ["4000006200000007", "PT"], ["4000006420000001", "RO"], ["4000006820000007", "SA"],
  ["4000007050000006", "SI"], ["4000007030000001", "SK"], ["4000007240000007", "ES"], ["4000007520000008", "SE"], ["4000007560000009", "CH"],
  ["4000008260000000", "GB"], ["4000058260000005", "GB", "visa", "debit"], ["5555558265554449", "GB", "mastercard"], ["4000000360000006", "AU"],
  ["4000001560000002", "CN"], ["4000003440000004", "HK"], ["4000003560000008", "IN"], ["4000003920000003", "JP"], ["3530111333300000", "JP", "jcb"],
  ["4000004580000002", "MY"], ["4000005540000008", "NZ"], ["4000007020000003", "SG"], ["4000001580000008", "TW"], ["4000007640000003", "TH"],
  ["4000057640000008", "TH", "visa", "debit"],
];
for (const [number, country, brand = "visa", funding = "credit"] of COUNTRY_CARDS) TEST_CARDS[number] ??= { brand, funding, outcome: "ok", country };
// "Ireland-issued (`IE`)", says the testing page of this 3D Secure card.
TEST_CARDS["4000000000003220"]!.country = "IE";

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
  bypassPendingInternational: "4000003720000278",
  // Co-branded, and HSA / FSA.
  visa_cartesBancaires: "4000002500001001",
  mastercard_cartesBancaires: "5555552500001001",
  visa_debit_eftposAuCoBranded: "4000050360000001",
  mastercard_debit_eftposAuCoBranded: "5555050360000080",
  debit_visaFsaProductCode: "4000051230000072",
  debit_visaHsaProductCode: "4000051230000072",
  mastercard_debit_mastercardFsaProductCode: "5200828282828897",
  // 3D Secure (see TEST_CARDS for what each does here). Stripe's page: "Always authenticate" is
  // pm_card_authenticationRequired, and "Authenticate unless set up" is pm_card_authenticationRequiredOnSetup.
  authenticationRequired: "4000002760003184",
  authenticationRequiredOnSetup: "4000002500003155",
  authenticationRequiredSetupForOffSession: "4000003800000446",
  authenticationRequiredChargeDeclinedInsufficientFunds: "4000008260003178",
  threeDSecure2Required: "4000000000003220",
  threeDSecureRequiredChargeDeclined: "4000008400001629",
  threeDSecureRequiredProcessingError: "4000008400001280",
  threeDSecureOptional: "4000000000003055",
  threeDSecureOptionalProcessingError: "4000000000003097",
  amex_threeDSecureNotSupported: "378282246310005",
  // Fraud prevention.
  radarBlock: "4100000000000019",
  riskLevelHighest: "4000000000004954",
  riskLevelElevated: "4000000000009235",
  highFraudDisputeScore: "4000008400000407",
  highEfwScore: "4000008400000159",
  radarDynamicRiskThreshold: "4000008400001017",
  freeTrialAbuseBlock: "4001858821843804",
  adaptive3dsChallenge: "4000008405600003",
  cvcCheckFail: "4000000000000101",
  cvcCheckFailElevatedRisk: "4000058400307872",
  avsZipFail: "4000000000000036",
  avsZipFailElevatedRisk: "4000058400306072",
  avsLine1Fail: "4000000000000028",
  avsFail: "4000000000000010",
  avsUnchecked: "4000000000000044",
  // Disputes, dispute prevention, refunds.
  createDispute: "4000000000000259",
  createDisputeProductNotReceived: "4000000000002685",
  createDisputeInquiry: "4000000000001976",
  createIssuerFraudRecord: "4000000000005423",
  createMultipleDisputes: "4000000404000079",
  createCe3EligibleDispute: "4000000404000038",
  createComplianceDispute: "4000008400000779",
  createMastercardComplianceDispute: "5105008400000002",
  createAutoRepresentmentEligibleDispute: "4000000001000043",
  createRapidDisputeResolutionDispute: "4000000404004816",
  createCe3BlockDispute: "4000000404005649",
  createEthocaAlert: "5105000300000018",
  pendingRefund: "4000000000007726",
  refundFail: "4000000000005126",
  // By country (`pm_card_gb`, `tok_de`, ...): the card numbers of "Simulate a payment by country".
  us: "4242424242424242", ar: "4000000320000021", br: "4000000760000002", ca: "4000001240000000", cl: "4000001520000001", co: "4000001700000003",
  cr: "4000001880000005", ec: "4000002180000000", mx: "4000004840008001", pa: "4000005910000000", py: "4000006000000066", pe: "4000006040000068",
  uy: "4000008580000003", ae: "4000007840000001", ae_mastercard: "5200007840000022", at: "4000000400000008", be: "4000000560000004",
  bg: "4000001000000000", by: "4000001120000005", hr: "4000001910000009", cy: "4000001960000008", cz: "4000002030000002", dk: "4000002080000001",
  ee: "4000002330000009", fi: "4000002460000001", fr: "4000002500000003", de: "4000002760000016", gi: "4000002920000005", gr: "4000003000000030",
  hu: "4000003480000005", ie: "4000003720000005", it: "4000003800000008", lv: "4000004280000005", li: "4000004380000004", lt: "4000004400000000",
  lu: "4000004420000006", mt: "4000004700000007", nl: "4000005280000002", no: "4000005780000007", pl: "4000006160000005", pt: "4000006200000007",
  ro: "4000006420000001", si: "4000007050000006", sk: "4000007030000001", es: "4000007240000007", se: "4000007520000008", ch: "4000007560000009",
  gb: "4000008260000000", gb_debit: "4000058260000005", gb_mastercard: "5555558265554449", au: "4000000360000006", cn: "4000001560000002",
  hk: "4000003440000004", in: "4000003560000008", jp: "4000003920000003", my: "4000004580000002", nz: "4000005540000008",
  sg: "4000007020000003", tw: "4000001580000008", th_credit: "4000007640000003", th_debit: "4000057640000008",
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

/** A two-letter name Stripe's page does not list (`pm_card_zz`, `pm_card_fr_debit`): a Visa from that country, as before. */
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

/** What the number says: brand, last4, funding and what the card does (a number that is not one of Stripe's test cards does not work in test mode). */
export function readNumber(raw: unknown): { number: string; brand: string; last4: string; funding: string; outcome: CardOutcome; attachFails: boolean; country: string; networks?: string[]; cvcCheckFails: boolean } {
  const number = String(raw ?? "").replace(/[\s-]/g, "");
  if (!/^\d{12,19}$/.test(number) || !luhn(number)) return cardErr("Your card number is incorrect.", "incorrect_number", "number");
  const known = TEST_CARDS[number];
  if (known) return { number, brand: known.brand, last4: number.slice(-4), funding: known.funding, outcome: known.outcome, attachFails: !!known.attachFails, country: known.country ?? "US", networks: known.networks, cvcCheckFails: !!known.cvcCheckFails };
  return { number, brand: brandOf(number), last4: number.slice(-4), funding: "credit", outcome: "live_mode_test_card", attachFails: true, country: "US", cvcCheckFails: false };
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
  /** False when the card was made from a number with no CVC: then nothing was checked, and `cvc_check` is null. */
  cvcGiven?: boolean;
  networks?: string[];
  /** Where it came from: a token, so it is used once. */
  fromToken?: string;
}

/**
 * Work out a card from `card[number]...` (or a `card[token]`). "Provide a CVC when you test CVC behavior. Stripe skips
 * the CVC check if you omit it, so the check can't fail" (docs.stripe.com/testing): without a CVC the incorrect-CVC
 * card is an ordinary card, and `cvc_check` is null ("If a CVC was provided, results of the check").
 */
export function cardFrom(lk: Lk<StripeState>, input: CardInput): NewCard {
  if (typeof input.token === "string" && input.token) return cardFromToken(lk, input.token);
  if (input.number === undefined) return bad("Missing required param: card[number].", "card[number]", "parameter_missing");
  const n = readNumber(input.number);
  const e = readExpiry(input.exp_month, input.exp_year, lk.now());
  const cvcGiven = readCvc(input.cvc) !== null;
  const skipped = n.outcome === "incorrect_cvc" && !cvcGiven;
  return { brand: n.brand, last4: n.last4, funding: n.funding, country: n.country, exp_month: e.month, exp_year: e.year, fingerprint: fingerprint(n.number), outcome: skipped ? "ok" : n.outcome, attachFails: skipped ? false : n.attachFails, cvcFails: cvcGiven && (n.outcome === "incorrect_cvc" || n.cvcCheckFails), cvcGiven, networks: n.networks };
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
    return { brand: n.brand, last4: n.last4, funding: test.funding ?? n.funding, country: test.country ?? n.country, exp_month: 12, exp_year: now.getUTCFullYear() + 3, fingerprint: fingerprint(test.number), outcome: n.outcome, attachFails: n.attachFails, cvcFails: n.outcome === "incorrect_cvc" || n.cvcCheckFails, networks: n.networks };
  }
  return noSuch("token", id, "source");
}

export function cardObject(c: NewCard): Rec {
  const names = BRAND_NAMES[c.brand] ?? BRAND_NAMES.unknown!;
  return {
    brand: c.brand,
    checks: { address_line1_check: null, address_postal_code_check: null, cvc_check: c.cvcGiven === false ? null : c.cvcFails ? "fail" : "pass" },
    country: c.country,
    display_brand: names.display,
    exp_month: c.exp_month,
    exp_year: c.exp_year,
    fingerprint: c.fingerprint,
    funding: c.funding,
    generated_from: null,
    last4: c.last4,
    networks: { available: c.networks ?? [c.brand], preferred: null },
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
