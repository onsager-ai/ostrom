import type { Sql, TransactionSql } from "postgres";

import { PlatformValidationError } from "../errors.ts";
import { parseT3OwnerParts } from "../migrations.ts";
import { encode, isoTimestamp, liveRunStatuses, t3AgentId, type T3ThreadSnapshot } from "../store.ts";
import { upsertRun } from "./runs.ts";

type Host = { hostId: string; environmentId: string };
type HeldThread = Omit<T3ThreadSnapshot, "prs"> & { retainedRunId?: string };

// Reconstruct the two inputs to a held snapshot without reading any message,
// question, cursor or watch contents. A thread can be active without a visible run.
export async function readHeldT3Work(sql: Sql, { hostId, environmentId }: Host) {
  return sql.begin("isolation level repeatable read read only", async (tx) => {
    const [host] = await tx`SELECT 1 FROM ostrom.t3_host_state
      WHERE host_id = ${hostId} AND environment_id = ${environmentId}`;
    if (!host) throw new PlatformValidationError("Unknown T3 host or environment");
    const roster = new Set<string>();
    const owners = await tx<{ id: string; thread: string }[]>`
      SELECT owner_agent_id AS id, owner_thread_id AS thread FROM ostrom.lane
      WHERE status = 'active' AND owner_host = ${hostId} AND owner_env_id = ${environmentId}
        AND owner_thread_id IS NOT NULL ORDER BY priority_rank, slug COLLATE "C"`;
    for (const { id, thread } of owners) {
      if (id === t3AgentId(hostId, environmentId, thread)) roster.add(thread);
    }
    const open = new Map<string, Set<string>>();
    const rows = await tx<{ id: string; ref: string | null }[]>`
      SELECT agent_id AS id, external_run_ref AS ref FROM ostrom.run
      WHERE host_id = ${hostId} AND connector_kind = 't3'
        AND status IN (${tx.unsafe(liveRunStatuses)}) AND completed_at IS NULL
      UNION ALL
      SELECT id, NULL FROM ostrom.agent a WHERE host_id = ${hostId} AND connector_kind = 't3'
        AND (status IN ('active', 'waiting') OR EXISTS (
          SELECT 1 FROM ostrom.t3_pending_wait w WHERE w.host_id = a.host_id AND w.resolved_at IS NULL
            AND a.external_ref = ${environmentId} || '/' || w.thread_id
        ))`;
    for (const { id, ref } of rows) {
      const parts = parseT3OwnerParts(id);
      if (!parts || parts[0] !== hostId || parts[1] !== environmentId) continue;
      const refs = open.get(parts[2]) ?? new Set<string>();
      if (ref !== null) refs.add(ref);
      open.set(parts[2], refs);
    }
    return { open, roster };
  });
}

