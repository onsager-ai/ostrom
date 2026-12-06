import { pausedRollupLabel, spendRollupPaused } from "./spend-rollup-status.ts";
import { normalizeUtcTimestamp, type SemonDigestCost } from "./spend-digest-cost.ts";
import { parseSemonAnalytics, semonSources, type SemonCheckpoints, type SemonCompleteness } from "./semon-api.ts";
import { parseQualityAuditAsOf, type QualityAuditObservation } from "./quality-audits.ts";
import type { PlatformStore } from "./store.ts";
import type { AdoptionSummary, FactoryRangeMetrics } from "./types.ts";

export const STALE_THRESHOLD_MS = 2 * 60 * 60 * 1000;
export const SEMON_STALE_THRESHOLD_MS = 30 * 60 * 1000;
export const ADOPTION_STALE_THRESHOLD_MS = 26 * 60 * 60 * 1000;
export const QUALITY_AUDIT_STALE_THRESHOLD_MS = 7 * 24 * 60 * 60 * 1000;
const goalStaleThresholdMs = 24 * 60 * 60 * 1000;

export function semonStaleThresholdMs(env = process.env): number {
  const raw = env["OSTROM_SEMON_STALE_THRESHOLD_MINUTES"]?.trim();
  const minutes = raw !== undefined && /^\d+$/.test(raw) ? Number(raw) : NaN;
  return minutes >= 1 && minutes <= 1440 ? minutes * 60_000 : SEMON_STALE_THRESHOLD_MS;
}

