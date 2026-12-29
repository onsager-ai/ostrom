import postgres from "postgres";
import { readDsn } from "../src/platform/postgres/dsn.ts";

// The PostgreSQL DDL and these projections describe the SQLite platform schema at v62.
export const sourceSchemaVersion = 62;
const inboxSchemaFile = new URL("../src/platform/postgres/001-inbox.sql", import.meta.url);
const decisionsSchemaFile = new URL("../src/platform/postgres/002-decisions.sql", import.meta.url);
const currentStateSchemaFile = new URL("../src/platform/postgres/003-current-state.sql", import.meta.url);
const capabilityWriteAuditSchemaFile = new URL("../src/platform/postgres/004-capability-write-audit.sql", import.meta.url);
const t3SchemaFile = new URL("../src/platform/postgres/005-t3.sql", import.meta.url);
const inboxProjections = {
  lane: `id, slug, name, status, owner_agent_id, priority_rank, created_at, updated_at,
    owner_host, owner_env_id, owner_thread_id, role, parked_reason, project_paths_json,
    repositories_json, silent_threshold_hours, owner_harness, lane_group`,
  agent: `id, role, lane_id, connector_kind, host_id, external_ref, label, status,
    last_seen_at, updated_at, delegation_json`,
  lane_owner_history: "id, lane_id, host, env_id, thread_id, moved_at, moved_by, generation",
  roster_meta: "id, generation, as_of",
  lane_inbox: `id, sender_lane_id, sender_lane_slug, sender_role, target_lane_id,
    target_lane_slug, target_role, kind, re_id, eta, wb_msg_id, body_sha256,
    client_request_id, body, status, attempts, lease_owner, leased_at, lease_expires_at,
    last_error, t3_receipt_id, queued_at_t3, created_at, updated_at, acked_at, body_pruned_at`,
  lane_inbox_seq: "lane_id, next_seq",
};
const decisionProjections = {
  decision: `id, lane_id, authority, category, urgency, title, evidence_json, recommendation, options_json,
    status, requested_by, decided_by, answer_json, rationale, superseded_by_id, created_at, decided_at, expires_at`,
  decision_event: "id, decision_id, kind, actor, detail_json, created_at",
  decision_challenge: "id, token_digest, decision_id, action, actor_sub, event_id, expires_at",
  decision_audit: `audit_id, decision_id, actor_sub, actor_email, action, note, challenge_id, decision_sha256,
    confirmed_at, client_origin, retracts_audit_id`,
  decision_outbox: "audit_id, client_request_id, wb_msg_id, delivery_status, delivered_at, thread_mismatches, delivery_path",
  goal: `id, lane_id, statement, metric_name, metric_unit, metric_current, metric_target, week_start,
    weekly_plan_json, approved_decision_id, updated_at, completed_at, metric_source`,
  decision_follow_up_goal: "decision_id, goal_id, linked_at",
  operator_audit_log: `id, occurred_at, actor, connector_kind, host_id, target_session_id, action,
    delivery_mode, reason, client_request_id, outcome, detail_json`,
  policy_rule: "id, code, source_ref, mode, params_json, enabled, updated_at",
  policy_event: "id, rule_code, lane_id, summary, detail_json, created_at, dedupe_key, resolved_at",
};
const currentStateProjections = {
  platform_schema_version: "version",
  goal_audit_log: `id, lane_id, goal_id, action, caller_thread, detail_json, created_at`,
  t3_host_state: `host_id, label, mcp_url, web_url, origin_namespace, environment_id, server_version,
    token_expires_at, connection_state, last_reconciled_at, last_event_at, last_error, consecutive_failures,
    updated_at, partial_coverage`,
  t3_cursor: "host_id, event_type, cursor, updated_at",
  t3_pending_wait: "host_id, thread_id, request_id, kind, questions_json, occurred_at, resolved_at, resolution",
  t3_thread_pr: `host_id, thread_id, pr_host, repository, number, url, source, state, watching, title, head_branch,
    base_branch, is_draft, last_wake_outcome, last_wake_summary, last_wake_at, merged_at`,
  run: `id, agent_id, lane_id, connector_kind, host_id, external_run_ref, status, model, started_at,
    completed_at, failure_count, waiting_detail_json, semon_session_uid, updated_at, semon_identity_json`,
  lane_checkpoints: "id, lane_id, kind, summary, evidence_json, ref_id, actor_thread, created_at, owner_line",
  capability_write_audit: `id, occurred_at, capability_id, capability_name, interface, actor, target_id,
    outcome, error_code, identity_status, identity_key_id, identity_lane_id`,
};
const rowidColumns = {
  lane_inbox: "inbox_order",
  decision_outbox: "outbox_order",
};
const identityColumns = {
  ...rowidColumns,
  decision_event: "id",
  operator_audit_log: "id",
  capability_write_audit: "id",
  goal_audit_log: "id",
};

