import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import postgres from "postgres";

import { latestPlatformSchemaVersion, migrate } from "../src/platform/migrations.ts";
import { readCurrentState } from "../src/platform/postgres/current-state.ts";
import { readReadiness } from "../src/platform/postgres/readiness.ts";
import { formatPlatformMetrics, PlatformStore } from "../src/platform/store.ts";
import { importPostgresShadow } from "./import-postgres-shadow.mjs";
import { importFixtureSnapshot } from "./postgres-snapshot-fixture.mjs";
import { migratePostgresCurrentState, migratePostgresDecisions, migratePostgresInbox } from "./migrate-postgres-inbox.mjs";

const dsn = process.env.TEST_DATABASE_URL;
const sqliteTime = "2026-01-02T03:04:05.123Z";
const payload = ' { "label": "漢字" } ';
const semonIdentity = ' { "originNamespace": "fixture", "nativeHarness": "codex", "nativeSessionId": "session" } ';
const bigId = 9007199254740993n;
const firstInboxRowid = 17n;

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
  const url = URL.canParse(dsn) ? new URL(dsn) : null;
  assert.ok(url && ["postgres:", "postgresql:"].includes(url.protocol) &&
    ["127.0.0.1", "[::1]", "localhost"].includes(url.hostname) &&
    url.pathname === "/ostrom_test" && !url.search && !url.hash,
    "TEST_DATABASE_URL must point to a disposable localhost database named ostrom_test");
  const directory = mkdtempSync(join(tmpdir(), "ostrom-postgres-import-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const sql = postgres(dsn, { max: 1, debug: false, onnotice: () => {} });
  let ownsShadow = false;
  let ownsInbox = false;
  t.after(async () => {
    try {
      if (ownsInbox) await sql`DROP SCHEMA ostrom CASCADE`;
      if (ownsShadow) await sql`DROP SCHEMA ostrom_shadow CASCADE`;
    } finally {
      await sql.end();
    }
  });
  async function schemaExists(name = "ostrom_shadow") {
    const [row] = await sql`
      SELECT EXISTS (SELECT 1 FROM pg_namespace WHERE nspname = ${name}) AS present
    `;
    return row.present;
  }

  const [database] = await sql`SELECT current_database() AS name`;
  assert.equal(database.name, "ostrom_test");
  assert.equal(await schemaExists(), false, "the disposable database must start without ostrom_shadow");
  assert.equal(await schemaExists("ostrom"), false, "the disposable database must start without ostrom");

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

  await t.test("refuses ambiguous capture mode or invalid audit counters before committing", async () => {
    const untracked = join(directory, "untracked.sqlite");
    makeSnapshot(untracked, () => {});
    await assert.rejects(importPostgresShadow(sql, untracked, { tracked: true }), /capture position and journal/);
    for (const name of ["shadow_position", "shadow_changes"]) {
      const partial = join(directory, name + ".sqlite");
      makeSnapshot(partial, db => db.exec(`CREATE TABLE ${name} (seq INTEGER) STRICT`));
      await assert.rejects(importFixtureSnapshot(sql, partial), /capture position and journal/);
    }
    for (const [index, counters] of [[-1], ["bad"], [null], [1, 2]].entries()) {
      const path = join(directory, `invalid-counter-${index}.sqlite`);
      makeSnapshot(path, db => {
        db.exec("DELETE FROM sqlite_sequence WHERE name = 'operator_audit_log'");
        const insert = db.prepare("INSERT INTO sqlite_sequence (name, seq) VALUES ('operator_audit_log', ?)");
        for (const counter of counters) insert.run(counter);
      });
      await assert.rejects(importFixtureSnapshot(sql, path), /Invalid SQLite sequence for operator_audit_log/);
      assert.equal(await schemaExists(), false);
    }
  });

  await t.test("binds the imported snapshot to a private format 2 manifest and promotes its SHA-256", async () => {
    const snapshot = join(directory, "bound.sqlite");
    const oauth = join(directory, "oauth.sqlite");
    const tokens = join(directory, "tokens.json");
    const manifest = join(directory, "manifest.json");
    const dsnFile = join(directory, "dsn");
    makeSnapshot(snapshot, db => {
      // Empty after prior use versus never allocated. Preserve even an exhausted position.
      db.exec(`DELETE FROM sqlite_sequence WHERE name IN ('operator_audit_log', 'capability_write_audit');
        INSERT INTO sqlite_sequence (name, seq) VALUES ('operator_audit_log', 9223372036854775807)`);
    });
    const oauthDb = new DatabaseSync(oauth);
    oauthDb.exec("CREATE TABLE fixture (id INTEGER)");
    oauthDb.close();
    chmodSync(oauth, 0o600);
    writeFileSync(tokens, "{}", { mode: 0o600 });
    const created = spawnSync(process.execPath, [
      fileURLToPath(new URL("./ostrom-state-manifest.mjs", import.meta.url)), "create",
      "--platform-db", snapshot, "--oauth-db", oauth, "--tokens-file", tokens, "--output", manifest,
    ], { encoding: "utf8" });
    assert.equal(created.status, 0, created.stderr);
    const original = readFileSync(snapshot);
    const sha256 = createHash("sha256").update(original).digest("hex");
    const manifestText = readFileSync(manifest, "utf8");
    const manifestData = JSON.parse(manifestText);

    const assertRejected = async (content, error) => {
      writeFileSync(manifest, JSON.stringify(content));
      await assert.rejects(importPostgresShadow(sql, snapshot, { manifest }), error);
      assert.equal(await schemaExists(), false);
    };
    await assertRejected({ ...manifestData, format: 1 }, /invalid Ostrom state manifest/i);
    await assertRejected({ ...manifestData, platformSchemaVersion: latestPlatformSchemaVersion - 1 }, /schema version mismatch/);
    for (const [entry, error] of [
      [{ bytes: original.length + 1 }, /size does not match manifest/],
      [{ sha256: "0".repeat(64) }, /SHA-256 does not match manifest/],
    ]) {
      await assertRejected({
        ...manifestData,
        files: { ...manifestData.files, "platform-db": { ...manifestData.files["platform-db"], ...entry } },
      }, error);
    }
    writeFileSync(manifest, manifestText);
    chmodSync(manifest, 0o644);
    await assert.rejects(importPostgresShadow(sql, snapshot, { manifest }), /manifest must be a readable private regular file/);
    chmodSync(manifest, 0o600);
    const symlink = join(directory, "manifest-link");
    symlinkSync(manifest, symlink);
    await assert.rejects(importPostgresShadow(sql, snapshot, { manifest: symlink }), /manifest must be a readable private regular file/);
    assert.equal(await schemaExists(), false);

    // Swap in identical bytes after verification. The import must still roll back.
    await assert.rejects(importPostgresShadow({
      begin(callback) {
        renameSync(snapshot, join(directory, "bound-original.sqlite"));
        writeFileSync(snapshot, original, { mode: 0o600 });
        return sql.begin(callback);
      },
    }, snapshot, { manifest }), /SQLite snapshot changed during import/);
    assert.equal(await schemaExists(), false);

    // Import only needs the platform backup and its manifest.
    rmSync(oauth);
    rmSync(tokens);
    writeFileSync(dsnFile, dsn, { mode: 0o600 });
    const imported = spawnSync(process.execPath, [
      fileURLToPath(new URL("./import-postgres-shadow.mjs", import.meta.url)),
      "--snapshot", snapshot, "--dsn-file", dsnFile, "--manifest", manifest,
    ], { encoding: "utf8" });
    ownsShadow = await schemaExists();
    assert.equal(imported.status, 0, imported.stderr);
    const [shadowCount] = await sql`
      SELECT count(*)::int AS tables FROM information_schema.tables
      WHERE table_schema = 'ostrom_shadow' AND table_name NOT IN ('import_source', 'sqlite_sequence')
    `;
    assert.equal(JSON.parse(imported.stdout).tables, shadowCount.tables);
    assert.deepEqual(readFileSync(snapshot), original);
    const position = [{ snapshot_sha256: sha256 }];
    assert.deepEqual([...(await sql`SELECT snapshot_sha256 FROM ostrom_shadow.import_source`)], position);

    await sql`DELETE FROM ostrom_shadow.import_source`;
    try {
      await assert.rejects(migratePostgresCurrentState(sql), /invalid import source position/);
      assert.equal(await schemaExists("ostrom"), false);
    } finally {
      await sql`INSERT INTO ostrom_shadow.import_source (snapshot_sha256) VALUES (${sha256})`;
    }
    await sql`DELETE FROM ostrom_shadow.sqlite_sequence WHERE name = 'capability_write_audit'`;
    await assert.rejects(migratePostgresCurrentState(sql), /invalid SQLite sequence for capability_write_audit/);
    assert.equal(await schemaExists("ostrom"), false);
    await sql`INSERT INTO ostrom_shadow.sqlite_sequence VALUES ('capability_write_audit', 0)`;
    await sql`DELETE FROM ostrom_shadow.sqlite_sequence WHERE name = 'goal_audit_log'`;
    await assert.rejects(migratePostgresCurrentState(sql), /invalid SQLite sequence for goal_audit_log/);
    assert.equal(await schemaExists("ostrom"), false);
    await sql`INSERT INTO ostrom_shadow.sqlite_sequence VALUES ('goal_audit_log', 0)`;
    await sql`UPDATE ostrom_shadow.roster_meta SET generation = 0`;
    try {
      await assert.rejects(migratePostgresCurrentState(sql), /copying or verifying roster_meta rows/);
      assert.equal(await schemaExists("ostrom"), false);
    } finally {
      await sql`UPDATE ostrom_shadow.roster_meta SET generation = 1`;
    }

    const promoted = await migratePostgresCurrentState(sql);
    ownsInbox = true;
    assert.equal(promoted.tables, 25);
    const [exhausted] = await sql`SELECT last_value::text, is_called FROM ostrom.operator_audit_log_id_seq`;
    const [unused] = await sql`SELECT last_value::text, is_called FROM ostrom.capability_write_audit_id_seq`;
    assert.deepEqual(exhausted, { last_value: "9223372036854775807", is_called: true });
    assert.deepEqual(unused, { last_value: "1", is_called: false });
    assert.deepEqual([...(await sql`SELECT snapshot_sha256 FROM ostrom.import_source`)], position);
    await assert.rejects(sql`INSERT INTO ostrom.import_source (snapshot_sha256) VALUES (${"1".repeat(64)})`, { code: "23505" });
    await sql`DROP SCHEMA ostrom CASCADE`;
    ownsInbox = false;
    await sql`DROP SCHEMA ostrom_shadow CASCADE`;
    ownsShadow = false;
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
      db.prepare(`
        INSERT INTO lane (id, slug, name, status, priority_rank, created_at, updated_at,
          owner_env_id, owner_thread_id, project_paths_json, owner_harness, lane_group)
        VALUES ('lane-id', 'fixture', 'Fixture', 'active', 1, ?, ?, 'env', 'thread', ?, 'codex', 'example')
      `).run(sqliteTime, sqliteTime, payload);
      db.prepare(`
        INSERT INTO agent (id, role, lane_id, connector_kind, host_id, external_ref, label, status, updated_at, delegation_json)
        VALUES ('agent-id', 'manager', 'lane-id', 't3', 'host', 'ref', 'Fixture', 'idle', ?, ?)
      `).run(sqliteTime, payload);
      db.exec("UPDATE lane SET owner_agent_id = 'agent-id' WHERE id = 'lane-id'");
      db.prepare(`
        INSERT INTO run (id, agent_id, lane_id, connector_kind, host_id, external_run_ref, status,
          model, started_at, completed_at, failure_count, waiting_detail_json, semon_session_uid, updated_at, semon_identity_json)
        VALUES ('run', 'agent-id', 'lane-id', 'codex', 'host', 'run-ref', 'completed',
          'fixture-model', ?, ?, ?, ?, 'semon-session', ?, ?)
      `).run(sqliteTime, sqliteTime, bigId, payload, sqliteTime, semonIdentity);
      db.prepare(`
        INSERT INTO run (id, agent_id, connector_kind, host_id, external_run_ref, status, failure_count, waiting_detail_json, updated_at)
        VALUES ('run-legacy', 'agent-id', 't3', 'host', 'legacy-ref', 'running', 0, 'null', ?)
      `).run(sqliteTime);
      db.prepare(`
        INSERT INTO lane_checkpoints (id, lane_id, kind, summary, evidence_json, ref_id, actor_thread, created_at, owner_line)
        VALUES ('checkpoint', 'lane-id', 'shipped', 'Shipped', ?, 'fixture:1', 'thread', ?, 'Fixture shipped')
      `).run(payload, sqliteTime);
      db.prepare(`
        INSERT INTO lane_checkpoints (id, lane_id, kind, summary, actor_thread, created_at)
        VALUES ('checkpoint-legacy', 'lane-id', 'status', 'Legacy status', 'thread', ?)
      `).run(sqliteTime);
      db.prepare(`
        INSERT INTO lane_owner_history (id, lane_id, moved_at, moved_by, generation)
        VALUES ('history-id', 'lane-id', ?, 'fixture', 2)
      `).run(sqliteTime);
      db.prepare("UPDATE roster_meta SET generation = 2, as_of = ? WHERE id = 1").run(sqliteTime);
      db.exec("INSERT INTO lane_inbox_seq (lane_id, next_seq) VALUES ('lane-id', 2)");
      const inbox = db.prepare(`
        INSERT INTO lane_inbox (rowid, id, sender_lane_id, sender_lane_slug, sender_role, target_lane_id,
          target_lane_slug, target_role, kind, wb_msg_id, body_sha256, client_request_id, body,
          t3_receipt_id, queued_at_t3, created_at, updated_at)
        VALUES (?, ?, 'lane-id', 'fixture', 'lane', 'lane-id', 'fixture', 'lane',
          'note', ?, 'digest', ?, ?, ?, ?, ?, ?)
      `);
      inbox.setReadBigInts(true);
      inbox.run(bigId, "a-second", "fixture:2", "request-2", "Second", "receipt", sqliteTime, sqliteTime, sqliteTime);
      inbox.run(firstInboxRowid, "z-first", "fixture:1", "request-1", "First", null, null, sqliteTime, sqliteTime);
      db.prepare(`
        INSERT INTO decision (id, lane_id, authority, category, urgency, title, evidence_json,
          recommendation, options_json, status, requested_by, decided_by, answer_json, created_at, decided_at)
        VALUES ('decision', 'lane-id', 'owner', 'direction', 'digest', 'Fixture decision', ?,
          'Approve', '[]', 'approved', 'fixture', 'owner', 'null', ?, ?)
      `).run(payload, sqliteTime, sqliteTime);
      const event = db.prepare(`
        INSERT INTO decision_event (id, decision_id, kind, actor, detail_json, created_at)
        VALUES (?, 'decision', ?, 'owner', ?, ?)
      `);
      event.run(17n, "created", payload, sqliteTime);
      event.run(bigId, "answered", payload, sqliteTime);
      const challenge = db.prepare(`
        INSERT INTO decision_challenge (id, token_digest, decision_id, action, actor_sub, event_id, expires_at)
        VALUES (?, ?, 'decision', ?, 'owner', ?, ?)
      `);
      challenge.run("approval", "approval-token", "approve", 17n, sqliteTime);
      challenge.run("retraction", "retraction-token", "retract", bigId, sqliteTime);
      const audit = db.prepare(`
        INSERT INTO decision_audit (audit_id, decision_id, actor_sub, actor_email, action, challenge_id,
          decision_sha256, confirmed_at, client_origin, retracts_audit_id)
        VALUES (?, 'decision', 'owner', 'owner@example.test', ?, ?, 'digest', ?, 'fixture', ?)
      `);
      audit.run("z-approval", "approved", "approval", sqliteTime, null);
      audit.run("a-retraction", "retracted", "retraction", sqliteTime, "z-approval");
      const outbox = db.prepare(`
        INSERT INTO decision_outbox (rowid, audit_id, client_request_id, wb_msg_id, delivery_status, delivery_path, delivered_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `);
      outbox.run(17n, "z-approval", "approval-request", "approval-msg", "delivered", "legacy", sqliteTime);
      outbox.run(bigId, "a-retraction", "retraction-request", "retraction-msg", "inbox_retry", "inbox", null);
      db.prepare(`
        INSERT INTO goal (id, lane_id, statement, metric_name, metric_target, week_start, weekly_plan_json,
          approved_decision_id, updated_at, metric_source)
        VALUES ('goal', 'lane-id', 'Follow up', 'metric', 1.5, '2026-01-01', '[]', 'decision', ?, 'fixture')
      `).run(sqliteTime);
      db.prepare("INSERT INTO decision_follow_up_goal VALUES ('decision', 'goal', ?)").run(sqliteTime);
      db.prepare(`INSERT INTO goal_audit_log (id, lane_id, goal_id, action, caller_thread, detail_json, created_at)
        VALUES (?, 'lane-id', 'goal', 'set', 'fixture-thread', ?, ?)`)
        .run(bigId, payload, sqliteTime);
      db.prepare(`
        INSERT INTO operator_audit_log (id, occurred_at, actor, action, outcome, detail_json)
        VALUES (?, ?, 'owner', 'decision_resolve', 'succeeded', ' { "channel": "hayek" } ')
      `).run(bigId, sqliteTime);
      db.prepare(`
        INSERT INTO capability_write_audit (id, occurred_at, capability_id, capability_name, interface, actor,
          target_id, outcome, error_code, identity_status, identity_key_id, identity_lane_id)
        VALUES (?, ?, 'CAP-23', 'checkpoint_add', 'http', 'fixture',
          'checkpoint', 'failed', 'fixture-error', 'verified', 'fixture-key', 'fixture-lane')
      `).run(bigId, sqliteTime);
      db.prepare(`
        INSERT INTO capability_write_audit (id, occurred_at, capability_id, capability_name, interface, actor, outcome)
        VALUES (17, ?, 'CAP-23', 'checkpoint_add', 'cli', 'owner', 'succeeded')
      `).run(sqliteTime);
      // Reproduce retained AUTOINCREMENT positions above the surviving audit rows.
      const advance = db.prepare("UPDATE sqlite_sequence SET seq = ? WHERE name = ?");
      advance.run(bigId + 7n, "operator_audit_log");
      advance.run(bigId + 11n, "capability_write_audit");
      advance.run(bigId + 13n, "goal_audit_log");
      db.prepare(`
        INSERT INTO policy_event (id, rule_code, lane_id, summary, detail_json, created_at, dedupe_key)
        VALUES ('policy-event', 'decision_delivery_failed', 'lane-id', 'Fixture', ?, ?, 'fixture')
      `).run(payload, sqliteTime);
      db.prepare("INSERT INTO alert_condition (source, condition_key, starts_at) VALUES (?, ?, ?)")
        .run("synthetic", "condition", sqliteTime);
      db.prepare("INSERT INTO alert_condition_evidence VALUES (?, ?, ?)")
        .run("synthetic", "condition", "evidence");
      sourceRows = db.prepare(
        "SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT GLOB 'sqlite_*'",
      ).all().reduce((sum, { name }) => sum + db.prepare(`SELECT count(*) AS rows FROM "${name}"`).get().rows, 0);
    });
    const before = readFileSync(path);
    await importPostgresShadow(sql, path);
    ownsShadow = true;
    for (const promote of [migratePostgresInbox, migratePostgresDecisions, migratePostgresCurrentState]) {
      await assert.rejects(promote(sql), /requires a manifest-bound shadow/);
      assert.equal(await schemaExists("ostrom"), false);
    }
    await sql`DROP SCHEMA ostrom_shadow CASCADE`;
    ownsShadow = false;
    const result = await importFixtureSnapshot(sql, path);
    ownsShadow = true;
    assert.equal(result.schemaVersion, latestPlatformSchemaVersion);
    assert.ok(result.tables > 4);
    assert.equal(result.rows, sourceRows);
    const [source] = await sql`SELECT snapshot_sha256 FROM ostrom_shadow.import_source`;
    assert.equal(source.snapshot_sha256, createHash('sha256').update(before).digest('hex'));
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
    const [rowid] = await sql`
      SELECT __sqlite_rowid::text AS rowid FROM ostrom_shadow.lane_inbox WHERE id = 'a-second'
    `;
    assert.equal(rowid.rowid, String(bigId));
    const [rowidColumns] = await sql`
      SELECT array_agg(table_name::text ORDER BY table_name) AS tables FROM information_schema.columns
      WHERE table_schema = 'ostrom_shadow' AND column_name = '__sqlite_rowid'
    `;
    assert.deepEqual(rowidColumns.tables, ["decision_outbox", "lane_inbox"]);

    await assert.rejects(importPostgresShadow(sql, path), /schema ostrom_shadow already exists/);
    const [count] = await sql`SELECT count(*)::int AS rows FROM ostrom_shadow.zz_shadow_fixture`;
    assert.equal(count.rows, 261);
  });

  await t.test("refuses a shadow with a missing migration version", async () => {
    await sql`DELETE FROM ostrom_shadow.platform_schema_version WHERE version = 2`;
    try {
      await assert.rejects(migratePostgresInbox(sql), /requires platform schema version/);
      await assert.rejects(migratePostgresCurrentState(sql), /requires platform schema version/);
      assert.equal(await schemaExists("ostrom"), false);
    } finally {
      await sql`INSERT INTO ostrom_shadow.platform_schema_version (version) VALUES (2)`;
    }
  });

  await t.test("rejects unconfirmed inbox leases even after expiry", async () => {
    try {
      for (const [status, expires] of [["leased", "9999-01-01T00:00:00.000Z"], ["leased", sqliteTime], ["queued", null]]) {
        await sql`
          UPDATE ostrom_shadow.lane_inbox SET status = ${status}, lease_owner = 'fixture-worker', lease_expires_at = ${expires}
          WHERE id = 'z-first'
        `;
        await assert.rejects(migratePostgresInbox(sql), /active or uncertain inbox leases/);
        assert.equal(await schemaExists("ostrom"), false);
      }
    } finally {
      await sql`
        UPDATE ostrom_shadow.lane_inbox SET status = 'queued', lease_owner = NULL, lease_expires_at = NULL
        WHERE id = 'z-first'
      `;
    }
  });

  await t.test("rolls back all target DDL and rows when a deferred foreign key fails", async () => {
    await sql`UPDATE ostrom_shadow.lane SET owner_agent_id = 'fixture-missing-agent' WHERE id = 'lane-id'`;
    try {
      await assert.rejects(migratePostgresInbox(sql), { message: /checking deferred foreign keys/ });
      assert.equal(await schemaExists("ostrom"), false);
      const [lane] = await sql`SELECT owner_agent_id FROM ostrom_shadow.lane WHERE id = 'lane-id'`;
      assert.equal(lane.owner_agent_id, "fixture-missing-agent");
    } finally {
      await sql`UPDATE ostrom_shadow.lane SET owner_agent_id = 'agent-id' WHERE id = 'lane-id'`;
    }
  });

  await t.test("imports the six constrained tables and continues FIFO order above imported rowids", async () => {
    const result = await migratePostgresInbox(sql);
    ownsInbox = true;
    assert.deepEqual(result, { tables: 6, rows: 7 });
    const [roster] = await sql`
      SELECT l.project_paths_json, l.owner_harness, l.lane_group, a.delegation_json, a.lane_id,
        h.generation::int, r.as_of, s.next_seq::int
      FROM ostrom.lane l JOIN ostrom.agent a ON a.id = l.owner_agent_id
      JOIN ostrom.lane_owner_history h ON h.lane_id = l.id
      JOIN ostrom.lane_inbox_seq s ON s.lane_id = l.id
      CROSS JOIN ostrom.roster_meta r
    `;
    assert.deepEqual(roster, {
      project_paths_json: payload, owner_harness: "codex", lane_group: "example", delegation_json: payload,
      lane_id: "lane-id", generation: 2, as_of: sqliteTime, next_seq: 2,
    });
    const [queued] = await sql`
      INSERT INTO ostrom.lane_inbox (id, sender_lane_slug, sender_role, target_lane_id, target_lane_slug,
        target_role, kind, wb_msg_id, body_sha256, client_request_id, created_at, updated_at)
      VALUES ('new', 'system-fixture', 'system', 'lane-id', 'fixture', 'lane', 'note', 'fixture:3',
        'digest', 'request-3', ${sqliteTime}, ${sqliteTime})
      RETURNING inbox_order::text AS inbox_order, status, attempts::int
    `;
    assert.deepEqual(queued, { inbox_order: String(bigId + 1n), status: "queued", attempts: 0 });
    const ordered = await sql`
      SELECT id, inbox_order::text AS inbox_order, t3_receipt_id, queued_at_t3
      FROM ostrom.lane_inbox ORDER BY created_at, inbox_order
    `;
    assert.deepEqual([...ordered], [
      { id: "z-first", inbox_order: String(firstInboxRowid), t3_receipt_id: null, queued_at_t3: null },
      { id: "a-second", inbox_order: String(bigId), t3_receipt_id: "receipt", queued_at_t3: sqliteTime },
      { id: "new", inbox_order: String(bigId + 1n), t3_receipt_id: null, queued_at_t3: null },
    ]);
    await assert.rejects(sql`UPDATE ostrom.lane SET project_paths_json = 'invalid'`, { code: "23514" });
    await assert.rejects(sql`
      INSERT INTO ostrom.lane (id, slug, name, status, priority_rank, created_at, updated_at, owner_env_id, owner_thread_id)
      VALUES ('other-id', 'other', 'Other', 'active', 1, ${sqliteTime}, ${sqliteTime}, 'env', 'thread')
    `, { code: "23505" });
    await assert.rejects(migratePostgresInbox(sql), /schema ostrom already exists/);
    await assert.rejects(migratePostgresDecisions(sql), /schema ostrom already exists/);
    const [count] = await sql`SELECT count(*)::int AS rows FROM ostrom.lane_inbox`;
    assert.equal(count.rows, 3);
    await sql`DROP SCHEMA ostrom CASCADE`;
    ownsInbox = false;
  });

  await t.test("rolls back inbox and decision tables together when a decision reference is invalid", async () => {
    await sql`
      UPDATE ostrom_shadow.decision SET status = 'superseded', superseded_by_id = 'missing'
      WHERE id = 'decision'
    `;
    try {
      await assert.rejects(migratePostgresDecisions(sql), /checking deferred foreign keys/);
      assert.equal(await schemaExists("ostrom"), false);
      const [decision] = await sql`SELECT superseded_by_id FROM ostrom_shadow.decision WHERE id = 'decision'`;
      assert.equal(decision.superseded_by_id, "missing");
    } finally {
      await sql`
        UPDATE ostrom_shadow.decision SET status = 'approved', superseded_by_id = NULL WHERE id = 'decision'
      `;
    }
  });

  await t.test("preserves decision history and continues identities above the imported values", async () => {
    const result = await migratePostgresDecisions(sql);
    ownsInbox = true;
    const [rules] = await sql`SELECT count(*)::int AS rows FROM ostrom_shadow.policy_rule`;
    assert.deepEqual(result, { tables: 16, rows: 20 + rules.rows });

    const [decision] = await sql`
      SELECT status, delivery_status, follow_up_goal_id, follow_up_goal_status, evidence_json
      FROM ostrom.decision_read WHERE id = 'decision'
    `;
    assert.deepEqual(decision, {
      status: "retracted", delivery_status: "pending_retry", follow_up_goal_id: "goal",
      follow_up_goal_status: "active", evidence_json: payload,
    });
    await sql`UPDATE ostrom.goal SET completed_at = ${sqliteTime} WHERE id = 'goal'`;
    const [completed] = await sql`SELECT follow_up_goal_status FROM ostrom.decision_read WHERE id = 'decision'`;
    assert.equal(completed.follow_up_goal_status, "completed");
    const outbox = await sql`
      SELECT audit_id, outbox_order::text AS outbox_order FROM ostrom.decision_outbox ORDER BY outbox_order
    `;
    assert.deepEqual([...outbox], [
      { audit_id: "z-approval", outbox_order: "17" },
      { audit_id: "a-retraction", outbox_order: String(bigId) },
    ]);
    const [challengeEvent] = await sql`
      SELECT e.id::text AS id, e.detail_json FROM ostrom.decision_challenge c
      JOIN ostrom.decision_event e ON e.id = c.event_id WHERE c.id = 'retraction'
    `;
    assert.deepEqual(challengeEvent, { id: String(bigId), detail_json: payload });

    const [event] = await sql`
      INSERT INTO ostrom.decision_event (decision_id, kind, actor, detail_json, created_at)
      VALUES ('decision', 'answered', 'owner', '{}', ${sqliteTime}) RETURNING id::text AS id
    `;
    const [audit] = await sql`
      INSERT INTO ostrom.operator_audit_log (occurred_at, actor, action, outcome, detail_json)
      VALUES (${sqliteTime}, 'owner', 'decision_reply', 'intent', '{}') RETURNING id::text AS id
    `;
    await sql`DELETE FROM ostrom.decision_outbox WHERE audit_id = 'z-approval'`;
    const [newOutbox] = await sql`
      INSERT INTO ostrom.decision_outbox (audit_id, client_request_id, wb_msg_id)
      VALUES ('z-approval', 'new-request', 'new-msg') RETURNING outbox_order::text AS id
    `;
    for (const row of [event, newOutbox]) assert.equal(row.id, String(bigId + 1n));
    assert.equal(audit.id, String(bigId + 8n));

    await assert.rejects(sql`UPDATE ostrom.decision SET title = 'changed' WHERE id = 'decision'`, /immutable/);
    await assert.rejects(sql`DELETE FROM ostrom.decision WHERE id = 'decision'`, /cannot be deleted/);
    await assert.rejects(sql`UPDATE ostrom.decision_event SET actor = 'changed'`, /append-only/);
    await assert.rejects(sql`
      INSERT INTO ostrom.decision_event (id, decision_id, kind, actor, detail_json, created_at)
      VALUES (17, 'decision', 'created', 'changed', '{}', ${sqliteTime})
      ON CONFLICT (id) DO UPDATE SET actor = EXCLUDED.actor
    `, /append-only/);
    await assert.rejects(sql`DELETE FROM ostrom.decision_audit`, /append-only/);
    await assert.rejects(sql`UPDATE ostrom.operator_audit_log SET actor = 'changed'`, /append-only/);
    await assert.rejects(sql`TRUNCATE ostrom.operator_audit_log`, /append-only/);
    await assert.rejects(sql`
      INSERT INTO ostrom.operator_audit_log (occurred_at, actor, action, outcome, detail_json)
      VALUES (${sqliteTime}, 'owner', 'decision_resolve', 'succeeded', '{}')
    `, { code: "23514" });
    await assert.rejects(sql`
      UPDATE ostrom.decision_outbox SET delivery_status = 'pending' WHERE audit_id = 'a-retraction'
    `, { code: "23514" });
    await assert.rejects(sql`
      INSERT INTO ostrom.policy_event (id, rule_code, summary, detail_json, created_at, dedupe_key)
      VALUES ('duplicate', 'decision_delivery_failed', 'Fixture', '{}', ${sqliteTime}, 'fixture')
    `, { code: "23505" });
    await sql`DROP SCHEMA ostrom CASCADE`;
    ownsInbox = false;
  });

  await t.test("rolls back the full current-state import when a checkpoint references a missing lane", async () => {
    await sql`UPDATE ostrom_shadow.lane_checkpoints SET lane_id = 'missing' WHERE id = 'checkpoint'`;
    try {
      await assert.rejects(migratePostgresCurrentState(sql), /copying or verifying lane_checkpoints rows/);
      assert.equal(await schemaExists("ostrom"), false);
      const [checkpoint] = await sql`SELECT lane_id FROM ostrom_shadow.lane_checkpoints WHERE id = 'checkpoint'`;
      assert.equal(checkpoint.lane_id, "missing");
    } finally {
      await sql`UPDATE ostrom_shadow.lane_checkpoints SET lane_id = 'lane-id' WHERE id = 'checkpoint'`;
    }
  });

  await t.test("an orphaned T3 cursor rolls back the entire application import", async () => {
    await sql`INSERT INTO ostrom_shadow.t3_cursor (host_id, event_type, cursor, updated_at)
      VALUES ('missing-host', 'thread.run_settled', 'saved', ${sqliteTime})`;
    try {
      await assert.rejects(migratePostgresCurrentState(sql), /copying or verifying t3_cursor rows/);
      assert.equal(await schemaExists("ostrom"), false);
    } finally {
      await sql`DELETE FROM ostrom_shadow.t3_cursor WHERE host_id = 'missing-host'`;
    }
  });

  await t.test("imports all 25 application tables and preserves version, run and checkpoint rows", async () => {
    const result = await migratePostgresCurrentState(sql);
    ownsInbox = true;
    const [rules] = await sql`SELECT count(*)::int AS rows FROM ostrom_shadow.policy_rule`;
    assert.deepEqual(result, { tables: 25, rows: 27 + rules.rows + latestPlatformSchemaVersion });
    const [tableCount] = await sql`
      SELECT count(*)::int AS tables FROM information_schema.tables
      WHERE table_schema = 'ostrom' AND table_type = 'BASE TABLE'
    `;
    assert.equal(tableCount.tables, 26); // Includes the manifest binding.
    assert.deepEqual([...(await sql`SELECT * FROM ostrom.import_source`)],
      [...(await sql`SELECT * FROM ostrom_shadow.import_source`)]);
    const [goalAudit] = await sql`SELECT id::text AS id, lane_id, goal_id, action, caller_thread, detail_json, created_at
      FROM ostrom.goal_audit_log`;
    assert.deepEqual(goalAudit, { id: String(bigId), lane_id: "lane-id", goal_id: "goal", action: "set",
      caller_thread: "fixture-thread", detail_json: payload, created_at: sqliteTime });
    // Failed inserts can consume sequence values. Check the first allocation before testing rejections.
    const [completed] = await sql`INSERT INTO ostrom.goal_audit_log
      (lane_id, goal_id, action, caller_thread, detail_json, created_at)
      VALUES ('lane-id', 'goal', 'complete', 'fixture-thread', '{}', ${sqliteTime})
      RETURNING id::text AS id`;
    assert.equal(completed.id, String(bigId + 14n));
    await assert.rejects(sql`UPDATE ostrom.goal_audit_log SET caller_thread = 'changed'`, /append-only/);
    await assert.rejects(sql`DELETE FROM ostrom.goal_audit_log`, /append-only/);
    await assert.rejects(sql`TRUNCATE ostrom.goal_audit_log`, /append-only/);
    await assert.rejects(sql`INSERT INTO ostrom.goal_audit_log
      (lane_id, goal_id, action, caller_thread, detail_json, created_at)
      VALUES ('lane-id', 'goal', 'set', 'fixture-thread', 'invalid', ${sqliteTime})`, { code: "23514" });
    await assert.rejects(sql`INSERT INTO ostrom.goal_audit_log
      (lane_id, goal_id, action, caller_thread, detail_json, created_at)
      VALUES ('missing-lane', 'goal', 'set', 'fixture-thread', '{}', ${sqliteTime})`, { code: "23503" });
    const versions = await sql`SELECT version::text FROM ostrom.platform_schema_version AS history ORDER BY history.version`;
    const shadowVersions = await sql`SELECT version::text FROM ostrom_shadow.platform_schema_version AS history ORDER BY history.version`;
    assert.deepEqual([...versions], [...shadowVersions]);
    const [preserved] = await sql`
      SELECT (SELECT status FROM ostrom.decision_read WHERE id = 'decision') AS decision_status,
        (SELECT inbox_order::text FROM ostrom.lane_inbox WHERE id = 'a-second') AS inbox_order
    `;
    assert.deepEqual(preserved, { decision_status: "retracted", inbox_order: String(bigId) });

    const runs = await sql`
      SELECT id, agent_id, lane_id, connector_kind, host_id, external_run_ref, status, model, started_at, completed_at,
        failure_count::text AS failure_count, waiting_detail_json, semon_session_uid, updated_at, semon_identity_json
      FROM ostrom.run ORDER BY id
    `;
    assert.deepEqual([...runs], [
      {
        id: "run", agent_id: "agent-id", lane_id: "lane-id", connector_kind: "codex", host_id: "host",
        external_run_ref: "run-ref", status: "completed", model: "fixture-model", started_at: sqliteTime,
        completed_at: sqliteTime, failure_count: String(bigId), waiting_detail_json: payload,
        semon_session_uid: "semon-session", updated_at: sqliteTime, semon_identity_json: semonIdentity,
      },
      {
        id: "run-legacy", agent_id: "agent-id", lane_id: null, connector_kind: "t3", host_id: "host",
        external_run_ref: "legacy-ref", status: "running", model: null, started_at: null, completed_at: null,
        failure_count: "0", waiting_detail_json: "null", semon_session_uid: null, updated_at: sqliteTime,
        semon_identity_json: "null",
      },
    ]);
    await assert.rejects(sql`UPDATE ostrom.run SET waiting_detail_json = 'invalid' WHERE id = 'run'`, { code: "23514" });
    await assert.rejects(sql`UPDATE ostrom.run SET semon_identity_json = 'invalid' WHERE id = 'run'`, { code: "23514" });
    await assert.rejects(sql`UPDATE ostrom.run SET failure_count = -1 WHERE id = 'run'`, { code: "23514" });

    await assert.rejects(sql`UPDATE ostrom.lane_checkpoints SET summary = 'changed'`, /append-only/);
    await assert.rejects(sql`DELETE FROM ostrom.lane_checkpoints`, /append-only/);
    await assert.rejects(sql`TRUNCATE ostrom.lane_checkpoints`, /append-only/);
    await assert.rejects(sql`
      INSERT INTO ostrom.lane_checkpoints (id, lane_id, kind, summary, actor_thread, created_at)
      VALUES ('checkpoint', 'lane-id', 'status', 'replacement', 'thread', ${sqliteTime})
      ON CONFLICT (id) DO UPDATE SET summary = EXCLUDED.summary
    `, /append-only/);
    await assert.rejects(sql`
      INSERT INTO ostrom.lane_checkpoints (id, lane_id, kind, summary, actor_thread, created_at, evidence_json)
      VALUES ('invalid', 'lane-id', 'status', 'invalid', 'thread', ${sqliteTime}, 'invalid')
    `, { code: "23514" });
    await assert.rejects(migratePostgresCurrentState(sql), /schema ostrom already exists/);

    const checkpoints = await sql`SELECT * FROM ostrom.lane_checkpoints ORDER BY id`;
    assert.deepEqual([...checkpoints], [
      {
        id: "checkpoint", lane_id: "lane-id", kind: "shipped", summary: "Shipped", evidence_json: payload,
        ref_id: "fixture:1", actor_thread: "thread", created_at: sqliteTime, owner_line: "Fixture shipped",
      },
      {
        id: "checkpoint-legacy", lane_id: "lane-id", kind: "status", summary: "Legacy status", evidence_json: null,
        ref_id: null, actor_thread: "thread", created_at: sqliteTime, owner_line: null,
      },
    ]);
  });

  await t.test("preserves capability write audit history and continues its append-only identity", async () => {
    const shadowHistory = await sql`
      SELECT id::text AS id, occurred_at, capability_id, capability_name, interface, actor, target_id,
        outcome, error_code, identity_status, identity_key_id, identity_lane_id
      FROM ostrom_shadow.capability_write_audit ORDER BY occurred_at DESC, capability_write_audit.id DESC
    `;
    assert.deepEqual([...shadowHistory], [
      {
        id: String(bigId), occurred_at: sqliteTime, capability_id: "CAP-23",
        capability_name: "checkpoint_add", interface: "http", actor: "fixture", target_id: "checkpoint",
        outcome: "failed", error_code: "fixture-error", identity_status: "verified", identity_key_id: "fixture-key",
        identity_lane_id: "fixture-lane",
      },
      {
        id: "17", occurred_at: sqliteTime, capability_id: "CAP-23",
        capability_name: "checkpoint_add", interface: "cli", actor: "owner", target_id: null,
        outcome: "succeeded", error_code: null, identity_status: null, identity_key_id: null, identity_lane_id: null,
      },
    ]);
    await assert.rejects(sql`UPDATE ostrom.capability_write_audit SET actor = 'changed'`, /append-only/);
    await assert.rejects(sql`DELETE FROM ostrom.capability_write_audit`, /append-only/);
    await assert.rejects(sql`TRUNCATE ostrom.capability_write_audit`, /append-only/);
    await assert.rejects(sql`
      INSERT INTO ostrom.capability_write_audit (id, occurred_at, capability_id, capability_name, interface, actor, outcome)
      VALUES (17, ${sqliteTime}, 'CAP-23', 'checkpoint_add', 'cli', 'changed', 'succeeded')
      ON CONFLICT (id) DO UPDATE SET actor = EXCLUDED.actor
    `, /append-only/);
    const history = await sql`
      SELECT id::text AS id, occurred_at, capability_id, capability_name, interface, actor, target_id,
        outcome, error_code, identity_status, identity_key_id, identity_lane_id
      FROM ostrom.capability_write_audit ORDER BY occurred_at DESC, capability_write_audit.id DESC
    `;
    assert.deepEqual([...history], [...shadowHistory]);

    const [audit] = await sql`
      INSERT INTO ostrom.capability_write_audit (occurred_at, capability_id, capability_name, interface, actor, outcome)
      VALUES (${sqliteTime}, 'CAP-23', 'checkpoint_add', 'http', 'owner', 'succeeded')
      RETURNING id::text AS id
    `;
    assert.equal(audit.id, String(bigId + 12n));
  });

  await t.test("reads PostgreSQL health counters and formats the same metrics as SQLite", async () => {
    const store = PlatformStore.openReadOnlySnapshot(join(directory, "snapshot.sqlite"));
    try {
      const readiness = await readReadiness(sql);
      assert.deepEqual(readiness, { schemaVersion: latestPlatformSchemaVersion, activeRuns: 1, pendingDecisions: 0, openAlerts: 1 });
      assert.deepEqual(readiness, store.readReadiness());
      assert.equal(formatPlatformMetrics(readiness), store.readMetrics());
    } finally {
      store.close();
    }

    await sql`INSERT INTO ostrom.decision (id, authority, category, urgency, title, evidence_json, recommendation,
      options_json, status, requested_by, answer_json, created_at)
      VALUES ('pending', 'owner', 'direction', 'digest', 'Pending', '{}', 'Approve', '[]', 'pending', 'fixture', 'null', ${sqliteTime})`;
    await sql`INSERT INTO ostrom.policy_event (id, rule_code, summary, detail_json, created_at, resolved_at)
      VALUES ('resolved-alert', 'decision_delivery_failed', 'Resolved', '{}', ${sqliteTime}, ${sqliteTime})`;
    await sql`INSERT INTO ostrom.run (id, agent_id, connector_kind, host_id, external_run_ref, status,
      completed_at, failure_count, waiting_detail_json, updated_at)
      VALUES ('finished-live-run', 'agent-id', 't3', 'host', 'finished-live', 'running', ${sqliteTime}, 0, 'null', ${sqliteTime})`;

    await sql`ALTER SCHEMA ostrom_shadow RENAME TO ostrom_shadow_hidden`;
    try {
      assert.deepEqual(await readReadiness(sql), {
        schemaVersion: latestPlatformSchemaVersion, activeRuns: 1, pendingDecisions: 1, openAlerts: 1,
      });
      const state = await readCurrentState(sql, new Date(sqliteTime));
      assert.equal(state.activeRunCount, 1);
      assert.equal(state.currentCheckpointCount, 2);
    } finally {
      await sql`ALTER SCHEMA ostrom_shadow_hidden RENAME TO ostrom_shadow`;
    }
  });

  await t.test("rejects gaps, extra versions and incompatible version columns in application history", async () => {
    const assertInvalidHistory = async () => {
      await assert.rejects(readReadiness(sql), /platform schema is not current/);
      await assert.rejects(readCurrentState(sql), /platform schema is not current/);
    };
    const futureVersion = latestPlatformSchemaVersion + 1;
    await sql`INSERT INTO ostrom.platform_schema_version (version) VALUES (${futureVersion})`;
    try {
      await assertInvalidHistory();
    } finally {
      await sql`DELETE FROM ostrom.platform_schema_version WHERE version = ${futureVersion}`;
    }
    await sql`DELETE FROM ostrom.platform_schema_version WHERE version = 2`;
    try {
      await assertInvalidHistory();
      await sql`INSERT INTO ostrom.platform_schema_version (version) VALUES (0)`;
      await assertInvalidHistory();
    } finally {
      await sql`DELETE FROM ostrom.platform_schema_version WHERE version = 0`;
      await sql`INSERT INTO ostrom.platform_schema_version (version) VALUES (2)`;
    }
    await sql`ALTER TABLE ostrom.platform_schema_version ALTER COLUMN version TYPE integer`;
    try {
      await assertInvalidHistory();
    } finally {
      await sql`ALTER TABLE ostrom.platform_schema_version ALTER COLUMN version TYPE bigint`;
    }
  });

  await t.test("fails closed when application relations or current-state columns are missing", async () => {
    await sql`ALTER TABLE ostrom.lane_checkpoints RENAME COLUMN owner_line TO hidden_owner_line`;
    try {
      await assert.rejects(readReadiness(sql), { code: "42703" });
    } finally {
      await sql`ALTER TABLE ostrom.lane_checkpoints RENAME COLUMN hidden_owner_line TO owner_line`;
    }
    await sql`DROP TABLE ostrom.lane_checkpoints`;
    await assert.rejects(readReadiness(sql), { code: "42P01" });
    await assert.rejects(readCurrentState(sql), { code: "42P01" });
    await sql`DROP TABLE ostrom.platform_schema_version`;
    await assert.rejects(readReadiness(sql), { code: "42P01", message: /platform_schema_version/ });
    await assert.rejects(readCurrentState(sql), { code: "42P01", message: /platform_schema_version/ });
  });
});
