# Changelog

## 0.2.33 (December 12, 2026)

- **Stripe Connect transfers.** A platform can now pay the businesses it works with: `POST /v1/accounts` makes a
  Standard, Express or Custom connected account, ready at once (every capability it asks for is active, with no
  onboarding to finish), and `GET`, update, list and delete work on it. `POST /v1/account_links` answers with a link
  that goes straight to your `return_url`.
- `POST /v1/transfers` sends money from the platform's balance to a connected account, in Stripe's shape and with its
  refusals: an unknown destination, a destination without the transfers capability, an uncaptured charge as
  `source_transaction`, more than is left on that charge, or more than the available balance without one. A transfer
  tied to a charge may use that charge's money before it is available, as on Stripe. Idempotency keys work as for
  every other call.
- `POST /v1/transfers/:id/reversals` takes some or all of a transfer back; reversals can be listed, read and given
  metadata, and the transfer shows `amount_reversed`, `reversed` and its reversals. New events: `transfer.created`,
  `transfer.updated`, `transfer.reversed` and `account.updated`. Transfers show in Stripe's **Saved data**.
- A payment made with `capture_method: manual` now reads as a hold in Activity ("Hold $61.00", "Put a $61.00 hold
  on card ending 4242 ... to capture later") instead of a charge, since no money moves until it is captured.
- Still not covered: destination charges, application fees, requests made on a connected account with
  `Stripe-Account`, and Accounts v2 (`/v2/core/accounts`).

## 0.2.32 (December 6, 2026)

- **API keys** for scripts and AI agents. In the dashboard, **API keys** (in the sidebar, and linked from Setup) makes
  a key (`lk_api_...`) for one sandbox or for all of them. It is shown once, with the address and a line to paste into
  an agent; only its SHA-256 is kept. Send it as `Authorization: Bearer lk_api_...` to drive a copy that requires
  sign-in with no browser and no admin token. Revoking it stops it at once; it also goes with its sandbox, and with
  the person who made it when they are removed.
- What a key may do is an allowlist, and every other route says 403. A key for one sandbox drives testing there
  (Connect, apps, settings, triggers, the customer's phone and the inbox, Break things, starting data and reset,
  Activity, its webhook addresses) and is refused any other sandbox. A key for all sandboxes may also list and make
  sandboxes. No key can delete, rename or re-key a sandbox, or touch people, invites, accounts, API keys, saved starting
  data or the allowed webhook hosts. The full list is in [API.md](packages/server/API.md#api-keys).
- Saved starting data is a copy of a sandbox's records, so a key for one sandbox lists and loads the built-in sets
  and what was saved from its own sandbox, and nothing saved from another.
- An open live stream (`/_lookalyke/events`) ends when its API key is revoked, and when its sign-in ends (signing
  out, or the person being removed), instead of going on delivering until the connection drops.
- `GET /_lookalyke/api/agent` answers with a short Markdown guide written for an AI agent: the sandbox, the `.env` lines
  for the apps that are on, and curl and CLI lines for each thing it can do. The tests run its curl lines.
- `GET /_lookalyke/api/apps` lists every app (path, on or off, parts, triggers), and `GET /_lookalyke/api/apps/:id` adds
  the app's notes on where it differs from the real service and the webhook events it sends.
- The command line takes an API key with `--token`, or from `LOOKALYKE_API_KEY` (before `LOOKALYKE_ADMIN_TOKEN`). With a
  key for one sandbox it acts on that sandbox, and a `LOOKALYKE_SANDBOX` left in the environment no longer gets in the
  way. `lookalyke status` says which key was accepted.
- `lk_api_` and `lk_admin_` values are masked in the request log, like the sandbox's secret key.
- **Discord**, the 28th app (category Social). A bot's REST API v10 at `<address>/discord/api/v10` (and v9, and
  unversioned): the bot user and application, the Maple Ridge Roofing server with its channels, members and roles,
  messages with embeds, buttons, select menus, replies, mentions and file attachments, reactions, pins, threads, DMs,
  typing, slash commands (with bulk overwrite) and webhooks. The sandbox's key is the bot token
  (`Authorization: Bot <key>`). Errors are Discord's `{ message, code }`, with 50035 `Invalid Form Body` naming the
  field; ids are real snowflakes; answers carry rate-limit headers. Checked with @discordjs/rest and @discordjs/core,
  and against Discord's OpenAPI description (210 answers, no unexplained difference).
- Discord interactions over HTTP: set Webhooks go to to your Interactions Endpoint URL and the triggers send slash
  commands, button clicks and menu picks, modal submissions and autocomplete, signed with Ed25519 like Discord's (they
  pass discord-interactions' `verifyKey` with the public key in Connect). Your app's answer, in the HTTP response or
  through the callback endpoint, is applied: a message, a deferral with followups and edits of the original
  response, an updated message, a modal, autocomplete choices. An app that answers 202 and then calls the callback
  endpoint has the rest of the 3 seconds to do it. No answer within 3 seconds is Discord's "This interaction failed". The trigger **Discord verifies your Interactions Endpoint URL** sends a PING and a badly
  signed PING and says whether Discord would accept the URL.
- Discord OAuth2: sign in (authorization code with PKCE, refresh, revoke, client credentials) and adding the bot to a
  server from our own card, with `APPLICATION_AUTHORIZED` sent to the Webhook Events URL an app sets.
- Discord refuses what Discord refuses: a message that is only whitespace, an edit that would leave a message
  empty (the message is left as it was), an embed with nothing to show, a malformed or non-http URL in an embed or
  link button, a color out of range, a `tts` that isn't a boolean, an attachment entry with no file behind it, a
  cursor or bulk-delete id that isn't a snowflake, and autocomplete choices without a name and value. On someone
  else's message the bot can only hide or show the embeds (`flags`, with Manage Messages). A webhook the app made
  always sends its components; another webhook needs `?with_components=true` and can't send buttons or menus.
  Moving a webhook needs Manage Webhooks in the channel it goes to.
- Connect for Discord shows the application ID, bot token, the application's public key (64 hex, made from the
  sandbox's Discord signing secret; the dashboard computes it with @noble/ed25519), client secret, server ID and the
  server's incoming webhook URL.

## 0.2.31 (December 6, 2026)

- An app you add in code through [`extraApps`](docs/writing-an-app.md) now shows in the dashboard like a built-in one:
  a card on the Apps page under its category, an entry in the sidebar, and its own page with Requests, Webhooks,
  Saved data, How it behaves, its triggers and Connect. Before, only its requests showed, on Activity. An app
  definition can carry a `summary`, the line under its name on the Apps page.
- The Apps page no longer has an **Add from GitHub** button. It opened a form that installed nothing.
- Zoho Books, Meta, Lob and Linear are no longer labelled **Community**. They are built in like the other 23, so the
  label, the Community tab, the note under the list and the warning before turning one on are gone. In the API and in
  `lookalyke apps`, `community` is now true only for an app added through `extraApps`.
- On phone-width screens, the knob of every on/off switch sat above its track. It sits inside it again.

## 0.2.3 (December 6, 2026)

- The dashboard's logos match what each company uses today. Stripe, PayPal, Mailgun, Okta, Zoho Books and Google
  (with Gmail, Calendar, Drive, Gemini and Maps) had marks those companies have since replaced, and MongoDB's green is
  the current one. Linear's mark follows the light or dark theme instead of a fixed purple.
- The README no longer says a service's **How it behaves** tab lists what its fake supports. That tab holds the Break
  things settings; the **Requests** tab shows what your app asked for.
- Each service's page on [lookalyke.dev](https://lookalyke.dev/docs/services/) lists every call its emulator answers,
  read from the emulator's code (`pnpm --filter lookalyke calls` prints the list).

## 0.2.2 (December 6, 2026)

- Twilio's `DateSent`, `DateSent<` and `DateSent>` filters on the Messages list work by GMT day, as Twilio's API
  describes them. Twilio's SDKs send a `Date` with its time of day (`2026-12-06T14:03:09Z`), and before, that matched
  only texts sent in that one second.
- The dashboard's app cards no longer show an endpoint count. The counts were typed by hand and fell well short of what
  each fake answers (Stripe said 38).

## 0.2.1 (December 6, 2026)

Fixes from a release audit of 0.2.0. Changes an app can notice:

- **Tokens an app issues are now signed** with the sandbox's secret key (`lkt_<sandbox>_<random><mac>`). Before, any
  string shaped like `lkt_main_...` was taken as the sandbox's secret key by every app that falls back to issued
  tokens (Stripe, Square, Mailgun, Lob, Linear, Quo, OpenAI, Anthropic, Cloudflare). Tokens issued by an earlier
  version, or before a key rotation, stop working: sign in again or ask for a new one.
- Request bodies stop being read at 25 MB, before Lookalyke holds them in memory (a 300 MB upload with no key grew the
  server by over 1 GB). The answer is a 413 in the service's own error format.
- `LOOKALYKE_KEEP_DAYS` now does what it says: older requests and webhook deliveries are deleted at start and every
  hour, along with ended sign-in sessions and unused invites that have run out.
- Webhook address checks need a whole IP address: `127.attacker.example` or `10.attacker.example` is no longer taken
  for this machine or a private network (server, `lookalyke listen` and the dashboard).
- Apple's private key in Connect's `.env` lines (and `lookalyke env apple`) is one double-quoted line with `\n`, which
  dotenv and Node's `--env-file` read back as the whole key. Before, it spread over several bare lines and a `.env`
  reader kept only `-----BEGIN PRIVATE KEY-----`.
- Vercel's `GET /v6|v7/deployments` items carry `id`, `ownerId` and `team`, which Vercel's description now requires.
- Behind a proxy, sign-in tries are counted by the address the proxy names, so one person's failed tries no longer
  lock everyone out of signing in.
- A dashboard address with a broken `%` escape answers 404 instead of 500, and only files inside the dashboard folder
  are served.
- The dashboard shows the server's version (it said v0.1), and its GitHub and docs links go to the repository. Webhook
  and Okta hook requests send `Lookalyke/<version>` as their user agent. The npm package lists its repository.

## 0.2.0 (November 27, 2026)

**Six new fakes, built on emulate 0.15.0's plugins** (27 apps in all), each with its sign-in pages, webhooks, Activity
sentences, Saved data, seed data and triggers added in Lookalyke, and their shapes checked against each vendor's current
documentation:

- **AWS** (`/aws`): S3, SQS, STS, IAM, KMS and Cognito (user pools, hosted UI, identity pools). Requests are checked
  with real Signature V4 (headers, presigned URLs, presigned POST policies, signed chunks), with the sandbox's public key
  as the access key ID and its secret key as the secret access key. One `AWS_ENDPOINT_URL` serves every client. Also:
  aws-chunked uploads and checksums, a per-sandbox account ID and Cognito IDs, temporary keys that sign, SQS batches
  and long polling. Not covered: S3 multipart, versioning and policies; SQS FIFO; KMS data keys; Cognito SRP and MFA.
- **Slack** (`/slack`): the Web API, Events API and interactivity through the webhook engine (signed with
  `X-Slack-Signature`, retries with `X-Slack-Retry-Num`), incoming webhooks, slash commands, OAuth v2 install, and Sign
  in with Slack. `files.upload` (retired by Slack on November 12, 2025) answers `method_deprecated`.
- **Microsoft** (`/microsoft`): Entra ID v2.0 sign-in for every tenant form (`common`, `organizations`, `consumers`, a
  tenant ID or domain), MSAL, client credentials, AADSTS errors, and Graph's `/me` and `/users`.
- **Apple** (`/apple`): Sign in with Apple with ES256 client secrets signed with the sandbox's `.p8` key, `form_post`,
  the first-sign-in `user` object, Hide My Email, and server-to-server notifications as triggers.
- **Okta** (`/okta`): users, groups and apps over `SSWS` or OAuth-scoped tokens, Sign in with Okta on the org and
  default servers (PKCE, refresh with `offline_access`, `private_key_jwt`), `limit`/`after` paging and search, and Event
  Hooks with their verification step.
- **MongoDB Atlas** (`/mongodb-atlas`): the Administration API v2 with HTTP Digest and service accounts, dated
  `Accept` versions, organizations, projects, clusters and database users in Atlas's shapes, and alert webhooks with
  `X-MMS-Signature`. The Data API, which MongoDB retired on September 30, 2025, still answers and says it is retired.

Shared changes: two new key extractors (`aws-sigv4`, `digest-user`); Basic credentials are also tried form-decoded
(openid-client and Auth.js send `lk%5Fsecret%5F...`); an app can read what your app answered a webhook
(`deliveryStatus(id).responseBody`); a browser form upload's text fields reach `open.sandboxId`. The dashboard has a
"Storage and data" category.

An audit of all 21 fakes against each service's current documentation (November 27, 2026). Changes an app can notice:

- **Built on emulate 0.15.0** (was 0.14.0). Gemini's `generateContent` is now emulate's own implementation instead of
  a translation layer here, and OpenAI images (`/v1/images/generations`, `/edits`) and audio (`/v1/audio/speech`,
  `/transcriptions`, `/translations`) are answered by it. `@linear/sdk` 104 is what the Linear tests use.
- **ABC Supply follows ABC's public API docs** (apidocs.abcsupply.com), which replaces several shapes that had been
  modelled or taken from Crewtavo's client. Orders are placed as a list and answered `202` with confirmation numbers;
  order status names are ABC's (`Requested`, `Scheduled`, `Delivered`, `Canceled`, `In Progress`, `Picked Up`);
  `ORDER_UPDATE` webhooks are registered at `/api/notification/v2/webhooks` and carry their secret in `Authorization`;
  tokens last 30 minutes; the authorization code flow and refresh tokens work. Items no longer carry `uom`,
  `unitPrice`, `available` or `branchAvailability` (prices come from the Pricing API, stock from
  `/api/product/v1/availability/items/{itemNumber}/branches`), `familyItems[].color` is a string, unit roles are lower
  case, the bundle and carton codes are `BD` and `CT`, and pricing requires `shipToNumber` and `purpose`. The update and
  cancel routes the fake had invented are gone.
- **QuickBooks webhooks use Intuit's CloudEvents format** by default (an array of `qbo.<entity>.<event>.v1` events).
  The `legacyWebhooks` setting brings back `eventNotifications`. A payment is voided with
  `?operation=update&include=void`; voiding an invoice un-applies its payments; query faults use Intuit's codes
  (4000, 4001, 1040); `Id` filters take only `=` and `IN`; the OAuth discovery document and refresh-token expiry
  follow Intuit's.
- **Linear works with the official SDK's typed calls**: fields, arguments and filters this fake does not have are left
  out of a query (and named in Activity) instead of failing the whole request. A retried or re-sent webhook carries a
  fresh `webhookTimestamp`, so `LinearWebhookClient` accepts it. Token revocation, PKCE refresh and token errors follow
  Linear's.
- **Clerk** session tokens verify with `@clerk/backend` (`verifyToken`, `authenticateRequest`) and carry version 2
  claims; every `*_at` is in milliseconds; organization metadata, bulk invitations and user-list filters work. Connect
  no longer offers the sandbox's public key as a publishable key (it never was one) and names the variable the SDK
  reads, `CLERK_WEBHOOK_SIGNING_SECRET`.
- **GitHub** treats pull requests as issues, pings a new hook, fills push commits, answers `/versions` as GitHub does
  today and refuses an `X-GitHub-Api-Version` it doesn't know.
- **Cloudflare** DNS records no longer carry `zone_id`, `zone_name` or `locked` (removed by Cloudflare in 2024), and a
  record's type can't be changed in place (ended June 30, 2026).
- **Meta** answers Graph API v21.0 through v27.0 as themselves, an expired or missing version as v21.0, and a version
  that doesn't exist with a 400, as graph.facebook.com does. Instagram carousels and stories publish as Meta documents
  them; posts can be scheduled up to 75 days ahead; publishing and token errors use Meta's codes.
- **Google** userinfo answers each API version's own names (`id` and `verified_email` on v1 and v2, `sub` and
  `email_verified` on OpenID Connect), `locale` is gone as at Google, and the sign-in redirect carries `iss`.
