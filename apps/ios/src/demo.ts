import type { DecisionDto, GoalDto, LaneDto } from "../../../src/mobile/types.ts";
import type { DashboardSnapshot } from "../../../src/mobile/view-models.ts";

export function makeDemo(now: Date): DashboardSnapshot {
  const recent = (minutes: number): string => new Date(now.getTime() - minutes * 60_000).toISOString();
  const monday = new Date(now);
  monday.setUTCDate(monday.getUTCDate() - (monday.getUTCDay() + 6) % 7);
  const weekStart = monday.toISOString().slice(0, 10);
  const lanes: LaneDto[] = ["Platform", "Telemetry", "Search", "CLI", "Docs"].map((name, index) => ({
    id: String(index), slug: name.toLowerCase(), name, status: "active",
    ownerAgentId: null, priorityRank: index, createdAt: recent(120), updatedAt: recent(3 + index),
    role: "lane", ownerHost: null, ownerEnvId: null, ownerThreadId: null, ownerHarness: null, group: null, parkedReason: null,
    projectPaths: [], repositories: [], silentThresholdHours: null,
  }));
  const goals: GoalDto[] = [
    "Ship a stable release with reviewed changes and clear release notes",
    "Improve cost coverage for Worker sessions", "Speed up common queries",
    "Simplify setup", "Refresh the getting-started guide",
  ].map((statement, index) => ({
    id: `goal-${index}`, laneId: String(index), statement, metricName: "Tasks", metricUnit: null, metricSource: null,
    metricCurrent: 7 - index, metricTarget: 10, weekStart, weeklyPlan: null,
    approvedDecisionId: null, completedAt: null, updatedAt: recent(3 + index),
  }));
  const decision: DecisionDto = {
    id: "demo-release", laneId: "0", title: "Approve the release cut", category: "release",
    urgency: "blocking_today", authority: "owner", status: "pending", requestedBy: "Platform",
    recommendation: "Release after the final smoke check. Hold the cut if it finds any regressions.",
    options: ["Hold the release", { label: "Release after smoke check", recommended: true }],
    evidence: null, decidedBy: null, decidedAt: null, answer: null, rationale: null,
    createdAt: recent(2), supersededById: null,
    chosenOption: null, followUpGoalId: null, followUpGoalStatus: null,
  };

  return {
    lanes, goals, decisions: [decision],
    health: {
      generatedAt: recent(5), hosts: Array.from({ length: 3 }, () => ({ connectionState: "connected" })),
      availability: { targetPct: 99.5, window30d: { uptimePct: 100 } },
      build: { sha: null, shortSha: null, committedAt: null },
    },
    spend: {
      preferredUsd: 18.4, observedAt: recent(1), coverage: "complete",
      lanes: [7.2, 5.1, 3.9, 2.2].map((preferredUsd, index) => ({ laneId: String(index), preferredUsd, coverage: "complete" })),
    },
    factory: {
      to: recent(1),
      series: [11.3, 15.1, 13.4, 16.8, 16.2, 21.5, 18.4].map((pricedUsd, index) => ({
        label: new Date(now.getTime() - (6 - index) * 86_400_000).toLocaleDateString("en", { weekday: "short" }),
        pricedUsd,
      })),
      spend: { pricedUsd: 112.7, unpricedShare: 0.02 },
      weeklyGoalsHit: { rate: 0.8 }, goalCycleTime: { medianHours: 16 },
      ciFailureRate: { rate: 0.1, observedPrs: 20 }, ciVerifiedMergeRate: { rate: 0.95 },
      ownerInteractionsPerUnit: { mergedPrs: 19, completedGoals: 4 },
    },
    adoption: {
      observedAt: recent(23),
      products: [{ latest: { slug: "demo-cli", name: "CLI", stars: 124, npmDownloads7d: 372 }, views7d: 209 }],
    },
  };
}
