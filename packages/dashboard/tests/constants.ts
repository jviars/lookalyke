/**
 * Where the e2e servers live. Free ports chosen to stay clear of the dev servers (5173 dashboard, 4100 Lookalyke).
 * Each serves the built dashboard:
 *   4331  demo     demo mode (the replayed day of activity), clock frozen at DEMO_NOW, no sign-in. Tests only READ it.
 *   4333  live     empty, real clock, no sign-in. Tests that change things make a sandbox of their own here.
 *   4332  sign-in  empty, sign-in required, no accounts yet. The auth spec uses it, in order.
 *   4334  extra    like live, with the example app from docs/writing-an-app.md added through `extraApps`.
 */
export const DEMO_PORT = 4331;
export const LIVE_PORT = 4333;
export const SIGNIN_PORT = 4332;
export const EXTRA_PORT = 4334;

export const DEMO_URL = `http://127.0.0.1:${DEMO_PORT}`;
export const LIVE_URL = `http://127.0.0.1:${LIVE_PORT}`;
export const EXTRA_URL = `http://127.0.0.1:${EXTRA_PORT}`;
/** `localhost`, not 127.0.0.1: a passkey's relying party has to be a domain name, and an IP address is not one. */
export const SIGNIN_URL = `http://localhost:${SIGNIN_PORT}`;

/**
 * "Now" for the demo server's replayed day (LOOKALYKE_DEMO_NOW) and for the browser clock in tests that read it.
 * With both on this instant, "2 min ago", "Just now" and "Earlier today" read the same on every machine and day.
 * The browser also runs in UTC (playwright.config.ts) so "today" starts at the same place everywhere.
 * (The demo server's own clock then runs on from this instant, which is why anything that makes NEW requests
 * belongs on the live server, where the clocks agree.)
 */
export const DEMO_NOW = "2026-03-04T14:16:30.000Z";
