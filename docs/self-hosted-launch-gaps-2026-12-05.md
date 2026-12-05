# Ostrom self-hosted launch gaps

**Date** 2026-12-05 · **Baseline commit** `2ec299704b54447342bed7cd47d9bae02b754c53`

A first-time user with their own T3 Code hosts should be able to follow `README.md` and get Ostrom working in under 15 minutes. The maintainer's production instance should install and upgrade through the same public release path. This assessment covers single-owner self-hosting. Hosted service, multi-tenant operation and a public announcement are outside scope.

Source references are at the baseline commit. Live measurements and deploy dates come from the production audit summary. Dates are UTC.

## 1. The 1.0 production-readiness bar

**0/7 items have held for seven consecutive days as of 2026-12-05.** Uptime history covers 2.1 days, and four criteria rely on changes promoted today. The dates assume each criterion continues to pass throughout its hold.

| Item | Criterion | Current status (2026-12-05) | Days held | Earliest 7-day hold | Evidence |
| --- | --- | --- | --- | --- | --- |
| B1 | At least 99.5% monthly uptime and alerts within four minutes | Failing at 99.14% (1,492 of 1,505 probes), from `2026-12-03T08:51Z` to `2026-12-05T11:57Z`. All 13 failures were `platform_api: request timed out` at 5,000 ms or more: one on December 3, 11 on December 4 and one on December 5 at 11:55:01Z. Failures aligned with synchronous SQLite writes during T3 host reconciliation on the 34 MB database holding 16,842 runs and 5,115 agents. Fix the event-loop stall before starting the hold. The 2.1-day sample leaves monthly uptime and alert latency unverified. | 0 | About 2026-12-14 if the fix ships December 7 | Live `availability.jsonl` and `t3_host_state.last_reconciled_at` at 11:55:00Z on December 5. |
| B2 | Every metric displays its age and source, including stale data | Implemented in `2ec29970`, promoted at `2026-12-05T11:29Z`. | 0 full days | 2026-12-12 | Production promotion of `2ec29970`. |
| B3 | Use plain language throughout | Implemented for internal use in `2ec29970`. The public interface still shows internal operator names, “Chief of Staff,” “Fixed Nov baseline” and “Google AI Ultra · plan allocation.” | 0 full days internally. Public criterion failing. | 2026-12-12 internally. The public hold starts after cleanup. | `src/platform/dashboard-v2.html:3001,3017,3030,3039,3126,4828,1364,4012,4173`. |
| B4 | Zero overlap or clipping at 360 and 390 px in light and dark modes | Implemented in `2ec29970`, promoted at `2026-12-05T11:29Z`. CI passed 78/78 Chromium journeys, 78/78 WebKit journeys and 36/36 sidecar checks across the mobile layouts. | 0 full days | 2026-12-12 | CI run [47512939093](https://github.com/onsager-ai/ostrom/actions/runs/47512939093) and artifact [15930232278](https://github.com/onsager-ai/ostrom/actions/runs/47512939093/artifacts/15930232278). |
| B5 | Every deploy passes automated UX checks on the real deploy path | Enforced on three consecutive live deploys since December 3. The script requires a specific internal reviewer identity, so outside operators cannot use the same gate. | About 2 | 2026-12-10 | Live promotions of `f962c4fd`, `b172d359` and `2ec29970`. `scripts/promote-ostrom.mjs:65-66,89`. |
| B6 | Drill rollback in under two minutes | The December 3 drill restored service in 2.04 seconds. The promotion flow leaves SQLite backups in place, so 36 files now occupy about 847 MB. | About 2 since the drill | 2026-12-10 | Live rollback timing and backup inventory. `scripts/promote-ostrom.mjs`, `scripts/promote-ostrom-host.sh:64-81`. |
| B7 | Show the last data when offline or when a feed fails | `2ec29970` extended cached-feed preservation to the Tasks board at `/v1/semon/analytics`, avoiding a blank 502. Promoted at `2026-12-05T11:29Z`. | 0 full days | 2026-12-12 | Production promotion of `2ec29970` and Tasks board feed coverage. |

## 2. Master gap table

S is up to one day of work, M is two to three days, and L is four or more days. Calendar holds are additional.

| Gap | Evidence | Size | Blocks self-hosted launch? |
| --- | --- | --- | --- |
| [1.0 Bar] T3 reconciliation stalls the platform API | Live `availability.jsonl` shows 99.14% uptime (1,492/1,505 probes) against a 99.5% target. All 13 failures timed out at 5 seconds or more. The failure at `2026-12-05T11:55:01Z` aligns with `t3_host_state.last_reconciled_at` at 11:55:00Z. | M | Yes |
| [1.0 Bar] Seven-day stability hold stands at 0/7 | Live `goal` record `goal_998b7c7914ac`, probe history starting `2026-12-03T08:51Z` and production v32 deploy at `2026-12-05T11:29Z`. The hold takes calendar time after B1 is fixed and all criteria pass. | S | Yes, if D4 makes the 1.0 bar a launch gate |
| [Personal/Hardcoded] Digest cost per merge filters to maintainer repositories | `src/platform/digest-cost-lines.ts:98` accepts repositories from three hardcoded GitHub owners and silently drops other owners' repositories. | S | Yes |
| [Personal/Hardcoded] UI and store assume internal people and baselines | `src/platform/dashboard-v2.html:3001,3017,3030,3039,3126` names alert owners, `:4828` says “Delivered to Chief of Staff,” `:1364,4012` uses a fixed November baseline, and `:4173` assumes a Google AI Ultra plan. `src/platform/store.ts:80-82` sets `s5PromptBaselinePerDay = 53` from an internal brief, so a new install inherits someone else's benchmark. | S | Yes |
| [Personal/Hardcoded] Personal repository aliases and product lists ship as defaults | `src/platform/repo-aliases.ts:2-4`, `src/platform/lane-detail.ts:9-10`, `src/platform/dashboard-v2.html:3493`, `src/platform/dashboard.html:262`, `contrib/adoption/products.json:3-8`. The separate iOS bundle ID is in `apps/ios/app.json:9`. | S | Yes (runtime aliases) / No (iOS bundle ID) |
| [Personal/Hardcoded] Solo owners inherit the internal `chief_pm` hierarchy | `src/platform/m4-write-policy.ts:148-169` requires a Chief PM session for M4 writes and protects that target. `src/platform/m4-control.ts:265-268`, `src/platform/api.ts:645-663`, `src/platform/connector-check.ts:91-92` and `src/platform/migrations.ts:9,240` carry the hierarchy into control, outbox, connector checks and defaults. The internal flow uses `OSTROM_M4_CHIEF_PM_SESSION_ID` and `OSTROM_M4_CHIEF_PM_ENVIRONMENT_ID`. | M | Yes |
| [Personal/Hardcoded] Internal policy, tools and deployment conventions ship with the platform | `src/platform/migrations.ts:182-186,371,559` refers to internal policy sections. `src/platform/goal-cli.ts:14` names an AWB release. `src/platform/decision-outbox.ts:17` uses the internal message footer. `scripts/promote-ostrom.mjs:8,65-66,89`, `scripts/promote-ostrom-host.sh:5-17`, `scripts/rollback-ostrom-host.sh:5-17` and `contrib/systemd/ostrom-pricing-pilot-import.sh:4-6` assume the maintainer's deploy environment. `src/platform/host-metrics.ts:2-3,70` hardcodes the Prometheus unit and rule. | M | Yes (migrations, host metrics and goal CLI) / No (deploy and pilot scripts if kept outside the public path) |
| [Personal/Hardcoded] Docs, fixtures and screenshots contain internal references | The audit found 24 host/IP references (14 in docs, 10 in tests, zero in runtime), 13 personal references in docs and 11 legacy `docs/e2e-m3/*.png` captures with real sandbox handles or session IDs. `docs/running.md:306` gives a real GitHub App ID. Eleven `src/github/__snapshots__/status-card-*.md` files carry an internal Semon URL. | S | Yes (docs and screenshots on the public reading path) / No (test fixtures) |
| [Auth/Write-Path] Cloudflare Access required for browser writes and owner-only Control reads | `src/platform/api.ts:160-166,615-630`, `src/platform/cloudflare-access.ts:28-31`, `src/platform/m4-write-policy.ts:110-169`, `src/platform/dashboard.ts:188-231`, `src/platform/dashboard-v2.html:4845,6759`. With a local token or `--token-file`, decisions return `401 owner_identity_required`. Without Access configuration, owner-only pairing/audit reads and other M4 writes return `403 policy_unconfigured`. Zero Passkey/WebAuthn occurrences in `src/` means no built-in alternative. PR #908 (`bb2b335a`) replaced the owner JWT with a pinned Access subject. | L | Yes |
| [Auth/Write-Path] Static dashboard token and narrow Status MCP OAuth allowlist | `src/platform/dashboard.ts:66,339-358` loads the 64-hex token at startup with no TTL or hot rotation. `src/platform/status-mcp-oauth.ts:13-16` allows redirects only to ChatGPT/OpenAI domains. | M | Yes (owner auth and session expiry) / No (Status MCP OAuth) |
| [Install/First-Run] No public package, release artifact or container | `package.json:1-30` marks the package private and defines no package file list, exports or build step. It pulls both legacy agent SDKs, `@anthropic-ai/claude-agent-sdk` and `@openai/codex-sdk`, on every install. The Node floor is 24.22.2 (`.node-version:1`, `package.json:7-9`). Only `deploy/ostrom-platform.service` ships. The dashboard and Status MCP units, `ostrom-health-check` and a Dockerfile are absent. | M | Yes |
| [Install/First-Run] No unified config or init command | `src/platform/config.ts:20-136`, `src/platform/cli-transport.ts:9-30`, `src/platform/goal-drift.ts:71-95` and `src/platform/api.ts:574-699` expose at least nine config files and about 50 environment variables. Live uses 11 systemd units, four drop-ins and 11 config files, illustrating the setup a package must simplify. | M | Yes |
| [Install/First-Run] First T3 host has two setup paths | `platform-hosts.json` and hidden `ostrom-platform auth t3` set up read-only access (`src/platform/cli.ts:101,335`). `ostrom connect` covers interactive control (`src/platform/connector-cli.ts:13-31`). The CLI provides no command to show the connector's Ed25519 fingerprint. `#control/pairing` approval requires Access and the internal owner policy. | M | Yes |
| [Install/First-Run] Fresh SQLite state looks broken | Pairing and audit show 403s (`src/platform/dashboard-v2.html:7100,7272`). GitHub PRs, lane goals and adoption are marked missing with unknown cause (`src/platform/freshness.ts:238-246`, `src/platform/dashboard-v2.html:1923,3650-3651`). Lanes show “No task snapshot synced yet” (`:6217-6226`). Cost and quality show unavailable Semon and Google AI Ultra cards or missing dated audits (`:4077-4266`). These surfaces give a new user no setup path. | M | Yes |
| [Dependencies] Optional integrations affect defaults and core screens | The legacy Watchdog tries to read Semon by default (`OSTROM_DISABLE_SEMON_STALLS=false`, `src/ostromd/config.ts:127-129`) and its stall check fails without Semon. The digest emits “Semon cost readout unavailable” (`src/platform/digest.ts:176`, `src/platform/digest-cost-lines.ts:71`). Unconfigured Semon and audit cards remain visible (`src/platform/dashboard-v2.html:4077-4266,4703,6217-6226`). | S | Yes |
| [Docs/Security] README and platform docs omit a first-run path | The 14-line `README.md` says “Status: restarting” and describes only legacy `ostromd`. `SECURITY.md`, `CONTRIBUTING.md` and `docs/self-hosting.md` are absent. `docs/{architecture,dashboard,platform,running}.md` carry old cache/schema references or Access-only setup guidance. The documented service worker v27 and schema v39 trail code v31 and live schema v44. The 11 legacy M3 screenshots show the old daemon UI with real sandbox identifiers. There are zero current synthetic PWA screenshots. `LICENSE` is MIT. | M | Yes |
| [Dogfood] Production still upgrades from a Git checkout | Live upgrades use `scripts/promote-ostrom.mjs`, 11 units, four drop-ins and 11 config files. There are 36 unpruned backups (about 847 MB) and a failing `ostrom-spend-rollup.service` planned for retirement December 9 after the December 7 Semon parity readout. Cutover needs config translation, verified backup retention and rollback for the 34 MB live database (schema v44, 45 tables). | M | Dogfood only |

## 3. Hardcoded and personal values inventory

The audit summary gives the counts below. An em dash indicates an unavailable count. The categories count references or files as indicated and may overlap.

| Scanned category | Total | Runtime | Docs | Tests | Other | Classification |
| --- | --- | --- | --- | --- | --- | --- |
| Internal hosts and IPs | 24 | 0 | 14 | 10 | 0 | References. Docs on the install path need generic examples. |
| Personal names, handles and identifiers | — | — | 13 | — | — | Doc references. Runtime examples are listed below. |
| Legacy screenshots with real sandbox identifiers | 11 | 0 | 11 | 0 | 0 | PNG files in `docs/e2e-m3/`. Replace public screenshots with synthetic captures. |
| Internal Semon URLs in status-card snapshots | 11 | 0 | 0 | 11 | 0 | Snapshot files, counted once per file. |
| Personal repository aliases and product defaults | — | — | — | — | — | Runtime behavior and sample configuration. |
| Internal team, tooling and deployment assumptions | — | — | — | — | — | Runtime policy, UI defaults and maintainer-only deployment setup. |

- **Repository and product defaults.** Remove the three-owner filter in `src/platform/digest-cost-lines.ts:98`. Make aliases and product defaults configurable in `src/platform/repo-aliases.ts:2-4`, `src/platform/lane-detail.ts:9-10`, `src/platform/dashboard-v2.html:3493`, `src/platform/dashboard.html:262` and `contrib/adoption/products.json:3-8`. The iOS bundle ID in `apps/ios/app.json:9` is outside the platform launch path.
- **Operator and benchmark defaults.** Read names and baselines from the installation or omit them from the UI. See `src/platform/dashboard-v2.html:1364,3001,3017,3030,3039,3126,4012,4173,4828` and `src/platform/store.ts:80-82`.
- **Owner and routing policies.** Make team routing opt-in and retain protections for configured sessions. See `src/platform/m4-write-policy.ts:148-169`, `src/platform/m4-control.ts:265-268`, `src/platform/api.ts:645-663`, `src/platform/connector-check.ts:91-92`, `src/platform/migrations.ts:9,182-186,240,371,559`, `src/platform/goal-cli.ts:14` and `src/platform/decision-outbox.ts:17`.
- **Monitoring and promotion.** Configure the monitoring unit and rule (`src/platform/host-metrics.ts:2-3,70`) and validate release evidence without a fixed reviewer identity (`scripts/promote-ostrom.mjs:8,65-66,89`). Keep site-specific paths and pilot imports out of the install path (`scripts/promote-ostrom-host.sh:5-17`, `scripts/rollback-ostrom-host.sh:5-17`, `contrib/systemd/ostrom-pricing-pilot-import.sh:4-6`).

## 4. Auth and dependency behavior

| Current dashboard mode | Reads | Owner-only reads and browser writes |
| --- | --- | --- |
| Loopback with generated `#token=` | The process generates a bearer token at startup for ordinary dashboard reads. | With a valid dashboard token and request, decision writes return `401 owner_identity_required`. Pairing and audit reads and other M4 writes return `403 policy_unconfigured`. |
| HTTPS behind a proxy with `--token-file` | The dashboard reads the bearer token file at startup. | The same `401` and `403` apply without Access. The file token authenticates dashboard access. Owner identity is a separate check. |
| HTTPS with Cloudflare Access | Ostrom validates the Access assertion against the configured team issuer and audience. A token-file check can also be configured. | Decisions require the pinned Access subject and allowlisted email. Other owner routes require verified owner identity and the configured M4 policy. |

The status codes above assume the request has already passed the dashboard's token and origin checks. `src/platform/dashboard.ts:34-73,180-231`, `src/platform/cloudflare-access.ts:28-31,76-105`, `src/platform/api.ts:160-166,615-630`, `src/platform/m4-write-policy.ts:110-169`.

| Token or credential class | Current lifetime and behavior | Evidence |
| --- | --- | --- |
| Dashboard bearer token | The generated token lasts for the process lifetime. The 64-hex file token is reloaded on restart and has no expiry or hot rotation. | `src/platform/dashboard.ts:65-69,339-358` |
| Cloudflare Access assertion | Expires at the issuer's signed `exp`. Ostrom enforces that expiry and separately uses a pinned owner subject. | `src/platform/cloudflare-access.ts:76-105`, `src/platform/m4-write-policy.ts:110-119` |
| Status MCP OAuth | Access token lasts seven days. The approval code defaults to 10 minutes and accepts 1–600 seconds. The OAuth authorization code lasts 60 seconds. | `src/platform/status-mcp-oauth.ts:9,67-75,185-217` |
| Connector credential | Defaults to 30 days, with an allowed range of 1–365 days. Pairing requests expire after 10 minutes. | `src/platform/connector-protocol.ts:9-13` |
| T3 host pairing token | The supplied expiry must be in the future and at most 31 days away. | `src/platform/m4-write-policy.ts:172-178` |
| M4 action confirmation | Expires after 120 seconds and applies to the issuing actor and action. | `src/platform/m4-control.ts:26,217-236` |

Proposed Tier 1 is single-owner token mode, with loopback as the default and explicit private tailnet opt-in. Proposed Tier 2 is a WebAuthn passkey with a bounded HttpOnly session on public HTTPS. A generic reverse proxy that authenticates with OIDC and supplies a trusted identity header is the alternative in D2. Keep Cloudflare Access as a configured adapter and apply the owner checks through the same write path.

| Dependency | Hard breaks | Degrades gracefully | Blank / noisy UI |
| --- | --- | --- | --- |
| Semon | The legacy Watchdog's stall check fails with Semon absent and the default stall setting (`src/ostromd/config.ts:127-129`). | Cached Tasks feed can display its last data after a feed failure. The digest still renders without cost data. | Cost and Tasks cards show unavailable or unsynced data on an install that never configured Semon (`src/platform/dashboard-v2.html:4077-4266,4703,6217-6226`). |
| AWB / `chief_pm` / `WB_MSG` | M4 write policy requires the internal Chief PM session, and the decision outbox needs its environment and session routing values (`src/platform/m4-write-policy.ts:148-169`, `src/platform/api.ts:645-663`). | Ordinary platform reads are separate from owner policy and outbox delivery. | Pairing and audit errors surface in Control on a fresh install without owner auth (`src/platform/dashboard-v2.html:7100,7272`). |
| Policy files and audits | Migrations seed internal policy references (`src/platform/migrations.ts:182-186,371,559`). The audit summary reported no platform startup failure from missing audit inputs. | The dashboard renders with missing audit data. | Quality shows missing dated audit cards, and lane goals can show missing with unknown cause (`src/platform/dashboard-v2.html:4077-4266`, `src/platform/freshness.ts:238-246`). |
| Prometheus and availability probe | The monitor assumes a particular unit and alert rule (`src/platform/host-metrics.ts:2-3,70`). The probe script is absent from the shipped install, leaving new operators without the maintainer's uptime and alert evidence. | Missing monitoring inputs limit operational visibility while the platform remains usable. | Monitoring has no measured uptime to show until the probe runs. |

## 5. Move live production to the public release

1. Install the public release artifact alongside the current checkout. Translate the live settings into one `ostrom.toml` and replace the checkout-based application units with the shipped platform, dashboard and Status MCP systemd units as applicable. Preserve enabled external integrations and retain Cloudflare Access as the configured adapter. Check the resolved configuration against the current units and drop-ins before stopping them.
2. Keep `platform.sqlite` in place. Before cutover, take a hot SQLite backup, run `PRAGMA quick_check` on the backup and snapshot the prior release, units, drop-ins and configuration. Preserve `owner-sub.pin`, `t3-tokens/`, `connector/`, `status-mcp/` and their permissions, along with any configured T3 host secrets. The 34 MB schema-v44 database has 45 tables. Check schema and record counts across the switch to verify the zero-data-loss requirement.
3. Quiesce writes, stop the old service and start the packaged service on the existing database. Confirm service health, dashboard reads, owner auth, connector pairing state and the migrated data before reopening writes. Retain the checked rollback copy and prune older `platform.sqlite.pre-*.bak` files under the new retention cap. Retire the legacy SSH spend-rollup service and timer December 9 after the December 7 Semon parity readout confirms coverage.
4. Rehearse rollback on the public release path. Stop the candidate, restore the previous release, units and config, and restart. Reuse the live database if compatible. If a migration prevents the old version from opening it, restore the checked SQLite backup while writes are still paused. Verify `PRAGMA quick_check` and service health and time from the rollback decision to healthy service. The target is under two minutes. The previous 2.04-second drill established the checkout path only. `scripts/promote-ostrom-host.sh:44-81`, `scripts/rollback-ostrom-host.sh:56-115`.

## 6. Proposed execution order and dates

| Phase | Dates | Work and completion evidence |
| --- | --- | --- |
| 0. Uptime and scheduled parity cleanup | Dec 6–7, retirement Dec 9 | Move synchronous reconciliation work off the API event loop and check the existing production uptime probes to start the B1 hold. Run the Dec 7 Semon parity readout, add backup pruning to promotion and retire the failing legacy spend-rollup timer on Dec 9 after parity. |
| 1. Remove internal defaults | Dec 7–9 | Remove the digest owner filter and the internal operator names, baselines, Google AI Ultra copy and repo aliases. Make the Chief PM hierarchy optional for a solo owner. A fresh database should hide unconfigured Semon and audit cards and show setup state for freshness. |
| 2. Owner auth and first-run setup | Dec 9–11 | Implement local owner mode plus the public HTTPS option from D2. Add `ostrom.toml`, `ostrom init` and `ostrom connector fingerprint`. Use one T3 host connection path with setup prompts on empty screens. The write-auth gap is four or more days of work, so the window assumes parallel work or an earlier start. |
| 3. Packaging and public docs | Dec 11–13 | Prepare the public CLI package and container, shipped systemd units and Node 24.22.2 check. Rewrite `README.md`, add `docs/self-hosting.md` using Kirzner's quickstart as a model, add `SECURITY.md` and scrub or archive legacy docs under D5. Capture synthetic PWA screenshots at 390×844 and 1280×800. Time a clean-room install on a fresh host against the under-15-minute target. |
| 4. Dogfood cutover and readiness review | Dec 13–15 | Switch live production to the public release path and rehearse rollback under two minutes. Check the earliest holds for B5/B6 on Dec 10, B2/B3 (internal)/B4/B7 on Dec 12 and B1 around Dec 14. If D4 requires seven consecutive days on the corrected public B3 UI, a Dec 9 cleanup moves that hold to Dec 16 at the earliest. Record the actual clean dates before declaring readiness. |

## 7. Decisions only the owner can make

### D1. Primary distribution format

**Recommended** — Publish a global npm CLI (`npx @onsager-ai/ostrom` or `npm i -g @onsager-ai/ostrom`), an official Dockerfile and Compose setup, and systemd user units. The native CLI needs Node 24.22.2 or later and no build step. Docker covers hosts with older Node versions. Alternatives are Docker-only, which narrows the native CLI path, and a standalone Node SEA binary, which adds a per-platform release path.

### D2. Browser write authentication without Cloudflare Access

**Recommended** — Offer `--owner-mode local` for single-owner loopback or explicit tailnet use, and use a built-in WebAuthn passkey plus an HttpOnly session cookie for public HTTPS. Cap the session at seven days with a 24-hour idle limit. Keep Cloudflare Access as an optional adapter. Budget about three days for the passkey work within the larger auth effort. A generic trusted reverse-proxy identity header or OIDC-only setup ships sooner and moves setup to the operator's proxy. Access-only keeps the current external dependency and blocks operators who do not use it.

### D3. Product scope for self-hosted 1.0

**Recommended** — Ship the Management Platform, including the T3 control plane, Home/Lanes/Decisions/Orchestration/Control/System PWA, `ostrom` CLI and outbound T3 connector. Make Semon, Prometheus and GitHub adoption opt-in, and move legacy `ostromd` to an optional or deprecated appendix. This keeps the agent SDKs out of the default install and supports the 15-minute target. Bundling the GitHub-event runner alongside the platform adds a second setup path with a GitHub App and Claude/Codex SDKs.

### D4. Seven-day hold as a launch gate

**Recommended** — Hold public promotion until every launch blocker is closed, live production uses the public release, and 7/7 criteria have held for seven consecutive days. The internal estimate is around Dec 15 after the B1 fix. Public B3 can move that date. The alternative is an unlabeled v0.9 self-hosted preview on GitHub once Phase 3 and the B1 fix land. That gets the install path into users' hands before the hold completes.

### D5. Legacy internal docs and screenshots

**Recommended** — Remove the legacy internal runbooks and logs under `docs/e2e-*` and `docs/pilot-*`, including the real-handle captures in `docs/e2e-m3/*.png`, from `main`. Replace the screenshots with synthetic platform PWA captures. This cleans the current checkout while retaining historical material in Git history. The alternative is to scrub the files in place and move them under `docs/archive/`, which keeps them easy to find and requires more review.
