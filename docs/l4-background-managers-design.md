# L4 Foreground/Background Managers

**Status:** Proposed design. It does not authorize implementation or cutover.

## 1. Goal and prerequisites

Run Managers as headless background sessions while keeping the operator's T3 Code foreground limited to the Chief of Staff (`role: "chief_pm"`). Ostrom routes messages by stable lane identity; it does not manage T3 sessions.

Rollout has three milestones:

1. This design is merged after architecture review.
2. One supported Manager lane runs in the background for 24 hours with zero lost messages. Reconcile accepted messages with acknowledged or queued records and investigate every missing, duplicate, or misrouted delivery.
3. All eligible Manager lanes run in the background, with the Chief of Staff as the only foreground contact. This milestone waits for full harness coverage or an owner decision to leave unsupported lanes in the foreground.

Prerequisites are the frozen `lane.slug`, transactional `ostrom lane move`, and `ostrom-roster/v1` snapshot described in [Step 1](lane-identity-step1-design.md); scoped bearer authentication; and a pinned native SDK runner for `@anthropic-ai/claude-agent-sdk` and `@openai/codex-sdk`. The session viewer link is provided by `src/session/semon-link.ts`.

## 2. Runtime choice and policy boundary

| Choice | Benefits | Gaps and tradeoffs |
| --- | --- | --- |
| **A — Headless SDK Manager daemon (recommended)** | Extends the runner into a per-host supervisor. It persists each enrolled lane's native `sessionId`, workspace path, model and effort, and processes its SQLite inbox one turn at a time. Durable leases retain messages across restarts. Semon reads native transcripts; Ostrom stores pointers only. | Claude Agent SDK plus Codex SDK covers Claude and Codex lanes only, roughly half of active lanes. Lanes on other harnesses, including Antigravity, stay foreground until a pinned headless runner exists or they migrate. Background Managers lack T3-hosted `delegate_task` and `watch_pull_request`; they use native harness subagents, `codex exec`, or Ostrom Workers and its GitHub/PR poller. |
| **B — Hidden or background T3 sessions** | Keeps T3-hosted delegation and providers with few hook changes. | T3 has no durable hidden-background thread primitive. A T3 restart interrupts Managers together, and Ostrom cannot guarantee delivery across those restarts. |

Choose A for the pilot. Keep the T3 route for the Chief of Staff and unmigrated lanes.

**SDK policy loading.** Both SDK runners explicitly load `agent-workbench` policy hooks and settings. Claude Agent SDK uses `settingSources: ["user", "project"]`; the Codex runner loads the equivalent Codex policy and sandbox settings. Before starting or resuming a background lane, the supervisor verifies that required hooks are present and enabled. Missing or unreadable policy causes startup to refuse that lane and record `error`; it never runs unprotected.

**Service enforcement.** Ostrom independently enforces send admission, sender role (`chief_pm | coordinator | manager | worker`), and command permissions at CLI, API, and MCP boundaries even when a local hook is absent. `agent-workbench` currently allows only bounded `ostrom checkpoint` commands. `ostrom message send` therefore needs a narrow allowlist contract and proven Manager enrolment and hook wiring. The 24-hour pilot must prove one permitted peer send and the matching Chief-of-Staff denial and Worker denial on every supported pilot harness.

## 3. Single inbox and delivery contract

**Addressing and ownership.** Senders address immutable lane IDs, never raw T3 thread IDs:

```text
ostrom message send --to <lane-slug> --kind <kind> [--re <id>] [--client-request-id <key>]
```

Ostrom resolves targets from the current `ostrom-roster/v1` snapshot. `lane_inbox` and its message router are one delivery path for all lane-addressed traffic. Peer messages, decision notices, and work-request wakes are `kind` values in this inbox, replacing separate outbox and wake paths. The Ostrom Control Plane owns the inbox store and router, coupled to roster resolution, runtime mode, and the Manager supervisor. The Boards lane owns decision and work-request producers that enqueue `kind=decision` and `kind=work_request`; this boundary must be agreed with that lane before implementation.

**Migration of existing paths.** The Ostrom Control Plane owns the single durable `lane_inbox` store and router. The Boards lane owns the boards and UI that write to and read from it; copy them once that lane is enrolled. Switch decision-resolution writers in `src/platform/decision-outbox.ts` to enqueue `kind=decision` rows with deterministic `client_request_id` values (`decision:<id>:<event>`). During cutover, drain remaining legacy outbox rows, then retire its sender loop while retaining historical audit records read-only. Build work-request wakes directly onto `lane_inbox` as `kind=work_request` from day one; do not ship a separate wake sender.

Admission checks Chief-of-Staff intake, Coordinator routing, Worker queue rules, and the first denial reason before inserting an inbox row or forwarding to T3. `awb escalate` uses this same `ostrom message send` admission path.

**Durable rows.** Add an SQLite table:

```sql
lane_inbox (
  id, to_lane_id, from_lane_id, kind, re_id, client_request_id,
  body, status, attempts, lease_owner, leased_at, created_at, acked_at
)
```

The sender-scoped `client_request_id` makes retries idempotent. Status is `queued`, `leased`, `acked`, or `dead`; dead rows remain visible and are never treated as delivered. A daemon atomically leases the oldest queued row, sends its prompt, and acknowledges only after the turn settles. On restart, expired leases return to queued. A completion before the acknowledgement is saved can cause redelivery, so delivery is at least once.

