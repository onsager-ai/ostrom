import type { Sql } from "postgres";
import type { LaneInboxLeaseKey, LaneInboxMessage, LeaseLaneInboxInput } from "../lane-inbox.ts";

export const inboxColumns = `id, sender_lane_id AS "senderLaneId", sender_lane_slug AS "senderLaneSlug",
  sender_role AS "senderRole", target_lane_id AS "targetLaneId", target_lane_slug AS "targetLaneSlug",
  target_role AS "targetRole", kind, re_id AS "reId", eta, wb_msg_id AS "wbMsgId",
  body_sha256 AS "bodySha256", client_request_id AS "clientRequestId", body, status,
  attempts::int AS attempts, CASE WHEN status <> 'acked' THEN lease_owner END AS "leaseOwner",
  CASE WHEN status <> 'acked' THEN leased_at END AS "leasedAt", lease_expires_at AS "leaseExpiresAt",
  last_error AS "lastError", t3_receipt_id AS "t3ReceiptId", queued_at_t3 AS "queuedAtT3",
  created_at AS "createdAt", updated_at AS "updatedAt", acked_at AS "ackedAt", body_pruned_at AS "bodyPrunedAt"`;

export async function leaseNextLaneInboxMessage(sql: Sql, input: LeaseLaneInboxInput): Promise<LaneInboxMessage | null> {
  const excluded = [...new Set([...input.pausedLaneSlugs, ...(input.skippedLaneSlugs ?? [])])];
  const skippedIds = [...new Set(input.skippedIds ?? [])];
  const expiresAt = new Date(Date.parse(input.now) + input.leaseTtlMs).toISOString();

  return sql.begin(async (tx) => {
    await tx`
      UPDATE ostrom.lane_inbox
      SET status = CASE WHEN attempts >= ${input.maxAttempts} THEN 'dead' ELSE 'queued' END,
        lease_owner = NULL, leased_at = NULL, lease_expires_at = NULL, updated_at = ${input.now}
      WHERE id IN (
        SELECT id FROM ostrom.lane_inbox
        WHERE status = 'leased' AND lease_expires_at <= ${input.now}
        FOR UPDATE SKIP LOCKED
      )`;

    const [row] = await tx<LaneInboxMessage[]>`
      UPDATE ostrom.lane_inbox
      SET status = 'leased', attempts = attempts + 1, lease_owner = ${input.leaseOwner},
        leased_at = ${input.now}, lease_expires_at = ${expiresAt}, updated_at = ${input.now}
      WHERE id = (
        SELECT id FROM ostrom.lane_inbox
        WHERE status = 'queued' AND queued_at_t3 IS NULL AND t3_receipt_id IS NULL
          AND target_lane_slug <> ALL(${tx.array(excluded)}::text[])
          AND id <> ALL(${tx.array(skippedIds)}::text[])
        ORDER BY created_at, inbox_order
        LIMIT 1 FOR UPDATE SKIP LOCKED
      )
      RETURNING ${tx.unsafe(inboxColumns)}`;
    return row ?? null;
  });
}

export async function recordLaneInboxQueuedReceipt(
  sql: Sql, input: LaneInboxLeaseKey & { leasedAt: string; receiptId: string }, now: string,
): Promise<boolean> {
  // An empty response cannot establish that the transport accepted the message.
  if (!input.receiptId?.trim()) return false;
  // Acknowledgment ends the lease but keeps its owner and timestamp for a receipt in flight.
  const result = await sql`
    UPDATE ostrom.lane_inbox
    SET t3_receipt_id = ${input.receiptId}, queued_at_t3 = ${input.queuedAtT3 ?? now},
      status = CASE WHEN status = 'acked' THEN status ELSE 'queued' END,
      lease_owner = NULL, leased_at = NULL, lease_expires_at = NULL, last_error = NULL, updated_at = ${now}
    WHERE id = ${input.id} AND status IN ('leased', 'acked')
      AND lease_owner = ${input.leaseOwner} AND leased_at = ${input.leasedAt}
      AND t3_receipt_id IS NULL AND queued_at_t3 IS NULL`;
  return result.count > 0;
}

export async function releaseLaneInboxLease(
  sql: Sql, input: LaneInboxLeaseKey & { leasedAt: string }, now: string,
): Promise<boolean> {
  const countAttempt = input.countAttempt !== false;
  const result = await sql`
    UPDATE ostrom.lane_inbox
    SET status = CASE WHEN ${countAttempt} AND attempts >= ${input.maxAttempts ?? 5} THEN 'dead' ELSE 'queued' END,
      attempts = CASE WHEN ${countAttempt} THEN attempts ELSE greatest(0, attempts - 1) END,
      last_error = ${input.error ?? null}, lease_owner = NULL, leased_at = NULL,
      lease_expires_at = NULL, updated_at = ${now}
    WHERE id = ${input.id} AND status = 'leased'
      AND lease_owner = ${input.leaseOwner} AND leased_at = ${input.leasedAt}`;
  return result.count > 0;
}

export async function pruneExpiredLaneInboxBodies(sql: Sql, nowIso: string): Promise<number> {
  const nowMs = Date.parse(nowIso);
  const sevenDaysAgo = new Date(nowMs - 7 * 86_400_000).toISOString();
  const fourteenDaysAgo = new Date(nowMs - 14 * 86_400_000).toISOString();
  const result = await sql`
    UPDATE ostrom.lane_inbox
    SET body = NULL, body_pruned_at = ${nowIso}, updated_at = ${nowIso}
    WHERE body IS NOT NULL AND (
      acked_at <= ${sevenDaysAgo} OR queued_at_t3 <= ${fourteenDaysAgo}
      OR (status = 'dead' AND updated_at <= ${sevenDaysAgo})
    )`;
  return result.count;
}
