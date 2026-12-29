#!/usr/bin/env node

import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import {
  ImportError, checkSnapshotFile, readManifest, rejectSidecars, requireUnchangedFile, stageVerifiedSnapshot, withPrivateFile,
} from "./postgres-snapshot.mjs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import postgres from "postgres";

import { latestPlatformSchemaVersion } from "../src/platform/migrations.ts";
import { liveRunStatuses } from "../src/platform/store.ts";

const schema = "ostrom_shadow";
const batchRows = 128;
const batchBytes = 4 * 1024 * 1024;
const digestMask = (1n << 256n) - 1n;
const postgresTypes = new Map([
  ["INTEGER", "bigint"],
  ["REAL", "double precision"],
  ["TEXT", "text"],
  ["BLOB", "bytea"],
]);

// Shared by baseline and sync. Each mutable input starts with its capture key.
const inputs = {
  lane: `id slug name status owner_agent_id priority_rank created_at updated_at role owner_host owner_env_id
    owner_thread_id owner_harness parked_reason project_paths_json repositories_json silent_threshold_hours lane_group`,
  agent: "id lane_id delegation_json",
  run: `id agent_id lane_id connector_kind host_id external_run_ref status model started_at completed_at
    failure_count waiting_detail_json semon_session_uid semon_identity_json updated_at`,
  lane_checkpoints: "id lane_id kind summary owner_line evidence_json ref_id actor_thread created_at",
  goal: "id completed_at",
  decision: `id lane_id authority category urgency title evidence_json recommendation options_json status
    requested_by decided_by answer_json rationale superseded_by_id created_at decided_at expires_at`,
  decision_audit: "audit_id decision_id action retracts_audit_id",
  decision_outbox: "audit_id delivery_status",
  decision_follow_up_goal: "decision_id goal_id",
};
export const projectionKeys = new Map(Object.entries(inputs).map(([table, columns]) => [table, columns.split(" ")[0]]));
const trackedInputs = {
  ...inputs,
  platform_schema_version: "version",
  shadow_position: "epoch seq token cookie",
};

function identifier(name) {
  // PostgreSQL truncates identifiers beyond 63 bytes.
  if (!/^[a-z_][a-z0-9_]{0,62}$/.test(name)) {
    throw new ImportError("SQLite snapshot contains an unsupported identifier");
  }
  return `"${name}"`;
}

function inspectSnapshot(db) {
  const check = db.prepare("PRAGMA integrity_check(1)").get();
  if (check?.integrity_check !== "ok") {
    throw new ImportError("SQLite snapshot failed integrity_check");
  }
  if (db.prepare("PRAGMA foreign_key_check").get() !== undefined) {
    throw new ImportError("SQLite snapshot failed foreign_key_check");
  }
  const version = db.prepare(
    "SELECT min(version) AS first, max(version) AS latest, count(*) AS count FROM platform_schema_version",
  ).get();
  if (version.first !== 1 || version.latest !== latestPlatformSchemaVersion ||
      version.count !== latestPlatformSchemaVersion) {
    throw new ImportError(`SQLite snapshot requires platform schema version ${latestPlatformSchemaVersion}`);
  }
  return db.prepare(
    "SELECT name, strict FROM pragma_table_list WHERE schema = 'main' AND type = 'table' ORDER BY name",
  ).all().filter(({ name }) => !name.startsWith("sqlite_"));
}

function formatReal(value) {
  return Object.is(value, -0) ? "-0" : String(value);
}

function canonicalRow(row) {
  return row.map((value) => {
    if (Buffer.isBuffer(value)) return value.toString("hex");
    if (typeof value === "number") return formatReal(value);
    return value;
  });
}

function summarizeRows() {
  let count = 0;
  let digest = 0n;
  return {
    add(row) {
      const hex = createHash("sha256").update(JSON.stringify(canonicalRow(row))).digest("hex");
      // Sum row hashes so scan order is irrelevant and repeated rows contribute separately.
      digest = (digest + BigInt(`0x${hex}`)) & digestMask;
      count += 1;
    },
    result: () => ({ count, digest }),
  };
}

