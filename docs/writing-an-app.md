# Writing an app

An *app* is one fake service: Stripe, Twilio, your company's internal billing API. Every app, built in or from the
community, has the same shape, made with `defineApp` (`packages/server/src/define-app.ts`). This page builds a small one,
Acme Tickets, piece by piece. The full file is at the end, and it is the one `packages/server/test/writing-an-app.test.ts`
runs, so what you read here works.

## What happens to a request

A request to `<address>/acme/v1/tickets` goes through these steps before your code sees it:

1. Lookalyke finds the **sandbox** from the key, in the place your `auth` says the real service carries it.
2. It checks the app is **turned on** in that sandbox, and, for a public key, that `publicKeyAllows` says yes.
3. It applies **Break things**: Slow waits, Errors answers in your `error` format, Down drops the connection.
4. **Your route runs.** It reads and changes `lk.state`.
5. The request is **logged** for Activity (bodies kept, secrets hidden), `lk.state` is **saved**, and the dashboard is told.

So your routes only describe the service. Keys, sandboxes, Break things, logging and saving come for free.

## The pieces

**Identity.** `id` and `path` must agree: the path is `/` plus the id (`"acme"` and `"/acme"`), because requests are
routed by their first path segment. `name` is what people read. `category` groups it in the Apps list and decides how its
rows are tagged in Activity: `Payments`, `Texting and calls`, `Email` and `AI` get their own filters; anything else (use
`Work tools`) is "other". `summary` is the line under its name on the Apps page.

