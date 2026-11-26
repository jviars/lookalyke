# Fidelity tools

The dashboard was matched to the handoff mockups by measurement, not by eye. These scripts are how.
They need the dashboard running (`pnpm dev`, port 5173) in front of a Lookalyke server in demo mode, Chrome, and
Python 3 with `pillow` and `numpy` (`pip install pillow numpy`). The screens now come from the real server, so start
it the way the mockups were made, with the day of activity built around the pinned clock:

```
cd packages/server
LOOKALYKE_DEMO_NOW=$(date +%Y-%m-%dT14:16:30%z) pnpm exec tsx -e "import('./src/index.ts').then(({start}) => start({ memory: true, port: 4100, demo: true }))"
pnpm --filter @lookalyke/dashboard dev      # proxies /_lookalyke to 127.0.0.1:4100 (LOOKALYKE_DEV_TARGET changes it)
```

(`shoot.mjs` pins the browser's clock to 2:16:30 PM today, which is the moment `LOOKALYKE_DEMO_NOW` builds the day around.
The sign-in screen needs a server that requires sign-in and already has an account.) The sample data the dashboard
used before the server existed is kept for reference in `design/demo-data/`; nothing imports it.

The mockup screenshots live in `design/reference/` (extracted at full resolution from the handoff PDF: 2160px
wide, which is 1440 CSS px at 1.5x).

| Script | What it does |
| --- | --- |
| `node tools/shoot.mjs <screen> <dark\|light>` | Screenshots a screen at the mockup's exact size, with the clock pinned (2:16:30 PM, or 2:21 PM for the phone) so "2 min ago" and clock times match. Screens: `activity stripe phone break apps signin setup`. Output: `/tmp/lk-shots` (or `OUT=...`). |
| `node tools/textaudit.mjs <screen> <theme> design/reference/<file>.png` | Walks every text node in the build and compares its ink width with the mockup at the same spot. Flags font-size and offset drift (`!!`). |
| `python3 tools/bands.py mockup.png shot.png x0 x1 [y0 y1] [thr]` | Lists vertical bands (text lines, tiles) in a column strip for both images, with the offset. |
| `python3 tools/measure.py mockup.png shot.png < spec` | Ink extents of named boxes, both images, with size ratio. |
| `python3 tools/stack.py mockup.png shot.png out.png x0 y0 x1 y1` | Mockup stacked over build, for side-by-side viewing. |
| `python3 tools/diff.py mockup.png shot.png out.png` | Mockup, build and an amplified difference image. |
| `python3 tools/runs.py image.png x0 x1 y0 y1` | Horizontal ink runs (dots, glyph groups) in a band. |
| `node tools/responsive.mjs [routes...]` | Screenshots at 1280, 1024 and 820 wide and reports any horizontal overflow. |

Remaining differences from the mockups are data, not design: the numbers on the Stripe page (the mockup says
Requests 42, derived data says 24 so the Activity totals still add up to 96), the addresses (one address with
paths, as decided in the handoff, rather than the mockup's per-app ports), and the rows under "Earlier today".
