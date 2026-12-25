#!/usr/bin/env node
import { isDeepStrictEqual, parseArgs } from "node:util";
import postgres from "postgres";

import { readCurrentStateAudit } from "../src/platform/current-state.ts";
import { decisionColumns } from "../src/platform/decisions-store.ts";
import { decisionDeliveryStatusRead, latestPlatformSchemaVersion } from "../src/platform/migrations.ts";
import { projectPostgresCurrentState, readCurrentState } from "../src/platform/postgres/current-state.ts";
import { isoTimestamp, PlatformStore } from "../src/platform/store.ts";
import { readDsn } from "../src/platform/postgres/dsn.ts";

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

export async function readPostgresCurrentState(sql, now = new Date()) {
  return sql.begin("isolation level repeatable read read only", async (tx) => {
    await tx`SET LOCAL search_path = pg_catalog`;
    return readShadowState(tx, now);
  });
}

export async function readTrackedState(sql, now) {
  return sql.begin("isolation level repeatable read read only", async tx => {
    await tx`SET LOCAL search_path = pg_catalog`;
    const positions = await tx`SELECT p.epoch, p.cookie, p.seq, p.token, b.snapshot_sha256
      FROM ostrom_shadow.shadow_position p CROSS JOIN ostrom_shadow.shadow_baseline b`;
    if (positions.length !== 1) throw new Error("Missing unique shadow baseline");
    const [position] = positions;
    return { position, state: await readShadowState(tx, now) };
  });
}

export async function readShadowState(tx, now) {
  const [schema] = await tx`SELECT max(version) = ${latestPlatformSchemaVersion}::bigint AS is_current
    FROM ostrom_shadow.platform_schema_version`;
  if (!schema.is_current) throw new Error("PostgreSQL shadow schema is not current");
  const decisionRows = await tx.unsafe(decisions);
  return projectPostgresCurrentState(tx, "ostrom_shadow", decisionRows, now);
}

export async function comparePostgresCurrentState(sql, sqlitePath, now = new Date(), { application = false } = {}) {
  const store = PlatformStore.openReadOnlySnapshot(sqlitePath);
  let sqlite;
  try {
    sqlite = readCurrentStateAudit(store, now);
  } finally {
    store.close();
  }
  const state = application ? await readCurrentState(sql, now) : await readPostgresCurrentState(sql, now);
  return compareStates(sqlite, state);
}

export function compareStates(sqlite, state) {
  const { revision: sqliteRevision, ...sqliteContent } = sqlite;
  const { revision: postgresRevision, ...postgresContent } = state;
  const revisionEqual = sqliteRevision === postgresRevision;
  const contentEqual = isDeepStrictEqual(sqliteContent, postgresContent);
  return { ok: revisionEqual && contentEqual, revisionEqual, contentEqual };
}

async function main(argv) {
  let values;
  let now;
  try {
    ({ values } = parseArgs({ args: argv, options: {
      snapshot: { type: "string" },
      "dsn-file": { type: "string" },
      "as-of": { type: "string" },
      application: { type: "boolean" },
    } }));
    if (!values.snapshot || !values["dsn-file"]) throw new Error("Missing required options");
    now = new Date(isoTimestamp(values["as-of"], "as-of"));
  } catch {
    console.error("Usage: node scripts/postgres-current-state.mjs --snapshot PATH --dsn-file PATH --as-of ISO_TIMESTAMP [--application]");
    return 2;
  }

  try {
    const sql = postgres(readDsn(values["dsn-file"]), { max: 1, debug: false, onnotice: () => {} });
    let result;
    try {
      result = await comparePostgresCurrentState(sql, values.snapshot, now, { application: values.application });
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
