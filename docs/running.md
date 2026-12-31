# Running Ostrom

## Read the peers roster

Use `GET /v1/roster/peers?limit=200` on the existing authorized transport, or run `timeout 20s ostrom roster peers --json --limit 200` as the configured service user. An HTTP client should also impose a request deadline. Invalid limits return HTTP 400. On authenticated loopback HTTP a missing or invalid bearer token returns 401, and a token without read access returns 403. The CLI exits nonzero on command or transport failure.

The response includes the existing Markdown and counts. The `peers` array contains up to the requested limit, with a ceiling of 200 even when the limit is omitted. Check `truncated === false` and `peers.length === laneCount` before using the array as the full roster or looking up a unique alias. Each row carries `slug`, `name`, `host`, `environmentId`, `threadId`, `role`, `status`, `repositories`, and `projectPaths` from the current lane record. For attribution, apply the consumer's role and lifecycle rules and match the logical host and full path exactly. A row with no registered owner keeps null coordinates.

Each row's `source` describes the matching T3 host and environment. Its status is `observed` when the host is connected without reported partial coverage and the daemon has a complete owner listing for that binding. `ownerListed` is whether that listing contained the exact registered thread. `stale` means the connector reports a stale connection, `unavailable` means disconnected or authorization expired, and `unknown` covers missing or mismatched bindings, a pending connection, and incomplete or missing observations. The source includes the matching host's `connectionState` and the in-process `lastCompleteOwnerListingAt`, or null when evidence is missing. A complete listing records membership at observation time.

For a lookup that requires current T3 evidence, require `source.status === "observed"`, `source.ownerListed === true`, and an observation within the consumer's freshness window. Treat a missing `peers` field, incomplete roster, or insufficient evidence as unavailable. `generatedAt` dates the response. Active-thread refreshes, events, and lane edits do not renew the complete-list timestamp. The T3 supervisor takes complete listings on initial connection and reconnect, so an old observation can coexist with a healthy connection. A freshness requirement shorter than the interval between complete listings may be unmet even when roster reads succeed.

To read optional lane display metadata, request `GET /v1/roster/peers?limit=200&includeDisplay=true`
directly on the private platform socket or over loopback HTTP with an existing `read` token. The
public dashboard proxy removes every `includeDisplay` query parameter after preview path
normalization and forwards the ordinary roster request, preserving other query values. Status MCP
does not expose this opt-in metadata. A matching configured row can add `canonicalRepo`,
`ownerProjectId`, `logoRepo`, and `logoPath`; missing optional fields are omitted. The live roster
supplies lane identity, owner coordinates, `repositories`, and `projectPaths`.

Set `OSTROM_LANE_DISPLAY_FILE` in the platform service environment to the local read-only
`lanes.yml` supplied by deployment from a reviewed Git commit. Under the top-level `lanes`
mapping, key entries by frozen lane slug. All four display fields are optional, and pending keys
must be omitted. Use `owner/repo` names for repositories and a string for `ownerProjectId`. Display
strings must be non-empty and at most 256 characters; the T3 project identifier is limited to 128.
Set both `logoRepo` and the repository-relative `logoPath` together; both are required when
configuring a logo. A logo may come from a different repository than `canonicalRepo`. Repository
values are normalized to lowercase. The local YAML file is limited to 64 KiB.

From the candidate Ostrom checkout with its dependencies installed, validate the file with the
same loader the platform uses at startup:

```sh
OSTROM_LANE_DISPLAY_FILE=/path/to/lanes.yml node --input-type=module -e \
  'import { loadLaneDisplayMetadata } from "./src/platform/config.ts"; await loadLaneDisplayMetadata();'
```

A missing or invalid configured file fails this validation command. At daemon startup, a bad
optional file is logged and ignored so core platform routes remain available without decoration.
The platform reads it once per start. Leave the variable unset if the deployment has no reviewed
file.

## Current platform deployment

The current production control plane runs as three user units: `ostrom-platform.service`,
`ostrom-dashboard.service`, and `ostrom-status-mcp.service`. The older ticket daemon units
`ostromd.service` and `ostromd@.service` below describe the legacy ticket runtime and are separate
from the platform deployment.

Platform configuration and state use the platform user’s systemd environment and
`~/.local/state/ostrom/platform.sqlite`. Optional loopback host metrics use
`OSTROM_PROMETHEUS_URL` and `OSTROM_ALERTMANAGER_URL`; the metrics reader caches for 30 seconds and
fails soft when either service is unavailable.

Periodic jobs include the health probe, adoption collector, spend and owner-interaction
rollups, and Semon analytics polling. Install `contrib/systemd/ostrom-semon-sync.{service,timer}`
for the ten-minute poll and `contrib/systemd/ostrom-semon-checkpoints.{service,timer}` for the
60-second checkpoints poll. The checked-in adoption collector timer is
`contrib/systemd/ostrom-adoption-collect.timer`.
Promotion and rollback use `scripts/promote-ostrom.mjs` and `scripts/rollback-ostrom.mjs` as
described below. Promotion requires a successful push-to-`main` CI run with both `check` and
`pwa-gate` passing for the exact commit, makes and verifies a SQLite backup, advances a clean
checkout with `git merge --ff-only`, then restarts selected units and checks health. Set
`OSTROM_DEPLOY_SSH` to the configured SSH destination for a remote platform host. If promotion
fails after checkout changes, rollback uses the printed prior commit and database backup.

