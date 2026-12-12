# Connecting an app

Your app talks to a fake the way it talks to the real service, with two changes: a different **address** and a different
**key**. Nothing else in your code should know Lookalyke exists.

Never point a live app at Lookalyke, and don't load real customer data.

## Get the lines

```bash
lookalyke env stripe      # one app
lookalyke env --all       # every app that is on
```

These print what the dashboard's Connect panel shows, ready for a `.env` file:

```
# One address for every app. Your code adds /stripe.
LOOKALYKE_URL=http://127.0.0.1:4100
STRIPE_SECRET_KEY=lk_secret_af1206d44eda7e18
STRIPE_PUBLISHABLE_KEY=lk_public_W5bgUE0gsbVL
STRIPE_WEBHOOK_SECRET=whsec_678ad60645d524877442efc218b25033
```

- **One key for everything.** A sandbox has one secret key (`lk_secret_...`) that every app in it accepts, and one public
  key (`lk_public_...`) for code that runs in a browser (Stripe's publishable key, PayPal's client ID). Each
  service's own variable name just holds it. Clerk's publishable key has its own format (`pk_test_` and the base64 of
  `<host>$`), so the sandbox's public key is not one; see the Clerk notes. A different sandbox has different keys and its own data.
- **One address.** Every app answers under its own path on the same address: `/stripe`, `/twilio`, `/quo`, `/resend`,
  `/openai`, `/anthropic`, and so on. Apps whose SDK takes a single base address get their own variable
  (`OPENAI_BASE_URL`, `ANTHROPIC_BASE_URL`); the rest share `LOOKALYKE_URL` and your code adds the path.
- **Webhook secrets** (`whsec_...`) are per app, so your webhook check passes with the same code you use in production.
  Set where webhooks go in the dashboard (Connect or Setup) or `PUT /_lookalyke/api/apps/<app>/webhook-target`.

## The `LOOKALYKE_URL` helper

Keep the switch in one place. When `LOOKALYKE_URL` is set, every service goes to Lookalyke; when it isn't, your app is
exactly what it was.

```ts
// lib/service-url.ts
/** The base address for a third-party service: Lookalyke's fake when LOOKALYKE_URL is set, the real one otherwise. */
export function serviceUrl(app: string, realUrl: string): string {
  const lookalyke = process.env.LOOKALYKE_URL;
  if (!lookalyke) return realUrl;
  if (process.env.NODE_ENV === "production") {
    throw new Error("LOOKALYKE_URL is set in production. Lookalyke is for development and tests only: unset it.");
  }
  return `${lookalyke.replace(/\/+$/, "")}/${app}`;
}

serviceUrl("stripe", "https://api.stripe.com");     // http://127.0.0.1:4100/stripe, or https://api.stripe.com
serviceUrl("resend", "https://api.resend.com");     // http://127.0.0.1:4100/resend, or https://api.resend.com
serviceUrl("quo", "https://api.quo.com");           // http://127.0.0.1:4100/quo
```

The guard matters: `LOOKALYKE_URL` leaking into a production environment would send real customers' requests to a fake.
Put `LOOKALYKE_URL` and the `lk_...` keys in `.env.development` and CI settings only, never in production's.

Then give each SDK that address in the way it takes one. The keys are the ones from `lookalyke env`.

## Per service

These are the ways that are covered by this repository's tests. Each app's `notes` array in
`packages/server/src/apps/<app>/index.ts` is the full story: what is and isn't faked, how errors look, which test values to use.

