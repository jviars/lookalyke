/**
 * Walks every visible text node in the running dashboard, then compares its ink
 * width with the mockup at the same place. Flags font-size / weight drift.
 *
 *   node tools/textaudit.mjs <screen> <theme> <mockup.png> [--all]
 */
import { chromium } from "@playwright/test";
import { execFileSync } from "node:child_process";
import fs from "node:fs";

const [name, theme = "dark", mock, ...rest] = process.argv.slice(2);
const showAll = rest.includes("--all");
const OUT = process.env.OUT ?? "/tmp/lk-shots";
fs.mkdirSync(OUT, { recursive: true });
const SCREENS = {
  activity: { path: "/", w: 1440, h: 1114, clock: "14:16:30" },
  stripe: { path: "/services/stripe", w: 1440, h: 1040, clock: "14:16:30" },
  phone: { path: "/services/quo", w: 1440, h: 1076, clock: "14:21:00" },
  break: { path: "/break", w: 1440, h: 1480, clock: "14:16:30" },
  apps: { path: "/apps", w: 1440, h: 1491, clock: "14:16:30" },
  signin: { path: "/sign-in", w: 1440, h: 900, clock: "14:16:30" },
  connect: { path: "/services/stripe", w: 1440, h: 1040, clock: "14:16:30", connect: true },
};
const sc = SCREENS[name];
const d = new Date(); const [hh, mm, ss] = sc.clock.split(":").map(Number); d.setHours(hh, mm, ss, 0);
const browser = await chromium.launch({ channel: "chrome" });
const ctx = await browser.newContext({ viewport: { width: sc.w, height: sc.h }, deviceScaleFactor: 1.5, colorScheme: theme });
await ctx.addInitScript((t) => localStorage.setItem("lookalyke-theme", t), theme);
const page = await ctx.newPage();
await page.clock.install({ time: d });
await page.goto(`${process.env.URL ?? "http://127.0.0.1:5173"}${sc.path}?still=1`);
await page.waitForLoadState("networkidle"); await page.evaluate(() => document.fonts.ready); await page.waitForTimeout(400);
if (sc.connect) { await page.getByRole("button", { name: "Connect" }).first().click(); await page.waitForTimeout(350); }
const shot = `${OUT}/audit-${name}-${theme}.png`;
await page.screenshot({ path: shot });
const nodes = await page.evaluate(() => {
  const out = [];
  const w = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  while (w.nextNode()) {
    const n = w.currentNode; const t = n.textContent.replace(/\s+/g, " ").trim();
    if (!t || t.length < 3) continue;
    const el = n.parentElement; const cs = getComputedStyle(el);
    if (cs.visibility === "hidden" || cs.display === "none") continue;
    const r = document.createRange(); r.selectNodeContents(n);
    for (const rc of r.getClientRects()) {
      if (rc.width < 8 || rc.height < 6) continue;
      out.push({ t, x: rc.left, y: rc.top, w: rc.width, h: rc.height, fs: cs.fontSize, fw: cs.fontWeight, ff: cs.fontFamily.includes("Mono") ? "mono" : "sans", cls: el.className?.toString?.().slice(0, 30) });
    }
  }
  return out;
});
await browser.close();
fs.writeFileSync(`${OUT}/audit-nodes.json`, JSON.stringify({ nodes, shot, mock }));
const py = `
import json, sys
from PIL import Image
import numpy as np
j=json.load(open('${OUT}/audit-nodes.json'))
A=np.array(Image.open(j['mock']).convert('L')).astype(int); B=np.array(Image.open(j['shot']).convert('L')).astype(int)
s=1.5
def ext(im,x,y,w,h,pad_x=14,pad_y=0):
    x0=max(0,int((x-pad_x)*s)); x1=min(im.shape[1],int((x+w+pad_x)*s)); y0=max(0,int((y+h*0.2)*s)); y1=min(im.shape[0],int((y+h*0.8)*s))
    reg=im[y0:y1,x0:x1]
    if reg.size==0: return None
    bg=np.median(reg); m=(abs(reg-bg)>38).any(axis=0); xs=np.where(m)[0]
    if len(xs)==0: return None
    return ((x0+xs.min())/s,(x0+xs.max()+1)/s)
bad=0
for n in j['nodes']:
    a=ext(A,n['x'],n['y'],n['w'],n['h']); b=ext(B,n['x'],n['y'],n['w'],n['h'])
    if not a or not b: continue
    wa=a[1]-a[0]; wb=b[1]-b[0]
    if wa<10: continue
    r=wb/wa
    flag = abs(r-1)>0.02 or abs(b[0]-a[0])>2.2
    if flag or ${showAll ? "True" : "False"}:
        bad+=flag
        print(f"{'!!' if flag else '  '} r={r:5.3f} dL={b[0]-a[0]:+5.1f} dW={wb-wa:+6.1f} {n['ff']:4s} {n['fs']:>6s}/{n['fw']} x={n['x']:6.1f} y={n['y']:6.1f}  {n['t'][:46]}")
print('flagged',bad)
`;
console.log(execFileSync("python3", ["-W", "ignore", "-c", py]).toString());
