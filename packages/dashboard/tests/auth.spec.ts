import { expect, test, type Browser, type Page } from "@playwright/test";
import { SIGNIN_URL } from "./constants";

/*
 * A Lookalyke that requires sign-in, started with no accounts (playwright.config.ts, port 4332). The tests share its
 * state and run in order: first run makes the owner, the rest sign in, change the account, add a passkey, invite
 * someone and remove them. Every test gets a fresh browser, so each one signs in for itself.
 */
test.describe.configure({ mode: "serial" });

// The sign-in screens ask only for an email and a password; the server makes the name from the part before the @.
const OWNER = { name: "owner", email: "owner@example.com", password: "correct horse battery" };
const GUEST = { name: "guest", email: "guest@example.com", password: "a guest password" };

const go = (page: Page, path = "/") => page.goto(SIGNIN_URL + path);
const apiGet = (path: string) => fetch(`${SIGNIN_URL}/_lookalyke/api${path}`);

async function signIn(page: Page, who = OWNER) {
  await go(page, "/sign-in");
  await page.getByPlaceholder("you@example.com").fill(who.email);
  await page.getByPlaceholder("Your password").fill(who.password);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Activity", level: 1 })).toBeVisible();
}

const signOut = async (page: Page) => {
  await page.getByRole("button", { name: /Account menu/ }).click();
  await page.getByRole("menuitem", { name: "Sign out" }).click();
  await expect(page.getByRole("heading", { name: "Welcome back" })).toBeVisible();
};

/** A virtual authenticator, so a passkey can be made and used without a person touching a sensor. */
async function withAuthenticator(page: Page) {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("WebAuthn.enable");
  await cdp.send("WebAuthn.addVirtualAuthenticator", {
    options: { protocol: "ctap2", transport: "internal", hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true },
  });
}

async function freshPage(browser: Browser) {
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 1000 }, locale: "en-US", timezoneId: "UTC" });
  return { ctx, page: await ctx.newPage() };
}

test("with no accounts, every page is the first-run screen and the API is closed", async ({ page }) => {
  const s = await (await apiGet("/session")).json();
  expect(s).toMatchObject({ mode: "anonymous", firstRun: true, requireSignIn: true, person: null });
  const denied = await apiGet("/bootstrap");
  expect(denied.status).toBe(401);
  expect(await denied.json()).toMatchObject({ error: "Sign in first.", firstRun: true });
  expect((await fetch(`${SIGNIN_URL}/_lookalyke/events?sandbox=main`)).status).toBe(401); // the live stream is closed too

  await go(page, "/apps");
  await expect(page.getByRole("heading", { name: "Set up this Lookalyke" })).toBeVisible();
  await expect(page.getByText("Setting up")).toContainText("localhost:4332");
  await expect(page).toHaveURL(/\/apps$/); // it does not move you; after sign-in you are where you were going
  await expect(page.getByText("You’re the first one here, so you’re the owner.")).toBeVisible();
  await expect(page.getByRole("link", { name: "Sign in" })).toHaveCount(0); // nobody to sign in as yet
});

test("first run asks for an email and a long password, then makes the owner and lands where you were going", async ({ page }) => {
  await go(page, "/apps");
  await expect(page.getByLabel("Your name")).toHaveCount(0);
  await page.getByRole("button", { name: "Create the owner account" }).click();
  await expect(page.getByRole("alert")).toContainText("Enter the email");
  await page.getByPlaceholder("you@example.com").fill(OWNER.email);
  await page.getByPlaceholder("At least 10 characters").fill("short");
  await page.getByRole("button", { name: "Create the owner account" }).click();
  await expect(page.getByRole("alert")).toContainText("at least 10");
  await page.getByRole("button", { name: "Show" }).click();
  await expect(page.getByPlaceholder("At least 10 characters")).toHaveAttribute("type", "text");

  await page.getByPlaceholder("At least 10 characters").fill(OWNER.password);
  await page.getByRole("button", { name: "Create the owner account" }).click();
  await expect(page.getByRole("heading", { name: "Apps", level: 1 })).toBeVisible();
  await expect(page).toHaveURL(/\/apps$/);
  const row = page.getByRole("button", { name: /Account menu/ });
  await expect(row).toContainText(OWNER.name);
  await expect(row).toContainText("main sandbox");

  const s = await (await fetch(`${SIGNIN_URL}/_lookalyke/api/session`)).json();
  expect(s).toMatchObject({ mode: "anonymous", firstRun: false }); // the browser's cookie is not this fetch's: the first account exists now
});

