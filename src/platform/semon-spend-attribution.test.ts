import assert from "node:assert/strict";
import { test } from "node:test";

import { liveDigestCostLines } from "./digest-cost-lines.ts";
import { semonFixtureTime, semonSpendCacheEstimateFixture, semonSpendV2Fixture, semonSpendWindowFixture } from "./semon-api.fixture.ts";
import { parseSemonSpendV2, type SemonSpendV2 } from "./semon-api.ts";
import { aggregateLaneSpend, aggregateWindowLaneSpend, createScopeLaneMapper, type ScopeLaneMapper } from "./semon-spend-attribution.ts";
import { liveAnalyticsCost, liveAnalyticsSpendDigest, liveSpendReader, projectFactorySpend } from "./semon-spend-view.ts";
import { PlatformStore } from "./store.ts";

type Scope = Parameters<ScopeLaneMapper>[0];
const facts = (overrides: Partial<Scope> = {}): Scope => ({
  host: null, workspace: null, repo: null, thread_id: null, ...overrides,
});
const owner = (ownerHost: string, ownerThreadId: string, ownerEnvId = "env") => ({ ownerHost, ownerThreadId, ownerEnvId });

test("spend attribution prefers a root or registered thread, then workspace, then owning repository", (t) => {
  const store = PlatformStore.open(":memory:");
  t.after(() => store.close());
  const ostrom = store.createLane({ slug: "ostrom", name: "Ostrom", ...owner("BUILD-A", "root"),
    repositories: ["onsager-ai/ostrom", "onsager-ai/shared"], projectPaths: ["/work"] });
  store.createLane({ slug: "coase", name: "Coase", ...owner("build-b", "root", "coase-env"),
    repositories: ["example-org/private-config (review/approval)", "onsager-ai/shared"], projectPaths: ["/work/harness/deeper"] });
  store.createLane({ slug: "harness", name: "Harness", ...owner("build-a", "harness-root"),
    repositories: ["EXAMPLE-ORG/PRIVATE-CONFIG"], projectPaths: ["/work/harness/", "/special"] });
  store.createLane({ slug: "paused", name: "Paused", status: "paused", ...owner("build-a", "paused-root"),
    repositories: ["example-org/private-config"], projectPaths: ["/work/harness"] });
  const worker = store.upsertAgent({ id: "worker", laneId: ostrom.id, connectorKind: "t3", hostId: "Build-A",
    externalRef: "env/worker-thread", label: "Worker", role: "worker", status: "active" });
  const legacyOwner = store.upsertAgent({ id: "legacy-manager", connectorKind: "t3", hostId: "Build-C",
    externalRef: "legacy-root", label: "Manager", role: "manager", status: "active" });
  store.createLane({ slug: "legacy", name: "Legacy", ownerAgentId: legacyOwner.id, projectPaths: ["/special"] });
  const { mapScopeToLane } = createScopeLaneMapper(store);

  const conflict = { workspace: "/work/harness/deeper/checkout", repo: "example-org/private-config" };
  // Semon gives a delegated Worker's scope the same root ID as its Manager.
  assert.equal(mapScopeToLane(facts({ ...conflict, host: "build-a", thread_id: "root" })), "ostrom");
  assert.equal(mapScopeToLane(facts({ ...conflict, host: "BUILD-B", thread_id: "root" })), "coase");
  assert.equal(mapScopeToLane(facts({ ...conflict, host: worker.hostId, thread_id: "worker-thread" })), "ostrom");
  assert.equal(mapScopeToLane(facts({ ...conflict, thread_id: "worker-thread" })), "ostrom");
  assert.equal(mapScopeToLane(facts({ thread_id: "root" })), "unassigned");
  assert.equal(mapScopeToLane(facts({ host: "build-b", thread_id: "worker-thread" })), "unassigned");
  assert.equal(mapScopeToLane(facts({ host: "build-c", thread_id: "legacy-root" })), "legacy");

  assert.equal(mapScopeToLane(facts({ ...conflict, host: "BUILD-A" })), "harness");
  assert.equal(mapScopeToLane(facts({ ...conflict, host: "build-c" })), "coase");
  assert.equal(mapScopeToLane(facts({ ...conflict })), "coase");
  assert.equal(mapScopeToLane(facts({ host: "build-a", workspace: "/work/harness///" })), "harness");
  assert.equal(mapScopeToLane(facts({ host: "build-a", workspace: "/work/harness-other" })), "ostrom");
  assert.equal(mapScopeToLane(facts({ workspace: "/special" })), "unassigned");
  assert.equal(mapScopeToLane(facts({ workspace: "/special", repo: "onsager-ai/ostrom" })), "ostrom");

  assert.equal(mapScopeToLane(facts({ repo: " HTTPS://GitHub.COM/EXAMPLE-ORG/PRIVATE-CONFIG.git " })), "harness");
  assert.equal(mapScopeToLane(facts({ repo: "github.com/onsager-ai/ostrom" })), "ostrom");
  assert.equal(mapScopeToLane(facts({ repo: "onsager-ai/shared" })), "unassigned");
  assert.equal(mapScopeToLane(facts({ repo: "local-3ab95226" })), "unassigned");
  assert.equal(mapScopeToLane(facts()), "unassigned");
});

