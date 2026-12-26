import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";

import { readSemonFreshness } from "./freshness.ts";
import { dryRunSemonAnalytics, parseSemonAnalytics, parseSemonSpendV2, readSemonAnalytics, SemonApiUpstreamError, SemonApiValidationError, SemonSyncConfigError,
  syncSemonAnalytics } from "./semon-api.ts";
import { interactionCount, semonCheckpointsFixture, semonCommunicationFixture, semonCompletenessFixture, semonFixtureTime, semonFixtureToken,
  semonFixtureUrl, semonOwnerFixture, semonPilotFixture, semonSpendFixture, semonSpendV2Fixture, semonSpendCacheCohortFixture,
  semonSpendCacheEstimateFixture, semonSpendWindowFixture, semonTasksFixture,
  semonTasksV2Fixture } from "./semon-api.fixture.ts";
import { semonDigestCost } from "./spend-digest-cost.fixture.ts";
import { PlatformStore, t3AgentId } from "./store.ts";

function fixture(t: TestContext) {
  const directory = mkdtempSync(join(tmpdir(), "ostrom-semon-"));
  const store = PlatformStore.open(":memory:", { now: () => semonFixtureTime });
  const { token, tokenFile } = semonFixtureToken(directory);
  t.after(() => {
    store.close();
    rmSync(directory, { recursive: true, force: true });
  });
  return { store, token, options: { baseUrl: semonFixtureUrl, tokenFile } };
}

test("validates all seven pinned analytics schemas and accepts upstream nulls and UTC precision", () => {
  const spend = parseSemonAnalytics("spend", semonSpendFixture());
  assert.equal(spend.totals["24h"].exact_usd, 16);
  assert.equal(spend.completeness?.sources.kiro.last_ingest_utc, null);
  const { completeness: _completeness, ...oldSpend } = semonSpendFixture();
  assert.equal(parseSemonAnalytics("spend", oldSpend).completeness, undefined);

  const complete = parseSemonAnalytics("completeness", semonCompletenessFixture());
  assert.equal(complete.sources.codex.lag_minutes, 5);
  const pilot = parseSemonAnalytics("pilot-attempts", semonPilotFixture("2026-12-04T12:00:00.123456789Z"));
  assert.equal(pilot.asiSnapshot, null);
  assert.equal(pilot.attempts[0]?.activeDurationMs, 45_000);
  assert.equal(pilot.unjoined[0]?.tsUtc, null);
  const owner = parseSemonAnalytics("owner-interactions", semonOwnerFixture());
  assert.equal(owner.hosts[0]?.days[1]?.typedMessages, 3);
  assert.equal(owner.hosts[0]?.hours[0]?.hourUtc, "2026-12-04T12");
  const tasks = semonTasksFixture();
  assert.deepEqual(parseSemonAnalytics("tasks", tasks), tasks);
  const communication = semonCommunicationFixture();
  assert.deepEqual(parseSemonAnalytics("communication", communication), communication);
  const checkpoints = semonCheckpointsFixture();
  assert.deepEqual(parseSemonAnalytics("checkpoints", checkpoints), checkpoints);
  assert.equal(parseSemonAnalytics("checkpoints", { ...checkpoints, storeUpdatedAt: null }).storeUpdatedAt, null);
});

test("validates live spend v2 while preserving historical v1 snapshots", async (t) => {
  const { store, options } = fixture(t);
  const raw = semonSpendV2Fixture(semonFixtureTime, { granularity: "hour", tz: "Asia/Shanghai" });
  const report = parseSemonSpendV2(raw);
  assert.equal(report.pricing_coverage.today.priced_steps, undefined);
  assert.equal(report.totals.today.priced_steps, 3);
  assert.equal(report.window.buckets[0]?.bucket, "2026-12-04T14:00+08:00");
  assert.equal(report.by_route[0]?.by_method["exact:catalog"]?.tokens, 10);
  assert.equal(report.billing_headline.subscription_plans[0]?.monthly_usd, 250);
  assert.equal(report.quota_headroom[0]?.used_pct, 50);
  assert.equal(report.digest.kiro_range.excluded_from_ratio, true);
  assert.equal(report.by_scope[0]?.thread_id, null);
  assert.equal(report.window.by_scope[0]?.prior_exact_usd, 3);
  assert.equal(report.by_scope_model[0]?.total_tokens, 10);
  assert.deepEqual(parseSemonSpendV2({
    ...raw, by_lane: "ignored", top_drivers_today: "ignored", window: { ...raw.window, by_lane: "ignored" },
    by_scope_model: [{ ...raw.by_scope_model[0]!, exact_usd: 4, priced_steps: 3, unpriced_steps: 0 }],
  }), report);
  for (const key of ["window", "by_scope", "by_scope_model", "by_route", "billing_headline", "quota_headroom", "digest"] as const) {
    assert.throws(() => parseSemonSpendV2({ ...raw, [key]: undefined }), new RegExp(key));
  }
  for (const [payload, field] of [
    [{ ...raw, by_scope: [{ ...raw.by_scope[0], host: 42 }] }, "by_scope[0].host"],
    [{ ...raw, by_scope: [{ ...raw.by_scope[0], prev_7d_daily_avg_usd: -1 }] }, "by_scope[0].prev_7d_daily_avg_usd"],
    [{ ...raw, window: { ...raw.window, by_scope: undefined } }, "window.by_scope"],
    [{ ...raw, window: { ...raw.window, by_scope: [{ ...raw.window.by_scope[0], prior_exact_usd: null }] } },
      "window.by_scope[0].prior_exact_usd"],
    [{ ...raw, by_scope_model: [{ ...raw.by_scope_model[0], harness: "" }] }, "by_scope_model[0].harness"],
    [{ ...raw, by_scope_model: [{ ...raw.by_scope_model[0], unpriced_tokens: 0.5 }] }, "by_scope_model[0].unpriced_tokens"],
  ] as const) {
    assert.throws(() => parseSemonSpendV2(payload), (error) => error instanceof SemonApiValidationError && error.message.endsWith(field));
  }
  assert.throws(() => parseSemonSpendV2(semonSpendFixture()), /invalid schema/);
  assert.equal(parseSemonAnalytics("spend", semonSpendFixture()).pricing_coverage.today.priced_steps, 3);
  await syncSemonAnalytics(store, { ...options, endpoints: "spend" }, { fetcher: async () => Response.json(raw) });
  assert.equal(readSemonAnalytics(store).spend?.schema, "semon-analytics-spend/v2");
  assert.equal(readSemonAnalytics(store, null).spend, null);
});

