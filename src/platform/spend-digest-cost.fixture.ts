import { offsetDay } from "./adoption.ts";

// Synthetic data in the shape of Semon's pinned digest_cost_readout.py output.
export function semonDigestCost(date = "2026-12-02", generated = `${date}T00:50:00.123456Z`) {
  const usage = (input: number, output: number, read: number, write: number, usd: number | null, prior: number, priorUsd: number | null) => ({
    input_tokens: input, output_tokens: output, cache_read_tokens: read, cache_write_tokens: write,
    total_tokens: input + output + read + write, usd_est: usd, prev_7d_daily_avg: { tokens: prior, usd_est: priorUsd },
  });
  const byLane = [
    { lane: "agent-workbench", ...usage(100, 30, 20, 10, 6, 70, 2) },
    { lane: "semon", ...usage(70, 10, 30, 0, 4, 60, 3) },
    { lane: "unknown", ...usage(20, 10, 0, 0, null, 0, null) },
  ];
  const byModel = [
    { harness: "antigravity", model: "gemini-pro", cache_unknown: false, priced_tokens: 0, ...usage(10, 10, 20, 0, null, 10, null) },
    { harness: "claude", model: "group/auto-claude", cache_unknown: true, priced_tokens: 0, ...usage(20, 10, 0, 0, null, 0, null) },
    { harness: "codex", model: "gpt-6.2-sol", cache_unknown: false, priced_tokens: 230, ...usage(160, 30, 30, 10, 10, 120, 5) },
  ];
  return {
    schema: "semon-digest-cost/v1",
    date_utc: date,
    generated_at_utc: generated,
    prev_7d_start_utc: offsetDay(date, -7),
    prev_7d_end_utc: offsetDay(date, -1),
    freshness: {
      snapshot: "fixture-snapshot", fact_step_max_ts_utc: `${date} 00:40:00.123456+00`, fact_step_lag_minutes: 10,
      antigravity_max_ts_utc: `${date}T00:45:00Z`, dim_repo_known_pct: 88.46,
    },
    by_lane: byLane,
    by_harness_model: byModel,
    pricing_coverage: {
      priced_pct: 230 / 3, priced_tokens: 230, total_tokens: 300, fact_step_priced_pct: 100 * 230 / 260,
      unpriced_by_cause: { unmatched_gateway_id: 0, alias: 0, cache_unknown: 30, missing_rate: 0,
        haiku_long_context: 0, antigravity_unpriced: 40 },
      prev_7d_priced_pct: 100 * 120 / 130, prev_7d_fact_step_priced_pct: 100,
    },
    top_drivers_today: [
      { label: "codex / gpt-6.2-sol", lane: "agent-workbench", harness: "codex", model: "gpt-6.2-sol", tokens: 160,
        usd_est: 6, priced_tokens: 160, unpriced_by_cause: {}, cause: "priced" },
      { label: "codex / gpt-6.2-sol", lane: "semon", harness: "codex", model: "gpt-6.2-sol", tokens: 70,
        usd_est: 4, priced_tokens: 70, unpriced_by_cause: {}, cause: "priced" },
      { label: "antigravity / gemini-pro", lane: "semon", harness: "antigravity", model: "gemini-pro", tokens: 40,
        usd_est: null, priced_tokens: 0, unpriced_by_cause: { antigravity_unpriced: 40 }, cause: "antigravity_unpriced" },
    ],
  };
}

export function semonDigestCostWithEstimates() {
  const report = semonDigestCost();
  const methods = { exact: { tokens: 160, usd_est: 6 }, "proxy:gpt-6.2-sol": { tokens: 30, usd_est: 1 } };
  return {
    ...report,
    pricing_coverage: {
      ...report.pricing_coverage, by_method: methods, exact_pct: 230 / 3,
      prev_7d: { unpriced_by_cause: { antigravity_unpriced: 70 }, exact_pct: 100 * 120 / 130 },
    },
    by_lane: report.by_lane.map((row) => ({ ...row, by_method: methods })),
    by_harness_model: report.by_harness_model.map((row) => ({ ...row, method: "exact" })),
    top_drivers_today: report.top_drivers_today.map((row) => ({ ...row, by_method: methods })),
    antigravity_views: {
      list_equivalent: { today: { usd_est: 6 }, prev_7d_daily_avg: { usd_est: 8 } },
      plan_amortized: { plan_name: "Google AI Ultra", monthly_plan_usd: 250, method: "plan-amortized", today_prorated_usd: 0.29,
        daily_prorated_usd: 8.06 },
    },
    eod_projection: { elapsed_day_fraction: 0.035, combined_list_projected_eod_usd_est: 288,
      note: "End-of-day list estimate $288 at the current rate." },
  };
}

export function semonDigestCostWithBillingHeadline() {
  return {
    ...semonDigestCostWithEstimates(),
    billing_headline: {
      metered_cash: { today_usd: 0, prev_7d_daily_avg_usd: 0.0002,
        routes: [{ route: "magpie:openrouter", today_usd: 0, prev_7d_daily_avg_usd: 0.0002 }] },
      subscription_plans: [
        { provider: "google_ai_ultra", label: "Google AI Ultra", monthly_usd: 250, daily_amortized_usd: 8.06, status: "recorded" },
        ...["Copilot", "Kiro", "Codex"].map((label) => ({ provider: label.toLowerCase(), label,
          monthly_usd: null, daily_amortized_usd: null, status: "price_not_recorded" })),
      ],
      subscription_list_equivalent: [
        { route: "antigravity", label: "Antigravity", kind: "point", today_usd: 135.62, prev_7d_daily_avg_usd: 118.25 },
        { route: "codex", label: "Codex", kind: "point", today_usd: 162.79, prev_7d_daily_avg_usd: 150.33 },
        { route: "copilot", label: "Copilot", kind: "point", today_usd: 0, prev_7d_daily_avg_usd: null },
        { route: "kiro", label: "Kiro", kind: "range", today_usd_min: 6.77, today_usd_max: 110.47,
          prev_7d_daily_avg_usd_min: null, prev_7d_daily_avg_usd_max: null },
      ],
    },
    quota_headroom: [
      { provider: "copilot", label: "Copilot", summary: "98.1% used (1.9% remaining) until 2027-01-01",
        used_pct: 98.1, remaining_pct: 1.9, reset_at_utc: "2027-01-01T00:00:00Z" },
      { provider: "kiro", label: "Kiro", summary: "733.53 / 10,000 credits used (7.3%) until 2027-01-01",
        used_pct: 7.3, remaining_pct: 92.7, reset_at_utc: "2027-01-01T00:00:00Z", credits_used: 733.53, credits_limit: 10000 },
    ],
  };
}
