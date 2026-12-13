import type { Goal, LaneCheckpoint } from "./types.ts";
import type { weeklyPlanRevision } from "./weekly-plans.ts";

type DispatchKey = { machine_key: string; delegate_id: string };
type AttemptKey = { machine_key: string; child_thread_id: string; child_run_id: string };
type Dispatch = DispatchKey & {
  parent_thread_id: string; parent_run_id: string | null; parent_node_id: string;
  child_thread_id: string | null;
  remote_environment_id: string | null; remote_thread_id: string | null; remote_run_id: string | null;
  ambiguity_reason: string | null; _gen: number;
};
type RunEdge = AttemptKey & {
  delegate_id: string | null; evidence: string | null; ambiguity_reason: string | null; _gen: number;
};
type Thread = { machine_key: string; thread_id: string; _gen: number };
type Run = Thread & { run_id: string; status: string; requested_at: string };
type LineageSource = {
  machine_key: string;
  lineage_coverage: "unavailable" | "unsupported" | "partial" | "supported" | "omitted_for_size" | "invalid_identifiers";
  runs_truncated?: boolean | null;
  _gen: number;
};
type Target = { goalId: string; planId: string; revisionId: string; digest: string; krId: string };
type Window = { since: string; until: string };

// These bindings are agreement-case inputs. The weekly-plan read does not yet publish them.
type Approval = Target & { decisionId: string; effective: Window };
type Assignment = DispatchKey & Target & { assignmentRevision: string; effective: Window };
type Acceptance = AttemptKey & Target & {
  receiptRevision: string;
  checkpoint: Pick<LaneCheckpoint, "id" | "laneId" | "createdAt">;
};
type UsageKey = { producerOrigin: string } & (
  { grain: "fact_step"; stepUid: string } | { grain: "turn_fact_without_steps"; turnFactId: string }
);
type Valuation = { incurredAt: string; valuationClass: "exact_metered" | "proxy"; usd: number };
type ExcludedUsage = {
  observationId: string;
  reason: "copied_usage" | "overlapping_usage" | "unproven_usage_grain";
};
type UsageGap = ExcludedUsage | { usage: UsageKey; reason: "unverified_producer_origin" | "conflicting_usage_values" };
type UsageObservation = Valuation & (
  { usage: UsageKey; evidence: "verified_exclusive" } | ExcludedUsage
);
type CostSource = {
  revision: string;
  coverage: "complete_synthetic_fixture";
  asOf: string;
  window: Window;
};

export type GoalWorkProjectionInput = {
  window: Window;
  lineage: {
    manifestGeneration: number;
    dispatches: readonly Dispatch[];
    runEdges: readonly RunEdge[];
    threads: readonly Thread[];
    runs: readonly Run[];
    lineageSources: readonly LineageSource[];
    verifiedOrigins: readonly { machine_key: string; environment_id: string; child_machine_key: string }[];
  };
  costSource: CostSource;
  verifiedCostOrigins: readonly string[];
  usageObservations: readonly UsageObservation[];
  costLinks: readonly (AttemptKey & { usage: UsageKey })[];
  goal: Pick<Goal, "id" | "laneId" | "weekStart" | "approvedDecisionId">;
  revision: Pick<ReturnType<typeof weeklyPlanRevision>, "content" | "digest">;
  approval: Approval | null;
  assignment: Assignment;
  acceptance: Acceptance | null;
};

const dispatchKey = ({ machine_key, delegate_id }: DispatchKey) => JSON.stringify([machine_key, delegate_id]);
const threadKey = (machine: string, thread: string) => JSON.stringify([machine, thread]);
const runKey = (machine: string, thread: string, run: string) => JSON.stringify([machine, thread, run]);
const attemptKey = ({ machine_key, child_thread_id, child_run_id }: AttemptKey) =>
  runKey(machine_key, child_thread_id, child_run_id);
const targetKey = ({ goalId, planId, revisionId, digest, krId }: Target) =>
  JSON.stringify([goalId, planId, revisionId, digest, krId]);
const usageKey = (usage: UsageKey) => JSON.stringify([
  usage.producerOrigin, usage.grain, usage.grain === "fact_step" ? usage.stepUid : usage.turnFactId,
]);

function includes({ since, until }: Window, time: string): boolean {
  const instant = Date.parse(time);
  return Date.parse(since) <= instant && instant < Date.parse(until);
}

