# Lookalyke

**Develop against third-party APIs you can control.**

Lookalyke runs 27 stateful service emulators on one local server. Create a Stripe customer, reply from a Twilio test phone, or make a Resend email bounce. See the requests and webhooks in one dashboard, then replay the same flows in your tests.

[Quickstart](#quickstart) · [Supported services](#supported-services) · [Connect your app](docs/connecting-an-app.md) · [API conformance](docs/conformance.md)

![Lookalyke's Activity dashboard showing demo API requests, webhook deliveries, and actions for triggering test events.](docs/images/dashboard.png)

## Quickstart

You’ll need **Node.js 22.14 or later** and **pnpm 12**. From this checkout, run:

```sh
pnpm install --frozen-lockfile
pnpm build
node packages/server/dist/cli.js --memory --demo
```

Open [127.0.0.1:4100](http://127.0.0.1:4100) to explore a sample day of activity. Select a service and open **Connect** for its endpoint, sandbox keys, and a sample request. Run the CLI without flags to start with an empty sandbox and keep its data in `.lookalyke/`.

![Stripe’s Connect panel showing the local endpoint, masked credentials, and webhook setup.](docs/images/connect.png)

### Make your first request

With Lookalyke running, open another terminal in this checkout and create a customer through the Stripe emulator:

```sh
key=$(node packages/server/dist/cli.js keys --json |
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
| Social, direct mail, and suppliers | Meta Graph API, Lob, ABC Supply |

Each service has its own path under the server’s address. A sandbox key can authenticate across its enabled services. See the [connection guide](docs/connecting-an-app.md) for SDK configuration and auth details.

## Run it in tests or CI

Use the CLI to configure a running server, or [install the packaged library](docs/releasing.md#build-and-verify) in a test project and start it from your code. An in-memory instance starts with fresh data, and `port: 0` lets the OS pick a free port.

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

## v0.1 scope

Each emulator implements a subset of its provider’s API. The service’s **How it behaves** tab describes supported operations and deviations. The [conformance report](docs/conformance.md) tracks coverage for eleven providers, all of which pass with no unexplained difference. CI requires the published-API checks for Stripe, Square, Twilio, Cloudflare, Lob, and Resend, and audits the rest.

Community apps can be added in code through [`extraApps`](docs/writing-an-app.md). They run inside the Lookalyke process. Registry installation and the dashboard editor for scripted AI replies are still open.

## Development

Run these commands from the repository root:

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
