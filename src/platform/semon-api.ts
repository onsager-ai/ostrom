import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { isAbsolute } from "node:path";

import { isAdoptionDay, offsetDay } from "./adoption.ts";
import type { PlatformStore } from "./store.ts";
import type { OwnerInteractionCounts } from "./types.ts";

// Wire shapes from onsager-ai/semon@d91dd26a9577960ba527c1007c7ca91be5cc617f,
// crates/semon-cli/src/analytics_{api,completeness,spend,pilot_attempts,owner_interactions}.*.
const endpointPaths = {
  spend: "/api/analytics/spend",
  completeness: "/api/analytics/completeness",
  "pilot-attempts": "/api/analytics/pilot-attempts?days=30",
  "owner-interactions": "/api/analytics/owner-interactions?days=35",
} as const;
export type SemonEndpoint = keyof typeof endpointPaths;
const allEndpoints = Object.keys(endpointPaths) as SemonEndpoint[];
const parityKinds = ["spend", "owner_interactions"] as const;
export type SemonParityKind = typeof parityKinds[number];

export class SemonApiValidationError extends Error {
  readonly endpoint: SemonEndpoint;

  constructor(endpoint: SemonEndpoint, detail: string) {
    super(`Semon ${endpointPaths[endpoint]}: ${detail}`);
    this.name = "SemonApiValidationError";
    this.endpoint = endpoint;
  }
}

export class SemonApiUpstreamError extends Error {
  readonly endpoint: SemonEndpoint;

  constructor(endpoint: SemonEndpoint, detail: string) {
    super(`Semon ${endpointPaths[endpoint]}: ${detail}`);
    this.name = "SemonApiUpstreamError";
    this.endpoint = endpoint;
  }
}

export class SemonSyncConfigError extends Error {}

type Validate<T> = (value: unknown, at: string, invalid: (at: string) => never) => T;

function checked<T>(accepts: (value: unknown) => value is T): Validate<T> {
  return (value, at, invalid) => accepts(value) ? value : invalid(at);
}

const string = checked((value): value is string => typeof value === "string");
const nonempty = checked((value): value is string => typeof value === "string" && value.trim().length > 0);
const bool = checked((value): value is boolean => typeof value === "boolean");
const count = checked((value): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0);
const amount = checked((value): value is number => typeof value === "number" && Number.isFinite(value) && value >= 0);
const fraction = checked((value): value is number => typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 1);
const percent = checked((value): value is number => typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 100);
const day = checked(isAdoptionDay);
const hour = checked((value): value is string => typeof value === "string" &&
  /^\d{4}-\d\d-\d\dT(?:[01]\d|2[0-3])$/.test(value) && isAdoptionDay(value.slice(0, 10)));
const timestamp = checked((value): value is string => typeof value === "string" &&
  /^\d{4}-\d\d-\d\dT(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,9})?Z$/.test(value) && isAdoptionDay(value.slice(0, 10)));
const record = checked((value): value is Record<string, unknown> => value !== null &&
  typeof value === "object" && Object.getPrototypeOf(value) === Object.prototype);

function oneOf<const T extends string | number>(...values: T[]): Validate<T> {
  return checked((value): value is T => values.some((candidate) => value === candidate));
}

function nullable<T>(validate: Validate<T>): Validate<T | null> {
  return (value, at, invalid) => value === null ? null : validate(value, at, invalid);
}

function optional<T>(validate: Validate<T>): Validate<T | undefined> {
  return (value, at, invalid) => value === undefined ? undefined : validate(value, at, invalid);
}

function rows<T>(validate: Validate<T>): Validate<T[]> {
  return (value, at, invalid) => {
    if (!Array.isArray(value)) return invalid(at);
    return value.map((row, index) => validate(row, `${at}[${index}]`, invalid));
  };
}

function fields<T extends Record<string, Validate<unknown>>>(validators: T): Validate<{ [K in keyof T]: ReturnType<T[K]> }> {
  return (value, at, invalid) => {
    const row = record(value, at, invalid);
    return Object.fromEntries(Object.entries(validators).map(([key, validate]) =>
      [key, validate(Object.hasOwn(row, key) ? row[key] : undefined, at ? `${at}.${key}` : key, invalid)],
    )) as { [K in keyof T]: ReturnType<T[K]> };
  };
}

