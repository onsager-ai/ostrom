import { readBudgetSpend, readSpendSummary, type SpendSummaryReader } from "./budget-observer.ts";
import { findThreadContext } from "./host-metrics.ts";
import { invertRepoAliases, type RepoAliases } from "./repo-aliases.ts";
import { isOwnerPageAlert } from "./policy-observer.ts";
import { weekOf, type PlatformStore } from "./store.ts";
import type { Agent, Decision, Goal, Lane, LaneMonitoringAlerts, PolicyEvent, T3ThreadPr, ThreadContextMetric } from "./types.ts";

const dayMs = 86_400_000;
const clockGraceMs = 60_000;
const prKey = (repository: string, number: number) => `${repository.toLowerCase()}#${number}`;

function linkedPullRequests(store: PlatformStore, lane: Lane, aliases: RepoAliases) {
  const repositoryAliases = invertRepoAliases(aliases);
  const slug = lane.slug.toLowerCase();
  const repositories = [slug];
  for (const [repository, laneSlug] of repositoryAliases) if (laneSlug === slug) repositories.push(repository);

  // Store order puts the latest wake first. Another link can supply PR metadata for a wake-only row.
  const links = new Map<string, { metadata: T3ThreadPr; wake: T3ThreadPr }>();
  for (const pr of store.listLaneGitHubThreadPrs(lane, repositories)) {
    if (!/^[a-z\d-]+\/[\w.-]+$/i.test(pr.repository) || !Number.isSafeInteger(pr.number) || pr.number <= 0) continue;
    const repo = pr.repository.slice(pr.repository.indexOf("/") + 1).toLowerCase();
    if (repo === "." || repo === "..") continue;
    const key = prKey(pr.repository, pr.number);
    const existing = links.get(key);
    if (existing === undefined) {
      links.set(key, { metadata: pr, wake: pr });
    } else {
      const current = existing.metadata;
      const preferred = (pr.state === "merged" && current.state !== "merged")
        || (current.state === null && pr.state !== null) ? pr : current;
      existing.metadata = { ...preferred, title: preferred.title ?? current.title ?? pr.title };
    }
  }

  if (links.size === 0) return [];
  const numbers = [...new Set(Array.from(links.values(), ({ metadata }) => metadata.number))];
  const checks = new Map(store.listGitHubPrChecks({ numbers }).map((pr) => [prKey(pr.repository, pr.number), pr]));
  return Array.from(links, ([key, { metadata, wake }]) => {
    const { repository, number, title, state } = metadata;
    const check = checks.get(key);
    return {
      repository, number, title, state, url: `https://github.com/${repository}/pull/${number}`,
      isDraft: check?.isDraft ?? metadata.isDraft,
      rollupState: check?.rollupState ?? null, failedChecks: check?.failedChecks ?? null,
      totalChecks: check?.totalChecks ?? null, consecutiveFailures: check?.consecutiveFailures ?? null,
      lastCheckedAt: check?.lastCheckedAt ?? null, lastError: check?.lastError ?? null,
      lastWakeAt: wake.lastWakeAt, lastWakeOutcome: wake.lastWakeOutcome,
    };
  });
}

type TimelineKind = "goal_updated" | "goal_completed" | "decision_created" | "decision_answered" | "decision_deferred"
  | "policy_alert" | "pr_wake" | "pr_merged";

type LanePr = ReturnType<typeof linkedPullRequests>[number];
export type LaneTimelineSources = { goals: Goal[]; decisions: Decision[]; alerts: PolicyEvent[]; prs: LanePr[] };

export function laneTimeline({ goals, decisions, alerts, prs }: {
  goals: Pick<Goal, "updatedAt" | "completedAt" | "statement">[];
  decisions: Pick<Decision, "createdAt" | "decidedAt" | "status" | "title">[];
  alerts: Pick<PolicyEvent, "createdAt" | "summary">[];
  prs: (Pick<LanePr, "repository" | "number" | "title" | "state" | "lastWakeAt"> & Partial<Pick<LanePr, "lastWakeOutcome">>)[];
}) {
  const timeline: { kind: TimelineKind; at: string; summary: string }[] = [];
  function add(kind: TimelineKind, at: string | null, summary: string) {
    if (at !== null && Number.isFinite(Date.parse(at))) timeline.push({ kind, at, summary });
  }
  for (const entry of goals) {
    if (entry.updatedAt !== entry.completedAt) add("goal_updated", entry.updatedAt, `Goal updated · ${entry.statement}`);
    add("goal_completed", entry.completedAt, `Goal completed · ${entry.statement}`);
  }
  for (const decision of decisions) {
    add("decision_created", decision.createdAt, `Decision requested · ${decision.title}`);
    if (decision.status === "deferred") add("decision_deferred", decision.decidedAt, `Decision deferred · ${decision.title}`);
    else add("decision_answered", decision.decidedAt, `Decision answered · ${decision.title}`);
  }
  for (const alert of alerts) add("policy_alert", alert.createdAt, alert.summary);
  for (const pr of prs) {
    const name = `${pr.repository} #${pr.number}${pr.title === null ? "" : ` · ${pr.title}`}`;
    if (pr.state === "merged") add("pr_merged", pr.lastWakeAt, `PR merged · ${name}`);
    else add("pr_wake", pr.lastWakeAt, `PR watch woke · ${name}${pr.lastWakeOutcome ? ` · ${pr.lastWakeOutcome}` : ""}`);
  }
  return timeline.sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
}