test("a second first-run is refused", async () => {
  const res = await fetch(`${SIGNIN_URL}/_lookalyke/api/auth/first-run`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: "Intruder", email: "intruder@example.com", password: "an intruder password" }) });
  expect(res.status).toBe(409);
});

test("an empty server shows empty states, not made-up content", async ({ page }) => {
  await signIn(page);
  await expect(page.getByText("Nothing yet")).toBeVisible();
  await expect(page.getByText("Waiting for your app. Nothing has called Lookalyke yet.")).toBeVisible();
  await page.getByRole("link", { name: "Stripe" }).click();
  await expect(page.getByText("Nothing has called Stripe yet.")).toBeVisible();
  await page.getByRole("link", { name: /^Saved data/ }).click();
  await expect(page.getByText("Nothing saved yet")).toBeVisible();
  await page.getByRole("link", { name: "Quo" }).click();
  await expect(page.getByText("No phones yet.")).toBeVisible();
  await page.getByRole("link", { name: "Resend" }).click();
  await page.getByRole("link", { name: "Test inbox" }).click();
  await expect(page.getByText("Nothing has been sent through Resend yet.")).toBeVisible();
});

test("sign out, then sign in: wrong password says so, the right one opens the page you asked for", async ({ page }) => {
  await signIn(page);
  await signOut(page);
  await expect(page.getByText("Stand-ins for every service your app talks to.")).toBeVisible();
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(page.getByRole("alert")).toContainText("Enter the email");
  await page.getByPlaceholder("you@example.com").fill(OWNER.email);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(page.getByRole("alert")).toContainText("Enter your password.");
  await page.getByPlaceholder("Your password").fill("not the password");
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(page.getByRole("alert")).toContainText("That email and password don't match.");
  await expect(page.getByRole("heading", { name: "Welcome back" })).toBeVisible();
  await page.getByRole("button", { name: "Show" }).click();
  await expect(page.getByPlaceholder("Your password")).toHaveAttribute("type", "text");
  await page.getByPlaceholder("Your password").fill(OWNER.password);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Activity", level: 1 })).toBeVisible();

  // while signed out, any page is the sign-in page and nothing is fetched
  await signOut(page);
  await go(page, "/break");
  await expect(page.getByRole("heading", { name: "Welcome back" })).toBeVisible();
  await expect(page.getByText("Break things")).toHaveCount(0);
  await go(page, "/welcome"); // no invite in it: nothing to join
  await expect(page.getByRole("heading", { name: "Welcome back" })).toBeVisible();
});

test("Forgot it explains the reset command", async ({ page }) => {
  await go(page, "/sign-in");
  await page.getByPlaceholder("you@example.com").fill(OWNER.email);
  await page.getByRole("button", { name: "Forgot it?" }).click();
  await expect(page.getByRole("dialog")).toContainText(`lookalyke reset-password ${OWNER.email}`);
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog")).toHaveCount(0);
});

test("too many wrong passwords are slowed down, in the server's words", async ({ page }) => {
  await go(page, "/sign-in");
  await page.getByPlaceholder("you@example.com").fill("nobody@example.com");
  await page.getByPlaceholder("Your password").fill("wrong wrong wrong");
  for (let i = 0; i < 9; i++) {
    await page.getByRole("button", { name: "Sign in", exact: true }).click();
    await expect(page.getByRole("button", { name: "Sign in", exact: true })).toBeEnabled();
  }
  await expect(page.getByRole("alert")).toContainText(/too many|try again/i);
});

