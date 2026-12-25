// Storage experiment for the disposable pilot only. The caller supplies the
// server's enrollment and a READ COMMITTED transaction, never request identity.
import { randomBytes, randomUUID } from "node:crypto";
import type { Sql, TransactionSql } from "postgres";

import {
  normalizePilotStatus, PilotConflictError, receiptFromRow, validateOperationKey,
  type PilotAuthor, type PilotReceipt, type PilotStatusInput, type PilotStatusRow,
} from "../credential-pilot-receipts.ts";
import { validateCheckpointSenderIdentity } from "../checkpoint-validation.ts";
import { denied, describe, pilotRead, pilotWritten, planPilotCall,
  type Binding, type PilotResult, type PilotSession } from "../credential-pilot.ts";
import type { PilotAuthority, PilotPair } from "../credential-pilot-https.ts";
import { PlatformForbiddenError, PlatformValidationError } from "../errors.ts";
import { isPrivilegedLane, t3AgentId } from "../store.ts";

interface PilotEnrollment extends PilotAuthor {
  host: string;
  lane: string;
  generation: number;
  isCurrent: () => boolean;
}

class PilotTimeout extends Error {}

// A pooled BEGIN may still start after the caller has stopped waiting.
// Refuse that callback before it can touch any enrollment or receipt.
async function pilotTransaction<T>(sql: Sql, run: (tx: TransactionSql) => Promise<T>) {
  const started = performance.now();
  const timeout = Promise.withResolvers<never>();
  let expired = false;
  const timer = setTimeout(() => {
    expired = true;
    timeout.reject(new PilotTimeout());
  }, 1000);
  try {
    const transaction = sql.begin("ISOLATION LEVEL READ COMMITTED", async tx => {
      clearTimeout(timer);
      if (expired || performance.now() - started >= 1000) throw new PilotTimeout();
      await tx`SET LOCAL lock_timeout = '1s'`;
      await tx`SET LOCAL statement_timeout = '2s'`;
      return run(tx);
    });
    return await Promise.race([transaction, timeout.promise]);
  } finally {
    clearTimeout(timer);
  }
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
  const [agent] = await tx<{ last_seen_at: string }[]>`
    SELECT last_seen_at FROM ostrom.agent
    WHERE id = ${t3AgentId(host, environmentId, threadId)} AND lane_id = ${laneId}
      AND host_id = ${host} AND external_ref = ${environmentId + "/" + threadId}
      AND connector_kind = 't3' AND role = 'manager' AND delegation_json IS NULL
      AND last_seen_at IS NOT NULL AND status IN ('active', 'idle', 'waiting')
      AND (SELECT coalesce(max(generation), 0) FROM ostrom.lane_owner_history WHERE lane_id = ${laneId}) = ${generation}
      AND NOT EXISTS (SELECT 1 FROM ostrom.lane WHERE id <> ${laneId} AND status = 'active'
        AND owner_env_id = ${environmentId} AND owner_thread_id = ${threadId})
    FOR SHARE`;
  if (!agent || !enrollment.isCurrent()) throw denied();
  return { paused: owner.status === "paused", lastSeenAt: agent.last_seen_at };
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
  await lockEnrollment(tx, enrollment, true);
  return insertLocked(tx, enrollment, input);
}

