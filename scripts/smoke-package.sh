#!/bin/sh
set -eu

if [ "$#" -ne 1 ]; then
  echo "Usage: sh scripts/smoke-package.sh <lookalyke tarball>" >&2
  exit 2
fi

case "$1" in
  /*) tarball=$1 ;;
  *) tarball="$PWD/$1" ;;
esac

repo_dir=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
work_dir=$(mktemp -d "${TMPDIR:-/tmp}/lookalyke-install.XXXXXX")
trap 'rm -rf -- "$work_dir"' EXIT
cd "$work_dir"

npm install --engine-strict --omit=dev --no-fund --no-audit --cache "$work_dir/cache" "$tarball"

cat > consumer.mts <<'TS'
import { start, type RunningServer } from "lookalyke";

const server: RunningServer = await start({ memory: true });
await server.stop();
TS
"$repo_dir/packages/server/node_modules/.bin/tsc" --module nodenext --target es2023 --strict --noEmit consumer.mts

node --input-type=module <<'JS'
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { start } from "lookalyke";

const version = JSON.parse(readFileSync("node_modules/lookalyke/package.json", "utf8")).version;
const cli = "node_modules/.bin/lookalyke";
assert.equal(execFileSync(cli, ["version"], { encoding: "utf8" }).trim(), `lookalyke ${version}`);
for (const file of [
  "README.md",
  "LICENSE",
  "API.md",
  "THIRD_PARTY_NOTICES.md",
  "dist/dashboard/THIRD_PARTY_LICENSES.md",
  "dist/dashboard/licenses/InstrumentSans-OFL.txt",
  "dist/dashboard/licenses/IBMPlexMono-OFL.txt",
]) {
  assert.ok(readFileSync(`node_modules/lookalyke/${file}`, "utf8").trim(), `Package must include ${file}`);
}

const child = spawn(cli, ["--host", "127.0.0.1", "--port", "0", "--memory"], {
  stdio: ["ignore", "pipe", "inherit"],
  timeout: 20_000,
});
const closed = once(child, "close");
try {
  const url = await new Promise((resolve, reject) => {
    let banner = "";
    child.stdout.setEncoding("utf8").on("data", (chunk) => {
      banner += chunk;
      const address = banner.match(/http:\/\/127\.0\.0\.1:\d+/)?.[0];
      if (address) resolve(address);
    });
    child.once("error", reject);
    child.once("close", (code, signal) => reject(new Error(`Installed CLI exited before starting (${signal ?? code})`)));
  });
  const health = await fetch(`${url}/_lookalyke/health`);
  assert.equal(health.status, 200);
  assert.deepEqual(await health.json(), { ok: true, version });

  const dashboard = await fetch(url);
  assert.equal(dashboard.status, 200);
  const html = await dashboard.text();
  assert.match(html, /<!doctype html>/i);
  const script = html.match(/<script[^>]+src="([^"]+)"/)?.[1];
  assert.ok(script, "The dashboard references a bundled script");
  const asset = await fetch(new URL(script, url));
  assert.equal(asset.status, 200);
  assert.match(asset.headers.get("content-type") ?? "", /javascript/);
  await asset.body?.cancel();
} finally {
  child.kill("SIGTERM");
  await closed;
}

const server = await start({ host: "127.0.0.1", port: 0, apps: ["stripe"], memory: true, quiet: true });
try {
  const customers = await fetch(`${server.url}/stripe/v1/customers`, {
    headers: { Authorization: `Bearer ${server.sandbox.secretKey}` },
  });
  assert.equal(customers.status, 200);
  assert.equal((await customers.json()).object, "list");
  console.log(`Installed lookalyke@${version}: CLI, library, types, dashboard, and Stripe API passed.`);
} finally {
  await server.stop();
}
JS
