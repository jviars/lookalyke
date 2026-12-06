import type { CommandName } from "./args.js";

interface Entry {
  usage: string[];
  summary: string;
  more?: string[];
}

export const HELP: Record<CommandName, Entry> = {
  start: {
    usage: ["lookalyke [start] [flags]"],
    summary: "Start Lookalyke (the default command). Apps and data come back as you left them.",
    more: [
      "--port <n>                   default 4100 (env LOOKALYKE_PORT, or PORT)",
      "--host <address>             default 127.0.0.1. Any other address turns sign-in on (env LOOKALYKE_HOST)",
      "--apps a,b,c                 the apps that are on in sandbox main (env LOOKALYKE_APPS)",
      "--seed <id>                  start from this data, once (env LOOKALYKE_SEED). See: lookalyke seed list",
      "--memory                     save nothing; for CI",
      "--data <dir>                 where the SQLite file lives, default ./.lookalyke (env LOOKALYKE_DATA)",
      "--demo                       fill the dashboard with a sample day of activity",
      "--public-url <url>           the address people reach this copy at (env LOOKALYKE_PUBLIC_URL)",
      "--allowed-webhook-hosts a,b  webhooks go only to these (env LOOKALYKE_ALLOWED_WEBHOOK_HOSTS)",
      "--require-sign-in | --no-sign-in",
      "--auto-sandboxes             make a sandbox the first time a new key appears",
      "--dashboard-dir <dir>        a built dashboard to serve (env LOOKALYKE_DASHBOARD_DIR)",
      "--quiet                      print nothing",
    ],
  },
  listen: {
    usage: ["lookalyke listen --url <hosted address> --key <secret key> [--forward-to http://localhost:PORT] [--allow-host <host>]"],
    summary: "Carry a hosted Lookalyke's webhooks to your app on this machine, with no tunnel. Runs until Ctrl-C.",
    more: [
      "--url <address>          the hosted Lookalyke (env LOOKALYKE_URL)",
      "--key <secret key>       the sandbox's secret key, from Connect (env LOOKALYKE_KEY)",
      "--forward-to <address>   send every webhook to this address instead of the one it was set to (path kept)",
      "--allow-host <host>      also send to this host (host or host:port); may be repeated. Without it, only",
      "                         this machine's own addresses (localhost, 127.0.0.1, ::1) are sent to.",
    ],
  },
  status: { usage: ["lookalyke status"], summary: "Is it running, at what address, and which apps are on." },
  apps: { usage: ["lookalyke apps", "lookalyke apps on|off <app...>"], summary: "List the apps, or turn some on or off." },
  keys: { usage: ["lookalyke keys"], summary: "Print the sandbox's secret and public keys." },
  env: { usage: ["lookalyke env <app>", "lookalyke env --all"], summary: "The .env lines the Connect panel shows, for one app or every app that is on." },
  sandbox: {
    usage: ["lookalyke sandbox new <name>", "lookalyke sandbox list", "lookalyke sandbox delete <name>", "lookalyke sandbox keys [name]"],
    summary: "Make, list and delete sandboxes (each has its own keys and data).",
  },
  trigger: {
    usage: ["lookalyke trigger <app>", "lookalyke trigger <app> <trigger> [--key value ...]"],
    summary: "Make something happen at an app. With no trigger, lists the app's. Extra flags go to the trigger.",
    more: ["lookalyke trigger stripe payment.succeeded --invoice in_1043"],
  },
  text: {
    usage: ['lookalyke text <app> --from <number> "<text>"'],
    summary: "Text your app as a customer (Quo, Twilio). The phone is added if it isn't there.",
    more: ["--name <name>   what to call the phone if it is new", "Put -- before a text that starts with a dash."],
  },
  break: {
    usage: ["lookalyke break <app> <normal|slow|errors|down> [3s|500|429|401]"],
    summary: "Make an app slow, error, or go down. 3s is a delay (slow); 500, 429 or 401 is the status (errors).",
    more: ["lookalyke break abc-supply slow 3s", "lookalyke break stripe errors 429", "lookalyke break stripe normal"],
  },
  reset: { usage: ["lookalyke reset [<app>] [--keep-log]"], summary: "Back to the starting data (everything, or one app)." },
  seed: { usage: ["lookalyke seed list", "lookalyke seed load <id>"], summary: "List the starting data, or load some into the sandbox." },
  activity: {
    usage: ["lookalyke activity [--limit n] [--app id]"],
    summary: "The most recent Activity, newest last: time, app, status, what happened.",
  },
  "reset-password": {
    usage: ["lookalyke reset-password <email> [--password <new>]"],
    summary: "Set an account's password in the data folder, running or not. Makes a strong one and prints it once if you give none.",
    more: ["Uses --data / LOOKALYKE_DATA to find the folder. Not available with --memory."],
  },
  version: { usage: ["lookalyke version"], summary: "Print the version." },
  help: { usage: ["lookalyke help [command]"], summary: "This text." },
};

const ORDER: CommandName[] = ["start", "listen", "status", "apps", "keys", "env", "sandbox", "trigger", "text", "break", "reset", "seed", "activity", "reset-password", "version", "help"];

export function helpText(command?: CommandName): string {
  if (command) {
    const h = HELP[command];
    return [h.summary, "", ...h.usage.map((u) => `  ${u}`), ...(h.more ? ["", ...h.more.map((m) => `  ${m}`)] : []), ...(command === "start" || command === "listen" || command === "reset-password" || command === "version" || command === "help" ? [] : ["", COMMON])].join("\n");
  }
  return [
    "Lookalyke: stand-ins for the services your app talks to.",
    "",
    "Usage",
    ...ORDER.flatMap((c) => HELP[c].usage.map((u) => `  ${u}`)),
    "",
    "Run a command with --help for its flags, for example: lookalyke start --help",
    "",
    COMMON,
    "",
    "Never point a live app at Lookalyke, and don't load real customer data.",
  ].join("\n");
}

const COMMON = [
  "Flags for the commands that talk to a running Lookalyke:",
  "  --url <address>   default $LOOKALYKE_URL, else http://127.0.0.1:4100",
  "  --sandbox <name>  default $LOOKALYKE_SANDBOX, else the server's own default",
  "  --token <token>   an API key (lk_api_..., made in the dashboard under API keys) or the admin token;",
  "                    else $LOOKALYKE_API_KEY, else $LOOKALYKE_ADMIN_TOKEN, else <data folder>/admin-token.",
  "                    A key for one sandbox acts on that sandbox only.",
  "  --json            print JSON instead of text",
  "",
  "Exit codes: 0 done, 1 it didn't work, 2 the command was typed wrong.",
].join("\n");
