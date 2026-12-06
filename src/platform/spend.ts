import { execFile } from "node:child_process";
import { promisify } from "node:util";

import { dashboardSpendSql, estimateDashboardSpend, parseDashboardRates, spendDateKey } from "./dashboard-spend.ts";
import type { PlatformStore } from "./store.ts";
import { budgetPeriods, dashboardSpendWindows, isSemonKey, spendWindow } from "./types.ts";
import type { SemonPricingPilotReport, SemonSessionIdentity, SpendBucketRollup, SpendRollup, SpendSnapshot } from "./types.ts";

export class SemonPricingPilotValidationError extends Error {}

type ReportObject = Record<string, unknown>;

function reportObject(value: unknown): value is ReportObject {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    && Object.getPrototypeOf(value) === Object.prototype;
}

function reportField<T>(
  row: ReportObject, key: string, accepts: (value: unknown) => value is T, path = key,
): T {
  const value = row[key];
  if (Object.hasOwn(row, key) && accepts(value)) return value;
  throw new SemonPricingPilotValidationError(`invalid Semon pricing pilot ${path}`);
}

function reportCount(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function reportUsd(value: unknown): value is number | null {
  return value === null || (typeof value === "number" && Number.isFinite(value) && value >= 0);
}

function reportPercent(value: unknown): value is number | null {
  return reportUsd(value) && (value === null || value <= 100);
}

function reportUtc(value: unknown): value is string {
  return typeof value === "string"
    && /^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,6})?(?:Z|\+00:00)$/.test(value)
    && new Date(`${value.slice(0, 10)}T00:00:00Z`).toJSON()?.slice(0, 10) === value.slice(0, 10);
}

// scripts/pricing/requested_route_pilot.py at the pinned Semon revision in types.ts.
export function parseSemonPricingPilotReport(value: unknown): SemonPricingPilotReport {
  if (!reportObject(value)) throw new SemonPricingPilotValidationError("expected a Semon pricing pilot JSON object");
  const read = <T>(key: string, accepts: (field: unknown) => field is T) => reportField(value, key, accepts);
  const since = read("since_utc", reportUtc);
  const until = read("until_utc", reportUtc);
  // Compare the UTC timestamps without dropping Python's fractional microseconds.
  const utcKey = (timestamp: string) =>
    timestamp.slice(0, 19) + timestamp.replace(/(?:Z|\+00:00)$/, "").slice(20).padEnd(6, "0");
  if (utcKey(since) >= utcKey(until)) throw new SemonPricingPilotValidationError("Semon pricing pilot window must be nonempty");

  const causes = read("unvalued_tokens_by_cause", reportObject);
  const unvalued = Object.fromEntries(Object.entries(causes).map(([cause, entry]) => {
    const path = `unvalued_tokens_by_cause.${cause}`;
    if (!reportObject(entry)) throw new SemonPricingPilotValidationError(`invalid Semon pricing pilot ${path}`);
    return [cause, {
      tokens: reportField(entry, "tokens", reportCount, `${path}.tokens`),
      steps: reportField(entry, "steps", reportCount, `${path}.steps`),
      supported: reportField(entry, "supported", (field) => typeof field === "boolean", `${path}.supported`),
    }] as const;
  }));

  return {
    cohort: read("cohort", (field) => typeof field === "string"),
    scenario: read("scenario", (field) => typeof field === "string"),
    since_utc: since,
    until_utc: until,
    asi_snapshot: read("asi_snapshot", (field) => typeof field === "string"),
    eligible_steps: read("eligible_steps", reportCount),
    eligible_tokens: read("eligible_tokens", reportCount),
    supported_tokens: read("supported_tokens", reportCount),
    unsupported_tokens: read("unsupported_tokens", reportCount),
    unsupported_token_share_pct: read("unsupported_token_share_pct", reportPercent),
    supported_unpriced_tokens: read("supported_unpriced_tokens", reportCount),
    verified_tokens: read("verified_tokens", reportCount),
    verified_native_list_usd: read("verified_native_list_usd", reportUsd),
    verified_token_coverage_pct: read("verified_token_coverage_pct", reportPercent),
    raw_verified_token_coverage_pct: read("raw_verified_token_coverage_pct", reportPercent),
    requested_route_standard_list_scenario_usd: read("requested_route_standard_list_scenario_usd", reportUsd),
    incremental_scenario_steps: read("incremental_scenario_steps", reportCount),
    incremental_scenario_tokens: read("incremental_scenario_tokens", reportCount),
    plain_codex_estimate_label: read("plain_codex_estimate_label", (field) => typeof field === "string"),
    plain_codex_estimate_usd: read("plain_codex_estimate_usd", reportUsd),
    plain_codex_estimate_steps: read("plain_codex_estimate_steps", reportCount),
    plain_codex_estimate_tokens: read("plain_codex_estimate_tokens", reportCount),
    verified_or_scenario_tokens: read("verified_or_scenario_tokens", reportCount),
    verified_or_scenario_token_coverage_pct: read("verified_or_scenario_token_coverage_pct", reportPercent),
    verified_or_scenario_95_pct_gate_met: read("verified_or_scenario_95_pct_gate_met",
      (field) => field === null || typeof field === "boolean"),
    raw_verified_or_scenario_token_coverage_pct: read("raw_verified_or_scenario_token_coverage_pct", reportPercent),
    unvalued_tokens_by_cause: unvalued,
    rate_history_fingerprint: read("rate_history_fingerprint",
      (field): field is string | null => field === null || (typeof field === "string" && /^[0-9a-f]{64}$/.test(field))),
    billing_mode: read("billing_mode", (field) => field === null || typeof field === "string"),
    reported_usd: read("reported_usd", reportUsd),
  };
}

