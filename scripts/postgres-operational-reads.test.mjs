import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import postgres from "postgres";

import { apiError, dispatchPlatformRequest, PlatformApiError } from "../src/platform/api.ts";
import { PlatformNotFoundError, PlatformValidationError } from "../src/platform/errors.ts";
import { readOperationalRoute } from "../src/platform/postgres/operational-reads.ts";
import { PlatformStore } from "../src/platform/store.ts";
import { importFixtureSnapshot } from "./postgres-snapshot-fixture.mjs";
import { migratePostgresCurrentState } from "./migrate-postgres-inbox.mjs";

const testDsn = process.env.TEST_DATABASE_URL;
const earlier = "2026-12-21T09:00:00.000Z";
const latest = "2026-12-21T11:00:00.000Z";

function createSnapshot(path) {
  const store = PlatformStore.open(path, { now: () => earlier });
  try {
    for (const id of ["z", "A"]) {
      store.upsertT3HostState({ hostId: id, label: "Host " + id, mcpUrl: "https://fixture.example.test/mcp",
        originNamespace: null, connectionState: id === "z" ? "connected" : "stale",
        ...(id === "A" && { partialCoverage: true, consecutiveFailures: 3, lastError: "Synthetic timeout",
          environmentId: "fixture-env", serverVersion: "fixture", lastReconciledAt: earlier, lastEventAt: latest,
          webUrl: "https://fixture.example.test", tokenExpiresAt: latest }) });
      store.upsertAgent({ id, hostId: id, label: "Agent " + id, role: "worker", connectorKind: "t3",
        externalRef: "fixture-env/" + id, status: "idle", ...(id === "A" && { lastSeenAt: latest,
          delegation: { parentRef: "fixture-env/fixture-thread", awaitedThreadIds: [], waitingFor: "ci" } }) });
    }
    store.createLane({ id: "active-id", slug: "build", name: "Build", priorityRank: 2,
      ownerHost: "fixture-host", ownerEnvId: "fixture-env", ownerThreadId: "fixture-thread", ownerHarness: "codex",
      projectPaths: ["/work/build"], repositories: ["example/build"], silentThresholdHours: 1.5 });
    store.createLane({ id: "paused-id", slug: "a-release", name: "Release", status: "paused", priorityRank: 2,
      parkedReason: "Waiting for review" });
    store.createLane({ id: "archived-id", slug: "history", name: "History", status: "archived", priorityRank: -1 });
    const goal = { laneId: "active-id", metricName: "builds", metricTarget: 2, metricCurrent: 1, metricUnit: "jobs" };
    store.setGoal({ ...goal, statement: "First week", weekStart: "2026-12-14" });
    store.setGoal({ ...goal, statement: "Second week", weekStart: "2026-12-21", weeklyPlan: ["Review", "Ship"] });
    const run = { connectorKind: "t3", hostId: "A", agentId: "A" };
    store.upsertRun({ ...run, id: "A-wait", externalRunRef: "wait", startedAt: earlier, status: "waiting_input",
      failureCount: 2, waitingDetail: { source: "synthetic" } });
    store.upsertRun({ ...run, id: "z-done", externalRunRef: "done", status: "completed", completedAt: latest, laneId: "paused-id" });
  } finally {
    store.close();
  }

  const snapshot = new DatabaseSync(path);
  try {
    const insert = snapshot.prepare(`INSERT INTO lane_checkpoints
      (id, lane_id, kind, summary, owner_line, evidence_json, ref_id, actor_thread, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, 'fixture-thread', ?)`);
    insert.run("a-status", "active-id", "status", "Build ready", null, null, "run:7", latest);
    insert.run("z-shipped", "active-id", "shipped", "Released build", "The build is available.",
      JSON.stringify({ prUrl: "https://github.com/Example/Build/pull/37?source=fixture", checks: [true, null] }), "run:7", latest);
    insert.run("Z-paused", "paused-id", "blocked", "Review pending", null,
      JSON.stringify("https://github.com/Example/Release/pull/41#issuecomment-1"), null, latest);
    insert.run("older", "archived-id", "ack", "Acknowledged", null, null,
      "https://github.com/Example/Build/pull/32", earlier);
    for (let index = 0; index < 50; index++) {
      insert.run(`archive-${String(index).padStart(2, "0")}`, "archived-id", "status", "Archived status",
        null, null, null, earlier);
    }
    snapshot.exec("PRAGMA journal_mode = DELETE");
  } finally {
    snapshot.close();
  }
  chmodSync(path, 0o600);
}

