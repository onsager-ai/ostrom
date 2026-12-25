import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, request } from "node:http";
import type { OutgoingHttpHeaders } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import { adoptionSnapshot, adoptionTraffic, blueskyPost, blueskyProfile, blueskyUri, vercelPageView } from "./adoption.fixture.ts";
import { offsetDay } from "./adoption.ts";
import { runOstromCli } from "./ostrom-cli.ts";
import { dispatchPlatformRequest, PlatformApiClient, PlatformApiError, startPlatformApiServer, type AnalyticsSummaryResponse } from "./api.ts";
import { availabilityReader } from "./availability.ts";
import { loadPlatformDisplayConfig, type PlatformDisplayConfig } from "./config.ts";
import { unknownBuild } from "./build.ts";
import { expectedHeldEstimates } from "./control-model-health.fixture.ts";
import { controlModelWindowMs } from "./control-model-rules.ts";
import { startPlatformDashboard } from "./dashboard.ts";
import type { generateOwnerDigest } from "./digest.ts";
import type { SourceFreshness } from "./freshness.ts";
import type { HostMetricsReadout } from "./host-metrics.ts";
import { createHttpToken } from "./http-tokens.ts";
import type { readLaneDetail } from "./lane-detail.ts";
import type { readPlatformHealth } from "./policy-observer.ts";
import { fixtureAccess, fixtureEnvironment, fixturePairCode, fixtureProject, fixtureProvider, fixtureThread, mockT3 } from "./m4-adapter.fixture.ts";
import { createServerWritePolicyConfig, verifyDecisionOwner, verifyOwnerActor } from "./m4-write-policy.ts";
import { createOperatorMcpHandler } from "./mcp.ts";
import type { OrchestratorHost } from "./orchestrator-adapter.ts";
import { pilotAttemptFixture, pilotHost, pilotReport } from "./pilot-attempts.fixture.ts";
import { datedAuditFixture } from "./quality-audits.fixture.ts";
import type { readSemonAnalytics } from "./semon-api.ts";
import { semonCheckpointsFixture, semonCommunicationFixture, semonCompletenessFixture, semonFixtureRepo, semonFixtureToken, semonFixtureUrl, semonPilotFixture,
  semonSpendCacheEstimateFixture, semonSpendFixture, semonSpendV2Fixture, semonSpendWindowFixture, semonTasksFixture } from "./semon-api.fixture.ts";
import { parseSemonSpendV2 } from "./semon-api.ts";
import { createSemonSpendClient } from "./semon-spend-client.ts";
import { emptySemonPricingPilot, semonPricingPilot } from "./spend.fixture.ts";
import { seedSpendObservation, spendObservationFixture } from "./spend-observation.fixture.ts";
import { semonDigestCost, semonDigestCostWithEstimates } from "./spend-digest-cost.fixture.ts";
import { M4AuditWriteError, PlatformStore, weekOf } from "./store.ts";
import type { OperatorAuditEntry, RecordOperatorAuditInput, T3PrInput, T3ThreadSnapshot } from "./store.ts";
import { dashboardSpendWindows, spendWindow } from "./types.ts";
import { controlModelRuleIds } from "./types.ts";
import type { AdoptionDetail, AdoptionSummary, Announcement, CalendarZone, ControlModelAdvisoryRecord, ControlModelEvaluationResult, ControlModelHealthSnapshot, Decision, DecisionAudit, DecisionVerification, FactoryMetrics, FactoryRangeMetrics, FrictionEntry, Goal, GoalAuditEvent, DashboardSpendWindow, Lane, LaneCheckpoint, SpendMethodShares, SpendRollup, T3PendingWait, T3ThreadPr } from "./types.ts";

const entry = {
  title: "Release approval", authority: "owner", urgency: "blocking_today",
  category: "release", recommendation: "Release after review", requestedBy: "product",
} as const;

test("configured spend endpoints share live Semon reports and leave stale SQLite spend hidden on a cold timeout", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "ostrom-live-spend-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const { tokenFile } = semonFixtureToken(directory);
  const now = new Date();
  const day = now.toISOString().slice(0, 10);
  const at = new Date(now.getTime() - 7 * 3_600_000).toISOString();
  const weeklyAt = new Date(Date.parse(at) + 60_000).toISOString();
  const monthlyAt = new Date(Date.parse(at) + 120_000).toISOString();
  const store = PlatformStore.open(":memory:", { now: () => now });
  const example = store.createLane({ slug: "example", name: "Example", repositories: [semonFixtureRepo] });
  const quiet = store.createLane({ slug: "quiet", name: "Quiet" });
  for (const lane of [example, quiet]) {
    store.upsertBudget({ scopeKind: "lane", scopeId: lane.id, period: "daily", spendSource: "semon", capUsd: 50, warnPct: 80 });
  }
  for (const period of ["weekly", "monthly"] as const) {
    store.upsertBudget({ scopeKind: "lane", scopeId: example.id, period, spendSource: "semon", capUsd: 50, warnPct: 80 });
  }
  seedSpendObservation(store, "unequal");
  const socketPath = join(directory, "api.sock");
  const requested = new Set<string>();
  let publish!: () => void;
  const ready = new Promise<void>((resolve) => { publish = resolve; });
  let allRequested!: () => void;
  const allRequestsStarted = new Promise<void>((resolve) => { allRequested = resolve; });
  // The blocked response forces the cold timeout. Keep the normal deadline
  // for the later Shanghai window, which queues behind three fresh reports.
  const api = await startPlatformApiServer({ store, socketPath, env: {
    OSTROM_SEMON_BASE_URL: semonFixtureUrl, OSTROM_SEMON_TOKEN_FILE: tokenFile,
  }, semonFetch: async (url) => {
    const params = new URL(String(url)).searchParams;
    const key = params.toString();
    assert(!requested.has(key), `duplicate Semon request ${key}`);
    requested.add(key);
    if (requested.size === 3) allRequested();
    await ready;
    const range = params.get("range");
    const report = semonSpendV2Fixture(range === "7d" ? weeklyAt : range === "30d" ? monthlyAt : at, {
      range, tz: params.get("tz")!,
      granularity: params.get("granularity") === "hour" ? "hour" : "day", windowDay: params.get("from") ?? day,
    });
    report.by_scope[0]!.exact_usd = 6;
    report.window.by_scope[0]!.exact_usd = range === "today" ? 6 : range === "7d" ? 13 : 29;
    // A headline copied from another report would carry the wrong totals.
    if (range !== "7d") report.totals["7d"].exact_usd = 999;
    else report.window.current.unpriced_tokens = 5;
    if (range !== "30d") report.totals["30d"].exact_usd = 999;
    return Response.json(report);
  } });
  t.after(async () => {
    await api.close();
    store.close();
  });
  const get = <T>(path: string) => new PlatformApiClient(socketPath).request<T>("GET", path);
  const targets = {
    dashboard: "/v1/dashboard", factory: "/v1/factory?range=7d", analytics: "/v1/analytics/summary",
    semon: "/v1/semon/analytics", team: "/v1/spend/summary?period=weekly&includeLanes=true",
    health: "/v1/health/summary", lane: "/v1/lanes/example/detail", digest: "/v1/digest?window=13:00Z",
    controlModel: "/v1/control-model/health", compact: "/v1/health/summary?compact=true", monthly: "/v1/spend/summary?period=monthly&includeLanes=true",
  };
  const readAll = async () => Object.fromEntries(await Promise.all(Object.entries(targets)
    .map(async ([name, path]) => [name, await get<Record<string, any>>(path)])));
  const cold = await readAll();
  assert.equal(cold.controlModel?.costPerDeliverable.status, "missing");
  assert.deepEqual(cold.controlModel?.costPerDeliverable.proxyAndRangeEstimates, expectedHeldEstimates);
  assert(cold.dashboard?.spend.windows.every(({ usdEst }: DashboardSpendWindow) => usdEst === null));
  assert.equal(cold.dashboard?.spend.observedAt, undefined);
  assert.equal(cold.factory?.todayPricedUsd, null);
  assert.equal(cold.factory?.spend.observedAt, null);
  assert(cold.factory?.series.every(({ pricedUsd, spendObservedAt }: { pricedUsd: unknown; spendObservedAt: unknown }) =>
    pricedUsd === null && spendObservedAt === null));
  assert.equal(cold.analytics?.cost.digest, null);
  assert.equal(cold.semon?.spend, null);
  for (const name of ["team", "health", "lane"]) {
    const summary = name === "team" ? cold[name] : cold[name]?.spend;
    assert.equal(summary.status, "unavailable");
    assert.equal(summary.observedAt, undefined);
    assert.equal(summary.rollupPaused, false);
  }
  assert.match(cold.digest?.markdown, /Spend: unavailable\.[\s\S]*Semon cost readout unavailable\./);
  assert.equal(cold.compact?.spendAvailable, false);
  assert.deepEqual(requested, new Set(["range=today&granularity=hour&tz=UTC"]));
  publish();
  // Let the queued refreshes start before the warm HTTP requests begin their timeout.
  await allRequestsStarted;
  const warm = await readAll();
  assert.deepEqual(requested, new Set(["range=today&granularity=hour&tz=UTC", "range=7d&granularity=day&tz=UTC",
    "range=30d&granularity=day&tz=UTC"]));
  assert.equal(warm.controlModel?.mode, "shadow_readout");
  assert.equal(warm.controlModel?.actuationEnabled, false);
  const cost = warm.controlModel?.costPerDeliverable as ControlModelHealthSnapshot["costPerDeliverable"];
  assert.deepEqual([cost.exactRealCompute.status, cost.exactRealCompute.usd7d, cost.exactRealCompute.usdToday], ["stale", 44, 0]);
  assert.deepEqual([cost.flatSubscriptionShadow.status, cost.flatSubscriptionShadow.listUsd7d, cost.flatSubscriptionShadow.listUsdToday],
    ["stale", 2, 2]);
  assert.deepEqual(cost.proxyAndRangeEstimates, expectedHeldEstimates);
  assert.equal(warm.controlModel?.costPerDeliverable.observedAt, weeklyAt);
  assert.equal(warm.controlModel?.coordinationLoad.status, "missing");
  assert.equal(warm.dashboard?.spend.observedAt, at);
  assert.equal(warm.dashboard?.timeZone, "UTC");
  assert.equal(warm.dashboard?.spend.windows.find(({ key }: DashboardSpendWindow) => key === "yesterday").usdEst, 6);
  assert.equal(warm.dashboard?.spend.planSpend.monthlyUsd, 250);
  assert.equal(warm.dashboard?.spend.planSpend.observedAt, at);
  assert.equal(warm.factory?.todayPricedUsd, 4);
  assert.equal(warm.factory?.spend.pricedUsd, 4);
  assert.equal(warm.factory?.spend.todayObservedAt, at);
  assert.equal(warm.factory?.series.find(({ pricedUsd }: { pricedUsd: unknown }) => pricedUsd === 4).spendObservedAt, weeklyAt);
  assert.equal(warm.factory?.series.at(-1).spendObservedAt, null);
  assert.equal(warm.factory?.series.at(-1).pricedUsd, null);
  assert.equal(warm.analytics?.cost.digest.generatedAtUtc, at);
  assert.deepEqual(warm.analytics?.cost.digest.byLane, [{ lane: "example", todayUsd: 4, prev7dDailyAvgUsd: 2 }]);
  assert.equal(warm.analytics?.cost.digest.byRoute[0].route, "direct-api");
  assert.equal(warm.analytics?.cost.completeDelta.priorPricedUsd, 3);
  assert.equal(warm.analytics?.cost.windowBreakdown.comparisonBasis, "semon_window");
  assert.equal(warm.analytics?.cost.unpriced.unpricedTokens, 5);
  assert.equal(warm.analytics?.cost.todayUnpriced.unpricedTokens, 8);
  assert.equal(warm.analytics?.cost.todayCompare.priorUsd, 3);
  assert.equal(warm.analytics?.todayPricedUsd, 4);
  assert.equal(warm.semon?.spend.schema, "semon-analytics-spend/v2");
  assert.equal(warm.semon?.spend.pricingCoverage.today.priced_steps, undefined);
  assert.equal(warm.team?.preferredUsd, 44);
  assert.equal(warm.team?.observedAt, weeklyAt);
  assert.equal(warm.monthly?.preferredUsd, 126);
  assert.equal(warm.monthly?.observedAt, monthlyAt);
  assert.deepEqual(warm.team?.lanes.find(({ laneId }: { laneId: string }) => laneId === quiet.id),
    { laneId: quiet.id, preferredUsd: 0, coverage: "complete", observedAt: weeklyAt });
  for (const [period, endpoint, preferredUsd, observedAt] of [
    ["weekly", warm.team, 13, weeklyAt], ["monthly", warm.monthly, 29, monthlyAt],
  ] as const) {
    assert.deepEqual(endpoint?.lanes.find(({ laneId }: { laneId: string }) => laneId === example.id),
      { laneId: example.id, preferredUsd, coverage: "complete", observedAt });
    for (const view of [warm.dashboard, warm.health, warm.digest?.sections, warm.lane]) {
      const matches = view?.budgets.filter((budget: { scopeId: string; period: string }) =>
        budget.scopeId === example.id && budget.period === period);
      assert.equal(matches.length, 1);
      assert.equal(matches[0].spend.preferredUsd, preferredUsd);
      assert.equal(matches[0].spend.observedAt, observedAt);
    }
  }
  for (const endpoint of [warm.dashboard, warm.health]) {
    const daily = endpoint?.budgets.find(({ scopeId, period }: { scopeId: string; period: string }) =>
      scopeId === example.id && period === "daily").spend;
    assert.equal(daily.preferredUsd, 6);
    assert.equal(daily.since, `${day}T00:00:00.000Z`);
    const zero = endpoint?.budgets.find(({ scopeId }: { scopeId: string }) => scopeId === quiet.id).spend;
    assert.deepEqual({
      status: zero.status, preferredUsd: zero.preferredUsd, usdEst: zero.usdEst, observedAt: zero.observedAt,
      coverage: zero.coverage, rollupPaused: zero.rollupPaused,
    }, { status: "available", preferredUsd: 0, usdEst: 0, observedAt: at, coverage: "complete", rollupPaused: false });
  }
  assert.equal(warm.health?.spend.preferredUsd, 126);
  assert.equal(warm.health?.spend.observedAt, monthlyAt);
  assert.equal(warm.compact?.spendAvailable, true);
  assert.equal(warm.lane?.spend.preferredUsd, 13);
  assert.equal(warm.lane?.spend.observedAt, weeklyAt);
  assert(warm.digest?.markdown.includes(at));
  assert.match(warm.digest?.markdown, /Top 3 cost drivers\*\* · example \/ codex \/ example-model · \$4/);
  assert.match(warm.digest?.markdown, /daily cap USD 50 · Estimated USD 6 · as of/);
  assert(warm.digest?.markdown.includes(`weekly cap USD 50 · Estimated USD 13 · as of ${weeklyAt}`));
  assert(warm.digest?.markdown.includes(`monthly cap USD 50 · Estimated USD 29 · as of ${monthlyAt}`));
  assert.doesNotMatch(warm.digest?.markdown, /rollup paused/);
  const historicalDay = offsetDay(day, -1);
  const hourly = await get<FactoryRangeMetrics>(`/v1/factory?from=${historicalDay}&to=${day}&tz=asia%2Fshanghai&granularity=hour`);
  assert(requested.has(`from=${historicalDay}&to=${historicalDay}&granularity=hour&tz=Asia%2FShanghai`));
  const pricedHour = hourly.series.find(({ bucket }) => bucket === `${historicalDay}T06`);
  const unpricedHour = hourly.series.find(({ bucket }) => bucket === `${historicalDay}T07`);
  assert.equal(pricedHour?.pricedUsd, 4);
  assert.equal(pricedHour?.spendObservedAt, at);
  assert.equal(unpricedHour?.partial, true);
  assert.equal(unpricedHour?.pricedUsd, null);
  assert.equal(unpricedHour?.spendObservedAt, null);

  store.upsertGitHubMergedPrs([{ repository: "example-org/health-fixture", number: 1, mergedAt: at }]);
  const cli = async (...flags: string[]) => {
    let output = "";
    const code = await runOstromCli(["--socket", socketPath, "control-model", "health", ...flags], {
      stdout: { write: (text) => { output += text; } },
    });
    assert.equal(code, 0);
    return output;
  };
  const text = await cli();
  assert.match(text, /exact real \[stale\] \$44\.00\/PR · flat-plan shadow \[stale\] \$2\.00\/PR · proxy & cache-unknown band \[missing\] · band held after 3 QA fails on legacy-producer rollups/);
  assert(text.includes(`observed ${weeklyAt} (6h old)`));
  assert.doesNotMatch(text, /\$46\.00\/PR/);
  const json = JSON.parse(await cli("--json")) as ControlModelHealthSnapshot;
  assert.deepEqual(json.costPerDeliverable.proxyAndRangeEstimates, expectedHeldEstimates);
});

test("owner spend endpoints share the requested zone and its Today window", async (t) => {
  const cases = [
    ["Asia/Shanghai", "2026-12-07T18:30:00Z", "2026-12-08", "2026-12-07T16:00:00.000Z"],
    ["America/Los_Angeles", "2026-12-08T04:30:00Z", "2026-12-07", "2026-12-07T08:00:00.000Z"],
    [undefined, "2026-12-08T04:30:00Z", "2026-12-08", "2026-12-08T00:00:00.000Z"],
  ] as const;
  for (const [tz, at, day, midnight] of cases) await t.test(tz ?? "UTC fallback", async (t) => {
    t.mock.timers.enable({ apis: ["Date"], now: Date.parse(at) });
    const directory = mkdtempSync(join(tmpdir(), "ostrom-viewer-spend-"));
    t.after(() => rmSync(directory, { recursive: true, force: true }));
    const { tokenFile } = semonFixtureToken(directory);
    const requests: [string, string][] = [];
    let fail = false;
    const { store, client } = await fixture(t, () => at, {
      OSTROM_SEMON_BASE_URL: semonFixtureUrl, OSTROM_SEMON_TOKEN_FILE: tokenFile,
    }, undefined, async (url) => {
      const query = new URL(String(url)).searchParams;
      const zone = query.get("tz")!;
      const range = query.get("range")!;
      requests.push([zone, range]);
      if (fail) return new Response(null, { status: 503 });
      const report = semonSpendWindowFixture(at, { tz: zone, range, windowDay: day, todayUsd: 17,
        granularity: range === "today" ? "hour" : "day" });
      if (tz !== undefined) return Response.json(report);
      const { by_route: _routes, ...window } = report.window;
      return Response.json({ ...report, window });
    });
    const alpha = store.createLane({ slug: "alpha", name: "Alpha lane" });
    store.createLane({ slug: "beta", name: "Beta lane" });
    store.createLane({ slug: "gamma", name: "Gamma lane", status: "paused", repositories: [semonFixtureRepo] });
    store.setGoal({ laneId: alpha.id, statement: "Finish a goal", metricName: "Goals", metricTarget: 1 });
    store.completeGoal(alpha.id);
    store.upsertGitHubMergedPrs([
      { repository: "org/example", number: 1, mergedAt: midnight },
      { repository: "org/example", number: 2, mergedAt: new Date(Date.parse(midnight) - 86_400_000).toISOString() },
    ]);
    const expectedZone = tz ?? "UTC";
    const zoned = (path: string) => tz === undefined ? path : `${path}${path.includes("?") ? "&" : "?"}tz=${encodeURIComponent(tz)}`;
    const get = <T>(path: string) => client.request<T>("GET", zoned(path));
    const readViews = () => Promise.all([
      get<FactoryRangeMetrics>("/v1/factory?range=today"),
      get<AnalyticsSummaryResponse>("/v1/analytics/summary?range=today"),
      get<ReturnType<typeof readSemonAnalytics>>("/v1/semon/analytics"),
      get<{ spend: { windows: (DashboardSpendWindow & { stale: boolean })[] } }>("/v1/dashboard"),
      get<{ preferredUsd: number; since: string; stale: boolean }>("/v1/spend/summary?period=daily"),
    ]);
    const [factory, analytics, semon, dashboard, spend] = await readViews();
    const current = semon.spend?.window?.current.exact_usd;
    assert.equal(current, 4);
    assert.equal(semon.spend?.window?.tz, expectedZone);
    assert.equal(factory.todayTimeZone, expectedZone);
    assert.equal(factory.todaySpendDate, day);
    assert.equal(factory.todayPricedUsd, current);
    assert.equal(factory.spend.pricedUsd, current);
    assert.equal(factory.spend.costPerMergedPr, null);
    assert.equal(factory.spend.prCostWindowUnverified, true);
    assert.equal(factory.spend.completedGoals, 1);
    assert.equal(factory.spend.mergedPrs, 1);
    assert.equal(analytics.spend.pricedUsd, current);
    assert.deepEqual(analytics.delivery.repositoryWindow?.current, {
      from: midnight, to: new Date(Date.parse(at) + 1).toISOString(), total: 1,
    });
    assert.deepEqual(analytics.cost.todayCompare, { currentUsd: current, priorUsd: 3, mode: "same_time_yesterday" });
    const { completeDelta, windowBreakdown, unpriced, todayUnpriced } = analytics.cost;
    assert(completeDelta && windowBreakdown && unpriced);
    assert.equal(completeDelta.comparisonBasis, "same_time_yesterday");
    assert.equal(completeDelta.completedGoals, undefined);
    assert.equal(completeDelta.priorCompletedGoals, null);
    assert.equal(completeDelta.mergedPrs, 1);
    assert.equal(completeDelta.priorMergedPrs, 1);
    assert.equal(completeDelta.costPerMergedPr, null);
    assert.equal(completeDelta.priorCostPerMergedPr, null);
    assert.equal(analytics.spend.completedGoals, 1);
    assert.equal(analytics.spend.mergedPrs, 1);
    assert.equal(windowBreakdown.comparisonBasis, completeDelta.comparisonBasis);
    assert.equal(windowBreakdown.timeZone, expectedZone);
    const { byLane, unmapped, byModel, byRoute } = windowBreakdown;
    assert.deepEqual(byLane.map(({ name, status, exactUsd, totalUnpricedTokens }) => [name, status, exactUsd, totalUnpricedTokens]),
      [["Alpha lane", "active", 3, 0], ["Beta lane", "active", 0, 12], ["Gamma lane", "paused", 0, 0]]);
    assert.equal(byLane.reduce((sum, row) => sum + row.exactUsd, unmapped.exactUsd), completeDelta.pricedUsd);
    assert.equal(byLane.reduce((sum, row) => sum + row.priorExactUsd, unmapped.priorExactUsd), completeDelta.priorPricedUsd);
    assert.deepEqual(byModel.map(({ model }) => model), ["example-model", "beta-model", "gamma-model"]);
    assert.deepEqual(byModel[0], { harness: "codex", model: "example-model", exactUsd: 4, priorExactUsd: 3,
      estimatedUsd: 0, totalUsd: 4, priorEstimatedUsd: 0, priorTotalUsd: 3, usdEstimated: false,
      antigravityListUsd: 0, totalTokens: 14, pricedSteps: 3, unpricedSteps: 0, unpricedTokens: 0, cacheUnknownTokens: 4,
      cacheRangeOnlyTokens: 4, totalUnpricedTokens: 4, cacheUnknownRange: [1, 2] });
    assert.deepEqual(unpriced, {
      totalTokens: 12, unpricedTokens: 8, cacheUnknownTokens: 4, cacheRangeOnlyTokens: 4,
      estimatedTokens: 0, estimatedUsd: 0, cacheUnknownRange: [1, 2], antigravityListUsd: 2,
      byHarness: [
        { harness: "gamma", tokens: 8, unpricedTokens: 8, cacheUnknownTokens: 0, cacheUnknownRange: null },
        { harness: "codex", tokens: 4, unpricedTokens: 0, cacheUnknownTokens: 4, cacheUnknownRange: [1, 2] },
      ],
    });
    assert.deepEqual(todayUnpriced, unpriced);
    if (tz !== undefined) {
      assert.deepEqual(byRoute, [
        { label: "Codex", access: "subscription", calls: 2, usdEst: 4, usdRange: [1, 2], unpricedTokens: 4, source: "window_route" },
        { label: "Google AI Ultra", access: "subscription", calls: 2, usdEst: 3, usdRange: [1, 3], unpricedTokens: 0, source: "window_route" },
        { label: "Example Api", access: "api", calls: 1, usdEst: 1, usdRange: null, unpricedTokens: 0, source: "window_route" },
        { label: "Other", access: "other", calls: 3, usdEst: null, usdRange: [1, 3], unpricedTokens: 0, source: "window_route" },
      ]);
    } else {
      assert.deepEqual(byRoute, [
        { label: "Codex", access: "subscription", calls: 4, exactUsd: 4, listEstUsd: 0, usdEst: 4, usdRange: [1, 2],
          unpricedTokens: 4, source: "window_harness" },
        { label: "Google AI Ultra", access: "subscription", calls: 0, exactUsd: 0, listEstUsd: 2, usdEst: 2, usdRange: null,
          unpricedTokens: 0, source: "window_harness" },
        { label: "Other", access: "other", calls: 5, exactUsd: 0, listEstUsd: 0, usdEst: null, usdRange: null,
          unpricedTokens: 8, source: "window_harness" },
      ]);
    }
    assert.equal(dashboard.spend.windows.find(({ key }) => key === "today")?.since, midnight);
    assert.equal(dashboard.spend.windows.find(({ key }) => key === "today")?.until, new Date(at).toISOString());
    assert.equal(dashboard.spend.windows.find(({ key }) => key === "today")?.usdEst, 7);
    assert.equal(dashboard.spend.windows.find(({ key }) => key === "yesterday")?.usdEst, 6);
    assert.equal(spend.since, midnight);
    assert.equal(spend.preferredUsd, current);
    assert.deepEqual(requests.splice(0).sort(), ["30d", "7d", "today"].map((range) => [expectedZone, range]));

    t.mock.timers.setTime(Date.parse(at) + 60_001);
    fail = true;
    const [cachedFactory, cachedAnalytics, cachedSemon, cachedDashboard, cachedSpend] = await readViews();
    assert(cachedFactory.spend.todayStale && cachedFactory.spend.stale && cachedAnalytics.spend.stale);
    assert(cachedSemon.spend?.stale);
    assert(cachedDashboard.spend.windows.every(({ stale }) => stale));
    assert(cachedSpend.stale);

    for (const path of ["/v1/dashboard", "/v1/factory", "/v1/analytics/summary", "/v1/semon/analytics", "/v1/spend/summary"]) {
      await assert.rejects(client.request("GET", `${path}?tz=Bad%2FZone`), { status: 400 });
      await assert.rejects(client.request("GET", `${path}?tz=UTC&tz=UTC`), { status: 400, message: "duplicate tz" });
    }
  });
});

test("Factory and Analytics include cache estimates in metered spend and verify unit cost bounds", async (t) => {
  for (const mode of ["combined route estimate", "cache-only route estimate", "harness fallback", "earlier spend cutoff"]) await t.test(mode, async (t) => {
    const at = "2026-12-04T16:30:00.000Z";
    t.mock.timers.enable({ apis: ["Date"], now: Date.parse(at) });
    const directory = mkdtempSync(join(tmpdir(), "ostrom-cache-estimates-"));
    t.after(() => rmSync(directory, { recursive: true, force: true }));
    const { tokenFile } = semonFixtureToken(directory);
    const { store, client } = await fixture(t, () => at, {
      OSTROM_SEMON_BASE_URL: semonFixtureUrl, OSTROM_SEMON_TOKEN_FILE: tokenFile,
    }, undefined, async (url) => {
      const range = new URL(String(url)).searchParams.get("range")!;
      const report = semonSpendCacheEstimateFixture(at, { range, granularity: range === "today" ? "hour" : "day" });
      const { by_route: routes, ...baseWindow } = report.window;
      const end = mode === "earlier spend cutoff" ? "2026-12-04T16:20:00.000Z" : "2026-12-04T16:30:00.001Z";
      const window = { ...baseWindow, start: "2026-12-04T00:00:00.000Z", end, as_of: "2026-12-04T16:30:00.001Z" };
      if (mode === "harness fallback") return Response.json({ ...report, window });
      const usd_est = mode === "cache-only route estimate" ? null : 10;
      return Response.json({ ...report, window: {
        ...window, by_route: [{ ...routes[1]!, usd_est }, ...routes.slice(2)],
      } });
    });
    const alpha = store.createLane({ slug: "alpha", name: "Alpha" });
    store.createLane({ slug: "beta", name: "Beta lane" });
    store.setGoal({ laneId: alpha.id, statement: "Ship", metricName: "Releases", metricTarget: 1 });
    store.completeGoal(alpha.id);
    store.upsertGitHubMergedPrs([
      { repository: semonFixtureRepo, number: 1, mergedAt: "2026-12-04T15:00:00.000Z" },
      { repository: semonFixtureRepo, number: 2, mergedAt: "2026-12-03T00:00:00.000Z" },
      ...(mode === "earlier spend cutoff" ? [{ repository: semonFixtureRepo, number: 3, mergedAt: at }] : []),
    ]);
    const factory = await client.request<FactoryRangeMetrics>("GET", "/v1/factory?range=today");
    assert.equal(factory.todayPricedUsd, 10);
    assert.equal(factory.spend.pricedUsd, 10);
    assert.equal(factory.spend.estimatedUsd, 6);
    assert.equal(factory.spend.usdEstimated, true);
    assert.equal(factory.countedThrough, "2026-12-04T16:30:00.001Z");
    assert.equal(factory.spend.completedGoals, 1);
    assert.equal(factory.spend.costPerGoalDone, mode === "earlier spend cutoff" ? null : 10);
    assert.equal(factory.spend.goalCostWindowUnverified, mode === "earlier spend cutoff" ? true : undefined);
    assert.equal(factory.spend.mergedPrs, mode === "earlier spend cutoff" ? 2 : 1);
    assert.equal(factory.spend.costPerMergedPr, factory.spend.costPerGoalDone);
    assert.equal(factory.spend.prCostWindowUnverified, factory.spend.goalCostWindowUnverified);
    const pricedHour = factory.series.find(({ bucket }) => bucket === "2026-12-04T15");
    assert.equal(pricedHour?.pricedUsd, 6);
    assert.equal(pricedHour?.mergedPrs, 1);
    assert.equal(pricedHour?.costPerMergedPr, null);

    const analytics = await client.request<AnalyticsSummaryResponse>("GET", "/v1/analytics/summary?range=today");
    assert.equal(analytics.spend.pricedUsd, 10);
    const { completeDelta, windowBreakdown, unpriced, todayCompare } = analytics.cost;
    assert(completeDelta && windowBreakdown && unpriced);
    assert.deepEqual(todayCompare, {
      currentUsd: 10, priorUsd: 5, estimatedUsd: 6, priorEstimatedUsd: 2, mode: "same_time_yesterday",
    });
    assert.equal(completeDelta.pricedUsd, 10);
    assert.equal(completeDelta.priorPricedUsd, 5);
    assert.equal(completeDelta.costPerGoalDone, factory.spend.costPerGoalDone);
    assert.equal(completeDelta.priorCostPerGoalDone, null);
    assert.equal(completeDelta.estimatedUsd, 6);
    assert.equal(completeDelta.priorEstimatedUsd, 2);
    assert.equal(completeDelta.costPerMergedPr, factory.spend.costPerMergedPr);
    assert.equal(completeDelta.priorCostPerMergedPr, null);
    assert.equal(completeDelta.priorPrCostWindowUnverified, true);
    assert.equal(completeDelta.priorMergedPrs, 1);
    const priorHour = analytics.delivery.priorRange?.series.find(({ bucket }) => bucket === "2026-12-03T00");
    assert.equal(priorHour?.pricedUsd, 2);
    assert.equal(priorHour?.costPerMergedPr, 2);
    const { byLane, byModel, byRoute, unmapped } = windowBreakdown;
    assert.equal(byLane.reduce((sum, row) => sum + row.totalUsd, unmapped.totalUsd), completeDelta.pricedUsd);
    assert.equal(byLane.reduce((sum, row) => sum + row.priorTotalUsd, unmapped.priorTotalUsd), completeDelta.priorPricedUsd);
    assert.equal(byModel[0]?.exactUsd, 4);
    assert.equal(byModel[0]?.totalUsd, 10);
    assert.equal(byModel[0]?.totalUnpricedTokens, 0);
    assert.equal(byModel[0]?.cacheUnknownRange, null);
    assert.equal(unpriced.totalTokens, 8);
    assert.equal(unpriced.estimatedTokens, 4);
    assert.equal(unpriced.estimatedUsd, 6);
    assert.equal(unpriced.cacheRangeOnlyTokens, 0);
    assert.equal(unpriced.cacheUnknownRange, null);
    assert.deepEqual(unpriced.byHarness.map(({ harness }) => harness), ["gamma"]);
    const estimateSource = {
      harness: "codex", model: null, route: null, fallbackLevel: "harness",
      windowDays: 7, windowStart: "2026-11-27", windowEnd: "2026-12-03", sampleSize: 12,
      backtestErrorPct: -5, backtestWindowStart: "2026-11-20", backtestWindowEnd: "2026-11-26", backtestSampleSize: 8,
    };
    const estimateSources = [
      estimateSource, { ...estimateSource, model: "example-model", route: "codex", fallbackLevel: "model", backtestErrorPct: 10 },
    ];
    assert.deepEqual(unpriced.estimateSources, estimateSources);
    assert.deepEqual(byModel[0]?.estimateSources, estimateSources);
    assert.deepEqual(byLane.find(({ lane }) => lane === "beta")?.estimateSources, estimateSources);
    assert.equal(byLane.find(({ lane }) => lane === "alpha")?.estimateSources, undefined);
    const codex = byRoute.find(({ label }) => label === "Codex");
    assert(codex);
    assert.equal(codex.usdEst, mode === "cache-only route estimate" ? 6 : 10);
    assert.equal(codex.estimatedUsd, 6);
    assert.equal(codex.usdEstimated, true);
    assert.equal(codex.unpricedTokens, 0);
    assert.equal(codex.usdRange, null);
  });
});

