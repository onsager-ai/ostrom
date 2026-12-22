import { createHash } from "node:crypto";
import type { PlatformStore } from "./store.ts";
import type { Agent, Decision, Lane, LaneCheckpoint, Run } from "./types.ts";

const activeRunStatuses = new Set<Run["status"]>(["running", "waiting_input", "waiting_approval", "stalled"]);
const staleRunMs = 2 * 60 * 60 * 1000;

export type CurrentCheckpointSet = { laneId: string; laneSlug: string; checkpoints: LaneCheckpoint[] };
export type CurrentStateGapKind =
  | "lane_owner_missing" | "lane_owner_agent_missing" | "lane_owner_lane_mismatch"
  | "run_without_lane" | "run_agent_lane_mismatch" | "stale_active_run" | "malformed_decision_expiry";
export type CurrentStateGap = { kind: CurrentStateGapKind; laneId: string | null; laneSlug: string | null; recordId: string; detail: string };
export type CurrentStateEntityCoverage = { represented: boolean; observedCount: number; reason: string };

export type CurrentStateAudit = {
  schema: "ostrom.current-state/v1";
  generatedAt: string;
  revision: string;
  lanes: { lane: Lane; decisions: Decision[]; checkpoints: LaneCheckpoint[]; activeRuns: Run[] }[];
  activeLaneCount: number;
  activeRunCount: number;
  effectiveDecisionCount: number;
  currentCheckpointCount: number;
  globalDecisions: Decision[];
  unassignedRuns: Run[];
  gaps: CurrentStateGap[];
  entityCoverage: { workItem: CurrentStateEntityCoverage; assignment: CurrentStateEntityCoverage; runEvent: CurrentStateEntityCoverage };
};

type CurrentStateWithoutRevision = Omit<CurrentStateAudit, "revision">;

function stableValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stableValue);
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(Object.entries(value)
      .filter(([key]) => key !== "generatedAt")
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, entry]) => [key, stableValue(entry)]));
  }
  return value;
}

function revisionFor(state: CurrentStateWithoutRevision): string {
  return createHash("sha256").update(JSON.stringify(stableValue(state))).digest("hex");
}

