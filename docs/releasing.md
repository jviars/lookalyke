# Releasing Lookalyke

The v0.1.0 distribution is an npm tarball containing the CLI, library, dashboard, TypeScript declarations,
API reference, and license notices. Use a GitHub Release for the release notes and an optional tarball download.

## Build and verify

Run from the repository root:

```bash
pnpm install --frozen-lockfile
pnpm release:pack
sh scripts/smoke-package.sh artifacts/lookalyke-0.1.0.tgz
```

The smoke test installs the tarball into a temporary npm project. It checks the installed CLI and library,
compiles a TypeScript consumer, loads the dashboard and its script, and calls the Stripe fake over HTTP.
CI also runs the server and dashboard suites, the Docker smoke test, and the provider conformance checks
described in [API conformance](conformance.md).

## Publish v0.1.0

Use the same tarball that passed the install smoke test. Confirm the GitHub repository and npm publisher
for the project, then publish from that npm account.

```bash
npm publish --dry-run ./artifacts/lookalyke-0.1.0.tgz
npm publish ./artifacts/lookalyke-0.1.0.tgz --access public
```

Tag the verified source commit `v0.1.0` and use the [changelog](../CHANGELOG.md) for the GitHub Release. Verify
the public install with `npx lookalyke@0.1.0 version` from a clean directory. A browser launch with
`npx lookalyke@0.1.0 --memory --demo` should open the dashboard at `http://127.0.0.1:4100`.