export async function insertRows(tx, table, columns, rows) {
  const parameters = [];
  const tuples = rows.map((row) => {
    const placeholders = row.map((value) => {
      if (Buffer.isBuffer(value)) value = tx.typed(value, 17);
      else if (typeof value === "number") value = formatReal(value);
      parameters.push(value);
      return `$${parameters.length}`;
    });
    return `(${placeholders.join(", ")})`;
  });
  await tx.unsafe(
    `INSERT INTO ${table} (${columns.map(({ name }) => name).join(", ")}) VALUES ${tuples.join(", ")}`,
    parameters,
  );
}

function snapshotColumns(db, tableName, tracked) {
  const columns = db.prepare(
    "SELECT name, type, \"notnull\" AS required, pk FROM pragma_table_xinfo(?, 'main') ORDER BY cid",
  ).all(tableName);
  const selected = tracked ? trackedInputs[tableName].split(/\s+/).map((name) => {
    const column = columns.find((item) => item.name === name);
    if (!column) throw new ImportError("Missing tracked projection column");
    return column;
  }) : columns;
  const result = selected.map((column) => {
    const pgType = postgresTypes.get(column.type);
    if (!pgType) throw new ImportError("SQLite snapshot contains an unsupported column type");
    const name = identifier(column.name);
    if (tracked && tableName === "agent" && column.name === "delegation_json") {
      // Routing needs only the parent reference, never the rest of the delegation.
      return { name, type: "TEXT", pgType: "text", required: false,
        source: `CASE WHEN json_type(delegation_json, '$.parentRef') = 'text'
          THEN json_object('parentRef', json_extract(delegation_json, '$.parentRef')) END` };
    }
    return { name, type: column.type, pgType, required: column.required || column.pk };
  });
  if (!tracked && (tableName === "lane_inbox" || tableName === "decision_outbox")) {
    result.push({ name: '"__sqlite_rowid"', source: "rowid", type: "INTEGER", pgType: "bigint", required: true });
  }
  return result;
}

export function trackedColumns(db, table) {
  return snapshotColumns(db, table, true);
}

// Scope links to the same effective decisions as the payload. decision_read
// applies audit retractions even when the base decision is still approved.
const decisionFilters = new Map([
  ["decision", "id IN (SELECT value FROM json_each(?))"],
  ["decision_audit", "decision_id IN (SELECT value FROM json_each(?))"],
  ["decision_outbox", "audit_id IN (SELECT audit_id FROM decision_audit WHERE decision_id IN (SELECT value FROM json_each(?)))"],
  ["decision_follow_up_goal", "decision_id IN (SELECT value FROM json_each(?))"],
  ["goal", "id IN (SELECT goal_id FROM decision_follow_up_goal WHERE decision_id IN (SELECT value FROM json_each(?)))"],
]);
export const decisionTables = [...decisionFilters.keys()];

export function currentDecisions(db, now) {
  const ids = [];
  const malformed = [];
  const time = now.getTime();
  if (!Number.isFinite(time)) throw new ImportError("Invalid comparison clock");
  for (const row of db.prepare(`SELECT id, lane_id, status, expires_at FROM decision_read
    WHERE status IN ('pending', 'approved', 'deferred') AND superseded_by_id IS NULL
      AND (lane_id IS NULL OR lane_id IN (SELECT id FROM lane WHERE status = 'active'))`).iterate()) {
    if (row.expires_at !== null) {
      const expiry = Date.parse(row.expires_at);
      if (!Number.isFinite(expiry)) {
        malformed.push({ id: row.id, lane_id: row.lane_id, status: row.status });
        continue;
      }
      if (expiry <= time) continue;
    }
    ids.push(row.id);
  }
  return { ids: JSON.stringify(ids), malformed };
}

