import type { DatedQualityAudit } from "./quality-audits.ts";

export const datedAuditFixture: DatedQualityAudit = {
  id: "example-audit",
  title: "Example delivery audit",
  asOf: "2026-01-08 12:00 UTC",
  windowLabel: "Jan 1–8, 2026 UTC",
  summary: "Most pull requests passed their first check.",
  metrics: [{ label: "First-pass CI", value: "90%", detail: "9 of 10 pull requests" }],
  breakdown: [
    { label: "example/repo-a", value: "9 of 10 passed", note: "One retry" },
    { label: "example/a-long-repository-name-for-mobile", value: "0 of 2 passed on the first attempt",
      note: "Initial checks timed out on both pull requests" },
  ],
  notes: ["Counts cover pull requests with recorded checks."],
};