export type SpendLookup =
  | { status: "available"; snapshot: Readonly<SpendSnapshot> }
  | { status: "not_found" | "invalid_session" | "unavailable"; snapshot: null };

export interface SpendSource {
  getSnapshot(sessionUid: string): Promise<SpendLookup>;
}

export function unavailableSpendSource(): SpendSource {
  return { getSnapshot: async () => ({ status: "unavailable", snapshot: null }) };
}

type SemonRunner = (bin: string, args: string[]) => Promise<string>;

const exec = promisify(execFile);
const runSemon: SemonRunner = async (bin, args) => {
  const { stdout } = await exec(bin, args, { timeout: 5_000, maxBuffer: 1024 * 1024 });
  return stdout;
};

const factFields = [
  "input_tokens", "output_tokens", "cache_read_tokens", "cache_write_5m_tokens", "cache_write_1h_tokens",
  "usd_est", "reported_usd", "usage_complete",
] as const;
const identityFields = ["origin_namespace", "native_harness", "native_session_id"];
const invalidSession = { status: "invalid_session", snapshot: null } as const;
const unavailable = { status: "unavailable", snapshot: null } as const;

interface SemonQuery {
  rows: unknown[][];
  snapshot?: unknown;
  snapshot_id?: unknown;
  as_of?: unknown;
  coverage?: unknown;
  truncated: boolean;
}

async function readSemonSchema(bin: string, run: SemonRunner): Promise<Map<string, Set<string>>> {
  type Relation = { name: string; columns: { name: string }[] };
  const result = JSON.parse(await run(bin, ["query", "schema"])) as {
    tables?: Relation[];
    views?: Relation[];
  } | null;
  const { tables, views } = result ?? {};
  if (!Array.isArray(tables) && !Array.isArray(views)) throw new Error("unsupported Semon schema");
  const schema = new Map<string, Set<string>>();
  for (const relations of [tables, views]) {
    if (!Array.isArray(relations)) continue;
    for (const { name, columns } of relations) {
      const fields = schema.get(name) ?? new Set<string>();
      for (const column of columns) fields.add(column.name);
      schema.set(name, fields);
    }
  }
  return schema;
}

function requireSemonFields(schema: Map<string, Set<string>>, table: string, required: readonly string[]): Set<string> {
  const fields = schema.get(table);
  if (fields === undefined || !required.every((column) => fields.has(column))) throw new Error("unsupported Semon schema");
  return fields;
}

async function readSemonQuery(bin: string, run: SemonRunner, sql: string, params: string[] = [], limit = 2): Promise<SemonQuery> {
  const stdout = await run(bin, ["query", "sql", sql, ...params]);
  let result: SemonQuery;
  try {
    result = JSON.parse(stdout) as SemonQuery;
  } catch {
    throw new Error("invalid Semon query JSON");
  }
  if (result?.truncated === true || (result?.rows?.length ?? 0) > limit) throw new Error("Semon query exceeded its row limit");
  if (result?.truncated !== false || !Array.isArray(result.rows)
    || !result.rows.every(Array.isArray)) throw new Error("invalid Semon query result");
  return result;
}

