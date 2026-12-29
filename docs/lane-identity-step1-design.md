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
| Ordinary lane (its slug is neither `chief-of-staff` nor `coordinator`, and its role is neither `chief_pm` nor `coordinator`) | Verified caller matching the lane's current `(owner_env_id, owner_thread_id)` over the Unix socket or CLI path, matching the active `chief-of-staff` lane's current pair resolved dynamically from Ostrom's `lane` table, or an owner-verified write on an owner route. |
| Privileged authority lane (`role` is `chief_pm` or `coordinator`, or `slug` is `chief-of-staff` or `coordinator`) | Only a verified owner Cloudflare Access assertion on an owner route. |

The privileged definition is exact and applies consistently to lane moves, status changes (pause, archive, and reactivate), and lane creation. Creating a lane with a privileged role or slug, or moving or changing the status of a privileged lane, requires a verified owner Cloudflare Access assertion on an owner route. Direct Unix-socket and local CLI requests, loopback HTTP Bearer-token requests, and peer-agent MCP requests receive HTTP `403` with code `owner_identity_required` for these operations. On shared-UID hosts, agents share the Unix user and can access its socket, so socket access does not verify owner identity. Revisit socket or CLI writes for privileged lanes only after dedicated Unix-user isolation and a separate architecture gate review. Ordinary-lane moves remain available over the socket/CLI path when the verified caller matches the lane's current owner or the active `chief-of-staff` lane.

Apply a move and its history in one transaction, using an additive schema migration:

1. Validate the target `t3:<host>/<env>/<thread>` value and optional harness.
2. Reject an active owner collision with HTTP `409 Conflict`.
3. Append the old owner to `lane_owner_history (id, lane_id, host, env_id, thread_id, moved_at, moved_by, generation)`. Store `moved_at` in UTC RFC 3339 form with `Z`.
4. Update `lane.owner_host`, `owner_env_id`, `owner_thread_id`, `owner_agent_id`, `owner_harness`, and `updated_at`.
5. Increment the monotonic integer `generation` and set UTC `as_of` in the single-row `roster_meta` table. Lane creation, status changes, and roster-field updates increment these values too. Creation of a privileged lane and status changes to a privileged lane use the owner-verified-only rule above.
6. Invalidate the in-memory serialized snapshot buffer.

If any step fails, none of the move, history, or metadata changes commit.

## 4. `GET /v1/roster/snapshot` contract

The endpoint returns the bounded `ostrom-roster/v1` roster. It contains no free text, goals, checkpoints, or agent records.

### Schema and field rules

| Field | Type and constraints |
| --- | --- |
| `schema` | Required string literal `"ostrom-roster/v1"`. |
| `generation` | Required integer `>= 1`, strictly monotonic. |
| `as_of` | Required RFC 3339 UTC string ending in `Z`; time of the last roster write. Schema 62 preserves that timestamp when it advances the generation solely to invalidate cached v1 bytes for existing memory lanes. |
| `generated_at` | Required RFC 3339 UTC string ending in `Z`; snapshot timestamp for this generation, equal to `as_of`. |
| `lanes` | Required array, sorted by `id` ascending. |
| `lanes[].id` | Required string matching `^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$`. |
| `lanes[].name` | Required display-label string, maximum 120 characters. |
| `lanes[].state` | Required enum `"active" \| "parked"`. Ostrom `active` maps to `active`; `paused` and `archived` map to `parked`. Sync clients enroll only `active` lanes. |
| `lanes[].role` | Required enum `"chief_pm" \| "coordinator" \| "lane" \| "observer"`. Ostrom exports `memory` and `perception` as `lane` here. The lane API retains their stored roles. |
| `lanes[].host` | Required `string \| null`; logical host ID, non-null for active owned lanes. |
| `lanes[].env` | Required `string \| null`; environment ID, non-null for active owned lanes. |
| `lanes[].thread` | Required `string \| null`; thread ID, non-null for active owned lanes. |
| `lanes[].harness` | Required `"claude" \| "codex" \| "antigravity" \| null`; null when unknown or parked. |
| `lanes[].previous_threads` | Required array of `{ env: string, thread: string, moved_at: string }`; `[]` when empty. Emit newest-first, with a hard cap of 5 entries per lane. `moved_at` is RFC 3339 UTC ending in `Z`. The consumer enforces the 30-day window by comparing `moved_at` against its local clock; the server does not filter or expire entries by wall-clock time. |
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

Return `ETag: "ostrom-roster-v1-<generation>"` and `Cache-Control: private, no-cache`. Serialize UTF-8 JSON bytes once per generation and serve the pre-serialized `Buffer` directly. Snapshot bytes change only on a roster write, so the generation ETag is exact, with no expiry timer or hash suffix; every host at generation `N` holds byte-identical content. While generation is unchanged, cache hits make zero database queries and zero per-lane allocations. Consumers enforce the 30-day `previous_threads` window using their local clocks. Return `304 Not Modified` when `If-None-Match` matches.

Recommended client timeout is `5s`; cache hits should be served in under `5 ms`.

### CLI transport

Sync clients use `ostrom roster snapshot [--if-none-match <etag>]`, which reuses Ostrom's existing host socket or remote routing and authentication, without separate client credentials. The request timeout is `5s`, and the response body has a hard maximum of `40 KB` (`40,960` bytes).

On HTTP `200`, write the exact response body bytes to `stdout`, unchanged and without an envelope or JSON re-serialization, then exit `0`. On HTTP `304`, write nothing to `stdout` and exit `3`. Usage or argument errors write a one-line error to `stderr`, nothing to `stdout`, and exit `2`. Any other error, including an HTTP error, timeout, transport error, or oversized response body, writes a one-line error to `stderr`, nothing to `stdout`, and exits `1`.

The CLI need not write the ETag to `stdout`. Given its last accepted `generation`, the caller derives `--if-none-match` as `"ostrom-roster-v1-<generation>"`, matching the server's strong ETag.

### Memory and payload size budget

For about 20 lanes, expect approximately 7–9 KB uncompressed and 2.5 KB gzipped. At 20 lanes with all per-lane caps full (5 previous threads, 16 paths, 16 repositories), the payload ceiling remains under 40 KB.

On a cache miss, snapshot construction reads only `roster_meta`, `lane`, and `lane_owner_history`; on a cache hit, it touches zero tables. It is isolated from PR check tables, historical PR lists, agent/run history, and external spend feeds.

## 5. Local release identity

`ostrom version --json` is a zero-network local CLI command that reads the local checkout's Git metadata: `sha`, `shortSha`, `committedAt`, and a `dirty` boolean. It uses the same `build` shape as `ostrom status --json` and represents the whole checkout rather than a single-file hash. This command is independent of the roster schema and can ship in a separate PR.
