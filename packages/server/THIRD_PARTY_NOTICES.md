# Third-party notices

Lookalyke uses the following open-source projects. Their licenses and notices are reproduced or linked here.
The distributed dashboard includes bundled dependency notices in `dist/dashboard/THIRD_PARTY_LICENSES.md` and
the Instrument Sans and IBM Plex Mono font licenses in `dist/dashboard/licenses/`.

## emulate (vercel-labs/emulate), Apache-2.0

`@emulators/core`, `@emulators/ai`, `@emulators/google`, `@emulators/github`, `@emulators/linear`, `@emulators/clerk`,
`@emulators/resend` and `@emulators/vercel` are used as dependencies, version 0.14.0. (Stripe and Twilio are built
natively in this repository: emulate's plugins lack too much of what those two need. Their SDKs' behavior was checked
against the vendors' public API documentation.) No emulate source is copied into this repository. `src/emulate-adapter.ts` mounts their
published plugins per sandbox. https://github.com/vercel-labs/emulate

Copyright Vercel, Inc. Licensed under the Apache License, Version 2.0.

## Others (MIT unless stated)

Hono, @hono/node-server, better-sqlite3, @simplewebauthn/server, Radix UI, Motion, Phosphor Icons (MIT),
Simple Icons (CC0-1.0), Fontsource packages with Instrument Sans and IBM Plex Mono (SIL Open Font License 1.1).

The vendors' own SDKs (Stripe, Twilio, Resend, Mailgun, Square, PayPal, Cloudflare, fal, Lob, OpenAI, Anthropic, Google,
Octokit, Clerk, Linear, Vercel, Svix) are development dependencies, used only by the tests to check that the fakes accept
what the real libraries send. They are not shipped.
