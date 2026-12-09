import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { adoptionSnapshot, adoptionTraffic, blueskyProfile, publicationEvent, vercelPageView } from "../../src/platform/adoption.fixture.ts";
import { offsetDay } from "../../src/platform/adoption.ts";
import { pilotAttemptFixture, pilotReport } from "../../src/platform/pilot-attempts.fixture.ts";
import { semonPilotFixture, semonSpendFixture } from "../../src/platform/semon-api.fixture.ts";
import type { readSemonAnalytics, SemonAnalyticsSnapshot } from "../../src/platform/semon-api.ts";
import { semonDigestCost } from "../../src/platform/spend-digest-cost.fixture.ts";
import { t3AgentId, type PlatformStore, type T3ThreadSnapshot } from "../../src/platform/store.ts";
import { dashboardSpendWindows, spendWindow } from "../../src/platform/types.ts";

function seedSemonAnalytics(store: PlatformStore, now: Date) {
  const { capturedAt, responses } = JSON.parse(readFileSync(
    new URL("../../qa/fixtures/recorded-live-v1.json", import.meta.url), "utf8",
  )) as { capturedAt: string; responses: { "/v1/semon/analytics": ReturnType<typeof readSemonAnalytics> } };
  const { tasks, spend, checkpoints, pilotAttempts } = responses["/v1/semon/analytics"];
  if (!tasks || !spend || !checkpoints || !pilotAttempts) throw new Error("Missing Semon preview snapshots");

  const generatedAt = now.toISOString();
  const shiftMs = now.getTime() - Date.parse(capturedAt);
  const shift = (iso: string | null) => iso === null ? null : new Date(Date.parse(iso) + shiftMs).toISOString();
  const spendScaffold = semonSpendFixture(generatedAt);
  const pilotScaffold = semonPilotFixture(shift(pilotAttempts.generatedAt)!);
  const [attempt] = pilotScaffold.attempts;
  const day = generatedAt.slice(0, 10);
  const reports = {
    tasks: {
      ...tasks, generatedAt, byGoal: [],
      tasks: tasks.tasks.map(({ laneName: _laneName, pricingStatus: _pricingStatus, replyCount, ...task }) => ({
        ...task, openedAt: shift(task.openedAt), closedAt: shift(task.closedAt),
        initialEtaAt: shift(task.initialEtaAt), etaAt: shift(task.etaAt),
        replies: Array.from({ length: replyCount }, (_, index) => ({
          messageId: `${task.taskId}-reply-${index + 1}`, kind: "status", host: task.host, threadId: task.threadId,
          observedAt: shift(task.closedAt ?? task.openedAt), goalId: task.goalId,
        })),
      })),
    },
    spend: {
      ...spendScaffold, date_utc: day, snapshot: spend.snapshot, totals: spend.totals, pricing_coverage: spend.pricingCoverage,
      completeness: undefined, by_lane: [], by_harness_model: [], buckets: { hourly_48h: [], daily_90d: [] },
    },
    checkpoints: {
      ...checkpoints, observedAt: generatedAt, storeUpdatedAt: shift(checkpoints.storeUpdatedAt),
      sources: checkpoints.sources.map((source) => ({
        ...source, lastEventAt: shift(source.lastEventAt), lastIngestedAt: shift(source.lastIngestedAt),
      })),
    },
    "pilot-attempts": {
      ...pilotScaffold, ...pilotAttempts, generatedAt, unjoined: [],
      attempts: [300_000, 340_000].map((activeDurationMs, index) => ({
        ...attempt!, host: "host-alpha", lane: "release-engineering", bucket: "confirmed",
        attemptId: `attempt-${index + 1}`, activeDurationMs, estMin: 8,
      })),
    },
  };
  const snapshots: SemonAnalyticsSnapshot[] = (Object.keys(reports) as (keyof typeof reports)[]).map((endpoint) => {
    const report = reports[endpoint];
    return { endpoint, schemaVersion: report.schema, asiSnapshot: tasks.asiSnapshot,
      generatedAt, fetchedAt: generatedAt, payloadJson: JSON.stringify(report) };
  });
  store.recordSemonAnalyticsSync(snapshots, [], generatedAt);
}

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
    const agentId = t3AgentId(hostId, "fixture", threadId);
    store.createLane({ id: slug, slug, name, priorityRank: i, ownerAgentId: agentId,
      ownerHost: hostId, ownerEnvId: "fixture", ownerThreadId: threadId, ownerHarness: null });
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
        id: agentId, laneId: slug, hostId, connectorKind: "t3", externalRef: `fixture/${threadId}`,
        label: `${name} Manager`, role: "manager", lastSeenAt: observedAt,
        status: waitingFor ? "waiting" : idle ? "idle" : "active",
        ...(waitingFor ? { delegation: { parentRef: null, awaitedThreadIds: waitingFor === "worker" ? ["documentation-worker"] : [], waitingFor } } : {}),
      },
      runs: [],
    };
    if (slug === "release-engineering") {
      snapshot.runs.push({
        id: "release-review", agentId, laneId: slug, hostId, connectorKind: "t3",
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
  const shipment = "Release Kit published the mobile candidate";
  assert.throws(() => store.addCheckpointAsOwner("release-engineering-manager", {
    kind: "shipped", summary: "Published the mobile candidate.",
    ownerLine: `${shipment} -- WB_MSG kind=result re=none`,
  }), /readable ownerLine/);
  for (const summary of ["Published the mobile candidate.", "Published the candidate after a retry."]) {
    store.addCheckpointAsOwner("release-engineering-manager", {
      kind: "shipped", summary,
      ownerLine: `${shipment}.`,
      evidence: { prUrl: "https://github.com/example-org/release/pull/11", "Candidate notes": "https://example.test/release" },
    });
  }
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
    detail: { repository, number: 42, consecutiveFailures: 4, ownerPage: true } });
  store.recordPolicyEvent({ ruleCode: "goal_duplicate_open", laneId: "maintenance",
    summary: "Maintenance has duplicate open goals", detail: { ownerPage: false } });
  store.upsertGitHubMergedPrs([{ repository, number: 11, mergedAt: startedAt, headSha: "b".repeat(40),
    mergeSha: "c".repeat(40), baseRef: "main" }]);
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
  seedSemonAnalytics(store, now);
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
