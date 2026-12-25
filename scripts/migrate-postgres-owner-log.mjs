import { pathToFileURL } from "node:url";
import postgres from "postgres";

import { sourceSchemaVersion } from "./migrate-postgres-inbox.mjs";
import { requireIsolatedRuntime } from "./postgres-runtime-role.mjs";
import { ImportError } from "./postgres-snapshot.mjs";
import { readDsn } from "../src/platform/postgres/dsn.ts";

const schemaFile = new URL("../src/platform/postgres/owner-log.sql", import.meta.url);
const snapshotHash = /^[0-9a-f]{64}$/;


export async function migratePostgresOwnerLog(sql, verifiedSnapshotSha256, runtimeRole) {
  if (typeof verifiedSnapshotSha256 !== "string" || !snapshotHash.test(verifiedSnapshotSha256)) {
    throw new ImportError("The verified platform snapshot SHA-256 is required");
  }
  let phase = "checking the verified import and application snapshot";
  try {
    return await sql.begin(async (tx) => {
      await tx`SET LOCAL search_path = pg_catalog`;
      await tx`LOCK TABLE ostrom_shadow.import_source, ostrom_shadow.platform_schema_version,
        ostrom_shadow.owner_log_decision_links, ostrom.import_source, ostrom.platform_schema_version IN SHARE MODE`;
      for (const schema of ["ostrom_shadow", "ostrom"]) {
        const [source] = await tx`
          SELECT count(*) = 1 AND min(snapshot_sha256) = ${verifiedSnapshotSha256} AS valid
          FROM ${tx(schema)}.import_source`;
        if (!source.valid) throw new ImportError("PostgreSQL owner-log migration requires the same verified snapshot in both schemas");
        const [version] = await tx`
          SELECT count(*) = ${sourceSchemaVersion}::bigint AND min(version) = 1
            AND max(version) = ${sourceSchemaVersion}::bigint AND count(DISTINCT version) = count(*) AS valid
          FROM ${tx(schema)}.platform_schema_version`;
        if (!version.valid) throw new ImportError(`PostgreSQL owner-log migration requires platform schema version ${sourceSchemaVersion}`);
      }

      phase = "creating the owner-log tables";
      try {
        await tx.file(schemaFile);
      } catch (error) {
        if (error?.code === "42P06") throw new ImportError("PostgreSQL owner-log schema already exists");
        throw error;
      }
      phase = "copying and verifying decision links";
      await tx`
        INSERT INTO ostrom_owner_log.owner_log_decision_links (entry_id, decision_id, created_at)
        SELECT entry_id, decision_id, created_at FROM ostrom_shadow.owner_log_decision_links`;
      const [parity] = await tx`
        SELECT count(*)::text AS rows,
          count(*) = (SELECT count(*) FROM ostrom_shadow.owner_log_decision_links)
          AND NOT EXISTS (
            SELECT entry_id, decision_id, created_at FROM ostrom_shadow.owner_log_decision_links
            EXCEPT ALL
            SELECT entry_id, decision_id, created_at FROM ostrom_owner_log.owner_log_decision_links
          ) AS valid
        FROM ostrom_owner_log.owner_log_decision_links`;
      if (!parity.valid) throw new ImportError("PostgreSQL owner-log migration count or content mismatch");
      phase = "granting the isolated dashboard login";
      await requireIsolatedRuntime(tx, "ostrom_owner_log", runtimeRole);
      await tx`GRANT USAGE ON SCHEMA ostrom_owner_log TO ${tx(runtimeRole)}`;
      await tx`GRANT SELECT, INSERT, DELETE ON ostrom_owner_log.owner_log_decision_links TO ${tx(runtimeRole)}`;
      await tx`GRANT INSERT ON ostrom_owner_log.owner_log_audit TO ${tx(runtimeRole)}`;
      phase = "committing the owner-log tables";
      return { links: Number(parity.rows) };
    });
  } catch (error) {
    if (error instanceof ImportError) throw error;
    throw new ImportError(`PostgreSQL owner-log migration failed while ${phase}`);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [mode, digestFlag, digest, dsnFlag, dsnPath, roleFlag, role, ...extra] = process.argv.slice(2);
  if (mode !== "--owner-log" || digestFlag !== "--verified-shadow-sha256" || typeof digest !== "string" ||
      !snapshotHash.test(digest) || dsnFlag !== "--dsn-file" || !dsnPath ||
      roleFlag !== "--runtime-role" || !role || extra.length) {
    console.error("Usage: node scripts/migrate-postgres-owner-log.mjs --owner-log --verified-shadow-sha256 SHA256 --dsn-file PATH --runtime-role NAME");
    process.exitCode = 2;
  } else {
    let sql;
    try {
      const dsn = readDsn(dsnPath);
      if (new URL(dsn).pathname.length <= 1) throw new Error("Missing database");
      sql = postgres(dsn, { max: 1, connect_timeout: 5, debug: false, onnotice: () => {} });
      console.log(JSON.stringify(await migratePostgresOwnerLog(sql, digest, role)));
    } catch (error) {
      console.error(error instanceof ImportError ? error.message : "Could not open the owner-log migration client");
      process.exitCode = 1;
    } finally {
      await sql?.end({ timeout: 5 });
    }
  }
}
