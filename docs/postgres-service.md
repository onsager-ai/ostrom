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
  import binding, inbox, counters, owner history, roster metadata, goals, audit,
  decision outbox and pending waits, INSERT and UPDATE on goals, INSERT on goal
  audit rows with SELECT on their IDs, INSERT and UPDATE on decision follow-up
  links with SELECT on their decision and goal IDs, INSERT on
  checkpoints, decisions, decision events and write audit, and INSERT and
  UPDATE on the inbox and counters. The service can update only
  `policy_event.resolved_at` for completion cleanup. Column-level UPDATE on
  `lane.updated_at` and `agent.updated_at` permits row locks.
- The default `ostrom status` command uses
  `GET /v1/health/summary?compact=true` with a tenant-matched read token.
  It reads only `host_id`, `connection_state` and `last_reconciled_at`
  from `ostrom.t3_host_state`. It reports
  totals across all hosts and at most 25 host records. The CI image reports
  the same commit as its revision label. Check that value against the approved
  release and verify the image digest separately.
  The optional `OSTROM_AVAILABILITY_FILE` provides the 24-hour uptime sample.
  Without samples, uptime is unknown. Spend availability requires a live
  monthly report from the configured Semon client (`OSTROM_SEMON_BASE_URL`
  and `OSTROM_SEMON_TOKEN_FILE`). There is no local spend history fallback.
  The service still denies `status --full` and the dashboard endpoint.
  Both reader profiles deny the compact route.
- The private service supports `GET /v1/hosts` and `GET /v1/agents` with the
  same tenant-bound read permission and optional 1–200 limit as lane lists.
  These operator responses include host URLs, error details and agent delegation.
  The service login needs SELECT on the host columns listed in
  [the hosted fixture](../scripts/postgres-service-grants.mjs) and the existing
  agent columns. Readiness checks both projections. Keep those host grants off
  the reader and shadow logins. Neither profile serves these routes.
- A tenant-matched read token can list lanes, read checkpoints, decisions,
  decision audits and open waits, and list messages. Personal inbox reads
  additionally require a lane binding. The service also returns the same
  private `GET /v1/roster/snapshot` bytes and generation ETag as the SQLite
  API. A matching `If-None-Match` returns 304 after authorization. The
  separate reader profile does not expose the roster snapshot.
- The service also supports `GET /v1/roster/peers` with the same ordering,
  counts, Markdown, `limit` and optional `includeDisplay` metadata as SQLite.
  The roster identifies configured owners. The service has no complete live
  T3 listing, so each peer reports `source.status` as `unknown` and
  `ownerListed` as `null`. Verify availability separately before contacting
  a peer. Both the reader and comparison profiles deny this route.
- The same read scope covers `GET /v1/lanes/checkin` and
  `GET /v1/lanes/nudges` on the application service. Both use a single
  database snapshot. Nudges only list candidates. Neither endpoint sends
  messages. Host alerts and thread context require the existing monitoring
  configuration. Without it, check-ins report an unconfigured alert source.
  When completed goals tie on both week and update time, PostgreSQL uses
  descending goal ID because the imported goals lack SQLite row numbers.
- The service supports `GET /v1/lanes/:slug` with the latest stored goal,
  `GET /v1/goals` with an optional lane filter and `GET /v1/runs` with
  lane, active and limit filters. These routes require a tenant-bound read
  token. The reader and shadow profiles deny them. Goal order uses descending
  ID to break ties on week, completion state and update time because PostgreSQL
  lacks SQLite row numbers. `GET /v1/lanes/:slug/goal` returns the latest goal
  plus the SQLite API's measured-input fields. Uptime uses the existing
  availability file reader. PostgreSQL does not yet expose `github_merged_pr`
  or `adoption_snapshot` to the service, so those sources report
  `metricInputStatus: unavailable`, a null measurement, and an explicit reason;
  they never use counts from another store. Unsupported sources also report
  unavailable. The reader and shadow profiles deny the goal endpoint. The
  separate dashboard detail endpoint remains unavailable.
