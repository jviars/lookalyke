import { expect, test, type Page } from "@playwright/test";
import { DEMO_URL } from "./constants";
import { clipboard as read, demo, live, mask, receiver, sidebar } from "./helpers";

/*
 * The Connect panel and everything that shows what to paste. The panel reads the real sandbox the server sent, so the
 * expected values come from the server's own API, never from a copy in this file.
 * Tests that only read use the demo server's `main` sandbox; the ones that change something use a sandbox of their own.
 */

const connectBtn = (page: Page) => page.getByRole("button", { name: "Connect", exact: true });
const panel = (page: Page, app: string) => page.getByRole("dialog", { name: `Connect your app to ${app}` });
const MASK_DOTS = "\u2022";

/* ------------------------------------------------------------------ */
/* Connect is context aware: it exists only on an app that is turned on */
/* ------------------------------------------------------------------ */
test.describe("Connect is context aware", () => {
  test("not on Activity, Break things or Setup", async ({ page }) => {
    for (const path of ["/", "/break", "/setup"]) {
      await demo.go(page, path);
      await expect(page.getByRole("heading", { level: 1 }).first()).toBeVisible();
      await expect(connectBtn(page), path).toHaveCount(0);
      await expect(page.getByRole("button", { name: /^More for/ }), path).toHaveCount(0);
    }
  });

  test("on Apps only on the card of an app that is on", async ({ page }) => {
    await demo.go(page, "/apps");
    await expect(page.locator(".apps__head").getByRole("button", { name: "Connect" })).toHaveCount(0);
    await page.getByRole("tab", { name: /^Turned on/ }).click();
    await expect(page.getByRole("article").getByRole("button", { name: "Connect", exact: true })).toHaveCount(10);
    await page.getByRole("tab", { name: /^Discover/ }).click();
    await expect(page.getByRole("article").filter({ hasText: "Square" }).getByRole("button", { name: "Connect" })).toHaveCount(0);
  });

  test("on every turned-on app's page, and nowhere for one that is off", async ({ page }) => {
    for (const [id, name] of [["stripe", "Stripe"], ["twilio", "Twilio"], ["quo", "Quo"], ["resend", "Resend"], ["openai", "OpenAI"], ["anthropic", "Anthropic"], ["cloudflare", "Cloudflare"], ["fal", "fal"], ["abc-supply", "ABC Supply"], ["google", "Google"]]) {
      await demo.go(page, `/services/${id}`);
      await expect(page.getByRole("button", { name: `More for ${name}` })).toBeVisible();
      await expect(connectBtn(page), name).toHaveCount(1);
      await expect(page.getByRole("button", { name: `More for ${name}` })).toBeVisible();
    }
    await demo.go(page, "/services/square");
    await expect(page.getByText("Square is turned off")).toBeVisible();
    await expect(connectBtn(page)).toHaveCount(0);
    await expect(page.getByRole("button", { name: /^More for/ })).toHaveCount(0);
  });

  test("turning an app on gives it Connect; turning it off takes it away again", async ({ page }) => {
    const box = await live.newBox();
    await live.go(page, "/services/square", { box });
    await page.getByRole("button", { name: "Turn on Square" }).click();
    await expect(connectBtn(page)).toBeVisible();
    await live.go(page, "/apps", { box });
    const card = page.getByRole("article").filter({ hasText: "Square" });
    await card.getByRole("switch").click();
    await expect(card.getByRole("button", { name: "Connect" })).toHaveCount(0);
    await card.getByRole("switch").click();
    await expect(card.getByRole("button", { name: "Connect" })).toBeVisible();
  });

  test("it is on the customer's phone and the test inbox too, which are app pages", async ({ page }) => {
    await demo.go(page, "/services/quo");
    await expect(page.getByRole("heading", { name: "Customer phones" })).toBeVisible();
    await expect(connectBtn(page)).toBeVisible();
    await demo.go(page, "/services/resend?view=inbox");
    await expect(page.getByRole("heading", { name: "Resend test inbox" })).toBeVisible();
    await expect(connectBtn(page)).toBeVisible();
  });

  test("it is the only solid button in an app's header", async ({ page }) => {
    await demo.go(page, "/services/stripe");
    const solid = page.locator(".svc-head .btn--primary");
    await expect(solid).toHaveCount(1);
    await expect(solid).toHaveText("Connect");
    // and Copy address / Reset are no longer plain buttons beside it
    await expect(page.getByRole("button", { name: "Copy address", exact: true })).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Reset Stripe", exact: true })).toHaveCount(0);
  });

  // A mouse click on the sidebar is an "outside click" and closes the panel by itself, so these two go
  // another way: the keyboard, and the browser's Back button. That is where leftover state would show.
  test("an open panel does not follow you to another app (keyboard)", async ({ page }) => {
    await demo.go(page, "/services/stripe");
    await connectBtn(page).click();
    await expect(panel(page, "Stripe")).toBeVisible();
    await sidebar(page).getByRole("link", { name: /Anthropic/ }).focus();
    await page.keyboard.press("Enter");
    await expect(page.getByRole("heading", { name: "Anthropic", level: 1 })).toBeVisible();
    await expect(page.getByRole("dialog")).toHaveCount(0);
  });

  test("an open panel does not follow you to another app (Back button)", async ({ page }) => {
    await demo.go(page, "/services/anthropic");
    await sidebar(page).getByRole("link", { name: /Stripe/ }).click();
    await connectBtn(page).click();
    await expect(panel(page, "Stripe")).toBeVisible();
    await page.goBack();
    await expect(page.getByRole("heading", { name: "Anthropic", level: 1 })).toBeVisible();
    await expect(page.getByRole("dialog")).toHaveCount(0);
  });
});

