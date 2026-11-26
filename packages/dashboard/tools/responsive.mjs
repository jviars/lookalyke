import { chromium } from "@playwright/test";
const sizes = [[1280, 800], [1024, 768], [820, 1000]];
const routes = process.argv.slice(2).length ? process.argv.slice(2) : ["/", "/services/stripe", "/services/quo", "/break", "/apps", "/setup", "/sign-in"];
const b = await chromium.launch({ channel: "chrome" });
for (const [w, h] of sizes) {
  const p = await b.newPage({ viewport: { width: w, height: h }, deviceScaleFactor: 1 });
  for (const r of routes) {
    await p.goto(`http://127.0.0.1:5173${r}?still=1`); await p.waitForTimeout(350);
    // horizontal overflow check: anything wider than the viewport?
    const over = await p.evaluate(() => {
      const bad = [];
      for (const el of document.querySelectorAll("body *")) {
        const r = el.getBoundingClientRect();
        if (r.width > 0 && r.right > window.innerWidth + 1 && getComputedStyle(el).position !== "fixed") bad.push(`${el.tagName.toLowerCase()}.${String(el.className).split(" ")[0]} right=${Math.round(r.right)}`);
      }
      return [...new Set(bad)].slice(0, 4);
    });
    const name = `/tmp/lk-shots/r-${w}-${r.replace(/\W+/g, "_")}.png`;
    await p.screenshot({ path: name });
    console.log(`${w}x${h} ${r.padEnd(18)} overflow: ${over.length ? over.join(", ") : "none"}`);
  }
  await p.close();
}
await b.close();