test("spend v2 preserves additive window, scope, model, totals and route fields", () => {
  const previous = parseSemonSpendV2(semonSpendV2Fixture());
  assert.equal(previous.window.current.cache_unknown_tokens, undefined);
  assert.equal(previous.window.by_scope[0]?.lane, undefined);
  assert.equal(previous.window.by_route, undefined);
  assert.equal(previous.window.start, undefined);

  const raw = semonSpendWindowFixture();
  const { totals, window } = parseSemonSpendV2(raw);
  for (const row of [totals.today, window.current, window.by_scope[1], window.by_harness_model[1], window.by_route?.[1]]) {
    assert.equal(row?.cache_unknown_tokens, 4);
    assert.equal(row?.cache_unknown_steps, 1);
    assert.deepEqual(row?.cache_unknown_usd_range, [1, 2]);
  }
  assert.equal(window.prior_comparable.cache_unknown_usd_range, null);
  assert.equal(window.by_scope[0]?.lane, " ALPHA ");
  assert.equal(window.by_scope[2]?.lane, null);
  assert.deepEqual(window.by_route?.map(({ route }) => route), raw.window.by_route.map(({ route }) => route));

  assert.throws(() => parseSemonSpendV2({ ...raw, window: { ...raw.window, by_route: [
    { ...raw.window.by_route[0], cache_unknown_steps: -1 },
  ] } }), /invalid window\.by_route\[0\]\.cache_unknown_steps$/);
  assert.throws(() => parseSemonSpendV2({ ...raw, window: { ...raw.window, end: "2026-11-20" } }), /invalid window\.end$/);
});

test("spend v2 accepts pinned cache cohorts and omitted legacy midpoints", () => {
  const raw = semonSpendCacheCohortFixture();
  const report = parseSemonSpendV2(raw);
  assert.equal(report.digest.kiro_range.today_usd_midpoint, undefined);
  assert.equal(report.totals.prev_7d?.cache_estimated_usd, 0.432110874255);
  assert.equal(report.window.cache_estimation?.[0]?.historical_error?.observed_signed_pct, 20.7);
  assert.equal(report.pricing_coverage.today.cache_estimation?.[0]?.training_end_utc_exclusive, "2026-12-09");
  assert.equal(report.pricing_coverage.prev_7d.cache_estimation?.[0]?.cache_estimated_tokens, 1_000_000);
  assert.equal(parseSemonSpendV2(semonSpendV2Fixture()).window.cache_estimation, undefined);
});

test("spend v2 preserves historical cache estimates and validates their sources", () => {
  const previous = parseSemonSpendV2(semonSpendWindowFixture());
  assert.equal(previous.window.current.cache_estimated_usd, undefined);
  assert.equal(previous.window.by_scope[0]?.prior_cache_estimated_usd, undefined);

  const raw = semonSpendCacheEstimateFixture();
  const { window, buckets } = parseSemonSpendV2(raw);
  for (const row of [window, window.current, window.buckets[1], window.by_harness_model[1], window.by_route?.[1]]) {
    assert.equal(row?.cache_estimated_usd, 6);
    assert.equal(row?.usd_estimated, true);
    assert.equal(row?.cache_estimated_steps, 1);
    assert.equal(row?.cache_estimated_tokens, 4);
    assert.equal(row?.cache_range_only_steps, 0);
    assert.equal(row?.cache_range_only_tokens, 0);
    assert.deepEqual(row?.cache_estimate_sources, raw.window.cache_estimate_sources);
  }
  assert.deepEqual(window.current.cache_estimate_sources?.map((source) => source.estimate_backtest_error_pct), [-5, 10, -5]);
  assert.equal(window.current.exact_usd, 4);
  assert.equal(window.by_scope[1]?.cache_estimated_usd, 5);
  assert.equal(window.by_scope[0]?.prior_cache_estimated_usd, 2);
  assert.equal(window.by_harness_model[1]?.prior_cache_estimated_usd, 2);
  assert.equal(window.by_route?.[1]?.prior_cache_estimated_usd, 2);
  assert.equal(buckets.hourly_48h[0]?.cache_estimated_usd, 2);

  assert.deepEqual(previous.window.current.cache_estimate_sources, []);
  const source = raw.window.cache_estimate_sources[0]!;
  const nullableSources = parseSemonSpendV2({ ...raw, window: {
    ...raw.window, cache_estimate_sources: null,
    current: { ...raw.window.current, cache_estimate_sources: [
      { ...source, route: null }, { ...source, route: undefined }, { ...source, route: "  " },
    ] },
  } });
  assert.deepEqual(nullableSources.window.cache_estimate_sources, []);
  assert.deepEqual(nullableSources.window.current.cache_estimate_sources.map(({ route }) => route), [null, null, null]);
  assert.throws(() => parseSemonSpendV2({ ...raw, window: { ...raw.window, cache_estimate_sources: [
    { ...source, fallback_level: "model", route: null },
  ] } }), /invalid window\.cache_estimate_sources\[0\]\.route$/);
  assert.throws(() => parseSemonSpendV2({ ...raw, window: { ...raw.window, cache_estimate_sources: [
    { ...source, shares: { ...source.shares, fresh: -1 } },
  ] } }), /invalid window\.cache_estimate_sources\[0\]\.shares\.fresh$/);
});

