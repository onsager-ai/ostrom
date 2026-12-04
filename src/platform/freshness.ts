import { normalizeUtcTimestamp, type SemonDigestCost } from "./spend-digest-cost.ts";
import { parseSemonAnalytics, semonSources, type SemonCompleteness } from "./semon-api.ts";
import type { PlatformStore } from "./store.ts";
import type { AdoptionSummary, FactoryRangeMetrics } from "./types.ts";

export const STALE_THRESHOLD_MS = 2 * 60 * 60 * 1000;
export const ADOPTION_STALE_THRESHOLD_MS = 26 * 60 * 60 * 1000;
const goalStaleThresholdMs = 24 * 60 * 60 * 1000;

export type SourceFreshness = {
  key: string;
  source: string;
  group: "t3" | "semon" | "github" | "goals" | "adoption" | "interactions";
  lastSuccessAt: string | null;
  status: "fresh" | "stale" | "error" | "coverage_unknown" | "quiet" | "missing";
  cause: string | null;
  stale: boolean;
  error: string | null;
};

function maxValidIso(values: readonly (string | null)[]): string | null {
  let latest = -Infinity;
  for (const value of values) {
    if (value === null) continue;
    const timestamp = Date.parse(value);
    if (timestamp > latest) latest = timestamp;
  }
  return Number.isFinite(latest) ? new Date(latest).toISOString() : null;
}

export function isOlderThan2h(lastSuccessAt: string | null, now: Date | string): boolean {
  const timestamp = lastSuccessAt === null ? NaN : Date.parse(lastSuccessAt);
  return !Number.isFinite(timestamp) || new Date(now).getTime() - timestamp > STALE_THRESHOLD_MS;
}

function sourceFreshness(key: string, source: string, group: SourceFreshness["group"], lastSuccessAt: string | null,
  now: Date | string, error: string | null = null): SourceFreshness {
  const threshold = group === "adoption" ? ADOPTION_STALE_THRESHOLD_MS
    : group === "goals" ? goalStaleThresholdMs : STALE_THRESHOLD_MS;
  const status = error !== null ? "error" : lastSuccessAt === null ? "missing"
    : !Number.isFinite(Date.parse(lastSuccessAt)) || new Date(now).getTime() - Date.parse(lastSuccessAt) > threshold ? "stale" : "fresh";
  return { key, source, group, lastSuccessAt, status, cause: error, stale: status !== "fresh", error };
}

const semonLabels = new Map([
  ["claude", "Claude"], ["codex", "Codex"], ["antigravity", "Antigravity"], ["kiro", "Kiro"], ["t3", "T3"],
]);

export function semonSourceFreshness(digest: SemonDigestCost | null, now: Date | string): SourceFreshness[] {
  if (digest === null) return [];
  const { sources, antigravity_max_ts_utc, fact_step_max_ts_utc } = digest.freshness;
  if (sources === undefined) {
    return [
      sourceFreshness("semon:antigravity", "Semon · Antigravity", "semon", normalizeUtcTimestamp(antigravity_max_ts_utc), now),
      sourceFreshness("semon:spend-steps", "Semon · Spend steps", "semon", normalizeUtcTimestamp(fact_step_max_ts_utc), now),
    ];
  }
  return Object.entries(sources).map(([key, { last_ingest_utc, status: reported, cause }]) => {
    const entry = sourceFreshness(`semon:${key}`, `Semon · ${semonLabels.get(key) ?? key}`, "semon",
      normalizeUtcTimestamp(last_ingest_utc), now);
    // V1 observes warehouse ingest but cannot verify host and route coverage for these providers.
    const status = reported === "fresh" ? entry.status : reported;
    if (status === "coverage_unknown" || (status === "stale" && (key === "claude" || key === "kiro"))) {
      return { ...entry, status: "coverage_unknown", stale: false,
        cause: cause ?? "Coverage unknown — awaiting Semon host/route log verification" };
    }
    return { ...entry, status, cause, stale: status !== "fresh" && status !== "quiet" };
  });
}

export function readLiveSemonCompleteness(store: PlatformStore, digest: SemonDigestCost | null): SemonCompleteness | null {
  const snapshot = store.getSemonAnalyticsSnapshot("completeness");
  if (snapshot === null || (digest !== null && Date.parse(snapshot.generatedAt) <= Date.parse(digest.generated_at_utc))) return null;
  return parseSemonAnalytics("completeness", JSON.parse(snapshot.payloadJson));
}

export function liveSemonSpendIngestAt(report: SemonCompleteness | null): string | null {
  if (report === null) return null;
  return maxValidIso(semonSources.filter((key) => key !== "t3").map((key) => report.sources[key].last_ingest_utc));
}

