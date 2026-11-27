/**
 * What a `source_id` means. Square's sandbox gives test tokens (nonces) that always end the same way; a card saved with
 * `POST /v2/cards` is `ccof:...`. The Square settings can also decide how the NEXT card ends, whatever the token.
 */
import type { Lks } from "./state.js";
import { findCard } from "./state.js";
import { sqError, E, mixedId, type J, type SqError } from "./util.js";

export interface CardInfo {
  card_brand: string;
  last_4: string;
  bin: string;
  card_type: "CREDIT" | "DEBIT";
}

const VISA: CardInfo = { card_brand: "VISA", last_4: "1111", bin: "411111", card_type: "CREDIT" };
const MASTERCARD: CardInfo = { card_brand: "MASTERCARD", last_4: "5100", bin: "510510", card_type: "CREDIT" };
const AMEX: CardInfo = { card_brand: "AMERICAN_EXPRESS", last_4: "0009", bin: "340000", card_type: "CREDIT" };

export type Outcome = "ok" | "declined" | "cvv" | "postal" | "expiration";
export const OUTCOMES: Outcome[] = ["ok", "declined", "cvv", "postal", "expiration"];

/**
 * The errors a card can end with, as Square sends them (PAYMENT_METHOD_ERROR). The CreatePayment reference lists
 * CVV_FAILURE, ADDRESS_VERIFICATION_FAILURE and INVALID_EXPIRATION under "400 Bad request".
 *
 * The declined token is the unconfirmed one. Square's sandbox page says only "cnon:card-nonce-declined: Card declined";
 * the CreatePayment reference has no plain CARD_DECLINED in its error list (its plain decline is GENERIC_DECLINE,
 * also a 400). What the sandbox really answers for this token needs one call to it, so 402 CARD_DECLINED is left as it was.
 */
export function cardError(outcome: Exclude<Outcome, "ok">): SqError {
  switch (outcome) {
    case "declined":
      return sqError(402, "PAYMENT_METHOD_ERROR", "CARD_DECLINED", "Card declined.");
    case "cvv":
      return sqError(400, "PAYMENT_METHOD_ERROR", "CVV_FAILURE", "Card verification code check failed.");
    case "postal":
      return sqError(400, "PAYMENT_METHOD_ERROR", "ADDRESS_VERIFICATION_FAILURE", "Card postal code check failed.");
    case "expiration":
      return sqError(400, "PAYMENT_METHOD_ERROR", "INVALID_EXPIRATION", "Invalid card expiration date.");
  }
}

/** Why a card did not work, in plain words, for Activity. */
export const OUTCOME_WORDS: Record<Exclude<Outcome, "ok">, string> = {
  declined: "was declined",
  cvv: "failed the security-code check",
  postal: "failed the postal-code check",
  expiration: "has an invalid expiration date",
};

export interface Resolved {
  card: CardInfo & { exp_month: number; exp_year: number; fingerprint: string };
  entry: "KEYED" | "ON_FILE";
  /** The saved card (`ccof:`), when the source was one. */
  saved?: J;
  /** Set when the card ended this way because of a setting, not because of the token. */
  fromSetting?: Exclude<Outcome, "ok">;
  /** Set when the token itself always ends this way. */
  failed?: Exclude<Outcome, "ok">;
}

const TEST_NONCES: Record<string, Outcome | "used"> = {
  "cnon:card-nonce-ok": "ok",
  "cnon:card-nonce-declined": "declined",
  "cnon:card-nonce-rejected-cvv": "cvv",
  "cnon:card-nonce-rejected-postalcode": "postal",
  "cnon:card-nonce-rejected-expiration": "expiration",
  "cnon:card-nonce-already-used": "used",
};
const TEST_CARDS_ON_FILE: Record<string, { outcome: Outcome; info: CardInfo }> = {
  "ccof:customer-card-id-ok": { outcome: "ok", info: VISA },
  "ccof:customer-card-id-requires-verification": { outcome: "ok", info: VISA },
  "ccof:customer-card-id-visa-ok": { outcome: "ok", info: VISA },
  "ccof:customer-card-id-mastercard-ok": { outcome: "ok", info: MASTERCARD },
  "ccof:customer-card-id-american-express-ok": { outcome: "ok", info: AMEX },
  "ccof:customer-card-id-declined": { outcome: "declined", info: VISA },
  "ccof:customer-card-id-rejected-postalcode": { outcome: "postal", info: VISA },
  "ccof:customer-card-id-rejected-expiration": { outcome: "expiration", info: VISA },
};

const expiry = (lk: Lks) => ({ exp_month: 12, exp_year: new Date(lk.now()).getUTCFullYear() + 3 });

/**
 * Work out what a source means. Throws Square's error for a token that always fails (or one it does not know). A card
 * that is fine can still be turned into a failure by the "next card" setting, which is then used up.
 */
export function resolveSource(lk: Lks, source: string, opts: { consumeSetting?: boolean; skipSetting?: boolean } = {}): Resolved {
  const consume = opts.consumeSetting !== false;
  const fp = () => `sq-1-${mixedId(43)}`;
  let info: CardInfo | undefined;
  let entry: Resolved["entry"] = "KEYED";
  let saved: J | undefined;
  let outcome: Outcome = "ok";

  if (source in TEST_NONCES) {
    const n = TEST_NONCES[source]!;
    if (n === "used") throw sqError(400, "INVALID_REQUEST_ERROR", "CARD_TOKEN_USED", "Card nonce has already been used.", "source_id");
    info = VISA;
    outcome = n;
  } else if (source in TEST_CARDS_ON_FILE) {
    const t = TEST_CARDS_ON_FILE[source]!;
    info = t.info;
    outcome = t.outcome;
    entry = "ON_FILE";
  } else if (source.startsWith("ccof:")) {
    saved = findCard(lk.state, source);
    if (!saved) throw E.notFound(`Card with id \`${source}\` was not found.`, "source_id");
    if (saved.enabled === false) throw E.bad("The card on file has been disabled.", "source_id");
    info = { card_brand: saved.card_brand, last_4: saved.last_4, bin: saved.bin ?? "411111", card_type: saved.card_type ?? "CREDIT" };
    entry = "ON_FILE";
  } else {
    throw sqError(404, "INVALID_REQUEST_ERROR", "NOT_FOUND", `Source token \`${source.slice(0, 40)}\` was not found. In the sandbox use a test token such as cnon:card-nonce-ok.`, "source_id");
  }

  const exp = saved ? { exp_month: Number(saved.exp_month), exp_year: Number(saved.exp_year) } : expiry(lk);
  const resolved: Resolved = { card: { ...info, ...exp, fingerprint: saved?.fingerprint ?? fp() }, entry, saved };
  if (outcome !== "ok") resolved.failed = outcome;
  else if (!opts.skipSetting) {
    const next = String(lk.settings.nextCard ?? "ok") as Outcome;
    if (next !== "ok" && OUTCOMES.includes(next)) {
      resolved.fromSetting = next;
      if (consume) lk.settings.nextCard = "ok";
    }
  }
  return resolved;
}
