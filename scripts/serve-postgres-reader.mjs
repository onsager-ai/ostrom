#!/usr/bin/env node
import { parseArgs } from "node:util";
import postgres from "postgres";

import { startPostgresReader, startPostgresService, startPostgresShadowReader } from "../src/platform/postgres/reader.ts";
import { readDsn } from "../src/platform/postgres/dsn.ts";

export async function servePostgres(argv, profile) {
  const service = profile === "service";
  let values;
  try {
    const parsed = parseArgs({ args: argv, tokens: true, options: {
      "dsn-file": { type: "string" },
      "http-listen": { type: "string" },
      "http-tokens-file": { type: "string" },
    } });
    values = parsed.values;
    if (parsed.tokens.length !== 3 || parsed.tokens.some(({ kind }) => kind !== "option") ||
        !values["dsn-file"] || !values["http-listen"] || !values["http-tokens-file"]) {
      throw new Error("Expected all three options exactly once");
    }
  } catch {
    console.error(`Usage: node scripts/serve-postgres-${profile}.mjs --dsn-file PATH --http-listen <127.0.0.1:PORT|[::1]:PORT|fly-local-6pn:8080> --http-tokens-file PATH`);
    process.exitCode = 2;
    return;
  }

  const stop = Promise.withResolvers();
  let deadline;
  const startShutdownDeadline = () => {
    deadline ??= setTimeout(() => {
      console.error(`PostgreSQL ${profile} shutdown timed out`);
      process.exit(1);
    }, 10_000);
  };
  const onSignal = () => {
    startShutdownDeadline();
    stop.resolve();
  };
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);
  let sql;
  let reader;
  try {
    const dsn = readDsn(values["dsn-file"]);
    if (new URL(dsn).pathname.length <= 1) throw new Error("Expected an explicit PostgreSQL database");
    // The pool connects on the first query, so liveness does not depend on PostgreSQL.
    sql = postgres(dsn, {
      max: 2,
      connect_timeout: 5,
      connection: { statement_timeout: "3000", ...(service ? { lock_timeout: "1000" } : { default_transaction_read_only: "on" }) },
      debug: false,
      onnotice: () => {},
    });
    const options = {
      sql,
      httpListen: values["http-listen"],
      httpTokensFile: values["http-tokens-file"],
      env: process.env,
    };
    if (profile === "shadow") {
      const { readTrackedState } = await import("./postgres-current-state.mjs");
      reader = await startPostgresShadowReader(options, readTrackedState);
    } else {
      reader = await (service ? startPostgresService : startPostgresReader)(options);
    }
    console.log(JSON.stringify({ httpUrl: reader.httpUrl }));
    await stop.promise;
  } catch {
    console.error(`PostgreSQL ${profile} failed to start`);
    process.exitCode = 1;
  } finally {
    if (sql !== undefined) {
      startShutdownDeadline();
      try {
        try {
          await reader?.close();
        } finally {
          await sql.end({ timeout: 5 });
        }
      } catch {
        console.error(`PostgreSQL ${profile} shutdown failed`);
        process.exitCode = 1;
      }
    }
    clearTimeout(deadline);
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
  }
}

if (import.meta.main) await servePostgres(process.argv.slice(2), "reader");
