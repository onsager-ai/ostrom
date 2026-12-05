import { adoptionSnapshot, adoptionTraffic, blueskyProfile, publicationEvent, vercelPageView } from "../../src/platform/adoption.fixture.ts";
import { offsetDay } from "../../src/platform/adoption.ts";
import { pilotAttemptFixture, pilotReport } from "../../src/platform/pilot-attempts.fixture.ts";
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
    { slug: "release-engineering", name: "Release Engineering" },
    { slug: "documentation", name: "Documentation", waitingFor: "worker" as const },
    { slug: "integration", name: "Integration", waitingFor: "ci" as const },
    { slug: "maintenance", name: "Maintenance", idle: true },
  ].entries()) {
    const threadId = `${slug}-manager`;
    store.createLane({ id: slug, slug, name, priorityRank: i });
    const statement = slug === "release-engineering" ? "Ship the mobile release" : `Complete the ${name} review`;
    store.setGoal({
      laneId: slug, statement,
      metricName: "Release readiness", metricUnit: "milestones", metricCurrent: 2, metricTarget: 3,
      weeklyPlan: slug === "release-engineering" ? {
        objective: statement,
        krs: ["Verify narrow screens", "Review release notes", "Validate the backup",
          "Confirm the rollback", "Publish the candidate"].map((title, j) => ({ id: `KR${j + 1}`, title, ...(j === 2 ? {} : { score: j < 2 ? 1 : 0.5 }) })),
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
    if (slug === "release-engineering") {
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

  for (const slug of ["release-engineering", "documentation"]) {
    const threadId = `${slug}-worker`;
    snapshots.push({
      threadId,
      agent: { id: threadId, laneId: slug, hostId, connectorKind: "t3", externalRef: `fixture/${threadId}`,
        label: slug === "release-engineering" ? "Mobile QA Worker" : "Documentation Worker", role: "worker", status: "active",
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
  store.addCheckpointAsOwner("release-engineering-manager", {
    kind: "shipped", summary: "Published the mobile candidate.", refId: "release-12",
    evidence: { "Candidate notes": "https://example.test/release" },
  });
  store.addCheckpointAsOwner("release-engineering-manager", {
    kind: "status", summary: "Narrow-screen review is in progress.",
  });
  store.addCheckpointAsOwner("documentation-manager", {
    kind: "blocked", summary: "Waiting for the candidate version before finalizing release notes.",
  });
  store.createAnnouncementAsOwner("release-engineering-manager", {
    title: "Review the release notes", body: "Confirm the candidate version before the handoff.",
    scopeLanes: ["documentation"], priority: "action",
  });
  store.createAnnouncementAsOwner("documentation-manager", {
    title: "Mobile QA is ready", body: "The browser checks are ready for review.", priority: "info",
  });
  store.createDecision({ id: "mobile-release", title: "Approve the mobile release", laneId: "release-engineering",
    authority: "owner", category: "release", urgency: "blocking_today", requestedBy: "release-engineering-manager",
    recommendation: "Roll out the mobile candidate after the browser checks pass.",
    evidence: { actionUrl: "https://example.test/release", actionLabel: "Open release", source: "fixture-thread:12" } });

  const repository = "example-org/release";
  store.recordGitHubPrCheck(repository, 12, { headSha: "a".repeat(40), isDraft: false,
    rollupState: "pending", totalChecks: 2, failedChecks: 0 });
  store.recordPolicyEvent({ ruleCode: "two_failure_stop", laneId: "release-engineering",
    summary: "Release Engineering · example-org/release#42: 2/7 checks failed (4 consecutive heads)",
    detail: { repository, number: 42, consecutiveFailures: 4 } });
  store.upsertGitHubMergedPrs([{ repository, number: 11, mergedAt: startedAt, headSha: "b".repeat(40), baseRef: "main" }]);
  store.recordGitHubPrCheck(repository, 11, { headSha: "b".repeat(40), isDraft: false,
    rollupState: "success", totalChecks: 2, failedChecks: 0, mergedChecked: true });
  const previousDay = offsetDay(day, -1);
  const earlierDay = offsetDay(day, -8);
  const historyRepo = "example-org/a-long-repository-name-for-mobile-analytics";
  store.upsertGitHubMergedPrs([earlierDay, previousDay].map((date, index) => ({
    repository: historyRepo, number: index + 1, mergedAt: `${date}T02:00:00.000Z`, baseRef: "main",
  })));
  store.upsertOwnerInteractionRollup({ hostId, coverageStartAt: `${earlierDay}T00:00:00.000Z`,
    days: [earlierDay, previousDay, day].map((date, index) => ({
      day: date, typedMessages: 3 + index, cardAnswers: 2 + index, secretPrompts: 0, secretSaved: 0,
    })),
  });
  store.recordPilotAttempts(pilotReport({ confirmed: [
    pilotAttemptFixture(1, startedAt),
    pilotAttemptFixture(2, startedAt, { tier: "sol", outcome: "failed", failureReason: "ci_fail", verdict: "fail" }),
  ] }));
  store.recordAdoptionSnapshot(adoptionSnapshot(day, { capturedAt: observedAt, laneSlug: "release-engineering" }),
    Array.from({ length: 14 }, (_, index) => adoptionTraffic(offsetDay(day, index - 14), 5 + index, 3 + index % 4)));
  store.recordPublishedPostSnapshots([blueskyProfile(day, { capturedAt: observedAt })], []);
  store.recordPageViewSnapshots([vercelPageView(day, { capturedAt: observedAt,
    requestPath: "/blog/a-long-preview-release-post-for-mobile-analytics", pageviewsDay: 16, pageviews7d: 84 })]);
  store.recordPublicationEvents([publicationEvent({ capturedAt: observedAt, postedAt: startedAt })]);

  const { since } = spendWindow("daily", now);
  const usd = { yesterday: 81.25, "7d": 542.85, "30d": 2208.7, today: 52.65 };
  const windows = dashboardSpendWindows(now).map((window) => ({
    ...window, usdEst: usd[window.key], methodTokens: { exact: 570_000, proxy: 320_000, range: 110_000 },
  }));
  store.upsertSpendRollup({
    scopeKind: "team", scopeId: null, period: "daily", source: "semon", since, until: observedAt, observedAt,
    sessionCount: 12, unpricedCount: 0, incompleteCount: 0, usdEst: usd.today, sourceReportedUsd: null, billedUsd: null,
    coverage: "full", snapshotId: "preview-cost", asOf: observedAt, dashboardEstimate: { windows },
    buckets: Array.from({ length: 14 }, (_, index) => ({
      bucket: offsetDay(day, index - 13), granularity: "day", source: "semon",
      pricedUsd: index === 13 ? usd.today : 45 + index * 2, pricedSteps: 20 + index, unpricedSteps: 2, observedAt,
    })),
  });
  const cost = semonDigestCost(day, observedAt);
  store.recordSemonDigestCost({
    ...cost,
    by_lane: cost.by_lane.map((row, index) => ({ ...row, lane: ["release", "integration", "unknown"][index] })),
    top_drivers_today: cost.top_drivers_today.map((row, index) => ({ ...row, lane: index === 0 ? "release" : "integration" })),
    eod_projection: { elapsed_day_fraction: 0.5, combined_list_projected_eod_usd_est: 105.30 },
    by_route: [{ route: "preview/a-long-provider-route-name", access: "api", calls: 42, usd_est: 5 }],
    antigravity_quota: { ag_quota_pct: 70, ag_limit_hits_24h: 0 },
    antigravity_views: {
      list_equivalent: { today: { usd_est: 6 }, prev_7d_daily_avg: { usd_est: 8 } },
      plan_amortized: { plan_name: "Google AI Ultra", monthly_plan_usd: 250,
        method: "plan-amortized", today_prorated_usd: 0.29, daily_prorated_usd: 8.06 },
    },
  });
}
