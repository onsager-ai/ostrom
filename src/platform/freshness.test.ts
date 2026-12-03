import assert from "node:assert/strict";
import test from "node:test";
import { adoptionFreshness, isOlderThan2h, readSourceFreshness, semonSourceFreshness, STALE_THRESHOLD_MS, ADOPTION_STALE_THRESHOLD_MS } from "./freshness.ts";
import { semonDigestCost } from "./spend-digest-cost.fixture.ts";
import { PlatformStore } from "./store.ts";
import { publicationEvent } from "./adoption.fixture.ts";

test("the stale threshold is strict at two hours and unknown timestamps are stale", () => {
  const now = "2026-12-02T12:00:00.000Z";
  assert.equal(STALE_THRESHOLD_MS, 7_200_000);
  assert.equal(isOlderThan2h("2026-12-02T10:00:00.000Z", now), false);
  assert.equal(isOlderThan2h("2026-12-02T09:59:59.000Z", now), true);
  assert.equal(isOlderThan2h(null, now), true);
  assert.equal(isOlderThan2h("invalid timestamp", now), true);
});

test("daily adoption stays fresh for 26 hours and becomes stale after that grace period", () => {
  const now = "2026-12-02T12:00:00.000Z";
  const adoption = { observedAt: now, products: [], publishedPosts: { profiles: [], posts: [] }, pageViews: [], publications: [] } as const;
  assert.equal(ADOPTION_STALE_THRESHOLD_MS, 26 * 60 * 60 * 1000);
  assert.equal(adoptionFreshness({ ...adoption, publications: [publicationEvent({ capturedAt: "2026-12-02T07:00:00.000Z" })] }, now).status, "fresh");
  assert.equal(adoptionFreshness({ ...adoption, publications: [publicationEvent({ capturedAt: "2026-12-01T09:59:59.000Z" })] }, now).status, "stale");
});

test("host freshness uses the latest successful reconcile or event, including when the host has an error", (t) => {
  const now = "2026-12-02T12:00:00.000Z";
  const store = PlatformStore.open(":memory:", { now: () => now });
  t.after(() => store.close());
  const host = { hostId: "alpha", label: "Host alpha", mcpUrl: "http://127.0.0.1/mcp", originNamespace: null,
    connectionState: "connected" } as const;
  const saved = store.upsertT3HostState(host);
  assert.equal(saved.updatedAt, now);
  const readHost = () => readSourceFreshness(store, now).find(({ key }) => key === "t3:alpha");
  assert.deepEqual(readHost(), {
    key: "t3:alpha", source: "T3 · Host alpha", group: "t3", lastSuccessAt: null, stale: true, error: null, status: "missing", cause: null,
  });

  const lastEventAt = "2026-12-02T11:45:00.000Z";
  store.upsertT3HostState({ ...host, lastReconciledAt: "2026-12-02T11:40:00.000Z", lastEventAt });
  assert.equal(readHost()?.lastSuccessAt, lastEventAt);
  assert.equal(readHost()?.stale, false);
  store.upsertT3HostState({ ...host, lastError: "Fixture transport failure" });
  assert.equal(readHost()?.lastSuccessAt, lastEventAt);
  assert.equal(readHost()?.error, "Fixture transport failure");
  assert.equal(readHost()?.stale, true);
  store.upsertT3HostState({ ...host, connectionState: "disconnected", lastError: null });
  assert.equal(readHost()?.lastSuccessAt, lastEventAt);
  assert.equal(readHost()?.error, "disconnected");
  assert.equal(readHost()?.stale, true);
});

