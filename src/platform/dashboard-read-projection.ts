import { checkpointEvidenceFields, checkpointPr, readableOwnerTitle } from "./checkpoint-validation.ts";
import { homeDecisionTitle, type readRecent } from "./recent.ts";
import type { availabilityReader } from "./availability.ts";
import type { SourceFreshness } from "./freshness.ts";
import { laneTimeline, type LaneTimelineSources, type readLaneDetail } from "./lane-detail.ts";
import { isOwnerPageAlert } from "./policy-alert-routing.ts";
import type { readPlatformHealthBase } from "./policy-observer.ts";
import type { readSemonAnalytics } from "./semon-api.ts";
import type { AdoptionSummary, Decision, Goal, JsonValue, Lane, LaneCheckpoint, PolicyEvent, Run, T3HostState, T3PendingWait, T3ThreadPr } from "./types.ts";

export function projectDashboardHost({ hostId, label, connectionState, lastReconciledAt, lastEventAt,
  consecutiveFailures, partialCoverage }: T3HostState) {
  return { hostId, label, connectionState, lastReconciledAt, lastEventAt, consecutiveFailures, partialCoverage };
}

export function projectDashboardLane({ id, slug, name, status, ownerAgentId, priorityRank, role, ownerHost, ownerHarness,
  group, repositories, createdAt, updatedAt }: Lane) {
  return { id, slug, name, status, ownerAgentId, priorityRank, role, ownerHost, ownerHarness, group, repositories, createdAt, updatedAt };
}

function displayFields(value: JsonValue, keys: readonly string[]) {
  const fields = checkpointEvidenceFields(value);
  return Object.fromEntries(keys.flatMap((key) => {
    const field = fields[key];
    return typeof field === "string" || typeof field === "number" || typeof field === "boolean" ? [[key, field]] : [];
  }));
}

function planItems(value: unknown) {
  return Array.isArray(value) ? (value as JsonValue[]).map((item) => typeof item === "string" ? item : displayFields(item,
    ["id", "title", "name", "label", "summary", "text", "step", "description", "score", "current", "target", "unit"])) : undefined;
}

export function projectDashboardGoal({ id, laneId, statement, metricName, metricCurrent, metricTarget, metricUnit,
  weekStart, weeklyPlan, completedAt, updatedAt }: Goal) {
  const plan = checkpointEvidenceFields(weeklyPlan);
  return { id, laneId, statement, metricName, metricCurrent, metricTarget, metricUnit, weekStart, completedAt, updatedAt,
    weeklyPlan: Array.isArray(weeklyPlan) ? planItems(weeklyPlan) : {
      ...displayFields(weeklyPlan, ["objective", "nextStep", "next", "blocker", "due", "targetDate"]),
      milestones: planItems(plan.milestones), items: planItems(plan.items ?? plan.steps ?? plan.tasks),
      keyResults: planItems(plan.krs ?? plan.keyResults),
    },
  };
}

export function projectDashboardDecision(decision: Decision) {
  const { id, laneId, authority, category, urgency, status, requestedBy, recommendation, createdAt, decidedAt, expiresAt } = decision;
  const { actionUrl, actionLabel } = checkpointEvidenceFields(decision.evidence);
  const url = typeof actionUrl === "string" ? URL.parse(actionUrl) : null;
  const evidence = url?.protocol === "https:" && !url.username && !url.password && !url.search && !url.hash
    ? { actionUrl: url.href, ...(typeof actionLabel === "string" ? { actionLabel } : {}) } : null;
  return { id, laneId, authority, category, urgency, status, requestedBy, recommendation, createdAt, decidedAt, expiresAt,
    ...(id.startsWith("hayek_deep_") ? { title: "Review a research request", recommendation: null, evidence: null }
      : { title: homeDecisionTitle(decision), evidence }) };
}

export function projectDashboardRecent(recent: ReturnType<typeof readRecent>) {
  return { ...recent, items: recent.items.map((item) => item.href.startsWith("#decisions/decision/hayek_deep_")
    ? { ...item, line: "Review a research request" } : item) };
}

export function projectDashboardCheckpoint({ id, laneId, laneSlug, laneName, kind, ownerLine, createdAt, evidence, refId }: LaneCheckpoint) {
  const pr = checkpointPr(checkpointEvidenceFields(evidence), refId, evidence);
  return { id, laneId, laneSlug, laneName, kind, createdAt, summary: readableOwnerTitle(ownerLine) ?? "",
    pullRequestUrl: pr === null ? null : `https://github.com/${pr.repository}/pull/${pr.number}` };
}

export function projectDashboardPr({ hostId, threadId, repository, number, title, state, isDraft, lastWakeAt, mergedAt }: T3ThreadPr) {
  return { hostId, threadId, repository, number, title, state, isDraft, lastWakeAt, mergedAt,
    url: `https://github.com/${repository}/pull/${number}` };
}

function projectDashboardPolicies(alerts: readonly PolicyEvent[]) {
  return alerts.filter(isOwnerPageAlert).map(({ id, ruleCode, laneId, summary, detail, createdAt }) => ({
    id, ruleCode, laneId, summary, createdAt,
    detail: displayFields(detail, ["ownerPage", "repository", "number", "isDraft", "laneSlug", "agentId", "level", "dueDate"]),
  }));
}

