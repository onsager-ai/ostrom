// Storage experiment for the disposable pilot only. The caller supplies the
// server's enrollment and a READ COMMITTED transaction, never request identity.
import { randomUUID } from "node:crypto";
import type { TransactionSql } from "postgres";

import {
  normalizePilotStatus, PilotConflictError, receiptFromRow, validateOperationKey,
  type PilotAuthor, type PilotReceipt, type PilotStatusInput, type PilotStatusRow,
} from "../credential-pilot-receipts.ts";
import { PlatformForbiddenError } from "../errors.ts";
import { isPrivilegedLane, t3AgentId } from "../store.ts";

interface PilotEnrollment extends PilotAuthor {
  host: string;
  lane: string;
  generation: number;
  isCurrent: () => boolean;
}

async function lockEnrollment(tx: TransactionSql, enrollment: PilotEnrollment, write: boolean) {
  const { lane, laneId, host, environmentId, threadId, generation } = enrollment;
  const denied = () => new PlatformForbiddenError("Pilot enrollment inactive");
  const [owner] = await tx<{ status: string; role: string }[]>`
    SELECT status, role FROM ostrom.lane
    WHERE id = ${laneId} AND slug = ${lane}
      AND owner_host = ${host} AND owner_env_id = ${environmentId} AND owner_thread_id = ${threadId}
      AND owner_agent_id = ${t3AgentId(host, environmentId, threadId)}
    FOR SHARE`;
  if (!owner || owner.role !== "lane" || isPrivilegedLane(lane, owner.role) ||
      (owner.status !== "active" && (write || owner.status !== "paused"))) throw denied();

  // Use a fresh statement after waiting for a move. A move away and back can
  // leave the lane fields identical while invalidating the original binding.
  const [agent] = await tx`
    SELECT id FROM ostrom.agent
    WHERE id = ${t3AgentId(host, environmentId, threadId)} AND lane_id = ${laneId}
      AND host_id = ${host} AND external_ref = ${environmentId + "/" + threadId}
      AND connector_kind = 't3' AND role = 'manager' AND delegation_json IS NULL
      AND last_seen_at IS NOT NULL AND status IN ('active', 'idle', 'waiting')
      AND (SELECT coalesce(max(generation), 0) FROM ostrom.lane_owner_history WHERE lane_id = ${laneId}) = ${generation}
      AND NOT EXISTS (SELECT 1 FROM ostrom.lane WHERE id <> ${laneId} AND status = 'active'
        AND owner_env_id = ${environmentId} AND owner_thread_id = ${threadId})
    FOR SHARE`;
  if (!agent || !enrollment.isCurrent()) throw denied();
}

const columns = `id AS checkpoint_id, lane_id AS "laneId", summary, owner_line AS "ownerLine",
  created_at AS "createdAt", idempotency_key, environment_id AS "environmentId",
  thread_id AS "threadId", credential_id AS "credentialId", binding_id AS "bindingId"`;

async function lookup(tx: TransactionSql, laneId: string, key: string) {
  const [row] = await tx<PilotStatusRow[]>`
    SELECT ${tx.unsafe(columns)} FROM ostrom.pilot_status_receipts
    WHERE lane_id = ${laneId} AND idempotency_key = ${key}`;
  return row;
}

export async function findPilotReceipt(tx: TransactionSql, enrollment: PilotEnrollment, key: string) {
  validateOperationKey(key);
  const { laneId } = enrollment;
  await lockEnrollment(tx, enrollment, false);
  const row = await lookup(tx, laneId, key);
  return row ? receiptFromRow(row, false) : null;
}

export async function appendPilotReceipt(tx: TransactionSql, enrollment: PilotEnrollment,
  input: PilotStatusInput): Promise<PilotReceipt> {
  const { summary, ownerLine, idempotencyKey } = normalizePilotStatus(enrollment, input);
  const { laneId, environmentId, threadId, credentialId, bindingId } = enrollment;
  await lockEnrollment(tx, enrollment, true);
  const [row] = await tx<PilotStatusRow[]>`
    INSERT INTO ostrom.pilot_status_receipts
      (id, lane_id, summary, owner_line, created_at, idempotency_key, environment_id, thread_id, credential_id, binding_id)
    VALUES (${randomUUID()}, ${laneId}, ${summary}, ${ownerLine}, ${new Date().toISOString()},
      ${idempotencyKey}, ${environmentId}, ${threadId}, ${credentialId}, ${bindingId})
    ON CONFLICT (lane_id, idempotency_key) DO NOTHING RETURNING ${tx.unsafe(columns)}`;
  if (row) return receiptFromRow(row, false);

  // A concurrent winner may be invisible to the INSERT statement's snapshot.
  const prior = await lookup(tx, laneId, idempotencyKey);
  if (!prior) throw new Error("Pilot receipt unavailable after conflict");
  if (prior.summary !== summary || prior.ownerLine !== ownerLine) {
    throw new PilotConflictError("idempotencyKey already identifies a status with different content");
  }
  return receiptFromRow(prior, true);
}
