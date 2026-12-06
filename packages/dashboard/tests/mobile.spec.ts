import { expect, test } from "@playwright/test";
import { demo, live } from "./helpers";

test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });

test("searches activity and opens triggers on a small phone", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 650 });
  await demo.go(page, "/", { pin: true });
  const main = page.getByRole("main");
  const nav = page.getByRole("navigation", { name: "Main" });
  await expect(nav.getByRole("link", { name: "Activity" })).toHaveAttribute("aria-current", "page");

  await page.getByRole("tab", { name: /^Needs a look/ }).tap();
  const search = page.getByRole("textbox", { name: "Find by ID, path or phone number" });
  await search.fill("dns_records");
  await expect(main.getByText(/Cloudflare is set to Down/)).toBeVisible();
  await expect(main.getByText(/Card ending 0341/)).toHaveCount(0);
  expect(await main.evaluate((element) => element.scrollWidth - element.clientWidth)).toBe(0);

  await page.getByRole("button", { name: "Make something happen" }).tap();
  const triggers = page.getByRole("dialog", { name: "Make something happen" });
  await expect(triggers.getByRole("button", { name: /A card is declined/ })).toBeVisible();
  await triggers.getByRole("button", { name: "Done" }).tap();
  await expect(triggers).toBeHidden();
  await page.getByRole("button", { name: "Make something happen" }).tap();
  await triggers.getByRole("link", { name: "Change" }).tap();
  await expect(page.getByRole("heading", { name: "Starting data" })).toBeInViewport();
});

test("opens a service, inspects requests and webhooks, and connects", async ({ page }) => {
  await demo.go(page, "/", { pin: true });
  await page.getByRole("button", { name: "Open services" }).tap();
  const services = page.getByRole("dialog", { name: "Enabled services" });
  await services.getByRole("link", { name: /^Stripe/ }).tap();
  await expect(services).toBeHidden();
  await expect(page.getByRole("heading", { name: "Stripe", level: 1 })).toBeVisible();
  await expect(page.getByRole("article")).toHaveCount(0);

  const request = page.getByRole("button", { name: /Pay invoice #1043/ });
  await request.tap();
  await expect(page.getByRole("article", { name: "Pay invoice #1043" })).toContainText("POST /v1/invoices/in_1043/pay");
  await expect(request).toBeHidden();
  await page.getByRole("button", { name: "Requests", exact: true }).tap();
  await expect(request).toBeVisible();

  await page.getByRole("link", { name: /^Webhooks/ }).tap();
  await page.getByRole("button", { name: /Failed, tries again/ }).first().tap();
  await expect(page.getByRole("article").getByRole("button", { name: "Send again" })).toBeVisible();
  await page.getByRole("button", { name: "Webhooks", exact: true }).tap();

  await page.getByRole("button", { name: "Connect", exact: true }).tap();
  const connect = page.getByRole("dialog", { name: "Connect your app to Stripe" });
  await expect(connect).toBeVisible();
  await connect.getByRole("button", { name: "Close" }).tap();
  await expect(connect).toBeHidden();
});

test("moves between the customer list, conversation, and phone details", async ({ page }) => {
  const box = await live.newBox({ seed: "busy-spring-week" });
  await live.go(page, "/services/quo", { box });
  const phones = page.getByRole("region", { name: "Customer phones" });
  const conversation = page.getByRole("region", { name: "Conversation with Dana Whitfield" });
  await expect(phones).toBeVisible();
  await expect(conversation).toBeHidden();
  await phones.getByRole("button", { name: /Dana Whitfield/ }).tap();
  await expect(conversation.getByRole("textbox", { name: "Text as Dana" })).toBeVisible();
  await conversation.getByRole("button", { name: "Details", exact: true }).tap();
  const details = page.getByRole("complementary", { name: "This phone" });
  await expect(details.getByRole("button", { name: "Copy number" })).toBeVisible();
  await details.getByRole("button", { name: "Conversation", exact: true }).tap();
  await conversation.getByRole("button", { name: "Phones", exact: true }).tap();
  await expect(phones).toBeVisible();
  await expect(conversation).toBeHidden();
});

test("reads a test email and goes back to the inbox", async ({ page }) => {
  await demo.go(page, "/services/resend?view=inbox", { pin: true });
  const messages = page.getByRole("region", { name: "Messages" });
  const message = page.getByRole("region", { name: "Message", exact: true });
  await expect(messages).toBeVisible();
  await expect(message).toBeHidden();
  await messages.getByRole("button", { name: /Invoice #1043 from Maple Crew/ }).tap();
  await expect(message.getByRole("heading", { name: "Invoice #1043 from Maple Crew" })).toBeVisible();
  await message.getByRole("tab", { name: "Text" }).tap();
  await expect(message.locator("pre")).toContainText("1,240.00");
  await message.getByRole("button", { name: "Messages", exact: true }).tap();
  await expect(messages).toBeVisible();
});

test("a switch keeps its knob inside its track, with a touch target around it", async ({ page }) => {
  await demo.go(page, "/apps");
  const sw = page.getByRole("switch", { name: "Stripe on or off" }).first();
  const box = await sw.evaluate((el) => {
    const knob = getComputedStyle(el, "::after");
    const target = getComputedStyle(el, "::before");
    return { top: knob.top, size: knob.width, targetHeight: parseFloat(target.height) };
  });
  expect(box).toMatchObject({ top: "2px", size: "20px" });
  expect(box.targetHeight).toBeGreaterThanOrEqual(44);
});
