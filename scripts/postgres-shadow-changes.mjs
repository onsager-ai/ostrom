// Isolated rehearsal only. The service and migrations never install these triggers.
import { latestPlatformSchemaVersion } from "../src/platform/migrations.ts";
import { insertRows, rowBytes, snapshotColumns, snapshotRows } from "./import-postgres-shadow.mjs";

const projectionKeys = new Map([
  ["lane", "id"], ["agent", "id"], ["run", "id"], ["lane_checkpoints", "id"], ["goal", "id"],
  ["decision", "id"], ["decision_audit", "audit_id"], ["decision_outbox", "audit_id"],
  ["decision_follow_up_goal", "decision_id"],
]);

export const projectionTables = [...projectionKeys.keys()];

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
      yield `CREATE TRIGGER shadow_${table}_${op} AFTER ${op} ON ${table}
        BEGIN
          UPDATE shadow_position SET seq = seq + 1, token = hex(randomblob(16));
          INSERT INTO shadow_changes SELECT seq, token, '${table}', ${before}, ${after} FROM shadow_position;
        END`;
    }
  }
}

export function installShadowCapture(db) {
  db.exec("BEGIN IMMEDIATE");
  try {
    checkVersion(db);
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
    for (const trigger of captureTriggers()) db.exec(trigger);
    const { epoch } = db.prepare("SELECT hex(randomblob(16)) AS epoch").get();
    db.prepare("INSERT INTO shadow_position VALUES (1, ?, 0, ?, ?)")
      .run(epoch, epoch, db.prepare("PRAGMA schema_version").get().schema_version);
    db.exec("COMMIT");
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
      tip.cookie !== Number(previous.cookie) || [...captureTriggers()].some(sql => !triggers.has(sql))) {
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

// Take everything through the committed tip, or nothing. Never use LIMIT to
// advance through part of a transaction. Release SQLite before any network I/O.
function readChanges(db, previous) {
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
        if (id.includes("\0") || bytes > 4 * 1024 * 1024) throw new Error("Invalid or oversized shadow keys");
        keys.get(change.relation).add(id);
      }
    }

    const batches = [];
    for (const [table, ids] of keys) {
      const key = projectionKeys.get(table);
      const columns = snapshotColumns(db, table);
      const where = ` WHERE ${key} IN (SELECT value FROM json_each(?))`;
      const rows = [];
      for (const row of snapshotRows(db, table, columns, decoder, where, [JSON.stringify([...ids])])) {
        bytes += rowBytes(row);
        if (bytes > 4 * 1024 * 1024) throw new CaptureError("backlog", "Shadow batch exceeds rehearsal limit");
        rows.push(row);
      }
      batches.push({ table, key, ids: [...ids], columns, rows });
    }
    return { tip, batches, count: changes.length };
  } finally {
    db.exec("ROLLBACK");
  }
}

export async function syncShadowProjection(db, sql) {
  return sql.begin(async tx => {
    await tx`SET LOCAL search_path = pg_catalog`;
    const positions = await tx`SELECT p.* FROM ostrom_shadow.shadow_position p
      CROSS JOIN ostrom_shadow.shadow_baseline b WHERE b.snapshot_sha256 IS NOT NULL FOR UPDATE OF p`;
    if (positions.length !== 1) throw new Error("Missing unique shadow baseline");
    const { tip, batches, count } = readChanges(db, positions[0]);
    // The import schema has no foreign keys. Replacing a key with no final
    // row applies a delete. This must never target the constrained app schema.
    for (const { table, key, ids, columns, rows } of batches) {
      await tx`DELETE FROM ostrom_shadow.${tx(table)} WHERE ${tx(key)} IN ${tx(ids)}`;
      for (let i = 0; i < rows.length; i += 128) {
        await insertRows(tx, `ostrom_shadow.${table}`, columns, rows.slice(i, i + 128));
      }
    }
    if (count) await tx`UPDATE ostrom_shadow.shadow_position SET seq = ${tip.seq}, token = ${tip.token}`;
    return { applied: count, sequence: tip.seq };
  });
}
