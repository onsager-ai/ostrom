# Fly + PostgreSQL migration plan

This plan moves the internal Ostrom control plane from the current SQLite host to
one private Fly Machine backed by Managed PostgreSQL. It does not make the
service public. The original host stays available for rollback.

## Current release boundary

The application currently opens `PlatformStore` with Node's `node:sqlite`
`DatabaseSync`. Migrations use SQLite `PRAGMA`, `BEGIN IMMEDIATE`, JSON checks,
views and triggers. The existing promotion scripts back up a SQLite file and
restart systemd units. `OSTROM_DEPLOYMENT_MODE=fly` is now an explicit hosted
mode for HTTP authorization. It requires `OSTROM_TENANT_ID`, and every HTTP
token used in that mode must carry the same `tenant` binding. The flag does
not select a database. The running application still uses SQLite.

The hosted readiness endpoints are:

- `GET /v1/health` for process liveness. It does not claim database readiness.
- `GET /v1/ready` for schema readability and the active-run, pending-decision,
  and open-alert counters. A storage failure returns `503`.
- `GET /v1/metrics` for the small Prometheus text projection of those counters
  and the applied schema version.

These endpoints are bearer-token protected when served over HTTP. The Fly
Machine must bind only to its private address and the Managed PostgreSQL
endpoint must not be public.

## Online copy for a restore drill

The promotion backup copies only the platform database. A restore drill also
needs the OAuth database and token registry from the same observation period.
The Linux Python module `scripts/online_drill.py` supplies a copy primitive for
this drill. It has no production launcher. Its output is unsuitable for
rollback, live comparison, import or write cutover.

`copy_for_drill(platform, oauth, registry, output, observe, check_conditions)`
accepts absolute paths to read-only mounts and an empty private scratch
directory. Run unprivileged in isolation with no writable alias to the source.
The synthetic CI fixture alone has a separate writable view to simulate other
processes. The platform needs an existing WAL and shared-memory file. OAuth
must use DELETE mode. The worker reads the registry once and compares its
bytes and identity at subsequent boundaries. It checks OAuth for changes
on a single connection over a 62-second quiet interval and both copies.
This detects intervening commits but cannot prove continuity of in-flight
authorization codes or provide a transaction spanning all three stores.

Supply a deterministic, spawn-compatible `observe(db)` that reads the approved
queue, roster and checkpoint baseline without ending the transaction. It runs
again on the detached copy. The parent calls `check_conditions(phase)` throughout.
The phases are `startup`, `quiet`, `copies`, `platform`, `released`, `oauth`,
`closed`, `verified` and `exit`. The first successful `startup` check authorizes
initial reads, including OAuth observations, registry reads and inspection
of the platform journal mode. Establish continuous monitoring before that
check. The `platform` check must succeed before the worker begins the pinned
transaction. The `oauth` check must succeed before it copies the OAuth database.
Raise an exception to deny either operation. A return value is ignored.
The parent keeps checking while waiting for process exit. The final `exit`
call must drain outstanding events and confirm the observer is healthy.
Every call must return promptly and raise on pressure, release drift, a source path
event or loss of event coverage. Provide independent process supervision,
private memory-backed scratch, and operator cancellation outside this module.
The module rejects a platform read over five seconds, WAL growth over 32 MiB
during the read, an OAuth copy over one second or a total run over 90 seconds.

The disposable child arms its own Linux timer for each deadline and requests
termination on parent death. These signals cannot interrupt all kernel waits.
Run the parent on its main thread and independently verify worker exit.

A successful return includes `asOf` (UTC milliseconds) and `pinStart` and
`pinEnd` samples bracketing the first schema read. Keep each sample's
`utcNs` and `monotonicNs` integers in private provenance only. Only `asOf`
belongs in the existing receipt. On failure,
treat the entire scratch directory as unusable, confirm worker exit and
release of read locks, and discard the attempt. Never retry a single input.
After success, verify the manifest on the sealed copies, encrypt them, and
bind the independent receipt to the drill-only purpose before any handoff.
The drained snapshot below remains necessary for migration.

## Offline rehearsal

The GitHub-hosted `postgres-shadow` job exercises import, current-state parity
and restore verification on synthetic data with PostgreSQL 16. An offline
rehearsal tests one snapshot. It cannot establish live replication lag, write
safety or the ability to resume OAuth sessions.

