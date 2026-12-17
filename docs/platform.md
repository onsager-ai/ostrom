# Ostrom Management Platform

Status: accepted direction, 2026-11-27.

## 1. Purpose and positioning

T3 Code is already good at session execution, worktrees, and local agent orchestration. Ostrom does not rebuild T3 Code or mirror its thread UI. Instead, Ostrom is the **management platform above T3 and other runtimes**, turning the operator's team policy and the Chief PM's manual coordination loop into durable, queryable, enforceable platform state:

1. **Decision Inbox (top priority):** One structured inbox for owner and Chief PM decisions, carrying evidence, a recommendation, options, authority tier, and urgency. Once answered, each decision is immutable and addressable by ID so Managers verify authorization directly instead of relying on quoted chat text.
2. **Lanes, Goals, and Weekly Plans:** Every workstream has a one-sentence goal, one number (current and target), an owner-approved weekly plan batch linked to its approval `decision_id`, and attached agents.
3. **Policy Engine:** Encodes rules from the operator's team policy, starting in `observe` mode (flagging breaches and logging friction): two-failure stop, authority routing (`owner` vs `chief_pm`), PR green-CI requirement, host limits, and registered automation only.
4. **Budgets and Spend:** Per-lane and team-wide caps and alerts backed by Semon (and later Magpie), keeping list estimates, source-reported USD, and billed USD distinct (`null` means unknown/unpriced, never `0`).
5. **Health, Stalls, and Friction (absorbing Sentinel):** Cross-host connector health, stalled or waiting runs (`needs_input`, `approval`, silent turns, repeated failures), and the daily adaptive friction log tracking owner interventions per day.
6. **Owner Digest:** Deterministic 01:00Z and 13:00Z digests plus weekly review summaries generated directly from platform state.

Under this management core sit pluggable **connectors**—starting read-only with **T3 Code** (M0/M2), followed by **GitHub** and **Semon** (M3), then **Magpie**, **Kiro**, **Antigravity**, and **Codex** (M4+).

## 2. Architecture

```
            ┌──────────────────────────────────────────────────────────┐
            │            Ostrom Management Core (on the platform host)             │
            │  Decision Inbox · Lanes & Goals · Policy & Friction      │
            │  Budgets & Spend · Health & Stalls · 01:00Z/13:00Z Digest│
            │        SQLite WAL · Unix-Socket API · CLI · Loopback UI  │
            └───────────────────────────▲──────────────────────────────┘
                                        │ normalized facts (read-only first)
   ┌──────────────┬───────────────┬─────┴─────────┬──────────────┬──────────────┐
   │ T3 Connector │ Semon Adapter │ GitHub CLI    │ Magpie / Kiro│ Antigravity /│
   │ (/mcp, M0)   │ (ASI spend,M3)│ (PR/CI, M3)   │ (post-M3)    │ Codex (later)│
   └──────────────┴───────────────┴───────────────┴──────────────┴──────────────┘
```

### Command line

Run `ostrom --help` for platform commands. `ostrom goal get <slug>` reads the lane's latest goal.
`ostrom goal get` lists the latest unfinished goal for each active lane. In a Manager session,
`ostrom goal set` and `ostrom goal complete` use `T3CODE_THREAD_ID` to check lane ownership and
record the caller in the goal audit.

Manager commands use the local platform socket when present. On another machine, set `OSTROM_REMOTE`
to the SSH destination or use the existing `~/.config/ostrom/goal-remote.json` configuration
(`OSTROM_GOAL_CONFIG` overrides the path). That file accepts `sshTarget`, `remoteNode`, and
`remoteCli`. The remote CLI defaults to `ostrom-platform` during rollout. Explicit `--db` and
`--socket` options select local administration.

The systemd examples continue to use the `ostrom-platform` alias during rollout. Its bare daemon
verbs and the existing rollup commands remain accepted. `ostrom-platform` and `ostrom-goal` will
remain until the AWB v0.3 shell-gate allowlist ships. T3 read-only pairing remains on
`ostrom-platform auth t3` during this transition. The `ostromd` client is now `ostrom-legacy`,
which remains on its existing soak-cleanup removal plan.

Connector setup and checks are commands on the `ostrom` CLI: `ostrom connect` and
`ostrom connector check`. They are not `ostrom-platform` commands.

Lane updates use `ostrom checkpoint add|list|show` and
`ostrom announcement create|list|read` commands. Their Unix-socket API is
`/v1/checkpoints` and `/v1/announcements`; the caller identity determines the lane for writes.
Checkpoints are append-only: SQLite triggers reject updates, deletes, and replacement inserts.
Announcements are pull-based, with per-lane read receipts in `announcement_reads`.

