import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import { randomUUID } from "node:crypto";

import type { LaneInboxMessage } from "./lane-inbox.ts";
import type { DecisionAuditAction, DecisionDeliveryStatus } from "./types.ts";

export type DecisionDeliveryPath = "legacy" | "inbox";
export type DecisionDelivery = {
  audit_id: string; client_request_id: string; wb_msg_id: string; decision_id: string; action: DecisionAuditAction;
  actor_sub: string; actor_email: string; confirmed_at: string; note: string | null; decision_sha256: string;
  title: string; answer: string | null;
  retracted_audit_id: string | null; original_wb_msg_id: string | null;
  delivery_path: DecisionDeliveryPath;
  inbox_status: LaneInboxMessage["status"] | null;
  inbox_queued_at_t3: string | null;
  inbox_attempts: number | null;
};

export function enqueueDecisionDeliveryRow(db: DatabaseSync, auditId: string, clientRequestId: string,
  deliveryPath: DecisionDeliveryPath): void {
  db.prepare(`INSERT INTO decision_outbox (audit_id, client_request_id, wb_msg_id, delivery_path, delivery_status)
    VALUES (?, ?, ?, ?, ?)`).run(auditId, clientRequestId, randomUUID(), deliveryPath,
    deliveryPath === "inbox" ? "inbox_pending" : "pending");
}

export function recordDecisionDeliveryRow(db: DatabaseSync, auditId: string, accepted: boolean,
  deliveredAt: string | null, queuedAtT3: string | undefined): void {
  db.prepare(`UPDATE decision_outbox
      SET delivery_status = CASE
        WHEN ? THEN 'delivered'
        WHEN delivery_path = 'inbox' THEN 'inbox_retry'
        ELSE 'pending_retry' END,
        delivered_at = ?
      WHERE audit_id = ? AND delivery_status IN ('pending', 'pending_retry', 'inbox_pending', 'inbox_retry')
        AND (NOT ? OR delivery_path = 'legacy' OR ? IS NOT NULL)`)
    .run(Number(accepted), deliveredAt, auditId, Number(accepted), queuedAtT3 ?? null);
}

export function recordDecisionInboxFailureRow(db: DatabaseSync, auditId: string): number | bigint {
  return db.prepare(`UPDATE decision_outbox SET delivery_status = 'failed'
        WHERE audit_id = ? AND delivery_status IN ('inbox_pending', 'inbox_retry')`).run(auditId).changes;
}

interface DecisionOutboxGetter {
  get<T>(sql: string, ...args: SQLInputValue[]): T | null;
}

export function recordDecisionDeliveryMismatchRow(reader: DecisionOutboxGetter, maxMismatchRetries: number, auditId: string): {
  delivery_status: DecisionDeliveryStatus; thread_mismatches: number;
} | undefined {
  return reader.get<{ delivery_status: DecisionDeliveryStatus; thread_mismatches: number }>(`UPDATE decision_outbox
        SET thread_mismatches = thread_mismatches + 1,
          delivery_status = CASE WHEN thread_mismatches + 1 >= ? THEN 'failed' ELSE 'pending_retry' END
        WHERE audit_id = ? AND delivery_status IN ('pending', 'pending_retry')
        RETURNING delivery_status, thread_mismatches`, maxMismatchRetries, auditId) ?? undefined;
}

interface DecisionOutboxReader {
  all<T>(sql: string, ...args: SQLInputValue[]): T[];
}

export function pendingDecisionDeliveries(reader: DecisionOutboxReader, senderLaneSlug: string): DecisionDelivery[] {
  return reader.all<DecisionDelivery>(`SELECT a.audit_id, o.client_request_id, o.wb_msg_id, a.decision_id, a.action,
      a.actor_sub, a.actor_email, a.confirmed_at, a.note, a.decision_sha256, a.retracts_audit_id AS retracted_audit_id,
      original.wb_msg_id AS original_wb_msg_id, d.title, json_extract(d.answer_json, '$') AS answer,
      o.delivery_path, inbox.status AS inbox_status, inbox.queued_at_t3 AS inbox_queued_at_t3, inbox.attempts AS inbox_attempts
      FROM decision_outbox o JOIN decision_audit a USING (audit_id)
      JOIN decision d ON d.id = a.decision_id
      LEFT JOIN decision_outbox original ON original.audit_id = a.retracts_audit_id
      LEFT JOIN lane_inbox inbox ON o.delivery_path = 'inbox' AND inbox.wb_msg_id = o.wb_msg_id
        AND inbox.sender_lane_slug = ? AND inbox.sender_role = 'system' AND inbox.client_request_id = o.client_request_id
      WHERE o.delivery_status IN ('pending', 'pending_retry', 'inbox_pending', 'inbox_retry')
        AND (original.audit_id IS NULL OR original.delivery_status IN ('delivered', 'failed'))
      ORDER BY o.rowid`, senderLaneSlug);
}

interface DecisionDeliverySloWriter {
  write<T>(sql: string, ...args: SQLInputValue[]): T;
}

export function decisionDeliverySloCounts(writer: DecisionDeliverySloWriter, since: string, until: string): {
  delivered: number; failed: number; pending: number;
} {
  return writer.write<{ delivered: number; failed: number; pending: number }>(`SELECT
    count(*) FILTER (WHERE o.delivery_status = 'delivered') AS delivered,
    count(*) FILTER (WHERE o.delivery_status = 'failed') AS failed,
    count(*) FILTER (WHERE o.delivery_status IN ('pending', 'pending_retry', 'inbox_pending', 'inbox_retry')) AS pending
    FROM decision_outbox o JOIN decision_audit a ON a.audit_id = o.audit_id
    WHERE a.confirmed_at >= ? AND a.confirmed_at <= ?`, since, until);
}