function liveSemonSourceFreshness(report: SemonCompleteness, now: Date | string): SourceFreshness[] {
  const entries = semonSources.map((key): SourceFreshness => {
    const { last_ingest_utc, lag_minutes } = report.sources[key];
    const coverageUnverified = key === "claude" || key === "kiro";
    const silent = coverageUnverified && report.alerts[`${key}_silent_over_24h_with_t3_runs`];
    const entry = sourceFreshness(`semon:${key}`, `Semon · ${semonLabels.get(key)}`, "semon",
      last_ingest_utc === null ? null : new Date(last_ingest_utc).toISOString(), now,
      silent ? "Semon recorded T3 runs without provider ingest in the last 24 hours" : null);
    if (silent) return entry;
    const stale = entry.stale || (lag_minutes !== null && lag_minutes > STALE_THRESHOLD_MS / 60_000);
    if (stale && coverageUnverified) {
      return { ...entry, status: "coverage_unknown", stale: false,
        cause: "Coverage unknown — Semon reported no provider silence with T3 activity" };
    }
    return { ...entry, stale, status: entry.status === "fresh" && stale ? "stale" : entry.status };
  });
  if (report.alerts.unpriced_exceeds_5pct) {
    entries.push(sourceFreshness("semon:pricing", "Semon · Pricing", "semon", null, now, "More than 5% of Semon tokens were unpriced in the last 24 hours"));
  }
  return entries;
}

export function readSemonFreshness(store: PlatformStore, now: Date | string,
  report = store.latestSemonDigestCost(new Date(now).toISOString()), live = readLiveSemonCompleteness(store, report)): SourceFreshness[] {
  const entries = new Map((live === null ? semonSourceFreshness(report, now) : liveSemonSourceFreshness(live, now))
    .map((entry) => [entry.key, entry]));
  const rollupAt = store.latestSemonSpendRollupAt();
  if (rollupAt !== null) {
    const rollup = sourceFreshness("semon:rollup", "Semon · Spend rollup", "semon", rollupAt, now);
    entries.set(rollup.key, rollup);
  }
  return [...entries.values()];
}

export function adoptionFreshness(adoption: AdoptionSummary, now: Date | string): SourceFreshness {
  const { products, publishedPosts: { profiles, posts }, pageViews, publications } = adoption;
  const lastSuccessAt = maxValidIso([
    ...[...products, ...profiles, ...posts, ...pageViews].map(({ latest }) => latest.capturedAt),
    ...publications.map(({ capturedAt }) => capturedAt),
  ]);
  return sourceFreshness("adoption", "Adoption", "adoption", lastSuccessAt, now);
}

function hostFreshness(store: PlatformStore, now: Date | string): SourceFreshness[] {
  return store.listT3HostStates().map((host) => sourceFreshness(
    `t3:${host.hostId}`, `T3 · ${host.label || host.hostId}`, "t3", maxValidIso([host.lastReconciledAt, host.lastEventAt]), now,
    host.lastError ?? (host.connectionState === "connected" ? null : host.connectionState),
  ));
}

function githubFreshness(store: PlatformStore, now: Date | string): SourceFreshness {
  const { lastSuccessAt, failures } = store.readGitHubPrCheckFreshness();
  const at = maxValidIso([store.latestGitHubMergeSyncAt(), lastSuccessAt]);
  const error = failures === 0 ? null : `${failures} GitHub PR ${failures === 1 ? "check" : "checks"} unavailable`;
  return sourceFreshness("github:prs", "GitHub PRs", "github", at, now, error);
}

function interactionFreshness(store: PlatformStore, now: Date | string): SourceFreshness[] {
  return store.readOwnerInteractionSources().map(({ hostId, lastSyncedAt }) =>
    sourceFreshness(`interaction:${hostId}`, `Interactions · ${hostId}`, "interactions", lastSyncedAt, now));
}

export function readFactoryFreshness(store: PlatformStore, now: Date | string,
  source: FactoryRangeMetrics["ownerInteractionsPerUnit"]["source"]): SourceFreshness[] {
  return [
    ...(source === "native_t3" ? interactionFreshness(store, now) : hostFreshness(store, now)),
    githubFreshness(store, now),
  ];
}

export function readSourceFreshness(store: PlatformStore, now: Date | string, semon = readSemonFreshness(store, now)): SourceFreshness[] {
  const goalsAt = maxValidIso(store.listGoals().map(({ updatedAt }) => updatedAt));
  const entries = [...hostFreshness(store, now), ...semon, githubFreshness(store, now),
    sourceFreshness("goals", "Lane goals", "goals", goalsAt, now),
    adoptionFreshness(store.readAdoptionSummary(new Date(now).toISOString()), now), ...interactionFreshness(store, now)];
  return [...new Map(entries.map((entry) => [entry.key, entry])).values()];
}
