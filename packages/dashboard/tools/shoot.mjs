/**
 * Screenshot the running dashboard at the mockups' exact size (1440 css px
 * wide, 1.5x) with the clock pinned so relative times match.
 *
 *   node tools/shoot.mjs <name> [theme] [--url http://127.0.0.1:5173]
 *
 * Names: activity, stripe, phone, break, apps, signin
 */
import { chromium } from "@playwright/test";
import fs from "node:fs";

const [name = "activity", themeArg = "dark", ...rest] = process.argv.slice(2);
const url = (rest.find((a) => a.startsWith("--url="))?.slice(6)) ?? process.env.URL ?? "http://127.0.0.1:5173";
const tab = rest.find((a) => a.startsWith("--tab="))?.slice(6);
const menu = rest.includes("--menu");
const account = rest.find((a) => a.startsWith("--account"))?.split("=")[1] ?? (rest.includes("--account") ? "root" : undefined); // --account | --account=sandbox | --account=theme
const collapse = rest.includes("--collapsed");
const out = process.env.OUT ?? "/tmp/lk-shots";
fs.mkdirSync(out, { recursive: true });

const SCREENS = {
  activity: { path: "/", w: 1440, h: 1114, clock: "14:16:30", extra: "" },
  stripe: { path: "/services/stripe", w: 1440, h: 1040, clock: "14:16:30" },
  phone: { path: "/services/quo", w: 1440, h: 1076, clock: "14:21:00" },
  break: { path: "/break", w: 1440, h: 1480, clock: "14:16:30" },
  apps: { path: "/apps", w: 1440, h: 1491, clock: "14:16:30" },
  signin: { path: "/sign-in", w: 1440, h: 900, clock: "14:16:30" },
  setup: { path: "/setup", w: 1440, h: 1114, clock: "14:16:30" },
  // The Stripe page with its Connect panel open. `--tab=env` or `--tab=try` opens another tab; `--menu` opens the "⋯" menu instead.
  connect: { path: "/services/stripe", w: 1440, h: 1040, clock: "14:16:30", connect: true },
};
const sc = SCREENS[name];
if (!sc) throw new Error("unknown screen " + name);

const d = new Date();
const [hh, mm, ss] = sc.clock.split(":").map(Number);
d.setHours(hh, mm, ss, 0);

const browser = await chromium.launch({ channel: "chrome" });
const ctx = await browser.newContext({
  viewport: { width: sc.w, height: sc.h },
  deviceScaleFactor: 1.5,
  colorScheme: themeArg === "light" ? "light" : "dark",
});
await ctx.addInitScript((t) => localStorage.setItem("lookalyke-theme", t), themeArg);
const page = await ctx.newPage();
await page.clock.install({ time: d });
await page.goto(`${url}${sc.path}${sc.path.includes("?") ? "&" : "?"}still=1`);
await page.waitForLoadState("networkidle");
await page.evaluate(() => document.fonts.ready);
await page.waitForTimeout(500);
if (collapse) { await page.getByRole("button", { name: "Collapse sidebar" }).click(); await page.waitForTimeout(700); }
if (account) {
  await page.getByRole("button", { name: /Account menu/ }).click(); await page.waitForTimeout(250);
  if (account === "sandbox") await page.getByRole("menuitem", { name: /^Sandbox/ }).click();
  if (account === "theme") await page.getByRole("menuitem", { name: /^Theme/ }).click();
  await page.waitForTimeout(350);
}
if (sc.connect) {
  if (menu) await page.getByRole("button", { name: /^More for/ }).click();
  else {
    await page.getByRole("button", { name: "Connect" }).first().click();
    if (tab === "env") await page.getByRole("tab", { name: ".env" }).click();
    if (tab === "try") await page.getByRole("tab", { name: "Try it" }).click();
  }
  await page.waitForTimeout(350);
}
const file = `${out}/${name}${tab ? "-" + tab : ""}${menu ? "-menu" : ""}${account ? "-acct-" + account : ""}${collapse ? "-collapsed" : ""}-${themeArg}.png`;
await page.screenshot({ path: file });
console.log(file);
await browser.close();