async function applyThread(tx: TransactionSql, { hostId, environmentId }: Host, snapshot: HeldThread, at: string) {
  const { threadId, agent, runs, retainedRunId } = snapshot;
  const id = t3AgentId(hostId, environmentId, threadId);
  if (agent.id !== id || agent.hostId !== hostId || agent.connectorKind !== "t3" ||
      agent.externalRef !== `${environmentId}/${threadId}` || "prs" in snapshot) {
    throw new PlatformValidationError("Unexpected held T3 thread identity or watch data");
  }

  // The roster owns role and lane. An observation can only refresh telemetry.
  const [saved] = await tx<{ lane: string | null }[]>`
    INSERT INTO ostrom.agent AS a (id, role, connector_kind, host_id, external_ref, label,
      status, last_seen_at, delegation_json, updated_at)
    VALUES (${id}, ${agent.role}, 't3', ${hostId}, ${agent.externalRef}, ${agent.label}, ${agent.status},
      ${agent.lastSeenAt ?? null}, ${agent.delegation == null ? null : encode(agent.delegation, "delegation")}, ${at})
    ON CONFLICT (id) DO UPDATE SET label = excluded.label, status = excluded.status,
      last_seen_at = excluded.last_seen_at, delegation_json = excluded.delegation_json, updated_at = excluded.updated_at
    WHERE a.host_id = excluded.host_id AND a.connector_kind = 't3' AND a.external_ref = excluded.external_ref
    RETURNING lane_id AS lane`;
  if (!saved) throw new PlatformValidationError("Conflicting T3 agent identity");

  const confirmed: string[] = [];
  if (retainedRunId) confirmed.push(retainedRunId);
  for (const run of runs) {
    if (run.agentId !== id || run.hostId !== hostId || run.connectorKind !== "t3" ||
        run.id !== JSON.stringify([id, run.externalRunRef])) {
      throw new PlatformValidationError("Unexpected held T3 run identity");
    }
    if (!["running", "waiting_input", "waiting_approval"].includes(run.status)) {
      const [prior] = await tx`SELECT 1 FROM ostrom.run WHERE id = ${run.id} AND agent_id = ${id}
        AND status IN (${tx.unsafe(liveRunStatuses)}) AND completed_at IS NULL`;
      if (!prior) throw new PlatformValidationError("Cannot import an unobserved T3 outcome");
    }
    await upsertRun(tx, { ...run, laneId: saved.lane }, at);
    confirmed.push(run.id);
  }
  await tx`UPDATE ostrom.run SET status = 'interrupted', completed_at = ${at}, updated_at = ${at}
    WHERE agent_id = ${id} AND status IN (${tx.unsafe(liveRunStatuses)}) AND id <> ALL(${tx.array(confirmed)}::text[])`;

  const reason = agent.delegation?.waitingFor;
  const waits = agent.status === "waiting" && (reason === undefined || reason === "input") ? snapshot.waits : [];
  if (!waits) return;
  for (const wait of waits) {
    if (wait.hostId !== hostId || wait.threadId !== threadId) throw new PlatformValidationError("Unexpected T3 wait identity");
    await tx`INSERT INTO ostrom.t3_pending_wait AS w (host_id, thread_id, request_id, kind, questions_json, occurred_at)
      VALUES (${hostId}, ${threadId}, ${wait.requestId}, ${wait.kind}, ${encode(wait.questions, "questions")}, ${wait.occurredAt})
      ON CONFLICT (host_id, thread_id, request_id) DO UPDATE SET kind = excluded.kind, questions_json = excluded.questions_json,
        occurred_at = CASE WHEN w.resolved_at IS NULL THEN least(w.occurred_at, excluded.occurred_at) ELSE excluded.occurred_at END,
        resolved_at = NULL, resolution = NULL
      WHERE w.resolved_at IS NULL OR w.resolution = 'reconciled'`;
  }
  await tx`UPDATE ostrom.t3_pending_wait SET resolved_at = ${at}, resolution = 'reconciled'
    WHERE host_id = ${hostId} AND thread_id = ${threadId} AND resolved_at IS NULL
      AND request_id <> ALL(${tx.array(waits.map((wait) => wait.requestId))}::text[])`;
}

/** Commit a completed observation, never fetch from T3 or dispatch work inside the transaction. */
export async function applyHeldT3Snapshot(
  sql: Sql, host: Host, snapshots: readonly HeldThread[], observedAt: string, missingThreads: readonly string[] = [],
) {
  const at = isoTimestamp(observedAt, "observedAt");
  const threads = [...snapshots.map(({ threadId }) => threadId), ...missingThreads];
  if (new Set(threads).size !== threads.length) throw new PlatformValidationError("Duplicate T3 thread observation");
  return sql.begin(async (tx) => {
    // The conditional update serializes competing batches. A failed thread rolls back freshness too.
    const [accepted] = await tx`UPDATE ostrom.t3_host_state SET connection_state = 'connected', partial_coverage = 1,
      last_reconciled_at = ${at}, updated_at = ${at}, consecutive_failures = 0, last_error = NULL
      WHERE host_id = ${host.hostId} AND environment_id = ${host.environmentId}
        AND (last_reconciled_at IS NULL OR last_reconciled_at::timestamptz < ${at}::timestamptz)
      RETURNING host_id`;
    if (!accepted) throw new PlatformValidationError("Stale T3 snapshot or unknown host binding");
    for (const snapshot of snapshots) await applyThread(tx, host, snapshot, at);
    // Only explicit missing-thread responses can close work. An active-only listing is incomplete.
    for (const threadId of missingThreads) {
      const id = t3AgentId(host.hostId, host.environmentId, threadId);
      await tx`UPDATE ostrom.agent SET updated_at = ${at}, status = CASE WHEN EXISTS (
        SELECT 1 FROM ostrom.lane WHERE status = 'active' AND owner_agent_id = ${id}
          AND owner_host = ${host.hostId} AND owner_env_id = ${host.environmentId} AND owner_thread_id = ${threadId}
        ) THEN 'unknown' ELSE 'offline' END
        WHERE id = ${id} AND host_id = ${host.hostId} AND connector_kind = 't3'`;
      await tx`UPDATE ostrom.run SET status = 'interrupted', completed_at = ${at}, updated_at = ${at}
        WHERE agent_id = ${id} AND status IN (${tx.unsafe(liveRunStatuses)})`;
      await tx`UPDATE ostrom.t3_pending_wait SET resolved_at = ${at}, resolution = 'reconciled'
        WHERE host_id = ${host.hostId} AND thread_id = ${threadId} AND resolved_at IS NULL`;
    }
  });
}
