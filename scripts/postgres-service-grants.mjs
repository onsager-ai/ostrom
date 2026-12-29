export async function grantPostgresReaderService(sql, serviceRole, readerRole) {
  await sql`GRANT ${sql(readerRole)} TO ${sql(serviceRole)}`;
  const serviceReads = ["lane_inbox", "lane_inbox_seq", "capability_write_audit", "lane_owner_history",
    "roster_meta", "decision_audit", "decision_outbox", "t3_pending_wait", "goal", "import_source"];
  for (const table of serviceReads) await sql`GRANT SELECT ON ostrom.${sql(table)} TO ${sql(serviceRole)}`;
  await sql`GRANT SELECT (host_id, label, mcp_url, web_url, origin_namespace, environment_id, server_version,
    token_expires_at, connection_state, last_reconciled_at, last_event_at, last_error, consecutive_failures,
    partial_coverage, updated_at) ON ostrom.t3_host_state TO ${sql(serviceRole)}`;
  await sql`GRANT INSERT ON ostrom.lane_checkpoints, ostrom.decision, ostrom.decision_event,
    ostrom.decision_follow_up_goal, ostrom.capability_write_audit TO ${sql(serviceRole)}`;
  await sql`GRANT UPDATE (statement, metric_name, metric_unit, metric_source, metric_current, metric_target,
    weekly_plan_json, approved_decision_id, updated_at, completed_at)
    ON ostrom.goal TO ${sql(serviceRole)}`;
  await sql`GRANT SELECT (decision_id, goal_id), UPDATE (goal_id, linked_at)
    ON ostrom.decision_follow_up_goal TO ${sql(serviceRole)}`;
  await sql`GRANT SELECT (id) ON ostrom.goal_audit_log TO ${sql(serviceRole)}`;
  await sql`GRANT INSERT ON ostrom.goal, ostrom.goal_audit_log TO ${sql(serviceRole)}`;
  await sql`GRANT SELECT (rule_code, dedupe_key, resolved_at), UPDATE (resolved_at)
    ON ostrom.policy_event TO ${sql(serviceRole)}`;
  await sql`GRANT INSERT, UPDATE ON ostrom.lane_inbox, ostrom.lane_inbox_seq TO ${sql(serviceRole)}`;
  await sql`GRANT UPDATE (updated_at) ON ostrom.lane, ostrom.agent TO ${sql(serviceRole)}`;
  return serviceReads;
}
