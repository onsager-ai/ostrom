# Operator dashboard

The dashboard is a read-only operator view of platform state, with decision writes limited to
explicitly authorized Inbox actions. It is a PWA served behind Cloudflare Access. The edge verifies
the Access JWT, and `ostrom-dashboard.service` verifies the edge-issued JWT locally with
`cloudflareAccessVerifier` (`data-auth="proxy"`); API routes retain their own authorization checks. See
[Architecture](architecture.md) for its place in the platform.

## Home: Traffic-Light Pulse

The `#home` view opens with a three-second verdict hero. It uses shape and color SVG icons and no
sentences, so the status remains understandable without color alone. Its interaction count is
viewer-local and displays the honest number of recorded interactions. Deduplicated problem rows
open the relevant `#system`, `#lanes`, or `#freshness-sheet` detail.

The compact pending-decisions row disappears when there are no pending decisions. Decision cards
and the 20-item paginated History are on `#decisions`. When there are no problems, a collapsed
“All clear” row expands to show all six health areas. Two compact sparkline tiles show “Shipped
today” and “Cost / unit”.

A compact Announcements strip links to `#lanes`. When a live feed is unavailable, the strip keeps
showing saved announcements and identifies that the live update failed.

## Lanes and checkpoints

The `#lanes` view lists active announcements. Each `#lane/<slug>` detail view includes a
Checkpoints feed with filters by checkpoint kind and safe evidence links. Both feeds preserve saved
content while offline or after a 502 response, and identify when the displayed data is saved.

The `#lanes › Tasks` board reads Semon `tasks` v1. It summarizes planned work, estimate accuracy
(actual wall time divided by estimates), and tasks past their ETA. Status filters show all tasks,
Past ETA, open, or done. Each task shows its lane when it can be matched to a T3 lane owner, its
timing, replies, and canonical USD pricing status: `exact`, `partly priced`, or `not priced`.
The board is bounded to the latest 100 tasks and keeps its cached data available offline or after
a 502 response, with a notice when saved data is being shown.

## Analytics

The `#analytics` page has four tabs:

- **Delivery** — verified delivery and change flow.
- **Cost** — “Today So Far” and one “Metered Spend” figure use exact metered amounts. A live Semon
  spend and pricing coverage card shows exact metered USD for the last 24 hours and today, the
  unpriced share against the 5% alert cap, and the Semon snapshot ID. The Data Health list explains
  rollup coverage and limits.
- **Quality** — reliability and failure signals, plus Short Feedback Loops and Pipeline & Audit
  Freshness. Short Feedback Loops reports Worker session duration, Owner decision wait, Task
  turnaround, and Dispatch → merge. In the 7-day view, each compares the current seven days with
  the prior seven days' median and p90, with a cause such as the change from the prior window or
  the lack of samples/baseline.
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
