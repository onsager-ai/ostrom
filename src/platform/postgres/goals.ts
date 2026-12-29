import type { Sql, TransactionSql } from "postgres";

import { apiError, objectBody, PlatformApiError } from "../api.ts";
import type { HttpToken } from "../http-tokens.ts";
import { matchCapabilityWrite } from "../capabilities.ts";
import { PlatformConflictError, PlatformForbiddenError, PlatformNotFoundError, PlatformValidationError } from "../errors.ts";
import {
  encode, goalColumns, goalFromRow, goalStaleKey, isoTimestamp, optionalNumber, prepareGoalSet,
  validateGoalPlan, validateWeekStart,
} from "../store.ts";
import type { CompleteGoalOptions, SetGoalInput } from "../store.ts";
import type { Goal, GoalAuditEvent, JsonValue } from "../types.ts";
import { getDecision } from "./decisions.ts";
import { lockBoundOwner } from "./lane-owner.ts";
import { recordCapabilityWriteAudit } from "./capability-audit.ts";

const setCapability = matchCapabilityWrite("PUT", "/v1/lanes/:slug/goal")!;
const completeCapability = matchCapabilityWrite("POST", "/v1/lanes/:slug/goal/complete")!;

type GoalRow = Parameters<typeof goalFromRow>[0];
type GoalWrite = { goal: Goal; audit: Omit<GoalAuditEvent, "id"> & { id: number | string } };
type SelfGoalInput = Partial<SetGoalInput & CompleteGoalOptions> & {
  action?: unknown; callerThread?: unknown; callerEnvironment?: unknown; laneId?: unknown; laneSlug?: unknown;
};

async function auditFailure(sql: Sql, tokenId: string, input: SelfGoalInput, error: unknown, now: string): Promise<never> {
  const capability = input.action === "complete" ? completeCapability : setCapability;
  try {
    await recordCapabilityWriteAudit(sql, { capabilityId: capability.capabilityId, capabilityName: capability.capabilityName,
      interface: "http", actor: tokenId, outcome: "failed", errorCode: apiError(error).code }, now);
  } catch { /* preserve the original failure if storage is unavailable */ }
  throw error;
}

export async function writeBoundGoal(
  sql: Sql, token: HttpToken, slug: string, readBody: () => Promise<unknown>, nowIso: string,
): Promise<GoalWrite> {
  let input: SelfGoalInput = {};
  try {
    if (token.lane === undefined || token.ownerHost !== undefined || token.lane !== slug) {
      throw new PlatformApiError(403, "A lane-bound credential for this lane is required", "caller_identity_required");
    }
    input = objectBody<SelfGoalInput>(await readBody());
    if (input.action !== "set" && input.action !== "complete") {
      throw new PlatformValidationError("action must be set or complete");
    }
  } catch (error) {
    return auditFailure(sql, token.id, input, error, nowIso);
  }

  try {
    return await sql.begin("ISOLATION LEVEL READ COMMITTED", async (tx): Promise<GoalWrite> => {
      if (Object.hasOwn(input, "callerEnvironment") || (input.laneSlug !== undefined && input.laneSlug !== slug)) {
        throw new PlatformForbiddenError("Caller identity and lane are bound to the authenticated session");
      }
      const owner = await lockBoundOwner(tx, slug);
      if (typeof input.callerThread !== "string" || input.callerThread.trim() === "") {
        throw new PlatformValidationError("callerThread must be non-empty text");
      }
      if (input.callerThread !== input.callerThread.trim()) throw new PlatformValidationError("callerThread must be trimmed");
      if (input.callerThread !== owner.callerThread) {
        throw new PlatformForbiddenError("Bound lane does not match an active registered owner");
      }
      if (input.laneId !== undefined && input.laneId !== owner.id) {
        throw new PlatformForbiddenError(`goal request lane does not match route lane ${slug}`);
      }
      // Share locks protect the owner binding. This transaction lock serializes goal changes for the lane.
      await tx`SELECT pg_advisory_xact_lock(hashtextextended(${owner.id}, 0))`;
      const now = isoTimestamp(nowIso, "nowIso");
      const completed = input.action === "complete";
      const goal = completed
        ? await completeGoal(tx, owner.id, input as CompleteGoalOptions, now)
        : await setGoal(tx, { ...input, laneId: owner.id } as SetGoalInput, now);
      const detail: JsonValue = {
        statement: goal.statement, metricName: goal.metricName, metricUnit: goal.metricUnit, metricSource: goal.metricSource,
        metricCurrent: goal.metricCurrent, metricTarget: goal.metricTarget, weekStart: goal.weekStart, completedAt: goal.completedAt,
      };
      const [auditRow] = await tx<{ id: string }[]>`
        INSERT INTO ostrom.goal_audit_log (lane_id, goal_id, action, caller_thread, detail_json, created_at)
        VALUES (${owner.id}, ${goal.id}, ${completed ? "complete" : "set"}, ${owner.callerThread}, ${encode(detail, "detail")}, ${goal.updatedAt})
        RETURNING id::text`;
      if (!auditRow) throw new Error("platform write returned no goal audit row");
      const auditId = Number(auditRow.id);
      const capability = completed ? completeCapability : setCapability;
      await recordCapabilityWriteAudit(tx, { capabilityId: capability.capabilityId, capabilityName: capability.capabilityName,
        interface: "http", actor: token.id, targetId: goal.id, outcome: "succeeded" }, now, owner);
      return { goal, audit: { id: Number.isSafeInteger(auditId) ? auditId : auditRow.id, laneId: owner.id, goalId: goal.id,
        action: completed ? "complete" : "set", callerThread: owner.callerThread, detail, createdAt: goal.updatedAt } };
    });
  } catch (error) {
    const pgError = error as { code?: string; constraint_name?: string };
    const mapped = pgError.code === "23505" && (pgError.constraint_name === "idx_goal_active_lane_week" || pgError.constraint_name === "goal_pkey")
      ? new PlatformConflictError("goal already exists") : error;
    return auditFailure(sql, token.id, input, mapped, nowIso);
  }
}

