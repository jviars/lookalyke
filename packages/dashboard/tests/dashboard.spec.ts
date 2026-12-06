import { expect, test, type Page } from "@playwright/test";
import { demo, live, receiver, sidebar } from "./helpers";

/*
 * Tests that only READ the demo's `main` sandbox use `go(page, path, { pin: true })`: the browser's clock is pinned to
 * the demo's frozen "now", so "Just now" and "Earlier today" mean what they meant when the day was replayed.
 * Tests that change anything make a sandbox of their own with `live.newBox()` and open the dashboard on it.
 */

test.describe("Activity (the demo's replayed day)", () => {
  test("shows the counts and groups from the server", async ({ page }) => {
    await demo.go(page, "/", { pin: true });
    await expect(page.getByRole("heading", { name: "Activity", level: 1 })).toBeVisible();
    await expect(page.getByRole("tab", { name: /^All 96$/ })).toBeVisible();
    await expect(page.getByRole("tab", { name: /^Needs a look 3$/ })).toBeVisible();
    await expect(page.getByRole("tab", { name: /^Webhooks 18$/ })).toBeVisible();
    await expect(page.getByRole("tab", { name: /^Texts and email 20$/ })).toBeVisible();
    await expect(page.getByRole("tab", { name: /^AI 22$/ })).toBeVisible();
    await expect(page.getByRole("heading", { name: /^Needs a look 3$/ })).toBeVisible();
    await expect(page.getByRole("heading", { name: /^Just now \d+$/ })).toBeVisible();
    await expect(page.getByRole("heading", { name: /^Earlier today \d+$/ })).toBeVisible();
    await expect(page.getByText("Card ending 0341 was declined for invoice #1043")).toBeVisible();
    // "Your app is connected": the newest request from the user's app
    await expect(page.getByText(/Your app is connected\. Last request .* ago from/)).toBeVisible();
  });

  test("the sidebar shows today's request count per app, and what is Down or Slow", async ({ page }) => {
    await demo.go(page, "/", { pin: true });
    await expect(sidebar(page).getByRole("link", { name: /^Stripe\s*42$/ })).toBeVisible();
    await expect(sidebar(page).getByRole("link", { name: /Cloudflare.*Down/ })).toBeVisible();
    await expect(sidebar(page).getByRole("link", { name: /ABC Supply.*Slow/ })).toBeVisible();
  });

  test("filters and searches", async ({ page }) => {
    await demo.go(page, "/", { pin: true });
    await page.getByRole("tab", { name: /^Needs a look/ }).click();
    await expect(page.getByRole("heading", { name: /Just now/ })).toHaveCount(0);
    await expect(page.getByText("Cloudflare is set to Down")).toBeVisible();
    await page.getByRole("tab", { name: /^All/ }).click();
    await page.getByLabel("Find by ID, path or phone number").fill("dns_records");
    await expect(page.getByText("Cloudflare is set to Down")).toBeVisible();
    await expect(page.getByText("Card ending 0341")).toHaveCount(0);
    await page.getByLabel("Find by ID, path or phone number").fill("zzzz-nothing");
    await expect(page.getByText("Nothing matches")).toBeVisible();
  });

  test("Make something happen lists what each app can really do, with hints from its own records", async ({ page }) => {
    await demo.go(page, "/", { pin: true });
    const rail = page.getByRole("complementary", { name: "Make something happen" });
    for (const label of ["A customer texts back", "A card payment goes through", "A card is declined", "A payout lands in the bank", "An email bounces", "A text fails to deliver"]) {
      await expect(rail.getByRole("button", { name: new RegExp(label) })).toBeVisible();
    }
    // the hint names a real invoice from the seeded data, not a made-up one
    await expect(rail.getByRole("button", { name: /A card payment goes through/ })).toContainText(/Stripe.*invoice #\d+/);
    await expect(rail.getByText("Busy spring week")).toBeVisible();
    await expect(rail.getByText(/40 clients, 12 open invoices/)).toBeVisible();
  });

  test("Needs a look: a webhook your app answered with an error, and a Down service", async ({ page }) => {
    await demo.go(page, "/", { pin: true });
    const failed = page.getByRole("listitem").filter({ hasText: "Your app answered a webhook with an error" });
    await expect(failed).toContainText("500 from your app");
    await expect(failed.getByRole("button", { name: "Send again" })).toBeVisible();
    const down = page.getByRole("listitem").filter({ hasText: "Cloudflare is set to Down" });
    await expect(down.getByRole("button", { name: "Bring back up" })).toBeVisible();
  });
});

test.describe("Activity (live, in a sandbox of its own)", () => {
  test("a request your app makes shows up without reloading", async ({ page }) => {
    const box = await live.newBox();
    await live.go(page, "/", { box });
    await expect(page.getByText("Nothing yet")).toBeVisible();
    await expect(page.getByText("Waiting for your app. Nothing has called Lookalyke yet.")).toBeVisible();
    await expect(page.getByRole("tab", { name: /^All 0$/ })).toBeVisible();

    const res = await live.fake(box, "/stripe/v1/customers", { method: "POST", auth: "basic", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ name: "Dana Whitfield", email: "dana@example.com" }) });
    expect(res?.status).toBe(200);
    await expect(page.getByText("Added customer Dana Whitfield")).toBeVisible();
    await expect(page.getByRole("tab", { name: /^All 1$/ })).toBeVisible();
    await expect(page.getByText(/Your app is connected\. Last request/)).toBeVisible();
    await expect(sidebar(page).getByRole("link", { name: /^Stripe\s*1$/ })).toBeVisible();
    await expect(page.getByRole("region", { name: "Just now" })).toContainText("POST /v1/customers");

    await live.fake(box, "/stripe/v1/customers");
    await expect(page.getByText("Listed 1 customer")).toBeVisible();
    await expect(sidebar(page).getByRole("link", { name: /^Stripe\s*2$/ })).toBeVisible();
  });

  test("Pause holds the list still, Resume catches up, Clear empties it", async ({ page }) => {
    const box = await live.newBox();
    await live.go(page, "/", { box });
    await live.fake(box, "/stripe/v1/customers");
    await expect(page.getByRole("tab", { name: /^All 1$/ })).toBeVisible();

    await page.getByRole("button", { name: "Pause" }).click();
    await expect(page.getByText("Paused")).toBeVisible();
    await live.fake(box, "/stripe/v1/customers");
    await live.fake(box, "/stripe/v1/products");
    await page.waitForTimeout(600);
    await expect(page.getByRole("tab", { name: /^All 1$/ })).toBeVisible();

    await page.getByRole("button", { name: "Resume" }).click();
    await expect(page.getByRole("tab", { name: /^All 3$/ })).toBeVisible();
    await expect(page.getByText("Live", { exact: true })).toBeVisible();

    await page.getByRole("button", { name: "Clear" }).click();
    await expect(page.getByText("Nothing yet")).toBeVisible();
    await expect(page.getByRole("tab", { name: /^All 0$/ })).toBeVisible();
    await expect(sidebar(page).getByRole("link", { name: /^Stripe\s*0$/ })).toBeVisible();
    // and the server really cleared it
    expect(await live.api("GET", "/activity", undefined, box.id)).toEqual([]);
  });

  test("the live stream follows the sandbox you are looking at", async ({ page }) => {
    const a = await live.newBox();
    const b = await live.newBox();
    await live.go(page, "/", { box: a });
    await expect(page.getByRole("tab", { name: /^All 0$/ })).toBeVisible();
    await live.fake(b, "/stripe/v1/customers");
    await page.waitForTimeout(500);
    await expect(page.getByRole("tab", { name: /^All 0$/ })).toBeVisible(); // another sandbox's request does not show here
    await live.fake(a, "/stripe/v1/customers");
    await expect(page.getByRole("tab", { name: /^All 1$/ })).toBeVisible();
  });

  test("Bring back up clears Down, in the sidebar and in the log", async ({ page }) => {
    const box = await live.newBox();
    await live.api("PUT", "/behavior/cloudflare", { mode: "down" }, box.id);
    await live.go(page, "/", { box });
    await expect(sidebar(page).getByRole("link", { name: /Cloudflare.*Down/ })).toBeVisible();
    expect(await live.fake(box, "/cloudflare/client/v4/zones")).toBeNull(); // Down drops the connection
    await expect(page.getByText("Cloudflare is set to Down, so a request was turned away")).toBeVisible();
    await live.fake(box, "/cloudflare/client/v4/zones");
    await expect(page.getByText("Cloudflare is set to Down, so 2 requests were turned away")).toBeVisible();
    await expect(page.getByRole("tab", { name: /^Needs a look 1$/ })).toBeVisible();

    await page.getByRole("button", { name: "Bring back up" }).click();
    await expect(page.getByText("Cloudflare is answering again")).toBeVisible();
    await expect(sidebar(page).getByRole("link", { name: /Cloudflare.*Down/ })).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Bring back up" })).toHaveCount(0);
    await expect(page.getByRole("tab", { name: /^Needs a look 0$/ })).toBeVisible();
    // it answers again for real
    expect((await live.fake(box, "/cloudflare/client/v4/zones"))?.status).toBe(200);
  });

  test("Make something happen sends a real webhook to your app", async ({ page }) => {
    const box = await live.newBox({ seed: "busy-spring-week" });
    const app = await receiver(200);
    await live.setTarget(box, "stripe", `${app.url}/stripe`);
    await live.go(page, "/", { box });
    await page.getByRole("button", { name: /A card payment goes through/ }).click();
    await expect(page.getByText(/Sent invoice\.paid/).first()).toBeVisible();
    await expect(page.getByRole("tab", { name: /^Webhooks [1-9]\d*$/ })).toBeVisible();
    expect(app.hits.length).toBeGreaterThan(0);
    expect(app.hits[0]!.path).toBe("/api/webhooks/stripe");
    expect(app.hits[0]!.headers["stripe-signature"]).toBeTruthy();
    await app.close();
  });

  test("a failed webhook asks for a look, and Send again fixes it", async ({ page }) => {
    const box = await live.newBox({ seed: "busy-spring-week" });
    const app = await receiver(500);
    await live.setTarget(box, "stripe", `${app.url}/stripe`);
    await live.go(page, "/", { box });
    await page.getByRole("button", { name: /A card payment goes through/ }).click();
    // The live server keeps real retry timing, so the failure stays until Send again.
    const failed = page.getByRole("listitem").filter({ hasText: "Your app answered a webhook with an error. Tries again in 1 min." }).first();
    await expect(failed).toBeVisible();
    await expect(page.getByRole("tab", { name: /^Needs a look [1-9]/ })).toBeVisible();

    // one trigger sends several events (invoice.paid, payment_intent.succeeded, ...): each failed on its own.
    // They go out one after another, so count once the app has stopped getting new ones.
    const buttons = page.getByRole("button", { name: "Send again" });
    let before = -1;
    await expect
      .poll(async () => {
        const was = before;
        await page.waitForTimeout(400);
        before = app.hits.length;
        return before > 1 && before === was;
      })
      .toBe(true);
    await expect(buttons).toHaveCount(before);
    app.answer(200);
    await failed.getByRole("button", { name: "Send again" }).click();
    await expect(page.getByText("Your app answered 200").first()).toBeVisible();
    await expect(buttons).toHaveCount(before - 1); // that one is fixed; the others still ask for a look
    for (let i = before - 1; i > 0; i--) {
      await buttons.first().click();
      await expect(buttons).toHaveCount(i - 1);
    }
    await expect(page.getByRole("tab", { name: /^Needs a look 0$/ })).toBeVisible();
    await app.close();
  });

  test("a webhook the server may not send is explained, not hidden", async ({ page }) => {
    const box = await live.newBox({ seed: "busy-spring-week" });
    await live.setTarget(box, "stripe", "http://100.64.0.7:9/api/webhooks/stripe"); // not on the allowed list
    await live.go(page, "/", { box });
    await page.getByRole("button", { name: /A card payment goes through/ }).click();
    await expect(page.getByText(/Didn.t send .*allowed list/).first()).toBeVisible();
    await expect(page.getByRole("tab", { name: /^Needs a look [1-9]/ })).toBeVisible();
  });
});

