import { randomBytes } from "node:crypto";
import type { Sql } from "postgres";
import { inboxDecisionBody } from "../decision-outbox.ts";
import { PlatformConflictError, PlatformValidationError } from "../errors.ts";
import { isValidUtcIsoTimestamp } from "../group-policy.ts";
import { SYSTEM_DECISION_OUTBOX_SENDER_SLUG } from "../lane-inbox.ts";
import { enqueueChiefDecisionNoticeInTransaction } from "./inbox.ts";

type DecisionDeliveryResult = "enqueued" | "delivered" | "failed" | "retry" | null;
type Claim = Parameters<typeof inboxDecisionBody>[0] & {
  client_request_id: string;
  queued_at_t3: string | null;
  attempts: string | null;
  action_to_take: "enqueue" | "missing" | "conflict" | "delivered" | "failed";
};

/** Advance one inbox delivery using local database state. */
export async function processNextDecisionDelivery(sql: Sql, nowIso: string): Promise<DecisionDeliveryResult> {
  if (nowIso !== nowIso.trim() || !isValidUtcIsoTimestamp(nowIso)) {
    throw new PlatformValidationError("Decision delivery time must be a UTC ISO timestamp");
  }

  return sql.begin("ISOLATION LEVEL READ COMMITTED", async (tx): Promise<DecisionDeliveryResult> => {
    const [row] = await tx<Claim[]>`
      SELECT o.audit_id, o.client_request_id, o.wb_msg_id, a.decision_id, a.action,
        a.confirmed_at, a.note, a.decision_sha256, a.retracts_audit_id AS retracted_audit_id,
        original.wb_msg_id AS original_wb_msg_id, d.title, inbox.queued_at_t3,
        inbox.attempts::text AS attempts, candidate.action_to_take
      FROM ostrom.decision_outbox o
      JOIN ostrom.decision_audit a ON a.audit_id = o.audit_id
      JOIN ostrom.decision d ON d.id = a.decision_id
      LEFT JOIN ostrom.decision_outbox original ON original.audit_id = a.retracts_audit_id
      LEFT JOIN ostrom.lane_inbox inbox ON inbox.wb_msg_id = o.wb_msg_id
        OR (inbox.sender_lane_slug = ${SYSTEM_DECISION_OUTBOX_SENDER_SLUG}
          AND inbox.client_request_id = o.client_request_id)
      LEFT JOIN ostrom.policy_event missing ON missing.id = 'decision_delivery_missing_target:' || o.audit_id
        AND missing.rule_code = 'decision_delivery_failed'
      CROSS JOIN (
        SELECT count(*) = 1 AND bool_and(
          owner_env_id ~ '[^[:space:]]' AND owner_thread_id ~ '[^[:space:]]'
        ) AS available
        FROM ostrom.lane WHERE status = 'active' AND role = 'chief_pm'
      ) chief
      CROSS JOIN LATERAL (
        SELECT CASE
          WHEN inbox.id IS NULL AND chief.available THEN 'enqueue'
          WHEN inbox.id IS NULL AND (missing.id IS NULL OR o.delivery_status <> 'inbox_retry') THEN 'missing'
          WHEN inbox.id IS NULL THEN NULL
          WHEN inbox.wb_msg_id <> o.wb_msg_id OR inbox.client_request_id <> o.client_request_id
            OR inbox.sender_lane_slug <> ${SYSTEM_DECISION_OUTBOX_SENDER_SLUG}
            OR inbox.sender_role <> 'system' OR inbox.kind <> 'decision' OR inbox.target_role <> 'chief_pm'
            OR inbox.re_id IS DISTINCT FROM original.wb_msg_id THEN 'conflict'
          WHEN inbox.t3_receipt_id ~ '[^[:space:]]' AND inbox.queued_at_t3 ~ '[^[:space:]]' THEN 'delivered'
          WHEN inbox.status = 'dead' THEN 'failed'
        END AS action_to_take
      ) candidate
      WHERE o.delivery_path = 'inbox' AND o.delivery_status IN ('inbox_pending', 'inbox_retry')
        AND (a.retracts_audit_id IS NULL OR original.delivery_status IN ('delivered', 'failed'))
        AND candidate.action_to_take IS NOT NULL
      ORDER BY o.outbox_order
      LIMIT 1 FOR UPDATE OF o SKIP LOCKED`;
    if (!row) return null;
    const { audit_id: auditId, decision_id: decisionId, action_to_take: action } = row;
    if (action === "conflict") throw new PlatformConflictError("Inbox message conflicts with decision outbox identity");

    if (action === "enqueue") {
      const notice = await enqueueChiefDecisionNoticeInTransaction(tx, {
        clientRequestId: row.client_request_id,
        wbMsgId: row.wb_msg_id,
        reId: row.original_wb_msg_id ?? undefined,
        body: inboxDecisionBody(row),
      }, nowIso);
      if (notice) {
        const { message } = notice;
        if (message.wbMsgId !== row.wb_msg_id || message.clientRequestId !== row.client_request_id
          || message.reId !== row.original_wb_msg_id) {
          throw new PlatformConflictError("Inbox enqueue changed decision outbox identity");
        }
        return notice.deduplicated ? null : "enqueued";
      }
      // The roster can change between the candidate query and its locked recheck.
    }

    const status = action === "delivered" || action === "failed" ? action : "inbox_retry";
    const deliveredAt = status === "delivered" ? row.queued_at_t3 : null;
    if (status === "delivered" && !isValidUtcIsoTimestamp(deliveredAt)) {
      throw new PlatformConflictError("Decision delivery receipt has an invalid queue timestamp");
    }
    const changed = await tx`
      UPDATE ostrom.decision_outbox SET delivery_status = ${status}, delivered_at = ${deliveredAt}
      WHERE audit_id = ${auditId} AND delivery_status <> ${status}`;
    if (status === "delivered") return "delivered";

    if (status === "failed") {
      const id = `pol_${randomBytes(6).toString("hex")}`;
      const summary = `Decision ${decisionId} audit ${auditId} inbox delivery failed after ${row.attempts} attempts`;
      await tx`
        INSERT INTO ostrom.policy_event (id, rule_code, summary, detail_json, created_at)
        VALUES (${id}, 'decision_delivery_failed', ${summary},
          json_build_object('decisionId', ${decisionId}::text, 'auditId', ${auditId}::text,
            'attempts', ${row.attempts}::bigint)::text, ${nowIso})`;
      return "failed";
    }

    // Refresh the alert after acquiring the outbox lock. A concurrent call may have just written it.
    const id = `decision_delivery_missing_target:${auditId}`;
    const [existing] = await tx<{ rule_code: string }[]>`
      SELECT rule_code FROM ostrom.policy_event WHERE id = ${id}`;
    if (existing) {
      if (existing.rule_code !== "decision_delivery_failed") {
        throw new PlatformConflictError("Policy event conflicts with decision outbox identity");
      }
      return changed.count > 0 ? "retry" : null;
    }
    const summary = `Decision ${decisionId} audit ${auditId} cannot deliver without exactly one active Chief of Staff lane with an enrolled owner`;
    const detail = JSON.stringify({ decisionId, auditId, reason: "missing_chief_target" });
    await tx`
      INSERT INTO ostrom.policy_event (id, rule_code, summary, detail_json, created_at)
      VALUES (${id}, 'decision_delivery_failed', ${summary}, ${detail}, ${nowIso})`;
    return "retry";
  });
}