const rollupSql = `SELECT
  count(DISTINCT session_uid) AS session_count,
  count(*) FILTER (WHERE usage_owner = 'exclusive') AS exclusive_steps,
  count(*) FILTER (WHERE usage_owner = 'exclusive' AND price_basis = 'exact') AS priced_steps,
  count(*) FILTER (WHERE usage_owner = 'exclusive' AND price_basis <> 'exact') AS unpriced_steps,
  count(*) FILTER (WHERE usage_owner <> 'exclusive') AS non_exclusive_steps,
  sum(exact_usd) FILTER (WHERE usage_owner = 'exclusive' AND price_basis = 'exact') AS priced_usd_est
FROM v_step_cost
WHERE epoch_ms(ts) >= ? AND epoch_ms(ts) < ?`;

const bucketSql = (granularity: "day" | "hour") => `SELECT
  strftime(ts, '${granularity === "day" ? "%Y-%m-%d" : "%Y-%m-%dT%H"}') AS bucket,
  count(*) FILTER (WHERE price_basis = 'exact') AS priced_steps,
  count(*) FILTER (WHERE price_basis <> 'exact') AS unpriced_steps,
  sum(exact_usd) FILTER (WHERE price_basis = 'exact') AS priced_usd_est
FROM v_step_cost WHERE usage_owner = 'exclusive' AND epoch_ms(ts) >= ? AND epoch_ms(ts) < ?
GROUP BY bucket ORDER BY bucket`;

const priceFields = ["provider", "model", "rate_kind", "threshold_tokens", "unit", "usd_per_unit",
  "valid_from", "valid_to", "speed", "service_tier"] as const;
const dashboardPriceSql = `SELECT provider, model, rate_kind, threshold_tokens, unit, usd_per_unit,
  epoch_ms(valid_from), epoch_ms(valid_to)
FROM dim_price
WHERE unit = 'mtok' AND rate_kind IN ('input', 'output', 'cache_read', 'cache_write_5m', 'cache_write_1h')
  AND speed IS NULL AND (service_tier IS NULL OR service_tier = 'standard')
  AND (valid_to IS NULL OR valid_to > CAST(? AS TIMESTAMPTZ)) AND valid_from < CAST(? AS TIMESTAMPTZ)
GROUP BY ALL`;