- `POST /v1/decisions/self/create` creates a pending decision for the active
  registered owner of the token's bound lane. The service checks any supplied
  lane or thread against the locked owner record. The requester defaults to
  the owner thread and can also be the matching lane slug. Follow-up goals
  must belong to that lane. Duplicate IDs return 409. The decision, creation
  event, optional follow-up link and success audit commit together. The service
  records a separate failure audit after rollback when storage is available.
  The reader and shadow profiles deny this write.
- `POST /v1/lanes/:slug/goal/self` accepts `action: "set"` or
  `action: "complete"` for a token bound to that lane. The route derives the
  owner thread from the locked roster, checks supplied lane and thread fields,
  and serializes goal changes for the lane. Goal validation, active-week
  upsert, approval checks, follow-up links, completion policy cleanup, goal
  history and the success audit preserve SQLite behavior. The goal, history
  row and success audit commit together. The service rejects attempts to move a
  team approval's existing follow-up to another lane. Audit IDs beyond the
  JavaScript safe integer range are returned as decimal strings to preserve
  their exact values. Failed writes record a separate
  failure audit when storage is available. The reader and shadow profiles deny
  this write.
- Checkpoint creation, decision creation, message send and acknowledgement require a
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

## Verify restored service credentials offline

After verifying the encrypted archive and its independent receipt, compare
the restored HTTP registry with the separately retained, approved hosted
registry. Use private mode 0600 copies on the isolated recovery host.

```sh
node scripts/ostrom-state-manifest.mjs verify-registry --tenant TENANT \
  --approved-tokens-file APPROVED_PATH --tokens-file RESTORED_PATH
```

The service loader checks the files. The command requires one tenant,
matching token IDs, digests and scopes, and unchanged lane bindings for
writers. The current service supports read and lane-write only. An unbound
or host-only writer needs operator review. The check never assigns a lane,
edits tokens or prints registry contents. It does not establish current
lane ownership or prove the service accepts a request. Test authenticated
readiness and the restored client's expected access on the isolated service
before routing traffic.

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

## Rehearsing changes after a snapshot

The hosted current-state test uses a disposable SQLite writer and
`ostrom_shadow` on PostgreSQL. The test and the offline timing command call
[`installShadowCapture`](../scripts/postgres-shadow-changes.mjs). Only an explicit source
operator command installs capture outside a fixture. Neither migrations nor
service startup install it. Discard disposable fixtures after the run.

The test records the source schema and current-state revision. Installation
checks both again under the SQLite writer lock at the same observation time.
If they changed, the transaction rolls back before installing any triggers.
The revision covers the current projection. The verified backup manifest
still identifies the complete database.

The snapshot checksum identifies the starting bytes. Each subsequent
SQLite transaction records the old and new keys it touched across the nine
tables behind current state. The position includes an epoch, sequence and
random marker. Comparing the marker at the last applied sequence catches a
restored writer that reused sequence numbers on a different history.

For comparison, pass `--tracked` with `--manifest` to the importer. This
refuses an untracked backup before connecting to PostgreSQL. A partial
capture with only a journal or only a position also fails. A tracked snapshot
always uses the limited projection, even if the flag is omitted.

The initial copy and each sync use the same explicit columns for nine
application tables. Only live runs are copied. Completing a run removes it
on the next sync. Agent data contains only the ID, lane and parent reference.
Audit rows contain just the decision and audit IDs, action and retraction
link. Outbox rows carry only the audit ID and delivery status. The three
other tables hold the schema version, capture position and baseline checksum.
The change journal stays in SQLite.

Only effective decisions and their links, and the latest checkpoint per
active lane and kind, enter the comparison. A malformed expiry leaves a
redacted row so the reader can report the gap. Changes to a lane, checkpoint
or decision dependency refresh the affected set in the same transaction.
Sync also removes expired decisions when the journal is idle. A clock change
alone does not advance the capture sequence. Run sync before each comparison
and keep access private. Until sync succeeds, SQL readers can still see the
previous snapshot, including decisions that expired since the last sync.
The shadow cannot reproduce historical payloads for an earlier clock.
Keep it isolated from full imports and other workloads.