Use these standalone forms with the Workbench shell allowlist.

```text
ostrom checkpoint show <id> [--json]
ostrom checkpoint list [--lane SLUG] [--kind KIND] [--since ISO] [--limit N] [--json]
```

`show` takes one positional ID and reads `GET /v1/checkpoints?id=<id>`. A missing or extra
operand exits 2. A checkpoint ID with no matching record exits 1 with `Checkpoint not found`.
`list` accepts both `--option value` and `--option=value`. It defaults to 20 records and accepts
limits from 1 through 200. The API applies filters before the limit and orders by creation time,
then by ID, both descending.

Shipped checkpoints require `--owner-line` in the CLI and `ownerLine` in MCP and HTTP.
Write one plain sentence of at most 15 words that names the product and the change, with a
short caveat when it affects the reader. Put hashes, IDs, internal codes, and links in the
technical summary or evidence. Use `evidence.prUrl` or a GitHub pull request URL as the reference
to link the change. Recent can group checkpoints across lanes when their linked PRs resolve to
the same merge commit observed by Ostrom on GitHub. When that observation is unavailable, a full
commit hash in structured `evidence.mergeSha` groups checkpoints with the same claimed hash
within the same lane.
An earlier shipment without an owner line appears if its linked PR has a readable title.
Earlier shipments without a readable title remain in the lane's checkpoint log.

Home's Recent feed defaults to the past 24 hours. The 7-day range includes older updates,
and Show more reveals up to 100 rows in the selected range. Incidents use the policy event
and host monitoring feeds. A host warning or critical alert stays in the history for seven
days after it started if Ostrom observed it firing. The linked detail preserves the original alert.
Pending owner decisions and delegated decision outcomes link to the existing decision records.

Verified dashboard viewers have separate seen states. Opening a row marks that event seen.
Mark all seen covers the rows currently loaded in the selected range, including rows revealed by
Show more. The request carries those event keys, so events arriving during the write stay new.
Viewing one range leaves events outside the loaded rows unseen. Bearer-only previews can read
Recent without recording receipts.

## Current implementation notes

See [Architecture](architecture.md) for the current component map. `ConnectorHub` accepts
connections initiated outward by worker connectors; `T3HostSupervisor` reconciles configured
worker hosts and their T3 state. `DecisionOutbox` retries recorded owner Inbox decisions to the
single configured Chief PM / Chief of Staff session, selected by `threadId` and `environmentId`;
it does not route decisions to arbitrary lanes.

On a complete T3 host reconciliation, lane owners can sync from matching T3 threads. Ostrom waits
for host listings, uses only a unique live top-level thread whose title matches the active lane,
and preserves a current live owner. Partial or ambiguous listings do not change ownership.

The dashboard service verifies the edge-issued Cloudflare Access JWT locally with
`cloudflareAccessVerifier`, in addition to edge verification. Optional host metrics are enabled by
`OSTROM_PROMETHEUS_URL` and `OSTROM_ALERTMANAGER_URL`; the `hostMetrics` readout is cached for 30
seconds and unavailable metrics do not block dashboard reads.

The optional `semonMaterializeDaemon` field in `hostMetrics` reads the Prometheus restart counter
for Semon's materialize daemon:

```promql
increase(fleet_systemd_unit_restarts_total{scope="user",unit="semon-materialize-daemon.service"}[1h])
```

Ostrom reads the restart threshold from the Prometheus alert rule
`SemonMaterializeDaemonRestartLoop`. The dashboard shows a firing alert even when the restart
counter has no sample. A missing rule leaves the threshold unknown without blocking host metrics.

`GET /v1/semon/analytics` includes a bounded `tasks` summary from Semon `tasks` v1 (up to 100 task
rows and 100 lane summaries) and a compact `spend` summary. Each task row is enriched with a matched
lane (by matching the T3 owner-agent `externalRef`), plus `replyCount` and canonical `pricingStatus`
(`exact`, `partly_priced`, or `not_priced`). The spend summary carries the snapshot, totals, and pricing
coverage rather than returning the full source report.

`AnalyticsSummary["quality"]["feedbackLoops"]` is computed from existing Semon task and pilot
reports, Ostrom owner-decision records, and GitHub merge records joined to dispatches. It reports
Worker session duration, owner decision wait, task turnaround, and dispatch-to-merge durations for
the requested range and its prior comparison range, including median, p90, sample count, and a
cause. No separate feedback-loop store is added.