async function setGoal(tx: TransactionSql, input: SetGoalInput, now: string): Promise<Goal> {
  const { laneId } = input;
  const prepared = prepareGoalSet(input, now);
  const { id, week, weeklyPlan, metricUnit, approvedDecisionId } = prepared;
  const [previousRow] = await tx<GoalRow[]>`
    SELECT ${tx.unsafe(goalColumns)} FROM ostrom.goal WHERE lane_id = ${laneId} AND week_start = ${week}
    ORDER BY (completed_at IS NOT NULL), updated_at COLLATE "C" DESC, id COLLATE "C" DESC LIMIT 1`;
  const previous = previousRow ? goalFromRow(previousRow) : null;
  validateGoalPlan(input, prepared, previous,
    approvedDecisionId === null ? null : await getDecision(tx, approvedDecisionId));
  const metricSource = input.metricSource === undefined && previous?.completedAt === null ? previous.metricSource : input.metricSource ?? null;
  const [row] = await tx<GoalRow[]>`
    INSERT INTO ostrom.goal (id, lane_id, statement, metric_name, metric_unit, metric_source, metric_current, metric_target,
      week_start, weekly_plan_json, approved_decision_id, updated_at)
    VALUES (${id}, ${laneId}, ${input.statement}, ${input.metricName}, ${metricUnit}, ${metricSource},
      ${input.metricCurrent ?? null}, ${input.metricTarget}, ${week}, ${weeklyPlan}, ${approvedDecisionId}, ${now})
    ON CONFLICT (lane_id, week_start) WHERE completed_at IS NULL DO UPDATE SET statement = excluded.statement,
      metric_name = excluded.metric_name, metric_unit = excluded.metric_unit,
      metric_source = excluded.metric_source, metric_current = excluded.metric_current,
      metric_target = excluded.metric_target, weekly_plan_json = excluded.weekly_plan_json,
      approved_decision_id = excluded.approved_decision_id, updated_at = excluded.updated_at
    RETURNING ${tx.unsafe(goalColumns)}`;
  if (!row) throw new Error("platform write returned no goal row");
  const goal = goalFromRow(row);
  if (approvedDecisionId !== null) {
    const linked = await tx`INSERT INTO ostrom.decision_follow_up_goal AS link (decision_id, goal_id, linked_at)
      VALUES (${approvedDecisionId}, ${goal.id}, ${now}) ON CONFLICT (decision_id) DO UPDATE SET
        goal_id = excluded.goal_id, linked_at = ${now}
        WHERE EXISTS (SELECT 1 FROM ostrom.goal WHERE id = link.goal_id AND lane_id = ${laneId})`;
    if (linked.count !== 1) throw new PlatformConflictError("decision already linked to another lane");
  }
  return goal;
}

async function completeGoal(tx: TransactionSql, laneId: string, input: CompleteGoalOptions, now: string): Promise<Goal> {
  if (input.weekStart !== undefined) validateWeekStart(input.weekStart);
  optionalNumber(input.metricCurrent, "metricCurrent");
  const [row] = await tx<GoalRow[]>`
    UPDATE ostrom.goal SET completed_at = ${now}, updated_at = ${now},
      metric_current = CASE WHEN ${input.metricCurrent !== undefined} THEN ${input.metricCurrent ?? null} ELSE metric_current END
    WHERE id = (SELECT id FROM ostrom.goal WHERE lane_id = ${laneId} AND completed_at IS NULL
      AND (${input.weekStart ?? null}::text IS NULL OR week_start = ${input.weekStart ?? null})
      ORDER BY week_start COLLATE "C" DESC, updated_at COLLATE "C" DESC, id COLLATE "C" DESC LIMIT 1)
    RETURNING ${tx.unsafe(goalColumns)}`;
  if (!row) throw new PlatformNotFoundError(`no open goal for lane ${laneId}`);
  const goal = goalFromRow(row);
  await tx`UPDATE ostrom.policy_event SET resolved_at = ${now}
    WHERE rule_code = 'goal_stale' AND dedupe_key = ${goalStaleKey(laneId, goal.id)} AND resolved_at IS NULL`;
  await tx`UPDATE ostrom.policy_event SET resolved_at = ${now}
    WHERE rule_code = 'goal_exceeded_unclosed' AND dedupe_key = ${`goal-exceeded:${laneId}:${goal.id}`} AND resolved_at IS NULL`;
  return goal;
}