test("window lane totals use unique roster labels and reconcile with the current and prior spend", (t) => {
  const store = PlatformStore.open(":memory:");
  t.after(() => store.close());
  store.createLane({ slug: "alpha", name: "Alpha lane" });
  store.createLane({ slug: "beta", name: "Beta lane", status: "paused" });
  store.createLane({ slug: "gamma", name: "Shared", repositories: ["example-org/example"],
    ...owner("alpha", "root") });
  store.createLane({ slug: "delta", name: "Shared", status: "paused" });
  for (let i = 0; i < 10; i++) store.createLane({ slug: `quiet-${i}`, name: `Quiet ${i}` });
  const lanes = store.listLanes();
  const { mapScopeToLane } = createScopeLaneMapper(store, lanes);

  const conflict = facts({ host: "alpha", thread_id: "root", repo: "example-org/example" });
  assert.equal(mapScopeToLane({ ...conflict, lane: "ALPHA LANE" }), "alpha");
  assert.equal(mapScopeToLane({ ...conflict, lane: "SHARED" }), "gamma");
  assert.equal(mapScopeToLane(facts({ lane: "SHARED" })), "unassigned");
  assert.equal(mapScopeToLane({ ...conflict, lane: "unrecognized" }), "gamma");

  const { window } = parseSemonSpendV2(semonSpendWindowFixture());
  const { byLane, unmapped } = aggregateWindowLaneSpend(window.by_scope, lanes, mapScopeToLane);
  assert.equal(byLane.length, lanes.length);
  assert.deepEqual(byLane.slice(0, 2).map(({ lane, name, status, exactUsd, totalUnpricedTokens, cacheUnknownRange }) =>
    [lane, name, status, exactUsd, totalUnpricedTokens, cacheUnknownRange]),
  [["alpha", "Alpha lane", "active", 3, 0, null], ["beta", "Beta lane", "paused", 0, 12, [1, 2]]]);
  assert.equal(byLane.at(-1)?.lane, "delta");
  assert.equal(byLane.at(-1)?.totalTokens, 0);
  assert.deepEqual(byLane.slice(0, 2).map(({ pricedSteps, unpricedSteps }) => [pricedSteps, unpricedSteps]), [[3, 0], [0, 2]]);
  assert.equal(byLane.at(-1)?.pricedSteps, 0);
  assert.equal(byLane.at(-1)?.unpricedSteps, 0);
  assert.equal(unmapped.lane, "unassigned");
  assert.equal(unmapped.name, "Other / unmapped");
  assert.equal(unmapped.status, "unmapped");
  assert.equal(byLane.reduce((sum, lane) => sum + lane.exactUsd, unmapped.exactUsd), window.current.exact_usd);
  assert.equal(byLane.reduce((sum, lane) => sum + lane.priorExactUsd, unmapped.priorExactUsd), window.prior_comparable.exact_usd);
});

test("window lanes rank by metered spend and keep only the unresolved cache band", (t) => {
  const store = PlatformStore.open(":memory:");
  t.after(() => store.close());
  store.createLane({ slug: "alpha", name: "Alpha" });
  store.createLane({ slug: "beta", name: "Beta lane", status: "paused" });
  const lanes = store.listLanes();
  const { mapScopeToLane } = createScopeLaneMapper(store, lanes);
  const { window } = parseSemonSpendV2(semonSpendCacheEstimateFixture());
  const { byLane, unmapped } = aggregateWindowLaneSpend(window.by_scope, lanes, mapScopeToLane);
  assert.deepEqual(byLane.map(({ lane, exactUsd, estimatedUsd, totalUsd, totalUnpricedTokens }) =>
    [lane, exactUsd, estimatedUsd, totalUsd, totalUnpricedTokens]),
  [["beta", 0, 5, 5, 8], ["alpha", 3, 0, 3, 0]]);
  assert.equal(byLane[0]?.usdEstimated, true);
  assert.equal(byLane[0]?.cacheRangeOnlyTokens, 0);
  assert.equal(byLane[0]?.cacheUnknownRange, null);
  assert.equal(byLane[1]?.priorEstimatedUsd, 2);
  assert.equal(byLane.reduce((sum, lane) => sum + lane.totalUsd, unmapped.totalUsd), 10);
  assert.equal(byLane.reduce((sum, lane) => sum + lane.priorTotalUsd, unmapped.priorTotalUsd), 5);

  const mixed = aggregateWindowLaneSpend(window.by_scope.map((row) => row.lane === " Beta lane "
    ? { ...row, cache_estimated_tokens: 3, cache_range_only_tokens: undefined } : row), lanes, mapScopeToLane);
  assert.equal(mixed.byLane[0]?.cacheRangeOnlyTokens, 1);
  assert.equal(mixed.byLane[0]?.totalUnpricedTokens, 9);
  assert.deepEqual(mixed.byLane[0]?.cacheUnknownRange, [1, 2]);
});

