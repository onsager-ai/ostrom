#!/usr/bin/env node
import { parseArgs } from "node:util";
import postgres from "postgres";

import { loadPlatformHosts } from "../src/platform/config.ts";
import { collectHeldT3Once } from "../src/platform/postgres/t3.ts";
import { readDsn } from "../src/platform/postgres/dsn.ts";

async function main(argv) {
  const names = ["dsn-file", "hosts-config", "host", "tokens-dir"];
  let values;
  try {
    const parsed = parseArgs({ args: argv, tokens: true, options: {
      "dsn-file": { type: "string" },
      "hosts-config": { type: "string" },
      host: { type: "string" },
      "tokens-dir": { type: "string" },
    } });
    values = parsed.values;
    if (parsed.tokens.length !== names.length || names.some((name) => !values[name])) {
      throw new Error("Expected every option exactly once");
    }
  } catch {
    console.error("Usage: node scripts/collect-postgres-t3.mjs --dsn-file PATH --hosts-config PATH --host ID --tokens-dir DIR");
    process.exitCode = 2;
    return;
  }

  const abort = new AbortController();
  let signalExitCode;
  const interrupt = () => { signalExitCode = 130; abort.abort(); };
  const terminate = () => { signalExitCode = 143; abort.abort(); };
  process.on("SIGINT", interrupt);
  process.on("SIGTERM", terminate);
  let sql;
  try {
    const hosts = await loadPlatformHosts(values["hosts-config"]);
    const target = hosts.find(({ id }) => id === values.host);
    if (target === undefined) {
      console.log(JSON.stringify({ status: "blocked", reason: "configuration" }));
      process.exitCode = 2;
      return;
    }
    const dsn = readDsn(values["dsn-file"]);
    if (new URL(dsn).pathname.length <= 1) throw new Error("Expected an explicit PostgreSQL database");
    sql = postgres(dsn, {
      max: 2,
      connect_timeout: 5,
      connection: { statement_timeout: "5000" },
      debug: false,
      onnotice: () => {},
    });
    const result = await collectHeldT3Once(sql, target, { tokensDir: values["tokens-dir"], signal: abort.signal });
    console.log(JSON.stringify(result));
    process.exitCode = result.status === "collected" ? 0 : result.status === "blocked" ? 2 : 1;
  } catch {
    console.error("PostgreSQL T3 collector failed");
    process.exitCode = 1;
  } finally {
    try {
      await sql?.end({ timeout: 5 });
    } catch {
      console.error("PostgreSQL T3 collector shutdown failed");
      process.exitCode = 1;
    }
    if (signalExitCode !== undefined) process.exitCode = signalExitCode;
    process.off("SIGINT", interrupt);
    process.off("SIGTERM", terminate);
  }
}

if (import.meta.main) await main(process.argv.slice(2));
