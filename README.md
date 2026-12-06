<p align="center">
  <img src="packages/dashboard/public/favicon.svg" width="72" height="72" alt="">
</p>

<h1 align="center">Lookalyke</h1>

<p align="center">
  <strong>Lookalikes of Stripe, Twilio, OpenAI and 25 more APIs, for building and testing your app.</strong><br>
  Real HTTP, your real SDKs, signed webhooks and failures on demand, with no accounts and no real money or messages.
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/lookalyke"><img src="https://img.shields.io/npm/v/lookalyke?color=2f9e6a" alt="npm version"></a>
  <a href="https://github.com/jviars/lookalyke/actions/workflows/ci.yml"><img src="https://github.com/jviars/lookalyke/actions/workflows/ci.yml/badge.svg" alt="CI"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-Apache--2.0-blue" alt="License: Apache-2.0"></a>
  <img src="https://img.shields.io/badge/node-%E2%89%A522.14-339933" alt="Node.js 22.14 or later">
</p>

<p align="center">
  <a href="https://railway.com/deploy/lookalyke"><img src="https://railway.com/button.svg" alt="Deploy on Railway"></a>
</p>

<p align="center">
  <a href="https://lookalyke.dev">Website</a> ·
  <a href="https://lookalyke.dev/docs/">Docs</a> ·
  <a href="#quickstart">Quickstart</a> ·
  <a href="#supported-services">Services</a> ·
  <a href="CHANGELOG.md">Changelog</a>
</p>

