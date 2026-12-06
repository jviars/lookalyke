# Lookalyke dashboard API (contract)

This is the contract between the server (`packages/server/src/api/*`, `src/auth.ts`), the dashboard
(`packages/dashboard/src/data/store.ts`) and the CLI (`packages/server/src/cli.ts`). DTO shapes are the
dashboard's own types in `packages/dashboard/src/data/types.ts` (`ActivityEvent`, `Sandbox`, `Phone`, `Email`,
`SavedCollection`, `SeedInfo`, `Person`, `Invite`, `ApiKey`, `Session`, `ServiceBehavior`). Where this file and those types
disagree, change this file. Everything is JSON. Times are milliseconds since the epoch.

Base path: `/_lookalyke/api`. Live stream: `/_lookalyke/events`. Both answer only to the copy's own host names
(`hostGuard`) and refuse cross-site state-changing requests (`originGuard`); see `src/security.ts`.

## Who is calling

Four kinds of caller, checked by `Auth.resolve(c)` in `src/auth.ts`:

1. **Local**: the server is bound to loopback and sign-in is off (`config.requireSignIn === false`) and the request
   comes from a loopback address to a loopback `Host`, with no `X-Forwarded-For`/`Forwarded`/`X-Real-IP` header (a proxy in
   front would make everyone look local). No credentials needed. The session reads `mode: "local"`.