const latestCheckpoints = `id IN (
  SELECT id FROM (
    SELECT c.id, row_number() OVER (PARTITION BY c.lane_id, c.kind ORDER BY c.created_at DESC, c.id DESC) AS rank
    FROM lane_checkpoints c JOIN lane l ON l.id = c.lane_id WHERE l.status = 'active'
  ) WHERE rank = 1
)`;

export function* snapshotRows(db, table, columns, decoder, { tracked, ids, decisions } = {}) {
  // Read TEXT as bytes so invalid text and embedded NULs cannot be silently truncated.
  const sourceColumns = columns.map(({ name, source = name, type }) =>
    type === "TEXT" ? `CAST(${source} AS BLOB)` : source);
  // Match the reader at the source. Sync still deletes the old key when a run finishes.
  const filters = [];
  if (tracked && table === "run") filters.push(`status IN (${liveRunStatuses}) AND completed_at IS NULL`);
  if (ids) filters.push(`${identifier(projectionKeys.get(table))} IN (SELECT value FROM json_each(?))`);
  const params = ids ? [JSON.stringify([...ids])] : [];
  if (tracked && table === "lane_checkpoints") filters.push(latestCheckpoints);
  if (tracked && decisionFilters.has(table)) {
    filters.push(decisionFilters.get(table));
    params.push(decisions.ids);
  }
  const where = filters.length ? " WHERE " + filters.join(" AND ") : "";
  const source = db.prepare(`SELECT ${sourceColumns.join(", ")} FROM main.${identifier(table)}${where}`);
  source.setReturnArrays(true);
  source.setReadBigInts(true);

  for (const values of source.iterate(...params)) {
    yield values.map((value, index) => {
      if (value === null) return null;
      if (columns[index].type === "TEXT") {
        const decoded = decoder.decode(value);
        if (decoded.includes("\0")) throw new ImportError("SQLite TEXT contains a NUL byte");
        return decoded;
      }
      if (columns[index].type === "BLOB") return Buffer.from(value);
      return typeof value === "bigint" ? String(value) : value;
    });
  }
  if (tracked && table === "decision") {
    // The API emits only a gap for invalid expiry. Preserve its routing fields
    // and a fixed invalid marker without copying the malformed text or payload.
    for (const gap of decisions.malformed) {
      yield columns.map(({ name, required }) => {
        const field = name.slice(1, -1);
        if (Object.hasOwn(gap, field)) return gap[field];
        if (field === "expires_at") return "invalid";
        if (field.endsWith("_json")) return "null";
        return required ? "" : null;
      });
    }
  }
}

export function rowBytes(row) {
  return row.reduce((total, value) => total + (Buffer.isBuffer(value) ? value.length * 2 :
    typeof value === "string" ? Buffer.byteLength(value) : 32), 0);
}

async function copyTable(db, tx, table, decoder, tracked, decisions) {
  const name = identifier(table.name);
  const destination = `${schema}.${name}`;
  const columns = snapshotColumns(db, table.name, tracked);
  // Migrations 49 and 50 created ordinary SQLite tables. Check storage classes
  // before casting TEXT to bytes so an incompatible value cannot be coerced.
  if (!table.strict) {
    const mismatches = columns.map(({ name, source = name, type }) =>
      `(${source} IS NOT NULL AND typeof(${source}) <> '${type.toLowerCase()}')`);
    if (db.prepare(`SELECT 1 FROM main.${name} WHERE ${mismatches.join(" OR ")} LIMIT 1`).get()) {
      throw new ImportError("SQLite value does not match its declared column type");
    }
  }
  const definitions = columns.map(
    ({ name, pgType, required }) => `${name} ${pgType}${required ? " NOT NULL" : ""}`,
  );
  await tx.unsafe(`CREATE TABLE ${destination} (${definitions.join(", ")})`);

  const expected = summarizeRows();
  const rowLimit = Math.min(batchRows, Math.floor(32000 / columns.length));
  let batch = [];
  let bytes = 0;
  for (const row of snapshotRows(db, table.name, columns, decoder, { tracked, decisions })) {
    expected.add(row);
    const size = rowBytes(row);
    if (batch.length && (batch.length === rowLimit || bytes + size > batchBytes)) {
      await insertRows(tx, destination, columns, batch);
      batch = [];
      bytes = 0;
    }
    batch.push(row);
    bytes += size;
  }
  if (batch.length) await insertRows(tx, destination, columns, batch);

  // Fetch bigint as exact decimal text, independently of the client's int8 parser.
  const pgColumns = columns.map(({ name, type }) => type === "INTEGER" ? `${name}::text` : name);
  const actual = summarizeRows();
  await tx.unsafe(`SELECT ${pgColumns.join(", ")} FROM ${destination}`).values().cursor(rowLimit, (rows) => {
    for (const row of rows) actual.add(row);
  });
  const from = expected.result();
  const to = actual.result();
  if (from.count !== to.count || from.digest !== to.digest) {
    throw new ImportError("PostgreSQL shadow row count or content digest mismatch");
  }
  return from.count;
}

