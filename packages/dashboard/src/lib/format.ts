const clock = new Intl.DateTimeFormat("en-US", { hour: "numeric", minute: "2-digit" });
const clockSec = new Intl.DateTimeFormat("en-US", { hour: "numeric", minute: "2-digit", second: "2-digit" });
const weekday = new Intl.DateTimeFormat("en-US", { weekday: "long" });
const weekdayShort = new Intl.DateTimeFormat("en-US", { weekday: "short" });

/** 2:14 PM */
export const clockTime = (t: number) => clock.format(t).replace(/\u202f/g, " ");

/** 2:14:07 PM */
export const clockTimeSec = (t: number) => clockSec.format(t).replace(/\u202f/g, " ");

const startOfDay = (t: number) => {
  const d = new Date(t);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
};

export const daysAgo = (t: number, now: number) => Math.round((startOfDay(now) - startOfDay(t)) / 86_400_000);

/** "Just now", "2 min ago", then a clock time. */
export function relativeTime(t: number, now: number): string {
  const s = Math.max(0, Math.round((now - t) / 1000));
  if (s < 45) return "Just now";
  const m = Math.round(s / 60);
  if (m < 10) return `${m} min ago`;
  return clockTime(t);
}

/** Phone list: "2:20 PM", "Yesterday", "Mon". */
export function listStamp(t: number, now: number): string {
  const d = daysAgo(t, now);
  if (d <= 0) return clockTime(t);
  if (d === 1) return "Yesterday";
  if (d < 7) return weekdayShort.format(t);
  return new Date(t).toLocaleDateString("en-US", { month: "short", day: "numeric" });
}

/** Conversation divider: "Today, 2:18 PM", "Monday, 4:02 PM". */
export function dividerStamp(t: number, now: number): string {
  const d = daysAgo(t, now);
  if (d <= 0) return `Today, ${clockTime(t)}`;
  if (d === 1) return `Yesterday, ${clockTime(t)}`;
  if (d < 7) return `${weekday.format(t)}, ${clockTime(t)}`;
  return `${new Date(t).toLocaleDateString("en-US", { month: "short", day: "numeric" })}, ${clockTime(t)}`;
}

/** "Today", "Yesterday", "Mon, Nov 23" */
export function dayHeading(t: number, now: number): string {
  const d = daysAgo(t, now);
  if (d <= 0) return "Today";
  if (d === 1) return "Yesterday";
  return new Date(t).toLocaleDateString("en-US", { weekday: "short", month: "short", day: "numeric" });
}

export const money = (cents: number) =>
  (cents / 100).toLocaleString("en-US", { style: "currency", currency: "USD" });

export function initials(name: string): string {
  const clean = name.trim();
  if (!clean) return "#";
  if (/^[+()\d\s-]+$/.test(clean)) return "#";
  const parts = clean.split(/\s+/).filter(Boolean);
  const first = parts[0]?.[0] ?? "#";
  const second = parts.length > 1 ? parts[1]?.[0] : parts[0]?.[1];
  return (first + (second ?? "")).toUpperCase();
}

/**
 * What to show where a value is empty. One character, used everywhere, so the dashboard never mixes dashes
 * (an em dash here and an en dash there looks like a bug).
 */
export const EMPTY = "\u2014";

/**
 * Mask a secret for the screen: keep the prefix and the last four characters, and replace everything in
 * between with bullets, one per hidden character (so the length still looks right).
 *   lk_secret_9c1e07b35d824f2a -> lk_secret_\u2022\u2022\u2022\u2022\u2022\u2022\u2022\u2022\u2022\u2022\u2022\u20224f2a
 * Copy buttons always copy the real value.
 */
export function maskSecret(value: string): string {
  const cut = value.lastIndexOf("_") + 1; // after "lk_secret_", "whsec_" (bodies are hex or base62, never underscores)
  const head = value.slice(0, cut);
  const body = value.slice(cut);
  if (body.length <= 4) return value;
  return `${head}${"\u2022".repeat(body.length - 4)}${body.slice(-4)}`;
}

/** 38 ms, then 1.2 s once it takes a second or more. */
export const formatDuration = (ms: number) => (ms < 1000 ? `${ms} ms` : `${(ms / 1000).toFixed(1)} s`);

/** +15550100100 -> (555) 010-0100 */
export function formatPhone(e164: string): string {
  const d = e164.replace(/\D/g, "").slice(-10);
  return d.length === 10 ? `(${d.slice(0, 3)}) ${d.slice(3, 6)}-${d.slice(6)}` : e164;
}