test.describe("Theme", () => {
  // Theme lives in the account menu (the row at the bottom of the sidebar), in a submenu.
  const openTheme = async (page: Page) => {
    await page.getByRole("button", { name: /Account menu/ }).click();
    await page.getByRole("menuitem", { name: /^Theme/ }).click();
  };

  test("defaults to dark, switches, and remembers", async ({ page }) => {
    await demo.go(page);
    await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
    await openTheme(page);
    await page.getByRole("menuitemradio", { name: "Light" }).click();
    await expect(page.locator("html")).toHaveAttribute("data-theme", "light");
    await page.reload();
    await expect(page.locator("html")).toHaveAttribute("data-theme", "light");
    await openTheme(page);
    await expect(page.getByRole("menuitemradio", { name: "Light" })).toHaveAttribute("aria-checked", "true");
  });

  test("System follows the OS", async ({ browser }) => {
    const ctx = await browser.newContext({ colorScheme: "light" });
    const page = await ctx.newPage();
    await demo.go(page);
    await openTheme(page);
    await page.getByRole("menuitemradio", { name: "System" }).click();
    await expect(page.locator("html")).toHaveAttribute("data-theme", "light");
    await page.emulateMedia({ colorScheme: "dark" });
    await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
    await ctx.close();
  });
});

