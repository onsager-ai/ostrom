# Dashboard navigation baseline, December 5, 2026

The self-hosted build runner was unavailable. The audit used GitHub-hosted CI run
[47489505238](https://github.com/onsager-ai/ostrom/actions/runs/47489505238), artifact
[15920172167](https://github.com/onsager-ai/ostrom/actions/runs/47489505238/artifacts/15920172167),
and source at [`d5f72c5b`](https://github.com/onsager-ai/ostrom/blob/d5f72c5be13f8fa6bfa99b76d07aaeeb9675ac73/src/platform/dashboard-v2.html).

**Back notation.** “History” means the baseline top-bar button is hidden on direct entry and
calls browser Back when the route has an in-app origin, at both widths. The destination is the
previous history entry. The previous entry can be a different route or a sibling drill. The
baseline has no desktop breadcrumb on any route.

**Evidence.** Source inspection backs every row. CI names in the table identify browser
assertions or visits in the baseline run. “Paired PNG” means the artifact contains light and dark
captures at both 390 and 1280 px. The audit verified the archive inventory. Pixel inspection
remains pending. A CI visit alone establishes only the behavior named in that row.

| Route | Level | Current back control & destination (390 px / 1280 px) | Breadcrumb (1280 px) | Nav verdict | 390 px mobile controls inline/folded | Evidence |
| --- | --- | --- | --- | --- | --- | --- |
| `#home` | top | History / history | no | fail | pass — freshness and decision shortcuts inline, alerts and More folded | Source, CI phone chrome and alert dismissal, paired PNG (direct entry) |
| `#overview`, `#report`, `#digests` | top | History / history, aliases of Home | no | fail | pass — same Home chrome | Source |
| `#lanes` | top | History / history. From Home, Back to Home | no | fail | fail — standalone Lane filter and Tasks filter | Source, CI wave-3-feeds and lanes-workers, paired PNG (candidate from Home) |
| `#analytics` | top | History / history | no | fail | pass — view, time range and About in the top bar | Source, CI Analytics picker assertions, paired PNG |
| `#analytics/cost`, `#analytics/quality` | top | History / history | no | fail | pass — same top-bar menus, data details folded | Source, CI Analytics tab switches and v32-surfaces |
| `#analytics?range=today`, `#analytics/cost?range=today`, `#analytics/quality?range=today` | top | History / history. From Home delivery and cost tiles, Back to Home | no | fail | pass — Today and view picker in the header | Source, CI delivery-today and cost-from-home (delivery and cost) |
| Analytics Adoption tab | top | History / history on the Analytics route | no | fail | pass — view picker and About inline, range control hidden | Source, CI Analytics tab switches |
| `#system` (Hosts, Alerts & Friction, Activity) | top | History / history. From the Home uptime tile, Back to Home | no | fail | pass — section picker and source freshness inline, critical alerts have an inline jump | Source, CI system-uptime and system-source-freshness (Hosts only) |
| `#system` (Digest panel) | top | History / history | no | fail | fail — Digest window and Copy Markdown on a standalone row | Source |
| `#orchestration`, `#lanes/orchestration` | top | History / history. From Lanes, Back to Lanes | no | fail | fail — Start work wraps below the header, runtime and search each take a row | Source, CI phone header title on canonical route |
| `#control`, `#control/threads` | top | History / history, including from sibling tabs | no | fail | fail — standalone Control tabs, Connector and Host filters | Source, CI phone header title on canonical route |
| `#control/pairing`, `#control/audit` | top | History / history. Switching tabs adds history entries | no | fail | fail — standalone Control tabs | Source |
| `#decisions` (Pending, Deferred, History, Reminders) | top | History / history, including when opening a folder from a detail | no | fail | fail — standalone Decision folders bar | Source, CI owner-pending and owner-all-titles |
| `#settings`, `#more` | top | History / history. More alias resolves to Settings | no | fail | pass — section links in the page list | Source, CI phone header title on canonical route |
| `#decisions/decision/:id` | drilled | History / history. From Home, Back to Home. From Decisions, Back to Decisions | no | fail | pass — evidence folded, choices and reply in the decision form | Source, CI owner-home and owner-pending Back and reply journeys |
| `#decisions/reminder/:id` | drilled | History / history | no | fail | pass — read-only reminder content, folder bar hidden | Source |
| `#lane/:slug` | drilled | History / history. Destination depends on the previous route | no | fail | fail — standalone Inspect session, Lane detail tabs and Checkpoint filter | Source, CI lanes-workers and wave-3-feeds, paired PNG (direct entry with Workers & Runs selected) |
| `#lane/:slug/workers`, `#lane/:slug/session/:id` | drilled | History / history. Same-lane app switches keep the original origin and can leave Back hidden | no | fail | fail — same action, tabs and Checkpoint filter as Lane detail | Source |
| `#lanes/topology/:slug` | drilled | History / history. Lane picker replaces the current entry | no | fail | fail — lane selector wraps below the duplicate topology heading | Source |
| `#factory` | drilled | History / history | no | fail | fail — separate time range, chart controls and chart navigation rows | Source |
| `#adoption`, `#adoption/product`, `#adoption/post`, `#adoption/publication`, `#adoption/page`, `#blog-views` | drilled | History / history. Switching tabs can return to a sibling tab | no | fail | fail — standalone Adoption tabs | Source |
| `#adoption/:kind/:key` (product, post, page) | drilled | History / history. From an Adoption listing, Back to Adoption | no | fail | pass — previous and next chart controls inline | Source |
| `#adoption/publication/:key` | drilled | History / history. The hash resolves to the Publications listing | no | fail | fail — inherits the standalone Adoption tabs | Source |
| `#settings/appearance` | drilled | History / history, including from sibling Settings sections on desktop | no | fail | pass — preference controls are labeled form fields | Source |
| `#settings/health` | drilled | History / history | no | fail | pass — readouts and the System & Health link | Source |
| `#settings/session` | drilled | History / history | no | fail | pass — actions are entries in the Settings list | Source |
| `#fleet-lane-sheet` | modal | Close / close, returns to the underlying route | no | pass | fail — standalone Live, Recent, History tabs and conditional History status row | Source |
| `#session-inspector`, direct | modal | Back hidden / hidden. Close returns to the underlying route | no | pass | pass — Close inline in the inspector header | Source, CI Inspector capture, paired PNG (opened from Lane detail) |
| `#session-inspector` with `#inspector-back` | modal | Back to lane sessions / Back to lane sessions. Both return to the lane sheet | no | fail | pass — Back and Close inline in the inspector header | Source. The artifact captures the inspector only when opened directly |
| `#pulse-alert-sheet` | modal | Close or browser Back / same, returns to Home | no | pass | pass — Close in the sheet header, alert actions in context | Source, CI alert-close and alert-back, 390 px light/dark alert PNGs |