test("analytics returns compact task rows with lanes, timestamps and pricing coverage", (t) => {
  const { store } = fixture(t);
  const report = parseSemonAnalytics("tasks", semonTasksFixture());
  assert(report.schema === "semon-analytics-tasks/v1");
  const task = { ...report.tasks[0]!, host: "host-a" };
  const build = store.upsertAgent({
    id: t3AgentId("host-a", "env-1", task.threadId), externalRef: `env-1/${task.threadId}`,
    hostId: "host-a", role: "manager", connectorKind: "t3", label: "Build", status: "active",
  });
  const review = store.upsertAgent({
    id: t3AgentId("host-b", "env-2", task.threadId), externalRef: `env-2/${task.threadId}`,
    hostId: "host-b", role: "manager", connectorKind: "t3", label: "Review", status: "active",
  });
  const example = store.upsertAgent({
    id: t3AgentId("host-a", "env-1", "thread-unique"), externalRef: "thread-unique",
    hostId: "host-a", role: "manager", connectorKind: "t3", label: "Example", status: "active",
  });
  store.createLane({ slug: "build", name: "Build", ownerAgentId: build.id });
  store.createLane({ slug: "review", name: "Review", ownerAgentId: review.id });
  store.createLane({ slug: "example", name: "Example", ownerAgentId: example.id });
  report.tasks = [
    { ...task, taskId: "done", lane: "build", status: "done", tokens: 0 },
    { ...task, taskId: "open", lane: "other", status: "open" },
    { ...task, taskId: "waiting", status: "waiting_on_owner", lane: "unattributed", host: "host-c", threadId: "thread-unique" },
    { ...task, taskId: "late-older", status: "late", lane: "   ", openedAt: "2026-12-04T10:00:00Z" },
    { ...task, taskId: "late-newer", status: "late", lane: "unattributed", openedAt: "2026-12-04T11:00:00Z", costAttributionCoverage: {
      ...task.costAttributionCoverage, pricedTokens: task.tokens, pricedTokenFraction: 1,
    } },
    { ...task, taskId: "late-review", status: "late", lane: "unattributed", host: "host-b" },
    { ...task, taskId: "late-ambiguous", status: "late", lane: "unattributed", host: "host-c" },
    { ...task, taskId: "late-external-ref", status: "late", lane: "unattributed", threadId: review.externalRef },
    { ...task, taskId: "late-agent-id", status: "late", lane: "unattributed", threadId: review.id },
    { ...task, taskId: "past-eta", status: "open", isPastEta: true,
      costAttributionCoverage: { ...task.costAttributionCoverage, pricedTokens: 0, pricedTokenFraction: null } },
    ...Array.from({ length: 100 }, (_, i) => ({ ...task, taskId: `extra-${i}`, openedAt: "2026-12-03T00:00:00Z" })),
  ];
  report.byLane = Array.from({ length: 101 }, (_, i) => ({ ...report.byLane[0]!, lane: `lane-${i}` }));
  store.upsertSemonAnalyticsSnapshot({
    endpoint: "tasks", schemaVersion: report.schema, asiSnapshot: report.asiSnapshot,
    generatedAt: report.generatedAt, fetchedAt: semonFixtureTime, payloadJson: JSON.stringify(report),
  });
  const { tasks } = readSemonAnalytics(store);
  assert(tasks);
  assert.equal(tasks.tasks.length, 100);
  assert.deepEqual(tasks.byLane, report.byLane.slice(0, 100));
  assert.deepEqual(tasks.totals, report.totals);
  assert.deepEqual(tasks.tasks.slice(0, 10).map(({ taskId, lane, laneName, replyCount, pricingStatus }) =>
    [taskId, lane, laneName, replyCount, pricingStatus]), [
    ["past-eta", "example", "Example", 2, "not_priced"],
    ["late-newer", "build", "Build", 2, "exact"],
    ["late-review", "review", "Review", 2, "partly_priced"],
    ["late-ambiguous", "unattributed", null, 2, "partly_priced"],
    ["late-external-ref", "review", "Review", 2, "partly_priced"],
    ["late-agent-id", "review", "Review", 2, "partly_priced"],
    ["late-older", "build", "Build", 2, "partly_priced"],
    ["waiting", "example", "Example", 2, "partly_priced"],
    ["open", "other", null, 2, "partly_priced"],
    ["done", "build", "Build", 2, "not_priced"],
  ]);
  assert(tasks.tasks.every((row) => !("replies" in row)));
});

