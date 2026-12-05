import { offsetDay } from "./adoption.ts";
import { evaluateBudgets, readBudgetsAndSpend } from "./budget-observer.ts";
import { calendarZone, goalExceededKey, goalStaleKey } from "./store.ts";
import type { PlatformStore } from "./store.ts";
import type { Agent, Decision, Lane, PolicyEvent, Run } from "./types.ts";
import { repositoriesForLane, type RepoAliases } from "./repo-aliases.ts";

const liveStatuses = new Set(["running", "waiting_input", "waiting_approval", "stalled"]);
const ownerCategories = new Set<Decision["category"]>([
  "spending", "credentials", "infra_network", "release", "direction", "policy_exception", "weekly_plan", "owner_action",
]);
const urgencyOrder = { incident: 0, blocking_today: 1, digest: 2 };
export function laneForRepositoryName(name: string, lanes: ReadonlyMap<string, Lane>, aliases?: RepoAliases): Lane | undefined {
  const slug = name.toLowerCase();
  return lanes.get(slug) ?? [...lanes.values()].find((lane) => repositoriesForLane(lane.slug, [], aliases).includes(slug));
}

function isParkedAgent(agent: Agent, lanes: readonly Lane[]): boolean {
  if (/\bparked\b/i.test(agent.label)) return true;
  const lane = lanes.find(({ id }) => id === agent.laneId)
    ?? lanes.find(({ ownerAgentId }) => ownerAgentId === agent.id);
  return lane !== undefined && (lane.status === "paused" || lane.status === "archived" || /\bparked\b/i.test(lane.name));
}

// Chief PM triage alerts measure a counter lag, not stopped work, so they never page the owner.
export function isChiefPmTriageAlert(event: Pick<PolicyEvent, "ruleCode" | "detail">): boolean {
  const { detail } = event;
  const fields = detail !== null && typeof detail === "object" && !Array.isArray(detail) ? detail : {};
  return event.ruleCode === "goal_drift" || event.ruleCode === "goal_stale" || event.ruleCode === "goal_exceeded_unclosed"
    || event.ruleCode === "goal_duplicate_open" || fields.routeTo === "chief_pm";
}

export function isLaneManagerAlert(event: Pick<PolicyEvent, "ruleCode" | "detail">): boolean {
  const { detail } = event;
  const fields = detail !== null && typeof detail === "object" && !Array.isArray(detail) ? detail : {};
  return event.ruleCode === "pr_green_ci" || fields.routeTo === "lane_manager";
}

export function isDigestReminderAlert(event: Pick<PolicyEvent, "ruleCode" | "detail">): boolean {
  const { detail } = event;
  const fields = detail !== null && typeof detail === "object" && !Array.isArray(detail) ? detail : {};
  return event.ruleCode === "digest_reminder" || fields.routeTo === "digest_reminder";
}

export function isOwnerPageAlert(event: Pick<PolicyEvent, "ruleCode" | "detail">): boolean {
  const { detail } = event;
  const fields = detail !== null && typeof detail === "object" && !Array.isArray(detail) ? detail : {};
  return !isChiefPmTriageAlert(event) && !isLaneManagerAlert(event) && !isDigestReminderAlert(event) && fields.ownerPage !== false;
}