test.describe("Apps", () => {
  test("turning an app on adds it to the sidebar, and off removes it, and the server agrees", async ({ page }) => {
    const box = await live.newBox();
    await live.go(page, "/apps", { box });
    await expect(page.getByRole("tab", { name: /^Turned on 10$/ })).toBeVisible();
    await expect(sidebar(page).getByRole("link", { name: /Square/ })).toHaveCount(0);
    await page.getByRole("switch", { name: "Square on or off" }).click();
    await expect(sidebar(page).getByRole("link", { name: /Square/ })).toBeVisible();
    await expect(page.getByText("Square turned on at /square")).toBeVisible();
    await expect(page.getByRole("tab", { name: /^Turned on 11$/ })).toBeVisible();
    expect((await live.api<any>("GET", "/bootstrap", undefined, box.id)).enabled).toContain("square");
    expect((await live.fake(box, "/square/v2/locations"))?.status).toBe(200);

    await page.getByRole("switch", { name: "Square on or off" }).click();
    await expect(sidebar(page).getByRole("link", { name: /Square/ })).toHaveCount(0);
    expect((await live.fake(box, "/square/v2/locations"))?.status).toBe(404); // off means nothing answers there
  });

  test("an app turned on in another window shows up here by itself", async ({ page }) => {
    const box = await live.newBox();
    await live.go(page, "/apps", { box });
    await expect(sidebar(page).getByRole("link", { name: /Linear/ })).toHaveCount(0);
    await live.api("PUT", "/apps/linear", { on: true }, box.id);
    await expect(sidebar(page).getByRole("link", { name: /Linear/ })).toBeVisible();
    await expect(page.getByRole("tab", { name: /^Turned on 11$/ })).toBeVisible();
  });

  test("community apps warn first", async ({ page }) => {
    const box = await live.newBox();
    await live.go(page, "/apps", { box });
    await page.getByRole("switch", { name: "Linear on or off" }).click();
    const dialog = page.getByRole("dialog", { name: "Turn on Linear?" });
    await expect(dialog).toContainText("community app");
    await dialog.getByRole("button", { name: "Cancel" }).click();
    await expect(sidebar(page).getByRole("link", { name: /Linear/ })).toHaveCount(0);
    await page.getByRole("switch", { name: "Linear on or off" }).click();
    await page.getByRole("dialog").getByRole("button", { name: "Turn on" }).click();
    await expect(sidebar(page).getByRole("link", { name: /Linear/ })).toBeVisible();
  });

  test("a failed switch rolls back and says why", async ({ page }) => {
    const box = await live.newBox();
    await live.go(page, "/apps", { box });
    await expect(page.getByRole("tab", { name: /^Turned on 10$/ })).toBeVisible();
    await page.route("**/_lookalyke/api/apps/square", (route) => route.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ error: "The disk is full." }) }));
    await page.getByRole("switch", { name: "Square on or off" }).click();
    await expect(page.getByText("The disk is full.")).toBeVisible();
    await expect(page.getByRole("switch", { name: "Square on or off" })).toHaveAttribute("aria-checked", "false");
    await expect(sidebar(page).getByRole("link", { name: /Square/ })).toHaveCount(0);
  });

  test("Google's services can be turned on and off one by one", async ({ page }) => {
    const box = await live.newBox();
    await live.go(page, "/apps", { box });
    await expect(sidebar(page).getByRole("link", { name: /Maps/ })).toBeVisible();
    await page.getByRole("tab", { name: /^Turned on/ }).click();
    await page.getByRole("button", { name: "Choose Google services" }).first().click();
    await page.getByRole("switch", { name: "Google Maps on or off" }).click();
    await expect(page.getByText("Google Maps turned off")).toBeVisible();
    await expect(sidebar(page).getByRole("link", { name: /Maps/ })).toHaveCount(0);
    expect((await live.api<any>("GET", "/bootstrap", undefined, box.id)).partsOff).toContain("google:maps");
  });

  test("categories and search narrow the list", async ({ page }) => {
    await demo.go(page, "/apps");
    await page.getByRole("button", { name: /^Payments 3$/ }).click();
    await expect(page.getByRole("heading", { name: /All apps 3/ })).toBeVisible();
    await expect(page.getByText("Popular for testing")).toHaveCount(0);
    await page.getByRole("button", { name: /^All 27$/ }).click();
    await page.getByLabel("Find an app").fill("mailgun");
    await expect(page.getByRole("heading", { name: /All apps 1/ })).toBeVisible();
    await expect(page.getByRole("switch", { name: "Mailgun on or off" })).toBeVisible();
  });

  test("Community tab lists the four community apps", async ({ page }) => {
    await demo.go(page, "/apps");
    await page.getByRole("tab", { name: /^Community 4$/ }).click();
    await expect(page.getByRole("heading", { name: /Community apps 4/ })).toBeVisible();
  });

  test("Add from GitHub says it is not available yet instead of pretending", async ({ page }) => {
    await demo.go(page, "/apps");
    await page.getByRole("button", { name: "Add from GitHub" }).click();
    await page.getByLabel("GitHub repository").fill("someone/their-app");
    await page.getByRole("button", { name: "Install" }).click();
    await expect(page.getByText(/isn.t available in this version yet/)).toBeVisible();
  });
});

test.describe("Break things", () => {
  test("shows what the server has: Cloudflare Down and ABC Supply Slow in the demo", async ({ page }) => {
    await demo.go(page, "/break");
    const cf = page.getByRole("listitem").filter({ hasText: "Cloudflare" });
    await expect(cf.getByRole("radio", { name: "Down" })).toHaveAttribute("aria-checked", "true");
    await expect(cf.getByText("Turns every request away")).toBeVisible();
    const abc = page.getByRole("listitem").filter({ hasText: "ABC Supply" });
    await expect(abc.getByText("Waits 3 seconds before every answer")).toBeVisible();
  });

  test("slowing a service shows in the sidebar, the line describes it, and the server keeps it", async ({ page }) => {
    const box = await live.newBox();
    await live.go(page, "/break", { box });
    const stripe = page.getByRole("listitem").filter({ hasText: /^Stripe/ });
    await stripe.getByRole("radio", { name: "Slow" }).click();
    await expect(stripe.getByText("Waits 3 seconds before every answer")).toBeVisible();
    await expect(sidebar(page).getByRole("link", { name: /Stripe.*Slow/ })).toBeVisible();
    await stripe.getByRole("radio", { name: "10 s" }).click();
    await expect(stripe.getByText("Waits 10 seconds before every answer")).toBeVisible();
    await stripe.getByRole("radio", { name: "Errors" }).click();
    await stripe.getByRole("radio", { name: "401" }).click();
    await expect(stripe.getByText(/rejects the key/)).toBeVisible();
    await expect(async () => {
      expect((await live.api<any>("GET", "/bootstrap", undefined, box.id)).behavior.stripe).toMatchObject({ mode: "errors", errorStatus: 401 });
    }).toPass();
    // and the fake really answers 401 now
    expect((await live.fake(box, "/stripe/v1/customers"))?.status).toBe(401);
  });

  test("Google's parts have their own settings; the app's setting sets them all", async ({ page }) => {
    const box = await live.newBox();
    await live.go(page, "/break", { box });
    const gemini = page.locator(".svc-row--part").filter({ hasText: "Gemini" });
    await gemini.getByRole("radio", { name: "Slow" }).click();
    await expect(sidebar(page).getByRole("link", { name: /Gemini.*Slow/ })).toBeVisible();
    await expect(sidebar(page).getByRole("link", { name: /Google.*Slow/ })).toBeVisible(); // the group shows the worst part
    await expect(async () => {
      const b = (await live.api<any>("GET", "/bootstrap", undefined, box.id)).behavior;
      expect(b["google:gemini"].mode).toBe("slow");
      expect(b["google:maps"].mode).toBe("normal");
    }).toPass();
    await page.locator(".svc-row:not(.svc-row--part)").filter({ hasText: "Google" }).getByRole("radio", { name: "Down" }).click();
    await expect(async () => {
      const b = (await live.api<any>("GET", "/bootstrap", undefined, box.id)).behavior;
      expect(b["google:maps"].mode).toBe("down");
      expect(b["google:gemini"].mode).toBe("down");
    }).toPass();
  });

  test("the next card payment: the dashboard's words, the server's setting", async ({ page }) => {
    const box = await live.newBox();
    await live.go(page, "/break", { box });
    await expect(page.getByRole("radio", { name: "Goes through" })).toHaveAttribute("aria-checked", "true");
    await page.getByRole("radio", { name: "Not enough money" }).click();
    await page.getByRole("radio", { name: "Every payment" }).click();
    await expect(page.getByText("Until you change it")).toBeVisible();
    await expect(async () => {
      expect((await live.api<any>("GET", "/bootstrap", undefined, box.id)).settings.stripe).toMatchObject({ cardOutcome: "insufficient_funds", cardScope: "every" });
    }).toPass();
    await page.reload();
    await expect(page.getByRole("radio", { name: "Not enough money" })).toHaveAttribute("aria-checked", "true");
    await expect(page.getByRole("radio", { name: "Every payment" })).toHaveAttribute("aria-checked", "true");
    await page.getByRole("radio", { name: "Declined" }).click();
    await page.getByRole("radio", { name: "The next payment only" }).click();
    await expect(page.getByText("Then back to Goes through")).toBeVisible();
  });

  test("starting data: load, save what is there, reset everything", async ({ page }) => {
    const box = await live.newBox();
    await live.api("PUT", "/behavior/stripe", { mode: "slow" }, box.id);
    await live.go(page, "/break", { box });
    await expect(page.getByText("Empty").first()).toBeVisible();
    await expect(page.locator(".seed").filter({ hasText: "Empty" }).getByText("In use")).toBeVisible();
    await page.locator(".seed").filter({ hasText: "Busy spring week" }).getByRole("button", { name: "Load" }).click();
    await expect(page.locator(".seed").filter({ hasText: "Busy spring week" }).getByText("In use")).toBeVisible();
    await expect(page.getByText("Loaded “Busy spring week”")).toBeVisible();

    const stripe = page.getByRole("listitem").filter({ hasText: /^Stripe/ });
    await expect(stripe.getByRole("radio", { name: "Slow" })).toHaveAttribute("aria-checked", "true");
    await page.getByRole("button", { name: "Reset everything" }).click();
    await expect(page.getByText("Everything is back to normal")).toBeVisible();
    await expect(stripe.getByRole("radio", { name: "Normal" })).toHaveAttribute("aria-checked", "true");
  });

  test("Save what's there now as starting data adds it to the list", async ({ page }) => {
    const box = await live.newBox({ seed: "busy-spring-week" });
    await live.go(page, "/break", { box });
    // The list of starting data arrives after the page loads; count() does not wait for it.
    await expect(page.locator(".seed:not(.seed--foot)").first()).toBeVisible();
    const before = await page.locator(".seed:not(.seed--foot)").count();
    await page.getByRole("button", { name: /Save what.s there now as starting data/ }).click();
    await expect(page.getByText(/Saved as “My data \d+”/)).toBeVisible();
    await expect(page.locator(".seed:not(.seed--foot)")).toHaveCount(before + 1);
  });
});

