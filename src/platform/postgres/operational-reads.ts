import type { Sql, TransactionSql } from "postgres";

import { PlatformApiError, rosterSnapshotStatus } from "../api.ts";
import { checkpointEvidenceFields, checkpointPr } from "../checkpoint-validation.ts";
import { PlatformNotFoundError, PlatformValidationError } from "../errors.ts";
import {
  agentColumns, agentFromRow, buildLaneCheckin, buildRosterPeers, buildRosterSnapshot, checkpointColumns,
  checkpointFromRow, decodeRouteParam, goalColumns, goalFromRow, isoTimestamp, laneColumns, laneFromRow, liveRunStatuses, pathIdentifier, rosterSnapshotEtag, runColumns,
  t3HostColumns, type LaneCheckinRequest,
} from "../store.ts";
import { isOwnerPageAlert } from "../policy-alert-routing.ts";
import { postgresRunFromRow, resolvedRunLaneSql } from "./current-state.ts";
import { checkpointKinds, type GoalMetricInput, type LaneCheckinEntry, type T3HostState } from "../types.ts";
import { requireSnapshotBinding } from "./readiness.ts";

type LaneRow = Omit<Parameters<typeof laneFromRow>[0], "priorityRank"> & { priorityRank: string | number | bigint };
type CheckpointRow = Parameters<typeof checkpointFromRow>[0];

function readLimit(query: URLSearchParams, rangeError: string): number | null {
  const raw = query.get("limit");
  if (raw === null) return null;
  if (!/^[0-9]+$/.test(raw)) throw new PlatformValidationError("invalid limit");
  const limit = Number(raw);
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 200) throw new PlatformValidationError(rangeError);
  return limit;
}

async function readLanes(sql: Sql | TransactionSql, limit: number | null) {
  const rows = await sql<LaneRow[]>`
    SELECT ${sql.unsafe(laneColumns)} FROM ostrom.lane
    ORDER BY priority_rank, slug COLLATE "C" LIMIT ${limit}::bigint`;
  return rows.map(decodeLane);
}

function decodeLane(row: LaneRow) {
  const priorityRank = Number(row.priorityRank);
  if (!Number.isSafeInteger(priorityRank)) throw new Error("PostgreSQL lane priority rank cannot be read as a safe number");
  return laneFromRow({ ...row, priorityRank });
}

export function readRosterPeers(sql: Sql, now: Date, limit?: number) {
  return sql.begin("isolation level repeatable read read only", async (tx) => {
    await tx`SET LOCAL search_path = pg_catalog`;
    await requireSnapshotBinding(tx);
    // Count all lanes and order chiefs before applying the response limit.
    // A stored owner binding cannot prove a live, complete T3 listing.
    return buildRosterPeers(await readLanes(tx, null), now, limit, () => ({
      status: "unknown", connectionState: null, lastCompleteOwnerListingAt: null, ownerListed: null,
    }));
  });
}

export function readRosterSnapshot(sql: Sql, condition: string | undefined) {
  // The cache validator and every owner must describe the same roster generation.
  return sql.begin("isolation level repeatable read read only", async (tx) => {
    await tx`SET LOCAL search_path = pg_catalog`;
    await requireSnapshotBinding(tx);
    const [meta] = await tx<{ generation: string; as_of: string }[]>`
      SELECT generation::text, as_of FROM ostrom.roster_meta WHERE id = 1`;
    const generation = Number(meta?.generation);
    if (!meta || !Number.isSafeInteger(generation) || generation < 1) throw new Error("Invalid roster generation");
    const result = rosterSnapshotStatus(rosterSnapshotEtag(generation), condition);
    if (result.status === 304) return { ...result, body: undefined };

    type Entry = LaneRow & { history: { env: string; thread: string; moved_at: string }[] };
    const rows = await tx<Entry[]>`
      SELECT ${tx.unsafe(laneColumns)}, array_to_json(ARRAY(
        SELECT json_build_object('env', h.env_id, 'thread', h.thread_id, 'moved_at', h.moved_at)
        FROM ostrom.lane_owner_history h
        WHERE h.lane_id = l.id AND h.env_id IS NOT NULL AND h.thread_id IS NOT NULL
        ORDER BY h.moved_at COLLATE "C" DESC, h.id COLLATE "C" DESC LIMIT 5
      )) AS history
      FROM ostrom.lane l ORDER BY l.slug COLLATE "C"`;
    const { body } = buildRosterSnapshot({ generation, as_of: meta.as_of },
      rows.map(({ history, ...row }) => ({ lane: decodeLane(row), history })));
    return { ...result, body };
  });
}