test("live Factory and Analytics spend respect rolling and custom range boundaries", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "ostrom-live-range-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const { tokenFile } = semonFixtureToken(directory);
  const at = new Date(Date.now() - 3_600_000).toISOString();
  const requested: string[] = [];
  const { store, client } = await fixture(t, () => at, {
    OSTROM_SEMON_BASE_URL: semonFixtureUrl, OSTROM_SEMON_TOKEN_FILE: tokenFile,
  }, undefined, async (url) => {
    const params = new URL(String(url)).searchParams;
    requested.push(params.toString());
    const report = semonSpendV2Fixture(at, { range: params.get("range"),
      granularity: params.get("granularity") === "hour" ? "hour" : "day", windowDay: params.get("from") ?? at.slice(0, 10) });
    report.window.current.exact_usd = 90;
    report.totals["24h"].unpriced_steps = 7;
    report.window.buckets = report.window.buckets.map((row, index) => ({
      ...row, exact_usd: index === 0 ? 4 : 80, cache_estimated_usd: index === 0 ? 2 : 16,
      bucket: row.bucket.replace("+00:00", "Z"),
    }));
    return Response.json({
      ...report, totals: { ...report.totals, "24h": { ...report.totals["24h"], cache_estimated_usd: 3 } },
    });
  });
  const lane = store.createLane({ slug: "range", name: "Range" });
  store.setGoal({ laneId: lane.id, statement: "Ship", metricName: "Releases", metricTarget: 1, weekStart: weekOf(at) });
  store.completeGoal(lane.id, { metricCurrent: 1 });
  store.upsertGitHubMergedPrs([{ repository: "example/range", number: 1, mergedAt: at }]);
  for (const query of [
    "from=2026-11-01T12:00:00Z&to=2026-11-08T12:00:00Z&granularity=hour",
    "from=2026-08-01T12:00:00Z&to=2026-10-30T12:00:00Z&granularity=day",
  ]) {
    const factory = await client.request<FactoryRangeMetrics>("GET", `/v1/factory?${query}`);
    assert.equal(factory.spend.pricedUsd, null);
    const summary = await client.request<AnalyticsSummaryResponse>("GET", `/v1/analytics/summary?${query}`);
    assert.equal(summary.spend.pricedUsd, null);
    assert.equal(summary.cost.completeDelta, null);
    assert(summary.delivery && summary.quality && summary.adoption);
  }
  assert.deepEqual(requested.sort(), [
    "range=30d&granularity=day&tz=UTC", "range=7d&granularity=day&tz=UTC", "range=today&granularity=hour&tz=UTC",
  ]);

  const rolling = await client.request<FactoryRangeMetrics>("GET", "/v1/factory?range=24h");
  assert.equal(rolling.spend.pricedUsd, 19);
  assert.equal(rolling.spend.estimatedUsd, 3);
  assert.equal(rolling.spend.pricedSteps, 3);
  assert.equal(rolling.spend.unpricedSteps, 7);
  assert.equal(rolling.spend.costPerGoalDone, null);
  assert.equal(rolling.spend.goalCostWindowUnverified, true);
  assert.equal(rolling.spend.mergedPrs, 1);
  assert.equal(rolling.spend.costPerMergedPr, null);
  const rollingAnalytics = await client.request<AnalyticsSummaryResponse>("GET", "/v1/analytics/summary?range=24h");
  assert.equal(rollingAnalytics.spend.pricedUsd, 19);
  assert.equal(rollingAnalytics.cost.completeDelta, null);
  assert.equal(rollingAnalytics.cost.windowBreakdown, null);
  assert.equal(rollingAnalytics.cost.unpriced, null);
  assert(rollingAnalytics.cost.todayUnpriced);

  const subDay = "from=2026-12-01T14:00:00Z&to=2026-12-01T15:00:00Z";
  store.upsertGitHubMergedPrs([{ repository: "example/range", number: 2, mergedAt: "2026-12-01T14:30:00.000Z" }]);
  const factory = await client.request<FactoryRangeMetrics>("GET", `/v1/factory?${subDay}`);
  assert.deepEqual(factory.series.map(({ bucket, pricedUsd }) => ({ bucket, pricedUsd })),
    [{ bucket: "2026-12-01T14", pricedUsd: 6 }]);
  assert.equal(factory.spend.pricedUsd, 6);
  assert.equal(factory.spend.mergedPrs, 1);
  assert.equal(factory.spend.costPerMergedPr, null);
  assert.equal(factory.spend.estimatedUsd, 2);
  assert.equal(factory.spend.usdEstimated, true);
  const analytics = await client.request<AnalyticsSummaryResponse>("GET", `/v1/analytics/summary?${subDay}`);
  assert.equal(analytics.spend.pricedUsd, 6);
  assert.equal(analytics.cost.completeDelta, null);
  assert.equal(analytics.cost.windowBreakdown, null);
  assert.equal(analytics.cost.unpriced, null);
  assert(analytics.cost.todayUnpriced);
});

test("five cold Semon analytics requests share one two-second wait even when the response bodies are slow", async (t) => {
  for (const timeoutSource of ["environment", "option"] as const) {
    await t.test(timeoutSource, async (t) => {
      const calls = new Map<string, number>();
      const upstream = await spendLoopback(t, async (range) => {
        calls.set(range, (calls.get(range) ?? 0) + 1);
        await delay(3_500, undefined, { ref: false });
        return semonSpendV2Fixture(undefined, { range });
      }, timeoutSource === "option" ? 3_000 : undefined);
      const started = performance.now();
      const reads = await Promise.all(Array.from({ length: 5 }, () =>
        upstream.client.request<{ spend: unknown }>("GET", "/v1/semon/analytics")));
      const elapsed = performance.now() - started;
      assert(elapsed >= 1_850 && elapsed <= 2_300, `five cold reads took ${elapsed.toFixed(0)} ms`);
      assert(reads.every(({ spend }) => spend === null));
      assert.deepEqual(calls, new Map([["today", 1]]));
    });
  }
});

test("a slow monthly spend window leaves the live daily and weekly budgets available", async (t) => {
  const todayAt = "2026-12-06T12:00:00.000Z";
  const weeklyAt = "2026-12-06T12:03:00.000Z";
  const { store, client } = await spendLoopback(t, async (range) => {
    if (range === "30d") await delay(4_000, undefined, { ref: false });
    const report = semonSpendV2Fixture(range === "today" ? todayAt : weeklyAt, { range });
    report.by_scope[0]!.exact_usd = 6;
    report.window.by_scope[0]!.exact_usd = range === "today" ? 6 : 13;
    return report;
  });
  const lane = store.createLane({ slug: "example", name: "Example", repositories: [semonFixtureRepo] });
  for (const period of ["daily", "weekly", "monthly"] as const) {
    store.upsertBudget({ scopeKind: "lane", scopeId: lane.id, period, spendSource: "semon", capUsd: 50, warnPct: 80 });
  }
  const started = performance.now();
  const [dashboard, health, compact] = await Promise.all([
    client.request<ReturnType<typeof readPlatformHealth>>("GET", "/v1/dashboard"),
    client.request<ReturnType<typeof readPlatformHealth>>("GET", "/v1/health/summary"),
    client.request<{ spendAvailable: boolean }>("GET", "/v1/health/summary?compact=true"),
  ]);
  const elapsed = performance.now() - started;
  assert(elapsed <= 2_300, `partial reads took ${elapsed.toFixed(0)} ms`);
  for (const view of [dashboard, health]) {
    assert.deepEqual(view.budgets.map(({ period, spend }) => [period, spend.preferredUsd, spend.observedAt, spend.status]), [
      ["daily", 6, todayAt, "available"], ["monthly", null, undefined, "unavailable"], ["weekly", 13, weeklyAt, "available"],
    ]);
  }
  assert.equal(health.spend.status, "unavailable");
  assert.equal(compact.spendAvailable, false);
});

async function spendLoopback(t: TestContext, report: (range: string) => Promise<ReturnType<typeof semonSpendV2Fixture>>,
  requestTimeoutMs?: number) {
  const directory = mkdtempSync(join(tmpdir(), "ostrom-semon-loopback-"));
  const { tokenFile } = semonFixtureToken(directory);
  const upstream = createServer(async (incoming, outgoing) => {
    const params = new URL(incoming.url!, "http://127.0.0.1").searchParams;
    outgoing.writeHead(200, { "content-type": "application/json" });
    outgoing.flushHeaders();
    const payload = await report(params.get("range")!);
    outgoing.end(JSON.stringify(payload));
  });
  await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  t.after(async () => {
    upstream.closeAllConnections();
    await new Promise<void>((resolve) => upstream.close(() => resolve()));
    rmSync(directory, { recursive: true, force: true });
  });
  const address = upstream.address();
  assert(address && typeof address === "object");
  return fixture(t, undefined, {
    OSTROM_SEMON_BASE_URL: `http://127.0.0.1:${address.port}`, OSTROM_SEMON_TOKEN_FILE: tokenFile,
    ...(requestTimeoutMs === undefined && { OSTROM_SEMON_SPEND_TIMEOUT_MS: "3000" }),
  }, undefined, (...args) => fetch(...args), requestTimeoutMs === undefined ? undefined : { requestTimeoutMs });
}

async function fixture(
  t: TestContext, now: () => Date | string = () => new Date(), env?: NodeJS.ProcessEnv,
  fetchAccessJwks?: NonNullable<Parameters<typeof startPlatformApiServer>[0]["fetchAccessJwks"]>,
  semonFetch = fetch,
  semonSpendOptions?: Parameters<typeof startPlatformApiServer>[0]["semonSpendOptions"],
) {
  const directory = mkdtempSync(join(tmpdir(), "ostrom-api-"));
  const socketPath = join(directory, "api.sock");
  const store = PlatformStore.open(":memory:", { now, ...loadPlatformDisplayConfig(env ?? {}) });
  const server = await startPlatformApiServer({ store, socketPath, fetchAccessJwks, semonFetch,
    ...(semonSpendOptions && { semonSpendOptions }),
    ...(env === undefined ? { env: {
      ...process.env, OSTROM_PROMETHEUS_URL: undefined, OSTROM_ALERTMANAGER_URL: undefined, OSTROM_QUALITY_AUDITS_PATH: undefined,
    } }
      : { env: { XDG_STATE_HOME: directory, XDG_CONFIG_HOME: directory, ...env } }) });
  t.after(async () => {
    try {
      await server.close();
      assert.equal(existsSync(socketPath), false);
    } finally {
      store.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });
  return { store, socketPath, client: new PlatformApiClient(socketPath) };
}

test("whole-system health is read-only and available through the CLI as text and JSON", async (t) => {
  const { client, socketPath, store } = await fixture(t, undefined, {});
  const path = "/v1/control-model/health";
  const version = store.readCacheVersion();
  const health = await client.request<ControlModelHealthSnapshot>("GET", path);
  assert.equal(store.readCacheVersion(), version);
  assert.deepEqual(health.costPerDeliverable.proxyAndRangeEstimates, expectedHeldEstimates);
  assert.equal(health["mode"], "shadow_readout");
  assert.equal(health["actuationEnabled"], false);
  assert.equal(health["windowDays"], 7);
  assert.equal(health.advisory.actuationEnabled, false);
  assert.deepEqual(health.advisory.rules.map(({ ruleId }) => ruleId), [...controlModelRuleIds]);
  assert.deepEqual(health.advisory.recentLog, []);
  await assert.rejects(client.request("POST", path, {}), { status: 404 });
  assert.deepEqual(store.listOperatorAudit(), []);

  const cli = async (...flags: string[]) => {
    let output = "";
    const code = await runOstromCli(["--socket", socketPath, "control-model", "health", ...flags], {
      stdout: { write: (text) => { output += text; } },
    });
    assert.equal(code, 0);
    return output;
  };
  const summary = await cli();
  assert.match(summary, /shadow · read-only · no actuation[\s\S]*Window spend ÷ PRs merged \(not per-output cost\) · 7d \[missing\][\s\S]*proxy & cache-unknown band \[missing\] · band held after 3 QA fails on legacy-producer rollups[\s\S]*Coordination load \[missing\]/);
  assert.match(summary, /host metrics · observed \S+ \(just now\)/);
  assert.match(summary, /Advisory Rules \(R1–R6 · Shadow Only\)[\s\S]*R6 · hold · agent_count · 0\/2 .*missing chief_p90_queue_wait/);
  const json = JSON.parse(await cli("--json")) as typeof health;
  // Locally queried measures use the snapshot's own timestamp.
  const normalize = (snapshot: typeof health) => JSON.stringify(snapshot).replaceAll(String(snapshot["generatedAt"]), "<snapshot time>");
  assert.equal(normalize(json), normalize(health));
});

test("manual shadow evaluations append only the advisory batch and the CLI can filter it", async (t) => {
  const { client, socketPath, store } = await fixture(t, undefined, {});
  const list = "/v1/control-model/advisories";
  const evaluate = "/v1/control-model/evaluate";
  assert.deepEqual(await client.request("GET", list), []);
  await assert.rejects(client.request("POST", evaluate, { overrides: { perAgentIdentity: true } }), { status: 400 });
  await assert.rejects(client.request("GET", `${list}?rule=R7`), { status: 400 });
  await assert.rejects(client.request("GET", `${list}?limit=201`), { status: 400 });
  const lane = store.createLane({ slug: "example", name: "Example" });
  const response = await client.request<ControlModelEvaluationResult>("POST", evaluate);
  assert.deepEqual(response.rules.map(({ ruleId }) => ruleId), [...controlModelRuleIds]);
  assert.deepEqual(response.logStats, { totalCount: 6, firstEvaluatedAt: response.evaluatedAt, latestEvaluatedAt: response.evaluatedAt });
  const initial = await client.request<ControlModelAdvisoryRecord[]>("GET", list);
  assert.equal(initial.length, 6);
  assert(initial.every(({ evaluatedAt }) => evaluatedAt === response.evaluatedAt));
  const cli = async (...args: string[]) => {
    let output = "";
    const code = await runOstromCli(["--socket", socketPath, "control-model", ...args], {
      stdout: { write: (text) => { output += text; } },
    });
    assert.equal(code, 0);
    return output;
  };
  assert.equal((JSON.parse(await cli("evaluate", "--json")) as ControlModelEvaluationResult).logStats.totalCount, 12);
  assert.deepEqual(JSON.parse(await cli("log", "--rule", "R6", "--limit", "1", "--json")),
    await client.request("GET", `${list}?rule=R6&limit=1`));
  assert.match(await cli("log", "--rule", "R6", "--limit", "1"), /R6 · hold · agent_count · 0\/2/);
  const health = await client.request<ControlModelHealthSnapshot>("GET", "/v1/control-model/health");
  assert.equal(health.advisory.logStats.totalCount, 12);
  assert.equal(health.advisory.recentLog.length, 12);
  assert.deepEqual(health.advisory.recentLog.slice(6), initial);
  assert.deepEqual(store.listLanes(), [lane]);
  assert.deepEqual(store.listCapabilityWriteAudit({ capabilityId: "CAP-89" }), []);
  assert.deepEqual(store.listOperatorAudit(), []);
});

test("idle spend fetches only the UTC windows used by the shadow evaluation", { timeout: 5_000 }, async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "ostrom-api-shadow-"));
  const store = PlatformStore.open(":memory:");
  t.after(() => {
    store.close();
    rmSync(directory, { recursive: true, force: true });
  });
  const socketPath = join(directory, "api.sock");
  const { tokenFile } = semonFixtureToken(directory);
  const now = Date.parse("2026-12-05T12:01:00.000Z");
  t.mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval"], now });
  let evaluated = Promise.withResolvers<void>();
  const recordAdvisories = store.recordControlModelAdvisories.bind(store);
  const evaluations = t.mock.method(store, "recordControlModelAdvisories", (...args: Parameters<typeof recordAdvisories>) => {
    recordAdvisories(...args);
    evaluated.resolve();
  });
  const requests: string[] = [];
  const testContext = process.env["NODE_TEST_CONTEXT"];
  // Exercise the server's production startup and default timer under the test clock.
  delete process.env["NODE_TEST_CONTEXT"];
  const server = await startPlatformApiServer({ store, socketPath, env: {
    OSTROM_DISPLAY_TIMEZONE: "Asia/Shanghai", OSTROM_SEMON_BASE_URL: semonFixtureUrl, OSTROM_SEMON_TOKEN_FILE: tokenFile,
  }, semonFetch: async (url) => {
    const params = new URL(String(url)).searchParams;
    const range = params.get("range")!;
    const tz = params.get("tz")!;
    const granularity = params.get("granularity") === "hour" ? "hour" : "day";
    requests.push(`${tz}:${range}`);
    return Response.json(semonSpendV2Fixture(new Date().toISOString(), { range, tz, granularity }));
  } }).finally(() => {
    if (testContext !== undefined) process.env["NODE_TEST_CONTEXT"] = testContext;
  });
  try {
    t.mock.timers.tick(controlModelWindowMs - 1);
    assert.equal(evaluations.mock.callCount(), 0);
    t.mock.timers.tick(1);
    await evaluated.promise;
    assert.deepEqual(requests, ["UTC:today", "UTC:7d"]);
    const at = new Date(now + controlModelWindowMs).toISOString();
    const rows = store.listControlModelAdvisories();
    assert.equal(rows.length, controlModelRuleIds.length);
    assert(rows.every((row) => row.evaluatedAt === at));

    const client = new PlatformApiClient(socketPath);
    const { spend } = await client.request<{ spend: { windows: DashboardSpendWindow[] } }>(
      "GET", "/v1/dashboard?tz=Asia%2FShanghai");
    assert(spend.windows.find(({ key }) => key === "30d")?.usdEst != null);
    assert.deepEqual(requests.slice(2), ["Asia/Shanghai:today", "Asia/Shanghai:7d", "Asia/Shanghai:30d"]);

    evaluated = Promise.withResolvers<void>();
    t.mock.timers.tick(controlModelWindowMs - 1);
    t.mock.timers.tick(1);
    await evaluated.promise;
    assert.deepEqual(requests.slice(5), ["UTC:today", "UTC:7d"]);
  } finally {
    await server.close();
  }
  t.mock.timers.tick(controlModelWindowMs);
  assert.equal(evaluations.mock.callCount(), 2);
});

