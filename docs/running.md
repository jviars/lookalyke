# Running Lookalyke

Never point a live app at Lookalyke, and don't load real customer data. Lookalyke is a set of fake services for
development and tests. Its sandboxes keep whatever you send them, in a file on disk.

There are four ways to run it: the command line, from a checkout, as a library inside your tests, and in Docker.

## On your computer

```bash
npx lookalyke
```

This starts Lookalyke on http://127.0.0.1:4100 with the apps you had last time, keeps its data in `./.lookalyke`, and
prints the address, the dashboard, the sandbox's keys and how to stop it. It requires Node 22.14 or later.

From a source checkout, run `pnpm install && pnpm build`, then `node packages/server/dist/cli.js`.
The same CLI flags and commands apply. `pnpm --filter lookalyke start` runs the TypeScript source directly.
To try a packaged build before publishing, see [Build and verify](releasing.md#build-and-verify).

On 127.0.0.1 sign-in is skipped: anything on this machine is you. Bind to any other address, or give it a public
address that isn't this machine's, and sign-in turns on. The first visit then creates the owner account.

For a copy your team shares, [Railway](railway.md) is the recommended host. Give a shared copy an `https://` address:
passkeys only work on HTTPS, the sign-in cookie is marked `Secure` only there, and keys and test data cross the network
encrypted ([why HTTPS matters](railway.md#why-https-matters-for-a-shared-copy)).

### Start flags

| Flag | What it does |
| --- | --- |
| `--port <n>` | Default 4100. `0` picks a free port (the banner says which). |
| `--host <address>` | Default 127.0.0.1. Anything else turns sign-in on. |
| `--apps a,b,c` | The apps that are on in sandbox `main`. Others are turned off, not deleted. |
| `--seed <id>` | Start from this data (`busy-spring-week`, `card-trouble`, `empty`, or a saved one). Loaded once: if it is already the one in use, your changes stay. |
| `--memory` | Save nothing. For CI. |
| `--data <dir>` | Where the SQLite file (`lookalyke.db`) lives. Default `./.lookalyke`. |
| `--demo` | Fill the dashboard with the Busy spring week data and a day of sample activity. For screenshots, not for work. |
| `--public-url <url>` | The address people reach this copy at, when it isn't `http://<host>:<port>` (a proxy, Tailscale, Railway). |
| `--allowed-webhook-hosts a,b` | Webhooks are sent only to these. `host:port` matches exactly; a bare `host` matches any port. |
| `--require-sign-in`, `--no-sign-in` | Override the default. |
| `--auto-sandboxes` | Make a sandbox the first time a correctly shaped new key shows up. |
| `--dashboard-dir <dir>` | A built dashboard to serve. |
| `--quiet` | Print nothing. |

Flags beat environment variables, which beat the defaults.

| Environment variable | Same as |
| --- | --- |
| `LOOKALYKE_HOST`, `LOOKALYKE_PORT` (`PORT` is read too, for Railway) | `--host`, `--port` |
| `LOOKALYKE_DATA` (`RAILWAY_VOLUME_MOUNT_PATH` is the fallback) | `--data` |
| `LOOKALYKE_PUBLIC_URL` | `--public-url` |
| `LOOKALYKE_REQUIRE_SIGN_IN` (`0` is off, anything else is on) | `--require-sign-in`, `--no-sign-in` |
| `LOOKALYKE_ALLOWED_WEBHOOK_HOSTS` | `--allowed-webhook-hosts` |
| `LOOKALYKE_ALLOWED_HOSTS` | Extra host names the dashboard answers to (see [Tailscale](tailscale.md)). No flag. |
| `LOOKALYKE_AUTO_SANDBOXES` (`1`) | `--auto-sandboxes` |
| `LOOKALYKE_APPS`, `LOOKALYKE_SEED` | `--apps`, `--seed` |
| `LOOKALYKE_DASHBOARD_DIR` | `--dashboard-dir` |
| `LOOKALYKE_KEEP_DAYS` | Days of request log to keep. Default 14. Older requests and webhook deliveries are deleted at start and every hour; `0` keeps them all. |
| `LOOKALYKE_RETRY_SCALE` | 1 is Lookalyke's full webhook retry timing (1 min, 5 min, 30 min, 2 h; the same for every app). A small number is for tests. |
| `LOOKALYKE_ADMIN_TOKEN` | Use this admin token instead of making one. |
| `LOOKALYKE_TEXT_DELAY_SCALE`, `LOOKALYKE_ORDER_DELAY_SCALE` | `0` makes texts (Quo, Twilio) and ABC Supply orders finish at once. |
| `LOOKALYKE_DELAY_SCALE` | Multiplies Break things' Slow delay and fal's queue delay. `0` removes them. |

The dashboard is found in this order: `--dashboard-dir`, `LOOKALYKE_DASHBOARD_DIR`, `dist/dashboard` next to the CLI
(the packaged build), `../dashboard/dist` (a checkout after `pnpm build`). With none, the API and the fakes still work.

## Driving a running copy

The other commands talk to a copy that is already running, over HTTP, so tests, scripts and agents can drive it.

```bash
lookalyke listen --url https://... --key lk_secret_...  # bring a hosted copy's webhooks to the app on this machine
lookalyke status                                  # is it up, where, which apps are on
lookalyke apps                                    # every app and whether it is on
lookalyke apps on quo                             # turn apps on or off (also: apps off stripe resend)
lookalyke keys                                    # the sandbox's secret and public keys
lookalyke env stripe                              # the .env lines the Connect panel shows
lookalyke env --all                               # the same for every app that is on
lookalyke sandbox new feature-x                   # make a sandbox, prints its keys (also: list, delete, keys [name])
lookalyke trigger stripe                          # what stripe can make happen
lookalyke trigger stripe payment.succeeded --invoice in_1043
lookalyke text quo --from "+15550104471" "YES"    # reply as a customer
lookalyke break abc-supply slow 3s                # slow | errors | down | normal
lookalyke break stripe errors 429
lookalyke reset                                   # back to the starting data (--keep-log keeps Activity); or: reset stripe
lookalyke seed list                               # starting data; seed load busy-spring-week
lookalyke activity --limit 20 --app stripe        # recent Activity, newest last
lookalyke reset-password owner@example.com        # see below
lookalyke help
```

Things worth knowing:

- `listen` runs on your own machine, next to your app, against a copy on a server: see
  [Webhooks to your own machine](connecting-an-app.md#webhooks-to-your-own-machine-lookalyke-listen).
- Extra flags after `trigger <app> <trigger>` become the trigger's parameters. `--invoice in_1043` sends
  `{ "invoice": "in_1043" }`. Run `trigger <app>` to see an app's triggers.
- `text` finds the customer's phone by number, or adds it, then sends the message as that customer. It works for apps
  with a customer's phone (Quo, Twilio). Put `--` before a message that starts with a dash.
- `break <app> slow 3s` takes `3s`, `500ms` or `3`. `errors` takes a status (400 to 599), or keeps the last one.
- `--json` prints JSON instead of text, on every command that prints something.
- Flags every one of these takes: `--url` (default `$LOOKALYKE_URL`, else `$LOOKALYKE_PORT` on 127.0.0.1, else
  `http://127.0.0.1:4100`), `--sandbox` (default `$LOOKALYKE_SANDBOX`, else the server's own default), `--token` (an
  API key or the admin token; see below).
- Exit codes: `0` done, `1` it didn't work (the server's sentence is printed, or "Lookalyke isn't running at <url>"),
  `2` the command was typed wrong.

### Using it in CI

```bash
npx lookalyke --memory --port 4100 --quiet &
until curl -fs http://127.0.0.1:4100/_lookalyke/health >/dev/null; do sleep 0.5; done

export LOOKALYKE_URL=http://127.0.0.1:4100
export STRIPE_SECRET_KEY=$(npx lookalyke keys --json | jq -r .secretKey)
npm test
```

`--memory` saves nothing, so every run starts clean.

### Driving a copy on a server: API keys

On a copy that requires sign-in (one on Railway, or anywhere but 127.0.0.1), the easy way in for a script or an AI
agent is an **API key**. In the dashboard, open **API keys** (in the sidebar, or from Setup on a phone), press
**Create key**, name it after who will use it, and choose a sandbox, or **All sandboxes**. The key (`lk_api_...`) is
shown once, with the address and a line to paste into an agent:

```text
Lookalyke (fake APIs for testing) is at https://your-copy.example.com. Your key: lk_api_...
Start by reading https://your-copy.example.com/_lookalyke/api/agent with the header "Authorization: Bearer lk_api_...".
```

That address answers with a short guide written for an agent: which sandbox the key is for, the `.env` lines for the
apps that are on, and how to turn apps on, run triggers, text as a customer, break things, reset, load starting data and
read Activity, with curl and with the command line. The command line takes the key like the admin token:

```bash
export LOOKALYKE_URL=https://your-copy.example.com
export LOOKALYKE_API_KEY=lk_api_...
npx lookalyke status
npx lookalyke apps on stripe
npx lookalyke trigger stripe payment.succeeded
```

What a key may do:

- **A key for one sandbox** drives testing in that sandbox and nothing else: Connect and its keys, apps on and off,
  settings, triggers, the customer's phone and the test inbox, Break things, starting data and reset, Activity, and
  where its webhooks go. Naming another sandbox is refused. A `LOOKALYKE_SANDBOX` left in your environment is ignored
  for such a key; `--sandbox` with another name gets the refusal.
- **A key for all sandboxes** can do that in any sandbox (`--sandbox`, or the `x-lookalyke-sandbox` header), and can
  also list sandboxes and make new ones.
- **No key** can delete, rename or re-key a sandbox, manage people, invites, accounts or API keys, save starting data,
  or change the allowed webhook hosts. Those stay with people in the dashboard. A command that needs one of them fails
  with the server's sentence.

Revoking a key in the dashboard stops it on its next request. A key goes with its sandbox when the sandbox is deleted,
and with the person who made it when they are removed. Only a fingerprint (SHA-256) of a key is kept, so a lost key
can't be shown again: make a new one.

### The admin token

The fallback, for scripts on the same machine as the server and for anything an API key can't do. Commands are the
owner, signed in with a token instead of a password. The server makes one on its first start and keeps
it in `<data folder>/admin-token` (readable only by you). A `--memory` server keeps it in memory and also writes
`<temp folder>/lookalyke-<port>.admin-token`, removed when it stops. The command line looks for a token in this order:

1. `--token` (an API key or the admin token)
2. `LOOKALYKE_API_KEY`
3. `LOOKALYKE_ADMIN_TOKEN`
4. `<data folder>/admin-token` (the folder is `--data`, `LOOKALYKE_DATA`, or `./.lookalyke`)
5. `<temp folder>/lookalyke-<port>.admin-token`

On a copy that skips sign-in (127.0.0.1) no token is needed. If a token found in a file is turned down, the next place
is tried, and finally none. A token you gave with `--token` or the environment is never swapped for another.

### Forgot the password

```bash
lookalyke reset-password owner@example.com
```

This opens the data folder directly, so it works with the server running or stopped. With no `--password` it makes a
strong one and prints it once; with `--password <new>` (10 characters or more) it uses yours. The account is signed out
everywhere. It can't be used with `--memory`, which has no folder. In Docker:
`docker exec lookalyke lookalyke reset-password owner@example.com`.

## As a library

```ts
import { start } from "lookalyke";

const lk = await start({ memory: true, port: 0, quiet: true });

lk.url;                    // http://127.0.0.1:53211
lk.sandbox.secretKey;      // the one key every app in the sandbox accepts
lk.sandbox.publicKey;
lk.adminToken;             // what the command line sends
lk.core.loadSeed(lk.sandbox.id, "busy-spring-week");  // start from some data
await lk.stop();
```

`start` takes the same settings as the flags, by their config names: `port`, `host`, `memory`, `dataDir`, `publicUrl`,
`requireSignIn`, `allowedWebhookHosts`, `autoCreateSandboxes`, `apps`, `demo`, `retryScale`, `keepDays`,
`dashboardDir`, `allowedHosts`, `quiet`. It also takes `extraApps` (see [writing an app](writing-an-app.md)) and
`listen: false`, which doesn't open a port; call `lk.fetch(new Request(...))` instead. Set `retryScale` to something
small (the tests in this repository use `0.0005`) so webhook retries don't take minutes.

`start` doesn't read the command line, so `--seed`, and the rule that a public address that isn't this machine's turns
sign-in on, belong to the CLI; `start` itself looks only at `host` and `requireSignIn`. Its `apps` turns apps on in the
first sandbox when the data folder is new (the CLI's `--apps` also changes them on a folder that already exists).

## In Docker

```bash
docker build -t lookalyke .
docker run -p 4100:4100 -v lookalyke:/data lookalyke
```

The Docker smoke test builds the image, starts it, and checks its dashboard, health endpoint, database, and runtime user.

- The container listens on `0.0.0.0:4100`, so **sign-in is on**: open http://127.0.0.1:4100 and create the owner account.
- Data lives in `/data` (the `lookalyke` volume above). Keep the volume to keep your data. The process runs as the
  unprivileged `node` user; if the container starts as root it first makes sure `/data` is writable, then drops to `node`.
- Configure it with the environment variables above: `-e LOOKALYKE_APPS=stripe,quo`, `-e LOOKALYKE_PUBLIC_URL=...`.
- Webhooks to your app on the same computer: inside the container `localhost` is the container, so use
  `host.docker.internal` and allow it: `-e LOOKALYKE_ALLOWED_WEBHOOK_HOSTS=host.docker.internal:3000`. On Linux add
  `--add-host=host.docker.internal:host-gateway`. The same applies to a copy bound to any address other than loopback:
  only hosts on the allowed list receive webhooks.
- The command line is in the image as `lookalyke`: `docker exec lookalyke lookalyke keys`. From outside the container,
  hand over the token: `LOOKALYKE_ADMIN_TOKEN=$(docker exec lookalyke cat /data/admin-token) npx lookalyke keys`.
- Health: `GET /_lookalyke/health` answers `{ "ok": true, "version": "..." }` with no sign-in and touches no data. It is
  what the image's `HEALTHCHECK` and Railway use.

## Your data

Everything is one SQLite file, `lookalyke.db`, in the data folder (plus `-wal` and `-shm` files while it runs). To back it
up, stop Lookalyke and copy the folder, or copy the file with `sqlite3 lookalyke.db ".backup backup.db"`. The request log
keeps 14 days by default. `lookalyke reset` returns the data to its starting point.

## When something is off

- **"Port 4100 is already in use."** Lookalyke may already be running (`lookalyke status`), or something else has the
  port. Start another with `--port`.
- **"This Lookalyke answers to ..., not ..."** (421). The dashboard answers only to its own host names, to stop other web
  pages from reaching it. Set `LOOKALYKE_PUBLIC_URL` to the address you use, or `LOOKALYKE_ALLOWED_HOSTS` for extra names.
- **"Lookalyke isn't running at ..."** Nothing is listening at `--url` (or `LOOKALYKE_URL`). Start it, or fix the address.
- **"Sign in first."** from a command. The server wants an API key or its admin token: see above.
- **"That API key doesn't work."** It was revoked, its sandbox was deleted, or it was copied wrong. Make a new one.