export function pendingDecisions(store: PlatformStore): Decision[] {
  return store.listDecisions({ status: "pending" }).sort((a, b) =>
    urgencyOrder[a.urgency] - urgencyOrder[b.urgency] || a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
}

export function ownerQuestionCardsByDay(store: PlatformStore, now: Date | string, days: number, zone = calendarZone()) {
  const today = zone.day(new Date(now).getTime());
  const first = offsetDay(today, 1 - days);
  const since = new Date(zone.start(first)).toISOString();
  const counts = new Map(store.countOwnerQuestionCardsByDay(since, zone).map(({ day, count }) => [day, count]));
  return Array.from({ length: days }, (_, index) => {
    const day = offsetDay(first, index);
    return { day, count: counts.get(day) ?? 0 };
  });
}

interface HealthOptions {
  now: Date | string;
  stallIdleMinutes?: number;
  tokenWarnDays?: number;
  goalStaleHours?: number;
  goalExceededGraceHours?: number;
  zone?: ReturnType<typeof calendarZone>;
}

export function readPlatformHealth(store: PlatformStore, {
  now, stallIdleMinutes = 30, tokenWarnDays = 7, zone = calendarZone(),
}: HealthOptions) {
  const timestamp = new Date(now).getTime();
  const hosts = store.listT3HostStates();
  const activeRuns = store.listLiveRuns();
  const agents = store.listHealthAgents(new Date(timestamp - 86_400_000).toISOString(), activeRuns.map(({ agentId }) => agentId));
  const agentById = new Map(agents.map((agent) => [agent.id, agent]));
  const latestByAgent = new Map(store.listLatestHealthRuns(agents.map(({ id }) => id)).map((run) => [run.agentId, run]));
  const stalledRuns = activeRuns.filter((run) => {
    const agent = agentById.get(run.agentId);
    const reason = agent?.delegation?.waitingFor;
    if (agent?.status === "waiting" && (reason === "worker" || reason === "ci")
      && latestByAgent.get(agent.id)?.id === run.id) return false;
    if (run.status === "stalled") return true;
    if (run.status !== "running") return false;
    const lastSeen = agent?.lastSeenAt;
    const elapsed = timestamp - Math.max(Date.parse(run.startedAt ?? run.updatedAt),
      Date.parse(lastSeen ?? (run.connectorKind === "t3" ? run.startedAt ?? run.updatedAt : run.updatedAt)));
    return elapsed >= stallIdleMinutes * 60_000;
  });
  const stalledIds = new Set(stalledRuns.map(({ id }) => id));
  const latestRuns = [...latestByAgent.values()].map(({ id, agentId, status, model, startedAt, completedAt, updatedAt }) =>
    ({ agentId, status: stalledIds.has(id) ? "stalled" : status, model, startedAt, completedAt, updatedAt }));
  const tokenExpiryWarnings = hosts.flatMap((host) => {
    if (host.tokenExpiresAt === null) return [];
    const remainingMs = Date.parse(host.tokenExpiresAt) - timestamp;
    return remainingMs > 0 && remainingMs <= tokenWarnDays * 86_400_000
      ? [{ hostId: host.hostId, expiresAt: host.tokenExpiresAt, remainingMs }] : [];
  });
  const pending = pendingDecisions(store);
  const laneDecisionRefs = [...pending, ...store.listDecisions({ status: "deferred" })]
    .filter(({ laneId }) => laneId !== null)
    .map(({ laneId, requestedBy, category, createdAt }) => ({ laneId, requestedBy, category, createdAt }));
  return {
    hosts, agents, activeRuns, stalledRuns, latestRuns, laneDecisionRefs, tokenExpiryWarnings,
    laneAgentCounts: store.countLaneAgentHistory(),
    factory: store.readFactoryMetrics(new Date(now).toISOString()),
    ownerQuestionCardsByDay: ownerQuestionCardsByDay(store, now, 7, zone),
    githubPrs: store.listHealthGitHubPrChecks(new Date(timestamp - 7 * 86_400_000).toISOString()),
    mergedPrsToday: store.listGitHubMergesToday(new Date(now).toISOString(), zone),
    policyAlerts: store.listOpenPolicyEvents(),
    ...readBudgetsAndSpend(store, now),
    waits: store.listOpenT3Waits(),
    unhealthyHosts: hosts.filter((host) => ["stale", "disconnected", "auth_expired"].includes(host.connectionState)),
    pendingOwnerDecisions: pending.filter((decision) => decision.authority === "owner"),
  };
}

function runTime(run: Run): string {
  return run.startedAt ?? run.completedAt ?? run.updatedAt;
}

export function evaluatePolicyAndHealth(store: PlatformStore, options: HealthOptions & { markStalled?: boolean }) {
  const now = new Date(options.now).toISOString();
  const timestamp = Date.parse(now);
  const enabled = new Set(store.listPolicyRules().filter((rule) => rule.enabled && rule.mode === "observe").map((rule) => rule.code));
  const failureRule = "two_failure_stop";
  const authorityRule = "authority_routing";
  const failureKeys: string[] = [];
  const authorityKeys: string[] = [];
  const ciKeys: string[] = [];
  const goalKeys: string[] = [];
  const exceededKeys: string[] = [];
  const duplicateKeys: string[] = [];
  const events = [];
  const lanes = store.listLanes();
  const agents = store.listAgents();
  const parkedAgentIds = new Set(agents.filter((agent) => isParkedAgent(agent, lanes)).map(({ id }) => id));

  if (enabled.has(failureRule)) {
    const currentRuns: Run[] = [];
    const settledByAgent = new Map<string, Run[]>();
    for (const run of store.listRuns()) {
      if (liveStatuses.has(run.status)) {
        currentRuns.push(run);
      } else {
        if (!settledByAgent.has(run.agentId)) settledByAgent.set(run.agentId, []);
        settledByAgent.get(run.agentId)!.push(run);
      }
    }
    for (const agent of agents) {
      if (parkedAgentIds.has(agent.id)) continue;
      const settled = settledByAgent.get(agent.id);
      if (!settled?.length) continue;
      settled.sort((a, b) => runTime(a).localeCompare(runTime(b))
        || (a.completedAt ?? "").localeCompare(b.completedAt ?? "") || a.id.localeCompare(b.id));
      currentRuns.push(settled.at(-1)!);
      const start = settled.findLastIndex((run) => run.status !== "failed") + 1;
      const first = settled[start];
      const second = settled[start + 1];
      if (first === undefined || second === undefined) continue;
      const key = `streak:${agent.id}:${second.id}`;
      failureKeys.push(key);
      const event = store.recordDedupedPolicyEvent({
        ruleCode: failureRule, laneId: agent.laneId, summary: `${agent.label} failed two consecutive runs`,
        detail: { agentId: agent.id, runIds: [first.id, second.id] },
      }, key, now, true);
      if (event !== null) events.push(event);
    }
    for (const run of currentRuns) {
      if (parkedAgentIds.has(run.agentId)) continue;
      if (run.failureCount < 2) continue;
      const key = `run:${run.id}`;
      failureKeys.push(key);
      const event = store.recordDedupedPolicyEvent({
        ruleCode: failureRule, laneId: run.laneId,
        summary: `Run ${run.externalRunRef} recorded ${run.failureCount} failures`,
        detail: { runId: run.id, agentId: run.agentId, failureCount: run.failureCount },
      }, key, now, true);
      if (event !== null) events.push(event);
    }
  }

  if (enabled.has(authorityRule)) {
    for (const decision of pendingDecisions(store)) {
      if (decision.authority !== "chief_pm" || !ownerCategories.has(decision.category)) continue;
      authorityKeys.push(decision.id);
      const event = store.recordDedupedPolicyEvent({
        ruleCode: authorityRule, laneId: decision.laneId,
        summary: `Decision ${decision.id} requires owner authority`,
        detail: { decisionId: decision.id, category: decision.category, actual: decision.authority, required: "owner" },
      }, decision.id, now);
      if (event !== null) events.push(event);
    }
  }

  const ciRule = "pr_green_ci";
  // Merged PR backfills contribute to Factory metrics only.
  const targets = new Map(store.listGitHubPrTargets(now, 0).map((pr) => [`${pr.repository}#${pr.number}`, pr]));
  const laneBySlug = new Map(lanes.map((lane) => [lane.slug.toLowerCase(), lane]));
  const threadLane = new Map<string, string>();
  for (const pr of store.listT3ThreadPrs()) {
    if (pr.prHost.toLocaleLowerCase() !== "github.com") continue;
    const prKey = `${pr.repository.toLocaleLowerCase()}#${pr.number}`;
    if (threadLane.has(prKey)) continue;
    const agent = agents.find((candidate) => {
      const slash = candidate.externalRef.indexOf("/");
      return candidate.hostId === pr.hostId && slash >= 0
        && candidate.externalRef.slice(slash + 1) === pr.threadId;
    });
    if (agent === undefined) continue;
    const lane = agent.laneId === null
      ? lanes.find((candidate) => candidate.ownerAgentId === agent.id)
      : lanes.find((candidate) => candidate.id === agent.laneId);
    if (lane !== undefined) threadLane.set(prKey, lane.id);
  }
  for (const pr of store.listGitHubPrChecks()) {
    const name = `${pr.repository}#${pr.number}`;
    const target = targets.get(name);
    if (target === undefined || pr.isDraft || pr.rollupState === "closed" || pr.rollupState === "success") continue;
    const key = `github:${name}`;
    const repositoryName = pr.repository.split("/").at(-1)?.toLocaleLowerCase() ?? "";
    const lane = laneForRepositoryName(repositoryName, laneBySlug, store.displayConfig.repoAliases)
      ?? lanes.find((candidate) => candidate.id === threadLane.get(`${pr.repository.toLocaleLowerCase()}#${pr.number}`));
    if ((lane !== undefined && (lane.status === "paused" || lane.status === "archived" || /\bparked\b/i.test(lane.name)))
      || agents.some((agent) => agent.id === lane?.ownerAgentId && parkedAgentIds.has(agent.id))) continue;
    const detail = { ...pr, laneSlug: lane?.slug ?? null };
    const cause = pr.rollupState === "error"
      ? (pr.lastError ? `CI error: ${pr.lastError}` : "CI could not be checked")
      : pr.totalChecks > 0 && pr.failedChecks > 0 ? `${pr.failedChecks}/${pr.totalChecks} checks failed` : "CI failed";
    const prefix = lane === undefined ? "" : `${lane.name} · `;
    const streakKey = `${key}:${pr.failureStreak}`;
    const twoFailureStop = enabled.has(failureRule) && pr.consecutiveFailures >= 2
      && (target.watching || store.hasOpenPolicyEvent(failureRule, streakKey));
    if (twoFailureStop) {
      failureKeys.push(streakKey);
      if (pr.rollupState === "failure") {
        const event = store.recordDedupedPolicyEvent({
          ruleCode: failureRule, laneId: lane?.id ?? null,
          summary: `${prefix}${name}: ${cause} (${pr.consecutiveFailures} consecutive heads)`, detail,
        }, streakKey, now, true);
        if (event !== null) events.push(event);
      }
    }
    if (!twoFailureStop && enabled.has(ciRule) && (
      pr.rollupState === "failure" || pr.rollupState === "error"
      || (pr.rollupState === "pending" && pr.consecutiveFailures > 0 && store.hasOpenPolicyEvent(ciRule, key))
    )) {
      ciKeys.push(key);
      if (pr.rollupState !== "pending") {
        const event = store.recordDedupedPolicyEvent({
          ruleCode: ciRule, laneId: lane?.id ?? null, summary: `${prefix}${name}: ${cause}`,
          detail: { ...detail, routeTo: "lane_manager", ownerPage: false },
        }, key, now);
        if (event !== null) events.push(event);
      }
    }
  }
  if (enabled.has("goal_stale")) {
    const configuredHours = store.listPolicyRules().find((rule) => rule.code === "goal_stale")?.params;
    const policyHours = configuredHours !== null && typeof configuredHours === "object" && !Array.isArray(configuredHours)
      ? configuredHours.staleHours : undefined;
    const staleHours = options.goalStaleHours ?? (typeof policyHours === "number" && Number.isFinite(policyHours) && policyHours > 0
      ? policyHours : 24);
    for (const lane of store.listLanes()) {
      if (lane.status !== "active" || /\bparked\b/i.test(lane.name)
        || (lane.ownerAgentId !== null && parkedAgentIds.has(lane.ownerAgentId))) continue;
      const goal = store.getLatestGoal(lane.id);
      if (goal === null || goal.completedAt !== null || (goal.metricTarget > 0 && goal.metricCurrent !== null
        && goal.metricCurrent >= goal.metricTarget)) continue;
      const updatedMs = Date.parse(goal.updatedAt);
      if (!Number.isFinite(updatedMs) || timestamp - updatedMs < staleHours * 3_600_000) continue;
      const key = goalStaleKey(lane.id, goal.id);
      goalKeys.push(key);
      const event = store.recordDedupedPolicyEvent({
        ruleCode: "goal_stale", laneId: lane.id,
        summary: `${lane.name}: no recorded goal update for ${staleHours}h`,
        detail: {
          laneSlug: lane.slug, goalId: goal.id, updatedAt: goal.updatedAt, staleHours,
          routeTo: "chief_pm", ownerPage: false,
        },
      }, key, now);
      if (event !== null) events.push(event);
    }
  }
  store.resolveInactivePolicyEvents("goal_stale", goalKeys, now);
  if (enabled.has("goal_exceeded_unclosed") || enabled.has("goal_duplicate_open")) {
    const exceededRule = store.listPolicyRules().find((rule) => rule.code === "goal_exceeded_unclosed")?.params;
    const graceHoursValue = exceededRule !== null && typeof exceededRule === "object" && !Array.isArray(exceededRule)
      ? exceededRule.graceHours : undefined;
    const graceHours = options.goalExceededGraceHours ?? (typeof graceHoursValue === "number" && Number.isFinite(graceHoursValue) && graceHoursValue > 0
      ? graceHoursValue : 24);
    for (const lane of lanes) {
      if (lane.status !== "active" || /\bparked\b/i.test(lane.name)
        || (lane.ownerAgentId !== null && parkedAgentIds.has(lane.ownerAgentId))) continue;
      const openGoals = store.listGoals(lane.id).filter((goal) => goal.completedAt === null);
      if (enabled.has("goal_exceeded_unclosed")) for (const goal of openGoals) {
        if (!(goal.metricTarget > 0 && goal.metricCurrent !== null && goal.metricCurrent >= goal.metricTarget)) continue;
        const updatedMs = Date.parse(goal.updatedAt);
        if (!Number.isFinite(updatedMs) || timestamp - updatedMs < graceHours * 3_600_000) continue;
        const key = goalExceededKey(lane.id, goal.id);
        exceededKeys.push(key);
        const event = store.recordDedupedPolicyEvent({
          ruleCode: "goal_exceeded_unclosed", laneId: lane.id,
          summary: `${lane.name}: goal reached target (${goal.metricCurrent}/${goal.metricTarget}) but remains open after ${graceHours}h`,
          detail: { laneSlug: lane.slug, goalId: goal.id, metricCurrent: goal.metricCurrent, metricTarget: goal.metricTarget,
            updatedAt: goal.updatedAt, graceHours, routeTo: "chief_pm", ownerPage: false },
        }, key, now);
        if (event !== null) events.push(event);
      }
      if (enabled.has("goal_duplicate_open") && openGoals.length >= 2) {
        const key = `goal-duplicate:${lane.id}`;
        duplicateKeys.push(key);
        const event = store.recordDedupedPolicyEvent({
          ruleCode: "goal_duplicate_open", laneId: lane.id,
          summary: `${lane.name}: ${openGoals.length} open goals simultaneously`,
          detail: { laneSlug: lane.slug, openGoalIds: openGoals.map((goal) => goal.id), openCount: openGoals.length,
            routeTo: "chief_pm", ownerPage: false },
        }, key, now);
        if (event !== null) events.push(event);
      }
    }
  }
  store.resolveInactivePolicyEvents("goal_exceeded_unclosed", exceededKeys, now);
  store.resolveInactivePolicyEvents("goal_duplicate_open", duplicateKeys, now);
  store.resolveInactivePolicyEvents(ciRule, ciKeys, now);
  events.push(...evaluateBudgets(store, now, enabled.has("budget_cap")));
  store.resolveInactivePolicyEvents(failureRule, failureKeys, now);
  store.resolveInactivePolicyEvents(authorityRule, authorityKeys, now);
  store.resolvePolicyEventsForAgents([...parkedAgentIds], now);
  const health = readPlatformHealth(store, options);
  if (options.markStalled) for (const run of health.stalledRuns) store.markRunStalled(run.id);
  return { ...health, events };
}