test("the health endpoint returns recently cached spend as stale when the upstream refresh fails", async (t) => {
  const observedAt = "2026-12-05T12:00:00.000Z";
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse(observedAt) });
  const directory = mkdtempSync(join(tmpdir(), "ostrom-health-api-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const { tokenFile } = semonFixtureToken(directory);
  let fail = false;
  let refreshFailures = 0;
  const { client, store } = await fixture(t, () => new Date(), {
    OSTROM_SEMON_BASE_URL: semonFixtureUrl, OSTROM_SEMON_TOKEN_FILE: tokenFile,
  }, undefined, async (url) => {
    const range = new URL(String(url)).searchParams.get("range");
    if (!fail) return Response.json(semonSpendV2Fixture(observedAt, { range, todayUsd: 3 }));
    refreshFailures++;
    return new Response(null, { status: 503 });
  });
  store.upsertGitHubMergedPrs([{ repository: semonFixtureRepo, number: 1, mergedAt: observedAt }]);
  const read = async () => (await client.request<ControlModelHealthSnapshot>("GET", "/v1/control-model/health")).costPerDeliverable;
  const fresh = await read();
  assert.equal(fresh.exactRealCompute.status, "live");
  assert.equal(fresh.exactRealCompute.observedAt, observedAt);
  assert.equal(fresh.exactRealCompute.usdToday, 3);
  assert(fresh.exactRealCompute.perMergedPr7d !== null);
  t.mock.timers.tick(61_000);
  fail = true;
  const stale = await read();
  assert.equal(refreshFailures, 2);
  assert.equal(stale.status, "stale");
  assert.equal(stale.observedAt, observedAt);
  for (const key of ["exactRealCompute", "flatSubscriptionShadow"] as const) {
    const { status, gap } = stale[key];
    assert.equal(status, "stale");
    assert.match(gap ?? "", /Seven-day live Semon spend refresh failed\. Showing a cached observation \(1m old\)\. Today's live Semon spend refresh failed\. Showing a cached observation \(1m old\)/);
    assert.deepEqual(stale[key], { ...fresh[key], status, gap, weekStatus: "stale", todayStatus: "stale" });
  }
  assert.deepEqual(stale.proxyAndRangeEstimates, expectedHeldEstimates);
});

test("the health API, daily digest, and CLI disclose a failed refresh of today alongside fresh weekly spend", async (t) => {
  const observedAt = "2026-12-05T12:00:00.000Z";
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse(observedAt) });
  const directory = mkdtempSync(join(tmpdir(), "ostrom-health-mixed-spend-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const { tokenFile } = semonFixtureToken(directory);
  const refreshRanges: (string | null)[] = [];
  const { client, socketPath, store } = await fixture(t, () => new Date(), {
    OSTROM_SEMON_BASE_URL: semonFixtureUrl, OSTROM_SEMON_TOKEN_FILE: tokenFile,
  }, undefined, async (url) => {
    const range = new URL(String(url)).searchParams.get("range");
    const at = new Date().toISOString();
    if (at !== observedAt) {
      refreshRanges.push(range);
      if (range === "today") return new Response(null, { status: 503 });
    }
    const report = semonSpendV2Fixture(at, { range, todayUsd: 3 });
    if (range === "7d" && at !== observedAt) {
      Object.assign(report.totals["7d"], { metered_exact_usd: 48, antigravity_list_usd: 8 });
    }
    return Response.json(report);
  });
  store.upsertGitHubMergedPrs([{ repository: semonFixtureRepo, number: 1, mergedAt: observedAt }]);
  const read = async () => (await client.request<ControlModelHealthSnapshot>("GET", "/v1/control-model/health")).costPerDeliverable;
  const fresh = await read();
  assert.equal(fresh.exactRealCompute.todayStatus, "live");
  assert.equal(fresh.flatSubscriptionShadow.todayStatus, "partial");
  t.mock.timers.tick(60_001);
  const cost = await read();
  assert.deepEqual(refreshRanges.sort(), ["7d", "today"]);
  const { exactRealCompute: exact, flatSubscriptionShadow: flat } = cost;
  assert.deepEqual([exact.usd7d, exact.usdToday, exact.weekStatus, exact.perMergedPr7d], [48, 3, "live", 48]);
  assert.deepEqual([flat.listUsd7d, flat.listUsdToday, flat.weekStatus, flat.perMergedPr7d], [8, 2, "partial", 8]);
  for (const signal of [cost, exact, flat]) {
    assert.equal(signal.status, "stale");
    assert.equal(signal.observedAt, new Date().toISOString());
    assert.match(signal.gap ?? "", /^Today's live Semon spend refresh failed\. Showing a cached observation \(1m old\)/);
  }
  for (const signal of [exact, flat]) {
    assert.equal(signal.todayStatus, "stale");
    assert.equal(signal.todayObservedAt, observedAt);
  }
  let output = "";
  assert.equal(await runOstromCli(["--socket", socketPath, "control-model", "health"], {
    stdout: { write: (text) => { output += text; } },
  }), 0);
  const digest = await client.request<ReturnType<typeof generateOwnerDigest>>("GET", "/v1/digest?window=13:00Z");
  for (const text of [output, digest.markdown]) {
    assert.match(text, /Known gaps[\s\S]*today's Semon spend stale \(1m old\)/);
    assert.doesNotMatch(text, /seven-day Semon spend stale/);
  }
});

test("Semon sync stays on the private socket and reports configuration and upstream failures", async (t) => {
  const calls: string[] = [];
  const complete = semonCompletenessFixture();
  const pilot = semonPilotFixture();
  const checkpoints = semonCheckpointsFixture();
  const { socketPath, client } = await fixture(t, undefined, {}, undefined, async (input) => {
    const path = new URL(String(input)).pathname;
    calls.push(path);
    if (path.endsWith("/spend")) return Response.json(semonSpendFixture());
    if (path.endsWith("/completeness")) return Response.json(complete);
    if (path.endsWith("/pilot-attempts")) return Response.json({ ...pilot, attempts: Array(1001).fill(pilot.attempts[0]) });
    if (path.endsWith("/tasks")) return Response.json(semonTasksFixture());
    if (path.endsWith("/communication")) return Response.json(semonCommunicationFixture());
    if (path.endsWith("/checkpoints")) return Response.json({ ...checkpoints, sources: [
      ...checkpoints.sources, ...Array.from({ length: 100 }, (_, index) => ({ ...checkpoints.sources[0], host: `server-${index}` })),
    ] });
    return new Response(null, { status: 503 });
  });
  const { tokenFile } = semonFixtureToken(dirname(socketPath));
  const route = "/v1/semon/sync";
  const config = { baseUrl: semonFixtureUrl, tokenFile };
  await assert.rejects(client.request("POST", route, { ...config, tokenFile: "relative.json" }),
    { status: 400, message: "tokenFile must be an absolute path" });
  await assert.rejects(client.request("POST", route, { ...config, baseUrl: "http://semon.example.test" }), { status: 400 });
  assert.equal(calls.length, 0);
  await assert.rejects(client.request("POST", route, config), {
    status: 502, message: "Semon /api/analytics/owner-interactions?days=35: upstream HTTP 503",
  });
  const partial = await client.request<{ snapshots: { endpoint: string }[]; parity: { kind: string }[] }>("GET", "/v1/semon/analytics");
  assert.deepEqual(partial.snapshots.map(({ endpoint }) => endpoint), ["checkpoints", "communication", "completeness", "spend", "tasks"]);
  assert.deepEqual(partial.parity.map(({ kind }) => kind), ["spend"]);

  await client.request("POST", route, { ...config, endpoints: "pilot-attempts" });
  const analytics = await client.request<{
    snapshots: Record<string, unknown>[]; completeness: typeof complete; checkpoints: typeof checkpoints;
    pilotAttempts: { byCohort: unknown[]; totals: typeof pilot.totals }; parity: unknown[];
  }>("GET", "/v1/semon/analytics");
  assert.equal(analytics.snapshots.length, 6);
  assert(analytics.snapshots.every((snapshot) => !("payloadJson" in snapshot)));
  assert.equal(analytics.completeness.sources.codex.last_ingest_utc, complete.sources.codex.last_ingest_utc);
  assert.equal(analytics.checkpoints.sources.length, 100);
  assert.deepEqual(analytics.checkpoints.alerts, checkpoints.alerts);
  assert.deepEqual(analytics.pilotAttempts.totals, pilot.totals);
  assert.equal(analytics.pilotAttempts.byCohort.length, 1);
  assert(!("attempts" in analytics.pilotAttempts));
  assert(!("unjoined" in analytics.pilotAttempts));
  assert.deepEqual(await client.request("GET", "/v1/semon/parity?kind=spend&limit=1"), analytics.parity);
  await assert.rejects(client.request("GET", "/v1/semon/parity?kind=other"), { status: 400 });
  await assert.rejects(client.request("GET", "/v1/semon/parity?limit=601"), { status: 400 });
  const readout = await client.request<{ spend: { asOf: string }; sourceFreshness: SourceFreshness[] }>("GET", "/v1/dashboard");
  assert.equal(readout.spend.asOf, complete.sources.codex.last_ingest_utc);
  assert.equal(readout.sourceFreshness.find(({ key }) => key === "semon:t3")?.lastSuccessAt, "2026-12-04T11:58:00.000Z");

  complete.schema = "semon-analytics-completeness/v2";
  await assert.rejects(client.request("POST", route, { ...config, endpoints: "completeness" }), {
    status: 502, message: "Semon /api/analytics/completeness: invalid schema",
  });
  const dashboard = await startPlatformDashboard({ socketPath });
  try {
    const dashboardUrl = new URL(dashboard.url);
    const token = new URLSearchParams(dashboardUrl.hash.slice(1)).get("token");
    const count = calls.length;
    const result = await fetch(new URL(route, dashboardUrl), {
      method: "POST", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" }, body: JSON.stringify(config),
    });
    assert.equal(result.status, 405);
    assert.equal(result.headers.get("allow"), "GET");
    await result.text();
    assert.equal(calls.length, count);
  } finally {
    await dashboard.close();
  }
});

test("dashboard and health summary include the optional host metrics readout", async (t) => {
  const { store, client } = await fixture(t, undefined, {});
  const readouts = {
    build: unknownBuild,
    readAvailability: availabilityReader({ OSTROM_AVAILABILITY_FILE: "/dev/null" }),
    readHostMetrics: Object.assign(async (now = new Date()): Promise<HostMetricsReadout> => ({
      observedAt: now.toISOString(), hosts: [{ host: "fixture", diskPct: 88, memPct: 50, tempC: null, failedUnits: 0 }],
      hostsAvailable: true, alerts: [], alertsAvailable: true, semonMaterializeDaemon: null,
      threadContexts: [{ host: "fixture-host", threadId: "fixture-thread-1", tokens: 12, maxTokens: 100, pct: 12, updatedAt: null }],
    }), { configured: true }),
    readQualityAudits: async () => ({ status: "unconfigured" as const, audits: [] }),
  };
  for (const path of ["/v1/dashboard", "/v1/health/summary"]) {
    const disabled = await client.request<{ hostMetrics: HostMetricsReadout | null; sourceFreshness: SourceFreshness[] }>("GET", path);
    assert.equal(disabled.hostMetrics, null);
    assert.equal(disabled.sourceFreshness.find(({ key }) => key === "quality:audits")?.status, "unconfigured");
    const { status, body } = await dispatchPlatformRequest(store, "GET", path, async () => undefined, undefined, readouts);
    assert.equal(status, 200);
    const { generatedAt, hostMetrics } = body as { generatedAt: string; hostMetrics: HostMetricsReadout };
    assert.deepEqual(hostMetrics, await readouts.readHostMetrics(new Date(generatedAt)));
  }
});

test("dashboard and health cache the store projection while applying the latest live Semon report", async (t) => {
  const now = Date.parse("2026-12-04T12:00:00.000Z");
  t.mock.timers.enable({ apis: ["Date"], now });
  const store = PlatformStore.open(":memory:");
  t.after(() => store.close());
  const readAgents = t.mock.method(store, "listHealthAgents");
  let observedAt = "2026-12-04T11:30:00.000Z";
  const semonSpendClient = {
    ...createSemonSpendClient({ env: {} }),
    configured: true,
    async readBundle() {
      return { today: parseSemonSpendV2(semonSpendV2Fixture(observedAt)), "7d": null, "30d": null, requested: null };
    },
  };
  const get = async (path: string) => {
    const result = await dispatchPlatformRequest(store, "GET", path, async () => undefined, undefined, undefined, { semonSpendClient });
    assert.equal(result.status, 200);
    return result.body as { sourceFreshness: SourceFreshness[]; spend?: { observedAt: string }; planSpend?: { observedAt: string } };
  };
  const routes = ["/v1/dashboard", "/v1/health/summary"];
  const assertLiveFreshness = async () => {
    for (const path of routes) {
      const { sourceFreshness, spend, planSpend } = await get(path);
      assert.equal(sourceFreshness.find(({ key }) => key === "semon:spend")?.lastSuccessAt, observedAt);
      assert.equal(path === "/v1/dashboard" ? spend?.observedAt : planSpend?.observedAt, observedAt);
    }
  };
  await assertLiveFreshness();
  observedAt = "2026-12-04T11:45:00.000Z";
  await assertLiveFreshness();
  assert.equal(readAgents.mock.callCount(), 2);

  store.createLane({ slug: "release", name: "Release" });
  await assertLiveFreshness();
  assert.equal(readAgents.mock.callCount(), 4, "a store write invalidates both projections");

  t.mock.timers.tick(3_000);
  await assertLiveFreshness();
  assert.equal(readAgents.mock.callCount(), 6, "both projections expire after three seconds");
});

test("the platform health summary includes Factory metrics", async (t) => {
  const { client } = await fixture(t);
  const { factory } = await client.request<{ factory: FactoryMetrics }>("GET", "/v1/health/summary");
  assert.equal(factory.ownerInteractionsPerUnit.value, null);
  assert.equal(factory.ownerInteractionsPerUnit.s5BaselinePerDay, null);
  assert.equal(factory.ownerInteractionsPerUnit.s5BaselineSource, null);
  assert.equal(factory.ownerInteractionsPerUnit.s5BaselineLabel, null);
  const range = await client.request<FactoryRangeMetrics>("GET", "/v1/factory?range=24h");
  assert.equal(range.s5BaselinePerDay, null);
  assert.equal(range.s5BaselinePerBucket, null);
  assert.equal(factory.dailySeries14d.length, 14);
});

test("dashboard and health expose only the configured display fields", async (t) => {
  const { client } = await fixture(t, undefined, {
    OSTROM_HOST_ALERT_OWNER: "Fleet",
    OSTROM_DEFAULT_POLICY_OWNER: "Operations",
    OSTROM_DECISION_DELIVERY_TARGET: "Decision desk",
    OSTROM_LANE_REPO_ALIASES: '{"ops":["operations"]}',
    OSTROM_DIGEST_MERGE_OWNERS: "example",
    OSTROM_PROMPT_BASELINE_PER_DAY: "53",
    OSTROM_PROMPT_BASELINE_LABEL: "Nov",
  });
  for (const path of ["/v1/dashboard", "/v1/health/summary"]) {
    const { displayConfig, factory } = await client.request<{ displayConfig: Partial<PlatformDisplayConfig>; factory: FactoryMetrics }>("GET", path);
    assert.deepEqual(displayConfig, {
      hostAlertOwner: "Fleet", defaultPolicyOwner: "Operations", decisionDeliveryTarget: "Decision desk",
      repoAliases: { ops: ["operations"] },
    });
    assert.equal(factory.ownerInteractionsPerUnit.s5BaselinePerDay, 53);
    assert.equal(factory.ownerInteractionsPerUnit.s5BaselineLabel, "Nov");
  }
});

test("health exposes source freshness, spend exposes Semon freshness, and hosts stay an array", async (t) => {
  const observedAt = new Date(Date.now() - 60_000).toISOString();
  const { client, store } = await fixture(t, () => observedAt);
  const host = store.upsertT3HostState({ hostId: "alpha", label: "Host alpha", mcpUrl: "http://127.0.0.1/mcp",
    originNamespace: null, connectionState: "connected", lastEventAt: observedAt });
  const digest = semonDigestCost(observedAt.slice(0, 10), observedAt);
  store.recordSemonDigestCost({ ...digest, freshness: { ...digest.freshness, sources: {
    codex: { last_ingest_utc: observedAt, age_minutes: 0, status: "fresh", cause: null },
  } } });

  const { sourceFreshness, staleThresholdMinutes } = await client.request<{
    sourceFreshness: SourceFreshness[]; staleThresholdMinutes: number;
  }>("GET", "/v1/health/summary");
  assert.equal(staleThresholdMinutes, 120);
  assert.deepEqual(sourceFreshness.find(({ key }) => key === "t3:alpha"), {
    key: "t3:alpha", source: "T3 · Host alpha", group: "t3", lastSuccessAt: observedAt, stale: false, error: null, status: "fresh", cause: null,
  });
  const codex = { key: "semon:codex", source: "Semon · Codex", group: "semon", lastSuccessAt: observedAt, stale: false, error: null, status: "fresh", cause: null };
  assert.deepEqual(sourceFreshness.filter(({ group }) => group === "semon"), [codex]);
  for (const query of ["", "?includeLanes=true"]) {
    const { providerFreshness } = await client.request<{ providerFreshness: SourceFreshness[] }>("GET", `/v1/spend/summary${query}`);
    assert.deepEqual(providerFreshness, [codex]);
  }
  assert.deepEqual(await client.request("GET", "/v1/hosts"), [host]);
});

test("the platform health summary includes GitHub merges since UTC midnight", async (t) => {
  const { client, store } = await fixture(t);
  const midnight = new Date().setUTCHours(0, 0, 0, 0);
  store.upsertGitHubMergedPrs([
    { repository: "Example/Release", number: 2, mergedAt: new Date(midnight).toISOString() },
    { repository: "example/release", number: 2, mergedAt: new Date(midnight).toISOString() },
    { repository: "example/release", number: 1, mergedAt: new Date(midnight - 1).toISOString() },
    { repository: "example/release", number: 3, mergedAt: new Date(midnight + 86_400_000).toISOString() },
  ]);
  const health = await client.request<ReturnType<typeof readPlatformHealth>>("GET", "/v1/health/summary");
  assert.deepEqual(health.mergedPrsToday, [{ repository: "example/release", number: 2 }]);
});

test("the platform health summary counts merges since the viewer's local midnight", async (t) => {
  const now = new Date("2026-12-03T18:00:00Z");
  t.mock.timers.enable({ apis: ["Date"], now });
  const { client, store } = await fixture(t, () => now);
  const path = "/v1/health/summary";
  const repository = "example/release";
  store.upsertGitHubMergedPrs([
    { repository, number: 1, mergedAt: "2026-12-03T15:59:59.999Z" },
    { repository, number: 2, mergedAt: "2026-12-03T16:00:00.000Z" },
    { repository, number: 3, mergedAt: "2026-12-03T18:00:00.001Z" },
  ]);
  const health = (query: string) => client.request<ReturnType<typeof readPlatformHealth>>("GET", `${path}${query}`);
  assert.deepEqual((await health("")).mergedPrsToday, [{ repository, number: 1 }, { repository, number: 2 }]);
  assert.deepEqual((await health("?tz=Asia/Shanghai")).mergedPrsToday, [{ repository, number: 2 }]);
  await assert.rejects(health("?tz=Bad/Zone"), { status: 400, message: "tz must be a valid IANA time zone" });
  await assert.rejects(health("?tz=UTC&tz=Asia/Shanghai"), { status: 400, message: "duplicate tz" });
});

test("dashboard, Factory and Analytics accept only named viewer time zones and default to UTC", async (t) => {
  const now = "2026-12-03T18:00:00Z";
  const { client, store } = await fixture(t, () => now);
  const repository = "fixture/project";
  store.upsertGitHubMergedPrs([{ repository, number: 1, mergedAt: now }]);
  for (const path of ["/v1/dashboard", "/v1/factory", "/v1/analytics/summary"]) {
    const utc = await client.request<CalendarZone>("GET", path);
    assert.deepEqual([utc.timeZone, utc.timeZoneOffset], ["UTC", "UTC"]);
    const shanghai = await client.request<CalendarZone>("GET", `${path}?tz=Asia%2FShanghai`);
    assert.deepEqual([shanghai.timeZone, shanghai.timeZoneOffset], ["Asia/Shanghai", "UTC+8"]);
    for (const tz of ["Mars%2FOlympus", "", "%2B08%3A00"]) {
      await assert.rejects(client.request("GET", `${path}?tz=${tz}`), { status: 400, message: "tz must be a valid IANA time zone" });
    }
    await assert.rejects(client.request("GET", `${path}?tz=UTC&tz=Asia%2FShanghai`), { status: 400 });
  }
  const query = "tz=Asia%2FShanghai&from=2026-12-04&to=2026-12-05&granularity=day";
  const factory = await client.request<FactoryRangeMetrics>("GET", `/v1/factory?${query}`);
  const analytics = await client.request<AnalyticsSummaryResponse>("GET", `/v1/analytics/summary?${query}`);
  assert.equal(factory.from, "2026-12-03T16:00:00.000Z");
  assert.equal(factory.to, "2026-12-04T16:00:00.000Z");
  assert.equal(factory.series[0]?.mergedPrs, 1);
  assert.equal(analytics.spendTimeZone, "UTC");
  assert.deepEqual(analytics.delivery.mergedPrsByRepo, [{ repository, current: 1, prior: 0 }]);
});

test("the health read includes delegation, latest runs and open lane decision references", async (t) => {
  const at = new Date().toISOString();
  const earlier = new Date(Date.parse(at) - 86_400_000).toISOString();
  const { client, store } = await fixture(t, () => at);
  const delegation = { parentRef: "fixture-env/manager-thread", awaitedThreadIds: ["child-thread"] };
  store.upsertAgent({ id: "worker", role: "worker", connectorKind: "t3", hostId: "fixture-host",
    externalRef: "fixture-env/worker-thread", label: "Worker", status: "idle", delegation });
  for (const [id, startedAt] of [["z-old", earlier], ["a-new", at]] as const) {
    store.upsertRun({ id, agentId: "worker", connectorKind: "t3", hostId: "fixture-host", externalRunRef: id,
      status: "completed", model: "Fixture model", startedAt, completedAt: at });
  }
  const lane = store.createLane({ slug: "release", name: "Release" });
  store.createDecision({ ...entry, id: "open-decision", laneId: lane.id, requestedBy: "worker", authority: "chief_pm" });
  store.createDecision({ ...entry, id: "closed-decision", laneId: lane.id });
  store.answerDecision("closed-decision", { status: "approved", answer: "Approved", decidedBy: "fixture-approver" });
  const health = await client.request<ReturnType<typeof readPlatformHealth>>("GET", "/v1/health/summary");
  assert.deepEqual(health.agents.map((agent) => agent.delegation), [delegation]);
  assert.deepEqual(health.activeRuns, []);
  assert.deepEqual(health.latestRuns, [{ agentId: "worker", status: "completed", model: "Fixture model",
    startedAt: at, completedAt: at, updatedAt: at }]);
  assert.deepEqual(health.laneDecisionRefs, [{ laneId: lane.id, requestedBy: "worker", category: "release", createdAt: at }]);
});

test("health and dashboard retain live work and cap recent agents across a large run history", async (t) => {
  const now = Date.now();
  const old = new Date(now - 2 * 86_400_000).toISOString();
  const recent = new Date(now - 60_000).toISOString();
  let clock = old;
  const { client, store } = await fixture(t, () => clock);
  const connector = { connectorKind: "t3", hostId: "fixture-host" } as const;
  const addAgent = (id: string, laneId: string | null, status: Parameters<typeof store.upsertAgent>[0]["status"] = "idle",
    role: Parameters<typeof store.upsertAgent>[0]["role"] = "worker") =>
    store.upsertAgent({ ...connector, id, laneId, status, role, externalRef: `fixture-env/${id}`, label: id });
  addAgent("owner", null, "idle", "manager");
  const lanes = [store.createLane({ id: "first", slug: "first", name: "first", ownerAgentId: "owner" }),
    ...["second", "third"].map((slug) => store.createLane({ id: slug, slug, name: slug }))];
  const required = [
    addAgent("owner", "first", "idle", "manager"), addAgent("active-manager", "first", "active", "manager"),
    addAgent("active", "first", "active"), addAgent("waiting", "second", "waiting"), addAgent("open-wait", "third"),
  ];
  addAgent("offline-manager", "first", "offline", "manager");
  addAgent("ancient-manager", null, "idle", "manager");
  clock = recent;
  required.push(addAgent("manager", "first", "idle", "manager"),
    addAgent("chief", "second", "idle", "chief_pm"), addAgent("sentinel", "third", "idle", "sentinel"));
  clock = old;
  store.upsertT3HostState({ hostId: connector.hostId, label: "Fixture host", mcpUrl: "http://127.0.0.1/mcp",
    originNamespace: null, connectionState: "connected" });
  store.recordT3Wait({ hostId: connector.hostId, threadId: "open-wait", requestId: "fixture-wait",
    kind: "user_input", questions: null, occurredAt: old });
  const liveStatuses = ["running", "waiting_input", "waiting_approval", "stalled"] as const;
  for (const status of liveStatuses) {
    const id = `live-${status}`;
    required.push(addAgent(id, "first"));
    store.upsertRun({ ...connector, id, agentId: id, laneId: "first", externalRunRef: id, status, startedAt: recent });
  }
  for (let index = 0; index < 660; index++) {
    const { id: laneId } = lanes[index % lanes.length]!;
    if (index === 570) clock = recent;
    if (index === 659) clock = new Date(Date.parse(recent) + 1).toISOString();
    const agentId = `worker-${index}`;
    store.upsertAgent({ ...connector, id: agentId, role: "worker", laneId, status: "idle",
      externalRef: `fixture-env/${agentId}`, label: `Historical worker ${index} ${"a".repeat(200)}` });
    for (let runIndex = 0; runIndex < 3; runIndex++) {
      const id = `${agentId}-${runIndex}`;
      store.upsertRun({ ...connector, id, agentId, laneId, externalRunRef: id, status: "completed",
        completedAt: clock, model: "Fixture model" });
    }
  }

  clock = new Date(now - 30 * 86_400_000).toISOString();
  const closedCheck = { headSha: null, isDraft: false, rollupState: "closed" as const, totalChecks: 0, failedChecks: 0 };
  const mergedCheck = { ...closedCheck, rollupState: "success" as const, mergedChecked: true };
  for (let index = 0; index < 900; index++) store.recordGitHubPrCheck("example/old-merged", index + 1, mergedCheck);
  for (let index = 0; index < 300; index++) store.recordGitHubPrCheck("example/old-closed", index + 1, closedCheck);
  clock = recent;
  for (let index = 0; index < 28; index++) store.recordGitHubPrCheck("example/recent-merged", index + 1, mergedCheck);
  for (let index = 0; index < 27; index++) store.recordGitHubPrCheck("example/recent-closed", index + 1, closedCheck);
  for (let index = 0; index < 3; index++) store.recordGitHubPrCheck("example/open", index + 1, {
    headSha: null, isDraft: false, rollupState: "pending", totalChecks: 1, failedChecks: 0,
  });

  for (const path of ["/v1/health/summary", "/v1/dashboard"]) {
    const summary = await client.request<ReturnType<typeof readPlatformHealth>>("GET", path);
    const agentIds = new Set(summary.agents.map(({ id }) => id));
    for (const { id } of required) assert(agentIds.has(id), `${path} omitted ${id}`);
    assert.deepEqual(summary.activeRuns.map(({ status }) => status).sort(), [...liveStatuses].sort());
    assert.deepEqual(summary.stalledRuns.map(({ id }) => id), ["live-stalled"]);
    assert.equal(summary.latestRuns.length, 54);
    assert(summary.latestRuns.every(({ agentId }) => agentIds.has(agentId)));
    assert.equal(summary.agents.length, required.length + 50);
    assert(!agentIds.has("worker-0"));
    assert(!agentIds.has("ancient-manager"));
    assert(agentIds.has("worker-659"));
    assert.deepEqual(summary.laneAgentCounts, lanes.map(({ id: laneId }) =>
      ({ laneId, finished: 220, stale: laneId === "first" ? 1 : 0 })));
    assert.equal(summary.githubPrs.length, 53);
    assert.equal(summary.githubPrs.filter(({ repository }) => repository === "example/open").length, 3);
    assert.equal(summary.githubPrs.filter(({ repository }) => repository.startsWith("example/recent-")).length, 50);
    assert(summary.githubPrs.some(({ repository }) => repository === "example/recent-merged"));
    assert(summary.githubPrs.some(({ repository }) => repository === "example/recent-closed"));
    assert(!summary.githubPrs.some(({ repository }) => repository === "example/old-merged"));
    assert(!summary.githubPrs.some(({ repository }) => repository === "example/old-closed"));
    const bytes = Buffer.byteLength(JSON.stringify(summary), "utf8");
    assert(bytes <= 256 * 1024, `${path} exceeded 256 KiB (${bytes} bytes)`);
    assert(bytes < 100 * 1024, `${path} exceeded 100 KiB (${bytes} bytes)`);
  }
  assert.equal((await client.request<unknown[]>("GET", "/v1/agents")).length, 660 + required.length + 2);
  assert.equal((await client.request<unknown[]>("GET", "/v1/runs")).length, 660 * 3 + liveStatuses.length);
});

test("the socket serves pairing metadata and gives owners filtered audit entries with secrets redacted", async (t) => {
  const email = "fixture-owner@example.test";
  const access = fixtureAccess();
  const { store, client, socketPath } = await fixture(t, () => new Date(), {
    ...access.env, OSTROM_M4_OWNER_EMAILS: email, OSTROM_M4_CHIEF_PM_SESSION_ID: "fixture-chief",
  }, access.options.fetchJwks);
  const get = m4Get(socketPath, access.assertion(email));
  const hostsPath = "/v1/m4/hosts";
  const auditPath = "/v1/m4/audit";
  const listHosts = () => client.request<{ generatedAt: string; hosts: OrchestratorHost[] }>("GET", hostsPath);
  const listAudit = (query = "") =>
    get<{ generatedAt: string; entries: OperatorAuditEntry[] }>(auditPath + query);
  assert.deepEqual((await listHosts()).hosts, []);
  assert.deepEqual((await listAudit()).entries, []);
  const { ownerEmails } = createServerWritePolicyConfig({ ownerEmails: [email] });
  const actor = verifyOwnerActor(email, ownerEmails);
  const host = store.createPendingHostPairing({
    connectorKind: "orca", hostLabel: "Fixture host", endpointUrl: "https://host.example/api", createdBy: actor,
  });
  const expires = new Date(Date.now() + 4.5 * 86_400_000).toISOString();
  store.approveHostPairing({ hostId: host.id, actor, ownerConfirmed: true,
    tokenSecretRef: "secret-ref-fixture", tokenExpiresAt: expires });
  const hosts = await listHosts();
  assert.ok(Number.isFinite(Date.parse(hosts.generatedAt)));
  assert.equal(hosts.hosts[0]?.status, "reachable");
  assert.equal(hosts.hosts[0]?.expiryWarning, "expiring_soon");
  assert.equal(hosts.hosts[0]?.daysRemaining, 5);
  const detail = { forcedQueue: true, token: "raw-token-fixture" };
  store.recordOperatorAudit({ actor: actor.email, connectorKind: "orca", hostId: host.id, action: "send",
    outcome: "succeeded", deliveryMode: "queue", detail });
  const audit = await listAudit(`?limit=1&action=send&hostId=${host.id}`);
  assert.ok(Number.isFinite(Date.parse(audit.generatedAt)));
  assert.deepEqual(audit.entries.map(({ action, deliveryMode, detail }) => ({ action, deliveryMode, detail })),
    [{ action: "send", deliveryMode: "queue", detail: { forcedQueue: true } }]);
  assert.deepEqual((await listAudit("?action=send&hostId=missing-fixture")).entries, []);
  assert.deepEqual((await listAudit("?limit=1")).entries, audit.entries);
  assert.equal((await listAudit("?limit=200")).entries.length, 3);
  for (const query of ["?limit=0", "?limit=201", "?limit=", "?limit=1.5", "?limit=1e2"]) {
    await assert.rejects(listAudit(query), { status: 400 });
  }
  assert.doesNotMatch(JSON.stringify({ hosts, audit }), /raw-token-fixture|secret-ref-fixture|tokenSecretRef/);
  await assert.rejects(client.request("POST", hostsPath, {}), { status: 404 });
  await assert.rejects(client.request("POST", auditPath, {}), { status: 404 });
});

test("the socket validates pilot ingestion atomically and serves filtered reads", async (t) => {
  const at = "2026-11-27T01:00:00.000Z";
  const { client } = await fixture(t, () => at);
  const route = "/v1/pilot-attempts";
  const attempt = pilotAttemptFixture(1, at);
  await assert.rejects(client.request("POST", route, pilotReport({
    confirmed: [attempt, { ...attempt, fields: { ...attempt.fields, attemptN: 0 } }],
  })), { status: 400 });
  const list = (query = "") => client.request<ReturnType<PlatformStore["listPilotAttempts"]>>("GET", route + query);
  assert.equal((await list()).attempts.length, 0);
  await assert.rejects(client.request("POST", route, { pilotAttempts: { available: false } }), { status: 400 });
  const supplied = { ...attempt, dispatch: { ...attempt.dispatch, text: "PRIVATE_FIXTURE" },
    fields: { ...attempt.fields, summary: "PRIVATE_FIXTURE" } };
  assert.deepEqual(await client.request("POST", route, { pilotAttempts: { ...pilotReport(), confirmed: [supplied] } }),
    { hostId: pilotHost, upsertedAttempts: 1, upsertedUnjoined: 0 });
  const report = await list(`?host=${pilotHost}&jobKind=repo-change&tier=luna&bucket=confirmed&days=1`);
  assert.equal(report.windowDays, 1);
  assert.equal(report.attempts.length, 1);
  assert.deepEqual(report.attempts[0]?.dispatch, attempt.dispatch);
  assert.deepEqual(report.attempts[0]?.fields, attempt.fields);
  assert.doesNotMatch(JSON.stringify(report), /PRIVATE_FIXTURE/);
  assert.equal((await list("?host=second-fixture")).attempts.length, 0);
  assert.equal((await list("?bucket=provisional")).attempts.length, 0);
  for (const query of ["?days=0", "?days=91", "?days=1.5", "?days=", "?bucket=invalid"]) {
    await assert.rejects(list(query), { status: 400 });
  }
});

test("pilot ingestion accepts URL-encoded T3 provenance IDs and rejects invalid lengths or characters", async (t) => {
  const at = "2026-11-27T01:00:00.000Z";
  const { client, store } = await fixture(t, () => at);
  const attempt = pilotAttemptFixture(1, at);
  const threadId = "thread:delegated-task:command%3Amcp%3A00000000-0000-4000-8000-000000000001%3Adelegate-task%3A00000000-0000-4000-8000-000000000002";
  const messageId = "message:mcp:00000000-0000-4000-8000-000000000001:thread-send:00000000-0000-4000-8000-000000000002";
  const runId = "run:thread:thread%3Adelegated-task%3Acommand%253Amcp%253A00000000-0000-4000-8000-000000000001%253Adelegate-task%253A00000000-0000-4000-8000-000000000002:ordinal:1";
  const provenance = { provider: "codex", threadId, messageId, runId, at } as const;
  const payload = pilotReport({ confirmed: [{ ...attempt, dispatch: provenance, handback: provenance }] });
  assert.deepEqual(store.recordPilotAttempts(payload), { hostId: pilotHost, upsertedAttempts: 1, upsertedUnjoined: 0 });
  const second = pilotReport({ confirmed: [{ ...attempt, fields: { ...attempt.fields, attemptId: "123e4567-e89b-42d3-a456-000000000099" }, dispatch: provenance, handback: provenance }] });
  assert.deepEqual(await client.request("POST", "/v1/pilot-attempts", second),
    { hostId: pilotHost, upsertedAttempts: 1, upsertedUnjoined: 0 });
  for (const invalid of ["", " ", "bad\nvalue", "x".repeat(513)]) {
    const malformed = pilotReport({ confirmed: [{ ...attempt, dispatch: { ...provenance, threadId: invalid } }] });
    assert.throws(() => store.recordPilotAttempts(malformed), /invalid threadId/);
    await assert.rejects(client.request("POST", "/v1/pilot-attempts", malformed), { status: 400 });
  }
});

test("Factory ingestion accepts verified merges and aggregate owner interactions over the socket", async (t) => {
  const { client, store } = await fixture(t);
  const now = new Date().toISOString();
  const day = now.slice(0, 10);
  const repository = "example-org/example-app";
  const coverageStartAt = new Date(Date.parse(now) - 86_400_000).toISOString();
  const rollup = { hostId: "local", coverageStartAt, latestInteractionAt: now,
    days: [{ day, typedMessages: 2, cardAnswers: 1, secretPrompts: 1, secretSaved: 0 }] };
  const rollupPath = "/v1/owner-interactions/rollups";
  const mergePath = "/v1/github/merged-prs";
  assert.deepEqual(await client.request("GET", "/v1/owner-interactions"), { sources: [], days: [] });
  assert.deepEqual(await client.request("POST", rollupPath, rollup), rollup);
  const { day: _day, ...counts } = rollup.days[0]!;
  const hours = [{ hourUtc: now.slice(0, 13), ...counts }];
  assert.deepEqual(await client.request("POST", "/v1/owner-interactions/rollup", { ...rollup, hours }), { ...rollup, hours });
  await assert.rejects(client.request("POST", rollupPath, { ...rollup, hours: [{ ...hours[0], typedMessages: -1 }] }), { status: 400 });
  await assert.rejects(client.request("POST", rollupPath, { ...rollup, days: [{ ...rollup.days[0], day: "2026-02-30" }] }), { status: 400 });
  assert.deepEqual(await client.request("GET", "/v1/owner-interactions"), store.readOwnerInteractionSummary());
  const merged = { repository, number: 1, mergedAt: now };
  await assert.rejects(client.request("POST", mergePath, { prs: [merged, { ...merged, number: 0 }] }), { status: 400 });
  assert.equal(store.readFactoryMetrics().ownerInteractionsPerUnit.mergedPrs7d, 0);
  assert.deepEqual(await client.request("POST", mergePath, { prs: [merged, { ...merged, repository: repository.toUpperCase() }] }), { mergedUpserted: 1 });
  const { factory } = await client.request<{ factory: FactoryMetrics }>("GET", "/v1/health/summary");
  assert.equal(factory.ownerInteractionsPerUnit.value, 4);
  assert.equal(factory.ownerInteractionsPerUnit.interactionsPerDay7d, 4);
  assert.equal(factory.ownerInteractionsPerUnit.decisionPrompts7d, 2);
  assert.equal(factory.ownerInteractionsPerUnit.decisionPromptsPerDay7d, 2);
  assert.equal(factory.dailySeries14d.find((item) => item.day === day)?.decisionPrompts, 2);
});

test("Factory GET validates range, granularity and custom UTC boundaries", async (t) => {
  const { client } = await fixture(t, () => "2026-11-03T08:20:00Z", { OSTROM_PROMPT_BASELINE_PER_DAY: "53" });
  const get = (query = "") => client.request<FactoryRangeMetrics>("GET", `/v1/factory${query}`);
  const getAnalytics = (query: string): Promise<AnalyticsSummaryResponse> => client.request("GET", `/v1/analytics/summary${query}`);
  for (const [query, range, granularity, count] of [
    ["", "7d", "day", 7], ["?range=24h", "24h", "hour", 24], ["?range=7d", "7d", "day", 7],
    ["?range=14d", "14d", "day", 14], ["?range=30d", "30d", "day", 30],
    ["?range=24h&granularity=day", "24h", "day", 1], ["?range=7d&granularity=hour", "7d", "hour", 168],
    ["?from=2026-11-02&to=2026-11-04", "custom", "hour", 48],
    ["?from=2026-11-02&to=2026-11-04&granularity=day", "custom", "day", 2],
    ["?from=2026-11-02&to=2026-11-05", "custom", "day", 3],
    ["?range=custom&from=2026-11-02&to=2026-11-05", "custom", "day", 3],
    ["?from=2026-11-02T10:15%2B08:00&to=2026-11-02T04:30Z&granularity=hour", "custom", "hour", 3],
    ["?range=custom&from=2026-09-01&to=2026-11-30", "custom", "day", 90],
  ] as const) {
    const result = await get(query);
    assert.equal(result.range, range);
    assert.equal(result.granularity, granularity);
    assert.equal(result.series.length, count);
    assert.equal(result.s5BaselinePerBucket, granularity === "hour" ? 2.2 : 53);
    assert(result.series.every(({ mergedPrs, completedGoals }) => mergedPrs === 0 && completedGoals === 0));
    if (granularity === "hour") {
      assert.equal(result.hourlyAvailable, false);
      assert(result.series.every(({ ownerInteractions }) => ownerInteractions === null));
    }
    const summary = await getAnalytics(query);
    assert.equal(summary.range, result.range);
    assert.equal(summary.granularity, result.granularity);
    assert.equal(summary.delivery.priorRange?.series.length ?? null, granularity === "day" && range !== "24h" ? count : null);
  }
  const today = await get("?range=today&tz=Asia%2FShanghai");
  assert.equal(today.range, "today");
  assert.equal(today.granularity, "hour");
  assert.equal(today.series.at(-1)?.partial, true);
  const todaySummary = await getAnalytics("?range=today&tz=Asia%2FShanghai");
  assert.equal(todaySummary.delivery.priorRange?.to, "2026-11-02T08:20:00.000Z");
  assert.equal(todaySummary.delivery.completeDelta?.comparisonBasis, "same_time_yesterday");
  const custom = await get("?from=2026-11-02T10:15%2B08:00&to=2026-11-02T04:30Z&granularity=hour");
  assert.equal(custom.from, "2026-11-02T02:15:00.000Z");
  assert.equal(custom.to, "2026-11-02T04:30:00.000Z");
  assert.deepEqual(custom.series.map(({ bucket }) => bucket), ["2026-11-02T02", "2026-11-02T03", "2026-11-02T04"]);
  const summary = await getAnalytics("?from=2026-11-02T10:15%2B08:00&to=2026-11-02T04:30Z&granularity=hour");
  assert.equal(summary.from, custom.from);
  assert.equal(summary.to, custom.to);
  const { currentRange, ...delivery } = summary.delivery;
  assert.equal(currentRange?.countedThrough, custom.to);
  assert.deepEqual(summary.series, custom.series);
  assert.deepEqual(delivery, { priorRange: null, completeDelta: null, mergedPrsByRepo: [],
    repositoryWindow: { current: { from: custom.from, to: custom.to, total: 0 }, prior: null } });
  assert.deepEqual(summary.cost, { digest: null, completeDelta: null,
    todayCompare: { currentUsd: null, priorUsd: null, mode: "yesterday" } });
  const emptyStats = { sampleCount: 0, medianMinutes: null, p90Minutes: null };
  const emptyMetric = (source: string) => ({
    current: emptyStats, prior: emptyStats, deltaPct: null, source, cause: "No timed samples in window",
  });
  assert.deepEqual(summary.quality, {
    pilotSummary: { total: 0, accepted: 0, failed: 0, earlyStop: 0, blocked: 0, byTier: [], byReason: [] },
    repoChecks: [], policyEvents: [], openFriction: [], datedAudits: [], qualityAuditsStatus: "unconfigured",
    feedbackLoops: {
      workerSession: emptyMetric("Semon pilot"),
      ownerDecisionWait: { ...emptyMetric("Ostrom decisions"), openCount: 0 },
      taskTurnaround: { ...emptyMetric("Semon tasks"), workerActiveMedianMinutes: null, pastEtaCount: 0 },
      dispatchToMerge: emptyMetric("GitHub + pilot"),
    },
    auditFreshness: {
      key: "quality:audits", source: "Quality audits", group: "quality", lastSuccessAt: null,
      status: "unconfigured", stale: false, error: null, cause: "Quality audits path is unconfigured",
    },
  });
  assert.deepEqual(summary.adoption, { trafficDaily: [], socialProfiles: [] });
  await assert.rejects(client.request("POST", "/v1/analytics/summary", {}), { status: 404 });
  for (const query of [
    "?range=5d", "?range=", "?range=custom", "?range=7d&granularity=weekly", "?range=14d&granularity=hour",
    "?from=2026-11-02", "?to=2026-11-03", "?range=7d&from=2026-11-02&to=2026-11-03",
    "?from=2026-02-30&to=2026-03-05", "?from=2026-11-02T10:00&to=2026-11-03",
    "?from=2026-11-03&to=2026-11-03", "?from=2026-11-04&to=2026-11-03",
    "?from=2026-01-01&to=2026-07-01", "?from=2026-11-02T00:30Z&to=2026-11-09T00:30Z&granularity=hour",
    "?range=7d&range=30d", "?days=7",
  ]) {
    await assert.rejects(get(query), { status: 400 }, query);
    await assert.rejects(getAnalytics(query), { status: 400 }, query);
  }
});

test("Analytics serves quality audits from the file configured at runtime", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "ostrom-analytics-audits-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const path = join(directory, "audits.json");
  const { client } = await fixture(t, undefined, { OSTROM_QUALITY_AUDITS_PATH: path });
  const quality = async () => (await client.request<AnalyticsSummaryResponse>("GET", "/v1/analytics/summary")).quality;
  const auditSource = async (route: string) => {
    const { sourceFreshness } = await client.request<{ sourceFreshness: SourceFreshness[] }>("GET", route);
    return sourceFreshness.find(({ key }) => key === "quality:audits");
  };
  assert.deepEqual((await quality()).datedAudits, []);
  const routes = ["/v1/dashboard", "/v1/health/summary"];
  async function assertStatus(status: "observed" | "unavailable") {
    const result = await quality();
    assert.equal(result.qualityAuditsStatus, status);
    assert.equal(result.auditFreshness.status, status);
    for (const route of routes) assert.deepEqual(await auditSource(route), result.auditFreshness);
  }
  await assertStatus("unavailable");
  writeFileSync(path, "[]");
  await assertStatus("observed");
  const audit = { ...datedAuditFixture, asOf: new Date(Date.now() - 86_400_000).toISOString() };
  writeFileSync(path, JSON.stringify([audit]));
  const { datedAudits, auditFreshness } = await quality();
  assert.deepEqual(datedAudits, [audit]);
  assert.equal(auditFreshness.status, "fresh");
  for (const route of routes) assert.deepEqual(await auditSource(route), auditFreshness);
  writeFileSync(path, "{malformed");
  await assertStatus("unavailable");
  writeFileSync(path, " ".repeat(256 * 1024 + 1));
  await assertStatus("unavailable");
});

test("the reminder API syncs active items and lists open reminders by source", async (t) => {
  const { client, store } = await fixture(t);
  const source = "check-in";
  const reminders = [{ key: "review", summary: "Review the notes", detail: { ownerPage: true, routeTo: "owner" } }];
  const post = "/v1/reminders/sync";
  assert.deepEqual(await client.request("GET", "/v1/reminders"), []);
  const result = await client.request<ReturnType<PlatformStore["syncDigestReminders"]>>("POST", post, { source, reminders });
  assert.equal(result.source, source);
  assert.equal(result.resolvedCount, 0);
  assert.equal(result.reminders.length, 1);
  assert.deepEqual(result.reminders[0]?.detail, { source, key: "review", ownerPage: false, routeTo: "digest_reminder" });
  assert.deepEqual(await client.request("GET", "/v1/reminders"), store.listDigestReminders());
  assert.deepEqual(await client.request("GET", "/v1/reminders?source=check-in"), result.reminders);
  assert.deepEqual(await client.request("GET", "/v1/reminders?source=other"), []);
  await assert.rejects(client.request("POST", post, { source, reminders: [...reminders, ...reminders] }), { status: 400 });
  await assert.rejects(client.request("POST", post, { source, reminders: [{ ...reminders[0], laneSlug: "missing" }] }), { status: 404 });
  assert.deepEqual(await client.request("POST", post, { source, reminders: [] }), { source, reminders: [], resolvedCount: 1 });
  assert.deepEqual(await client.request("GET", "/v1/reminders"), []);
});

test("the Unix socket exposes append-only checkpoints under the caller's lane", async (t) => {
  let now = "2026-11-27T04:00:00Z";
  const { store, socketPath, client } = await fixture(t, () => now);
  const owner = store.upsertAgent({ id: "fixture-owner", role: "manager", connectorKind: "t3", hostId: "east",
    externalRef: "environment/thread-owner", label: "Manager", status: "active" });
  const lane = store.createLane({ slug: "first", name: "First", ownerAgentId: owner.id });
  const route = "/v1/checkpoints";
  const input = { callerThread: "thread-owner", kind: "ack", summary: "Received", laneId: "ignored-lane", actorThread: "ignored-thread" };
  const response = await rawRequest(socketPath, "POST", `${route}/self`, { "content-type": "application/json" }, JSON.stringify(input));
  assert.equal(response.status, 201);
  const checkpoint = response.data as LaneCheckpoint;
  assert.equal(checkpoint.laneId, lane.id);
  assert.equal(checkpoint.actorThread, input.callerThread);
  assert.deepEqual(await client.request("GET", `${route}?lane=first&kind=ack&since=2026-11-27T04:00:00Z&limit=1`), [checkpoint]);
  assert.deepEqual(await client.request("GET", `${route}?kind=status`), []);
  await assert.rejects(client.request("POST", `${route}/self`, { ...input, callerThread: "unknown" }), { status: 403 });
  await assert.rejects(client.request("POST", `${route}/self`, { ...input, kind: "invalid" }), { status: 400 });
  await assert.rejects(client.request("GET", `${route}?limit=201`), { status: 400 });
  for (const method of ["PUT", "PATCH", "DELETE"]) {
    for (const path of [route, `${route}/self`, `${route}/${checkpoint.id}`]) {
      assert.equal((await rawRequest(socketPath, method, path, {})).status, 404);
    }
  }
  assert.deepEqual(await client.request("GET", route), [checkpoint]);
  const shipment = { ...input, kind: "shipped", summary: "Merged the export changes" };
  await assert.rejects(client.request("POST", `${route}/self`, shipment), { status: 400, message: /ownerLine.*15 words/ });
  const ref = "https://github.com/example/release/pull/42";
  const ownerLine = "Release Kit exports reports faster.";
  const shipped = await client.request<LaneCheckpoint>("POST", `${route}/self`, { ...shipment, ownerLine, refId: ref });
  assert.deepEqual(await client.request("GET", `${route}?id=${shipped.id}&lane=first`), {
    ...shipped, pullRequestUrl: "https://github.com/example/release/pull/42",
  });
  await assert.rejects(client.request("GET", `${route}?id=${shipped.id}&lane=another`), { status: 404 });
  now = "2026-11-27T05:00:00Z";
  const newer = await client.request<LaneCheckpoint>("POST", `${route}/self`, { ...shipment, ownerLine, refId: `${ref}0` });
  const filters = `${route}?lane=first&kind=shipped&since=${shipped.createdAt}&limit=1`;
  assert.deepEqual(await client.request("GET", filters), [newer]);
  assert.deepEqual(await client.request("GET", `${filters}&ref=${encodeURIComponent(ref)}`), [shipped]);
  assert.deepEqual(await client.request("GET", `${route}?kind=ack&ref=${encodeURIComponent(ref)}`), []);
  await assert.rejects(client.request("GET", `${route}?ref=`), { status: 400 });
});

test("checkpoint owners can select one of their lanes explicitly", async (t) => {
  const { store, client } = await fixture(t);
  const owner = store.upsertAgent({ id: "multi-owner", role: "manager", connectorKind: "t3", hostId: "east",
    externalRef: "environment/thread-multi", label: "Manager", status: "active" });
  const first = store.createLane({ slug: "lane-a", name: "Lane A", ownerAgentId: owner.id });
  store.createLane({ slug: "lane-b", name: "Lane B", ownerAgentId: owner.id });
  const otherOwner = store.upsertAgent({ id: "other-owner", role: "manager", connectorKind: "t3", hostId: "west",
    externalRef: "environment/thread-other", label: "Other manager", status: "active" });
  store.createLane({ slug: "other-lane", name: "Other lane", ownerAgentId: otherOwner.id });
  const route = "/v1/checkpoints/self";
  const input = { callerThread: "thread-multi", kind: "status", summary: "Ready" };
  await assert.rejects(client.request("POST", route, input), { status: 403, message: /exactly one owned lane/ });
  const checkpoint = await client.request<LaneCheckpoint>("POST", route, { ...input, laneSlug: "lane-a" });
  assert.equal(checkpoint.laneId, first.id);
  assert.equal(checkpoint.laneSlug, "lane-a");
  assert.equal(checkpoint.actorThread, input.callerThread);
  await assert.rejects(client.request("POST", route, { ...input, laneSlug: "other-lane" }), { status: 403 });
  await assert.rejects(client.request("POST", route, { ...input, laneSlug: "missing-lane" }), { status: 404 });
  await assert.rejects(client.request("POST", route, { ...input, laneSlug: "bad/slug" }), { status: 400 });
});

test("the Unix socket lists scoped unread announcements and records idempotent receipts", async (t) => {
  let now = "2026-11-27T04:00:00Z";
  const { store, client } = await fixture(t, () => now);
  for (const slug of ["author", "reader", "other"]) {
    const owner = store.upsertAgent({ id: `${slug}-owner`, role: "manager", connectorKind: "t3", hostId: "east",
      externalRef: `thread-${slug}`, label: "Manager", status: "active" });
    store.createLane({ slug, name: slug, ownerAgentId: owner.id });
  }
  const route = "/v1/announcements";
  const input = { callerThread: "thread-author", title: "Review", body: "Review the plan", scopeLanes: ["reader"],
    expiresAt: "2026-11-27T05:00:00Z" };
  const announcement = await client.request<Announcement>("POST", `${route}/self`, input);
  assert.equal(announcement.readByCaller, true);
  assert.equal(announcement.readCount, 1);
  assert.equal(announcement.targetLaneCount, 1);
  assert.deepEqual(await client.request("GET", `${route}?callerThread=thread-reader&unread=true&limit=1`),
    [{ ...announcement, readByCaller: false }]);
  assert.deepEqual(await client.request("GET", `${route}?lane=other&unread=true`), []);
  await assert.rejects(client.request("GET", `${route}?unread=true`), { status: 400 });
  await assert.rejects(client.request("GET", `${route}?unread=bad`), { status: 400 });
  await assert.rejects(client.request("POST", `${route}/self`, { ...input, callerThread: "unknown" }), { status: 403 });
  const readPath = `${route}/${announcement.id}/self-read`;
  await assert.rejects(client.request("POST", readPath, { callerThread: "unknown" }), { status: 403 });
  await assert.rejects(client.request("POST", `${route}/missing/self-read`, { callerThread: "thread-reader" }), { status: 404 });
  const read = await client.request("POST", readPath, { callerThread: "thread-reader" });
  assert.deepEqual(read, { ...announcement, readCount: 2, readByLaneSlugs: ["author", "reader"], readByCaller: true });
  assert.deepEqual(await client.request("POST", readPath, { callerThread: "thread-reader" }), read);
  assert.deepEqual(await client.request("GET", `${route}?lane=reader&unread=true`), []);
  now = "2026-11-27T05:00:00Z";
  assert.deepEqual(await client.request("GET", route), []);
  assert.deepEqual(await client.request("GET", `${route}?lane=reader&includeExpired=1`), [read]);
});

function rawRequest(socketPath: string, method: string, path: string, headers: OutgoingHttpHeaders, body?: string):
  Promise<{ status: number | undefined; contentType: string | undefined; data: unknown }> {
  return new Promise((resolve, reject) => {
    const req = request({ socketPath, method, path, headers }, (response) => {
      response.setEncoding("utf8");
      let text = "";
      response.on("data", (chunk: string) => { text += chunk; });
      response.once("error", reject);
      response.once("end", () => {
        try {
          resolve({
            status: response.statusCode, contentType: response.headers["content-type"],
            data: JSON.parse(text) as unknown,
          });
        } catch (error) {
          reject(error);
        }
      });
    });
    req.once("error", reject);
    req.end(body);
  });
}

function rawPost(socketPath: string, path: string, body?: string, length?: number, extraHeaders?: OutgoingHttpHeaders) {
  const headers = length === undefined ? { "transfer-encoding": "chunked" } : { "content-length": length };
  return rawRequest(socketPath, "POST", path, { ...headers, ...extraHeaders }, body);
}

test("the Unix socket is private, and the decision API returns 201, 404, and 409", async (t) => {
  const { store, socketPath, client } = await fixture(t);
  assert.equal(statSync(socketPath).mode & 0o777, 0o600);
  assert.deepEqual(await client.request("GET", "/v1/health"), { ok: true });
  await assert.rejects(startPlatformApiServer({ store, socketPath }), { code: "EADDRINUSE" });
  assert.deepEqual(await client.request("GET", "/v1/health"), { ok: true });

  const chiefDecision = { ...entry, authority: "chief_pm" };
  const response = await rawPost(socketPath, "/v1/decisions", JSON.stringify(chiefDecision));
  assert.equal(response.status, 201);
  assert.equal(response.contentType, "application/json");
  const pending = response.data as Decision;
  assert.equal(pending.status, "pending");
  assert.deepEqual(await client.request("GET", "/v1/decisions?status=pending"), [pending]);
  assert.deepEqual(await client.request("GET", `/v1/decisions/${pending.id}`), pending);
  await assert.rejects(client.request("GET", "/v1/decisions/missing"), { status: 404 });
  await assert.rejects(client.request("GET", "/v1/unknown"), PlatformApiError);
  assert.equal((await client.request<DecisionVerification>("GET", "/v1/decisions/missing/verify")).status, "not_found");

  const answer = { status: "approved", decidedBy: "owner", answer: { permitted: true } };
  const endpoint = `/v1/decisions/${pending.id}`;
  const approved = await client.request<Decision>("POST", `${endpoint}/answer`, answer);
  assert.deepEqual(approved.answer, answer.answer);
  assert.equal((await client.request<DecisionVerification>("GET", `${endpoint}/verify`)).valid, true);
  await assert.rejects(client.request("POST", `${endpoint}/answer`, answer), { status: 409 });
  const replacement = await client.request<Decision>("POST", "/v1/decisions", { ...chiefDecision, id: "replacement" });
  await assert.rejects(client.request("POST", "/v1/decisions", { ...chiefDecision, id: "replacement" }), { status: 409 });
  const revoked = await client.request<Decision>("POST", `${endpoint}/supersede`, { supersededById: replacement.id, actor: "owner" });
  assert.deepEqual(revoked, { ...approved, status: "superseded", supersededById: replacement.id });
  assert.equal((await client.request<DecisionVerification>("GET", `${endpoint}/verify`)).valid, false);
  assert.equal((await client.request<Decision>("POST", "/v1/decisions/replacement/decide", answer)).status, "approved");
});

test("manager inbox controls on the Unix socket report the current paused lanes", async (t) => {
  const { store, socketPath, client } = await fixture(t, undefined, { OSTROM_INBOX_ROUTER_ENABLED: "1" });
  store.createLane({ slug: "alpha", name: "Alpha" });
  store.createLane({ slug: "beta", name: "Beta" });

  for (const action of ["pause", "resume"]) {
    await assert.rejects(client.request("POST", `/v1/managers/missing/${action}`), { status: 404, code: "not_found" });
  }
  for (const [slug, pausedSlugs] of [["beta", ["beta"]], ["alpha", ["alpha", "beta"]]] as const) {
    const response = await rawRequest(socketPath, "POST", `/v1/managers/${slug}/pause`, {});
    assert.equal(response.status, 200);
    assert.deepEqual(response.data, { slug, paused: true, settled: true, pausedSlugs });
  }
  const response = await rawRequest(socketPath, "POST", "/v1/managers/alpha/resume", {});
  assert.equal(response.status, 200);
  assert.deepEqual(response.data, { slug: "alpha", paused: false, pausedSlugs: ["beta"] });
});

test("manager inbox controls reject writes when the router is inactive", async (t) => {
  const { store, client } = await fixture(t, undefined, {});
  store.createLane({ slug: "alpha", name: "Alpha" });
  for (const action of ["pause", "resume"]) {
    await assert.rejects(client.request("POST", `/v1/managers/alpha/${action}`), {
      status: 409, code: "lane_inbox_router_inactive",
    });
  }
});

test("the Unix server rejects public and symlinked socket parents before it binds", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "ostrom-api-parent-"));
  const store = PlatformStore.open(":memory:");
  t.after(() => {
    store.close();
    rmSync(directory, { recursive: true, force: true });
  });
  const publicParent = join(directory, "public");
  mkdirSync(publicParent);
  chmodSync(publicParent, 0o755);
  const publicSocket = join(publicParent, "api.sock");
  await assert.rejects(startPlatformApiServer({ store, socketPath: publicSocket }), /socket parent must be a private directory/);
  assert.equal(existsSync(publicSocket), false);

  const symlink = join(directory, "linked");
  symlinkSync(directory, symlink);
  await assert.rejects(startPlatformApiServer({ store, socketPath: join(symlink, "api.sock") }));
  assert.equal(existsSync(join(directory, "api.sock")), false);
});