- **Stripe** knows every card and `pm_card_…`/`tok_…` name on Stripe's testing page; events are rendered at the account
  or endpoint API version; `payment_method_types` is refused from 2026-09-30 with Stripe's code; search takes both
  metadata quote styles. **Square** keeps a declined payment as `FAILED`, sends its delivery headers, and requires a
  `version` on catalog updates. **PayPal** captures answer the minimal body unless `Prefer: return=representation`,
  replays answer `200`, and reauthorizing makes a new authorization. **Twilio** signs callback URLs without their
  fragment, honours the Calls and number-purchase magic numbers, and answers 21604 for a text with no `To`.
- **Mailgun** answers the Logs API (`POST /v1/analytics/logs`, what `mg.logs.list` calls); a wrong key gets the body
  api.mailgun.net gives for that route. **Quo** takes `contact.note.*` webhook events and `include=businessHours`,
  answers errors as api.quo.com does, and has a `currentWebhooks` setting that sends the sandbox's own address the
  2026-03-30 event (off by default; Quo is retiring the legacy format).
- **OpenAI, Anthropic, Gemini and fal** list today's models (Anthropic's are full `ModelInfo` objects). OpenAI answers
  `/v1/embeddings`. Anthropic accepts `role: "system"` messages, answers the documented `Message` and `usage` fields,
  and refuses `temperature`, `top_p` and `top_k` on `anthropic-version` 2026-10-21 and later. fal's SAM 3 takes at most
  32 masks, which is fal's limit (it took 40); several models follow fal's published input and output schemas.
