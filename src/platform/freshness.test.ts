import assert from "node:assert/strict";
import test from "node:test";
import { adoptionFreshness, isOlderThan2h, qualityAuditFreshness, readLiveSemonCheckpoints, readSemonFreshness, readSourceFreshness,
  semonSourceFreshness, semonStaleThresholdMs, STALE_THRESHOLD_MS, SEMON_STALE_THRESHOLD_MS, ADOPTION_STALE_THRESHOLD_MS } from "./freshness.ts";
import { parseSemonAnalytics, type SemonCheckpoints } from "./semon-api.ts";
import { semonCheckpointsFixture, semonCompletenessFixture, semonFixtureTime, semonSpendFixture } from "./semon-api.fixture.ts";
import { parseSemonDigestCost } from "./spend-digest-cost.ts";
import { semonDigestCost } from "./spend-digest-cost.fixture.ts";
import { PlatformStore } from "./store.ts";
import { publicationEvent } from "./adoption.fixture.ts";
import { datedAuditFixture } from "./quality-audits.fixture.ts";

test("quality freshness uses the newest readable audit and a strict seven-day threshold", () => {
  const latest = { ...datedAuditFixture, id: "latest", asOf: "2026-12-04 00:01 UTC" };
  const older = { ...datedAuditFixture, id: "older", asOf: "2026-12-03" };
  const invalid = { ...datedAuditFixture, id: "invalid", asOf: "2026-02-30" };
  const audits = { status: "observed" as const, audits: [latest, older, invalid] };
  const now = "2026-12-10T12:00:00Z";
  assert.deepEqual(qualityAuditFreshness(audits, now), {
    key: "quality:audits", source: "Quality audits", group: "quality", lastSuccessAt: "2026-12-04T00:01:00.000Z",
    status: "fresh", stale: false, error: null, cause: "Latest audit (latest) within 7d limit",
  });
  assert.equal(qualityAuditFreshness(audits, "2026-12-11T00:01:00.000Z").status, "fresh");
  const stale = qualityAuditFreshness(audits, "2026-12-11T00:01:00.001Z");
  assert.equal(stale.status, "stale");
  assert.equal(stale.stale, true);
  assert.equal(stale.cause, "Latest audit (latest) is 7d old (7d limit)");
  const missing = qualityAuditFreshness({ status: "observed", audits: [] }, now);
  assert.deepEqual(missing, {
    key: "quality:audits", source: "Quality audits", group: "quality", lastSuccessAt: null,
    status: "observed", stale: false, error: null, cause: "Quality audits file contains no audits",
  });
  const error = "Dated quality audit has unreadable asOf timestamp";
  assert.deepEqual(qualityAuditFreshness({ status: "observed", audits: [invalid] }, now), { ...missing, status: "error", stale: true, cause: error, error });
});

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
  const adoption = { observedAt: now, products: [], publishedPosts: { profiles: [], posts: [] }, pageViews: [], publications: [] };
  assert.equal(ADOPTION_STALE_THRESHOLD_MS, 26 * 60 * 60 * 1000);
  assert.equal(adoptionFreshness({ ...adoption, publications: [publicationEvent({ capturedAt: "2026-12-02T07:00:00.000Z" })] }, now).status, "fresh");
  const stale = adoptionFreshness({ ...adoption, publications: [publicationEvent({ capturedAt: "2026-12-01T09:59:59.000Z" })] }, now);
  assert.equal(stale.status, "stale");
  assert.equal(stale.cause, "Daily adoption snapshot is over 26 hours old — Ostrom investigating");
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
  const rollupAt = "2026-12-02T10:30:00.000Z";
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

  const later = "2026-12-02T12:31:00.000Z";
  const legacy = readSemonFreshness(store, later).find(({ key }) => key === "semon:rollup");
  assert.equal(legacy?.status, "stale");
  assert.equal(legacy?.cause, "Legacy spend rollup overdue (awaiting Semon v10 API cutover) — Ostrom investigating");

  const saveSpend = (generatedAt: string, fetchedAt: string) => {
    const report = semonSpendFixture(generatedAt);
    store.upsertSemonAnalyticsSnapshot({ endpoint: "spend", schemaVersion: report.schema, asiSnapshot: report.snapshot,
      generatedAt, fetchedAt, payloadJson: JSON.stringify(report) });
  };
  const spendEntries = (at: string) => readSemonFreshness(store, at, undefined, undefined, undefined, 30 * 60_000)
    .filter(({ key }) => key === "semon:rollup" || key === "semon:spend");
  saveSpend("2026-12-02T10:00:00.000Z", "2026-12-02T10:29:00.000Z");
  assert.equal(spendEntries(now)[0]?.key, "semon:rollup");
  saveSpend("2026-12-02T11:00:00.000Z", "2026-12-02T11:30:00.000Z");
  assert.deepEqual(spendEntries(now), [{
    key: "semon:spend", source: "Semon · Spend", group: "semon", lastSuccessAt: "2026-12-02T11:30:00.000Z",
    status: "fresh", stale: false, cause: null, error: null,
  }]);
  saveSpend("2026-12-02T11:45:00.000Z", "2026-12-02T11:44:00.000Z");
  assert.equal(spendEntries(later)[0]?.lastSuccessAt, "2026-12-02T11:45:00.000Z");
  assert.equal(spendEntries(later)[0]?.status, "stale");
  assert.equal(spendEntries(later)[0]?.cause, "No Semon spend API sync in the last 30 minutes — Ostrom investigating");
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

