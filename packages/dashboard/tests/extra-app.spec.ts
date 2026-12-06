import { expect, test } from "@playwright/test";
import { clipboard, extra, sidebar } from "./helpers";

/*
 * An app added in code through `extraApps`: the example docs/writing-an-app.md builds, on a server of its own. The
 * dashboard has no catalog entry for it, so everything it draws comes from what the server says.
 */

test("an app added in code gets a card, a sidebar entry, a service page and Connect, like a built-in one", async ({ page }) => {
  const box = await extra.newBox();
  await extra.go(page, "/apps", { box });

  // On the Apps page under its own category, with its summary, off in a new sandbox. Nothing marks it or warns.
  await expect(page.getByRole("button", { name: /^All 29$/ })).toBeVisible();
  await expect(page.getByRole("button", { name: /^Work tools 3$/ })).toBeVisible();
  await page.getByLabel("Find an app").fill("acme");
  await expect(page.getByRole("heading", { name: /All apps 1/ })).toBeVisible();
  await expect(page.getByRole("article").filter({ hasText: "Acme Tickets" })).toContainText("Support tickets, with a webhook when one closes.");
  await expect(sidebar(page).getByRole("link", { name: /Acme Tickets/ })).toHaveCount(0);
  await page.getByRole("switch", { name: "Acme Tickets on or off" }).click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(page.getByText(/community/i)).toHaveCount(0);

  // It answers, and its own page shows the request, what it saved and what it can make happen.
  await sidebar(page).getByRole("link", { name: /Acme Tickets/ }).click();
  await expect(page).toHaveTitle("Acme Tickets · Lookalyke");
  const made = await extra.fake(box, "/acme/v1/tickets", { method: "POST", body: JSON.stringify({ subject: "Broken hinge" }), headers: { "content-type": "application/json" } });
  expect(made?.status).toBe(201);
  await expect(page.getByRole("link", { name: /^Requests 1$/ })).toBeVisible();
  await expect(page.getByRole("main").getByText("POST /v1/tickets").first()).toBeVisible();
  await page.getByRole("link", { name: "Saved data" }).click();
  await expect(page.getByRole("main")).toContainText("Broken hinge");
  await page.getByRole("button", { name: "Make something happen" }).click();
  await page.getByRole("menuitem", { name: /A ticket is closed/ }).click();
  await expect(page.getByText(/Closed “Broken hinge”/)).toBeVisible();

  // Connect: its address and the sandbox's key, in the very lines `lookalyke env acme` prints.
  await page.getByRole("button", { name: "Connect", exact: true }).click();
  const panel = page.getByRole("dialog", { name: "Connect your app to Acme Tickets" });
  await panel.getByRole("button", { name: "Copy all as .env" }).click();
  await expect(panel.getByRole("button", { name: "Copied" })).toBeVisible();
  const copied = await clipboard(page);
  expect(copied).toContain(`ACME_TICKETS_API_KEY=${box.secretKey}`);
  expect(copied).toBe((await extra.api<{ env: string }>("GET", "/connect/acme", undefined, box.id)).env);
});

test("a page opened straight on an added app's address finds it", async ({ page }) => {
  const box = await extra.newBox();
  await extra.api("PUT", "/apps/acme", { on: true }, box.id);
  await extra.go(page, "/services/acme", { box });
  await expect(page.getByRole("heading", { name: "Acme Tickets" })).toBeVisible();
  await expect(page).toHaveTitle("Acme Tickets · Lookalyke");
  await expect(page.getByText("Nothing has called Acme Tickets yet.")).toBeVisible();
});
