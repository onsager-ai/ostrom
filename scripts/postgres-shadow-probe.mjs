#!/usr/bin/env node
import { lstatSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { parseArgs } from "node:util";
import postgres from "postgres";
import { parseHttpApiUrl, readHttpClientToken } from "../src/platform/http-tokens.ts";
import { readManifest } from "./postgres-snapshot.mjs";
import { PlatformStore } from "../src/platform/store.ts";
import { readDsn } from "../src/platform/postgres/dsn.ts";
import { compareStates, readShadowState } from "./postgres-current-state.mjs";
import { CaptureError, syncShadowProjection, verifiedSourcePosition } from "./postgres-shadow-changes.mjs";

function sourceAtPosition(db, now, position) {
  // Pin each position and its rows together. Never hold a SQLite reader over network I/O.
  db.exec("BEGIN");
  try {
    const tip = verifiedSourcePosition(db, position);
    const common = { asOf: now.toISOString(), baseline: position.snapshot_sha256,
      source: tip.seq, shadow: Number(position.seq) };
    if (tip.seq !== common.shadow) return { common, skew: true };
    return { common, skew: false, local: PlatformStore.readCurrentStateInTransaction(db, now) };
  } finally {
    db.exec("ROLLBACK");
  }
}

async function comparePair(db, sql) {
  const started = performance.now();
  const now = new Date();
  const result = await sql.begin("isolation level repeatable read read only", async tx => {
    await tx`SET LOCAL search_path = pg_catalog`;
    const positions = await tx`SELECT p.*, b.snapshot_sha256 FROM ostrom_shadow.shadow_position p
      CROSS JOIN ostrom_shadow.shadow_baseline b WHERE b.snapshot_sha256 IS NOT NULL`;
    if (positions.length !== 1) throw new Error("Missing unique shadow baseline");
    const { common, skew, local } = sourceAtPosition(db, now, positions[0]);
    if (skew) return { ...common, skew, ok: false };
    const remote = await readShadowState(tx, now);
    return { ...common, skew, ...compareStates(local, remote) };
  });
  return { ...result, elapsedMs: Math.ceil(performance.now() - started) };
}

async function compareHttp(db, url, token, baseline) {
  const now = new Date();
  const started = performance.now();
  const target = new URL("/v1/current-state", url);
  target.searchParams.set("asOf", now.toISOString());
  const response = await fetch(target, { headers: { authorization: "Bearer " + token },
    redirect: "error", signal: AbortSignal.timeout(10000) });
  if (response.status !== 200) {
    await response.body?.cancel();
    throw new CaptureError("http_" + response.status, "Shadow HTTP read failed");
  }
  const remote = await response.json();
  const httpMs = Math.ceil(performance.now() - started);
  const header = response.headers.get("x-ostrom-shadow-position");
  if (!header) throw new CaptureError("not_shadow", "Missing shadow position");
  let position;
  try {
    position = JSON.parse(header);
  } catch {
    throw new CaptureError("journal_invalid", "Malformed position");
  }
  if (!/^[a-f0-9]{64}$/.test(position?.snapshot_sha256)) throw new CaptureError("journal_invalid", "Invalid baseline");
  if (position.snapshot_sha256 !== baseline) throw new CaptureError("baseline_changed", "Unexpected shadow");
  if (!/^(0|[1-9][0-9]*)$/.test(position.seq) || !Number.isSafeInteger(Number(position.seq)) ||
      !/^-?[0-9]+$/.test(position.cookie) || !/^[A-F0-9]{32}$/.test(position.epoch) ||
      !/^[A-F0-9]{32}$/.test(position.token)) throw new CaptureError("journal_invalid", "Invalid position");
  const { common, skew, local } = sourceAtPosition(db, now, position);
  // Compare the JSON representation the client receives, including every business field.
  const result = skew ? { ok: false } : compareStates(JSON.parse(JSON.stringify(local)), remote);
  return { ...common, httpStatus: response.status, httpMs, skew, ...result, elapsedMs: Math.ceil(performance.now() - started) };
}

export function probeShadow(db, sql) {
  return probe(() => comparePair(db, sql));
}

async function probe(compare) {
  const attempts = [await compare()];
  // Only a verified ancestor may be lagging. Never retry a fork, failed read or content drift.
  if (attempts[0].skew) attempts.push(await compare());
  const last = attempts.at(-1);
  if (last.baseline !== attempts[0].baseline) return { ok: false, reason: "baseline_changed", attempts };
  if (!last.ok) return { ok: false, reason: last.skew ? "lag" : "drift", attempts };
  return { ok: true, attempts };
}

async function main(argv) {
  const [command, ...args] = argv;
  let values;
  try {
    const required = command === "probe-http" ? ["source", "api-url", "token-file", "manifest"] : ["source", "dsn-file"];
    const options = Object.fromEntries(required.map(name => [name, { type: "string" }]));
    const parsed = parseArgs({ args, options, tokens: true });
    values = parsed.values;
    if (!["probe", "probe-http", "sync"].includes(command) ||
        parsed.tokens.length !== required.length || required.some(name => !values[name])) throw new Error();
  } catch {
    console.error("Usage: node scripts/postgres-shadow-probe.mjs probe|sync --source PATH --dsn-file PATH");
    console.error("       node scripts/postgres-shadow-probe.mjs probe-http --source PATH --api-url URL --token-file PATH --manifest PATH");
    return 2;
  }
  try {
    const file = lstatSync(values.source);
    if (!file.isFile() || (file.mode & 0o077) !== 0) throw new Error();
    const db = new DatabaseSync(values.source, { readOnly: true });
    try {
      db.exec("PRAGMA query_only = ON; PRAGMA trusted_schema = OFF; PRAGMA busy_timeout = 1000");
      if (command === "probe-http") {
        parseHttpApiUrl(values["api-url"]);
        const token = readHttpClientToken(values["token-file"]);
        const baseline = readManifest(values.manifest)["platform-db"].sha256;
        const result = await probe(() => compareHttp(db, values["api-url"], token, baseline));
        console.log(JSON.stringify(result));
        return result.ok ? 0 : result.reason === "lag" ? 3 : 1;
      }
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
    const timeout = error.name === "TimeoutError" || ["57014", "55P03", "CONNECT_TIMEOUT", "ETIMEDOUT"].includes(error.code);
    const reason = error instanceof CaptureError ? error.reason : timeout ? "timeout" : "unavailable";
    console.error(JSON.stringify({ ok: false, reason }));
    return 1;
  }
}

if (import.meta.main) process.exitCode = await main(process.argv.slice(2));