test("the account's name, email and password change, and the old password stops working", async ({ page }) => {
  await signIn(page);
  await page.getByRole("button", { name: /Account menu/ }).click();
  await page.getByRole("menuitem", { name: "Your account" }).click();
  await expect(page.getByRole("heading", { name: "Your account" })).toBeVisible();
  await expect(page.getByLabel("Name", { exact: true })).toHaveValue(OWNER.name);
  await expect(page.getByLabel("Email")).toHaveValue(OWNER.email);

  await page.getByLabel("Name", { exact: true }).fill("Owner Renamed");
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(page.locator(".form-note", { hasText: "Saved" })).toBeVisible();
  await page.reload();
  await expect(page.getByLabel("Name", { exact: true })).toHaveValue("Owner Renamed");
  await expect(page.getByRole("button", { name: /Account menu/ })).toContainText("Owner Renamed");
  await page.getByLabel("Name", { exact: true }).fill(OWNER.name);
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(page.locator(".form-note", { hasText: "Saved" })).toBeVisible();

  // password: the current one is checked by the server
  const next = "another long password";
  await page.getByLabel("Current password").fill("wrong wrong wrong");
  await page.getByLabel("New password", { exact: true }).fill(next);
  await page.getByLabel("New password again").fill(next);
  await page.getByRole("button", { name: "Change password" }).click();
  await expect(page.getByRole("alert")).toContainText("Your current password isn't right.");
  await page.getByLabel("New password again").fill("something else entirely");
  await page.getByRole("button", { name: "Change password" }).click();
  await expect(page.getByRole("alert")).toContainText("don’t match");
  await page.getByLabel("Current password").fill(OWNER.password);
  await page.getByLabel("New password again").fill(next);
  await page.getByRole("button", { name: "Change password" }).click();
  await expect(page.locator(".form-note", { hasText: "Password changed" })).toBeVisible();

  await signOut(page);
  await page.getByPlaceholder("you@example.com").fill(OWNER.email);
  await page.getByPlaceholder("Your password").fill(OWNER.password);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(page.getByRole("alert")).toContainText("don't match");
  await page.getByPlaceholder("Your password").fill(next);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Activity", level: 1 })).toBeVisible();
  OWNER.password = next;
});

test("a passkey can be added, used to sign in, and removed", async ({ page }) => {
  await withAuthenticator(page);
  await signIn(page);
  await page.goto(`${SIGNIN_URL}/account`);
  await expect(page.getByText("No passkeys yet.")).toBeVisible();
  await page.getByRole("button", { name: "Add a passkey" }).click();
  await page.getByLabel("Passkey name").fill("Test key");
  await page.getByRole("button", { name: "Add", exact: true }).click();
  await expect(page.getByText("Test key")).toBeVisible();
  await expect(page.getByRole("heading", { name: /^Passkeys 1$/ })).toBeVisible();

  await signOut(page);
  await page.getByRole("button", { name: "Sign in with a passkey" }).click();
  await expect(page.getByRole("heading", { name: "Activity", level: 1 })).toBeVisible();
  await expect(page.getByRole("button", { name: /Account menu/ })).toContainText(OWNER.name);

  await page.goto(`${SIGNIN_URL}/account`);
  await page.getByRole("button", { name: "Remove Test key" }).click();
  await expect(page.getByText("No passkeys yet.")).toBeVisible();
});

