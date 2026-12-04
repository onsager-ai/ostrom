# Ostrom Management Platform

Ostrom is the management control plane above background agent runtimes. It owns platform records,
polling, policy observation, host supervision, decision delivery, and the operator dashboard. Agent
SDKs own the agent loop; Semon reads native sessions; GitHub supplies work and receives replies;
T3 Code provides the operator’s foreground workspace.

See [Architecture](architecture.md) for the system context, runtime, deployment flow, and component
boundaries.

## Runtime components

The control plane runs as three user systemd units: `ostrom-platform.service`,
`ostrom-dashboard.service`, and `ostrom-status-mcp.service`. `ConnectorHub` accepts reverse
WebSocket connections initiated by worker connectors, allowing workers behind NAT to stay
reachable without inbound host access. `T3HostSupervisor` reconciles configured worker hosts and
their T3 state. `DecisionOutbox` retries delivery of owner Inbox decisions to the configured Chief
PM or lane. The Policy Observer and pollers update platform facts; the status MCP exposes a
read-only interface.

The control plane stores its own records in SQLite WAL at `platform.sqlite` (current schema v39).
It stores references to native sessions, not transcripts. The dashboard is a PWA served through
Cloudflare Access. Edge authentication verifies Access JWTs; platform API authorization remains in
place behind the edge.

Optional Prometheus and Alertmanager host readouts are enabled with `OSTROM_PROMETHEUS_URL` and
`OSTROM_ALERTMANAGER_URL`. The `hostMetricsReader` caches results for 30 seconds and fails soft:
unavailable metrics do not block the API. When configured, `hostMetrics` appears in
`/v1/dashboard` and `/v1/health/summary`.

## Platform data and dates

Migration 39 adds retro actions to `friction_entry` with `kind=retro_action`, plus `due_date` and
`retro_date`. Use `ostrom friction update` to update those fields. Retro actions are excluded from
the daily friction count so planned follow-up work does not inflate observed friction.

Calendar-day grouping for `/v1/factory`, `/v1/analytics/summary`, `/v1/dashboard`, and
`/v1/health/summary` follows the viewer’s detected IANA time zone. The dashboard detects it with
`Intl.DateTimeFormat().resolvedOptions().timeZone` and sends it as `?tz=<IANA>`. Daily spend
rollups remain labeled and grouped in UTC because their source data is UTC-based. Adoption includes
daily GitHub Traffic API snapshots where available.

The main records include lanes and goals, decisions and decision events, policy rules and
friction, spend snapshots and rollups, agents and runs, worker hosts and connector state, GitHub
issue and pull request facts, owner interactions, and adoption snapshots. Database migrations are
forward-only and defined in `src/platform/migrations.ts`.

## Interfaces

- The dashboard API serves PWA data and narrowly authorized decision writes.
- The status MCP offers read-only platform status.
- The `ostrom-platform` CLI manages goals, friction, connector setup, and platform operations.
- Worker connectors initiate reverse WebSocket connections to `ConnectorHub`.
- GitHub polling and API calls provide issue, PR, and check state and deliver replies.
- Semon remains the session reader; Ostrom keeps session identifiers and runtime metadata.

Deployment, timers, promotion, and rollback steps are in [Running Ostrom](running.md).
