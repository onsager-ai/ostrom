import { randomBytes, randomUUID } from "node:crypto";
import type { Sql, TransactionSql } from "postgres";

import { apiError, objectBody, PlatformApiError } from "../api.ts";
import type { HttpToken } from "../http-tokens.ts";
import { matchCapabilityWrite } from "../capabilities.ts";
import { sha256Hex } from "../connector-protocol.ts";
import { decisionAuditColumns, decisionAuditFromRow, decisionColumns, decisionFromRow } from "../decisions-store.ts";
import { PlatformConflictError, PlatformForbiddenError, PlatformValidationError } from "../errors.ts";
import { assertVerifiedDecisionOwner, M4WritePolicyError } from "../m4-write-policy.ts";
import type { VerifiedDecisionOwner } from "../m4-write-policy.ts";
import {
  createOwnerDecisionChallenge, decisionDigest, DecisionExpiredError, DecisionReplayError, DecisionStateError, encode,
  isoTimestamp, ownerDecisionOutcome, ownerDecisionRequestId, pathIdentifier, requireOwnerDecision,
  validateCreateDecisionInput,
} from "../store.ts";
import type { CreateDecisionInput } from "../store.ts";
import type { Decision, DecisionAudit, OwnerDecisionAction } from "../types.ts";
import { lockBoundOwner } from "./lane-owner.ts";
import { recordCapabilityWriteAudit } from "./capability-audit.ts";

type DecisionRow = Parameters<typeof decisionFromRow>[0];
type DecisionAuditRow = Parameters<typeof decisionAuditFromRow>[0];
type ChallengeRow = { id: string; event_id: string; expires_at: string; audit_id: string | null };

const { capabilityId: selfCreateCapabilityId, capabilityName: selfCreateCapabilityName } =
  matchCapabilityWrite("POST", "/v1/decisions/self/create")!;

export async function getDecision(sql: Sql | TransactionSql, id: string): Promise<Decision | null> {
  pathIdentifier(id, "decision ID");
  const [row] = await sql<DecisionRow[]>`
    SELECT ${sql.unsafe(decisionColumns)}, delivery_status AS "ownerDeliveryStatus"
    FROM ostrom.decision_read WHERE id = ${id}`;
  return row ? decisionFromRow(row) : null;
}

export async function verifyDecisionAudit(sql: Sql | TransactionSql, auditId: string): Promise<DecisionAudit | null> {
  const [row] = await sql<DecisionAuditRow[]>`
    SELECT ${sql.unsafe(decisionAuditColumns)}
    FROM ostrom.decision_audit a JOIN ostrom.decision_outbox o USING (audit_id)
    LEFT JOIN ostrom.decision_audit r ON r.retracts_audit_id = a.audit_id WHERE a.audit_id = ${auditId}`;
  return row ? decisionAuditFromRow(row) : null;
}

async function latestDecisionEventId(tx: TransactionSql, id: string): Promise<string> {
  const [row] = await tx<{ id: string }[]>`
    SELECT id::text AS id FROM ostrom.decision_event WHERE decision_id = ${id} ORDER BY decision_event.id DESC LIMIT 1`;
  if (!row) throw new Error("platform write returned no row");
  return row.id;
}

export async function issueOwnerDecisionChallenge(
  sql: Sql, id: string, action: OwnerDecisionAction, actor: VerifiedDecisionOwner, nowIso: string,
): Promise<{ confirmationToken: string }> {
  assertVerifiedDecisionOwner(actor);
  pathIdentifier(id, "decision ID");
  const now = isoTimestamp(nowIso, "nowIso");
  return sql.begin("ISOLATION LEVEL READ COMMITTED", async (tx) => {
    await tx`SELECT id FROM ostrom.decision WHERE id = ${id} FOR UPDATE`;
    requireOwnerDecision(await getDecision(tx, id), id, action, now);
    const eventId = await latestDecisionEventId(tx, id);
    const challenge = createOwnerDecisionChallenge(now);
    await tx`
      INSERT INTO ostrom.decision_challenge (id, token_digest, decision_id, action, actor_sub, event_id, expires_at)
      VALUES (${challenge.id}, ${challenge.tokenDigest}, ${id}, ${action}, ${actor.sub}, ${eventId}::bigint, ${challenge.expiresAt})`;
    return { confirmationToken: challenge.confirmationToken };
  });
}

