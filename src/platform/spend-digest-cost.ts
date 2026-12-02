import { isAdoptionDay, offsetDay } from "./adoption.ts";

export const semonDigestCostSchema = "semon-digest-cost/v1";
export const STALE_THRESHOLD_MS = 2 * 60 * 60 * 1000;

export class SemonDigestCostValidationError extends Error {}

function invalid(path: string): never {
  throw new SemonDigestCostValidationError(`invalid Semon digest cost ${path}`);
}

function record(value: unknown, path: string): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Object.getPrototypeOf(value) !== Object.prototype) return invalid(path);
  return value as Record<string, unknown>;
}

function field<T>(row: Record<string, unknown>, key: string, accepts: (value: unknown) => value is T, path: string): T {
  const value = row[key];
  if (!Object.hasOwn(row, key) || !accepts(value)) return invalid(`${path}.${key}`);
  return value;
}

function text(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function amount(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function count(value: unknown): value is number {
  return amount(value) && Number.isSafeInteger(value);
}

function safeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value);
}

function percent(value: unknown): value is number {
  return amount(value) && value <= 100;
}

function nullable<T>(accepts: (value: unknown) => value is T) {
  return (value: unknown): value is T | null => value === null || accepts(value);
}

function generatedTime(value: unknown): value is string {
  return typeof value === "string" && /^\d{4}-\d\d-\d\dT(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,6})?(?:Z|\+00:00)$/.test(value)
    && isAdoptionDay(value.slice(0, 10));
}

export function normalizeDigestCostTime(value: string): string {
  // Store both Python's microseconds and the digest clock's milliseconds at the same width.
  return value.replace(/(?:\.(\d+))?(?:Z|\+00:00)$/, (_, fraction: string | undefined) =>
    `.${(fraction ?? "").padEnd(6, "0")}Z`);
}

/** Normalize the UTC timestamp formats emitted by Semon and DuckDB. */
export function normalizeUtcTimestamp(value: string | null): string | null {
  if (value === null) return null;
  const normalized = value.replace(" ", "T").replace(/\+00$/, "Z").replace(/\+00:00$/, "Z");
  return generatedTime(normalized) ? new Date(normalized).toISOString() : null;
}

export type SourceFreshness = {
  key: string;
  source: string;
  group: "t3" | "semon" | "github" | "goals" | "adoption" | "interactions";
  updatedAt: string | null;
  ageMinutes: number | null;
  stale: boolean;
  cause: string | null;
};

export function isOlderThan2h(updatedAt: string | null, now: Date | string): boolean {
  return updatedAt === null || new Date(now).getTime() - Date.parse(updatedAt) > STALE_THRESHOLD_MS;
}

export function semonSourceFreshness(readout: unknown, now: Date | string): SourceFreshness[] {
  if (readout === null || typeof readout !== "object") return [];
  const payload = readout as Record<string, unknown>;
  const fresh = payload.freshness;
  if (fresh === null || typeof fresh !== "object") return [];
  const freshness = fresh as Record<string, unknown>;
  const labels: Record<string, string> = { claude: "Semon · Claude", codex: "Semon · Codex", antigravity: "Semon · Antigravity", kiro: "Semon · Kiro", t3: "Semon · T3" };
  const entries = freshness.sources !== null && typeof freshness.sources === "object"
    ? Object.entries(freshness.sources as Record<string, unknown>).map(([key, value]) => {
      const item = value !== null && typeof value === "object" ? value as Record<string, unknown> : {};
      const updatedAt = typeof item.last_ingest_utc === "string" ? normalizeUtcTimestamp(item.last_ingest_utc) : null;
      const ageMinutes = typeof item.age_minutes === "number" && Number.isFinite(item.age_minutes) ? item.age_minutes : null;
      return { key: `semon:${key}`, source: labels[key] ?? `Semon · ${key}`, group: "semon" as const,
        updatedAt, ageMinutes, stale: item.status === "stale" || item.status === "missing" || isOlderThan2h(updatedAt, now),
        cause: typeof item.cause === "string" ? item.cause : null };
    })
    : ([ ["antigravity", freshness.antigravity_max_ts_utc], ["spend-steps", freshness.fact_step_max_ts_utc] ] as const)
      .map(([key, time]) => {
        const updatedAt = typeof time === "string" ? normalizeUtcTimestamp(time) : null;
        const source = key === "antigravity" ? "Semon · Antigravity" : "Semon · Spend steps";
        const ageMinutes = updatedAt === null ? null : Math.max(0, (new Date(now).getTime() - Date.parse(updatedAt)) / 60_000);
        return { key: `semon:${key}`, source, group: "semon" as const, updatedAt, ageMinutes, stale: isOlderThan2h(updatedAt, now), cause: null };
      });
  return entries;
}

