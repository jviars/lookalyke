import { readFileSync } from "node:fs";
import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

// The dashboard is served by the Lookalyke server at "/" and talks to "/_lookalyke/api" and "/_lookalyke/events".
// In dev, proxy those two to a running server (`pnpm --filter lookalyke dev`, or `npx lookalyke`). The fake apps'
// own paths (/stripe, /twilio ...) are not proxied: the dashboard never calls them.
//   LOOKALYKE_DEV_TARGET=http://127.0.0.1:4300 pnpm dev   points the dev server at another copy.
const target = process.env.LOOKALYKE_DEV_TARGET ?? "http://127.0.0.1:4100";

export default defineConfig({
  plugins: [
    react(),
    {
      name: "font-licenses",
      apply: "build",
      generateBundle() {
        const fonts = {
          "InstrumentSans-OFL.txt": "@fontsource-variable/instrument-sans",
          "IBMPlexMono-OFL.txt": "@fontsource/ibm-plex-mono",
        };
        for (const [fileName, pkg] of Object.entries(fonts)) {
          const license = new URL(import.meta.resolve(`${pkg}/LICENSE`));
          this.emitFile({ type: "asset", fileName: `licenses/${fileName}`, source: readFileSync(license, "utf8") });
        }
      },
    },
  ],
  build: { license: { fileName: "THIRD_PARTY_LICENSES.md" } },
  server: {
    port: 5173,
    proxy: {
      // `ws: false`: the live stream is Server-Sent Events over plain HTTP; nothing here upgrades. The headers keep
      // a proxy (or the browser) from holding the stream back to batch it.
      "/_lookalyke": {
        target,
        changeOrigin: false,
        ws: false,
        configure: (proxy) => {
          proxy.on("proxyRes", (res) => {
            if (String(res.headers["content-type"] ?? "").startsWith("text/event-stream")) {
              res.headers["cache-control"] = "no-cache, no-transform";
              res.headers["x-accel-buffering"] = "no";
            }
          });
        },
      },
    },
  },
});