test.describe("An app page (Stripe, in the demo)", () => {
  test("shows the declined payment with what was sent, what came back, and its webhooks", async ({ page }) => {
    await demo.go(page, "/services/stripe", { pin: true });
    await expect(page.getByRole("heading", { name: "Stripe", level: 1 })).toBeVisible();
    await expect(page.locator(".svc-status")).toHaveText(/^Normal \u00b7 127\.0\.0\.1:\d+\/stripe$/);
    await expect(page.getByRole("link", { name: /^Requests 24$/ })).toBeVisible();
    const detail = page.getByRole("article", { name: "Pay invoice #1043" });
    await expect(detail).toContainText("402 card_declined");
    await expect(detail).toContainText("payment_method=pm_0341");
    await expect(detail).toContainText('"code": "card_declined"');
    await expect(detail).toContainText("Today at 2:14:07 PM");
    await expect(detail.getByRole("link", { name: "Change in Break things" })).toHaveAttribute("href", "/break");
    await expect(detail.getByText("Your app answered 500")).toBeVisible();
    await expect(detail.getByText("Your app answered 200")).toBeVisible();
  });

  test("selecting another request changes the detail, and Errors narrows the list", async ({ page }) => {
    await demo.go(page, "/services/stripe", { pin: true });
    await page.getByRole("button", { name: /Refund \$80.00 on invoice #1037/ }).click();
    await expect(page.getByRole("article", { name: /Refund/ })).toContainText("POST /v1/refunds");
    await page.getByRole("button", { name: /Errors/ }).first().click();
    await expect(page.getByRole("button", { name: /Refund/ })).toHaveCount(0);
    await expect(page.getByRole("button", { name: /Pay invoice #1043/ })).toBeVisible();
  });

  test("Copy as curl puts a curl command with the sandbox's key on the clipboard", async ({ page }) => {
    const main = await demo.mainBox();
    await demo.go(page, "/services/stripe", { pin: true });
    await page.getByRole("button", { name: "Copy as curl" }).click();
    const text = await page.evaluate(() => navigator.clipboard.readText());
    expect(text).toContain("curl -X POST");
    expect(text).toContain("/stripe/v1/invoices/in_1043/pay");
    expect(text).toContain("Idempotency-Key: pay-in_1043-3");
    expect(text).toContain(main.secretKey);
  });

  test("resending a webhook from the detail pane", async ({ page }) => {
    const box = await live.newBox({ seed: "busy-spring-week" });
    const app = await receiver(500);
    await live.setTarget(box, "stripe", `${app.url}/stripe`);
    await live.api("POST", "/apps/stripe/triggers/payment.succeeded", {}, box.id);
    await live.go(page, "/services/stripe?tab=webhooks", { box });
    await expect(page.getByText("Failed, tries again").first()).toBeVisible();
    app.answer(200);
    await page.getByRole("article").getByRole("button", { name: "Send again" }).click();
    await expect(page.getByText("Your app answered 200").first()).toBeVisible();
    await app.close();
  });

  test("tabs: webhooks, saved data, how it behaves", async ({ page }) => {
    await demo.go(page, "/services/stripe", { pin: true });
    await page.getByRole("link", { name: /^Webhooks/ }).click();
    await expect(page).toHaveURL(/tab=webhooks/);
    await expect(page.getByText("Failed, tries again").first()).toBeVisible();
    await page.getByRole("link", { name: /^Saved data/ }).click();
    await expect(page.getByRole("button", { name: /^Customers 40$/ })).toBeVisible();
    await expect(page.getByText("Maple Ridge HOA").first()).toBeVisible();
    await page.getByRole("button", { name: /Invoices/ }).click();
    await expect(page.getByText("Invoice #1042")).toBeVisible();
    await page.getByRole("link", { name: /^How it behaves/ }).click();
    await expect(page.getByRole("radio", { name: "Normal" })).toBeVisible();
    await expect(page.getByRole("radio", { name: "Declined" })).toBeVisible();
  });

  test("Saved data is empty in a fresh sandbox, and fills in as your app creates records", async ({ page }) => {
    const box = await live.newBox();
    await live.go(page, "/services/stripe?tab=data", { box });
    await expect(page.getByText("Nothing saved yet")).toBeVisible();
    await live.fake(box, "/stripe/v1/customers", { method: "POST", auth: "basic", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ name: "Riley Park", email: "riley@example.com" }) });
    await expect(page.getByText("Riley Park")).toBeVisible();
    await expect(page.getByText("Nothing saved yet")).toHaveCount(0);
  });

  test("Reset Stripe asks first, names what it will wipe, then empties its requests", async ({ page }) => {
    const box = await live.newBox({ seed: "busy-spring-week" });
    await live.fake(box, "/stripe/v1/customers");
    await live.fake(box, "/stripe/v1/products");
    await live.fake(box, "/anthropic/v1/models", { auth: "none", headers: { "x-api-key": box.secretKey, "anthropic-version": "2023-06-01" } });
    await live.go(page, "/services/stripe", { box });
    await expect(page.getByRole("link", { name: /^Requests 2$/ })).toBeVisible();
    await page.getByRole("button", { name: "More for Stripe" }).click();
    await page.getByRole("menuitem", { name: "Reset Stripe" }).click();
    const d = page.getByRole("dialog", { name: "Reset Stripe?" });
    await expect(d).toContainText("2 requests and 0 webhooks in its log");
    await expect(d).toContainText(/\d+ saved records \(customers, invoices, cards and payouts\)/);
    await expect(d).toContainText("Break things settings, back to Normal");
    await expect(d).toContainText("Your other apps aren\u2019t touched.");
    await d.getByRole("button", { name: "Cancel" }).click();
    await expect(page.getByRole("link", { name: /^Requests 2$/ })).toBeVisible();

    await page.getByRole("button", { name: "More for Stripe" }).click();
    await page.getByRole("menuitem", { name: "Reset Stripe" }).click();
    await page.getByRole("dialog", { name: "Reset Stripe?" }).getByRole("button", { name: "Reset Stripe" }).click();
    await expect(page.getByText("Stripe is back to its starting data")).toBeVisible();
    await expect(page.getByText("Nothing has called Stripe yet.")).toBeVisible();
    await expect(sidebar(page).getByRole("link", { name: /^Stripe\s*0$/ })).toBeVisible();
  });

  test("an app that is turned off offers to turn it on", async ({ page }) => {
    const box = await live.newBox();
    await live.go(page, "/services/square", { box });
    await expect(page.getByText("Square is turned off")).toBeVisible();
    await page.getByRole("button", { name: "Turn on Square" }).click();
    await expect(sidebar(page).getByRole("link", { name: /Square/ })).toBeVisible();
    await expect(page.getByRole("heading", { name: "Square", level: 1 })).toBeVisible();
    await expect(page.getByText("Nothing has called Square yet.")).toBeVisible();
  });

  test("an app that does not exist says so", async ({ page }) => {
    await demo.go(page, "/services/nope");
    await expect(page.getByRole("heading", { name: "Not found" })).toBeVisible();
  });
});

test.describe("Google (an app made of parts)", () => {
  test("requests land on the part that answered, and the part pages filter to it", async ({ page }) => {
    const box = await live.newBox();
    await live.fake(box, "/google/calendar/v3/users/me/calendarList");
    await live.fake(box, "/google/v1beta/models");
    await live.go(page, "/services/google", { box });
    await expect(page.getByRole("link", { name: /^Requests 2$/ })).toBeVisible();
    await expect(sidebar(page).getByRole("link", { name: /^Calendar\s*1$/ })).toBeVisible();
    await expect(sidebar(page).getByRole("link", { name: /^Gemini\s*1$/ })).toBeVisible();
    await sidebar(page).getByRole("link", { name: /^Gemini/ }).click();
    await expect(page.getByRole("heading", { name: "Google" })).toBeVisible();
    await expect(page.getByRole("link", { name: /^Requests 1$/ })).toBeVisible();
    await expect(page.locator(".svc-status")).toContainText("/v1beta");
  });
});

test.describe("Customer's phone (Quo and Twilio)", () => {
  test("Quo opens on the phones, with Dana's conversation", async ({ page }) => {
    await demo.go(page, "/services/quo", { pin: true });
    await expect(page.getByRole("heading", { name: "Customer phones" })).toBeVisible();
    await expect(page.getByLabel("Conversation with Dana Whitfield")).toContainText("Hi Dana, thanks for booking with Maple Crew!");
    await expect(page.getByText("Your app texts from")).toBeVisible();
    await expect(page.getByRole("tab", { name: /^All 4$/ })).toBeVisible();
    await expect(page.getByRole("tab", { name: /^Unread \d+$/ })).toBeVisible();
    await expect(page.getByRole("tab", { name: /^Opted out 1$/ })).toBeVisible();
    await expect(page.locator(".pill")).toContainText("(555) 010-0100");
  });

  test("a fresh sandbox has no phones, and says so", async ({ page }) => {
    const box = await live.newBox();
    await live.go(page, "/services/quo", { box });
    await expect(page.getByRole("heading", { name: "Customer phones" })).toBeVisible();
    await expect(page.getByText("No phones yet.")).toBeVisible();
    await expect(page.getByText("Add a phone to start texting as a customer.")).toBeVisible();
    await expect(page.getByRole("tab", { name: /^All 0$/ })).toBeVisible();
  });

  test("sending as the customer reaches your app and shows in Activity", async ({ page }) => {
    const box = await live.newBox({ seed: "busy-spring-week" });
    const app = await receiver(200);
    try {
      await live.setTarget(box, "quo", `${app.url}/quo`);
      await live.go(page, "/services/quo", { box });
      await page.getByLabel("Text as Dana").fill("See you at 9");
      await page.getByRole("button", { name: "Send" }).click();
      const convo = page.getByLabel("Conversation with Dana Whitfield");
      const sent = convo.locator(".cluster").filter({ hasText: "See you at 9" });
      await expect(sent.getByText(/your app answered 200/)).toBeVisible();
      await expect(page.getByLabel("Text as Dana")).toHaveValue("");
      await expect.poll(() => app.hits.some((h) => h.body.includes("See you at 9"))).toBe(true);
      await sidebar(page).getByRole("link", { name: "Activity" }).click();
      await expect(page.getByText(/Told your app that Dana Whitfield texted: “See you at 9”\. It answered 200\./)).toBeVisible();
    } finally {
      await app.close();
    }
  });

  test("a customer text that your app refuses is shown as such", async ({ page }) => {
    const box = await live.newBox({ seed: "busy-spring-week" });
    const app = await receiver(500);
    await live.setTarget(box, "quo", `${app.url}/quo`);
    await live.go(page, "/services/quo", { box });
    await page.getByLabel("Text as Dana").fill("Anyone there?");
    await page.getByRole("button", { name: "Send" }).click();
    await expect(page.getByLabel("Conversation with Dana Whitfield").getByText("Anyone there?")).toBeVisible();
    await expect(page.getByLabel("Conversation with Dana Whitfield").getByText(/your app answered 500/).last()).toBeVisible();
    await app.close();
  });

  test("quick replies, opting out and the next-text outcome all persist", async ({ page }) => {
    const box = await live.newBox({ seed: "busy-spring-week" });
    await live.go(page, "/services/quo", { box });
    await expect(page.getByRole("tab", { name: /^Opted out 1$/ })).toBeVisible();
    await page.getByRole("button", { name: "STOP", exact: true }).click();
    await expect(page.getByLabel("Conversation with Dana Whitfield").locator(".bubble", { hasText: "STOP" })).toBeVisible();
    await expect(page.getByRole("switch", { name: "Opted out" })).toHaveAttribute("aria-checked", "true");
    await page.getByRole("radio", { name: /Fails/ }).click();
    await expect(page.getByRole("radio", { name: /Fails/ })).toHaveAttribute("aria-checked", "true");
    await expect(page.getByRole("tab", { name: /^Opted out 2$/ })).toBeVisible();
    await page.reload();
    await expect(page.getByRole("tab", { name: /^Opted out 2$/ })).toBeVisible();
    await expect(page.getByRole("radio", { name: /Fails/ })).toHaveAttribute("aria-checked", "true");
    // turning the switch back off is optimistic and stays
    await page.getByRole("switch", { name: "Opted out" }).click();
    await expect(page.getByRole("switch", { name: "Opted out" })).toHaveAttribute("aria-checked", "false");
    await expect(page.getByRole("tab", { name: /^Opted out 1$/ })).toBeVisible();
  });

  test("switching phones, searching, renaming, adding and deleting one", async ({ page }) => {
    const box = await live.newBox({ seed: "busy-spring-week" });
    await live.go(page, "/services/quo", { box });
    await page.getByRole("button", { name: /Ortega Landsc/ }).click();
    await expect(page.getByLabel(/Conversation with Ortega/)).toContainText("Reminder: your visit is tomorrow");
    await page.getByLabel("Find a name or number").fill("8812");
    await expect(page.getByRole("button", { name: /\(555\) 010-8812/ })).toBeVisible();
    await expect(page.getByRole("button", { name: /Ortega/ })).toHaveCount(0);
    await page.getByLabel("Find a name or number").fill("");

    await page.getByRole("button", { name: "Add a phone" }).click();
    await page.getByLabel("Name", { exact: true }).fill("Riley Park");
    await page.getByLabel("Phone number", { exact: true }).fill("(555) 010-7777");
    await page.getByRole("button", { name: "Add phone" }).click();
    await expect(page.getByLabel("Conversation with Riley Park")).toBeVisible();
    await expect(page.getByRole("tab", { name: /^All 5$/ })).toBeVisible();

    await page.getByRole("button", { name: "Rename" }).click();
    await page.getByLabel("Name", { exact: true }).fill("Riley P.");
    await page.keyboard.press("Enter");
    await expect(page.getByLabel("Conversation with Riley P.")).toBeVisible();

    await page.getByRole("button", { name: "Delete this phone" }).click();
    await page.getByRole("button", { name: "Click again to delete" }).click();
    await expect(page.getByText("Phone deleted")).toBeVisible();
    await expect(page.getByRole("tab", { name: /^All 4$/ })).toBeVisible();
    await expect(page.getByRole("button", { name: /Riley P\./ })).toHaveCount(0);
  });

  test("a new phone with a number the server refuses says why", async ({ page }) => {
    const box = await live.newBox();
    await live.go(page, "/services/quo", { box });
    await page.getByRole("button", { name: "Add a phone" }).click();
    await page.getByLabel("Phone number", { exact: true }).fill("not a number");
    await page.getByRole("button", { name: "Add phone" }).click();
    await expect(page.locator(".toasts .toast")).toBeVisible();
    await expect(page.getByLabel("Phone number", { exact: true })).toBeVisible(); // the form stays open
  });

  test("a text your app sends appears on the phone by itself", async ({ page }) => {
    const box = await live.newBox({ seed: "busy-spring-week" });
    await live.go(page, "/services/quo", { box });
    await expect(page.getByLabel("Conversation with Dana Whitfield")).toBeVisible();
    const res = await live.fake(box, "/quo/v1/messages", {
      method: "POST",
      auth: "none",
      headers: { authorization: box.secretKey, "content-type": "application/json" },
      body: JSON.stringify({ content: "Your crew is on the way", from: "+15550100100", to: ["+15550104471"] }),
    });
    expect(res?.status).toBeLessThan(300);
    await expect(page.getByLabel("Conversation with Dana Whitfield")).toContainText("Your crew is on the way");
  });

  test("Twilio has its own phones, its own number and its own webhook address", async ({ page }) => {
    const box = await live.newBox({ seed: "busy-spring-week" });
    const app = await receiver();
    await live.setTarget(box, "twilio", `${app.url}/twilio`);
    await live.go(page, "/services/twilio", { box });
    await expect(page.locator(".pill")).toContainText("(555) 010-0199");
    await expect(page.getByText("/api/webhooks/twilio")).toBeVisible();
    await app.close();
  });

  test("without a webhook address the phone says it is not set", async ({ page }) => {
    const box = await live.newBox({ seed: "busy-spring-week" });
    await live.go(page, "/services/twilio", { box });
    await expect(page.getByText("Webhook address")).toBeVisible();
    await expect(page.locator(".fact--stack dd")).toHaveText("Not set");
  });

  test("the requests are still reachable", async ({ page }) => {
    await demo.go(page, "/services/quo", { pin: true });
    await page.getByRole("link", { name: /See Quo’s requests/ }).click();
    await expect(page.getByRole("heading", { name: "Quo", level: 1 })).toBeVisible();
    await expect(page.getByRole("link", { name: /^Requests/ })).toBeVisible();
  });
});

test.describe("Your account (sign-in is off on this machine)", () => {
  test("the row says This computer, and there is no People and no Sign out", async ({ page }) => {
    await demo.go(page);
    await expect(page.getByRole("button", { name: /^This computer, main sandbox/ })).toBeVisible();
    await page.getByRole("button", { name: /Account menu/ }).click();
    const menu = page.getByRole("menu", { name: "Account" });
    await expect(menu).toContainText("This computer");
    await expect(menu).toContainText("Sign-in is off on this machine");
    await expect(menu.getByRole("menuitem", { name: "People" })).toHaveCount(0);
    await expect(menu.getByRole("menuitem", { name: "Your account" })).toHaveCount(0);
    await expect(menu.getByRole("menuitem", { name: "Sign out" })).toHaveCount(0);
    await expect(menu.getByRole("menuitem", { name: /^Sandbox/ })).toBeVisible();
  });

  test("account pages are not for a machine with no accounts", async ({ page }) => {
    await demo.go(page, "/people");
    await expect(page.getByRole("heading", { name: "Setup", level: 1 })).toBeVisible();
    await demo.go(page, "/account");
    await expect(page.getByRole("heading", { name: "Setup", level: 1 })).toBeVisible();
    await demo.go(page, "/sign-in");
    await expect(page.getByRole("heading", { name: "Activity", level: 1 })).toBeVisible();
    await expect(page).toHaveURL(/\/$/);
  });

  test("the sidebar can collapse to icons and remembers", async ({ page }) => {
    const saved = async () => (await live.api("GET", "/session")).prefs.sidebarCollapsed;
    try {
      await live.go(page);
      await expect(sidebar(page).getByRole("link", { name: "Activity" })).toBeVisible();
      await page.getByRole("button", { name: "Collapse sidebar" }).click();
      await expect(page.getByRole("button", { name: "Expand sidebar" })).toHaveAttribute("aria-expanded", "false");
      await expect.poll(() => page.evaluate(() => localStorage.getItem("lookalyke-sidebar"))).toBe("collapsed");
      await expect.poll(saved).toBe(true);
      await page.reload();
      await expect(page.getByRole("button", { name: "Expand sidebar" })).toBeVisible();
      await page.keyboard.press("Control+\\");
      await expect(page.getByRole("button", { name: "Collapse sidebar" })).toBeVisible();
      await expect.poll(saved).toBe(false);
    } finally {
      await live.api("PATCH", "/account/prefs", { sidebarCollapsed: null });
    }
  });

  test("collapsed, every icon, logo and the avatar sit on one line, and the current page is highlighted", async ({ page }) => {
    await page.addInitScript(() => localStorage.setItem("lookalyke-sidebar", "collapsed"));
    await live.go(page, "/apps");
    await expect(page.getByRole("button", { name: "Expand sidebar" })).toHaveAttribute("aria-expanded", "false");
    await page.waitForTimeout(700); // the width spring settles
    const centers = await page.evaluate(() => {
      const sb = document.querySelector(".sidebar")!;
      const cx = (el: Element) => {
        const b = el.getBoundingClientRect();
        return b.x + b.width / 2;
      };
      const out: Array<{ what: string; cx: number }> = [{ what: "logo", cx: cx(sb.querySelector(".brand svg")!) }];
      sb.querySelectorAll(".nav-item").forEach((a) => out.push({ what: `nav ${a.getAttribute("aria-label")}`, cx: cx(a.querySelector("svg")!) }));
      sb.querySelectorAll(".service").forEach((a) => out.push({ what: `service ${a.getAttribute("aria-label") ?? a.textContent}`, cx: cx(a.querySelector(".svc-glyph")!) }));
      out.push({ what: "avatar", cx: cx(sb.querySelector(".account__row > *")!) });
      out.push({ what: "expand", cx: cx(sb.querySelector(".collapse-btn svg")!) });
      return out;
    });
    expect(centers.length).toBeGreaterThan(12);
    const mid = centers.find((c) => c.what === "avatar")!.cx;
    for (const c of centers) expect(Math.abs(c.cx - mid), `${c.what} is ${(c.cx - mid).toFixed(1)}px off the line`).toBeLessThanOrEqual(0.8);
    // A tooltip must not strip the links' own styles: Apps is the current page, so it is highlighted.
    await expect(sidebar(page).getByRole("link", { name: "Apps" })).toHaveClass(/\bnav-item\b.*\bis-active\b/);
    await expect(sidebar(page).getByRole("link", { name: "Stripe" })).toHaveClass(/\bservice\b/);
    expect(await sidebar(page).locator("a[class*='=>']").count()).toBe(0);
  });
});

test.describe("Setup", () => {
  test("keys can be revealed, copied and rotated, and the old key stops working", async ({ page }) => {
    const box = await live.newBox();
    await live.go(page, "/setup", { box });
    const masked = box.secretKey.replace(/(?<=lk_secret_).+(?=.{4}$)/, (m) => "\u2022".repeat(m.length));
    await expect(page.getByText(masked, { exact: true })).toBeVisible();
    await page.getByRole("button", { name: "Show the secret key" }).click();
    await expect(page.getByText(box.secretKey, { exact: true })).toBeVisible();
    await page.getByRole("button", { name: "Copy", exact: true }).first().click();
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(box.secretKey);
    expect((await live.fake(box, "/stripe/v1/customers"))?.status).toBe(200);

    await page.getByRole("button", { name: "Rotate keys" }).click();
    await expect(page.getByText("New keys made. The old ones stop working now")).toBeVisible();
    await expect(page.getByText(box.secretKey, { exact: true })).toHaveCount(0);
    expect((await live.fake(box, "/stripe/v1/customers"))?.status).toBe(401); // the old key is dead at once
    const fresh = (await live.api<any[]>("GET", "/sandboxes")).find((b) => b.id === box.id)!;
    expect(fresh.secretKey).not.toBe(box.secretKey);
    expect((await live.fake({ ...box, secretKey: fresh.secretKey }, "/stripe/v1/customers"))?.status).toBe(200);
    await expect(page.getByText(fresh.secretKey, { exact: true })).toBeVisible(); // Show was already on, so the new key is shown
  });

  test("lines to paste, then the allowed webhook addresses", async ({ page }) => {
    const box = await live.newBox();
    await live.go(page, "/setup", { box });
    // Stripe's Connect fields are open by default; Twilio's open on click and carry an AC... account SID.
    await expect(page.getByRole("textbox", { name: "Publishable key", exact: true })).toHaveValue(box.publicKey);
    await page.getByRole("button", { name: /Twilio/ }).click();
    await expect(page.locator('#app-twilio [data-field="sid"] input')).toHaveValue(/^AC[0-9a-f]{32}$/);
    const host = `100.64.${Math.floor(Math.random() * 200)}.7:8787`;
    await page.getByLabel("Add an allowed address").fill(host);
    await page.getByRole("button", { name: "Allow" }).click();
    await expect(page.getByText(host, { exact: true })).toBeVisible();
    expect(await live.api("GET", "/webhook-hosts")).toContain(host);
    await page.getByRole("button", { name: `Remove ${host}` }).click();
    await expect(page.getByText(host, { exact: true })).toHaveCount(0);
    expect(await live.api("GET", "/webhook-hosts")).not.toContain(host);
  });

  test("a webhook address for an app starts empty and is saved on the server", async ({ page }) => {
    const box = await live.newBox();
    await live.go(page, "/setup", { box });
    const section = page.locator("#app-stripe");
    const field = section.getByRole("textbox", { name: "Webhooks go to", exact: true });
    await expect(field).toHaveValue("");
    await expect(field).toHaveAttribute("placeholder", /Not set/);
    await expect(section).not.toContainText("doesn\u2019t look like a web address"); // empty is not a mistake
    await field.fill("http://127.0.0.1:8787/hooks/stripe");
    await field.press("Enter");
    await expect(async () => expect((await live.api<any[]>("GET", "/sandboxes")).find((b) => b.id === box.id)!.webhookTargets.stripe).toBe("http://127.0.0.1:8787/hooks/stripe")).toPass();
    // the Connect panel on Stripe's page shows it
    await sidebar(page).getByRole("link", { name: /Stripe/ }).click();
    await page.getByRole("button", { name: "Connect", exact: true }).click();
    await expect(page.getByRole("dialog", { name: "Connect your app to Stripe" }).getByRole("textbox", { name: "Webhooks go to", exact: true })).toHaveValue("http://127.0.0.1:8787/hooks/stripe");
  });

  test("an address that is not http is refused by the server, with its sentence", async ({ page }) => {
    const box = await live.newBox();
    await live.go(page, "/setup", { box });
    const field = page.locator("#app-stripe").getByRole("textbox", { name: "Webhooks go to", exact: true });
    await field.fill("ftp://example.com/hooks");
    await field.press("Enter");
    await expect(page.getByText("Webhooks go to http or https addresses only.")).toBeVisible();
  });

  test("with no apps turned on, Setup and Break things say so", async ({ page }) => {
    const box = await live.newBox();
    for (const id of (await live.api<any>("GET", "/bootstrap", undefined, box.id)).enabled as string[]) await live.api("PUT", `/apps/${id}`, { on: false }, box.id);
    await live.go(page, "/setup", { box });
    await expect(page.getByText("No apps are turned on. Turn one on in Apps and its fields show up here.")).toBeVisible();
    await live.go(page, "/break", { box });
    await expect(page.getByText("Nothing is turned on. Turn an app on in Apps and it shows up here.")).toBeVisible();
    await live.go(page, "/", { box });
    await expect(page.getByText("Nothing yet")).toBeVisible();
    await expect(page.getByText("Make something happen")).toBeVisible();
  });

  test("the sandboxes section: switch, rename and delete", async ({ page }) => {
    const a = await live.newBox({ name: `ren-${Math.random().toString(36).slice(2, 7)}` });
    const b = await live.newBox({ name: `del-${Math.random().toString(36).slice(2, 7)}` });
    await live.go(page, "/setup", { box: a });
    const rowOf = (id: string) => page.locator(`[data-sandbox="${id}"]`);
    await expect(rowOf(a.id)).toContainText("In use");
    await expect(rowOf(b.id)).toBeVisible();

    // rename the one in use: its id changes with its name, and the page follows
    const newName = `${a.id}-new`;
    await page.getByRole("button", { name: `Rename ${a.id}` }).click();
    await page.getByLabel("Sandbox name").fill(newName);
    await page.getByRole("dialog").getByRole("button", { name: "Rename" }).click();
    await expect(rowOf(newName)).toContainText("In use");
    await expect(rowOf(a.id)).toHaveCount(0);
    await expect(page.getByText(/Keys for/)).toContainText(newName);
    await expect(async () => expect(await page.evaluate(() => localStorage.getItem("lookalyke-sandbox"))).toBe(newName)).toPass();
    expect((await live.api<any>("GET", "/bootstrap", undefined, newName)).activeSandbox).toBe(newName);
    // the keys did not change, and still work
    expect((await live.fake({ ...a, id: newName }, "/stripe/v1/customers"))?.status).toBe(200);

    // switch to the other, then delete it from there: not possible, so delete the first one's row instead
    await rowOf(b.id).getByRole("button", { name: "Switch to it" }).click();
    await expect(rowOf(b.id)).toContainText("In use");
    await page.getByRole("button", { name: `Delete ${newName}` }).click();
    await page.getByRole("dialog").getByRole("button", { name: `Delete ${newName}` }).click();
    await expect(rowOf(newName)).toHaveCount(0);
    expect((await live.api<any[]>("GET", "/sandboxes")).map((s) => s.id)).not.toContain(newName);

    // delete the one in use: the dashboard moves to another sandbox
    await page.getByRole("button", { name: `Delete ${b.id}` }).click();
    await page.getByRole("dialog").getByRole("button", { name: `Delete ${b.id}` }).click();
    await expect(rowOf(b.id)).toHaveCount(0);
    await expect(page.locator("[data-sandbox]").filter({ hasText: "In use" })).toHaveCount(1);
  });

  test("renaming to a name that is taken says so", async ({ page }) => {
    const a = await live.newBox();
    const b = await live.newBox();
    await live.go(page, "/setup", { box: a });
    await page.getByRole("button", { name: `Rename ${a.id}` }).click();
    await page.getByLabel("Sandbox name").fill(b.id);
    await page.getByRole("dialog").getByRole("button", { name: "Rename" }).click();
    await expect(page.getByText(`There's already a sandbox called "${b.id}".`)).toBeVisible();
    await expect(page.getByRole("dialog")).toBeVisible(); // stays open for another try
  });
});

test.describe("Sandboxes (the account menu)", () => {
  test("the menu lists them, switches between them and makes new ones", async ({ page }) => {
    const other = await live.newBox({ name: `other-${Math.random().toString(36).slice(2, 7)}` });
    await live.go(page, "/setup", { box: "main" });
    const main = await live.mainBox();
    await expect(page.getByText(/Keys for/)).toContainText("main");
    await page.getByRole("button", { name: /Account menu/ }).click();
    await page.getByRole("menuitem", { name: /^Sandbox/ }).click();
    await page.getByRole("menuitemradio", { name: other.id }).click();
    await expect(page.getByText(/Keys for/)).toContainText(other.id);
    await expect(page.getByText(`Switched to “${other.id}”`)).toBeVisible();
    await expect(async () => expect(await page.evaluate(() => localStorage.getItem("lookalyke-sandbox"))).toBe(other.id)).toPass();
    // the Connect panels now read the other sandbox's keys
    await sidebar(page).getByRole("link", { name: /Stripe/ }).click();
    await page.getByRole("button", { name: "Connect", exact: true }).click();
    await page.getByRole("dialog").getByRole("button", { name: "Show" }).first().click();
    await expect(page.getByRole("dialog").getByRole("textbox", { name: "Secret key", exact: true })).toHaveValue(other.secretKey);
    expect(other.secretKey).not.toBe(main.secretKey);

    // make a new one: the dialog shows its keys, and the dashboard is in it
    const name = `Pricing Branch ${Math.random().toString(36).slice(2, 6)}`;
    await page.getByRole("button", { name: /Account menu/ }).click();
    await page.getByRole("menuitem", { name: /^Sandbox/ }).click();
    await page.getByRole("menuitem", { name: "New sandbox" }).click();
    await page.getByLabel("Sandbox name").fill(name);
    await page.keyboard.press("Enter");
    const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, "-");
    await expect(page.getByRole("dialog", { name: `Made “${slug}”` })).toBeVisible();
    const shown = await page.getByRole("textbox", { name: "Secret key" }).inputValue();
    expect(shown).toMatch(/^lk_secret_[0-9a-f]{16}$/);
    expect((await live.fake({ ...other, id: slug, secretKey: shown }, "/stripe/v1/customers"))?.status).toBe(200);
    await page.getByRole("button", { name: "Done" }).click();
    await expect(page.getByRole("button", { name: new RegExp(`${slug} sandbox`) })).toBeVisible();
    await page.getByRole("button", { name: "Connect", exact: true }).click();
    await page.getByRole("dialog").getByRole("button", { name: "Show" }).first().click();
    await expect(page.getByRole("dialog").getByRole("textbox", { name: "Secret key", exact: true })).toHaveValue(shown);
  });

  test("a name that is taken says so and keeps the dialog", async ({ page }) => {
    const taken = await live.newBox();
    await live.go(page, "/setup");
    await page.getByRole("button", { name: /Account menu/ }).click();
    await page.getByRole("menuitem", { name: /^Sandbox/ }).click();
    await page.getByRole("menuitem", { name: "New sandbox" }).click();
    await page.getByLabel("Sandbox name").fill(taken.id);
    await page.getByRole("button", { name: "Make sandbox" }).click();
    await expect(page.getByText(`There's already a sandbox called "${taken.id}".`)).toBeVisible();
    await expect(page.getByRole("dialog", { name: "New sandbox" })).toBeVisible();
  });

  test("a sandbox deleted elsewhere does not strand the dashboard on reload", async ({ page }) => {
    const gone = await live.newBox();
    await live.go(page, "/", { box: gone });
    await expect(page.getByRole("heading", { name: "Activity", level: 1 })).toBeVisible();
    await live.api("DELETE", `/sandboxes/${gone.id}`);
    await page.reload();
    await expect(page.getByRole("heading", { name: "Activity", level: 1 })).toBeVisible();
    await expect(page.getByRole("button", { name: /Account menu/ })).not.toContainText(gone.id);
  });
});

test.describe("Test inbox (Resend)", () => {
  test("renders mail in a sandboxed frame, with text and source views", async ({ page }) => {
    await demo.go(page, "/services/resend", { pin: true });
    await page.getByRole("link", { name: "Test inbox" }).click();
    await expect(page.getByRole("heading", { name: "Resend test inbox" })).toBeVisible();
    await expect(page.getByText(/^9 emails/)).toBeVisible();
    const view = page.getByRole("region", { name: "Message" });
    const frame = view.locator("iframe");
    await expect(frame).toHaveAttribute("sandbox", "");
    await page.getByRole("button", { name: /dana@example.com/ }).first().click();
    await expect(view.getByRole("heading", { name: "Invoice #1043 from Maple Crew" })).toBeVisible();
    await expect(page.frameLocator("iframe").getByText("$1,240.00")).toBeVisible();
    await view.getByRole("tab", { name: "Text" }).click();
    await expect(view.locator("pre")).toContainText("1,240.00");
    await view.getByRole("tab", { name: "Source" }).click();
    await expect(view.locator("pre")).toContainText("<");
    await page.getByRole("button", { name: /billing@pinecourt/ }).click();
    await expect(view.getByText("· Bounced")).toBeVisible();
  });

  test("an empty inbox says so, and mail your app sends arrives by itself", async ({ page }) => {
    const box = await live.newBox();
    await live.go(page, "/services/resend?view=inbox", { box });
    await expect(page.getByText("Nothing has been sent through Resend yet.")).toBeVisible();
    await expect(page.getByText(/^0 emails/)).toBeVisible();
    const sent = await live.fake(box, "/resend/emails", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ from: "Maple Crew <hello@maplecrew.example>", to: ["ortega@example.com"], subject: "Your visit is Tuesday", html: "<p>See you <b>Tuesday</b>.</p>" }) });
    expect(sent?.status).toBe(200);
    await expect(page.getByText("Your visit is Tuesday").first()).toBeVisible();
    await expect(page.getByText(/^1 email/)).toBeVisible();
    await expect(page.frameLocator("iframe").getByText("See you Tuesday.")).toBeVisible();
  });

  test("An email bounces marks the message", async ({ page }) => {
    const box = await live.newBox({ seed: "busy-spring-week" });
    const app = await receiver(200);
    await live.setTarget(box, "resend", `${app.url}/resend`);
    await live.go(page, "/", { box });
    await page.getByRole("button", { name: /An email bounces/ }).click();
    await expect(page.getByText(/email\.bounced/).first()).toBeVisible();
    await expect.poll(() => app.hits.some((h) => h.body.includes("email.bounced"))).toBe(true);
    await sidebar(page).getByRole("link", { name: /Resend/ }).click();
    await page.getByRole("link", { name: "Test inbox" }).click();
    await expect(page.getByText("Bounced").first()).toBeVisible();
    await app.close();
  });
});

test("unknown routes go home", async ({ page }) => {
  await demo.go(page, "/nope/not-here");
  await expect(page.getByRole("heading", { name: "Activity", level: 1 })).toBeVisible();
});