export function readLaneDetail(store: PlatformStore, lane: Lane, now: Date, aliases = store.displayConfig.repoAliases,
  threadContexts?: readonly ThreadContextMetric[], limit?: number,
  monitoring: LaneMonitoringAlerts = { alertSourceStatus: "unconfigured", monitoringAlerts: [] },
  readLiveSpend?: SpendSummaryReader, buildTimeline: (sources: LaneTimelineSources) => ReturnType<typeof laneTimeline> = laneTimeline) {
  const timestamp = now.getTime();
  const timeLimit = timestamp + clockGraceMs;
  const recent = (at: string | null, days: number) => {
    const time = Date.parse(at ?? "");
    return time >= timestamp - days * dayMs && time <= timeLimit;
  };
  const goal = store.getLatestGoal(lane.id);
  const goalHistory = store.listGoals(lane.id);
  const currentWeek = weekOf(now.toISOString());
  const currentWeekGoal = goalHistory.find(({ weekStart }) => weekStart === currentWeek) ?? null;
  const agents = store.listLaneDetailAgents(lane);
  const belongs = ({ id, laneId }: Agent) => laneId === lane.id || id === lane.ownerAgentId;
  const laneAgents = agents.filter(belongs);
  const agentsById = new Map(agents.map((agent) => [agent.id, agent]));
  const recentAgents = laneAgents.filter(({ status, lastSeenAt }) => status === "active" || status === "waiting" || recent(lastSeenAt, 1))
    .map(({ id, label, role, status, lastSeenAt }) => ({ id, label, role, status, lastSeenAt }));
  const liveRuns = store.listLiveRuns().flatMap((run) => {
    const agent = agentsById.get(run.agentId);
    const { status, startedAt, model } = run;
    if (agent === undefined || (run.laneId !== null ? run.laneId !== lane.id : !belongs(agent)) || run.completedAt !== null
      || (status !== "running" && status !== "waiting_input" && status !== "waiting_approval" && status !== "stalled")) return [];
    const view = { agentLabel: agent.label, role: agent.role, isLaneOwner: agent.id === lane.ownerAgentId,
      status: status === "stalled" ? "unknown" as const : status, model, startedAt,
      harness: run.semonIdentity?.nativeHarness ?? run.connectorKind };
    return [{ run, view, time: Date.parse(startedAt ?? run.updatedAt) || 0 }];
  });
  liveRuns.sort((a, b) => b.time - a.time || b.run.id.localeCompare(a.run.id));
  const newestByAgent = new Map<string, typeof liveRuns[number]["view"]>();
  for (const { run, view } of liveRuns) if (!newestByAgent.has(run.agentId)) newestByAgent.set(run.agentId, view);
  const activeRuns = [...newestByAgent.values()];
  const prs = linkedPullRequests(store, lane, aliases);
  const decisions = store.listDecisions({ laneId: lane.id }).filter((decision) => decision.status === "pending"
    || recent(decision.createdAt, 7) || recent(decision.decidedAt, 7));
  // The owner timeline also includes recent resolved alerts and non-owner alerts.
  const openAlerts = store.listOpenPolicyEvents(lane.id);
  const alerts = openAlerts.filter(isOwnerPageAlert);
  const friction = store.listFriction({ status: "open", laneId: lane.id });
  const spendFilter = { scopeKind: "lane", scopeId: lane.id, period: "weekly", source: "semon" } as const;
  const spend = readLiveSpend?.(spendFilter) ?? readSpendSummary(store, spendFilter, now, { rollupOnly: true });
  const budgets = readLiveSpend && store.listBudgets()
    .filter(({ scopeKind, scopeId }) => scopeKind === "lane" && scopeId === lane.id)
    .map((budget) => readBudgetSpend(budget, readLiveSpend));

  const openIds = new Set(openAlerts.map(({ id }) => id));
  const resolved = store.listPolicyEvents({ laneId: lane.id }).filter((alert) => !openIds.has(alert.id) && recent(alert.createdAt, 7));
  const timeline = buildTimeline({ goals: goalHistory, decisions, alerts: [...openAlerts, ...resolved], prs });
  const context = findThreadContext(threadContexts, lane.ownerHost, lane.ownerThreadId);
  if (limit === undefined) {
    return { ...monitoring, lane, goal, currentWeekGoal, goalHistory, prs, activeRuns, recentAgents, spend, decisions, alerts, friction,
      timeline: timeline.slice(0, 25), context, ...(budgets && { budgets }) };
  }
  return {
    ...monitoring, lane, goal, currentWeekGoal, spend, context, ...(budgets && { budgets }),
    goalHistory: goalHistory.slice(0, limit),
    prs: prs.slice(0, limit),
    activeRuns: activeRuns.slice(0, limit),
    activeRunCount: activeRuns.length,
    openPrCount: prs.filter(({ state }) => state === "open").length,
    recentAgents: recentAgents.sort((a, b) => (b.lastSeenAt ?? "").localeCompare(a.lastSeenAt ?? "")).slice(0, limit),
    decisions: decisions.slice(0, limit),
    alerts: alerts.slice(0, limit),
    friction: friction.slice(0, limit),
    timeline: timeline.slice(0, limit),
    checkpoints: store.listCheckpoints({ laneSlug: lane.slug, limit }),
    policyEvents: store.listPolicyEvents({ laneId: lane.id, limit }),
  };
}
