import { dashboardSpendWindows } from "./types.ts";
import type { DashboardSpendEstimate, SpendMethodShares, SpendMethodTokens } from "./types.ts";

// The digest prices each day, model, context band and cache treatment independently.
export function dashboardSpendSql(rates: DashboardRate[]): string {
  const thresholds = [...new Set(rates.map(({ threshold }) => threshold).filter((threshold) => threshold > 0))]
    .sort((a, b) => b - a);
  const contextBand = thresholds.length === 0 ? "0" : `CASE ${thresholds.map((threshold) =>
    `WHEN f.prompt_size_tokens > ${threshold} THEN ${threshold}`).join(" ")} ELSE 0 END`;
  return `WITH steps AS (
  SELECT f.date_key, f.ts, f.model_key, f.cache_unknown, f.exact_usd,
    ${contextBand} AS context_threshold,
    f.input_tokens, f.output_tokens, f.cache_read_tokens, f.cache_write_5m_tokens, f.cache_write_1h_tokens
  FROM v_step_cost f JOIN dim_session s USING (session_uid)
  WHERE f.usage_owner = 'exclusive' AND s.harness_key IN ('claude', 'codex')
    AND f.date_key BETWEEN CAST(? AS INTEGER) AND CAST(? AS INTEGER)
    AND f.ts < CAST(? AS TIMESTAMPTZ)
), turns AS (
  SELECT CAST(strftime(t.started_at, '%Y%m%d') AS INTEGER) AS date_key,
    t.started_at, coalesce(t.executed_model, t.selected_model, 'unknown') AS model_key,
    t.executed_model IS NOT NULL AS has_executed_model, t.usd_est,
    greatest(0, coalesce(t.input_tokens, 0) - coalesce(t.cached_input_tokens, 0)
      - coalesce(t.cache_creation_tokens, 0)) AS input_tokens,
    coalesce(t.output_tokens, 0) AS output_tokens,
    coalesce(t.cached_input_tokens, 0) AS cache_read_tokens,
    coalesce(t.cache_creation_tokens, 0) AS cache_creation_tokens
  FROM v_turn_cost t JOIN dim_session s USING (session_uid)
  WHERE s.harness_key = 'antigravity' AND t.run_id IS NOT NULL
    AND t.started_at >= CAST(? AS TIMESTAMPTZ) AND t.started_at < CAST(? AS TIMESTAMPTZ)
)
SELECT 'step', date_key, model_key, coalesce(cache_unknown, false), context_threshold, true,
  sum(coalesce(input_tokens, 0)), sum(coalesce(output_tokens, 0)),
  sum(coalesce(cache_read_tokens, 0)), sum(coalesce(cache_write_5m_tokens, 0)),
  sum(coalesce(cache_write_1h_tokens, 0)), sum(exact_usd), epoch_ms(min(ts)), epoch_ms(max(ts)),
  sum(coalesce(input_tokens, 0) + coalesce(output_tokens, 0) + coalesce(cache_read_tokens, 0)
    + coalesce(cache_write_5m_tokens, 0) + coalesce(cache_write_1h_tokens, 0))
FROM steps GROUP BY date_key, model_key, cache_unknown, context_threshold, exact_usd IS NOT NULL
UNION ALL
SELECT 'antigravity', date_key, model_key, false, 0, has_executed_model,
  sum(input_tokens), sum(output_tokens), sum(cache_read_tokens), 0, 0, sum(usd_est), epoch_ms(min(started_at)), epoch_ms(max(started_at)),
  sum(input_tokens + output_tokens + cache_read_tokens + cache_creation_tokens)
FROM turns GROUP BY date_key, model_key, has_executed_model, usd_est IS NOT NULL`;
}

const rateKinds = ["input", "output", "cache_read", "cache_write_5m", "cache_write_1h"] as const;
type RateKind = typeof rateKinds[number];
interface DashboardRate {
  provider: string;
  model: string;
  kind: RateKind;
  threshold: number;
  usd: number;
  from: number;
  to: number;
}
const methods = ["exact", "proxy", "range"] as const;

export const spendDateKey = (iso: string) => Number(iso.slice(0, 10).replaceAll("-", ""));
const count = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
const isRateKind = (value: unknown): value is RateKind => rateKinds.some((kind) => kind === value);
const isUsd = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value) && value >= 0;

export function parseDashboardRates(rows: unknown[][]): DashboardRate[] {
  return rows.map((row) => {
    const [provider, model, kind, threshold, unit, usd, from, to] = row;
    if (row.length !== 8 || typeof provider !== "string" || !provider || typeof model !== "string" || !model
      || !isRateKind(kind) || (threshold !== null && !count(threshold)) || unit !== "mtok" || !isUsd(usd)
      || !count(from) || (to !== null && (!count(to) || to <= from))) {
      throw new Error("invalid Semon dashboard price row");
    }
    return { provider, model, kind, threshold: threshold ?? 0, usd, from, to: to ?? Infinity };
  });
}

