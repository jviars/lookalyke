# Third-party notices

Lookalyke uses the following open-source projects. Their licenses and notices are reproduced or linked here.
The distributed dashboard includes bundled dependency notices in `dist/dashboard/THIRD_PARTY_LICENSES.md` and
the Instrument Sans and IBM Plex Mono font licenses in `dist/dashboard/licenses/`.

## emulate (vercel-labs/emulate), Apache-2.0

`@emulators/core`, `@emulators/ai`, `@emulators/google`, `@emulators/github`, `@emulators/linear`, `@emulators/clerk`,
`@emulators/resend`, `@emulators/vercel`, `@emulators/aws`, `@emulators/slack`, `@emulators/microsoft`,
`@emulators/apple`, `@emulators/okta` and `@emulators/mongoatlas` are used as dependencies, version 0.15.0. Gemini's generateContent and
OpenAI's images and audio are emulate's too, through `@emulators/ai`. (Stripe and Twilio are built natively in this
repository: emulate's plugins lack too much of what those two need, checked again at 0.15.0. Its Stripe has no
subscriptions, invoices, refunds, test cards or idempotency; its Twilio has no Lookups, magic test numbers, opt-outs or
delivery failures. Their behavior is checked against the vendors' own API descriptions.) No emulate source is copied into this repository. `src/emulate-adapter.ts` mounts their
published plugins per sandbox. https://github.com/vercel-labs/emulate

Copyright Vercel, Inc. Licensed under the Apache License, Version 2.0.

## Others (MIT unless stated)

Hono, @hono/node-server, better-sqlite3, @simplewebauthn/server, graphql (graphql-js), jose (through emulate's plugins), Radix UI, Motion, Phosphor Icons (MIT),
@noble/ed25519 and @noble/hashes (MIT, Paul Miller; the dashboard works out the Discord app's Ed25519 public key with them),
Simple Icons (CC0-1.0), Fontsource packages with Instrument Sans and IBM Plex Mono (SIL Open Font License 1.1).

The vendors' own SDKs (Stripe, Twilio, Resend, Mailgun, Square, PayPal, Cloudflare, fal, Lob, OpenAI, Anthropic, Google,
Octokit, Clerk, Linear, Vercel, Svix, AWS, Slack, Okta, Microsoft's MSAL, the Discord libraries @discordjs/rest, @discordjs/core
(Apache-2.0), discord-api-types and discord-interactions (MIT)) and the OpenID client library openid-client
are development dependencies, used only by the tests to check that the fakes accept
what the real libraries send. They are not shipped.
