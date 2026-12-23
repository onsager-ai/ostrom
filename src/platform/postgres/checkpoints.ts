import { randomBytes } from "node:crypto";
import type { Sql, TransactionSql } from "postgres";

import { matchCapabilityWrite } from "../capabilities.ts";
import { validateCheckpointWriteInput } from "../checkpoint-validation.ts";
import { PlatformForbiddenError, PlatformNotFoundError, PlatformValidationError } from "../errors.ts";
import { checkpointColumns, checkpointFromRow, isoTimestamp, pathIdentifier } from "../store.ts";
import type { AddCheckpointInput, LaneCheckpoint } from "../types.ts";
import { recordCapabilityWriteAudit } from "./capability-audit.ts";

const { capabilityId, capabilityName } = matchCapabilityWrite("POST", "/v1/checkpoints/self")!;

function checkpointErrorCode(error: unknown): string {
  if (error instanceof PlatformForbiddenError) return "forbidden";
  if (error instanceof PlatformValidationError) return "invalid_request";
  if (error instanceof PlatformNotFoundError) return "not_found";
  return "internal_error";
}

async function lockOwnedLane(tx: TransactionSql, ownerRef: string, exact: boolean, laneSlug?: string): Promise<string> {
  // Without an environment, a legacy caller can match the part after the first slash or the full reference.
  const matchesOwner = exact ? tx`a.external_ref = ${ownerRef}` : tx`(
    a.external_ref = ${ownerRef} OR substring(a.external_ref FROM strpos(a.external_ref, '/') + 1) = ${ownerRef}
  )`;

  // Hold share locks on the lane and its registered owner until the checkpoint commits.
  if (laneSlug === undefined) {
    const [lane, other] = await tx<{ id: string }[]>`
      SELECT l.id FROM ostrom.lane l JOIN ostrom.agent a ON a.id = l.owner_agent_id
      WHERE ${matchesOwner} LIMIT 2 FOR SHARE OF l, a`;
    if (!lane || other) throw new PlatformForbiddenError("caller thread must identify exactly one owned lane");
    return lane.id;
  }

  pathIdentifier(laneSlug, "lane slug");
  const [lane] = await tx<{ id: string; ownerAgentId: string | null }[]>`
    SELECT id, owner_agent_id AS "ownerAgentId" FROM ostrom.lane WHERE slug = ${laneSlug} FOR SHARE`;
  if (!lane) throw new PlatformNotFoundError(`lane ${laneSlug} not found`);
  const [owner] = await tx<{ matches: boolean }[]>`
    SELECT ${matchesOwner} AS matches FROM ostrom.agent a WHERE a.id = ${lane.ownerAgentId} FOR SHARE OF a`;
  if (!owner) throw new PlatformForbiddenError(`lane ${laneSlug} has no registered owner agent`);
  if (!owner.matches) throw new PlatformForbiddenError(`callerThread does not match the owner of lane ${laneSlug}`);
  return lane.id;
}

export async function addCheckpointAsOwner(
  sql: Sql, callerThread: string, input: AddCheckpointInput & { laneSlug?: string; callerEnvironment?: string | undefined },
  caller: { tokenId: string }, nowIso: string,
): Promise<LaneCheckpoint> {
  const tokenId = caller?.tokenId;
  if (typeof tokenId !== "string" || tokenId.length === 0) throw new PlatformValidationError("token ID is required");
  const audit = { capabilityId, capabilityName, interface: "http" as const, actor: tokenId };

  try {
    const { callerEnvironment, laneSlug } = input;
    const { kind, summary, ownerLine, refId, evidenceJson } = validateCheckpointWriteInput(callerThread, input, callerEnvironment);
    const qualified = callerThread.includes("/");
    const exact = callerEnvironment !== undefined || qualified;
    const ownerRef = callerEnvironment !== undefined && !qualified ? `${callerEnvironment}/${callerThread}` : callerThread;
    if (ownerRef !== ownerRef.trim()) throw new PlatformValidationError("callerThread must be trimmed");

    return await sql.begin("ISOLATION LEVEL READ COMMITTED", async (tx) => {
      const laneId = await lockOwnedLane(tx, ownerRef, exact, laneSlug);
      const id = `chk_${randomBytes(6).toString("hex")}`;
      const now = isoTimestamp(nowIso, "nowIso");
      const [row] = await tx<Parameters<typeof checkpointFromRow>[0][]>`
        WITH inserted AS (
          INSERT INTO ostrom.lane_checkpoints (id, lane_id, kind, summary, owner_line, evidence_json, ref_id, actor_thread, created_at)
          VALUES (${id}, ${laneId}, ${kind}, ${summary}, ${ownerLine}, ${evidenceJson}, ${refId}, ${callerThread}, ${now})
          RETURNING *
        )
        SELECT ${tx.unsafe(checkpointColumns)} FROM inserted c JOIN ostrom.lane l ON l.id = c.lane_id`;
      if (!row) throw new Error("platform write returned no row");
      await recordCapabilityWriteAudit(tx, { ...audit, targetId: id, outcome: "succeeded" }, now);
      return checkpointFromRow(row);
    });
  } catch (error) {
    // A rejected attempt can only be audited after PostgreSQL rolls back the checkpoint transaction.
    try {
      await recordCapabilityWriteAudit(sql, { ...audit, outcome: "failed", errorCode: checkpointErrorCode(error) }, nowIso);
    } catch { /* preserve the original error */ }
    throw error;
  }
}
