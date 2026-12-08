import type { SQLInputValue } from "node:sqlite";

import type { Decision, DecisionStatus } from "./types.ts";

export type DecisionFilter = Partial<Pick<Decision, "authority" | "urgency" | "laneId">> & {
  status?: DecisionStatus | "all";
  ids?: readonly string[];
  limit?: number | undefined;
};

type JsonColumns<T, K extends keyof T> = Omit<T, K> & Record<K, string>;
type DecisionRow = JsonColumns<Omit<Decision, "expiresAt" | "ownerDeliveryStatus" | "chosenOption">, "evidence" | "options" | "answer">
  & { expiresAt: string | null; ownerDeliveryStatus?: Decision["ownerDeliveryStatus"] | null };

const decisionColumns = `id, lane_id AS laneId, authority, category, urgency, title,
  evidence_json AS evidence, recommendation, options_json AS options, status, requested_by AS requestedBy,
  decided_by AS decidedBy, answer_json AS answer, rationale, superseded_by_id AS supersededById,
  created_at AS createdAt, decided_at AS decidedAt, expires_at AS expiresAt,
  follow_up_goal_id AS followUpGoalId, follow_up_goal_status AS followUpGoalStatus`;

interface DecisionReader {
  get<T>(sql: string, ...args: SQLInputValue[]): T | null;
  all<T>(sql: string, ...args: SQLInputValue[]): T[];
}

function decisionFromRow(row: DecisionRow): Decision {
  const answer = JSON.parse(row.answer) as Decision["answer"];
  return {
    id: row.id, laneId: row.laneId, authority: row.authority, category: row.category, urgency: row.urgency,
    title: row.title, evidence: JSON.parse(row.evidence) as Decision["evidence"], recommendation: row.recommendation,
    options: JSON.parse(row.options) as Decision["options"], status: row.status, requestedBy: row.requestedBy,
    decidedBy: row.decidedBy, answer, rationale: row.rationale, supersededById: row.supersededById,
    createdAt: row.createdAt, decidedAt: row.decidedAt, followUpGoalId: row.followUpGoalId,
    followUpGoalStatus: row.followUpGoalStatus,
    chosenOption: typeof answer === "string" && answer.trim() !== "" ? answer : null,
    ...(row.expiresAt === null ? {} : { expiresAt: row.expiresAt }),
    ...(row.ownerDeliveryStatus == null ? {} : { ownerDeliveryStatus: row.ownerDeliveryStatus }),
  };
}

export function getDecision(reader: Pick<DecisionReader, "get">, id: string): Decision | null {
  const row = reader.get<DecisionRow>(`SELECT ${decisionColumns}, delivery_status AS ownerDeliveryStatus FROM decision_read WHERE id = ?`, id);
  return row === null ? null : decisionFromRow(row);
}

export function listDecisions(reader: Pick<DecisionReader, "all">, filter: DecisionFilter): Decision[] {
  const { status, authority, urgency, laneId, ids, limit } = filter;
  if (ids !== undefined && ids.length === 0) return [];
  const uniqueIds = [...new Set(ids)];
  const idFilter = uniqueIds.length === 0 ? "" : `AND id IN (${uniqueIds.map(() => "?").join(", ")})`;
  return reader.all<DecisionRow>(`SELECT ${decisionColumns}, delivery_status AS ownerDeliveryStatus FROM decision_read
      WHERE status = coalesce(?, status) AND authority = coalesce(?, authority)
        AND urgency = coalesce(?, urgency) AND (? = 0 OR lane_id IS ?)
        ${idFilter}
      ORDER BY created_at DESC, id LIMIT ?`,
  status === "all" ? null : status ?? null, authority ?? null, urgency ?? null,
  laneId === undefined ? 0 : 1, laneId ?? null, ...uniqueIds, limit ?? -1).map(decisionFromRow);
}