function validTimestamp(value: string | null): number | null {
  if (value === null) return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function effectiveDecisionReport(input: Decision[], now: Date, activeLaneIds: Set<string>): { decisions: Decision[]; malformed: Decision[] } {
  const nowMs = now.getTime();
  const decisions: Decision[] = [];
  const malformed: Decision[] = [];
  for (const decision of input) {
    if (decision.status !== "pending" && decision.status !== "approved" && decision.status !== "deferred") continue;
    if (decision.laneId !== null && !activeLaneIds.has(decision.laneId)) continue;
    if (decision.supersededById !== null) continue;
    if (decision.expiresAt !== undefined) {
      const expiresAt = validTimestamp(decision.expiresAt);
      if (expiresAt === null) {
        malformed.push(decision);
        continue;
      }
      if (expiresAt <= nowMs) continue;
    }
    decisions.push(decision);
  }
  return { decisions, malformed };
}

export function listEffectiveDecisions(store: PlatformStore, now = new Date(), laneId?: string | null): Decision[] {
  const activeLaneIds = new Set(store.listLanes().filter(({ status }) => status === "active").map(({ id }) => id));
  return effectiveDecisionReport(store.listDecisions({ status: "all" }), now, activeLaneIds)
    .decisions.filter((decision) => laneId === undefined || decision.laneId === laneId);
}

export function listCurrentCheckpoints(store: PlatformStore, laneSlug?: string): CurrentCheckpointSet[] {
  return groupCheckpoints(store.listCurrentCheckpoints({ laneSlug, activeOnly: true }));
}

function groupCheckpoints(rows: LaneCheckpoint[]): CurrentCheckpointSet[] {
  const byLane = new Map<string, CurrentCheckpointSet>();
  for (const row of rows) {
    let current = byLane.get(row.laneId);
    if (current === undefined) {
      current = { laneId: row.laneId, laneSlug: row.laneSlug, checkpoints: [] };
      byLane.set(row.laneId, current);
    }
    current.checkpoints.push(row);
  }
  return [...byLane.values()].sort((a, b) => a.laneSlug.localeCompare(b.laneSlug));
}

function laneForRun(run: Run, agents: Map<string, Agent>): Lane["id"] | null {
  return run.laneId ?? agents.get(run.agentId)?.laneId ?? null;
}

export function readCurrentStateAudit(store: PlatformStore, now = new Date()): CurrentStateAudit {
  return projectCurrentState({
    lanes: store.listLanes(),
    agents: store.listAgents(),
    runs: store.listRuns({ active: true }),
    totalRunCount: store.countRuns(),
    decisions: store.listDecisions({ status: "all" }),
    checkpoints: store.listCurrentCheckpoints({ activeOnly: true }),
  }, now);
}

type CurrentStateInputs = {
  lanes: Lane[];
  agents: Agent[];
  runs: Run[];
  totalRunCount: number;
  decisions: Decision[];
  checkpoints: LaneCheckpoint[];
};

export function projectCurrentState(input: CurrentStateInputs, now: Date): CurrentStateAudit {
  const lanes = input.lanes.filter(({ status }) => status === "active");
  const laneById = new Map(lanes.map((lane) => [lane.id, lane]));
  const activeLaneIds = new Set(lanes.map(({ id }) => id));
  const agents = new Map(input.agents.map((agent) => [agent.id, agent]));
  const activeRuns = input.runs.filter((run) => activeRunStatuses.has(run.status) && run.completedAt === null);
  const decisionReport = effectiveDecisionReport(input.decisions, now, activeLaneIds);
  const effectiveDecisions = decisionReport.decisions;
  const checkpoints = groupCheckpoints(input.checkpoints);
  const checkpointsByLane = new Map(checkpoints.map((entry) => [entry.laneId, entry.checkpoints]));
  const gaps: CurrentStateGap[] = decisionReport.malformed.map((decision) => ({
    kind: "malformed_decision_expiry", laneId: decision.laneId,
    laneSlug: decision.laneId === null ? null : laneById.get(decision.laneId)?.slug ?? null,
    recordId: decision.id, detail: "Decision has an invalid expiry timestamp and was excluded from current state",
  }));
  for (const lane of lanes) {
    if (lane.ownerAgentId === null) {
      gaps.push({ kind: "lane_owner_missing", laneId: lane.id, laneSlug: lane.slug, recordId: lane.id, detail: "Active lane has no owner agent" });
      continue;
    }
    const owner = agents.get(lane.ownerAgentId);
    if (owner === undefined) gaps.push({ kind: "lane_owner_agent_missing", laneId: lane.id, laneSlug: lane.slug, recordId: lane.ownerAgentId, detail: "Lane points to an agent record that does not exist" });
    else if (owner.laneId !== lane.id) gaps.push({ kind: "lane_owner_lane_mismatch", laneId: lane.id, laneSlug: lane.slug, recordId: owner.id, detail: `Lane owner agent is assigned to ${owner.laneId ?? "no lane"}` });
  }
  for (const run of activeRuns) {
    const agent = agents.get(run.agentId);
    const resolvedLaneId = laneForRun(run, agents);
    const lane = resolvedLaneId === null ? undefined : laneById.get(resolvedLaneId);
    if (lane === undefined) gaps.push({ kind: "run_without_lane", laneId: null, laneSlug: null, recordId: run.id, detail: "Active run cannot be assigned to an active lane" });
    if (run.laneId !== null && agent?.laneId !== null && agent?.laneId !== undefined && run.laneId !== agent.laneId) {
      gaps.push({ kind: "run_agent_lane_mismatch", laneId: lane?.id ?? run.laneId, laneSlug: lane?.slug ?? null, recordId: run.id, detail: "Run lane differs from the agent lane" });
    }
    const updatedMs = validTimestamp(run.updatedAt);
    if (updatedMs === null || now.getTime() - updatedMs > staleRunMs) gaps.push({ kind: "stale_active_run", laneId: lane?.id ?? null, laneSlug: lane?.slug ?? null, recordId: run.id, detail: "Active run has no recent source update" });
  }
  const unassignedRuns = activeRuns.filter((run) => {
    const laneId = laneForRun(run, agents);
    return laneId === null || !activeLaneIds.has(laneId);
  });
  const laneRunCounts = new Map<string, number>();
  for (const run of activeRuns) {
    const laneId = laneForRun(run, agents);
    if (laneId !== null && activeLaneIds.has(laneId)) laneRunCounts.set(laneId, (laneRunCounts.get(laneId) ?? 0) + 1);
  }
  const multiRunLanes = [...laneRunCounts.values()].filter((count) => count > 1).length;
  const currentLanes = lanes.map((lane) => ({
    lane,
    decisions: effectiveDecisions.filter((decision) => decision.laneId === lane.id).sort((a, b) => a.id.localeCompare(b.id)),
    checkpoints: (checkpointsByLane.get(lane.id) ?? []).sort((a, b) => a.id.localeCompare(b.id)),
    activeRuns: activeRuns.filter((run) => laneForRun(run, agents) === lane.id).sort((a, b) => a.id.localeCompare(b.id)),
  })).sort((a, b) => a.lane.id.localeCompare(b.lane.id));
  const state: CurrentStateWithoutRevision = {
    schema: "ostrom.current-state/v1", generatedAt: now.toISOString(), lanes: currentLanes,
    activeLaneCount: lanes.length, activeRunCount: activeRuns.length, effectiveDecisionCount: effectiveDecisions.length,
    currentCheckpointCount: checkpoints.reduce((count, lane) => count + lane.checkpoints.length, 0),
    globalDecisions: effectiveDecisions.filter(({ laneId }) => laneId === null).sort((a, b) => a.id.localeCompare(b.id)),
    unassignedRuns: [...unassignedRuns].sort((a, b) => a.id.localeCompare(b.id)),
    gaps: [...gaps].sort((a, b) => `${a.kind}:${a.recordId}`.localeCompare(`${b.kind}:${b.recordId}`)),
    entityCoverage: {
      workItem: { represented: false, observedCount: activeRuns.length, reason: `No work_item relation exists. ${activeRuns.length} active runs and ${multiRunLanes} lanes with multiple active runs were observed.` },
      assignment: { represented: false, observedCount: activeRuns.length, reason: "Accountability is inferred from lane ownership and agent membership." },
      runEvent: { represented: false, observedCount: input.totalRunCount, reason: "Run stores only its latest state, so source observation history is not represented." },
    },
  };
  return { ...state, revision: revisionFor(state) };
}
