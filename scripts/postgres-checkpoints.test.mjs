import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import postgres from "postgres";

import { PlatformForbiddenError, PlatformNotFoundError, PlatformValidationError } from "../src/platform/errors.ts";
import { addCheckpointAsOwner } from "../src/platform/postgres/checkpoints.ts";
import { readCurrentState } from "../src/platform/postgres/current-state.ts";
import { PlatformStore } from "../src/platform/store.ts";
import { importPostgresShadow } from "./import-postgres-shadow.mjs";
import { migratePostgresCurrentState } from "./migrate-postgres-inbox.mjs";

const testDsn = process.env.TEST_DATABASE_URL;
const before = "2026-12-21T09:00:00.000Z";
const now = "2026-12-21T11:00:00.000Z";
const asOf = new Date("2026-12-21T12:00:00.000Z");
const status = { kind: "status", summary: "Synthetic status" };
const host = "fixture-host";
const thread = "shared-thread";
const registeredEnv = "registered-env";
const rosterEnv = "roster-env";

function createSnapshot(path) {
  const store = PlatformStore.open(path, { now: () => before });
  let older;
  try {
    const active = store.createLane({ id: "active", slug: "active", name: "Active fixture",
      ownerHost: host, ownerEnvId: rosterEnv, ownerThreadId: thread });
    // Ownership for checkpoints comes from the registered agent, even when the roster fields differ.
    store.upsertAgent({ id: active.ownerAgentId, laneId: active.id, role: "manager", connectorKind: "t3",
      hostId: host, externalRef: `${registeredEnv}/${thread}`, label: "Active owner", status: "idle" });
    store.createLane({ id: "paused", slug: "paused", name: "Paused fixture", status: "paused",
      ownerHost: host, ownerEnvId: "paused-env", ownerThreadId: thread });
    const legacy = store.upsertAgent({ id: "legacy-owner", role: "manager", connectorKind: "t3",
      hostId: host, externalRef: "legacy-thread", label: "Legacy owner", status: "idle" });
    store.createLane({ id: "legacy", slug: "legacy", name: "Legacy fixture", status: "paused", ownerAgentId: legacy.id });
    store.createLane({ id: "unowned", slug: "unowned", name: "Unowned fixture" });
    older = store.addCheckpointAsOwner(`${registeredEnv}/${thread}`, { ...status, summary: "Earlier status" });
  } finally {
    store.close();
  }

  const snapshot = new DatabaseSync(path);
  try {
    snapshot.exec("PRAGMA journal_mode = DELETE");
  } finally {
    snapshot.close();
  }
  chmodSync(path, 0o600);
  return older;
}

