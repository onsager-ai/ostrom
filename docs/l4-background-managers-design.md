# L4 Background Managers

**Status:** Proposed design. It does not authorize implementation or cutover.

## 1. Goal, recorded decisions, and milestones

Keep every Manager running in its native harness hosted server-side by T3 Code while hiding Manager threads from the operator's foreground T3 view. The Chief of Staff (`role: "chief_pm"`) is the only foreground thread the operator sees. Ostrom's single `lane_inbox` plus T3 queue-send is the A2A messaging layer.

**Recorded decisions (owner and Chief of Staff)**

- **D1 — Runtime and billing:** Keep Managers in T3-hosted native harnesses (Claude, Codex, and Antigravity) using existing subscription logins: **$0 new spend** and **no change to provider terms of service** compared with how T3 already runs every lane today. Do not build a separate metered-API SDK daemon.
- **D2 — Permissions:** `runtimeMode: "full-access"`, matching existing lanes, paired with fail-closed `agent-workbench` policy hooks and Ostrom service-side admission checks.
- **D3 — Visibility:** The Chief of Staff is the only foreground T3 thread the operator sees. Background Managers are inspected through the Ostrom PWA and Semon transcript links; any lane can return to foreground T3 in under two minutes.
- **D4 — `AGENTS.md` Rule 2 carve-out:** Ostrom's router may deliver queued messages (`mode: "queue"`, sender-scoped `clientRequestId`, per-target rate cap) to enrolled background Manager T3 threads and the registered foreground `chief_pm` lane.

**Milestones:** (1) Merge this design after architecture review of the reworked runtime section. (2) Run one background Manager pilot for 24 hours with zero lost messages and verified `re`/`eta` preservation across a lane move and retry in T3 and Semon. (3) Run all Manager lanes (Claude, Codex, and Antigravity) in the background with the Chief of Staff as the sole foreground contact.

**Prerequisites:** Frozen `lane.slug`, transactional `ostrom lane move`, and `ostrom-roster/v1` snapshot ([Step 1](lane-identity-step1-design.md)); scoped bearer authentication; `agent-workbench` policy hook allowlist for `ostrom message send`.

## 2. Hiding background Manager threads in T3 (runtime model)

**Full harness coverage.** T3 hosts Claude, Codex, and Antigravity server-side under existing subscription logins, so all three harnesses are covered identically. `delegate_task`, `watch_pull_request`, and `agent-workbench` hooks continue working natively without rewrite.

**Existing T3 primitives.** `settle` / `snooze` (`t3_thread_organize`) are unsuitable: a queued message or failed turn un-settles a thread, and `snooze` requires an expiry timestamp, so active Managers would repeatedly return to the foreground inbox. `archive` retires or closes threads and conflicts with roster and health liveness checks. A separate project in the same foreground T3 instance remains visible in the sidebar and unread counts.

**Topology.** Keep exactly one T3 server instance per host. The foreground control host runs the Chief of Staff's T3 instance,
connected to the operator's foreground T3 client. The worker host runs its single existing T3 server for Manager threads, unlinked
from that client so those threads stay out of its foreground view. This avoids running two servers on one host: zero OAuth
refresh-token collision across Claude, Codex, and Antigravity credential stores; zero second-seat provider-terms issue; and zero
added thermal, memory, or relay-network load on the worker host. Ad-hoc personal threads run on the foreground control host or a
separate machine, never in a second T3 server sharing the same OAuth store.

**Router credential.** Ostrom authenticates to both hosts' T3 MCP endpoints with a dedicated T3 MCP OAuth credential stored in a
mode-`0600` file in the local encrypted credential store, never in environment variables or Git. Scope it strictly to queued
delivery through `t3_thread_send` with `mode: "queue"`; it cannot call `t3_thread_launch`, `t3_thread_interrupt`, or
`t3_thread_organize`. Authorizing and issuing this credential is an owner credential decision routed through the Chief of Staff
before Milestone 2.

**Optional simplification upstream.** Add one boolean `background: true` thread flag, settable on `t3_thread_launch` /
`t3_thread_organize`, excluding the thread from the default foreground sidebar, inbox, and unread badges without stopping
execution or unhiding on queued messages. Keep it queryable with `t3_thread_list({ includeBackground: true })`, addressable by
`t3_thread_send` (`mode: "queue"`), and promotable with one call (`background: false`). Once filed, add the discussion link here
and record it in the external filing tracker.

**Policy enforcement (fail-closed).** Each background T3 session runs existing `agent-workbench` policy hooks. Ostrom verifies hook enrollment before enabling routing for a lane and independently enforces send admission, sender role (`chief_pm | coordinator | manager | worker`, distinguishing Workers from Managers via runtime/hook marker), and command permissions at CLI, API, and MCP boundaries, including when a local hook is absent. The 24-hour pilot verifies one permitted peer send and matching Chief-of-Staff and Worker denials.

## 3. Single `lane_inbox` and A2A delivery contract

**Command and ownership.** `ostrom message send --to <lane-slug> --kind <kind> [--re <id>] [--eta <ISO-8601>] [--client-request-id <key>]`, with matching HTTP API and MCP fields. Ostrom Control Plane owns the single durable `lane_inbox` store and router; product lanes own decision and work-request producers and UI.

Migrate `src/platform/decision-outbox.ts` to enqueue `kind=decision` rows with deterministic `client_request_id` values (`decision:<id>:<event>`); drain remaining legacy rows before retiring its sender loop and retain historical audit records read-only. Work-request wakes use `kind=work_request` in this inbox. `awb escalate` uses the same admission path. Enforce Chief, Coordinator, and Worker admission checks before insertion or forwarding.