### Platform maintenance hold

Set `OSTROM_AUTOMATION_HOLD=1` in the environment of `ostrom-platform serve` and start the
service with that setting. For systemd, use a service drop-in with
`Environment=OSTROM_AUTOMATION_HOLD=1` in its `[Service]` section. The service reads the setting
at startup and logs `Platform automation is held (OSTROM_AUTOMATION_HOLD=1)`. Verify that log
and the usual authenticated API and health checks.

The hold skips decision outbox processing, lane inbox routing, T3 host supervision, PR check
and merged PR polling, owner interaction collection, spend snapshot refresh, and automatic
policy, health, and advisory evaluations. This includes the first tick and the outbox start
normally triggered by a verified owner pin. Pending and retryable deliveries remain stored.

Authentication, owner pinning, and authorized API requests remain available. Manual writes can
still record decisions or queue notices. Manual evaluations and request-driven reads or actions
can still contact upstream services. Separate processes and timers, including the legacy ticket
daemon and connector daemons, need their own controls. Messages already accepted by a destination
can still take effect.

Review pending deliveries and reconcile any uncertain prior attempts before clearing the setting
and restarting. Normal startup can process the backlog immediately.

#### Draining platform requests before SQLite maintenance

Keep the automation hold set. Coordinate existing connector sessions, outstanding instructions
and unclaimed pairing tokens before fencing. A fenced edge refuses new streams, heartbeats,
results and pairing polls. Established streams can still send heartbeats and check credentials
until they close normally. A local instruction timeout or stream disconnect does not establish
that work at the connector host finished.

For host maintenance, use `/etc/ostrom/maintenance` in a persistent root-owned directory
without group or world write access. All service and CLI processes must see the same directory
and have search permission there. This check is independent of the caller's environment.
An absent system directory leaves the per-account check in effect.

For a per-account pause, use the same service account and state directory for the API,
dashboard, Status MCP and direct CLI calls. The marker is `$XDG_STATE_HOME/ostrom/maintenance` for an absolute
`XDG_STATE_HOME`, or `~/.local/state/ostrom/maintenance` otherwise. Custom database, socket
and OAuth paths still use this shared marker. Keep the state directory under the service account's
control, without group or world write access. Create the chosen marker as an empty file with
mode 0600. Any entry at either path fences admission, including across process restarts.
An indeterminate lookup also refuses admission. Removing one marker preserves the other pause.

Each new HTTP or Unix socket request, including requests on existing keep-alive connections,
receives a generic HTTP 503 with `Cache-Control: no-store`. Direct platform `--db` operations
and `status-mcp-approve` fail before opening their database. `token create` also refuses to
issue a token or change the registry. The services do not queue refused
requests for replay.

After placing the marker, send `SIGUSR2` to each confirmed fence-capable service PID and read
its private service log. Each enabled listener reports `state: 'fenced'` and its count of running
handlers. The connector listener also reports streams, pending instructions and unclaimed
handoffs. Sample until all counts are zero. A client disconnect can precede completion of an
admitted handler. Reconcile any connector operations whose remote outcomes remain uncertain.

The marker fences request admission. The held collector, service startup, separate trial
listeners and other jobs or tools can still access storage. For a quiet database interval, stop
the relevant SQLite owners and prevent their restart after draining. Include the optional held
collector and the dashboard's owner-log connection. Exclude direct commands already in flight,
open stdio MCP processes, raw SQLite clients, scripts and timers at the host. Keep Status MCP and
approval minting quiet through OAuth database copy or replacement. Startup opens and initializes
the OAuth database even with the marker installed, and restarting Status MCP invalidates
authorization grants that still live in memory.

Remove the marker only when ready to admit requests. Verify authentication and service health
afterward, with the automation hold and any independent holds still in place.

#### Restarting with SQLite change capture

During a private comparison keep the pinned SQLite writer and dashboard on
this hold-aware release. The separate PostgreSQL tools have their own
release and dependencies. Never use their checkout to restart the writer.

Drain requests and close all writer connections before installing capture.
Include the dashboard, which opens its own connection to the owner log
on demand, and any direct `--db` clients. Verify the dashboard's
`--owner-log-db` and the daemon's database resolve to the intended file.
Keep dependent jobs, OAuth and registry updates paused during maintenance.

After the operator verifies the capture position, reopen the writer with
the existing hold and collector settings. Each new `PlatformStore.open`
enables recursive triggers when `shadow_position` exists. Without that
setting SQLite can omit the delete event for a displaced row on replacement.
Verify the hold log, authenticated health and capture continuity before
allowing traffic. Never reinstall capture on a restart or replace the
database file to stop comparison.

#### Optional single-host observation during a hold

Collection stays off unless the operator sets both `OSTROM_HELD_T3_HOST` to one exact
host ID from `--hosts-config` and `OSTROM_HELD_T3_ENVIRONMENT` to its independently
verified T3 environment ID. Keep `OSTROM_AUTOMATION_HOLD=1` set. An incomplete
selection, unknown host or missing hold prevents startup. Use the existing
read-only T3 authorization for that host in `--tokens-dir`. This mode does not
pair a host, require an inbound connector listener or start the normal automation.