test("tasks v2 matches the pinned contract with and without continuation cursors", () => {
  for (const withCursors of [false, true]) {
    const report = semonTasksV2Fixture(withCursors);
    assert.deepEqual(parseSemonAnalytics("tasks", report), report);
  }
  for (const windowDays of [1, 90]) {
    assert.equal(parseSemonAnalytics("tasks", { ...semonTasksV2Fixture(), windowDays }).windowDays, windowDays);
  }
});

test("sync and read preserve task schemas, lane attribution and separate v2 spend", async (t) => {
  const { store, options } = fixture(t);
  const v1 = semonTasksFixture();
  const v2 = semonTasksV2Fixture(true);
  v2.pagination.tasks = { limit: 2, totalCount: 3, nextCursor: { asOfMs: v2.asOfMs, afterTaskId: "task-blank" } };
  const host = "host-a";
  for (const report of [v1, v2]) {
    const seed = report.tasks[0]!;
    const agent = store.upsertAgent({
      id: t3AgentId(host, "env-demo", seed.threadId), externalRef: `env-demo/${seed.threadId}`,
      hostId: host, role: "manager", connectorKind: "t3", label: "Sample agent", status: "active",
    });
    const slug = report === v1 ? "sample-v1" : "sample-v2";
    store.createLane({ slug, name: "Sample lane", ownerAgentId: agent.id });
    const rows = [
      { ...seed, host, taskId: "task-unattributed", lane: "unattributed" },
      { ...seed, host, taskId: "task-blank", lane: "" },
    ];
    const raw = { ...report, tasks: rows };
    await syncSemonAnalytics(store, { ...options, endpoints: "tasks" }, { fetcher: async () => Response.json(raw) });
    const saved = store.getSemonAnalyticsSnapshot("tasks");
    assert(saved);
    assert.equal(saved.schemaVersion, report.schema);
    assert.deepEqual(JSON.parse(saved.payloadJson), raw);
    const { tasks } = readSemonAnalytics(store);
    assert(tasks);
    assert.equal(tasks.schema, report.schema);
    assert.deepEqual(tasks.totals, report.totals);
    assert.deepEqual(tasks.byLane, report.byLane);
    assert.deepEqual(tasks.tasks.map(({ taskId, lane, laneName, pricingStatus, replyCount }) =>
      [taskId, lane, laneName, pricingStatus, replyCount]), [
      ["task-unattributed", slug, "Sample lane", "partly_priced", 2],
      ["task-blank", slug, "Sample lane", "partly_priced", 2],
    ]);
    if (tasks.schema === "semon-analytics-tasks/v2") {
      assert.deepEqual(tasks.laneOverhead, v2.laneOverhead);
      assert.deepEqual(tasks.threads, v2.threads);
      assert.deepEqual(tasks.pagination, v2.pagination);
      assert.equal(tasks.asOfMs, v2.asOfMs);
      assert.equal(tasks.windowStartMs, v2.windowStartMs);
      assert.equal(tasks.windowEndMs, v2.windowEndMs);
      assert.equal(tasks.taskRollupScope, "page");
      const task = tasks.tasks[0];
      const { replies, ...expected } = v2.tasks[0]!;
      assert(task && "spend" in task);
      assert.deepEqual(task, {
        ...expected, taskId: "task-unattributed", lane: slug, laneName: "Sample lane",
        tokens: expected.spend.tokens, exactUsd: expected.spend.meteredExactUsd, exactPlusProxyUsd: 3.5,
        concurrentTaskOverlap: expected.attribution.overlap, pricingStatus: "partly_priced", replyCount: replies.length,
      });
    }
  }
});

test("rejects malformed v2 diagnostics, thread data, spend and pagination", () => {
  const report = semonTasksV2Fixture(true);
  const task = report.tasks[0]!;
  const { laneOverhead: _laneOverhead, ...withoutLaneOverhead } = report;
  for (const [raw, field] of [
    [{ ...report, totals: { ...report.totals, diagnosticOnly: false } }, "totals.diagnosticOnly"],
    [{ ...report, tasks: [{ ...task, attribution: { ...task.attribution, diagnosticOnly: false } }] }, "tasks[0].attribution.diagnosticOnly"],
    [withoutLaneOverhead, "laneOverhead"],
    [{ ...report, threads: [{ ...report.threads[0], threadRole: "fork" }] }, "threads[0].threadRole"],
    [{ ...report, tasks: [{ ...task, spend: { ...task.spend, meteredExactUsd: -1 } }] }, "tasks[0].spend.meteredExactUsd"],
    [{ ...report, tasks: [{ ...task, spend: { ...task.spend, combinedUsd: 7.5 } }] }, "tasks[0].spend.combinedUsd"],
    [{ ...report, pagination: {
      ...report.pagination, threads: { ...report.pagination.threads, nextCursor: { asOfMs: report.asOfMs, afterHost: "host-a" } },
    } }, "pagination.threads.nextCursor.afterThreadId"],
    [{ ...report, windowDays: 0 }, "windowDays"],
    [{ ...report, windowDays: 91 }, "windowDays"],
    [{ ...report, windowDays: 1.5 }, "windowDays"],
  ] as const) {
    assert.throws(() => parseSemonAnalytics("tasks", raw), (error) =>
      error instanceof SemonApiValidationError && error.endpoint === "tasks" && error.message.endsWith(field));
  }
});

