# Lane inbox and doorbell

The operator selected **B, the T3 queue**, as the sole pending peer-message store for
the Coordinator pilot. Start with one lane and verify that batching reduces turns while
preserving sender controls and making it clear which messages the receiver handled.
**A, the Ostrom lane inbox, was rejected.** It would reuse send and acknowledgment, but
would require new sender controls and a safe handoff to T3 for promotion. It would still
need the same native wake contract. The comparison below records that tradeoff.

Keep manual T3 delivery under existing queue rules until the native contracts are
verified and the owner separately authorizes the wake actor and its credentials. A
doorbell asks the recipient to check for work and carries no body. AWB owns any upstream
filing to request native T3 support.

## Current behavior

- [Ostrom's store](../src/platform/lane-inbox.ts) holds sender and target lanes, kind, reply
  reference (`re`), stable `WB_MSG` ID, and a sender-scoped idempotency key. The [CLI](../src/platform/cli.ts)
  exposes `message send`, `message list`, and `message ack`. Inbox reads bind to the recipient
  and unread results sort oldest first. The store normalizes incoming text, strips authored
  footers and prunes bodies under its retention rules. Ack is by ID, and a reply with a
  matching `re` can also ack an item. The [API](../src/platform/api.ts) has no sender edit,
  retract, reorder or promote operation.
- Ostrom's optional [inbox router](../src/platform/lane-inbox-router.ts) leases rows and
  forwards bodies individually through its [queue-only client](../src/connectors/t3/mcp-client.ts).
  It accepts `queued` and `started` T3 receipts. A receipt only records T3 acceptance.
  At cutover, A would exclude the pilot route from this forwarding and read pending items at
  turn start.
- The exposed T3 `t3_queue` lists pending entries in send order using pages, reads one
  entry up to 16,000 characters, replaces text while preserving attachments, cancels,
  reorders before another queued run or to the end, and promotes an entry to steer a
  specified running turn. Writes fail after the entry leaves the queue. Native revisions and
  expected-revision cancel and promote are absent from the exposed interface. The capped reads
  and paginated list provide no complete, consistent snapshot contract. `t3_thread_send` in
  queue mode can start an idle turn. The exposed tools provide no documented held enqueue,
  held retention across dispatch, or conditional idle wake.
- The observed deployed Agent Workbench (AWB) sources handle native prompt-submit and stop
  events on supported paths, stamp outbound `WB_MSG` footers and require Workers to queue
  sends to Managers. Prompt context output is harness-specific. `UserPromptSubmit` fires on
  an existing prompt, and Codex can invoke it multiple times in one native turn. `Stop` alone
  does not prove successful completion or identify handled entries. The hook has no verified
  whole-batch injection or revision-bound handling contract. The deployed T3 binary still
  needs its own pin and contract verification. [Observed AWB source](https://github.com/onsager-ai/agent-workbench/blob/d1424f880100109db1dc62c3ee9686399110853a/skills/orchestrate-harnesses/scripts/policy-hook.mjs)
- The current check-then-send pattern reads thread and pending-request state, then calls
  `t3_thread_send` separately. A turn, question, or competing doorbell can arrive between
  those calls. That race rules out check-then-send for either pilot option.

## Sender and receiver parity

An unread item is pending. Reading leaves its state unchanged. Handled means the recipient
explicitly identifies the version whose request it covered or deliberately disposed of. A
reply reference alone is insufficient. Both participants see the same accepted text verbatim
with the same `WB_MSG` ID. The acknowledged version is final. A later correction uses a
new message ID and references the original.

| Action | A · Ostrom lane inbox (rejected) | B · T3 queue (selected) |
| --- | --- | --- |
| Send and inspect in order | Reuse send and recipient list. Add a sender-scoped pending view and mutable order, checked against enrolled identities. Define normalization at submit and preserve the accepted text on every read. | Require a complete native snapshot in queue order, with full accepted bodies, supported attachments, authenticated sender and routing metadata. Enforce participant access to individual entries without granting broader thread access. |
| Edit unread in place | Add sender-only edit of the pending row. Keep ID, order and routing fields. Advance the revision even if an edit restores the original text. | Preserve the native queue ID, order, attachment references, authenticated sender and `WB_MSG` ID across edits, including footer edits. Advance the native revision on every accepted edit, including A → B → A content changes. |
| Retract or reorder | Add sender-scoped retraction and move within the recipient's pending order. Retraction ends ack eligibility. A move changes the order on subsequent reads. | Use native cancel and reorder. Verify author controls and recipient order. A move changes delivery order for later reads and leaves the content revision intact. |
| Promote to steer | Route the sender action through an authorized AWB/T3 steer. Claim the expected revision against ack, edit and retract, then settle once against an exact T3 outcome. An ambiguous result leaves promotion unresolved until reconciliation. This handoff needs a supported contract. | Atomically promote the expected revision to a specified active run under the same authority and pending-question checks as direct steer. Once accepted, the item leaves the queue and goes through native steer. |
| Cancel only covered items | Extend ack to require pending state and the handled revision. Supersede ID-only and implicit `re` ack for pilot messages. | At turn end, AWB translates explicitly handled items into conditional cancel of the exact queued run IDs and revisions. The exposed ID-only operation is insufficient. |
| Edit while reading or after ack | An edit that wins the race leaves the new revision pending. An ack that wins closes the item to future edits. Keep the body while pending and document historical retention. | Require the same race outcome. After an item leaves the queue, pending read and edit end. Verify native turn history for delivered or steered text. A canceled queue entry has no separate inbox archive. |

Retraction prevents future delivery and stale acknowledgment. Text already visible to a
recipient cannot be recalled. Recheck the current version before an irreversible action.

## AWB turn and wake contract

1. **Submit.** The sender uses the native T3 queue with verified identity and existing
   routing policy. Each entry carries sender, kind, optional `re`, stable `WB_MSG` ID and
   verbatim accepted body. The queued run ID is the queue handle. The footer carries correlation
   and display data. Authority comes from the verified sender and routing contract. The owner
   and Chief of Staff may bypass batching through explicit native steer under existing safeguards.
   That steer follows native delivery without triggering a second batch in the same turn.
2. **Coalesce.** After a verified native acceptance, AWB records a body-free wake intent
   in Ostrom from the T3 receipt. Ostrom holds at most one pending wake intent per lane. Give
   the first ordinary arrival about 60 seconds while idle so other entries can join. Further arrivals do not
   indefinitely extend the window. Busy lanes wait for the next eligible turn. Recheck that
   the target is still enrolled and has pending work. A manual turn that acquires a snapshot
   can serve the intent. Arrivals outside its snapshot remain pending. An unchanged unhandled
   item stays available without starting repeated turns. New work, revised content, increased
   priority or a wake that could not be delivered can make the lane eligible again.
3. **Start.** With an authenticated native turn ID, the AWB hook acquires at most one
   consistent snapshot of the whole pending queue per eligible turn. Native hold must
   retain all entries across doorbell dispatch, including the head. Held entries cannot start
   follow-up turns on their own. Inject the complete ordered entries as message data with
   sender, kind, `re`, `WB_MSG` ID, attachments and the entry ID and revision for acknowledgment.
   If the full batch cannot be read or fit into supported context, surface the failure and
   leave the items pending. A repeated prompt-submit in the same turn cannot acquire or inject
   a second batch.
4. **Finish.** The AWB hook holds only the snapshot identities and explicitly handled
   `(entry ID, revision)` tuples in turn-scoped state, bound to the authenticated recipient
   and native turn. AWB stores no message bodies. A verified successful completion of
   that turn permits conditional removal only for tuples in its snapshot that the authenticated
   recipient explicitly reported handled. Message text, a read,
   a stop event alone, a reply reference and a blanket ack convey no authority to remove an
   item. Unhandled items, failed or interrupted turns, open questions, or lost turn state
   leave affected entries pending. Discard the turn-scoped state after settlement. The
   approved receipt lives in AWB's bounded audit log and survives native cancel. It contains
   only the `WB_MSG` ID, revision, authenticated turn ID and outcome. Preserve that correlation
   before cancel and record a confirmed outcome only from authoritative evidence. After a
   lost cancel reply, retry only against the same pending revision with the same precondition.
   A superseded or departed entry is left alone. Absence only establishes that the entry left
   pending state, and an unresolved outcome stays unknown.
5. **Wake safely.** A proposed recipient-bound AWB actor observes due intents on the idle
   side and authenticates to T3 for the enrolled recipient. It runs independently of
   `UserPromptSubmit` and outside Ostrom's unattended workflows. T3 must atomically verify the
   actor and target, confirm no active turn, pending question or competing doorbell, and commit
   the body-free wake and a deduplicated receipt keyed to that recipient and intent. Unknown
   eligibility defers the wake. Retrying the same intent returns its committed receipt without
   starting another turn. Doorbells cannot steer, interrupt, restart or answer a question.
   A manual turn can still start under native rules. Once T3 enforces this contract on the
   pilot build, the owner must approve the actor's recipient scope, wake permission and
   credentials before any automated wake. Receipt approval grants only the bounded audit record.

| Race | Result |
| --- | --- |
| Receiver reads revision 1, then the sender edits to 2. | Ack of 1 conflicts and 2 remains pending. If ack wins first, the edit fails as closed. |
| Sender retracts or promotes before the snapshot. | The item is absent from the batch. Successful promotion goes through native steer. |
| Sender promotes after injection. | Earlier text may already be visible. A successful promotion closes that queue entry to cancellation and further batch injection. |
| Owner or Chief of Staff steer races a snapshot. | Honor the native steer without a second batch. Suppress acknowledgment of the prior snapshot for that turn and leave its entries pending for a later eligible turn. |
| A manual turn starts, a question opens, or another doorbell wins as a wake is due. | The native wake defers or returns the receipt for the same committed intent. The winning turn serves only the work it actually acquires. The remaining priority work is available at the next eligible turn. |

## Availability and responsibilities

T3 is the sole store for pending peer messages. It owns run state, atomic wake, native
message order and queue mutation. Ostrom owns coalesced wake intent. AWB owns native hook
execution, policy checks and the bounded audit log. The proposed idle-side actor would
run in AWB after separate authorization. Ostrom background workflows cannot autonomously
send, steer, launch, stop or otherwise control T3. Owner-clicked M4 routes retain their
separate scope and verified Access identity.

If Ostrom is unreachable, use manual T3 delivery under existing send rules for messages
T3 has yet to accept. Record the batching miss. If T3 already accepted a held entry when
wake registration failed, the entry stays in T3 for an eligible turn or later reconciliation.
Resolve uncertain acceptance against T3 before using manual delivery. Retrying intake
requires the original request identity and verified server-side deduplication. If T3 is unreachable,
the sender retains the original for any unsent or uncertain delivery and checks authoritative
state before retrying with the same identity. An unavailable or ambiguous wake, ack or steer
is never treated as handled.

[Alert condition handling and paging](alert-condition-delivery.md) can be evaluated on the
existing monitoring path. The later key-based alert wake and hook delivery depend on the
native contracts below.

## Feasibility, pilot and rollback

Verify the native contracts with AWB and T3 maintainers against the actual pilot harness
and T3 build. Keep manual delivery while any applicable native contract or wake actor
authorization remains open.

- **Wake and turn lifecycle.** Verify native eligible-idle wake, intent deduplication, native
  turn identity, one injection per eligible turn, a trusted steer signal that suppresses
  acknowledgment of a raced snapshot, authenticated handled tuples and successful completion
  on each pilot harness. An Ostrom wake-intent record or a check-then-send caller cannot
  close the native wake race.
- **Held T3 queue.** Verify native hold from enqueue through dispatch, including the head,
  consistent full reads in queue order, stable identity, authenticated sender, participant
  permissions and atomic expected-revision cancel and promote, including edit back to
  identical text. The exposed tools leave these requirements unresolved. Reading immediately
  before ID-only cancel can still delete an intervening edit.
- **Wake actor approval.** Bring the verified native enforcement, proposed per-recipient
  permission scope and credentials to the owner for approval before enabling the actor.

Settle pre-cutover items in their original store before changing routes. Begin with bounded
Coordinator traffic. Compare native queue state and AWB turn receipts alongside Ostrom
wake-intent outcomes to see whether the pilot saved turns and where each item landed.
Exercise concurrent edits and lost replies explicitly because normal receipts cannot prove
the ordering under those races.

| Acceptance check | Pass condition |
| --- | --- |
| Ordered intake and sender controls | Both sides read the same long and multiline bodies and supported attachments. Exercise edit, reorder, retract, promote and edit after ack. Deny unauthorized cross-lane operations. Several messages produce one ordinary wake. |
| Partial handling and cancellation | Only selected revisions leave pending state. Race edit, edit back to the old text and retract against ack. Verify partial cancel failure, body-free receipts after cancel, turn-state loss, interruption and open-question behavior. |
| Safe delivery and recovery | Race a manual turn, new question and competing wake against a due intent. Race privileged steer against snapshot acquisition and handling. Verify repeated prompt-submit cannot inject twice, and held entries survive wake dispatch. Exercise reused request IDs, lost replies, deferred wake, manual fallback and T3 outage and recovery. |
| Rollback | Disable pilot wake, injection and automatic ack. Settle in-flight operations, restore manual T3 intake, and retain manual access to outstanding items in their authoritative store. Clear only reconciled pilot wake intent. Verify pending bodies survive without a duplicate wake. |

Pause and roll back on a lost or duplicated message, a wake that overrides a pending question,
or a stale cancellation. Expand after pilot acceptance and rollback checks pass. Public repository checks run on GitHub-hosted CI.

| Stage | Estimated elapsed hours once inputs are available |
| --- | ---: |
| AWB/T3 capability assessment | 3–6 hours plus reviewer availability |
| T3 queue integration, after native verification and owner authorization | 6–10 hours |
| Coordinator acceptance, rollback rehearsal and review | 4–8 hours plus reviewer availability |

These are conditional effort ranges for review and pilot work. There is no reliable delivery
date until the native gaps and wake actor authority are resolved. Upstream changes, any new
AWB hook capability and approval wait are outside the estimates. A failed dependency check
keeps the affected rollout disabled.
