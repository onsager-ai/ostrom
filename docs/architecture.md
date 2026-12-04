# Architecture

Ostrom’s platform is a control plane for the operator’s background agents. The control plane owns
platform records and orchestration; the agent SDKs own their loops, Semon reads their sessions,
T3 Code provides the operator’s foreground workspace, and GitHub remains the source of work and
the reply channel. The browser dashboard is a read-only operator view except for explicitly
authorized Inbox decisions.

## System context

```mermaid
flowchart TB
  Owner["Owner PWA / mobile / desktop"] -->|"Cloudflare Tunnel; Access JWT verified at edge and by dashboard"| Dashboard["Control-plane host: ostrom-dashboard.service"]
  Dashboard --> Platform["ostrom-platform.service: ConnectorHub; T3HostSupervisor; DecisionOutbox; Policy Observer; pollers"]
  Status["ostrom-status-mcp.service"] --> Platform
  Platform -->|"platform.sqlite, schema v39"| DB[("SQLite WAL database")]
  Platform <-->|"outbound reverse WebSocket connectors"| Workers["Worker hosts: T3 Code servers; outbound connectors"]
  Workers --> Semon["Semon: session reader"]
  Platform <-->|"GitHub API: poll, PR and issue state, replies"| GitHub["GitHub"]
  Platform -.->|"optional loopback Prometheus / Alertmanager via hostMetricsReader"| Metrics["Host metrics services"]
```

Cloudflare Access authenticates browser traffic at the edge, and `ostrom-dashboard.service` also
verifies the edge-issued Access JWT locally with `cloudflareAccessVerifier`. The platform APIs still
enforce their own authorization and write policy. `ConnectorHub` maintains connections initiated
outward by worker connectors, so workers behind NAT can receive approved actions.
`T3HostSupervisor` reconciles host connectivity and T3 state. `DecisionOutbox` retries delivery of
recorded owner Inbox decisions to the single configured Chief PM / Chief of Staff session
(`threadId` and `environmentId`), not arbitrary lanes. Optional host metrics are fail-soft and
never block dashboard reads.

## Runtime and deployment

```mermaid
flowchart TB
  Timers["Periodic timers: health probe; adoption collector; spend and interaction rollups"] --> Platform["ostrom-platform.service"]
  Platform --> Dashboard["ostrom-dashboard.service: PWA shell and API"]
  Platform --> MCP["ostrom-status-mcp.service"]
  Browser["Browser: service worker; ostrom-shell-v27 cache scope"] --> Dashboard
  CI["Push to main CI: check + pwa-gate pass for candidate SHA"] --> Promote["scripts/promote-ostrom.mjs"]
  Promote --> Backup["SQLite backup and quick_check"]
  Backup --> FastForward["Clean checkout; git merge --ff-only"]
  FastForward --> Restart["Restart selected units; verify health"]
  Restart -.->|"on failure: rollback SHA and database backup"| Rollback["Rollback procedure"]
```

Promotion verifies that `check` and `pwa-gate` passed in the same successful push-to-`main` CI run
for the exact SHA. It then backs up the SQLite database, fast-forwards the clean checkout, restarts
the selected units, and verifies health. The documented rollback restores the previous checkout
and, when needed for a schema change, the database snapshot.

## Components and boundaries

| Component | Owns | Boundary |
| --- | --- | --- |
| `ostrom-platform.service` | SQLite platform records, polling, policy observation, host supervision, connector hub, decision delivery | Does not own agent SDK loops or session transcripts |
| `ostrom-dashboard.service` | PWA shell and read-only dashboard APIs | Browser writes are limited to endpoints with explicit authorization |
| `ostrom-status-mcp.service` | Read-only status tools for platform data | Does not expose T3 session control |
| Worker hosts | Native T3 Code server and outbound connector process | Connections are initiated outward; workers may be behind NAT |
| Semon | Native session discovery and reading | Ostrom stores session pointers, not transcript copies |
| GitHub | Issues, pull requests, CI state, and public reply channel | Remains the source of repository work and events |
| SQLite `platform.sqlite` | Ostrom-owned records and migration history (schema v39) | Separate from worker runtime state and session files |
| Prometheus / Alertmanager | Optional host and alert readouts | Loopback-configured, cached for 30 seconds, and fail-soft |

See also [Platform](platform.md), [Dashboard](dashboard.md), and [Running Ostrom](running.md).