test("harness routes count cache-unknown calls once and retain unnamed model usage", (t) => {
  const store = PlatformStore.open(":memory:");
  t.after(() => store.close());
  const report = parseSemonSpendV2(semonSpendV2Fixture(semonFixtureTime, { range: "today" }));
  const row = report.window.by_harness_model[0]!;
  report.window.by_harness_model = [
    { ...row, priced_steps: 1, unpriced_steps: 0, cache_unknown: true, cache_unknown_steps: 1 },
    { ...row, harness: "claude", model: null, priced_steps: 0, unpriced_steps: 1, exact_usd: 0,
      antigravity_list_usd: 0, total_tokens: 5, unpriced_tokens: 5 },
    { ...row, harness: "claude", model: " ", priced_steps: 0, unpriced_steps: 1, exact_usd: 0,
      antigravity_list_usd: 0, total_tokens: 3, unpriced_tokens: 3 },
  ];

  const metrics = store.readFactoryMetricsForRange({ range: "today" }, semonFixtureTime);
  const cost = liveAnalyticsCost(store, { today: report, requested: report }, metrics, null);
  assert(cost.windowBreakdown && cost.unpriced && cost.completeDelta);
  assert.deepEqual(cost.windowBreakdown.byRoute.map(({ label, calls }) => [label, calls]), [["Codex", 1], ["Claude", 2]]);
  assert.deepEqual(cost.windowBreakdown.byModel.map(({ model }) => model), ["example-model"]);
  assert.equal(cost.unpriced.byHarness[0]?.tokens, cost.unpriced.totalTokens);
  assert.equal(cost.unpriced.byHarness[0]?.harness, "claude");
  assert.equal(cost.completeDelta.priorCompletedGoals, null);
  assert.equal(cost.completeDelta.priorMergedPrs, null);
  assert.equal(cost.completeDelta.priorCostPerGoalDone, null);
  assert.equal(cost.completeDelta.priorCostPerMergedPr, null);
});