test("failed GitHub polls leave freshness at the latest successful check or merge sync", (t) => {
  const successfulAt = "2026-12-02T11:00:00.000Z";
  let now = successfulAt;
  const store = PlatformStore.open(":memory:", { now: () => now });
  t.after(() => store.close());
  const repo = "example/repo";
  const check = { headSha: null, isDraft: false, totalChecks: 0, failedChecks: 0 };
  store.recordGitHubPrCheck(repo, 1, { ...check, rollupState: "success" });
  now = "2026-12-02T11:15:00.000Z";
  store.recordGitHubPrCheck(repo, 2, { ...check, rollupState: "error" });
  const readGitHub = () => readSourceFreshness(store, now).find(({ key }) => key === "github:prs");
  assert.deepEqual(readGitHub(), {
    key: "github:prs", source: "GitHub PRs", group: "github", lastSuccessAt: successfulAt,
    stale: true, error: "1 GitHub PR check unavailable", status: "error", cause: "1 GitHub PR check unavailable",
  });

  now = "2026-12-02T11:30:00.000Z";
  store.recordGitHubPrCheck(repo, 1, { ...check, rollupState: "error" });
  assert.equal(readGitHub()?.lastSuccessAt, null);
  assert.equal(readGitHub()?.error, "2 GitHub PR checks unavailable");

  const mergeSyncAt = "2026-12-02T11:45:00.000Z";
  now = mergeSyncAt;
  store.upsertGitHubMergedPrs([{ repository: repo, number: 3, mergedAt: successfulAt }]);
  now = "2026-12-02T12:00:00.000Z";
  store.recordGitHubPrCheck(repo, 2, { ...check, rollupState: "error" });
  assert.equal(readGitHub()?.lastSuccessAt, mergeSyncAt);
  assert.equal(readGitHub()?.stale, true);
});

test("source freshness deduplicates keys and uses the latest observed Semon spend rollup", (t) => {
  const now = "2026-12-02T12:00:00.000Z";
  const store = PlatformStore.open(":memory:", { now: () => now });
  t.after(() => store.close());
  const digest = semonDigestCost();
  store.recordSemonDigestCost({ ...digest, freshness: { ...digest.freshness, sources: {
    claude: { last_ingest_utc: now, age_minutes: 0, status: "fresh", cause: null },
    rollup: { last_ingest_utc: null, age_minutes: null, status: "missing", cause: "Fixture missing data" },
  } } });
  const rollupAt = "2026-12-02T11:59:00.000Z";
  store.upsertSpendRollup({
    scopeKind: "team", scopeId: null, period: "daily", source: "semon", since: "2026-12-02T00:00:00.000Z", until: now,
    sessionCount: 1, unpricedCount: 0, incompleteCount: 0, usdEst: 1, sourceReportedUsd: null, billedUsd: null,
    coverage: null, snapshotId: null, asOf: null, observedAt: rollupAt,
  });
  const result = readSourceFreshness(store, now);
  assert.equal(new Set(result.map(({ key }) => key)).size, result.length);
  assert.deepEqual(result.filter(({ key }) => key === "semon:rollup"), [{
    key: "semon:rollup", source: "Semon · Spend rollup", group: "semon", lastSuccessAt: rollupAt, stale: false, error: null, status: "fresh", cause: null,
  }]);
  assert.equal(result.find(({ key }) => key === "semon:claude")?.lastSuccessAt, now);
});

test("coverage unknown and quiet provider ingest stay out of stale alerts", () => {
  const now = "2026-12-02T12:00:00.000Z";
  const last_ingest_utc = "2026-12-01T23:00:00Z";
  const digest = semonDigestCost();
  const entries = semonSourceFreshness({ ...digest, freshness: { ...digest.freshness, sources: {
    claude: { last_ingest_utc, age_minutes: 780, status: "stale", cause: null },
    kiro: { last_ingest_utc, age_minutes: 780, status: "stale", cause: "Fixture route unverified" },
    fixture: { last_ingest_utc: null, age_minutes: null, status: "coverage_unknown", cause: "Fixture coverage unverified" },
    codex: { last_ingest_utc, age_minutes: 780, status: "quiet", cause: "Fixture idle provider" },
    antigravity: { last_ingest_utc, age_minutes: 780, status: "stale", cause: "Fixture collector lag" },
  } } }, now);
  assert.deepEqual(entries.map(({ status, stale, cause }) => [status, stale, cause]), [
    ["coverage_unknown", false, "Coverage unknown — awaiting Semon host/route log verification"],
    ["coverage_unknown", false, "Fixture route unverified"],
    ["coverage_unknown", false, "Fixture coverage unverified"],
    ["quiet", false, "Fixture idle provider"],
    ["stale", true, "Fixture collector lag"],
  ]);
  assert.equal(entries[0]?.lastSuccessAt, "2026-12-01T23:00:00.000Z");
});