async function readCheckpoint(sql: Sql, id: string, lane: string | null) {
  pathIdentifier(id, "checkpoint ID");
  const [row] = await sql<CheckpointRow[]>`
    SELECT ${sql.unsafe(checkpointColumns)} FROM ostrom.lane_checkpoints c
    JOIN ostrom.lane l ON l.id = c.lane_id WHERE c.id = ${id}`;
  if (row === undefined || (lane !== null && row.laneSlug !== lane)) {
    throw new PlatformNotFoundError("Checkpoint not found");
  }
  const checkpoint = checkpointFromRow(row);
  const pr = checkpointPr(checkpointEvidenceFields(checkpoint.evidence), checkpoint.refId, checkpoint.evidence);
  return { ...checkpoint, pullRequestUrl: pr ? `https://github.com/${pr.repository}/pull/${pr.number}` : null };
}

async function readCheckpoints(sql: Sql, query: URLSearchParams) {
  const limit = readLimit(query, "invalid limit") ?? 50;
  const lane = query.get("lane");
  if (lane !== null) pathIdentifier(lane, "lane slug");
  const kind = query.get("kind");
  if (kind !== null && !checkpointKinds.some((allowed) => allowed === kind)) {
    throw new PlatformValidationError(`kind must be one of ${checkpointKinds.join(", ")}`);
  }
  const since = query.get("since");
  const cutoff = since === null ? null : isoTimestamp(since, "since");
  const ref = query.get("ref");
  if (ref !== null && ref.trim() === "") throw new PlatformValidationError("ref must be non-empty text");
  // PostgreSQL text cannot contain a NUL, so this exact reference cannot match.
  if (ref?.includes("\0")) return [];

  const rows = await sql<CheckpointRow[]>`
    SELECT ${sql.unsafe(checkpointColumns)} FROM ostrom.lane_checkpoints c
    JOIN ostrom.lane l ON l.id = c.lane_id WHERE true
    ${lane === null ? sql`` : sql`AND l.slug = ${lane}`}
    ${kind === null ? sql`` : sql`AND c.kind = ${kind}`}
    ${cutoff === null ? sql`` : sql`AND c.created_at COLLATE "C" >= ${cutoff}`}
    ${ref === null ? sql`` : sql`AND c.ref_id = ${ref}`}
    ORDER BY c.created_at COLLATE "C" DESC, c.id COLLATE "C" DESC LIMIT ${limit}::bigint`;
  return rows.map(checkpointFromRow);
}

// The SQLite host projection stores consecutiveFailures. Only PR checks store a failureStreak.
type HostRow = Omit<T3HostState, "failureStreak" | "partialCoverage" | "consecutiveFailures"> & {
  partialCoverage: string | number | bigint;
  consecutiveFailures: string | number | bigint;
};

async function readInventory(sql: Sql, route: "/v1/agents" | "/v1/hosts", limit: number | null) {
  return sql.begin("isolation level repeatable read read only", async (tx) => {
    await tx`SET LOCAL search_path = pg_catalog`;
    await requireSnapshotBinding(tx);
    if (route === "/v1/agents") {
      const rows = await tx<Parameters<typeof agentFromRow>[0][]>`
        SELECT ${tx.unsafe(agentColumns)} FROM ostrom.agent ORDER BY id COLLATE "C" LIMIT ${limit}::bigint`;
      return rows.map(agentFromRow);
    }
    const hosts = await tx<HostRow[]>`
      SELECT ${tx.unsafe(t3HostColumns)} FROM ostrom.t3_host_state ORDER BY host_id COLLATE "C" LIMIT ${limit}::bigint`;
    return hosts.map((row) => {
      const consecutiveFailures = Number(row.consecutiveFailures);
      if (!Number.isSafeInteger(consecutiveFailures)) throw new Error("Invalid PostgreSQL host failure count");
      return { ...row, consecutiveFailures, partialCoverage: Number(row.partialCoverage) === 1 };
    });
  });
}

