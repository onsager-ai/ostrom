# Lane identity migration: Step 1 design

**Status:** Proposed for architecture gate review. This document specifies a contract; it does not authorize implementation before review.

## 1. Precondition check

Automatic lane reassignment from titles has been removed. Roster ownership changes require explicit roster writes; titles and display names are labels only and never determine identity or ownership. This is a precondition for Step 1.

## 2. Frozen `lane.slug` and active uniqueness

`lane.slug` is the canonical Lane ID, matching `^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$`. It is immutable after creation. `lane update` rejects a slug change with HTTP `400`; changing an ID means creating a new lane. The display `name` remains mutable.

Enforce active owner uniqueness with this SQLite partial unique index:

```sql
CREATE UNIQUE INDEX lane_active_owner_unique
ON lane(owner_env_id, owner_thread_id)
WHERE status = 'active'
  AND owner_env_id IS NOT NULL
  AND owner_thread_id IS NOT NULL;
```

An `(env, thread)` pair can therefore own at most one active lane. A sync client may reject a snapshot that violates this invariant.

## 3. Ownership moves, history, and OM-14 authorization

The sole ownership mutation path is:

```text
ostrom lane move <lane-id> --to t3:<host>/<env>/<thread> [--harness claude|codex|antigravity]
POST /v1/lanes/:slug/move
```

Register the route in `capabilities.ts` with `writeAudit: "audit_log"`. Standard `lane update` no longer changes owner host, environment, thread, or agent fields; such requests fail with HTTP `400` and direct callers to `lane move`.

Authorization for the move is:

| Lane being moved | Allowed caller |
| --- | --- |
| Ordinary lane (`slug` is neither `chief-of-staff` nor `coordinator`, and `role !== "chief_pm"`) | Verified caller matching the lane's current `(owner_env_id, owner_thread_id)`, or matching the active `chief-of-staff` lane's current pair resolved dynamically from Ostrom's `lane` table, or an owner-verified write. |
| Privileged authority lane (`chief-of-staff`, `coordinator`, or `role === "chief_pm"`) | Owner-verified write only: verified owner Cloudflare Access assertion on an owner route, or direct local operator CLI over the Unix socket. |

For privileged lanes, Chief of Staff tokens and peer-agent MCP callers receive HTTP `403` with code `owner_identity_required`.

Apply a move and its history in one transaction, using an additive schema migration:

1. Validate the target `t3:<host>/<env>/<thread>` value and optional harness.
2. Reject an active owner collision with HTTP `409 Conflict`.
3. Append the old owner to `lane_owner_history (id, lane_id, host, env_id, thread_id, moved_at, moved_by, generation)`. Store `moved_at` in UTC RFC 3339 form with `Z`.
4. Update `lane.owner_host`, `owner_env_id`, `owner_thread_id`, `owner_agent_id`, `owner_harness`, and `updated_at`.
5. Increment the monotonic integer `generation` and set UTC `as_of` in the single-row `roster_meta` table. Lane creation, status changes, and roster-field updates increment these values too.
6. Invalidate the in-memory serialized snapshot buffer.

If any step fails, none of the move, history, or metadata changes commit.

## 4. `GET /v1/roster/snapshot` contract

The endpoint returns the bounded `ostrom-roster/v1` roster. It contains no free text, goals, checkpoints, or agent records.

### Schema and field rules

| Field | Type and constraints |
| --- | --- |
| `schema` | Required string literal `"ostrom-roster/v1"`. |
| `generation` | Required integer `>= 1`, strictly monotonic. |
| `as_of` | Required RFC 3339 UTC string ending in `Z`; time when this generation last incremented. |
| `generated_at` | Required RFC 3339 UTC string ending in `Z`; time cached bytes for this generation were built. |
| `lanes` | Required array, sorted by `id` ascending. |
| `lanes[].id` | Required string matching `^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$`. |
| `lanes[].name` | Required display-label string, maximum 120 characters. |
| `lanes[].state` | Required enum `"active" \| "parked"`. Ostrom `active` maps to `active`; `paused` and `archived` map to `parked`. Sync clients enroll only `active` lanes. |
| `lanes[].role` | Required enum `"chief_pm" \| "coordinator" \| "lane" \| "observer"`. Add `"coordinator"` to `laneRoles`. |
| `lanes[].host` | Required `string \| null`; logical host ID, non-null for active owned lanes. |
| `lanes[].env` | Required `string \| null`; environment ID, non-null for active owned lanes. |
| `lanes[].thread` | Required `string \| null`; thread ID, non-null for active owned lanes. |
| `lanes[].harness` | Required `"claude" \| "codex" \| "antigravity" \| null`; null when unknown or parked. |
| `lanes[].previous_threads` | Required array of `{ env: string, thread: string, moved_at: string }`; `[]` when empty. Include only the rolling 30-day window, newest first, with a hard cap of 5 entries per lane. `moved_at` is RFC 3339 UTC ending in `Z`. |
| `lanes[].paths` | Required string array, at most 16 entries, each at most 256 characters. |
| `lanes[].repos` | Required string array, at most 16 entries, each at most 128 characters. |

Example:

```json
{
  "schema": "ostrom-roster/v1",
  "generation": 12,
  "as_of": "2026-12-08T09:00:00Z",
  "generated_at": "2026-12-08T09:00:00Z",
  "lanes": [
    {
      "id": "example-lane",
      "name": "Example lane",
      "state": "active",
      "role": "lane",
      "host": "example-host",
      "env": "example-env-1",
      "thread": "example-thread-1",
      "harness": "codex",
      "previous_threads": [],
      "paths": ["/work/example"],
      "repos": ["org/repo-a"]
    }
  ]
}
```

### History boundary

`/v1/roster/snapshot` does not return full `lane_owner_history`. A separate paged endpoint may expose it later if needed.

### Native session IDs

The roster carries T3 `thread` and `harness` only. Ostrom does not store ephemeral native Codex session IDs: these rotate locally on compaction or restart and belong to the local host harness or orchestrator under Ostrom's system boundary. Sync clients generate thread enrolments from `roster.json` and resolve local native session IDs on-host only if needed.

### Authentication, caching, and request limits

Use the same read authentication as other `/v1/*` reads: Unix socket, loopback HTTP Bearer token with `/v1/roster/snapshot` in the read-route allowlist, or verified Access read.

Return `ETag: "ostrom-roster-v1-<generation>"` and `Cache-Control: private, no-cache`. Serialize UTF-8 JSON bytes once per generation and serve the pre-serialized `Buffer` directly. While generation is unchanged, cache hits make zero database queries and zero per-lane allocations. Refresh the bytes when a 30-day `previous_threads` entry expires, even if no roster write increments generation. Return `304 Not Modified` when `If-None-Match` matches.

Recommended client timeout is `5s`; cache hits should be served in under `5 ms`.

### Memory and payload size budget

For about 20 lanes, expect approximately 7–9 KB uncompressed and 2.5 KB gzipped. At 20 lanes with all per-lane caps full (5 previous threads, 16 paths, 16 repositories), the payload ceiling remains under 40 KB.

On a cache miss, snapshot construction reads only `roster_meta`, `lane`, and `lane_owner_history`; on a cache hit, it touches zero tables. It is isolated from PR check tables, historical PR lists, agent/run history, and external spend feeds.

## 5. Local release identity

`ostrom version --json` is a zero-network local CLI command that reads the local checkout's Git metadata: `sha`, `shortSha`, `committedAt`, and a `dirty` boolean. It uses the same `build` shape as `ostrom status --json` and represents the whole checkout rather than a single-file hash. This command is independent of the roster schema and can ship in a separate PR.