export async function recordOwnerDecision(
  sql: Sql, id: string, action: OwnerDecisionAction, actor: VerifiedDecisionOwner, token: string,
  note: string | null, clientOrigin: string, nowIso: string, explicitAnswer: string | null = null,
): Promise<Decision> {
  assertVerifiedDecisionOwner(actor);
  const now = isoTimestamp(nowIso, "nowIso");
  const tokenDigest = sha256Hex(token);
  return sql.begin("ISOLATION LEVEL READ COMMITTED", async (tx) => {
    // Read the challenge after acquiring the lock, so a retry sees the winning transaction's audit.
    await tx`SELECT id FROM ostrom.decision WHERE id = ${id} FOR UPDATE`;
    const [challenge] = await tx<ChallengeRow[]>`
      SELECT c.id, c.event_id::text AS event_id, c.expires_at, a.audit_id
      FROM ostrom.decision_challenge c LEFT JOIN ostrom.decision_audit a ON a.challenge_id = c.id
      WHERE c.token_digest = ${tokenDigest} AND c.decision_id = ${id} AND c.action = ${action} AND c.actor_sub = ${actor.sub}`;
    if (!challenge) throw new M4WritePolicyError("confirmation_required", "a valid confirmation token is required");
    if (challenge.audit_id !== null) throw new DecisionReplayError((await verifyDecisionAudit(tx, challenge.audit_id))!);
    if (challenge.expires_at <= now) throw new DecisionExpiredError("Confirmation expired");
    const decision = requireOwnerDecision(await getDecision(tx, id), id, action, now);
    if (challenge.event_id !== await latestDecisionEventId(tx, id)) throw new DecisionStateError(id, decision.status, "confirm");

    const { status, answer } = ownerDecisionOutcome(decision, action, explicitAnswer);
    const auditId = `audit_${randomUUID()}`;
    const clientRequestId = ownerDecisionRequestId(id, auditId, action, "inbox");
    let retracts: string | null = null;
    if (action === "retract") {
      // The read view projects the retraction via this link and preserves the original answer.
      const [original] = await tx<{ audit_id: string }[]>`
        SELECT audit_id FROM ostrom.decision_audit WHERE decision_id = ${id} AND action <> 'retracted'`;
      if (!original) throw new Error("platform write returned no row");
      retracts = original.audit_id;
    } else {
      const result = await tx`
        UPDATE ostrom.decision
        SET status = ${status}, decided_by = ${actor.email}, decided_at = ${now}, answer_json = ${encode(answer, "answer")}, rationale = ${note}
        WHERE id = ${id} AND status = 'pending'`;
      if (result.count !== 1) throw new DecisionStateError(id, decision.status, action);
    }
    const detail = encode({ action, status, source: "dashboard_v2", resolution: answer, note }, "detail");
    await tx`
      INSERT INTO ostrom.decision_event (decision_id, kind, actor, detail_json, created_at)
      VALUES (${id}, 'answered', ${actor.email}, ${detail}, ${now})`;
    await tx`
      INSERT INTO ostrom.decision_audit (
        audit_id, decision_id, actor_sub, actor_email, action, note, challenge_id, decision_sha256,
        confirmed_at, client_origin, retracts_audit_id
      ) VALUES (
        ${auditId}, ${id}, ${actor.sub}, ${actor.email}, ${status}, ${note}, ${challenge.id}, ${decisionDigest(decision)},
        ${now}, ${clientOrigin}, ${retracts}
      )`;
    await tx`
      INSERT INTO ostrom.decision_outbox (audit_id, client_request_id, wb_msg_id, delivery_path, delivery_status)
      VALUES (${auditId}, ${clientRequestId}, ${randomUUID()}, 'inbox', 'inbox_pending')`;
    if (action === "approve" || action === "defer") {
      await tx`
        INSERT INTO ostrom.operator_audit_log (occurred_at, actor, action, client_request_id, outcome, detail_json)
        VALUES (${now}, ${actor.email}, ${`decision_${action}`}, ${clientRequestId}, 'succeeded',
          ${JSON.stringify({ decisionId: id, deliveryId: auditId })})`;
    }
    return (await getDecision(tx, id))!;
  });
}

type SelfCreateInput = CreateDecisionInput & {
  callerThread?: string;
  callerEnvironment?: string;
  laneSlug?: string;
};

async function auditSelfCreateFailure(sql: Sql, actor: string, error: unknown, now: string): Promise<never> {
  try {
    await recordCapabilityWriteAudit(sql, { capabilityId: selfCreateCapabilityId, capabilityName: selfCreateCapabilityName,
      interface: "http", actor,
      outcome: "failed", errorCode: apiError(error).code }, now);
  } catch { /* preserve the original failure if storage is unavailable */ }
  throw error;
}