test("Semon freshness defaults to 30 minutes and accepts a whole-minute override", () => {
  assert.equal(SEMON_STALE_THRESHOLD_MS, 1_800_000);
  assert.equal(semonStaleThresholdMs({}), SEMON_STALE_THRESHOLD_MS);
  for (const value of ["", "0", "-1", "5.5", "1e2", "1441", "Infinity"]) {
    assert.equal(semonStaleThresholdMs({ OSTROM_SEMON_STALE_THRESHOLD_MINUTES: value }), SEMON_STALE_THRESHOLD_MS);
  }
  assert.equal(semonStaleThresholdMs({ OSTROM_SEMON_STALE_THRESHOLD_MINUTES: " 25 " }), 1_500_000);
});

test("live checkpoints must be newer than the digest", (t) => {
  const store = PlatformStore.open(":memory:");
  t.after(() => store.close());
  const report = semonCheckpointsFixture();
  assert.equal(readLiveSemonCheckpoints(store, null), null);
  store.upsertSemonAnalyticsSnapshot({ endpoint: "checkpoints", schemaVersion: report.schema, asiSnapshot: report.asiSnapshot,
    generatedAt: report.observedAt, fetchedAt: semonFixtureTime, payloadJson: JSON.stringify(report) });
  assert.deepEqual(readLiveSemonCheckpoints(store, null), report);
  const digest = (generated: string) => parseSemonDigestCost(semonDigestCost("2026-12-04", generated));
  assert.deepEqual(readLiveSemonCheckpoints(store, digest("2026-12-04T11:59:59Z")), report);
  for (const generated of [semonFixtureTime, "2026-12-04T12:01:00Z"]) {
    assert.equal(readLiveSemonCheckpoints(store, digest(generated)), null);
  }
});

