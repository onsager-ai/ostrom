# Analytics · Communication

Open [the interactive mockup](analytics-communication-queue.html) directly in a browser. The date range changes the historical figures, and the lane-pair filter changes the message counts. Each pair opens to show its six counts. The appearance button starts from the device theme, and the info button explains the metrics. The surrounding navigation gives the Communication tab its place in Analytics.

All figures and lane names are synthetic. The mockup is a standalone file and makes no network requests.

## Existing data sources

| What the card shows | Source and calculation |
| --- | --- |
| Turns queued over 30 minutes, depth, oldest wait and position | Ostrom SQLite `queued_turn`. Use `state = 'queued'` and subtract `created_at` from the snapshot time. The warning is strictly over 30 minutes. The scheduler uses separate queues per `assignment_id`, ordered by `created_at`, then `delivery_key`. Position and its denominator are within that queue. Depth across queues is their sum. Use the existing assignment and lane mapping where available. The example shows one assignment in Release. See [store methods](../../src/store/store.ts). |
| Median and p90 queue wait | Ostrom SQLite `queued_turn`. For turns whose `started_at` falls in the selected range, measure `started_at − created_at`. Still-waiting or cancelled-before-start turns have no start time. Use the midpoint for an even-sample median and nearest rank for p90. An empty sample has no percentile. |
| Delivery mix | Ostrom SQLite `operator_audit_log.delivery_mode`. Count terminal `action = 'send'`, `outcome = 'succeeded'` rows by `occurred_at` in the range. The denominator is successful dashboard sends with a recorded mode. The stored mode is the effective dashboard choice. In particular, `auto` remains `auto` even when T3 subsequently chooses how to deliver it. See [the send path](../../src/platform/m4-control.ts) and [audit storage](../../src/platform/store.ts). |
| Antigravity pending-question guard | The existing T3 session adapter reads the driver and `pendingRequestCount` or equivalent pending-question state. Ostrom's guard for T3 #44729 changes delivery to `queue` when Antigravity has an open question. At send time the audit already records `detail_json.forcedQueue` and `detail_json.guardReason = 'antigravity_pending_question'`. Use those audit fields for historical events because open questions can change after a send. See [the T3 adapter](../../src/platform/t3-orchestrator-adapter.ts) and [the send guard](../../src/platform/m4-write-policy.ts). |
| Lane-to-lane volume by kind | Read native T3 thread message history through the existing `t3_thread_read` operation used by the supervisor. Resolve sender and recipient against their registered lanes and count distinct delivered messages by directed pair and footer `kind` in the date range. The mockup shows `decision`, `request`, `result`, `reply`, `blocked` and `info`. Deduplicate repeated views by the footer message ID. See [the supervisor read](../../src/platform/t3-supervisor.ts) and [the timeline fields](../../src/connectors/t3/types.ts). |
| Median and p90 reply time, unanswered requests over 1 hour | Use the same T3 reads to join each answer's `re=` to the original message's `id=`. Take the earliest linked answer with a valid send timestamp, excluding links that only replace a prior decision. Group reply-time samples by when the first answer was sent and use the same percentile definitions as for queue wait. An open request is overdue once more than an hour has elapsed since its send time without a linked answer. Resolve original messages outside the selected range when a reply points back to them. |

The queue data and delivery mix require only a query and API over existing records. The supervisor already uses bounded T3 history reads. Communication totals are not rolled up in Ostrom SQLite. The proposed read should page as needed for the selected range and resolve footer links in memory. Only lane labels from the authorized lane mapping, message kinds, derived counts and timings, queue positions, delivery modes, and the guard flag belong in the dashboard response. Message text, prompts, raw identifiers, and footer bodies must never enter a response, aggregate store, export, or analytics log. The design uses existing sources without a new collector.

The current audit identifies a forced queue on Antigravity but stores only the effective delivery mode. It cannot identify which forced-queue records began as `steer` requests or attest to historical native sends outside the dashboard. The example's one steer request rerouted to queue illustrates the known-request case. With today's stored data the historical label would read **Delivery rerouted to queue**. That event contributes to the queue category.

The freshness line shows the age of the last successful source read, using the older of the two required snapshots on combined cards. Live queue and unanswered ages describe the source snapshot, independent of the historical range.

## Screenshots

- [390 × 844 · dark · top](analytics-communication-queue/after-top-390-dark.png)
- [390 × 844 · dark · bottom](analytics-communication-queue/after-bottom-390-dark.png)
- [390 × 844 · light · top](analytics-communication-queue/after-top-390-light.png)
