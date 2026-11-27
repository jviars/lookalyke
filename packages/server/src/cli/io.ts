import path from "node:path";

/** What a command needs from the outside, so tests can hand it their own. */
export interface Io {
  /** Print a line to standard output. */
  out(text: string): void;
  /** Print a line to standard error. */
  err(text: string): void;
  env: NodeJS.ProcessEnv;
  cwd: string;
  /** Width to fit tables into. */
  columns: number;
  fetch?: typeof fetch;
  /** Stops a command that runs until Ctrl-C (listen). Without it, Ctrl-C does. */
  signal?: AbortSignal;
}

export function processIo(): Io {
  return {
    out: (t) => process.stdout.write(`${t}\n`),
    err: (t) => process.stderr.write(`${t}\n`),
    env: process.env,
    cwd: process.cwd(),
    columns: process.stdout.columns || 100,
  };
}

/** The data folder, the way the server finds it: --data, LOOKALYKE_DATA, a Railway volume, then ./.lookalyke. */
export function dataDirOf(flag: string | undefined, io: Pick<Io, "env" | "cwd">): string {
  return path.resolve(io.cwd, flag ?? io.env.LOOKALYKE_DATA ?? io.env.RAILWAY_VOLUME_MOUNT_PATH ?? ".lookalyke");
}

/** Plain aligned columns. The last column is cut to fit `width`. */
export function table(rows: string[][], width = 100, gap = 2): string[] {
  if (!rows.length) return [];
  const cols = Math.max(...rows.map((r) => r.length));
  const widths = Array.from({ length: cols }, (_, c) => Math.max(...rows.map((r) => (r[c] ?? "").length)));
  const lastStart = widths.slice(0, -1).reduce((a, w) => a + w + gap, 0);
  const room = Math.max(20, width - lastStart);
  return rows.map((r) =>
    r
      .map((cell, c) => {
        if (c === cols - 1) return cell.length > room ? `${cell.slice(0, room - 1)}\u2026` : cell;
        return cell.padEnd(widths[c]! + gap);
      })
      .join("")
      .trimEnd(),
  );
}
