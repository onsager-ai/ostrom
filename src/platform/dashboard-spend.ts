import { dashboardSpendWindows } from "./types.ts";
import type { DashboardSpendEstimate, SpendMethodTokens } from "./types.ts";

// The digest prices each day, model, context band and cache treatment independently.
export const dashboardSpendSql = `WITH steps AS (
  SELECT f.date_key, f.ts, f.model_key, f.cache_unknown, f.usd_est,
    CASE WHEN f.prompt_size_tokens > 272000 THEN 272000
         WHEN f.prompt_size_tokens > 100000 THEN 100000 ELSE 0 END AS context_threshold,
    f.input_tokens, f.output_tokens, f.cache_read_tokens, f.cache_write_5m_tokens, f.cache_write_1h_tokens
  FROM fact_step f JOIN dim_session s USING (session_uid)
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
  FROM fact_turn t JOIN dim_session s USING (session_uid)
  WHERE s.harness_key = 'antigravity' AND t.run_id IS NOT NULL
    AND t.started_at >= CAST(? AS TIMESTAMPTZ) AND t.started_at < CAST(? AS TIMESTAMPTZ)
)
SELECT 'step', date_key, model_key, coalesce(cache_unknown, false), context_threshold, true,
  sum(coalesce(input_tokens, 0)), sum(coalesce(output_tokens, 0)),
  sum(coalesce(cache_read_tokens, 0)), sum(coalesce(cache_write_5m_tokens, 0)),
  sum(coalesce(cache_write_1h_tokens, 0)), sum(usd_est), epoch_ms(max(ts)),
  coalesce(sum(input_tokens + output_tokens + cache_read_tokens + cache_write_5m_tokens + cache_write_1h_tokens), 0)
FROM steps GROUP BY date_key, model_key, cache_unknown, context_threshold, usd_est IS NOT NULL
UNION ALL
SELECT 'antigravity', date_key, model_key, false, 0, has_executed_model,
  sum(input_tokens), sum(output_tokens), sum(cache_read_tokens), 0, 0, sum(usd_est), epoch_ms(max(started_at)),
  sum(input_tokens + output_tokens + cache_read_tokens + cache_creation_tokens)
FROM turns GROUP BY date_key, model_key, has_executed_model, usd_est IS NOT NULL`;

// Semon digest_cost_readout.py uses models.dev a12a641a9ac6d05316962d69b8e034e93af7e650
// and dated Gemini list rates. Rates are USD per million (input, read, 5m, 1h, output).
type Rates = readonly [number, number, number, number, number];
const rates = new Map<string, Rates>([
  ["claude-haiku-5-5", [0.10, 0.01, 0.125, 0.20, 0.50]],
  ["claude-haiku-5-5>100000", [0.50, 0.05, 0.625, 1, 2.50]],
  ["claude-opus-5-5", [4, 0.20, 5, 8, 20]],
  ["claude-sonnet-5-5", [2, 0.10, 2.50, 4, 10]],
  ["gpt-5.6-terra", [2, 0.20, 0, 0, 12]],
  ["gpt-6-luna", [0.10, 0.01, 0, 0, 0.50]],
  ["gpt-6.1-sol", [2, 0.10, 0, 0, 10]],
  ["gpt-6.1-terra", [1, 0.05, 0, 0, 5]],
  ["gpt-6.2-sol", [2, 0.10, 0, 0, 10]],
  ["gpt-6.2-astra", [8, 0.40, 0, 0, 40]],
  ["gemini-4-neon", [3, 0.15, 0, 0, 15]],
  ["gemini-4-hydrogen", [1.50, 0.075, 0, 0, 7.50]],
  ["gemini-4-argon-promo", [2, 0.10, 0, 0, 10]],
  ["gemini-4-argon", [4, 0.20, 0, 0, 20]],
]);
const methods = ["exact", "proxy", "range"] as const;

export const spendDateKey = (iso: string) => Number(iso.slice(0, 10).replaceAll("-", ""));
const count = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

