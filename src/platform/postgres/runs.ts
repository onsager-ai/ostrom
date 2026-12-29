import type { Sql, TransactionSql } from "postgres";

import {
  encode, isoTimestamp, PlatformNotFoundError, PlatformValidationError, runColumns, runFromRow, validateUpsertRun,
  type UpsertRunInput,
} from "../store.ts";
import { isSemonKey, type Run, type SemonSessionIdentity } from "../types.ts";

type RunRow = Omit<Parameters<typeof runFromRow>[0], "failureCount"> & { failureCount: string | bigint };

export function postgresRunFromRow(row: RunRow): Run {
  const failureCount = Number(row.failureCount);
  if (!Number.isSafeInteger(failureCount)) throw new Error("Run failure count cannot be read as a safe number");
  return runFromRow({ ...row, failureCount });
}

export async function upsertRun(sql: Sql | TransactionSql, input: UpsertRunInput, nowIso: string): Promise<Run> {
  const { failures, identityJson } = validateUpsertRun(input);
  const laneId = input.laneId ?? null;
  const hasIdentity = input.semonIdentity !== undefined;
  const hasSession = input.semonSessionUid !== undefined;
  const updatedAt = isoTimestamp(nowIso, "nowIso");
  const waitingDetail = encode(input.waitingDetail ?? null, "waitingDetail");
  // Preserve SQLite's unknown-lane validation in the upsert statement.
  const [row] = await sql<RunRow[]>`
    INSERT INTO ostrom.run AS r (id, agent_id, lane_id, connector_kind, host_id, external_run_ref,
      status, model, started_at, completed_at, failure_count, waiting_detail_json, semon_session_uid, semon_identity_json, updated_at)
    SELECT ${input.id}, ${input.agentId}, ${laneId}, ${input.connectorKind}, ${input.hostId}, ${input.externalRunRef},
      ${input.status}, ${input.model ?? null}, ${input.startedAt ?? null}, ${input.completedAt ?? null}, ${failures}::bigint,
      ${waitingDetail}, ${input.semonSessionUid ?? null}, ${identityJson}, ${updatedAt}
    WHERE ${laneId}::text IS NULL OR EXISTS (SELECT 1 FROM ostrom.lane WHERE id = ${laneId})
    ON CONFLICT (id) DO UPDATE SET agent_id = excluded.agent_id, lane_id = excluded.lane_id,
      connector_kind = excluded.connector_kind, host_id = excluded.host_id, external_run_ref = excluded.external_run_ref,
      status = excluded.status, model = excluded.model, started_at = excluded.started_at,
      completed_at = excluded.completed_at, failure_count = excluded.failure_count,
      waiting_detail_json = excluded.waiting_detail_json, updated_at = excluded.updated_at,
      semon_identity_json = CASE
        WHEN ${hasIdentity} THEN excluded.semon_identity_json
        WHEN (r.connector_kind, r.host_id, r.external_run_ref) =
          (excluded.connector_kind, excluded.host_id, excluded.external_run_ref) THEN r.semon_identity_json
        ELSE 'null'
      END,
      semon_session_uid = CASE
        WHEN ${hasSession} THEN excluded.semon_session_uid
        WHEN (r.connector_kind, r.host_id, r.external_run_ref) =
          (excluded.connector_kind, excluded.host_id, excluded.external_run_ref)
          AND (NOT ${hasIdentity} OR r.semon_identity_json = excluded.semon_identity_json) THEN r.semon_session_uid
      END
    RETURNING ${sql.unsafe(runColumns("r."))}`;
  if (!row) throw new PlatformValidationError(`unknown lane ${laneId}`);
  return postgresRunFromRow(row);
}

export function linkRunSemonSession(sql: Sql | TransactionSql, runId: string, sessionUid: string, nowIso: string): Promise<Run>;
export function linkRunSemonSession(
  sql: Sql | TransactionSql, runId: string, sessionUid: string, nowIso: string, expectedIdentity: SemonSessionIdentity,
): Promise<Run | null>;
export async function linkRunSemonSession(
  sql: Sql | TransactionSql, runId: string, sessionUid: string, nowIso: string, expectedIdentity?: SemonSessionIdentity,
): Promise<Run | null> {
  if (expectedIdentity === undefined && (!/^[\w.:@/+=,[\]"\\-]{1,4096}$/.test(runId) || runId === "." || runId === "..")) {
    throw new PlatformValidationError("invalid run ID");
  }
  if (!isSemonKey(sessionUid)) throw new PlatformValidationError("invalid Semon session UID");
  // A lookup can finish after the run changes identity or another caller links it.
  const expected = expectedIdentity === undefined ? null : JSON.stringify(expectedIdentity);
  const [row] = await sql<RunRow[]>`
    UPDATE ostrom.run SET semon_session_uid = ${sessionUid}, updated_at = ${isoTimestamp(nowIso, "nowIso")}
    WHERE id = ${runId} AND (${expected}::text IS NULL OR (semon_session_uid IS NULL AND semon_identity_json = ${expected}))
    RETURNING ${sql.unsafe(runColumns())}`;
  if (!row && expectedIdentity === undefined) throw new PlatformNotFoundError(`run ${runId} not found`);
  return row ? postgresRunFromRow(row) : null;
}