test("owner decision outcomes and notes are discoverable in the digest", async (t) => {
  const { store, client, post } = await decisionWriteFixture(t);
  const deferred = store.createDecision({ ...entry, id: "defer" });
  const approved = store.createDecision({ ...entry, id: "approve" });
  const resolve = async (id: string, action: "approve" | "defer", note?: string) => {
    const { confirmationToken } = await post<{ confirmationToken: string }>("/v1/m4/confirmations", {
      action: `decision_${action}`, decisionId: id,
    });
    return post<Decision>(`/v1/m4/decisions/${id}/resolve`, { action, note, confirmationToken });
  };
  await assert.rejects(resolve("missing", "defer"), { status: 404 });
  const deferredResult = await resolve(deferred.id, "defer", "  Release next week  ");
  assert.equal(deferredResult.status, "deferred");
  assert.equal(deferredResult.rationale, "Release next week");
  await assert.rejects(resolve(deferred.id, "approve"), { status: 409 });
  const approvedResult = await resolve(approved.id, "approve");
  assert.equal(approvedResult.status, "approved");
  assert.equal(approvedResult.answer, entry.recommendation);
  assert.equal(approvedResult.rationale, null);
  assert.equal(approvedResult.decidedBy, decisionOwner.email);
  assert.deepEqual(store.listDecisionEvents(approved.id).at(-1)?.detail,
    { action: "approve", status: "approved", source: "dashboard_v2", resolution: entry.recommendation, note: null });

  const digest = await client.request<ReturnType<typeof generateOwnerDigest>>("GET", "/v1/digest");
  assert.deepEqual(digest.sections.decisions, []);
  assert.equal(digest.sections.decisionActions.length, 2);
  assert.match(digest.markdown, /Recent dashboard decisions/);
  assert.match(digest.markdown, /deferred · Release next week/);
});

test("invalid JSON, values, and oversized bodies return JSON errors", async (t) => {
  const { socketPath, client, store } = await fixture(t);
  const bad = await rawPost(socketPath, "/v1/decisions", "[");
  assert.equal(bad.status, 400);
  assert.equal(bad.contentType, "application/json");
  await assert.rejects(client.request("POST", "/v1/decisions", null), { status: 400 });
  await assert.rejects(client.request("POST", "/v1/decisions", { ...entry, urgency: "soon" }), { status: 400 });
  await assert.rejects(client.request("POST", "/v1/decisions", { ...entry, laneId: "missing" }), { status: 400 });
  await assert.rejects(client.request("GET", "/v1/decisions?status=unknown"), { status: 400 });
  await assert.rejects(client.request("GET", "/v1/decisions/%"), { status: 400 });
  for (const segment of [".", "..", "%2E%2E", "one%2Ftwo"]) {
    await assert.rejects(client.request("GET", `/v1/decisions/${segment}/verify`), { status: 400 });
    await assert.rejects(client.request("GET", `/v1/lanes/${segment}`), { status: 400 });
  }
  const bytes = 1024 * 1024 + 1;
  for (const result of [
    await rawPost(socketPath, "/v1/decisions", undefined, bytes),
    await rawPost(socketPath, "/v1/decisions", " ".repeat(bytes)),
  ]) {
    assert.deepEqual(result, {
      status: 413, contentType: "application/json", data: { error: "request body exceeds 1 MiB", code: "payload_too_large", fix: "Reduce the request size and retry." },
    });
  }
  assert.deepEqual(store.listDecisions(), []);
});

test("the goal completion route accepts requests with and without a JSON body", async (t) => {
  const { client, store } = await fixture(t);
  const lane = store.createLane({ slug: "releases", name: "Releases" });
  const lanePath = `/v1/lanes/${lane.slug}`;
  const completePath = `${lanePath}/goal/complete`;
  const input = { laneId: lane.id, statement: "Ship the release", metricName: "Releases", metricCurrent: 1,
    metricTarget: 2, weekStart: "2026-11-23" };
  const goal = store.setGoal(input);

  await assert.rejects(client.request("GET", completePath), { status: 404 });
  await assert.rejects(client.request("POST", completePath, null), { status: 400 });
  await assert.rejects(client.request("POST", completePath, { weekStart: "2026-02-30" }), { status: 400 });
  const completed = await client.request<Goal>("POST", completePath, { weekStart: goal.weekStart, metricCurrent: 2 });
  assert.ok(completed.completedAt);
  assert.deepEqual(completed, { ...goal, completedAt: completed.completedAt, updatedAt: completed.completedAt, metricCurrent: 2 });
  assert.deepEqual(await client.request("GET", lanePath), { ...lane, goal: completed });
  await assert.rejects(client.request("POST", completePath), { status: 404 });

  const replacement = store.setGoal({ ...input, statement: "Ship the next release" });
  assert.deepEqual(await client.request("GET", lanePath), { ...lane, goal: replacement });
  const closedReplacement = await client.request<Goal>("POST", completePath);
  assert.ok(closedReplacement.completedAt);
  assert.equal(closedReplacement.id, replacement.id);
  assert.equal(closedReplacement.metricCurrent, replacement.metricCurrent);
});

test("the goal list returns completed history and filters by lane slug", async (t) => {
  const { store, client } = await fixture(t);
  const product = store.createLane({ slug: "product", name: "Product" });
  const docs = store.createLane({ slug: "docs", name: "Docs" });
  store.createLane({ slug: "empty", name: "Empty" });
  const input = { statement: "Ship", metricName: "Releases", metricTarget: 1, weekStart: "2026-11-23" };
  assert.deepEqual(await client.request("GET", "/v1/goals"), []);

  const older = store.setGoal({ ...input, laneId: docs.id, weekStart: "2026-11-16" });
  store.setGoal({ ...input, laneId: product.id });
  const completed = store.completeGoal(product.id, { metricCurrent: 1 });
  assert.deepEqual(await client.request("GET", "/v1/goals"), [completed, older]);
  assert.deepEqual(await client.request("GET", "/v1/goals?lane=product"), [completed]);
  assert.deepEqual(await client.request("GET", "/v1/goals?lane=docs"), [older]);
  assert.deepEqual(await client.request("GET", "/v1/goals?lane=empty"), []);
  await assert.rejects(client.request("GET", "/v1/goals?lane=unknown"), { status: 404 });
});

test("the owner goal route enforces lane ownership and exposes a filterable audit log", async (t) => {
  const { client, store } = await fixture(t);
  const owner = store.upsertAgent({ id: "manager", role: "manager", connectorKind: "t3", hostId: "east",
    externalRef: "environment/thread-1", label: "Manager", status: "active" });
  const lane = store.createLane({ slug: "releases", name: "Releases", ownerAgentId: owner.id });
  const other = store.createLane({ slug: "unowned", name: "Unowned" });
  const path = `/v1/lanes/${lane.slug}/goal/self`;
  const input = { action: "set", callerThread: "thread-1", statement: "Ship the release", metricName: "Releases", metricTarget: 2 };
  await assert.rejects(client.request("GET", path), { status: 404 });
  await assert.rejects(client.request("POST", path, { ...input, callerThread: "foreign-thread" }), { status: 403 });
  await assert.rejects(client.request("POST", "/v1/lanes/unowned/goal/self", input), { status: 403 });
  await assert.rejects(client.request("POST", "/v1/lanes/missing/goal/self", input), { status: 404 });
  await assert.rejects(client.request("POST", path, { ...input, action: "delete" }), { status: 400 });
  await assert.rejects(client.request("POST", path, { ...input, callerThread: 1 }), { status: 400 });
  assert.deepEqual(await client.request("GET", "/v1/goals/audit"), []);

  type OwnerResult = { goal: Goal; audit: GoalAuditEvent };
  const set = await client.request<OwnerResult>("POST", path, { ...input, laneId: lane.id, laneSlug: lane.slug });
  assert.equal(set.goal.laneId, lane.id);
  assert.equal(set.audit.action, "set");
  const otherGoal = store.setGoal({ laneId: other.id, statement: "Triage incoming work", metricName: "Items", metricTarget: 4 });
  for (const action of ["set", "complete"]) {
    for (const conflict of [{ laneId: other.id }, { laneSlug: other.slug }]) {
      await assert.rejects(client.request("POST", path, { ...input, ...conflict, action, metricCurrent: 2 }),
        { status: 403, message: /goal request lane does not match route lane/ });
    }
  }
  assert.deepEqual(store.listGoals(lane.id), [set.goal]);
  assert.deepEqual(store.listGoals(other.id), [otherGoal]);
  assert.deepEqual(store.listGoalAuditEvents(), [set.audit]);

  const complete = await client.request<OwnerResult>("POST", path,
    { action: "complete", callerThread: owner.externalRef, weekStart: set.goal.weekStart, metricCurrent: 2 });
  assert.equal(complete.goal.id, set.goal.id);
  assert.equal(complete.goal.metricCurrent, 2);
  assert.equal(complete.audit.action, "complete");
  assert.deepEqual(await client.request("GET", "/v1/goals/audit"), [complete.audit, set.audit]);
  assert.deepEqual(await client.request("GET", `/v1/goals/audit?lane=${lane.slug}`), [complete.audit, set.audit]);
  assert.deepEqual(await client.request("GET", "/v1/goals/audit?lane=unowned"), []);
  await assert.rejects(client.request("GET", "/v1/goals/audit?lane=missing"), { status: 404 });
});

