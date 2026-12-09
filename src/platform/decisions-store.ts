import type { DatabaseSync, SQLInputValue } from "node:sqlite";

import type { Decision, DecisionAudit, DecisionEvent, DecisionStatus, JsonValue } from "./types.ts";
import { decisionDeliveryStatusRead } from "./migrations.ts";
import { PlatformValidationError } from "./errors.ts";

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

type DecisionAuditRow = Omit<DecisionAudit, "actor" | "active"> & { actor_sub: string; actor_email: string };
type DecisionEventRow = Omit<DecisionEvent, "detail"> & { detail: string };

function encodeDecisionEventDetail(value: JsonValue): string {
  try {
    const encoded = JSON.stringify(value, (_key, item: unknown) => {
      if (item === undefined || (typeof item === "number" && !Number.isFinite(item))) {
        throw new Error("invalid JSON value");
      }
      return item;
    });
    if (encoded !== undefined) return encoded;
  } catch {
    // Both invalid JSON values and serialization failures are input errors.
  }
  throw new PlatformValidationError("detail must be JSON");
}

export function appendDecisionEvent(db: Pick<DatabaseSync, "prepare">, decisionId: string, kind: DecisionEvent["kind"], actor: string, detail: JsonValue, time: string): void {
  db.prepare(`INSERT INTO decision_event (decision_id, kind, actor, detail_json, created_at)
      VALUES (?, ?, ?, ?, ?)`).run(decisionId, kind, actor, encodeDecisionEventDetail(detail), time);
}

export function latestDecisionEvent(reader: Pick<DecisionReader, "get">, id: string): number {
  const row = reader.get<{ id: number }>("SELECT id FROM decision_event WHERE decision_id = ? ORDER BY id DESC LIMIT 1", id);
  if (row === null) throw new Error("platform write returned no row");
  return row.id;
}

export function listDecisionEvents(reader: Pick<DecisionReader, "all">, decisionId: string): DecisionEvent[] {
  return reader.all<DecisionEventRow>(`SELECT id, decision_id AS decisionId, kind, actor,
      detail_json AS detail, created_at AS createdAt FROM decision_event WHERE decision_id = ? ORDER BY id`,
  decisionId).map((row) => ({ ...row, detail: JSON.parse(row.detail) as JsonValue }));
}

export function verifyDecisionAudit(reader: Pick<DecisionReader, "get">, auditId: string): DecisionAudit | null {
  const row = reader.get<DecisionAuditRow>(`SELECT a.audit_id, a.decision_id, a.action, a.actor_sub, a.actor_email,
      a.decision_sha256, a.confirmed_at, r.confirmed_at AS retracted_at, r.audit_id AS retracted_audit_id,
      ${decisionDeliveryStatusRead} AS delivery_status, o.wb_msg_id
      FROM decision_audit a JOIN decision_outbox o USING (audit_id)
      LEFT JOIN decision_audit r ON r.retracts_audit_id = a.audit_id WHERE a.audit_id = ?`, auditId);
  if (row === null) return null;
  const { actor_sub: sub, actor_email: email, ...audit } = row;
  return { ...audit, actor: { sub, email }, active: audit.action !== "retracted" && audit.retracted_at === null };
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