const coverage = fields({
  total_tokens: count, priced_tokens: count, unpriced_tokens: count, unpriced_pct: percent,
  priced_steps: count, unpriced_steps: count,
});
const sourceIngest = fields({ lag_minutes: nullable(amount), last_ingest_utc: nullable(timestamp) });
export const semonSources = ["antigravity", "claude", "codex", "kiro", "t3"] as const;
const completeness = fields({
  schema: oneOf("semon-analytics-completeness/v1"),
  generated_at_utc: timestamp, snapshot: nonempty, asi_schema_version: optional(count),
  sources: fields({ antigravity: sourceIngest, claude: sourceIngest, codex: sourceIngest, kiro: sourceIngest, t3: sourceIngest }),
  alerts: fields({
    claude_silent_over_24h_with_t3_runs: bool, kiro_silent_over_24h_with_t3_runs: bool, unpriced_exceeds_5pct: bool,
  }),
  pricing_24h: coverage,
  t3_sources: rows(fields({
    host: nonempty, coverage_start_utc: nullable(timestamp), latest_interaction_utc: nullable(timestamp),
    latest_run_utc: nullable(timestamp), materialized_at_utc: nullable(timestamp),
  })),
  by_host_provider: optional(rows(fields({
    host: nonempty, provider: nonempty, t3_runs_24h: count, t3_runs_7d: count, t3_last_run_utc: nullable(timestamp),
    semon_sessions_24h: count, semon_sessions_7d: count, semon_steps_24h: count, semon_steps_7d: count,
    semon_turns_24h: count, semon_turns_7d: count, semon_last_seen_utc: nullable(timestamp), silent_over_24h_with_t3_runs: bool,
  }))),
});

const costFields = {
  exact_usd: amount, metered_exact_usd: amount, metered_exact_plus_proxy_usd: amount,
  antigravity_list_usd: amount, exact_plus_proxy_usd: amount,
  total_tokens: count, unpriced_tokens: count, priced_steps: count, unpriced_steps: count,
};
const cost = fields(costFields);
const spend = fields({
  schema: oneOf("semon-analytics-spend/v1"),
  date_utc: day, generated_at_utc: timestamp, snapshot: nonempty, asi_schema_version: optional(count),
  totals: fields({
    today: cost, "24h": cost, "7d": cost, "30d": cost, same_time_yesterday: optional(cost),
    eod_projection: optional(fields({
      elapsed_day_fraction: nullable(fraction), exact_projected_eod_usd: nullable(amount),
      exact_prev_7d_daily_usd: amount, exact_projected_vs_7d_ratio: nullable(amount),
      exact_plus_proxy_projected_eod_usd: nullable(amount), exact_plus_proxy_prev_7d_daily_usd: amount,
      exact_plus_proxy_projected_vs_7d_ratio: nullable(amount),
    })),
  }),
  pricing_coverage: fields({ today: coverage, prev_7d: coverage }),
  freshness: fields({
    date_utc: day, generated_at_utc: timestamp, latest_activity_utc: nullable(timestamp),
    latest_step_utc: nullable(timestamp), latest_turn_utc: nullable(timestamp), elapsed_day_fraction: nullable(fraction),
  }),
  completeness: optional(completeness),
  by_lane: rows(fields({ lane: string, ...costFields })),
  by_harness_model: rows(fields({ harness: nonempty, model: nullable(string), ...costFields })),
  buckets: fields({ hourly_48h: rows(fields({ bucket: hour, ...costFields })), daily_90d: rows(fields({ bucket: day, ...costFields })) }),
  antigravity_quota: fields({
    source: oneOf("cache", "unavailable"), fetched_at_utc: nullable(timestamp), stale: bool,
    burn_proxy_5h_turns: count, burn_proxy_5h_tokens: count, burn_proxy_7d_tokens: count, burn_proxy_as_of_utc: nullable(timestamp),
    groups: rows(fields({ name: string, buckets: rows(fields({
      id: string, name: string, window: string, remaining_fraction: fraction, remaining_pct: percent,
      used_pct: percent, reset_time: nullable(timestamp),
    })) })),
  }),
});