test("Today shows selected-window exact spend, classified estimates, and partial pricing", (t) => {
  const store = PlatformStore.open(":memory:");
  t.after(() => store.close());
  for (const slug of ["active", "quiet", "range", "unknown"]) store.createLane({ slug, name: slug });
  const metrics = store.readFactoryMetricsForRange({ range: "today", tz: "Asia/Shanghai" }, semonFixtureTime);
  const raw = semonSpendV2Fixture(semonFixtureTime, { range: "today", tz: metrics.timeZone, todayUsd: 100 });
  const { window } = raw;
  const empty = {
    exact_usd: 0, metered_exact_usd: 0, metered_exact_plus_proxy_usd: 0, exact_plus_proxy_usd: 0, antigravity_list_usd: 0,
    total_tokens: 0, priced_steps: 0, unpriced_tokens: 0, unpriced_steps: 0, cache_unknown_tokens: 0, cache_unknown_steps: 0,
  };
  const exact = { ...empty, exact_usd: 4, metered_exact_usd: 4, metered_exact_plus_proxy_usd: 4, total_tokens: 10, priced_steps: 1 };
  const proxy = { ...exact, metered_exact_plus_proxy_usd: 6, exact_plus_proxy_usd: 6 };
  const range = { ...empty, cache_unknown_steps: 1, cache_unknown_tokens: 8, total_tokens: 8,
    cache_unknown_usd_range: [1, 3], usd_est: null };
  const unknown = { ...empty, unpriced_steps: 1, usd_est: null };
  const rawScope = window.by_scope[0]!;
  const rawModel = window.by_harness_model[0]!;
  const mixed = { ...proxy, cache_unknown_steps: 1, cache_unknown_tokens: 8, cache_unknown_usd_range: [1, 3],
    total_tokens: 18, usd_est: 6 };
  const modelRows = [
    { ...rawModel, ...unknown, harness: "claude", unpriced_steps: 0, unpriced_tokens: 1, total_tokens: 1 },
    { ...rawModel, ...empty, harness: "antigravity", antigravity_list_usd: 5, total_tokens: 20, prior_exact_usd: 0 },
  ];
  const view = (report: SemonSpendV2 | null) => liveAnalyticsCost(store, { today: report, requested: report }, metrics, undefined).todayBreakdown;
  assert.equal(view(null), null);

  const reportFor = (combined: boolean) => parseSemonSpendV2({ ...raw, window: { ...window,
    current: { ...mixed, unpriced_steps: 1, antigravity_list_usd: 5, total_tokens: 38,
      // This historical estimate is independent of the producer's known-cache proxy.
      cache_estimated_usd: 9, cache_estimated_tokens: 8, cache_estimated_steps: 1,
      cache_range_only_tokens: 0, cache_range_only_steps: 0 },
    prior_comparable: exact,
    by_scope: [
      { ...rawScope, ...proxy, lane: "active" },
      { ...rawScope, ...empty, usd_est: null, lane: "quiet" },
      { ...rawScope, ...range, lane: "range", prior_exact_usd: 0 },
      { ...rawScope, ...unknown, lane: "unknown" },
    ],
    by_harness_model: [...(combined
      ? [{ ...rawModel, ...mixed, cache_unknown: true }]
      : [{ ...rawModel, ...proxy, usd_est: 6 },
        { ...rawModel, ...range, cache_unknown_usd_range: undefined, usd_range: [1, 3], cache_unknown: true }]),
    ...modelRows],
  } });
  for (const combined of [false, true]) {
    const report = reportFor(combined);
    assert.equal(report.window.current.metered_exact_plus_proxy_usd, 6);
    assert.equal(report.window.current.cache_estimated_usd, 9);
    const cost = view(report);
    assert(cost);
    assert.deepEqual(cost.total, {
      exactUsd: 4, knownCacheProxyUsd: 2, cacheEstimatedUsd: 9, cacheUnknownRange: [1, 3], antigravityListUsd: 5, partial: true,
    });
    assert.equal(cost.priorExactUsd, null);
    assert.deepEqual(cost.byLane.map(({ lane, exactUsd, partial, cacheUnknownRange }) => [lane, exactUsd, partial, cacheUnknownRange]), [
      ["active", 4, false, null], ["range", null, true, [1, 3]], ["unknown", null, true, null], ["quiet", 0, false, null],
    ]);
    assert.deepEqual(cost.byModel.map(({ harness, model, exactUsd, knownCacheProxyUsd, partial, antigravityListUsd }) =>
      [harness, model, exactUsd, knownCacheProxyUsd, partial, antigravityListUsd]), [
      ["codex", "example-model", 4, 2, true, 0], ["claude", "example-model", null, 0, true, 0],
      ["antigravity", "example-model", null, 0, false, 5],
    ]);
    assert.deepEqual(cost.byModel[0]?.cacheUnknownRange, [1, 3]);
  }

  const report = reportFor(true);

  report.window.current = { ...report.window.prior_comparable, ...empty, cache_unknown_usd_range: null };
  assert.equal(view(report)?.total.exactUsd, 0);
  assert.equal(view(report)?.priorExactUsd, 4);
  report.window.prior_comparable.cache_unknown_steps = 1;
  assert.equal(view(report)?.priorExactUsd, null);
  report.window.prior_comparable.cache_unknown_steps = undefined;
  assert.equal(view(report)?.priorExactUsd, null);
  const nativeZero = { ...report.window.current, total_tokens: 10, priced_steps: 1 };
  report.window.current = nativeZero;
  assert.equal(view(report)?.total.exactUsd, 0);
  assert.equal(view(report)?.priorExactUsd, null);
  report.window.prior_comparable = { ...nativeZero, priced_steps: 0 };
  assert.equal(view(report)?.priorExactUsd, null);
  report.window.prior_comparable = nativeZero;
  assert.equal(view(report)?.priorExactUsd, 0);
  report.window.tz = "UTC";
  assert.equal(view(report), null);
});

test("Factory week spend components use the selected calendar window and cutoff", (t) => {
  const store = PlatformStore.open(":memory:");
  t.after(() => store.close());
  const now = semonFixtureTime;
  const raw = semonSpendV2Fixture(now, { range: "7d", tz: "Asia/Shanghai" });
  const today = parseSemonSpendV2(semonSpendV2Fixture(now, { range: "today" }));
  const metrics = store.readFactoryMetricsForRange({ range: "7d", tz: "Asia/Shanghai" }, now);
  const spend = (window: unknown, target = metrics) => projectFactorySpend(target, {
    today, requested: window === null ? null : parseSemonSpendV2({ ...raw, window }),
  }).spend;
  const legacy = spend(raw.window);
  assert.deepEqual([legacy.pricedUsd, legacy.knownCacheProxyUsd, legacy.antigravityListUsd], [4, 1, 2]);
  const noPrice = spend({ ...raw.window, current: {
    ...raw.window.current, exact_usd: 0, metered_exact_usd: 0, metered_exact_plus_proxy_usd: 0,
    exact_plus_proxy_usd: 0, antigravity_list_usd: 0, priced_steps: 0,
  } });
  assert.deepEqual([noPrice.pricedUsd, noPrice.knownCacheProxyUsd, noPrice.antigravityListUsd], [null, 0, 0]);
  for (const window of [null, { ...raw.window, range: "today" }, { ...raw.window, tz: "UTC" },
    { ...raw.window, to_date: "2026-12-03" }, { ...raw.window, end: "2026-12-04T11:00:00Z" }]) {
    const result = spend(window);
    assert.equal(result.knownCacheProxyUsd, undefined);
    assert.equal(result.antigravityListUsd, undefined);
  }
  const custom = store.readFactoryMetricsForRange({ from: "2026-12-02T12:00:00Z", to: now, tz: "Asia/Shanghai" }, now);
  assert.equal(spend(raw.window, custom).knownCacheProxyUsd, undefined);
});

