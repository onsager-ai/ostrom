import assert from "node:assert/strict";
import { test } from "node:test";

import { liveDigestCostLines } from "./digest-cost-lines.ts";
import { legacySemonRollupFixture, legacySemonSpendV2Fixture, semonFixtureTime, semonSpendV2Fixture } from "./semon-api.fixture.ts";
import { parseSemonSpendV2, type SemonSpendV2 } from "./semon-api.ts";
import {
  addCacheUnknownCost, aggregateLaneSpend, cacheUnknownBand, createScopeLaneMapper, emptyCacheUnknownCost, knownCachePointUsd,
  sumUsdRange, type ScopeLaneMapper,
} from "./semon-spend-attribution.ts";
import { liveAnalyticsSpendDigest, liveDashboardSpend, liveSpendReader } from "./semon-spend-view.ts";
import { PlatformStore } from "./store.ts";

type Scope = Parameters<ScopeLaneMapper>[0];
const facts = (overrides: Partial<Scope> = {}): Scope => ({
  host: null, workspace: null, repo: null, thread_id: null, ...overrides,
});
const owner = (ownerHost: string, ownerThreadId: string) => ({ ownerHost, ownerThreadId, ownerEnvId: "env" });

test("spend attribution prefers a root or registered thread, then workspace, then owning repository", (t) => {
  const store = PlatformStore.open(":memory:");
  t.after(() => store.close());
  const ostrom = store.createLane({ slug: "ostrom", name: "Ostrom", ...owner("BUILD-A", "root"),
    repositories: ["onsager-ai/ostrom", "onsager-ai/shared"], projectPaths: ["/work"] });
  store.createLane({ slug: "coase", name: "Coase", ...owner("build-b", "root"),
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

test("live lane spend sums scopes, preserves unassigned spend, and records zero for quiet lanes", (t) => {
  const store = PlatformStore.open(":memory:");
  t.after(() => store.close());
  const alpha = store.createLane({ slug: "Alpha", name: "Alpha", ...owner("build-a", "alpha-root"), repositories: ["org/alpha"] });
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
  report.window.by_scope = report.by_scope.map((scope) => ({ ...scope, exact_usd: scope.exact_usd * 2, prior_exact_usd: 0 }));
  report.window.current.exact_usd = 24;
  for (const [rows, total] of [[report.by_scope, report.totals.today], [report.window.by_scope, report.window.current]] as const) {
    const byLane = aggregateLaneSpend(rows, attribution.mapScopeToLane);
    assert.deepEqual([...byLane.keys()], ["Alpha", "beta", "unassigned"]);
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
    { lane: "Alpha", todayUsd: 4, prev7dDailyAvgUsd: 3 },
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
  assert.deepEqual(liveAnalyticsSpendDigest(report, mapScopeToLane).byLane.map(({ lane }) => lane), ["beta", "alpha", "gamma", "unassigned"]);
});

const pricedBand = { cache_unknown_usd_range: [1, 3] as [number, number], cache_unknown_tokens: 100, cache_unknown_steps: 3 };
const unratedBand = { cache_unknown_usd_range: null, cache_unknown_tokens: 200, cache_unknown_steps: 2 };

test("lane attribution sums cache-unknown usage separately from exact and estimated spend", () => {
  assert.equal(sumUsdRange(null, null), null);
  assert.deepEqual(sumUsdRange(null, [1, 3]), [1, 3]);
  assert.deepEqual(sumUsdRange([1, 3], null), [1, 3]);
  assert.deepEqual(sumUsdRange([1, 3], [2, 7]), [3, 10]);

  const sample = parseSemonSpendV2(semonSpendV2Fixture()).by_scope[0]!;
  const known = { ...sample, repo: "mixed" };
  const unknown = { ...known, exact_usd: 0, usd_est: null, prev_7d_daily_avg_usd: null };
  const rows = [
    known,
    { ...unknown, ...pricedBand },
    { ...unknown, ...pricedBand, cache_unknown_usd_range: [2, 7] as [number, number] },
    { ...unknown, ...unratedBand },
    { ...unknown, ...pricedBand, repo: "band-only" },
  ];
  const totals = aggregateLaneSpend(rows, ({ repo }) => repo!);
  assert.deepEqual(totals.get("mixed"), {
    lane: "mixed", exact_usd: 4, total_tokens: 40, priced_steps: 12, unpriced_steps: 0,
    usd_est: 4, prev_7d_daily_avg_usd: 2,
    cache_unknown_usd_range: [3, 10], cache_unknown_tokens: 400, cache_unknown_steps: 8,
  });
  assert.equal(totals.get("band-only")?.usd_est, null);
  assert.equal(totals.get("band-only")?.exact_usd, 0);
  assert.deepEqual(totals.get("band-only")?.cache_unknown_usd_range, [1, 3]);
});

test("modern spend rows never use the legacy range even with partial cache-unknown fields", () => {
  const row = { ...unratedBand, cache_unknown_tokens: 0, cache_unknown_steps: 0, usd_range: [1, 2] as [number, number], usd_est: 5 };
  assert.equal(cacheUnknownBand(row), null);
  assert.equal(knownCachePointUsd(row), 5);
  const unpriced = { ...row, cache_unknown_tokens: 500, cache_unknown_steps: 2, usd_est: null };
  assert.deepEqual(cacheUnknownBand(unpriced), { usdRange: null, tokens: 500, steps: 2 });
  for (const range of [null, undefined]) {
    const total = { ...emptyCacheUnknownCost };
    addCacheUnknownCost(total, { ...unpriced, cache_unknown_usd_range: range });
    assert.deepEqual(cacheUnknownBand(total), { usdRange: null, tokens: 500, steps: 2 });
  }
  assert.deepEqual(cacheUnknownBand({ ...unpriced, cache_unknown_tokens: undefined }), { usdRange: null, tokens: null, steps: 2 });
});

test("legacy lane attribution excludes range midpoints and preserves absent counters", () => {
  const [ranged] = parseSemonSpendV2(legacySemonSpendV2Fixture()).by_scope;
  const known = { ...ranged!, usd_est: 1, usd_range: null };
  const current = parseSemonSpendV2(semonSpendV2Fixture()).by_scope[0]!;
  const totals = aggregateLaneSpend([
    { ...ranged!, repo: "legacy" },
    { ...ranged!, repo: "legacy-mixed" }, { ...known, repo: "legacy-mixed" },
    { ...current, ...pricedBand, repo: "current-mixed" },
  ], ({ repo }) => repo!);
  const legacyBand = { usdRange: [0.22, 4.02], tokens: null, steps: null };
  assert.equal(totals.get("legacy")?.usd_est, null);
  assert.deepEqual(cacheUnknownBand(totals.get("legacy")), legacyBand);
  assert.equal(totals.get("legacy-mixed")?.usd_est, 1);
  assert.deepEqual(cacheUnknownBand(totals.get("legacy-mixed")), legacyBand);
  assert.equal(totals.get("current-mixed")?.usd_est, 4);
  assert.deepEqual(cacheUnknownBand(totals.get("current-mixed")), { usdRange: [1, 3], tokens: 100, steps: 3 });
});

test("legacy spend uses the Today digest range and ranks range-only breakdowns by total tokens", () => {
  const report = parseSemonSpendV2(legacySemonSpendV2Fixture());
  const todayBand = { usdRange: [0.22, 4.02], tokens: 12_000, steps: null };
  const [scope] = report.by_scope;
  const [model] = report.by_harness_model;
  const [route] = report.by_route;
  report.by_scope = [{ ...scope!, repo: "alpha", total_tokens: 1 }, { ...scope!, repo: "zeta" }];
  report.by_harness_model = [{ ...model!, model: "alpha", total_tokens: 1 }, { ...model!, model: "zeta" }];
  report.by_route = [{ ...route!, route: "alpha", tokens: 1 }, { ...route!, route: "zeta" }];
  const digest = () => liveAnalyticsSpendDigest(report, ({ repo }) => repo!);
  const { byLane, byModel, byRoute, cacheUnknownBand: band } = digest();
  assert.deepEqual(band?.today, todayBand);
  assert.equal(byLane[0]?.lane, "zeta");
  assert.equal(byModel[0]?.model, "zeta");
  assert.equal(byRoute[0]?.route, "zeta");
  for (const row of [...byLane, ...byModel, ...byRoute]) {
    assert.equal(row.todayUsd, null);
    assert.deepEqual(row.cacheUnknownUsdRange, todayBand.usdRange);
    assert.equal(row.cacheUnknownTokens, null);
    assert.equal(row.cacheUnknownSteps, null);
  }
  const dashboard = liveDashboardSpend({ today: report, "7d": null, "30d": null }, new Date(semonFixtureTime));
  assert.deepEqual(dashboard.windows.find(({ key }) => key === "today")?.cacheUnknownBand, todayBand);
  Object.assign(report.digest.kiro_range, { today_tokens: 0, today_usd_range: [0, 0] });
  assert.deepEqual(digest().cacheUnknownBand?.today, { usdRange: null, tokens: 0, steps: null });
  Object.assign(report.digest.kiro_range, { today_tokens: 12_000, today_usd_range: todayBand.usdRange });
  Object.assign(report.totals.today, { cache_unknown_usd_range: null, cache_unknown_tokens: 0, cache_unknown_steps: 0 });
  assert.deepEqual(digest().cacheUnknownBand?.today, { usdRange: null, tokens: 0, steps: 0 });
});

test("live digest reports rated and unpriced bands and ranks drivers by estimate, band, then usage", () => {
  const report = parseSemonSpendV2(semonSpendV2Fixture());
  Object.assign(report.totals.today, pricedBand);
  Object.assign(report.digest.kiro_range, { prev_7d_daily_tokens: 60, prev_7d_daily_usd_range: [0.5, 2] });
  const [scope] = report.by_scope;
  const [model] = report.by_harness_model;
  const [route] = report.by_route;
  const [driver] = report.by_scope_model;
  report.by_scope = [
    { ...scope!, ...pricedBand, repo: "mixed" },
    { ...scope!, ...pricedBand, repo: "rated", usd_est: null },
    { ...scope!, ...unratedBand, repo: "unrated", usd_est: null },
  ];
  report.by_harness_model = [
    { ...model!, ...pricedBand, model: "mixed" },
    { ...model!, ...pricedBand, model: "rated", usd_est: null },
    { ...model!, ...unratedBand, model: "unrated", usd_est: null },
  ];
  report.by_route = [
    { ...route!, ...pricedBand, route: "mixed" },
    { ...route!, ...pricedBand, route: "rated", usd_est: null },
    { ...route!, ...unratedBand, route: "unrated", usd_est: null },
  ];
  const rated = { ...driver!, ...pricedBand, repo: "rated", usd_est: null };
  report.by_scope_model = [
    { ...driver!, ...unratedBand, repo: "unrated", usd_est: null, total_tokens: 300 },
    rated,
    { ...rated, repo: "lower", total_tokens: 200 },
    { ...driver!, ...pricedBand, repo: "mixed" },
    { ...rated, total_tokens: 6 },
  ];
  const bundle = { today: report, "7d": report, "30d": null };
  const lines = () => liveDigestCostLines(bundle, 0, String, ({ repo }) => repo!);
  assert.match(lines().join("\n"), /\*\*Cache-unknown cost band\*\* · Today \$1–\$3 \(100 tokens, 3 steps\) · prev 7d \$0\.5–\$2\/day · excluded from metered totals and EOD ratio/);
  const usage = lines().find((line) => line.includes("Tokens & estimated USD"))!;
  for (const label of ["Lanes (", "Harness/model (codex / "]) {
    const text = usage.split(label)[1]!.split(" · generated")[0]!;
    assert.match(text, /^mixed 10 tokens, \$4 vs \$2\/day · cache-unknown \$1–\$3/);
    assert.match(text, /rated 10 tokens, cache-unknown \$1–\$3.*unrated 10 tokens, cache-unknown unpriced \(200 tokens\)/);
  }
  assert.match(lines().find((line) => line.includes("By route and access"))!,
    /mixed \/ api \$4 · cache-unknown \$1–\$3 · rated \/ api cache-unknown \$1–\$3 · unrated \/ api cache-unknown unpriced \(200 tokens\)/);
  assert.match(lines().find((line) => line.includes("Top 3 cost drivers"))!,
    /mixed \/ codex \/ example-model · \$4 · cache-unknown \$1–\$3 \/ rated \/ codex \/ example-model · cache-unknown \$2–\$6 \/ lower \/ codex \/ example-model · cache-unknown \$1–\$3/);
  Object.assign(report.totals.today, unratedBand);
  report.digest.kiro_range.prev_7d_daily_usd_range = null;
  assert.match(lines().join("\n"), /Today unpriced \(200 tokens, 2 steps\) · prev 7d unpriced/);
  Object.assign(report.totals.today, { cache_unknown_tokens: 0, cache_unknown_steps: 4 });
  assert.match(lines().join("\n"), /Today unpriced \(4 steps\)/);
  report.digest.kiro_range.prev_7d_daily_tokens = 0;
  assert.doesNotMatch(lines().find((line) => line.includes("Cache-unknown cost band"))!, /prev 7d/);
});

test("dashboard rollup windows carry their own cache-unknown band without changing estimates", () => {
  const report = parseSemonSpendV2(semonSpendV2Fixture());
  const weekly = parseSemonSpendV2(semonSpendV2Fixture());
  Object.assign(report.totals.today, pricedBand);
  Object.assign(weekly.totals["7d"], unratedBand);
  report.buckets.daily_90d.push({ ...report.buckets.daily_90d[0]!, bucket: "2026-12-03",
    ...pricedBand, cache_unknown_tokens: 50 });
  const { windows } = liveDashboardSpend({ today: report, "7d": weekly, "30d": report }, new Date(semonFixtureTime));
  assert.deepEqual(windows.map(({ key, usdEst, cacheUnknownBand }) => [key, usdEst, cacheUnknownBand]), [
    ["yesterday", 12, { usdRange: [1, 3], tokens: 50, steps: 3 }],
    ["7d", 47, { usdRange: null, tokens: 200, steps: 2 }],
    ["30d", 129, null],
    ["today", 3, { usdRange: [1, 3], tokens: 100, steps: 3 }],
  ]);
});

test("analytics digest carries cache-unknown bands and follows point, upper endpoint, token and lexical order", () => {
  const report = parseSemonSpendV2(semonSpendV2Fixture());
  const digest = () => liveAnalyticsSpendDigest(report, ({ repo }) => repo!);
  assert.equal(digest().cacheUnknownBand, null);
  Object.assign(report.totals.today, pricedBand);
  Object.assign(report.totals["7d"], { ...unratedBand, cache_unknown_tokens: 0 });
  assert.deepEqual(digest().cacheUnknownBand, {
    today: { usdRange: [1, 3], tokens: 100, steps: 3 },
    prev7dDailyUsdRange: null, prev7dDailyTokens: 0,
    last7d: { usdRange: null, tokens: 0, steps: 2 },
  });
  report.digest.kiro_range.prev_7d_daily_tokens = 5.5;
  report.digest.kiro_range.prev_7d_daily_usd_range = [0.1, 0.7];
  assert.deepEqual(digest().cacheUnknownBand?.prev7dDailyUsdRange, [0.1, 0.7]);

  const [scope] = report.by_scope;
  const [model] = report.by_harness_model;
  const [route] = report.by_route;
  const drivers = [
    { name: "unrated", usd_est: null, ...unratedBand },
    { name: "priced", usd_est: 0, ...pricedBand },
    { name: "zeta", usd_est: null, ...pricedBand },
    { name: "high", usd_est: null, ...pricedBand, cache_unknown_usd_range: [1, 4] as [number, number], cache_unknown_tokens: 1 },
    { name: "alpha", usd_est: null, ...pricedBand },
    { name: "fewer", usd_est: null, ...pricedBand, cache_unknown_tokens: 99 },
  ];
  report.by_scope = drivers.map(({ name, ...row }) => ({ ...scope!, repo: name, ...row }));
  report.by_harness_model = drivers.map(({ name, ...row }) => ({ ...model!, model: name, ...row }));
  report.by_route = drivers.map(({ name, ...row }) => ({ ...route!, route: name, ...row }));
  const { byLane, byModel, byRoute } = digest();
  const order = ["priced", "high", "alpha", "zeta", "fewer", "unrated"];
  assert.deepEqual(byLane.map(({ lane }) => lane), order);
  assert.deepEqual(byModel.map(({ model }) => model), order);
  assert.deepEqual(byRoute.map(({ route }) => route), order);
  for (const entries of [byLane, byModel, byRoute]) {
    const { todayUsd, cacheUnknownUsdRange, cacheUnknownTokens, cacheUnknownSteps } = entries[0]!;
    assert.deepEqual({ todayUsd, cacheUnknownUsdRange, cacheUnknownTokens, cacheUnknownSteps },
      { todayUsd: 0, cacheUnknownUsdRange: [1, 3], cacheUnknownTokens: 100, cacheUnknownSteps: 3 });
  }
});

test("legacy window estimates subtract their own midpoint and retain known-cache proxy spend", () => {
  const report = (range: string, combinedUsd?: number) => parseSemonSpendV2(legacySemonRollupFixture(semonFixtureTime, range, combinedUsd));
  const today = report("today");
  const weekly = report("7d", 4.1215);
  const monthly = report("30d");
  const spend = () => liveDashboardSpend({ today, "7d": weekly, "30d": monthly }, new Date(semonFixtureTime));
  const band = { usdRange: [0.22, 4.02], tokens: 12_000, steps: null };
  assert.deepEqual(spend().windows.map(({ key, usdEst, cacheUnknownBand }) => [key, usdEst, cacheUnknownBand]), [
    ["yesterday", 1.5015, { ...band, tokens: null }],
    ["7d", 2.0015, band],
    ["30d", 1.5015, band],
    ["today", 1.5015, band],
  ]);
  weekly.window.range = "30d";
  assert.deepEqual(spend().windows.filter(({ key }) => key === "7d").map(({ usdEst, cacheUnknownBand }) => [usdEst, cacheUnknownBand]),
    [[1.5015, null]]);
  today.by_harness_model = [];
  assert.equal(spend().windows.find(({ key }) => key === "today")?.usdEst, 1.5015);
});

test("Today cache-unknown summary preserves each omitted or measured counter", () => {
  const report = parseSemonSpendV2(semonSpendV2Fixture());
  report.digest.kiro_range.prev_7d_daily_tokens = 10;
  for (const [tokens, steps, label] of [
    [undefined, undefined, "unavailable"], [0, undefined, "none"], [undefined, 0, "none"], [0, 0, "none"],
  ] as const) {
    Object.assign(report.totals.today, { cache_unknown_usd_range: null, cache_unknown_tokens: tokens, cache_unknown_steps: steps });
    const digest = liveAnalyticsSpendDigest(report, () => "example");
    assert.deepEqual(digest.cacheUnknownBand?.today, { usdRange: null, tokens: tokens ?? null, steps: steps ?? null });
    const lines = liveDigestCostLines({ today: report, "7d": null, "30d": null }, 0, String, () => "example");
    assert.ok(lines.find((line) => line.includes(`Today ${label} · prev 7d`)));
  }
});