function priceRow(row: unknown[]) {
  const [kind, day, rawModel, cacheUnknown, context, executed, input, output, read, write5m, write1h, usd, at, tokens] = row;
  if (row.length !== 14 || (kind !== "antigravity" && kind !== "step") || !count(day) || typeof rawModel !== "string"
    || typeof cacheUnknown !== "boolean" || !count(context) || typeof executed !== "boolean"
    || !count(input) || !count(output) || !count(read) || !count(write5m) || !count(write1h) || !count(at) || !count(tokens)
    || (usd !== null && (typeof usd !== "number" || !Number.isFinite(usd) || usd < 0))) {
    throw new Error("invalid Semon dashboard spend group");
  }
  const usage = { kind, day, at, tokens };
  if (usd !== null) return { ...usage, usd, method: executed ? "exact" as const : "proxy" as const };
  const model = rawModel.replace(/^(?:onsager\/codex\/|onsager\/auto\/|group\/auto-|codex\/)/, "");
  const rateKey = model === "gemini-4-argon" && day <= 20261130 ? "gemini-4-argon-promo"
    : model === "claude-haiku-5-5" && context >= 100000 ? "claude-haiku-5-5>100000" : model;
  const rate = rates.get(rateKey);
  if (!rate || !tokens) return { ...usage, usd: null, method: null };
  const [fresh, cached, shortWrite, longWrite, generated] = rate;
  const longCodex = model.startsWith("gpt-") && context >= 272000;
  const inputRate = fresh * (longCodex ? 2 : 1);
  const readRate = cached * (longCodex ? 2 : 1);
  const outputUsd = output * generated * (longCodex ? 1.5 : 1);
  const usdPerMillion = cacheUnknown ? input * (readRate + inputRate) / 2 + outputUsd
    : input * inputRate + read * readRate + write5m * shortWrite + write1h * longWrite + outputUsd;
  return { ...usage, usd: usdPerMillion / 1_000_000, method: cacheUnknown ? "range" as const : "proxy" as const };
}

export function estimateDashboardSpend(now: string, rows: unknown[][]): DashboardSpendEstimate {
  const usage = rows.map(priceRow);
  const today = spendDateKey(now);
  const midnight = Date.parse(now.slice(0, 10));
  const factAt = usage.reduce((at, row) => row.day === today && row.kind === "step" ? Math.max(at, row.at) : at, 0);
  const turnAt = usage.reduce((at, row) => row.day === today && row.kind === "antigravity" ? Math.max(at, row.at) : at, 0);
  const elapsed = (factAt || turnAt) - midnight;
  const day = new Date(now);
  const monthlyUsd = 250;
  const dailyUsd = monthlyUsd / new Date(Date.UTC(day.getUTCFullYear(), day.getUTCMonth() + 1, 0)).getUTCDate();
  return {
    windows: dashboardSpendWindows(now).map((window) => {
      const since = spendDateKey(window.since);
      const methodTokens: SpendMethodTokens = { exact: 0, proxy: 0, range: 0 };
      let usdEst = 0;
      for (const row of usage) {
        if (row.day < since || (row.day === today) !== (window.key === "today")) continue;
        if (row.method === null || row.usd === null) {
          if (row.tokens) return window;
          continue;
        }
        methodTokens[row.method] += row.tokens;
        usdEst += row.usd;
      }
      return { ...window, usdEst, methodTokens };
    }),
    planSpend: { monthlyUsd, dailyUsd, todayUsd: elapsed >= 600_000 ? dailyUsd * elapsed / 86_400_000 : null },
  };
}

export function spendMethodShares(tokens: SpendMethodTokens | null): SpendMethodTokens | null {
  if (tokens === null) return null;
  const total = methods.reduce((sum, method) => sum + BigInt(tokens[method]), 0n);
  if (total === 0n) return null;
  const shares = { exact: 0, proxy: 0, range: 0 };
  const remainders = methods.map((method) => {
    const scaled = BigInt(tokens[method]) * 10_000n;
    shares[method] = Number(scaled / total);
    return { method, remainder: scaled % total };
  }).sort((a, b) => a.remainder > b.remainder ? -1 : a.remainder < b.remainder ? 1 : 0);
  const remaining = 10_000 - shares.exact - shares.proxy - shares.range;
  for (const { method } of remainders.slice(0, remaining)) shares[method]++;
  return { exact: shares.exact / 100, proxy: shares.proxy / 100, range: shares.range / 100 };
}