- **Zoho Books** checks `CREATE` scope on every POST and names token errors as Zoho does. **Lob** letters leave out
  template ids when no template was used. **Resend** leaves out fields that aren't set instead of sending `null`.
  **Vercel** answers match its API description (required fields are there, absent ones are left out).
- Conformance now covers eleven services (Quo and Mailgun were added) and all of them pass with no unexplained
  difference. CI requires the six whose descriptions are pinned to a commit (Stripe, Square, Twilio, Cloudflare, Lob,
  Resend) and audits the other five, whose descriptions are published at addresses that can change.

- `lookalyke listen`: a hosted copy's webhooks for your own machine (`localhost`, private addresses) go to the app on
  your laptop through a connection the listener opens, signatures and bytes unchanged, with no tunnel. Without a
  listener they wait instead of failing. It posts only to this machine unless `--allow-host` says otherwise;
  `--forward-to` sends everything to one address. The dashboard shows a waiting webhook's command to copy, the command
  under "Webhooks go to" in Connect, and "listening" beside the sandbox while one is connected.

- ABC Supply's single item uses ABC's names (`itemDescription`, `supplierName`, `familyName`, `color.name`, `uoms`
  with their role, `familyItems`), price lines carry `status: { code: "OK" }` (or `"Error"` with a message) and echo
  `shipToNumber`, and Connect shows a Client ID and Client secret. Google's `POST /revoke` and `GET /tokeninfo` answer
  an unknown token with Google's own `invalid_token` instead of asking for a key.
