# Lookalyke

Lookalyke runs stateful stand-ins for Stripe, Twilio, OpenAI, Resend, and 17 other services. Use it to exercise
your app's integrations locally, inspect requests, trigger webhooks, and simulate failures. Use synthetic data
and sandbox keys in development and tests.

## Quickstart

```bash
npx lookalyke --memory --demo
```

Open `http://127.0.0.1:4100` and select an app's **Connect** tab for its base URL, keys, and a sample request.
Run `npx lookalyke` for a persistent sandbox with SQLite storage, or run `npx lookalyke help` for CLI commands.
Lookalyke requires Node.js 22.14 or later.

## Start it from a test

```js
import { start } from "lookalyke";

const lk = await start({ memory: true, port: 0, apps: ["stripe"], quiet: true });
try {
  const response = await fetch(`${lk.url}/stripe/v1/customers`, {
    headers: { Authorization: `Bearer ${lk.sandbox.secretKey}` },
  });
  if (!response.ok) throw new Error(`Stripe fake returned ${response.status}`);
  console.log(await response.json());
} finally {
  await lk.stop();
}
```

Each emulator implements a subset of its provider's API. Its dashboard page lists supported behavior and
known differences. The package includes the dashboard, CLI, JavaScript library, TypeScript declarations,
and dashboard API reference.