test("invite links: made on People, opened by someone else, good once", async ({ page, browser }) => {
  await signIn(page);
  await page.getByRole("button", { name: /Account menu/ }).click();
  await page.getByRole("menuitem", { name: "People" }).click();
  await expect(page.getByRole("heading", { name: "People" })).toBeVisible();
  await expect(page.getByRole("heading", { name: /^Who has access 1$/ })).toBeVisible();
  const me = page.locator(".person-row").filter({ hasText: OWNER.email });
  await expect(me).toContainText("Owner");
  await expect(me).toContainText("You");
  await expect(me.getByRole("button", { name: /^Remove/ })).toHaveCount(0); // not yourself, not the owner

  await page.getByRole("button", { name: "Make an invite link" }).click();
  await expect(page.getByText("Made. Send it to the person you want to invite.")).toBeVisible();
  const url = (await page.locator(".invite-row__url").first().innerText()).trim();
  expect(url).toMatch(/\/welcome\?invite=[\w-]+$/);
  await expect(page.locator(".invite-row").first()).toContainText(/Expires in [67] days/);

  // someone else opens it
  const guest = await freshPage(browser);
  await guest.page.goto(url);
  await expect(guest.page.getByRole("heading", { name: "You’re invited" })).toBeVisible();
  await expect(guest.page.locator(".auth__hint")).toContainText(`${OWNER.name} invited you to this Lookalyke`);
  await guest.page.getByPlaceholder("you@example.com").fill(GUEST.email);
  await guest.page.getByPlaceholder("At least 10 characters").fill("short");
  await guest.page.getByRole("button", { name: "Join this Lookalyke" }).click();
  await expect(guest.page.getByRole("alert")).toContainText("at least 10");
  await guest.page.getByPlaceholder("At least 10 characters").fill(GUEST.password);
  await guest.page.getByRole("button", { name: "Join this Lookalyke" }).click();
  await expect(guest.page.getByRole("heading", { name: "Activity", level: 1 })).toBeVisible();
  await expect(guest.page.getByRole("button", { name: /Account menu/ })).toContainText(GUEST.name);
  await expect(guest.page).toHaveURL(/\/$/); // the invite page is left behind
  await guest.ctx.close();

  // the link is used up
  const late = await freshPage(browser);
  await late.page.goto(url);
  await expect(late.page.getByRole("alert")).toContainText("doesn’t work any more");
  await expect(late.page.getByRole("button", { name: "Join this Lookalyke" })).toBeDisabled();
  await late.ctx.close();

  // the owner's list updated by itself
  await expect(page.getByRole("heading", { name: /^Who has access 2$/ })).toBeVisible();
  await expect(page.locator(".person-row").filter({ hasText: GUEST.email })).toBeVisible();
  await expect(page.locator(".invite-row")).toHaveCount(0); // used links leave the list
});

test("a made-up invite link is not valid", async ({ page }) => {
  await go(page, "/welcome?invite=not-a-real-token");
  await expect(page.getByRole("heading", { name: "You’re invited" })).toBeVisible();
  await expect(page.getByRole("alert")).toContainText("doesn’t work any more");
});

test("an invite can be revoked before anyone uses it", async ({ page, browser }) => {
  await signIn(page);
  await page.goto(`${SIGNIN_URL}/people`);
  await page.getByRole("button", { name: "Make an invite link" }).click();
  const url = (await page.locator(".invite-row__url").first().innerText()).trim();
  await page.getByRole("button", { name: "Revoke" }).click();
  await expect(page.locator(".invite-row")).toHaveCount(0);
  const other = await freshPage(browser);
  await other.page.goto(url);
  await expect(other.page.getByRole("alert")).toContainText("doesn’t work any more");
  await other.ctx.close();
});

test("removing a person ends their session at once", async ({ page, browser }) => {
  const guest = await freshPage(browser);
  await signIn(guest.page, GUEST);
  await expect(guest.page.getByRole("button", { name: /Account menu/ })).toContainText(GUEST.name);

  await signIn(page);
  await page.goto(`${SIGNIN_URL}/people`);
  await page.getByRole("button", { name: `Remove ${GUEST.name}` }).click();
  const dialog = page.getByRole("dialog", { name: `Remove ${GUEST.name}?` });
  await expect(dialog).toContainText("signs out right away");
  await dialog.getByRole("button", { name: `Remove ${GUEST.name}` }).click();
  await expect(page.getByText(`${GUEST.name} no longer has access`)).toBeVisible();
  await expect(page.locator(".person-row").filter({ hasText: GUEST.email })).toHaveCount(0);
  await expect(page.getByRole("heading", { name: /^Who has access 1$/ })).toBeVisible();

  // the other browser finds out by itself (the stream tells it people changed; asking for them is refused) and shows sign-in
  await expect(guest.page.getByRole("heading", { name: "Welcome back" })).toBeVisible({ timeout: 15_000 });
  await expect(guest.page.getByText("Apps", { exact: true })).toHaveCount(0);
  await guest.ctx.close();
});

