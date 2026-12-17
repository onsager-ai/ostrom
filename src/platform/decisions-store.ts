import type { DatabaseSync, SQLInputValue } from "node:sqlite";

import type { Decision, DecisionAnswerAuthority, DecisionAudit, DecisionAuditAction, DecisionEvent, DecisionStatus, JsonValue, OwnerDecisionAction } from "./types.ts";
import { decisionDeliveryStatusRead } from "./migrations.ts";

export type DecisionFilter = Partial<Pick<Decision, "authority" | "category" | "urgency" | "laneId">> & {
  status?: DecisionStatus | "all";
  ids?: readonly string[];
  q?: string;
  answeredBy?: DecisionAnswerAuthority;
  history?: boolean;
  limit?: number | undefined;
  offset?: number;
};

type JsonColumns<T, K extends keyof T> = Omit<T, K> & Record<K, string>;
type DecisionRow = JsonColumns<Omit<Decision, "expiresAt" | "ownerDeliveryStatus" | "chosenOption" | "history">, "evidence" | "options" | "answer">
  & { expiresAt: string | null; ownerDeliveryStatus?: Decision["ownerDeliveryStatus"] | null;
    answerAuthority?: DecisionAnswerAuthority | null; answerVerified?: number; historyAt?: string; statusReason?: string | null };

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
type DecisionChallenge = { id: string; event_id: number; expires_at: string };

type DecisionSqlWriter = { write<T>(sql: string, ...args: SQLInputValue[]): T };

export function insertOwnerDecisionChallenge(db: Pick<DatabaseSync, "prepare">,
  values: () => [string, string, string, OwnerDecisionAction, string, number, string]): void {
  const statement = db.prepare(`INSERT INTO decision_challenge (id, token_digest, decision_id, action, actor_sub, event_id, expires_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)`);
  statement.run(...values());
}

export function latestDecisionEventId(writer: DecisionSqlWriter, decisionId: string): number {
  return writer.write<{ id: number }>("SELECT id FROM decision_event WHERE decision_id = ? ORDER BY id DESC LIMIT 1", decisionId).id;
}

export function latestDecisionEventTextId(reader: Pick<DecisionReader, "get">, decisionId: string): string | null {
  return reader.get<{ id: string }>(
    "SELECT CAST(id AS TEXT) AS id FROM decision_event WHERE decision_id = ? ORDER BY decision_event.id DESC LIMIT 1",
    decisionId)?.id ?? null;
}

export function getOwnerDecisionChallenge(reader: Pick<DecisionReader, "get">, tokenDigest: string, decisionId: string,
  action: OwnerDecisionAction, actorSub: string): DecisionChallenge | null {
  return reader.get(`SELECT id, event_id, expires_at FROM decision_challenge
    WHERE token_digest = ? AND decision_id = ? AND action = ? AND actor_sub = ?`, tokenDigest, decisionId, action, actorSub);
}

export function getConsumedOwnerDecisionChallenge(reader: Pick<DecisionReader, "get">, challengeId: string): { audit_id: string } | null {
  return reader.get("SELECT audit_id FROM decision_audit WHERE challenge_id = ?", challengeId);
}

export function getOriginalDecisionAuditId(writer: DecisionSqlWriter, decisionId: string): { audit_id: string } {
  return writer.write("SELECT audit_id FROM decision_audit WHERE decision_id = ? AND action <> 'retracted'", decisionId);
}

export function updatePendingOwnerDecision(db: Pick<DatabaseSync, "prepare">, status: DecisionAuditAction, actorLabel: string,
  now: string, answerJson: () => string, note: string | null, decisionId: string): number | bigint {
  const statement = db.prepare(`UPDATE decision SET status = ?, decided_by = ?, decided_at = ?, answer_json = ?, rationale = ?
    WHERE id = ? AND status = 'pending'`);
  return statement.run(status, actorLabel, now, answerJson(), note, decisionId).changes;
}

export function updateDecisionAnswer(db: Pick<DatabaseSync, "prepare">,
  bind: () => readonly [string, string, string, string | null, string, string]): void {
  const statement = db.prepare(`UPDATE decision SET status = ?, decided_by = ?,
    answer_json = ?, rationale = ?, decided_at = ? WHERE id = ?`);
  statement.run(...bind());
}

