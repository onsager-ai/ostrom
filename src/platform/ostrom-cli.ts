#!/usr/bin/env node

import { runOstromCli as runManagerCli } from "./cli.ts";
import { runConnectorCli } from "./connector-cli.ts";
import { runConnectorCheckCli } from "./connector-check.ts";
import { runTelegramCli } from "./telegram-cli.ts";
import { readPlatformVersion } from "./build.ts";

function runVersion(argv: readonly string[], io: Parameters<typeof runManagerCli>[1], initialJson = false): number {
  let json = initialJson;
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index]!;
    if (arg === "--json") {
      json = true;
    } else {
      throw new Error(`unexpected argument or option ${arg}`);
    }
  }
  const version = readPlatformVersion();
  const stdout = io?.stdout ?? process.stdout;
  if (json) stdout.write(`${JSON.stringify(version)}\n`);
  else stdout.write(`${version.sha === null ? "unknown" : `${version.shortSha} (${version.sha})${version.dirty ? " dirty" : ""}`}\n`);
  return 0;
}

export async function runOstromCli(argv: readonly string[], io: Parameters<typeof runManagerCli>[1] = {}): Promise<number> {
  let subcommandIndex = 0;
  let initialJson = false;
  while (subcommandIndex < argv.length) {
    const arg = argv[subcommandIndex]!;
    if (arg === "--json") {
      initialJson = true;
      subcommandIndex++;
    } else if (["--socket", "--db", "--api-url", "--token-file"].includes(arg) && subcommandIndex + 1 < argv.length) {
      subcommandIndex += 2;
    } else {
      break;
    }
  }
  if (argv[subcommandIndex] === "version") {
    try {
      return runVersion(argv.slice(subcommandIndex + 1), io, initialJson);
    } catch (error) {
      (io?.stderr ?? process.stderr).write(`ostrom: ${error instanceof Error ? error.message : String(error)}\n`);
      return 2;
    }
  }
  if (argv[0] === "connector" && argv[1] === "check") return runConnectorCheckCli(argv.slice(2), io);
  if (argv[0] === "connect") return runConnectorCli(argv.slice(1), io);
  if (argv[0] === "telegram") return runTelegramCli(argv.slice(1), io);
  return runManagerCli(argv, io);
}

if (import.meta.main) process.exitCode = await runOstromCli(process.argv.slice(2));