export async function createBoundDecision(
  sql: Sql, token: HttpToken, readBody: () => Promise<unknown>, nowIso: string,
): Promise<Decision> {
  const slug = token.lane;
  let input: SelfCreateInput;
  try {
    if (slug === undefined || token.ownerHost !== undefined) {
      throw new PlatformApiError(403, "A lane-bound credential is required", "caller_identity_required");
    }
    input = objectBody<SelfCreateInput>(await readBody());
  } catch (error) {
    return auditSelfCreateFailure(sql, token.id, error, nowIso);
  }

  return writeBoundDecision(sql, token.id, nowIso, async (tx) => {
    if (Object.hasOwn(input, "callerEnvironment") ||
        (input.laneSlug !== undefined && input.laneSlug !== slug)) {
      throw new PlatformForbiddenError("Caller identity and lane are bound to the authenticated session");
    }
    const owner = await lockBoundOwner(tx, slug);
    if (input.callerThread !== undefined && input.callerThread !== owner.callerThread) {
      throw new PlatformForbiddenError("Bound lane does not match an active registered owner");
    }
    const thread = owner.callerThread;
    if (input.laneId !== undefined && input.laneId !== owner.id) {
      throw new PlatformForbiddenError("decision lane does not match caller lane");
    }
    if (input.requestedBy !== undefined && input.requestedBy !== thread && input.requestedBy !== slug) {
      throw new PlatformForbiddenError("requestedBy must identify the caller lane or thread");
    }

    const createInput: CreateDecisionInput = { ...input, laneId: owner.id, requestedBy: input.requestedBy ?? thread };
    validateCreateDecisionInput(createInput);
    const id = createInput.id ?? `dec_${randomBytes(6).toString("hex")}`;
    const createdAt = isoTimestamp(nowIso, "nowIso");
    const expiresAt = createInput.expiresAt ?? null;
    const evidence = encode(createInput.evidence ?? null, "evidence");
    const options = encode(createInput.options === undefined ? [] : createInput.options, "options");

    if (createInput.followUpGoalId != null) {
      const [goal] = await tx<{ id: string }[]>`
        SELECT id FROM ostrom.goal WHERE id = ${createInput.followUpGoalId} AND lane_id = ${owner.id}`;
      if (!goal) throw new PlatformValidationError(`unknown follow-up goal ${createInput.followUpGoalId}`);
    }

    const [inserted] = await tx<{ id: string }[]>`
      INSERT INTO ostrom.decision (
        id, lane_id, authority, category, urgency, title, evidence_json, recommendation, options_json,
        status, requested_by, answer_json, created_at, expires_at
      ) VALUES (
        ${id}, ${owner.id}, ${createInput.authority}, ${createInput.category}, ${createInput.urgency},
        ${createInput.title}, ${evidence}, ${createInput.recommendation}, ${options}, 'pending',
        ${createInput.requestedBy}, 'null', ${createdAt}, ${expiresAt}
      ) RETURNING id`;
    if (!inserted) throw new Error("platform write returned no row");
    if (createInput.followUpGoalId != null) {
      await tx`INSERT INTO ostrom.decision_follow_up_goal (decision_id, goal_id, linked_at)
        VALUES (${id}, ${createInput.followUpGoalId}, ${createdAt})`;
    }
    await tx`INSERT INTO ostrom.decision_event (decision_id, kind, actor, detail_json, created_at)
      VALUES (${id}, 'created', ${createInput.requestedBy}, 'null', ${createdAt})`;

    const [row] = await tx<DecisionRow[]>`
      SELECT ${tx.unsafe(decisionColumns)}, delivery_status AS "ownerDeliveryStatus"
      FROM ostrom.decision_read WHERE id = ${id}`;
    if (!row) throw new Error("platform write returned no row");
    await recordCapabilityWriteAudit(tx, { capabilityId: selfCreateCapabilityId, capabilityName: selfCreateCapabilityName,
      interface: "http", actor: token.id,
      targetId: id, outcome: "succeeded" }, createdAt, owner);
    return decisionFromRow(row);
  });
}

async function writeBoundDecision(
  sql: Sql, tokenId: string, nowIso: string,
  create: (tx: TransactionSql) => Promise<Decision>,
): Promise<Decision> {
  try {
    return await sql.begin("ISOLATION LEVEL READ COMMITTED", create);
  } catch (error) {
    const pgError = error as { code?: string; constraint_name?: string };
    const mapped = pgError.code === "23505" && pgError.constraint_name === "decision_pkey"
      ? new PlatformConflictError("decision already exists") : error;
    return auditSelfCreateFailure(sql, tokenId, mapped, nowIso);
  }
}
