# Platform capability reference

Generated from `src/platform/capabilities.ts` by `npm run docs:capabilities`.

## Coverage

| Interface | Coverage | Scoped rows |
| --- | ---: | ---: |
| CLI | 81/81 | 40 |
| Operator MCP | 67/67 | 54 |
| HTTP API | 118/118 | 3 |
| UI | 54/104 | 17 |

The external OAuth MCP listener serves five sanitized, read-only tools. The operator MCP uses the private socket, an explicit database, the configured SSH transport, or authenticated loopback HTTP.
Operator MCP serves read-only tools by default and gates write tools behind `OSTROM_MCP_WRITES=1` until verified Manager identity is in place.
Enable loopback HTTP on the daemon with `--http-listen 127.0.0.1:<port> --http-tokens-file <path>` (IPv6 uses `[::1]:<port>`). The registry requires mode 0600 and stores token hashes and scopes. Send SIGHUP to reload an updated registry.
Use `ostrom token create` to provision a token. Save its stdout to a regular mode 0600 file owned by the consumer. Set `OSTROM_API_URL` and `OSTROM_API_TOKEN_FILE` for CLI or `ostrom mcp`. The CLI also accepts `--api-url` and `--token-file`; use the environment for the API credential when a command has its own `--token-file` option.
An API URL selects HTTP exclusively. Give stdio MCP a read-scoped token when its process has no access to the platform database or private socket. The daemon requires the `lane-write` scope for routine lane writes and reserves authority operations for the private socket.
Configure `OSTROM_SEMON_BASE_URL` and `OSTROM_SEMON_TOKEN_FILE` on the API host to enable Semon sync through MCP. Goal drift uses the host’s `OSTROM_GOAL_DRIFT_CONFIG`.

The owner-log API uses the HTTPS origin in `OSTROM_SEMON_OWNER_LOG_URL` and a mode 0600 JSON file containing a bearer token at `OSTROM_SEMON_OWNER_LOG_TOKEN_FILE`. The dashboard uses the platform database at its default path. Set `--owner-log-db` to the daemon's database path if it uses a custom path.
Private reads and mutations require the platform process and the agent session directory to have different Unix owners. The directory comes from `OSTROM_AGENT_SESSION_DIR`, then `T3CODE_HOME`, then `~/.t3`. Until custody is ready, verified dashboard users can read non-private entries and gaps. The socket serves non-private reads only when custody is ready and the socket is owned by the platform process with mode 0600.
Dashboard mutations require the dashboard's own origin. Every owner-log response uses `Cache-Control: no-store`. Entry freshness comes from Semon's `latestCapturedAt`.

Default human-facing platform CLI reads are capped at 20 KiB of stdout in text and JSON. The machine ingestion commands `spend query-semon` and `owner-interactions collect` write their complete JSON payloads without byte-cap truncation, preserving all daily and hourly buckets and all records. Lists that offer `--limit` generally request 20 rows, with 50 for PRs and runs and 10 per lane-detail section.
The CLI reports any byte-cap shortening on stderr. An explicit `--limit` requests that many rows without the default byte cap. Use `status --full` for the complete health response.
Using `ostrom checkpoint list --ref ID` over a Unix socket or HTTP requires an Ostrom platform daemon that supports the `ref` filter on `GET /v1/checkpoints`. The CLI fails if the daemon returns an invalid list or any checkpoint with a missing or different `refId`. The restricted dashboard reader rejects requests with the `ref` filter.

The `ostrom.eta/v1` report flags tasks past 1.5 times their initial estimate and lanes with at least three slips among their last five completed tasks. Both use elapsed time, with any recorded wait shown separately. Use `ostrom eta report --json` for the complete payload.

`ostrom roster snapshot` writes the raw `ostrom-roster/v1` JSON from the API. It uses a 5-second timeout and accepts up to 40,960 response bytes. Supply `--if-none-match` to revalidate an ETag. The command exits 0 for a snapshot, 3 for an unchanged snapshot, 2 for invalid usage, and 1 for transport or response errors.
Lane slugs are immutable. Use `ostrom lane move` to change ownership. Creating, moving, or changing the status of a lane with the `chief-of-staff` or `coordinator` slug or the `chief_pm` or `coordinator` role requires a verified Cloudflare Access owner assertion on an M4 lane route.

## Weekly lane plan drafts

Use `ostrom plan draft --stdin-json` on the private socket or send the same JSON to `POST /v1/plans` over that socket. Set `lane` to the roster slug and `weekStart` to a Monday UTC date. Pass `expectedRevisionId: null` for a new plan, or the current proposed revision ID for an edit. Supply an `author` label, `requestId`, and `changeReason` with the `objective` and ordered `keyResults`. Optional `scopeRefs` hold commitment or scope references.

The draft write takes a SQLite writer lock with `BEGIN IMMEDIATE` before checking the current revision and appends in the same transaction. A stale predecessor returns HTTP 409, including when a different request has already created the first revision. A retry with the same normalized input and change reason returns the original revision, even if the head has advanced. The pair `(author, requestId)` is shared across plans. The caller supplies `author` for attribution only. Any approval would require separate verified evidence of who approved it.

Each key result has an `id`, `title`, `metricName`, `metricUnit`, numeric `target`, `comparison` (`>=`, `<=`, `=`, `>`, or `<`), and `evidence` definition or source. Use `evidenceCheckDate` for the planned UTC date or null if unknown. Optional `goalId` and `checkpointId` link existing records. A `declaredCurrent` value includes a number in `value`, an `observedAt` timestamp, and a `source` or linked checkpoint. The revision carries the declared value and reports measured progress as unknown.

Drafts stay pending. Use `ostrom plan list --week YYYY-MM-DD` with a Monday UTC date to retrieve plan heads. Pass `nextCursor` to `--cursor` for the next page, and restart the list after a generation conflict. Use `ostrom plan show <id> --revision ID` to retrieve the revision's canonical content, schema version, SHA-256 digest and draft attribution.

Version 1 hashes the UTF-8 bytes of compact, code-ordered JSON from `JSON.stringify` and returns lowercase hexadecimal. Version 1 does not use RFC 8785 (JCS) key sorting. The serializer builds the envelope and nested objects in the field order defined in [weekly-plans.ts](../src/platform/weekly-plans.ts), regardless of input key order. It preserves array order and string content, defaults omitted `scopeRefs` to an empty array, renders missing nullable key-result fields as `null`, normalizes numeric `-0` to `0`, and converts `observedAt` to ISO UTC with milliseconds. The digest covers the normalized content, including the schema version, plan, revision, lane and predecessor IDs. Draft attribution, the request ID, the change reason and the creation timestamp are stored separately.