export async function querySemonTeamRollups(bin: string, now: Date | string, run: SemonRunner = runSemon): Promise<SpendRollup[]> {
  const schema = await readSemonSchema(bin, run);
  requireSemonFields(schema, "v_step_cost", [
    "session_uid", "ts", "usage_owner", "price_basis", "exact_usd", "price_version",
  ]);
  const rollups: SpendRollup[] = [];
  for (const period of budgetPeriods) {
    const { since, until } = spendWindow(period, now);
    const params = JSON.stringify([Date.parse(since), Date.parse(until)]);
    const result = await readSemonQuery(bin, run, rollupSql, ["--params", params]);
    const row = result.rows[0];
    if (result.rows.length !== 1 || row?.length !== 6) throw new Error("invalid Semon spend rollup result");
    const sessionCount = rollupCount(row[0]);
    const unpricedCount = rollupCount(row[3]);
    const incompleteCount = rollupCount(unpricedCount + rollupCount(row[4]));
    const usdEst = money(row[5], 0);
    rollups.push({
      scopeKind: "team", scopeId: null, period, source: "semon", since, until, sessionCount, unpricedCount, incompleteCount,
      usdEst, sourceReportedUsd: null, billedUsd: null, preferredUsd: usdEst,
      // One origin's priced exclusive steps cannot establish complete team spend.
      coverage: "partial", snapshotId: metadata(result.snapshot_id ?? result.snapshot),
      asOf: metadata(result.as_of), observedAt: until,
    });
  }
  const observedAt = new Date(now).toISOString();
  const buckets: SpendBucketRollup[] = [];
  for (const [granularity, limit] of [["day", 100], ["hour", 60]] as const) {
    const since = granularity === "day"
      ? Date.parse(`${observedAt.slice(0, 10)}T00:00:00Z`) - (90 - 1) * 86_400_000
      : Math.floor(Date.parse(observedAt) / 3_600_000) * 3_600_000 - (48 - 1) * 3_600_000;
    const until = granularity === "day"
      ? Date.parse(`${observedAt.slice(0, 10)}T00:00:00Z`) + 86_400_000
      : Math.floor(Date.parse(observedAt) / 3_600_000) * 3_600_000 + 3_600_000;
    const result = await readSemonQuery(bin, async (bin, args) => {
      try {
        return await run(bin, args);
      } catch {
        throw new Error("Semon spend bucket query failed");
      }
    }, bucketSql(granularity),
      ["--limit", String(limit), "--params", JSON.stringify([since, until])], limit);
    for (const row of result.rows) {
      if (row.length !== 4 || typeof row[0] !== "string"
        || !new RegExp(granularity === "day" ? "^\\d{4}-\\d{2}-\\d{2}$" : "^\\d{4}-\\d{2}-\\d{2}T(?:[01]\\d|2[0-3])$").test(row[0])) {
        throw new Error("invalid Semon spend bucket result");
      }
      const pricedSteps = rollupCount(row[1]);
      buckets.push({ granularity, bucket: row[0], source: "semon", pricedSteps,
        unpricedSteps: rollupCount(row[2]), pricedUsd: pricedSteps === 0 ? null : money(row[3], 0), observedAt });
    }
  }
  rollups.find(({ period }) => period === "daily")!.buckets = buckets;
  const fullEstimateFields = [
    ["v_step_cost", ["date_key", "model_key", "cache_unknown", "prompt_size_tokens", "exact_usd", ...factFields.slice(0, 5)]],
    ["dim_session", ["session_uid", "harness_key"]],
    ["v_turn_cost", ["session_uid", "started_at", "run_id", "executed_model", "selected_model", "input_tokens",
      "output_tokens", "cached_input_tokens", "cache_creation_tokens", "usd_est"]],
    ["dim_price", priceFields],
  ] as const;
  try {
    for (const [table, fields] of fullEstimateFields) {
      requireSemonFields(schema, table, fields);
    }
    const observedAt = new Date(now).toISOString();
    const start = dashboardSpendWindows(observedAt).find(({ key }) => key === "30d")!.since;
    const limit = 10_000;
    // A CLI error can include raw SQL output. Keep it out of logs.
    const query = (label: string, sql: string, params: string) => readSemonQuery(bin, async (bin, args) => {
      try {
        return await run(bin, args);
      } catch {
        throw new Error(`Semon ${label} query failed`);
      }
    }, sql, ["--limit", String(limit), "--params", params], limit);
    const prices = await query("dashboard price", dashboardPriceSql, JSON.stringify([start, observedAt]));
    const rates = parseDashboardRates(prices.rows);
    const params = JSON.stringify([spendDateKey(start), spendDateKey(observedAt), observedAt, start, observedAt]);
    const result = await query("dashboard usage", dashboardSpendSql(rates), params);
    rollups.find(({ period }) => period === "daily")!.dashboardEstimate = estimateDashboardSpend(observedAt, result.rows, rates);
  } catch (error) {
    console.warn(`Dashboard spend estimate unavailable: ${error instanceof Error ? error.message : "unknown error"}`);
  }
  return rollups;
}

export class SemonCliSpendSource implements SpendSource {
  private readonly bin: string;
  private readonly run: SemonRunner;
  private schema: Map<string, Set<string>> | undefined;

  constructor(bin: string, run: SemonRunner = runSemon) {
    this.bin = bin;
    this.run = run;
  }

  private async fields(table: string, required: readonly string[]): Promise<Set<string>> {
    this.schema ??= await readSemonSchema(this.bin, this.run);
    return requireSemonFields(this.schema, table, required);
  }

  private async query(sql: string): Promise<SemonQuery> {
    return readSemonQuery(this.bin, this.run, sql);
  }

  async supportsSessionIdentity(): Promise<boolean> {
    try {
      await this.fields("dim_session", ["session_uid", ...identityFields]);
      return true;
    } catch {
      return false;
    }
  }

  async resolveSessionUid({ originNamespace, nativeHarness, nativeSessionId }: SemonSessionIdentity): Promise<string | null> {
    const values = [originNamespace, nativeHarness, nativeSessionId];
    if (!values.every(isSemonKey)) return null;
    try {
      await this.fields("dim_session", ["session_uid", ...identityFields]);
      const where = identityFields.map((field, index) => `${field} = '${values[index]}'`).join(" AND ");
      const { rows } = await this.query(`SELECT session_uid FROM dim_session WHERE ${where} LIMIT 2`);
      const uid = rows[0]?.[0];
      return rows.length === 1 && typeof uid === "string" && isSemonKey(uid) ? uid : null;
    } catch {
      return null;
    }
  }