The supervisor checks the environment before listing active threads at startup
and every five minutes. After outstanding and active work, the same bounded
snapshot checks active roster owners on the selected host and environment,
including idle owners. Each thread is read once. Last seen comes from T3’s
thread update time. A missing owner stays assigned with unknown status and
its last known timestamp. A failed read does not advance the snapshot.

The supervisor records current runs and pending waits in Ostrom
and rechecks open runs and waits for that host and environment, including after
restart. A single thread read checks up to ten recent runs by ID. A newer queue
cancellation can appear before the active run. Only the current live run and
outcomes for previously open runs are recorded. If the live run is outside
that window, its ID can keep an existing row open but cannot create one.
The next snapshot rechecks the active thread even without a run row. If T3 no longer
identifies an open run as live and its outcome is outside the window, Ostrom
marks it interrupted. A missing thread
closes its outstanding work without clearing its PR watches. The collector never
consumes milestones, replays saved cursors, queries PR watches or synchronizes lane owners. Short
runs between snapshots may be missed. Check `ostrom host list --json` for
`connected`, the expected environment, an advancing `lastReconciledAt` and
`partialCoverage: true`. An authorization or environment mismatch stops
collection with `auth_expired`. Other collection failures stop it with `stale`.
To return to a full hold, remove both collector settings and restart with the
hold still set.

See [Architecture](architecture.md) for the deployment flow and service boundaries.

`ostromd` is a user service. Install the CLI and daemon from a checkout with `npm link`
(they run their TypeScript directly on Node 24). Put the runtime configuration in
`~/.config/ostrom/env` (including `OSTROM_REPO`, `OSTROM_ALLOWLIST`, `OSTROM_DB`,
worker, router, Watchdog, and optional `OSTROM_DISABLE_SEMON_STALLS` and `OSTROM_SEMON_URL` variables). Set `OSTROM_DISABLE_SEMON_STALLS=true` to skip Watchdog Semon reads while retaining budget and repeated-error checks. Set `OSTROM_SEMON_URL` to the Semon viewer base URL to add links to Worker sessions in the GitHub status card and `ostrom show`; a new session can return 404 for a few seconds while Semon indexes it. It must also set `PATH`: systemd starts user services
with a minimal one, and the daemon and its Workers need `node`, `ostromd`, `git`, `gh`, `semon`,
`codex` and `claude`. Copy your shell's value, for example with
`echo "PATH=$PATH" >> ~/.config/ostrom/env`. Then install the checked-in unit:

```sh
mkdir -p ~/.config/systemd/user
cp contrib/systemd/ostromd.service ~/.config/systemd/user/
systemctl --user daemon-reload
systemctl --user enable --now ostromd
```

The daemon runs `ostromd run --interval 120`, restarts after failures, and writes
logs to the user journal. Inspect it with `journalctl --user -u ostromd`. Each ticket Worker gets a
worktree in the configured repository clone. Ostrom fetches `origin/<OSTROM_WORKER_BASE>` before
creating the ticket branch from that fetched ref; if the fetch fails, dispatch fails instead of using
the clone's potentially stale local base branch. The Worker's pull request still targets
`OSTROM_WORKER_BASE`.

On SIGTERM or SIGINT, the daemon stops scheduling turns, records active turns as interrupted at
the stop time, and aborts them through the SDK cancellation signal. It allows five seconds for
Worker cancellation to settle, with a ten-second deadline for the whole shutdown; a timeout exits
nonzero. The next start resumes interrupted assignments by session ID. Claude 0.3.319 accepts an
`abortController`; Codex 0.170.0 accepts a turn `signal` which terminates its `codex exec` process.
That Codex SDK exposes no thread interrupt API that guarantees a `turn_aborted` session record,
so native session readers may still report an unterminated turn even though Ostrom records its
interruption.

The per-ticket time budget counts time spent in Worker turns, including completed turns and any
currently running turn. Time waiting between turns, such as for review or an operator answer, does
not consume it; the idle budget applies only while a turn is running. After a crash, a recovered
turn ends at its last recorded session activity (or its start if no later activity was observed),
so daemon downtime does not consume the time budget. Reaching a budget pauses new work and queues
a WIP prompt after the current turn finishes; it does not cancel that turn.

### One daemon per repository

A daemon serves one `OSTROM_REPO`. To run several on one machine, use the template unit
`contrib/systemd/ostromd@.service`. Instance `ostromd@<name>` reads two files:

- `~/.config/ostrom/<name>.env`: that repository's settings, the same variables as the
  single-daemon `env` file above (including `OSTROM_REPO`, `OSTROM_ALLOWLIST`, `OSTROM_DB` and
  `OSTROM_STALL_MINUTES`, which startup requires), and `PATH`. Give each instance its own
  `OSTROM_DB` and worker worktree directory.
- `~/.config/ostrom/secrets.env`: only the credentials the daemon and its Workers need, shared by
  every instance. With a GitHub App, that is `OSTROM_GITHUB_APP_ID` and `OSTROM_GITHUB_APP_KEY_FILE`
  (both or neither). Add the Codex provider's key variable if its config uses `env_key` (for
  example `MAGPIE_API_KEY`), and `ANTHROPIC_API_KEY` or `ANTHROPIC_AUTH_TOKEN` only if a Claude
  session (Router or Workers) uses API-key or gateway authentication. Create the file once with
  `(umask 077; touch ~/.config/ostrom/secrets.env)`, which never empties an existing file; run
  `chmod 600` on a file that already exists. Keep unrelated credentials out: Workers inherit the
  daemon's environment.

