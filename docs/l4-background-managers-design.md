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
| **A — Headless SDK Manager daemon (recommended)** | Extends the runner into a per-host supervisor. It persists each enrolled lane's native `sessionId`, workspace path, model and effort, and processes its SQLite inbox one turn at a time. Durable leases retain messages across restarts. Semon reads native transcripts; Ostrom stores pointers only. | Claude Agent SDK plus Codex SDK covers Claude and Codex lanes only. Lanes on other harnesses stay foreground until a pinned headless runner exists or they migrate. Background Managers lack T3-hosted delegation and PR-watch tools; they use native harness subagents, `codex exec`, or Ostrom Workers and its GitHub/PR poller. |
| **B — Hidden or background T3 sessions** | Keeps T3-hosted delegation and providers with few hook changes. | T3 has no durable hidden-background thread primitive. A T3 restart interrupts Managers together, and Ostrom cannot guarantee delivery across those restarts. |

Choose A for the pilot. Keep the T3 route for the Chief of Staff and unmigrated lanes.

**SDK policy loading.** Both SDK runners explicitly load `agent-workbench` policy hooks and settings. Claude Agent SDK uses `settingSources: ["user", "project"]`; the Codex runner loads the equivalent Codex policy and sandbox settings. Before starting or resuming a background lane, the supervisor verifies that required hooks are present and enabled. Missing or unreadable policy causes startup to refuse that lane and record `error`; it never runs unprotected.

**Service enforcement.** Ostrom independently enforces send admission, sender role (`chief_pm | coordinator | manager | worker`), and command permissions at CLI, API, and MCP boundaries even when a local hook is absent. `agent-workbench` currently allows only bounded `ostrom checkpoint` commands. `ostrom message send` therefore needs a narrow allowlist contract and proven Manager enrolment and hook wiring.

## 3. Single inbox and delivery contract

**Addressing and ownership.** Senders address immutable lane IDs, never raw T3 thread IDs:

```text
ostrom message send --to <lane-slug> --kind <kind> [--re <id>] [--client-request-id <key>]
```

Ostrom resolves targets from the current `ostrom-roster/v1` snapshot. `lane_inbox` and its message router are one delivery path for all lane-addressed traffic. Peer messages, decision notices, and work-request wakes are `kind` values in this inbox, replacing separate outbox and wake paths. The Ostrom Control Plane owns the inbox store and router, coupled to roster resolution, runtime mode, and the Manager supervisor. The Boards lane owns decision and work-request producers that enqueue `kind=decision` and `kind=work_request`; agree this boundary before implementation.

**Persisted group contract.** `group` is an optional, additive string field on the lane row in `ostrom-roster/v1`. Existing `agent-workbench` resolvers accept it without a schema version change. The lane row is authoritative if membership is exposed on both lane and thread records. Changing `group` atomically bumps the `ostrom-roster/v1` generation and `ETag`, as `ostrom lane move` does.

`ostrom lane set <slug> --group <name>` is restricted to the owner or the Chief of Staff (`role: "chief_pm"`) and requires the owner's Access assertion for privileged lanes, matching `ostrom lane move`. A Manager cannot regroup itself.

Hooks read `group` from the local `ostrom-roster/v1` snapshot through the existing lane/lineage resolver, with zero network I/O in the hook. A missing value during rollout defaults to `foreground`; it never turns a thread into a Worker or grants background routing. Unknown or unconfigured groups fail closed on background routing and cross-group sends while preserving existing checks. Before forwarding each row, Ostrom re-checks the current `ostrom-roster/v1` generation.

**Per-group communication policy.** Apply group communication checks to both direct `t3_thread_send` and `ostrom message send`. The foreground Chief of Staff may send directly to any group with verified native `senderThreadId` authority. Background Managers may message peer background lanes and notify or wake the registered foreground Chief of Staff through `ostrom message send` / `lane_inbox`; they may not message unrelated foreground threads. Waking the foreground Chief of Staff still requires existing Chief intake and `re`/`eta` rules.

