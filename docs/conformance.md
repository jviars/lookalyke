# API conformance

Lookalyke runs two complementary checks. The server suite tests the behavior of all 21 built-in fakes through
their local HTTP endpoints, using vendor SDKs where available. The conformance suite observes the same tests
and compares selected responses and webhook payloads with published API descriptions.

## Run the checks

```bash
pnpm --filter lookalyke test
pnpm --filter lookalyke conformance
pnpm --filter lookalyke conformance --app stripe,square,twilio
pnpm --filter lookalyke conformance --app stripe --verbose test/apps/stripe.test.ts
pnpm test:e2e
```

Conformance configs cover Cloudflare, Google, Lob, PayPal, Resend, Square, Stripe, Twilio, and Vercel. Each config
under `packages/server/test/conformance/apps/` identifies the OpenAPI or discovery documents it uses and any checks
based on the vendor's written reference. The first run downloads public descriptions into the ignored
`test/conformance/.cache` directory. Git-hosted descriptions use fixed commits. Google discovery URLs and Vercel's
OpenAPI URL are mutable. All API requests in the test scenarios go to local servers.

The checker covers traffic exercised by tests and matched by a config. JSON schemas, handwritten error and media
checks, and webhook checks apply where configured. Stripe, Resend, and Twilio have webhook payload checks. The server
and dashboard suites also exercise behavior that response schemas cannot establish, such as retries and sandbox isolation.

## Read the report

The command prints results by app and writes `packages/server/test/conformance/.report/summary.json`. For v0.1,
CI requires Stripe, Square, and Twilio conformance. It also runs the full audit, flags open findings and uploads
the summary for review.

- `✗` identifies a mismatch with the operation, HTTP status, field, and example test.
- `?` identifies an observed route without a matching description. This can indicate missing conformance coverage.
- `~` identifies an allowance with its reason, such as a Lookalyke-hosted payment page.

A failed server test, unexplained finding, or selected app with zero observations makes the command exit nonzero.
Use an allowance only for an intentional emulator behavior or a documented difference between published sources.

## Verification on November 26, 2026

The full run passed all 1,083 server tests. The conformance report recorded the following results for traffic
observed during those tests. Counts describe distinct findings in the report. Multiple findings can describe
different fields of one response or gaps in the published description.

| App | Response and webhook observations | Schema or documented behavior findings | Routes without a matching description |
| --- | ---: | ---: | ---: |
| Cloudflare | 124 | 13 | 0 |
| Google | 311 | 6 | 9 |
| Lob | 124 | 57 | 1 |
| PayPal | 348 | 0 | 1 |
| Resend | 248 | 11 | 2 |
| Square | 244 | 0 | 0 |
| Stripe | 884 | 0 | 0 |
| Twilio | 536 | 0 | 0 |
| Vercel | 77 | 64 | 2 |

The remaining 166 findings include Lob mail resource shapes, Vercel project and deployment metadata,
and Google OAuth and Routes coverage. The full conformance command exits nonzero while these are open.