test("PostgreSQL checkpoint writes match SQLite ownership and project current state", {
  skip: !testDsn && "TEST_DATABASE_URL is required for the disposable PostgreSQL fixture",
}, async (t) => {
  const url = URL.canParse(testDsn) ? new URL(testDsn) : null;
  assert(url && ["postgres:", "postgresql:"].includes(url.protocol) &&
    ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname) &&
    url.pathname === "/ostrom_test" && !url.search && !url.hash,
    "TEST_DATABASE_URL must point to a disposable localhost database named ostrom_test");

  const dir = mkdtempSync(join(tmpdir(), "ostrom-checkpoints-"));
  const path = join(dir, "snapshot.sqlite");
  const sql = postgres(testDsn, { max: 1, connect_timeout: 5, onnotice: () => {} });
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
  const older = createSnapshot(path);
  await importPostgresShadow(sql, path);
  shadowCreated = true;
  await migratePostgresCurrentState(sql);
  ostromCreated = true;

  const write = (caller = thread, input = {}) => addCheckpointAsOwner(sql, caller, { ...status, ...input }, now);
  const history = async () => [...await sql`SELECT id, lane_id, summary, actor_thread, created_at
    FROM ostrom.lane_checkpoints ORDER BY created_at, id`];

  await t.test("writes are visible in current state while older and paused checkpoints stay in history", async () => {
    const initial = await readCurrentState(sql, asOf);
    assert.deepEqual(initial.lanes.find(({ lane }) => lane.slug === "active").checkpoints, [older]);

    const evidence = { re: "fixture-reference", detail: { passed: true } };
    const latest = await addCheckpointAsOwner(sql, thread, {
      ...status, callerEnvironment: registeredEnv, summary: " Latest status ",
      ownerLine: " Ostrom shows current checkpoints. ", evidence, refId: " fixture-reference ",
    }, "2026-12-21T12:00:00+01:00");
    assert.match(latest.id, /^chk_[0-9a-f]{12}$/);
    assert.deepEqual(latest, {
      id: latest.id, laneId: "active", laneSlug: "active", laneName: "Active fixture", kind: "status",
      summary: "Latest status", ownerLine: "Ostrom shows current checkpoints.", evidence, refId: "fixture-reference",
      actorThread: thread, createdAt: now,
    });

    const paused = await write(thread, { laneSlug: "paused", summary: "Paused status" });
    assert.equal(paused.laneId, "paused");
    const qualified = await write(`paused-env/${thread}`);
    assert.equal(qualified.laneId, "paused");
    assert.equal(qualified.actorThread, `paused-env/${thread}`);
    const legacy = await write("legacy-thread", { summary: "Legacy status" });
    assert.equal(legacy.laneId, "legacy");
    assert.deepEqual(await history(), [older, ...[latest, paused, qualified, legacy].sort((a, b) => a.id.localeCompare(b.id))]
      .map(({ id, laneId, summary, actorThread, createdAt }) => ({
        id, lane_id: laneId, summary, actor_thread: actorThread, created_at: createdAt,
      })));

    const current = await readCurrentState(sql, asOf);
    assert.equal(current.currentCheckpointCount, 1);
    assert.deepEqual(current.lanes.flatMap(({ checkpoints }) => checkpoints), [latest]);
  });

  await t.test("rejects wrong owners and environments, ambiguous bare threads, and unowned lanes", async () => {
    const previous = await history();
    await assert.rejects(write(`paused-env/${thread}`, { laneSlug: "active" }), {
      message: "callerThread does not match the owner of lane active",
    });
    await assert.rejects(write(thread, { laneSlug: "active", callerEnvironment: rosterEnv }), PlatformForbiddenError);
    await assert.rejects(write(`${registeredEnv}/${thread}`, { callerEnvironment: rosterEnv }), {
      message: "callerThread does not match the caller environment",
    });
    await assert.rejects(write("legacy-thread", { callerEnvironment: registeredEnv }), PlatformForbiddenError);
    await assert.rejects(write(), {
      message: "caller thread must identify exactly one owned lane",
    });
    await assert.rejects(write("unknown-thread"), PlatformForbiddenError);
    await assert.rejects(write(thread, { laneSlug: "unowned" }), {
      message: "lane unowned has no registered owner agent",
    });
    await assert.rejects(write(thread, { laneSlug: "missing" }), PlatformNotFoundError);
    assert.deepEqual(await history(), previous);
  });

  await t.test("validates sender, slug, checkpoint fields, and timestamp before writing", async () => {
    const previous = await history();
    const caller = `${registeredEnv}/${thread}`;
    await assert.rejects(write(` ${caller}`), PlatformValidationError);
    await assert.rejects(write(`${registeredEnv}/thread:delegated-task:fixture`), PlatformForbiddenError);
    for (const invalid of [
      { laneSlug: "../active" }, { kind: "unknown" }, { kind: "shipped" }, { kind: "eta" },
      { summary: " " }, { summary: "Ready\n-- WB_MSG" }, { refId: "invalid reference" }, { evidence: [] },
    ]) {
      await assert.rejects(write(caller, invalid), PlatformValidationError);
    }
    await assert.rejects(addCheckpointAsOwner(sql, caller, status, "invalid"), PlatformValidationError);
    assert.deepEqual(await history(), previous);
  });
});