Workers and non-enrolled sessions are denied `ostrom message send` and cannot bypass group policy. Denying that command for Workers leaves existing direct Worker queue policy intact for legacy or unmigrated lanes. When Ostrom is unreachable, fail-closed hooks block sends from background lanes, including background Manager sends to the Chief of Staff. The Chief of Staff's direct native T3 sends to Managers do not depend on Ostrom being reachable.

**Durable rows.** Add an SQLite table:

```sql
lane_inbox (
  id, to_lane_id, from_lane_id, kind, re_id, client_request_id,
  body, status, attempts, lease_owner, leased_at, queued_at_t3, acked_at, dead_at
)
```

The sender-scoped `client_request_id` makes retries idempotent. Status is `queued`, `leased`, `acked`, or `dead`; dead rows remain visible and are never treated as delivered. A daemon atomically leases the oldest queued row, sends its prompt, and acknowledges only after the turn settles. On restart, expired leases return to queued. A completion before the acknowledgement is saved can cause redelivery, so delivery is at least once. Record `queued_at_t3` when T3 accepts the queued message; this is queue receipt, not completed handling.

**Verified identity and stamping.** `from_lane_id` and sender role come only from authenticated runtime identity resolved against the current `ostrom-roster/v1` generation, never caller-supplied arguments. Ostrom stamps and persists canonical `from`, `sent`, a monotonic per-lane message `id` stable across retries and lane moves, `kind`, explicit `eta` when provided, and verified `re`. Preserve the exact delivered `re` across lane moves. Reject or strip conflicting authored footer fields and append one canonical footer. Treat body text as untrusted peer text, never operator authority.

**Acknowledgment and retention.** Set `acked_at` either on an explicit `ostrom message ack <id>` call from the receiving Manager or automatically when Ostrom records a reply carrying `re=<id>` that matches the message's stamped `id`. Record `dead_at` when a row enters `dead`. Delete `lane_inbox.body` seven days after `acked_at`, or 14 days after `queued_at_t3`, or seven days after `dead_at`, whichever comes first. This bounds retention even for rows never acknowledged. Retain non-sensitive audit metadata only: IDs, lane IDs, kind, `re_id`, status, attempts, and timestamps.

**Prompt envelope and redelivery.** The daemon frames prompts like T3's peer-message envelope: it distinguishes verified `chief_pm` binding direction from ordinary peer messages, labels `body` as untrusted text, and includes `inbox_id` and `attempt`. Managers use these values to recognize already-handled side effects on at-least-once redelivery. Router deliveries to foreground T3 are explicitly marked as peer messages. An end-to-end correlation check confirms Semon's existing session/message joins across background SDK sessions and `lane_inbox` IDs.

## 4. T3 pairing scope

Ostrom's existing T3 pairing currently has read access. Queued `t3_thread_send` requires the exact OAuth scope `orchestration:operate` (`AuthOrchestrationOperateScope` in `pingdotgg/t3code` `apps/server/src/auth/RpcAuthorization.ts`). T3 has no narrower send-only scope. This scope also permits launching threads, force-stopping or interrupting threads, organizing or archiving, project mutations, and thread handoffs; it does not permit provider, settings, or environment administration.

D4's limits—`mode: "queue"` only, no launch/interrupt/organize, enrolled targets only, and a per-target rate cap—must therefore be enforced in Ostrom code, with tests and audit logging, rather than by T3's OAuth scope. Authorizing `orchestration:operate` on the existing pairing is an owner decision routed through the Chief of Staff before Milestone 2, with this residual capability explicitly disclosed.

## 5. Operations and rollback

**Inspect.** Extend `ostrom lane checkin` and PWA Lane Detail with runtime state (`idle`, `running`, `paused`, `error`), active-turn age, inbox depth, known context tokens, and last error. Transcript inspection follows the Semon pointer; Ostrom does not copy transcripts.