test("analytics exposes the stored spend totals and pricing coverage", (t) => {
  const { store } = fixture(t);
  assert.equal(readSemonAnalytics(store).spend, null);
  const report = semonSpendFixture();
  store.upsertSemonAnalyticsSnapshot({
    endpoint: "spend", schemaVersion: report.schema, asiSnapshot: report.snapshot,
    generatedAt: report.generated_at_utc, fetchedAt: semonFixtureTime, payloadJson: JSON.stringify(report),
  });
  assert.deepEqual(readSemonAnalytics(store).spend, {
    schema: report.schema, dateUtc: report.date_utc, generatedAt: report.generated_at_utc,
    snapshot: report.snapshot, totals: parseSemonAnalytics("spend", report).totals, pricingCoverage: report.pricing_coverage,
  });
});

test("rejects the wrong endpoint shape, malformed dates, and invalid numerics in nested rows", () => {
  const spend = semonSpendFixture();
  const completeness = semonCompletenessFixture();
  const pilot = semonPilotFixture();
  const owner = semonOwnerFixture();
  const tasks = semonTasksFixture();
  const task = tasks.tasks[0]!;
  const { totals: _totals, ...tasksWithoutTotals } = tasks;
  const communication = semonCommunicationFixture();
  const { turnaround: _turnaround, ...communicationWithoutTurnaround } = communication;
  const checkpoints = semonCheckpointsFixture();
  for (const [endpoint, raw, field] of [
    ["spend", { ...spend, schema: "semon-analytics-spend/v3" }, "schema"],
    ["spend", { ...spend, totals: { ...spend.totals, today: { ...spend.totals.today, exact_usd: 1 / 0 } } }, "totals.today.exact_usd"],
    ["spend", { ...spend, date_utc: "2026-02-30" }, "date_utc"],
    ["spend", { ...spend, buckets: { ...spend.buckets, hourly_48h: [{ ...spend.buckets.hourly_48h[0], bucket: "2026-12-04T24" }] } }, "hourly_48h[0].bucket"],
    ["completeness", [], "response"],
    ["completeness", { ...completeness, sources: { ...completeness.sources, codex: { lag_minutes: "5" } } }, "sources.codex.lag_minutes"],
    ["completeness", { ...completeness, generated_at_utc: "2026-12-04T12:00:00" }, "generated_at_utc"],
    ["completeness", { ...completeness, alerts: { ...completeness.alerts, unpriced_exceeds_5pct: 0 } }, "alerts.unpriced_exceeds_5pct"],
    ["pilot-attempts", { ...pilot, attempts: [{ ...pilot.attempts[0], activeDurationMs: -1 }] }, "attempts[0].activeDurationMs"],
    ["pilot-attempts", { ...pilot, windowDays: 35 }, "windowDays"],
    ["owner-interactions", { ...owner, sources: [{ ...owner.sources[0], latestRunAt: "yesterday" }] }, "sources[0].latestRunAt"],
    ["owner-interactions", { ...owner, hosts: [{ ...owner.hosts[0], days: [{ ...owner.hosts[0]!.days[0], cardPrompts: 1.5 }] }] }, "days[0].cardPrompts"],
    ["tasks", { ...tasks, schema: "semon-analytics-tasks/v3" }, "schema"],
    ["tasks", { ...tasks, tasks: [{ ...task, status: "pending" }] }, "tasks[0].status"],
    ["tasks", { ...tasks, tasks: [{ ...task, etaCompliance: { ...task.etaCompliance, status: "unknown" } }] }, "tasks[0].etaCompliance.status"],
    ["tasks", { ...tasks, totals: { ...tasks.totals, byStatus: { pending: 1 } } }, "totals.byStatus.pending"],
    ["tasks", { ...tasks, tasks: [{ ...task, exactUsd: -1 }] }, "tasks[0].exactUsd"],
    ["tasks", { ...tasks, tasks: [{ ...task, openedAt: "2026-11-31T00:00:00Z" }] }, "tasks[0].openedAt"],
    ["tasks", tasksWithoutTotals, "totals"],
    ["communication", { ...communication, schema: "semon-analytics-communication/v2" }, "schema"],
    ["communication", { ...communication, queueBacklog: [{ ...communication.queueBacklog[0], status: "running" }] }, "queueBacklog[0].status"],
    ["communication", { ...communication, summary: { ...communication.summary, current: { ...communication.summary.current, messages: -1 } } }, "summary.current.messages"],
    ["communication", { ...communication, generatedAt: "2026-12-04T12:00:00" }, "generatedAt"],
    ["communication", communicationWithoutTurnaround, "turnaround"],
    ["checkpoints", { ...checkpoints, schema: "semon-analytics-checkpoints/v2" }, "schema"],
    ["checkpoints", { ...checkpoints, observedAt: "2026-12-04T12:00:00" }, "observedAt"],
    ["checkpoints", { ...checkpoints, asiSnapshot: "" }, "asiSnapshot"],
    ["checkpoints", { ...checkpoints, sources: [{ ...checkpoints.sources[0], kind: "other" }] }, "sources[0].kind"],
    ["checkpoints", { ...checkpoints, sources: [{ ...checkpoints.sources[0], status: "fresh" }] }, "sources[0].status"],
    ["checkpoints", { ...checkpoints, sources: [{ ...checkpoints.sources[0], lagSeconds: -1 }] }, "sources[0].lagSeconds"],
    ["checkpoints", { ...checkpoints, alerts: { ...checkpoints.alerts, missingHeartbeatSources: [""] } }, "alerts.missingHeartbeatSources[0]"],
  ] as const) {
    assert.throws(() => parseSemonAnalytics(endpoint, raw), (error) =>
      error instanceof SemonApiValidationError && error.endpoint === endpoint && error.message.endsWith(field));
  }
});