export function insertOwnerDecisionAudit(db: Pick<DatabaseSync, "prepare">, auditId: string, decisionId: string, actorSub: string,
  actorEmail: string, status: DecisionAuditAction, note: string | null, challengeId: string, digest: () => string, now: string,
  clientOrigin: string, retracts: string | null): void {
  db.prepare(`INSERT INTO decision_audit (audit_id, decision_id, actor_sub, actor_email, action, note,
    challenge_id, decision_sha256, confirmed_at, client_origin, retracts_audit_id)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(auditId, decisionId, actorSub, actorEmail, status, note,
    challengeId, digest(), now, clientOrigin, retracts);
}

export function appendDecisionEvent(db: Pick<DatabaseSync, "prepare">, decisionId: string, kind: DecisionEvent["kind"], actor: string,
  detail: JsonValue, time: string, encodeDetail: (detail: JsonValue) => string): void {
  const statement = db.prepare(`INSERT INTO decision_event (decision_id, kind, actor, detail_json, created_at)
      VALUES (?, ?, ?, ?, ?)`);
  statement.run(decisionId, kind, actor, encodeDetail(detail), time);
}

export function supersedeDecisionRow(db: Pick<DatabaseSync, "prepare">, bind: () => readonly [string, string]): void {
  db.prepare("UPDATE decision SET status = 'superseded', superseded_by_id = ? WHERE id = ?").run(...bind());
}

export function expireDecisionRow(db: Pick<DatabaseSync, "prepare">, id: string): void {
  db.prepare("UPDATE decision SET status = 'expired' WHERE id = ?").run(id);
}

export function insertDecisionFollowUpGoal(db: Pick<DatabaseSync, "prepare">, decisionId: string, goalId: string, linkedAt: string): void {
  db.prepare(`INSERT INTO decision_follow_up_goal (decision_id, goal_id, linked_at)
    VALUES (?, ?, ?)`).run(decisionId, goalId, linkedAt);
}

export function insertDecisionRow(db: Pick<DatabaseSync, "prepare">, bind: () => readonly [string, string | null, string, string,
  string, string, string, string, string, string, string, string | null]): void {
  const statement = db.prepare(`INSERT INTO decision (
    id, lane_id, authority, category, urgency, title, evidence_json, recommendation,
    options_json, status, requested_by, answer_json, created_at, expires_at
  ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, 'null', ?, ?)`);
  statement.run(...bind());
}

export function deleteDecisionFollowUpGoal(db: Pick<DatabaseSync, "prepare">, decisionId: string): void {
  db.prepare("DELETE FROM decision_follow_up_goal WHERE decision_id = ?").run(decisionId);
}

export function upsertDecisionFollowUpGoal(db: Pick<DatabaseSync, "prepare">, bind: () => readonly [string, string, string]): void {
  db.prepare(`INSERT INTO decision_follow_up_goal (decision_id, goal_id, linked_at) VALUES (?, ?, ?)
    ON CONFLICT(decision_id) DO UPDATE SET goal_id = excluded.goal_id, linked_at = excluded.linked_at`)
    .run(...bind());
}

export function listDecisionEvents(reader: Pick<DecisionReader, "all">, decisionId: string): DecisionEvent[] {
  return reader.all<DecisionEventRow>(`SELECT id, decision_id AS decisionId, kind, actor,
      detail_json AS detail, created_at AS createdAt FROM decision_event WHERE decision_id = ? ORDER BY id`,
  decisionId).map((row) => ({ ...row, detail: JSON.parse(row.detail) as JsonValue }));
}

export function listDashboardDecisionActions(reader: Pick<DecisionReader, "all">, since: string, until: string): {
  decisionId: string; title: string; actor: string; createdAt: string;
  action: typeof import("./types.ts").decisionQuickActions[number] | "retract"; resolution: string | null; note: string | null;
}[] {
  return reader.all(`SELECT decision.id AS decisionId, decision.title, event.actor, event.created_at AS createdAt,
      json_extract(event.detail_json, '$.action') AS action, json_extract(event.detail_json, '$.resolution') AS resolution,
      json_extract(event.detail_json, '$.note') AS note
      FROM decision_event AS event JOIN decision ON decision.id = event.decision_id
      WHERE event.kind = 'answered' AND json_extract(event.detail_json, '$.source') = 'dashboard_v2'
        AND event.created_at >= ? AND event.created_at <= ? ORDER BY event.created_at DESC, event.id DESC`, since, until);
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
    ...(row.historyAt === undefined ? {} : { history: {
      answerAuthority: row.answerAuthority ?? null, answerVerified: row.answerVerified === 1,
      at: row.historyAt, statusReason: row.statusReason ?? null,
    } }),
  };
}

export function getDecision(reader: Pick<DecisionReader, "get">, id: string): Decision | null {
  const row = reader.get<DecisionRow>(`SELECT ${decisionColumns}, delivery_status AS ownerDeliveryStatus FROM decision_read WHERE id = ?`, id);
  return row === null ? null : decisionFromRow(row);
}

export function listDecisions(reader: Pick<DecisionReader, "all">, filter: DecisionFilter): Decision[] {
  const { status, authority, category, urgency, laneId, ids, q, answeredBy, history, limit, offset = 0 } = filter;
  if (ids !== undefined && ids.length === 0) return [];
  const uniqueIds = [...new Set(ids)];
  const idFilter = uniqueIds.length === 0 ? "" : `AND id IN (${uniqueIds.map(() => "?").join(", ")})`;
  const candidates = `SELECT * FROM decision_read
      WHERE status = coalesce(?, status) AND authority = coalesce(?, authority)
        AND category = coalesce(?, category) AND urgency = coalesce(?, urgency) AND (? = 0 OR lane_id IS ?)
        AND (? IS NULL OR instr(lower(title), lower(?)) > 0 OR instr(lower(id), lower(?)) > 0)
        ${idFilter}`;
  const args = [status === "all" ? null : status ?? null, authority ?? null, category ?? null, urgency ?? null,
    laneId === undefined ? 0 : 1, laneId ?? null, q ?? null, q ?? null, q ?? null, ...uniqueIds];
  if (!history && answeredBy === undefined) {
    return reader.all<DecisionRow>(`SELECT ${decisionColumns}, delivery_status AS ownerDeliveryStatus
      FROM (${candidates}) ORDER BY created_at DESC, id LIMIT ? OFFSET ?`, ...args, limit ?? -1, offset).map(decisionFromRow);
  }
  // Owner confirmations leave an audit or a verified Telegram answer event. Legacy actor labels
  // are attestations. A lane closing its own request has no recorded delegated answer.
  return reader.all<DecisionRow>(`WITH candidates AS (${candidates}), events AS (
      SELECT c.*, a.audit_id IS NOT NULL OR
        coalesce(c.decided_by = 'owner:telegram' AND json_extract(answered.detail_json, '$.source') = 'telegram', 0) AS answerVerified,
        json_extract(answered.detail_json, '$.source') AS answerSource,
        coalesce(retraction.confirmed_at, transition.created_at, c.decided_at, c.created_at) AS historyAt,
        coalesce(retraction.note, json_extract(transition.detail_json, '$.rationale')) AS statusReason
      FROM candidates c
      LEFT JOIN decision_event answered ON answered.id = (SELECT id FROM decision_event
        WHERE decision_id = c.id AND kind = 'answered' AND coalesce(json_extract(detail_json, '$.action'), '') <> 'retract'
        ORDER BY id DESC LIMIT 1)
      LEFT JOIN decision_event transition ON c.status IN ('superseded', 'expired')
        AND transition.id = (SELECT id FROM decision_event WHERE decision_id = c.id AND kind = c.status ORDER BY id DESC LIMIT 1)
      LEFT JOIN decision_audit a ON a.decision_id = c.id AND a.action <> 'retracted'
      LEFT JOIN decision_audit retraction ON retraction.retracts_audit_id = a.audit_id
    ), history AS (
      SELECT *, CASE
        WHEN status = 'pending' OR (decided_at IS NULL AND status IN ('superseded', 'expired')) THEN NULL
        WHEN answerVerified OR (authority = 'owner' AND decided_by = 'owner') THEN 'owner'
        WHEN authority = 'chief_pm' AND decided_at IS NOT NULL AND nullif(trim(decided_by), '') IS NOT NULL
          AND coalesce(answerSource, '') <> 'lane_self' AND decided_by NOT IN ('owner', 'owner:telegram') THEN 'delegated'
        ELSE 'unknown'
      END AS answerAuthority FROM events
    )
    SELECT ${decisionColumns}, delivery_status AS ownerDeliveryStatus, answerAuthority, answerVerified, historyAt, statusReason
    FROM history WHERE answerAuthority = ? OR ? IS NULL ORDER BY historyAt DESC, id LIMIT ? OFFSET ?`,
  ...args, answeredBy ?? null, answeredBy ?? null, limit ?? 20, offset).map(decisionFromRow);
}

export function listHomeDecisions(reader: Pick<DecisionReader, "all">, since: string, until: string, limit: number):
  Pick<Decision, "id" | "laneId" | "authority" | "title" | "createdAt" | "decidedAt">[] {
  return reader.all(`SELECT id, lane_id AS laneId, authority, title, created_at AS createdAt, decided_at AS decidedAt
    FROM decision
    WHERE (authority = 'owner' AND status = 'pending' AND category <> 'routine'
        AND (expires_at IS NULL OR expires_at > ?) AND created_at BETWEEN ? AND ?)
      OR (authority = 'chief_pm' AND status IN ('approved', 'rejected', 'resolved') AND decided_at BETWEEN ? AND ?)
    ORDER BY CASE authority WHEN 'owner' THEN created_at ELSE decided_at END DESC, id LIMIT ?`,
  until, since, until, since, until, limit);
}