Use private, standalone SQLite backups made during the same drained window.
Prepare the platform copy in rollback journal mode before hashing it. Never
remove a live database's WAL or journal to make it pass these checks. Use a
private directory and mode `0600` for the inputs, manifest and connection
files. Regenerate format 1 manifests from the original verified backup.

```sh
node scripts/ostrom-state-manifest.mjs create \
  --platform-db backup/platform.sqlite --oauth-db backup/oauth.sqlite \
  --tokens-file backup/tokens.json --output backup/manifest.json
```

After restoring to a separate directory, check the restored files against the
trusted manifest. Format 2 identifies files by role and stores no source paths.
It checks both SQLite files and compares the platform schema version and all
three file sizes and checksums. Stop on any nonzero exit.

```sh
node scripts/ostrom-state-manifest.mjs verify \
  --platform-db restored/platform.sqlite --oauth-db restored/oauth.sqlite \
  --tokens-file restored/tokens.json --manifest backup/manifest.json
```

Use a fresh, isolated PostgreSQL database. Each connection file holds one
PostgreSQL URL. The import role needs permission to create a schema. Use a
read-only role with schema usage and table select permissions for comparison.
Pass a single UTC instant for both sides of the comparison.

```sh
node scripts/import-postgres-shadow.mjs \
  --snapshot restored/platform.sqlite --manifest backup/manifest.json --dsn-file private/import.url
node scripts/postgres-current-state.mjs \
  --snapshot restored/platform.sqlite --dsn-file private/reader.url \
  --as-of 2026-12-22T00:00:00.000Z
```

The importer checks SQLite integrity, foreign keys and migration history. It
creates `ostrom_shadow` in one transaction, verifies row counts and content
digests, and refuses to replace an existing schema. This copy contains data
tables only. It lacks the constraints, indexes and job claim logic needed for
production writes. OAuth and token files stay outside the shadow database.
The comparison must report `ok`, `revisionEqual` and `contentEqual` as true.
An equal `asOf` controls expiry and freshness calculations. It cannot reconstruct
historical rows from a changed source.

## Inbox write rehearsal

The first write path to verify is the lane inbox. Two workers could otherwise
claim the same message, or a delayed response from an expired lease could
overwrite the next worker's result. A successful read comparison cannot
detect either failure.

The hosted job uses a disposable database. It imports a drained snapshot into
`ostrom_shadow` and exercises the inbox in a separate `ostrom` schema. The
source SQLite file, HTTP routes and running router remain independent of this
exercise. Do not start a delivery worker on the imported data.

For messages created at the same instant, SQLite uses its implicit row ID to
determine delivery order. Message IDs are random. Sorting by message ID could
reverse two requests, so the import preserves the original row ID in
`inbox_order` and lets PostgreSQL allocate subsequent values. This value is
internal to the database and does not change the message API.

Before connecting a dispatcher, verify the following with synthetic messages.

- Two submissions with the same sender and request ID create one message.
  A conflicting payload fails even after the original body is pruned.
- Competing workers claim distinct eligible messages. Pauses, rate limits,
  lease expiry and the attempt limit still apply.
- An old worker cannot release a newer lease. Once a queued receipt is stored,
  restarting the worker cannot make the message eligible again. Only the
  target lane may acknowledge it.

A queued receipt records transport acceptance. Acknowledgement records the
recipient's action. If the transport accepted a request but the worker died
before persisting the receipt, the database alone cannot prove delivery.
Reconcile that case using the original transport request ID before enabling
retries. Keep ambiguous deliveries on hold.

## Decision write and delivery rehearsal

An approved decision can be lost if the process commits the answer and exits
before scheduling its delivery. The PostgreSQL rehearsal commits the answer,
event, audit record and outbox entry together. Two confirmations of the same
decision must produce only one resolution. A rollback must leave the challenge
usable until it expires.

Use a fresh disposable database for the combined rehearsal. After importing
the snapshot into `ostrom_shadow`, call `migratePostgresDecisions` instead of
running the inbox migration first. It loads all 16 roster, inbox and decision
tables in one transaction. Older shadow imports lack the SQLite row IDs needed
to preserve outbox order. Reimport the verified snapshot into a fresh database
with the current importer. A retraction waits for its original notification to
reach a terminal delivery state.