test("self decision routes derive lane and requester and restrict resolution to caller items", async (t) => {
  const { client, store } = await fixture(t);
  const firstOwner = store.upsertAgent({ id: "first-manager", role: "manager", connectorKind: "t3", hostId: "east",
    externalRef: "environment/thread-1", label: "Manager", status: "active" });
  const secondOwner = store.upsertAgent({ id: "second-manager", role: "manager", connectorKind: "t3", hostId: "east",
    externalRef: "environment/thread-2", label: "Manager", status: "active" });
  const first = store.createLane({ slug: "first", name: "First", ownerAgentId: firstOwner.id });
  const second = store.createLane({ slug: "second", name: "Second", ownerAgentId: secondOwner.id });
  const { requestedBy: _requestedBy, ...createInput } = entry;
  const created = await client.request<Decision>("POST", "/v1/decisions/self/create", {
    ...createInput, callerThread: "thread-1",
  });
  assert.equal(created.laneId, first.id);
  assert.equal(created.requestedBy, "thread-1");
  await assert.rejects(client.request("POST", "/v1/decisions/self/create", {
    ...createInput, callerThread: "thread-1", laneSlug: second.slug,
  }), { status: 403 });
  const other = store.createDecision({ ...entry, id: "other-lane-decision", laneId: second.id });
  await assert.rejects(client.request("POST", `/v1/decisions/${other.id}/self-resolve`, {
    callerThread: "thread-1", status: "resolved",
  }), { status: 403 });
  for (const status of ["approved", "rejected"]) {
    await assert.rejects(client.request("POST", `/v1/decisions/${created.id}/self-resolve`, {
      callerThread: "thread-1", status,
    }), { status: 400 });
  }
  const external = store.createDecision({ ...entry, id: "external-action-decision", laneId: first.id,
    evidence: { kind: "external_action" } });
  await assert.rejects(client.request("POST", `/v1/decisions/${external.id}/self-resolve`, {
    callerThread: "thread-1", status: "resolved",
  }), { status: 403 });
  assert.equal((await client.request<Decision>("POST", `/v1/decisions/${created.id}/self-resolve`, {
    callerThread: "thread-1", status: "retracted", note: "Obsolete",
  })).status, "retracted");
  await assert.rejects(client.request("POST", `/v1/decisions/${created.id}/self-resolve`, {
    callerThread: "thread-1", status: "resolved",
  }), { status: 409 });
  const decidedOther = store.createDecision({ ...entry, id: "decided-other-lane-decision", laneId: second.id });
  store.answerDecision(decidedOther.id, { status: "approved", decidedBy: "owner", answer: "Done" });
  await assert.rejects(client.request("POST", `/v1/decisions/${decidedOther.id}/self-resolve`, {
    callerThread: "thread-1", status: "resolved",
  }), { status: 403 });
  assert.equal((await client.request<Decision>("POST", `/v1/decisions/${other.id}/self-resolve`, {
    callerThread: "thread-2", status: "resolved",
  })).status, "resolved");
});

test("registry, policy, friction, budget, agent, and run endpoints use the same stored records", async (t) => {
  const { client, store } = await fixture(t);
  const lane = await client.request<Lane>("POST", "/v1/lanes", { slug: "platform", name: "Platform" });
  assert.deepEqual(await client.request("GET", "/v1/lanes"), [lane]);
  assert.deepEqual(await client.request("GET", "/v1/lanes/platform"), { ...lane, goal: null });
  await assert.rejects(client.request("GET", "/v1/lanes/missing"), { status: 404 });

  const goalRequest = { statement: "Record decisions.", metricName: "Decisions", metricTarget: 2, metricCurrent: 0 };
  const pending = await client.request<Decision>("POST", "/v1/decisions", { ...entry, laneId: lane.id });
  await assert.rejects(client.request("PUT", "/v1/lanes/platform/goal", { ...goalRequest, approvedDecisionId: pending.id }), { status: 400 });
  const goal = await client.request<Goal>("PUT", "/v1/lanes/platform/goal", goalRequest);
  assert.equal(goal.laneId, lane.id);
  assert.equal(goal.metricCurrent, 0);
  assert.deepEqual(await client.request("GET", "/v1/lanes/platform"), { ...lane, goal });

  assert.deepEqual(await client.request("GET", "/v1/policy/rules"), store.listPolicyRules());
  const policy = store.recordPolicyEvent({ ruleCode: "authority_routing", summary: "Review routing", laneId: lane.id });
  assert.deepEqual(await client.request("GET", "/v1/policy/events?ruleCode=authority_routing"), [policy]);
  const friction = await client.request("POST", "/v1/friction", {
    kind: "owner_intervention", summary: "Clarify routing", laneId: lane.id, ruleCode: "authority_routing",
  });
  assert.deepEqual(await client.request("GET", "/v1/friction?status=open"), [friction]);
  assert.deepEqual(await client.request("GET", "/v1/friction?status=kept"), []);
  const budget = await client.request("PUT", "/v1/budgets", {
    scopeKind: "lane", scopeId: lane.id, period: "weekly", capUsd: 20, warnPct: 75, spendSource: "semon",
  });
  assert.deepEqual(await client.request("GET", "/v1/budgets"), [budget]);
  const agent = store.upsertAgent({ id: "manager", role: "manager", laneId: lane.id, connectorKind: "t3",
    hostId: "host", externalRef: "external-agent", label: "Manager", status: "idle" });
  const lanePath = "/v1/lanes/platform";
  const update = { name: "Platform Work", status: "paused", priorityRank: 5 };
  const updatedLane = await client.request<Lane>("PATCH", lanePath, update);
  assert.deepEqual(updatedLane, { ...lane, ...update, updatedAt: updatedLane.updatedAt });
  assert.deepEqual(await client.request("GET", lanePath), { ...updatedLane, goal });
  await assert.rejects(client.request("PUT", lanePath, { ownerAgentId: null }), { status: 400, message: /ostrom lane move/ });
  for (const invalid of [{ name: " " }, { status: "blocked" }, { ownerAgentId: "" }, { ownerAgentId: "missing" },
    { priorityRank: 0.5 }, { priorityRank: null }]) {
    await assert.rejects(client.request("PUT", lanePath, invalid), { status: 400 });
  }
  await assert.rejects(client.request("PUT", "/v1/lanes/missing", update), { status: 404 });
  assert.deepEqual(await client.request("GET", lanePath), { ...updatedLane, goal });
  const run = store.upsertRun({ id: "run", agentId: agent.id, laneId: lane.id, connectorKind: "t3", hostId: "host",
    externalRunRef: "external-run", status: "completed" });
  assert.deepEqual(await client.request("GET", "/v1/agents"), [agent]);
  assert.deepEqual(await client.request("GET", "/v1/runs"), [run]);
  const link = "/v1/runs/run/semon-session";
  await assert.rejects(client.request("PUT", link, { sessionUid: "bad uid" }), { status: 400 });
  await assert.rejects(client.request("PUT", "/v1/runs/missing/semon-session", { sessionUid: "uid-1" }), { status: 404 });
  assert.deepEqual(await client.request("PUT", link, { sessionUid: "uid-1" }),
    { ...store.listRuns()[0], semonSessionUid: "uid-1" });
  assert.equal(store.listRuns()[0]?.semonSessionUid, "uid-1");
});

test("friction API records and updates retro actions and validates filters and patches", async (t) => {
  const { client } = await fixture(t);
  await client.request("POST", "/v1/friction", { kind: "correction", summary: "Clarified scope" });
  const input = { kind: "retro_action", summary: "Simplify CI", dueDate: "2026-12-11", retroDate: "2026-12-04" };
  const action = await client.request<FrictionEntry>("POST", "/v1/friction", input);
  assert.deepEqual(action, { ...input, id: action.id, status: "open", createdAt: action.createdAt, laneId: null, ruleCode: null });
  const filter = "/v1/friction?status=open&kind=retro_action";
  assert.deepEqual(await client.request("GET", filter), [action]);
  const path = `/v1/friction/${action.id}`;
  const update = { status: "kept", dueDate: null };
  assert.deepEqual(await client.request("PATCH", path, update), { ...action, ...update });
  assert.deepEqual(await client.request("GET", filter), []);
  assert.deepEqual(await client.request("GET", "/v1/friction?kind=retro_action"), [{ ...action, ...update }]);
  await assert.rejects(client.request("PATCH", "/v1/friction/missing", update), { status: 404 });
  for (const body of [{}, { unrelated: true }, { status: "invalid" }, { kind: "invalid" }, { retroDate: "2026-02-30" }]) {
    await assert.rejects(client.request("PATCH", path, body), { status: 400 });
  }
  await assert.rejects(client.request("POST", "/v1/friction", { ...input, dueDate: "2026-2-03" }), { status: 400 });
  await assert.rejects(client.request("GET", "/v1/friction?kind=invalid"), { status: 400 });
  await assert.rejects(client.request("GET", "/v1/friction?status=invalid"), { status: 400 });
});

test("lane detail returns scoped live records, joined PR checks and a bounded timeline", async (t) => {
  const { client, store } = await fixture(t, undefined, { OSTROM_LANE_REPO_ALIASES: '{"crawlab":["crawlab-pro","crawlab-docs"]}' });
  const now = new Date();
  const at = (hoursAgo: number) => new Date(now.getTime() - hoursAgo * 3_600_000).toISOString();
  const host = { hostId: "fixture-host", label: "Fixture host", mcpUrl: "https://fixture.example/mcp",
    originNamespace: null, connectionState: "connected" as const };
  const manager = { id: "manager", role: "manager", connectorKind: "t3", hostId: host.hostId,
    externalRef: "environment/owner-thread", label: "Lane Manager", status: "active", lastSeenAt: at(1) } as const;
  store.upsertAgent(manager);
  const lane = store.createLane({ slug: "crawlab", name: "Crawlab", ownerAgentId: manager.id });
  const other = store.createLane({ slug: "other", name: "Other" });
  const pr = (threadId: string, repository: string, number: number): T3PrInput => ({
    hostId: host.hostId, threadId, prHost: "github.com", repository, number,
    url: `https://github.com/${repository}/pull/${number}`, source: "manual", state: "open", watching: true,
    title: `Change ${number}`, headBranch: null, baseBranch: null, isDraft: false,
  });
  const alias = pr("foreign-thread", "org/Crawlab-Pro", 12);
  const ownerPr = pr("owner-thread", "org/tools", 9);
  const merged: T3PrInput = { ...pr("foreign-thread", "org/crawlab-docs", 3), state: "merged" };
  const snapshots: T3ThreadSnapshot[] = [{
    threadId: "owner-thread",
    agent: manager,
    runs: [{ id: "owner-run", agentId: "manager", connectorKind: "t3", hostId: host.hostId,
      externalRunRef: "private-owner-run", status: "running", model: "openai/gpt-6.2-sol", startedAt: at(1) }],
    prs: [ownerPr, pr("owner-thread", "org/crawlab-pro", alias.number)],
  }, {
    threadId: "worker-thread",
    agent: { id: "worker", role: "worker", connectorKind: "t3", hostId: host.hostId, laneId: lane.id,
      externalRef: "environment/worker-thread", label: "Lane Worker", status: "idle", lastSeenAt: at(2) },
    runs: [{ id: "legacy-run", agentId: "worker", connectorKind: "t3", hostId: host.hostId,
      externalRunRef: "private-legacy-run", status: "stalled", startedAt: at(2) }],
  }, {
    threadId: "foreign-thread",
    agent: { id: "foreign", role: "worker", connectorKind: "t3", hostId: host.hostId, laneId: other.id,
      externalRef: "environment/foreign-thread", label: "Other Worker", status: "waiting", lastSeenAt: at(1) },
    runs: [{ id: "foreign-run", agentId: "foreign", connectorKind: "t3", hostId: host.hostId,
      externalRunRef: "private-foreign-run", status: "waiting_approval", startedAt: at(1) }],
    prs: [alias, merged, pr("foreign-thread", "org/unrelated", 99)],
  }];
  store.reconcileT3Host(host, snapshots, { observedAt: now.toISOString() });
  store.upsertAgent({ id: "old-idle", role: "worker", laneId: lane.id, connectorKind: "codex", hostId: host.hostId,
    externalRef: "private-idle-ref", label: "Old idle", status: "idle", lastSeenAt: at(25) });
  store.upsertRun({ id: "lane-explicit-run", agentId: "foreign", laneId: lane.id, connectorKind: "t3", hostId: host.hostId,
    externalRunRef: "private-explicit-run", status: "waiting_input", startedAt: at(3) });
  store.upsertRun({ id: "lane-older-run", agentId: "foreign", laneId: lane.id, connectorKind: "t3", hostId: host.hostId,
    externalRunRef: "private-older-run", status: "running", startedAt: at(4) });
  store.upsertRun({ id: "lane-a-run", agentId: "foreign", laneId: lane.id, connectorKind: "t3", hostId: host.hostId,
    externalRunRef: "private-tied-run", status: "running", startedAt: at(3) });
  const goalInput = { statement: "Ship the first update", metricName: "Releases", metricTarget: 1 };
  store.setGoalAsOwner(lane.slug, "owner-thread", goalInput);
  const completed = store.completeGoalAsOwner(lane.slug, "owner-thread", { metricCurrent: 1 }).goal;
  const current = store.setGoalAsOwner(lane.slug, "owner-thread", { ...goalInput, statement: "Ship the second update" }).goal;
  store.setGoal({ ...goalInput, laneId: other.id, statement: "Another lane goal" });

  for (const sha of ["a", "b"]) store.recordGitHubPrCheck("org/crawlab-pro", alias.number, {
    headSha: sha.repeat(40), isDraft: true, rollupState: "failure", totalChecks: 25, failedChecks: 1,
  });
  store.recordT3PrWake({ ...alias, outcome: "failed", summary: "Checks failed", occurredAt: at(3), watchEnded: false });
  store.recordT3PrWake({ ...merged, outcome: "completed", summary: "Merged", occurredAt: at(4), watchEnded: true });

  const pending = store.createDecision({ ...entry, laneId: lane.id });
  const answered = store.answerDecision(store.createDecision({ ...entry, laneId: lane.id }).id,
    { status: "approved", decidedBy: "owner", answer: "Release" });
  store.createDecision({ ...entry, laneId: other.id });
  const alert = store.recordPolicyEvent({ ruleCode: "pr_green_ci", summary: "Checks failing", laneId: lane.id });
  const ownerAlert = store.recordPolicyEvent({ ruleCode: "two_failure_stop", summary: "Checks failed on two heads", laneId: lane.id });
  store.recordPolicyEvent({ ruleCode: "pr_green_ci", summary: "Unrelated alert", laneId: other.id });
  store.recordDedupedPolicyEvent({ ruleCode: "pr_green_ci", summary: "Earlier failure", laneId: lane.id }, "earlier", at(5));
  store.resolveInactivePolicyEvents("pr_green_ci", [], at(4));
  const friction = store.recordFriction({ kind: "correction", laneId: lane.id, summary: "Clarify next step" });
  store.recordFriction({ kind: "correction", laneId: other.id, summary: "Unrelated friction" });
  store.upsertRun({ id: "priced-finished-run", agentId: "worker", laneId: lane.id, connectorKind: "t3", hostId: host.hostId,
    externalRunRef: "private-priced-run", status: "completed", startedAt: now.toISOString(), semonSessionUid: "fixture-session" });
  store.upsertSpendSnapshot({ sessionUid: "fixture-session", source: "semon", usdEst: 1, coverage: "complete" });

  const path = "/v1/lanes/%63rawlab/detail";
  type Detail = ReturnType<typeof readLaneDetail>;
  const detail = await client.request<Detail>("GET", path);
  assert.deepEqual(detail.lane, lane);
  assert.deepEqual(detail.goal, current);
  assert.deepEqual(detail.goalHistory, [current, completed]);
  assert.deepEqual(detail.prs.map(({ number }) => number).sort((a, b) => a - b), [3, 9, 12]);
  const checks = detail.prs.find(({ number }) => number === alias.number);
  assert(checks);
  assert.equal(checks.rollupState, "failure");
  assert.equal(checks.failedChecks, 1);
  assert.equal(checks.totalChecks, 25);
  assert.equal(checks.consecutiveFailures, 2);
  assert.equal(checks.isDraft, true);
  assert.equal(checks.lastError, null);
  assert(checks.lastCheckedAt);
  assert.equal(checks.lastWakeAt, at(3));
  assert.deepEqual(detail.activeRuns.map(({ agentLabel, isLaneOwner, status, model, startedAt }) =>
    [agentLabel, isLaneOwner, status, model, startedAt]), [
    ["Lane Manager", true, "running", "openai/gpt-6.2-sol", at(1)],
    ["Lane Worker", false, "unknown", null, at(2)],
    ["Other Worker", false, "waiting_input", null, at(3)],
  ]);
  const otherDetail = await client.request<Detail>("GET", "/v1/lanes/other/detail");
  assert.deepEqual(otherDetail.activeRuns.map(({ agentLabel, status, startedAt }) => [agentLabel, status, startedAt]), [
    ["Other Worker", "waiting_approval", at(1)],
  ]);
  assert.deepEqual(detail.recentAgents, [
    { id: "manager", label: "Lane Manager", role: "manager", status: "active", lastSeenAt: at(1) },
    { id: "worker", label: "Lane Worker", role: "worker", status: "idle", lastSeenAt: at(2) },
  ]);
  assert.deepEqual(new Set(detail.decisions.map(({ id }) => id)), new Set([pending.id, answered.id]));
  assert.deepEqual(detail.alerts, [ownerAlert]);
  assert(detail.timeline.some(({ kind, summary }) => kind === "policy_alert" && summary === alert.summary));
  assert(detail.timeline.some(({ kind, summary }) => kind === "policy_alert" && summary === "Checks failed on two heads"));
  assert.deepEqual(detail.friction, [friction]);
  assert.equal(detail.spend.status, "unavailable");
  assert.equal(detail.spend.preferredUsd, null);
  assert.equal(detail.spend.scopeId, lane.id);
  assert.equal(detail.spend.period, "weekly");
  assert.deepEqual(new Set(detail.timeline.map(({ kind }) => kind)), new Set([
    "goal_updated", "goal_completed", "decision_created", "decision_answered", "policy_alert", "pr_wake", "pr_merged",
  ]));
  assert.deepEqual(detail.timeline.slice(-3).map(({ at: timestamp }) => timestamp), [at(3), at(4), at(5)]);
  assert.doesNotMatch(JSON.stringify(detail), /externalRef|externalRunRef|private-|callerThread|owner-thread|fixture\.example|Unrelated|Another lane goal/);

  const triage = store.recordPolicyEvent({ ruleCode: "goal_stale", summary: "lane: no recorded goal update for 24h",
    laneId: lane.id, detail: { routeTo: "chief_pm", ownerPage: false } });
  const withTriage = await client.request<Detail>("GET", path);
  assert.deepEqual(withTriage.alerts, [ownerAlert]);
  assert(withTriage.timeline.some(({ kind, summary }) => kind === "policy_alert" && summary === triage.summary));

  for (let i = 0; i < 26; i++) {
    store.recordPolicyEvent({ ruleCode: "pr_green_ci", summary: `Recent alert ${i}`, laneId: lane.id });
  }
  const rollupObserved = new Date();
  store.upsertSpendRollup({ scopeKind: "lane", scopeId: lane.id, period: "weekly", source: "semon",
    ...spendWindow("weekly", rollupObserved), observedAt: rollupObserved.toISOString(), sessionCount: 2,
    unpricedCount: 0, incompleteCount: 0, usdEst: 8, sourceReportedUsd: null, billedUsd: null, preferredUsd: 8,
    coverage: "complete", snapshotId: null, asOf: null });
  const updated = await client.request<Detail>("GET", path);
  assert.equal(updated.timeline.length, 25);
  assert.equal(updated.spend.status, "available");
  assert.equal(updated.spend.preferredUsd, 8);
  await assert.rejects(client.request("GET", "/v1/lanes/unknown/detail"), { status: 404 });
  await assert.rejects(client.request("PUT", path, {}), { status: 404 });
});

test("the Unix API writes budgets and exposes spend and GitHub PR observations", async (t) => {
  const { store, client } = await fixture(t);
  const budget = await client.request("PUT", "/v1/budgets", {
    scopeKind: "team", period: "daily", capUsd: 10, warnPct: 80, spendSource: "semon",
  });
  assert.deepEqual(await client.request("GET", "/v1/budgets"), [budget]);
  await assert.rejects(client.request("GET", "/v1/spend/summary?scopeKind=invalid"), { status: 400 });
  await assert.rejects(client.request("GET", "/v1/spend/summary?scopeKind=lane"), { status: 400 });
  const spend = await client.request<{ status: string; billedUsd: number | null }>("GET", "/v1/spend/summary");
  assert.equal(spend.status, "unavailable");
  assert.equal(spend.billedUsd, null);

  store.recordGitHubPrCheck("org/repo", 7, {
    headSha: "a".repeat(40), isDraft: false, rollupState: "failure", totalChecks: 2, failedChecks: 1,
  });
  assert.deepEqual(await client.request("GET", "/v1/github/prs"), store.listGitHubPrChecks());
  await assert.rejects(client.request("PUT", "/v1/github/prs", {}), { status: 404 });
});

test("linked PR reads paginate and include open or recently updated PRs", async (t) => {
  const old = "2026-11-30T00:00:00.000Z";
  const since = "2026-12-01T00:00:00.000Z";
  const { store, client } = await fixture(t, () => old, {});
  const lane = store.createLane({ slug: "release", name: "Release" });
  const host = { hostId: "example", label: "Example", mcpUrl: "https://example.test/mcp", originNamespace: null,
    connectionState: "connected" } as const;
  const pr = (number: number, state: T3PrInput["state"], threadId = "release-thread"): T3PrInput => ({
    hostId: host.hostId, threadId, prHost: "github.com", repository: "example/project", number,
    url: `https://github.com/example/project/pull/${number}`, source: "manual", state, watching: false,
    title: null, headBranch: null, baseBranch: null, isDraft: false,
  });
  const snapshot = (threadId: string, laneId: string | null, prs: T3PrInput[]): T3ThreadSnapshot => ({
    threadId, prs, runs: [],
    agent: { id: threadId, role: "worker", connectorKind: "t3", hostId: host.hostId, externalRef: `env/${threadId}`,
      laneId, label: "Worker", status: "idle" },
  });
  store.reconcileT3Host(host, [
    snapshot("release-thread", lane.id, [
      ...Array.from({ length: 202 }, (_, index) => pr(index + 1, "open")),
      pr(203, "closed"), pr(204, "merged"), pr(205, "closed"), pr(206, "merged"), pr(507, "open"), pr(508, "open"),
    ]),
    snapshot("other-thread", null, [pr(207, "open", "other-thread")]),
  ], { observedAt: since });
  const wake = (number: number, occurredAt: string) => store.recordT3PrWake({
    hostId: host.hostId, threadId: "release-thread", prHost: "github.com", repository: "example/project", number,
    outcome: "completed", summary: "Checks passed", occurredAt, watchEnded: true,
  });
  wake(203, since);
  wake(205, old);
  wake(206, old);
  store.setThreadPrMergedAt("github.com", "example/project", 204, since);
  store.setThreadPrMergedAt("github.com", "example/project", 206, since);
  wake(507, old);
  wake(508, old);
  const check = { headSha: null, isDraft: false, totalChecks: 0, failedChecks: 0 };
  store.recordGitHubPrCheck("example/project", 507, { ...check, rollupState: "closed" });
  store.recordGitHubPrCheck("example/project", 508, { ...check, rollupState: "success", mergedChecked: true });

  const list = (query = "") => client.request<T3ThreadPr[]>("GET", "/v1/prs" + query);
  const all = await list("?limit=500");
  assert.equal(all.length, 209);
  const firstPage = await list();
  assert.deepEqual(firstPage, all.slice(0, 200));
  assert.deepEqual(firstPage.filter(({ number }) => number >= 507).map(({ number, state }) => [number, state]),
    [[507, "closed"], [508, "merged"]]);
  assert.deepEqual(await list("?offset=200"), all.slice(200));
  assert.deepEqual(await list("?offset=2&limit=2"), all.slice(2, 4));
  assert.deepEqual(await list("?state=open&lane=release&limit=500"), all.filter(({ state, number }) => state === "open" && number < 207));
  assert((await list("?state=open")).every(({ number }) => number < 507));
  assert.deepEqual((await list("?state=merged")).map(({ number }) => number), [206, 508, 204]);
  const recent = `openOrSince=${encodeURIComponent(since)}`;
  const rows = await list(`?state=all&${recent}&limit=500`);
  assert.equal(rows.length, 206);
  assert(rows.slice(0, 203).every(({ state }) => state === "open"));
  assert.deepEqual(rows.slice(203).map(({ number }) => number), [203, 206, 204]);
  assert.deepEqual(await list(`?${recent}&offset=203&limit=2`), rows.slice(203, 205));
  for (const query of ["?limit=501", "?offset=-1", "?offset=1.5", "?offset=", "?offset=9007199254740992",
    "?openOrSince=invalid", "?openOrSince=2026-02-30T00:00:00Z", `?state=closed&${recent}`]) {
    await assert.rejects(list(query), { status: 400 }, query);
  }
});

test("the team spend summary can include lane costs for the same window", async (t) => {
  const { store, client } = await fixture(t);
  const lane = store.createLane({ slug: "platform", name: "Platform" });
  const empty = store.createLane({ slug: "release", name: "Release" });
  const now = new Date();
  const rollup = {
    scopeKind: "team", scopeId: null, period: "daily", source: "semon",
    ...spendWindow("daily", now), observedAt: now.toISOString(), sessionCount: 1, unpricedCount: 0, incompleteCount: 0,
    usdEst: 5, sourceReportedUsd: null, billedUsd: null, preferredUsd: 5, coverage: "complete", snapshotId: null, asOf: null,
  } as const;
  store.upsertSpendRollup(rollup);
  store.upsertSpendRollup({ ...rollup, scopeKind: "lane", scopeId: lane.id, usdEst: 3, preferredUsd: 3 });
  const path = "/v1/spend/summary?period=daily";
  const { lanes, ...team } = await client.request<Record<string, unknown>>("GET", `${path}&includeLanes=true`);
  assert.equal(team.preferredUsd, 5);
  assert.equal(team.scopeKind, "team");
  assert.equal(team.period, "daily");
  assert.deepEqual(lanes, [
    { laneId: lane.id, preferredUsd: 3, coverage: "complete" },
    { laneId: empty.id, preferredUsd: null, coverage: "unknown" },
  ]);
  const plain = await client.request<Record<string, unknown>>("GET", path);
  assert.equal(plain.preferredUsd, team.preferredUsd);
  assert.equal(plain.lanes, undefined);
});

test("lane detail exposes a completed current-week goal even when an older goal is open", async (t) => {
  const { store, client } = await fixture(t);
  const lane = store.createLane({ slug: "awb", name: "Agent Workbench" });
  const weekStart = weekOf(new Date().toISOString());
  const input = { laneId: lane.id, statement: "Ship three milestones", metricName: "Milestones", metricTarget: 3 };
  const older = store.setGoal({ ...input, weekStart: offsetDay(weekStart, -7) });
  store.setGoal({ ...input, weekStart });
  const completed = store.completeGoal(lane.id, { weekStart, metricCurrent: 3 });
  const detail = await client.request<ReturnType<typeof readLaneDetail>>("GET", "/v1/lanes/awb/detail");
  assert.deepEqual(detail.goal, older);
  assert.deepEqual(detail.currentWeekGoal, completed);
  assert.deepEqual(detail.goalHistory, [completed, older]);
});

test("the Unix API upserts individual rollups and applies a batch atomically", async (t) => {
  const { store, socketPath, client } = await fixture(t);
  const now = new Date();
  const rollup: SpendRollup = {
    scopeKind: "team", scopeId: null, period: "monthly", source: "semon", ...spendWindow("monthly", now),
    observedAt: now.toISOString(), sessionCount: 2, unpricedCount: 3, incompleteCount: 4,
    usdEst: 8, sourceReportedUsd: null, billedUsd: null, preferredUsd: 8, coverage: "partial", snapshotId: "generation", asOf: null,
  };
  const route = "/v1/spend/rollups";
  const posted = await rawPost(socketPath, route, JSON.stringify(rollup));
  assert.equal(posted.status, 200);
  assert.deepEqual(posted.data, rollup);
  const summary = await client.request<{ status: string; preferredUsd: number; coverage: string }>("GET", "/v1/spend/summary");
  assert.equal(summary.status, "available");
  assert.equal(summary.preferredUsd, 8);
  assert.equal(summary.coverage, "partial");
  const agent = store.upsertAgent({ id: "fixture-worker", role: "worker", connectorKind: "codex",
    hostId: "fixture-host", externalRef: "fixture-thread", label: "Fixture Worker", status: "idle" });
  store.upsertRun({ id: "priced-run", agentId: agent.id, connectorKind: agent.connectorKind, hostId: agent.hostId,
    externalRunRef: "fixture-run", status: "completed", startedAt: now.toISOString(), semonSessionUid: "fixture-session" });
  store.upsertSpendSnapshot({ sessionUid: "fixture-session", source: "semon", usdEst: 1, coverage: "complete" });
  assert.equal((await client.request<typeof summary>("GET", "/v1/spend/summary")).preferredUsd, 1);
  const team = await client.request<typeof summary & { observedAt: string }>("GET", "/v1/spend/summary?rollupOnly=true");
  assert.equal(team.preferredUsd, 8);
  assert.equal(team.coverage, "partial");
  assert.equal(team.observedAt, rollup.observedAt);

  const weekly: SpendRollup = { ...rollup, ...spendWindow("weekly", now), period: "weekly" };
  const updated = { ...rollup, usdEst: 9, preferredUsd: 9 };
  await assert.rejects(client.request("POST", route, [updated, { ...weekly, incompleteCount: -1 }]), { status: 400 });
  assert.deepEqual(store.getSpendRollup(rollup, rollup.since), rollup);
  assert.equal(store.getSpendRollup(weekly, weekly.since), null);
  assert.deepEqual(await client.request("POST", route, [updated, weekly]), [updated, weekly]);
  assert.deepEqual(store.getSpendRollup(weekly, weekly.since), weekly);
  const day = now.toISOString().slice(0, 10);
  const bucket = { granularity: "day" as const, bucket: day, source: "semon" as const,
    pricedUsd: null, pricedSteps: 0, unpricedSteps: 2, observedAt: now.toISOString() };
  assert.deepEqual(await client.request("POST", route, { ...rollup, buckets: [bucket] }), { ...rollup, buckets: [bucket] });
  const factory = await client.request<FactoryRangeMetrics>("GET", `/v1/factory?from=${day}&to=${new Date(Date.parse(day) + 86_400_000).toISOString().slice(0, 10)}&granularity=day`);
  assert.equal(factory.series[0]?.pricedUsd, null);
  assert.equal(factory.spend.unpricedShare, 1);
  assert.equal(factory.spend.bucketsWithSpend, 1);
  await assert.rejects(client.request("POST", route, { ...rollup, buckets: [{ ...bucket, pricedUsd: 2 }] }), { status: 400 });
  await assert.rejects(client.request("POST", route, null), { status: 400 });
});