/* ------------------------------------------------------------------ */
/* The panel                                                            */
/* ------------------------------------------------------------------ */
test.describe("The Connect panel (Stripe)", () => {
  test("Keys tab lists what Stripe needs, masked where secret", async ({ page }) => {
    const main = await demo.mainBox();
    await demo.go(page, "/services/stripe");
    await connectBtn(page).click();
    const p = panel(page, "Stripe");
    await expect(p).toContainText("Paste these where your app keeps its Stripe settings.");
    await expect(p.getByRole("tab", { name: "Keys" })).toHaveAttribute("aria-selected", "true");
    await expect(p.getByRole("textbox", { name: "Address", exact: true })).toHaveValue(`${DEMO_URL}/stripe`);
    await expect(p.getByRole("textbox", { name: "Secret key", exact: true })).toHaveValue(mask(main.secretKey));
    await expect(p.getByRole("textbox", { name: "Publishable key", exact: true })).toHaveValue(main.publicKey);
    await expect(p.getByRole("textbox", { name: "Webhook signing secret", exact: true })).toHaveValue(mask(main.webhookSecrets.stripe!));
    await expect(p.getByRole("textbox", { name: "Webhooks go to", exact: true })).toHaveValue(main.webhookTargets.stripe ?? "");
    for (const hint of ["Your app sends Stripe calls here", "Server only", "Safe in the browser", "Proves a webhook came from here", "Change in Setup"]) await expect(p).toContainText(hint);
    await expect(p).toContainText("One key works for every app in this sandbox.");
    await expect(p.getByRole("link", { name: "Setup", exact: true })).toHaveAttribute("href", "/setup");
  });

  test("fields are read-only", async ({ page }) => {
    await demo.go(page, "/services/stripe");
    await connectBtn(page).click();
    for (const label of ["Address", "Secret key", "Publishable key", "Webhook signing secret", "Webhooks go to"]) {
      await expect(panel(page, "Stripe").getByRole("textbox", { name: label, exact: true })).toHaveJSProperty("readOnly", true);
    }
  });

  test("Show reveals every secret at once, Hide masks them again", async ({ page }) => {
    const main = await demo.mainBox();
    await demo.go(page, "/services/stripe");
    await connectBtn(page).click();
    const p = panel(page, "Stripe");
    await p.getByRole("button", { name: "Show" }).first().click();
    await expect(p.getByRole("textbox", { name: "Secret key", exact: true })).toHaveValue(main.secretKey);
    await expect(p.getByRole("textbox", { name: "Webhook signing secret", exact: true })).toHaveValue(main.webhookSecrets.stripe!);
    await expect(p.getByRole("button", { name: "Hide" })).toHaveCount(2);
    await p.getByRole("button", { name: "Hide" }).last().click();
    await expect(p.getByRole("textbox", { name: "Secret key", exact: true })).toHaveValue(mask(main.secretKey));
    await expect(p.getByRole("button", { name: "Show" })).toHaveCount(2);
  });

  test("Copy always copies the real value, even while masked, and briefly says Copied", async ({ page }) => {
    const main = await demo.mainBox();
    await demo.go(page, "/services/stripe");
    await connectBtn(page).click();
    const p = panel(page, "Stripe");
    await expect(p.getByRole("textbox", { name: "Secret key", exact: true })).toHaveValue(mask(main.secretKey));
    await p.getByRole("button", { name: "Copy Secret key" }).click();
    expect(await read(page)).toBe(main.secretKey);
    await expect(p.getByRole("button", { name: "Copied" })).toBeVisible();
    await expect(p.getByRole("button", { name: "Copy Secret key" })).toBeVisible({ timeout: 4000 }); // goes back
    await p.getByRole("button", { name: "Copy Webhook signing secret" }).click();
    expect(await read(page)).toBe(main.webhookSecrets.stripe);
    await p.getByRole("button", { name: "Copy Address" }).click();
    expect(await read(page)).toBe(`${DEMO_URL}/stripe`);
  });

  test(".env tab: lines to paste, with LOOKALYKE_URL, masked on screen and real on copy", async ({ page }) => {
    const main = await demo.mainBox();
    await demo.go(page, "/services/stripe");
    await connectBtn(page).click();
    const p = panel(page, "Stripe");
    await p.getByRole("tab", { name: ".env" }).click();
    const code = p.getByLabel(".env lines");
    await expect(code).toContainText("# One address for every app. Your code adds /stripe.");
    await expect(code).toContainText(`LOOKALYKE_URL=${DEMO_URL}`);
    await expect(code).toContainText(`STRIPE_SECRET_KEY=${mask(main.secretKey)}`);
    await expect(code).toContainText(`STRIPE_PUBLISHABLE_KEY=${main.publicKey}`);
    await expect(code).toContainText("STRIPE_WEBHOOK_SECRET=whsec_");
    await expect(code).not.toContainText(main.secretKey);
    await expect(p).toContainText("Names follow Stripe's usual ones. Rename them to match your app if it uses others.");
    await p.getByRole("button", { name: "Copy all as .env" }).click();
    await expect(p.getByRole("button", { name: "Copied" })).toBeVisible();
    const copied = await read(page);
    expect(copied).toContain(`STRIPE_SECRET_KEY=${main.secretKey}`);
    expect(copied).toContain(`STRIPE_WEBHOOK_SECRET=${main.webhookSecrets.stripe}`);
    expect(copied).toContain(`LOOKALYKE_URL=${DEMO_URL}`);
    expect(copied).not.toContain(MASK_DOTS);
    // the very lines `lookalyke env stripe` prints
    expect(copied).toBe((await demo.api<{ env: string }>("GET", "/connect/stripe")).env);
  });

  test("Try it tab: one harmless command with the real key", async ({ page }) => {
    const main = await demo.mainBox();
    await demo.go(page, "/services/stripe");
    await connectBtn(page).click();
    const p = panel(page, "Stripe");
    await p.getByRole("tab", { name: "Try it" }).click();
    await expect(p.getByLabel("Test command")).toContainText(`curl ${DEMO_URL}/stripe/v1/customers`);
    await expect(p.getByLabel("Test command")).toContainText(`-u ${mask(main.secretKey)}:`);
    await expect(p).toContainText("A list of customers back means the address and key work.");
    await p.getByRole("button", { name: "Copy the command" }).click();
    expect(await read(page)).toBe(`curl ${DEMO_URL}/stripe/v1/customers \\\n  -u ${main.secretKey}:`);
    // the footer button is the same in every tab
    await expect(p.getByRole("button", { name: "Copy all as .env" })).toBeVisible();
  });

  test("Show applies in the other tabs too", async ({ page }) => {
    const main = await demo.mainBox();
    await demo.go(page, "/services/stripe");
    await connectBtn(page).click();
    const p = panel(page, "Stripe");
    await p.getByRole("button", { name: "Show" }).first().click();
    await p.getByRole("tab", { name: ".env" }).click();
    await expect(p.getByLabel(".env lines")).toContainText(`STRIPE_SECRET_KEY=${main.secretKey}`);
  });

  test("tabs work from the keyboard", async ({ page }) => {
    await demo.go(page, "/services/stripe");
    await connectBtn(page).click();
    const p = panel(page, "Stripe");
    await expect(p.getByRole("tab", { name: "Keys" })).toBeFocused();
    await page.keyboard.press("ArrowRight");
    await expect(p.getByRole("tab", { name: ".env" })).toHaveAttribute("aria-selected", "true");
    await expect(p.getByRole("tab", { name: ".env" })).toBeFocused();
    await page.keyboard.press("ArrowRight");
    await page.keyboard.press("ArrowRight");
    await expect(p.getByRole("tab", { name: "Keys" })).toHaveAttribute("aria-selected", "true");
  });

  test("the webhook field points to Setup, which opens on that app", async ({ page }) => {
    await demo.go(page, "/services/stripe");
    await connectBtn(page).click();
    await panel(page, "Stripe").getByRole("link", { name: "Change in Setup" }).click();
    await expect(page).toHaveURL(/\/setup#webhooks-stripe/);
    await expect(page.locator("#app-stripe").getByRole("textbox", { name: "Webhooks go to", exact: true })).toBeVisible();
  });
});

/* ------------------------------------------------------------------ */
/* Opening and closing                                                  */
/* ------------------------------------------------------------------ */
test.describe("Opening and closing", () => {
  test("closes with the x, Escape, or a click outside", async ({ page }) => {
    await demo.go(page, "/services/stripe", { pin: true });
    await connectBtn(page).click();
    await panel(page, "Stripe").getByRole("button", { name: "Close" }).click();
    await expect(page.getByRole("dialog")).toHaveCount(0);

    await connectBtn(page).click();
    await expect(panel(page, "Stripe")).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await expect(connectBtn(page)).toBeFocused(); // focus goes back to the button

    await connectBtn(page).click();
    await page.getByRole("heading", { name: "Webhooks this sent to your app" }).click();
    await expect(page.getByRole("dialog")).toHaveCount(0);
  });

  test("clicking inside the panel keeps it open; clicking Connect again closes it", async ({ page }) => {
    await demo.go(page, "/services/stripe");
    await connectBtn(page).click();
    await panel(page, "Stripe").getByText("Address", { exact: true }).click();
    await expect(panel(page, "Stripe")).toBeVisible();
    await connectBtn(page).click();
    await expect(page.getByRole("dialog")).toHaveCount(0);
  });

  test("opening the menu closes the panel, and the other way round", async ({ page }) => {
    await demo.go(page, "/services/stripe");
    await connectBtn(page).click();
    await expect(panel(page, "Stripe")).toBeVisible();
    await page.getByRole("button", { name: "More for Stripe" }).click();
    await expect(page.getByRole("menu", { name: "Stripe actions" })).toBeVisible();
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await connectBtn(page).click();
    await expect(panel(page, "Stripe")).toBeVisible();
    await expect(page.getByRole("menu")).toHaveCount(0);
  });

  test("the panel is anchored under the button, not a full-screen dialog", async ({ page }) => {
    await demo.go(page, "/services/stripe");
    await connectBtn(page).click();
    const b = (await connectBtn(page).boundingBox())!;
    const d = (await panel(page, "Stripe").boundingBox())!;
    expect(d.y).toBeGreaterThan(b.y + b.height);
    expect(d.y - (b.y + b.height)).toBeLessThan(12);
    expect(Math.abs(d.x + d.width - (b.x + b.width))).toBeLessThan(2); // right edges line up
    expect(d.width).toBeLessThan(520);
    // the page behind is still usable: no scrim
    await expect(page.locator(".scrim")).toHaveCount(0);
  });
});

/* ------------------------------------------------------------------ */
/* The "..." menu                                                       */
/* ------------------------------------------------------------------ */
test.describe("The more menu", () => {
  test("Copy address, Open docs, Reset", async ({ page }) => {
    await demo.go(page, "/services/stripe");
    await page.getByRole("button", { name: "More for Stripe" }).click();
    const menu = page.getByRole("menu", { name: "Stripe actions" });
    await expect(menu.getByRole("menuitem")).toHaveText(["Copy address", "Open Stripe\u2019s docs", "Reset Stripe"]);
    const docs = menu.getByRole("menuitem", { name: /docs/ });
    await expect(docs).toHaveAttribute("href", "https://docs.stripe.com/api");
    await expect(docs).toHaveAttribute("target", "_blank");
    await expect(docs).toHaveAttribute("rel", /noopener/);
    await menu.getByRole("menuitem", { name: "Copy address" }).click();
    expect(await read(page)).toBe(`${DEMO_URL}/stripe`);
    await expect(page.getByRole("menu")).toHaveCount(0); // closes after choosing
  });

  test("Escape closes it", async ({ page }) => {
    await demo.go(page, "/services/stripe");
    await page.getByRole("button", { name: "More for Stripe" }).click();
    await page.keyboard.press("Escape");
    await expect(page.getByRole("menu")).toHaveCount(0);
    await expect(page.getByRole("button", { name: "More for Stripe" })).toBeFocused();
  });

  test("an app with no confirmed docs page offers none rather than a dead link", async ({ page }) => {
    await demo.go(page, "/services/abc-supply");
    await page.getByRole("button", { name: "More for ABC Supply" }).click();
    await expect(page.getByRole("menuitem")).toHaveText(["Copy address", "Reset ABC Supply"]);
  });

  test("Reset asks first, names what it will wipe, and Cancel changes nothing", async ({ page }) => {
    await demo.go(page, "/services/stripe", { pin: true });
    await page.getByRole("button", { name: "More for Stripe" }).click();
    await page.getByRole("menuitem", { name: "Reset Stripe" }).click();
    const d = page.getByRole("dialog", { name: "Reset Stripe?" });
    await expect(d).toContainText("24 requests and 18 webhooks in its log");
    await expect(d).toContainText(/\d+ saved records \(customers, invoices, cards and payouts\), back to the starting data/);
    await expect(d).toContainText("Break things settings, back to Normal");
    await expect(d).toContainText("Your other apps aren\u2019t touched.");
    await d.getByRole("button", { name: "Cancel" }).click();
    await expect(page.getByRole("link", { name: /^Requests 24$/ })).toBeVisible();
    await expect(page.getByRole("heading", { name: "Pay invoice #1043" })).toBeVisible();
  });

  test("Reset puts a failed Stripe back to normal and clears only Stripe", async ({ page }) => {
    const box = await live.newBox({ seed: "busy-spring-week" });
    await live.fake(box, "/stripe/v1/customers");
    await live.fake(box, "/anthropic/v1/models", { auth: "none", headers: { "x-api-key": box.secretKey, "anthropic-version": "2023-06-01" } });
    await live.go(page, "/break", { box });
    const stripe = page.getByRole("listitem").filter({ hasText: /^Stripe/ });
    await stripe.getByRole("radio", { name: "Errors" }).click();
    await expect(sidebar(page).getByRole("link", { name: /Stripe.*Errors/ })).toBeVisible();
    await sidebar(page).getByRole("link", { name: /Stripe/ }).click();
    await page.getByRole("button", { name: "More for Stripe" }).click();
    await page.getByRole("menuitem", { name: "Reset Stripe" }).click();
    await page.getByRole("dialog").getByRole("button", { name: "Reset Stripe" }).click();
    await expect(page.getByText("Stripe is back to its starting data")).toBeVisible();
    await expect(sidebar(page).getByRole("link", { name: /Stripe.*Errors/ })).toHaveCount(0);
    await expect(sidebar(page).getByRole("link", { name: /^Stripe\s*0$/ })).toBeVisible();
    await expect(sidebar(page).getByRole("link", { name: /^Anthropic\s*1$/ })).toBeVisible(); // untouched
    expect((await live.fake(box, "/stripe/v1/customers"))?.status).toBe(200); // answering normally again
  });
});

/* ------------------------------------------------------------------ */
/* Each app declares its own fields                                     */
/* ------------------------------------------------------------------ */
test.describe("Per-app Connect fields", () => {
  const open = async (page: Page, id: string, name: string) => {
    await demo.go(page, `/services/${id}`);
    await connectBtn(page).click();
    return panel(page, name);
  };

  test("Twilio: account SID in AC... shape, auth token, from number, status callback", async ({ page }) => {
    const main = await demo.mainBox();
    const p = await open(page, "twilio", "Twilio");
    await expect(p.getByRole("textbox", { name: "Account SID", exact: true })).toHaveValue(/^AC[0-9a-f]{32}$/);
    await expect(p.getByRole("textbox", { name: "Auth token", exact: true })).toHaveValue(mask(main.secretKey));
    await expect(p.getByRole("textbox", { name: "From number", exact: true })).toHaveValue("+15550100199");
    await expect(p.getByRole("textbox", { name: "Status callback", exact: true })).toHaveValue(main.webhookTargets.twilio ?? "");
    // the SID is the very one the server derives (and the fake Twilio checks), and it is not the secret key
    const sid = await p.getByRole("textbox", { name: "Account SID", exact: true }).inputValue();
    const server = await demo.api<{ fields: Array<{ id: string; value: string }> }>("GET", "/connect/twilio");
    expect(sid).toBe(server.fields.find((f) => f.id === "sid")!.value);
    expect(sid).not.toContain(main.secretKey.slice(-8));
    await p.getByRole("tab", { name: ".env" }).click();
    const env = p.getByLabel(".env lines");
    await expect(env).toContainText("TWILIO_ACCOUNT_SID=AC");
    await expect(env).toContainText("TWILIO_AUTH_TOKEN=");
    await expect(env).toContainText("TWILIO_PHONE_NUMBER=+15550100199");
  });

  test("Quo: API key (raw Authorization), business number, webhook address", async ({ page }) => {
    const main = await demo.mainBox();
    const p = await open(page, "quo", "Quo");
    await expect(p.getByRole("textbox", { name: "API key", exact: true })).toHaveValue(mask(main.secretKey));
    await expect(p).toContainText("Sent as the raw Authorization header");
    await expect(p.getByRole("textbox", { name: "Business number", exact: true })).toHaveValue("+15550100100");
    await expect(p.getByRole("textbox", { name: "Webhooks go to", exact: true })).toHaveValue(main.webhookTargets.quo ?? "");
    await p.getByRole("tab", { name: "Try it" }).click();
    await expect(p.getByLabel("Test command")).toContainText(`-H "Authorization: ${mask(main.secretKey)}"`);
  });

  test("Resend: API key, sending address, signing secret, webhook address", async ({ page }) => {
    const p = await open(page, "resend", "Resend");
    for (const l of ["API key", "Sending address", "Webhook signing secret", "Webhooks go to"]) await expect(p.getByRole("textbox", { name: l, exact: true })).toBeVisible();
    await expect(p.getByRole("textbox", { name: "Webhook signing secret", exact: true })).toHaveValue(/^whsec_\u2022+[0-9a-f]{4}$/);
  });

  test("OpenAI and Anthropic: API key and a base address with no LOOKALYKE_URL", async ({ page }) => {
    let p = await open(page, "openai", "OpenAI");
    await expect(p.getByRole("textbox", { name: "Address", exact: true })).toHaveValue(`${DEMO_URL}/openai/v1`);
    await p.getByRole("tab", { name: ".env" }).click();
    await expect(p.getByLabel(".env lines")).toContainText(`OPENAI_BASE_URL=${DEMO_URL}/openai/v1`);
    await expect(p.getByLabel(".env lines")).not.toContainText("LOOKALYKE_URL");

    p = await open(page, "anthropic", "Anthropic");
    await expect(p.getByRole("textbox", { name: "Address", exact: true })).toHaveValue(`${DEMO_URL}/anthropic`);
    await p.getByRole("tab", { name: ".env" }).click();
    await expect(p.getByLabel(".env lines")).toContainText(`ANTHROPIC_BASE_URL=${DEMO_URL}/anthropic`);
  });

  test("Google: client ID, client secret, and the sign-in redirect to register", async ({ page }) => {
    const main = await demo.mainBox();
    const p = await open(page, "google", "Google");
    await expect(p.getByRole("textbox", { name: "Client ID", exact: true })).toHaveValue(/\.apps\.googleusercontent\.com$/);
    await expect(p.getByRole("textbox", { name: "Client secret", exact: true })).toHaveValue(mask(main.secretKey));
    await expect(p.getByRole("textbox", { name: "Sign-in redirect", exact: true })).toHaveValue(main.webhookTargets.google ?? "");
    const server = await demo.api<{ fields: Array<{ id: string; value: string }> }>("GET", "/connect/google");
    expect(await p.getByRole("textbox", { name: "Client ID", exact: true }).inputValue()).toBe(server.fields.find((f) => f.id === "client-id")!.value);
  });

  test("an app with no webhooks has no webhook rows", async ({ page }) => {
    const p = await open(page, "cloudflare", "Cloudflare");
    await expect(p.getByRole("textbox", { name: "Address", exact: true })).toBeVisible();
    await expect(p.getByRole("textbox", { name: "API token", exact: true })).toBeVisible();
    await expect(p.getByLabel(/Webhook/)).toHaveCount(0);
  });

  test("every app's panel has exactly the fields, names and commands the server's Connect answer has", async ({ page }) => {
    const apps = [["stripe", "Stripe"], ["twilio", "Twilio"], ["quo", "Quo"], ["resend", "Resend"], ["openai", "OpenAI"], ["anthropic", "Anthropic"], ["cloudflare", "Cloudflare"], ["fal", "fal"], ["abc-supply", "ABC Supply"], ["google", "Google"]] as const;
    for (const [id, name] of apps) {
      const server = await demo.api<{ fields: Array<{ id: string; label: string; value: string; env?: string }>; tryIt: string }>("GET", `/connect/${id}`);
      const p = await open(page, id, name);
      await p.getByRole("button", { name: "Show" }).first().click();
      for (const f of server.fields) {
        await expect(p.getByRole("textbox", { name: f.label, exact: true }), `${id} ${f.id}`).toHaveValue(f.value);
      }
      await p.getByRole("tab", { name: "Try it" }).click();
      await expect(p.getByLabel("Test command"), id).toHaveText(server.tryIt);
      await p.getByRole("button", { name: "Close" }).click();
    }
  });
});

/* ------------------------------------------------------------------ */
/* Everything reads one source                                          */
/* ------------------------------------------------------------------ */
test.describe("One source for every Connect surface", () => {
  test("Setup shows the same fields as the panel, and Copy all covers every app that is on", async ({ page }) => {
    const main = await demo.mainBox();
    await demo.go(page, "/setup");
    await expect(page.getByRole("heading", { name: "Connect your apps" })).toBeVisible();
    await page.getByRole("button", { name: "Copy all as .env" }).click();
    const all = await read(page);
    expect(all).toContain(`LOOKALYKE_URL=${DEMO_URL}`);
    for (const line of ["STRIPE_SECRET_KEY=", "TWILIO_AUTH_TOKEN=", "QUO_API_KEY=", "RESEND_API_KEY=", "OPENAI_BASE_URL=", "ANTHROPIC_API_KEY=", "CLOUDFLARE_API_TOKEN=", "FAL_KEY=", "ABC_SUPPLY_CLIENT_SECRET=", "GOOGLE_CLIENT_SECRET="]) expect(all).toContain(line);
    expect(all).toContain(`STRIPE_SECRET_KEY=${main.secretKey}`);
    expect(all).not.toContain("SQUARE_"); // not turned on
    expect((all.match(/LOOKALYKE_URL=/g) ?? []).length).toBe(1); // once, not once per app
    // and it is what `lookalyke env --all` prints
    expect(all).toBe((await demo.api<{ env: string }>("GET", "/connect")).env);
  });

  test("turning another app on adds its fields to Setup and to Copy all", async ({ page }) => {
    const box = await live.newBox();
    await live.go(page, "/apps", { box });
    await page.getByRole("switch", { name: "Square on or off" }).click();
    await sidebar(page).getByRole("link", { name: "Setup" }).click();
    await expect(page.locator("#app-square")).toBeVisible();
    await page.getByRole("button", { name: "Copy all as .env" }).click();
    const all = await read(page);
    expect(all).toContain("SQUARE_ACCESS_TOKEN=");
    expect(all).toBe((await live.api<{ env: string }>("GET", "/connect", undefined, box.id)).env);
  });

  test("Activity's .dev.vars link copies the same real lines", async ({ page }) => {
    const main = await demo.mainBox();
    await demo.go(page);
    await page.getByRole("button", { name: "Copy the lines for .dev.vars" }).click();
    const text = await read(page);
    expect(text).toContain(`STRIPE_SECRET_KEY=${main.secretKey}`);
    expect(text).not.toContain("lk_secret_\u2026"); // no placeholders any more
    expect(text).not.toContain(MASK_DOTS);
  });

  test("rotating keys in Setup changes every Connect panel, and the old key is dead", async ({ page }) => {
    const box = await live.newBox();
    await live.go(page, "/setup", { box });
    await page.getByRole("button", { name: "Rotate keys" }).click();
    await expect(page.getByText("New keys made. The old ones stop working now")).toBeVisible();
    await sidebar(page).getByRole("link", { name: /Stripe/ }).click();
    await connectBtn(page).click();
    const p = panel(page, "Stripe");
    await p.getByRole("button", { name: "Show" }).first().click();
    const key = await p.getByRole("textbox", { name: "Secret key", exact: true }).inputValue();
    expect(key).toMatch(/^lk_secret_[0-9a-f]{16}$/);
    expect(key).not.toBe(box.secretKey);
    expect(await p.getByRole("textbox", { name: "Publishable key", exact: true }).inputValue()).not.toBe(box.publicKey);
    expect((await live.fake(box, "/stripe/v1/customers"))?.status).toBe(401);
    expect((await live.fake({ ...box, secretKey: key }, "/stripe/v1/customers"))?.status).toBe(200);
    // and another app's panel has the very same key: one key for every app
    await p.getByRole("button", { name: "Close" }).click();
    await sidebar(page).getByRole("link", { name: /Anthropic/ }).click();
    await connectBtn(page).click();
    await panel(page, "Anthropic").getByRole("button", { name: "Show" }).click();
    await expect(panel(page, "Anthropic").getByRole("textbox", { name: "API key", exact: true })).toHaveValue(key);
  });

  test("each sandbox has its own keys", async ({ page }) => {
    const a = await live.newBox();
    const b = await live.newBox();
    await live.go(page, "/services/stripe", { box: a });
    await connectBtn(page).click();
    let p = panel(page, "Stripe");
    await p.getByRole("button", { name: "Show" }).first().click();
    await expect(p.getByRole("textbox", { name: "Secret key", exact: true })).toHaveValue(a.secretKey);
    await p.getByRole("button", { name: "Close" }).click();
    await page.getByRole("button", { name: /Account menu/ }).click();
    await page.getByRole("menuitem", { name: /^Sandbox/ }).click();
    await page.getByRole("menuitemradio", { name: b.id }).click();
    await expect(page.getByRole("button", { name: new RegExp(`${b.id} sandbox`) })).toBeVisible();
    await connectBtn(page).click();
    p = panel(page, "Stripe");
    await p.getByRole("button", { name: "Show" }).first().click();
    await expect(p.getByRole("textbox", { name: "Secret key", exact: true })).toHaveValue(b.secretKey);
    await expect(p.getByRole("textbox", { name: "Webhook signing secret", exact: true })).toHaveValue(b.webhookSecrets.stripe!);
    expect(a.secretKey).not.toBe(b.secretKey);
    expect(a.webhookSecrets.stripe).not.toBe(b.webhookSecrets.stripe);
  });
});

/* ------------------------------------------------------------------ */
/* Webhook addresses are changed in Setup                               */
/* ------------------------------------------------------------------ */
test.describe("Webhook addresses", () => {
  test("changing one in Setup changes it in the panel, on the server, and where webhooks really go", async ({ page }) => {
    const box = await live.newBox({ seed: "busy-spring-week" });
    const app = await receiver(200);
    await live.go(page, "/setup", { box });
    const field = page.locator("#app-stripe").getByRole("textbox", { name: "Webhooks go to", exact: true });
    await expect(field).toHaveValue("");
    await field.fill(`${app.url}/stripe`);
    await field.press("Enter");
    await expect(async () => expect((await live.boxOf(box.id)).webhookTargets.stripe).toBe(`${app.url}/stripe`)).toPass();
    await sidebar(page).getByRole("link", { name: /Stripe/ }).click();
    await connectBtn(page).click();
    await expect(panel(page, "Stripe").getByRole("textbox", { name: "Webhooks go to", exact: true })).toHaveValue(`${app.url}/stripe`);
    // a webhook now reaches it
    await live.api("POST", "/apps/stripe/triggers/payout.paid", {}, box.id);
    await expect(async () => expect(app.hits.length).toBeGreaterThan(0)).toPass();
    expect(app.hits[0]!.path).toBe("/api/webhooks/stripe");
    // clearing it stops them
    await live.go(page, "/setup", { box });
    await field.fill("");
    await field.press("Enter");
    await expect(async () => expect((await live.boxOf(box.id)).webhookTargets.stripe).toBeUndefined()).toPass();
    await app.close();
  });

  test("an address that is not on the allowed list is flagged, and can be allowed", async ({ page }) => {
    const box = await live.newBox();
    const host = `100.64.${Math.floor(Math.random() * 250)}.${Math.floor(Math.random() * 250)}:8787`;
    await live.go(page, "/setup", { box });
    const section = page.locator("#app-stripe");
    const field = section.getByRole("textbox", { name: "Webhooks go to", exact: true });
    await field.fill(`http://${host}/api/webhooks/stripe`);
    await field.press("Enter");
    await expect(section).toContainText("isn\u2019t on the allowed list");
    await section.getByRole("button", { name: "Allow it" }).click();
    await expect(section).not.toContainText("isn\u2019t on the allowed list");
    await expect(page.getByText(host, { exact: true })).toBeVisible();
    expect(await live.api<string[]>("GET", "/webhook-hosts")).toContain(host);
    await page.getByRole("button", { name: `Remove ${host}` }).click();
    await expect(section).toContainText("isn\u2019t on the allowed list"); // flagged again
  });

  test("this machine's own addresses are fine without being listed, and a bare host covers every port", async ({ page }) => {
    const box = await live.newBox();
    await live.go(page, "/setup", { box });
    const section = page.locator("#app-stripe");
    const field = section.getByRole("textbox", { name: "Webhooks go to", exact: true });
    await field.fill("http://localhost:9999/hooks");
    await field.press("Enter");
    await expect(async () => expect((await live.boxOf(box.id)).webhookTargets.stripe).toBe("http://localhost:9999/hooks")).toPass();
    await expect(section).not.toContainText("isn\u2019t on the allowed list");
  });

  test("something that is not an address is flagged", async ({ page }) => {
    const box = await live.newBox();
    await live.go(page, "/setup", { box });
    const section = page.locator("#app-stripe");
    const field = section.getByRole("textbox", { name: "Webhooks go to", exact: true });
    await field.fill("not a url");
    await field.press("Enter");
    await expect(section).toContainText("doesn\u2019t look like a web address");
  });
});

/* ------------------------------------------------------------------ */
/* The handoff's "seen in the first build" findings                     */
/* ------------------------------------------------------------------ */
test.describe("First-build findings", () => {
  test("every request keeps its answer and how long it took (no empty panels)", async ({ page }) => {
    await demo.go(page, "/services/stripe", { pin: true });
    const rows = page.locator(".req");
    // The list arrives a moment after the page's load event; count() does not wait for it.
    await expect(rows.first()).toBeVisible();
    const n = await rows.count();
    expect(n).toBeGreaterThan(15);
    for (let i = 0; i < n; i++) {
      await rows.nth(i).click();
      const detail = page.getByRole("article").first();
      const answered = detail.locator("section", { hasText: "What the fake answered" }).locator("pre");
      await expect(answered, `row ${i}`).not.toHaveText(/nothing recorded/);
      expect((await answered.innerText()).trim().length, `row ${i}`).toBeGreaterThan(1);
      await expect(detail.locator("dl.meta div", { hasText: "Took" }).locator("dd"), `row ${i}`).toHaveText(/^\d+(\.\d)? (ms|s)$/);
    }
  });

  test("every other app's requests are complete too", async ({ page }) => {
    for (const id of ["twilio", "quo", "resend", "openai", "anthropic", "google", "cloudflare", "fal", "abc-supply"]) {
      await demo.go(page, `/services/${id}?view=requests&tab=requests`, { pin: true });
      const rows = page.locator(".req");
      // Wait for the list: without this the loop below can run over an empty page and check nothing.
      await expect(rows.first(), id).toBeVisible();
      const n = await rows.count();
      for (let i = 0; i < n; i++) {
        await rows.nth(i).click();
        const detail = page.getByRole("article").first();
        await expect(detail, `${id} row ${i}`).not.toContainText("(nothing recorded)");
        await expect(detail.locator("dl.meta div", { hasText: "Took" }).locator("dd"), `${id} row ${i}`).toHaveText(/^\d+(\.\d)? (ms|s)$/);
      }
    }
  });

  test("a refused request still says why", async ({ page }) => {
    await demo.go(page, "/services/cloudflare?tab=requests", { pin: true });
    await page.locator(".req").first().click();
    const detail = page.getByRole("article").first();
    await expect(detail).toContainText("is set to Down");
    await expect(detail.getByRole("link", { name: "Change in Break things" })).toBeVisible();
  });

  test("a failure the dashboard caused (Errors) answers in the service's own shape and names the setting", async ({ page }) => {
    const box = await live.newBox();
    await live.api("PUT", "/behavior/stripe", { mode: "errors", errorStatus: 429 }, box.id);
    await live.fake(box, "/stripe/v1/customers");
    await live.go(page, "/services/stripe", { box });
    await expect(page.getByRole("article")).toContainText("429");
    await expect(page.getByRole("article").getByRole("link", { name: "Change in Break things" })).toBeVisible();
    await expect(page.getByRole("article").locator("pre").last()).toContainText("error");
  });

  test("webhooks made while you use the dashboard get bodies too", async ({ page }) => {
    const box = await live.newBox({ seed: "busy-spring-week" });
    const app = await receiver(200);
    await live.setTarget(box, "stripe", `${app.url}/stripe`);
    await live.go(page, "/", { box });
    await page.getByRole("button", { name: /A card payment goes through/ }).click();
    await sidebar(page).getByRole("link", { name: /Stripe/ }).click(); // client-side, so the stream's rows are still there
    await page.getByRole("link", { name: /^Webhooks/ }).click();
    const row = page.locator(".req").filter({ hasText: "invoice.paid" }).first();
    await expect(row).toBeVisible();
    await row.click();
    const detail = page.getByRole("article").first();
    await expect(detail.locator("pre").first()).toContainText('"type": "invoice.paid"');
    await expect(detail.locator("pre").nth(1)).toContainText('"received": true');
    await app.close();
  });

  test("the status line reads 'Normal \u00b7 address' with a space before the address", async ({ page }) => {
    await demo.go(page, "/services/stripe");
    await expect(page.locator(".svc-status")).toHaveText(/^Normal \u00b7 127\.0\.0\.1:\d+\/stripe$/);
  });

  test("one dash for empty values, everywhere, set in one font", async ({ page }) => {
    for (const path of ["/", "/services/stripe", "/services/stripe?tab=webhooks", "/services/stripe?tab=data", "/services/cloudflare", "/services/quo", "/services/resend?view=inbox", "/apps", "/break", "/setup"]) {
      await demo.go(page, path, { pin: true });
      await page.waitForTimeout(150);
      const text = await page.locator("body").innerText();
      expect(text, path).not.toContain("\u2013"); // never an en dash
    }
    // Where a value is missing it is the same em dash in the same (sans) font, even inside a mono column:
    // an em dash in a monospace font is a third as wide and looks like a different dash.
    await demo.go(page, "/services/cloudflare", { pin: true }); // its refused request has no status code
    const code = page.locator(".req__code .empty-mark").first();
    await expect(code).toHaveText("\u2014");
    await page.locator(".req").first().click();
    const idem = page.locator("dl.meta div", { hasText: "Idempotency key" }).locator(".empty-mark");
    await expect(idem).toHaveText("\u2014");
    const fonts = await Promise.all([code, idem].map((l) => l.evaluate((e) => getComputedStyle(e).fontFamily)));
    expect(fonts[0]).toBe(fonts[1]);
    expect(fonts[0]).toMatch(/Instrument Sans/);
  });
});