Run it with one command (Node.js 22.14 or later), then open [127.0.0.1:4100](http://127.0.0.1:4100):

```sh
npx lookalyke
```

![Lookalyke's Activity dashboard showing demo API requests, webhook deliveries, and actions for triggering test events.](docs/images/dashboard.png)

## Why Lookalyke

- **No accounts, no test keys to request.** Every sandbox makes its own keys. Change your app's base URL and key, and it talks to Lookalyke.
- **Your own SDKs keep working.** Stripe, Twilio, OpenAI, AWS, Slack and the rest are called through the vendors' own SDKs in Lookalyke's test suite.
- **It remembers.** A customer you create is there on the next call, invoices get paid, and email lands in an inbox you can read.
- **Webhooks, signed like the real ones.** Trigger a payment, a customer's text reply or a bounced email, and your handler gets the event with a valid signature, retried if it fails.
- **Break things on purpose.** Slow a service down, return a 429 or 500, drop connections, decline a card.
- **Checked against the vendors' published APIs.** Responses and webhooks from twelve providers are compared with their own API descriptions on every change ([report](docs/conformance.md)).
- **One copy for the whole team.** Deploy it on Railway with sign-in and passkeys, and `npx lookalyke listen` still brings its webhooks to the app on your laptop.

## Quickstart

### Share one copy on Railway (recommended)

Railway gives your team one Lookalyke at an `https://` address, with persistent storage and owner sign-in. Open the [Lookalyke template](https://railway.com/deploy/lookalyke) and choose **Deploy Now**: it makes the service from this repository with a volume at `/data`, a public domain and `LOOKALYKE_PUBLIC_URL` set. Open the address as soon as it deploys, because the first visit creates the owner account. The [Railway guide](docs/railway.md) has the steps to do it by hand.

A shared copy should be on HTTPS: passkey sign-in only works there, the sign-in cookie is marked `Secure` only there, and sandbox keys and test data cross the network encrypted ([why HTTPS matters](docs/railway.md#why-https-matters-for-a-shared-copy)). Webhooks still reach the app on your laptop through `npx lookalyke listen`, with no tunnel.

To let a script or an AI agent drive the copy (turn apps on, run triggers, text as a customer, break things, read Activity), open **API keys** in the dashboard and create a key. Give the agent the address and the key; `<address>/_lookalyke/api/agent` tells it the rest ([API keys](docs/running.md#driving-a-copy-on-a-server-api-keys)).

### Run it on your computer

You’ll need **Node.js 22.14 or later**:

```sh
npx lookalyke
```

Open [127.0.0.1:4100](http://127.0.0.1:4100), select a service and open **Connect** for its endpoint, sandbox keys, and a sample request. Your sandbox's data stays in `.lookalyke/` between runs. To look around first, run `npx lookalyke --memory --demo`: the dashboard fills with a sample day of activity, and nothing is saved.

Or run it in Docker, built straight from this repository:

```sh
docker build -t lookalyke https://github.com/jviars/lookalyke.git
docker run -p 127.0.0.1:4100:4100 -v lookalyke:/data lookalyke
```

The container turns sign-in on, so the first visit creates the owner account. See [running.md](docs/running.md#in-docker).

![Stripe’s Connect panel showing the local endpoint, masked credentials, and webhook setup.](docs/images/connect.png)

### Make your first request

With Lookalyke running, open another terminal and create a customer through the Stripe emulator:

```sh
key=$(npx lookalyke keys --json |
  node -p 'JSON.parse(require("node:fs").readFileSync(0, "utf8")).secretKey')

curl --fail-with-body -u "$key:" \
  --data-urlencode "name=Demo Customer" \
  --data-urlencode "email=demo@example.com" \
  http://127.0.0.1:4100/stripe/v1/customers
```

Open **Activity** to inspect the request and response. The customer is also available under Stripe’s **Saved data** tab and through `GET /stripe/v1/customers`.

## What you can test

- **Requests and webhooks.** Inspect request bodies, responses, and delivery attempts. Trigger a payment event or retry a failed webhook.
- **Failure handling.** Use **Break things** to slow a service, return a chosen HTTP error, or drop connections. Simulate declined cards, undelivered texts, and bounced email.
- **Customer interactions.** Reply to messages as a test customer in Quo or Twilio. Read email rendered in the Resend and Mailgun test inboxes.
- **Webhooks to your laptop from a hosted copy.** `npx lookalyke listen` carries a server's webhooks to the app on your machine, no tunnel needed ([how](docs/connecting-an-app.md#webhooks-to-your-own-machine-lookalyke-listen)).
- **Isolated workflows.** Give each feature or test run a sandbox with its own keys, data, and webhook destinations. Seed a sandbox with sample records to start from a known state.

## Supported services

| Area | Services |
| --- | --- |
| Payments | Stripe, Square, PayPal |
| Messaging and voice | Twilio, Quo, Slack |
| Email | Resend, Mailgun |
| AI | OpenAI, Anthropic, fal |
| Identity and Google | Clerk, GitHub, Microsoft (Entra ID), Sign in with Apple, Okta, Google Sign-in, Calendar, Drive, Gmail, Gemini, and Maps |
| Infrastructure and work management | AWS (S3, SQS, STS, IAM, KMS, Cognito), MongoDB Atlas, Cloudflare, Vercel, Linear |
| Accounting | QuickBooks, Zoho Books |
| Social, direct mail, and suppliers | Meta Graph API, Discord, Lob, ABC Supply |

Each service has its own path under the server’s address. A sandbox key can authenticate across its enabled services. See the [connection guide](docs/connecting-an-app.md) for SDK configuration and auth details.

## Run it in tests or CI

Use the CLI to configure a running server, or install the library in a test project (`npm install --save-dev lookalyke`) and start it from your code. An in-memory instance starts with fresh data, and `port: 0` lets the OS pick a free port.

```js
import { start } from "lookalyke";

const lk = await start({ memory: true, port: 0, apps: ["stripe"], quiet: true });

try {
  const response = await fetch(`${lk.url}/stripe/v1/customers`, {
    headers: { Authorization: `Bearer ${lk.sandbox.secretKey}` },
  });
  if (!response.ok) throw new Error(`Stripe emulator returned ${response.status}`);
  console.log(await response.json());
} finally {
  await lk.stop();
}
```

The [running guide](docs/running.md) covers the CLI, Docker, and library options. Use Lookalyke with synthetic data and sandbox keys in development and tests. Request bodies are visible in the dashboard and persisted when SQLite storage is enabled.

## Scope

Each emulator implements a subset of its provider’s API. Each service’s page under [lookalyke.dev/docs/services](https://lookalyke.dev/docs/services/) lists the calls its emulator answers. A call an emulator does not support gets an error, and the service’s **Requests** tab shows what your app asked for. The [conformance report](docs/conformance.md) tracks coverage for twelve providers, all of which pass with no unexplained difference. CI requires the published-API checks for Stripe, Square, Twilio, Cloudflare, Lob, Resend, and Discord, and audits the rest.

Apps of your own can be added in code through [`extraApps`](docs/writing-an-app.md). They run inside the Lookalyke process and show in the dashboard like the built-in ones. Registry installation and the dashboard editor for scripted AI replies are still open.

## Contributing

Bug reports and pull requests are welcome. If a service answers differently from the real one, [open an issue](https://github.com/jviars/lookalyke/issues) with the service, the endpoint and a small example using synthetic data. To add a service of your own, see [Writing an app](docs/writing-an-app.md).

To run it from this checkout you’ll also need **pnpm 12**:

```sh
pnpm install --frozen-lockfile
pnpm build
node packages/server/dist/cli.js --memory --demo
```

Run these checks from the repository root:

```sh
pnpm typecheck
pnpm --filter lookalyke test
pnpm test:e2e
pnpm release:pack
```

- [Server and CLI](packages/server/) contains the Hono server, SQLite storage, emulators, and SDK tests.
- [Dashboard](packages/dashboard/) contains the React interface and Playwright tests.
- [Dashboard API](packages/server/API.md) describes the HTTP API used by the dashboard and CLI.
- [Release notes](CHANGELOG.md) and [release instructions](docs/releasing.md) cover packaging and publishing.

## License

Lookalyke is licensed under [Apache-2.0](LICENSE). Several emulators build on [emulate](https://github.com/vercel-labs/emulate). See the [third-party notices](packages/server/THIRD_PARTY_NOTICES.md) for attribution. Service names and logos belong to their respective owners.