class MigrationError extends Error {}

// Only promote an already verified shadow. Never import or replace the source here.
if (import.meta.main) {
  const [operation, flag, path, ...extra] = process.argv.slice(2);
  if (operation !== "--current-state" || flag !== "--dsn-file" || !path || extra.length) {
    console.error("Usage: node scripts/migrate-postgres-inbox.mjs --current-state --dsn-file PATH");
    process.exitCode = 2;
  } else {
    let sql;
    try {
      const dsn = readDsn(path);
      if (new URL(dsn).pathname.length <= 1) throw new Error("Missing database");
      sql = postgres(dsn, { max: 1, connect_timeout: 5, debug: false, onnotice: () => {} });
      console.log(JSON.stringify(await migratePostgresCurrentState(sql)));
    } catch (error) {
      console.error(error instanceof MigrationError ? error.message : "Could not open the migration client");
      process.exitCode = 1;
    } finally {
      await sql?.end({ timeout: 5 });
    }
  }
}

/** Load the six inbox and roster tables from a verified, drained shadow import. */
export async function migratePostgresInbox(sql) {
  return migratePostgres(sql, "inbox", inboxProjections, [inboxSchemaFile]);
}

/** Load inbox, roster and decision tables together from a verified, drained shadow import. */
export async function migratePostgresDecisions(sql) {
  return migratePostgres(sql, "decisions", { ...inboxProjections, ...decisionProjections },
    [inboxSchemaFile, decisionsSchemaFile]);
}

/** Load the application tables in one transaction from a verified, drained shadow import. */
export async function migratePostgresCurrentState(sql) {
  return migratePostgres(sql, "current state", { ...inboxProjections, ...decisionProjections, ...currentStateProjections },
    [inboxSchemaFile, decisionsSchemaFile, currentStateSchemaFile, capabilityWriteAuditSchemaFile, t3SchemaFile]);
}