function projectLineage({ dispatches, runEdges, threads, runs, lineageSources, verifiedOrigins }: GoalWorkProjectionInput["lineage"]) {
  const threadByKey = new Map(threads.map((row) => [threadKey(row.machine_key, row.thread_id), row]));
  const runByKey = new Map(runs.map((row) => [runKey(row.machine_key, row.thread_id, row.run_id), row]));
  const dispatchByKey = new Map(dispatches.map((row) => {
    const { machine_key, parent_thread_id, parent_run_id } = row;
    const parentThread = threadByKey.get(threadKey(machine_key, parent_thread_id));
    const parentRun = parent_run_id === null ? undefined : runByKey.get(runKey(machine_key, parent_thread_id, parent_run_id));
    return [dispatchKey(row), { ...row, parentThreadGeneration: parentThread?._gen ?? null,
      parentRunGeneration: parentRun?._gen ?? null }];
  }));
  const sourceByMachine = new Map(lineageSources.map((row) => [row.machine_key, row]));
  const attempts = [];
  const unresolved = [];
  for (const row of runEdges) {
    const attempt = { machine_key: row.machine_key, child_thread_id: row.child_thread_id, child_run_id: row.child_run_id };
    const dispatch = row.delegate_id === null ? undefined
      : dispatchByKey.get(dispatchKey({ machine_key: row.machine_key, delegate_id: row.delegate_id }));
    const thread = threadByKey.get(threadKey(row.machine_key, row.child_thread_id));
    const run = runByKey.get(attemptKey(attempt));
    if (row.ambiguity_reason !== null || row.evidence === null || dispatch === undefined || dispatch.ambiguity_reason !== null
      || dispatch.parentThreadGeneration === null || dispatch.parentRunGeneration === null
      || dispatch.child_thread_id !== row.child_thread_id || thread === undefined || run === undefined) {
      unresolved.push({ attempt, reason: row.ambiguity_reason ?? "unmatched_local_run", rowGeneration: row._gen });
    } else {
      attempts.push({ dispatch, attempt, thread, run, evidence: row.evidence,
        edgeGeneration: row._gen });
    }
  }
  for (const dispatch of dispatchByKey.values()) {
    if (dispatch.ambiguity_reason === null) continue;
    const { machine_key, delegate_id, remote_environment_id, remote_thread_id, remote_run_id } = dispatch;
    const origins = new Set(verifiedOrigins.filter((mapping) =>
      mapping.machine_key === machine_key && mapping.environment_id === remote_environment_id
      && mapping.child_machine_key !== machine_key).map(({ child_machine_key }) => child_machine_key));
    const [childOrigin] = origins;
    let reason = dispatch.ambiguity_reason;
    if (reason === "remote_origin_unmapped" && origins.size === 1 && childOrigin !== undefined
      && remote_thread_id !== null && remote_run_id !== null) {
      const attempt = { machine_key: childOrigin, child_thread_id: remote_thread_id, child_run_id: remote_run_id };
      const thread = threadByKey.get(threadKey(childOrigin, remote_thread_id));
      const source = sourceByMachine.get(childOrigin);
      if (thread === undefined) {
        reason = source === undefined ? "remote_run_coverage_incomplete" : "remote_thread_coverage_incomplete";
      } else {
        const run = runByKey.get(attemptKey(attempt));
        if (run !== undefined) {
          attempts.push({ dispatch, attempt, thread, run, evidence: "verified_remote_origin", edgeGeneration: dispatch._gen });
          continue;
        }
        reason = source?.runs_truncated === false ? "remote_run_unmatched" : "remote_run_coverage_incomplete";
      }
    }
    unresolved.push({ dispatch: { machine_key, delegate_id }, remote_environment_id, remote_thread_id, remote_run_id,
      reason, rowGeneration: dispatch._gen });
  }
  return { attempts, unresolved };
}

function normalizeUsage({ usageObservations, verifiedCostOrigins }: GoalWorkProjectionInput) {
  const values = [];
  const gaps: UsageGap[] = [];
  const candidates = usageObservations.flatMap((observation) => {
    if ("usage" in observation) return [observation];
    gaps.push({ observationId: observation.observationId, reason: observation.reason });
    return [];
  });
  const byUsage = Map.groupBy(candidates, ({ usage }) => usageKey(usage));
  for (const facts of byUsage.values()) {
    // Map.groupBy only creates nonempty groups.
    const { usage, incurredAt, valuationClass, usd } = facts[0]!;
    if (!verifiedCostOrigins.includes(usage.producerOrigin)) {
      gaps.push({ usage, reason: "unverified_producer_origin" });
    } else if (facts.some((fact) =>
      fact.incurredAt !== incurredAt || fact.valuationClass !== valuationClass || fact.usd !== usd)) {
      gaps.push({ usage, reason: "conflicting_usage_values" });
    } else {
      values.push({ usage, incurredAt, valuationClass, usd });
    }
  }
  return { values, gaps };
}

