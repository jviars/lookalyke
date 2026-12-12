# Lookalyke

Lookalyke runs stateful stand-ins for Stripe, Twilio, OpenAI, Resend, and 24 other services. Use it to exercise
your app's integrations locally, inspect requests, trigger webhooks, and simulate failures. Use synthetic data
and sandbox keys in development and tests.

## Quickstart

```bash
npx lookalyke
```

Open `http://127.0.0.1:4100` and select an app's **Connect** tab for its base URL, keys, and a sample request.
Your sandbox's data stays in `.lookalyke/` between runs. Run `npx lookalyke --memory --demo` to look around with
sample data first (nothing is saved), or `npx lookalyke help` for CLI commands. Lookalyke requires Node.js 22.14 or later.

To give your team one shared copy, [deploy it on Railway](https://github.com/jviars/lookalyke/blob/main/docs/railway.md):
Railway gives it an HTTPS address, which passkey sign-in needs and which keeps keys and sign-in cookies encrypted
on the way. `npx lookalyke listen` still brings its webhooks to the app on your laptop.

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

Each emulator implements a subset of its provider's API. Each service's page under
[lookalyke.dev/docs/services](https://lookalyke.dev/docs/services/) lists the calls its emulator answers. A call an
emulator does not support gets an error, and the service's **Requests** tab in the dashboard shows what your app
asked for. The package includes the dashboard, CLI, JavaScript library, TypeScript declarations,
and dashboard API reference.
