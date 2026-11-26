import pkg from "../package.json" with { type: "json" };

/** Shown by the CLI, health endpoint, and dashboard. */
export const VERSION = pkg.version;