2. **Account**: a cookie session (`lk_session`, HttpOnly, SameSite=Lax, `Path=/_lookalyke` so it is never sent to the
   fakes or to the user's own app on the same host name, Secure when the public URL is https). Sessions last 30 days
   (sliding: the expiry moves forward, and the cookie is sent again, once an hour of it has been used). Only the token's
   SHA-256 is stored. `mode: "account"`.
3. **Admin token** (CLI, scripts): `Authorization: Bearer lk_admin_<random>`. The token is created on the first
   start and kept in `<dataDir>/admin-token` (mode 0600); `LOOKALYKE_ADMIN_TOKEN` overrides it (at least 16 characters; it
   is not copied into a file). `--memory` keeps it in memory and also writes it to `<os tmp>/lookalyke-<port>.admin-token`
   (0600), removed on stop. `start()` returns it as `RunningServer.adminToken`. An admin-token caller acts as the owner
   but has no person (`session.person === null`, `mode: "admin"`). The token is only read from the `Authorization`
   header, never from a URL.
4. **API key** (scripts, AI agents): `Authorization: Bearer lk_api_<32 base62>`, made in the dashboard (see
   [API keys](#api-keys)). Looked up by its SHA-256; only the hash is kept. `mode: "apikey"`, no person, and
   `session.apiKey = { name, sandbox }` (`sandbox` null for a key for all sandboxes). A key may call only the routes on
   its allowlist; every other route answers 403. Only read from the `Authorization` header, never from a URL. An
   unknown or revoked `lk_api_` key answers `401 { "error": "That API key doesn't work. It may have been revoked. ..." }`.

Everything below needs one of the four except the routes marked **public**. A refused call answers
`401 { "error": "Sign in first." }` (with `"firstRun": true` while no account exists yet).

Errors are `{ "error": "<plain English sentence>" }` with the right status (400 bad input, 401, 403, 404, 409 taken,
413 body over 1 MB, 429 too many sign-in attempts with `Retry-After`). Every API answer carries `Cache-Control: no-store`.

## Which sandbox

Sandbox-scoped routes read the sandbox from the header `x-lookalyke-sandbox: <id>` (or `?sandbox=<id>`). With neither,
it is the person's last chosen sandbox (stored in their prefs, `lastSandbox`), else `main`, else the first one.
Unknown sandbox -> 404.

An API key for one sandbox always acts on that sandbox: naming any other (existing or not) answers
`403 { "error": "This API key is for the sandbox \"main\" only. ..." }`. A key for all sandboxes has no prefs: with no
header it acts on `main`, else the first sandbox.

## Session and sign-in

| Route | Body -> answer |
|---|---|
| **public** `GET /session` | -> `Session` + `{ firstRun, requireSignIn, version, address, publicUrl }`. Never 401: this is how the dashboard learns whether to show sign-in or first-run. `Session` = `{ mode: "local"\|"account"\|"admin"\|"apikey"\|"anonymous", person: Person\|null, hasPassword, passkeys: [{id,label,addedAt}], prefs: { sidebarCollapsed: boolean\|null, lastSandbox?: string }, apiKey?: { name, sandbox: string\|null } }` (`apiKey` only for an API-key caller, whose `prefs` are always the defaults); `person` is `null` unless a person is signed in. `firstRun` is true only for an anonymous caller while no account exists. An anonymous caller gets default `prefs`. Every sign-in route below answers with this same body. |
| **public** `POST /auth/first-run` | `{ name?, email, password }` -> `Session`, sets the cookie. Only while there are zero accounts, else 409. The first account is the owner. Password min 10 chars. `name` may be left out (the sign-in screen only asks for email and password): it becomes the part of the email before the `@`. Emails are lower-cased. |
| **public** `POST /auth/sign-in` | `{ email, password }` -> `Session`. Rate limited (`AttemptLimiter`: 8 per 10 min per ip+email, and 60 per 10 min per ip). Same error and same work (a scrypt hash is computed either way) for an unknown email and a wrong password. Signing in again replaces this browser's old session. |
| **public** `POST /auth/sign-out` | -> `{ ok: true }`, clears the cookie, deletes the session. Never fails, so it also clears a stale cookie. |
| **public** `GET /auth/invite/:token` | -> `{ valid: true, createdBy, expiresAt }` or 404 `{ valid: false, error }`. |
| **public** `POST /auth/invite/:token/accept` | `{ name?, email, password }` -> `Session` (cookie set). Marks the invite used. 404 for a used or expired link, 409 when the email already has an account. |
| **public** `POST /auth/passkey/login/options` | `{ email? }` -> WebAuthn options (SimpleWebAuthn `generateAuthenticationOptions`; discoverable credentials, user verification required). `email` is accepted and ignored: the options are the same for everyone, so they never say which emails have an account. Challenge kept server-side in memory for 5 min, single use, keyed by a `lk_challenge` cookie (`Path=/_lookalyke`). `rpID` is the request's host name without the port; the expected origin is the request's `Origin`. |
| **public** `POST /auth/passkey/login/verify` | `{ response }` -> `Session`. 400 with no (or an old) challenge, 401 when the passkey does not check out. |
| `POST /account/passkeys/options` | -> registration options for the signed-in person. |
| `POST /account/passkeys/verify` | `{ response, label }` -> `{ id, label, addedAt }`. |
| `DELETE /account/passkeys/:id` | -> `{ ok: true }` (own passkeys only, 404 otherwise; 400 when it is the only way to sign in: no password and no other passkey). |
| `PATCH /account` | `{ name?, email? }` -> `Person`. 409 when the email is taken. |
| `POST /account/password` | `{ current?, next }` -> `{ ok: true }`. `current` required when a password exists. Other sessions of the person are signed out. |
| `PATCH /account/prefs` | `{ sidebarCollapsed?: boolean\|null, lastSandbox?: string }` -> prefs (`lastSandbox` must exist, else 404). In local/admin mode prefs are kept in the `meta` table under `local_prefs`. |

`/account/passkeys/*`, `PATCH /account` and `POST /account/password` need a signed-in person: with the admin token or in local
mode they answer 403 ("This needs a signed-in account..."). `PATCH /account/prefs` works for every caller but an API key. A passkey
challenge works once, also when the try failed.

`Person` = `{ id, name, email, owner?: true, lastSeen: string }` where `lastSeen` is a short phrase ("just now",
"5 min ago", "3 hours ago", "yesterday", "3 days ago", "never").

## People and invites (signed-in accounts only; local mode and admin may list but there is no person to remove)

| Route | Answer |
|---|---|
| `GET /people` | `Person[]` |
| `DELETE /people/:id` | `{ ok: true }`. Refuses the owner and yourself (400); 404 for an unknown id. Deletes their sessions, passkeys and the API keys they made. Any signed-in person may remove a non-owner. |
| `GET /invites` | `Invite[]` = `{ id, token, createdBy, expiresAt }` for unused, unexpired ones. The token is shown here (it is the link). Only its hash is stored, so after creation the token is **not recoverable**: `token` is `""` for invites listed later, and the dashboard shows only the ones it created this session. |
| `POST /invites` | -> `Invite` with the token (201). Valid 7 days. `createdBy` is the person's name, "This computer" in local mode, "The command line" with the admin token. |
| `DELETE /invites/:id` | `{ ok: true }` (404 when it is already gone) |

## Bootstrap and the live stream

`GET /bootstrap` returns everything the dashboard needs to draw the first screen for one sandbox:

```ts
{
  session: Session,                       // same as GET /session
  address: string,                        // "127.0.0.1:4100" (host:port people use, no scheme)
  publicUrl: string,                      // "http://127.0.0.1:4100"
  sandboxes: Sandbox[],                   // every sandbox, with keys, webhookSecrets, webhookTargets (for an API key for one sandbox: that one only)
  activeSandbox: string,
  enabled: string[],                      // app ids that are on, in sidebar order: the default ten in their sidebar order, then the others in the order they were turned on
  partsOff: string[],                     // "google:maps"
  behavior: Record<string, ServiceBehavior>,   // keys: "stripe", "google", "google:gemini"
  settings: Record<string, Record<string, unknown>>,   // per app dashboard-controlled settings: settings.stripe.cardOutcome ... (an app that is off shows its defaults)
  seeds: SeedInfo[],
  activeSeed: string,
  webhookHosts: string[],                 // allowed webhook hosts
  connected: { at: number; from: string } | null,   // newest request that came from the user's app
  counts: Record<string, number>,         // requests in the last 24 hours per app id, and "google:gemini" per part (requests only; webhook deliveries are rows in `events`)
  events: ActivityEvent[],                // newest first, 500 max (Activity DTO; see src/activity.ts)
  appsKnown: Array<{ id: string; name: string; path: string; category: string; summary?: string; panel?: "phone" | "inbox"; community: boolean; triggers: Array<{id,label,hint}> }>,   // all 28 apps, and any added through extraApps (the only ones with community: true; the dashboard draws those from category, summary and panel); a hint is read from the app's records, and is "" for an app that is off
  people?: Person[], invites?: Invite[]   // only for account sessions
}
```

`GET /_lookalyke/events?sandbox=<id>` is Server-Sent Events (same auth as the API; `EventSource` sends the cookie; an API
key may open it for its own sandbox, and another sandbox is 403).
Events:

| event | data |
|---|---|
| `hello` | `{ sandbox, at }` once on connect (after a `retry: 3000` line), then a `: ping` comment every 20 s (`LOOKALYKE_SSE_PING_MS` changes it, for tests) |
| `activity` | one `ActivityDto`/`ActivityEvent` (a request or a webhook delivery, new or updated: replace the row with the same `id`) |
| `state` | `{ slices: string[] }` which slices changed. Slices: `apps`, `behavior`, `seeds`, `sandboxes`, `activity` (a clear or a reset), `webhooks` (target, hosts), `app:<id>` (that app's records, phones, inbox, settings changed), `people`, `apikeys` (a key was made or revoked). `sandboxes`, `people`, `apikeys` and the webhook hosts go to every open stream, not just one sandbox's. The dashboard refetches only what it shows. A stream stays connected when its sandbox is renamed. An unknown `?sandbox=` is a 404 and a missing sign-in a 401 (JSON, as for the API). |

## Sandbox-scoped routes

| Route | Body -> answer |
|---|---|
| `GET /activity?limit=500` | `ActivityEvent[]` newest first |
| `DELETE /activity` | -> `{ ok: true, message: "Activity cleared" }` clears this sandbox's log (the dashboard's "Clear") |
| `POST /deliveries/:id/resend` | send one webhook delivery again now -> `{ message }`, the text of the outcome, after waiting up to 10 s: "Your app answered 200" / "Your app answered 500" / "Couldn't reach your app" / "Didn't send it. host:port isn't on the allowed list." / "Still sending. Check Activity in a moment." / the waiting sentence (below, "The webhook relay") when it goes through `lookalyke listen` and none is connected. Always 200 when the delivery is in this sandbox, else 404. |
| `POST /activity/:id/resend` | same for a webhook Activity row (its id is the delivery id); 400 for a request row |
| `GET /apps` | every app, for scripts and agents (the dashboard has its own catalog): `[{ id, name, path, url, category, summary?, on, parts?: [{ id, name, on }], panel?: "phone"\|"inbox", triggers: [{ id, label, hint }] }]` |
| `GET /apps/:id` | one app, as above, plus `events: string[]` (the webhook events it sends) and `notes: string[]` (where the fake differs from the real service) |
| `PUT /apps/:id` | `{ on: boolean }` -> `{ enabled: string[], message }` ("Stripe turned on at /stripe", "Stripe turned off"). Unknown app 404. Turning an app on also clears the "Turn on" ask on requests that were turned away while it was off. |
| `PUT /apps/:id/parts/:part` | `{ on: boolean }` -> `{ partsOff: string[], message }` (`partsOff` is the same list as in bootstrap, across all apps; "Google Maps turned off") |
| `PUT /behavior/:key` | `{ mode?: "normal"\|"slow"\|"errors"\|"down", delaySec?: 0..60, errorStatus?: 400..599 }` (`key` = app or `app:part`; setting an app sets its parts) -> `{ behavior }`, the whole map, as in bootstrap |
| `POST /apps/:id/bring-up` | sets the app (and parts) to Normal and clears the "turned away" rows' attention and action (the folded row stays as history) -> `{ message: "Stripe is answering again" }` |
| `GET /apps/:id/triggers` | `[{ id, label, hint }]` (hint read from the app's real state) |
| `POST /apps/:id/triggers/:trigger` | `{ params?: Record<string,string> }` -> `{ message }` (`Trigger.run`'s message). 404 for an unknown trigger, 409 when the app is off, 400 with the app's own sentence when it cannot run ("There is no open invoice to pay...") |
| `GET /apps/:id/settings` / `PUT /apps/:id/settings` | the app's `lk.settings` object / `{ patch }` -> new settings. Only settings the app has (400 otherwise), of the same kind as their default. Stripe: `cardScope` is `next`\|`every`; `cardOutcome` takes `success`, `declined`, `insufficient_funds`, `expired`, and also the dashboard's `goes-through` and `insufficient` (stored as `success` / `insufficient_funds`). |
| `GET /apps/:id/data` | `SavedCollection[]` (the app's `data` panel; `[]` for an app with none, or one that is off with nothing saved) |
| `GET /apps/:id/phones` | `{ businessNumber, phones: Phone[] }` (apps with a `phone` panel; 404 for the others) |
| `POST /apps/:id/phones` | `{ name?, number }` -> `Phone` (400 "... doesn't look like a phone number") |
| `PATCH /apps/:id/phones/:phoneId` | `{ name?, optedOut?, nextOutcome? }` -> `Phone` |
| `DELETE /apps/:id/phones/:phoneId` | `{ ok: true }` |
| `POST /apps/:id/phones/:phoneId/messages` | `{ text?: string (1,600 at most), attachment?: { name, size } }` -> `PhoneMessage` (customer replies; posts the inbound webhook; 400 with neither) |
| `POST /apps/:id/phones/:phoneId/read` | `{ ok: true }` |
| `GET /apps/:id/inbox` | `Email[]` newest first (apps with an `inbox` panel, 404 for the others; `appId` filled in) |
| `POST /apps/:id/reset` | wipe that app's records, log and behavior -> `{ message: "Stripe is back to its starting data" }` |
| `POST /reset` | `{ keepLog?: boolean }` back to starting data for everything -> `{ message: "Everything is back to normal" }` |
| `GET /seeds` | `SeedInfo[]` |
| `POST /seeds/:id/load` | -> `{ activeSeed, message: "Loaded \u201cBusy spring week\u201d" }` (unknown 404) |
| `POST /seeds` | `{ name? }` saves what is there now as starting data -> `SeedInfo` (no name: "My data N"; a blank name is 400; the same name replaces the earlier save) |
| `PUT /apps/:id/webhook-target` | `{ url: string }` ("" clears) -> `{ target: string }` ("" when cleared). The URL must be http/https; the allowlist is checked on send, not here. |
| `POST /apps/:id/webhook-secret/rotate` | -> `{ secret }` |
| `GET /connect/:app` | `{ appId, appName, appPath, fields: Array<{ id, part?, label, hint?, env?, secret, changeInSetup, value }>, env: string, tryIt: string, tryNote: string, usesSharedUrl: boolean }`, real values (the dashboard masks them; copy copies the real one): the dashboard's `ResolvedConnect` plus `env`. Fields of a Google part that is off are left out. Built by `src/connect.ts`; `test/connect.test.ts` checks it against the dashboard's catalog for all 28 apps, and runs every `tryIt` against the real fake. |
| `GET /connect` | `{ apps: ConnectDto[], env: string }`: the same for every app that is on, in sidebar order, and one `.env` text for all of them (`lookalyke env --all`) |

## Global (not sandbox-scoped)

| Route | Body -> answer |
|---|---|
| `GET /sandboxes` | `Sandbox[]` |
| `POST /sandboxes` | `{ name, usedBy?, empties? }` -> `Sandbox` (201; id is the slug of the name: lowercase letters, digits and dashes, 40 at most; 409 if taken; 400 when the name makes no slug) |
| `PATCH /sandboxes/:id` | `{ name?, usedBy? }` -> `Sandbox` (renaming changes the id and keeps its keys, data, log and settings; 409 taken; an empty `usedBy` becomes "this computer") |
| `DELETE /sandboxes/:id` | `{ ok: true }`; 400 when it is the last one |
| `POST /sandboxes/:id/rotate-keys` | -> `Sandbox` with new keys. The old ones stop working at once. |
| `GET /webhook-hosts` | `string[]` |
| `POST /webhook-hosts` | `{ host }` -> `string[]` (a host name with an optional port; a pasted `https://host:port/path` is cut down to `host:port`; lower-cased; 400 otherwise) |
| `DELETE /webhook-hosts/:host` | `string[]` |

`Sandbox` (dashboard type): `{ id, name, usedBy, empties?, appsOn, active, secretKey, publicKey, webhookSecrets, webhookTargets, listening? }`
where `active` is "had a request in the last 5 minutes", `listening` the machine names running `lookalyke listen` for it
(present only while one is connected; a change sends the `sandboxes` slice), `webhookSecrets`/`webhookTargets` are maps app id -> value
(only for apps with a signing secret / a target set; the server fills `webhookSecrets` for every app that signs, or whose Connect panel
shows a signing secret). `empties` is present only when true. Rotating keys stops the old secret and public key at once (every request
looks its key up). `lkt_<sandbox>_...` tokens an app issued for OAuth are signed with the sandbox's secret key, so rotating ends them too.

`ActivityEvent.action.kind` is `"resend"`, `"bringUp"` or `"turnOn"` (a request that was turned away because its app is off). Rows for
requests turned away by Break things "Down" are folded into one per service ("Cloudflare is set to Down, so 2 requests were turned
away"), and stay folded after Bring back up (without attention or action).

## API keys

For scripts and AI agents, so a copy that requires sign-in can be driven with no browser and no admin token
(`src/api/keys.ts`). Made, listed and revoked by local, account and admin-token callers; an API key can't do any of it.

| Route | Body -> answer |
|---|---|
| `GET /api-keys` | `ApiKey[]` newest first: `{ id, name, sandbox: string\|null, hint: "lk_api_abcd\u2026wxyz", createdAt, createdBy, lastUsedAt: number\|null }`. Never the key. `createdBy` is a person's name, "This computer" (local) or "The command line" (admin token). `lastUsedAt` is written at most once a minute. |
| `POST /api-keys` | `{ name (1-60 characters), sandbox: id \| null }` -> `ApiKey` plus `key` (201). The only time the key is ever shown: only its SHA-256 and the hint (first and last 4 of its random part) are stored. `sandbox` is required (null = all sandboxes); an unknown sandbox is 404. At most 100 keys (400). |
| `DELETE /api-keys/:id` | `{ ok: true }`; the key stops on its next request. 404 when it is already gone. |
| `GET /agent` | `text/markdown`: a short guide written for an AI agent holding a key: what Lookalyke is, the address, the sandbox, the `.env` lines for the apps that are on (as `GET /connect`), and curl and CLI lines for each thing on the key's list. Never contains the API key. Works for every caller. `test/agent-guide.test.ts` runs its curl lines. |

A key's sandbox is in the `api_keys` table with `on delete cascade`: deleting the sandbox deletes its keys, and
renaming it moves them. Removing a person deletes the keys they made. An open live stream ends when its key is
revoked (and an account's when its sign-in ends): each event is checked against the store before it is written.

**What a key may call.** Checked by `keyGate` right after the sign-in check, against an allowlist; every other route
under `/_lookalyke/api` answers `403 { "error": "An API key can't ..." }`, routes added later included, until they are
added to the list (`test/api-keys.test.ts` walks Hono's own route list to keep it so). A path that is no route at all
is the usual 404. The **public** routes above answer an API key like anyone else.

- A key for **one sandbox**, for that sandbox only: `GET /agent`, `GET /connect`, `GET /connect/:app`, `GET /bootstrap`
  (with only its own sandbox in `sandboxes`), `GET /apps`, `GET /apps/:id`, `PUT /apps/:id`, `PUT /apps/:id/parts/:part`,
  `GET|PUT /apps/:id/settings`, `GET /apps/:id/data`, `GET /apps/:id/triggers`, `POST /apps/:id/triggers/:trigger`,
  the phone routes (`GET|POST /apps/:id/phones`, `PATCH|DELETE /apps/:id/phones/:phoneId`, `POST .../messages`,
  `POST .../read`), `GET /apps/:id/inbox`, `PUT /behavior/:key`, `POST /apps/:id/bring-up`, `GET /seeds`,
  `POST /seeds/:id/load`, `POST /apps/:id/reset`, `POST /reset`, `GET|DELETE /activity`, `POST /deliveries/:id/resend`,
  `POST /activity/:id/resend`, `PUT /apps/:id/webhook-target`, `POST /apps/:id/webhook-secret/rotate`,
  `GET /webhook-hosts`. Also the live stream for its sandbox. Saved starting data is a copy of a sandbox's records, so
  `GET /seeds`, `seeds` in `GET /bootstrap` and `POST /seeds/:id/load` give it the built-in sets and what was saved
  from its own sandbox; a set saved from another sandbox is a 404.
- A key for **all sandboxes**: the same, in any sandbox, plus `GET /sandboxes` and `POST /sandboxes`.
- **No key**: `/account*`, `/people*`, `/invites*`, `/api-keys*`, `PATCH`/`DELETE /sandboxes/:id`,
  `POST /sandboxes/:id/rotate-keys`, `POST /seeds` (saved starting data is server-wide), `POST /webhook-hosts` and
  `DELETE /webhook-hosts/:host` (server-wide, and the guard against webhooks reaching private networks). The relay
  routes take the sandbox's secret key, never an API key.

## The webhook relay (`lookalyke listen`)

A hosted copy can't reach an app on someone's own machine, so a webhook whose address is loopback or private (`localhost`,
`*.localhost`, `127.0.0.0/8`, `::1`, `10/8`, `172.16/12`, `192.168/16`, `*.local`) and isn't on the allowed list goes through
the sandbox's `lookalyke listen` instead of being fetched. A copy bound to loopback sends to its own machine itself and never
relays. Both routes take the sandbox's **secret** key as `Authorization: Bearer <key>` (no dashboard sign-in; a public or
unknown key is 401), are outside `/_lookalyke/api`, and answer only to the copy's host names like the rest (`src/api/relay.ts`,
`src/relay.ts`).

| Route | Body -> answer |
|---|---|
| `GET /_lookalyke/relay` | Server-Sent Events. Optional header `x-lookalyke-machine: <name>` (what the dashboard shows, 80 characters at most). `retry: 3000`, then `hello` `{ sandbox, listener, pingMs }`, then a `delivery` `{ id, app, event, url, method: "POST", headers, body }` for each webhook to send (the headers carry the signature, exactly as Lookalyke would send them; post the body byte for byte), and a `: ping` comment every `pingMs` (20 s; `LOOKALYKE_SSE_PING_MS`). Rotating the sandbox's keys or deleting it closes the stream. |
| `POST /_lookalyke/relay/result` | `{ id, status: 100..599 \| null, body?: string, tookMs: number, error?: string }` (`status: null` when the app couldn't be reached; `error` says why) -> `{ ok: true }`. 404 when that delivery isn't out with a listener of this sandbox (another sandbox's, or past the 30 s it has to report); 400 for a malformed body. |

Any listener of the sandbox may take a delivery (the least busy one); several may be connected. Each try through a listener
is recorded like any other (status, the answer cut to 4,000 characters, the time) with `via: <machine>`, and Activity says
"It answered 200 (through lookalyke listen)". With no listener connected the delivery's state is `waiting`: not failed, no
tries used, Activity says "Waiting for your app: start \`npx lookalyke listen\` where it runs" (`attention`, status `Waiting`).
Waiting deliveries go out, oldest first, as soon as a listener connects. A listener that drops puts the deliveries it was
carrying back to waiting. A listener that doesn't report within 30 s counts as a try with no answer.

## Secrets

- The keys and webhook secrets travel in these answers (the dashboard needs them for Connect and Setup), so every
  route above needs a session, the admin token, an API key or local mode. Never put them in a URL (header or body only).
- API keys and the admin token are only read from the `Authorization` header. `lk_api_` and `lk_admin_` values are
  masked in the request log like `lk_secret_`.
- Activity DTOs are already redacted. Never add a secret to the log.

## Demo mode

`--demo` (or `start({ demo: true })`) loads the `busy-spring-week` seed into the first sandbox and replays a day of
activity (96 rows, the same counts the dashboard's mockups show: All 96, Needs a look 3, Webhooks 18, Texts and email 20,
AI 22) by inserting log rows with older timestamps, then keeps going with a real request every ~7 s from a built-in script
(through the server's own fetch, so Break things applies to it). Cloudflare is Down and ABC Supply is Slow, as in the
mockups. It is for screenshots and demos, never on by default (`src/demo.ts`, `src/demo-events.ts`).

- `LOOKALYKE_DEMO_NOW=<ISO time>` fixes the moment the day is built around, so screenshots are reproducible. The apps' clock
  starts there too (seed conversations, the 24-hour counts). The script stays quiet then, unless `LOOKALYKE_DEMO_LIVE=1`.
- `LOOKALYKE_DEMO_TICK_MS` changes the 7 s beat (tests).
- The Gemini row is tagged `other`, not `ai`, to keep the AI count at the mockups' 22; real Gemini requests are `ai`.
- The failed Stripe webhook ("Tries again in 1 min") is held in that state for as long as it is the seeded failure, so it is
  not really retried (and rewritten to "5 min") behind a screenshot.