**Verified identity and stamping.** `from_lane_id` and sender role come only from authenticated runtime identity resolved against the current `ostrom-roster/v1` generation, never caller-supplied arguments. Ostrom stamps and persists `from`, `sent`, a monotonic per-lane message `id` stable across retries and lane moves, `kind`, explicit `eta` when provided, and verified `re`. Preserve the exact delivered `re` across lane moves. `kind=plan` warns only for peer messages; routine lane plans remain in Ostrom.

**Prompt envelope and redelivery.** The daemon frames prompts like T3's peer-message envelope: it distinguishes verified `chief_pm` binding direction from ordinary peer messages, labels `body` as untrusted text rather than operator authority, and includes `inbox_id` and `attempt`. Managers use these values to recognize already-handled side effects such as merges and deploys on at-least-once redelivery. Router deliveries to foreground T3 are explicitly marked as peer messages. An end-to-end correlation test must confirm Semon's existing session/message joins across background SDK sessions and `lane_inbox` IDs.

**Retention.** Delete `lane_inbox.body` on a fixed schedule after `acked_at`, defaulting to seven days. Retain only non-sensitive audit metadata: `id`, `from_lane_id`, `to_lane_id`, `kind`, `re_id`, `status`, `attempts`, and timestamps.

## 4. Operations

**Inspect.** Extend `ostrom lane checkin` and PWA Lane Detail with runtime state (`idle`, `running`, `paused`, `error`), active-turn age, inbox depth, known context tokens, and last error. Transcript inspection follows the Semon pointer; Ostrom does not copy transcripts.

**Pause and resume.** Provide `ostrom manager pause <slug>` and `ostrom manager resume <slug>`, plus a verified-owner PWA M4 control. Pause sets `runtime_state = 'paused'` and stops draining after the current turn finishes, avoiding half-done git or deploy steps. `pause <slug> --now` aborts immediately through `AbortController` and returns any unacknowledged lease to `queued`. Resume restarts draining.

**Compact.** `ostrom manager compact <slug>` runs under the same per-lane serialization lock as inbox leasing and rechecks state when it executes. Drop the request if a turn is active, any inbox message is queued or leased, or a question or approval is pending. Preserve the existing freshness and token thresholds, two-hour cooldown, and single-authorized-sender checks. Idle-freshness automation invokes this command for background lanes instead of T3 MCP.

**Recover and reset.** Run the supervisor under systemd with `Restart=on-failure`. Startup reloads `sessionId`, reclaims stale leases, verifies policy hooks, then resumes draining. If a session cannot resume or its context is corrupted, `ostrom manager reset <slug>` starts a fresh session seeded with repository instructions, current goal, and the last five checkpoints. Keep the prior session pointer for Semon inspection.

## 5. Decisions and rollback

**Decisions required before cutover.** Route these through the Chief of Staff in one batch:

| Decision | Recommended option | Alternatives |
| --- | --- | --- |
| SDK credentials and billing | Reuse existing plan/OAuth credentials from the encrypted credential store or mode-`0600` config; never use environment variables, and stay within current plan spend. | Metered API keys stored in the encrypted store; requires explicit API spend approval. |
| Unattended Manager permissions and sandbox | Workspace-write sandbox scoped to the lane's repository, with mandatory fail-closed `agent-workbench` policy hooks and Ostrom service-side admission checks. | Read-only Managers delegate edits to Workers (lower blast radius, more handoffs); or full access guarded by hooks only (higher blast radius). |
| Operator view after Milestone 3 | Chief of Staff is the sole foreground T3 thread; inspect Managers through the Ostrom PWA and Semon transcript links, with on-demand per-lane rollback into T3 via `ostrom lane move`. | Keep selected or unsupported-harness lanes in foreground T3 (mixed mode permanently). |
| `AGENTS.md` Rule 2 carve-out | Narrow exception lets Ostrom's router queue inbound messages to registered foreground `chief_pm` and unmigrated lanes during staged rollout via `t3_thread_send`, using `mode: "queue"`, sender-scoped `clientRequestId`, and a per-target rate cap. | Foreground `chief_pm` polls Ostrom instead of receiving pushed queue messages (higher response latency). |

**Rule changes.** Keep the prohibition on background loops pairing, unlinking, launching, interrupting, stopping, or organizing T3 foreground sessions. A narrow staged-rollout exception would let Ostrom queue inbound messages to the registered foreground `chief_pm` and unmigrated lanes through T3 with `mode: "queue"`, sender-scoped `clientRequestId`, and a per-target rate cap; it requires the Rule 2 approval above. Route peer sends through `ostrom message send`. Background Managers use native SDK subagents, `codex exec`, or Ostrom Workers and the Ostrom PR/CI poller.

**Rollback.** Target under two minutes per lane with no message loss. Pause the lane, transactionally move it to the restored T3 thread (incrementing `ostrom-roster/v1` generation), forward remaining queued inbox rows, then stop its daemon slot. Preserve each row's stamped message ID and sender-scoped `client_request_id`; record the T3 bridge queue receipt before marking the row settled. The 24-hour pilot accounting across legacy, mixed, and moved lanes must never double-count forwarded rows. An additive inbox table and runtime columns require no destructive migration to roll back a lane or disable the daemon.
