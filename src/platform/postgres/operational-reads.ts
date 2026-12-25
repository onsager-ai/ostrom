import type { Sql, TransactionSql } from "postgres";

import { PlatformApiError, rosterSnapshotStatus } from "../api.ts";
import { checkpointEvidenceFields, checkpointPr } from "../checkpoint-validation.ts";
import { PlatformNotFoundError, PlatformValidationError } from "../errors.ts";
import {
  buildRosterPeers, buildRosterSnapshot, checkpointColumns, checkpointFromRow, isoTimestamp, laneColumns, laneFromRow,
  pathIdentifier, rosterSnapshotEtag,
} from "../store.ts";
import { checkpointKinds } from "../types.ts";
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

export async function readOperationalRoute(sql: Sql, route: string, query: URLSearchParams): Promise<unknown> {
  if (route === "/v1/lanes") return readLanes(sql, readLimit(query, "limit must be an integer from 1 to 200"));
  if (route === "/v1/checkpoints") {
    const id = query.get("id");
    return id === null ? readCheckpoints(sql, query) : readCheckpoint(sql, id, query.get("lane"));
  }
  throw new PlatformApiError(404, "route not found");
}
