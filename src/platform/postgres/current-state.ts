import type { Sql, TransactionSql } from "postgres";

import { projectCurrentState } from "../current-state.ts";
import type { CurrentStateAudit } from "../current-state.ts";
import { decisionColumns, decisionFromRow } from "../decisions-store.ts";
import { latestPlatformSchemaVersion } from "../migrations.ts";
import {
  agentColumns, agentFromRow, checkpointColumns, checkpointFromRow, laneColumns, laneFromRow,
  liveRunStatuses, runColumns, runFromRow,
} from "../store.ts";

type PgInteger = string | number | bigint;
type LaneRow = Omit<Parameters<typeof laneFromRow>[0], "priorityRank"> & { priorityRank: PgInteger };
type AgentRow = Parameters<typeof agentFromRow>[0];
type RunRow = Omit<Parameters<typeof runFromRow>[0], "failureCount"> & { failureCount: PgInteger };
type DecisionRow = Parameters<typeof decisionFromRow>[0];
type CheckpointRow = Parameters<typeof checkpointFromRow>[0];

function safeInteger(value: PgInteger | undefined): number {
  const number = Number(value);
  if (value == null || !Number.isSafeInteger(number)) {
    throw new Error("PostgreSQL current-state integer cannot be read as a safe number");
  }
  return number;
}

export async function readPlatformSchemaVersion(tx: TransactionSql): Promise<number> {
  const versions = await tx<{ version: string; isBigint: boolean }[]>`
    SELECT version::text AS version, pg_typeof(version) = 'pg_catalog.int8'::regtype AS "isBigint"
    FROM ostrom.platform_schema_version AS history ORDER BY history.version LIMIT ${latestPlatformSchemaVersion + 1}`;
  if (versions.length !== latestPlatformSchemaVersion ||
      !versions.every(({ version, isBigint }, index) => isBigint && version === String(index + 1))) {
    throw new Error("PostgreSQL platform schema is not current");
  }
  return versions.length;
}

function readDecisions(tx: TransactionSql, limit: 0 | null) {
  return tx<DecisionRow[]>`
    SELECT ${tx.unsafe(decisionColumns)}, delivery_status AS "ownerDeliveryStatus"
    FROM ostrom.decision_read ORDER BY created_at COLLATE "C" DESC, id COLLATE "C" LIMIT ${limit}::bigint`;
}

/** Resolve the same columns and permissions as the application reader without loading rows. */
export async function checkCurrentStateDependencies(tx: TransactionSql): Promise<void> {
  await readDecisions(tx, 0);
  await readCurrentStateRows(tx, "ostrom", 0);
}

/** Read application state from one consistent snapshot of the constrained schema. */
export function readCurrentState(sql: Sql, now = new Date()): Promise<CurrentStateAudit> {
  return sql.begin("isolation level repeatable read read only", async (tx) => {
    await tx`SET LOCAL search_path = pg_catalog`;
    await readPlatformSchemaVersion(tx);
    const decisions = await readDecisions(tx, null);
    return projectPostgresCurrentState(tx, "ostrom", decisions, now);
  });
}

/** Share the table reads and row conversion with the offline shadow comparison. */
export async function projectPostgresCurrentState(
  tx: TransactionSql, source: "ostrom" | "ostrom_shadow", decisions: DecisionRow[], now: Date,
): Promise<CurrentStateAudit> {
  const schema = source === "ostrom_shadow" ? "ostrom_shadow" : "ostrom";
  const { lanes, agents, runs, checkpoints } = await readCurrentStateRows(tx, schema, null);
  const [total] = await tx.unsafe<{ count: PgInteger }[]>(`SELECT count(*) AS count FROM ${schema}.run`);
  return projectCurrentState({
    lanes: lanes.map((row) => laneFromRow({ ...row, priorityRank: safeInteger(row.priorityRank) })),
    agents: agents.map(agentFromRow),
    runs: runs.map((row) => runFromRow({ ...row, failureCount: safeInteger(row.failureCount) })),
    totalRunCount: safeInteger(total?.count),
    decisions: decisions.map(decisionFromRow),
    checkpoints: checkpoints.map(checkpointFromRow),
  }, now);
}

async function readCurrentStateRows(tx: TransactionSql, schema: "ostrom" | "ostrom_shadow", limit: 0 | null) {
  // Match the SQLite run lane precedence and tie-breaks.
  const resolvedRunLane = `coalesce(
    r.lane_id,
    a.lane_id,
    (SELECT l.id FROM ${schema}.lane l WHERE l.owner_agent_id = r.agent_id
      ORDER BY (l.status = 'active') DESC, l.priority_rank, l.id COLLATE "C" LIMIT 1),
    (SELECT l.id FROM ${schema}.lane l
      WHERE l.owner_env_id IS NOT NULL AND l.owner_thread_id IS NOT NULL
        AND l.owner_env_id || '/' || l.owner_thread_id = (a.delegation_json::json ->> 'parentRef')
      ORDER BY (l.status = 'active') DESC, (l.owner_host = r.host_id) DESC NULLS LAST, l.priority_rank, l.id COLLATE "C" LIMIT 1)
  )`;
  const lanes = await tx.unsafe<LaneRow[]>(`SELECT ${laneColumns} FROM ${schema}.lane
    ORDER BY priority_rank, slug COLLATE "C" LIMIT $1::bigint`, [limit]);
  const agents = await tx.unsafe<AgentRow[]>(`SELECT ${agentColumns} FROM ${schema}.agent
    ORDER BY id COLLATE "C" LIMIT $1::bigint`, [limit]);
  const runs = await tx.unsafe<RunRow[]>(`SELECT ${runColumns("r.", resolvedRunLane)}
    FROM ${schema}.run r LEFT JOIN ${schema}.agent a ON a.id = r.agent_id
    WHERE r.status IN (${liveRunStatuses}) AND r.completed_at IS NULL
    ORDER BY coalesce(r.started_at, r.completed_at, r.updated_at) COLLATE "C" DESC, r.id COLLATE "C" LIMIT $1::bigint`, [limit]);
  const checkpoints = await tx.unsafe<CheckpointRow[]>(`WITH ranked AS (
    SELECT ${checkpointColumns}, row_number() OVER (
      PARTITION BY c.lane_id, c.kind ORDER BY c.created_at COLLATE "C" DESC, c.id COLLATE "C" DESC
    ) AS row_rank
    FROM ${schema}.lane_checkpoints c JOIN ${schema}.lane l ON l.id = c.lane_id
    WHERE l.status = 'active'
  )
  SELECT id, "laneId", "laneSlug", "laneName", kind, summary, "ownerLine", "evidenceJson", "refId", "actorThread", "createdAt"
  FROM ranked WHERE row_rank = 1 ORDER BY "laneSlug" COLLATE "C", kind COLLATE "C" LIMIT $1::bigint`, [limit]);

  return { lanes, agents, runs, checkpoints };
}