// AUTOINCREMENT remembers allocations even after the corresponding rows disappear.
// Keep this metadata private to frozen staging, outside the application tables.
async function copyAuditSequences(db, tx) {
  const counter = db.prepare("SELECT seq FROM main.sqlite_sequence WHERE name = ? LIMIT 2");
  counter.setReadBigInts(true);
  await tx`CREATE TABLE ostrom_shadow.sqlite_sequence (name text PRIMARY KEY, seq bigint NOT NULL CHECK (seq >= 0))`;
  for (const table of ["operator_audit_log", "capability_write_audit", "goal_audit_log"]) {
    const entries = counter.all(table);
    const seq = entries.length === 0 ? 0n : entries[0].seq;
    const maximum = db.prepare(`SELECT max(id) AS id FROM main.${identifier(table)}`);
    maximum.setReadBigInts(true);
    if (entries.length > 1 || typeof seq !== "bigint" || seq < 0n || seq < (maximum.get().id ?? 0n)) {
      throw new ImportError(`Invalid SQLite sequence for ${table}`);
    }
    await tx`INSERT INTO ostrom_shadow.sqlite_sequence (name, seq) VALUES (${table}, ${String(seq)}::bigint)`;
  }
}

/**
 * Import a private, offline platform snapshot using a dedicated postgres.js client.
 * The caller owns the client and configures logging and access to the disposable database.
 */