async function migratePostgres(sql, scope, projections, schemaFiles) {
  let phase = "opening the transaction";
  try {
    return await sql.begin(async (tx) => {
      await tx`SET LOCAL search_path = pg_catalog`;
      await tx`SET LOCAL client_min_messages = 'error'`;

      phase = "checking the PostgreSQL shadow";
      const tables = Object.entries(projections);
      const shadowTables = new Set(["platform_schema_version", ...tables.map(([table]) => table)]);
      const [source] = await tx`SELECT to_regclass('ostrom_shadow.import_source') IS NOT NULL AS present`;
      if (!source.present) throw new MigrationError("PostgreSQL promotion requires a manifest-bound shadow");
      shadowTables.add("import_source");
      if (projections.operator_audit_log || projections.capability_write_audit || projections.goal_audit_log) shadowTables.add("sqlite_sequence");
      // Block shadow writes from the first check through the final comparison.
      await tx.unsafe(`LOCK TABLE ${[...shadowTables].map((table) => `ostrom_shadow.${table}`).join(", ")} IN SHARE MODE`);
      const positions = await tx`SELECT snapshot_sha256 FROM ostrom_shadow.import_source LIMIT 2`;
      const snapshotSha256 = positions[0]?.snapshot_sha256;
      if (positions.length !== 1 || typeof snapshotSha256 !== "string" || !/^[a-f0-9]{64}$/.test(snapshotSha256)) {
        throw new MigrationError("PostgreSQL shadow has an invalid import source position");
      }
      const [version] = await tx`
        SELECT min(version) = 1 AND max(version) = ${sourceSchemaVersion}::bigint
          AND count(*) = ${sourceSchemaVersion}::bigint
          AND count(DISTINCT version) = count(*) AS valid
        FROM ostrom_shadow.platform_schema_version
      `;
      if (!version.valid) {
        throw new MigrationError(`PostgreSQL shadow requires platform schema version ${sourceSchemaVersion}`);
      }
      // Expiry does not tell us whether a leased message was delivered before the worker stopped.
      const [leases] = await tx`
        SELECT EXISTS (
          SELECT 1 FROM ostrom_shadow.lane_inbox
          WHERE status = 'leased' OR lease_owner IS NOT NULL OR leased_at IS NOT NULL OR lease_expires_at IS NOT NULL
        ) AS present
      `;
      if (leases.present) throw new MigrationError("PostgreSQL shadow contains active or uncertain inbox leases");

      phase = "creating the PostgreSQL schema";
      try {
        for (const schemaFile of schemaFiles) await tx.file(schemaFile);
      } catch (error) {
        if (error?.code === "42P06") throw new MigrationError("PostgreSQL schema ostrom already exists");
        throw error;
      }

      phase = "copying the import source position";
      await tx`
        CREATE TABLE ostrom.import_source (
          snapshot_sha256 text NOT NULL CHECK (snapshot_sha256 ~ '^[a-f0-9]{64}$')
        )
      `;
      await tx`CREATE UNIQUE INDEX import_source_singleton ON ostrom.import_source ((true))`;
      await tx`INSERT INTO ostrom.import_source (snapshot_sha256) VALUES (${snapshotSha256})`;

      let rows = 0;
      for (const [table, columns] of tables) {
        phase = `copying or verifying ${table} rows`;
        const from = `ostrom_shadow.${table}`;
        const to = `ostrom.${table}`;
        const orderColumn = rowidColumns[table];
        const sourceColumns = orderColumn ? `${columns}, __sqlite_rowid` : columns;
        const targetColumns = orderColumn ? `${columns}, ${orderColumn}` : columns;
        await tx.unsafe(`INSERT INTO ${to} (${targetColumns}) SELECT ${sourceColumns} FROM ${from}`);
        const [parity] = await tx.unsafe(`
          SELECT count(*)::text AS rows,
            count(*) = (SELECT count(*) FROM ${from}) AS count_matches,
            NOT EXISTS (
              SELECT ${sourceColumns} FROM ${from}
              EXCEPT ALL
              SELECT ${targetColumns} FROM ${to}
            ) AS content_matches
          FROM ${to}
        `);
        if (!parity.count_matches || !parity.content_matches) {
          throw new MigrationError(`PostgreSQL ${scope} migration count or content mismatch for ${table}`);
        }
        rows += Number(parity.rows);
      }

      phase = "checking deferred foreign keys";
      await tx`SET CONSTRAINTS ALL IMMEDIATE`;
      for (const [table] of tables) {
        const identity = identityColumns[table];
        if (!identity) continue;
        phase = `resetting the ${table} identity sequence`;
        // Only SQLite AUTOINCREMENT tables retain deleted positions. Other
        // identities (including outbox rowids) resume at the largest surviving ID.
        let highWater = "0";
        if (table === "operator_audit_log" || table === "capability_write_audit" || table === "goal_audit_log") {
          const counters = await tx`SELECT seq::text AS seq FROM ostrom_shadow.sqlite_sequence WHERE name = ${table}`;
          if (counters.length !== 1 || !/^[0-9]+$/.test(counters[0].seq)) {
            throw new MigrationError(`Missing or invalid SQLite sequence for ${table}`);
          }
          highWater = counters[0].seq;
        }
        // Never add one to a potentially exhausted bigint. Zero means never called.
        await tx.unsafe(`
          SELECT setval(pg_get_serial_sequence('ostrom.${table}', '${identity}')::regclass,
            greatest(last_id, 1), last_id >= 1)
          FROM (SELECT greatest(max(${identity}), $1::bigint) AS last_id FROM ostrom.${table}) AS position
        `, [highWater]);
      }

      phase = "committing the PostgreSQL schema";
      return { tables: tables.length, rows };
    });
  } catch (error) {
    if (error instanceof MigrationError) throw error;
    throw new MigrationError(`PostgreSQL ${scope} migration failed while ${phase}`);
  }
}