**Auth** (`auth`). A list of places the real service carries its key; the first one that yields a known key wins.
`bearer` (`Authorization: Bearer <key>`), `basic-user` (Stripe's `curl -u key:`), `basic-pass` (Twilio's auth token,
Mailgun's `api:key`), `raw-authorization` (Quo: the key bare), `header` with a `name` (`x-api-key`),
`authorization-prefix` (fal's `Key <key>`), `query` with a `name` (`?key=`), `aws-sigv4` (the access key ID of an AWS
Signature V4 header or presigned URL) and `digest-user` (the username of HTTP Digest, MongoDB Atlas's API keys). Basic
credentials are also tried form-decoded, as OAuth clients send them (RFC 6749). A sandbox has one secret key and one public
key; a public key may do only what `publicKeyAllows(method, path)` says (default: nothing). With `aws-sigv4` and
`digest-user` the identifier is the PUBLIC key and the secret key never travels: the app must check the signature or
Digest response itself before answering (see `src/apps/aws/auth.ts` and `src/apps/mongodb-atlas`).

**Errors** (`error`). Called with a status and a plain sentence when Lookalyke itself refuses a request (unknown key, app
turned off, Break things' Errors mode). Answer in the real service's error format, so your client's error handling is
exercised for real.

**State** (`state`, `lk.state`). Fresh records for a new sandbox, as plain JSON (it is saved as text, per sandbox). Change
`lk.state` freely in a route; it is saved when the request ends. `settings()` is the same idea for values the dashboard
controls (Stripe's "next card payment" outcome), read as `lk.settings`.

**Routes** (`routes(app)`). `app` is a [Hono](https://hono.dev) router; paths are relative to `path` (`/v1/tickets`, not
`/acme/v1/tickets`). Read the request with `readBody(c)` (JSON, form, and Stripe's `a[b][0]=x` nesting all work), answer
with `json(body, status)`, and get the context with `lkOf(c)`.

**The context** (`lk`). `lk.state`, `lk.settings`; `lk.id("tkt")` for a readable id; `lk.now()` for the clock (tests and
demos can move it); `lk.token(prefix)` for an access token an OAuth app issues; `lk.sandbox`, `lk.publicUrl`, `lk.appUrl`;
`lk.behavior()` for Break things; `lk.stateOf("other-app")` to read another app's records (OpenAI and Anthropic share reply
rules this way).

**Say what happened** (`lk.note`, `describe`). Activity shows a plain sentence first. Call `lk.note({ sentence, title })`
from a route, or give `describe` a function that makes a default for routes that didn't. Add `why` (text plus the setting
that caused it), or `attention: true` to pin a row to "Needs a look".

**Webhooks** (`lk.emit`, `sign`, `events`). `lk.emit({ type, payload })` sends a webhook the way the real service would: to
the address set for the app in the sandbox, signed, retried after 1, 5, 30 minutes and 2 hours, and shown in Activity with
what your app answered. `payload` is sent as the JSON body (`form: true` sends it form-encoded, as Twilio does). `sign`
returns the headers that prove it came from the service, from the sandbox's signing secret (`whsec_...`, also
`lk.webhookSecret()`), so your app's signature check passes unchanged. It is called on every try and is told which one
(`attempt`, `firstSentAt`, and the last try's `lastStatus` or `lastError`), for a service that says so in a header, as
Square does. If the service stamps the body itself with the time of each try (Linear's `webhookTimestamp`), give the app
a `restamp({ body, attempt, nowMs })` that returns the body to send this time. `events` lists the names the Webhooks tab can
filter by. Webhooks go only to hosts on the allowed list.

**Triggers** (`triggers`). Things that happen at the service without your app asking: a payment lands, a ticket closes.
Each has an `id`, a `label`, a `hint` read from the app's own records, and `run(lk, params)` which returns `{ message }`
or throws an `Error` whose message is shown to the person. They appear under "Make something happen" in the dashboard and
run from the command line: `lookalyke trigger acme ticket.closed --id tkt_...` (extra flags arrive as `params`).

**Seeds** (`seeds`). `seeds: { "busy-spring-week": (lk) => { ... } }` fills `lk.state` when that starting data is loaded.
The built-in seeds are `busy-spring-week` and `card-trouble`; give your app data for the ones that make sense.

**Panels.** What the dashboard shows beyond Requests and Webhooks: `data` (the Saved data tab: collections of records),
`phone` (a customer's phone, for texting services), `inbox` (a test inbox, for email services).

**Docs for people** (`notes`). Strings on how this fake differs from the real service. Write down what isn't covered.

**Other hooks.** `partOf(path)` for an app made of parts (Google), and `open` for browser-facing paths that carry no key
(OAuth consent pages; the sandbox must be found from the request itself, never guessed).

## The whole app

```ts
// acme-app.ts
import { defineApp, json, lkOf, readBody, type Trigger } from "lookalyke";

interface Ticket {
  id: string;
  subject: string;
  status: "open" | "closed";
  created: number;
}
interface State {
  tickets: Ticket[];
}

const errorBody = (status: number, message: string) => json({ error: { code: `http_${status}`, message } }, status);

const closeTicket: Trigger<State> = {
  id: "ticket.closed",
  label: "A ticket is closed",
  // Read from the app's own records, so it names something real.
  hint: (lk) => {
    const open = lk.state.tickets.find((t) => t.status === "open");
    return open ? `Acme Tickets \u00b7 ${open.subject}` : "Acme Tickets \u00b7 no open ticket";
  },
  run(lk, params) {
    const ticket = params.id ? lk.state.tickets.find((t) => t.id === params.id) : lk.state.tickets.find((t) => t.status === "open");
    if (!ticket) throw new Error(params.id ? `There is no ticket ${params.id} in this sandbox.` : "There is no open ticket to close.");
    ticket.status = "closed";
    lk.emit({ type: "ticket.closed", payload: { id: ticket.id, subject: ticket.subject }, sentence: "Sent ticket.closed" });
    return { message: `Closed \u201c${ticket.subject}\u201d and sent ticket.closed.` };
  },
};

export default defineApp<State>({
  id: "acme",
  name: "Acme Tickets",
  path: "/acme",
  category: "Work tools",
  summary: "Support tickets, with a webhook when one closes.",

  // Where the real service carries its key. The first extractor that finds a known key wins.
  auth: [{ kind: "bearer" }, { kind: "header", name: "x-acme-key" }],

  // The service's own error format: used for a refused key, an app that is turned off, and Break things' Errors mode.
  error: (status, message) => errorBody(status, message),

  // Fresh records for a sandbox. Must be plain JSON: it is saved as text.
  state: () => ({ tickets: [] }),

  routes(app) {
    app.post("/v1/tickets", async (c) => {
      const lk = lkOf<State>(c);
      const body = await readBody(c);
      if (!body.subject) return errorBody(400, "subject is required");
      const ticket: Ticket = { id: lk.id("tkt"), subject: String(body.subject), status: "open", created: lk.now() };
      lk.state.tickets.push(ticket);
      // Say what happened in plain words, for Activity.
      lk.note({ sentence: `Opened ticket \u201c${ticket.subject}\u201d`, title: "Open a ticket" });
      // Send the webhook the real service would.
      lk.emit({ type: "ticket.created", payload: { id: ticket.id, subject: ticket.subject }, sentence: "Sent ticket.created" });
      return json(ticket, 201);
    });

    app.get("/v1/tickets", (c) => json({ data: lkOf<State>(c).state.tickets }));

    app.get("/v1/tickets/:id", (c) => {
      const ticket = lkOf<State>(c).state.tickets.find((t) => t.id === c.req.param("id"));
      return ticket ? json(ticket) : errorBody(404, "No such ticket");
    });
  },

  // How the real service signs a webhook, so your signature check passes unchanged.
  sign: ({ secret, body, timestamp }) => ({
    "acme-signature": `t=${timestamp},v1=${createHmac("sha256", secret).update(`${timestamp}.${body}`).digest("hex")}`,
  }),
  events: ["ticket.created", "ticket.closed"],

  // What can happen without your app asking: `lookalyke trigger acme ticket.closed`, or a button in the dashboard.
  triggers: [closeTicket],

  // Starting data, by the seed's id.
  seeds: {
    "busy-spring-week": (lk) => {
      lk.state.tickets = [
        { id: "tkt_seed0001", subject: "Roof leak at 14 Orchard Lane", status: "open", created: lk.now() - 86_400_000 },
        { id: "tkt_seed0002", subject: "Gutter quote for Maple Ridge HOA", status: "open", created: lk.now() - 3_600_000 },
      ];
    },
  },

  // A sentence and title for any route that didn't call lk.note.
  describe: ({ method, path, status }) => ({
    sentence: status >= 400 ? `Acme turned down a request (${status})` : `Your app asked Acme about tickets`,
    title: `${method === "GET" ? "Read" : "Change"} ${path.split("/").filter(Boolean).pop() ?? "tickets"}`,
  }),

  // The dashboard's Saved data tab.
  data: {
    collections: (lk) => [
      {
        id: "tickets",
        label: "Tickets",
        records: lk.state.tickets.map((t) => ({ id: t.id, primary: t.subject, secondary: t.status, meta: new Date(t.created).toDateString(), tone: t.status === "open" ? "warn" : "ok" })),
      },
    ],
  },

  // How this fake differs from the real service.
  notes: ["Tickets are never assigned or emailed; closing one only sends the webhook."],
});
```

## Loading it

Today a community app is loaded **from code**, through `extraApps`:

```ts
import { start } from "lookalyke";
import acme from "./acme-app.js";

const lk = await start({ extraApps: [acme], apps: ["stripe", "acme"] });
```

- `extraApps` adds apps on top of the built-in ones. They run inside Lookalyke's own process, with the same access it has;
  only run apps you trust. The API and `lookalyke apps` mark them `community: true`; every built-in app is `false`.
- A new app starts **off**, except that `apps` (the apps that are on in the first sandbox of a *new* data folder) can list
  it. On a data folder that already exists, turn it on from the dashboard's Apps page or with `lookalyke apps on acme`.
- In the dashboard it looks like a built-in app. It has a card on the Apps page under its `category`, with its
  `summary` and its initials for a logo, and an entry in the sidebar while it is on. Its own page has Requests,
  Webhooks, Saved data, How it behaves and its triggers under Make something happen.
- Connect shows only its address and the sandbox's key, as `ACME_TICKETS_API_KEY` (`lookalyke env acme` prints them).
  Its webhook secret is available in code as `lk.webhookSecret()`.

What does **not** exist yet:

- The `lookalyke` command has no option to load an app from a file, a package or a folder. Start Lookalyke from your own
  script, as above.
- **Installing an app** from npm or GitHub is not built.
- There is no sandbox around a community app's code. Treat it like any dependency.

## Testing it

Start a real server in memory and call it. `packages/server/test/helpers.ts` has the small helpers this repository's tests use:

```ts
import { start } from "lookalyke";
import acme from "./acme-app.js";

const srv = await start({
  memory: true,       // nothing saved
  port: 0,            // any free port
  quiet: true,
  retryScale: 0.0005, // webhook retries in milliseconds, not minutes
  extraApps: [acme],
  apps: ["acme"],
});

const res = await fetch(`${srv.url}/acme/v1/tickets`, {
  method: "POST",
  headers: { authorization: `Bearer ${srv.sandbox.secretKey}`, "content-type": "application/json" },
  body: JSON.stringify({ subject: "Broken hinge" }),
});
// res.status === 201

srv.core.activity(srv.sandbox.id, { appId: "acme" })[0].sentence;   // "Opened ticket “Broken hinge”"
await srv.stop();
```

Inside this repository, use `startTestServer` and `receiver` (a tiny HTTP server that records webhooks, for checking
what you sent and how it was signed) from `packages/server/test/helpers.ts`; `test/writing-an-app.test.ts` is the example,
and `test/apps/*.test.ts` are the built-in apps' tests. A test worth writing for every route: that the answer matches what
the real service's own SDK expects. The built-in tests drive each service's official SDK against the fake for that reason.

## Adding a built-in app to this repository

A built-in app lives in `packages/server/src/apps/<id>/index.ts`, is listed in `packages/server/src/registry.ts`, and
needs three more things the dashboard reads: its entry in `packages/server/src/connect.ts` (the Connect fields and the
`.env` names), its catalog entry in `packages/dashboard/src/data/catalog.ts`, and a test in `packages/server/test/apps/`.
Keep the server's Connect fields and the dashboard's catalog in step; the comment at the top of `src/connect.ts` says how.