function factTime(value: unknown): value is string {
  // DuckDB can print its UTC timestamps with a space and +00.
  return typeof value === "string" && generatedTime(value.replace(" ", "T").replace(/\+00$/, "Z"));
}

type SemonFreshnessAdditions = {
  as_of_utc?: string | null;
  stale_threshold_minutes?: number | null;
  stale_sources?: string[];
  manifest_mtime_utc?: string | null;
  generation?: number | null;
  warehouse_cursor_phase?: { phase: string; snapshot: string | null; after_ordinal: number | null } | null;
  sources?: Record<string, { last_ingest_utc: string | null; age_minutes: number | null;
    status: "fresh" | "stale" | "missing"; cause: string | null }>;
};

function parseFreshnessAddition(freshness: Record<string, unknown>): SemonFreshnessAdditions {
  const result: Record<string, unknown> = { ...freshness };
  if (Object.hasOwn(freshness, "as_of_utc") && !nullable(generatedTime)(freshness.as_of_utc)) return invalid("freshness.as_of_utc");
  if (Object.hasOwn(freshness, "stale_threshold_minutes") && !nullable(amount)(freshness.stale_threshold_minutes)) return invalid("freshness.stale_threshold_minutes");
  if (Object.hasOwn(freshness, "stale_sources") && (!Array.isArray(freshness.stale_sources) || !freshness.stale_sources.every(text))) return invalid("freshness.stale_sources");
  if (Object.hasOwn(freshness, "manifest_mtime_utc") && !nullable(generatedTime)(freshness.manifest_mtime_utc)) return invalid("freshness.manifest_mtime_utc");
  if (Object.hasOwn(freshness, "generation") && !nullable(safeInteger)(freshness.generation)) return invalid("freshness.generation");
  if (Object.hasOwn(freshness, "warehouse_cursor_phase") && freshness.warehouse_cursor_phase !== null) {
    const cursor = record(freshness.warehouse_cursor_phase, "freshness.warehouse_cursor_phase");
    field(cursor, "phase", text, "freshness.warehouse_cursor_phase");
    field(cursor, "snapshot", nullable(text), "freshness.warehouse_cursor_phase");
    field(cursor, "after_ordinal", nullable(count), "freshness.warehouse_cursor_phase");
  }
  if (Object.hasOwn(freshness, "sources")) {
    const sources = record(freshness.sources, "freshness.sources");
    result.sources = Object.fromEntries(Object.entries(sources).map(([key, value]) => {
      if (!text(key)) return invalid("freshness.sources key");
      const path = `freshness.sources.${key}`;
      const entry = record(value, path);
      const last = field(entry, "last_ingest_utc", nullable(factTime), path);
      return [key, { ...entry, last_ingest_utc: last, age_minutes: field(entry, "age_minutes", nullable(amount), path),
        status: field(entry, "status", (v): v is string => v === "fresh" || v === "stale" || v === "missing", path),
        cause: field(entry, "cause", nullable((v): v is string => typeof v === "string"), path) }];
    }));
  }
  return result as SemonFreshnessAdditions;
}

function tokenCounts(value: unknown, path: string): Record<string, number> {
  return Object.fromEntries(Object.entries(record(value, path)).map(([key, entry]) => {
    if (!text(key) || !count(entry)) return invalid(`${path} entry`);
    return [key, entry];
  }));
}

function rows<T>(value: unknown, path: string, parse: (row: Record<string, unknown>, path: string) => T): T[] {
  if (!Array.isArray(value)) return invalid(path);
  return value.map((entry, index) => {
    const rowPath = `${path}[${index}]`;
    return parse(record(entry, rowPath), rowPath);
  });
}

function usage(row: Record<string, unknown>, path: string) {
  const priorPath = `${path}.prev_7d_daily_avg`;
  const prior = record(row["prev_7d_daily_avg"], priorPath);
  return {
    ...row,
    input_tokens: field(row, "input_tokens", count, path),
    output_tokens: field(row, "output_tokens", count, path),
    cache_read_tokens: field(row, "cache_read_tokens", count, path),
    cache_write_tokens: field(row, "cache_write_tokens", count, path),
    total_tokens: field(row, "total_tokens", count, path),
    usd_est: field(row, "usd_est", nullable(amount), path),
    prev_7d_daily_avg: { ...prior, tokens: field(prior, "tokens", amount, priorPath),
      usd_est: field(prior, "usd_est", nullable(amount), priorPath) },
  };
}

export type DigestCostUsage = ReturnType<typeof usage>;