Each instance sets `XDG_RUNTIME_DIR` to `$XDG_RUNTIME_DIR/ostrom-<name>`, so it gets its own
operator socket. Leave `XDG_RUNTIME_DIR` out of both environment files: systemd lets a value there
override the unit's, and one in the shared file would put every instance back on the same socket. Point the CLI and dashboard at an instance the same way:
`XDG_RUNTIME_DIR=$XDG_RUNTIME_DIR/ostrom-tolmap ostrom-legacy status`. Without the override they
reach the single `ostromd.service` daemon. Stop that daemon before running an instance for the
same repository.

Both files are systemd environment files: one `KEY=VALUE` per line, with no `export` and no shell
expansion. Then:

```sh
cp contrib/systemd/ostromd@.service ~/.config/systemd/user/
systemctl --user daemon-reload
systemctl --user enable --now ostromd@tolmap
loginctl enable-linger "$USER"   # start user services at boot, without a login session
```

Run the daemon as a service, not from an interactive or agent session: a process started inside a
session is stopped with that session's scope. Check an instance with
`systemctl --user is-active ostromd@<name>` and read its log with `journalctl --user -u ostromd@<name>`.

Set `OSTROM_CODEX_PROVIDER` to override the operator's Codex `model_provider` for both new
sessions and resumed turns. Ostrom passes it as the pinned SDK's `config.model_provider`
(`codex exec --config model_provider=…`); when unset, Codex uses its own configuration.
`OSTROM_CODEX_PROVIDER=openai` with no API key uses the ChatGPT login. Keep the provider stable
for a Worker's lifetime: Codex refuses to resume a session created under another provider.
Changing this variable does not migrate existing sessions. CI probes start and resume config
resolution offline against a different file default, before any session or model call.

The operator uses `ostrom-legacy status`, `tickets`, `show`, `pause`, `resume`, `stop`,
`extend`, and `preview`. Run `ostrom-legacy dashboard` to open the read-only local dashboard while
ostromd is running; it prints a private loopback URL and stays attached until interrupted. The local operator API also serves `GET /v1/intake?limit=50` with recent
observed events, Router decisions and excluded newly opened issues. The CLI and dashboard clients use
the daemon's Unix socket at
`$XDG_RUNTIME_DIR/ostrom/ostromd.sock`, or
`~/.local/state/ostrom/ostromd.sock` when `XDG_RUNTIME_DIR` is not set. The
read-only commands can inspect `OSTROM_DB` directly while the daemon is down;
mutating controls require the daemon.

## Promote a checked release

From a checkout containing the promotion script, use an authenticated GitHub CLI to verify a
candidate. Supply a full commit SHA to pin the check or omit it to resolve the repository's
current `main` SHA from GitHub.

```sh
node scripts/promote-ostrom.mjs --repo onsager-ai/ostrom --sha <40-hex-sha> --dry-run
```

Promotion requires `check` and `pwa-gate` to pass in the same successful `ci` push-to-`main`
run for the exact SHA. The Duhem gate compares the deployed SHA with the candidate and requires
`--duhem-pass <path>` when user-facing dashboard, PWA, or iOS files changed. The JSON file must contain
`{"sha":"<candidate-sha>","verdict":"pass","reviewer":"duhem","messageId":"<id>"}`; the
SHA must exactly match the candidate and the message ID must be non-empty. Changes to the spend
consumer, dashboard, or shared API and CLI paths also require a `legacySpend` replay receipt in this
attestation. An unavailable comparison requires both forms of evidence. A dry run queries the deployed SHA when `--target-dir` or
`OSTROM_DEPLOY_SSH` is set; otherwise it validates `--duhem-pass` if supplied and defers the diff
check.
The dry run prints the check statuses and exits before loading deploy configuration. The `ostrom-pwa-gate` Actions artifact contains
the Duhem verdict and accessibility audit, plus candidate screenshots for all 20 states.
For visual changes the artifact pairs them with base screenshots in `pairing-manifest.json`.
The base is the PR's base commit or the first parent of a push to `main`.

For the legacy spend receipt, run the co-located Verification Definition with Duhem 0.9.7, its
Chromium sidecar and the candidate's installed dependencies. Use a clean candidate checkout and
absolute paths for the private inputs, database and new receipt. Retain the Duhem verdict privately.

```sh
duhem run --file qa/ostrom-legacy-spend.vd.yml --no-env-file --db "$replay_db" --reporter json \
  --inputs "checkout=$PWD" --inputs "crossover=$crossover" \
  --inputs "historical=$historical" --inputs "historical_sha256=$historical_sha256" \
  --inputs "receipt=$receipt"
```

- The crossover input contains `producer` metadata (`revision`, binary `sha256`, `input` set to
  `synthetic-native-events`, and a private `evidence` reference) and a `reports` object keyed by the
  original Semon query strings. It replays the UTC Today/hour, 7d/day and 30d/day responses from
  pre-#901 Semon artifact 16029354959. The dated synthetic native events include a November 30
  event inside the rolling seven days and outside the calendar breakdown. The API and Chromium
  checks preserve the producer's combined estimates. The health API, CLI, Owner Digest and
  dashboard check the missing third class during the hold.
