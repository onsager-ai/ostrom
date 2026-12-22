// 001-inbox.sql and these projections describe the SQLite platform schema at v60.
const sourceSchemaVersion = 60;
const schemaFile = new URL("../src/platform/postgres/001-inbox.sql", import.meta.url);
const projections = {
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

class InboxMigrationError extends Error {}

/** Load the six inbox and roster tables from a verified, drained shadow import. */
export async function migratePostgresInbox(sql) {
  let phase = "opening the transaction";
  try {
    return await sql.begin(async (tx) => {
      await tx`SET LOCAL search_path = pg_catalog`;
      await tx`SET LOCAL client_min_messages = 'error'`;

      phase = "checking the PostgreSQL shadow";
      const tables = Object.entries(projections);
      const shadowTables = tables.map(([table]) => `ostrom_shadow.${table}`);
      // Block shadow writes from the first check through the final comparison.
      await tx.unsafe(`LOCK TABLE ostrom_shadow.platform_schema_version, ${shadowTables.join(", ")} IN SHARE MODE`);
      const [version] = await tx`
        SELECT min(version) = 1 AND max(version) = ${sourceSchemaVersion}::bigint
          AND count(*) = ${sourceSchemaVersion}::bigint
          AND count(DISTINCT version) = count(*) AS valid
        FROM ostrom_shadow.platform_schema_version
      `;
      if (!version.valid) {
        throw new InboxMigrationError(`PostgreSQL shadow requires platform schema version ${sourceSchemaVersion}`);
      }
      // Expiry does not tell us whether a leased message was delivered before the worker stopped.
      const [leases] = await tx`
        SELECT EXISTS (
          SELECT 1 FROM ostrom_shadow.lane_inbox
          WHERE status = 'leased' OR lease_owner IS NOT NULL OR leased_at IS NOT NULL OR lease_expires_at IS NOT NULL
        ) AS present
      `;
      if (leases.present) throw new InboxMigrationError("PostgreSQL shadow contains active or uncertain inbox leases");

      phase = "creating the PostgreSQL schema";
      try {
        await tx.file(schemaFile);
      } catch (error) {
        if (error?.code === "42P06") throw new InboxMigrationError("PostgreSQL schema ostrom already exists");
        throw error;
      }

      let rows = 0;
      for (const [table, columns] of tables) {
        phase = `copying or verifying ${table} rows`;
        const from = `ostrom_shadow.${table}`;
        const to = `ostrom.${table}`;
        const sourceColumns = table === "lane_inbox" ? `${columns}, __sqlite_rowid` : columns;
        const targetColumns = table === "lane_inbox" ? `${columns}, inbox_order` : columns;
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
          throw new InboxMigrationError(`PostgreSQL inbox migration count or content mismatch for ${table}`);
        }
        rows += Number(parity.rows);
      }

      phase = "checking deferred foreign keys";
      await tx`SET CONSTRAINTS ALL IMMEDIATE`;
      phase = "resetting the inbox order sequence";
      // The identity sequence belongs to the new table and is rolled back with its creation.
      await tx`
        SELECT setval(pg_get_serial_sequence('ostrom.lane_inbox', 'inbox_order')::regclass,
          greatest(max(inbox_order), 0) + 1, false)
        FROM ostrom.lane_inbox
      `;

      phase = "committing the PostgreSQL schema";
      return { tables: tables.length, rows };
    });
  } catch (error) {
    if (error instanceof InboxMigrationError) throw error;
    throw new InboxMigrationError(`PostgreSQL inbox migration failed while ${phase}`);
  }
}