// Semon scripts/pricing/digest_cost_readout.py at 064f53d0971af4d15bef6dbd16fe95a4f7857dec.
export function parseSemonDigestCost(value: unknown) {
  const report = record(value, "payload");
  if (report["schema"] !== semonDigestCostSchema) return invalid("schema");
  const dateUtc = field(report, "date_utc", isAdoptionDay, "payload");
  const generatedAt = field(report, "generated_at_utc", generatedTime, "payload");
  if (generatedAt.slice(0, 10) < dateUtc) return invalid("generated_at_utc precedes date_utc");
  const priorStart = field(report, "prev_7d_start_utc", isAdoptionDay, "payload");
  const priorEnd = field(report, "prev_7d_end_utc", isAdoptionDay, "payload");
  if (priorStart !== offsetDay(dateUtc, -7)) return invalid("prev_7d_start_utc");
  if (priorEnd !== offsetDay(dateUtc, -1)) return invalid("prev_7d_end_utc");
  const freshnessPath = "freshness";
  const freshness = record(report[freshnessPath], freshnessPath);
  const coveragePath = "pricing_coverage";
  const coverage = record(report[coveragePath], coveragePath);
  const topDrivers = rows(report["top_drivers_today"], "top_drivers_today", (row, path) => ({
    ...row,
    label: field(row, "label", text, path),
    lane: field(row, "lane", text, path),
    harness: field(row, "harness", text, path),
    model: field(row, "model", text, path),
    tokens: field(row, "tokens", count, path),
    usd_est: field(row, "usd_est", nullable(amount), path),
    priced_tokens: field(row, "priced_tokens", count, path),
    unpriced_by_cause: tokenCounts(row["unpriced_by_cause"], `${path}.unpriced_by_cause`),
    cause: field(row, "cause", text, path),
  }));
  if (topDrivers.length > 3) return invalid("top_drivers_today (at most 3 rows)");

  // Keep additive JSON fields, including method breakdowns, without assigning them v1 semantics.
  const optionalView = (key: string) => report[key] == null ? undefined : record(report[key], key);
  const eodProjection = optionalView("eod_projection");
  const antigravityViews = optionalView("antigravity_views");
  const antigravityQuota = optionalView("antigravity_quota");
  return {
    ...report,
    schema: semonDigestCostSchema,
    date_utc: dateUtc,
    generated_at_utc: generatedAt,
    prev_7d_start_utc: priorStart,
    prev_7d_end_utc: priorEnd,
    freshness: {
      ...parseFreshnessAddition(freshness),
      snapshot: field(freshness, "snapshot", nullable(text), freshnessPath),
      fact_step_max_ts_utc: field(freshness, "fact_step_max_ts_utc", nullable(factTime), freshnessPath),
      fact_step_lag_minutes: field(freshness, "fact_step_lag_minutes", nullable(amount), freshnessPath),
      antigravity_max_ts_utc: field(freshness, "antigravity_max_ts_utc", nullable(factTime), freshnessPath),
      dim_repo_known_pct: field(freshness, "dim_repo_known_pct", percent, freshnessPath),
    },
    pricing_coverage: {
      ...coverage,
      priced_pct: field(coverage, "priced_pct", percent, coveragePath),
      priced_tokens: field(coverage, "priced_tokens", count, coveragePath),
      total_tokens: field(coverage, "total_tokens", count, coveragePath),
      fact_step_priced_pct: field(coverage, "fact_step_priced_pct", percent, coveragePath),
      unpriced_by_cause: tokenCounts(coverage["unpriced_by_cause"], `${coveragePath}.unpriced_by_cause`),
      prev_7d_priced_pct: field(coverage, "prev_7d_priced_pct", percent, coveragePath),
      prev_7d_fact_step_priced_pct: field(coverage, "prev_7d_fact_step_priced_pct", percent, coveragePath),
    },
    by_lane: rows(report["by_lane"], "by_lane", (row, path) => ({
      ...usage(row, path), lane: field(row, "lane", text, path),
    })),
    by_harness_model: rows(report["by_harness_model"], "by_harness_model", (row, path) => ({
      ...usage(row, path), harness: field(row, "harness", text, path), model: field(row, "model", text, path),
      cache_unknown: field(row, "cache_unknown", (entry) => typeof entry === "boolean", path),
      priced_tokens: field(row, "priced_tokens", count, path),
    })),
    top_drivers_today: topDrivers,
    ...(eodProjection === undefined ? {} : { eod_projection: eodProjection }),
    ...(antigravityViews === undefined ? {} : { antigravity_views: antigravityViews }),
    ...(antigravityQuota === undefined ? {} : { antigravity_quota: antigravityQuota }),
  };
}

export type SemonDigestCost = ReturnType<typeof parseSemonDigestCost>;
