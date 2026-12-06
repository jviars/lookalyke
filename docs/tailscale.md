# Running Lookalyke on a tailnet

Run Lookalyke on any machine in your tailnet (a laptop, a spare desktop, a server) and share it with the rest of the
team through [Tailscale](https://tailscale.com). Nothing is on the public internet.

Never point a live app at Lookalyke, and don't load real customer data.

## Share it with `tailscale serve`

On the machine that runs Lookalyke:

```bash
# 1. Start Lookalyke, telling it the address people will use (your machine's name in the tailnet):
npx lookalyke --public-url https://my-laptop.tail1234.ts.net

# 2. In another terminal, share port 4100 with the tailnet (HTTPS, with a certificate Tailscale makes):
tailscale serve --bg 4100
```

Anyone in your tailnet who the policy lets reach that machine can now open https://my-laptop.tail1234.ts.net. The first
visit creates the owner account; invite the others from the dashboard. `tailscale serve status` shows what is shared and
`tailscale serve reset` stops it. Serving over HTTPS is what lets passkeys work and marks the sign-in cookie `Secure`
([why HTTPS matters](railway.md#why-https-matters-for-a-shared-copy)).

Three settings carry this, and they belong together:

- **`LOOKALYKE_PUBLIC_URL`** (`--public-url`) is the address people use. The dashboard answers only to its own host names
  (this stops other web pages from reaching it), and the host in the public URL is one of them. Without it you get an
  HTTP 421 that says "This Lookalyke answers to ..., not my-laptop.tail1234.ts.net". It also makes the sign-in cookie
  `Secure`, because the address is https.
- **`LOOKALYKE_ALLOWED_HOSTS`** lists extra names that should work too, comma separated: the short name if someone uses
  `http://my-laptop`, or the machine's tailnet IP. No command-line flag; set the variable.
  `LOOKALYKE_ALLOWED_HOSTS=my-laptop,100.101.102.103 npx lookalyke --public-url https://my-laptop.tail1234.ts.net`
- **Sign-in must be on.** `tailscale serve` reaches Lookalyke from 127.0.0.1 on the same machine, so to Lookalyke every
  visitor looks like someone sitting at that computer. If sign-in were off (the default for 127.0.0.1), the whole tailnet
  would be the owner without a password. The command line therefore turns sign-in on whenever the public URL is not this
  machine. You can see it in the banner ("Sign-in required"). Don't override it with `--no-sign-in` here. If you start
  Lookalyke from code with `start()`, pass `requireSignIn: true` yourself.

### Without `tailscale serve`

You can bind straight to the machine's tailnet address instead. Binding to anything other than loopback turns sign-in on:

```bash
npx lookalyke --host 100.101.102.103      # the address `tailscale ip -4` prints
```

People then use http://100.101.102.103:4100 (the traffic is encrypted by Tailscale already, but the browser shows plain
http, so passkeys, which need https, won't work; use `tailscale serve` for those).

### Don't use Funnel

`tailscale funnel` publishes a port to the whole internet. Don't use it for Lookalyke. If you must show it to someone
outside the tailnet, share the node with them through Tailscale instead.

## Your apps calling the fakes

From any machine in the tailnet, point the app at the shared address:

```bash
LOOKALYKE_URL=https://my-laptop.tail1234.ts.net
```

and use the sandbox's keys (`lookalyke env stripe --url https://my-laptop.tail1234.ts.net --token <admin token>`, or copy them
from the dashboard). Calls to the fakes (`/stripe/...`) carry the key, so they aren't subject to the dashboard's host check.
See [connecting an app](connecting-an-app.md).

## Webhooks to apps on other tailnet machines

Lookalyke sends webhooks from the machine it runs on, so it can reach any tailnet machine that machine can reach. It sends
them only to hosts on the allowed list, so add each one:

```bash
LOOKALYKE_ALLOWED_WEBHOOK_HOSTS=dev-box.tail1234.ts.net:3000,100.64.0.7:3000 \
  npx lookalyke --public-url https://my-laptop.tail1234.ts.net
```

`host:port` matches exactly; a bare `host` matches any port. You can also edit the list in the dashboard (Setup). Then set
each app's "webhooks go to" address, for example `http://dev-box.tail1234.ts.net:3000/api/webhooks/stripe`.

An app on the same machine as Lookalyke (`http://localhost:3000/...`) works without being listed only while Lookalyke is
bound to loopback, which is the `--public-url` setup above. If you bind to a tailnet address with `--host`, list it.

## Who can get in

Tailscale decides who can reach the machine (your tailnet's access policy); Lookalyke then asks them to sign in. Keep the
machine's tags and policy as tight as you would for anything holding your test keys. The admin token
(`<data folder>/admin-token`) is the owner's key for the command line: treat it like a password.