const pilotCounts = { confirmed: count, provisional: count, inFlight: count };
const outcomeCounts = fields({
  accepted: optional(count), failed: optional(count), early_stop: optional(count), blocked: optional(count),
});
const failureCounts = fields({
  review_finding: optional(count), ci_fail: optional(count), missed_requirement: optional(count),
  early_stop: optional(count), quota_or_route: optional(count),
});
const pilotAttempts = fields({
  schema: oneOf("semon-pilot-attempts/v1"), available: bool, t3StoreAvailable: bool, asiSnapshot: nullable(nonempty),
  windowDays: oneOf(30), generatedAt: timestamp, totals: fields({ ...pilotCounts, unjoined: count }),
  byCohort: rows(fields({
    jobKind: string, tier: string, ...pilotCounts, outcomes: outcomeCounts, failureReasons: failureCounts, timedAttempts: count,
    medianActiveDurationMs: nullable(amount), medianEstMin: nullable(amount),
  })),
  attempts: rows(fields({
    host: nonempty, bucket: oneOf("confirmed", "provisional", "in_flight"), attemptId: nonempty, attemptN: count,
    lane: string, jobKind: string, tier: string, model: string, estMin: nullable(amount),
    dispatchedAt: timestamp, handbackAt: nullable(timestamp), earlyStopAt: nullable(timestamp),
    outcome: nullable(oneOf("accepted", "failed", "early_stop", "blocked")),
    failureReason: nullable(oneOf("review_finding", "ci_fail", "missed_requirement", "early_stop", "quota_or_route")),
    verdict: nullable(oneOf("pass", "fail", "blocked")), headSha: nullable(string),
    parentThreadId: nullable(string), childThreadId: nullable(string), childRunId: nullable(string),
    runStatus: nullable(string), executedModel: nullable(string), runStartedAt: nullable(timestamp), runCompletedAt: nullable(timestamp),
    activeDurationMs: nullable(count), durationSource: nullable(oneOf("wall_clock_ms", "t3_run_id", "t3_thread_id")),
  })),
  unjoined: rows(fields({
    line: count, host: nullable(string), event: nullable(string), reason: nonempty,
    tsUtc: nullable(timestamp), attemptId: nullable(string), attemptN: nullable(count),
  })),
});

const interactionCounts = { typedMessages: count, cardAnswers: count, cardPrompts: count, secretPrompts: count, secretSaved: count };
const interactionSource = {
  hostId: nonempty, coverageStartAt: nullable(timestamp), latestInteractionAt: nullable(timestamp), materializedAt: nullable(timestamp),
};
const ownerInteractions = fields({
  schema: oneOf("semon-owner-interactions/v1"), windowDays: oneOf(35), generatedAt: timestamp, asiSnapshot: nonempty,
  sources: rows(fields({ ...interactionSource, latestRunAt: nullable(timestamp) })),
  hosts: rows(fields({
    ...interactionSource, days: rows(fields({ day, ...interactionCounts })), hours: rows(fields({ hourUtc: hour, ...interactionCounts })),
  })),
});

const validators = { spend, completeness, "pilot-attempts": pilotAttempts, "owner-interactions": ownerInteractions };
type Reports = { [K in SemonEndpoint]: ReturnType<typeof validators[K]> };
export type SemonCompleteness = Reports["completeness"];

export function parseSemonAnalytics<K extends SemonEndpoint>(endpoint: K, value: unknown): Reports[K] {
  return validators[endpoint](value, "", (at) => {
    throw new SemonApiValidationError(endpoint, `invalid ${at || "response"}`);
  }) as Reports[K];
}

export type SemonAnalyticsSnapshot = {
  endpoint: SemonEndpoint; schemaVersion: string; asiSnapshot: string | null; generatedAt: string; fetchedAt: string; payloadJson: string;
};
export type SemonParitySample = {
  recordedAt: string; kind: SemonParityKind; semonSnapshot: string;
  semonValue: unknown; nativeValue: unknown; delta: unknown;
};
export type SemonParityFilters = { kind?: SemonParityKind; limit?: number };

export function semonParityFilters(kind: string | null, rawLimit: string | null): SemonParityFilters {
  const limit = rawLimit === null || !/^\d+$/.test(rawLimit) ? NaN : Number(rawLimit);
  if (kind !== null && kind !== "spend" && kind !== "owner_interactions") {
    throw new SemonSyncConfigError(`kind must be ${parityKinds.join(" or ")}`);
  }
  if (rawLimit !== null && (!Number.isSafeInteger(limit) || limit < 1 || limit > 600)) {
    throw new SemonSyncConfigError("limit must be an integer from 1 to 600");
  }
  return { ...(kind === null ? {} : { kind }), ...(rawLimit === null ? {} : { limit }) };
}

function selectedEndpoints(value: unknown): readonly SemonEndpoint[] {
  if (value === undefined) return allEndpoints;
  if (typeof value !== "string") throw new SemonSyncConfigError("endpoints must be a comma-separated list");
  const names = value.split(",").map((name) => name.trim());
  if (names.some((name) => !Object.hasOwn(endpointPaths, name)) || new Set(names).size !== names.length) {
    throw new SemonSyncConfigError(`endpoints must select distinct entries from ${allEndpoints.join(", ")}`);
  }
  return names as SemonEndpoint[];
}