// One explicitly bound output and one independently recorded acceptance for the pinned case.
export function projectGoalWork(input: GoalWorkProjectionInput) {
  const { window, costSource, lineage, goal, revision, approval, assignment, acceptance } = input;
  if (costSource.window.since !== window.since || costSource.window.until !== window.until) {
    throw new Error("Cost source and projection require the same UTC window");
  }
  const { content, digest } = revision;
  const kr = content.keyResults.find(({ id }) => id === assignment.krId);
  const target = { goalId: goal.id, planId: content.planId, revisionId: content.revisionId, digest, krId: assignment.krId };
  const targetMatches = content.laneId === goal.laneId && content.weekStart === goal.weekStart && kr?.goalId === goal.id
    && targetKey(assignment) === targetKey(target) && approval !== null && targetKey(approval) === targetKey(target)
    && goal.approvedDecisionId === approval.decisionId;

  const { attempts, unresolved } = projectLineage(lineage);
  const assigned = (dispatch: Dispatch, at: string) => targetMatches && approval !== null
    && dispatchKey(dispatch) === dispatchKey(assignment) && includes(assignment.effective, at)
    && includes(approval.effective, at);
  const attemptsByKey = Map.groupBy(attempts, ({ attempt }) => attemptKey(attempt));
  const incurredAttempts = attempts.filter(({ dispatch, attempt, run }) =>
    attemptsByKey.get(attemptKey(attempt))?.length === 1
    && includes(window, run.requested_at) && assigned(dispatch, run.requested_at));
  const { values, gaps: usageGaps } = normalizeUsage(input);
  const linksByUsage = Map.groupBy(input.costLinks, ({ usage }) => usageKey(usage));
  let costDispatch: (typeof attempts)[number]["dispatch"] | undefined;
  const costs = values.filter(({ incurredAt }) => includes(window, incurredAt)).map((cost) => {
    const keys = new Set(linksByUsage.get(usageKey(cost.usage))?.map(attemptKey));
    const [key] = keys;
    const matches = key === undefined ? undefined : attemptsByKey.get(key);
    const [match] = matches ?? [];
    let reason: string;
    if (keys.size > 1 || (matches?.length ?? 0) > 1) reason = "ambiguous_attempt";
    else if (match === undefined) reason = "unmatched_attempt";
    else if (!assigned(match.dispatch, cost.incurredAt)) {
      reason = "no_effective_assignment";
    } else {
      costDispatch ??= match.dispatch;
      return { ...cost, assignmentRevision: assignment.assignmentRevision, attempt: match.attempt, reason: null };
    }
    return { ...cost, assignmentRevision: null, attempt: null, reason };
  });

  const receiptMatches = acceptance === null ? [] : attemptsByKey.get(attemptKey(acceptance)) ?? [];
  const [acceptedAttempt] = receiptMatches;
  const accepted = acceptance !== null && receiptMatches.length === 1 && acceptedAttempt !== undefined
    && acceptedAttempt.run.status !== "cancelled"
    && targetKey(acceptance) === targetKey(target) && acceptance.checkpoint.laneId === goal.laneId
    && includes(window, acceptance.checkpoint.createdAt) && Date.parse(acceptedAttempt.run.requested_at) <= Date.parse(acceptance.checkpoint.createdAt)
    && assigned(acceptedAttempt.dispatch, acceptedAttempt.run.requested_at)
    ? { receiptRevision: acceptance.receiptRevision, checkpointId: acceptance.checkpoint.id,
        acceptedAt: acceptance.checkpoint.createdAt, attempt: acceptedAttempt.attempt }
    : null;

  const dispatch = incurredAttempts[0]?.dispatch ?? costDispatch
    ?? (accepted === null ? undefined : acceptedAttempt?.dispatch);
  return {
    window, manifestGeneration: lineage.manifestGeneration, lineageSources: lineage.lineageSources,
    unresolved, costSource, costs, usageGaps,
    output: dispatch === undefined ? null : {
      target, approvalDecisionId: goal.approvedDecisionId, assignmentRevision: assignment.assignmentRevision,
      dispatch: { machine_key: dispatch.machine_key, delegate_id: dispatch.delegate_id,
        parent_thread_id: dispatch.parent_thread_id, parent_run_id: dispatch.parent_run_id,
        parent_node_id: dispatch.parent_node_id, rowGeneration: dispatch._gen,
        parentThreadGeneration: dispatch.parentThreadGeneration, parentRunGeneration: dispatch.parentRunGeneration },
      incurredAttempts: incurredAttempts.map(({ attempt, thread, run, evidence, edgeGeneration }) =>
        ({ ...attempt, status: run.status, evidence, edgeGeneration, threadGeneration: thread._gen, runGeneration: run._gen })),
      accepted,
    },
  };
}
