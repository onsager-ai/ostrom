# L4 Foreground/Background Managers

**Status:** Proposed design. It does not authorize implementation or cutover.

## 1. Goal & prerequisites

Run Managers as headless background sessions while keeping the operator's T3 Code foreground limited to the Chief of Staff (`role: "chief_pm"`). Ostrom routes messages by stable lane identity; it does not manage T3 sessions.

Rollout has three measurable milestones:

1. This design is merged after architecture review.
2. One Claude or Codex Manager lane runs in the background for 24 hours with zero lost messages. Compare every accepted message with its final acknowledged or still-queued record; investigate every missing, duplicate, or misrouted delivery.
3. All Manager lanes run in the background, with the Chief of Staff as the only foreground contact.

Prerequisites are the frozen `lane.slug`, transactional `ostrom lane move`, and `ostrom-roster/v1` snapshot described in [Step 1](lane-identity-step1-design.md); scoped bearer authentication; and the pinned native SDK runner in `src/session/runner.ts` for `@anthropic-ai/claude-agent-sdk` and `@openai/codex-sdk`. The session viewer link is provided by `src/session/semon-link.ts`.

## 2. Runtime choice: headless SDK daemon vs. hidden T3 sessions

| Choice | Benefits | Gaps and tradeoffs |
| --- | --- | --- |
| **A — Headless SDK Manager daemon (recommended)** | Extends the existing runner into a per-host supervisor. It persists each enrolled lane's native `sessionId`, workspace path, model and effort, and processes its SQLite inbox one turn at a time. Managers stay out of T3 foreground. It avoids depending on an unshipped T3 API. A durable inbox and recoverable leases retain messages across restarts. Semon reads native transcripts through the existing link; Ostrom stores only pointers. | Lanes without a pinned headless runner (including non-Claude and non-Codex harnesses) need a runner or must migrate before cutover, so the 24-hour pilot starts on a Claude or Codex lane. Background Managers lack T3-hosted `delegate_task` and `watch_pull_request`; they use native harness subagents, `codex exec`, or `ostromd` Workers, with Ostrom's GitHub/PR poller. Live inspection uses Ostrom and Semon rather than a T3 thread. |
| **B — Hidden or background T3 sessions (not recommended for MVP)** | Keeps T3 `delegate_task`, `watch_pull_request`, and T3-hosted providers, with few hook changes. | No upstream hidden-background thread primitive exists today; `archived` does not wake a session durably. A T3 restart interrupts all Managers together. Hiding threads weakens foreground/background separation, and Ostrom cannot guarantee message delivery across T3 restarts. |

Choose A for the pilot and cutover. Keep the existing T3 route for the Chief of Staff and lanes not yet migrated.

## 3. Peer messaging and wake without T3 foreground threads

**Addressing.** Senders use the immutable `lane.slug`, not a raw T3 `threadId`:

```text
ostrom message send --to <lane-slug> --kind <kind> [--re <id>] [--client-request-id <key>]
```

The CLI, loopback API, and MCP call resolve the target from `ostrom-roster/v1`. Hooks and coordinator routing preserve the current envelope and footer semantics while replacing peer `t3_thread_send` with this command.

**Durable inbox.** Add an additive SQLite table:

```sql
lane_inbox (
  id, to_lane_id, from_lane_id, kind, re_id,
  client_request_id UNIQUE, body,
  status CHECK(status IN ('queued','leased','acked','dead')),
  attempts, lease_owner, leased_at, created_at, acked_at
)
```

`client_request_id` makes retried submissions idempotent. Preserve the message body until it is acknowledged or explicitly resolved; a `dead` row remains visible for recovery and is never treated as delivered.

For a lane with `runtime = 'sdk_daemon'`, Ostrom inserts a `queued` row and notifies that host's Manager daemon; a short local poll is the fallback wake. The daemon atomically leases the oldest queued row, invokes `session.send(prompt)`, and marks it `acked` only after the turn settles. It renews the lease while running. On restart, expired leases return to `queued`; if completion occurred before the ack was saved, delivery may repeat. This is at-least-once delivery, so the 24-hour pilot reconciles duplicates as well as losses.

For the Chief of Staff and unmigrated foreground lanes, the router sends through `t3_thread_send` with `mode: "queue"`, `clientRequestId` deduplication, and a per-target rate cap. This bridge remains for the Chief of Staff after cutover.

## 4. Operator and Chief of Staff operations

**Inspect.** Extend `ostrom lane checkin` and PWA Lane Detail with runtime state (`idle`, `running`, `paused`, `error`), active-turn age, inbox depth, known context token count, and last error. Transcript inspection follows the Semon pointer from `src/session/semon-link.ts`; Ostrom does not copy transcripts.

**Pause and resume.** Provide `ostrom manager pause <slug>` and `ostrom manager resume <slug>`, plus a verified-owner PWA M4 control. Pause sets `runtime_state = 'paused'`, aborts the active turn with `AbortController`, returns an unacknowledged lease to `queued`, and stops inbox draining. Resume restarts draining.

**Compact.** `ostrom manager compact <slug>` queues a native SDK compaction turn only between turns, when no turn is active, honoring the existing context threshold and two-hour cooldown. Idle-freshness automation calls this command for background lanes instead of T3 MCP.

**Recover and reset.** Run the supervisor under systemd with `Restart=on-failure`. Startup reloads the persisted `sessionId`, reclaims stale leases, and resumes draining. If the session cannot resume or its context is corrupted, `ostrom manager reset <slug>` starts a fresh `sessionId` seeded with repository instructions, current goal, and the last five checkpoints. Keep the prior session pointer for Semon inspection.

## 5. Rule changes and rollback

**Ostrom `AGENTS.md`, Rule 2.** Keep the prohibition on background loops pairing, unlinking, launching, interrupting, stopping, or organizing T3 foreground sessions. Add one narrow exception: Ostrom's message router may queue inbound messages to the registered foreground `chief_pm` lane and unmigrated foreground lanes during staged rollout, using `t3_thread_send` with `mode: "queue"`, `clientRequestId`, and a rate cap.

**Shared agent instructions.** Route peer sends through `ostrom message send --to <lane-slug>`. Background Managers dispatch Workers through native SDK subagents, `codex exec`, or `ostromd`, and use Ostrom's PR/CI poller instead of T3 `delegate_task` or `watch_pull_request`. Idle compaction targets `ostrom manager compact <slug>` for background lanes.

**Per-lane rollback target: under two minutes, with no message loss.** Pause the lane; `ostrom lane move <slug> --to t3:<host>/<env>/<thread>` using Step 1's transactional move and immediately incrementing the `ostrom-roster/v1` generation; forward remaining queued inbox messages to the restored T3 thread; then stop that daemon slot. Pausing returns an unacknowledged lease to the queue. The additive `lane_inbox` table and runtime columns require no destructive migration to roll back a lane or disable the daemon.
