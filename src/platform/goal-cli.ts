#!/usr/bin/env node

import { Readable } from "node:stream";

import { parseGoalSelfArgs } from "./cli.ts";
import { runOstromCli } from "./ostrom-cli.ts";

const usage = `usage: ostrom-goal set <slug> [--thread <threadId>] --statement TEXT --metric NAME --target N
                       [--current N] [--unit TEXT] [--metric-source TEXT] [--week YYYY-MM-DD] [--plan JSON] [--approved-decision ID]
       ostrom-goal complete <slug> [--thread <threadId>] [--week YYYY-MM-DD] [--current N]`;

export async function runGoalWrapper(argv: readonly string[], io: NonNullable<Parameters<typeof runOstromCli>[1]> = {}): Promise<number> {
  const { stderr = process.stderr, env = process.env } = io;
  stderr.write('ostrom-goal is deprecated and will be removed after the AWB v0.3 shell-gate allowlist ships; use "ostrom goal ..." instead.\n');
  let input: string;
  try {
    const request = parseGoalSelfArgs(argv, env["T3CODE_THREAD_ID"]?.trim());
    input = `${JSON.stringify(request)}\n`;
  } catch (error) {
    stderr.write(`ostrom-goal: ${(error as Error).message}\n${usage}\n`);
    return 2;
  }
  return runOstromCli(["--json", "goal-self", "--stdin-json"], { ...io, stdin: Readable.from([input]) });
}

if (import.meta.main) process.exitCode = await runGoalWrapper(process.argv.slice(2));
