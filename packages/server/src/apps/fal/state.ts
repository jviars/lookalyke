/** What the fal fake keeps for a sandbox. Plain JSON only: it is saved after every request. Never the sandbox's keys. */

export interface FalRequest {
  /** The request id fal hands out (a UUID). */
  id: string;
  endpoint: string;
  /** "sync" is a direct call (fal.run); "queue" is a job (queue.fal.run). */
  mode: "sync" | "queue";
  createdAt: number;
  /** How long the job takes from submit to done, in ms (the delayMs setting at that moment). */
  delayMs: number;
  /** The prompt or photo, shortened, for the saved data. */
  summary: string;
  output: Record<string, any> | null;
  /** When the model refused the input: the status and body the result answers with. */
  error: { status: number; body: unknown } | null;
  cancelled: boolean;
  /** US dollars, or null when the model has no known price. */
  cost: number | null;
  /** Seconds the model "ran". */
  seconds: number;
  pictures: number;
  /** The input said sync_mode: pictures are answered as data URIs. */
  inline?: boolean;
  /** Where to post the result (fal_webhook), and whether it was sent. */
  webhook: string | null;
  webhookSent: boolean;
}

export interface FalUpload {
  name: string;
  type: string;
  size: number;
  at: number;
}

export interface FalState {
  requests: FalRequest[];
  uploads: Record<string, FalUpload>;
  /** Dollars the sandbox's requests would have cost. */
  spent: number;
}

export const freshState = (): FalState => ({ requests: [], uploads: {}, spent: 0 });

export const MAX_REQUESTS = 200;
export const MAX_UPLOADS = 100;

export type QueueStatus = "IN_QUEUE" | "IN_PROGRESS" | "COMPLETED";

/** Where a request is, worked out from the clock: a quarter of its time waiting in the queue, the rest running. */
export function statusOf(r: FalRequest, now: number): QueueStatus {
  if (r.cancelled || r.mode === "sync") return "COMPLETED";
  const t = now - r.createdAt;
  if (t >= r.delayMs) return "COMPLETED";
  return t < r.delayMs * 0.25 ? "IN_QUEUE" : "IN_PROGRESS";
}