- The historical input is the raw JSON from the pre-cutover stored `/api/analytics/spend`
  snapshot. Use the SHA-256 supplied with the private extraction. The replay verifies its original
  combined totals through spend sync, stored analytics and the analytics CLI. Historical coverage
  is limited to the retained unparameterized response.

Use the existing Duhem reviewer message ID in the promotion attestation and place the generated
receipt under its `legacySpend` property. Keep the source data and receipt on the private replay
host. `node scripts/verify-legacy-spend.mjs --checkout <path> --crossover <path> --control-only`
runs the cost-only control without producing a promotion receipt. Add `--historical <path>` and
`--historical-sha256 <checksum>` to check stored analytics in the same diagnostic run.

For an approved rollout, run the same command without `--dry-run`. Set `OSTROM_DEPLOY_SSH`
to the platform host's SSH alias when running remotely. The platform checkout defaults to
`~/github.com/onsager-ai/ostrom` and its database to `~/.local/state/ostrom/platform.sqlite`.
The host needs curl and Python 3 with its standard SQLite module. Promotion prints the previous commit
SHA and verifies the mode-`0600` database backup at `platform.sqlite.pre-<short-sha>.bak`
with SQLite's `quick_check`. Both the platform and CLI require a clean checkout on `main`.
Promotion fetches `origin/main`, checks that the candidate is in its history, and advances
the checked-out branch with `git merge --ff-only` before restarting any platform units.
Retrying the same SHA preserves the first backup and writes a unique mode-`0600` retry backup.

The default user units are `ostrom-platform.service`, `ostrom-dashboard.service`, and
`ostrom-status-mcp.service`. Pass a comma-separated subset with `--units` when appropriate.
After restarting the selected units, promotion waits up to about 30 seconds for
`GET /v1/health` to return HTTP 200 on the platform Unix socket and verifies that each
selected unit is active and running.
The optional CLI checkout is fast-forwarded independently, with no service restart. Its
default path is `~/.local/share/ostrom/ostrom-cli` when present. Use `--cli-dir` to specify
a different local checkout.

For a disposable rollout, pass `--target-dir`, `--db-path`, and the absolute path to an
executable `--restart-cmd`. This uses the local checkout and database and runs the supplied
script after fast-forwarding to the verified SHA. If a real rollout fails after changing a
checkout, use the printed rollback SHA and database backup with the command below.

### Roll out shipped checkpoint owner lines

Before promoting schema 58, roll out a compatible AWB Manager hook and update every writer
that sends shipped checkpoints to supply the owner line. Use `--owner-line` in the CLI and
`ownerLine` in MCP and HTTP. Confirm the writers send it before upgrading Ostrom. The upgraded
daemon rejects new shipped checkpoints with a missing or unreadable owner line. Previously
stored checkpoints keep their original data. Recent can show them using a readable linked PR
title, and the lane checkpoint log retains the full history.

### Check Cost after an approved promotion

When the approved plan calls for a Cost smoke, run this separately on the platform host after
promotion has verified `/v1/health` and the selected units. Use a checkout containing the smoke
script. The production app can stay on the exact revision named in the plan.

```sh
socket="${XDG_RUNTIME_DIR:-$HOME/.local/state}/ostrom/platform.sock"
evidence_dir=$(mktemp -d "${XDG_STATE_HOME:-$HOME/.local/state}/ostrom/cost-smoke.XXXXXXXX") &&
  node scripts/smoke-cost-promotion.mjs --socket "$socket" --evidence "$evidence_dir/summary.json"
```

Use `/run/ostrom/platform.sock` for a system service. Run as an operator with permission to read
the socket. The command only reads the Cost summary on that socket. An exit of zero confirms a
complete Shanghai Today hourly series with at least one finite numeric row price, a priced bucket
count that matches the rows, and matching finite prices in the two Today totals. A numeric zero
counts as priced. Both Semon observations must be at most 30 minutes old, the documented
[live Semon freshness default](platform.md).
Observation age is measured at the socket read. A fresh observation may predate the restart.

An initial HTTP 200 with an hourly series of null prices, zero priced buckets, null totals and
null observations can occur while the upstream read completes. Only this response shape is
retried, with a one-second delay and a four-second limit per socket read. Socket reads and retry
waits share a 35-second probe budget. A response with a fresh observation and zero priced buckets
fails immediately. Wrong window, stale or invalid observation, malformed responses and socket
errors also fail immediately. An exhausted cold read exits nonzero without establishing the cause.

The command records `probeElapsedMs` when probing ends, then encodes exact body bytes as base64,
serializes the evidence with attempt timings and HTTP status, and writes and closes the new
mode-`0600` file. Keep this file and any decoded contents on the operator host, outside Git and CI
artifacts.

