import type { Sql, TransactionSql } from "postgres";

import { compactHostStatus } from "../api.ts";
import { agentColumns, t3HostColumns, liveRunStatuses, type PlatformReadiness } from "../store.ts";
import { checkCurrentStateDependencies, readPlatformSchemaVersion } from "./current-state.ts";

export async function requireSnapshotBinding(tx: TransactionSql) {
  const [source] = await tx`SELECT count(*) = 1 AND bool_and(snapshot_sha256 ~ '^[a-f0-9]{64}$') AS valid
    FROM ostrom.import_source`;
  if (!source?.valid) throw new Error("Service requires a manifest-bound snapshot");
}

export function readReadiness(sql: Sql, profile: "reader" | "service" = "reader"): Promise<PlatformReadiness> {
  return sql.begin("isolation level repeatable read read only", async (tx) => {
    await tx`SET LOCAL search_path = pg_catalog`;
    const schemaVersion = await readPlatformSchemaVersion(tx);
    await checkCurrentStateDependencies(tx);
    if (profile === "service") {
      await requireSnapshotBinding(tx);
      // Resolve the same column grants as the private service without fetching host or agent records.
      await tx`SELECT ${tx.unsafe(t3HostColumns)} FROM ostrom.t3_host_state LIMIT 0`;
      await tx`SELECT ${tx.unsafe(agentColumns)} FROM ostrom.agent LIMIT 0`;
      const [writer] = await tx`
        SELECT NOT pg_is_in_recovery() AND current_setting('default_transaction_read_only') = 'off'
          AND has_table_privilege('ostrom.lane_inbox', 'SELECT')
          AND has_table_privilege('ostrom.lane_inbox_seq', 'SELECT')
          AND has_table_privilege('ostrom.capability_write_audit', 'SELECT')
          AND has_table_privilege('ostrom.lane_owner_history', 'SELECT')
          AND has_table_privilege('ostrom.roster_meta', 'SELECT')
          AND has_table_privilege('ostrom.decision_audit', 'SELECT')
          AND has_table_privilege('ostrom.decision_read', 'SELECT')
          AND has_table_privilege('ostrom.decision_outbox', 'SELECT')
          AND has_table_privilege('ostrom.t3_pending_wait', 'SELECT')
          AND has_table_privilege('ostrom.goal', 'SELECT')
          AND has_table_privilege('ostrom.goal', 'INSERT')
          AND (SELECT bool_and(has_column_privilege('ostrom.goal', col, 'UPDATE'))
               FROM unnest(ARRAY['statement','metric_name','metric_unit','metric_source','metric_current',
                  'metric_target','weekly_plan_json','approved_decision_id','updated_at','completed_at']) AS cols(col))
          AND has_table_privilege('ostrom.goal_audit_log', 'INSERT')
          AND has_column_privilege('ostrom.goal_audit_log', 'id', 'SELECT')
          AND has_table_privilege('ostrom.lane_checkpoints', 'INSERT')
          AND has_table_privilege('ostrom.decision', 'INSERT')
          AND has_table_privilege('ostrom.decision_event', 'INSERT')
          AND has_table_privilege('ostrom.decision_follow_up_goal', 'INSERT')
          AND has_column_privilege('ostrom.decision_follow_up_goal', 'decision_id', 'SELECT')
          AND has_column_privilege('ostrom.decision_follow_up_goal', 'goal_id', 'SELECT')
          AND has_column_privilege('ostrom.decision_follow_up_goal', 'goal_id', 'UPDATE')
          AND has_column_privilege('ostrom.decision_follow_up_goal', 'linked_at', 'UPDATE')
          AND has_table_privilege('ostrom.capability_write_audit', 'INSERT')
          AND has_column_privilege('ostrom.policy_event', 'rule_code', 'SELECT')
          AND has_column_privilege('ostrom.policy_event', 'dedupe_key', 'SELECT')
          AND has_column_privilege('ostrom.policy_event', 'resolved_at', 'SELECT')
          AND has_column_privilege('ostrom.policy_event', 'resolved_at', 'UPDATE')
          AND has_table_privilege('ostrom.lane_inbox', 'INSERT')
          AND has_table_privilege('ostrom.lane_inbox', 'UPDATE')
          AND has_table_privilege('ostrom.lane_inbox_seq', 'INSERT')
          AND has_table_privilege('ostrom.lane_inbox_seq', 'UPDATE')
          AND has_any_column_privilege('ostrom.lane', 'UPDATE')
          AND has_any_column_privilege('ostrom.agent', 'UPDATE') AS ready`;
      if (!writer?.ready) throw new Error("Service requires a writable PostgreSQL role");
    }
    return { schemaVersion, ...await healthCounts(tx) };
  });
}

async function healthCounts(tx: TransactionSql) {
  const [counts] = await tx<{ activeRuns: string; pendingDecisions: string; openAlerts: string }[]>`
    SELECT
      (SELECT count(*) FROM ostrom.run
        WHERE status IN (${tx.unsafe(liveRunStatuses)}) AND completed_at IS NULL)::text AS "activeRuns",
      (SELECT count(*) FROM ostrom.decision_read WHERE status = 'pending')::text AS "pendingDecisions",
      (SELECT count(*) FROM ostrom.policy_event WHERE resolved_at IS NULL)::text AS "openAlerts"`;
  const totals = {
    activeRuns: Number(counts?.activeRuns),
    pendingDecisions: Number(counts?.pendingDecisions),
    openAlerts: Number(counts?.openAlerts),
  };
  if (!Object.values(totals).every(Number.isSafeInteger)) {
    throw new Error("PostgreSQL readiness counts cannot be read as safe numbers");
  }
  return totals;
}

export function readCompactStatus(sql: Sql) {
  return sql.begin("isolation level repeatable read read only", async (tx) => {
    await tx`SET LOCAL search_path = pg_catalog`;
    await requireSnapshotBinding(tx);
    await readPlatformSchemaVersion(tx);
    const hosts = await tx<Parameters<typeof compactHostStatus>[0]>`
      SELECT host_id AS "hostId", connection_state AS "connectionState", last_reconciled_at AS "lastReconciledAt"
      FROM ostrom.t3_host_state ORDER BY host_id COLLATE "C"`;
    return { ...compactHostStatus(hosts), ...await healthCounts(tx) };
  });
}
