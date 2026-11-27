/** Turns argv into a command, its words and its flags. Uses Node's util.parseArgs; nothing else. */
import { parseArgs } from "node:util";

/** A mistake in how the command was typed. Exit code 2. */
export class UsageError extends Error {}

/** `multiple`: may be given more than once; the values are joined with commas (read them with splitList). */
type OptionDef = { type: "string" | "boolean"; short?: string; multiple?: boolean };

/** Flags every command understands (and the only ones `trigger` keeps for itself: the rest become the trigger's params). */
const COMMON: Record<string, OptionDef> = {
  help: { type: "boolean", short: "h" },
  version: { type: "boolean", short: "v" },
  json: { type: "boolean" },
  quiet: { type: "boolean", short: "q" },
  url: { type: "string" },
  sandbox: { type: "string" },
  token: { type: "string" },
};

const OPTIONS: Record<string, OptionDef> = {
  ...COMMON,
  // start
  port: { type: "string" },
  host: { type: "string" },
  apps: { type: "string" },
  seed: { type: "string" },
  memory: { type: "boolean" },
  data: { type: "string" },
  demo: { type: "boolean" },
  "public-url": { type: "string" },
  "allowed-webhook-hosts": { type: "string" },
  "no-sign-in": { type: "boolean" },
  "require-sign-in": { type: "boolean" },
  "auto-sandboxes": { type: "boolean" },
  "dashboard-dir": { type: "string" },
  // client commands
  all: { type: "boolean" },
  "keep-log": { type: "boolean" },
  limit: { type: "string" },
  app: { type: "string" },
  from: { type: "string" },
  name: { type: "string" },
  password: { type: "string" },
  // listen
  key: { type: "string" },
  "forward-to": { type: "string" },
  "allow-host": { type: "string", multiple: true },
};

export const COMMANDS = ["start", "listen", "apps", "keys", "env", "sandbox", "trigger", "text", "break", "reset", "seed", "activity", "status", "reset-password", "version", "help"] as const;
export type CommandName = (typeof COMMANDS)[number];

export interface Parsed {
  command: CommandName;
  /** False when no command was typed and `start` is assumed. */
  named: boolean;
  /** The words after the command. */
  args: string[];
  flags: Record<string, string | boolean | undefined>;
  /** `trigger` only: every other --key value. */
  params: Record<string, string>;
}

export function parseCli(argv: string[]): Parsed {
  const first = scan(argv, OPTIONS);
  const named = first.positionals[0];
  if (named !== undefined && !(COMMANDS as readonly string[]).includes(named)) {
    throw new UsageError(`"${named}" isn't a command.`);
  }
  const command = (named ?? "start") as CommandName;
  // `trigger --from x` means the trigger's own parameter, not the `text` command's flag.
  const result = command === "trigger" ? scan(argv, COMMON, true) : first;
  if (result.unknown.length) throw new UsageError(`Unknown option ${result.unknown[0]}.`);
  return { command, named: named !== undefined, args: result.positionals.slice(named === undefined ? 0 : 1), flags: result.flags, params: result.params };
}

function scan(argv: string[], options: Record<string, OptionDef>, collectParams = false) {
  let parsed;
  try {
    parsed = parseArgs({ args: argv, options, allowPositionals: true, strict: false, tokens: true });
  } catch (err) {
    throw new UsageError((err as Error).message);
  }
  const flags: Parsed["flags"] = {};
  const positionals: string[] = [];
  const params: Record<string, string> = {};
  const unknown: string[] = [];
  const tokens = parsed.tokens ?? [];
  let seenCommand = false;
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i]!;
    if (t.kind === "positional") {
      positionals.push(t.value);
      seenCommand = true;
      continue;
    }
    if (t.kind !== "option") continue;
    const def = options[t.name];
    if (def) {
      if (def.type === "boolean") {
        flags[t.name] = true;
      } else {
        if (typeof t.value !== "string") throw new UsageError(`--${t.name} needs a value.`);
        const before = flags[t.name];
        flags[t.name] = def.multiple && typeof before === "string" ? `${before},${t.value}` : t.value;
      }
      continue;
    }
    // Not one of ours. After `trigger`, `--invoice in_1043` and `--invoice=in_1043` are the trigger's parameters.
    if (collectParams && seenCommand) {
      let value: string;
      if (typeof t.value === "string") value = t.value;
      else if (tokens[i + 1]?.kind === "positional") value = (tokens[++i] as { value: string }).value;
      else value = "true";
      params[t.name] = value;
    } else {
      unknown.push(t.rawName);
    }
  }
  return { flags, positionals, params, unknown };
}

/** A flag as a string, or undefined. */
export const flagString = (flags: Parsed["flags"], name: string): string | undefined => {
  const v = flags[name];
  return typeof v === "string" ? v : undefined;
};

/** "a, b,,c" -> ["a","b","c"] */
export const splitList = (v: string | undefined): string[] | undefined => (v === undefined ? undefined : v.split(",").map((s) => s.trim()).filter(Boolean));