The original Semon `GET /api/analytics/spend?range=today&granularity=hour&tz=Asia%2FShanghai`
HTTP status, latency and body acceptance or rejection are hidden by the pinned app. Its existing
`GET /v1/semon/analytics?tz=Asia%2FShanghai` read can show the accepted Today snapshot if one is
available. It uses the same cache and can refresh other windows, so it cannot recover the original
failure. The sync command fetches an unparameterized report and writes snapshots. The plan can
accept the socket-only evidence or separately authorize one bounded request to the exact Semon URL
through the existing read-only client and credential path. That later request would be independent
evidence about Semon at the time of the check. Follow the approved plan on a nonzero exit. Serving,
initial readiness and rollback remain under the existing promotion and rollback commands.

### Roll back a release

Run the script from a separate checkout. Use the previous full SHA printed by promotion, or
look up a known release in [CHANGELOG.md](../CHANGELOG.md). Set `OSTROM_DEPLOY_SSH` to the
platform host’s SSH alias for a remote rollback.

```sh
node scripts/rollback-ostrom.mjs --sha <40-hex-sha>
```

Older binaries refuse a higher `platform_schema_version`, so a release that changes
`src/platform/migrations.ts` cannot roll back code-only. `scripts/rollback-ostrom.mjs`
refuses to stop services unless `--backup /absolute/path/to/pre-release.bak` is passed,
with the pre-release backup on the platform host. The script verifies the backup with
SQLite’s `quick_check` and stages it before stopping services. Restoring this backup reverts
database writes made since cutover; those writes remain in the mode-`0600`
`platform.sqlite.pre-rollback-<sha>.bak` safety copy. This means schema-changing releases
have no zero-data-loss live rollback after post-cutover writes have occurred. Prefer rolling
forward when those writes must be kept. The script prints the safety snapshot path and the
former SHA.

