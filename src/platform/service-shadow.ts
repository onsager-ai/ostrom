import type { CurrentStateAudit } from "./current-state.ts";

export type CurrentStateDifference = { path: string; local: unknown; remote: unknown };
export type CurrentStateShadowComparison = { schema: "ostrom.current-state/v1"; matches: boolean; differences: CurrentStateDifference[] };

function sortById<T extends { id: string }>(rows: readonly T[]): T[] {
  return [...rows].sort((a, b) => a.id.localeCompare(b.id));
}

function comparable(state: CurrentStateAudit): Record<string, unknown> {
  return {
    schema: state.schema,
    revision: state.revision,
    activeLaneCount: state.activeLaneCount,
    activeRunCount: state.activeRunCount,
    effectiveDecisionCount: state.effectiveDecisionCount,
    currentCheckpointCount: state.currentCheckpointCount,
    lanes: [...state.lanes].sort((a, b) => a.lane.id.localeCompare(b.lane.id)).map(({ lane, decisions, checkpoints, activeRuns }) => ({
      lane: { id: lane.id, slug: lane.slug, name: lane.name, status: lane.status, ownerAgentId: lane.ownerAgentId,
        priorityRank: lane.priorityRank, role: lane.role, ownerHost: lane.ownerHost, ownerEnvId: lane.ownerEnvId,
        ownerThreadId: lane.ownerThreadId, ownerHarness: lane.ownerHarness, group: lane.group,
        parkedReason: lane.parkedReason, projectPaths: lane.projectPaths, repositories: lane.repositories, silentThresholdHours: lane.silentThresholdHours },
      decisions: sortById(decisions).map(({ id, laneId, authority, category, urgency, title, status, decidedBy, answer, chosenOption, supersededById, expiresAt }) => ({
        id, laneId, authority, category, urgency, title, status, decidedBy, answer, chosenOption, supersededById, expiresAt,
      })),
      checkpoints: sortById(checkpoints).map(({ id, laneId, kind, summary, ownerLine, evidence, refId, actorThread }) => ({ id, laneId, kind, summary, ownerLine, evidence, refId, actorThread })),
      activeRuns: sortById(activeRuns).map(({ id, agentId, laneId, connectorKind, hostId, externalRunRef, status, model, failureCount, waitingDetail }) => ({
        id, agentId, laneId, connectorKind, hostId, externalRunRef, status, model, failureCount, waitingDetail,
      })),
    })),
    globalDecisions: sortById(state.globalDecisions).map(({ id, laneId, authority, category, urgency, title, status, decidedBy, answer, chosenOption, supersededById, expiresAt }) => ({
      id, laneId, authority, category, urgency, title, status, decidedBy, answer, chosenOption, supersededById, expiresAt,
    })),
    unassignedRuns: sortById(state.unassignedRuns).map(({ id, agentId, laneId, connectorKind, hostId, externalRunRef, status, model, failureCount, waitingDetail }) => ({
      id, agentId, laneId, connectorKind, hostId, externalRunRef, status, model, failureCount, waitingDetail,
    })),
    gaps: [...state.gaps].sort((a, b) => `${a.kind}:${a.recordId}`.localeCompare(`${b.kind}:${b.recordId}`)),
    entityCoverage: state.entityCoverage,
  };
}

function collectDifferences(local: unknown, remote: unknown, path = "$", output: CurrentStateDifference[] = []): CurrentStateDifference[] {
  if (Object.is(local, remote)) return output;
  if (Array.isArray(local) !== Array.isArray(remote)) {
    output.push({ path, local, remote });
    return output;
  }
  if (Array.isArray(local) && Array.isArray(remote)) {
    const length = Math.max(local.length, remote.length);
    for (let index = 0; index < length; index++) collectDifferences(local[index], remote[index], `${path}[${index}]`, output);
    return output;
  }
  if (typeof local === "object" && local !== null && typeof remote === "object" && remote !== null) {
    const keys = new Set([...Object.keys(local), ...Object.keys(remote)]);
    for (const key of [...keys].sort()) collectDifferences((local as Record<string, unknown>)[key], (remote as Record<string, unknown>)[key], `${path}.${key}`, output);
    return output;
  }
  output.push({ path, local, remote });
  return output;
}

export function compareCurrentState(local: CurrentStateAudit, remote: CurrentStateAudit): CurrentStateShadowComparison {
  const left = comparable(local);
  const right = comparable(remote);
  const differences = collectDifferences(left, right);
  return { schema: "ostrom.current-state/v1", matches: differences.length === 0, differences };
}