function rateFor(rates: DashboardRate[], kind: RateKind, firstAt: number, lastAt: number): number | null {
  const relevant = rates.filter((rate) => rate.kind === kind);
  const active = relevant.filter((rate) => rate.from <= firstAt);
  const best = active.sort((a, b) => b.threshold - a.threshold || b.from - a.from || b.to - a.to)[0];
  if (!best || best.to <= lastAt) return null;
  // A grouped cohort that crosses a rate change cannot be priced at a single rate.
  if (relevant.some((rate) => rate.usd !== best.usd && (rate.threshold > best.threshold
    || (rate.threshold === best.threshold && rate.from >= best.from)))) return null;
  return best.usd;
}

function priceRow(row: unknown[], ratesByModel: Map<string, DashboardRate[]>) {
  const [kind, day, rawModel, cacheUnknown, context, executed,
    input, output, read, write5m, write1h, usd, firstAt, lastAt, tokens] = row;
  if (row.length !== 15 || (kind !== "antigravity" && kind !== "step") || !count(day) || typeof rawModel !== "string"
    || typeof cacheUnknown !== "boolean" || !count(context) || typeof executed !== "boolean"
    || !count(input) || !count(output) || !count(read) || !count(write5m) || !count(write1h)
    || !count(firstAt) || !count(lastAt) || lastAt < firstAt || !count(tokens) || (usd !== null && !isUsd(usd))) {
    throw new Error("invalid Semon dashboard spend group");
  }
  const usage = { day, tokens };
  if (usd !== null) return { ...usage, usd, method: executed ? "exact" as const : "proxy" as const };
  const unpriced = { ...usage, usd: null, method: null };
  // Antigravity reports cache creation without the TTL needed to choose the write rate.
  if (!tokens || tokens > input + output + read + write5m + write1h) return unpriced;
  const model = rawModel.replace(/^(?:onsager\/codex\/|onsager\/auto\/|group\/auto-|codex\/)/, "");
  const rates = (ratesByModel.get(model) ?? []).filter((rate) =>
    rate.threshold <= context && rate.to > firstAt && rate.from <= lastAt);
  if (new Set(rates.map(({ provider }) => provider)).size !== 1) return unpriced;
  const weights = [cacheUnknown ? input / 2 : input, output, read + (cacheUnknown ? input / 2 : 0), write5m, write1h];
  let total = 0;
  for (const [index, rateKind] of rateKinds.entries()) {
    const weight = weights[index]!;
    if (!weight) continue;
    const rate = rateFor(rates, rateKind, firstAt, lastAt);
    if (rate === null) return unpriced;
    total += weight / 1_000_000 * rate;
  }
  return { ...usage, usd: total, method: cacheUnknown ? "range" as const : "proxy" as const };
}

export function estimateDashboardSpend(now: string, rows: unknown[][], rates: DashboardRate[]): DashboardSpendEstimate {
  const ratesByModel = new Map<string, DashboardRate[]>();
  for (const rate of rates) {
    const modelRates = ratesByModel.get(rate.model);
    if (modelRates) modelRates.push(rate);
    else ratesByModel.set(rate.model, [rate]);
  }
  const usage = rows.map((row) => priceRow(row, ratesByModel));
  const today = spendDateKey(now);
  return {
    windows: dashboardSpendWindows(now).map((window) => {
      const since = spendDateKey(window.since);
      const methodTokens: SpendMethodTokens = { exact: 0, proxy: 0, range: 0 };
      let usdEst = 0;
      let unpricedTokens = 0;
      for (const row of usage) {
        if (row.day < since || (row.day === today) !== (window.key === "today")) continue;
        if (row.method === null) {
          unpricedTokens += row.tokens;
          continue;
        }
        methodTokens[row.method] += row.tokens;
        usdEst += row.usd;
      }
      if (!isUsd(usdEst) || ![...Object.values(methodTokens), unpricedTokens].every(count)) {
        throw new Error("invalid Semon dashboard spend total");
      }
      const pricedTokens = methodTokens.exact + methodTokens.proxy + methodTokens.range;
      return {
        ...window,
        usdEst: pricedTokens > 0 ? usdEst : unpricedTokens > 0 ? null : 0,
        methodTokens,
        unpricedTokens,
      };
    }),
  };
}

export function spendMethodShares(tokens: SpendMethodTokens | null, unpricedTokens = 0): SpendMethodShares | null {
  if (tokens === null) return null;
  const categories = [...methods, "unpriced"] as const;
  const counts = { ...tokens, unpriced: unpricedTokens };
  const total = categories.reduce((sum, category) => sum + BigInt(counts[category]), 0n);
  if (total === 0n) return null;
  const shares = { exact: 0, proxy: 0, range: 0, unpriced: 0 };
  const remainders = categories.map((category) => {
    const scaled = BigInt(counts[category]) * 10_000n;
    shares[category] = Number(scaled / total);
    return { category, remainder: scaled % total };
  }).sort((a, b) => a.remainder > b.remainder ? -1 : a.remainder < b.remainder ? 1 : 0);
  const remaining = 10_000 - shares.exact - shares.proxy - shares.range - shares.unpriced;
  for (const { category } of remainders.slice(0, remaining)) shares[category]++;
  return { exact: shares.exact / 100, proxy: shares.proxy / 100, range: shares.range / 100,
    ...(unpricedTokens > 0 ? { unpriced: shares.unpriced / 100 } : {}) };
}