test("PostgreSQL operational reads match the SQLite API", {
  skip: !testDsn && "TEST_DATABASE_URL is required for the disposable PostgreSQL fixture",
}, async (t) => {
  const url = URL.canParse(testDsn) ? new URL(testDsn) : null;
  assert(url && ["postgres:", "postgresql:"].includes(url.protocol) &&
    ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname) &&
    url.pathname === "/ostrom_test" && !url.search && !url.hash,
    "TEST_DATABASE_URL must point to a disposable localhost database named ostrom_test");

  const dir = mkdtempSync(join(tmpdir(), "ostrom-operational-reads-"));
  const path = join(dir, "snapshot.sqlite");
  const sql = postgres(testDsn, { max: 1, connect_timeout: 5, onnotice: () => {} });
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
  createSnapshot(path);
  await importFixtureSnapshot(sql, path);
  shadowCreated = true;
  await migratePostgresCurrentState(sql);
  ostromCreated = true;
  sqlite = PlatformStore.open(path);

  const lanes = "/v1/lanes";
  const checkpoints = "/v1/checkpoints";
  const sqliteRead = (route, query) => dispatchPlatformRequest(sqlite, "GET", `${route}?${query}`, async () => {
    assert.fail("GET should not read a body");
  });
  const pgRead = (route, query) => readOperationalRoute(sql, route, new URLSearchParams(query));
  const compare = async (route, query = "") => {
    const expected = await sqliteRead(route, query);
    assert.equal(expected.status, 200);
    const actual = await pgRead(route, query);
    assert.deepEqual(actual, expected.body, `${route}?${query}`);
    return actual;
  };
  const reject = async (route, query, errorClass, status) => {
    let expected;
    await assert.rejects(sqliteRead(route, query), (error) => {
      expected = apiError(error);
      assert.equal(expected.status, status);
      return true;
    });
    await assert.rejects(pgRead(route, query), (error) => {
      assert.ok(error instanceof errorClass);
      const actual = apiError(error);
      assert.equal(actual.status, status);
      assert.deepEqual(actual.payload(), expected.payload(), `${route}?${query}`);
      return true;
    });
  };

  await t.test("lists every lane status by rank and slug, with the SQLite limit contract", async () => {
    assert.deepEqual((await compare(lanes)).map(({ slug }) => slug), ["history", "a-release", "build"]);
    assert.deepEqual((await compare(lanes, "limit=02&limit=1&status=active")).map(({ slug }) => slug), ["history", "a-release"]);
    await compare(lanes, "limit=200");
    for (const query of ["limit=", "limit=0", "limit=201", "limit=1.5", "limit=9007199254740992"]) {
      await reject(lanes, query, PlatformValidationError, 400);
    }
  });

  await t.test("lane lookup, latest goal and goal lists preserve the SQLite shapes", async () => {
    const lane = await compare("/v1/lanes/%62uild");
    assert.deepEqual(lane.goal.weeklyPlan, ["Review", "Ship"]);
    assert.equal((await compare("/v1/lanes/history")).goal, null);
    assert.equal((await compare("/v1/goals")).length, 2);
    assert.deepEqual((await compare("/v1/goals", "lane=build"))[0], lane.goal);
    assert.deepEqual(await compare("/v1/goals", "lane=history"), []);
    await reject("/v1/lanes/unknown", "", PlatformNotFoundError, 404);
    await reject("/v1/lanes/a%2Fb", "", PlatformValidationError, 400);
    await reject("/v1/goals", "lane=unknown", PlatformNotFoundError, 404);
  });

  await t.test("run history preserves delegated lane resolution, active filters and page order", async () => {
    const runs = "/v1/runs";
    const rows = await compare(runs);
    assert.deepEqual(rows.map(row => row.id), ["A-wait", "z-done"]);
    assert.deepEqual(await compare(runs, "active=true&lane=build"), [rows[0]]);
    assert.deepEqual(await compare(runs, "active=false&lane=a-release"), [rows[1]]);
    assert.deepEqual(await compare(runs, "limit=1"), [rows[1]]);
    assert.deepEqual(await compare(runs, "lane=history"), []);
    await reject(runs, "lane=unknown", PlatformNotFoundError, 404);
    for (const query of ["active=1", "active=", "limit=0", "limit=201", "lane=%00"]) {
      await reject(runs, query, PlatformValidationError, 400);
    }
  });

  await t.test("host and agent records match SQLite ordering, optional values, delegation and limits", async () => {
    for (const route of ["/v1/hosts", "/v1/agents"]) {
      const rows = await compare(route);
      assert(rows.length >= 2);
      assert.deepEqual(await compare(route, "limit=01&limit=2"), rows.slice(0, 1));
      await compare(route, "limit=200");
      for (const query of ["limit=", "limit=0", "limit=201", "limit=1.5", "limit=9007199254740992"]) {
        await reject(route, query, PlatformValidationError, 400);
      }
    }
  });

  await t.test("filters history by lane, kind, inclusive time and exact reference", async () => {
    const recent = await compare(checkpoints);
    assert.equal(recent.length, 50);
    assert.deepEqual(recent.slice(0, 3).map(({ id }) => id), ["z-shipped", "a-status", "Z-paused"]);
    assert.equal(Object.hasOwn(recent[0], "pullRequestUrl"), false);
    assert.equal((await compare(checkpoints, "limit=200")).length, 54);
    for (const query of [
      "lane=history&kind=ack", "lane=a-release", "kind=shipped", "since=2026-12-21T12:00:00%2B01:00", "ref=run%3A7",
      "lane=build&kind=shipped&since=2026-12-21T12:00:00%2B01:00&ref=run%3A7&limit=01", "kind=status&limit=1&limit=2",
      "ref=https%3A%2F%2Fgithub.com%2FExample%2FBuild%2Fpull%2F32", "ref=run%3A7%20", "ref=RUN%3A7",
      "ref=%27%20OR%201%3D1%20--", "ref=%00unmatched", "lane=missing", "lane=BUILD",
    ]) {
      await compare(checkpoints, query);
    }
  });

  await t.test("looks up IDs before list validation and derives the pull request URL", async () => {
    const shipped = await compare(checkpoints, "id=z-shipped&lane=build&limit=bad&kind=bad&since=bad&ref=");
    assert.equal(shipped.pullRequestUrl, "https://github.com/example/build/pull/37");
    assert.equal((await compare(checkpoints, "id=Z-paused")).pullRequestUrl, "https://github.com/example/release/pull/41");
    assert.equal((await compare(checkpoints, "id=older")).pullRequestUrl, "https://github.com/example/build/pull/32");
    assert.equal((await compare(checkpoints, "id=a-status")).pullRequestUrl, null);
    for (const query of ["id=missing&limit=bad", "id=z-shipped&lane=", "id=z-shipped&lane=../build", "id=z-shipped&lane=history"]) {
      await reject(checkpoints, query, PlatformNotFoundError, 404);
    }
    for (const query of ["id=", "id=..%2Fz-shipped", "lane=", "lane=..%2Fbuild", "kind=invalid", "since=2026-02-30T09:00:00Z",
      "ref=", "ref=%20", "limit=0&lane=", "limit=201", "limit=-1", "limit=9007199254740992"]) {
      await reject(checkpoints, query, PlatformValidationError, 400);
    }
    await reject("/v1/unknown", "", PlatformApiError, 404);
  });
});