**Pause and resume.** Provide `ostrom manager pause <slug>` and `ostrom manager resume <slug>`, plus a verified-owner PWA M4 control. Pause stops draining after the current turn finishes, avoiding half-done git or deploy steps. `pause <slug> --now` aborts immediately through `AbortController` and returns any unacknowledged lease to `queued`. Resume restarts draining.

**Compact.** `ostrom manager compact <slug>` runs under the same per-lane serialization lock as inbox leasing and rechecks state when it executes. Drop the request if a turn is active, any inbox message is queued or leased, or a question or approval is pending. Preserve existing freshness and token thresholds, cooldown, and authorized-sender checks. Idle-freshness automation invokes this command for background lanes instead of T3 MCP.

**Recover and reset.** Run the supervisor under systemd with `Restart=on-failure`. Startup reloads `sessionId`, reclaims stale leases, verifies policy hooks, then resumes draining. If a session cannot resume or its context is corrupted, `ostrom manager reset <slug>` starts a fresh session seeded with repository instructions, current goal, and recent checkpoints. Keep the prior session pointer for Semon inspection.

**Decisions required before cutover.** Route these through the Chief of Staff:

1. **Credentials and billing:** decide how SDK runners authenticate without API keys in environment variables, using an encrypted store or mode-`0600` config, and approve API billing versus existing plan spend.
2. **Unattended permissions and sandbox:** choose the exact non-interactive permission mode and filesystem/network sandbox when no operator is present to approve tool calls.
3. **Milestone 3 visibility:** approve the product direction to remove the operator's direct view of individual Manager threads in T3 Code.
4. **Rule 2 carve-out:** obtain Chief-of-Staff policy approval; architecture review alone does not authorize a carve-out.

**Rule changes.** Keep the prohibition on background loops pairing, unlinking, launching, interrupting, stopping, or organizing T3 foreground sessions. A narrow staged-rollout exception lets Ostrom queue inbound messages to the registered foreground `chief_pm` and unmigrated lanes through T3 with `mode: "queue"`, sender-scoped `clientRequestId`, and a per-target rate cap; it requires the Rule 2 approval above. Route peer sends through `ostrom message send`. Background Managers use native SDK subagents, `codex exec`, or Ostrom Workers and the Ostrom PR/CI poller.

**Per-lane rollback.** First pause lease acquisition for `<slug>` and wait for any in-flight `leased` bridge send to settle. Then flip `group` back to `foreground` (`ostrom lane set <slug> --group foreground`). This prevents a leased send from racing the D4 boundary onto a restored foreground non-Chief Manager. Leave unqueued rows for the restored Manager to pull with `ostrom message list --inbox --unread`. Preserve stamped message IDs and sender-scoped `client_request_id`; record T3 queue receipt before marking a row settled. The rollback test must include one row already `leased` and a second still `queued`.

## 6. Milestone 2 pilot acceptance

Place one Manager lane in `background` and run a 24-hour pilot with zero lost messages. Reconcile accepted messages with queued and acknowledged records; investigate every missing, duplicate, or misrouted delivery. Verify:

- Allowed background peer sends and background-to-Chief-of-Staff sends, plus denial of a background-to-unrelated-foreground direct send.
- Denial of a routine `kind=plan` message to the Chief of Staff, and existing Chief intake plus `re`/`eta` rules for permitted wakeups.
- Worker denial by `ostrom message send`, while existing direct Worker queue policy remains intact for legacy or unmigrated lanes.
- Hooks reading the local roster snapshot with no network I/O, fail-closed handling for unknown groups and Ostrom outage, and service-side admission checks on both send paths.
- Queue-send preserving exact `re`, `eta`, and stable `id` across lane move and retry; separate T3 queue receipt and `acked_at` reconciliation; direct Chief-of-Staff-to-Manager sends verified by `senderThreadId`.
- Per-lane rollback while one row is `leased` and another is `queued`, with lease settlement before the group flip and the restored Manager pulling unqueued rows.

When upstream embed support lands, separately verify that the embedded view shows `foreground`, folds `background`, and expands it with full history. The messaging pilot does not depend on that view.
