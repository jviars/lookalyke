import { expect, test } from "@playwright/test";
import { CATALOG } from "../src/data/catalog";
import { LIVE_URL } from "./constants";
import { live, sidebar } from "./helpers";

/* How the dashboard behaves when the server is not there, the stream drops, or the catalog and the server disagree. */

test("every app in the dashboard's catalog is an app the server has, at the same path, with the same parts", async () => {
  const boot = await live.api<{ appsKnown: Array<{ id: string; name: string; path: string; community: boolean }> }>("GET", "/bootstrap");
  const known = new Map(boot.appsKnown.map((a) => [a.id, a]));
  for (const app of CATALOG) {
    const server = known.get(app.id);
    expect(server, `the server has no app "${app.id}"`).toBeTruthy();
    expect(server!.path, `${app.id} path`).toBe(app.path);
    expect(!!server!.community, `${app.id} community`).toBe(!!app.community);
  }
  // and the server has nothing the dashboard cannot name
  for (const id of known.keys()) expect(CATALOG.some((a) => a.id === id), `the dashboard has no app "${id}"`).toBe(true);
  // Google's parts: the same ids the server's behavior map has
  const behavior = (await live.api<{ behavior: Record<string, unknown> }>("GET", "/bootstrap")).behavior;
  for (const p of CATALOG.find((a) => a.id === "google")!.parts!) expect(behavior[`google:${p.id}`], `google:${p.id}`).toBeTruthy();
});

test("when nothing answers, the page says so calmly and Try again recovers", async ({ page }) => {
  let down = true;
  await page.route("**/_lookalyke/api/**", (route) => (down ? route.abort() : route.continue()));
  await page.goto(LIVE_URL + "/apps");
  await expect(page.getByRole("heading", { name: "Lookalyke isn’t answering" })).toBeVisible();
  await expect(page.getByText(/Can’t reach Lookalyke at 127\.0\.0\.1:\d+\. Is it running\? Try npx lookalyke\./)).toBeVisible();
  await page.getByRole("button", { name: "Try again" }).click();
  await expect(page.getByRole("heading", { name: "Lookalyke isn’t answering" })).toBeVisible(); // still down: still calm
  down = false;
  await page.getByRole("button", { name: "Try again" }).click();
  await expect(page.getByRole("heading", { name: "Apps", level: 1 })).toBeVisible();
  await expect(page).toHaveURL(/\/apps$/);
});

test("something else on that address (not JSON) is treated as nothing answering", async ({ page }) => {
  await page.route("**/_lookalyke/api/session", (route) => route.fulfill({ status: 200, contentType: "text/html", body: "<!doctype html><title>Not Lookalyke</title>" }));
  await page.goto(LIVE_URL + "/");
  await expect(page.getByRole("heading", { name: "Lookalyke isn’t answering" })).toBeVisible();
});

test("a dropped live stream says Reconnecting, comes back by itself, and catches up on what it missed", async ({ page }) => {
  const box = await live.newBox();
  // The first stream says hello and then ends (a dropped connection); until `open`, every attempt after it fails.
  let attempt = 0;
  let open = false;
  await page.route("**/_lookalyke/events**", (route) => {
    if (open) return route.continue();
    if (attempt++ === 0) return route.fulfill({ status: 200, contentType: "text/event-stream", body: `retry: 3000\n\nevent: hello\ndata: {"sandbox":"${box.id}","at":1}\n\n` });
    return route.abort();
  });
  await live.go(page, "/", { box });
  await expect(page.getByText("Reconnecting")).toBeVisible();
  await expect(page.getByText("Lost the connection to Lookalyke. Trying again\u2026")).toBeVisible();
  await expect(page.getByRole("tab", { name: /^All 0$/ })).toBeVisible();

  await live.fake(box, "/stripe/v1/customers"); // happens while the page cannot hear it
  await live.fake(box, "/stripe/v1/products");
  await page.waitForTimeout(600);
  await expect(page.getByRole("tab", { name: /^All 0$/ })).toBeVisible();

  // it is back: the next attempt connects, and the page catches up on its own
  open = true;
  await expect(page.getByText("Live", { exact: true })).toBeVisible({ timeout: 20_000 });
  await expect(page.getByRole("tab", { name: /^All 2$/ })).toBeVisible();
  await live.fake(box, "/stripe/v1/customers");
  await expect(page.getByRole("tab", { name: /^All 3$/ })).toBeVisible(); // and it is live again
  await expect(sidebar(page).getByRole("link", { name: /^Stripe\s*3$/ })).toBeVisible();
});

test("a browser with no remembered sandbox opens the one it used last, from the server's saved choice", async ({ page }) => {
  const box = await live.newBox();
  await live.api("PATCH", "/account/prefs", { lastSandbox: box.id });
  try {
    await page.goto(LIVE_URL + "/setup"); // no `go()`: nothing remembered in this browser
    await expect(page.getByText(/Keys for/)).toContainText(box.id);
    await expect(async () => expect(await page.evaluate(() => localStorage.getItem("lookalyke-sandbox"))).toBe(box.id)).toPass();
  } finally {
    await live.api("PATCH", "/account/prefs", { lastSandbox: "main" });
  }
});

test("switching sandbox saves the choice for next time", async ({ page }) => {
  const box = await live.newBox();
  await live.go(page, "/", { box: "main" });
  await expect(page.getByRole("heading", { name: "Activity", level: 1 })).toBeVisible();
  await page.getByRole("button", { name: /Account menu/ }).click();
  await page.getByRole("menuitem", { name: /^Sandbox/ }).click();
  await page.getByRole("menuitemradio", { name: box.id }).click();
  await expect(page.getByRole("button", { name: new RegExp(`${box.id} sandbox`) })).toBeVisible();
  await expect(async () => expect((await live.api<any>("GET", "/session")).prefs.lastSandbox).toBe(box.id)).toPass();
  await live.api("PATCH", "/account/prefs", { lastSandbox: "main" });
});