A tracked shadow has `shadow_baseline` and lacks the `import_source` required
for promotion. For recovery, use a fresh, verified, untracked backup in a
separate database. A frozen import stages the exact SQLite allocation
positions for both audit tables in `ostrom_shadow.sqlite_sequence`. These
metadata rows are excluded from the reported application row count.
Promotion preserves deleted audit positions, including empty tables, and
refuses missing counters. Inbox and outbox order still comes from source
rowids. Reimport older frozen snapshots before promoting audit data.

Each sync reads through the committed tip in one SQLite snapshot. It refuses
gaps, changed schemas or triggers, incompatible history, and batches over
4,096 changes or 4 MiB of keys and row data. It releases SQLite before
sending the rows. PostgreSQL replaces the affected keys and updates its
position together under a row lock. A failed transaction leaves the previous
position available for the next attempt.

The pruning command removes at most 4,096 journal entries per transaction after
verifying a committed PostgreSQL position. The entry at that position and
all later entries remain available. A fork cannot authorize pruning. To
stop capture the retirement command checks the installation epoch and schema, then
removes only the capture triggers and journal tables in one transaction.
All application writes survive, including changes still awaiting sync.
A subsequent migration needs a new consistent backup after capture ends.

If a restored shadow references a pruned marker, stop sync and pruning.
Take a new verified snapshot of the authoritative source, import it into
a fresh isolated shadow and start the comparison window again. Never
advance the restored position by hand. If a trigger is missing or altered,
stop the rehearsal and preserve the source and journal for operator review.
Normal retirement refuses a damaged installation. Review the actual schema
and the last known trigger definitions before authorizing any repair.

Installation, pruning and retirement each take an immediate SQLite writer
lock. Before enabling capture, measure lock time on a representative copy
against the writer's busy timeout and check for delayed acknowledgements.
Choose a pruning interval from the observed write rate and lock timings.
Prune only after successful sync, outside busy periods. A disposable
fixture does not establish that production can tolerate these locks.

On a permitted recovery host, set `TMPDIR` to private encrypted storage
with room for a full copy and WAL. Use a verified standalone platform backup
and the matching private format 2 manifest.

```sh
node scripts/rehearse-postgres-capture.mjs --snapshot PATH --manifest PATH
```

The command times installation and retirement on a disposable WAL copy.
Outside those locks it reports `replacementBytes` for current checkpoints,
decisions and links using the same row encoding as sync. Leave room below
`syncByteLimit` for changed keys and other rows. A rehearsal with no room
exits nonzero. A sync reporting `projection_too_large` cannot be fixed by
retrying the same snapshot. Stop and review the working set.
It checks the current-state revision at one instant and runs SQLite quick
check before discarding the copy. Keep the result private. Compare both
times with the platform's five-second busy timeout. Neither timing includes
live contention or proves pruning latency. This command never activates
capture on the supplied database. After a forced termination, check the
encrypted temporary directory for an abandoned `ostrom-capture-*` copy.
Confirm the rehearsal has stopped and the directory belongs to that run
before removing it.

## Operating capture on the SQLite writer

Keep SQLite authoritative throughout the comparison. First verify recovery
from an untracked backup, the rehearsal timings and size above, and the
exact writer release. Arrange a maintenance window to drain and close
all writer connections. Use the file owner on the source host, a private
WAL database in a trusted directory and fresh private paths for receipts.
Keep the receipts out of logs. Run each step separately and stop on error.

```sh
umask 077
node scripts/postgres-capture.mjs inspect --source PATH > INSPECTION_PATH
node scripts/postgres-capture.mjs install --source PATH --inspection INSPECTION_PATH
node scripts/postgres-capture.mjs status --source PATH
```

Inspect reads the source without migrating it. Install binds the inspection
to the same device and inode and rechecks the schema and projection under
the writer lock. Save the returned epoch. Before reopening writes, check
that status reports that epoch, sequence zero and the epoch as the initial
token. If the install result was lost, inspect the existing installation
with `status` before taking any further action. Never reinstall on restart.