test("Today leaves zero hours without pricing coverage missing in a fractional-offset zone", (t) => {
  const store = PlatformStore.open(":memory:");
  t.after(() => store.close());
  const tz = "Asia/Kolkata";
  const metrics = store.readFactoryMetricsForRange({ range: "today", tz }, semonFixtureTime);
  const raw = semonSpendV2Fixture(semonFixtureTime, { range: "today", granularity: "hour", tz: metrics.timeZone });
  const point = { ...raw.window.buckets[1]!, total_tokens: 0 };
  const covered = { ...raw.totals.today, exact_usd: 0, metered_exact_usd: 0, metered_exact_plus_proxy_usd: 0,
    antigravity_list_usd: 0, exact_plus_proxy_usd: 0, priced_steps: 1, unpriced_steps: 0 };
  const current = { ...covered, exact_usd: 4, metered_exact_usd: 4, metered_exact_plus_proxy_usd: 4,
    exact_plus_proxy_usd: 4, total_tokens: 20, priced_steps: 2 };
  const report = parseSemonSpendV2({ ...raw, window: { ...raw.window, current, buckets: [
    { ...point, bucket: "2026-12-04T15:00+05:30", partial: false },
    { ...point, bucket: "2026-12-04T16:00+05:30", total_tokens: 10, partial: false },
    { ...raw.window.buckets[0]!, bucket: "2026-12-04T17:00+05:30", partial: true },
  ] }, buckets: { ...raw.buckets, hourly_48h: [
    { ...covered, bucket: "2026-12-04T09", total_tokens: 0, priced_steps: 0 },
    { ...covered, bucket: "2026-12-04T10", total_tokens: 10 },
  ] } });
  const { series } = projectFactorySpend(metrics, { today: report, requested: report });
  const pointFor = (hour: string) => {
    const row = series.find(({ bucket }) => bucket === `2026-12-04T${hour}`);
    assert(row);
    return [row.pricedUsd, row.pricedSteps, row.unpricedSteps, row.spendObservedAt];
  };
  assert.deepEqual(pointFor("08"), [null, null, null, null]);
  assert.deepEqual(pointFor("09"), [null, null, null, null]);
  assert.deepEqual(pointFor("10"), [null, null, null, null]);
  assert.deepEqual(pointFor("11"), [4, null, null, semonFixtureTime]);
  assert.deepEqual(series.find(({ pricedUsd }) => pricedUsd === 4)?.spendInterval,
    { from: "2026-12-04T11:30:00.000Z", to: "2026-12-04T12:30:00.000Z" });
});

test("Today verifies the zone offset and keeps the actual start of a DST-shortened hour", (t) => {
  const store = PlatformStore.open(":memory:");
  t.after(() => store.close());
  const now = "2026-10-03T16:15:00Z";
  const tz = "Australia/Lord_Howe";
  const metrics = store.readFactoryMetricsForRange({ range: "today", tz }, now);
  const raw = semonSpendV2Fixture(now, { range: "today", granularity: "hour", tz: metrics.timeZone, windowDay: "2026-10-04" });
  const amount = raw.window.buckets[0]!;
  const report = parseSemonSpendV2({ ...raw, window: { ...raw.window, buckets: [
    { ...amount, bucket: "2026-10-04T02:00+11:00" },
    { ...amount, bucket: "2026-10-04T01:00+11:00" },
  ] } });
  const { series } = projectFactorySpend(metrics, { today: report, requested: report });
  const points = series.filter(({ pricedUsd }) => pricedUsd !== null);
  assert.equal(points.length, 1);
  assert.equal(points[0]?.pricedUsd, 4);
  assert.deepEqual(points[0]?.spendInterval, { from: "2026-10-03T15:30:00.000Z", to: "2026-10-03T16:00:00.000Z" });
});

