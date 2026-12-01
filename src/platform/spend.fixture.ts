import type { SemonPricingPilotReport } from "./types.ts";

// Emitted by scripts/pricing/requested_route_pilot.py at Semon 9b4d1240
// using the synthetic step and rate helpers in its companion test.
export const semonPricingPilot = {
  "cohort": "exclusive measured Codex and Claude Code steps in the local ASI snapshot",
  "scenario": "requested model at observed standard-list rates",
  "since_utc": "2026-12-01T01:25:00+00:00",
  "until_utc": "2026-12-01T01:26:00.000001+00:00",
  "asi_snapshot": "41",
  "eligible_steps": 5,
  "eligible_tokens": 1150,
  "supported_tokens": 970,
  "unsupported_tokens": 180,
  "unsupported_token_share_pct": 15.652173913043478,
  "supported_unpriced_tokens": 180,
  "verified_tokens": 180,
  "verified_native_list_usd": 0.000505,
  "verified_token_coverage_pct": 18.556701030927837,
  "raw_verified_token_coverage_pct": 15.652173913043478,
  "requested_route_standard_list_scenario_usd": 0.0008049999999999999,
  "incremental_scenario_steps": 1,
  "incremental_scenario_tokens": 330,
  "plain_codex_estimate_label": "estimate: requested-model list rate, served model unverified",
  "plain_codex_estimate_usd": 0.001505,
  "plain_codex_estimate_steps": 1,
  "plain_codex_estimate_tokens": 280,
  "verified_or_scenario_tokens": 790,
  "verified_or_scenario_token_coverage_pct": 81.44329896907216,
  "verified_or_scenario_95_pct_gate_met": false,
  "raw_verified_or_scenario_token_coverage_pct": 68.69565217391305,
  "unvalued_tokens_by_cause": {
    "missing_response_model_evidence": {
      "tokens": 180,
      "steps": 1,
      "supported": true
    },
    "unsupported_route_namespace": {
      "tokens": 180,
      "steps": 1,
      "supported": false
    }
  },
  "rate_history_fingerprint": "f36f7675824ec8f454752691ae9a779ae30695c79a47c40533fe8b6d9cf29d7a",
  "billing_mode": "unknown_at_step_grain",
  "reported_usd": null
} satisfies SemonPricingPilotReport;

export const emptySemonPricingPilot = {
  "cohort": "exclusive measured Codex and Claude Code steps in the local ASI snapshot",
  "scenario": "requested model at observed standard-list rates",
  "since_utc": "2026-12-01T01:25:00+00:00",
  "until_utc": "2026-12-01T01:26:00.000001+00:00",
  "asi_snapshot": "42",
  "eligible_steps": 0,
  "eligible_tokens": 0,
  "supported_tokens": 0,
  "unsupported_tokens": 0,
  "unsupported_token_share_pct": null,
  "supported_unpriced_tokens": 0,
  "verified_tokens": 0,
  "verified_native_list_usd": null,
  "verified_token_coverage_pct": null,
  "raw_verified_token_coverage_pct": null,
  "requested_route_standard_list_scenario_usd": null,
  "incremental_scenario_steps": 0,
  "incremental_scenario_tokens": 0,
  "plain_codex_estimate_label": "estimate: requested-model list rate, served model unverified",
  "plain_codex_estimate_usd": null,
  "plain_codex_estimate_steps": 0,
  "plain_codex_estimate_tokens": 0,
  "verified_or_scenario_tokens": 0,
  "verified_or_scenario_token_coverage_pct": null,
  "verified_or_scenario_95_pct_gate_met": null,
  "raw_verified_or_scenario_token_coverage_pct": null,
  "unvalued_tokens_by_cause": {},
  "rate_history_fingerprint": null,
  "billing_mode": "unknown_at_step_grain",
  "reported_usd": null
} satisfies SemonPricingPilotReport;
