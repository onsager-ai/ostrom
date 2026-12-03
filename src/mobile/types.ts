import type { availabilityReader } from "../platform/availability.ts";
import type { readSpendSummary } from "../platform/budget-observer.ts";
import type { PlatformBuild } from "../platform/build.ts";
import type { SourceFreshness } from "../platform/freshness.ts";
import type { readLaneDetail } from "../platform/lane-detail.ts";
import type { readPlatformHealth } from "../platform/policy-observer.ts";
import type { semonDashboardPlanSpend, semonPlanSpend } from "../platform/spend-digest-cost.ts";
import type {
  AdoptionSummary, Decision, FactoryRangeMetrics, Goal, Lane, factoryRanges,
} from "../platform/types.ts";

// Read-only JSON response bodies at platform 0670fe61. Type-only imports keep
// platform runtime dependencies (including SQLite) out of the native bundle.
export type DecisionDto = Decision;
export type LaneDto = Lane;
export type GoalDto = Goal;
export type LaneDetailDto = Lane & { goal: Goal | null };
export type LaneActivityDto = ReturnType<typeof readLaneDetail>;
export type FactoryRange = typeof factoryRanges[number];
export type FactoryDto = FactoryRangeMetrics & { sourceFreshness: SourceFreshness[] };
export type SpendSummaryDto = ReturnType<typeof readSpendSummary> & {
  providerFreshness: SourceFreshness[];
  planSpend?: ReturnType<typeof semonPlanSpend>;
  lanes?: Array<{ laneId: string; preferredUsd: number | null; coverage: "complete" | "partial" | "unknown" }>;
};
export type HealthSummaryDto = ReturnType<typeof readPlatformHealth> & {
  generatedAt: string;
  sourceFreshness: SourceFreshness[];
  availability: Awaited<ReturnType<ReturnType<typeof availabilityReader>>>;
  build: PlatformBuild;
  planSpend: ReturnType<typeof semonDashboardPlanSpend>;
  staleThresholdMinutes: number;
};
export type AdoptionDto = AdoptionSummary & { sourceFreshness: SourceFreshness[] };

export interface MobileDecision extends DecisionDto {
  recommended: string;
  updatedAt: string;
}

export function toMobileDecision(wire: DecisionDto): MobileDecision {
  // The wire has no separate last-modified timestamp. Decision state changes
  // carry decidedAt where available, and the write gate also compares status.
  return { ...wire, recommended: wire.recommendation, updatedAt: wire.decidedAt ?? wire.createdAt };
}
