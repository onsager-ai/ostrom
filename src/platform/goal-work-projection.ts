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
type Run = { machine_key: string; thread_id: string; run_id: string; status: string; requested_at: string; _gen: number };
type Target = { goalId: string; planId: string; revisionId: string; digest: string; krId: string };
type Window = { since: string; until: string };

// These bindings are agreement-case inputs. The weekly-plan read does not yet publish them.
type Approval = Target & { decisionId: string; effective: Window };
type Assignment = DispatchKey & Target & { assignmentRevision: string; effective: Window };
type Acceptance = AttemptKey & Target & {
  receiptRevision: string;
  checkpoint: Pick<LaneCheckpoint, "id" | "laneId" | "createdAt">;
};
type Cost = { usageId: string; incurredAt: string; valuationClass: "exact_metered" | "proxy"; usd: number };

export type GoalWorkProjectionInput = {
  window: Window;
  lineage: {
    manifestGeneration: number;
    dispatches: readonly Dispatch[];
    runEdges: readonly RunEdge[];
    runs: readonly Run[];
    verifiedOrigins: readonly { machine_key: string; environment_id: string; child_machine_key: string }[];
  };
  costs: readonly Cost[];
  costLinks: readonly (AttemptKey & { usageId: string })[];
  goal: Pick<Goal, "id" | "laneId" | "weekStart" | "approvedDecisionId">;
  revision: Pick<ReturnType<typeof weeklyPlanRevision>, "content" | "digest">;
  approval: Approval | null;
  assignment: Assignment;
  acceptance: Acceptance | null;
};

const dispatchKey = ({ machine_key, delegate_id }: DispatchKey) => JSON.stringify([machine_key, delegate_id]);
const attemptKey = ({ machine_key, child_thread_id, child_run_id }: AttemptKey) =>
  JSON.stringify([machine_key, child_thread_id, child_run_id]);
const targetKey = ({ goalId, planId, revisionId, digest, krId }: Target) =>
  JSON.stringify([goalId, planId, revisionId, digest, krId]);

function includes({ since, until }: Window, time: string): boolean {
  const instant = Date.parse(time);
  return Date.parse(since) <= instant && instant < Date.parse(until);
}

function projectLineage({ dispatches, runEdges, runs, verifiedOrigins }: GoalWorkProjectionInput["lineage"]) {
  const runByKey = new Map(runs.map((row) => [JSON.stringify([row.machine_key, row.thread_id, row.run_id]), row]));
  const dispatchByKey = new Map(dispatches.map((row) => [dispatchKey(row), row]));
  const attempts = [];
  const unresolved = [];
  for (const row of runEdges) {
    const attempt = { machine_key: row.machine_key, child_thread_id: row.child_thread_id, child_run_id: row.child_run_id };
    const dispatch = row.delegate_id === null ? undefined
      : dispatchByKey.get(dispatchKey({ machine_key: row.machine_key, delegate_id: row.delegate_id }));
    const run = runByKey.get(attemptKey(attempt));
    if (row.ambiguity_reason !== null || row.evidence === null || dispatch === undefined || dispatch.ambiguity_reason !== null
      || dispatch.child_thread_id !== row.child_thread_id || run === undefined) {
      unresolved.push({ attempt, reason: row.ambiguity_reason ?? "unmatched_local_run", rowGeneration: row._gen });
    } else {
      attempts.push({ dispatch, attempt, run, evidence: row.evidence,
        edgeGeneration: row._gen });
    }
  }
  for (const dispatch of dispatches) {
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
      const run = runByKey.get(attemptKey(attempt));
      if (run !== undefined) {
        attempts.push({ dispatch, attempt, run, evidence: "verified_remote_origin", edgeGeneration: dispatch._gen });
        continue;
      }
      reason = "remote_run_unmatched";
    }
    unresolved.push({ dispatch: { machine_key, delegate_id }, remote_environment_id, remote_thread_id, remote_run_id,
      reason, rowGeneration: dispatch._gen });
  }
  return { attempts, unresolved };
}

// One explicitly bound output and one independently recorded acceptance for the pinned case.
export function projectGoalWork(input: GoalWorkProjectionInput) {
  const { window, lineage, goal, revision, approval, assignment, acceptance } = input;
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
  const linksByUsage = Map.groupBy(input.costLinks, ({ usageId }) => usageId);
  const incurred = new Map<string, (typeof attempts)[number]>();
  const costs = input.costs.filter(({ incurredAt }) => includes(window, incurredAt)).map(({ usageId, incurredAt, valuationClass, usd }) => {
    const cost = { usageId, incurredAt, valuationClass, usd };
    const keys = new Set(linksByUsage.get(usageId)?.map(attemptKey));
    const [key] = keys;
    const matches = key === undefined ? undefined : attemptsByKey.get(key);
    const [match] = matches ?? [];
    let reason: string;
    if (keys.size > 1 || (matches?.length ?? 0) > 1) reason = "ambiguous_attempt";
    else if (match === undefined || key === undefined) reason = "unmatched_attempt";
    else if (!assigned(match.dispatch, incurredAt)) {
      reason = "no_effective_assignment";
    } else {
      incurred.set(key, match);
      return { ...cost, assignmentRevision: assignment.assignmentRevision, attempt: match.attempt, reason: null };
    }
    return { ...cost, assignmentRevision: null, attempt: null, reason };
  });

  const receiptMatches = acceptance === null ? [] : attemptsByKey.get(attemptKey(acceptance)) ?? [];
  const [acceptedAttempt] = receiptMatches;
  const accepted = acceptance !== null && receiptMatches.length === 1 && acceptedAttempt !== undefined
    && targetKey(acceptance) === targetKey(target) && acceptance.checkpoint.laneId === goal.laneId
    && includes(window, acceptance.checkpoint.createdAt) && Date.parse(acceptedAttempt.run.requested_at) <= Date.parse(acceptance.checkpoint.createdAt)
    && assigned(acceptedAttempt.dispatch, acceptedAttempt.run.requested_at)
    ? { receiptRevision: acceptance.receiptRevision, checkpointId: acceptance.checkpoint.id,
        acceptedAt: acceptance.checkpoint.createdAt, attempt: acceptedAttempt.attempt }
    : null;

  const dispatch = incurred.values().next().value?.dispatch ?? (accepted === null ? undefined : acceptedAttempt?.dispatch);
  return {
    window, manifestGeneration: lineage.manifestGeneration, unresolved, costs,
    output: dispatch === undefined ? null : {
      target, approvalDecisionId: goal.approvedDecisionId, assignmentRevision: assignment.assignmentRevision,
      dispatch: { machine_key: dispatch.machine_key, delegate_id: dispatch.delegate_id,
        parent_thread_id: dispatch.parent_thread_id, parent_run_id: dispatch.parent_run_id,
        parent_node_id: dispatch.parent_node_id, rowGeneration: dispatch._gen },
      incurredAttempts: [...incurred.values()].map(({ attempt, run, evidence, edgeGeneration }) =>
        ({ ...attempt, status: run.status, evidence, edgeGeneration, runGeneration: run._gen })),
      accepted,
    },
  };
}