test("dry-run validates origin and private bearer file without fetching", async (t) => {
  const { options } = fixture(t);
  const fetcher: typeof fetch = async () => assert.fail("dry-run must not fetch");
  const loopback = { ...options, baseUrl: "http://localhost:8123" };
  assert.deepEqual(await dryRunSemonAnalytics({ ...loopback, endpoints: "tasks, communication" }, fetcher),
    { dryRun: true, endpoints: ["tasks", "communication"] });
  await assert.rejects(dryRunSemonAnalytics(loopback), /HTTPS origin/);
  await assert.rejects(dryRunSemonAnalytics({ ...options, baseUrl: "http://semon.example.test" }, fetcher), /HTTPS origin/);
  await assert.rejects(dryRunSemonAnalytics({ ...options, baseUrl: "https://user@semon.example.test" }, fetcher), /HTTPS origin/);
  await assert.rejects(dryRunSemonAnalytics({ ...options, endpoints: "spend,spend" }), /distinct entries/);
  await assert.rejects(dryRunSemonAnalytics({ ...options, endpoints: "other" }), /distinct entries/);
  await assert.rejects(dryRunSemonAnalytics({ ...options, tokenFile: "semon-token.json" }), /absolute path/);

  chmodSync(options.tokenFile, 0o644);
  await assert.rejects(dryRunSemonAnalytics(options), SemonSyncConfigError);
  chmodSync(options.tokenFile, 0o600);
  for (const key of ["token", "bearerToken"]) {
    semonFixtureToken(dirname(options.tokenFile), key);
    assert.deepEqual((await dryRunSemonAnalytics(options)).endpoints,
      ["spend", "completeness", "owner-interactions", "tasks", "communication", "checkpoints"]);
  }
  writeFileSync(options.tokenFile, "invalid JSON");
  await assert.rejects(dryRunSemonAnalytics(options), SemonSyncConfigError);
});