The hosted job exercises one delivery step at a time using synthetic data.
After a restart, the same request must reuse its inbox message. Only a stored
transport receipt and queue timestamp confirm delivery. An acknowledgement
alone cannot confirm it. Leave legacy deliveries untouched and keep the live
dispatcher disconnected. This exercise does not establish transport recovery
or authorize processing imported requests.

## Current state from the application tables

By default the comparison CLI reads `ostrom_shadow`. It can pass even when a table is
missing from the application schema. For the full current-state rehearsal,
run the following command after the shadow comparison passes in the fresh
disposable database. Use the import role, then switch back to the reader.

```sh
node scripts/migrate-postgres-inbox.mjs --current-state --dsn-file private/import.url
```

The command requires a manifest-bound shadow and refuses to replace an
existing application schema. It preserves the checksum in `ostrom.import_source`. One transaction
loads 25 tables, including the operator, capability and goal audit logs,
T3 state and source migration history in `platform_schema_version`. Rebuild
older rehearsal databases from a verified snapshot if they lack any of these
histories or the retained SQLite sequence positions. The reader
checks the imported version independently of the temporary shadow.

Before starting the v62 reader or service, upgrade existing application schemas
as the schema owner. For v60, first apply
[`006-memory-lane-role.sql`](../src/platform/postgres/006-memory-lane-role.sql)
to reach v61. From v61, apply
[`007-perception-lane-role.sql`](../src/platform/postgres/007-perception-lane-role.sql).
Each transaction widens the lane role check and records the corresponding
version. Fresh imports already include both roles and copy the v62 history
from the snapshot.

The hosted recovery test dumps the application schema with `pg_dump` and
restores it to a fresh database in the same disposable cluster. It compares
all 25 imported tables, the manifest binding and six sequence positions.
The restricted reader must return the same current state and readiness while
direct access to the capability and goal audit logs and the four T3 tables
remains denied. A restore to another cluster also requires recreating roles
and verifying access there.

Run the comparison again with the same snapshot and instant, using a reader
with access to the application schema.

```sh
node scripts/postgres-current-state.mjs --application \
  --snapshot restored/platform.sqlite --dsn-file private/reader.url \
  --as-of 2026-12-22T00:00:00.000Z
```

Require both `revisionEqual` and `contentEqual`. The hosted test removes its own
temporary shadow and repeats the read to catch accidental dependencies on
the import. The application reader must use only the `ostrom` schema.

The same transaction imports T3 host bindings, event cursors, pending and
resolved waits, and pull request watches. After restore, the collector must
find the same active owners and open work for each host and environment.
The rehearsal uses synthetic snapshots only. It never connects to T3, advances
a cursor, or resumes a watch.

A held snapshot records partial coverage. Its observation time must be newer
than the host's last reconciliation. Agent, run, wait and host updates commit
together. A missing thread in a partial listing cannot close work. Only an
explicit missing response can do that for an unobserved thread. A current run
outside the history window keeps its existing ID.

The write tests use synthetic observations. A delayed session link must
match the run's current identity. A checkpoint must come from the registered
lane owner. Recording a run does not start a job. HTTP traffic and scheduled
work stay on the existing service throughout this rehearsal.

## Run the isolated PostgreSQL reader

Use this process to check HTTP responses against the imported application
tables in a disposable database. The normal daemon opens SQLite and starts
background workers. This example binds to loopback. The reader opens no
operator socket and runs no jobs. Starting it leaves the existing daemon
and client routing unchanged.

Use a PostgreSQL role with USAGE on `ostrom` and SELECT on
`platform_schema_version`, `lane`, `agent`, `run`, `lane_checkpoints`,
`decision_read` and `policy_event`. Put its connection URL in a private
regular file with an explicit database name. Use a separate mode-`0600` HTTP token
registry with a `read` token bound to the same tenant as the reader.

```sh
OSTROM_DEPLOYMENT_MODE=fly OSTROM_TENANT_ID=example \
  node scripts/serve-postgres-reader.mjs \
  --dsn-file private/reader.url --http-listen 127.0.0.1:0 \
  --http-tokens-file private/reader-tokens.json
```