test("dashboard serves the recorded full spend estimate and only live T3 requests", async (t) => {
  const { store, client } = await fixture(t);
  type PlanSpend = { name: string; planName: string; monthlyUsd: number; dailyUsd: number; todayUsd: number };
  const getDashboard = () => client.request<{
    generatedAt: string;
    spend: { windows: (Omit<DashboardSpendWindow, "methodTokens"> & { methodShares: SpendMethodShares | null })[];
      planSpend: PlanSpend | null; observedAt?: string };
    waits: T3PendingWait[];
    sourceFreshness: SourceFreshness[];
  }>("GET", "/v1/dashboard");
  const { generatedAt } = await getDashboard();
  const rollup: SpendRollup = {
    scopeKind: "team", scopeId: null, period: "daily", source: "semon", ...spendWindow("daily", generatedAt),
    observedAt: generatedAt, sessionCount: 1, unpricedCount: 2, incompleteCount: 2,
    usdEst: 8, sourceReportedUsd: null, billedUsd: null, preferredUsd: 8, coverage: "partial", snapshotId: null, asOf: null,
  };
  await client.request("POST", "/v1/spend/rollups", rollup);
  const legacy = await getDashboard();
  assert.deepEqual(legacy.spend.windows.map(({ key, usdEst, methodShares }) => [key, usdEst, methodShares]),
    [["yesterday", null, null], ["7d", null, null], ["30d", null, null], ["today", null, null]]);
  assert.equal(legacy.spend.planSpend, null);
  const getHealth = () => client.request<{ planSpend: PlanSpend | null }>("GET", "/v1/health/summary");
  assert.equal((await getHealth()).planSpend, null);
  store.recordSemonDigestCost({
    ...semonDigestCost(generatedAt.slice(0, 10), generatedAt),
    antigravity_views: { plan_amortized: { plan_name: "Fixture plan", monthly_plan_usd: 300,
      daily_prorated_usd: 10, today_prorated_usd: 0.5 } },
  });
  const planSpend = { name: "Fixture plan", planName: "Fixture plan", monthlyUsd: 300, dailyUsd: 10, todayUsd: 0.5, observedAt: generatedAt };
  assert.deepEqual((await getDashboard()).spend.planSpend, planSpend);
  assert.deepEqual((await getHealth()).planSpend, planSpend);

  await client.request("POST", "/v1/spend/rollups", [{ ...rollup, dashboardEstimate: {
    windows: dashboardSpendWindows(generatedAt).map((window, index) => {
      if (index === 2) return { ...window, unpricedTokens: 4, methodTokens: { exact: 0, proxy: 0, range: 0 } };
      return { ...window, usdEst: 12 + index, methodTokens: { exact: 1, proxy: 1, range: 1 },
        ...(index === 1 ? { unpricedTokens: 1 } : {}) };
    }),
    planSpend: { monthlyUsd: 250, dailyUsd: 8, todayUsd: 1 },
  } }]);
  const replacementObservedAt = new Date(Date.parse(generatedAt) + 60_000).toISOString();
  await client.request("POST", "/v1/spend/rollups", { ...rollup, observedAt: replacementObservedAt });
  store.upsertT3HostState({ hostId: "fixture-host", label: "Fixture host", mcpUrl: "http://127.0.0.1/mcp",
    originNamespace: null, connectionState: "connected" });
  for (const [threadId, status] of [["live", "waiting"], ["finished", "waiting"], ["archived", "offline"],
    ["cancelled", "idle"], ["background", "waiting"]] as const) {
    const agent = store.upsertAgent({ id: threadId, hostId: "fixture-host", connectorKind: "t3",
      externalRef: `fixture/${threadId}`, role: "worker", label: threadId, status,
      ...(threadId === "background" ? { delegation: { parentRef: null, awaitedThreadIds: [], waitingFor: "ci" } } : {}) });
    store.recordT3Wait({ hostId: "fixture-host", threadId, requestId: `request-${threadId}`, kind: "user_input",
      questions: [{ question: "Continue?" }], occurredAt: generatedAt });
    if (threadId === "finished") {
      store.upsertRun({ id: "fixture-run", agentId: agent.id, hostId: agent.hostId, connectorKind: "t3",
        externalRunRef: "fixture-run", status: "completed", completedAt: generatedAt });
    }
  }

  const dashboard = await getDashboard();
  assert.deepEqual(dashboard.spend.windows.map(({ usdEst }) => usdEst), [12, 13, null, 15]);
  assert.deepEqual(dashboard.spend.windows[0]?.methodShares, { exact: 33.34, proxy: 33.33, range: 33.33 });
  assert.deepEqual(dashboard.spend.windows[1]?.methodShares, { exact: 25, proxy: 25, range: 25, unpriced: 25 });
  assert.equal(dashboard.spend.windows[1]?.unpricedTokens, 1);
  assert.deepEqual(dashboard.spend.windows[2]?.methodShares, { exact: 0, proxy: 0, range: 0, unpriced: 100 });
  assert.equal(dashboard.spend.windows[2]?.unpricedTokens, 4);
  assert.deepEqual(dashboard.spend.planSpend, planSpend);
  assert.equal(dashboard.spend.observedAt, replacementObservedAt);
  assert.deepEqual(dashboard.waits.map(({ threadId }) => threadId), ["live"]);
  assert.equal(store.listOpenT3Waits().length, 5, "the dashboard filter is read-only");
  const summary = await client.request<{ usdEst: number }>("GET", "/v1/spend/summary?period=daily&rollupOnly=true");
  assert.equal(summary.usdEst, 8);
});

test("the pricing pilot API keeps all four USD fields separate from spend summaries", async (t) => {
  const { client } = await fixture(t);
  const route = "/v1/spend/pricing-pilot";
  assert.equal(await client.request("GET", route), null);

  const now = new Date();
  const rollup: SpendRollup = {
    scopeKind: "team", scopeId: null, period: "monthly", source: "semon", ...spendWindow("monthly", now),
    observedAt: now.toISOString(), sessionCount: 1, unpricedCount: 0, incompleteCount: 0,
    usdEst: 8, sourceReportedUsd: 9, billedUsd: 10, coverage: "complete", snapshotId: "monthly", asOf: null,
  };
  await client.request("POST", "/v1/spend/rollups", rollup);

  for (const report of [semonPricingPilot, { ...semonPricingPilot, reported_usd: 1.25 }, emptySemonPricingPilot]) {
    assert.deepEqual(await client.request("POST", route, report), report);
    assert.deepEqual(await client.request("GET", route), report);
    const { usdEst, sourceReportedUsd, billedUsd, preferredUsd } = await client.request<{
      usdEst: number; sourceReportedUsd: number; billedUsd: number; preferredUsd: number;
    }>("GET", "/v1/spend/summary");
    assert.deepEqual({ usdEst, sourceReportedUsd, billedUsd, preferredUsd },
      { usdEst: 8, sourceReportedUsd: 9, billedUsd: 10, preferredUsd: 10 });
  }

  await assert.rejects(client.request("POST", route, { ...semonPricingPilot, plain_codex_estimate_label: null }),
    { status: 400, message: "invalid Semon pricing pilot plain_codex_estimate_label" });
  assert.deepEqual(await client.request("GET", route), emptySemonPricingPilot);
});

test("the private Semon digest route accepts the pinned and additive contracts and rejects bad fields", async (t) => {
  const { client, socketPath, store } = await fixture(t);
  const route = "/v1/spend/digest-cost";
  const report = semonDigestCost();
  const upgraded = semonDigestCostWithEstimates();
  const empty = {
    ...report,
    freshness: { snapshot: null, fact_step_max_ts_utc: null, fact_step_lag_minutes: null, antigravity_max_ts_utc: null, dim_repo_known_pct: 0 },
    by_lane: [], by_harness_model: [], top_drivers_today: [],
    pricing_coverage: { priced_pct: 0, priced_tokens: 0, total_tokens: 0, fact_step_priced_pct: 0,
      unpriced_by_cause: {}, prev_7d_priced_pct: 0, prev_7d_fact_step_priced_pct: 0 },
  };
  assert.deepEqual(await client.request("POST", route, empty), empty);
  assert.deepEqual(await client.request("POST", route, report), report);
  assert.deepEqual(await client.request("POST", route, upgraded), upgraded);
  for (const [payload, field] of [
    [[], "payload"],
    [{ ...report, schema: "semon-digest-cost/v2" }, "schema"],
    [{ ...report, date_utc: "2026-02-30" }, "date_utc"],
    [{ ...report, generated_at_utc: "2026-12-02" }, "generated_at_utc"],
    [{ ...report, prev_7d_start_utc: "2026-11-24" }, "prev_7d_start_utc"],
    [{ ...report, freshness: { ...report.freshness, fact_step_lag_minutes: -1 } }, "fact_step_lag_minutes"],
    [{ ...report, pricing_coverage: { ...report.pricing_coverage, priced_pct: 101 } }, "priced_pct"],
    [{ ...report, pricing_coverage: { ...report.pricing_coverage, unpriced_by_cause: { alias: "9" } } }, "unpriced_by_cause"],
    [{ ...report, by_lane: [{ ...report.by_lane[0], input_tokens: 1.5 }] }, "input_tokens"],
    [{ ...report, by_harness_model: [{ ...report.by_harness_model[0], cache_unknown: 1 }] }, "cache_unknown"],
    [{ ...report, top_drivers_today: [{ ...report.top_drivers_today[0], usd_est: "free" }] }, "usd_est"],
  ] as const) {
    await assert.rejects(client.request("POST", route, payload), { status: 400, message: new RegExp(field) });
  }
  assert.equal((await rawPost(socketPath, route, "{invalid")).status, 400);
  assert.equal((await rawPost(socketPath, route, "")).status, 400);
  assert.deepEqual(store.latestSemonDigestCost("2026-12-02T13:00:00.000Z"), upgraded);
});

test("adoption snapshots are validated on the private socket and available by GET", async (t) => {
  const { client, socketPath } = await fixture(t);
  const path = "/v1/adoption/snapshots";
  const snapshot = adoptionSnapshot(undefined, { archived: true });
  const dailyTraffic = [adoptionTraffic("2026-11-29")];
  assert.deepEqual((await client.request<AdoptionSummary>("GET", "/v1/adoption")).products, []);
  for (const invalid of [
    {}, { snapshot: null }, { snapshot: [], dailyTraffic }, { snapshot, dailyTraffic: null },
    { snapshot: { ...snapshot, archived: 1 }, dailyTraffic },
    { snapshot: { ...snapshot, archived: null }, dailyTraffic },
    { snapshot: { ...snapshot, snapshotDate: "2026-11-31" }, dailyTraffic },
    { snapshot: { ...snapshot, trafficWeekComplete: 1 }, dailyTraffic },
    { snapshot: { ...snapshot, outsideIssues7d: "3" }, dailyTraffic },
    { snapshot: { ...snapshot, npmDownloadsDay: null }, dailyTraffic },
    { snapshot: { ...snapshot, outsideWindowEnd: snapshot.capturedAt }, dailyTraffic },
    { snapshot: { ...snapshot, topReferrers: [{ referrer: "search", count: -1, uniques: 1 }] }, dailyTraffic },
    { snapshot, dailyTraffic: [{ ...dailyTraffic[0], day: "2026-12-01" }] },
  ]) {
    const response = await rawPost(socketPath, path, JSON.stringify(invalid));
    assert.equal(response.status, 400);
  }
  assert.deepEqual((await client.request<AdoptionSummary>("GET", "/v1/adoption")).products, []);
  const { archived, ...legacySnapshot } = snapshot;
  const good = await rawPost(socketPath, path, JSON.stringify({ snapshot: legacySnapshot, dailyTraffic }));
  assert.equal(good.status, 201);
  assert.deepEqual(good.data, { slug: snapshot.slug, snapshotDate: snapshot.snapshotDate });
  const legacySummary = await client.request<AdoptionSummary>("GET", "/v1/adoption");
  assert.equal(legacySummary.products[0]?.latest.archived, false);
  await client.request("POST", path, { snapshot: { ...snapshot, archived, stars: 45 }, dailyTraffic });
  const summary = await client.request<AdoptionSummary>("GET", "/v1/adoption");
  assert.deepEqual(summary.publishedPosts, { profiles: [], posts: [] });
  assert.deepEqual(summary.pageViews, []);
  assert.deepEqual(summary.products, [{
    latest: { ...snapshot, stars: 45, historyDays: 1 }, wow: null,
    views7d: null, views7dDelta: null, clones7d: null, clones7dDelta: null,
  }]);
});

test("the published posts route rejects invalid rows and returns nullable counts by GET", async (t) => {
  const { client, socketPath } = await fixture(t);
  const path = "/v1/adoption/published-posts";
  const profile = blueskyProfile(undefined, { followersCount: null });
  const post = blueskyPost(undefined, { likeCount: null, replyCount: null });
  const profiles = [profile];
  const posts = [post];
  for (const invalid of [
    null, [], {}, { profiles: null, posts }, { profiles, posts: null }, { profiles, posts: [null] },
    { profiles: [{ ...profile, actor: "" }], posts }, { profiles: [{ ...profile, followersCount: false }], posts },
    { profiles, posts: [{ ...post, likeCount: -1 }] }, { profiles, posts: [{ ...post, quoteCount: "0" }] },
    { profiles, posts: [{ ...post, viewsCount: undefined }] },
  ]) {
    assert.equal((await rawPost(socketPath, path, JSON.stringify(invalid))).status, 400);
  }
  assert.deepEqual((await client.request<AdoptionSummary>("GET", "/v1/adoption")).publishedPosts, { profiles: [], posts: [] });
  const good = await rawPost(socketPath, path, JSON.stringify({ profiles, posts }));
  assert.equal(good.status, 201);
  assert.deepEqual(good.data, { profiles: 1, posts: 1 });
  const summary = await client.request<AdoptionSummary>("GET", "/v1/adoption");
  assert.deepEqual(summary.products, []);
  assert.deepEqual(summary.publishedPosts, { profiles: [{ latest: profile, wow: null }], posts: [{ latest: post, wow: null }] });
});

test("the retired page-view write route rejects a direct collector overwrite", async (t) => {
  const { client, store } = await fixture(t);
  const row = vercelPageView(undefined, { requestPath: "/blog/current", pageviews7d: 100 });
  store.recordPageViewSnapshots([row]);
  const legacy = { ...row, projectName: "Blog", capturedAt: "2026-11-30T04:11:00.000Z", pageviews7d: 1 };
  await assert.rejects(client.request("POST", "/v1/adoption/page-views", { pageViews: [legacy] }), { status: 404 });
  assert.deepEqual((await client.request<AdoptionSummary>("GET", "/v1/adoption")).pageViews, [{ latest: row, wow: null }]);
});

test("adoption detail returns seven calendar days of real data for a product, post, or page", async (t) => {
  const { client, store } = await fixture(t);
  const detail = (kind: string, key: string) =>
    client.request<AdoptionDetail>("GET", `/v1/adoption/detail?${new URLSearchParams({ kind, key })}`);
  const product = adoptionSnapshot();
  const previous = adoptionSnapshot("2026-11-24", { stars: 40 });
  const traffic = [adoptionTraffic("2026-11-23"), adoptionTraffic("2026-11-29", 0)];
  store.recordAdoptionSnapshot(adoptionSnapshot("2026-11-23"), []);
  store.recordAdoptionSnapshot(previous, [adoptionTraffic("2026-11-22")]);
  store.recordAdoptionSnapshot(product, traffic);
  assert.deepEqual(await detail("product", product.slug), {
    kind: "product", key: product.slug, snapshots: [previous, product], dailyTraffic: traffic,
  });

  const post = blueskyPost();
  const olderPost = blueskyPost("2026-11-24", { likeCount: null });
  store.recordPublishedPostSnapshots([], [post, olderPost, blueskyPost("2026-11-23"),
    blueskyPost(undefined, { uri: blueskyUri("other") })]);
  assert.deepEqual(await detail("post", post.uri), { kind: "post", key: post.uri, snapshots: [olderPost, post] });

  const page = vercelPageView(undefined, { pageviewsDay: 0, requestPath: "/blog/a:b" });
  const olderPage = vercelPageView("2026-11-24", { requestPath: page.requestPath });
  store.recordPageViewSnapshots([page, olderPage, vercelPageView("2026-11-23", { requestPath: page.requestPath }), vercelPageView()]);
  const key = `${page.projectSlug}:${page.requestPath}`;
  assert.deepEqual(await detail("page", key), { kind: "page", key, snapshots: [olderPage, page] });
  for (const [kind, absent] of [["product", "untracked"], ["post", blueskyUri("missing")], ["page", "blog:/missing"]] as const) {
    await assert.rejects(detail(kind, absent), { status: 404 });
  }
  for (const [kind, malformed] of [["other", "x"], ["product", "Invalid!"], ["post", "https://example.test"], ["page", "/blog/"]] as const) {
    await assert.rejects(detail(kind, malformed), { status: 400 });
  }
  await assert.rejects(client.request("GET", "/v1/adoption/detail?kind=product"), { status: 400 });
});

function m4Response<T>(response: Awaited<ReturnType<typeof rawRequest>>): T {
  if (response.status !== 200) {
    const failure = response.data as { error: string; code?: string };
    throw new PlatformApiError(response.status ?? 500, failure.error, failure.code);
  }
  return response.data as T;
}

function m4Post(socketPath: string, assertion?: string | string[]) {
  const headers = assertion === undefined ? {} : { "cf-access-jwt-assertion": assertion };
  return async <T = unknown>(path: string, body: object) =>
    m4Response<T>(await rawPost(socketPath, path, JSON.stringify(body), undefined, headers));
}

function m4Get(socketPath: string, assertion?: string) {
  const headers = assertion === undefined ? {} : { "cf-access-jwt-assertion": assertion };
  return async <T = unknown>(path: string) => m4Response<T>(await rawRequest(socketPath, "GET", path, headers));
}

test("privileged lane creation, moves and status changes require verified Access on the owner lane routes", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "ostrom-lane-auth-"));
  const socketPath = join(directory, "api.sock");
  const tokenRegistry = join(directory, "tokens.json");
  const token = createHttpToken(tokenRegistry, "fixture-writer", "read,lane-write").token;
  const store = PlatformStore.open(":memory:");
  const email = "owner@example.test";
  const access = fixtureAccess();
  const env = { ...access.env, OSTROM_M4_OWNER_EMAILS: email, OSTROM_MCP_WRITES: "1", XDG_STATE_HOME: directory };
  const api = await startPlatformApiServer({ store, socketPath, env, fetchAccessJwks: access.options.fetchJwks,
    httpListen: "127.0.0.1:0", httpTokensFile: tokenRegistry });
  t.after(async () => { await api.close(); store.close(); rmSync(directory, { recursive: true, force: true }); });
  const dashboardOrigin = "https://dashboard.example.test";
  const dashboard = await startPlatformDashboard({ socketPath, publicUrl: dashboardOrigin, cfAccess: access.options });
  t.after(() => dashboard.close());
  const assertion = access.assertion(email, { sub: "fixture-subject" });
  const client = new PlatformApiClient(socketPath);
  const ownerRequired = { status: 403, code: "owner_identity_required" };
  const ownerHeaders = { "cf-access-jwt-assertion": assertion };
  const socketHeaders = { "x-ostrom-caller-thread": "actor-thread", "x-ostrom-caller-environment": "example-env" };
  const mcpEnv = { ...env, T3CODE_THREAD_ID: "actor-thread" };
  const enabledMcp = createOperatorMcpHandler({ socketPath, env: mcpEnv });
  const defaultMcp = createOperatorMcpHandler({ socketPath, env: { ...mcpEnv, OSTROM_MCP_WRITES: undefined } });
  async function rejectsMcp(name: string, args: object) {
    for (const mcp of [enabledMcp, defaultMcp]) {
      const result = await mcp({ jsonrpc: "2.0", id: 1, method: "tools/call",
        params: { name, arguments: args } }) as { result: { isError: boolean; content: { text: string }[] } };
      assert.equal(result.result.isError, true);
      assert.equal(JSON.parse(result.result.content[0]!.text).code, ownerRequired.code);
    }
  }
  async function denied(method: "POST" | "PUT" | "PATCH", path: string, input: object) {
    await assert.rejects(client.request(method, path, input, socketHeaders), ownerRequired);
    const response = await fetch(new URL(path, api.httpUrl!), { method,
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json", ...socketHeaders, ...ownerHeaders },
      body: JSON.stringify(input) });
    assert.equal(response.status, 403);
    assert.equal((await response.json() as { code: string }).code, ownerRequired.code);
  }
  function dashboardRequest(method: "GET" | "POST", path: string, headers: OutgoingHttpHeaders, raw?: string) {
    return new Promise<{ status: number | undefined; headers: import("node:http").IncomingHttpHeaders; body: Buffer }>((resolve, reject) => {
      const outgoing = request(new URL(path, dashboard.url), { method, headers: {
        ...ownerHeaders, host: new URL(dashboardOrigin).host, ...headers,
        ...(raw === undefined ? {} : { "content-length": Buffer.byteLength(raw) }),
      } }, (response) => {
        const chunks: Buffer[] = [];
        response.on("data", (chunk: Buffer) => chunks.push(chunk));
        response.once("error", reject);
        response.once("end", () => resolve({ status: response.statusCode, headers: response.headers, body: Buffer.concat(chunks) }));
      });
      outgoing.once("error", reject);
      outgoing.end(raw);
    });
  }
  async function dashboardOwner(path: string, input: object, status: number) {
    const response = await dashboardRequest("POST", path, { origin: dashboardOrigin,
      "content-type": "application/json", "sec-fetch-site": "same-origin" }, JSON.stringify(input));
    assert.equal(response.status, status, response.body.toString());
    return JSON.parse(response.body.toString()) as Lane;
  }
  for (const [slug, role] of [["chief-of-staff", "lane"], ["coordinator", "observer"],
    ["authority-lane", "chief_pm"], ["relay-lane", "coordinator"]] as const) {
    const input = { slug, role, name: slug, ownerHost: "example-host", ownerEnvId: "example-env", ownerThreadId: slug + "-old" };
    await denied("POST", "/v1/lanes", input);
    await denied("PUT", `/v1/lanes/${slug}/roster`, input);
    await rejectsMcp("lane_create", input);
    await rejectsMcp("lane_set", input);
    assert.equal(store.getLaneBySlug(slug), null);
    await denied("POST", "/v1/m4/lanes", input);
    for (const invalid of ["forged", access.assertion("other@example.test"), access.assertion(email, { common_name: "fixture-service" })]) {
      const response = await rawPost(socketPath, "/v1/m4/lanes", JSON.stringify(input), undefined, { "cf-access-jwt-assertion": invalid });
      assert.equal(response.status, 403);
      assert.equal((response.data as { code: string }).code, ownerRequired.code);
    }
    assert.equal((await dashboardOwner("/v1/m4/lanes", input, 201)).role, role);
    const move = { to: `t3:example-host/example-env/${slug}-new`, harness: "codex" };
    await denied("POST", `/v1/lanes/${slug}/move`, move);
    await denied("POST", `/v1/m4/lanes/${slug}/move`, move);
    await rejectsMcp("lane_move", { slug, ...move });
    await assert.rejects(client.request("POST", `/v1/lanes/${slug}/move`, move, {
      ...ownerHeaders, "x-ostrom-caller-thread": input.ownerThreadId,
    }), ownerRequired);
    assert.equal((await dashboardOwner(`/v1/m4/lanes/${slug}/move`, move, 200)).ownerThreadId, slug + "-new");
    for (const status of ["paused", "archived", "active"] as const) {
      await denied("POST", `/v1/lanes/${slug}/status`, { status });
      await denied("PATCH", `/v1/lanes/${slug}`, { status });
      await denied("PUT", `/v1/lanes/${slug}/roster`, { status });
      await denied("POST", `/v1/m4/lanes/${slug}/status`, { status });
      await rejectsMcp("lane_update", { slug, status });
      await rejectsMcp("lane_set", { slug, status });
      assert.equal((await dashboardOwner(`/v1/m4/lanes/${slug}/status`, { status }, 200)).status, status);
    }
    assert.equal((await dashboardOwner(`/v1/m4/lanes/${slug}/group`, { group: "background" }, 200)).group, "background");
  }
  const result = await dashboardRequest("GET", "/v1/roster/snapshot", { "accept-encoding": "gzip" });
  const etag = result.headers.etag!;
  assert.equal(result.status, 200);
  assert.equal(result.headers["cache-control"], "private, no-cache");
  assert.equal(result.headers["content-encoding"], undefined);
  assert.deepEqual(result.body, store.readRosterSnapshot().body);
  const conditional = await dashboardRequest("GET", "/v1/roster/snapshot", { "if-none-match": etag });
  assert.equal(conditional.status, 304);
  assert.equal(conditional.headers.etag, etag);
  assert.equal(conditional.headers["cache-control"], "private, no-cache");
  assert.equal(conditional.body.length, 0);
  assert(store.listCapabilityWriteAudit().some(({ capabilityId, actor, outcome }) =>
    capabilityId === "CAP-108" && actor === email && outcome === "succeeded"));
});

test("lane group writes require an active Chief or verified owner and protect privileged lanes", async (t) => {
  const { store, client } = await fixture(t);
  const email = "owner@example.test";
  const verified = verifyOwnerActor({ email }, createServerWritePolicyConfig({ ownerEmails: [email] }).ownerEmails);
  store.createLane({ slug: "chief-of-staff", name: "Chief", ownerHost: "host", ownerEnvId: "env", ownerThreadId: "chief-thread" });
  const ordinary = store.createLane({ slug: "ordinary", name: "Ordinary" });
  const privileged = store.createLane({ slug: "coordinator", name: "Coordinator", role: "coordinator" }, verified);
  const groupRequest = (method: "PATCH" | "PUT", slug: string, body: object, callerThread: string) =>
    client.request<Lane>(method, method === "PUT" ? `/v1/lanes/${slug}/roster` : `/v1/lanes/${slug}`,
      { ...body, callerThread });
  await assert.rejects(groupRequest("PATCH", ordinary.slug, { group: "background" }, "unknown"), { status: 403 });
  await assert.rejects(groupRequest("PUT", ordinary.slug, { group: "background" }, "ordinary-thread"), { status: 403 });
  assert.equal((await groupRequest("PUT", ordinary.slug, { group: "background" }, "chief-thread")).group, "background");
  assert.equal((await groupRequest("PATCH", ordinary.slug, { group: null }, "chief-thread")).group, null);
  await assert.rejects(groupRequest("PATCH", privileged.slug, { group: "background" }, "chief-thread"), { status: 403 });
});

test("ordinary lane moves use the current owners and a live Chief of Staff assignment", async (t) => {
  const { store, client } = await fixture(t);
  await assert.rejects(client.request("GET", "/v1/lanes/%E0%A4%A"), { status: 400 });
  await assert.rejects(client.request("PATCH", "/v1/lanes/%E0%A4%A", { name: "Bad" }), { status: 400 });
  await assert.rejects(client.request("POST", "/v1/lanes/%E0%A4%A/move", { to: "t3:host/env/thread" }), { status: 400 });
  const owner = (thread: string) => ({ ownerHost: "example-host", ownerEnvId: "example-env", ownerThreadId: thread });
  store.createLane({ slug: "example", name: "Example", ...owner("lane-thread") });
  const chief = store.createLane({ slug: "chief-of-staff", name: "Chief of Staff", ...owner("chief-thread") });
  const path = "/v1/lanes/example/move";
  const input = { to: "t3:new-host/new-env/new-thread", harness: "antigravity" };
  await assert.rejects(client.request("POST", path, { ...input, callerThread: "other-thread" }), { status: 403 });
  await assert.rejects(client.request("POST", path, input, { "x-ostrom-caller-thread": "lane-thread",
    "x-ostrom-caller-environment": "other-env" }), { status: 403 });
  for (const to of ["http:host/env/thread", "t3:/env/thread", "t3:host//thread", "t3:host/env/",
    "t3:host/env/thread/extra", "t3:host/env/thread\n", "t3:host/env/thread?option=1", "t3:host/env/.."]) {
    await assert.rejects(client.request("POST", path, { to, callerThread: "lane-thread" }), { status: 400 });
  }
  await assert.rejects(client.request("POST", path, { ...input, harness: "other", callerThread: "lane-thread" }), { status: 400 });
  await assert.rejects(client.request("POST", path, { to: "t3:another-host/example-env/chief-thread",
    callerThread: "lane-thread" }), { status: 409 });
  const snapshot = store.readRosterSnapshot();
  const moved = await client.request<Lane>("POST", path, { ...input, callerThread: "lane-thread" });
  assert.equal(moved.ownerHarness, "antigravity");
  assert.deepEqual([moved.ownerHost, moved.ownerEnvId, moved.ownerThreadId], ["new-host", "new-env", "new-thread"]);
  assert.notEqual(store.readRosterSnapshot().etag, snapshot.etag);
  await assert.rejects(client.request("POST", path, { ...input, callerThread: "lane-thread" }), { status: 403 });
  const byChief = await client.request<Lane>("POST", path, { to: "t3:third-host/third-env/third-thread" }, {
    "x-ostrom-caller-thread": "chief-thread", "x-ostrom-caller-environment": "example-env",
  });
  assert.equal(byChief.ownerHarness, null);
  const email = "owner@example.test";
  const verified = verifyOwnerActor({ email }, createServerWritePolicyConfig({ ownerEmails: [email] }).ownerEmails);
  store.moveLane(chief.slug, { to: "t3:example-host/example-env/new-chief" }, verified);
  await assert.rejects(client.request("POST", path, { ...input, callerThread: "chief-thread" }), { status: 403 });
  assert.equal((await client.request<Lane>("POST", path, { ...input, callerThread: "new-chief" })).ownerThreadId, "new-thread");
  store.updateLane(chief.slug, { status: "paused" }, verified);
  await assert.rejects(client.request("POST", path, { ...input, callerThread: "new-chief" }), { status: 403 });
  const authorityChief = store.createLane({ slug: "authority-chief", name: "Authority Chief", role: "chief_pm",
    ...owner("authority-chief-thread") });
  const byAuthorityChief = await client.request<Lane>("POST", path, { to: "t3:fourth-host/fourth-env/fourth-thread" }, {
    "x-ostrom-caller-thread": "authority-chief-thread", "x-ostrom-caller-environment": "example-env",
  });
  assert.equal(byAuthorityChief.ownerThreadId, "fourth-thread");
  store.updateLane(authorityChief.slug, { status: "paused" }, verified);
  await assert.rejects(client.request("POST", path, { ...input, callerThread: "authority-chief-thread" }), { status: 403 });
  assert(store.listCapabilityWriteAudit().some(({ capabilityId, actor, outcome }) =>
    capabilityId === "CAP-105" && actor === "lane-thread" && outcome === "succeeded"));
});

