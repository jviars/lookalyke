/** A tiny pub/sub for the live stream (`/_lookalyke/events`). One channel per sandbox. */
export type HubMessage = { event: string; data: unknown };
type Listener = (m: HubMessage) => void;

export class Hub {
  private listeners = new Map<string, Set<Listener>>();

  subscribe(sandboxId: string, l: Listener): () => void {
    let set = this.listeners.get(sandboxId);
    if (!set) this.listeners.set(sandboxId, (set = new Set()));
    set.add(l);
    return () => {
      set!.delete(l);
      if (!set!.size) this.listeners.delete(sandboxId);
    };
  }

  publish(sandboxId: string, m: HubMessage) {
    for (const l of this.listeners.get(sandboxId) ?? []) {
      try {
        l(m);
      } catch {
        /* a closed stream */
      }
    }
  }

  /** Tell the dashboard which part of a sandbox changed, so it refetches that slice. */
  changed(sandboxId: string, ...slices: string[]) {
    this.publish(sandboxId, { event: "state", data: { slices } });
  }

  /** Same, for something every sandbox's dashboard shows (the sandbox list, people, webhook hosts). */
  changedAll(...slices: string[]) {
    for (const id of [...this.listeners.keys()]) this.changed(id, ...slices);
  }

  /** A sandbox was renamed: the streams already open keep working under the new name. */
  move(from: string, to: string) {
    const set = this.listeners.get(from);
    if (!set || from === to) return;
    this.listeners.delete(from);
    const target = this.listeners.get(to);
    if (target) for (const l of set) target.add(l);
    else this.listeners.set(to, set);
  }

  get size() {
    let n = 0;
    for (const s of this.listeners.values()) n += s.size;
    return n;
  }
}
