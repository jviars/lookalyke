import { defineConfig } from "vitest/config";

// `pnpm conformance`: the normal suite, with every fake's answers checked against the vendors' API descriptions.
export default defineConfig({
  test: {
    setupFiles: ["test/conformance/setup.ts"],
    include: ["test/**/*.test.ts"],
    maxWorkers: 4,
    testTimeout: 60_000,
    hookTimeout: 60_000,
  },
});
