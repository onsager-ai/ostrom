import type { Sql, TransactionSql } from "postgres";

import type { lockBoundOwner } from "./lane-owner.ts";
import { identityKeyIdPattern } from "../identity-shadow.ts";
import { isoTimestamp } from "../store.ts";
import type { CapabilityWriteAuditEntry, RecordCapabilityWriteAuditInput } from "../types.ts";

// Imported bigint IDs can exceed the range of exact JavaScript integers.
type AuditRow = Omit<CapabilityWriteAuditEntry, "id"> & { id: string };

export async function recordCapabilityWriteAudit(
  sql: Sql | TransactionSql, input: RecordCapabilityWriteAuditInput, nowIso: string,
  owner?: Awaited<ReturnType<typeof lockBoundOwner>>,
): Promise<AuditRow> {
  const now = isoTimestamp(nowIso, "nowIso");
  const keyId = input.identityKeyId && identityKeyIdPattern.test(input.identityKeyId) ? input.identityKeyId : null;
  const [row] = await sql<AuditRow[]>`
    INSERT INTO ostrom.capability_write_audit (
      occurred_at, capability_id, capability_name, interface, actor, target_id, outcome, error_code,
      identity_status, identity_key_id, identity_lane_id, identity_assurance, derived_owner_thread, owner_generation
    ) VALUES (
      ${now}, ${input.capabilityId}, ${input.capabilityName}, ${input.interface}, ${input.actor},
      ${input.targetId ?? null}, ${input.outcome}, ${input.errorCode ?? null},
      ${input.identityStatus ?? null}, ${keyId}, ${owner?.id ?? input.identityLaneId ?? null},
      ${owner ? "lane-token" : null}, ${owner?.callerThread ?? null}, ${owner?.generation ?? null}
    )
    RETURNING id::text, occurred_at AS "occurredAt", capability_id AS "capabilityId",
      capability_name AS "capabilityName", interface, actor, target_id AS "targetId", outcome, error_code AS "errorCode",
      identity_status AS "identityStatus", identity_key_id AS "identityKeyId", identity_lane_id AS "identityLaneId"`;
  if (!row) throw new Error("platform write returned no row");
  return row;
}
