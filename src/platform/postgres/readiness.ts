import type { Sql } from "postgres";

import { liveRunStatuses, type PlatformReadiness } from "../store.ts";
import { checkCurrentStateDependencies, readPlatformSchemaVersion } from "./current-state.ts";

export function readReadiness(sql: Sql): Promise<PlatformReadiness> {
  return sql.begin("isolation level repeatable read read only", async (tx) => {
    await tx`SET LOCAL search_path = pg_catalog`;
    const schemaVersion = await readPlatformSchemaVersion(tx);
    await checkCurrentStateDependencies(tx);
    const [counts] = await tx<{ activeRuns: string; pendingDecisions: string; openAlerts: string }[]>`
      SELECT
        (SELECT count(*) FROM ostrom.run
          WHERE status IN (${tx.unsafe(liveRunStatuses)}) AND completed_at IS NULL)::text AS "activeRuns",
        (SELECT count(*) FROM ostrom.decision_read WHERE status = 'pending')::text AS "pendingDecisions",
        (SELECT count(*) FROM ostrom.policy_event WHERE resolved_at IS NULL)::text AS "openAlerts"`;
    const readiness = {
      schemaVersion,
      activeRuns: Number(counts?.activeRuns),
      pendingDecisions: Number(counts?.pendingDecisions),
      openAlerts: Number(counts?.openAlerts),
    };
    if (!Object.values(readiness).every(Number.isSafeInteger)) {
      throw new Error("PostgreSQL readiness counts cannot be read as safe numbers");
    }
    return readiness;
  });
}