test("Today leaves plan-only spend and unit costs unavailable", (t) => {
  const now = "2026-12-04T12:30:00Z";
  const store = PlatformStore.open(":memory:", { now: () => now });
  t.after(() => store.close());
  store.upsertGitHubMergedPrs([{ repository: "org/plan", number: 1, mergedAt: "2026-12-04T11:15:00Z" }]);
  const metrics = store.readFactoryMetricsForRange({ range: "today" }, now, undefined, false);
  const raw = semonSpendV2Fixture(now, { range: "today", granularity: "hour" });
  const catalog = { ...raw.window.current, exact_usd: 0, metered_exact_usd: 0, metered_exact_plus_proxy_usd: 0,
    exact_plus_proxy_usd: 3, antigravity_list_usd: 2, total_tokens: 10, priced_steps: 0, unpriced_steps: 0, unpriced_tokens: 0 };
  const empty = { ...catalog, exact_plus_proxy_usd: 0, antigravity_list_usd: 0, total_tokens: 0 };
  const report = parseSemonSpendV2({ ...raw, billing_headline: { ...raw.billing_headline,
    subscription_list_equivalent: [{ route: "antigravity", label: "Antigravity", kind: "point",
      today_usd: 3, prev_7d_daily_avg_usd: null }],
  }, window: { ...raw.window, current: catalog, buckets: [
    { ...empty, bucket: "2026-12-04T10:00Z", partial: false },
    { ...catalog, bucket: "2026-12-04T11:00Z", partial: false },
  ] }, buckets: { ...raw.buckets, hourly_48h: [
    { ...empty, bucket: "2026-12-04T10" }, { ...catalog, bucket: "2026-12-04T11" },
  ] } });
  const bundle = { today: report, requested: report };
  const { series, spend } = projectFactorySpend(metrics, bundle);
  assert.equal(series.find(({ bucket }) => bucket.endsWith("T10"))?.pricedUsd, 0);
  const plan = series.find(({ bucket }) => bucket.endsWith("T11"));
  assert.equal(plan?.mergedPrs, 1);
  assert.equal(plan?.pricedSteps, 0);
  assert.equal(plan?.pricedUsd, null);
  assert.equal(plan?.costPerMergedPr, null);
  assert.equal(spend.pricedUsd, null);
  assert.equal(spend.costPerMergedPr, null);
  const cost = liveAnalyticsCost(store, bundle, metrics, undefined);
  assert.deepEqual(cost.todayBreakdown?.total, { exactUsd: null, knownCacheProxyUsd: 0, cacheUnknownRange: null,
    antigravityListUsd: 2, partial: false });
  assert.equal(cost.todayCompare.currentUsd, null);
});

test("Today omits history-only models and uses classified Carbon fallback only at model scope", (t) => {
  const store = PlatformStore.open(":memory:");
  t.after(() => store.close());
  const metrics = store.readFactoryMetricsForRange({ range: "today", tz: "UTC" }, semonFixtureTime);
  const raw = semonSpendV2Fixture(semonFixtureTime, { range: "today" });
  const empty = { ...raw.window.by_harness_model[0]!, exact_usd: 0, metered_exact_usd: 0,
    metered_exact_plus_proxy_usd: 0, exact_plus_proxy_usd: 0, antigravity_list_usd: 0, usd_est: null,
    priced_steps: 0, unpriced_steps: 0, total_tokens: 0, unpriced_tokens: 0 };
  const report = parseSemonSpendV2({ ...raw, window: { ...raw.window, by_harness_model: [
    ...Array.from({ length: 11 }, (_, index) => ({ ...empty, model: `historic-${index}`, prior_exact_usd: 5 })),
    { ...empty, model: "observed-zero", total_tokens: 10, priced_steps: 1 },
    { ...empty, model: "unpriced", total_tokens: 100, unpriced_tokens: 100, unpriced_steps: 1 },
    { ...empty, harness: "antigravity", model: "gemini-4-carbon", total_tokens: 10, usd_est: 0.0000804 },
    { ...empty, harness: "antigravity", model: "gemini-4-carbon-mixed", total_tokens: 30, priced_steps: 1,
      antigravity_list_usd: 2, exact_plus_proxy_usd: 2, usd_est: 7 },
  ] } });
  const breakdown = () => liveAnalyticsCost(store, { today: report, requested: report }, metrics, undefined).todayBreakdown;
  const before = breakdown();
  assert(before);
  assert.deepEqual(before.byModel.map(({ model, exactUsd, antigravityListUsd, partial }) => [model, exactUsd, antigravityListUsd, partial]), [
    ["unpriced", null, 0, true], ["gemini-4-carbon-mixed", null, 2, false],
    ["gemini-4-carbon", null, 0, false], ["observed-zero", 0, 0, false],
  ]);
  report.billing_headline.subscription_list_equivalent.push({
    kind: "point", route: "antigravity", label: "Antigravity", today_usd: 7.0000804, prev_7d_daily_avg_usd: null,
  });
  const after = breakdown();
  assert(after);
  for (const [model, antigravityListUsd] of [["gemini-4-carbon", 0.0000804], ["gemini-4-carbon-mixed", 7]] as const) {
    assert.deepEqual(after.byModel.find((row) => row.model === model), { harness: "antigravity", model,
      exactUsd: null, knownCacheProxyUsd: 0, antigravityListUsd, cacheUnknownRange: null, partial: false });
  }
  assert.deepEqual(after.total, before.total);
  assert.deepEqual(after.byLane, before.byLane);
});