test("poll skips retired pilot attempts, preserves their snapshot and logs parity in shadow", async (t) => {
  const { store, token, options } = fixture(t);
  const prior = "2026-12-04T11:00:00Z";
  store.recordSemonDigestCost({
    ...semonDigestCost("2026-12-04", prior),
    eod_projection: { elapsed_day_fraction: 0.25, fact_step_projected_eod_usd_est: 28 },
  });
  store.upsertSpendRollup({
    scopeKind: "team", scopeId: null, period: "daily", source: "semon",
    since: "2026-12-04T00:00:00Z", until: prior, observedAt: prior, sessionCount: 1, unpricedCount: 0,
    incompleteCount: 0, usdEst: 6, sourceReportedUsd: null, billedUsd: null, coverage: null, snapshotId: null, asOf: null,
    buckets: [["2026-12-03T11", 100], ["2026-12-03T12", 3], ["2026-12-04T10", 8]].map(([bucket, price]) => ({
      bucket: String(bucket), granularity: "hour", source: "semon", pricedUsd: Number(price), pricedSteps: 1, unpricedSteps: 0, observedAt: prior,
    })),
  });
  const { cardPrompts: _cardPrompts, ...legacyCounts } = interactionCount(5);
  store.upsertOwnerInteractionRollup({ hostId: "alpha", coverageStartAt: "2026-11-24T00:00:00Z", days: [
    { day: "2026-11-23", ...interactionCount(100) },
    { day: "2026-11-26", ...interactionCount(1) },
    { day: "2026-12-03", ...legacyCounts },
    { day: "2026-12-04", ...interactionCount(4) },
  ] });
  store.upsertOwnerInteractionRollup({ hostId: "native-only", coverageStartAt: "2026-11-24T00:00:00Z", days: [
    { day: "2026-12-04", ...interactionCount(40) },
  ] });
  const nativeBefore = store.readOwnerInteractionSummary();
  store.recordSemonParitySample({
    recordedAt: "2026-12-02T11:59:59.999Z", kind: "spend", semonSnapshot: "old", semonValue: {}, nativeValue: {}, delta: {},
  });
  const oldPilot = semonPilotFixture();
  store.upsertSemonAnalyticsSnapshot({
    endpoint: "pilot-attempts", schemaVersion: oldPilot.schema, asiSnapshot: oldPilot.asiSnapshot,
    generatedAt: oldPilot.generatedAt, fetchedAt: prior, payloadJson: JSON.stringify(oldPilot),
  });
  const taskReport = semonTasksV2Fixture(false, 7);
  const reports = new Map<string, unknown>([
    ["/api/analytics/spend", semonSpendFixture()],
    ["/api/analytics/completeness", semonCompletenessFixture()],
    ["/api/analytics/owner-interactions?days=35", semonOwnerFixture()],
    ["/api/analytics/tasks?days=7", taskReport],
    ["/api/analytics/communication", semonCommunicationFixture()],
    ["/api/analytics/checkpoints", semonCheckpointsFixture("2026-12-04T11:59:59Z")],
  ]);
  const requested = new Set<string>();
  const fetcher: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    assert.equal(url.origin, semonFixtureUrl);
    assert.equal(init?.method, "GET");
    assert.equal(init?.redirect, "error");
    assert(init.signal instanceof AbortSignal);
    assert.equal(new Headers(init.headers).get("authorization"), `Bearer ${token}`);
    const path = url.pathname + url.search;
    assert(reports.has(path));
    requested.add(path);
    return Response.json(reports.get(path));
  };
  const result = await syncSemonAnalytics(store, options, { fetcher, now: () => new Date(semonFixtureTime) });
  assert.deepEqual(requested, new Set(reports.keys()));
  assert.equal(result.snapshots.length, 6);
  assert.equal(store.listSemonAnalyticsSnapshots().length, 7);
  assert.equal(result.paritySamples, 2);
  assert.equal(store.getSemonAnalyticsSnapshot("pilot-attempts")?.fetchedAt, prior);
  assert.deepEqual(readSemonAnalytics(store).pilotAttempts?.totals, oldPilot.totals);
  const checkpointSnapshot = store.getSemonAnalyticsSnapshot("checkpoints");
  assert(checkpointSnapshot);
  assert.equal(checkpointSnapshot.generatedAt, "2026-12-04T11:59:59.000000000Z");
  assert.equal(checkpointSnapshot.fetchedAt, semonFixtureTime);
  assert.equal(checkpointSnapshot.asiSnapshot, "13");
  assert.deepEqual(JSON.parse(checkpointSnapshot.payloadJson), reports.get("/api/analytics/checkpoints"));
  assert.deepEqual(JSON.parse(store.getSemonAnalyticsSnapshot("spend")!.payloadJson), semonSpendFixture());
  for (const [endpoint, payload] of [["tasks", taskReport], ["communication", semonCommunicationFixture()]] as const) {
    const snapshot = store.getSemonAnalyticsSnapshot(endpoint);
    assert(snapshot);
    assert.equal(snapshot.schemaVersion, payload.schema);
    assert.equal(snapshot.asiSnapshot, payload.asiSnapshot);
    assert.equal(snapshot.generatedAt, "2026-12-04T12:00:00.000000000Z");
    assert.equal(snapshot.fetchedAt, semonFixtureTime);
    assert.deepEqual(JSON.parse(snapshot.payloadJson), payload);
  }
  assert.deepEqual(store.readOwnerInteractionSummary(), nativeBefore);

  const [spend] = store.listSemonParitySamples({ kind: "spend" });
  assert.deepEqual(spend?.semonValue, { today: 9, "24h": 16 });
  assert.deepEqual(spend?.nativeValue, { today: 7, "24h": 11 });
  assert.deepEqual(spend?.delta, { today: 2, "24h": 5 });
  const [owner] = store.listSemonParitySamples({ kind: "owner_interactions", limit: 1 });
  assert.deepEqual(owner?.semonValue, { alpha: { "7d": 14, "35d": 21 } });
  assert.deepEqual(owner?.nativeValue, { alpha: { "7d": 16, "35d": 21 } });
  assert.deepEqual(owner?.delta, { alpha: { "7d": -2, "35d": 0 } });
  assert.equal(store.listSemonParitySamples().length, 2);
});

test("poll reads each endpoint response before starting the next request", async (t) => {
  const { store, options } = fixture(t);
  const readingSpend = Promise.withResolvers<void>();
  const spendBody = Promise.withResolvers<unknown>();
  const requested: string[] = [];
  const sync = syncSemonAnalytics(store, { ...options, endpoints: "spend,checkpoints" }, {
    fetcher: async (url) => {
      const path = new URL(String(url)).pathname;
      requested.push(path);
      if (path.endsWith("/checkpoints")) return Response.json(semonCheckpointsFixture());
      return Object.assign(new Response(), { json: () => {
        readingSpend.resolve();
        return spendBody.promise;
      } });
    },
  });
  await readingSpend.promise;
  const whileReading = [...requested];
  spendBody.resolve(semonSpendFixture());
  await sync;
  assert.deepEqual(whileReading, ["/api/analytics/spend"]);
  assert.deepEqual(requested, ["/api/analytics/spend", "/api/analytics/checkpoints"]);
});

test("an upstream failure still saves healthy snapshots and both parity samples", async (t) => {
  const { store, options } = fixture(t);
  const healthy = new Map<string, unknown>([
    ["/api/analytics/spend", semonSpendFixture()],
    ["/api/analytics/owner-interactions", semonOwnerFixture()],
    ["/api/analytics/completeness", semonCompletenessFixture()],
    ["/api/analytics/communication", semonCommunicationFixture()],
  ]);
  await assert.rejects(syncSemonAnalytics(store, { ...options, endpoints: "spend,tasks,owner-interactions,completeness,communication" }, {
    fetcher: async (url) => {
      const { pathname, search } = new URL(String(url));
      return pathname + search === "/api/analytics/tasks?days=7"
        ? new Response(null, { status: 503 }) : Response.json(healthy.get(pathname));
    },
    now: () => new Date(semonFixtureTime),
  }), (error) => error instanceof SemonApiUpstreamError && error.endpoint === "tasks" &&
    error.message === "Semon /api/analytics/tasks?days=7: upstream HTTP 503");
  const snapshots = store.listSemonAnalyticsSnapshots();
  assert.deepEqual(snapshots.map(({ endpoint }) => endpoint), ["communication", "completeness", "owner-interactions", "spend"]);
  for (const { endpoint, payloadJson, fetchedAt } of snapshots) {
    assert.deepEqual(JSON.parse(payloadJson), healthy.get(`/api/analytics/${endpoint}`));
    assert.equal(fetchedAt, semonFixtureTime);
  }
  assert.deepEqual(store.listSemonParitySamples().map(({ kind, recordedAt }) => [kind, recordedAt]), [
    ["owner_interactions", semonFixtureTime], ["spend", semonFixtureTime],
  ]);
});

