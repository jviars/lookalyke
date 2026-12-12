# API conformance

Lookalyke runs two complementary checks. The server suite tests the behavior of all 28 built-in fakes through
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

Conformance configs cover Cloudflare, Discord, Google, Lob, Mailgun, PayPal, Quo, Resend, Square, Stripe, Twilio, and Vercel.
Each config under `packages/server/test/conformance/apps/` identifies the OpenAPI or discovery documents it uses and
any checks based on the vendor's written reference. The first run downloads public descriptions into the ignored
`test/conformance/.cache` directory. Git-hosted descriptions (Stripe, Square, Twilio, Cloudflare, Lob, Resend, Discord) use
fixed commits. Google's discovery documents and the descriptions Vercel, PayPal, Quo and Mailgun serve beside their
API references are published at addresses whose content can change; each config records the version and the day it
was downloaded. All API requests in the test scenarios go to local servers.

The checker covers traffic exercised by tests and matched by a config. JSON schemas, handwritten error and media
checks, and webhook checks apply where configured. Stripe, Resend, and Twilio have webhook payload checks, and
Google's sign-in answers and Discord's OAuth2 token answers are checked by hand against their OAuth guides. Where a vendor's description
contradicts itself (a pattern its own examples fail, alternatives that overlap, a required list copied from one
example), the config repairs it in a `transform` and says why. The server
and dashboard suites also exercise behavior that response schemas cannot establish, such as retries and sandbox isolation.

## List the calls each fake answers

```bash
pnpm --filter lookalyke calls
```

This prints, as JSON, every call each fake answers. It reads them from the route tables, so the list changes with the
code. A fake built on an emulate plugin can also answer or refuse a call ahead of the plugin, with no route to read;
`EDITS` in `packages/server/test/list-calls.ts` holds those, and needs the same change when such a fake changes. The
website's service pages show this list (its `src/data/calls.json` is a copy of the output).

## Read the report

The command prints results by app and writes `packages/server/test/conformance/.report/summary.json`. CI requires
conformance for the seven apps whose descriptions are pinned to a commit: Stripe, Square, Twilio, Cloudflare, Lob,
Resend, and Discord. It also runs the full audit of all twelve, flags any new finding and uploads the summary for review.

- `✗` identifies a mismatch with the operation, HTTP status, field, and example test.
- `?` identifies an observed route without a matching description. This can indicate missing conformance coverage.
- `~` identifies an allowance with its reason, such as a Lookalyke-hosted payment page.

A failed server test, unexplained finding, or selected app with zero observations makes the command exit nonzero.
Use an allowance only for an intentional emulator behavior or a documented difference between published sources.

## Verification on December 12, 2026

The full run passed all 1,512 server tests. The conformance report recorded the following results for traffic
observed during those tests, with no unexplained difference in any app. Each allowance is listed in the report with
its reason.

| App | Description checked against | Response and webhook observations | Unexplained differences |
| --- | --- | ---: | ---: |
| Cloudflare | api-schemas `904c543` (2026-11-27) | 129 | 0 |
| Discord | discord-api-spec `6542300` (2026-11-24) | 212 | 0 |
| Google | discovery revisions of 2026-11-16 to 11-26; Maps 1.22.5 | 324 | 0 |
| Lob | lob-openapi `3d9baef` (1.22.0) | 124 | 0 |
| Mailgun | documentation.mailgun.com, 3.0.0 | 211 | 0 |
| PayPal | developer.paypal.com: Orders 2.36, Payments 2.12, Webhooks 1.11 | 383 | 0 |
| Quo | cdn.quo.com: 2026-03-30 and v1 | 250 | 0 |
| Resend | resend-openapi `5ac8a5f` (1.5.1) | 248 | 0 |
| Square | connect-api-specification `674f83e` (2026-11-18) | 262 | 0 |
| Stripe | stripe/openapi `0f6d4df` (2026-11-18.endive) | 1,191 | 0 |
| Twilio | twilio-oai `090e165` | 593 | 0 |
| Vercel | openapi.vercel.sh, downloaded 2026-12-05 | 77 | 0 |

The other sixteen fakes (OpenAI, Anthropic, fal, Clerk, GitHub, Linear, QuickBooks, Zoho Books, Meta, ABC Supply, AWS,
Slack, Microsoft, Apple, Okta, MongoDB Atlas) have no conformance config: they are checked by the server suite, through
the vendors' SDKs where one exists. Clerk, GitHub, Zoho and OpenAI publish API descriptions that a config could use.
