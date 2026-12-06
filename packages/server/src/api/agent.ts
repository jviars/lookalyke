/**
 * `GET /agent`: a short guide, in Markdown, for an AI agent that was handed this copy's address and an API key. It
 * says what Lookalyke is, which sandbox the caller is driving, what to paste into the app under test, and how to do
 * each thing with curl and with the CLI. Built from the real routes and values, and test/agent-guide.test.ts runs its
 * curl lines, so it can't drift. It never contains the API key itself: the caller already has it.
 */
import type { Context, Hono } from "hono";
import { connectAll } from "../connect.js";
import type { SandboxRow } from "../store.js";
import { connectApp, connectInfo } from "./dto.js";
import { sandboxOf, seedsFor, type Deps } from "./util.js";

/** The apps the examples use. They are built in, so every copy has them. */
const EX = { app: "stripe", trigger: "payment.succeeded", phone: "quo", inbox: "resend", seed: "busy-spring-week" };

/** A curl line against the control API, written with the two variables the guide asks the agent to set. */
export function curlLine(method: string, route: string, body?: unknown): string {
  const parts = ["curl -s"];
  if (method !== "GET") parts.push(`-X ${method}`);
  parts.push(`"$LK${route}"`, '-H "$AUTH"');
  if (body !== undefined) parts.push(`-H "Content-Type: application/json" -d '${JSON.stringify(body)}'`);
  return parts.join(" ");
}

