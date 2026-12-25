// Only the explicit operator command and disposable rehearsals install capture.
import { PlatformStore } from "../src/platform/store.ts";
import { latestPlatformSchemaVersion } from "../src/platform/migrations.ts";
import {
  currentDecisions, decisionTables, insertRows, projectionKeys, rowBytes, snapshotRows, trackedColumns,
} from "./import-postgres-shadow.mjs";

export const projectionTables = [...projectionKeys.keys()];
export const syncByteLimit = 4 * 1024 * 1024;

export class CaptureError extends Error {
  constructor(reason, message) {
    super(message);
    this.reason = reason;
  }
}

function checkVersion(db) {
  const { n, first, last } = db.prepare(
    "SELECT count(*) AS n, min(version) AS first, max(version) AS last FROM platform_schema_version",
  ).get();
  if (first !== 1 || last !== latestPlatformSchemaVersion || n !== last) throw new CaptureError("schema_changed", "Source version changed");
}

function* captureTriggers() {
  for (const [table, key] of projectionKeys) {
    for (const op of ["insert", "update", "delete"]) {
      const before = op === "insert" ? "NULL" : `OLD.${key}`;
      const after = op === "delete" ? "NULL" : `NEW.${key}`;
      const name = `shadow_${table}_${op}`;
      const sql = `CREATE TRIGGER ${name} AFTER ${op} ON ${table}
        BEGIN
          UPDATE shadow_position SET seq = seq + 1, token = hex(randomblob(16));
          INSERT INTO shadow_changes SELECT seq, token, '${table}', ${before}, ${after} FROM shadow_position;
        END`;
      yield { name, sql };
    }
  }
}

// Compare the current projection at a single clock value even when the
// operator's review and the writer lock fall on opposite sides of an expiry.
function sourceBaseline(db, asOf) {
  checkVersion(db);
  const queryOnly = db.prepare("PRAGMA query_only").get().query_only;
  if (!queryOnly) db.exec("PRAGMA query_only = ON");
  try {
    const { revision } = PlatformStore.readCurrentStateInTransaction(db, new Date(asOf));
    return { schemaVersion: latestPlatformSchemaVersion, asOf, revision };
  } finally {
    if (!queryOnly) db.exec("PRAGMA query_only = OFF");
  }
}

export function inspectCaptureSource(db) {
  db.exec("BEGIN");
  try {
    return sourceBaseline(db, new Date().toISOString());
  } finally {
    db.exec("ROLLBACK");
  }
}