| App | How to aim it | Key |
| --- | --- | --- |
| **Stripe** | stripe-node has no path setting, so it needs a small `httpClient` (below). Other Stripe libraries (python, ruby, go, php) take a base address: `<address>/stripe`. curl: `curl -u <key>: <address>/stripe/v1/customers`. | secret key as the API key; public key as the publishable key |
| **Twilio** | The SDK has no base address, so give it a small `httpClient` (below) that sends `api.twilio.com`, `verify.twilio.com` and `lookups.twilio.com` to `<address>/twilio`. | Account SID from `lookalyke env twilio` (starts `AC`); the secret key is the Auth Token |
| **Quo** | Base address `<address>/quo` (the real one is `api.quo.com`). Both of Quo's APIs answer: the current one with `Quo-Api-Version: 2026-03-30` (webhooks from `POST /webhooks`, signed Standard Webhooks style), and the legacy `/v1/...`. | secret key, sent bare in `Authorization` (no `Bearer`) |
| **Resend** | `RESEND_BASE_URL=<address>/resend`, or `new Resend(key, { baseUrl: "<address>/resend" })`. | secret key as the API key |
| **OpenAI** | `new OpenAI({ apiKey, baseURL: "<address>/openai/v1" })`, or `OPENAI_BASE_URL`. | secret key |
| **Anthropic** | `new Anthropic({ apiKey, baseURL: "<address>/anthropic" })`, or `ANTHROPIC_BASE_URL`. | secret key |
| **Cloudflare** | `new Cloudflare({ apiToken, baseURL: "<address>/cloudflare/client/v4" })`. | secret key as the API token |
| **fal** | `createFalClient({ credentials, proxyUrl: { url: "<address>/fal", when: "always" } })`. `when: "always"` matters: without it the client uses the proxy only in a browser. The direct REST address is `<address>/fal/<owner>/<model>`. | secret key |
| **ABC Supply** | Base address `<address>/abc-supply`. Send the key as `Authorization: Bearer <key>`, or sign in as at ABC: `POST /oauth2/<server>/v1/token` (client credentials, or the authorization code flow from `GET /oauth2/<server>/v1/authorize`) with the key as the client secret. Order updates are posted to webhooks registered at `POST /api/notification/v2/webhooks`. | secret key |
| **Google** | Sign-in, Calendar, Drive, Gmail, Maps: `GOOGLE_API_BASE=<address>/google`. Gemini: `new GoogleGenAI({ apiKey, httpOptions: { baseUrl: "<address>/google" } })`. | secret key (the client ID is in `lookalyke env google`) |
| Square | `new SquareClient({ token, baseUrl: "<address>/square" })` | secret key as the access token |
| PayPal | The server SDK has no base address; give it `unstable_httpClientOptions: { adapter }` that sends `api-m.sandbox.paypal.com` to `<address>/paypal` | public key as client ID, secret key as client secret |
| Mailgun | `new Mailgun(FormData).client({ username: "api", key, url: "<address>/mailgun" })` | secret key |
| GitHub | `new Octokit({ auth, baseUrl: "<address>/github" })` | secret key as the token |
| Clerk, Vercel, Linear, Lob, QuickBooks, Zoho, Meta | See the notes in each app's `index.ts`; `lookalyke env <app>` prints the address variable. | secret key |
| AWS | `AWS_ENDPOINT_URL=<address>/aws` is enough for every AWS SDK v3 client (S3, SQS, STS, IAM, KMS, Cognito); in code, `new S3Client({ endpoint: "<address>/aws", forcePathStyle: true, region: "us-east-1", credentials })`. S3 needs `forcePathStyle: true` (no bucket host names). Requests are checked with real Signature V4, so a wrong secret is refused as `SignatureDoesNotMatch`. Cognito tokens come from issuer `<address>/aws/cognito-idp/<pool id>`, not `cognito-idp.<region>.amazonaws.com`. Presigned uploads: `requestChecksumCalculation: "WHEN_REQUIRED"`, as on AWS. curl: `curl --aws-sigv4 "aws:amz:us-east-1:s3" --user "<public key>:<secret key>" <address>/aws/`. | public key as the access key ID, secret key as the secret access key (it signs; it is never sent) |
| Slack | `new WebClient(token, { slackApiUrl: "<address>/slack/api/" })` (@slack/web-api). Events, button clicks, modal submissions and slash commands go to the sandbox's "Webhooks go to" (your Request URL), signed with `X-Slack-Signature`. App install: `<address>/slack/oauth/v2/authorize`. Sign in with Slack: discovery at `<address>/slack/.well-known/openid-configuration`. | secret key as the bot token and client secret; `SLACK_SIGNING_SECRET` verifies requests |
| Microsoft | MSAL: `auth: { clientId, clientSecret, authority: "<address>/microsoft/<tenant id>", knownAuthorities: ["<host:port>"] }`. Auth.js `microsoft-entra-id` and openid-client: issuer `<address>/microsoft/<tenant id>/v2.0`. Needs HTTPS. Graph: `<address>/microsoft/v1.0/me`. | the client ID and tenant ID from `lookalyke env microsoft`; secret key as the client secret |
| Apple | Auth.js / openid-client: issuer `<address>/apple`, client ID the Services ID, and a `client_secret` you sign with the sandbox's `.p8` key (ES256, `kid` = Key ID, `iss` = Team ID), as with Apple. Needs HTTPS. Libraries that hard-code `appleid.apple.com` cannot be pointed at the fake. | Services ID, Team ID, Key ID and `.p8` from `lookalyke env apple` |
| Okta | `new okta.Client({ orgUrl: "<address>/okta", token })` (@okta/okta-sdk-nodejs, sent as `Authorization: SSWS <token>`). Sign in with Okta (openid-client, Auth.js's Okta provider): issuer `<address>/okta/oauth2/default`; sign-in needs HTTPS. Event hooks go to the sandbox's "Webhooks go to" with the signing secret as their `Authorization` header. | secret key as the API token and client secret; client ID from `lookalyke env okta` |
| Discord | @discordjs/rest (and @discordjs/core's `API` on top): `new REST({ api: "<address>/discord/api", version: "10" }).setToken(key)`; that `api` is `DISCORD_API_URL` in `lookalyke env discord`. discord.js: `new Client({ intents, rest: { api: "<address>/discord/api" } })` aims its REST calls, but its events need the Gateway (WebSocket), which the fake doesn't serve, so `login()` and `messageCreate`/`interactionCreate` never happen there. Interactions (slash commands, buttons, modals) go to the sandbox's "Webhooks go to" (your Interactions Endpoint URL), signed with `X-Signature-Ed25519`; check them with `DISCORD_PUBLIC_KEY` (discord-interactions' `verifyKey`). OAuth2: `<address>/discord/oauth2/authorize`, tokens at `<address>/discord/api/v10/oauth2/token`. | secret key as the bot token (`Authorization: Bot <key>`) and client secret; application ID, public key and server ID from `lookalyke env discord` |
| MongoDB Atlas | Administration API v2 at `<address>/mongodb-atlas/api/atlas/v2`, always with `Accept: application/vnd.atlas.<date>+json`. Sign in with API keys over HTTP Digest (`curl --digest -u <public>:<private>`), or a service account: `POST <address>/mongodb-atlas/api/oauth/token`. The Data API (retired by MongoDB on September 30, 2025) still answers at `<address>/mongodb-atlas/app/<id>/endpoint/data/v1/action/<action>` with `api-key`. MongoDB drivers speak the wire protocol, which this fake does not serve. | public key as the API public key, secret key as the private key |

### Stripe (stripe-node)

```ts
import Stripe from "stripe";

const lk = new URL(process.env.LOOKALYKE_URL ?? "https://api.stripe.com");
const fake = !!process.env.LOOKALYKE_URL;

export const stripe = new Stripe(process.env.STRIPE_SECRET_KEY!, {
  ...(fake && {
    host: lk.hostname,
    port: Number(lk.port),
    protocol: lk.protocol === "https:" ? "https" : "http",
    // stripe-node always calls /v1/... on the host you give it, so put /stripe in front.
    httpClient: Stripe.createFetchHttpClient((input, init) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      url.pathname = `/stripe${url.pathname}`;
      return fetch(url, init);
    }),
  }),
});
```

Stripe's own test cards work: every card number and `pm_card_…` / `tok_…` name on Stripe's testing page is known
(`4242 4242 4242 4242` succeeds, `4000 0000 0000 0002` declines, `pm_card_gb` is a UK Visa). The cards Stripe uses to
act out 3D Secure, Radar, disputes and later-settling refunds are taken as ordinary cards: they pay or decline at once,
and none of that is acted out. `stripe.webhooks.constructEvent` accepts the webhooks with `STRIPE_WEBHOOK_SECRET`.

A payment made with `capture_method: "manual"` holds the money until you capture it (Activity calls it a hold), and a
capture can take less than the hold. A marketplace that pays the businesses it works with can use Connect:
`stripe.accounts.create` makes a connected account that is ready at once (every capability it asks for is active, and
an account link goes straight to your `return_url`), `stripe.transfers.create` sends money to it, from a captured
charge with `source_transaction` or from the available balance, and `stripe.transfers.createReversal` takes some or all
of it back. Destination charges, application fees and the `Stripe-Account` header are not covered.

### Twilio

```ts
import twilio from "twilio";
import RequestClient from "twilio/lib/base/RequestClient.js";

/** Sends everything for api / verify / lookups.twilio.com to <address>/twilio. */
class LookalykeClient extends RequestClient {
  constructor(private origin: string) { super(); }
  override request<T>(opts: any) {
    const u = new URL(opts.uri);
    return super.request<T>({ ...opts, uri: `${this.origin}/twilio${u.pathname}${u.search}` });
  }
}

const client = twilio(process.env.TWILIO_ACCOUNT_SID!, process.env.TWILIO_AUTH_TOKEN!, {
  httpClient: process.env.LOOKALYKE_URL ? new LookalykeClient(process.env.LOOKALYKE_URL) : undefined,
});
```

A text you send moves from queued to delivered a moment later and shows up on the dashboard's customer's phone. Reply as
the customer with `lookalyke text twilio --from "+15550104471" "YES"`.

## Check it works

The Connect panel (and the "Try it" tab) shows one `curl` per app with your real key. For Stripe:

```bash
curl http://127.0.0.1:4100/stripe/v1/customers -u lk_secret_...:
```

A list back means the address and key work. Then open the dashboard's **Activity**: the request is there, in plain words,
with what your app sent and what came back. If nothing shows up, your app isn't reaching Lookalyke (wrong address, or an
SDK that ignored the setting). If a call shows up marked "Refused", read the sentence: it names the app that is off or the
key that isn't recognised.

