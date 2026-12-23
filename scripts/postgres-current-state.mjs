#!/usr/bin/env node
import { lstatSync, readFileSync } from "node:fs";
import { isDeepStrictEqual, parseArgs } from "node:util";
import postgres from "postgres";

import { projectCurrentState, readCurrentStateAudit } from "../src/platform/current-state.ts";
import { decisionColumns, decisionFromRow } from "../src/platform/decisions-store.ts";
import { decisionDeliveryStatusRead, latestPlatformSchemaVersion } from "../src/platform/migrations.ts";
import {
  agentColumns, agentFromRow, checkpointColumns, checkpointFromRow, isoTimestamp, laneColumns, laneFromRow,
  liveRunStatuses, PlatformStore, runColumns, runFromRow,
} from "../src/platform/store.ts";

// Match the SQLite run lane precedence. "C" ordering and NULLS LAST preserve SQLite's tie-breaks.
const resolvedRunLane = `coalesce(
  r.lane_id,
  a.lane_id,
  (SELECT l.id FROM ostrom_shadow.lane l WHERE l.owner_agent_id = r.agent_id
    ORDER BY (l.status = 'active') DESC, l.priority_rank, l.id COLLATE "C" LIMIT 1),
  (SELECT l.id FROM ostrom_shadow.lane l
    WHERE l.owner_env_id IS NOT NULL AND l.owner_thread_id IS NOT NULL
      AND l.owner_env_id || '/' || l.owner_thread_id = (a.delegation_json::json ->> 'parentRef')
    ORDER BY (l.status = 'active') DESC, (l.owner_host = r.host_id) DESC NULLS LAST, l.priority_rank, l.id COLLATE "C" LIMIT 1)
)`;

// The import contains only tables. Recreate the decision_read projection for this query.
const decisions = `WITH decision_read AS (
  SELECT d.id, d.lane_id, d.authority, d.category, d.urgency, d.title, d.evidence_json, d.recommendation,
    d.options_json, CASE WHEN r.audit_id IS NULL THEN d.status ELSE 'retracted' END AS status, d.requested_by,
    d.decided_by, d.answer_json, d.rationale, d.superseded_by_id, d.created_at, d.decided_at, d.expires_at,
    ${decisionDeliveryStatusRead} AS delivery_status, fg.goal_id AS follow_up_goal_id,
    CASE WHEN g.id IS NULL THEN NULL WHEN g.completed_at IS NOT NULL THEN 'completed' ELSE 'active' END AS follow_up_goal_status
  FROM ostrom_shadow.decision d
  LEFT JOIN ostrom_shadow.decision_audit a ON a.decision_id = d.id AND a.action <> 'retracted'
  LEFT JOIN ostrom_shadow.decision_audit r ON r.retracts_audit_id = a.audit_id
  LEFT JOIN ostrom_shadow.decision_outbox o ON o.audit_id = coalesce(r.audit_id, a.audit_id)
  LEFT JOIN ostrom_shadow.decision_follow_up_goal fg ON fg.decision_id = d.id
  LEFT JOIN ostrom_shadow.goal g ON g.id = fg.goal_id
)
SELECT ${decisionColumns}, delivery_status AS "ownerDeliveryStatus"
FROM decision_read ORDER BY created_at COLLATE "C" DESC, id COLLATE "C"`;

const currentCheckpoints = `WITH ranked AS (
  SELECT ${checkpointColumns}, row_number() OVER (
    PARTITION BY c.lane_id, c.kind ORDER BY c.created_at COLLATE "C" DESC, c.id COLLATE "C" DESC
  ) AS row_rank
  FROM ostrom_shadow.lane_checkpoints c JOIN ostrom_shadow.lane l ON l.id = c.lane_id
  WHERE l.status = 'active'
)
SELECT id, "laneId", "laneSlug", "laneName", kind, summary, "ownerLine", "evidenceJson", "refId", "actorThread", "createdAt"
FROM ranked WHERE row_rank = 1 ORDER BY "laneSlug" COLLATE "C", kind COLLATE "C"`;

function safeInteger(value) {
  const number = Number(value);
  if (value == null || !Number.isSafeInteger(number)) throw new Error("Shadow integer cannot be read as a safe number");
  return number;
}