export function installShadowCapture(db, expected) {
  db.exec("BEGIN IMMEDIATE");
  try {
    const baseline = sourceBaseline(db, expected.asOf);
    if (baseline.schemaVersion !== expected.schemaVersion || baseline.revision !== expected.revision) {
      throw new CaptureError("source_changed", "Source changed before capture");
    }
    for (const [table, key] of projectionKeys) {
      const pk = db.prepare("SELECT name FROM pragma_table_info(?) WHERE pk > 0").all(table);
      if (pk.length !== 1 || pk[0].name !== key) throw new Error("Unexpected projection primary key");
    }
    db.exec(`
      CREATE TABLE shadow_position (
        singleton INTEGER PRIMARY KEY CHECK (singleton = 1), epoch TEXT NOT NULL,
        seq INTEGER NOT NULL, token TEXT NOT NULL, cookie INTEGER NOT NULL
      ) STRICT;
      CREATE TABLE shadow_changes (
        seq INTEGER PRIMARY KEY, token TEXT NOT NULL, relation TEXT NOT NULL,
        old_key TEXT, new_key TEXT, CHECK (old_key IS NOT NULL OR new_key IS NOT NULL)
      ) STRICT;
    `);
    for (const { sql } of captureTriggers()) db.exec(sql);
    const { epoch } = db.prepare("SELECT hex(randomblob(16)) AS epoch").get();
    db.prepare("INSERT INTO shadow_position VALUES (1, ?, 0, ?, ?)")
      .run(epoch, epoch, db.prepare("PRAGMA schema_version").get().schema_version);
    db.exec("COMMIT");
    return { ...baseline, epoch };
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

// Check the exact history in the caller's read snapshot before treating lag as skew.
export function verifiedSourcePosition(db, previous) {
  if (!db.isTransaction) throw new Error("Expected a source transaction");
  checkVersion(db);
  const tip = db.prepare("SELECT * FROM shadow_position WHERE singleton = 1").get();
  const triggers = new Set(db.prepare("SELECT sql FROM sqlite_schema WHERE type = 'trigger'").all().map(r => r.sql));
  if (tip.cookie !== db.prepare("PRAGMA schema_version").get().schema_version ||
      tip.cookie !== Number(previous.cookie) || [...captureTriggers()].some(({ sql }) => !triggers.has(sql))) {
    throw new CaptureError("schema_changed", "Capture schema changed");
  }
  const start = Number(previous.seq);
  if (tip.epoch !== previous.epoch || !Number.isSafeInteger(start) || start < 0 || tip.seq < start) {
    throw new CaptureError("divergent", "Incompatible source position");
  }
  // A restored copy can reach the same sequence again on a different history.
  const anchor = start === 0 ? tip.epoch : db.prepare("SELECT token FROM shadow_changes WHERE seq = ?").get(start)?.token;
  if (anchor !== previous.token) throw new CaptureError("divergent", "Divergent source history");
  if (tip.seq === start && tip.token !== previous.token) throw new CaptureError("journal_invalid", "Incomplete change journal");
  return tip;
}

// Acknowledge only a committed PostgreSQL position, retaining its fork
// detection marker and any later changes. Never wait on PG under a SQLite lock.
export async function pruneShadowChanges(db, sql, expected) {
  const positions = await sql`SELECT p.*, b.snapshot_sha256 FROM ostrom_shadow.shadow_position p
    CROSS JOIN ostrom_shadow.shadow_baseline b WHERE b.snapshot_sha256 IS NOT NULL`;
  if (positions.length !== 1) throw new Error("Missing unique shadow baseline");
  const [position] = positions;
  if (expected && (position.epoch !== expected.epoch || position.snapshot_sha256 !== expected.snapshotSha256)) {
    throw new CaptureError("baseline_changed", "Unexpected pruning target");
  }
  db.exec("BEGIN IMMEDIATE");
  try {
    verifiedSourcePosition(db, position);
    const { changes } = db.prepare(`DELETE FROM shadow_changes WHERE seq IN
      (SELECT seq FROM shadow_changes WHERE seq < ? ORDER BY seq LIMIT 4096)`).run(Number(position.seq));
    db.exec("COMMIT");
    return changes;
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

// Retire only this installation. Keep every application row, including
// writes committed after capture began. A restored pre-capture DB is unsafe.
export function retireShadowCapture(db, epoch) {
  db.exec("BEGIN IMMEDIATE");
  try {
    const position = db.prepare("SELECT * FROM shadow_position WHERE singleton = 1").get();
    if (!epoch || position?.epoch !== epoch) throw new Error("Unexpected capture epoch");
    verifiedSourcePosition(db, position);
    for (const { name } of captureTriggers()) {
      db.exec(`DROP TRIGGER main.${name}`);
    }
    db.exec("DROP TABLE main.shadow_changes; DROP TABLE main.shadow_position; COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

// Take everything through the committed tip, or nothing. Never use LIMIT to
// advance through part of a transaction. Release SQLite before any network I/O.
function readChanges(db, previous, now, expired) {
  db.exec("BEGIN");
  try {
    const tip = verifiedSourcePosition(db, previous);
    const start = Number(previous.seq);
    if (tip.seq - start > 4096) throw new CaptureError("backlog", "Shadow backlog exceeds rehearsal limit");
    const changes = db.prepare(`SELECT seq, token, relation, CAST(old_key AS BLOB) AS old_key,
      CAST(new_key AS BLOB) AS new_key FROM shadow_changes WHERE seq > ? ORDER BY seq LIMIT 4097`).all(start);
    if (changes.length !== tip.seq - start || (changes.at(-1)?.token ?? previous.token) !== tip.token) {
      throw new CaptureError("journal_invalid", "Incomplete change journal");
    }
    const decoder = new TextDecoder(db.prepare("PRAGMA encoding").get().encoding, { fatal: true, ignoreBOM: true });
    const keys = new Map();
    let bytes = 0;
    for (const [i, change] of changes.entries()) {
      if (change.seq !== start + i + 1 || !projectionKeys.has(change.relation)) throw new CaptureError("journal_invalid", "Invalid change journal");
      if (!keys.has(change.relation)) keys.set(change.relation, new Set());
      for (const raw of [change.old_key, change.new_key]) {
        if (raw === null) continue;
        const id = decoder.decode(raw);
        bytes += raw.length;
        if (id.includes("\0") || bytes > syncByteLimit) throw new Error("Invalid or oversized shadow keys");
        keys.get(change.relation).add(id);
      }
    }

    // One key can change visibility of other rows. Replace the affected
    // projection as a unit, under the same snapshot and byte limit.
    if (keys.has("lane") || keys.has("lane_checkpoints")) keys.set("lane_checkpoints", null);
    let decisions;
    if (expired || keys.has("lane") || decisionTables.some(table => keys.has(table))) {
      decisions = currentDecisions(db, now);
      for (const table of decisionTables) keys.set(table, null);
    }

    // Count replacement rows first. If these alone cannot fit, draining the
    // change journal cannot make this projection fit the same budget.
    const batches = [];
    let replacementBytes = 0;
    const ordered = [...keys].sort(([, a], [, b]) => Number(a !== null) - Number(b !== null));
    for (const [table, ids] of ordered) {
      const key = projectionKeys.get(table);
      const columns = trackedColumns(db, table);
      const rows = [];
      for (const row of snapshotRows(db, table, columns, decoder, { tracked: true, ids, decisions })) {
        if (ids === null) replacementBytes += rowBytes(row);
        else bytes += rowBytes(row);
        if (replacementBytes > syncByteLimit) {
          throw new CaptureError("projection_too_large", "Current projection exceeds the sync limit");
        }
        if (ids !== null && bytes + replacementBytes > syncByteLimit) {
          throw new CaptureError("backlog", "Shadow batch exceeds rehearsal limit");
        }
        rows.push(row);
      }
      batches.push({ table, key, ids: ids && [...ids], columns, rows });
    }
    if (bytes + replacementBytes > syncByteLimit) throw new CaptureError("backlog", "Shadow batch exceeds rehearsal limit");
    return { tip, batches, count: changes.length };
  } finally {
    db.exec("ROLLBACK");
  }
}

export async function syncShadowProjection(db, sql, now = new Date()) {
  return sql.begin(async tx => {
    await tx`SET LOCAL search_path = pg_catalog`;
    const positions = await tx`SELECT p.* FROM ostrom_shadow.shadow_position p
      CROSS JOIN ostrom_shadow.shadow_baseline b WHERE b.snapshot_sha256 IS NOT NULL FOR UPDATE OF p`;
    if (positions.length !== 1) throw new Error("Missing unique shadow baseline");
    // Wall-clock expiry has no journal entry. Keep Date.parse semantics in
    // sync with current state, including a malformed expiry that stays a gap.
    const deadlines = await tx`SELECT expires_at FROM ostrom_shadow.decision WHERE expires_at IS NOT NULL`;
    const expired = deadlines.some(row => Date.parse(row.expires_at) <= now.getTime());
    const { tip, batches, count } = readChanges(db, positions[0], now, expired);
    // The import schema has no foreign keys. Replacing a key with no final
    // row applies a delete. This must never target the constrained app schema.
    for (const { table, key, ids, columns, rows } of batches) {
      if (ids === null) await tx`DELETE FROM ostrom_shadow.${tx(table)}`;
      else await tx`DELETE FROM ostrom_shadow.${tx(table)} WHERE ${tx(key)} IN ${tx(ids)}`;
      for (let i = 0; i < rows.length; i += 128) {
        await insertRows(tx, `ostrom_shadow.${table}`, columns, rows.slice(i, i + 128));
      }
    }
    if (count) await tx`UPDATE ostrom_shadow.shadow_position SET seq = ${tip.seq}, token = ${tip.token}`;
    return { applied: count, sequence: tip.seq };
  });
}