async function readToken(path: string): Promise<string> {
  try {
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = await file.stat();
      if (!stat.isFile() || (stat.mode & 0o077) !== 0 || stat.size > 16_384) throw new Error();
      const value: unknown = JSON.parse(await file.readFile("utf8"));
      const tokenFile = record(value, "", () => { throw new Error(); });
      const token = tokenFile.token ?? tokenFile.readToken ?? tokenFile.bearerToken;
      if (typeof token !== "string" || !/^[A-Za-z0-9._~+\/-]+=*$/.test(token)) throw new Error();
      return token;
    } finally {
      await file.close();
    }
  } catch {
    throw new SemonSyncConfigError("tokenFile must be a private JSON file with mode 0600 containing a bearer token");
  }
}

async function syncConfig(input: unknown, fetcher: typeof fetch) {
  const { baseUrl, tokenFile, endpoints, ...extra } = record(input, "", () => {
    throw new SemonSyncConfigError("expected Semon sync options as a JSON object");
  });
  if (Object.keys(extra).length) throw new SemonSyncConfigError("unexpected Semon sync option");
  if (typeof tokenFile !== "string" || !isAbsolute(tokenFile) || tokenFile.includes("\0")) {
    throw new SemonSyncConfigError("tokenFile must be an absolute path");
  }
  const url = typeof baseUrl === "string" && /^https?:\/\/[^/?#@\\\s]+\/?$/.test(baseUrl) ? URL.parse(baseUrl) : null;
  const testLoopback = fetcher !== fetch && url?.protocol === "http:" &&
    (url.hostname === "localhost" || url.hostname === "127.0.0.1");
  if (url === null || (url.protocol !== "https:" && !testLoopback)) {
    throw new SemonSyncConfigError("baseUrl must be an HTTPS origin");
  }
  const selected = selectedEndpoints(endpoints);
  return { url, endpoints: selected, token: await readToken(tokenFile) };
}

export async function dryRunSemonAnalytics(input: unknown, fetcher = fetch) {
  const { endpoints } = await syncConfig(input, fetcher);
  return { dryRun: true, endpoints };
}

async function fetchReport(endpoint: SemonEndpoint, url: URL, token: string, fetcher: typeof fetch) {
  const signal = AbortSignal.timeout(15_000);
  let response: Response;
  try {
    response = await fetcher(new URL(endpointPaths[endpoint], url), {
      method: "GET", headers: { Accept: "application/json", Authorization: `Bearer ${token}` }, redirect: "error", signal,
    });
  } catch {
    throw new SemonApiUpstreamError(endpoint, signal.aborted ? "request timed out" : "request failed");
  }
  if (!response.ok) {
    void response.body?.cancel().catch(() => undefined);
    throw new SemonApiUpstreamError(endpoint, `upstream HTTP ${response.status}`);
  }
  let raw: unknown;
  try {
    raw = await response.json();
  } catch (error) {
    if (error instanceof SyntaxError) throw new SemonApiValidationError(endpoint, "invalid JSON");
    throw new SemonApiUpstreamError(endpoint, signal.aborted ? "request timed out" : "response could not be read");
  }
  const report = parseSemonAnalytics(endpoint, raw);
  return { endpoint, report, payloadJson: JSON.stringify(raw) };
}

function metadata({ payloadJson: _payload, ...metadata }: SemonAnalyticsSnapshot) {
  return metadata;
}

export function readSemonAnalytics(store: PlatformStore) {
  const snapshots = store.listSemonAnalyticsSnapshots();
  const payload = (endpoint: SemonEndpoint): unknown =>
    JSON.parse(snapshots.find((snapshot) => snapshot.endpoint === endpoint)?.payloadJson ?? "null");
  const rawCompleteness = payload("completeness");
  const rawPilot = payload("pilot-attempts");
  const report = rawCompleteness === null ? null : parseSemonAnalytics("completeness", rawCompleteness);
  const pilot = rawPilot === null ? null : parseSemonAnalytics("pilot-attempts", rawPilot);
  return {
    snapshots: snapshots.map(metadata),
    completeness: report === null ? null : {
      ...report, t3_sources: report.t3_sources.slice(0, 100), by_host_provider: report.by_host_provider?.slice(0, 100),
    },
    pilotAttempts: pilot === null ? null : {
      available: pilot.available, t3StoreAvailable: pilot.t3StoreAvailable, asiSnapshot: pilot.asiSnapshot,
      windowDays: pilot.windowDays, generatedAt: pilot.generatedAt, totals: pilot.totals, byCohort: pilot.byCohort.slice(0, 100),
    },
    parity: store.listSemonParitySamples({ limit: 10 }),
  };
}

function difference(semon: number | null, native: number | null): number | null {
  return semon === null || native === null ? null : semon - native;
}

function spendParity(store: PlatformStore, report: Reports["spend"], recordedAt: string): SemonParitySample {
  const semonValue = { today: report.totals.today.exact_usd, "24h": report.totals["24h"].exact_usd };
  const nativeValue = store.readSemonSpendParityBaseline(report.date_utc, report.generated_at_utc);
  return { recordedAt, kind: "spend", semonSnapshot: report.snapshot, semonValue, nativeValue,
    delta: { today: difference(semonValue.today, nativeValue.today), "24h": difference(semonValue["24h"], nativeValue["24h"]) } };
}

function ownerInteractionTotal(counts: OwnerInteractionCounts): number {
  // Match Factory's ownerInteractions metric, including the fallback for older rollups.
  return counts.typedMessages + (counts.cardPrompts ?? counts.cardAnswers) + counts.secretPrompts;
}

function ownerInteractionParity(store: PlatformStore, report: Reports["owner-interactions"], recordedAt: string): SemonParitySample {
  const day = report.generatedAt.slice(0, 10);
  const from = offsetDay(day, 1 - report.windowDays);
  const native = store.readOwnerInteractionSummary({ from, through: day });
  const nativeHosts = new Map(native.sources.map((source) => [source.hostId, source]));
  const latestByHost = new Map(report.sources.map((source) => [source.hostId, source.materializedAt]));
  const nativeDays = Map.groupBy(native.days, ({ hostId }) => hostId);
  const slots = ["7d", "35d"] as const;
  const semonValues = new Map<string, Record<typeof slots[number], number | null>>();
  const nativeValues = new Map<string, Record<typeof slots[number], number | null>>();
  const deltas = new Map<string, Record<typeof slots[number], number | null>>();
  for (const host of report.hosts) {
    const source = nativeHosts.get(host.hostId);
    if (source?.coverageStartAt == null || host.coverageStartAt === null) continue;
    const firstCovered = [source.coverageStartAt.slice(0, 10), host.coverageStartAt.slice(0, 10)].sort()[1]!;
    const semonThrough = latestByHost.get(host.hostId) ?? report.generatedAt;
    const through = [day, semonThrough.slice(0, 10), source.lastSyncedAt.slice(0, 10)].sort()[0]!;
    const totals = (rows: (OwnerInteractionCounts & { day: string })[]) => {
      const sum = (since: string) => {
        const start = firstCovered > since ? firstCovered : since;
        if (start > through) return null;
        return rows.reduce((total, row) => row.day >= start && row.day <= through ? total + ownerInteractionTotal(row) : total, 0);
      };
      return { "7d": sum(offsetDay(day, -6)), "35d": sum(from) };
    };
    const semon = totals(host.days);
    const local = totals(nativeDays.get(host.hostId) ?? []);
    semonValues.set(host.hostId, semon);
    nativeValues.set(host.hostId, local);
    deltas.set(host.hostId, { "7d": difference(semon["7d"], local["7d"]), "35d": difference(semon["35d"], local["35d"]) });
  }
  return {
    recordedAt, kind: "owner_interactions", semonSnapshot: report.asiSnapshot,
    semonValue: Object.fromEntries(semonValues), nativeValue: Object.fromEntries(nativeValues), delta: Object.fromEntries(deltas),
  };
}

export async function syncSemonAnalytics(
  store: PlatformStore, input: unknown, { fetcher = fetch, now = () => new Date() }: { fetcher?: typeof fetch; now?: () => Date } = {},
) {
  const { url, endpoints, token } = await syncConfig(input, fetcher);
  const reports = await Promise.all(endpoints.map((endpoint) => fetchReport(endpoint, url, token, fetcher)));
  const fetchedAt = now().toISOString();
  const snapshots = reports.map(({ endpoint, report, payloadJson }): SemonAnalyticsSnapshot => ({
    endpoint, schemaVersion: report.schema, payloadJson, fetchedAt,
    asiSnapshot: "snapshot" in report ? report.snapshot : report.asiSnapshot,
    generatedAt: "generated_at_utc" in report ? report.generated_at_utc : report.generatedAt,
  }));
  const parity = reports.flatMap(({ report }) => {
    switch (report.schema) {
      case "semon-analytics-spend/v1": return [spendParity(store, report, fetchedAt)];
      case "semon-owner-interactions/v1": return [ownerInteractionParity(store, report, fetchedAt)];
      default: return [];
    }
  });
  const saved = store.recordSemonAnalyticsSync(snapshots, parity, fetchedAt);
  return { snapshots: saved.map(metadata), paritySamples: parity.length };
}