Restart the pinned writer with the same job holds. Each `PlatformStore.open`
on a tracked database enables `recursive_triggers` so a row displaced by
`INSERT OR REPLACE` emits a deletion. Existing connections cannot pick up
this setting. Any additional writer must enable it on its own connection
before writing. Exclude unverified writers. Recheck `status` after restart.
It verifies the schema cookie, trigger definitions and marker at the tip.
Require the same epoch and cookie, a nondecreasing sequence and the same
token at equal sequence. Stop comparison on divergence. Status alone
cannot prove continuity with PostgreSQL.

Use the SQLite backup API to produce a fresh standalone tracked backup
with its matching format 2 manifest. Never copy a running database file.
Keep all other backup components on the recovery host. Import the platform
snapshot into the empty, isolated comparison target from a trusted host.

```sh
node scripts/import-postgres-shadow.mjs --tracked --snapshot SNAPSHOT_PATH \
  --manifest MANIFEST_PATH --dsn-file IMPORTER_PATH
```

After successful sync and comparison, prune during quiet periods. Use the
saved epoch, tracked manifest and a reader with SELECT on the position
and baseline. The command reads PostgreSQL before locking SQLite and
rejects a different baseline, epoch or marker. Retain the returned count.

```sh
node scripts/postgres-capture.mjs prune --source PATH --epoch EPOCH \
  --manifest MANIFEST_PATH --dsn-file SHADOW_READER_PATH
```

To end comparison, stop probes, sync and pruning. Save the last verified
position, drain writers and check `status` before retiring that epoch.

```sh
node scripts/postgres-capture.mjs retire --source PATH --epoch EPOCH
```

Require `retired: true` and a successful untracked `inspect` before
reopening the writer. Verify normal health and retain a new untracked
backup. Retirement leaves current application data in place. Never restore
the pre-capture backup over subsequent writes.

## Sync and compare the databases

For an already tracked source and its isolated import, run these one-shot
commands from the source host. Use separate private DSN files for the
shadow writer and the read-only comparison role. Neither needs access to
the application schema. Keep the source file private and its WAL alongside it.

```sh
node scripts/postgres-shadow-probe.mjs sync --source PATH --dsn-file SHADOW_WRITER_PATH
node scripts/postgres-shadow-probe.mjs probe --source PATH --dsn-file SHADOW_READER_PATH
```

Run `probe` immediately after `sync`. Choose the sync interval to bound how
long the prior snapshot remains readable. Use a comparison time at or after
the latest import or sync. Both commands open SQLite read-only. Only `sync` writes to PostgreSQL.
The probe pins each position and its rows in the same database transaction
and compares the full projections at one observation time. It retries once
only if PostgreSQL trails a verified source history. A separate sync must
catch up for that retry to succeed. A mismatch at equal positions fails
immediately. Keep the private JSON results, including both attempts, with
the release digest. Check the baseline against the verified manifest and
restart the window after a reimport. Exit 3 means lag persisted across both
attempts. Exit 2 indicates a usage error. Exit 1 covers drift, a changed
baseline or a failed operation. Check the fixed `reason` field on stdout
for completed comparisons or stderr for operational failures. A fork
(`divergent`) requires a fresh import. No nonzero exit establishes parity.
These database checks do not measure the HTTP service or prove authorization.

Equal positions still require a full content comparison. In particular,
SQLite can omit the delete trigger for a secondary unique-key replacement
when recursive triggers are disabled. The test demonstrates that mismatch.
Before live use, verify every writer's replacement behavior, review capture
overhead and retention, and rehearse installation, restart and rollback.
The disposable test does not establish live parity or authorize a cutover.

## Compare the private HTTP response

The application service reads the constrained `ostrom` schema. Sync advances
only `ostrom_shadow`. For the live read comparison, run the same image with
the explicit shadow command on an isolated private target. Use the reader
file mounts with a dedicated tenant-bound read registry and a read-only
connection limited to the nine projection inputs, platform schema version,
shadow position and baseline. Keep normal clients on the original service.

```sh
node scripts/serve-postgres-shadow.mjs --http-listen fly-local-6pn:8080 \
  --dsn-file /run/ostrom/reader.url --http-tokens-file /run/ostrom/reader-tokens.json
```

Only authenticated health and current-state reads are available. The latter
uses the hosted HTTP handler and shared current-state projection. The
tracked schema reconstructs the decision view from its source tables.
The private `X-Ostrom-Shadow-Position` header describes the same PostgreSQL
transaction as the body. Keep this header and response out of logs.

