import { adoptionSnapshot } from "../../src/platform/adoption.fixture.ts";
import { semonDigestCost } from "../../src/platform/spend-digest-cost.fixture.ts";
import type { PlatformStore, T3ThreadSnapshot } from "../../src/platform/store.ts";
import { dashboardSpendWindows, spendWindow } from "../../src/platform/types.ts";

export function seedPreview(store: PlatformStore, now: Date) {
  const observedAt = now.toISOString();
  const day = observedAt.slice(0, 10);
  const startedAt = new Date(now.getTime() - 360_000).toISOString();
  const hostId = "fixture-host";
  const host = { hostId, label: "Preview runner", originNamespace: "fixture",
    mcpUrl: "http://preview.example.test/mcp", webUrl: "https://preview.example.test",
    environmentId: "fixture", connectionState: "connected" as const };
  const snapshots: T3ThreadSnapshot[] = [];
  for (const [i, { slug, name, waitingFor, idle }] of [
    { slug: "release", name: "Release Engineering" },
    { slug: "documentation", name: "Documentation", waitingFor: "worker" as const },
    { slug: "integration", name: "Integration", waitingFor: "ci" as const },
    { slug: "maintenance", name: "Maintenance", idle: true },
  ].entries()) {
    const threadId = `${slug}-manager`;
    store.createLane({ id: slug, slug, name, priorityRank: i });
    const statement = slug === "release" ? "Ship the mobile release" : `Complete the ${name} review`;
    store.setGoal({
      laneId: slug, statement,
      metricName: "Release readiness", metricUnit: "milestones", metricCurrent: 2, metricTarget: 3,
      weeklyPlan: slug === "release" ? {
        objective: statement,
        krs: ["Verify narrow screens", "Review release notes", "Validate the backup",
          "Confirm the rollback", "Publish the candidate"].map((title, j) => ({ id: `KR${j + 1}`, title, score: j < 2 ? 1 : 0.5 })),
        milestones: ["Prepare the candidate build", "Complete mobile QA", "Approve the rollout"],
      } : { objective: statement },
    });

    const snapshot: T3ThreadSnapshot = {
      threadId,
      agent: {
        id: threadId, laneId: slug, hostId, connectorKind: "t3", externalRef: `fixture/${threadId}`,
        label: `${name} Manager`, role: "manager", lastSeenAt: observedAt,
        status: waitingFor ? "waiting" : idle ? "idle" : "active",
        ...(waitingFor ? { delegation: { parentRef: null, awaitedThreadIds: waitingFor === "worker" ? ["documentation-worker"] : [], waitingFor } } : {}),
      },
      runs: [],
    };
    if (slug === "release") {
      snapshot.runs.push({
        id: "release-review", agentId: threadId, laneId: slug, hostId, connectorKind: "t3",
        externalRunRef: "fixture/release-review", status: "running", model: "gpt-6.2-sol", startedAt,
      });
      snapshot.prs = [{
        hostId, threadId, prHost: "github.com", repository: "example-org/release", number: 12,
        url: "https://github.com/example-org/release/pull/12", source: "watch", state: "open", watching: true,
        title: "Prepare mobile release", headBranch: "release-candidate", baseBranch: "main", isDraft: false,
      }];
    }
    snapshots.push(snapshot);
  }

  for (const slug of ["release", "documentation"]) {
    const threadId = `${slug}-worker`;
    snapshots.push({
      threadId,
      agent: { id: threadId, laneId: slug, hostId, connectorKind: "t3", externalRef: `fixture/${threadId}`,
        label: slug === "release" ? "Mobile QA Worker" : "Documentation Worker", role: "worker", status: "active",
        lastSeenAt: observedAt, delegation: { parentRef: `fixture/${slug}-manager`, awaitedThreadIds: [] } },
      runs: [{
        id: `${slug}-validation`, agentId: threadId, laneId: slug, hostId, connectorKind: "t3",
        externalRunRef: `fixture/${slug}-validation`, status: "running", model: "gpt-6.2-sol", startedAt,
      }],
    });
  }
  store.reconcileT3Host(host, snapshots, { observedAt });
  for (const { agent } of snapshots) {
    if (agent.role === "manager" && agent.laneId) store.updateLane(agent.laneId, { ownerAgentId: agent.id });
  }
  store.createDecision({ id: "mobile-release", title: "Approve the mobile release", laneId: "release",
    authority: "owner", category: "release", urgency: "digest", requestedBy: "release-manager",
    recommendation: "Roll out the mobile candidate after the browser checks pass." });

  const repository = "example-org/release";
  store.recordGitHubPrCheck(repository, 12, { headSha: "a".repeat(40), isDraft: false,
    rollupState: "pending", totalChecks: 2, failedChecks: 0 });
  store.upsertGitHubMergedPrs([{ repository, number: 11, mergedAt: startedAt, headSha: "b".repeat(40), baseRef: "main" }]);
  store.recordGitHubPrCheck(repository, 11, { headSha: "b".repeat(40), isDraft: false,
    rollupState: "success", totalChecks: 2, failedChecks: 0, mergedChecked: true });
  store.recordAdoptionSnapshot(adoptionSnapshot(day, { capturedAt: observedAt, laneSlug: "release" }), []);

  const { since } = spendWindow("daily", now);
  const usd = { yesterday: 81.25, "7d": 542.85, "30d": 2208.7, today: 52.65 };
  const windows = dashboardSpendWindows(now).map((window) => ({
    ...window, usdEst: usd[window.key], methodTokens: { exact: 570_000, proxy: 320_000, range: 110_000 },
  }));
  store.upsertSpendRollup({
    scopeKind: "team", scopeId: null, period: "daily", source: "semon", since, until: observedAt, observedAt,
    sessionCount: 12, unpricedCount: 0, incompleteCount: 0, usdEst: usd.today, sourceReportedUsd: null, billedUsd: null,
    coverage: "full", snapshotId: "preview-cost", asOf: observedAt, dashboardEstimate: { windows },
  });
  const cost = semonDigestCost(day, observedAt);
  store.recordSemonDigestCost({
    ...cost,
    by_lane: cost.by_lane.map((row, index) => ({ ...row, lane: ["release", "integration", "unknown"][index] })),
    top_drivers_today: cost.top_drivers_today.map((row, index) => ({ ...row, lane: index === 0 ? "release" : "integration" })),
    antigravity_views: {
      list_equivalent: { today: { usd_est: 6 }, prev_7d_daily_avg: { usd_est: 8 } },
      plan_amortized: { plan_name: "Google AI Ultra", monthly_plan_usd: 250,
        method: "plan-amortized", today_prorated_usd: 0.29, daily_prorated_usd: 8.06 },
    },
  });
}
