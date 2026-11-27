/**
 * `lookalyke listen`: carries webhooks from a hosted Lookalyke to an app on a developer's own machine, with no tunnel.
 * The listener keeps `GET /_lookalyke/relay` open (Server-Sent Events, its sandbox's secret key as the Bearer); a
 * delivery to a private address goes down that stream, and the listener posts it to the app and reports the answer to
 * `POST /_lookalyke/relay/result`. Any listener of the sandbox may take a delivery; one that drops gives its deliveries
 * back to the waiting ones.
 */
import { makeId } from "./ids.js";

export interface RelayRequest {
  id: string;
  /** For the listener's printout: "quo message.delivered". */
  app: string;
  event: string;
  url: string;
  method: "POST";
  headers: Record<string, string>;
  body: string;
}

/** What the listener reports: the app's status (null when it couldn't be reached), its answer, and how long it took. */
export interface RelayOutcome {
  status: number | null;
  body: string;
  tookMs: number;
  error: string | null;
}

export type RelayResult = { outcome: RelayOutcome; machine: string } | { dropped: true } | { timedOut: true; machine: string };

export interface Listener {
  id: string;
  sandboxId: string;
  machine: string;
  since: number;
  inFlight: Set<string>;
  send: (event: string, data: unknown) => void;
  close: () => void;
}

/** How long a listener has to report what the app answered (it gives the app 10 seconds). */
export const REPORT_MS = 30_000;

export class Relay {
  private bySandbox = new Map<string, Set<Listener>>();
  private pending = new Map<string, { listener: Listener; resolve: (r: RelayResult) => void; timer: ReturnType<typeof setTimeout> }>();

  /** `onChange` runs when a sandbox's listeners come or go. */
  constructor(private onChange: (sandboxId: string) => void) {}

  connected(sandboxId: string): boolean {
    return (this.bySandbox.get(sandboxId)?.size ?? 0) > 0;
  }

  /** The machines listening for a sandbox, for the dashboard. */
  machines(sandboxId: string): string[] {
    return [...new Set([...(this.bySandbox.get(sandboxId) ?? [])].map((l) => l.machine))];
  }

  add(sandboxId: string, machine: string, send: Listener["send"], close: Listener["close"]): Listener {
    const l: Listener = { id: makeId("lsn", 10), sandboxId, machine, since: Date.now(), inFlight: new Set(), send, close };
    let set = this.bySandbox.get(sandboxId);
    if (!set) this.bySandbox.set(sandboxId, (set = new Set()));
    set.add(l);
    this.onChange(sandboxId);
    return l;
  }

  /** A listener went away: what it was carrying goes back to waiting. */
  remove(l: Listener) {
    const set = this.bySandbox.get(l.sandboxId);
    if (!set?.delete(l)) return;
    if (!set.size) this.bySandbox.delete(l.sandboxId);
    for (const id of l.inFlight) this.settle(id, { dropped: true });
    this.onChange(l.sandboxId);
  }

  /** Hands a delivery to the least busy listener. Null when none is connected. */
  send(sandboxId: string, req: RelayRequest): Promise<RelayResult> | null {
    const set = this.bySandbox.get(sandboxId);
    if (!set?.size) return null;
    const l = [...set].sort((a, b) => a.inFlight.size - b.inFlight.size)[0]!;
    return new Promise<RelayResult>((resolve) => {
      const timer = setTimeout(() => this.settle(req.id, { timedOut: true, machine: l.machine }), REPORT_MS);
      timer.unref?.();
      this.pending.set(req.id, { listener: l, resolve, timer });
      l.inFlight.add(req.id);
      l.send("delivery", req);
    });
  }

  /** The listener's report. False when that delivery isn't out with one of this sandbox's listeners. */
  report(sandboxId: string, id: string, outcome: RelayOutcome): boolean {
    const p = this.pending.get(id);
    if (!p || p.listener.sandboxId !== sandboxId) return false;
    this.settle(id, { outcome, machine: p.listener.machine });
    return true;
  }

  private settle(id: string, r: RelayResult) {
    const p = this.pending.get(id);
    if (!p) return;
    this.pending.delete(id);
    clearTimeout(p.timer);
    p.listener.inFlight.delete(id);
    p.resolve(r);
  }

  /** Keys rotated or the sandbox deleted: its listeners are let go (they must reconnect with the new key). */
  closeAll(sandboxId: string) {
    for (const l of [...(this.bySandbox.get(sandboxId) ?? [])]) {
      l.close();
      this.remove(l);
    }
  }

  /** A sandbox was renamed: its listeners keep working under the new id. */
  move(from: string, to: string) {
    const set = this.bySandbox.get(from);
    if (!set || from === to) return;
    this.bySandbox.delete(from);
    for (const l of set) l.sandboxId = to;
    this.bySandbox.set(to, new Set([...(this.bySandbox.get(to) ?? []), ...set]));
  }
}
