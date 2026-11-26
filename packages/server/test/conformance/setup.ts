/**
 * Vitest setup for `pnpm conformance`: every test server started through test/helpers.ts gets the collector attached,
 * so the whole normal suite doubles as a conformance run. The specs must already be downloaded (run.ts does that).
 */
import { Collector, loadConfigs } from "./collector.js";

const only = process.env.LOOKALYKE_CONFORMANCE_APPS?.split(",").filter(Boolean);
const collector = new Collector(await loadConfigs(only));
(globalThis as any).__lookalykeConformance = collector;