function projectDashboardRun({ id, agentId, laneId, hostId, status, model, startedAt, completedAt, failureCount, updatedAt }: Run) {
  return { id, agentId, laneId, hostId, status, model, startedAt, completedAt, failureCount, updatedAt };
}

export function projectDashboardHealth(health: Omit<ReturnType<typeof readPlatformHealthBase>, "waits"> & { waits: T3PendingWait[] }) {
  const agentRefs = new Set(health.agents.map(({ externalRef }) => externalRef));
  return {
    hosts: health.hosts.map(projectDashboardHost), unhealthyHosts: health.unhealthyHosts.map(projectDashboardHost),
    agents: health.agents.map(({ id, role, laneId, connectorKind, hostId, externalRef, label, status, lastSeenAt, delegation }) =>
      ({ id, role, laneId, connectorKind, hostId, externalRef, label, status, lastSeenAt,
        delegation: delegation && {
          waitingFor: delegation.waitingFor ?? (delegation.awaitedThreadIds.length ? "worker" : null),
          parentRef: delegation.parentRef && agentRefs.has(delegation.parentRef) ? delegation.parentRef : null,
          awaitedThreadIds: delegation.awaitedThreadIds.filter((ref) => agentRefs.has(ref)),
        } })),
    activeRuns: health.activeRuns.map(projectDashboardRun), stalledRuns: health.stalledRuns.map(projectDashboardRun),
    latestRuns: health.latestRuns, laneDecisionRefs: health.laneDecisionRefs, laneAgentCounts: health.laneAgentCounts,
    factory: health.factory, ownerQuestionCardsByDay: health.ownerQuestionCardsByDay,
    githubPrs: health.githubPrs.map(({ repository, number, isDraft, rollupState, totalChecks, failedChecks, failureStreak,
      consecutiveFailures, lastCheckedAt, mergedCheckedAt }) => ({ repository, number, isDraft, rollupState, totalChecks,
      failedChecks, failureStreak, consecutiveFailures, lastCheckedAt, mergedCheckedAt })),
    mergedPrsToday: health.mergedPrsToday,
    policyAlerts: projectDashboardPolicies(health.policyAlerts),
    waits: health.waits.map(({ hostId, threadId, kind, occurredAt }) => ({ hostId, threadId, kind, occurredAt })),
    pendingOwnerDecisions: health.pendingOwnerDecisions.map(projectDashboardDecision),
  };
}

export function projectDashboardAvailability({ latest, detail, ...availability }: Awaited<ReturnType<ReturnType<typeof availabilityReader>>>) {
  return { ...availability, detail: detail && { clearsAt: detail.clearsAt, lastFailureAt: detail.lastFailureAt },
    latest: latest && { ts: latest.ts, ok: latest.ok, checks: Object.fromEntries(Object.entries(latest.checks)
      .map(([name, { ok, status }]) => [name, { ok, status }])) } };
}

export function projectDashboardFreshness({ key, source, group, lastSuccessAt, status, stale }: SourceFreshness) {
  return { key, source, group, lastSuccessAt, status, stale };
}

function projectLanePr({ lastError: _error, lastWakeOutcome: _wake, ...pr }: LaneTimelineSources["prs"][number]) {
  return pr;
}

export function projectDashboardLaneTimeline({ goals, decisions, alerts, prs }: LaneTimelineSources) {
  return laneTimeline({
    goals: goals.map(projectDashboardGoal),
    decisions: decisions.map(projectDashboardDecision),
    alerts: projectDashboardPolicies(alerts),
    prs: prs.map(projectLanePr),
  });
}

export function projectDashboardLaneDetail(detail: ReturnType<typeof readLaneDetail>) {
  const goal = (value: Goal | null) => value && projectDashboardGoal(value);
  return {
    lane: projectDashboardLane(detail.lane), goal: goal(detail.goal), currentWeekGoal: goal(detail.currentWeekGoal),
    goalHistory: detail.goalHistory.map(projectDashboardGoal),
    prs: detail.prs.map(projectLanePr),
    activeRuns: detail.activeRuns, recentAgents: detail.recentAgents, spend: detail.spend,
    decisions: detail.decisions.map(projectDashboardDecision),
    alerts: projectDashboardPolicies(detail.alerts), alertSourceStatus: detail.alertSourceStatus, timeline: detail.timeline,
  };
}

export function projectDashboardSemon({ snapshots, checkpoints, spend }: ReturnType<typeof readSemonAnalytics>) {
  return { snapshots: snapshots.map(({ endpoint, generatedAt, fetchedAt }) => ({ endpoint, generatedAt, fetchedAt })), spend,
    checkpoints: checkpoints && { ...checkpoints, sources: checkpoints.sources.map(({ cause: _cause, ...source }) => source) } };
}

export function projectDashboardAdoption({ observedAt, products, pageViews, publications }: AdoptionSummary) {
  return { observedAt, pageViews,
    products: products.map(({ latest: { topReferrers: _referrers, ...latest }, ...product }) => ({ ...product, latest })),
    publications: publications.map(({ title, channel, postedAt }) => ({ title, channel, postedAt })),
  };
}