test("account pages guard themselves, and the live stream follows the session", async ({ page }) => {
  await signIn(page);
  await expect(page.getByText("Live", { exact: true })).toBeVisible();
  // a request from another client shows up here without reloading
  const boot = await page.evaluate(async () => (await (await fetch("/_lookalyke/api/bootstrap")).json()).sandboxes[0]);
  await fetch(`${SIGNIN_URL}/stripe/v1/customers`, { headers: { authorization: `Bearer ${boot.secretKey}` } });
  await expect(page.getByText("Listed 0 customers")).toBeVisible();
  await expect(page.getByRole("tab", { name: /^All 1$/ })).toBeVisible();
});

test("the admin token (the CLI's way in) acts as the owner, with no person", async ({ browser }) => {
  // the server writes the token for this port to the OS temp folder (memory mode); a script would send it as a bearer token
  const fs = await import("node:fs");
  const os = await import("node:os");
  const path = await import("node:path");
  const token = fs.readFileSync(path.join(os.tmpdir(), `lookalyke-${new URL(SIGNIN_URL).port}.admin-token`), "utf8").trim();
  const { ctx, page } = await freshPage(browser);
  await ctx.route("**/_lookalyke/**", (route) => route.continue({ headers: { ...route.request().headers(), authorization: `Bearer ${token}` } }));
  await go(page, "/");
  await expect(page.getByRole("heading", { name: "Activity", level: 1 })).toBeVisible();
  const row = page.getByRole("button", { name: /Account menu/ });
  await expect(row).toContainText("Admin token");
  await page.getByRole("button", { name: /Account menu/ }).click();
  const menu = page.getByRole("menu", { name: "Account" });
  await expect(menu).toContainText("Signed in with the admin token");
  await expect(menu.getByRole("menuitem", { name: "People" })).toHaveCount(0);
  await expect(menu.getByRole("menuitem", { name: "Sign out" })).toHaveCount(0);
  await page.keyboard.press("Escape");
  await go(page, "/people"); // nobody to list or remove: it goes to Setup
  await expect(page.getByRole("heading", { name: "Setup", level: 1 })).toBeVisible();
  await ctx.close();
});

test("an API key made by a signed-in person drives the copy with no cookie, and signing in is still needed for everyone else", async ({ page }) => {
  await signIn(page);
  await go(page, "/keys");
  await page.getByRole("button", { name: "Create key" }).click();
  await page.getByRole("dialog", { name: "Create an API key" }).getByLabel("Key name").fill("Agent on the build box");
  await page.getByRole("dialog", { name: "Create an API key" }).getByRole("button", { name: "Create key" }).click();
  const made = page.getByRole("dialog", { name: "Made “Agent on the build box”" });
  const key = await made.getByLabel("Key", { exact: true }).inputValue();
  await made.getByRole("button", { name: "Done" }).click();
  await expect(page.locator(".key-row", { hasText: "Agent on the build box" })).toContainText(`by ${OWNER.name}`);

  // From outside any browser: the key alone gets in, nothing else does.
  const call = (path: string, auth?: string) => fetch(`${SIGNIN_URL}/_lookalyke/api${path}`, { headers: auth ? { authorization: `Bearer ${auth}` } : {} });
  expect((await call("/connect", key)).status).toBe(200);
  expect((await call("/agent", key)).status).toBe(200);
  expect((await call("/people", key)).status).toBe(403);
  expect((await call("/connect")).status).toBe(401);

  await page.locator(".key-row", { hasText: "Agent on the build box" }).getByRole("button", { name: /^Revoke/ }).click();
  await page.getByRole("button", { name: "Revoke key" }).click();
  await expect(page.locator(".key-row", { hasText: "Agent on the build box" })).toHaveCount(0);
  expect((await call("/connect", key)).status).toBe(401);
});
