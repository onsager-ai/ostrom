#!/usr/bin/env node
import { lstatSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { parseArgs } from "node:util";
import postgres from "postgres";
import { PlatformStore } from "../src/platform/store.ts";
import { readDsn } from "../src/platform/postgres/dsn.ts";
import { compareStates, readShadowState } from "./postgres-current-state.mjs";
import { CaptureError, syncShadowProjection, verifiedSourcePosition } from "./postgres-shadow-changes.mjs";

async function comparePair(db, sql) {
  const started = performance.now();
  const now = new Date();
  const result = await sql.begin("isolation level repeatable read read only", async tx => {
    await tx`SET LOCAL search_path = pg_catalog`;
    const positions = await tx`SELECT p.*, b.snapshot_sha256 FROM ostrom_shadow.shadow_position p
      CROSS JOIN ostrom_shadow.shadow_baseline b WHERE b.snapshot_sha256 IS NOT NULL`;
    if (positions.length !== 1) throw new Error("Missing unique shadow baseline");
    const [position] = positions;
    const common = { asOf: now.toISOString(), baseline: position.snapshot_sha256, shadow: Number(position.seq) };
    let local;
    // Pin each position and its rows together. Never hold a SQLite reader over network I/O.
    db.exec("BEGIN");
    try {
      const tip = verifiedSourcePosition(db, position);
      if (tip.seq !== common.shadow) return { ...common, source: tip.seq, skew: true, ok: false };
      local = PlatformStore.readCurrentStateInTransaction(db, now);
    } finally {
      db.exec("ROLLBACK");
    }
    const remote = await readShadowState(tx, now);
    return { ...common, source: common.shadow, skew: false, ...compareStates(local, remote) };
  });
  return { ...result, elapsedMs: Math.ceil(performance.now() - started) };
}

export async function probeShadow(db, sql) {
  const attempts = [await comparePair(db, sql)];
  // Only a verified ancestor may be lagging. Never retry a fork, failed read or content drift.
  if (attempts[0].skew) attempts.push(await comparePair(db, sql));
  const last = attempts.at(-1);
  if (last.baseline !== attempts[0].baseline) return { ok: false, reason: "baseline_changed", attempts };
  if (!last.ok) return { ok: false, reason: last.skew ? "lag" : "drift", attempts };
  return { ok: true, attempts };
}

async function main(argv) {
  const [command, ...args] = argv;
  let values;
  try {
    ({ values } = parseArgs({ args, options: { source: { type: "string" }, "dsn-file": { type: "string" } } }));
    if (!["probe", "sync"].includes(command) || !values.source || !values["dsn-file"]) throw new Error();
  } catch {
    console.error("Usage: node scripts/postgres-shadow-probe.mjs probe|sync --source PATH --dsn-file PATH");
    return 2;
  }
  try {
    const file = lstatSync(values.source);
    if (!file.isFile() || (file.mode & 0o077) !== 0) throw new Error();
    const db = new DatabaseSync(values.source, { readOnly: true });
    try {
      db.exec("PRAGMA query_only = ON; PRAGMA trusted_schema = OFF; PRAGMA busy_timeout = 1000");
      const sql = postgres(readDsn(values["dsn-file"]), {
        max: 1, debug: false, onnotice: () => {}, connect_timeout: 5,
        connection: { statement_timeout: 10000, lock_timeout: 2000 },
      });
      try {
        const result = command === "probe"
          ? await probeShadow(db, sql)
          : { ok: true, ...await syncShadowProjection(db, sql) };
        console.log(JSON.stringify(result));
        if (result.ok) return 0;
        return result.reason === "lag" ? 3 : 1;
      } finally {
        await sql.end({ timeout: 5 });
      }
    } finally {
      db.close();
    }
  } catch (error) {
    // SQLite and driver errors can contain private rows, paths and connection strings.
    const timeout = ["57014", "55P03", "CONNECT_TIMEOUT", "ETIMEDOUT"].includes(error.code);
    const reason = error instanceof CaptureError ? error.reason : timeout ? "timeout" : "unavailable";
    console.error(JSON.stringify({ ok: false, reason }));
    return 1;
  }
}

if (import.meta.main) process.exitCode = await main(process.argv.slice(2));
