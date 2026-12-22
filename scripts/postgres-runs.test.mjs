import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import postgres from "postgres";

import { readCurrentStateAudit } from "../src/platform/current-state.ts";
import { readCurrentState } from "../src/platform/postgres/current-state.ts";
import { linkRunSemonSession, upsertRun } from "../src/platform/postgres/runs.ts";
import { PlatformNotFoundError, PlatformStore, PlatformValidationError } from "../src/platform/store.ts";
import { importPostgresShadow } from "./import-postgres-shadow.mjs";
import { migratePostgresCurrentState } from "./migrate-postgres-inbox.mjs";

const testDsn = process.env.TEST_DATABASE_URL;
const start = Date.parse("2026-12-21T12:00:00.000Z");
const iso = (offset = 0) => new Date(start + offset).toISOString();
const firstIdentity = { originNamespace: "fixture-origin", nativeHarness: "codex", nativeSessionId: "native-one" };
const secondIdentity = { ...firstIdentity, nativeSessionId: "native-two" };
const run = { id: "fixture-run", agentId: "fixture-agent", connectorKind: "t3", hostId: "fixture-host",
  externalRunRef: "fixture-external", status: "running" };

test("PostgreSQL run writes match SQLite and survive reconnect", {
  skip: !testDsn && "TEST_DATABASE_URL is required for the disposable PostgreSQL fixture",
}, async (t) => {
  const url = URL.canParse(testDsn) ? new URL(testDsn) : null;
  assert(url && ["postgres:", "postgresql:"].includes(url.protocol) &&
    ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname) &&
    url.pathname === "/ostrom_test" && !url.search && !url.hash,
    "TEST_DATABASE_URL must point to a disposable localhost database named ostrom_test");

  const dir = mkdtempSync(join(tmpdir(), "ostrom-runs-"));
  const path = join(dir, "snapshot.sqlite");
  const connect = () => postgres(testDsn, { max: 1, connect_timeout: 5, onnotice: () => {} });
  const sql = connect();
  let sqlite;
  let shadowCreated = false;
  let ostromCreated = false;
  t.after(async () => {
    try {
      try {
        if (ostromCreated) await sql`DROP SCHEMA ostrom CASCADE`;
      } finally {
        if (shadowCreated) await sql`DROP SCHEMA ostrom_shadow CASCADE`;
      }
    } finally {
      try {
        await sql.end({ timeout: 5 });
      } finally {
        sqlite?.close();
        rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  const [database] = await sql`SELECT current_database() AS name,
    current_setting('server_version_num')::int / 10000 AS version,
    to_regnamespace('ostrom_shadow') IS NULL AND to_regnamespace('ostrom') IS NULL AS schemas_absent`;
  assert.equal(database.name, "ostrom_test");
  assert.equal(database.version, 16);
  assert.equal(database.schemas_absent, true, "A test schema already exists");

  let clock = iso();
  const openSqlite = () => PlatformStore.open(path, { now: () => clock });
  const seed = openSqlite();
  const imported = { ...run, id: "imported-run", externalRunRef: "imported-external" };
  let lane;
  try {
    lane = seed.createLane({ slug: "fixture", name: "Run fixtures" });
    seed.upsertAgent({ id: run.agentId, laneId: lane.id, role: "worker", connectorKind: run.connectorKind,
      hostId: run.hostId, externalRef: "fixture-agent-ref", label: "Fixture worker", status: "active" });
    seed.upsertRun({ ...imported, semonIdentity: firstIdentity, semonSessionUid: "uid-imported", startedAt: iso() });
  } finally {
    seed.close();
  }
  const snapshot = new DatabaseSync(path);
  try {
    snapshot.exec("PRAGMA journal_mode = DELETE");
  } finally {
    snapshot.close();
  }
  chmodSync(path, 0o600);
  await importPostgresShadow(sql, path);
  shadowCreated = true;
  await migratePostgresCurrentState(sql);
  ostromCreated = true;
  sqlite = openSqlite();

  const tick = () => { clock = new Date(Date.parse(clock) + 1_000).toISOString(); };
  const upsert = async (input) => {
    tick();
    const expected = sqlite.upsertRun(input);
    const actual = await upsertRun(sql, input, clock);
    assert.deepEqual(actual, expected);
    return actual;
  };
  const link = async (id, uid, ...identity) => {
    tick();
    const expected = sqlite.linkRunSemonSession(id, uid, ...identity);
    const actual = await linkRunSemonSession(sql, id, uid, clock, ...identity);
    assert.deepEqual(actual, expected);
    return actual;
  };

  await t.test("creates, updates and completes runs with SQLite field semantics", async () => {
    const inserted = await upsert({ ...run, laneId: lane.id, model: "fixture-model", startedAt: clock,
      waitingDetail: { source: "synthetic", reasons: ["input", null] }, failureCount: Number.MAX_SAFE_INTEGER,
      semonSessionUid: "uid-one", semonIdentity: firstIdentity });
    assert.equal(inserted.failureCount, Number.MAX_SAFE_INTEGER);

    const waiting = await upsert({ ...run, status: "waiting_input" });
    assert.deepEqual([waiting.laneId, waiting.model, waiting.startedAt, waiting.waitingDetail, waiting.failureCount],
      [null, null, null, null, 0]);
    assert.equal(waiting.semonSessionUid, "uid-one");
    assert.deepEqual(waiting.semonIdentity, firstIdentity);
    assert.equal((await upsert({ ...run, semonIdentity: firstIdentity })).semonSessionUid, "uid-one");
    const unlinked = await upsert({ ...run, semonSessionUid: null });
    assert.equal(unlinked.semonSessionUid, null);
    assert.deepEqual(unlinked.semonIdentity, firstIdentity);
    assert.equal((await link(run.id, "uid-restored", firstIdentity)).semonSessionUid, "uid-restored");
    const cleared = await upsert({ ...run, semonIdentity: null });
    assert.deepEqual([cleared.semonSessionUid, cleared.semonIdentity], [null, null]);

    const completed = await upsert({ ...imported, status: "completed", startedAt: iso(), completedAt: clock });
    assert.equal(completed.semonSessionUid, "uid-imported");
    assert.deepEqual(completed.semonIdentity, firstIdentity);
  });

  await t.test("clears implicit links when connector, host or external reference changes", async () => {
    for (const change of [{ connectorKind: "codex" }, { hostId: "other-host" }, { externalRunRef: "other-run" }]) {
      await upsert({ ...run, semonIdentity: firstIdentity, semonSessionUid: "uid-original" });
      const moved = await upsert({ ...run, ...change });
      assert.deepEqual([moved.semonIdentity, moved.semonSessionUid], [null, null]);
      const explicit = await upsert({ ...run, semonIdentity: secondIdentity, semonSessionUid: "uid-explicit" });
      assert.deepEqual([explicit.semonIdentity, explicit.semonSessionUid], [secondIdentity, "uid-explicit"]);
    }
  });

  await t.test("rejects a delayed link after the identity changes or the session is already linked", async () => {
    const before = await upsert({ ...run, semonIdentity: firstIdentity, semonSessionUid: "uid-old" });
    const changed = await upsert({ ...run, semonIdentity: secondIdentity, failureCount: 3 });
    assert.equal(changed.semonSessionUid, null);
    assert.equal(await link(run.id, "uid-delayed", before.semonIdentity), null);
    const linked = await link(run.id, "uid-current", changed.semonIdentity);
    assert.equal(linked.semonSessionUid, "uid-current");
    assert.equal(await link(run.id, "uid-delayed", changed.semonIdentity), null);
    const [visible] = (await readCurrentState(sql, new Date(clock))).lanes[0].activeRuns;
    assert.deepEqual(visible, { ...linked, laneId: lane.id });
    assert.equal((await link(run.id, "uid-manual")).semonSessionUid, "uid-manual");
    assert.equal(await link("missing-run", "uid-current", changed.semonIdentity), null);
  });

  await t.test("rejects invalid inputs without changing stored runs", async () => {
    const before = await readCurrentState(sql, new Date(clock));
    for (const invalid of [{ id: " " }, { connectorKind: "unknown" }, { status: "unknown" }, { model: 42 },
      { failureCount: null }, { failureCount: -1 }, { failureCount: 1.5 }, { failureCount: Number.MAX_SAFE_INTEGER + 1 },
      { laneId: " " }, { laneId: "missing-lane" }, { waitingDetail: { invalid: Infinity } },
      { semonSessionUid: " " }, { semonIdentity: { ...firstIdentity, nativeSessionId: "invalid id" } }]) {
      const input = { ...run, ...invalid };
      const check = (error) => {
        assert(error instanceof PlatformValidationError);
        assert.throws(() => sqlite.upsertRun(input), { name: error.name, message: error.message });
        return true;
      };
      await assert.rejects(upsertRun(sql, input, clock), check);
    }
    for (const [id, uid, error] of [["..", "uid", PlatformValidationError], [run.id, "invalid uid", PlatformValidationError],
      ["missing-run", "uid", PlatformNotFoundError]]) {
      assert.throws(() => sqlite.linkRunSemonSession(id, uid), error);
      await assert.rejects(linkRunSemonSession(sql, id, uid, clock), error);
    }
    const missingAgent = { ...run, agentId: "missing-agent" };
    assert.throws(() => sqlite.upsertRun(missingAgent), /FOREIGN KEY constraint failed/);
    await assert.rejects(upsertRun(sql, missingAgent, clock), { code: "23503" });
    assert.deepEqual(await readCurrentState(sql, new Date(clock)), before);
  });

  const restarted = connect();
  try {
    const now = new Date(clock);
    const actual = await readCurrentState(restarted, now);
    assert.deepEqual(actual, readCurrentStateAudit(sqlite, now));
    assert.equal(actual.activeRunCount, 1);
    assert.equal(actual.entityCoverage.runEvent.observedCount, 2);
    const [visible] = actual.lanes[0].activeRuns;
    assert.deepEqual([visible.id, visible.laneId, visible.semonSessionUid, visible.failureCount],
      [run.id, lane.id, "uid-manual", 3]);
  } finally {
    await restarted.end({ timeout: 5 });
  }
});