The dated quality audit is fresh when its latest valid `asOf` timestamp is no more than seven days
old. `parseQualityAuditAsOf` reads each audit's `asOf`, and `qualityAuditFreshness` selects the
latest valid timestamp and checks that seven-day limit. `/v1/analytics/summary` exposes this as
`quality.auditFreshness`. When
`OSTROM_QUALITY_AUDITS_PATH` is set, `sourceFreshness` also includes `quality:audits` in the
`quality` group, with the audit age or the reason it is missing, unreadable, or stale.

The `#lane/<slug>` view includes that lane's Checkpoints, and `#lanes` includes active
Announcements. Home has a compact announcement strip. Checkpoint and announcement feeds retain
their saved data when offline or when a live request returns 502.

Migration 39 adds `retro_action` as a friction-entry kind, with its due-date and retro-date fields.
The dashboard detects the browser's local IANA timezone and sends it on calendar-day requests as
`?tz=<IANA>`.

### How T3 Code fits as an element
- T3 Code is one runtime connector (`src/connectors/t3/`) feeding normalized `agent`, `run`, `waiting_input`/`waiting_approval`, and `pr.watch_wake` facts from configured hosts.
- T3's `(environmentId, threadId, runId)` stays strictly separate from Ostrom's `agent.id` / `run.id` and Semon's `session_uid`. A long-lived T3 thread can switch native sessions across runs, so Ostrom never equates a T3 `threadId` with a provider native session ID.
- Host `/mcp` origins remain strictly configuration-driven (never hardcoded in the repository). Node TLS + read-only OAuth remain to be exercised once owner approvals are granted at M1/M2.
- The T3 connector restricts calls at compile time and runtime to read-only MCP tools (`t3_environment_read`, `t3_project_list`, `t3_thread_list`, `t3_thread_read`, `t3_pending_request` `list`/`read`, `list_thread_pull_requests`) plus outbound SEP-3415 `events/stream` and `events/poll`. Any write path (webhook alerts, `t3_thread_send`, launches) requires separate Chief PM approval.
- Because T3's in-memory `MilestoneHub` holds 1,000 events and resets on server restart, any disconnect, `Gap`, or `truncated: true` triggers a full per-host reconciliation pass from thread reads.

### Isolation from `ostromd` and host footprint
- Runs on the configured platform host as a standalone user systemd unit (`ostrom-platform.service`, `Nice=10`, `MemoryMax=256M`, target `<60 MB` RSS, near-zero CPU).
- Uses Node `>=24.22.2` built-ins (`node:sqlite`, `node:http`, `node:crypto`, `fetch`), zero new runtime npm dependencies, and zero frontend build steps.
- Uses its own SQLite WAL database (`$XDG_STATE_HOME/ostrom/platform.sqlite`) and Unix socket (`$XDG_RUNTIME_DIR/ostrom/platform.sock`, mode `0600`), completely isolated from other services.
- Viewed via a loopback-only web bridge over an SSH tunnel using the per-run 256-bit bearer-fragment and `Host`/`Origin` security model from [`docs/dashboard.md`](dashboard.md).

## 3. Core data model

Forward-only `STRICT` SQLite WAL migrations (`src/platform/migrations.ts`):

