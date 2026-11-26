/**
 * Square, checked against Square's own OpenAPI description (github.com/square/connect-api-specification, Apache-2.0),
 * pinned to the release the fake answers as.
 */
import type { AppConformance, SpecSource } from "../types.js";

// "Release 2026-11-18": the Square-Version the fake (and square v46) speaks.
const SQUARE_SHA = "674f83e43690f385ef89896309fa9f5d612f312a";

export const squareSpec: SpecSource = {
  name: "square",
  url: `https://raw.githubusercontent.com/square/connect-api-specification/${SQUARE_SHA}/api.json`,
  version: `2026-11-18 (${SQUARE_SHA.slice(0, 12)})`,
  license: "Apache-2.0",
  // The description points at two schemas it never defines (AppFeeAllocation on Payment and PaymentRefund,
  // CurrencyExchange on Payment.buyer_currency_exchange), so nothing that holds a Payment can be compiled. The official
  // SDK built from it types both as `unknown` (square v46 api/types/Payment.d.ts); they are defined the same way here.
  transform: (doc) => {
    const schemas = doc.components.schemas;
    for (const [, name] of JSON.stringify(doc).matchAll(/"#\/components\/schemas\/([^"]+)"/g)) schemas[name!] ??= {};
    return doc;
  },
};

const square: AppConformance = {
  app: "square",
  specs: [{ source: squareSpec }],
  allowed: [
    { op: /\/nope$/, issue: /^unmatched$/, why: "A test asks for a path Square doesn't have, on purpose, to check the NOT_FOUND answer for it." },
    {
      issue: /\/risk_evaluation: missing required field "status"$/,
      why: "Square's RiskEvaluation lists `status` as required but never defines it; the SDK's RiskEvaluation (square v46) and Square's own example have only created_at and risk_level.",
    },
  ],
};

export default square;
