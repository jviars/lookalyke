# Changelog

## Unreleased

- `lookalyke listen`: a hosted copy's webhooks for your own machine (`localhost`, private addresses) go to the app on
  your laptop through a connection the listener opens, signatures and bytes unchanged, with no tunnel. Without a
  listener they wait instead of failing. It posts only to this machine unless `--allow-host` says otherwise;
  `--forward-to` sends everything to one address. The dashboard shows a waiting webhook's command to copy, the command
  under "Webhooks go to" in Connect, and "listening" beside the sandbox while one is connected.

- ABC Supply answers exactly what Crewtavo's client reads (it works against ABC's real API): the single item uses
  ABC's names (`itemDescription`, `supplierName`, `familyName`, `color.name`, `uoms` with their role, `familyItems`),
  price lines carry `status: { code: "OK" }` (or `"Error"` with a message) and echo `shipToNumber`, and Connect shows
  a Client ID and Client secret. Google's `POST /revoke` and `GET /tokeninfo` answer an unknown token with Google's own
  `invalid_token` instead of asking for a key.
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
- ABC Supply answers account search, item search, frequent and recent items, and item pictures, shaped from
  Crewtavo's client (ABC's docs aren't public).
- fal's SAM 3 returns up to 40 masks (was 10).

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