async function insertLocked(tx: TransactionSql, enrollment: PilotAuthor, input: PilotStatusInput) {
  const { summary, ownerLine, idempotencyKey } = normalizePilotStatus(enrollment, input);
  const { laneId, environmentId, threadId, credentialId, bindingId } = enrollment;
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

async function readLocked(tx: TransactionSql, laneId: string,
  { limit, id, idempotencyKey }: { limit: number; id?: string; idempotencyKey?: string }) {
  const rows = await tx<PilotStatusRow[]>`
    SELECT ${tx.unsafe(columns)} FROM ostrom.pilot_status_receipts
    WHERE lane_id = ${laneId}
      ${id === undefined ? tx`` : tx`AND id = ${id}`}
      ${idempotencyKey === undefined ? tx`` : tx`AND idempotency_key = ${idempotencyKey}`}
    ORDER BY created_at DESC, id DESC LIMIT ${limit}`;
  return rows.map(row => receiptFromRow(row, false));
}

// One disposable authority per test. Enrollment and pairing are memory-only.
// No host configuration, connection string, listener or startup registration.
export class PostgresCredentialPilot implements PilotAuthority {
  readonly #sql: Sql;
  readonly #keys = new Map<string, Binding>();

  constructor(sql: Sql) {
    this.#sql = sql;
  }

  async enroll(lane: string, session: PilotSession) {
    const { host, environmentId, threadId } = session;
    validateCheckpointSenderIdentity(environmentId + "/" + threadId, environmentId);
    const binding = await pilotTransaction(this.#sql, async tx => {
      const [row] = await tx<{ id: string; generation: string }[]>`
        SELECT id, (SELECT coalesce(max(generation), 0) FROM ostrom.lane_owner_history
          WHERE lane_id = l.id)::text AS generation FROM ostrom.lane l WHERE slug = ${lane} FOR SHARE`;
      if (!row || !Number.isSafeInteger(Number(row.generation))) throw new PlatformForbiddenError("Invalid owner");
      const candidate = { host, environmentId, threadId, lane, laneId: row.id, generation: Number(row.generation),
        agentId: t3AgentId(host, environmentId, threadId), credentialId: randomUUID(), bindingId: randomUUID() };
      await lockEnrollment(tx, { ...candidate, isCurrent: () => true }, true);
      return candidate;
    });
    if ([...this.#keys.values()].some(b => b.lane === lane)) {
      throw new PlatformValidationError("Revoke the existing enrollment before replacing it");
    }
    const key = randomBytes(32).toString("base64url");
    this.#keys.set(key, binding);
    return { session: describe(binding), laneId: binding.laneId, copyFixtureKey: () => key };
  }

  revoke(bindingId: string) {
    for (const [key, binding] of this.#keys) {
      if (binding.bindingId === bindingId) {
        this.#keys.delete(key);
        return;
      }
    }
    throw new PlatformValidationError("Unknown binding");
  }

  close() {
    this.#keys.clear();
  }

  async present(key: string, name: string, args: Record<string, unknown>, pair: PilotPair,
    stillPaired: () => boolean): Promise<PilotResult> {
    const b = this.#keys.get(key);
    if (!b || b.host !== pair.host || b.credentialId !== pair.credentialId) return denied("enrollment_inactive");
    const isCurrent = () => this.#keys.get(key) === b && stillPaired();
    const commitDeadline = performance.now() + 4000;
    let readyToCommit = false;
    try {
      return await pilotTransaction(this.#sql, async (tx): Promise<PilotResult> => {
        const owner = await lockEnrollment(tx, { ...b, isCurrent }, false);
        const op = planPilotCall(b, owner, name, args);
        if ("exitCode" in op) return op;
        if (op.action === "write") {
          const receipt = await insertLocked(tx, b, op.input);
          // Revoke or expire during a uniqueness wait and the transaction rolls
          // back. Once this check succeeds the write is ordered before revocation.
          if (!isCurrent()) throw new PlatformForbiddenError("Enrollment inactive");
          if (performance.now() >= commitDeadline) throw new PilotTimeout();
          readyToCommit = true;
          return pilotWritten(b.lane, receipt);
        }
        if (op.action === "checkin") {
          const waits = await tx`SELECT w.kind, w.occurred_at FROM ostrom.t3_pending_wait w
            JOIN ostrom.t3_host_state h ON h.host_id = w.host_id WHERE w.host_id = ${b.host}
            AND h.environment_id = ${b.environmentId} AND w.thread_id = ${b.threadId}
            AND w.resolved_at IS NULL ORDER BY w.occurred_at DESC LIMIT 50`;
          const [latest] = await readLocked(tx, b.laneId, { limit: 1 });
          return { exitCode: 0, lane: b.lane, status: owner.paused ? "paused" : "active", waits,
            latest_status: latest ?? null };
        }
        return pilotRead(b.lane, op.action, await readLocked(tx, b.laneId, op.filter));
      });
    } catch (error) {
      if (readyToCommit) throw error;
      if (error instanceof PlatformForbiddenError) {
        this.#keys.delete(key);
        return denied("enrollment_inactive");
      }
      if (error instanceof PilotConflictError) {
        return { exitCode: 6, error_code: "idempotency_conflict", idempotency_key: args.idempotency_key };
      }
      if (error instanceof PlatformValidationError) return { exitCode: 2, error_code: "validation_error" };
      const busy = error instanceof PilotTimeout || (error instanceof Error && "code" in error && error.code === "55P03");
      return { exitCode: 4, error_code: busy ? "storage_busy" : "storage_unavailable" };
    }
  }
}