After sync, run one comparison on the approved source host. Use the trusted
format 2 manifest for the tracked import, a separate private client token
file and a verified private HTTPS endpoint or operator-controlled loopback
proxy. This probe needs no database credentials for PostgreSQL.

```sh
node scripts/postgres-shadow-probe.mjs probe-http --source PATH \
  --api-url URL --token-file PATH --manifest PATH
```

Record each result with the exact image and endpoint identity. The probe
checks the baseline, source history, position, timestamp, revision and
full JSON response. It reports HTTP latency separately from total time.
`not_shadow` means the response lacked the position header. Check the
endpoint, service profile and proxy before investigating database drift.
Only a verified lag gets one immediate retry. Count neither a failed read
nor a database-only check as a matching HTTP pair. Retain failures when
evaluating the window. A matching shadow does not prove the constrained
import, other client routes, write permissions or recovery. Verify those
separately before switching traffic.

## OAuth and dashboard storage

For a disposable rehearsal, use one verified format 2 backup containing
the platform database, OAuth database and token registry. Compare the
manifest to the backup system's independent record. Verify all three files
together before importing. Use a fresh application schema for each attempt.
After promotion and before removing the shadow, run the following imports
with private connection files and the verified platform SHA-256.

```sh
node scripts/migrate-postgres-owner-log.mjs --owner-log \
  --verified-shadow-sha256 "$PLATFORM_SHA256" --dsn-file private/import.url \
  --runtime-role "$DASHBOARD_ROLE"
node scripts/import-postgres-oauth.mjs --snapshot restored/oauth.sqlite \
  --manifest backup/manifest.json --dsn-file private/import.url --runtime-role "$OAUTH_ROLE"
```

The importers require distinct unprivileged logins with no role memberships
in either direction. Neither runtime owns the tables. The dashboard receives
schema usage, SELECT, INSERT and DELETE on links, and INSERT alone on the
audit. Deleting a decision removes its links and retains prior audit events.
Review default grants and use separate private files for each login.

The OAuth signing key is readable in the database by its runtime, the table
owner and privileged database administrators. It is also in database backups.
Keep it out of logs and the API role. Encrypt backups and restrict decryption
to recovery operators. Rotating the key invalidates signed client IDs. It
does not revoke existing bearer tokens. If exposed, fence issuance, replace
the key, invalidate approvals, pending codes and bearer sessions, then require
client registration and authorization again.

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

## OAuth rollback after PostgreSQL writes

Once PostgreSQL accepts writes, retire the pre-import SQLite OAuth database.
Remove it from service startup and fallback configuration. Never restart
against that file. It can revive revoked sessions and lose newly issued ones.

Before export, block new requests to both Status MCP listeners, including
`/oauth/revoke`, and stop approval issuance on both hosts. Disable automatic
restarts. Drain in-flight requests and let outstanding authorization codes
expire. Keep all writers fenced through the handover. The exporter cannot
stop other processes from changing sessions after it takes its snapshot.

In the isolated rehearsal, deny database writes to the OAuth runtime role
and verify that an already connected client can neither revoke a synthetic
session nor mint an approval. Record both denials and confirm the final
acknowledged revocation and approval are reflected in the restored copy.
Stop if any write succeeds after the fence.

Use a new empty directory owned by the recovery user with mode `0700`.
Run the export against the last authoritative PostgreSQL state with a private
connection that can read the OAuth schema.

```sh
node scripts/export-postgres-oauth.mjs --dsn-file private/oauth-recovery.url --state-dir recovery/status
```

The exporter reads the signing key, current approval and token hashes from
one repeatable-read transaction. It refuses active codes or an existing
destination, checks SQLite integrity and publishes `oauth.sqlite` with mode
`0600`. Verify its owner and mode before opening it. Confirm that
a new session works, a revoked session fails, and the original registered
client is recognized on an isolated copy. Keep the origin unchanged.
Only after the platform and owner-log rollback is also verified through
the last acknowledged write may the operator select the recovered directory
with `--state-dir` on both status commands and resume one writer.