function guide(c: Context, deps: Deps, sb: SandboxRow): string {
  const { core, auth } = deps;
  const caller = auth.resolve(c);
  const base = core.publicUrl.replace(/\/+$/, "");
  const scoped = !!caller.apiKey?.sandboxId;
  const allKey = caller.mode === "apikey" && !scoped;
  const enabled = core.store.enabledApps(sb.id).filter((id) => core.apps.has(id));
  const connect = connectAll(
    enabled.map((id) => connectApp(core, core.apps.get(id)!)),
    sb,
    core.publicUrl,
    connectInfo(core, sb),
  );
  const seeds = seedsFor(c, deps);
  const L: string[] = [];
  const p = (...lines: string[]) => L.push(...lines);
  const code = (lang: string, ...lines: string[]) => p("```" + lang, ...lines, "```", "");

  p(`# Lookalyke at ${base}`, "");
  p(
    "Lookalyke stands in for the third-party services an app talks to: Stripe, Twilio, Resend, OpenAI and more. Each fake answers at its own path on this address with the real service's request and response shapes, keeps what it is sent, sends webhooks, and can be made slow or broken on purpose. Nothing here is real: no money moves, no text or email leaves.",
    "",
  );
  if (caller.mode === "apikey") {
    p(
      scoped
        ? `Your API key is for the sandbox \`${sb.id}\` only. Every call below acts on it; you don't need to name it.`
        : `Your API key works in every sandbox. This guide shows \`${sb.id}\`. To act on another, add \`-H "x-lookalyke-sandbox: <id>"\` to a call (the CLI: \`--sandbox <id>\`); without it, calls go to \`${sb.id}\`.`,
      "",
    );
  } else {
    p(`You are signed in as ${caller.mode === "admin" ? "the admin token" : caller.mode === "local" ? "this computer (sign-in is off)" : "a person"}. This guide shows the sandbox \`${sb.id}\`.`, "");
  }

  p("## Set up your shell", "");
  p("Send your key on every call as `Authorization: Bearer <key>`. Set these once; every example below uses them:", "");
  code("sh", `export LOOKALYKE_URL=${base}`, "export LOOKALYKE_API_KEY=<the key you were given>", 'LK="$LOOKALYKE_URL/_lookalyke/api"', 'AUTH="Authorization: Bearer $LOOKALYKE_API_KEY"');
  p("The CLI reads the same two variables, so `npx lookalyke <command>` needs no flags. Without them, pass `--url <address> --token <key>`. Every answer is JSON, and an error is `{ \"error\": \"<a plain sentence>\" }`.", "");

  p("## Point the app under test here", "");
  if (connect.apps.length) {
    p(`These apps are on in \`${sb.id}\`: ${connect.apps.map((a) => `${a.appName} (\`${a.appPath}\`)`).join(", ")}. Put these lines in the app's .env (or wherever it reads its keys):`, "");
    code("env", ...connect.env.split("\n"));
  } else {
    p(`No apps are on in \`${sb.id}\` yet. Turn one on (below), then ask again for its lines.`, "");
  }
  p("The same values as JSON, with a harmless `tryIt` command per app that proves the address and key work:", "");
  code("sh", curlLine("GET", "/connect"), curlLine("GET", `/connect/${EX.app}`), `npx lookalyke env --all`);

  p("## Apps", "");
  p("Every app, whether it is on, its parts and what it can make happen:", "");
  code("sh", curlLine("GET", "/apps"));
  p(`One app, with notes on where it differs from the real service and the webhook events it sends (read these before relying on an edge case):`, "");
  code("sh", curlLine("GET", `/apps/${EX.app}`));
  p("Turn an app on or off (an app that is off turns away every request):", "");
  code("sh", curlLine("PUT", `/apps/${EX.app}`, { on: true }), `npx lookalyke apps on ${EX.app}`);
  p(`Ids: ${[...core.apps.values()].map((d) => `\`${d.id}\``).join(", ")}.`, "");

  p("## Starting data and reset", "");
  p(`Load a set of starting data (customers, invoices, texts) into the sandbox. Ids: ${seeds.map((s) => `\`${s.id}\``).join(", ")}.`, "");
  code("sh", curlLine("GET", "/seeds"), curlLine("POST", `/seeds/${EX.seed}/load`), `npx lookalyke seed load ${EX.seed}`);
  p("Put everything back to the starting data (`keepLog` keeps Activity), or just one app:", "");
  code("sh", curlLine("POST", "/reset", { keepLog: false }), curlLine("POST", `/apps/${EX.app}/reset`), "npx lookalyke reset", `npx lookalyke reset ${EX.app}`);

  p("## Make something happen", "");
  p(`Triggers act like the outside world: a customer pays, a card is declined, someone texts back. Each sends the webhooks the real service would. The \`hint\` says what it will act on. Most need no params; some take them, like Stripe's payment triggers (\`{"params":{"invoice":"in_1043"}}\`).`, "");
  code("sh", curlLine("GET", `/apps/${EX.app}/triggers`), curlLine("POST", `/apps/${EX.app}/triggers/${EX.trigger}`, { params: {} }), `npx lookalyke trigger ${EX.app}`, `npx lookalyke trigger ${EX.app} ${EX.trigger} --invoice in_1043`);
  p("Some apps have settings for what happens next, like how Stripe answers the next card payment (`cardOutcome`: `success`, `declined`, `insufficient_funds` or `expired`; `cardScope`: `next` or `every`). `GET` the same address to read them:", "");
  code("sh", curlLine("PUT", `/apps/${EX.app}/settings`, { patch: { cardOutcome: "declined", cardScope: "next" } }));

  p("## Text the app as a customer", "");
  p(`Apps with a customer's phone (${[...core.apps.values()].filter((d) => d.phone).map((d) => `\`${d.id}\``).join(", ")}). Add the phone once; the answer is the phone, and its \`id\` is what you send from (set \`PHONE_ID\` to it). The app gets the inbound webhook. The CLI adds the phone for you.`, "");
  code(
    "sh",
    curlLine("POST", `/apps/${EX.phone}/phones`, { number: "+15555550123", name: "Pat Lee" }),
    curlLine("POST", `/apps/${EX.phone}/phones/$PHONE_ID/messages`, { text: "Is Tuesday still OK?" }),
    `npx lookalyke text ${EX.phone} --from +15555550123 "Is Tuesday still OK?"`,
  );
  p(`Read the conversation with \`GET /apps/${EX.phone}/phones\`. Email the app sent lands in a test inbox (${[...core.apps.values()].filter((d) => d.inbox).map((d) => `\`${d.id}\``).join(", ")}):`, "");
  code("sh", curlLine("GET", `/apps/${EX.inbox}/inbox`));

  p("## Break things", "");
  p("Make an app (or one part, like `google:gemini`) slow, fail, or go down, to test how the app copes. `mode` is `normal`, `slow` (with `delaySec`, 0 to 60), `errors` (with `errorStatus`, 400 to 599) or `down`.", "");
  code("sh", curlLine("PUT", `/behavior/${EX.app}`, { mode: "errors", errorStatus: 429 }), curlLine("PUT", `/behavior/${EX.app}`, { mode: "normal" }), `npx lookalyke break ${EX.app} errors 429`, `npx lookalyke break ${EX.app} slow 3s`, `npx lookalyke break ${EX.app} normal`);

  p("## Activity", "");
  p("Every request the app made and every webhook sent, newest first: a plain `sentence`, the `status`, and the request and response. A webhook row can be sent again.", "");
  code("sh", curlLine("GET", "/activity?limit=20"), curlLine("POST", "/activity/<row id>/resend"), curlLine("DELETE", "/activity"), "npx lookalyke activity --limit 20");
  p(`Live, as Server-Sent Events: \`curl -N "$LOOKALYKE_URL/_lookalyke/events" -H "$AUTH"\`.`, "");

  p("## Webhooks", "");
  p(`Where an app's webhooks go, for this sandbox. They are signed with the secret in the .env lines above. Lookalyke only sends to hosts on its allowed list (\`GET /webhook-hosts\`; a person changes it in Setup). A hosted Lookalyke can't reach \`localhost\`: run \`npx lookalyke listen --url $LOOKALYKE_URL --key <the sandbox's secret key> --forward-to http://localhost:<port>\` next to the app.`, "");
  code("sh", curlLine("PUT", `/apps/${EX.app}/webhook-target`, { url: "https://your-app.example.com/webhooks/stripe" }), curlLine("GET", "/webhook-hosts"));

  if (allKey) {
    p("## Sandboxes", "");
    p("Each sandbox has its own keys, data and Activity. Your key can list them and make new ones (a person deletes them):", "");
    code("sh", curlLine("GET", "/sandboxes"), curlLine("POST", "/sandboxes", { name: "agent-run-1" }), "npx lookalyke sandbox new agent-run-1");
  }

  p("## What this key can't do", "");
  if (caller.mode !== "apikey") p("Nothing is held back from you. An API key gets less: see API.md.", "");
  else
    p(
      scoped
        ? `Anything outside \`${sb.id}\` (another sandbox, listing or making sandboxes), people and invites, accounts, API keys, saving starting data and the allowed-hosts list. Ask a person to do those in the dashboard.`
        : "Deleting or renaming a sandbox, or rotating its keys; people and invites; accounts; API keys; saving starting data and the allowed-hosts list. Ask a person to do those in the dashboard.",
      "",
    );

  p("## More", "");
  p(
    "- The whole control API, and what an API key may call: https://github.com/jviars/lookalyke/blob/main/packages/server/API.md",
    "- The CLI: `npx lookalyke help`, and `npx lookalyke <command> --help`.",
    `- This guide, again: \`curl -s "$LK/agent" -H "$AUTH"\`.`,
    "",
  );
  return L.join("\n");
}

export function mountAgentGuide(api: Hono, deps: Deps) {
  api.get("/agent", (c) => {
    const sb = sandboxOf(c, deps);
    return c.body(guide(c, deps, sb), 200, { "content-type": "text/markdown; charset=utf-8" });
  });
}