test("checkpoints use the newest ingest and worst host status for each source", (t) => {
  const store = PlatformStore.open(":memory:");
  t.after(() => store.close());
  const report = parseSemonAnalytics("checkpoints", semonCheckpointsFixture());
  const ok = report.sources[0]!;
  const row = (source: string, fields: Partial<SemonCheckpoints["sources"][number]> = {}) => ({ ...ok, source, ...fields });
  report.sources.push(
    row("codex", { host: "workstation-b", status: "quiet", lastIngestedAt: "2026-12-04T11:59:50Z" }),
    row("codex", { host: "server-a", lastIngestedAt: "invalid" }),
    row("antigravity", { host: "server-a", status: "error", cause: "Writer unavailable" }),
    row("thermal", { status: "thermal_paused", cause: "Host temperature", pendingBacklog: 3 }),
    row("backlog", { pendingBacklog: 1, lastIngestedAt: "2026-12-04T11:52:00Z" }),
    row("lagging", { status: "lagging", lastIngestedAt: "2026-12-04T11:30:00Z" }),
    row("old-backlog", { pendingBacklog: 1, lastIngestedAt: "2026-12-04T11:29:59Z" }),
    row("receiver"), row("unknown"), row("idle", { lastIngestedAt: "2026-12-04T11:29:59Z" }),
  );
  report.alerts.missingHeartbeatSources.push("workstation-b/receiver");
  const read = (checkpoints = report) => new Map(readSemonFreshness(store, semonFixtureTime, null, null,
    checkpoints, SEMON_STALE_THRESHOLD_MS).map((entry) => [entry.key, entry]));
  const entries = read();
  assert.deepEqual(entries.get("semon:codex"), {
    key: "semon:codex", source: "Semon · Codex", group: "semon", lastSuccessAt: "2026-12-04T11:59:50.000Z",
    status: "fresh", stale: false, cause: null, error: null,
  });
  assert.equal(entries.get("semon:claude")?.status, "quiet");
  assert.equal(entries.get("semon:claude")?.stale, false);
  assert.equal(entries.get("semon:claude")?.lastSuccessAt, report.storeUpdatedAt);
  assert.equal(entries.get("semon:antigravity")?.status, "error");
  assert.equal(entries.get("semon:antigravity")?.error, "workstation-b: Publishing failed, server-a: Writer unavailable");
  assert.equal(entries.get("semon:antigravity")?.cause, entries.get("semon:antigravity")?.error);
  for (const key of ["backlog", "lagging"]) {
    const entry = entries.get(`semon:${key}`);
    assert.equal(entry?.status, "fresh");
    assert.equal(entry?.stale, false);
    assert.equal(entry?.cause, "Catching up on recent input");
  }
  for (const [key, cause] of [
    ["t3", "Missing Semon heartbeat: server-a/t3"], ["thermal", "workstation-a: Host temperature"],
    ["old-backlog", "workstation-a: Semon ingest has pending work"], ["receiver", "Missing Semon heartbeat: workstation-b/receiver"],
    ["heartbeats", "Missing Semon heartbeat: server-b/unknown"], ["idle", "No Semon ingest in the last 30 minutes"],
  ]) {
    const entry = entries.get(`semon:${key}`);
    assert.equal(entry?.status, "stale");
    assert.equal(entry?.stale, true);
    assert.equal(entry?.cause, cause);
    assert.equal(entry?.error, null);
  }
  assert.equal(entries.has("semon:unknown"), false);
  assert.equal(read({ ...report, storeUpdatedAt: null }).get("semon:claude")?.cause, "No Semon ingest in the last 30 minutes");

  const atThreshold = read({ ...report, observedAt: "2026-12-04T11:30:00Z" });
  assert.equal(atThreshold.get("semon:codex")?.status, "fresh");
  for (const observedAt of ["2026-12-04T11:29:59Z", "invalid"]) {
    const stale = read({ ...report, observedAt });
    assert.equal(stale.get("semon:antigravity")?.status, "stale");
    assert.equal(stale.get("semon:antigravity")?.error, null);
    assert.equal(stale.get("semon:codex")?.cause, "Semon checkpoints poll is older than 30 minutes");
  }
});

test("Semon preserves Kiro and pricing with checkpoints, and applies the override to live freshness", (t) => {
  const store = PlatformStore.open(":memory:");
  t.after(() => store.close());
  const checkpoints = parseSemonAnalytics("checkpoints", semonCheckpointsFixture("2026-12-04T11:40:00Z"));
  const completeness = parseSemonAnalytics("completeness", semonCompletenessFixture());
  completeness.alerts.unpriced_exceeds_5pct = true;
  completeness.alerts.kiro_silent_over_24h_with_t3_runs = true;
  completeness.sources.codex = { lag_minutes: 20, last_ingest_utc: checkpoints.observedAt };
  const override = semonStaleThresholdMs({ OSTROM_SEMON_STALE_THRESHOLD_MINUTES: "15" });
  const read = (report: SemonCheckpoints | null, thresholdMs: number) =>
    new Map(readSemonFreshness(store, semonFixtureTime, null, completeness, report, thresholdMs).map((entry) => [entry.key, entry]));
  const current = read(checkpoints, SEMON_STALE_THRESHOLD_MS);
  assert.equal(current.get("semon:codex")?.status, "fresh");
  assert.equal(current.get("semon:kiro")?.status, "error");
  assert.equal(current.get("semon:pricing")?.status, "error");
  assert.equal(read(checkpoints, override).get("semon:codex")?.status, "stale");
  assert.equal(read(null, override).get("semon:codex")?.status, "stale");
  assert.equal(read(null, SEMON_STALE_THRESHOLD_MS).get("semon:codex")?.status, "fresh");
  completeness.alerts.kiro_silent_over_24h_with_t3_runs = false;
  const kiro = read(checkpoints, SEMON_STALE_THRESHOLD_MS).get("semon:kiro");
  assert.equal(kiro?.status, "coverage_unknown");
  assert.equal(kiro?.stale, false);
  assert.equal(kiro?.cause, "No recent Kiro ingest; no silent-provider alert from Semon");

  const digest = semonDigestCost("2026-12-04", "2026-12-04T11:30:00Z");
  const withKiro = parseSemonDigestCost({ ...digest, freshness: { ...digest.freshness, sources: {
    kiro: { last_ingest_utc: null, age_minutes: null, status: "quiet", cause: "No Kiro activity" },
  } } });
  assert.equal(readSemonFreshness(store, semonFixtureTime, withKiro, null, checkpoints, override)
    .find(({ key }) => key === "semon:kiro")?.cause, "No Kiro activity");
});