test("live lane spend sums scopes, preserves unassigned spend, and records zero for quiet lanes", (t) => {
  const store = PlatformStore.open(":memory:");
  t.after(() => store.close());
  const alpha = store.createLane({ slug: "alpha", name: "Alpha", ...owner("build-a", "alpha-root"), repositories: ["org/alpha"] });
  const beta = store.createLane({ slug: "beta", name: "Beta", repositories: ["org/beta"] });
  const quiet = store.createLane({ slug: "quiet", name: "Quiet" });
  const attribution = createScopeLaneMapper(store);
  const report = parseSemonSpendV2(semonSpendV2Fixture(semonFixtureTime, { todayUsd: 12 }));
  const sample = report.by_scope[0]!;
  const row = (scope: Scope, exact_usd: number, priced_steps: number, unpriced_steps: number,
    usd_est: number | null, prev_7d_daily_avg_usd: number | null): SemonSpendV2["by_scope"][number] =>
    ({ ...sample, ...scope, exact_usd, priced_steps, unpriced_steps, usd_est, prev_7d_daily_avg_usd });
  report.by_scope = [
    row(facts({ repo: "org/alpha" }), 4, 3, 1, 4, 1),
    row(facts({ host: "build-a", thread_id: "alpha-root" }), 2, 2, 2, null, 2),
    row(facts({ repo: "org/beta" }), 1, 1, 0, 0, null),
    row(facts({ repo: "local-example" }), 5, 4, 0, null, null),
  ];
  report.window.by_scope = report.by_scope.map((scope) => ({
    ...scope, exact_usd: scope.exact_usd * 2, prior_exact_usd: 0, prior_cache_estimated_usd: undefined,
  }));
  report.window.current.exact_usd = 24;
  for (const [rows, total] of [[report.by_scope, report.totals.today], [report.window.by_scope, report.window.current]] as const) {
    const byLane = aggregateLaneSpend(rows, attribution.mapScopeToLane);
    assert.deepEqual([...byLane.keys()], ["alpha", "beta", "unassigned"]);
    assert.equal([...byLane.values()].reduce((sum, lane) => sum + lane.exact_usd, 0), total.exact_usd);
  }

  const read = liveSpendReader(store, semonFixtureTime, { today: report, "7d": report, "30d": report }, attribution);
  const spend = (scopeId: string, period: "daily" | "weekly" | "monthly") => read({ scopeKind: "lane", scopeId, period, source: "semon" });
  assert.equal(spend(beta.id, "daily").preferredUsd, 1);
  for (const period of ["daily", "weekly"] as const) {
    const { preferredUsd, pricedSteps, unpricedCount, coverage } = spend(alpha.id, period);
    assert.deepEqual({ preferredUsd, pricedSteps, unpricedCount, coverage },
      { preferredUsd: period === "daily" ? 6 : 12, pricedSteps: 5, unpricedCount: 3, coverage: "partial" });
  }
  const { status, preferredUsd, pricedSteps, unpricedCount } = spend(quiet.id, "weekly");
  assert.deepEqual({ status, preferredUsd, pricedSteps, unpricedCount }, { status: "available", preferredUsd: 0, pricedSteps: 0, unpricedCount: 0 });
  assert.equal(spend(alpha.id, "monthly").status, "unavailable");
  assert.deepEqual(liveAnalyticsSpendDigest(report, attribution.mapScopeToLane).byLane, [
    { lane: "alpha", todayUsd: 4, prev7dDailyAvgUsd: 3 },
    { lane: "beta", todayUsd: 0, prev7dDailyAvgUsd: null },
    { lane: "unassigned", todayUsd: null, prev7dDailyAvgUsd: null },
  ]);
});