export type SourceFreshness = {
  key: string;
  source: string;
  group: "t3" | "semon" | "github" | "goals" | "adoption" | "interactions" | "quality";
  lastSuccessAt: string | null;
  status: "fresh" | "stale" | "error" | "coverage_unknown" | "quiet" | "missing" | "observed" | "unconfigured" | "unavailable";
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

function isOlderThan(lastSuccessAt: string | null, now: Date | string, thresholdMs: number): boolean {
  const timestamp = lastSuccessAt === null ? NaN : Date.parse(lastSuccessAt);
  return !Number.isFinite(timestamp) || new Date(now).getTime() - timestamp > thresholdMs;
}

export function isOlderThan2h(lastSuccessAt: string | null, now: Date | string): boolean {
  return isOlderThan(lastSuccessAt, now, STALE_THRESHOLD_MS);
}

function sourceFreshness(key: string, source: string, group: SourceFreshness["group"], lastSuccessAt: string | null,
  now: Date | string, error: string | null = null, thresholdMs = group === "adoption" ? ADOPTION_STALE_THRESHOLD_MS
    : group === "goals" ? goalStaleThresholdMs : STALE_THRESHOLD_MS): SourceFreshness {
  const status = error !== null ? "error" : lastSuccessAt === null ? "missing"
    : isOlderThan(lastSuccessAt, now, thresholdMs) ? "stale" : "fresh";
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

export function readLiveSemonCheckpoints(store: PlatformStore, digest: SemonDigestCost | null): SemonCheckpoints | null {
  const snapshot = store.getSemonAnalyticsSnapshot("checkpoints");
  if (snapshot === null || (digest !== null && Date.parse(snapshot.generatedAt) <= Date.parse(digest.generated_at_utc))) return null;
  return parseSemonAnalytics("checkpoints", JSON.parse(snapshot.payloadJson));
}

export function liveSemonSpendIngestAt(report: SemonCompleteness | null): string | null {
  if (report === null) return null;
  return maxValidIso(semonSources.filter((key) => key !== "t3").map((key) => report.sources[key].last_ingest_utc));
}

function liveSemonSourceFreshness(report: SemonCompleteness, now: Date | string, thresholdMs: number): SourceFreshness[] {
  const entries = semonSources.map((key): SourceFreshness => {
    const { last_ingest_utc, lag_minutes } = report.sources[key];
    const coverageUnverified = key === "claude" || key === "kiro";
    const silent = coverageUnverified && report.alerts[`${key}_silent_over_24h_with_t3_runs`];
    const entry = sourceFreshness(`semon:${key}`, `Semon · ${semonLabels.get(key)}`, "semon",
      last_ingest_utc === null ? null : new Date(last_ingest_utc).toISOString(), now,
      silent ? "Semon recorded T3 runs without provider ingest in the last 24 hours" : null, thresholdMs);
    if (silent) return entry;
    const stale = entry.stale || (lag_minutes !== null && lag_minutes > thresholdMs / 60_000);
    if (stale && coverageUnverified) {
      return { ...entry, status: "coverage_unknown", stale: false,
        cause: `No recent ${semonLabels.get(key)} ingest; no silent-provider alert from Semon` };
    }
    return { ...entry, stale, status: entry.status === "fresh" && stale ? "stale" : entry.status };
  });
  if (report.alerts.unpriced_exceeds_5pct) {
    entries.push(sourceFreshness("semon:pricing", "Semon · Pricing", "semon", null, now, "More than 5% of Semon tokens were unpriced in the last 24 hours"));
  }
  return entries;
}

type CheckpointSource = SemonCheckpoints["sources"][number];

function checkpointHostCause(hosts: CheckpointSource[], fallback: string): string {
  return hosts.map(({ host, cause }) => `${host}: ${cause ?? fallback}`).join(", ");
}

function checkpointFreshness(checkpoints: SemonCheckpoints, now: Date | string, thresholdMs: number): SourceFreshness[] {
  const minutes = thresholdMs / 60_000;
  const pollCause = isOlderThan(checkpoints.observedAt, now, thresholdMs)
    ? `Semon checkpoints poll is older than ${minutes} minutes` : null;
  const groups = Map.groupBy(checkpoints.sources.filter(({ source }) => source !== "unknown"), ({ source }) => source);
  const missing = Map.groupBy(checkpoints.alerts.missingHeartbeatSources, (id) => {
    const separator = id.indexOf("/");
    return separator > 0 ? id.slice(separator + 1) : "";
  });
  const entries = Array.from(groups, ([key, hosts]): SourceFreshness => {
    const lastSuccessAt = maxValidIso(hosts.map(({ lastIngestedAt }) => lastIngestedAt)) ?? checkpoints.storeUpdatedAt;
    const entry = sourceFreshness(`semon:${key}`, `Semon · ${semonLabels.get(key) ?? key}`, "semon", lastSuccessAt, now, null, thresholdMs);
    const stale = (cause: string): SourceFreshness => ({ ...entry, status: "stale", stale: true, cause });
    if (pollCause !== null) return stale(pollCause);

    const errors = hosts.filter(({ status }) => status === "error");
    if (errors.length > 0) {
      const cause = checkpointHostCause(errors, "Semon ingest failed");
      return { ...stale(cause), status: "error", error: cause };
    }
    const paused = hosts.filter(({ status }) => status === "thermal_paused");
    if (paused.length > 0) return stale(checkpointHostCause(paused, "Semon paused for host temperature"));
    const heartbeats = missing.get(key);
    if (heartbeats !== undefined) return stale(`Missing Semon heartbeat: ${heartbeats.join(", ")}`);
    const lagging = hosts.filter(({ status, pendingBacklog }) => status === "lagging" || pendingBacklog > 0);
    if (lagging.length > 0) return entry.stale
      ? stale(checkpointHostCause(lagging, "Semon ingest has pending work"))
      : { ...entry, status: "fresh", stale: false, cause: "Catching up on recent input" };
    if (entry.stale) return stale(`No Semon ingest in the last ${minutes} minutes`);
    return hosts.some(({ status }) => status === "ok") ? entry : { ...entry, status: "quiet" };
  });

  const unmatched = [...missing].flatMap(([source, ids]) => groups.has(source) ? [] : ids);
  if (unmatched.length > 0) {
    entries.push({ key: "semon:heartbeats", source: "Semon · Heartbeats", group: "semon", lastSuccessAt: null,
      status: "stale", stale: true, error: null, cause: pollCause ?? `Missing Semon heartbeat: ${unmatched.join(", ")}` });
  }
  return entries;
}

export function readSemonFreshness(store: PlatformStore, now: Date | string,
  report = store.latestSemonDigestCost(new Date(now).toISOString()), live = readLiveSemonCompleteness(store, report),
  checkpoints = readLiveSemonCheckpoints(store, report), thresholdMs = semonStaleThresholdMs(),
  liveSpendAt?: string | null): SourceFreshness[] {
  const fallback = live === null ? semonSourceFreshness(report, now) : liveSemonSourceFreshness(live, now, thresholdMs);
  const entries = new Map((checkpoints === null ? fallback : checkpointFreshness(checkpoints, now, thresholdMs))
    .map((entry) => [entry.key, entry]));
  if (checkpoints !== null) {
    for (const entry of fallback) {
      if ((entry.key === "semon:kiro" && !entries.has(entry.key)) || (live !== null && entry.key === "semon:pricing")) {
        entries.set(entry.key, entry);
      }
    }
  }
  if (liveSpendAt !== undefined) {
    const spend = sourceFreshness("semon:spend", "Semon · Spend", "semon", liveSpendAt, now, null, thresholdMs);
    entries.set(spend.key, spend);
    return [...entries.values()];
  }
  const rollupAt = store.latestSemonSpendRollupAt();
  const spendSnapshot = store.getSemonAnalyticsSnapshot("spend");
  const spendAt = spendSnapshot === null ? null : maxValidIso([spendSnapshot.fetchedAt, spendSnapshot.generatedAt]);
  if (spendAt !== null && (rollupAt === null || Date.parse(spendAt) >= Date.parse(rollupAt))) {
    const spend = sourceFreshness("semon:spend", "Semon · Spend", "semon", spendAt, now, null, thresholdMs);
    if (spend.stale) spend.cause = `No Semon spend API sync in the last ${thresholdMs / 60_000} minutes — Ostrom investigating`;
    entries.delete("semon:rollup");
    entries.set(spend.key, spend);
  } else if (rollupAt !== null) {
    const rollup = sourceFreshness("semon:rollup", "Semon · Spend rollup", "semon", rollupAt, now);
    if (rollup.stale) rollup.cause = spendRollupPaused() ? pausedRollupLabel(rollupAt)
      : "Legacy spend rollup overdue (awaiting Semon v10 API cutover) — Ostrom investigating";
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
  return adoptionEntry(lastSuccessAt, now);
}

function adoptionEntry(lastSuccessAt: string | null, now: Date | string): SourceFreshness {
  const entry = sourceFreshness("adoption", "Adoption", "adoption", lastSuccessAt, now);
  if (entry.status === "stale") entry.cause = "Daily adoption snapshot is over 26 hours old — Ostrom investigating";
  return entry;
}

export function qualityAuditFreshness(input: QualityAuditObservation, now: Date | string): SourceFreshness {
  const { audits } = input;
  if (input.status !== "observed" || !audits.length) {
    const error = input.status === "unavailable" ? input.error : null;
    return { ...sourceFreshness("quality:audits", "Quality audits", "quality", null, now, error),
      status: input.status, stale: input.status === "unavailable",
      cause: error ?? (input.status === "observed" ? "Quality audits file contains no audits" : "Quality audits path is unconfigured") };
  }
  let latest: { id: string; asOf: string } | undefined;
  for (const { id, asOf } of audits) {
    const timestamp = parseQualityAuditAsOf(asOf);
    if (timestamp !== null && (latest === undefined || timestamp > latest.asOf)) latest = { id, asOf: timestamp };
  }
  const error = latest === undefined ? "Dated quality audit has unreadable asOf timestamp" : null;
  const entry = sourceFreshness("quality:audits", "Quality audits", "quality", latest?.asOf ?? null, now,
    error, QUALITY_AUDIT_STALE_THRESHOLD_MS);
  if (latest === undefined) return entry;
  const days = Math.floor((new Date(now).getTime() - Date.parse(latest.asOf)) / 86_400_000);
  return { ...entry, cause: entry.stale ? `Latest audit (${latest.id}) is ${days}d old (7d limit)`
    : `Latest audit (${latest.id}) within 7d limit` };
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

export function readSourceFreshness(store: PlatformStore, now: Date | string, semon = readSemonFreshness(store, now),
  qualityAudits?: QualityAuditObservation): SourceFreshness[] {
  const goalsAt = maxValidIso([store.latestGoalUpdateAt()]);
  const entries = [...hostFreshness(store, now), ...semon, githubFreshness(store, now),
    sourceFreshness("goals", "Lane goals", "goals", goalsAt, now),
    adoptionEntry(maxValidIso(store.readAdoptionFreshnessSnapshot()), now), ...interactionFreshness(store, now)];
  if (qualityAudits !== undefined) entries.push(qualityAuditFreshness(qualityAudits, now));
  return [...new Map(entries.map((entry) => [entry.key, entry])).values()];
}
