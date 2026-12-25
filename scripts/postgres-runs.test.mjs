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
import { applyHeldT3Snapshot, readHeldT3Work } from "../src/platform/postgres/t3.ts";
import { t3AgentId, PlatformNotFoundError, PlatformStore, PlatformValidationError } from "../src/platform/store.ts";
import { importFixtureSnapshot } from "./postgres-snapshot-fixture.mjs";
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
  const host = { hostId: "observed", environmentId: "fixture-env" };
  const threadId = "manager";
  const agentId = t3AgentId(host.hostId, host.environmentId, threadId);
  const seed = openSqlite();
  const imported = { ...run, id: "imported-run", externalRunRef: "imported-external" };
  let lane;
  try {
    seed.upsertT3HostState({ ...host, label: "Fixture", originNamespace: null,
      mcpUrl: "https://fixture.example/mcp", connectionState: "connected", partialCoverage: true,
      lastReconciledAt: clock });
    seed.setT3Cursor(host.hostId, "thread.run_settled", "saved-position");
    seed.recordT3PrWake({ hostId: host.hostId, threadId, prHost: "forge.example", repository: "org/repo",
      number: 7, outcome: "check", summary: "Synthetic watch", occurredAt: clock, watchEnded: false });
    const owner = { ownerHost: host.hostId, ownerEnvId: host.environmentId };
    seed.createLane({ ...owner, slug: "manager", name: "Manager", ownerThreadId: threadId });
    seed.createLane({ ...owner, slug: "parked", name: "Parked", ownerThreadId: "parked", status: "paused" });
    seed.createLane({ ...owner, slug: "other", name: "Other", ownerThreadId: "other", ownerEnvId: "elsewhere" });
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
  await importFixtureSnapshot(sql, path);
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
    const [visible] = (await readCurrentState(sql, new Date(clock))).lanes.find((item) => item.lane.id === lane.id).activeRuns;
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
    assert.equal(actual.entityCoverage.runEvent.observedCount, 0);
    const [visible] = actual.lanes.find((item) => item.lane.id === lane.id).activeRuns;
    assert.deepEqual([visible.id, visible.laneId, visible.semonSessionUid, visible.failureCount],
      [run.id, lane.id, "uid-manual", 3]);
  } finally {
    await restarted.end({ timeout: 5 });
  }

  await t.test("current state ignores added run history and updates when a live run settles", async () => {
    const now = new Date(clock);
    const baseline = readCurrentStateAudit(sqlite, now);
    assert.equal(baseline.activeRunCount, 1);
    assert.deepEqual(await readCurrentState(sql, now), baseline);

    await upsert({ ...run, id: "historical-run", externalRunRef: "historical-external", status: "completed",
      completedAt: iso() });
    assert.deepEqual(readCurrentStateAudit(sqlite, now), baseline);
    assert.deepEqual(await readCurrentState(sql, now), baseline);

    await upsert({ ...run, status: "completed", completedAt: clock });
    const settled = readCurrentStateAudit(sqlite, now);
    assert.notEqual(settled.revision, baseline.revision);
    assert.equal(settled.activeRunCount, 0);
    assert.deepEqual(await readCurrentState(sql, now), settled);
  });

  await t.test("held observations resume the exact open work and never replay watches or cursors", async () => {
    const { hostId, environmentId } = host;
    const agent = { id: agentId, hostId, connectorKind: "t3", externalRef: environmentId + "/" + threadId,
      role: "manager", label: "Manager", status: "waiting", lastSeenAt: iso(),
      delegation: { parentRef: null, awaitedThreadIds: [], waitingFor: "input" } };
    const observed = { id: JSON.stringify([agentId, "live"]), agentId, hostId, connectorKind: "t3",
      externalRunRef: "live", status: "waiting_input", startedAt: iso() };
    const wait = { hostId, threadId, requestId: "question", kind: "user_input", occurredAt: iso(),
      questions: [{ question: "Example?" }] };
    const snapshot = { threadId, agent, runs: [observed], waits: [wait] };
    const readHost = async () => (await sql`SELECT last_reconciled_at, partial_coverage::int AS partial
      FROM ostrom.t3_host_state WHERE host_id = ${hostId}`)[0];
    const savedState = async () => (await sql`SELECT
      (SELECT row_to_json(p)::text FROM ostrom.t3_thread_pr p) AS watch,
      (SELECT row_to_json(c)::text FROM ostrom.t3_cursor c) AS position`)[0];
    const before = await savedState();
    assert.match(before.watch, /"watching":1/);
    assert.match(before.position, /saved-position/);
    assert.deepEqual(await readHeldT3Work(sql, host), { open: new Map(), roster: new Set([threadId]) });
    await assert.rejects(readHeldT3Work(sql, { ...host, environmentId: "other" }), /Unknown T3 host/);

    tick();
    await assert.rejects(applyHeldT3Snapshot(sql, { ...host, environmentId: "other" }, [snapshot], clock),
      /unknown host binding/);
    await assert.rejects(applyHeldT3Snapshot(sql, host, [{ ...snapshot, waits: [{ ...wait, hostId: "other" }] }], clock),
      /wait identity/);
    assert.deepEqual(await readHost(), { last_reconciled_at: iso(), partial: 1 });
    assert.deepEqual(await readCurrentState(sql, new Date(clock)), readCurrentStateAudit(sqlite, new Date(clock)));
    assert.equal((await sql`SELECT count(*)::int AS n FROM ostrom.run WHERE agent_id = ${agentId}`)[0].n, 0);
    await assert.rejects(applyHeldT3Snapshot(sql, host, [snapshot], clock, [threadId]), /Duplicate T3 thread/);
    await assert.rejects(applyHeldT3Snapshot(sql, host, [{ ...snapshot, prs: [] }], clock), /watch data/);
    await assert.rejects(applyHeldT3Snapshot(sql, host, [{ ...snapshot, runs: [{ ...observed, status: "failed" }] }], clock),
      /unobserved T3 outcome/);

    await applyHeldT3Snapshot(sql, host, [snapshot], clock);
    sqlite.applyT3ThreadBatch([snapshot], clock);
    assert.deepEqual(await readCurrentState(sql, new Date(clock)), readCurrentStateAudit(sqlite, new Date(clock)));
    const reopened = connect();
    try {
      assert.deepEqual((await readHeldT3Work(reopened, host)).open, new Map([[threadId, new Set(["live"])]]));
      tick();
      await applyHeldT3Snapshot(reopened, host, [{ ...snapshot, runs: [], retainedRunId: observed.id }], clock);
      assert.deepEqual((await readHeldT3Work(reopened, host)).open.get(threadId), new Set(["live"]));
      const previous = clock;
      tick();
      const settled = { threadId, agent: { ...agent, status: "idle", delegation: null, lastSeenAt: previous },
        runs: [{ ...observed, status: "completed", completedAt: previous }], waits: [] };
      await applyHeldT3Snapshot(reopened, host, [settled], clock);
      sqlite.applyT3ThreadBatch([settled], clock);
      assert.deepEqual(await readCurrentState(sql, new Date(clock)), readCurrentStateAudit(sqlite, new Date(clock)));
      await assert.rejects(applyHeldT3Snapshot(sql, host, [snapshot], previous), /Stale T3 snapshot/);
      assert.equal((await readHeldT3Work(sql, host)).open.size, 0);
      assert.deepEqual(await readHost(), { last_reconciled_at: clock, partial: 1 });
      assert.deepEqual((await sql`SELECT occurred_at, resolved_at, resolution FROM ostrom.t3_pending_wait`)[0],
        { occurred_at: iso(), resolved_at: clock, resolution: "reconciled" });

      tick();
      const next = { ...observed, id: JSON.stringify([agentId, "next"]), externalRunRef: "next" };
      await applyHeldT3Snapshot(sql, host, [{ ...snapshot, runs: [next] }], clock);
      tick();
      await applyHeldT3Snapshot(sql, host, [], clock, [threadId]);
      assert.equal((await readHeldT3Work(sql, host)).open.size, 0);
      assert.deepEqual((await sql`SELECT status, last_seen_at FROM ostrom.agent WHERE id = ${agentId}`)[0],
        { status: "unknown", last_seen_at: iso() });
      assert.equal((await sql`SELECT status FROM ostrom.run WHERE id = ${next.id}`)[0].status, "interrupted");
      assert.deepEqual(await savedState(), before);
    } finally {
      await reopened.end({ timeout: 5 });
    }
  });
});
