# Private PostgreSQL API

The API and the [read-only deployment](fly-postgres-migration.md#private-fly-reader)
use the same image. Its default command remains the reader. The
[service configuration](../deploy/fly.service.toml) selects the separate
`scripts/serve-postgres-service.mjs` command. Use a dedicated private target
and a separate, isolated application database for write rehearsals.
Keep the existing reader, its credentials and client routes unchanged.

## Scope

The service requires Fly mode, one tenant ID, a private database connection
file and a token registry. Both files are mounted separately from the
reader's files. The process drops privileges before reading either file.
Use the same release digest verified in hosted CI. Set the app, region and
tenant explicitly, with no public services or IPs. Other apps on the same
Fly organization network can reach the 6PN listener. Require bearer
authentication and a matching tenant on every request.

- The four reader endpoints still support health, readiness, metrics and
  current state. Service readiness also checks for a writable database
  and privileges needed for service reads, row locks and writes. The hosted
  fixture grants a dedicated service login the reader role, SELECT on the
  import binding, inbox, counters, owner history, roster metadata, audit,
  decision outbox and pending waits, INSERT on checkpoints and write audit,
  and INSERT and UPDATE on the inbox and counters. Column-level UPDATE on
  `lane.updated_at` and `agent.updated_at` permits row locks.
- A tenant-matched read token can list lanes, read checkpoints, decisions,
  decision audits and open waits, and list messages. Personal inbox reads
  additionally require a lane binding.
- Checkpoint creation, message send and acknowledgement require a
  tenant-matched lane-write token bound to a lane. A host token plus a
  caller-supplied thread does not authorize a write. PostgreSQL holds
  the lane and owner locks through the audit and commit. Each successful
  write records the token ID, lane ID, derived owner thread and owner
  generation with assurance `lane-token`. This identifies the credential
  used. It does not prove the registered thread made the request. An owner
  change does not invalidate the token. Revoke and rotate it before transfer.
- An inbox retry uses its original client request ID. Reconcile an
  uncertain checkpoint response against checkpoint history before
  attempting another write. No delivery workers start with the API.

## Rehearsal

Use a fresh constrained schema from the verified import. Keep the database
owner separate from application roles. Check schema access and row security
for each role, including inherited grants. Use synthetic records first.
Verify 401 without a token, 403 for another tenant, rejection of unbound
writes and socket-only operations, 200 for readiness, a durable checkpoint
after restart, and exactly one queued message on a repeated request.
Check acknowledgement with the target identity. For a failed rehearsal,
stop the isolated instance and keep all clients on the original writer.

This API does not replace the operator socket, dashboard, connector or
OAuth service. Retain the original writer until all enabled operations,
session recovery and the [migration gates](fly-postgres-migration.md#migration-sequence)
have been verified. Never route only a subset of production writes to it.

## Collector during an automation hold

Run a single observation from an authorized collector host with
`node scripts/collect-postgres-t3.mjs --dsn-file PATH --hosts-config PATH --host ID --tokens-dir DIR`.
Use the configured host already bound in PostgreSQL. Its endpoint must
match the configuration and the remote environment must match the stored
identity. The collector reads active work, enrolled threads and pending
requests. It records host status and commits a successful observation in
one transaction. A refused or failed attempt exits nonzero and preserves
the previous successful observation time.

The HTTP service does not start this collector. Keep production collection
on the original host until the writer switch. A rehearsal must use a
disposable database and an isolated source.

## Snapshot identity

For an operator rehearsal, pass `--manifest PATH` to
`scripts/import-postgres-shadow.mjs` alongside `--snapshot` and `--dsn-file`.
Use the private format 2 manifest from the verified backup. The importer
checks the platform bytes before import and records the snapshot checksum.
The constrained schema import copies that checksum to
`ostrom.import_source.snapshot_sha256`. Compare it with the source manifest
and the independent backup record before cutover. Promotion requires that
binding for every schema. Service readiness and lane writes fail if the
binding is missing. Limit the service role to SELECT on the binding.
The checksum identifies the frozen backup only. It cannot establish the
position of a running writer or prove a live shadow window.

## OAuth and dashboard storage

For a disposable rehearsal, use one verified format 2 backup containing
the platform database, OAuth database and token registry. Compare the
manifest to the backup system's independent record. Verify all three files
together before importing. Use a fresh application schema for each attempt.
After promotion and before removing the shadow, run the following imports
with private connection files and the verified platform SHA-256.

```sh
node scripts/migrate-postgres-owner-log.mjs --owner-log \
  --verified-shadow-sha256 "$PLATFORM_SHA256" --dsn-file private/import.url
node scripts/import-postgres-oauth.mjs --snapshot restored/oauth.sqlite \
  --manifest backup/manifest.json --dsn-file private/import.url --runtime-role "$OAUTH_ROLE"
```

The dashboard role needs schema usage on `ostrom_owner_log`, SELECT,
INSERT and DELETE on its links table, and INSERT on its audit table.
The OAuth importer requires a separate unprivileged login with no role
memberships. Review inherited and default grants first. Keep the signing
key, backups and approval codes out of logs and the application role.
Use separate private files for each login.

- Pass `--oauth-dsn-file PATH` to both `daemon status-mcp` and
  `daemon status-mcp-approve`. Omit `--state-dir`. Keep the same origin
  for existing bearer sessions. Drain authorization flows before the
  final export. Unredeemed SQLite codes live in process memory and users
  will need to start those flows again. Check that an imported session
  survives a restart and that a revoked session stays revoked.
- Pass `--owner-log-dsn-file PATH` to `daemon dashboard`. Omit
  `--owner-log-db`. Require dashboard Access, one allowed owner email and
  a previously pinned owner subject. Run as an unprivileged user distinct
  from the agent session directory owner. Semon continues to store private
  text. Reconcile any privacy change recorded as attempted without a
  success by reading the current state in Semon before retrying.

These options select storage for the two processes. The status reader and
the remaining dashboard routes still use the platform socket. Keep all
production processes on the original writer until that dependency is
covered and the rollback drill includes both new schemas and the registry.