  async getSnapshot(sessionUid: string): Promise<SpendLookup> {
    if (!isSemonKey(sessionUid)) return invalidSession;
    let result: SemonQuery;
    try {
      const fields = await this.fields("fact_session", ["session_uid", ...factFields]);
      const billed = fields.has("billed_usd") ? "billed_usd" : "NULL";
      const coverage = fields.has("coverage") ? "coverage"
        : fields.has("source_status") && fields.has("computation_status")
          ? "CASE WHEN source_status <> 'complete' OR computation_status <> 'current' THEN 'partial' END"
          : "NULL";
      const asOf = fields.has("as_of") ? "as_of" : "NULL";
      result = await this.query(`SELECT ${factFields.join(", ")}, ${billed}, ${coverage}, ${asOf}
        FROM fact_session WHERE session_uid = '${sessionUid}' LIMIT 2`);
    } catch {
      return unavailable;
    }
    try {
      const row = result.rows[0];
      if (row === undefined) return { status: "not_found", snapshot: null };
      if (result.rows.length !== 1 || row.length !== 11 || typeof row[7] !== "boolean") return invalidSession;
      const [inputTokens, outputTokens, read, write5m, write1h] = row.slice(0, 5).map(tokenCount);
      const cached = [read, write5m, write1h];
      const cachedTokens = cached.some((count) => count == null) ? null
        : cached.reduce<number>((total, count) => total + (count ?? 0), 0);
      if (cachedTokens !== null && !Number.isSafeInteger(cachedTokens)) return invalidSession;
      return { status: "available", snapshot: {
        sessionUid, source: "semon", inputTokens: inputTokens ?? null, outputTokens: outputTokens ?? null, cachedTokens,
        usdEst: money(row[5]), sourceReportedUsd: money(row[6]), billedUsd: money(row[8]),
        coverage: metadata(row[9] ?? result.coverage) ?? (row[7] ? "complete" : "partial"),
        asOf: metadata(row[10] ?? result.as_of), snapshotId: metadata(result.snapshot_id ?? result.snapshot), observedAt: new Date().toISOString(),
      } };
    } catch {
      return invalidSession;
    }
  }
}

function tokenCount(value: unknown): number | null {
  if (value === null) return null;
  if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) return value;
  throw new Error("invalid Semon token count");
}

function rollupCount(value: unknown): number {
  if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) return value;
  throw new Error("invalid Semon spend rollup count");
}

function money(value: unknown, min = -Infinity): number | null {
  if (value === null) return null;
  if (typeof value === "number" && Number.isFinite(value) && value >= min) return value;
  throw new Error("invalid Semon cost");
}

function metadata(value: unknown): string | null {
  if (value == null) return null;
  return typeof value === "string" ? value : JSON.stringify(value);
}

export async function refreshSpendSnapshots(
  store: PlatformStore, source: SpendSource, signal: AbortSignal,
): Promise<void> {
  const runs = store.listRuns();
  const unlinked = runs.filter((run) => run.semonSessionUid === null && run.semonIdentity !== null);
  const uids = new Set(runs.flatMap((run) => run.semonSessionUid === null ? [] : [run.semonSessionUid]));
  if (unlinked.length > 0 && source instanceof SemonCliSpendSource && await source.supportsSessionIdentity()) {
    for (const run of unlinked) {
      if (signal.aborted) return;
      if (run.semonIdentity === null) continue;
      const uid = await source.resolveSessionUid(run.semonIdentity);
      if (signal.aborted) return;
      if (uid !== null && store.linkRunSemonSession(run.id, uid, run.semonIdentity) !== null) uids.add(uid);
    }
  }
  const sessions = [...uids];
  for (const [index, uid] of sessions.entries()) {
    if (signal.aborted) return;
    const lookup = await source.getSnapshot(uid);
    if (signal.aborted) return;
    if (lookup.status === "unavailable") {
      store.markSemonRefreshFailed(sessions.slice(index));
      return;
    }
    if (lookup.status === "available") store.upsertSpendSnapshot(lookup.snapshot);
    else store.markSemonRefreshFailed([uid]);
  }
}