## Webhooks

Lookalyke sends webhooks from where it runs, signed the way the real service signs them, to the address you set for the
app (or that your app registers through the service's own API, for services that have one). Two things to know:

- The address must be on the **allowed webhook hosts** list. On a copy bound to loopback, addresses on your own machine
  (`localhost:3000`) are allowed without being listed; anything else must be added, in Setup or with
  `LOOKALYKE_ALLOWED_WEBHOOK_HOSTS`. A refused one shows in Activity as a failed delivery with the reason.
- Make one happen without clicking: `lookalyke trigger stripe payment.succeeded` pays an open invoice (make one first,
  or start with `--memory --demo` for sample ones). Activity shows each delivery, what
  your app answered, and the retries (after 1 minute, 5, 30 and 2 hours). That schedule is Lookalyke's own and the same
  for every app; each real service keeps its own (Twilio retries once and only when it can't connect, Square keeps
  trying for a day, PayPal for three), so use it to test that your handler copes with a repeat, not to time one.

### Webhooks to your own machine (`lookalyke listen`)

A Lookalyke on a server (Railway, a team copy) can't reach `localhost` on your laptop. Run `lookalyke listen` where your
app runs instead of opening a tunnel:

```sh
npx lookalyke listen --url https://your-lookalyke.example.com --key lk_secret_...
```

It connects out to Lookalyke (nothing has to reach in), and every webhook for an address on your own machine or network
(`localhost`, `127.0.0.1`, `10.x`, `192.168.x`, `*.local`) comes down that connection. The listener posts it to your app
byte for byte, with the same signature headers, and reports what your app answered; Activity shows "It answered 200
(through lookalyke listen)". Your app keeps registering its usual `http://localhost:3000/...` address.

- With no listener running, those webhooks **wait** (Activity says so, with the command to copy) and go out as soon as
  one connects. They don't use up their retries while they wait.
- It only posts to this machine's own addresses. `--allow-host 192.168.1.20:3000` lets it post to another one;
  `--forward-to http://localhost:4000` sends every webhook there instead, keeping its path.
- The key is the sandbox's secret key (Connect shows it); a listener gets that sandbox's webhooks and no other's.
  Several can run at once, and the dashboard's account row says "listening" while one is connected.
- A Lookalyke on your own machine sends to `localhost` itself and never needs this.

## Turning it off again

Unset `LOOKALYKE_URL` and put back the real keys. With the helper above, that is the only change.
