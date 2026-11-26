# Changelog

## 0.1.0

The first release of Lookalyke provides 21 stateful service emulators for development and integration tests.

- Run the CLI, dashboard, and API on one local address. Start with a demo, keep data in SQLite, or use an
  in-memory server in tests.
- Use **Connect** for sandbox keys, endpoint URLs, and commands. Inspect request bodies and webhook deliveries
  in **Activity**.
- Exercise retries and failure handling by slowing a service down, returning errors, triggering events, or
  changing how a payment or message behaves.
- Test outgoing messages and email with a simulated customer phone and test inboxes.

Each emulator has its own supported API subset. The app pages describe service-specific differences. The
[conformance report](docs/conformance.md) records coverage and open findings for the nine configured providers.
Community app loading is available through the library's `extraApps` option.
