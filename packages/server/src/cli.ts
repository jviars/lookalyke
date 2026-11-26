#!/usr/bin/env node
import { runCli } from "./cli/main.js";

const code = await runCli(process.argv.slice(2));
process.exitCode = code;
// Let output drain, but don't hang on a socket that is slow to close.
setTimeout(() => process.exit(code), 1000).unref();