test("lane creation validates slugs and both update routes freeze the slug and owner fields", async (t) => {
  const { client } = await fixture(t);
  for (const slug of ["", "Alpha", "a_b", "-a", "a-", "a.b", "a b", "a\n", "a".repeat(65)]) {
    await assert.rejects(client.request("POST", "/v1/lanes", { slug, name: "Example" }), { status: 400 });
  }
  for (const slug of ["a", `a${"-".repeat(62)}z`]) {
    assert.equal((await client.request<Lane>("POST", "/v1/lanes", { slug, name: "Example" })).slug, slug);
  }
  for (const method of ["PATCH", "PUT"] as const) {
    await assert.rejects(client.request(method, "/v1/lanes/a", { slug: "other" }), { status: 400, message: /immutable/ });
    for (const field of ["ownerHost", "ownerEnvId", "ownerThreadId", "ownerAgentId", "ownerHarness"]) {
      await assert.rejects(client.request(method, "/v1/lanes/a", { [field]: null }), { status: 400, message: /ostrom lane move/ });
    }
    await assert.rejects(client.request(method, "/v1/lanes/a", { role: "chief_pm" }), { status: 403, code: "owner_identity_required" });
  }
});

async function confirmed(
  post: ReturnType<typeof m4Post>, action: string, body: object,
  target: { hostId?: string; sessionId?: string; secondStep?: boolean } = {},
) {
  const { confirmationToken } = await post<{ confirmationToken: string }>("/v1/m4/confirmations", { action, ...target });
  return { ...body, confirmationToken };
}

test("the Unix socket authenticates connector settings with Access and rejects invalid TTL values", async (t) => {
  const email = "owner@example.test";
  const access = fixtureAccess();
  const { socketPath } = await fixture(t, () => new Date(), {
    ...access.env, OSTROM_M4_CHIEF_PM_SESSION_ID: "fixture-chief", OSTROM_M4_OWNER_EMAILS: email,
  }, access.options.fetchJwks);
  const path = "/v1/m4/settings";
  const get = m4Get(socketPath, access.assertion(email));
  const post = m4Post(socketPath, access.assertion(email));
  const other = m4Get(socketPath, access.assertion("other@example.test"));
  const settings = await get<{ credentialTtlDays: number }>(path);
  assert.equal(settings.credentialTtlDays, 30);
  await assert.rejects(other(path), { status: 403, code: "owner_identity_required" });
  await assert.rejects(post(path, await confirmed(post, "credential_ttl_update", { credentialTtlDays: "never" })), { status: 400 });
  const update = await confirmed(post, "credential_ttl_update", { credentialTtlDays: 45 });
  assert.equal((await post<{ credentialTtlDays: number }>(path, update)).credentialTtlDays, 45);
  await assert.rejects(post(path, update), { status: 403, code: "confirmation_required" });
});

test("M4 socket requires a valid signed Access identity and audits rejected assertions", async (t) => {
  const t3 = await mockT3(t);
  const actor = "fixture-owner@example.test";
  const access = fixtureAccess();
  const { socketPath, store } = await fixture(t, () => new Date(), {
    ...access.env,
    OSTROM_M4_CHIEF_PM_SESSION_ID: "fixture-chief", OSTROM_M4_OWNER_EMAILS: actor,
    OSTROM_M4_OAUTH_REDIRECT_URI: t3.redirectUri,
  }, access.options.fetchJwks);
  const path = "/v1/m4/hosts/pair/start";
  const body = { actor, ownerConfirmed: true, confirmed: true, endpointUrl: t3.endpoint, hostLabel: "Fixture host" };
  const valid = access.assertion(actor);
  const [header, payload, signature] = valid.split(".") as [string, string, string];
  const tamperedPayload = Buffer.from(JSON.stringify({
    ...JSON.parse(Buffer.from(payload, "base64url").toString()), email: "other@example.test",
  })).toString("base64url");
  const invalid = [
    undefined, access.assertion(actor, { exp: Date.now() / 1000 - 1 }),
    `${header}.${tamperedPayload}.${signature}`, access.assertion(actor, { aud: "wrong-audience" }),
    access.assertion(actor, { iss: "https://other-team.cloudflareaccess.com" }),
    access.assertion(actor, { nbf: Date.now() / 1000 + 120 }),
    access.assertion(actor, { email: null }), [valid, valid],
  ];
  for (const [index, assertion] of invalid.entries()) {
    await assert.rejects(m4Post(socketPath, assertion)(path, body), { status: 403, code: "owner_identity_required" });
    const entries = store.listOperatorAudit({ action: "pair_start" });
    assert.equal(entries.length, index + 1);
    assert.equal(entries[0]?.outcome, "denied");
    assert.equal(entries[0]?.actor, "unverified");
    assert.equal(entries[0]?.reason, "owner_identity_required");
  }
  const signedViewer = access.assertion("viewer@example.test");
  await assert.rejects(m4Post(socketPath, signedViewer)(path, body), { status: 403, code: "owner_identity_required" });
  const viewerAudit = store.listOperatorAudit({ action: "pair_start" });
  assert.equal(viewerAudit.length, invalid.length + 1);
  assert.equal(viewerAudit[0]?.outcome, "denied");
  assert.equal(viewerAudit[0]?.reason, "owner_identity_required");
  assert.deepEqual(store.listOrchestratorHosts(), []);
  const post = m4Post(socketPath, valid);
  const { host } = await post<{ host: OrchestratorHost }>(path, await confirmed(post, "pair_start", { ...body, actor: "other@example.test" }));
  assert.equal(host.createdBy, actor);
  const [allowed] = store.listOperatorAudit({ hostId: host.id });
  assert.equal(allowed?.actor, actor);
  assert.equal(allowed?.outcome, "succeeded");
});

test("M4 pairing revokes the unused grant when approval and cleanup auditing fail", async (t) => {
  const t3 = await mockT3(t);
  const actor = "fixture-owner@example.test";
  const access = fixtureAccess();
  const { socketPath, store } = await fixture(t, () => new Date(), {
    ...access.env,
    OSTROM_M4_CHIEF_PM_SESSION_ID: "fixture-chief", OSTROM_M4_OWNER_EMAILS: actor, OSTROM_M4_OAUTH_REDIRECT_URI: t3.redirectUri,
  }, access.options.fetchJwks);
  const post = m4Post(socketPath, access.assertion(actor));
  const { host, challenge } = await post<{ host: OrchestratorHost; challenge: { id: string } }>(
    "/v1/m4/hosts/pair/start", await confirmed(post, "pair_start", {
      hostLabel: "Fixture host", endpointUrl: t3.endpoint, method: "code",
    }));

  const recordOperatorAudit = store.recordOperatorAudit.bind(store);
  let approvalAuditWrites = 0;
  t.mock.method(store, "recordOperatorAudit", (input: RecordOperatorAuditInput) => {
    if (input.action === "pair_approve" && ++approvalAuditWrites > 1) throw new Error("fixture audit insert failure");
    return recordOperatorAudit(input);
  });
  await assert.rejects(post(`/v1/m4/hosts/${host.id}/pair/complete`, await confirmed(post, "pair_approve", {
    challengeId: challenge.id, code: fixturePairCode,
  }, { hostId: host.id })), { status: 500, code: "audit_write_failed" });
  assert.equal(approvalAuditWrites, 3);
  assert.equal(store.listOrchestratorHosts()[0]?.status, "pending");
  assert.equal(t3.revoked.length, 1);
  assert.equal(t3.tokens.size, 0);
});

test("M4 socket routes pair a host, gate full-access and queue Antigravity sends on T3", async (t) => {
  const t3 = await mockT3(t);
  const actor = "fixture-owner@example.test";
  const access = fixtureAccess();
  const { socketPath, store } = await fixture(t, () => new Date(), {
    ...access.env,
    OSTROM_M4_CHIEF_PM_SESSION_ID: "fixture-chief", OSTROM_M4_OWNER_EMAILS: actor, OSTROM_M4_OAUTH_REDIRECT_URI: t3.redirectUri,
  }, access.options.fetchJwks);
  const assertion = access.assertion(actor);
  const post = m4Post(socketPath, assertion);
  const get = m4Get(socketPath, assertion);
  const startPath = "/v1/m4/hosts/pair/start";
  const request = { actor, confirmed: true, hostLabel: "Fixture host", endpointUrl: t3.endpoint };
  const started = await post<{ host: OrchestratorHost; challenge: { id: string; approvalUrl: string } }>(startPath, await confirmed(post, "pair_start", request));
  const { host, challenge } = started;
  assert.equal(host.status, "pending");
  const path = `/v1/m4/hosts/${host.id}`;
  const target = { hostId: host.id };
  const proof = await t3.browserApproval(challenge.approvalUrl);
  const complete = { actor, ownerConfirmed: true, challengeId: challenge.id, ...proof };
  await assert.rejects(m4Post(socketPath)(path + "/pair/complete", complete),
    { status: 403, code: "owner_identity_required" });
  const [forgedCompletion] = store.listOperatorAudit({ hostId: host.id, action: "pair_approve" });
  assert.equal(forgedCompletion?.outcome, "denied");
  assert.equal(forgedCompletion?.actor, "unverified");
  await assert.rejects(post(path + "/pair/complete", complete),
    { status: 403, code: "confirmation_required" });
  const active = await post<{ host: OrchestratorHost }>(path + "/pair/complete", await confirmed(post, "pair_approve", complete, target));
  assert.equal(active.host.status, "reachable");
  assert.equal(active.host.accessCeiling, "approval-required");
  assert(!("tokenSecretRef" in active.host));
  assert(!("tokenSecretRef" in store.listOrchestratorHosts()[0]!));
  for (const token of t3.tokens) assert(!JSON.stringify(active).includes(token));
  const callsBeforeReads = t3.calls.length;
  const rejectedAssertions = [undefined, assertion.replace(/[^.]+$/, "tampered"), access.assertion("fixture-viewer@example.test")];
  for (const route of [path + "/projects", path + "/models", path + "/sessions", "/v1/m4/audit?limit=1"]) {
    for (const rejected of rejectedAssertions) {
      await assert.rejects(m4Get(socketPath, rejected)(route), { status: 403, code: "owner_identity_required" });
    }
  }
  assert.equal(t3.calls.length, callsBeforeReads);
  assert.deepEqual(await get(path + "/projects"), { projects: [fixtureProject] });
  assert.deepEqual(await get(path + "/models"), { providers: [fixtureProvider] });
  const listed = await get<{ sessions: { sessionId: string; hasPendingQuestion: boolean }[] }>(path + "/sessions");
  assert.equal(listed.sessions[0]?.sessionId, fixtureThread.threadId);
  assert.equal(listed.sessions[0]?.hasPendingQuestion, true);
  const launch = {
    ...request, hostId: host.id, projectId: fixtureProject.id, driver: fixtureProvider.driverKind, prompt: "Fixture work",
    runtimeCeiling: "full-access", providerInstanceId: fixtureProvider.providerInstanceId, model: "fixture-model",
  };
  await assert.rejects(post("/v1/m4/sessions/start", await confirmed(post, "start", launch, target)),
    { status: 403, code: "full_access_opt_in_required" });
  await assert.rejects(post(path + "/full-access", { actor, method: "code" }),
    { status: 403, code: "confirmation_required" });
  const upgrade = await post<{ host: OrchestratorHost; challenge: { id: string } }>(path + "/full-access", await confirmed(post, "full_access_enable", { method: "code" }, target));
  assert.equal(upgrade.host.fullAccessOptIn, false);
  const upgraded = await post<{ host: OrchestratorHost }>(path + "/full-access", await confirmed(post, "full_access_enable", {
    challengeId: upgrade.challenge.id, code: fixturePairCode,
  }, target));
  assert.equal(upgraded.host.accessCeiling, "full-access");
  assert.equal(upgraded.host.fullAccessApprovedBy, actor);
  assert.equal(t3.revoked.length, 1);
  await post("/v1/m4/sessions/start", await confirmed(post, "start", launch, target));
  assert.equal(t3.calls.at(-1)?.args.runtimeMode, "full-access");
  const callCount = t3.calls.length;
  await assert.rejects(post("/v1/m4/sessions/lifecycle", {
    hostId: host.id, sessionId: fixtureThread.threadId, action: "unknown",
  }), { status: 400, message: "invalid lifecycle action" });
  const [invalidLifecycle] = store.listOperatorAudit({ action: "lifecycle" });
  assert.equal(invalidLifecycle?.actor, actor);
  assert.equal(invalidLifecycle?.targetSessionId, fixtureThread.threadId);
  assert.equal(invalidLifecycle?.outcome, "denied");
  assert.equal(invalidLifecycle?.reason, "invalid_input");
  assert.equal(t3.calls.length, callCount);
  await assert.rejects(post(startPath, await confirmed(post, "pair_start", { ...request, method: "unknown" })), { status: 400, message: "invalid method" });
  const [invalidMethod] = store.listOperatorAudit({ action: "pair_start" });
  assert.equal(invalidMethod?.outcome, "denied");
  assert.equal(invalidMethod?.reason, "invalid_input");
  await assert.rejects(post(path + "/full-access", await confirmed(post, "full_access_enable", { challengeId: "fixture-challenge" }, target)), { status: 400 });
  const [invalidProof] = store.listOperatorAudit({ action: "full_access_enable" });
  assert.equal(invalidProof?.outcome, "denied");
  assert.equal(invalidProof?.reason, "invalid_input");

  const send = {
    actor, hostId: host.id, sessionId: fixtureThread.threadId, confirmed: true, message: "Fixture follow-up", mode: "steer",
    driver: "forged-driver", hasPendingQuestion: false,
  };
  const sendTarget = { ...target, sessionId: send.sessionId };
  const authorizedSend = () => confirmed(post, "send", send, sendTarget);
  assert.deepEqual(await post("/v1/m4/sessions/send", await authorizedSend()), { ok: true, mode: "queue", forcedQueue: true });
  assert.equal(t3.calls.at(-1)?.args.mode, "queue");
  assert.deepEqual(store.listOperatorAudit({ action: "send" }).map(({ outcome, deliveryMode, detail }) => ({ outcome, deliveryMode, detail })),
    ["succeeded", "intent"].map((outcome) => ({
      outcome, deliveryMode: "queue", detail: { forcedQueue: true, guardReason: "antigravity_pending_question" },
    })));

  const recordOperatorAudit = store.recordOperatorAudit.bind(store);
  const sends = () => t3.calls.filter(({ name }) => name === "t3_thread_send").length;
  const sendsBefore = sends();
  const mockAudit = t.mock.method(store, "recordOperatorAudit", (input: RecordOperatorAuditInput) => {
    if (input.outcome === "intent") assert.equal(sends(), sendsBefore);
    return recordOperatorAudit(input);
  });
  const mockSuccess = t.mock.method(store, "recordOperatorSuccess", () => {
    assert.equal(sends(), sendsBefore + 1);
    assert.equal(store.listOperatorAudit({ action: "send" })[0]?.outcome, "intent");
    throw new M4AuditWriteError(new Error("fixture audit insert failure"));
  });
  try {
    await assert.rejects(post("/v1/m4/sessions/send", await authorizedSend()), {
      status: 500, code: "audit_write_failed", message: "The T3 action succeeded, but the success audit could not be written",
    });
    assert.equal(sends(), sendsBefore + 1);
    assert.deepEqual(store.listOperatorAudit({ action: "send" }).map(({ outcome }) => outcome), ["intent", "succeeded", "intent"]);
  } finally {
    mockAudit.mock.restore();
    mockSuccess.mock.restore();
  }

  t3.fail("t3_thread_send");
  let failure: unknown;
  try {
    await post("/v1/m4/sessions/send", await authorizedSend());
  } catch (error) {
    failure = error;
  }
  assert(failure instanceof PlatformApiError);
  assert.equal(failure.status, 502);
  for (const token of t3.tokens) {
    assert(!failure.message.includes(token));
    assert(!JSON.stringify(store.listOperatorAudit()).includes(token));
  }
  assert.equal(store.listOperatorAudit({ action: "send" })[0]?.outcome, "failed");
  const unlink = await post<{ host: OrchestratorHost }>(path + "/unlink", await confirmed(post, "unlink", {
    reason: "Fixture cleanup",
  }, { ...target, secondStep: true }));
  assert.equal(unlink.host.status, "unlinked");
  assert.equal(t3.tokens.size, 0);
  assert.equal(store.getOrchestratorHostBinding(host.id), null);
});

test("M4 unlink protects the Chief PM environment, including when T3 would end the peer's MCP session", async (t) => {
  const t3 = await mockT3(t);
  const access = fixtureAccess();
  const actor = "fixture-owner@example.test";
  const chiefEnvironment = "fixture-chief-environment";
  const { socketPath, store } = await fixture(t, () => new Date(), {
    ...access.env,
    OSTROM_M4_CHIEF_PM_SESSION_ID: "fixture-chief", OSTROM_M4_OWNER_EMAILS: actor,
    OSTROM_M4_CHIEF_PM_ENVIRONMENT_ID: chiefEnvironment, OSTROM_M4_OAUTH_REDIRECT_URI: t3.redirectUri,
  }, access.options.fetchJwks);
  const post = m4Post(socketPath, access.assertion(actor));
  const unlink = (hostId: string) => confirmed(post, "unlink", { reason: "Fixture cleanup" }, { hostId, secondStep: true });
  const { ownerEmails } = createServerWritePolicyConfig({ ownerEmails: [actor] });
  store.createPendingHostPairing({
    id: chiefEnvironment, connectorKind: "t3", hostLabel: "Fixture host",
    endpointUrl: t3.endpoint, createdBy: verifyOwnerActor(actor, ownerEmails),
  });
  await assert.rejects(post(`/v1/m4/hosts/${chiefEnvironment}/unlink`, await unlink(chiefEnvironment)), { status: 403, code: "chief_pm_protected" });
  const [hostIdDenial] = store.listOperatorAudit({ hostId: chiefEnvironment, action: "unlink" });
  assert.equal(hostIdDenial?.outcome, "denied");
  for (const externalEnvironmentId of [chiefEnvironment, fixtureEnvironment]) {
    const { host, challenge } = await post<{ host: OrchestratorHost; challenge: { id: string } }>("/v1/m4/hosts/pair/start", await confirmed(post, "pair_start", {
      endpointUrl: t3.endpoint, hostLabel: "Fixture host", method: "code", externalEnvironmentId,
    }));
    const path = `/v1/m4/hosts/${host.id}`;
    await post(path + "/pair/complete", await confirmed(post, "pair_approve", {
      challengeId: challenge.id, code: fixturePairCode,
    }, { hostId: host.id }));
    if (externalEnvironmentId === chiefEnvironment) {
      await assert.rejects(post(path + "/unlink", await unlink(host.id)), { status: 403, code: "chief_pm_protected" });
      assert.equal(store.getOrchestratorHost(host.id)?.status, "reachable");
      assert.equal(t3.tokens.size, 1);
      const [entry] = store.listOperatorAudit({ action: "unlink", hostId: host.id });
      assert.equal(entry?.outcome, "denied");
      assert.equal(entry?.reason, "chief_pm_protected");
      assert.equal(entry?.actor, actor);
    } else {
      const result = await post<{ host: OrchestratorHost }>(path + "/unlink", await unlink(host.id));
      assert.equal(result.host.status, "unlinked");
      assert.equal(store.listOperatorAudit({ action: "unlink", hostId: host.id })[0]?.outcome, "succeeded");
    }
  }
  assert.deepEqual(t3.calls.filter(({ name }) => name === "t3_environment_unlink").map(({ args }) => args),
    [{ environmentId: fixtureEnvironment }]);
});

test("M4 owner routes fail closed when the server Access, owner, or Chief PM setting is missing", async (t) => {
  const actor = "fixture-owner@example.test";
  const access = fixtureAccess();
  for (const env of [
    { ...access.env, OSTROM_M4_CHIEF_PM_SESSION_ID: "fixture-chief" },
    { ...access.env, OSTROM_M4_OWNER_EMAILS: actor },
    { OSTROM_M4_CHIEF_PM_SESSION_ID: "fixture-chief", OSTROM_M4_OWNER_EMAILS: actor },
  ]) {
    const { client, socketPath, store } = await fixture(t, () => new Date(), env, access.options.fetchJwks);
    const assertion = access.assertion(actor);
    const post = m4Post(socketPath, assertion);
    const get = m4Get(socketPath, assertion);
    for (const route of ["/v1/m4/hosts/fixture-host/projects", "/v1/m4/hosts/fixture-host/models",
      "/v1/m4/hosts/fixture-host/sessions", "/v1/m4/audit"]) {
      await assert.rejects(get(route), { status: 403, code: "policy_unconfigured" });
    }
    const auditRoutes = [
      ["/v1/m4/confirmations", "lifecycle"],
      ["/v1/m4/hosts/pair/start", "pair_start"], ["/v1/m4/hosts/fixture-host/pair/complete", "pair_approve"],
      ["/v1/m4/hosts/fixture-host/full-access", "full_access_enable"], ["/v1/m4/hosts/fixture-host/unlink", "unlink"],
      ["/v1/m4/sessions/start", "start"], ["/v1/m4/sessions/send", "send"],
      ["/v1/m4/sessions/interrupt", "interrupt"], ["/v1/m4/sessions/stop", "stop"], ["/v1/m4/sessions/lifecycle", "lifecycle"],
    ];
    for (const [route, action] of auditRoutes) {
      await assert.rejects(post(route! + "?chiefPmSessionId=fixture-chief", {
        actor, action: action === "lifecycle" ? "invalid" : action, chiefPmSessionId: "fixture-chief", ownerEmails: [actor],
      }), { status: 403, code: "policy_unconfigured" });
      const [audit] = store.listOperatorAudit({ limit: 1 });
      assert.equal(audit?.action, action);
      assert.equal(audit?.outcome, "denied");
      assert.equal(audit?.actor, "unverified");
    }
    assert.deepEqual(await client.request("GET", "/v1/health"), { ok: true });
    const decision = store.createDecision({ ...entry, evidence: {}, options: ["Approve", "Defer"] });
    await assert.rejects(client.request("POST", `/v1/decisions/${decision.id}/resolve`, { action: "approve" }), { status: 404 });
    assert.equal(store.getDecision(decision.id)?.status, "pending");
    await assert.rejects(client.request("POST", `/v1/decisions/${decision.id}/answer`, {
      status: "approved", decidedBy: actor, answer: decision.recommendation,
    }), { status: 403 });
    assert.equal(store.getDecision(decision.id)?.status, "pending");
  }
});

test("M4 confirmation tokens bind actor, action, host and session and expire after two minutes", async (t) => {
  const t3 = await mockT3(t);
  const access = fixtureAccess();
  const owner = "fixture-owner@example.test";
  const secondOwner = "second-owner@example.test";
  const { socketPath, store } = await fixture(t, () => new Date(), {
    ...access.env, OSTROM_M4_OWNER_EMAILS: [owner, secondOwner].join(","),
    OSTROM_M4_CHIEF_PM_SESSION_ID: "fixture-chief", OSTROM_M4_OAUTH_REDIRECT_URI: t3.redirectUri,
  }, access.options.fetchJwks);
  const post = m4Post(socketPath, access.assertion(owner));
  const other = m4Post(socketPath, access.assertion(secondOwner));
  const root = "/v1/m4/hosts";
  const { host, challenge } = await post<{ host: OrchestratorHost; challenge: { id: string } }>(
    root + "/pair/start", await confirmed(post, "pair_start", {
      hostLabel: "Fixture host", endpointUrl: t3.endpoint, method: "code",
    }));
  const hostTarget = { hostId: host.id };
  await post(root + "/" + host.id + "/pair/complete", await confirmed(post, "pair_approve", {
    challengeId: challenge.id, code: fixturePairCode,
  }, hostTarget));

  const target = { ...hostTarget, sessionId: fixtureThread.threadId };
  const body = { ...target, ownerConfirmed: true, message: "Fixture message" };
  const route = "/v1/m4/sessions/send";
  const denied = async (request: Promise<unknown>, auditAction = "send") => {
    await assert.rejects(request, { status: 403, code: "confirmation_required" });
    const [entry] = store.listOperatorAudit({ action: auditAction });
    assert.equal(entry?.outcome, "denied");
    assert.equal(entry?.reason, "confirmation_required");
  };
  await denied(post(route, body));
  const signed = await confirmed(post, "send", body, target);
  await denied(other(route, signed));
  await denied(post("/v1/m4/sessions/lifecycle", { ...signed, action: "settle" }), "settle");
  await denied(post(route, { ...signed, hostId: "wrong-host" }));
  await denied(post(route, { ...signed, sessionId: "wrong-session" }));
  assert.equal(t3.calls.length, 0);
  await post(route, signed);
  await denied(post(route, signed));

  const stop = "/v1/m4/sessions/stop";
  await denied(post("/v1/m4/confirmations", { ...target, action: "stop" }), "stop");
  await assert.rejects(post(stop, await confirmed(post, "stop", target, { ...target, secondStep: true })),
    { status: 403, code: "reason_required" });
  assert.equal(store.listOperatorAudit({ action: "stop" })[0]?.reason, "reason_required");

  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  try {
    const expiring = await confirmed(post, "send", body, target);
    t.mock.timers.tick(120_000);
    await denied(post(route, expiring));
  } finally {
    t.mock.timers.reset();
  }
  assert.equal(t3.calls.filter(({ name }) => name === "t3_thread_send").length, 1);
});

const decisionOwner = { email: "fixture-owner@example.test", sub: "fixture-owner-subject" };
const decisionOrigin = "https://dashboard.example.test";
const decisionWriteHeaders = {
  host: new URL(decisionOrigin).host, origin: decisionOrigin, "sec-fetch-site": "same-origin",
  "content-type": "application/json", "x-ostrom-decision": "1", "x-ostrom-dashboard-origin": decisionOrigin,
};

async function decisionWriteFixture(t: TestContext, now: () => string | Date = () => new Date(),
  overrides: NodeJS.ProcessEnv = {}) {
  const access = fixtureAccess();
  const { store, client, socketPath } = await fixture(t, now, {
    ...access.env, OSTROM_M4_OWNER_EMAILS: decisionOwner.email, OSTROM_M4_OWNER_SUB: decisionOwner.sub,
    OSTROM_M4_CHIEF_PM_SESSION_ID: "fixture-chief", OSTROM_M4_CHIEF_PM_ENVIRONMENT_ID: "fixture-environment", ...overrides,
  }, access.options.fetchJwks);
  const assertion = access.assertion(decisionOwner.email, { sub: decisionOwner.sub });
  const wire = (path: string, data: object, headers: OutgoingHttpHeaders = {}) =>
    rawPost(socketPath, path, JSON.stringify(data), undefined, {
      ...decisionWriteHeaders, "cf-access-jwt-assertion": assertion, ...headers,
    });
  const post = async <T = unknown>(path: string, data: object) => m4Response<T>(await wire(path, data));
  const issue = (decisionId: string, action: "approve" | "defer" | "reject" | "retract") =>
    post<{ confirmationToken: string }>("/v1/m4/confirmations", { decisionId, action: `decision_${action}` });
  return { access, store, client, socketPath, wire, post, issue };
}

test("generic decision answers require verified confirmation for owner approval", async (t) => {
  const { store, client, issue, post } = await decisionWriteFixture(t);
  const pending = store.createDecision({ ...entry, id: "pending-owner" });
  const deferred = store.resolveDecision(store.createDecision({ ...entry, id: "deferred-owner" }).id, { action: "defer" });
  const confirmation = await issue(pending.id, "approve");

  for (const decision of [pending, deferred]) {
    const events = store.listDecisionEvents(decision.id);
    for (const action of ["answer", "decide"]) {
      await assert.rejects(client.request("POST", `/v1/decisions/${decision.id}/${action}`, {
        status: "approved", decidedBy: decisionOwner.email, answer: decision.recommendation,
      }), { status: 403, message: "Owner approval requires verified M4 confirmation" });
      assert.deepEqual(store.getDecision(decision.id), decision);
      assert.deepEqual(store.listDecisionEvents(decision.id), events);
    }
  }
  assert.deepEqual(store.pendingDecisionDeliveries(), []);
  assert.equal((await client.request<Decision>("POST", `/v1/decisions/${deferred.id}/answer`, {
    status: "rejected", decidedBy: decisionOwner.email, answer: "Please revise",
  })).status, "rejected");

  const approved = await post<Decision>(`/v1/m4/decisions/${pending.id}/resolve`, { action: "approve", ...confirmation });
  assert.equal(approved.status, "approved");
  assert.equal(store.getDecision(pending.id)?.status, "approved");
});

test("owner decision API stores selected options and replies, validates answers, and rejects", async (t) => {
  const { store, wire, issue } = await decisionWriteFixture(t);
  for (const [id, answer] of [["chosen-option", "Request revisions"], ["typed-reply", "Please send details."]] as const) {
    const decision = store.createDecision({ ...entry, id, options: ["Approve all 4 pairs", "Request revisions"] });
    const token = await issue(id, "approve");
    const route = `/v1/m4/decisions/${id}/resolve`;
    for (const invalid of [42, "x".repeat(2001)]) {
      assert.equal((await wire(route, { action: "approve", ...token, answer: invalid })).status, 400);
    }
    const result = await wire(route, { action: "approve", ...token, answer: `  ${answer}  `, note: answer });
    assert.equal(result.status, 200);
    assert.equal(store.getDecision(decision.id)?.answer, answer);
  }
  const rejected = store.createDecision({ ...entry, id: "rejected-option", options: [] });
  assert.equal((await wire(`/v1/m4/decisions/${rejected.id}/resolve`,
    { action: "reject", ...await issue(rejected.id, "reject") })).status, 200);
  assert.equal(store.getDecision(rejected.id)?.status, "rejected");
  assert.equal(store.getDecision(rejected.id)?.answer, "Rejected");
});

