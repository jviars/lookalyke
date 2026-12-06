# Running Lookalyke on Railway

Railway is the recommended way to give a team one shared Lookalyke: one address for everyone's test services, with
HTTPS from the start. It also suits CI that can't run Docker. If you work alone, running it on your own computer is
simpler and nothing leaves the machine ([running.md](running.md)).

Never point a live app at Lookalyke, and don't load real customer data. A copy on Railway is on the public internet.

## Why HTTPS matters for a shared copy

On your own computer Lookalyke is reached at `127.0.0.1`, which browsers already treat as secure, and sign-in is off.
A copy that other people reach over a network needs an `https://` address, for three reasons:

- **Passkeys only work on HTTPS.** Browsers allow passkey sign-in on `https://` pages and on `localhost`, nowhere else.
  On a plain `http://` team address, people can sign in with a password only.
- **The sign-in cookie is marked `Secure` only on HTTPS.** Lookalyke sets that flag when `LOOKALYKE_PUBLIC_URL` starts
  with `https://`. Over plain http, anyone on the network path can read the cookie and use the session.
- **Keys and test data stay encrypted on the way.** The dashboard shows sandbox keys and webhook secrets, the CLI sends
  the admin token or an API key, and your app sends request bodies. Over plain http all of that crosses the network readable.

Railway gives every public domain an HTTPS address and certificate, with nothing to set up. That is why it is the
recommended host; [Tailscale](tailscale.md) with `tailscale serve` is another way to get the same on a private network.
The fakes themselves don't care: your app can call them, and they can send webhooks, over http or https.

## The shape of it

One service, built from this repository's `Dockerfile` (or, once it is published, from the Docker image), with:

- a **volume mounted at `/data`** (that is where the SQLite file lives; without it, everything is lost on each deploy),
- **one public domain**,
- the variables below.

`railway.json` in the repository root already says: build with the Dockerfile, health check `/_lookalyke/health`,
restart on failure up to five times. The health route needs no sign-in and answers to Railway's own host name
(`healthcheck.railway.app`), which the dashboard's other routes would refuse.

## Steps

