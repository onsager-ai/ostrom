import type { TransactionSql } from "postgres";

import { PlatformForbiddenError } from "../errors.ts";

export async function lockBoundOwner(tx: TransactionSql, slug: string) {
  const [owner] = await tx<{ id: string; callerEnvironment: string; callerThread: string }[]>`
    SELECT l.id, l.owner_env_id AS "callerEnvironment", l.owner_thread_id AS "callerThread"
    FROM ostrom.lane l JOIN ostrom.agent a ON a.id = l.owner_agent_id
    WHERE l.slug = ${slug} AND l.status = 'active'
      AND l.owner_env_id <> '' AND l.owner_thread_id <> ''
      AND a.connector_kind = 't3' AND a.host_id = l.owner_host
      AND a.external_ref = l.owner_env_id || '/' || l.owner_thread_id
    FOR SHARE OF l, a`;
  if (!owner) throw new PlatformForbiddenError("Bound lane is not active or missing registered thread identity");
  return owner;
}