Schema 59 adds two plan tables. To roll back to a schema 58 daemon and retain draft history, follow the [stopped database-copy procedure](running.md#prepare-a-stopped-rollback-from-schema-58-to-57) with source version 59 and target version 58. Remove only marker 59 from the prepared copy and keep both plan tables, indexes and triggers. Restore that copy using the standard rollback script. Reapplying schema 59 retains the existing plan identities and revisions. Schema 60 adds alert-condition state; roll back to schema 59 with the [schema-60 procedure](running.md#prepare-a-stopped-rollback-from-schema-60-to-59), removing only marker 60 and retaining alert rows. Reapplying schema 60 preserves that state.

## Shadow identity

Register keys on the private socket with `POST /v1/identity/keys`. Supply the lane slug as `lane`, the base64 Ed25519 DER SubjectPublicKeyInfo as `publicKeySpkiB64`, and its lowercase SHA-256 hex digest prefixed with `ed25519-` as `keyId`. The optional `agentId` is reserved for future binding. A lane can have multiple active keys during rotation. Revoke an old key with `POST /v1/identity/keys/:keyId/revoke`. The read endpoint accepts optional `lane` and `status` filters.

Sign the following eight UTF-8 lines with Ed25519. Join them with LF and omit a trailing LF.

```text
ostrom-write-intent/v1
<AUDIENCE>
<METHOD>
<PATH_AND_QUERY>
<BODY_SHA256_HEX>
<TIMESTAMP>
<NONCE>
<KEY_ID>
```

The audience is the configured instance ID (`OSTROM_INSTANCE_ID`, default `ostrom-platform`). Use the uppercase method, the exact request target as sent including any query and percent-encoding, and the lowercase SHA-256 hex digest of the raw body bytes. Hash zero bytes for an empty body.
Send the signing key ID, Unix timestamp in decimal seconds without leading zeros, 32-character lowercase hex nonce, and standard base64 signature as single values in `X-Ostrom-Key-Id`, `X-Ostrom-Timestamp`, `X-Ostrom-Nonce`, and `X-Ostrom-Signature`. The allowed clock skew is 300 seconds. The server remembers accepted key and nonce pairs in memory for 10 minutes, with replay tracking reset by a restart.

`GET /v1/identity/shadow` counts observed capability write audits, including failed writes, over 24 hours and seven days. Historical audits without shadow data are excluded. Existing authorization and write outcomes apply independently of signature verification. The audit stores the shadow status, key ID, and registered lane ID.

To roll back to a v51 daemon, stop the daemon and back up the database. Run `DELETE FROM platform_schema_version WHERE version = 52;` before starting v51. Keep the key registry and audit columns in place. Reapplying v52 preserves the keys and attribution history.

## Capabilities

| ID | Domain | Name | Mode | Permission | Tier | Binding | Operation | Description | CLI | Operator MCP | HTTP API | UI |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| CAP-01 | Status & Digest | `status_summary` | read | `public_status` | public | none | read | Read compact platform health and spend availability. Use --full for the complete report. | `status [--full]` | `status_summary` | `GET /v1/health/summary`<br>`GET /v1/dashboard` | Overview and health readouts |
| CAP-02 | Status & Digest | `read_latest_digest` | read | `public_status` | public | none | read | Read the digest for the requested window. | `digest [--window 01:00Z\|13:00Z\|weekly]` | `read_latest_digest` | `GET /v1/digest` | Digest window |
| CAP-03 | Lanes | `list_lanes` | read | `public_status` | public | none | read | List lanes and their current goals. | `lane list [--limit N]` | `list_lanes` | `GET /v1/lanes` | Lane directory |
| CAP-04 | Lanes | `lane_show` | read | `authenticated_reader` | scoped | none | read | Read one lane. | `lane show <slug>` | `lane_show` | `GET /v1/lanes/:slug` | Lane profile |
| CAP-05 | Lanes | `lane_detail` | read | `authenticated_reader` | scoped | none | read | Read lane activity and linked PRs. Defaults to 10 entries per section. | `lane detail <slug> [--limit N]` | `lane_detail` | `GET /v1/lanes/:slug/detail` | Lane timeline and PRs |
| CAP-06 | Lanes | `lane_create` | write | `operator_socket` | privileged | local | write | Create an ordinary lane. | `lane create --slug SLUG --name NAME [--role lane\|observer\|memory\|perception] [--priority N] [--owner-agent ID]` | `lane_create` | `POST /v1/lanes` | planned_p2 |
| CAP-07 | Lanes | `lane_update` | write | `operator_socket` | privileged | local | write | Update lane metadata or change the status of an ordinary lane. | `lane update <slug> [--name TEXT] [--status active\|paused\|archived] [--priority N]` | `lane_update` | `PATCH /v1/lanes/:slug`<br>`PUT /v1/lanes/:slug`<br>`POST /v1/lanes/:slug/status` | planned_p2 |
| CAP-08 | Goals | `list_goals` | read | `authenticated_reader` | scoped | none | read | List goals. | `goal get [slug]` | `list_goals` | `GET /v1/goals` | Lane directory goals |
| CAP-09 | Goals | `goal_get` | read | `authenticated_reader` | scoped | none | read | Read a lane goal and measured metric. | `goal get <slug>` | `goal_get` | `GET /v1/lanes/:slug/goal` | Lane goal from detail |
| CAP-10 | Goals | `goal_set` | write | `lane_owner` | scoped | lane | write | Set goal. | `goal set <slug> --statement TEXT --metric NAME --target N [--current N] [--unit TEXT]`<br>`                  [--week YYYY-MM-DD] [--plan JSON] [--approved-decision ID] [--metric-source TEXT]` | `goal_set` | `PUT /v1/lanes/:slug/goal`<br>`POST /v1/lanes/:slug/goal/self` | planned_p2 |
| CAP-11 | Goals | `goal_complete` | write | `lane_owner` | scoped | lane | write | Complete goal. | `goal complete <slug> [--week YYYY-MM-DD] [--current N]` | `goal_complete` | `POST /v1/lanes/:slug/goal/complete`<br>`POST /v1/lanes/:slug/goal/self` | planned_p2 |
| CAP-12 | Goals | `goal_audit` | read | `operator_socket` | privileged | local | read | Read goal audit history. | `goal audit [--lane <slug>] [--limit N]` | `goal_audit` | `GET /v1/goals/audit` | planned_p2 |
| CAP-13 | Goals | `goal_audit_drift` | write | `operator_socket` | privileged | local | write | Run goal drift audit. | `goal audit-drift [--dry-run] [--judge-config <path>]` | `goal_audit_drift` | `POST /v1/goals/audit-drift` | planned_p2 |
| CAP-14 | Decisions | `list_open_decisions` | read | `public_status` | public | none | read | List decisions and their options. | `decision list [--status STATUS] [--authority AUTHORITY] [--urgency URGENCY] [--lane SLUG] [--limit N]` | `list_open_decisions` | `GET /v1/decisions`<br>`GET /v1/hayek/decisions` | Owner inbox and history |
| CAP-15 | Decisions | `decision_show` | read | `authenticated_reader` | scoped | none | read | Read one decision. | `decision show <id>` | `decision_show` | `GET /v1/decisions/:id`<br>`GET /v1/hayek/decisions/:id` | Selected decision from inbox records |
| CAP-16 | Decisions | `decision_verify` | read | `authenticated_reader` | scoped | none | read | Verify decision by decision ID. | `decision verify <decision-id>` | `decision_verify` | `GET /v1/decisions/:id/verify` | planned_p2 |
| CAP-17 | Decisions | `decision_verify_audit` | read | `public_status` | public | none | read | Read a recorded owner decision's action and whether it is still active, by audit ID. | `decision verify <audit-id> [--action approved\|deferred]`<br>`  decision verify --audit <audit-id> [--action approved\|deferred]` | `decision_verify_audit` | `GET /v1/decisions/audit/:audit_id` | planned_p2 |
| CAP-18 | Decisions | `decision_create` | write | `lane_owner` | scoped | lane | write | Create decision. | `decision create --title TEXT --authority owner\|chief_pm --category CATEGORY --urgency URGENCY`<br>`                  --recommendation TEXT --requested-by ACTOR [--lane SLUG] [--evidence JSON] [--options JSON] [--expires-at ISO]` | `decision_create` | `POST /v1/decisions`<br>`POST /v1/decisions/self/create` | planned_p2 |
| CAP-19 | Decisions | `decision_resolve` | write | `lane_owner` | scoped | lane | write | Resolve or retract a lane's own decision. | `decision resolve <id> [--status resolved\|retracted] [--note TEXT]` | `decision_resolve` | `POST /v1/decisions/:id/self-resolve` | planned_p2 |
| CAP-20 | Decisions | `decision_answer` | write | `operator_socket` | privileged | local | write | Record approval or rejection on privileged socket. | `decision answer <id> --status approved\|rejected [--by ACTOR] --answer TEXT_OR_JSON [--rationale TEXT]` | `decision_answer` | `POST /v1/decisions/:id/answer`<br>`POST /v1/decisions/:id/decide` | planned_p2 |
| CAP-21 | Decisions | `decision_supersede` | write | `operator_socket` | privileged | local | write | Supersede decision. | `decision supersede <id> --by-decision ID [--by ACTOR] [--rationale TEXT]` | `decision_supersede` | `POST /v1/decisions/:id/supersede` | planned_p2 |
| CAP-22 | Checkpoints | `checkpoint_list` | read | `authenticated_reader` | scoped | none | read | List checkpoints. | `checkpoint list [--lane SLUG] [--kind KIND] [--since ISO] [--ref ID] [--limit N]` | `checkpoint_list` | `GET /v1/checkpoints` | Lane activity feed |
| CAP-23 | Checkpoints | `checkpoint_add` | write | `lane_owner` | scoped | lane | write | Add checkpoint. | `checkpoint add [--lane SLUG] --kind status\|shipped\|eta\|blocked\|ack --summary TEXT [--owner-line TEXT] [--evidence JSON] [--ref ID]` | `checkpoint_add` | `POST /v1/checkpoints/self` | planned_p2 |
| CAP-24 | Announcements | `announcement_list` | read | `authenticated_reader` | scoped | none | read | List announcements. | `announcement list [--unread] [--lane SLUG] [--include-expired] [--limit N]` | `announcement_list` | `GET /v1/announcements` | Announcement feed |
| CAP-25 | Announcements | `announcement_create` | write | `lane_owner` | scoped | lane | write | Publish announcement. | `announcement create --title TEXT --body TEXT [--lanes a,b\|all] [--priority info\|action] [--evidence JSON] [--expires-at ISO]` | `announcement_create` | `POST /v1/announcements/self` | planned_p2 |
| CAP-26 | Announcements | `announcement_read` | write | `lane_owner` | scoped | lane | write | Mark announcement read per lane. | `announcement read <id>` | `announcement_read` | `POST /v1/announcements/:id/self-read` | planned_p2 |
| CAP-27 | Policy & Reminders | `policy_list` | read | `authenticated_reader` | scoped | none | read | List policy rules. | `policy list` | `policy_list` | `GET /v1/policy/rules` | planned_p2 |
| CAP-28 | Policy & Reminders | `policy_events` | read | `authenticated_reader` | scoped | none | read | Read policy events. | `policy events [--rule CODE] [--lane SLUG] [--limit N]` | `policy_events` | `GET /v1/policy/events` | Open alerts from health |
| CAP-29 | Policy & Reminders | `reminder_list` | read | `authenticated_reader` | scoped | none | read | List reminders. | `reminder list [--source SOURCE] [--limit N]` | `reminder_list` | `GET /v1/reminders` | Reminders inbox |
| CAP-30 | Policy & Reminders | `reminder_sync` | write | `operator_socket` | privileged | local | write | Sync reminders. | `reminder sync --stdin-json` | `reminder_sync` | `POST /v1/reminders/sync` | planned_p2 |
| CAP-31 | Friction | `friction_list` | read | `authenticated_reader` | scoped | none | read | List friction. | `friction list [--status STATUS] [--kind KIND] [--limit N]` | `friction_list` | `GET /v1/friction` | Open friction |
| CAP-32 | Friction | `friction_add` | write | `operator_socket` | privileged | local | write | Record friction. | `friction log --kind KIND --summary TEXT [--lane SLUG] [--rule CODE] [--due-date YYYY-MM-DD] [--retro-date YYYY-MM-DD]` | `friction_add` | `POST /v1/friction` | planned_p2 |
| CAP-33 | Friction | `friction_update` | write | `operator_socket` | privileged | local | write | Update friction. | `friction update <id> [--status open\|kept\|reverted] [--kind KIND] [--due-date YYYY-MM-DD]`<br>`                  [--retro-date YYYY-MM-DD] [--summary TEXT] (at least one flag)` | `friction_update` | `PATCH /v1/friction/:id` | planned_p2 |
| CAP-34 | Budgets & Spend | `budget_list` | read | `authenticated_reader` | scoped | none | read | List budgets. | `budget list [--limit N]` | `budget_list` | `GET /v1/budgets` | Budget readout from health |
| CAP-35 | Budgets & Spend | `budget_set` | write | `operator_socket` | privileged | local | write | Set budget. | `budget set --scope team\|lane\|agent [--scope-id ID] --period daily\|weekly\|monthly`<br>`             --cap-usd N --warn-pct N [--source semon\|magpie] [--enabled true\|false]` | `budget_set` | `PUT /v1/budgets` | planned_p2 |
| CAP-36 | Budgets & Spend | `spend_summary` | read | `authenticated_reader` | scoped | none | read | Read spend summary. | `spend summary [--scope team\|lane\|agent] [--scope-id ID] [--period daily\|weekly\|monthly] [--source semon\|magpie]` | `spend_summary` | `GET /v1/spend/summary` | Spend by period |
| CAP-37 | Budgets & Spend | `spend_pricing_pilot` | read | `operator_socket` | privileged | local | read | Read pricing pilot report. | `spend pricing-pilot` | `spend_pricing_pilot` | `GET /v1/spend/pricing-pilot` | planned_p2 |
| CAP-38 | Semon & Factory | `semon_analytics` | read | `authenticated_reader` | scoped | none | read | Read Semon analytics. | `semon analytics` | `semon_analytics` | `GET /v1/semon/analytics` | Semon analytics |
| CAP-39 | Semon & Factory | `semon_parity` | read | `operator_socket` | privileged | local | read | Read Semon parity evidence. | `semon parity [--kind spend\|owner_interactions] [--limit N]` | `semon_parity` | `GET /v1/semon/parity` | planned_p2 |
| CAP-40 | Semon & Factory | `spend_query_semon` | read | `operator_socket` | privileged | local | read | Read native Semon team spend rollups. | `spend query-semon [--semon-bin <path>]` | E17 | E17 | planned_p2 |
| CAP-41 | Semon & Factory | `semon_sync` | write | `operator_socket` | privileged | local | write | Sync Semon analytics using operator-configured credentials. | `semon sync --base-url <https-url> --token-file <path> [--endpoints LIST] [--dry-run]` | `semon_sync` | `POST /v1/semon/sync` | planned_p2 |
| CAP-42 | Semon & Factory | `factory_analytics` | read | `authenticated_reader` | scoped | none | read | Read factory analytics. | `factory analytics [--range R] [--from ISO] [--to ISO] [--granularity G] [--tz TZ] [--summary]` | `factory_analytics` | `GET /v1/factory`<br>`GET /v1/analytics/summary` | Analytics views |
| CAP-43 | Semon & Factory | `owner_interactions_summary` | read | `authenticated_reader` | scoped | none | read | Read owner interaction rollups. | `owner-interactions summary` | `owner_interactions_summary` | `GET /v1/owner-interactions` | Owner interaction trend |
| CAP-44 | Semon & Factory | `pilot_attempts_list` | read | `authenticated_reader` | scoped | none | read | Read Worker pilot attempts. | `pilot-attempts list [--host H] [--job-kind K] [--tier T] [--bucket B] [--days N] [--limit N]` | `pilot_attempts_list` | `GET /v1/pilot-attempts` | Pilot aggregates from factory analytics |
| CAP-45 | Semon & Factory | `factory_sync_merges` | write | `operator_socket` | privileged | local | write | Sync merged PRs from tracked repositories. | `factory sync-merges [--tracked-repos-file <path>] [--days N]` | E17 | E17 | planned_p2 |
| CAP-46 | Adoption | `adoption_summary` | read | `authenticated_reader` | scoped | none | read | Read adoption summary. | `adoption summary` | `adoption_summary` | `GET /v1/adoption` | Adoption panel |
| CAP-47 | Adoption | `adoption_detail` | read | `authenticated_reader` | scoped | none | read | Read adoption detail. | `adoption detail --kind K --key KEY` | `adoption_detail` | `GET /v1/adoption/detail` | Adoption drill-down |
| CAP-48 | Adoption | `adoption_collect` | write | `operator_socket` | privileged | local | write | Collect adoption from configured sources. | `adoption collect [--products-config <path>] [--tokens-file <path>] [--first-party-file <path>]`<br>`                   [--kirzner-config <path>] [--kirzner-token-file <path>] [--feeds-config <path>]`<br>`                   [--posts-only \| --pages-only] [--now <iso>]` | E17 | E17 | planned_p2 |
| CAP-49 | Runs & Hosts | `host_list` | read | `authenticated_reader` | scoped | none | read | Read fleet host status. | `host list [--limit N]` | `host_list` | `GET /v1/hosts` | Fleet host readout |
| CAP-50 | Runs & Hosts | `wait_list` | read | `authenticated_reader` | scoped | none | read | Read open T3 waits. | `wait list [--limit N]` | `wait_list` | `GET /v1/waits` | Wait list from health |
| CAP-51 | Runs & Hosts | `pr_list` | read | `authenticated_reader` | scoped | none | read | Read linked T3 PRs. Defaults to 50 open PRs. | `pr list [--state open\|closed\|merged\|all] [--lane SLUG] [--limit N]` | `pr_list` | `GET /v1/prs` | Operations PR list |
| CAP-52 | Runs & Hosts | `github_pr_list` | read | `authenticated_reader` | scoped | none | read | Read GitHub PR checks. Defaults to 50 open PRs. | `github-pr list [--state open\|closed\|merged\|all] [--lane SLUG] [--limit N]` | `github_pr_list` | `GET /v1/github/prs` | Operations PR status |
| CAP-53 | Runs & Hosts | `agent_list` | read | `authenticated_reader` | scoped | none | read | List agents. | `agent list [--limit N]` | `agent_list` | `GET /v1/agents` | Fleet sessions from health |
| CAP-54 | Runs & Hosts | `run_list` | read | `authenticated_reader` | scoped | none | read | List operational records. Defaults to 50 active runs. Use Semon for execution history. | `run list [--active \| --all] [--lane SLUG] [--limit N]` | `run_list` | `GET /v1/runs` | Active and stalled runs |
| CAP-55 | Runs & Hosts | `run_link_semon` | write | `operator_socket` | privileged | local | write | Link run to a Semon session. | `run link-semon <run-id> --session-uid UID` | `run_link_semon` | `PUT /v1/runs/:id/semon-session` | planned_p2 |
| CAP-56 | M4 Owner Controls | `m4_hosts` | read | `authenticated_reader` | scoped | none | read | List orchestrator hosts and capabilities. | `m4 host list [--limit N]` | `m4_hosts` | `GET /v1/m4/hosts` | Control host list |
| CAP-57 | M4 Owner Controls | `m4_list_projects` | read | `verified_owner` | privileged | owner | read | List projects on a host. | E01 | E01 | `GET /v1/m4/hosts/:host/projects` | Project selector |
| CAP-58 | M4 Owner Controls | `m4_list_models` | read | `verified_owner` | privileged | owner | read | List models on a host. | E01 | E01 | `GET /v1/m4/hosts/:host/models` | Model selector |
| CAP-59 | M4 Owner Controls | `m4_list_sessions` | read | `verified_owner` | privileged | owner | read | List live sessions on a host. | E01 | E01 | `GET /v1/m4/hosts/:host/sessions` | Live session list |
| CAP-60 | M4 Owner Controls | `m4_operator_audit` | read | `verified_owner` | privileged | owner | read | Read operator audit. | E01 | E01 | `GET /v1/m4/audit` | Audit feed |
| CAP-61 | M4 Owner Controls | `m4_connector_settings` | read | `verified_owner` | privileged | owner | read | Read connector credential policy. | E01 | E01 | `GET /v1/m4/settings` | Settings card |
| CAP-62 | M4 Owner Controls | `m4_list_connector_pairings` | read | `verified_owner` | privileged | owner | read | List pending connector pairings. | E01 | E01 | `GET /v1/m4/connector-pairings` | Pairing queue |
| CAP-63 | M4 Owner Controls | `m4_request_confirmation` | write | `verified_owner` | privileged | owner | write | Request a confirmation. | E01 | E01 | `POST /v1/m4/confirmations`<br>`POST /v1/hayek/m4/confirmations` | Confirmation step |
| CAP-64 | M4 Owner Controls | `m4_resolve_decision` | write | `verified_owner` | privileged | owner | write | Resolve an owner decision (approve, defer, reject or reply). | E01 | E01 | `POST /v1/m4/decisions/:id/resolve`<br>`POST /v1/hayek/m4/decisions/:id/resolve` | Decision quick actions |
| CAP-65 | M4 Owner Controls | `m4_retract_decision` | write | `verified_owner` | privileged | owner | write | Retract an owner decision. | E01 | E01 | `POST /v1/m4/decisions/:id/retract` | planned_p2 |
| CAP-66 | M4 Owner Controls | `m4_start_pairing` | write | `verified_owner` | privileged | owner | write | Start direct host pairing. | E01 | E01 | `POST /v1/m4/hosts/pair/start` | Start pairing |
| CAP-67 | M4 Owner Controls | `m4_complete_pairing` | write | `verified_owner` | privileged | owner | write | Complete direct host pairing. | E01 | E01 | `POST /v1/m4/hosts/:host/pair/complete` | Complete pairing |
| CAP-68 | M4 Owner Controls | `m4_set_full_access` | write | `verified_owner` | privileged | owner | write | Enable or revoke full host access. | E01 | E01 | `POST /v1/m4/hosts/:host/full-access` | Full-access toggle |
| CAP-69 | M4 Owner Controls | `m4_unlink_host` | write | `verified_owner` | privileged | owner | write | Unlink host. | E01 | E01 | `POST /v1/m4/hosts/:host/unlink` | Unlink host |
| CAP-70 | M4 Owner Controls | `m4_update_settings` | write | `verified_owner` | privileged | owner | write | Update connector credential expiry cap. | E01 | E01 | `POST /v1/m4/settings` | Save expiry cap |
| CAP-71 | M4 Owner Controls | `m4_approve_connector_pairing` | write | `verified_owner` | privileged | owner | write | Approve connector pairing. | E01 | E01 | `POST /v1/m4/connector-pairings/approve` | Approve pairing |
| CAP-72 | M4 Owner Controls | `m4_deny_connector_pairing` | write | `verified_owner` | privileged | owner | write | Deny connector pairing. | E01 | E01 | `POST /v1/m4/connector-pairings/deny` | Deny pairing |
| CAP-73 | M4 Owner Controls | `m4_start_session` | write | `verified_owner` | privileged | owner | write | Start session. | E01 | E01 | `POST /v1/m4/sessions/start` | Start thread |
| CAP-74 | M4 Owner Controls | `m4_send_session` | write | `verified_owner` | privileged | owner | write | Send to session. | E01 | E01 | `POST /v1/m4/sessions/send` | Send message |
| CAP-75 | M4 Owner Controls | `m4_interrupt_session` | write | `verified_owner` | privileged | owner | write | Interrupt session. | E01 | E01 | `POST /v1/m4/sessions/interrupt` | Interrupt |
| CAP-76 | M4 Owner Controls | `m4_stop_session` | write | `verified_owner` | privileged | owner | write | Stop session. | E01 | E01 | `POST /v1/m4/sessions/stop` | Stop |
| CAP-77 | M4 Owner Controls | `m4_settle_session` | write | `verified_owner` | privileged | owner | write | Settle session. | E01 | E01 | `POST /v1/m4/sessions/lifecycle` | Settle |
| CAP-78 | M4 Owner Controls | `m4_unsettle_session` | write | `verified_owner` | privileged | owner | write | Unsettle session. | E01 | E01 | `POST /v1/m4/sessions/lifecycle` | Unsettle |
| CAP-79 | M4 Owner Controls | `m4_archive_session` | write | `verified_owner` | privileged | owner | write | Archive session. | E01 | E01 | `POST /v1/m4/sessions/lifecycle` | Archive |
| CAP-80 | M4 Owner Controls | `m4_unarchive_session` | write | `verified_owner` | privileged | owner | write | Unarchive session. | E01 | E01 | `POST /v1/m4/sessions/lifecycle` | planned_p2 |
| CAP-81 | Decisions | `decision_link_goal` | write | `operator_socket` | privileged | local | write | Link or clear a decision’s follow-up goal. | `decision link-goal <id> --goal <goal-id\|none>` | `decision_link_goal` | `POST /v1/decisions/:id/follow-up-goal` | planned_p2 |
| CAP-82 | Lanes | `lane_set` | write | `operator_socket` | privileged | local | write | Create or update a lane in the organization roster. Owner flags apply on creation. Path and repository lists use commas. | `lane set <slug> [--name TEXT] [--status active\|paused\|archived] [--role lane\|observer\|memory\|perception]`<br>`         [--owner-agent ID\|none] [--owner-host H] [--owner-env-id E] [--owner-thread-id T] [--owner-harness HARNESS]`<br>`         [--group NAME\|none] [--priority N] [--parked-reason TEXT\|none] [--project-paths LIST] [--repositories LIST] [--silent-hours N\|default]` | `lane_set` | `PUT /v1/lanes/:slug/roster` | planned_p2 |
| CAP-83 | Lanes | `lane_checkin` | read | `authenticated_reader` | scoped | none | read | Read lane activity, goals, checkpoints, open owner items, and thread context. OSTROM_SILENT_LANE_HOURS defaults to 24. | `lane checkin [--silent-hours N] [--include-parked] [--limit N]` | `lane_checkin` | `GET /v1/lanes/checkin` | planned_p2 |
| CAP-84 | Lanes | `roster_render_peers` | read | `authenticated_reader` | scoped | none | read | Render the roster as a peers.md table. | `roster peers [--limit N]` | `roster_render_peers` | `GET /v1/roster/peers` | planned_p2 |
| CAP-85 | Lanes | `lane_nudge_candidates` | read | `authenticated_reader` | scoped | none | read | List silent lanes with a registered owner thread and no active runs. | `lane nudges [--silent-hours N] [--limit N]` | `lane_nudge_candidates` | `GET /v1/lanes/nudges` | planned_p2 |
| CAP-86 | Hayek | `hayek_submit_deep_request` | write | `hayek_service_token` | privileged | service | write | Submit an untrusted guest Deep Request for owner approval, or return the existing decision on retry. | E18 | E18 | `POST /v1/hayek/m4/deep-requests` | Owner inbox |
| CAP-87 | Hayek | `hayek_get_deep_request` | read | `hayek_service_token` | privileged | service | read | Read the decision status of a guest Deep Request. | E18 | E18 | `GET /v1/hayek/m4/deep-requests/:request_id` | E18 |
| CAP-88 | Semon & Factory | `control_model_health` | read | `authenticated_reader` | scoped | none | read | Read whole-system health, current shadow advisories and recent advisory history. | `control-model health [--json]` | E19 | `GET /v1/control-model/health` | Analytics Health tab |
| CAP-89 | Semon & Factory | `control_model_evaluate` | write | `operator_socket` | privileged | local | write | Evaluate R1–R6 and append the shadow advisory results. There is no actuation. | `control-model evaluate [--json]` | E19 | `POST /v1/control-model/evaluate` | E19 |
| CAP-90 | Semon & Factory | `control_model_advisories` | read | `authenticated_reader` | scoped | none | read | Read the append-only shadow advisory log, newest first. | `control-model log [--rule R1..R6] [--limit N] [--json]` | E19 | `GET /v1/control-model/advisories` | Analytics Health tab, recent shadow log |
| CAP-91 | Owner log | `owner_log_entries` | read | `verified_owner` | privileged | owner | read | Search live owner-log entries and read their linked decision IDs. | E20 | E20 | `GET /v1/owner-log/entries` | E20 |
| CAP-92 | Owner log | `owner_log_entry` | read | `verified_owner` | privileged | owner | read | Read a live owner-log entry and its linked decision IDs. | E20 | E20 | `GET /v1/owner-log/entries/:entry_id` | E20 |
| CAP-93 | Owner log | `owner_log_gaps` | read | `verified_owner` | privileged | owner | read | Read gaps in owner-log coverage. | E20 | E20 | `GET /v1/owner-log/gaps` | E20 |
| CAP-94 | Owner log | `owner_log_privacy` | write | `verified_owner` | privileged | owner | write | Update an entry’s privacy in Semon. | E20 | E20 | `PUT /v1/owner-log/entries/:entry_id/privacy` | E20 |
| CAP-95 | Owner log | `owner_log_link_decision` | write | `verified_owner` | privileged | owner | write | Link a live owner-log entry to an Ostrom decision. | E20 | E20 | `POST /v1/owner-log/entries/:entry_id/decisions/:decision_id` | E20 |
| CAP-96 | Owner log | `owner_log_unlink_decision` | write | `verified_owner` | privileged | owner | write | Remove an owner-log entry’s link to an Ostrom decision. | E20 | E20 | `DELETE /v1/owner-log/entries/:entry_id/decisions/:decision_id` | E20 |
| CAP-97 | Lanes | `eta_start` | write | `lane_writer` | scoped | lane | write | Start a task ETA with a server timestamp. A retry with the same initial estimate and goal returns the existing task. | `eta start --lane <slug> --task <id> --est-min <N> [--goal <id>] [--json]` | E21 | `POST /v1/eta/start` | E21 |
| CAP-98 | Lanes | `eta_update` | write | `lane_writer` | scoped | lane | write | Revise the current estimate for an open task. | `eta update --lane <slug> --task <id> --est-min <N> [--json]` | E21 | `POST /v1/eta/update` | E21 |
| CAP-99 | Lanes | `eta_done` | write | `lane_writer` | scoped | lane | write | Complete a task ETA with a server timestamp. A retry with the same wait details returns the existing task. | `eta done --lane <slug> --task <id> [--wait-min <N> --wait-reason owner\|ci\|review] [--json]` | E21 | `POST /v1/eta/done` | E21 |
| CAP-100 | Lanes | `eta_report` | read | `authenticated_reader` | scoped | none | read | Read ostrom.eta/v1 with overdue open tasks and slip counts over the last five completions per lane. | `eta report [--lane <slug>] [--json]` | E21 | `GET /v1/eta` | E21 |
| CAP-101 | Shadow Identity | `identity_key_register` | write | `operator_socket` | privileged | local | write | Register an Ed25519 public key for a lane on the private socket. | E22 | E22 | `POST /v1/identity/keys` | E22 |
| CAP-102 | Shadow Identity | `identity_key_revoke` | write | `operator_socket` | privileged | local | write | Revoke an active lane key on the private socket. | E22 | E22 | `POST /v1/identity/keys/:keyId/revoke` | E22 |
| CAP-103 | Shadow Identity | `identity_key_list` | read | `authenticated_reader` | scoped | none | read | List registered lane public keys and their status. | E22 | E22 | `GET /v1/identity/keys` | E22 |
| CAP-104 | Shadow Identity | `identity_shadow_summary` | read | `authenticated_reader` | scoped | none | read | Read ostrom.identity-shadow/v1 attribution counts over 24 hours and seven days. | E22 | E22 | `GET /v1/identity/shadow` | E22 |
| CAP-105 | Lanes | `lane_move` | write | `lane_owner` | scoped | lane | write | Move an ordinary lane to a T3 thread and record its previous owner. | `lane move <slug> --to t3:<host>/<env>/<thread> [--harness claude\|codex\|antigravity]` | `lane_move` | `POST /v1/lanes/:slug/move` | planned_p2 |
| CAP-106 | Lanes | `roster_snapshot` | read | `authenticated_reader` | scoped | none | read | Read the versioned roster snapshot as raw JSON, with optional ETag revalidation. | `roster snapshot [--if-none-match ETAG]` | E23 | `GET /v1/roster/snapshot` | E23 |
| CAP-107 | Lanes | `owner_lane_create` | write | `verified_owner` | privileged | owner | write | Create a lane using a verified Cloudflare Access owner assertion. | E01 | E01 | `POST /v1/m4/lanes` | planned_p2 |
| CAP-108 | Lanes | `owner_lane_move` | write | `verified_owner` | privileged | owner | write | Move a lane using a verified Cloudflare Access owner assertion. | E01 | E01 | `POST /v1/m4/lanes/:slug/move` | planned_p2 |
| CAP-109 | Lanes | `owner_lane_status` | write | `verified_owner` | privileged | owner | write | Change a lane status using a verified Cloudflare Access owner assertion. | E01 | E01 | `POST /v1/m4/lanes/:slug/status` | planned_p2 |
| CAP-110 | Lanes | `owner_lane_group` | write | `verified_owner` | privileged | owner | write | Change a lane group using a verified Cloudflare Access owner assertion. | E01 | E01 | `POST /v1/m4/lanes/:slug/group` | planned_p2 |
| CAP-111 | Messages | `message_send` | write | `lane_owner` | scoped | lane | write | Send a durable lane inbox message. | `message send --to <lane-slug> --kind <kind> [--re <id>] [--eta <ISO-8601>] [--client-request-id <key>] [--body <text>]` | `message_send` | `POST /v1/messages/send` | planned_p2 |
| CAP-112 | Messages | `message_ack` | write | `lane_owner` | scoped | lane | write | Acknowledge a lane inbox message. | `message ack <id>` | `message_ack` | `POST /v1/messages/:id/ack` | planned_p2 |
| CAP-113 | Messages | `message_list` | read | `authenticated_reader` | scoped | none | read | List lane inbox messages. | `message list [--inbox] [--unread] [--lane <slug>] [--status queued\|leased\|acked\|dead] [--limit <N>]` | `message_list` | `GET /v1/messages` | planned_p2 |
| CAP-114 | Messages | `manager_pause` | write | `operator_socket` | privileged | local | write | Pause inbox routing for a lane and wait for its in-flight sends to settle. | `manager pause <slug> [--json]` | E24 | `POST /v1/managers/:slug/pause` | planned_p2 |
| CAP-115 | Messages | `manager_resume` | write | `operator_socket` | privileged | local | write | Resume inbox routing for a lane. | `manager resume <slug> [--json]` | E24 | `POST /v1/managers/:slug/resume` | planned_p2 |
| CAP-116 | Products | `product_list` | read | `authenticated_reader` | scoped | none | read | List product cards. | `product list` | `product_list` | `GET /v1/products` | planned_p2 |
| CAP-117 | Products | `product_show` | read | `authenticated_reader` | scoped | none | read | Read a product card by ID. | `product show <id>` | `product_show` | `GET /v1/products/:id` | planned_p2 |
| CAP-118 | Weekly Plans | `weekly_plan_list` | read | `authenticated_reader` | scoped | none | read | List weekly lane plan drafts for a UTC week. | `plan list --week DATE [--lane SLUG] [--limit N] [--cursor CURSOR]` | `weekly_plan_list` | `GET /v1/plans` | planned_p2 |
| CAP-119 | Weekly Plans | `weekly_plan_show` | read | `authenticated_reader` | scoped | none | read | Read a weekly lane plan or an exact revision. | `plan show <id> [--revision ID]` | `weekly_plan_show` | `GET /v1/plans/:id` | planned_p2 |
| CAP-120 | Weekly Plans | `weekly_plan_draft` | write | `operator_socket` | privileged | local | write | Append a pending weekly lane plan revision. | `plan draft --stdin-json` | E26 | `POST /v1/plans` | planned_p2 |
| CAP-121 | Lanes | `current_state` | read | `authenticated_reader` | scoped | none | read | Read the canonical current-state audit and data-gap report. | `current state [--as-of ISO_TIMESTAMP]` | `current_state` | `GET /v1/current-state` | planned_p2 |

## External OAuth MCP tools

| Tool | Description |
| --- | --- |
| `status_summary` | Read compact platform health and spend availability. Use --full for the complete report. |
| `list_lanes` | List lanes and their current goals. |
| `list_open_decisions` | List decisions and their options. |
| `decision_verify` | Read a recorded owner decision's action and whether it is still active, by audit ID. |
| `read_latest_digest` | Read the digest for the requested window. |

## Lifecycle and compatibility commands

| CLI | Description | Scope |
| --- | --- | --- |
| `daemon serve [--socket <path>] [--db <path>] [--hosts-config <path>] [--tokens-dir <path>]`<br>`               [--connector-listen <loopback:port>] [--connector-host <hostname[,hostname...]>]`<br>`               [--http-listen <loopback:port> --http-tokens-file <path>]`<br>`               [--github-poll-ms N] [--semon-bin <path>]`<br>`               [--tracked-repos-file <path>] [--t3-state-db <path>] [--local-host-id ID]`<br>`               [--repo-merge-poll-ms N] [--owner-interaction-poll-ms N]` | Start the platform API and pollers. | E02 |
| `daemon dashboard [--socket <path>] [--port <port>]  (default 0: pick an available port)`<br>`                   [--host <ip>] [--read-only]`<br>`                   [--public-url <https://...> [--token-file <path>]`<br>`                    [--cf-access-team-domain <https://...> --cf-access-aud <audience>]`<br>`                    [--hayek-cf-access-aud <audience>]`<br>`                    [--allowed-decision-origins <https://origin[,https://origin...]>]]`<br>`                   [--review-dir <path>] [--owner-log-db <path>] [--owner-log-dsn-file <path>]`<br>`                   (allowed decision origins default to OSTROM_ALLOWED_DECISION_ORIGINS; OSTROM_REVIEW_DIR overrides the review directory default)` | Serve the dashboard proxy. | E03 |
| `daemon status-mcp --public-url <https://...> [--socket <path>] [--port 0] [--state-dir <path>] [--oauth-dsn-file <path>]` | Start the sanitized OAuth status MCP transport. | E04 |
| `token create --id <consumer-id> --scopes <scope[,scope...]> --tokens-file <path> [--tenant <tenant-id>] [--lane <slug> \| --owner-host <host-id>] [--reminder-sources <source[,source...]>] [--owner-interaction-hosts <host-id[,host-id...]>]` | Save an HTTP token hash and print the bearer token once. | E02 |
| `mcp [--db <path> \| --socket <path>] [--local]` | Start the operator MCP server over stdio. | E04 |
| `daemon status-mcp-approve [--state-dir <path>] [--oauth-dsn-file <path>] [--ttl-sec 600]` | Mint an approval for an external status connector. | E05 |
| `auth t3 <host-id> --pairing-code <code> [--hosts-config <path>] [--tokens-dir <path>]` | Save a T3 read credential. | E07 |
| `decision outbox-auth [--t3-url URL] [--t3-oauth-origin ORIGIN] [--t3-token-path PATH]`<br>`                       [--callback-port PORT] [--timeout-sec SEC]` | Authorize decision outbox delivery. | E09 |
| `decision outbox-revoke [--t3-url URL] [--t3-oauth-origin ORIGIN] [--t3-token-path PATH]` | Revoke decision outbox delivery credentials. | E09 |
| `rollup interactions collect --host HOST_ID [--t3-db <path>] [--pilot-attempts]` | Collect local owner interaction telemetry. | E14 |
| `rollup interactions record --stdin-json` | Record owner interaction telemetry. | E14 |
| `rollup pilot-attempts record --stdin-json` | Record Worker pilot telemetry. | E14 |
| `spend record-rollup --rollup JSON` | Record a spend rollup. | E14 |
| `spend record-digest-cost --stdin-json` | Record a Semon digest cost report. | E14 |
| `spend record-pricing-pilot --stdin-json` | Record a Semon pricing pilot report. | E14 |
| `goal-self set <slug> --thread <threadId> --statement TEXT --metric NAME --target N`<br>`                       [--current N] [--unit TEXT] [--week YYYY-MM-DD] [--plan JSON] [--approved-decision ID] [--metric-source TEXT]` | Set goal. | CAP-10 |
| `goal-self complete <slug> --thread <threadId> [--week YYYY-MM-DD] [--current N]` | Complete goal. | CAP-11 |
| `goal-self --stdin-json` | Set goal. Complete goal. | CAP-10, CAP-11 |
| `decision-self --stdin-json` | Create decision. Resolve or retract a lane's own decision. | CAP-18, CAP-19 |
| `checkpoint show <id>` | Read one checkpoint by ID. | CAP-22 |
| `checkpoint-self --stdin-json` | Add checkpoint. | CAP-23 |
| `announcement-self --stdin-json` | List announcements. Publish announcement. Mark announcement read per lane. | CAP-24, CAP-25, CAP-26 |
| `connect --help (operator and systemd use only)` | Pair or renew the outbound connector. | E08 |
| `connect --daemon` | Run the outbound connector process. | E06 |
| `connector check` | Check outbound connector configuration. | E08 |
| `telegram --help (loopback trial)` | Open the Telegram loopback trial CLI. | E10 |

## Scoped exceptions

| ID | Surface | Rationale |
| --- | --- | --- |
| E01 | Verified-owner M4 operations and Hayek owner routes | M4 owner controls require verified Access identity. Session and decision controls also use owner-initiated confirmations. The Hayek server proxy verifies the owner before forwarding its limited set of routes. |
| E02 | Platform daemon and HTTP token provisioning | Starts the platform API and pollers, or provisions a local HTTP credential. |
| E03 | Dashboard process | Starts the dashboard proxy. |
| E04 | MCP transports | Starts the external OAuth status listener or the operator stdio server. |
| E05 | Status MCP approval and OAuth routes | Issues or exchanges external connector credentials. |
| E06 | Connector daemon | Runs the outbound connector process. |
| E07 | T3 auth | Saves a local read credential for a host. |
| E08 | Connector pairing, renewal, diagnostics and edge protocol | Operates the local host connector. Owner-side approvals are covered by E01. |
| E09 | Decision outbox auth and revocation | Provisions or revokes delivery credentials. |
| E10 | Telegram loopback trial | Trial submission and delivery status. |
| E11 | External-Agent Inbox trial | Private trial CLI, test-owner socket, and trial-only M4 action variants. |
| E12 | Legacy ticket loop and daemon | The audit covers the current platform interfaces. |
| E13 | Classic dashboard, browser shell and liveness probe | Legacy UI, browser-local state, static delivery and machine liveness. |
| E14 | Raw telemetry and spend ingest | Local collectors and producer uploads are scoped out. Query views remain in scope. |
| E15 | Raw PR and adoption ingest | Upload routes and internal source-specific collectors are scoped out. User-triggered collectors are covered by E17. |
| E16 | Native iOS M1 preview | The read-only preview is paused and excluded from active UI coverage. |
| E17 | Host-local CLI collectors | CAP-40, CAP-45 and CAP-48 depend on local commands or files. There is no HTTP or MCP trigger for the complete operation. |
| E18 | Hayek guest Deep Request intake and status | The Hayek portal calls these HTTP endpoints with its Cloudflare Access service token. The owner reviews the resulting card in the decision inbox. |
| E19 | Control Model shadow readouts and evaluation | Shadow health and history are available through authenticated HTTP, CLI, and the dashboard. Manual evaluation is available on the private operator socket and records only advisory results. |
| E20 | Owner-log decision index | Owner-log routes and pointers are excluded from agent MCP, status MCP, status bundles, and digests. The dashboard verifies Cloudflare Access and the custody check gates private reads and writes. |
| E21 | Task ETA producer | Task ETA writes and reports are available through the CLI and HTTP API. |
| E22 | Shadow identity | Key administration and shadow reporting use the HTTP API. |
| E23 | Roster snapshot transport | Sync clients use raw HTTP response bytes and conditional reads. |
| E24 | Manager inbox routing controls | Pausing and resuming inbox routing require direct operator access to the private socket. |
| E25 | Dashboard Recent and seen receipts | Recent is a dashboard view. Seen receipts require a verified same-origin dashboard viewer. |
| E26 | Weekly plan drafts | Draft writes use the private operator socket. Each accepted new draft appends a revision with asserted author attribution as its audit record. Retries and rejected attempts append neither a revision nor a capability audit entry. |