The [Lookalyke template](https://railway.com/deploy/lookalyke) does steps 1 to 4 for you: open it, choose **Deploy Now**,
then go on from step 5. These are the steps to make the service by hand.

1. Make a **new project** for it. Don't put it next to something you care about (see "Limits" below).
2. **New service** from this GitHub repository. Railway reads `railway.json` and builds the `Dockerfile`.
3. In the service's **Settings**: add a **Volume** with the mount path `/data`; **generate a public domain**.
4. In **Variables**, add:

   | Variable | Value |
   | --- | --- |
   | `LOOKALYKE_PUBLIC_URL` | `https://${{RAILWAY_PUBLIC_DOMAIN}}`. Required. Without it the dashboard answers every request with "This Lookalyke answers to ..." (421), because it only answers to its own host names. |
   | `LOOKALYKE_ALLOWED_WEBHOOK_HOSTS` | Optional. The hosts Lookalyke may send webhooks to, comma separated (`my-app.up.railway.app`, `my-app.railway.internal:3000`). Empty means no webhooks leave. |
   | `LOOKALYKE_APPS` | Optional. Which apps are on in the first sandbox, for example `stripe,quo,resend`. |

   Railway sets `PORT` itself, and Lookalyke listens on it. The image already sets `LOOKALYKE_HOST=0.0.0.0` and
   `LOOKALYKE_DATA=/data`, so sign-in is on.
5. Deploy. **Open the domain right away.** The owner account is made on the first visit, so until one exists, whoever
   reaches the address first becomes the owner. Create it, then turn on passkeys in the dashboard if you like.
6. Copy the keys from **Setup** (or `lookalyke env --all`) into your app's environment.

Everything else (apps, seeds, other people, webhook addresses) is in the dashboard. Invite teammates there.

The volume's folder arrives owned by root on Railway. The image handles that: it starts as root only to make `/data`
writable for the unprivileged `node` user, then runs as `node`. You don't need `RAILWAY_RUN_UID`.

## Driving it from your computer, CI or an AI agent

The easy way: in the dashboard, open **API keys**, press **Create key**, and pick the sandbox it is for (or **All
sandboxes**). Copy the address and the key it shows (it is shown once), or the ready-made line for an agent:

```text
Lookalyke (fake APIs for testing) is at https://your-domain.up.railway.app. Your key: lk_api_...
Start by reading https://your-domain.up.railway.app/_lookalyke/api/agent with the header "Authorization: Bearer lk_api_...".
```

Paste that into Claude, Claude Code or any agent that can make web requests: the guide at `/_lookalyke/api/agent` tells
it the rest (which sandbox, the `.env` lines for your app, and how to turn apps on, run triggers, text as a customer,
break things, reset and read Activity). From a shell or CI:

```bash
export LOOKALYKE_URL=https://your-domain.up.railway.app
export LOOKALYKE_API_KEY=lk_api_...
npx lookalyke keys
npx lookalyke trigger stripe      # what Stripe can make happen
```

A key can't manage people, accounts or other keys, or delete sandboxes; see
[running.md](running.md#driving-a-copy-on-a-server-api-keys) for exactly what it may do. Revoke it in the dashboard
when you're done with it.

For anything a key can't do, use the admin token (`LOOKALYKE_ADMIN_TOKEN` on your side, in place of
`LOOKALYKE_API_KEY`). The admin token is in the service's volume at `/data/admin-token`. Read it with `railway ssh` (`cat /data/admin-token`),
or set `LOOKALYKE_ADMIN_TOKEN` as a service variable to a value you choose (use a long random one) and use the same
value on your side. The command line inside the service finds the token itself:
`railway ssh` then `lookalyke status --url http://127.0.0.1:$PORT`.

## Webhooks: what can reach what

- **Webhooks to an app on your laptop**: run `npx lookalyke listen --url https://your-domain.up.railway.app --key
  <sandbox secret key>` where the app runs. Lookalyke on Railway can't reach `localhost` on your laptop (`localhost` there
  is the Railway container), so the listener connects out to it and carries each webhook down to your app, signature and
  bytes unchanged, with no tunnel. Keep your app's usual `http://localhost:3000/...` address as the webhook target. See
  [connecting-an-app.md](connecting-an-app.md#webhooks-to-your-own-machine-lookalyke-listen).
- An app in the **same Railway project** can be called, and can call Lookalyke, over Railway's private network:
  `http://<service>.railway.internal:<port>`. Add `<service>.railway.internal:<port>` to the allowed webhook hosts. In an
  environment created before 16 October 2025 the private network is IPv6 only; for your app to reach Lookalyke that way,
  set `LOOKALYKE_HOST=::` so it listens on IPv6 too. Services in other projects or environments can't see each other.
- Calls from your app to the fakes (`/stripe/...`, `/twilio/...`) need the sandbox's key, and work on either address.

## Limits

- **Set a memory and CPU limit** on the service (Settings, if your plan has them). Lookalyke keeps its request log (14
  days by default, `LOOKALYKE_KEEP_DAYS`) and bodies up to 64 KB per request in SQLite, and a runaway test loop could
  otherwise fill the volume or the machine.
- A service with a volume can't have replicas, and a redeploy has a short gap while the volume moves to the new
  deployment. Fine for test services; that's why this isn't a place for anything live.

## Acceptable use

Read Railway's [Acceptable Use Policy](https://railway.com/legal/acceptable-use). It forbids phishing, impersonation and
misrepresenting who you are, and says: *if you are unsure whether your use case is allowed, ask us before deploying.*
Lookalyke hosts fake copies of other companies' services, so it is worth asking.

**Before you publish a Railway template, ask Railway support** (the Help Station, or the support address on your plan)
whether a template for Lookalyke is acceptable, and tell them what it is. Don't publish until they have said yes.

What Lookalyke does to stay on the right side of that:

- **Everything fake says so.** Every sign-in or payment page a fake serves (the sign-in pages for Google and the other
  OAuth apps, Stripe's hosted invoice and Checkout, and so on) is plainly labelled as a Lookalyke fake, never made to pass
  for the real company.
- **Nothing is indexed.** Every response carries `X-Robots-Tag: noindex, nofollow`, and `/robots.txt` disallows everything.
- **No real email or text goes out.** The fake email and text services keep what they are sent and show it in the
  dashboard. Nothing is delivered to a real address or number.
- **Webhooks go only where you allow.** They are sent only to hosts on the allowed list. A copy that isn't bound to
  loopback sends nothing to an address you haven't listed, so it can't be used to reach machines on a private network.
- **Nothing is forwarded to real services.** A fake never calls the real Stripe, Twilio, OpenAI and so on.
- **The dashboard and its API answer only to the copy's own host names**, refuse requests that come from other web pages,
  and rate-limit sign-in.

What is left to you: keep the address to your team, don't share it as a demo of a real company's login, and don't put
real customer data in it.
