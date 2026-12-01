#!/usr/bin/env node

import { runOstromCli } from "./cli.ts";

export { runOstromCli };

if (import.meta.main) process.exitCode = await runOstromCli(process.argv.slice(2));