test("live digest aggregates lane and model scopes before ranking", (t) => {
  const store = PlatformStore.open(":memory:");
  t.after(() => store.close());
  for (const name of ["alpha", "beta", "gamma"]) store.createLane({ slug: name, name, repositories: [`org/${name}`] });
  const { mapScopeToLane } = createScopeLaneMapper(store);
  const report = parseSemonSpendV2(semonSpendV2Fixture());
  const scope = report.by_scope[0]!;
  report.by_scope = [
    { ...scope, repo: "org/gamma", usd_est: 5, total_tokens: 25 },
    { ...scope, repo: "github.com/org/alpha", usd_est: 2, total_tokens: 15, prev_7d_daily_avg_usd: null },
    { ...scope, repo: "org/beta", usd_est: 5, total_tokens: 30 },
    { ...scope, repo: "org/alpha", usd_est: 3, total_tokens: 10, prev_7d_daily_avg_usd: 1 },
    { ...scope, repo: null, usd_est: null, total_tokens: 1_000, prev_7d_daily_avg_usd: null },
  ];
  const modelScope = report.by_scope_model[0]!;
  const driver = (repo: string | null, harness: string, model: string, usd_est: number | null, total_tokens: number) =>
    ({ ...modelScope, repo, harness, model, usd_est, total_tokens });
  report.by_scope_model = [
    driver("org/beta", "claude", "a", 5, 30),
    driver("org/alpha", "codex", "b", 5, 30),
    driver("github.com/org/alpha", "codex", "a", 3, 20),
    driver("org/alpha", "codex", "a", 2, 10),
    driver("org/alpha", "claude", "a", 5, 30),
    driver("org/gamma", "codex", "a", 5, 25),
    driver(null, "codex", "a", null, 1_000),
  ];
  const lines = liveDigestCostLines({ today: report, "7d": report, "30d": null }, 0, String, mapScopeToLane);
  assert.match(lines.find((line) => line.includes("Tokens & estimated USD")) ?? "",
    /Lanes \(beta 30 tokens, \$5 vs \$2\/day · alpha 25 tokens, \$5 vs \$1\/day · gamma 25 tokens, \$5 vs \$2\/day · unassigned 1,000 tokens, unavailable vs unavailable\)/);
  assert.match(lines.find((line) => line.includes("Top 3 cost drivers")) ?? "",
    /Top 3 cost drivers\*\* · alpha \/ claude \/ a · \$5 \/ alpha \/ codex \/ a · \$5 \/ alpha \/ codex \/ b · \$5 · generated/);
  assert.deepEqual(liveAnalyticsSpendDigest(report, mapScopeToLane).byLane.map(({ lane }) => lane), ["alpha", "beta", "gamma", "unassigned"]);
});

test("listLaneMappedAgents returns only lane-owned or lane-linked agents", (t) => {
  const store = PlatformStore.open(":memory:");
  t.after(() => store.close());
  const alpha = store.createLane({ slug: "alpha", name: "Alpha" });
  const mappedByLane = store.upsertAgent({
    id: "mapped-worker", laneId: alpha.id, connectorKind: "t3", hostId: "build-a",
    externalRef: "env/worker-1", label: "Worker", role: "worker", status: "active",
  });
  const ownerAgent = store.upsertAgent({
    id: "owner-manager", connectorKind: "t3", hostId: "build-b",
    externalRef: "env/owner-1", label: "Owner", role: "manager", status: "active",
  });
  store.createLane({ slug: "beta", name: "Beta", ownerAgentId: ownerAgent.id });
  store.upsertAgent({
    id: "unmapped-agent", connectorKind: "t3", hostId: "build-c",
    externalRef: "env/other-1", label: "Unmapped", role: "worker", status: "idle",
  });

  assert.deepEqual(store.listLaneMappedAgents(), [
    { id: mappedByLane.id, laneId: alpha.id, hostId: "build-a", externalRef: "env/worker-1" },
    { id: ownerAgent.id, laneId: null, hostId: "build-b", externalRef: "env/owner-1" },
  ]);
});

test("liveSpendReader avoids scanning agents for team queries and builds the lane mapper lazily", (t) => {
  const store = PlatformStore.open(":memory:");
  t.after(() => store.close());
  const alpha = store.createLane({ slug: "alpha", name: "Alpha", repositories: ["org/alpha"] });
  const report = parseSemonSpendV2(semonSpendV2Fixture(semonFixtureTime, { range: "30d" }));
  const bundle = { today: report, "7d": report, "30d": report };
  const listLaneMappedAgents = t.mock.method(store, "listLaneMappedAgents");
  const listAgents = t.mock.method(store, "listAgents");

  const read = liveSpendReader(store, semonFixtureTime, bundle);
  const team = read({ scopeKind: "team", scopeId: null, period: "monthly", source: "semon" });
  assert.equal(team.status, "available");
  assert.equal(listLaneMappedAgents.mock.callCount(), 0);
  assert.equal(listAgents.mock.callCount(), 0);

  const lane = read({ scopeKind: "lane", scopeId: alpha.id, period: "daily", source: "semon" });
  assert.equal(lane.status, "available");
  assert.equal(listLaneMappedAgents.mock.callCount(), 1);
  assert.equal(listAgents.mock.callCount(), 0);

  read({ scopeKind: "lane", scopeId: alpha.id, period: "monthly", source: "semon" });
  assert.equal(listLaneMappedAgents.mock.callCount(), 1);
  assert.equal(listAgents.mock.callCount(), 0);
});
