#!/usr/bin/env node

import { runOstromCli as runManagerCli } from "./cli.ts";
import { runConnectorCli } from "./connector-cli.ts";
import { runConnectorCheckCli } from "./connector-check.ts";
import { runTelegramCli } from "./telegram-cli.ts";

export async function runOstromCli(argv: readonly string[], io: Parameters<typeof runManagerCli>[1] = {}): Promise<number> {
  if (argv[0] === "connector" && argv[1] === "check") return runConnectorCheckCli(argv.slice(2), io);
  if (argv[0] === "connect") return runConnectorCli(argv.slice(1), io);
  if (argv[0] === "telegram") return runTelegramCli(argv.slice(1), io);
  return runManagerCli(argv, io);
}

if (import.meta.main) process.exitCode = await runOstromCli(process.argv.slice(2));