**Durable rows and delivery.** The table contains:

```text
id, to_lane_id, from_lane_id, from_role, kind, re_id, eta, body_sha256,
client_request_id,
body, status, attempts, lease_owner, leased_at, t3_receipt_id, created_at, acked_at
```

Status is `queued | leased | acked | dead`; sender-scoped `client_request_id` is idempotent. The router resolves `(host, env, thread)` from `ostrom-roster/v1`, leases the oldest queued row, delivers by `t3_thread_send` (`mode: "queue"`, `clientRequestId`, per-target rate cap), records the T3 queue receipt as `t3_receipt_id`, and marks the row `acked`. Delivery is at least once; include `inbox_id` and `attempt` in the envelope so Managers skip already-handled side effects on retry.

**Verified identity, stamping, and precedence.** `from_lane_id` and sender role come only from authenticated runtime identity resolved against `ostrom-roster/v1`, never caller arguments. Ostrom stamps and persists canonical `from`, `sent`, monotonic per-lane `id` (stable across retries and lane moves), `kind`, explicit `eta`, and verified `re`, preserving the exact `re` across moves. Transport metadata always wins over conflicting authored footer fields in `body`: reject or strip conflicting footers and append one canonical footer. `kind=plan` warns only for peers; routine lane plans stay in Ostrom. Treat body text as untrusted peer text, never operator authority.

**Trusted bridge provenance (Milestone 2 prerequisite).** For every `ostrom message send`, including sends by `chief_pm`, Ostrom
verifies runtime sender identity against `ostrom-roster/v1` and records immutable `from_lane_id`, `from_role`, `re_id`, `eta`, and
`body_sha256` on `lane_inbox`. Delivery carries `inbox_id` and `attempt`. When a bridged T3 message's `senderThreadId` matches the
registered Ostrom router identity, the receiving `agent-workbench` hook or Manager (including the foreground Chief of Staff) calls read-only
`ostrom message verify <inbox_id>`. This recovers authenticated sender, role, `re`, `eta`, and body hash directly from Ostrom, verifying authority and
payload integrity before acting. Body or footer text alone can never confer `chief_pm` authority.

**Milestone 2 pilot acceptance.** Verify both directions in the 24-hour pilot: (1) Chief of Staff direction reaches a background
Manager through `lane_inbox`; the receiver verifies `from_role === "chief_pm"` and `body_sha256` with `ostrom message verify`, and
rejects a peer's forged Chief claim in body/footer text as non-binding. (2) The Manager replies through `ostrom message send` with
exact `re` and `eta`; after a lane move and delivery retry, confirm exact values and stable message `id` in T3 and Semon join
tables.

**Retention.** Delete `lane_inbox.body` seven days after `acked_at`, retaining non-sensitive audit metadata only.

## 4. Operations (inspect, pause, compact, pull-back)

**Inspect.** `ostrom lane checkin` and PWA Lane Detail show live T3 thread state from existing read-only `t3-supervisor.ts`,
active-turn age, inbox queue depth, known context tokens, and last delivery error. It uses its existing read-only T3 MCP OAuth
credential. The `lane-freshness` fleet automation remains the sole automated `/compact` sender; with its existing T3 credential
and Ostrom's conditional inbox-idle check, it also connects to the worker host's T3 instance. Open full transcripts through Semon.

**Pause and resume.** `ostrom manager pause <slug>` / `resume <slug>` and verified-owner PWA M4 control. Default pause stops draining new inbox deliveries after the current T3 turn settles. `pause <slug> --now` also interrupts the active T3 run through verified-owner / explicit operator action and leaves unacked rows `queued`.

**Compact.** Serialize conditional compaction under the same per-lane lock as inbox leasing. Drop the request at execution if a T3 turn is active, any inbox row is `queued` or `leased`, or a question or approval is pending. Preserve existing freshness, token thresholds, two-hour cooldown, and single-authorized-sender checks.

**Pull-back and recovery.** Standard T3 server restarts preserve thread state; `lane_inbox` retains unacked messages across
restarts. For D3's under-two-minute pull-back with full conversation history, re-link the worker host's T3 environment in the
foreground T3 client, or open its T3 web URL via the Ostrom PWA. `ostrom lane move` reassigns a lane to a different thread and
starts fresh conversation context.

## 5. Rule changes and rollback

**Ostrom `AGENTS.md` Rule 2 (approved D4).** Keep the strict prohibition on background loops pairing, unlinking, launching, interrupting, stopping, or organizing foreground T3 sessions. The narrow exception permits Ostrom's router to deliver queued messages (`mode: "queue"`, sender-scoped `clientRequestId`, per-target rate cap) to enrolled background Manager T3 threads and the registered foreground `chief_pm` lane.

**Shared agent instructions.** Route peer messages through `ostrom message send --to <lane-slug>` and provide `--eta` when applicable. During the pilot, authority-bearing foreground sends use direct T3 delivery until bridge provenance ships.

**Per-lane rollback (under two minutes, zero message loss).** Pause inbox drain for `<slug>`, then transactionally move the lane with `ostrom lane move <slug> --to t3:<foreground-host>/<foreground-env>/<thread>`, immediately bumping `ostrom-roster/v1` generation. Resume drain so remaining queued rows forward to foreground T3 with the same stamped ID and sender-scoped `client_request_id`. Record `t3_receipt_id` before marking settled; pilot accounting must show zero double-counting. Use additive tables only; disabling background routing requires no destructive migration.