test("poll reports both upstream failures and saves the successful snapshot", async (t) => {
  const { store, options } = fixture(t);
  const complete = semonCompletenessFixture();
  await assert.rejects(syncSemonAnalytics(store, { ...options, endpoints: "tasks,completeness,communication" }, {
    fetcher: async (url) => {
      const { pathname, search } = new URL(String(url));
      if (pathname.endsWith("/completeness")) return Response.json(complete);
      return new Response(null, { status: pathname + search === "/api/analytics/tasks?days=7" ? 503 : 500 });
    },
  }), (error) => error instanceof SemonApiUpstreamError &&
    error.message === "Semon /api/analytics/tasks?days=7: upstream HTTP 503; Semon /api/analytics/communication: upstream HTTP 500");
  assert.deepEqual(store.listSemonAnalyticsSnapshots().map(({ endpoint, payloadJson }) => [endpoint, JSON.parse(payloadJson)]),
    [["completeness", complete]]);
});

test("poll writes no snapshots or parity when all requested endpoints fail", async (t) => {
  const { store, options } = fixture(t);
  await assert.rejects(syncSemonAnalytics(store, { ...options, endpoints: "spend,owner-interactions" }, {
    fetcher: async () => new Response(null, { status: 503 }),
  }), (error) => error instanceof SemonApiUpstreamError &&
    error.message === "Semon /api/analytics/spend: upstream HTTP 503; Semon /api/analytics/owner-interactions?days=35: upstream HTTP 503");
  assert.deepEqual(store.listSemonAnalyticsSnapshots(), []);
  assert.deepEqual(store.listSemonParitySamples(), []);
});

test("invalid responses leave existing snapshots and parity untouched", async (t) => {
  const { store, options } = fixture(t);
  const endpoints = "spend,completeness";
  const fetcher: typeof fetch = async () => Response.json(semonCompletenessFixture());
  await syncSemonAnalytics(store, { ...options, endpoints: "completeness" }, { fetcher });
  const previous = store.listSemonAnalyticsSnapshots();
  for (const [response, message] of [
    [() => new Response("invalid JSON"), "invalid JSON"],
    [() => Response.json(semonPilotFixture()), "invalid schema"],
  ] as const) {
    await assert.rejects(syncSemonAnalytics(store, { ...options, endpoints }, {
      fetcher: async (url) => String(url).endsWith("/completeness") ? response() : Response.json(semonSpendFixture()),
    }), (error) => error instanceof SemonApiValidationError && error.endpoint === "completeness" && error.message.endsWith(message));
    assert.deepEqual(store.listSemonAnalyticsSnapshots(), previous);
    assert.equal(store.listSemonParitySamples().length, 0);
  }
});

test("freshness uses live ingest timestamps only when the completeness report is newer", async (t) => {
  const { store, options } = fixture(t);
  const ingest = semonCompletenessFixture();
  ingest.sources.antigravity.lag_minutes = 30.01;
  ingest.sources.antigravity.last_ingest_utc = semonFixtureTime;
  ingest.alerts.kiro_silent_over_24h_with_t3_runs = true;
  ingest.alerts.unpriced_exceeds_5pct = true;
  const sync = (report: typeof ingest) => syncSemonAnalytics(store, { ...options, endpoints: "completeness" }, {
    fetcher: async () => Response.json(report),
  });
  const read = (now = semonFixtureTime) => new Map(readSemonFreshness(store, now).map((source) => [source.key, source]));

  await sync(ingest);
  assert.equal(read().get("semon:codex")?.lastSuccessAt, ingest.sources.codex.last_ingest_utc);
  assert.equal(read().get("semon:antigravity")?.status, "stale");
  assert.equal(read().get("semon:claude")?.status, "coverage_unknown");
  assert.equal(read().get("semon:claude")?.stale, false);
  assert.equal(read().get("semon:kiro")?.status, "error");
  assert.equal(read().get("semon:pricing")?.status, "error");
  assert.equal(read().get("semon:t3")?.status, "fresh");

  await sync(semonCompletenessFixture("2026-12-04T11:00:00Z"));
  assert.equal(read().get("semon:codex")?.lastSuccessAt, ingest.sources.codex.last_ingest_utc);
  assert.equal(read("2026-12-04T12:29:00Z").get("semon:t3")?.status, "fresh");
  assert.equal(read("2026-12-04T12:29:01Z").get("semon:t3")?.status, "stale");
  store.recordSemonDigestCost(semonDigestCost("2026-12-04", "2026-12-04T12:30:00Z"));
  assert.equal(read("2026-12-04T13:00:00Z").get("semon:codex"), undefined);
  assert.equal(read("2026-12-04T13:00:00Z").get("semon:spend-steps")?.lastSuccessAt, "2026-12-04T00:40:00.123Z");
});
