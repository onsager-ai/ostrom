import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import postgres from "postgres";

import { latestPlatformSchemaVersion, migrate } from "../src/platform/migrations.ts";
import { importPostgresShadow } from "./import-postgres-shadow.mjs";

const dsn = process.env.TEST_DATABASE_URL;
const sqliteTime = "2026-01-02T03:04:05.123Z";
const payload = ' { "label": "漢字" } ';
const bigId = 9007199254740993n;

function makeSnapshot(path, configure) {
  const db = new DatabaseSync(path);
  try {
    migrate(db);
    configure(db);
  } finally {
    db.close();
    chmodSync(path, 0o600);
  }
}

test("shadow CLI accepts a private DSN file and excludes raw credentials from errors", (t) => {
  const directory = mkdtempSync(join(tmpdir(), "ostrom-shadow-cli-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const path = join(directory, "dsn");
  const script = fileURLToPath(new URL("./import-postgres-shadow.mjs", import.meta.url));
  writeFileSync(path, "synthetic-sensitive-text", { mode: 0o600 });

  const run = spawnSync(process.execPath, [script, "--snapshot", "unused", "--dsn-file", path], {
    encoding: "utf8",
  });
  assert.equal(run.status, 1);
  assert.equal(run.stdout, "");
  assert.match(run.stderr, /DSN file requires one PostgreSQL URL/);
  assert.doesNotMatch(run.stderr, /synthetic-sensitive-text|ostrom-shadow-cli-/);
});

test("imports verified rows into a disposable PostgreSQL shadow", { skip: !dsn }, async (t) => {
  assert.ok(["127.0.0.1", "[::1]", "localhost"].includes(new URL(dsn).hostname),
    "TEST_DATABASE_URL must point to the disposable loopback PostgreSQL service");
  const directory = mkdtempSync(join(tmpdir(), "ostrom-postgres-import-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const sql = postgres(dsn, { max: 1, debug: false, onnotice: () => {} });
  let ownsShadow = false;
  t.after(async () => {
    try {
      if (ownsShadow) await sql`DROP SCHEMA ostrom_shadow CASCADE`;
    } finally {
      await sql.end();
    }
  });
  async function schemaExists() {
    const [row] = await sql`
      SELECT EXISTS (SELECT 1 FROM pg_namespace WHERE nspname = 'ostrom_shadow') AS present
    `;
    return row.present;
  }

  assert.equal(await schemaExists(), false, "the disposable database must start without ostrom_shadow");

  await t.test("rejects a corrupt or out-of-date source before creating the shadow", async () => {
    const corrupt = join(directory, "corrupt.sqlite");
    const old = join(directory, "old.sqlite");
    makeSnapshot(corrupt, () => {});
    const bytes = readFileSync(corrupt);
    bytes[100] = 0; // Page 1 b-tree header. Keep the SQLite file header intact.
    writeFileSync(corrupt, bytes);
    await assert.rejects(importPostgresShadow(sql, corrupt), /integrity_check|validating the SQLite snapshot/);
    makeSnapshot(old, (db) => {
      db.prepare("DELETE FROM platform_schema_version WHERE version = ?").run(latestPlatformSchemaVersion);
    });
    await assert.rejects(importPostgresShadow(sql, old), /requires platform schema version/);
    assert.equal(await schemaExists(), false);
  });

  await t.test("rejects a sidecar, a WAL-mode file and orphaned rows", async () => {
    const journal = join(directory, "journal.sqlite");
    makeSnapshot(journal, () => {});
    writeFileSync(journal + "-journal", "synthetic journal", { mode: 0o600 });
    await assert.rejects(importPostgresShadow(sql, journal), /sidecar/);

    const wal = join(directory, "wal.sqlite");
    makeSnapshot(wal, (db) => db.exec("PRAGMA journal_mode = WAL"));
    await assert.rejects(importPostgresShadow(sql, wal), /rollback journal mode|sidecar/);

    const orphan = join(directory, "orphan.sqlite");
    makeSnapshot(orphan, (db) => db.exec(`
      PRAGMA foreign_keys = OFF;
      INSERT INTO alert_condition_evidence VALUES ('synthetic', 'missing-condition', 'evidence');
    `));
    await assert.rejects(importPostgresShadow(sql, orphan), /foreign_key_check/);
    assert.equal(await schemaExists(), false);
  });

  await t.test("rejects mismatched storage classes in legacy non-STRICT tables", async () => {
    const path = join(directory, "mixed.sqlite");
    makeSnapshot(path, (db) => db.exec(`
      INSERT INTO control_model_advisories
        (id, evaluated_at, window_key, rule_id, lever, action, recommendation, missing_inputs_json, evidence_json)
      VALUES ('fixture', 'now', 'test', 'test', 'test', 'test', X'610062', '[]', '{}');
    `));
    await assert.rejects(importPostgresShadow(sql, path), /declared column type/);
    assert.equal(await schemaExists(), false);
  });

  await t.test("rolls back the schema when an otherwise valid SQLite row cannot be copied", async () => {
    const path = join(directory, "rollback.sqlite");
    makeSnapshot(path, (db) => db.exec(`
      CREATE TABLE zz_shadow_fixture (message TEXT) STRICT;
      INSERT INTO zz_shadow_fixture VALUES (CAST(X'610062' AS TEXT));
    `));
    await assert.rejects(importPostgresShadow(sql, path), /TEXT contains a NUL byte/);
    assert.equal(await schemaExists(), false);
  });

  await t.test("preserves exact types, values and dependencies and refuses a re-import", async () => {
    const path = join(directory, "snapshot.sqlite");
    let sourceRows;
    makeSnapshot(path, (db) => {
      db.exec(`
        INSERT INTO control_model_advisories
          (id, evaluated_at, window_key, rule_id, lever, action, recommendation, missing_inputs_json, evidence_json)
        VALUES ('fixture', 'now', 'test', 'test', 'test', 'test', 'keep', '[]', '{}');
        CREATE TABLE zz_shadow_fixture (
          id INTEGER PRIMARY KEY,
          created_at TEXT NOT NULL,
          payload_json TEXT,
          fraction REAL,
          body BLOB,
          label TEXT GENERATED ALWAYS AS (json_extract(payload_json, '$.label')) VIRTUAL
        ) STRICT;
        CREATE VIEW zz_shadow_view AS SELECT id FROM zz_shadow_fixture;
      `);
      const insert = db.prepare("INSERT INTO zz_shadow_fixture VALUES (?, ?, ?, ?, ?)");
      insert.run(bigId, sqliteTime, payload, 0.12345678901234568, Buffer.from([0, 255, 91]));
      for (let id = 1; id <= 260; id += 1) insert.run(id, sqliteTime, null, null, null);
      db.prepare("INSERT INTO alert_condition (source, condition_key, starts_at) VALUES (?, ?, ?)")
        .run("synthetic", "condition", sqliteTime);
      db.prepare("INSERT INTO alert_condition_evidence VALUES (?, ?, ?)")
        .run("synthetic", "condition", "evidence");
      sourceRows = db.prepare(
        "SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT GLOB 'sqlite_*'",
      ).all().reduce((sum, { name }) => sum + db.prepare(`SELECT count(*) AS rows FROM "${name}"`).get().rows, 0);
    });
    const before = readFileSync(path);
    const result = await importPostgresShadow(sql, path);
    ownsShadow = true;
    assert.equal(result.schemaVersion, latestPlatformSchemaVersion);
    assert.ok(result.tables > 4);
    assert.equal(result.rows, sourceRows);
    const [advisory] = await sql`SELECT recommendation, deadband_pct FROM ostrom_shadow.control_model_advisories`;
    assert.deepEqual(advisory, { recommendation: "keep", deadband_pct: 10 });
    assert.deepEqual(readFileSync(path), before);

    const [row] = await sql`
      SELECT id::text AS id, created_at, payload_json, fraction, body, label
      FROM ostrom_shadow.zz_shadow_fixture WHERE id = ${String(bigId)}::bigint
    `;
    assert.deepEqual(row, {
      id: String(bigId), created_at: sqliteTime, payload_json: payload,
      fraction: 0.12345678901234568, body: Buffer.from([0, 255, 91]), label: "漢字",
    });
    const [condition] = await sql`
      SELECT e.evidence_key, c.starts_at FROM ostrom_shadow.alert_condition_evidence e
      JOIN ostrom_shadow.alert_condition c USING (source, condition_key)
    `;
    assert.deepEqual(condition, { evidence_key: "evidence", starts_at: sqliteTime });
    const [types] = await sql`
      SELECT pg_typeof(id)::text AS id, pg_typeof(created_at)::text AS created_at,
             pg_typeof(payload_json)::text AS payload_json, pg_typeof(fraction)::text AS fraction,
             pg_typeof(body)::text AS body
      FROM ostrom_shadow.zz_shadow_fixture LIMIT 1
    `;
    assert.deepEqual(types, {
      id: "bigint", created_at: "text", payload_json: "text", fraction: "double precision", body: "bytea",
    });
    const [view] = await sql`SELECT to_regclass('ostrom_shadow.zz_shadow_view') AS name`;
    assert.equal(view.name, null);

    await assert.rejects(importPostgresShadow(sql, path), /schema ostrom_shadow already exists/);
    const [count] = await sql`SELECT count(*)::int AS rows FROM ostrom_shadow.zz_shadow_fixture`;
    assert.equal(count.rows, 261);
  });
});