export async function importPostgresShadow(sql, path, { manifest: manifestPath, tracked: requireTracked = false } = {}) {
  let phase = "validating the SQLite snapshot";
  let temporaryDirectory;
  try {
    const expected = manifestPath === undefined ? undefined : readManifest(manifestPath)["platform-db"];
    let snapshotPath = path;
    let original;
    if (expected) {
      rejectSidecars(path);
      temporaryDirectory = mkdtempSync(join(tmpdir(), "ostrom-shadow-"));
      snapshotPath = join(temporaryDirectory, "platform.sqlite");
      original = stageVerifiedSnapshot(path, snapshotPath, expected);
    }
    checkSnapshotFile(snapshotPath);
    const db = new DatabaseSync(expected ? `${pathToFileURL(snapshotPath).href}?immutable=1` : path, { readOnly: true });
    try {
      db.exec("PRAGMA query_only = ON; PRAGMA trusted_schema = OFF; BEGIN");
      const inventory = inspectSnapshot(db);
      if (inventory.some(({ name }) => name === "import_source" || name === "shadow_baseline")) {
        throw new ImportError("SQLite snapshot contains a reserved import table");
      }
      const tracked = inventory.some(({ name }) => name === "shadow_position");
      if (tracked !== inventory.some(({ name }) => name === "shadow_changes") || (requireTracked && !tracked)) {
        throw new ImportError("A tracked shadow requires a capture position and journal");
      }
      const tables = tracked ? inventory.filter(({ name }) => Object.hasOwn(trackedInputs, name)) : inventory;
      if (tracked && tables.length !== Object.keys(trackedInputs).length) {
        throw new ImportError("Missing tracked projection table");
      }
      if (tracked && !expected) throw new ImportError("A tracked shadow requires a manifest");
      rejectSidecars(path);
      const encoding = db.prepare("PRAGMA encoding").get().encoding;
      const decoder = new TextDecoder(encoding, { fatal: true, ignoreBOM: true });
      phase = "creating the PostgreSQL shadow";
      return await sql.begin(async (tx) => {
        await tx`SET LOCAL client_min_messages = 'error'`;
        await tx`SET LOCAL search_path = pg_catalog`;
        await tx`SET LOCAL bytea_output = 'hex'`;
        await tx`SET LOCAL extra_float_digits = 3`;
        try {
          await tx`CREATE SCHEMA ostrom_shadow`;
        } catch (error) {
          if (error?.code === "42P06") throw new ImportError("PostgreSQL schema ostrom_shadow already exists");
          throw error;
        }
        phase = "copying or verifying PostgreSQL shadow rows";
        const decisions = tracked ? currentDecisions(db, new Date()) : undefined;
        let rows = 0;
        for (const table of tables) rows += await copyTable(db, tx, table, decoder, tracked, decisions);
        if (expected) {
          await tx`
            CREATE TABLE ostrom_shadow.import_source (
              snapshot_sha256 text NOT NULL CHECK (snapshot_sha256 ~ '^[a-f0-9]{64}$')
            )
          `;
          await tx`CREATE UNIQUE INDEX import_source_singleton ON ostrom_shadow.import_source ((true))`;
          await tx`INSERT INTO ostrom_shadow.import_source (snapshot_sha256) VALUES (${expected.sha256})`;
          // A moving projection must never qualify as a frozen backup for promotion.
          if (tracked) await tx`ALTER TABLE ostrom_shadow.import_source RENAME TO shadow_baseline`;
          else await copyAuditSequences(db, tx);
          requireUnchangedFile(path, "SQLite snapshot", original);
        }
        rejectSidecars(path);
        phase = "committing the PostgreSQL shadow";
        return { schema, schemaVersion: latestPlatformSchemaVersion, tables: tables.length, rows };
      });
    } finally {
      // Closing the read-only connection ends the pinned snapshot transaction.
      db.close();
    }
  } catch (error) {
    if (error instanceof ImportError) throw error;
    throw new ImportError(`Import failed while ${phase}`);
  } finally {
    if (temporaryDirectory !== undefined) rmSync(temporaryDirectory, { recursive: true, force: true });
  }
}

async function main() {
  let options;
  try {
    options = parseArgs({ options: {
      tracked: { type: "boolean" }, snapshot: { type: "string" }, "dsn-file": { type: "string" }, manifest: { type: "string" },
    } }).values;
  } catch {
    // An invalid argument can contain a credential. Print only the fixed usage text below.
  }
  if (!options?.snapshot || !options["dsn-file"] || options.manifest === "") {
    console.error("Usage: node scripts/import-postgres-shadow.mjs --snapshot PATH --dsn-file PATH [--manifest PATH] [--tracked]");
    return 2;
  }

  try {
    const dsn = withPrivateFile(options["dsn-file"], "PostgreSQL DSN file", (fd) => readFileSync(fd, "utf8").trim());
    if (!/^postgres(?:ql)?:\/\/[^\r\n]+$/.test(dsn)) {
      throw new ImportError("PostgreSQL DSN file requires one PostgreSQL URL");
    }
    const sql = postgres(dsn, { max: 1, debug: false, onnotice: () => {} });
    let result;
    try {
      result = await importPostgresShadow(sql, options.snapshot, { manifest: options.manifest, tracked: options.tracked });
    } finally {
      await sql.end({ timeout: 5 });
    }
    console.log(JSON.stringify(result));
    return 0;
  } catch (error) {
    console.error(error instanceof ImportError ? error.message : "Could not open the PostgreSQL DSN file or client");
    return 1;
  }
}

if (import.meta.main) process.exitCode = await main();
