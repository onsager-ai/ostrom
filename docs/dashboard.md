# Operator dashboard

The dashboard is a read-only operator view of platform state, with decision writes limited to
explicitly authorized Inbox actions. It is a PWA served behind Cloudflare Access. The edge verifies
the Access JWT, and `ostrom-dashboard.service` verifies the edge-issued JWT locally with
`cloudflareAccessVerifier` (`data-auth="proxy"`); API routes retain their own authorization checks. See
[Architecture](architecture.md) for its place in the platform.

## Read-only Access service principal

Ostrom can admit one Cloudflare Access service token for live dashboard checks. Set
`OSTROM_DASHBOARD_READ_ACCESS_CLIENT_ID` to the exact existing token Client ID in the private runtime
environment of **both** `ostrom-dashboard.service` and `ostrom-platform.service`. The setting is a
single string and defaults to disabled. Use the full case-sensitive value Cloudflare signs as
`common_name` (illustrative shape `00000000000000000000000000000001.access`). Retrieve the approved
token's Client ID from authorized Access metadata. Keep the real ID in private configuration. The
application setting contains only the Client ID. The test client needs its separately managed
credentials and a fresh browser profile.

Both processes verify the JWT signature, issuer, application audience, and expiry. The allowed
service shape has `type: "app"`, `sub: ""`, no email claim, and the configured `common_name`.
Cloudflare documents this claim as the full `CF-Access-Client-Id` string in the signed application JWT.
The request header, human-readable token name, token resource UUID, and Client Secret are separate values.
See Cloudflare's [Application token](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/authorization-cookie/application-token/#service-token-authentication)
and [Service tokens](https://developers.cloudflare.com/cloudflare-one/access-controls/service-credentials/service-tokens/).

The service can GET the dashboard shell, manifest, icons, and these dashboard API reads:

- Health, health summary, dashboard, Recent feed, and host status.
- Lane list and detail, goals, decision list, linked PRs, and checkpoints.
- Factory and analytics summaries, adoption summary, and Semon spend and checkpoint coverage.

The response projections carry display fields and aggregates. Owner Log, review artifacts, the raw
digest, decision detail and audit, incident detail, M4 and Hayek routes, and unlisted routes are
outside the service's access. All writes return 403 before dispatch. Recent receipts remain tied to
people, and service reads skip the host monitoring callback that persists incidents. The service
shell keeps snapshots in memory for the current page and skips offline storage and worker registration.

Before enabling a matching Access policy, deploy the application and confirm the exact Client ID in
both environments. Access policy changes go through the separate Access rollout. To disable the app
role, unset the setting in both services and restart them. If a code rollback is needed, restore the
previous deployed SHA captured by the promotion tool using the [standard rollback command](running.md#roll-back-a-release).
Disable the QA Service Auth path before restoring a build without the app role. This change requires
no database migration.

## Home: Traffic-Light Pulse

The `#home` view opens with a three-second verdict hero. It uses shape and color SVG icons and no
sentences, so the status remains understandable without color alone. Its interaction count is
viewer-local and displays the honest number of recorded interactions. Deduplicated problem rows
open the relevant `#system`, `#lanes`, or `#freshness-sheet` detail.

The compact pending-decisions row disappears when there are no pending decisions. Decision cards
and the 20-item paginated History are on `#decisions`. When there are no problems, a collapsed
“All clear” row expands to show all six health areas. Three sparkline tiles show “Goals done”, “PRs merged”, and
“Cost per goal done”.

A compact Announcements strip links to `#lanes`. When a live feed is unavailable, the strip keeps
showing saved announcements and identifies that the live update failed.

## Lanes and checkpoints

The `#lanes` view lists active announcements. Each `#lane/<slug>` detail view includes a
Checkpoints feed with filters by checkpoint kind and safe evidence links. Both feeds preserve saved
content while offline or after a 502 response, and identify when the displayed data is saved.

The `#lanes › Tasks` board reads Semon `tasks` v1. It summarizes planned work, estimate accuracy
(total actual wall time divided by total estimated time for completed tasks with both values), and
tasks past their ETA. Status filters show all tasks, Past ETA, open, or done. Each task shows a
status pill, a Planned/Unplanned pill, its lane when it
can be matched to a T3 lane owner, task ID, opened age, timing and worker active duration, plus
canonical USD pricing status: `exact`, `partly priced`, or `not priced`. The API returns up to 100 tasks,
prioritizing past-ETA tasks first,
then `late`, `waiting_on_owner`, `open`, and `done` status, then the newest `openedAt`. The board
shows 8 tasks initially and has a “Show all” toggle. It keeps cached data available offline or after
a 502 response, with a notice when saved data is being shown.

## Analytics

The `#analytics` page has four tabs:

- **Delivery** — verified delivery and change flow.
- **Cost** — “Today So Far” and one “Metered Spend” figure use exact metered amounts. A live Semon
  spend and pricing coverage card shows exact metered USD for the last 24 hours and today, the
  unpriced share against the 5% alert cap, and the Semon snapshot ID. The Data Health list explains
  rollup coverage and limits.
- **Quality** — reliability and failure signals, plus Feedback Loops and Pipeline & Audit
  Freshness. Feedback Loops reports Worker session duration, Owner decision wait, Task turnaround,
  and Dispatch → merge for the active analytics range (7 days by default), compared with the
  immediately preceding window of equal length. Each shows the current window's median and p90,
  plus the median change from the prior window and its cause, including when samples or a baseline
  are missing.
  Pipeline & Audit Freshness shows Semon materialize daemon restarts, Semon checkpoint lag, and
  whether the latest Dated Quality Audit is within its seven-day limit.
- **Adoption** — snapshots and traffic for configured products.

The page detects the viewer’s local IANA zone with
`Intl.DateTimeFormat().resolvedOptions().timeZone` and sends it to calendar-day API routes. Daily
spend rollups remain labeled in UTC. Typography is sized for at least 15px accessible display.
Every KPI and freshness card includes its cause, including when a sample or baseline is missing.
The `quality` freshness group uses a seven-day threshold, matching Dated Quality Audit freshness.

In `#system`, a host that is online in T3 but has no Prometheus host metrics displays the plain
message “Metrics not connected yet.” and explains that disk, memory, and temperature will appear
when telemetry is connected.

## Offline shell and verification

The service worker in `src/platform/pwa/sw.js` caches the application shell in the
`ostrom-shell-v27` cache scope. It supports offline shell access while keeping API data online and
subject to Access authentication. The `pwa-gate` CI job runs Duhem and Playwright checks at 360,
390, 728, and 1280 pixel widths in light and dark themes.

For deployment and promotion details, see [Running Ostrom](running.md).