| Table | Role and key columns |
|---|---|
| `lane` | Workstream container: `id`, `slug` (unique), `name`, `status` (`active\|paused\|archived`), `owner_agent_id`, `priority_rank`, `created_at`, `updated_at`. |
| `goal` | Weekly lane contract (per the operator's team policy, §2): `id`, `lane_id`, `statement` (one sentence), `metric_name`, `metric_unit`, `metric_current`, `metric_target`, `week_start`, `weekly_plan_json`, `approved_decision_id` (FK -> `decision`, nullable until approved), `updated_at`. |
| `decision` | Durable approval inbox (per the operator's team policy, §1, §4, Rule 4a): `id`, `lane_id` (nullable), `authority` (`owner\|chief_pm`), `category` (`spending\|credentials\|infra_network\|release\|direction\|policy_exception\|weekly_plan\|owner_action\|routine`), `urgency` (`incident\|blocking_today\|digest`), `title`, `evidence_json`, `recommendation`, `options_json`, `status` (`pending\|approved\|rejected\|superseded\|expired`), `requested_by`, `decided_by`, `answer_json`, `rationale`, `superseded_by_id`, `created_at`, `decided_at`. **Immutable once decided** (enforced in code and by SQLite `BEFORE UPDATE` trigger; answered rows may only transition to `superseded` with `superseded_by_id`). Accompanied by append-only `decision_event`. |
| `policy_rule` | Executable policy definitions (per the operator's team policy, §3, §6): `id`, `code` (unique: `two_failure_stop`, `authority_routing`, `pr_green_ci`, `host_limits`, `registered_automation_only`), `source_ref`, `mode` (`observe\|gate`, defaults to `observe`), `params_json`, `enabled`, `updated_at`. Paired with `policy_event` and `friction_entry` (`kind`: `correction\|repeated_ask\|owner_intervention\|gate_block\|policy_break`, `status`: `open\|selected\|kept\|reverted`). |
| `budget` | Caps and warning thresholds: `id`, `scope_kind` (`team\|lane\|agent`), `scope_id`, `period` (`daily\|weekly\|monthly`), `cap_usd`, `warn_pct`, `spend_source` (`semon\|magpie`), `enabled`, `updated_at`. |
| `spend_snapshot` | External spend records keyed by Semon `session_uid` (never by T3 `thread_id`): `session_uid`, `source`, `input_tokens`, `output_tokens`, `cached_tokens`, `usd_est`, `source_reported_usd`, `billed_usd`, `coverage`, `snapshot_id`, `as_of`, `observed_at`. All monetary fields are nullable (`null` = unknown/unpriced, never `0`). |
| `agent` | Managed actor across runtimes: `id`, `role` (`chief_pm\|manager\|worker\|sentinel`), `lane_id` (nullable), `connector_kind` (`t3\|semon\|github\|magpie\|kiro\|antigravity\|codex`), `host_id`, `external_ref`, `label`, `status` (`active\|idle\|waiting\|offline\|unknown`), `last_seen_at`, `updated_at`. |
| `run` | Execution unit: `id`, `agent_id`, `lane_id` (nullable), `connector_kind`, `host_id`, `external_run_ref`, `status` (`running\|waiting_input\|waiting_approval\|completed\|failed\|interrupted\|cancelled\|stalled`), `model`, `started_at`, `completed_at`, `failure_count`, `waiting_detail_json`, `semon_session_uid` (nullable; resolved strictly on exact `(origin_namespace, native_harness, native_session_id)` via Semon `dim_session`, never guessed from repo/branch/time or double-attributed from parent sidecars), `updated_at`. |

## 4. Decision Inbox contract (M1 top priority)

### Platform concepts

- A **proposal** asks a decider to choose. Its requester or coordinator prepares the recommendation, options, evidence, and scope. Assigned authority records who is expected to answer. A **decision** records the answer, its author, time, and rationale where available. A deferral leaves the underlying choice open. Superseded and retracted records belong to history, with the original answer and any recorded status change.
- A **goal** captures a result to achieve and how to measure it. A weekly goal can cite the decision that approved its plan. A decision can link to a follow-up goal. The goal's completion describes delivery against that goal.
- An **instruction** directs work under existing authority. A **delivery receipt** records that the message reached a delivery stage. An **acknowledgement** records that a recipient acknowledged it. These records describe the instruction and its handling. Authorization comes from the decision and its applicable verification path.
- A **checkpoint** records operational evidence such as progress, a blocker, or a shipment. It can cite an artifact or another record for context. Checkpoints and chat excerpts carry no decision authority. Linking decisions to exact chat provenance remains open.

The Decision Inbox eliminates informal relay errors where approvals live only in chat transcripts:

1. **File:** A Manager or Chief PM submits a decision (`ostrom decision create` / `POST /v1/decisions`) specifying `authority`, `category`, `urgency`, `title`, `evidence`, `recommendation`, and `options`. Rules in §1 of the operator's team policy determine whether `authority` must be `owner` or `chief_pm`.
2. **Route:** `incident` and `blocking_today` owner decisions surface immediately for Chief PM escalation; `digest` decisions batch into the next 01:00Z / 13:00Z digest.
3. **Answer:** The authorized decider records the answer once (`ostrom decision answer <id>` / `POST /v1/decisions/:id/decide`), stamping `decided_by`, `decided_at`, `answer`, and `rationale`. The SQLite trigger blocks any later edit to those fields. **M1 trust boundary:** the write Unix socket (bound inside a `0700` directory with `0600` socket permissions) and direct SQLite database are restricted to the trusted operator/Chief PM OS account; `decided_by` is an operator attestation rather than an authenticated multi-tenant identity. Multi-principal write access requires derived caller identity before granting Managers write access to `/answer`.
4. **Verify:** Before executing gated work, any Manager or automation runs `ostrom decision verify <id> --json` (or `GET /v1/decisions/:id`). Exit code `0` means `status === "approved"`; any other state (`pending`, `rejected`, `superseded`, `expired`, or not found) exits non-zero (Repository Rule 4: a refusal is not a success). Weekly-plan approvals (`goal.approved_decision_id`) must reference an `approved` `weekly_plan` decision for that lane (or team-wide) and are cleared whenever a plan is modified without a new approval.

### Find decisions

Open **Decisions → Owner history** to search by title or decision ID and filter by answer authority, status, category, or lane. It opens on recorded owner answers. Choose **Any or unanswered** to include proposals. Verified owner answers have a recorded owner confirmation from a supported channel. A legacy owner answer can also be explicitly attributed to `owner` in the stored record. A recorded actor may have entered someone else’s answer. Assignment to a delegate and an actor name alone leave answer authority unknown. Current records lack evidence of delegation, so the Delegated filter returns no rows. The history shows assignment and attribution separately, with supersession or retraction status alongside the original answer. Use the existing verification commands before acting on an approval.

```sh
ostrom decision list --answered-by owner --category direction --search release --limit 20
ostrom decision list --history --authority owner --status pending --lane product --limit 20
ostrom decision show <id> --history
```

`--authority` filters the proposal's assigned authority and `--answered-by` filters recorded attribution. `--status` filters the current outcome. Search matches a literal substring of title or ID, case-insensitive for ASCII characters. Filters apply across history before the row limit. `--history` or `--answered-by` sorts by recorded status-change or answer time, with creation time for unanswered proposals and decision ID for ties. Use `--offset` for the next page.

The existing list route accepts `view=history`, `answeredBy`, `status`, `category`, `q`, `laneId`, `limit` (1–200), and `offset`. The decision detail route also accepts `view=history` to show history and stored goal references. Restricted dashboard searches use only the displayed title and ID and omit answer attribution. The external status MCP keeps its existing sanitized decision feed.

### Owner answers from the dashboard

Configure the platform daemon with the existing Cloudflare Access team domain and audience, a single address in `OSTROM_M4_OWNER_EMAILS`, and that owner's verified Cloudflare Access subject in `OSTROM_M4_OWNER_SUB`. Use `OSTROM_M4_CHIEF_PM_SESSION_ID` and `OSTROM_M4_CHIEF_PM_ENVIRONMENT_ID` for the fixed recipient. The daemon sends through the loopback T3 MCP origin (`OSTROM_T3_URL`) and the mode-0600 credential file (`OSTROM_T3_TOKEN_PATH`). Their defaults match the local connector.

Approve, Defer, and Retract require two steps. A confirmation lasts two minutes. Requests may also set an earlier answer deadline with `ostrom decision create --expires-at <ISO timestamp>`. Ostrom records the answer, actor, audit, and outgoing message together before delivery. A retraction supersedes the original audit and invalidates it for new goal links. Generic thread sends remain blocked from the same recipient.

Use `ostrom decision verify <audit_id> --json` or the read-only status MCP tool `decision_verify` with `audit_id` to verify a message. The underlying audit route is `GET /v1/decisions/audit/:auditId` on the private socket. For an approval, check `action`, `active`, and the other audit fields against the message. An audit lookup succeeds for any matching record, including a retracted approval, so check `active` before relying on it. The SHA-256 covers canonical JSON containing `title`, `recommendation`, and `options`.

#### Lane inbox delivery

Owner writes default to the legacy T3 sender. `OSTROM_DECISION_OUTBOX_INBOX_ENABLED=1` pins new events to the lane inbox at commit. Existing events keep their recorded paths and request IDs. Inbox events wait until the roster has exactly one active lane with role `chief_pm` and that lane has an enrolled owner environment and thread. The shared router sends to that endpoint when `OSTROM_INBOX_ROUTER_ENABLED=1`. A failed enqueue leaves the event pending for the existing decision outbox cycle to retry. Only legacy events use the direct sender. If its configured environment or thread is missing, Ostrom records one `decision_delivery_failed` policy event per pending legacy notice and keeps the notice retryable.

The inbox body contains the decision ID, action, notice ID (`wb_msg_id`), audit ID, audit digest, decision time and display title. A retraction includes the original audit and notice IDs and a nullable reason. Its inbox reply reference also uses the original notice ID, including for a legacy original. The title and reason carry a `text` field with at most 200 and 500 Unicode code points, respectively. When cut, each field also carries `truncated: true` and the SHA-256 (`sha256`) of its full stored UTF-8 text. The Chief of Staff checks the decision and notice against the Ostrom audit and its digest before acting, reads the decision from Ostrom for the full answer, and waits if Ostrom cannot be reached.

An inbox event counts as delivered when the decision outbox reconciles the router's `queued_at_t3` receipt. A local inbox row or acknowledgment alone leaves the event pending. A dead inbox row produces a `decision_delivery_failed` policy event. The audit, original notice linkage and decision delivery status remain available after inbox body pruning.

To roll back new writes, unset `OSTROM_DECISION_OUTBOX_INBOX_ENABLED`. Keep the inbox router and current binary running if you need the pinned backlog to settle before downgrading. A notice is settled once its queue receipt is reconciled as delivered or its dead inbox row is reconciled with a recorded failure event. For a binary downgrade to schema 55, stop the daemon and remove only schema marker 56, retaining the table and its data. The older sender selects legacy pending rows. Inbox notices that have yet to settle, including those with an unreconciled queue receipt, remain stranded until re-upgrade.

## 5. Spend adapter boundary (Semon PM contract)

Agreed against `onsager-ai/semon@4dd600fc/docs/design/asi-store.md`:
- Query only through supported Semon interfaces (`semon query schema` + `semon query sql` or local stdio MCP) against an authorized materialized ASI snapshot—never open private SQLite/DuckDB files directly.
- Read `fact_session` per qualified session or `fact_step` exclusive rows for windows; never sum both and never count copied rows.
- Verified materialized ASI data currently resides outside the platform host, and the Fly pilot is on hold. Therefore M1–M2 expose a read-only `SpendSource` interface returning `unavailable` until a scoped aggregate-only handoff is approved (no general SQL/Viewer owner token or raw logs in Ostrom).

M3 enables GitHub polling with `serve --github-poll-ms 60000`. It reads open or watched GitHub.com PRs using the operator's existing `gh` credentials and reports polling errors as unavailable checks. The observer does not change GitHub state. A PR with no checks stays pending.

Enable Semon with `serve --semon-bin <path>` only against the authorized aggregate source. The adapter queries `fact_session` for run-linked Semon UIDs. Exact native-session lookup is available only when the required identity columns are exposed in `dim_session`. A missing match or ambiguous result leaves the run unlinked. The T3 run projection lacks native provider session IDs. A trusted operator can attest an independently verified link with `run link-semon <run-id> --session-uid <uid>`.

Budget windows start at UTC midnight, Monday for weekly budgets and the first of the month for monthly budgets. A session is counted once per scope, in the window of its earliest linked run with a start time in that scope. Session totals are attributed to that window. For each session, caps and warnings use billed USD if known, then source-reported USD, then estimated USD. The evaluator records the count of sessions using each metric and leaves all three original totals separately visible. With incomplete coverage, a known total can trigger an alert, but a lower subtotal leaves an existing alert open until coverage is complete or the budget is disabled. Unlinked runs, missing prices, and failed refreshes count against coverage. A failed refresh preserves the last available snapshot with stale coverage.

## 6. Milestones and verification

All typechecks (`npm run typecheck`) and tests (`npm test`) run in GitHub Actions CI only—never locally. Every milestone ships through a PR with green CI and an independent Worker diff review; stop and escalate after two CI failures.

- **M0 (2026-11-27):** Read-only T3 connector (`src/connectors/t3/`)—MCP client, SEP-3415 poll/stream, PKCE OAuth, `0600` token store, CI tests.
- **M1 (2026-11-28):** `docs/platform.md`, 7-entity SQLite store (`src/platform/store.ts`), Decision Inbox + Lane/Goal/Policy/Budget Unix-socket API (`src/platform/api.ts`) and CLI (`ostrom-platform`), CI tests. Deliver exact 3-host OAuth approval steps to Chief PM upon merge.
- **M2 (2026-11-29 — First Live Demo):** T3 connector supervisor (3 hosts + restart/gap reconciliation), Policy Observer (`two_failure_stop`, authority routing, friction log), Health/Stall checks (absorbing Sentinel), 01:00Z/13:00Z Digest generator, loopback + SSH-tunnel static UI, and `ostrom-platform.service`.
- **M3 (2026-11-30 – 12-01):** GitHub CLI connector (PR/CI failure counts), Semon Spend adapter (once scoped aggregate handoff is approved), budget caps/alerts, soak ahead of 12-02 review.
- **M4 (post-12-02, gated on Chief PM approval):** Write paths (webhook alerts, controlled sends, `gate` policy mode) plus Magpie, Kiro, Antigravity, and Codex connectors.
  - **M4a:** [Two-way Telegram bot proposal](telegram-hub-proposal.md), opt-in after the 2026-12-02 soak review.

## Open-source adoption collector

Run the collector as the same user as the platform service so it can write through the private Unix
socket. It reads GitHub repository, traffic, and issues endpoints and the public npm downloads
endpoint. The socket accepts snapshots, while the dashboard and Status MCP expose read-only data.
The preview and local digest show individual products. Status MCP exposes aggregate counts.

The read-only fine-grained PATs cover all repositories in `onsager-ai` and `crawlab-team`.
The [committed product list](../contrib/adoption/products.json) and a repository metadata check
requiring `private === false` define the collection boundary. The collector requests each listed
repository directly and refuses to collect its metrics if the check fails. Add each new product
through a PR to the config. `laneSlug` and `npmPackage` are optional. Use `@scope/package` for
scoped npm packages.

Keep personal GitHub logins in the optional host-local `~/.config/ostrom/adoption-first-party.json`
(under `$XDG_CONFIG_HOME/ostrom` if configured). It accepts an array of logins or an object with a
`firstPartyLogins` array. Use `--first-party-file <path>` to select a different file. The collector
uses an empty list when the default file is absent and reports an error for a missing explicit
file or invalid contents. It merges these logins with any shared and per-product `firstPartyLogins`
in the products config and compares them case-insensitively. It stores only outside issue and PR
totals, with bots and repository insiders excluded. A full fifth page from the GitHub issues
endpoint fails collection for that product because additional results may exist.

Use one fine-grained PAT per repository owner with
**Administration: Read-only**, **Metadata: Read-only**, **Issues: Read-only**, and
**Pull requests: Read-only**. Grant zero write scopes and set expiry to at most 90 days. Store
the JSON map from owner to PAT in `~/.config/ostrom/adoption-tokens.json` (or under
`$XDG_CONFIG_HOME/ostrom`) with mode `0600`. Create the file with `umask 077` before writing the
secrets. Never add the file to Git. If no explicit `--tokens-file` is provided, the collector
accepts `OSTROM_ADOPTION_TOKENS_JSON` as an alternative to the default file. The collector rejects
classic OAuth and classic PATs and uses only the adoption credentials.

Set a **90-day PAT renewal reminder** for each token. Rotate at least seven days before expiry,
every 90 days or sooner. For a token issued 2026-11-30 that expires 2027-02-28, renew by 2027-02-21.
Replace the token in the private file and verify a successful collection before revoking the old one.

First verify a manual run, then install the user timer and the committed product list.
Reinstall the list after a config change.
The service expects Node and `ostrom-platform` on its PATH. Set PATH in a user service drop-in
if they are installed elsewhere.

```sh
ostrom adoption collect --socket "$XDG_RUNTIME_DIR/ostrom/platform.sock" \
  --products-config contrib/adoption/products.json
ostrom adoption summary
install -D -m 0644 contrib/adoption/products.json \
  "${XDG_CONFIG_HOME:-$HOME/.config}/ostrom/contrib/adoption/products.json"
install -d ~/.config/systemd/user
install -m 0644 contrib/systemd/ostrom-adoption-collect.service \
  contrib/systemd/ostrom-adoption-collect.timer ~/.config/systemd/user/
systemctl --user daemon-reload
systemctl --user enable --now ostrom-adoption-collect.timer
systemctl --user list-timers ostrom-adoption-collect.timer
journalctl --user -u ostrom-adoption-collect.service
```

The timer runs daily at 04:10 UTC with up to two minutes of jitter. A partial run still records the
successful products and exits non-zero with the failed slugs. Fix the reported problem and rerun
the same command. A same-day rerun updates the snapshot and overlapping daily buckets. Check
`adoption summary --json` for the capture dates and history after a rerun.

Optional direct RSS/Atom and Bluesky author feeds can be added alongside Kirzner publications.
Pass `--feeds-config <path>` or set `OSTROM_ADOPTION_FEEDS_PATH`; this collection is additive and
does not replace the Kirzner publication sync.

By default, `ostrom semon sync` polls `spend`, `completeness`, `owner-interactions`, `tasks`,
`communication`, and `checkpoints` in sequence. Semon retired the pilot-attempts endpoint.
Ostrom can still read previously imported pilot-attempt snapshots.
`ostrom semon parity` reports parity for imported data.
Live Semon freshness defaults to 30 minutes and can be changed with
`OSTROM_SEMON_STALE_THRESHOLD_MINUTES`.

The guarded daily Semon pricing-pilot import is installed from
`contrib/systemd/ostrom-pricing-pilot-import.{sh,service,timer}`. It reads a two-hour UTC window;
the thermal gate's exit 75 defers that run without sending a report to Ostrom.

To import a Semon cost snapshot for the daily Owner Digest, run this from the host with the
installed Semon readout and access to the private Ostrom socket. The producer contract is
`semon-digest-cost/v1` from [Semon #819](https://github.com/onsager-ai/semon/pull/819).

```bash
(
  set -o pipefail
  agent-workbench ops thermal gate -- nice -n 19 ionice -c3 python3 \
    "$HOME/.local/share/semon/pricing/digest_cost_readout.py" --semon "$HOME/.local/bin/semon" \
    | ostrom spend record-digest-cost --stdin-json
)
```

Each UTC date keeps its latest snapshot. The 01:00Z and 13:00Z digests use that day's snapshot or
label a prior-date snapshot within 36 hours. The window spend ÷ PRs merged ratio uses tracked
GitHub merges for the snapshot's UTC dates. Semon v1 supplies a total token average for the previous seven days and
an input, output, and cache breakdown for the snapshot date.

GitHub traffic shows the latest complete Monday-aligned bucket available at collection time, or a
partial bucket if there is no complete one yet. npm and outside contributions cover the previous
seven complete UTC days. SQLite keeps daily GitHub traffic beyond the provider's retention window.
Rolling views and clone totals and deltas appear once the last 14 complete UTC days each have a
saved bucket. Week-over-week snapshot deltas need a baseline 7–10 days before the latest snapshot.
Traffic snapshot deltas also require complete weeks in both snapshots.

### Bluesky and Vercel snapshots from Kirzner

The daily adoption command pulls `GET /api/monitoring/summary` once when
`$XDG_CONFIG_HOME/ostrom/adoption-kirzner.json` exists. The default config directory
is `~/.config/ostrom`. `--kirzner-config <path>` selects a different file.

```json
{
  "baseUrl": "https://monitoring.example.test",
  "actors": [
    { "actor": "fixture-bluesky.example.test", "label": "Team Bluesky" }
  ],
  "uris": [
    { "uri": "at://did:plc:exampleactor1234567890ab/app.bsky.feed.post/abc123", "label": "Launch post", "productSlug": "fixture-app" }
  ],
  "projects": [
    {
      "projectSlug": "fixture-blog.example.test",
      "slug": "blog"
    }
  ]
}
```

Set `baseUrl` to the Kirzner HTTPS origin or supply `OSTROM_KIRZNER_BASE_URL` in the
collector's environment. Local development can use loopback HTTP. Store the Kirzner
`monitoring`-scope bearer token in `kirzner-monitoring-token.json` in the same default
config directory as `{ "token": "<token>" }` with mode `0600`. The collector also accepts
`OSTROM_KIRZNER_MONITORING_TOKEN` or an explicit `--kirzner-token-file <path>`.

Actors can be DIDs or handles. `uris` optionally selects individual posts and overrides
their labels and product slugs. Kirzner must already monitor those posts. The Vercel
`projectSlug` must match Kirzner's `project_slug`. Set the optional `slug` to Ostrom's
existing project slug to keep its SQLite history and detail links. Ostrom stores every path
Kirzner reports for the project's newest snapshot date. Remove the obsolete `pathPrefixes`
and `trackedPaths` keys from older Ostrom configs. The collector ignores both keys.
Configure Kirzner to track paths that should get snapshots even on days with no traffic.

A full `ostrom adoption collect` also syncs the posted publications from Kirzner. The
Adoption dashboard lists them under Publications. A supplied publication array replaces
the cached set, and an older Kirzner response that omits the array preserves the cache.
Socket collection uses the platform daemon's Kirzner environment and accepts the explicit
config and token file flags. With `--db`, the CLI uses its own environment.

Use `ostrom adoption collect --posts-only` for Bluesky or `--pages-only` for Vercel.
Source dates and unknown counts are preserved in SQLite. A failed pull leaves the cache
available and exits non-zero. Review dates with `ostrom adoption summary --json`.

During rollout, update both the daemon and the CLI used by `ostrom-adoption-collect.service`.
Keep the daily timer and the GitHub adoption files and flags. The service discovers the
Kirzner config and token by default. Replace any local overrides of the old collector flags
with the Kirzner flags or default paths. Move the legacy `adoption-vercel.json` outside
the active config directory so a rollback cannot resume direct Vercel collection.