const lanePath = /^\/v1\/lanes\/([^/?#]+)$/;

export function isRegistryRead(route: string) {
  return route === "/v1/runs" || route === "/v1/goals" || lanePath.test(route);
}

async function findLane(tx: TransactionSql, slug: string) {
  pathIdentifier(slug, "lane slug");
  const [row] = await tx<LaneRow[]>`SELECT ${tx.unsafe(laneColumns)} FROM ostrom.lane WHERE slug = ${slug}`;
  if (!row) throw new PlatformNotFoundError(`lane ${slug} not found`);
  return decodeLane(row);
}

function evaluateGoalMetricSource(
  goal: ReturnType<typeof goalFromRow>,
  uptime?: { value: number | null; observedAt: string | null },
): GoalMetricInput {
  const source = goal.metricSource;
  if (!source || (source.length > 0 && source === source.trim() && !/[:\p{Cc}\p{Zl}\p{Zp}]/u.test(source))) {
    return { metricInputStatus: "unconfigured", measuredMetric: null };
  }
  const measured = (value: number | null, observedAt: string | null, reason: string): GoalMetricInput => ({
    metricInputStatus: value === null ? "unavailable" : "observed",
    ...(value === null ? { metricInputReason: reason } : {}),
    measuredMetric: { source, value, observedAt },
  });
  if (source === "ostrom:uptime_24h") {
    return measured(uptime?.value ?? null, uptime?.observedAt ?? null, "No uptime measurement for the last 24 hours");
  }
  if (/^github:merged_prs:.+$/.test(source)) {
    return measured(null, null, "PostgreSQL service does not yet read GitHub merge metrics");
  }
  if (/^adoption:npm_7d:.+$/.test(source)) {
    return measured(null, null, "PostgreSQL service does not yet read adoption snapshots");
  }
  return { metricInputStatus: "unavailable", metricInputReason: "Unsupported metric source", measuredMetric: null };
}

export async function readLaneGoal(
  sql: Sql,
  slug: string,
  availability?: () => Promise<{ window24h: { uptimePct: number | null }; latest: { ts: string } | null }>,
) {
  const goal = await sql.begin("isolation level repeatable read read only", async (tx) => {
    await tx`SET LOCAL search_path = pg_catalog`;
    await requireSnapshotBinding(tx);
    const lane = await findLane(tx, slug);
    type GoalRow = Parameters<typeof goalFromRow>[0];
    const [row] = await tx<GoalRow[]>`
      SELECT ${tx.unsafe(goalColumns)} FROM ostrom.goal WHERE lane_id = ${lane.id}
      ORDER BY (completed_at IS NOT NULL), week_start COLLATE "C" DESC, updated_at COLLATE "C" DESC,
        id COLLATE "C" DESC LIMIT 1`;
    return row ? goalFromRow(row) : null;
  });
  if (goal === null) return null;
  const sample = goal.metricSource === "ostrom:uptime_24h" && availability ? await availability() : undefined;
  return { ...goal, ...evaluateGoalMetricSource(goal, sample && {
    value: sample.window24h.uptimePct, observedAt: sample.latest?.ts ?? null,
  }) };
}

function readRegistry(sql: Sql, route: string, query: URLSearchParams) {
  return sql.begin("isolation level repeatable read read only", async (tx) => {
    await tx`SET LOCAL search_path = pg_catalog`;
    await requireSnapshotBinding(tx);
    const encoded = lanePath.exec(route)?.[1];
    type GoalRow = Parameters<typeof goalFromRow>[0];
    if (encoded !== undefined) {
      const lane = await findLane(tx, decodeRouteParam(encoded));
      const [goal] = await tx<GoalRow[]>`
        SELECT ${tx.unsafe(goalColumns)} FROM ostrom.goal WHERE lane_id = ${lane.id}
        ORDER BY (completed_at IS NOT NULL), week_start COLLATE "C" DESC, updated_at COLLATE "C" DESC,
          id COLLATE "C" DESC LIMIT 1`;
      return { ...lane, goal: goal ? goalFromRow(goal) : null };
    }
    const active = query.get("active");
    if (route === "/v1/runs" && active !== null && active !== "true" && active !== "false") {
      throw new PlatformValidationError("active must be true or false");
    }
    const slug = query.get("lane");
    const lane = slug === null ? null : await findLane(tx, slug);
    if (route === "/v1/goals") {
      const goals = await tx<GoalRow[]>`
        SELECT ${tx.unsafe(goalColumns)} FROM ostrom.goal
        ${lane ? tx`WHERE lane_id = ${lane.id}` : tx``}
        ORDER BY week_start COLLATE "C" DESC, (completed_at IS NOT NULL), updated_at COLLATE "C" DESC, id COLLATE "C" DESC`;
      return goals.map(goalFromRow);
    }
    const limit = readLimit(query, "limit must be an integer from 1 to 200");
    const resolvedLane = resolvedRunLaneSql("ostrom");
    // SQLite orders the unfiltered registry by ID, and filtered or limited pages by recency.
    const byTime = active !== null || lane !== null || limit !== null;
    const rows = await tx<Parameters<typeof postgresRunFromRow>[0][]>`
      SELECT ${tx.unsafe(runColumns("r.", resolvedLane))}
      FROM ostrom.run r LEFT JOIN ostrom.agent a ON a.id = r.agent_id WHERE true
      ${active === null ? tx`` : tx`AND (r.status IN (${tx.unsafe(liveRunStatuses)}) AND r.completed_at IS NULL) = ${active === "true"}`}
      ${lane ? tx`AND ${tx.unsafe(resolvedLane)} = ${lane.id}` : tx``}
      ORDER BY ${byTime ? tx`coalesce(r.started_at, r.completed_at, r.updated_at) COLLATE "C" DESC,` : tx``}
        r.id COLLATE "C" LIMIT ${limit}::bigint`;
    return rows.map(postgresRunFromRow);
  });
}

export async function readOperationalRoute(sql: Sql, route: string, query: URLSearchParams): Promise<unknown> {
  if (isRegistryRead(route)) return readRegistry(sql, route, query);
  if (route === "/v1/hosts" || route === "/v1/agents") {
    return readInventory(sql, route, readLimit(query, "limit must be an integer from 1 to 200"));
  }
  if (route === "/v1/lanes") return readLanes(sql, readLimit(query, "limit must be an integer from 1 to 200"));
  if (route === "/v1/checkpoints") {
    const id = query.get("id");
    return id === null ? readCheckpoints(sql, query) : readCheckpoint(sql, id, query.get("lane"));
  }
  throw new PlatformApiError(404, "route not found");
}

export function readLaneActivity(sql: Sql, options: LaneCheckinRequest) {
  return sql.begin("isolation level repeatable read read only", async (tx) => {
    await tx`SET LOCAL search_path = pg_catalog`;
    await requireSnapshotBinding(tx);
    const lanes = await readLanes(tx, null);
    const owners = await tx<{ id: string; last_seen_at: string | null }[]>`
      SELECT id, last_seen_at FROM ostrom.agent WHERE id IN (SELECT owner_agent_id FROM ostrom.lane)`;
    const goals = await tx<(NonNullable<LaneCheckinEntry["goal"]> & { laneId: string; updatedAt: string })[]>`
      SELECT DISTINCT ON (lane_id) lane_id AS "laneId", id, statement, metric_name AS "metricName",
        metric_current AS "metricCurrent", metric_target AS "metricTarget", metric_unit AS "metricUnit",
        week_start AS "weekStart", completed_at AS "completedAt", updated_at AS "updatedAt"
      FROM ostrom.goal ORDER BY lane_id, (completed_at IS NOT NULL), week_start COLLATE "C" DESC,
        updated_at COLLATE "C" DESC, id COLLATE "C" DESC`;
    const checkpoints = await tx<(NonNullable<LaneCheckinEntry["latestCheckpoint"]> & { laneId: string })[]>`
      SELECT DISTINCT ON (lane_id) lane_id AS "laneId", id, kind, summary, ref_id AS "refId", created_at AS "createdAt"
      FROM ostrom.lane_checkpoints ORDER BY lane_id, created_at COLLATE "C" DESC, id COLLATE "C" DESC`;
    const decisions = await tx<{ lane_id: string; pending: number }[]>`
      SELECT lane_id, count(*)::int AS pending FROM ostrom.decision_read
      WHERE authority = 'owner' AND status = 'pending' AND lane_id IS NOT NULL GROUP BY lane_id`;
    const alerts = await tx<{ lane_id: string; rule_code: string; detail_json: string }[]>`
      SELECT lane_id, rule_code, detail_json FROM ostrom.policy_event WHERE resolved_at IS NULL AND lane_id IS NOT NULL`;
    const open = alerts.filter(row => isOwnerPageAlert({ ruleCode: row.rule_code, detail: JSON.parse(row.detail_json) }));
    // A late session link updates settled rows without indicating new activity.
    const live = tx.unsafe(`r.status IN (${liveRunStatuses}) AND r.completed_at IS NULL`);
    const activity = await tx<{ id: string; latest: string | null; active: number }[]>`
      SELECT target.id, to_char(max((CASE WHEN ${live} THEN coalesce(r.started_at, r.updated_at)
        ELSE coalesce(r.completed_at, r.started_at) END)::timestamptz) AT TIME ZONE 'UTC',
        'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS latest, (count(*) FILTER (WHERE ${live}))::int AS active
      FROM ostrom.run r JOIN ostrom.agent a ON a.id = r.agent_id
      JOIN ostrom.lane target ON target.id = coalesce(r.lane_id, a.lane_id)
        OR (r.lane_id IS NULL AND target.owner_agent_id = a.id)
        OR target.id = ${tx.unsafe(resolvedRunLaneSql("ostrom"))}
      GROUP BY target.id`;
    return buildLaneCheckin(lanes, options, lane => {
      const runs = activity.find(row => row.id === lane.id);
      return {
        goal: goals.find(row => row.laneId === lane.id) ?? null,
        checkpoint: checkpoints.find(row => row.laneId === lane.id),
        lastSeenAt: owners.find(row => row.id === lane.ownerAgentId)?.last_seen_at ?? null,
        latestRunAt: runs?.latest ?? null,
        activeRuns: runs?.active ?? 0,
        pendingOwnerDecisions: decisions.find(row => row.lane_id === lane.id)?.pending ?? 0,
        openAlerts: open.filter(row => row.lane_id === lane.id).length,
      };
    });
  });
}