The process prints the bound `httpUrl`. Authenticate every request with the
reader token. Check `GET /v1/ready` before comparing `GET /v1/current-state`
at the same `asOf` instant as the source. Compare `GET /v1/metrics` with the
source counters. A successful `GET /v1/health` only proves the listener is
alive. Missing or incompatible migration history must give HTTP 503 on
all three database reads. Other routes and write methods are unavailable.
Stop the process with SIGTERM or SIGINT after the check.

## Private Fly reader

The reader runs separately from the writer. Keep the dashboard, clients,
OAuth, workers and all writes on the existing host. Start with a synthetic
import and the restricted database role described above. Never point the
reader at the importer's account.

The image uses [Fly private networking](https://docs.fly.io/networking/private-networking/).
It resolves `fly-local-6pn` at boot and listens on that Machine's private
IPv6 address on port 8080. The configuration declares no public service.
Fleet must verify the target is a dedicated private app with no public IPs,
no other workloads and no path from untrusted clients. Check the app and
database region and record any previous image digest and configuration.

Use the [Fly file mounts](https://docs.fly.io/reference/configuration/#the-files-section)
in `deploy/fly.reader.toml`. The existing secret manager must supply
`OSTROM_READER_DSN_B64` and `OSTROM_READER_TOKENS_B64` as base64 of the
reader URL file and the tenant-bound token registry respectively. Keep
the bearer token with the client. Never pass credentials as build arguments.

Use the `postgres-reader-<commit>` artifact from the successful push to
`main`. The image is saved before any private configuration is mounted.
On the authorized release runner, verify the artifact digest against the
Actions record and unpack it into a fresh directory. In that directory:

```sh
set -eu
sha256sum --check SHA256SUMS
docker image load --input reader.tar.gz
test "$(docker image inspect --format '{{.Id}}' ostrom-reader:ci)" = "$(cat image-id)"
test "$(docker image inspect --format '{{index .Config.Labels "org.opencontainers.image.revision"}}' ostrom-reader:ci)" = "${RELEASE_SHA:?}"
```

For an authorized deployment, push that image to the verified app's private
registry and record the returned manifest digest. From the repository root,
use the registry image reference pinned to that digest. Supply the app name,
region and tenant separately.

```sh
fly deploy --config deploy/fly.reader.toml --app "${READER_APP:?}" \
  --primary-region "${READER_REGION:?}" --ha=false \
  --image "${READER_IMAGE_BY_DIGEST:?}" --env "OSTROM_TENANT_ID=${READER_TENANT:?}"
```

Verify one running Machine with the expected image and no public listeners.
From an approved client on the same private network check that a missing
token returns 401, a different tenant returns 403 and the reader token
returns 200 for `/v1/ready`. Compare `/v1/current-state` with the imported
snapshot at the same instant. If a check fails, stop the new reader
Machine or restore the recorded reader image and configuration. The source
database and client routes are unchanged. This reader cannot replace the
writer or serve the full dashboard.

## Application work before provisioning

1. **Storage interface.** Extract the SQL operations used by `PlatformStore`
   behind a `PlatformRepository` interface. Keep domain validation and row
   projection above the interface. Do not translate arbitrary SQLite SQL at
   runtime.
2. **PostgreSQL schema.** Create a PostgreSQL migration set from the current
   schema. Replace SQLite-only JSON checks, views, triggers, `AUTOINCREMENT`,
   `strftime`, `julianday`, `INSERT OR REPLACE`, and `BEGIN IMMEDIATE` with
   PostgreSQL equivalents. Every migration must be forward-compatible with the
   previous application version.
3. **Transactions and claims.** Implement inbox/outbox insertion, receipt
   uniqueness, lease claim, retry, and acknowledgement in one PostgreSQL
   transaction where the SQLite implementation currently relies on a writer
   transaction. Use `SELECT ... FOR UPDATE SKIP LOCKED` only for the claim
   operation and preserve the existing idempotency keys.
4. **Production import.** Load the constrained application schema separately
   from the disposable shadow. Preserve IDs and timestamps, verify
   row counts and immutable event digests, and fail closed on a mismatch.
5. **Tenant boundary.** Keep the first hosted deployment single-tenant. Require
   `OSTROM_TENANT_ID` and a matching token `tenant` binding. Before any
   multi-tenant deployment, add a `tenant_id` column and composite keys to every
   tenant-owned table, then add cross-tenant denial tests.
6. **Job runner.** Run one worker process on the Machine. On shutdown, stop new
   claims, wait for active leases to settle, and leave expired work queued for a
   future claim. A restart must not replay a receipt whose idempotency key is
   already recorded.

## Fly resources and secrets

Fleet provisions these resources outside this repository:

- one private Fly Machine in one region, with an immutable image containing the
  exact release SHA
- one Fly Managed PostgreSQL cluster in the same private network
- one private R2 bucket with server-side encryption, retention, and object-lock
  settings recorded by Fleet
- secret-manager entries for the database URL, R2 credentials, HTTP token
  registry, and the status-MCP OAuth state key

No secret belongs in the image, repository, Fly configuration committed here,
or CI logs. The Machine exposes only the private service port. Dashboard and
status OAuth access remain behind the approved private access boundary.

## Migration sequence

### 1. Prepare and validate

- Pin the application SHA, PostgreSQL engine version, Fly image digest, and
  schema version.
- Run hosted typecheck and tests, then the exact release and Duhem gates.
- Export the SQLite database and the separate status-MCP `oauth.sqlite`, token
  registry, and required state files. Record SHA-256 checksums and a manifest
  with `node scripts/ostrom-state-manifest.mjs create`. Verify it again after
  restore with the same script's `verify` command.
- Restore the export into a disposable PostgreSQL database and run row-count,
  foreign-key, immutable-event, readiness, and current-state revision checks.

### 2. Shadow reads

- Replicate or import a read-only snapshot into the disposable Fly environment.
- Keep all writes on the original host. Compare local and hosted `current-state` with the
  same ISO `asOf` and equal revision values.
- Hold the window for 24 continuous hours and at least 50 probes. Allow one
  immediate retry for SQLite write skew. Require zero post-retry differences,
  raw skew below 5%, zero 5xx/timeouts, and acceptable p95 latency.
- Verify `401` without a token, `403` with a different tenant binding,
  `400` for invalid `asOf`, `200` for a valid reader, and denial of every
  socket-only route over HTTP.

### 3. Drained write cutover

- Announce a short maintenance window through the existing owner route.
- Stop new claims on the original host and wait for active leases to settle or expire.
- Take a final SQLite and OAuth/state backup, import it, and verify the
  manifest, row counts, current-state revision, and readiness endpoint.
- Fence the original writer before switching all writes together. Switch the
  private route to the Fly Machine. Start exactly one worker and
  verify a fresh queued job, an idempotent retry, and a receipt acknowledgement.
- Do not replay historical requests or run missed scheduled jobs.

### 4. Observe and retain rollback

- Keep the original host intact for seven days with writes disabled after cutover.
- Monitor readiness, database connections, worker lease age, queue age, failed
  deliveries, backup age, and restore-test status.
- Take an encrypted R2 backup after the first successful hosted write and run a
  disposable restore to a new PostgreSQL cluster.

## Backup and restore contract

The SQLite file manifest above covers the source export only. Each production
backup record must also include the application SHA, image digest, PostgreSQL
engine version, schema version, backup start/end, database dump checksum, OAuth
state checksum, token-registry checksum, and encryption key reference. Restore
must target a new database or Machine, run PostgreSQL integrity checks, verify
the manifest, and compare `current-state` at an equal revision. OAuth token and
session continuity must be tested without exposing token values.

## Rollback

Before the write cutover, route reads back to the original host. After the
cutover, never restore the pre-cutover SQLite file over newer data. Drain and
fence the current writer first. Restore PostgreSQL through the last acknowledged
write, verify the restored revision and receipts, and start the last known-good
PostgreSQL-compatible image before routing traffic to it. Keep writes paused if
the restore cannot account for every acknowledged write. The old image must
remain compatible with the restored schema, so
migrations are additive first and destructive changes require a later release
after the retention window.

## Release gate

The milestone is blocked until the PostgreSQL adapter, import/restore command,
Fly health configuration, encrypted R2 backup evidence, shadow window, and
rollback drill are recorded against the exact merged SHA. This document does
not authorize provisioning, deployment, secret changes, or public launch.
