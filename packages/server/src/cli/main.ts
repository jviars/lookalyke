import { AdminError, resetPassword } from "../admin.js";
import { VERSION } from "../version.js";
import { flagString, parseCli, UsageError, COMMANDS, type CommandName, type Parsed } from "./args.js";
import { Client, CliError, DEFAULT_URL } from "./client.js";
import { CLIENT_COMMANDS } from "./commands.js";
import { helpText } from "./help.js";
import { dataDirOf, processIo, type Io } from "./io.js";
import { runListen } from "./listen.js";
import { runStart } from "./start.js";

/** Runs one command line and returns the exit code: 0 done, 1 it didn't work, 2 typed wrong. */
export async function runCli(argv: string[], io: Io = processIo()): Promise<number> {
  try {
    const p = parseCli(argv);
    return await dispatch(p, io);
  } catch (err) {
    if (err instanceof UsageError) {
      io.err(err.message);
      io.err("Try: lookalyke help");
      return 2;
    }
    if (err instanceof CliError || err instanceof AdminError) {
      io.err(err.message);
      return 1;
    }
    io.err(`Something went wrong: ${(err as Error)?.message ?? String(err)}`);
    return 1;
  }
}

async function dispatch(p: Parsed, io: Io): Promise<number> {
  if (p.flags.version === true || p.command === "version") {
    io.out(`lookalyke ${VERSION}`);
    return 0;
  }
  if (p.command === "help") {
    const [topic] = p.args;
    if (topic !== undefined && !(COMMANDS as readonly string[]).includes(topic)) throw new UsageError(`"${topic}" isn't a command.`);
    io.out(helpText(topic as CommandName | undefined));
    return 0;
  }
  if (p.flags.help === true) {
    io.out(helpText(p.named ? p.command : undefined));
    return 0;
  }
  if (p.command === "start") {
    if (p.args.length) throw new UsageError(`start takes no words (got "${p.args[0]}").`);
    return runStart(p, io);
  }
  if (p.command === "reset-password") return resetPasswordCommand(p, io);
  if (p.command === "listen") return runListen(p, io);

  const run = CLIENT_COMMANDS[p.command];
  if (!run) throw new UsageError(`"${p.command}" isn't a command.`);
  const client = new Client(
    {
      url: flagString(p.flags, "url") ?? io.env.LOOKALYKE_URL ?? (io.env.LOOKALYKE_PORT ? `http://127.0.0.1:${io.env.LOOKALYKE_PORT}` : DEFAULT_URL),
      sandbox: flagString(p.flags, "sandbox") ?? io.env.LOOKALYKE_SANDBOX,
      sandboxIsDefault: flagString(p.flags, "sandbox") === undefined,
      token: flagString(p.flags, "token"),
      dataFlag: flagString(p.flags, "data"),
    },
    io,
  );
  await run({ client, io, p, json: p.flags.json === true });
  return 0;
}

function resetPasswordCommand(p: Parsed, io: Io): number {
  const [email] = p.args;
  if (!email || p.args.length > 1) throw new UsageError("Usage: lookalyke reset-password <email> [--password <new>]");
  if (p.flags.memory === true) throw new UsageError("reset-password changes the data folder, and --memory has none.");
  const r = resetPassword({ dataDir: dataDirOf(flagString(p.flags, "data"), io), email, password: flagString(p.flags, "password") });
  if (p.flags.json === true) {
    io.out(JSON.stringify({ email: r.email, ...(r.generated ? { password: r.password } : {}), sessionsEnded: r.sessionsEnded }, null, 2));
    return 0;
  }
  if (r.generated) {
    io.out(`New password for ${r.email}:`);
    io.out("");
    io.out(`  ${r.password}`);
    io.out("");
    io.out("It is shown once and isn't kept anywhere. Copy it now, then change it in the dashboard.");
  } else {
    io.out(`Password changed for ${r.email}.`);
  }
  if (r.sessionsEnded) io.out(`Signed out ${r.sessionsEnded} ${r.sessionsEnded === 1 ? "session" : "sessions"}.`);
  return 0;
}