Schema 57 adds the product-card table. To roll back a release that first introduces schema 57,
use the existing promotion backup from immediately before that release with
`scripts/rollback-ostrom.mjs --sha <previous-sha> --backup <pre-release-backup>`. The restore
returns the database to schema 56, so product-card writes made after promotion are discarded;
the rollback script retains its own pre-rollback safety copy. Do not remove the schema marker
or drop the table by hand. See the [approved product-card design](https://github.com/onsager-ai/brooks/blob/401a4e3208c1e9120fc0760cad6d592d3a116b51/reviews/2026-12-08-product-cards-design.md).

The script verifies a clean `main` and the target commit’s membership in `origin/main` history.
It stops the three Ostrom user units, resets the checkout, and applies the staged database if
one was supplied. It refreshes production dependencies when their manifests changed. After
starting the units, it checks that all three are running and that `/v1/health` returns HTTP 200
over the platform socket. Add `--cli-dir /absolute/path/to/cli` to roll back a local CLI
checkout after platform health passes.

The rollback drill has a two-minute target. The command prints elapsed seconds and exits
nonzero if verification fails or the rollback runs over that target. Keep the reported SHA
and snapshot path for recovery if a step fails. For a disposable drill, pass absolute
`--target-dir`, `--db-path`, and `--restart-cmd` paths. That local executable supplies the
restart and health result.

#### Prepare a stopped rollback from schema 58 to 57

Schema 58 adds nullable columns, indexes and tables. For a rollback specifically to a
schema 57 binary, follow the marker-only approach used by the
[v51 rollback](platform-capabilities.md#shadow-identity). Stop the Ostrom units and any other
platform database writers on the platform host. Keep writers stopped from backup through
the rollback script's restart. On that host, copy the current database using SQLite's
online backup API and remove only marker 58 from the copy. Keep the product-card table and
all Home columns, tables and data. Use a new absolute backup path outside the checkout.

```sh
umask 077
python3 - /absolute/path/to/platform.sqlite /absolute/path/to/schema-57.bak <<'PY'
import sqlite3
import sys
from contextlib import closing
from pathlib import Path

source, target = map(Path, sys.argv[1:])
with target.open("xb"):
    pass
with closing(sqlite3.connect(f"{source.as_uri()}?mode=ro", uri=True)) as live:
    with closing(sqlite3.connect(target)) as copy, copy:
        live.backup(copy)
        version = "SELECT max(version) FROM platform_schema_version"
        if copy.execute(version).fetchone() != (58,):
            raise SystemExit("Expected schema 58")
        copy.execute("DELETE FROM platform_schema_version WHERE version = 58")
        if copy.execute(version).fetchone() != (57,):
            raise SystemExit("Expected schema 57")
PY
```

After the backup command succeeds, run the standard rollback from a separate checkout.

```sh
node scripts/rollback-ostrom.mjs --sha <schema-57-sha> --backup /absolute/path/to/schema-57.bak
```

The rollback script checks the prepared backup, saves a separate safety copy with marker 58,
and restores the prepared copy before restarting the units. Use the backup from before the
Home release if a rollback must also undo writes made after the upgrade. A v57 writer can still
append shipped checkpoints during the rollback period. Those rows use the legacy read
fallback after v58 returns. Reapplying v58 preserves the retained owner lines, merge metadata,
incidents and seen receipts.

#### Prepare a stopped rollback from schema 60 to 59

Schema 60 adds alert-condition persistence after weekly-plan schema 59. Stop Ostrom and all
platform database writers, make an SQLite online backup, verify its marker is 60, and remove
only marker 60 from the copy. Keep alert-condition rows, weekly-plan tables, rows, indexes and
triggers. Restore the copy with the standard rollback script targeting a schema-59 commit.
Reapplying schema 60 preserves alert state and plan history. Restoring the copy discards writes
made after the backup; the rollback script retains its own safety copy.

## Dashboard decision delivery

On the platform service host, run `ostrom decision outbox-auth`, open the printed URL, and choose
`approval-required` within the callback window (120 seconds by default, configurable with
`--timeout-sec`). The OAuth client is named `Ostrom decision outbox`. Its only scopes are
`orchestration:read` and `orchestration:operate`. Ostrom saves the token with mode `0600` at
`~/.config/ostrom/t3-local-token` (under `$XDG_CONFIG_HOME/ostrom` when set). If the service uses a
custom `OSTROM_T3_TOKEN_PATH`, pass that path with `--t3-token-path`. The outbox sends only to the
configured Chief of Staff session and environment. Keep the supervisor's existing read-only grant.

To revoke access, run `ostrom decision outbox-revoke` with the same OAuth origin and token path.
You can also revoke the `Ostrom decision outbox` client in T3 Code and delete the local token file.
If T3 revocation fails after the CLI removes the file, revoke the client in T3 Code.

With `OSTROM_M4_OWNER_SUB` unset, the first request with a verified Cloudflare Access assertion
for an allowlisted owner and a valid subject writes `owner-sub.pin` once. Sign into the dashboard
to trigger the pin. The service logs `sub pinned` and starts the outbox when the Chief of Staff
destination is configured. The file is mode `0600` in `~/.local/state/ostrom` (under
`$XDG_STATE_HOME/ostrom` when set). Use `OSTROM_M4_OWNER_SUB_FILE` to override the path.
The service reloads the pin on restart and rejects symlinks or files with broader permissions.
Decision writes require one configured owner email and the matching subject.
An explicit `OSTROM_M4_OWNER_SUB` takes precedence over the file.

## Model discovery and selections

`ostrom-legacy models` lists the cached Claude and Codex catalogs, allowed selections, efforts,
custom settings and discovery errors. Add `--json` for structured output. Discovery runs in the
background at daemon startup using the same harness environment as Workers; `ostrom-legacy models
refresh` refreshes it on demand. A failed refresh exits nonzero and retains the last good catalog.
New models start disallowed; retired allowed models are flagged in the list.

```sh
ostrom-legacy models allow codex/gpt-6.2-sol
ostrom-legacy models set codex/gpt-6.2-sol --efforts low,high --approval on --cost 2 --note "Rust changes"
ostrom-legacy models remove codex/gpt-6.2-sol
ostrom-legacy models objective cost
ostrom-legacy models export > models.json
ostrom-legacy models import models.json
```

Use the IDs and efforts shown by discovery. Settings require an allowed model; efforts must be a
subset of its discovered efforts and cost must be a positive relative weight. Import replaces the
objective and all selections atomically after validating them against the local cached catalogs.
An unavailable model cannot be added or edited, but an existing retired selection can be removed.
Listing and export work from `OSTROM_DB` while the daemon is down; changes and refresh require it.
The Router chooses a model at acceptance using the allowed list, objective, cost and notes. Each
Worker turn gets a separate small Router call choosing an allowed effort from its prompt and recent
history. Invalid model answers fall back to the cheapest allowed model without approval; invalid
effort answers use medium (or an allowed default). Decisions and inputs appear in `ostrom show
<ticket> --json`; the status card and dashboard show the current turn and reasons. With no selected
models, `OSTROM_WORKER_MODEL` remains the session model and effort is still chosen per turn.

`ostrom model <ticket> <harness/model>` and `ostrom effort <ticket> <level>` set durable overrides
through the daemon. On the issue or PR, use `@ostrom use <harness/model>` and `@ostrom effort
<level>`; issue authors and collaborators with triage or higher may do this. Later effort overrides
apply at the next turn; an override in the comment that starts a ticket applies on its first turn and
is shown on the status card without a separate reply. A session keeps its model: a model override after session start applies only to the next
session. Overrides persist until replaced and must remain in the allowed list.

The existing merge approval mechanism does not cover starting a model. An automatic choice that
requires approval is recorded and falls back to the cheapest allowed model without approval. If
none exists, dispatch waits. An explicit model override approves that model for this ticket. This
approval does not grant permission to merge. Outcome history and escalation are later phases.

Developer-only one-shot passes remain available as `ostromd dev <pass>`:
`poll`, `send`, `dispatch <ticket>`, `observe`, `commands`, `route`, `watchdog`,
`merge`, `route-candidates`, and `tick`. They are retained for their existing tests and
for controlled sandbox diagnosis.

Merging is unattended by default. Set `OSTROM_MERGE_STRATEGY=human` to wait for an external
merge (by a person or another tool), or set `OSTROM_MERGE_STRATEGY=approvals` together with a positive
`OSTROM_MERGE_APPROVALS` and optional comma-separated `OSTROM_MERGE_APPROVERS`. Before an
unattended squash merge, Ostrom performs fresh GitHub evidence reads, requires the ready reply
actually to have posted, and waits ten quiet minutes. It sends only SHA-guarded squash merges;
it never uses bypass, auto-merge, another method, or branch deletion. GitHub changes can still
race the final request, so repositories requiring deliberate timing should use the human policy.

A first merge-enabled restart gives existing Worker PRs a new ready notice and quiet window;
previous green status does not make them immediately mergeable. The window restarts for stored
human issue/PR triggers, completed Worker turns, review submissions, review-thread resolution
changes, head/base changes, and policy changes. GitHub does not expose a reliable timestamp for
review-thread resolution, so observing that change restarts the window at observation time.
Direct comment/body edits also restart the window when observed; marked Ostrom replies/cards and
CI progress do not. Unobserved activity that is undone between reads and invisible pending review
drafts cannot be detected. Changing from human to automatic policy resets the window but updates
the card rather than posting another opened reply.

The final send refreshes intake/controls, issue state, comments, PR/check/review/thread evidence and
branch requirements. A failed prerequisite pass suppresses sends while reconciliation continues.
Only a confirmed GitHub merge ends work. Definite HTTP 4xx refusals back off (408 and 429 are treated
as ambiguous); transport errors and 5xx keep the request unresolved until a fresh GitHub read.
A lost response records unknown origin when GitHub names the shared operator login. With App
configuration, the resolved App bot's numeric user ID establishes Ostrom attribution.

This implementation blocks code-owner selection, last-push approval, merge queues and unsupported
active rules rather than guessing. A suite with more than 100 matching PRs blocks; its nested list
is not paginated yet. Required checks found only on GitHub's test-merge commit also block because
this reader evaluates the head rollup only. The classic-protection endpoint's HTTP 404 with exact
message `Branch not protected` means no classic protection; active rules and all other merge
requirements still apply. Other 404s, any 403 and all other protection-read errors block.
The sandbox matrix in `merging.md` remains a separate, unperformed verification step.

Set `OSTROM_WORKER_RULES_FILE` to a file of the machine's house rules (for example its heat
limits, and that tests run in CI rather than locally). Its text closes every Worker's brief.
When those rules forbid local generation, the brief tells Workers to open the pull request first
and commit generated output taken from that pull request's CI.

## GitHub App identity

Set both `OSTROM_GITHUB_APP_ID=4544316` and `OSTROM_GITHUB_APP_KEY_FILE=/absolute/path/to/key.pem`
for the daemon and CLI. Keep the PEM readable only by the service user. Never put its contents or
an installation token in the environment file, repository, logs or brief. Setting just one variable
fails startup; setting neither retains ambient `gh` authentication. The App's name can change:
only its ID is configured. Startup looks up `GET /app` and `GET /users/{slug}[bot]` to resolve the
current bot author/committer name and noreply email.

Install the App on `OSTROM_REPO` (the current App is installed on the organization's repositories).
Ostrom discovers that repository's installation with an App JWT at
`GET /repos/{owner}/{repo}/installation`, then exchanges it for an installation token. The App
needs Contents, Issues and Pull requests write, and Actions, Checks and Commit statuses read.
**Administration: read is also needed for classic branch-protection reads.** Without it, automatic
merge may block on an inaccessible protection response. Installation/settings changes remain an
operator action. Reserve this App's credential for Ostrom so its bot ID proves merge attribution.

Daemon/CLI `gh` children receive `GH_TOKEN` in their environment, never argv; the daemon caches
it in memory until three minutes before expiry. JWTs use RS256 with 60 seconds of clock skew and
a ten-minute maximum claim window. Keys are read only to sign; keys and tokens are never logged
or saved. Authentication errors omit API bodies and credential values.

Workers inherit temporary executable helpers on PATH and Git's process-scoped credential settings.
Every wrapped `gh` invocation and every Git HTTPS credential request mints a fresh installation token, so
turns longer than an hour keep working. The configured repository's common SSH URLs are rewritten
to HTTPS in that process environment. Git credential requests are restricted to that repository;
ambient Git helpers are cleared. No token is written to the helper files. Worker commits inherit
both author and committer as the resolved App bot. Helpers are removed when the command/daemon
finishes, after its Workers drain. Workers also receive `GH_CONFIG_DIR` pointing at an empty,
private directory alongside the helpers, and ambient `GH_TOKEN`/`GITHUB_TOKEN` are removed.
The wrapper supplies a fresh `GH_TOKEN` to its own child; GitHub CLI gives that token precedence
over stored credentials (`gh help environment`). If a shell reorders PATH or uses an absolute
`gh` path, the unwrapped CLI has no saved login and fails authentication instead of acting as the
operator. This configuration isolation applies only to Workers; the daemon's runner is unchanged.
In App mode, Codex sessions disable login shells (`allow_login_shell=false`) and shell snapshots
(`features.shell_snapshot=false`) so login profiles cannot put the operator's `gh` ahead of the
helper. Non-App sessions retain their existing shell behavior; Claude shell behavior is unchanged.

This mechanism requires Workers to preserve PATH and Git's inherited environment and use normal
`gh`/Git commands. An absolute `gh` path, overridden credentials, `git -c credential.helper=...`,
or another SSH URL can bypass it; it is identity plumbing for trusted Workers, not a sandbox.
Each command starts with a fresh token, but a single Git/gh transfer that lasts longer than the
token lifetime can fail and must be retried explicitly. Minting on demand also costs API calls and
requires the key file and the Ostrom checkout to remain available throughout the turn. Live proof
of an App-authored sandbox PR, operator approval and App merge remains to be run by the operator.

For the separate platform's daily GitHub and npm collector, see the
[open-source adoption runbook](platform.md#open-source-adoption-collector).