export async function readPostgresCurrentState(sql, now = new Date()) {
  return sql.begin("isolation level repeatable read read only", async (tx) => {
    await tx`SET LOCAL search_path = pg_catalog`;
    const [schema] = await tx`SELECT max(version) AS version FROM ostrom_shadow.platform_schema_version`;
    if (safeInteger(schema.version) !== latestPlatformSchemaVersion) throw new Error("PostgreSQL shadow schema is not current");

    const lanes = await tx.unsafe(`SELECT ${laneColumns} FROM ostrom_shadow.lane ORDER BY priority_rank, slug COLLATE "C"`);
    const agents = await tx.unsafe(`SELECT ${agentColumns} FROM ostrom_shadow.agent ORDER BY id COLLATE "C"`);
    const runs = await tx.unsafe(`SELECT ${runColumns("r.", resolvedRunLane)}
      FROM ostrom_shadow.run r LEFT JOIN ostrom_shadow.agent a ON a.id = r.agent_id
      WHERE r.status IN (${liveRunStatuses}) AND r.completed_at IS NULL
      ORDER BY coalesce(r.started_at, r.completed_at, r.updated_at) COLLATE "C" DESC, r.id COLLATE "C"`);
    const [total] = await tx`SELECT count(*) AS count FROM ostrom_shadow.run`;
    const decisionRows = await tx.unsafe(decisions);
    const checkpointRows = await tx.unsafe(currentCheckpoints);
    return projectCurrentState({
      lanes: lanes.map((row) => laneFromRow({ ...row, priorityRank: safeInteger(row.priorityRank) })),
      agents: agents.map(agentFromRow),
      runs: runs.map((row) => runFromRow({ ...row, failureCount: safeInteger(row.failureCount) })),
      totalRunCount: safeInteger(total.count),
      decisions: decisionRows.map(decisionFromRow),
      checkpoints: checkpointRows.map(checkpointFromRow),
    }, now);
  });
}

export async function comparePostgresCurrentState(sql, sqlitePath, now = new Date()) {
  const store = PlatformStore.openReadOnlySnapshot(sqlitePath);
  let sqlite;
  try {
    sqlite = readCurrentStateAudit(store, now);
  } finally {
    store.close();
  }
  const shadow = await readPostgresCurrentState(sql, now);
  const { revision: sqliteRevision, ...sqliteContent } = sqlite;
  const { revision: postgresRevision, ...postgresContent } = shadow;
  const revisionEqual = sqliteRevision === postgresRevision;
  const contentEqual = isDeepStrictEqual(sqliteContent, postgresContent);
  return { ok: revisionEqual && contentEqual, revisionEqual, contentEqual };
}

function readDsn(path) {
  const file = lstatSync(path);
  if (!file.isFile() || (file.mode & 0o077) !== 0) throw new Error("Expected a private PostgreSQL DSN file");
  const dsn = readFileSync(path, "utf8").trim();
  if (!/^postgres(?:ql)?:\/\/[^\r\n]+$/.test(dsn) || !new URL(dsn).hostname) throw new Error("Expected a PostgreSQL URL");
  return dsn;
}

async function main(argv) {
  let values;
  let now;
  try {
    ({ values } = parseArgs({ args: argv, options: {
      snapshot: { type: "string" },
      "dsn-file": { type: "string" },
      "as-of": { type: "string" },
    } }));
    if (!values.snapshot || !values["dsn-file"]) throw new Error("Missing required options");
    now = new Date(isoTimestamp(values["as-of"], "as-of"));
  } catch {
    console.error("Usage: node scripts/postgres-current-state.mjs --snapshot PATH --dsn-file PATH --as-of ISO_TIMESTAMP");
    return 2;
  }

  try {
    const sql = postgres(readDsn(values["dsn-file"]), { max: 1, debug: false, onnotice: () => {} });
    let result;
    try {
      result = await comparePostgresCurrentState(sql, values.snapshot, now);
    } finally {
      await sql.end({ timeout: 5 });
    }
    console.log(JSON.stringify(result));
    return result.ok ? 0 : 1;
  } catch {
    // Driver and SQLite errors can contain credentials, paths, and private row values.
    console.error("PostgreSQL current-state comparison failed");
    return 1;
  }
}

if (import.meta.main) process.exitCode = await main(process.argv.slice(2));
