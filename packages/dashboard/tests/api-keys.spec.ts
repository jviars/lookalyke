import { expect, test, type Page } from "@playwright/test";
import { clipboard, live, sidebar } from "./helpers";

/*
 * API keys: made in the dashboard, shown once with the address and a line to paste into an agent, then used against
 * the API with no browser, and revoked. On the live server, in a sandbox of the test's own.
 */

const api = (path: string, key: string, sandbox?: string) =>
  fetch(`${live.url}/_lookalyke/api${path}`, { headers: { authorization: `Bearer ${key}`, ...(sandbox ? { "x-lookalyke-sandbox": sandbox } : {}) } });

async function create(page: Page, name: string, scope?: "All sandboxes") {
  await page.getByRole("button", { name: "Create key" }).click();
  const dialog = page.getByRole("dialog", { name: "Create an API key" });
  await dialog.getByLabel("Key name").fill(name);
  if (scope) await dialog.getByRole("radio", { name: /All sandboxes/ }).click();
  await dialog.getByRole("button", { name: "Create key" }).click();
  const made = page.getByRole("dialog", { name: `Made “${name}”` });
  await expect(made).toBeVisible();
  return made;
}

test("make a key for this sandbox, copy it once, use it from outside the browser, and revoke it", async ({ page }) => {
  const box = await live.newBox();
  await live.go(page, "/", { box });
  await sidebar(page).getByRole("link", { name: "API keys" }).click();
  await expect(page).toHaveURL(/\/keys$/);
  await expect(page.getByRole("heading", { name: "API keys", level: 1 })).toBeVisible();
  await expect(page).toHaveTitle("API keys · Lookalyke");

  // The sandbox you're in is picked already.
  await page.getByRole("button", { name: "Create key" }).click();
  const form = page.getByRole("dialog", { name: "Create an API key" });
  await expect(form.getByRole("radio", { name: new RegExp(box.id) })).toHaveAttribute("aria-checked", "true");
  await expect(form.getByRole("radio", { name: /All sandboxes/ })).toHaveAttribute("aria-checked", "false");
  await expect(form.getByRole("button", { name: "Create key" })).toBeDisabled();
  await form.getByRole("button", { name: "Cancel" }).click();

  const made = await create(page, "Claude on my laptop");
  await expect(made).toContainText("Copy the key now. It won’t be shown again.");
  await expect(made.getByLabel("Address", { exact: true })).toHaveValue(live.url);
  const key = await made.getByLabel("Key", { exact: true }).inputValue();
  expect(key).toMatch(/^lk_api_[0-9A-Za-z]{32}$/);

  await made.getByRole("button", { name: "Copy key" }).click();
  await expect(made.getByRole("button", { name: "Copied" })).toBeVisible();
  expect(await clipboard(page)).toBe(key);
  await made.getByRole("button", { name: "Copy", exact: true }).click();
  const pasted = await clipboard(page);
  expect(pasted).toBe(`Lookalyke (fake APIs for testing) is at ${live.url}. Your key: ${key}\nStart by reading ${live.url}/_lookalyke/api/agent with the header "Authorization: Bearer ${key}".`);

  // What the agent does with it: read the guide, get the keys for its sandbox, and no other.
  const guide = await api("/agent", key);
  expect(guide.status).toBe(200);
  expect(await guide.text()).toContain(`Your API key is for the sandbox \`${box.id}\` only.`);
  const connect = await api("/connect", key);
  expect(connect.status).toBe(200);
  expect(((await connect.json()) as { env: string }).env).toContain(box.secretKey);
  expect((await api("/connect", key, "main")).status).toBe(403);
  expect((await api("/sandboxes", key)).status).toBe(403);

  // Shown once: closing the dialog leaves only the hint.
  await made.getByRole("button", { name: "Done" }).click();
  const row = page.locator(".key-row", { hasText: "Claude on my laptop" });
  const random = key.slice("lk_api_".length);
  await expect(row).toContainText(`lk_api_${random.slice(0, 4)}…${random.slice(-4)}`);
  await expect(row).toContainText(box.id);
  await expect(row).toContainText("by This computer");
  await expect(page.locator("body")).not.toContainText(random);
  await page.reload();
  await expect(row).toContainText("Used just now");
  await expect(page.locator("body")).not.toContainText(random);

  // Revoke asks first, then the key stops at once.
  await row.getByRole("button", { name: "Revoke Claude on my laptop" }).click();
  const confirm = page.getByRole("dialog", { name: "Revoke “Claude on my laptop”?" });
  await confirm.getByRole("button", { name: "Revoke key" }).click();
  await expect(row).toHaveCount(0);
  const after = await api("/connect", key);
  expect(after.status).toBe(401);
  expect(((await after.json()) as { error: string }).error).toMatch(/That API key doesn't work/);
});

test("a key for all sandboxes can list them and pick one", async ({ page }) => {
  const box = await live.newBox();
  await live.go(page, "/keys", { box });
  const made = await create(page, "CI agent", "All sandboxes");
  await expect(made).toContainText("It works in every sandbox.");
  const key = await made.getByLabel("Key", { exact: true }).inputValue();
  await made.getByRole("button", { name: "Done" }).click();
  await expect(page.locator(".key-row", { hasText: "CI agent" })).toContainText("All sandboxes");

  const list = await api("/sandboxes", key);
  expect(list.status).toBe(200);
  expect(((await list.json()) as Array<{ id: string }>).map((s) => s.id)).toContain(box.id);
  expect((await api("/connect", key, box.id)).status).toBe(200);
  expect((await api("/people", key)).status).toBe(403);

  // Revoked from the API (another tab, the command line): the page follows.
  const id = (await page.locator(".key-row", { hasText: "CI agent" }).getAttribute("data-key"))!;
  await live.api("DELETE", `/api-keys/${id}`);
  await expect(page.locator(".key-row", { hasText: "CI agent" })).toHaveCount(0);
});

test("Setup links to it, which is how a phone gets there", async ({ page }) => {
  await live.go(page, "/setup");
  await page.getByRole("link", { name: "Manage API keys" }).click();
  await expect(page.getByRole("heading", { name: "API keys", level: 1 })).toBeVisible();
});