test("owner decision API commits an inbox-bound event even when the Chief inbox is unavailable", async (t) => {
  t.mock.method(console, "warn", () => {});
  const { store, wire, issue } = await decisionWriteFixture(t, undefined, { OSTROM_DECISION_OUTBOX_INBOX_ENABLED: "1" });
  const { id } = store.createDecision({ ...entry, id: "inbox-decision" });
  const confirmation = await issue(id, "approve");
  assert.equal((await wire(`/v1/m4/decisions/${id}/resolve`, { action: "approve", ...confirmation })).status, 200);
  const [event] = store.pendingDecisionDeliveries();
  assert(event);
  assert.equal(event.delivery_path, "inbox");
  assert.equal(event.client_request_id, `decision:${id}:${event.audit_id}`);
  assert.equal(store.getDecision(id)?.status, "approved");
  assert.equal(store.verifyDecisionAudit(event.audit_id)?.active, true);
  assert.equal(store.listLaneInboxMessages({}).length, 0);
});

test("only a verified allowlisted Access subject can pin the owner and start the decision outbox", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { access, store, socketPath, wire, issue } = await decisionWriteFixture(t, undefined, { OSTROM_M4_OWNER_SUB: undefined });
  const pin = join(dirname(socketPath), "ostrom", "owner-sub.pin");
  const drain = t.mock.method(store, "pendingDecisionDeliveries");
  const dashboard = (assertion: string) => rawRequest(socketPath, "GET", "/v1/dashboard", { "cf-access-jwt-assertion": assertion });
  for (const assertion of [
    access.assertion(decisionOwner.email, { sub: decisionOwner.sub }).replace(/\.[^.]+$/, ".invalid"),
    access.assertion(decisionOwner.email, { sub: decisionOwner.sub, exp: 1 }),
    access.assertion("viewer@example.test", { sub: decisionOwner.sub }),
    access.assertion(decisionOwner.email, { sub: " " }),
  ]) {
    assert.equal((await dashboard(assertion)).status, 200);
    assert.equal(existsSync(pin), false);
  }
  assert.equal(drain.mock.callCount(), 0);
  assert.equal(log.mock.callCount(), 0);
  assert.equal((await dashboard(access.assertion(decisionOwner.email.toUpperCase(), { sub: decisionOwner.sub }))).status, 200);
  assert.equal(readFileSync(pin, "utf8"), decisionOwner.sub + "\n");
  assert.equal(statSync(pin).mode & 0o777, 0o600);
  assert.equal(statSync(dirname(pin)).mode & 0o777, 0o700);
  assert.deepEqual(log.mock.calls.map(({ arguments: args }) => args), [["sub pinned"]]);
  assert.equal(drain.mock.callCount(), 1);

  const decision = store.createDecision(entry);
  const confirmation = await issue(decision.id, "approve");
  const other = { "cf-access-jwt-assertion": access.assertion(decisionOwner.email, { sub: "different-subject" }) };
  assert.equal((await wire("/v1/m4/confirmations", { action: "decision_approve", decisionId: decision.id }, other)).status, 403);
  assert.equal((await wire(`/v1/m4/decisions/${decision.id}/resolve`, { action: "approve", ...confirmation }, other)).status, 403);
  assert.equal(readFileSync(pin, "utf8"), decisionOwner.sub + "\n");
  assert.equal(log.mock.callCount(), 1);
});

test("automation hold leaves decision delivery and inbox routing idle across startup and owner authentication", async (t) => {
  for (const ownerConfigured of [true, false]) {
    await t.test(ownerConfigured ? "configured owner" : "first verified owner visit", async (t) => {
      const directory = mkdtempSync(join(tmpdir(), "ostrom-api-hold-"));
      const socketPath = join(directory, "api.sock");
      const pinPath = join(directory, "owner-sub.pin");
      const store = PlatformStore.open(":memory:");
      t.after(() => {
        store.close();
        rmSync(directory, { recursive: true, force: true });
      });
      const auth = fixtureAccess();
      const owner = verifyDecisionOwner(decisionOwner,
        createServerWritePolicyConfig({ ownerSub: decisionOwner.sub, ownerEmails: [decisionOwner.email] }));
      const retry = store.createDecision(entry);
      const { confirmationToken } = store.issueOwnerDecisionChallenge(retry.id, "approve", owner);
      store.recordOwnerDecision(retry.id, "approve", owner, confirmationToken, null, decisionOrigin);
      const [event] = store.pendingDecisionDeliveries();
      assert(event);
      store.recordDecisionDelivery(event.audit_id, false);
      const outboxDrain = t.mock.method(store, "pendingDecisionDeliveries");
      const inboxDrain = t.mock.method(store, "pruneExpiredLaneInboxBodies");
      const evaluate = t.mock.method(store, "recordControlModelAdvisories");
      t.mock.timers.enable({ apis: ["setInterval"] });
      const server = await startPlatformApiServer({ store, socketPath, ownerSubPinPath: pinPath,
        controlModelIntervalMs: 1_000, fetchAccessJwks: auth.options.fetchJwks, env: {
          ...auth.env, XDG_CONFIG_HOME: directory, XDG_STATE_HOME: directory,
          OSTROM_AUTOMATION_HOLD: "1", OSTROM_INBOX_ROUTER_ENABLED: "1",
          OSTROM_M4_OWNER_EMAILS: decisionOwner.email, OSTROM_M4_OWNER_SUB: ownerConfigured ? decisionOwner.sub : undefined,
          OSTROM_M4_CHIEF_PM_SESSION_ID: "fixture-chief", OSTROM_M4_CHIEF_PM_ENVIRONMENT_ID: "fixture-environment",
        } });
      try {
        const client = new PlatformApiClient(socketPath);
        assert.deepEqual(await client.request("GET", "/v1/health"), { ok: true });
        const decision = store.createDecision(entry);
        const request = JSON.stringify({ decisionId: decision.id, action: "decision_approve" });
        const confirmationPath = "/v1/m4/confirmations";
        const denied = await rawPost(socketPath, confirmationPath, request, undefined, decisionWriteHeaders);
        assert.equal(denied.status, 401);
        assert.equal(existsSync(pinPath), false);

        const headers = { ...decisionWriteHeaders,
          "cf-access-jwt-assertion": auth.assertion(decisionOwner.email, { sub: decisionOwner.sub }) };
        const confirmed = await rawPost(socketPath, confirmationPath, request, undefined, headers);
        const token = m4Response<{ confirmationToken: string }>(confirmed);
        const resolved = await rawPost(socketPath, `/v1/m4/decisions/${decision.id}/resolve`,
          JSON.stringify({ action: "approve", ...token }), undefined, headers);
        assert.equal(resolved.status, 200);
        if (!ownerConfigured) assert.equal(readFileSync(pinPath, "utf8"), decisionOwner.sub + "\n");

        t.mock.timers.tick(60_000);
        assert.deepEqual(await client.request("GET", "/v1/control-model/advisories"), []);
        assert.equal(evaluate.mock.callCount(), 0);
        assert.equal(outboxDrain.mock.callCount(), 0);
        assert.equal(inboxDrain.mock.callCount(), 0);
        assert.equal(store.verifyDecisionAudit(event.audit_id)?.delivery_status, "pending_retry");
        const fresh = store.pendingDecisionDeliveries().find(({ decision_id }) => decision_id === decision.id);
        assert(fresh);
        assert.equal(store.verifyDecisionAudit(fresh.audit_id)?.delivery_status, "pending");
      } finally {
        await server.close();
      }
    });
  }
});

test("an existing private owner pin wins an exclusive-create race and survives restart", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "ostrom-owner-pin-"));
  const pin = join(directory, "custom.pin");
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const log = t.mock.method(console, "log", () => {});
  const { access, store, socketPath, issue, wire } = await decisionWriteFixture(t, undefined, {
    OSTROM_M4_OWNER_SUB: undefined, OSTROM_M4_OWNER_SUB_FILE: pin,
  });
  writeFileSync(pin, `  ${decisionOwner.sub}\n`, { mode: 0o600 });
  assert.deepEqual(await m4Get(socketPath, access.assertion(decisionOwner.email, { sub: "different-subject" }))("/v1/health"), { ok: true });
  const decision = store.createDecision(entry);
  assert.equal((await wire("/v1/m4/confirmations", { action: "decision_approve", decisionId: decision.id }, {
    "cf-access-jwt-assertion": access.assertion(decisionOwner.email, { sub: "different-subject" }),
  })).status, 403);
  assert(await issue(decision.id, "approve"));
  assert.equal(readFileSync(pin, "utf8"), `  ${decisionOwner.sub}\n`);

  const restarted = await decisionWriteFixture(t, undefined, {
    OSTROM_M4_OWNER_SUB: undefined, OSTROM_M4_OWNER_SUB_FILE: pin,
  });
  rmSync(pin);
  assert(await restarted.issue(restarted.store.createDecision(entry).id, "approve"));
  assert.equal(existsSync(pin), false);
  assert.equal(log.mock.callCount(), 0);
});

test("startup rejects an unsafe owner pin unless an explicit owner subject takes precedence", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "ostrom-owner-pin-"));
  const store = PlatformStore.open(":memory:");
  t.after(() => {
    store.close();
    rmSync(directory, { recursive: true, force: true });
  });
  const pin = join(directory, "owner-sub.pin");
  const target = join(directory, "target");
  writeFileSync(target, "different-subject\n", { mode: 0o600 });
  symlinkSync(target, pin);
  const options = { store, socketPath: join(directory, "platform.sock"), env: { OSTROM_M4_OWNER_SUB_FILE: pin } };
  await assert.rejects(startPlatformApiServer(options), { code: "ELOOP" });
  const explicit = await decisionWriteFixture(t, undefined, { OSTROM_M4_OWNER_SUB_FILE: pin });
  assert(await explicit.issue(explicit.store.createDecision(entry).id, "approve"));
  assert.equal(readFileSync(target, "utf8"), "different-subject\n");
  rmSync(pin);
  writeFileSync(pin, "different-subject\n", { mode: 0o600 });
  chmodSync(pin, 0o640);
  await assert.rejects(startPlatformApiServer(options), /mode 0600/);
  chmodSync(pin, 0o604);
  await assert.rejects(startPlatformApiServer(options), /mode 0600/);
  chmodSync(pin, 0o600);
  writeFileSync(pin, "\n");
  await assert.rejects(startPlatformApiServer(options), /pin must be non-empty/);
});

test("owner decision confirmations and writes require signed subject, email and the dashboard headers", async (t) => {
  const { store, access, wire, issue } = await decisionWriteFixture(t);
  const decision = store.createDecision(entry);
  const prepare = "/v1/m4/confirmations";
  const route = `/v1/m4/decisions/${decision.id}/resolve`;
  const action = { action: "decision_approve", decisionId: decision.id };
  const payload = { action: "approve", ...await issue(decision.id, "approve") };
  for (const [path, body] of [[prepare, action], [route, payload]] as const) {
    for (const [assertion, status] of [
      ["", 401], [access.assertion(decisionOwner.email), 401],
      [access.assertion("", { sub: decisionOwner.sub }), 401],
      [access.assertion(decisionOwner.email, { sub: "different-subject" }), 403],
      [access.assertion("not-owner@example.test", { sub: decisionOwner.sub }), 403],
    ] as const) {
      assert.equal((await wire(path, body, { "cf-access-jwt-assertion": assertion })).status, status);
    }
    for (const headers of [
      { host: "other.example.test" }, { origin: "null" }, { origin: "" }, { "sec-fetch-site": "same-site" },
      { "sec-fetch-site": "" }, { "content-type": "text/plain" }, { "x-ostrom-decision": "2" }, { "x-ostrom-decision": "" },
      { "x-ostrom-dashboard-origin": "" },
    ]) assert.equal((await wire(path, body, headers)).status, 403);
  }
  assert.equal(store.getDecision(decision.id)?.status, "pending");
  assert.equal((await wire(route, { ...payload, action: "defer" })).status, 403);
  assert.equal((await wire(`/v1/m4/decisions/${store.createDecision(entry).id}/resolve`, payload)).status, 403);
  const chiefPmDecision = store.createDecision({ ...entry, authority: "chief_pm" });
  await assert.rejects(issue(chiefPmDecision.id, "approve"), { status: 403 });

  const other = await decisionWriteFixture(t, undefined, { OSTROM_M4_OWNER_EMAILS: decisionOwner.email + ",second@example.test" });
  const secondDecision = other.store.createDecision(entry);
  await assert.rejects(other.issue(secondDecision.id, "approve"), { status: 403, code: "policy_unconfigured" });
});

test("resolving consumes one persistent challenge and retraction revokes the approval used for goal links", async (t) => {
  let now = "2026-12-02T12:00:00.000Z";
  const { client, socketPath, store, wire, post, issue } = await decisionWriteFixture(t, () => now);
  const lane = store.createLane({ slug: "fixture-lane", name: "Fixture lane" });
  const decision = store.createDecision({ ...entry, category: "weekly_plan", laneId: lane.id });
  const resolve = `/v1/m4/decisions/${decision.id}/resolve`;
  const retract = `/v1/m4/decisions/${decision.id}/retract`;
  const decisionPath = `/v1/decisions/${decision.id}`;
  const auditPath = "/v1/decisions/audit";
  const readAudit = (id: string) => client.request<DecisionAudit>("GET", `${auditPath}/${id}`);
  const waitForDeliveryAttempt = async (auditId: string) => {
    const end = Date.now() + 5_000;
    while (store.verifyDecisionAudit(auditId)?.delivery_status === "pending" && Date.now() < end) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.notEqual(store.verifyDecisionAudit(auditId)?.delivery_status, "pending");
  };
  await assert.rejects(issue(decision.id, "retract"), { status: 409 });

  const approved = { action: "approve", ...await issue(decision.id, "approve"), note: "Reviewed" };
  const deferred = { action: "defer", ...await issue(decision.id, "defer") };
  const responses = await Promise.all([wire(resolve, approved), wire(resolve, approved)]);
  assert.deepEqual(responses.map(({ status }) => status).sort(), [200, 409]);
  const replay = responses.find(({ status }) => status === 409)?.data as {
    code: string; outcome: string; audit_id: string; delivery_status: string;
  };
  assert.equal(replay.code, "confirmation_consumed");
  assert.equal(replay.outcome, "approved");
  assert.match(replay.audit_id, /^audit_/);
  assert.equal((await wire(resolve, deferred)).status, 409);
  assert.equal(store.listDecisionEvents(decision.id).length, 2);
  await waitForDeliveryAttempt(replay.audit_id);
  const audit = await readAudit(replay.audit_id);
  const verifyCli = async (...args: string[]) => {
    let stdout = "";
    const exit = await runOstromCli(["--socket", socketPath, "decision", "verify", ...args], {
      stdout: { write: (value) => { stdout += value; } }, stderr: { write: (value) => assert.fail(value) },
    });
    return { exit, stdout };
  };
  const verified = await verifyCli(audit.audit_id, "--json");
  assert.equal(verified.exit, 0);
  assert.deepEqual(JSON.parse(verified.stdout), audit);
  assert.equal((await verifyCli(decision.id)).exit, 0);
  assert.equal(audit.active, true);
  assert.deepEqual(audit.actor, decisionOwner);
  assert.equal(audit.confirmed_at, now);
  assert.match(audit.decision_sha256, /^[0-9a-f]{64}$/);
  const goal = { weekStart: "2026-11-30", statement: "Ship", metricName: "PRs", metricTarget: 1, approvedDecisionId: decision.id };
  assert.equal(store.setGoal({ ...goal, laneId: lane.id }).approvedDecisionId, decision.id);

  const approvalForRetract = { action: "retract", ...await issue(decision.id, "retract") };
  now = "2026-12-02T12:01:00.000Z";
  assert.equal((await post<Decision>(retract, approvalForRetract)).status, "retracted");
  const retraction = (await wire(retract, approvalForRetract)).data as { outcome: string; audit_id: string };
  assert.equal(retraction.outcome, "retracted");
  await assert.rejects(issue(decision.id, "retract"), { status: 409 });
  assert.equal((await client.request<Decision>("GET", decisionPath)).answer, decision.recommendation);
  assert.equal((await client.request<DecisionVerification>("GET", `${decisionPath}/verify`)).valid, false);
  assert.throws(() => store.setGoal({ ...goal, laneId: lane.id }), /must be approved/);
  const withdrawn = await readAudit(audit.audit_id);
  assert.equal(withdrawn.active, false);
  assert.equal(withdrawn.retracted_at, now);
  assert.equal(withdrawn.retracted_audit_id, retraction.audit_id);
  assert.equal((await readAudit(retraction.audit_id)).decision_sha256, audit.decision_sha256);

  const inactive = await verifyCli(audit.audit_id, "--json");
  assert.equal(inactive.exit, 1);
  assert.deepEqual(JSON.parse(inactive.stdout), { ...withdrawn, reason: "Decision audit is inactive (retracted)" });

  const postponed = store.createDecision(entry);
  const defer = { action: "defer", ...await issue(postponed.id, "defer") };
  const postponePath = `/v1/m4/decisions/${postponed.id}/resolve`;
  assert.equal((await wire(postponePath, defer)).status, 200);
  const { audit_id: deferredAuditId } = (await wire(postponePath, defer)).data as { audit_id: string };
  await waitForDeliveryAttempt(deferredAuditId);
  assert.deepEqual(await verifyCli(deferredAuditId), {
    exit: 1, stdout: "Decision audit action is 'deferred', expected 'approved'\n",
  });
  const confirmedDeferred = await verifyCli("--audit", deferredAuditId, "--action", "deferred", "--json");
  assert.equal(confirmedDeferred.exit, 0);
  assert.deepEqual(JSON.parse(confirmedDeferred.stdout), await readAudit(deferredAuditId));

  const missing = "audit_00000000-0000-4000-8000-000000000000";
  await assert.rejects(readAudit(missing), { status: 404 });
  const missingAudit = await verifyCli(missing, "--json");
  assert.equal(missingAudit.exit, 1);
  assert.deepEqual(JSON.parse(missingAudit.stdout), { audit_id: missing, reason: "Decision audit not found" });

  const looseId = "audit_not_a_real_id";
  const looseDecision = await verifyCli(looseId, "--json");
  assert.equal(looseDecision.exit, 1);
  assert.equal(JSON.parse(looseDecision.stdout).status, "not_found");
  assert.deepEqual(await verifyCli("--audit", looseId), { exit: 1, stdout: "Decision audit not found\n" });
  await assert.rejects(client.request("POST", `${auditPath}/${audit.audit_id}`, {}), { status: 404 });
});

test("decision expiry and the 120-second challenge deadline return 410", async (t) => {
  let now = "2026-12-02T12:00:00.000Z";
  const { issue, store, wire } = await decisionWriteFixture(t, () => now);
  const current = store.createDecision(entry);
  const expiring = store.createDecision({ ...entry, expiresAt: "2026-12-02T12:01:00Z" });
  const currentToken = await issue(current.id, "approve");
  const expiringToken = await issue(expiring.id, "approve");
  now = "2026-12-02T12:01:00.001Z";
  assert.equal((await wire(`/v1/m4/decisions/${expiring.id}/resolve`, { action: "approve", ...expiringToken })).status, 410);
  await assert.rejects(issue(expiring.id, "defer"), { status: 410 });
  now = "2026-12-02T12:02:00.001Z";
  assert.equal((await wire(`/v1/m4/decisions/${current.id}/resolve`, { action: "approve", ...currentToken })).status, 410);
  assert.equal(store.getDecision(current.id)?.status, "pending");
  assert.equal(store.getDecision(expiring.id)?.status, "pending");
});

test("retraction remains available after decision expiry while pending decisions stay non-retractable", async (t) => {
  let now = "2026-12-02T12:00:00.000Z";
  const { client, store, wire, issue } = await decisionWriteFixture(t, () => now);
  const expiring = store.createDecision({ ...entry, expiresAt: "2026-12-02T12:01:00.000Z" });
  const resolve = `/v1/m4/decisions/${expiring.id}/resolve`;
  const retract = `/v1/m4/decisions/${expiring.id}/retract`;
  const approval = { action: "approve", ...await issue(expiring.id, "approve") };
  const approvalResult = await wire(resolve, approval);
  assert.equal(approvalResult.status, 200);
  const approvalReplay = await wire(resolve, approval);
  assert.equal(approvalReplay.status, 409);
  const approvalAuditId = (approvalReplay.data as { audit_id: string }).audit_id;
  const retractPayload = { action: "retract", ...await issue(expiring.id, "retract") };
  now = "2026-12-02T12:01:00.001Z";
  const result = await wire(retract, retractPayload);
  assert.equal(result.status, 200);
  const retractReplay = await wire(retract, retractPayload);
  assert.equal(retractReplay.status, 409);
  const retractionAuditId = (retractReplay.data as { audit_id: string }).audit_id;
  const withdrawn = await client.request<DecisionAudit>("GET", `/v1/decisions/audit/${approvalAuditId}`);
  assert.equal(withdrawn.active, false);
  assert.equal(withdrawn.retracted_audit_id, retractionAuditId);
  assert.equal((await client.request<DecisionAudit>("GET", `/v1/decisions/audit/${retractionAuditId}`)).active, false);

  const pending = store.createDecision({ ...entry, expiresAt: "2026-12-02T12:02:00.000Z" });
  const pendingApproval = await issue(pending.id, "approve");
  const pendingDefer = await issue(pending.id, "defer");
  now = "2026-12-02T12:02:00.001Z";
  const retractError = await issue(pending.id, "retract").catch((error: { status?: number }) => error);
  assert.equal("status" in retractError ? retractError.status : undefined, 409);
  assert.equal((await wire(`/v1/m4/decisions/${pending.id}/resolve`, { action: "approve", ...pendingApproval })).status, 410);
  assert.equal((await wire(`/v1/m4/decisions/${pending.id}/resolve`, { action: "defer", ...pendingDefer })).status, 410);
});

test("an audit write failure rolls back the decision, outbox and consumption", async (t) => {
  const { store, issue, wire } = await decisionWriteFixture(t);
  const decision = store.createDecision(entry);
  const record = store.recordOperatorAudit.bind(store);
  const mock = t.mock.method(store, "recordOperatorAudit", (input: Parameters<typeof record>[0]) => {
    if (input.outcome === "succeeded") throw new Error("Fixture audit write failed");
    return record(input);
  });
  const payload = { action: "approve", ...await issue(decision.id, "approve") };
  const resolve = `/v1/m4/decisions/${decision.id}/resolve`;
  assert.equal((await wire(resolve, payload)).status, 500);
  assert.equal(store.getDecision(decision.id)?.status, "pending");
  assert.deepEqual(store.listDecisionEvents(decision.id).map(({ kind }) => kind), ["created"]);
  assert.deepEqual(store.pendingDecisionDeliveries(), []);
  mock.mock.restore();
  assert.equal((await wire(resolve, payload)).status, 200);
});

test("malformed Cloudflare Access configuration leaves reads running and denies M4 writes", async (t) => {
  const access = fixtureAccess();
  const actor = "fixture-owner@example.test";
  for (const malformed of [
    { OSTROM_CF_ACCESS_TEAM_DOMAIN: "invalid-team" }, { OSTROM_CF_ACCESS_AUD: " untrimmed " },
    { OSTROM_CF_ACCESS_TEAM_DOMAIN: "", OSTROM_CF_ACCESS_AUD: "" },
  ]) {
    const { client, socketPath, store } = await fixture(t, () => new Date(), {
      ...access.env, ...malformed, OSTROM_M4_OWNER_EMAILS: actor, OSTROM_M4_CHIEF_PM_SESSION_ID: "fixture-chief",
    }, access.options.fetchJwks);
    assert.deepEqual(await client.request("GET", "/v1/health"), { ok: true });
    assert.deepEqual((await client.request<{ hosts: unknown[] }>("GET", "/v1/m4/hosts")).hosts, []);
    await assert.rejects(m4Post(socketPath, access.assertion(actor))("/v1/m4/sessions/start", {}),
      { status: 403, code: "policy_unconfigured" });
    const [entry] = store.listOperatorAudit({ action: "start" });
    assert.equal(entry?.outcome, "denied");
    assert.equal(entry?.reason, "policy_unconfigured");
  }
});

test("goal drift uses the same uptime observation as lane goal and detail", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "ostrom-drift-uptime-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const path = join(directory, "availability.jsonl");
  const { store, client } = await fixture(t, undefined, { OSTROM_AVAILABILITY_FILE: path });
  for (const [slug, metricSource] of [["uptime", "ostrom:uptime_24h"], ["adoption", "adoption:npm_7d:sample"], ["manual", null]] as const) {
    const lane = store.createLane({ slug, name: slug });
    store.setGoal({ laneId: lane.id, statement: slug, metricName: slug, metricTarget: 1, metricSource });
  }
  type Input = import("./goal-drift.ts").GoalDriftInput;
  const snapshot = async () => (await client.request<{ snapshot: { goals: Input[] } }>("POST", "/v1/goals/audit-drift", { dryRun: true })).snapshot.goals;
  const missing = await snapshot();
  for (const slug of ["uptime", "adoption"]) {
    const goal = missing.find((item) => item.laneSlug === slug);
    assert.equal(goal?.metricInputStatus, "unavailable");
    assert.ok(goal?.metricInputReason);
  }
  assert.equal(missing.find((item) => item.laneSlug === "manual")?.metricInputStatus, "unconfigured");
  const ts = new Date(Date.now() - 1000).toISOString();
  const check = { ok: true, status: 200, latency_ms: 1 };
  writeFileSync(path, JSON.stringify({ schema: "ostrom-availability/v1", ts, source: "fixture", ...check,
    checks: { platform_api: check, dashboard: check, status_mcp: check } }) + "\n");
  const goal = (await snapshot()).find((item) => item.laneSlug === "uptime")!;
  assert.equal(goal.metricInputStatus, "observed");
  assert.deepEqual(goal.measuredMetric, { source: "ostrom:uptime_24h", value: 100, observedAt: ts });
  const current = await client.request<Input>("GET", "/v1/lanes/uptime/goal");
  const detail = await client.request<{ goal: Input }>("GET", "/v1/lanes/uptime/detail");
  for (const read of [current, detail.goal]) assert.deepEqual(read.measuredMetric, goal.measuredMetric);
});

test("rollup-backed API spend carries the pause setting and recorded time", async (t) => {
  const times = spendObservationFixture;
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse(times.now) });
  const previous = process.env["OSTROM_SPEND_ROLLUP_PAUSED"];
  t.after(() => {
    if (previous === undefined) delete process.env["OSTROM_SPEND_ROLLUP_PAUSED"];
    else process.env["OSTROM_SPEND_ROLLUP_PAUSED"] = previous;
  });
  for (const paused of [true, false]) {
    if (paused) delete process.env["OSTROM_SPEND_ROLLUP_PAUSED"];
    else process.env["OSTROM_SPEND_ROLLUP_PAUSED"] = "0";
    const { store, client } = await fixture(t, () => times.now);
    seedSpendObservation(store, "unequal");
    for (const [route, observedAt] of [
      ["dashboard", times.daily], ["health/summary", times.monthly], ["factory", times.range],
      ["analytics/summary", times.range], ["lanes/release-engineering/detail", times.lane],
      ["spend/summary?period=monthly&rollupOnly=true", times.monthly],
      ["spend/summary?period=daily&rollupOnly=true", times.daily],
    ] as const) {
      type Status = { rollupPaused: boolean; observedAt: string };
      const response = await client.request<Status & { spend?: Status }>("GET", `/v1/${route}`);
      const spend = response.spend ?? response;
      assert.equal(spend.rollupPaused, paused, route);
      assert.equal(spend.observedAt, observedAt, route);
    }
    const dashboard = await client.request<{ spend: { asOf: string; windows: DashboardSpendWindow[] } }>("GET", "/v1/dashboard");
    assert.equal(dashboard.spend.asOf, times.ingest);
    assert.equal(dashboard.spend.windows.find(({ key }) => key === "today")?.usdEst, 52.65);
    const factory = await client.request<FactoryRangeMetrics>("GET", "/v1/factory?range=7d&tz=Asia%2FShanghai");
    assert.equal(factory.spendTimeZone, "UTC");
    assert.equal(factory.spend.pricedUsd, 52.65);
    assert.equal(factory.spend.observedAt, times.range);
    assert.equal(factory.spend.todayObservedAt, times.today);
    assert.equal(factory.todayPricedUsd, 52.65);
    const empty = await client.request<FactoryRangeMetrics>("GET", "/v1/factory?from=2026-12-01&to=2026-12-02");
    assert.equal(empty.spend.pricedUsd, null);
    assert.equal(empty.spend.observedAt, null);
    assert.equal(empty.spend.todayObservedAt, times.today);
    const monthly = await client.request<SpendRollup>("GET", "/v1/spend/summary?period=monthly&rollupOnly=true");
    assert.equal(monthly.preferredUsd, 0);
    const lane = await client.request<ReturnType<typeof readLaneDetail>>("GET", "/v1/lanes/release-engineering/detail");
    assert.equal(lane.spend.preferredUsd, 17);
  }
});

test("missing rollup sources cannot borrow a live Semon observation or amount", async (t) => {
  const times = spendObservationFixture;
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse(times.now) });
  const { store, client } = await fixture(t, () => times.now);
  seedSpendObservation(store, "missing");
  const dashboard = await client.request<{ spend: { observedAt?: string; asOf: string; windows: DashboardSpendWindow[]; planSpend: null } }>("GET", "/v1/dashboard");
  assert.equal(Object.hasOwn(dashboard.spend, "observedAt"), false);
  assert.equal(dashboard.spend.asOf, times.ingest);
  assert(dashboard.spend.windows.every(({ usdEst }) => usdEst === null));
  assert.equal(dashboard.spend.planSpend, null);
  const factory = await client.request<FactoryRangeMetrics>("GET", "/v1/factory");
  assert.equal(factory.todayPricedUsd, null);
  assert.equal(factory.spend.pricedUsd, null);
  assert.equal(factory.spend.observedAt, null);
  assert.equal(factory.spend.todayObservedAt, null);
  assert.equal(factory.spend.missingReason, "Unavailable");
  const analytics = await client.request<AnalyticsSummaryResponse>("GET", "/v1/analytics/summary");
  assert.equal(analytics.cost.digest, null);
  assert.equal(analytics.spend.observedAt, null);
  for (const period of ["daily", "weekly", "monthly"]) {
    const spend = await client.request<SpendRollup & { status: string }>("GET", `/v1/spend/summary?period=${period}&rollupOnly=true`);
    assert.equal(spend.status, "unavailable");
    assert.equal(Object.hasOwn(spend, "observedAt"), false);
    assert.equal(spend.preferredUsd, null);
  }
  const lane = await client.request<ReturnType<typeof readLaneDetail>>("GET", "/v1/lanes/release-engineering/detail");
  assert.equal(lane.spend.status, "unavailable");
  assert.equal(Object.hasOwn(lane.spend, "observedAt"), false);
  assert.equal(lane.spend.preferredUsd, null);
});