- Quo answers its current API (`Quo-Api-Version: 2026-03-30`) next to the legacy v1, on the same account and texts:
  phone numbers and their members, users, sending and listing texts, calls (an empty list), and webhooks made with
  `POST /webhooks` (change, rotate, test, delete). Those webhooks get 2026-03-30 events, including
  `message.undelivered`, signed Standard Webhooks style so `svix` verifies them. Built from Quo's published OpenAPI
  spec for that version.
- OpenAI's `GET /v1/models` lists OpenAI's own model ids, never a Claude model the shared AI engine has seen.
- Anthropic answers `GET /v1/models` and `GET /v1/models/{model_id}` in Anthropic's shape (a 404 for an unknown id).
- QuickBooks revokes at Intuit's `/v2/oauth2/tokens/revoke` (and still `/oauth2/v1/tokens/revoke`).
- Google answers `POST /revoke` (token in the body or query string) and `GET /tokeninfo`, as oauth2.googleapis.com does.
- Meta's `content_publishing_limit` answers `config.quota_total`, and `DELETE /{user-id}/permissions` disconnects the app.
- ABC Supply answers account search, item search, frequent and recent items, and item pictures.

## 0.1.0

The first release of Lookalyke provides 21 stateful service emulators for development and integration tests.

- Run the CLI, dashboard, and API on one local address. Start with a demo, keep data in SQLite, or use an
  in-memory server in tests.
- Use **Connect** for sandbox keys, endpoint URLs, and commands. Inspect request bodies and webhook deliveries
  in **Activity**.
- Exercise retries and failure handling by slowing a service down, returning errors, triggering events, or
  changing how a payment or message behaves.
- Test outgoing messages and email with a simulated customer phone and test inboxes.

Each emulator has its own supported API subset. The app pages describe service-specific differences. The
[conformance report](docs/conformance.md) records coverage and open findings for the nine configured providers.
Community app loading is available through the library's `extraApps` option.
