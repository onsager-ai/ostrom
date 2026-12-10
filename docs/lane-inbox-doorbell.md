# Lane inbox and doorbell

Design for review. Start with one Coordinator lane and verify that batching reduces turns
while preserving sender controls and making it clear which messages the receiver handled.
The owner chooses the store. Prefer **B, the T3 queue**, if it can meet the native interface
requirements below. It retains the existing sender controls. **A, the Ostrom lane inbox**,
reuses send and acknowledgment but needs new message controls and a change to reply handling.
Both need an authorized way to wake an idle lane. Keep the manual T3 workflow until the
relevant capabilities are verified. Each route has one pending peer message store. A doorbell
is a request to check for work and carries no message body.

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
  A needs to exclude the pilot route from this forwarding and read pending items at turn start.
- The exposed T3 `t3_queue` lists pending entries in send order using pages, reads one
  entry up to 16,000 characters, replaces text while preserving attachments, cancels,
  reorders before another queued run or to the end, and promotes an entry to steer a
  specified running turn. Writes fail after the entry leaves the queue. Cancel takes a
  queued run ID with no expected revision. `t3_thread_send` in queue mode can start an idle
  turn. The exposed tools provide no documented held enqueue or conditional idle wake.
- [Agent Workbench's (AWB) policy hook](https://github.com/onsager-ai/agent-workbench/blob/539f6b9cadaacdfd5a4439e1dcae6d3841ae16c5/skills/orchestrate-harnesses/scripts/policy-hook.mjs)
  handles native prompt-submit and stop events on supported paths, stamps outbound `WB_MSG`
  footers, and requires Workers to queue sends to Managers. Its existing prompt context output
  is harness-specific. The reviewed hook does not inject a whole queue or acknowledge at a
  specific revision. Verify the deployed pilot harness end to end.
- Alertmanager groups by alert name and host, applies inhibition and emits resolutions. The
  current bridge formats critical groups and attempts T3 and Telegram delivery. Its source
  has no per-condition acknowledgment or hourly send limit.

## Sender and receiver parity

An unread item is pending. Reading leaves its state unchanged. Handled means the recipient
explicitly identifies the version whose request it covered or deliberately disposed of. A
reply reference alone is insufficient. Both participants see the same accepted text verbatim
with the same `WB_MSG` ID. The acknowledged version is final. A later correction uses a
new message ID and references the original.

| Action | A · Ostrom lane inbox | B · T3 queue |
| --- | --- | --- |
| Send and inspect in order | Reuse send and recipient list. Add a sender-scoped pending view and mutable order, checked against enrolled identities. Define normalization at submit and preserve the accepted text on every read. | Use native list and read. Verify both participants can read the same item without gaining broader thread access. Verify complete body reads up to an enforced accepted size, beyond previews and across pages. |
| Edit unread in place | Add sender-only edit of the pending row. Keep ID, order and routing fields. Advance the revision even if an edit restores the original text. | Use native edit. Verify the same run ID, order and attachment references. Preserve authenticated routing and the `WB_MSG` ID across edits, including edits to the footer. |
| Retract or reorder | Add sender-scoped retraction and move within the recipient's pending order. Retraction ends ack eligibility. A move changes the order on subsequent reads. | Use native cancel and reorder. Verify author controls and recipient order. A move changes delivery order for later reads and leaves the content revision intact. |
| Promote to steer | Route the sender action through an authorized AWB/T3 steer. Claim the expected revision against ack, edit and retract, then settle once against an exact T3 outcome. An ambiguous result leaves promotion unresolved until reconciliation. This handoff needs a supported contract. | Use native promotion to a specified active run under the same authority and pending-question checks as direct steer. Once accepted, the item leaves the queue and goes through native steer. |
| Cancel only covered items | Extend ack to require pending state and the handled revision. Supersede ID-only and implicit `re` ack for pilot messages. | At turn end, AWB translates explicitly handled items into conditional cancel of the exact queued run IDs and revisions. The exposed ID-only operation is insufficient. |
| Edit while reading or after ack | An edit that wins the race leaves the new revision pending. An ack that wins closes the item to future edits. Keep the body while pending and document historical retention. | Require the same race outcome. After an item leaves the queue, pending read and edit end. Verify native turn history for delivered or steered text. A canceled queue entry has no separate inbox archive. |

Retraction prevents future delivery and stale acknowledgment. Text already visible to a
recipient cannot be recalled. Recheck the current version before an irreversible action.

## AWB turn and wake contract

1. **Submit.** The sender uses the selected store with verified identity and existing routing
   policy. Each entry carries sender, kind, optional `re`, stable `WB_MSG` ID and verbatim
   accepted body. In B the queued run ID is the queue handle. The footer carries correlation
   and display data. Authority comes from the verified sender and routing contract. The owner
   and Chief of Staff may bypass batching through explicit native steer under existing safeguards.
2. **Coalesce.** Once the selected store accepts a send, the intake path records wake intent
   in Ostrom. A already has the accepted inbox write. In B, AWB needs a verified native
   acceptance signal and records the intent from its receipt without copying the body. Ostrom
   holds at most one pending wake intent per lane. Give the first ordinary
   arrival about 60 seconds while idle so other entries can join. Further arrivals do not
   indefinitely extend the window. Busy lanes wait for the next eligible turn. Recheck that
   the target is still enrolled and has pending work. A manual turn that acquires a snapshot
   can serve the intent. Arrivals outside its snapshot remain pending. An unchanged unhandled
   item stays available without starting repeated turns. New work, revised content, increased
   priority or a wake that could not be delivered can make the lane eligible again.
3. **Start.** On the recipient's native turn-start hook, AWB takes a consistent snapshot of the
   whole pending queue in stored order. Read all pages and complete bodies and preserve supported
   attachment references. Inject the entries as message data with their sender, kind, `re` and
   `WB_MSG` ID, plus the queue ID and revision used for acknowledgment. Keep the snapshot and
   handled IDs with that turn. If the full batch cannot be read or fit into supported context,
   surface the failure and leave items pending. In B, the entries must remain pending across
   the turn. Verify whether native dispatch consumes a head entry before the hook or starts
   follow-up turns for the remaining entries.
4. **Finish.** On successful turn completion AWB attempts conditional removal only for
   explicit `(entry ID, revision)` pairs in the snapshot, reported by the authenticated
   recipient and tied to that turn. A peer can neither grant authority via message text nor
   forge completion. A read, stop event, reply reference or blanket ack does not qualify.
   Unhandled items, failed or interrupted turns, and turns with open questions leave the
   affected entries pending. After a lost cancel reply, retry only if the same revision is
   still pending and the retry can use the same precondition. A superseded or departed entry
   is left alone. Absence only establishes that the item is no longer pending.
5. **Wake safely.** A running turn, pending question, unknown state or mismatched target binding
   defers the wake. Enforce those conditions where wake commits. An idle check followed by an
   unconditional send leaves a race. Doorbells must never steer, interrupt, restart or answer a
   question. Use the same intent identity on retry and reconcile an ambiguous result before
   retrying. A receiver can still start a manual turn. AWB must have an authorized way to
   observe a due Ostrom intent even when no turn is running. A turn-start hook alone can
   consume pending work on an existing turn but cannot start an idle one.

| Race | Result |
| --- | --- |
| Receiver reads revision 1, then the sender edits to 2. | Ack of 1 conflicts and 2 remains pending. If ack wins first, the edit fails as closed. |
| Sender retracts or promotes before the snapshot. | The item is absent from the batch. Successful promotion goes through native steer. |
| Sender promotes after injection. | Earlier text may already be visible. Reconcile promotion and completion against the same item so AWB cannot also cancel it or inject it again. |
| A manual turn starts or a question opens as a doorbell is due. | The native wake defers. The manual turn serves only the work it actually acquires. The remaining priority work is available at the next eligible turn. |

## Availability and responsibilities

Ostrom owns message state in A. In B, T3 is the sole store for peer messages and Ostrom owns
only coalesced wake intent and alert state. Outcomes and misses can be recorded as metadata.
Alert condition records represent monitoring facts. AWB owns native hook execution and policy
checks for queue interactions through existing authorized surfaces. T3 owns native message
order, run state and queue mutation. Ostrom background workflows cannot autonomously send,
steer, launch, stop or otherwise control T3. Owner-clicked M4 routes retain their separate
scope and verified Access identity.

If Ostrom is unreachable, use plain T3 under existing send rules and record a batching miss.
This can use native delivery timing. In A, fall back only on definite failure to accept or an
authorized lookup that proves the original request was not accepted. Reconcile an ambiguous
timeout using the same request ID first. Once Ostrom is reachable, record the miss through
operational logging with the message ID and reason and keep the fallback body in T3. In B, if
T3 accepted the send before wake registration failed, the entry stays in T3 for a native turn
or later reconciliation. Retrying intake requires the original request identity and verified
server-side deduplication.

If T3 is unreachable, accepted A messages stay pending. In B, the sender retains the original
for any unsent or uncertain delivery and checks authoritative state before retrying with the
same identity. An unavailable or ambiguous wake, ack or steer is never treated as handled.
Alert state and a critical page through existing notification delivery can still work during
a T3 outage. This design requires no external credential changes.

## Alert delivery

Keep Alertmanager grouping, inhibition and resolved notifications. Use each alert's source
fingerprint or stable label identity within its source. Keep one open item per alert key
with current details, severity, count and `lastSeen`. Updates amend that item and exact
webhook retries are idempotent. Resolve closes the current occurrence. Only a later new
occurrence can reopen it. Preserve each alert's identity and occurrence time inside grouped
webhooks so an old or duplicate update cannot reopen it or inflate the count. Count only
distinct observations the source can establish. Repeated delivery alone cannot establish
another observation.

Host down, T3 down, security, critical queue and budget-cap conditions request an immediate
wake when safe, or take highest priority at the next eligible turn. Ordinary alerts use
the coalescing window. Include active alerts ahead of routine work, preserving the peer
queue's native order. Resolve is independent of the receiver handling the alert notice.

Use existing owner Telegram delivery for critical conditions only. Limit it to one page
attempt per condition in a rolling hour across retries, restarts and resolve/reopen. Reserve
the attempt before sending so an ambiguous response cannot produce a duplicate page. Surface
failed and ambiguous attempts in delivery status. Acknowledge Alertmanager on acceptance of
condition state and track T3 and Telegram outcomes independently. Switch the pilot's covered
conditions off the legacy page path at cutover to avoid two senders. If the available path
cannot enforce the hourly limit, defer the alert cutover.

## Feasibility, pilot and rollback

Get a written architecture review. AWB and T3 owners verify the pinned pilot interfaces before
implementation and the owner chooses A or B based on the results.

- **Conditional cancel.** B requires a native revision or a verified, atomic equivalent
  that survives an edit back to identical text. A fresh read followed by ID-only cancel
  can still delete an intervening edit. Verify participant access, a complete ordered
  snapshot, and queue retention across turn start, cancel and promotion. Keep B's automated
  ack and batching off if the contract fails. A can implement conditional ack in its store
  and still needs the sender controls and a safe native promotion handoff.
- **Wake and hooks.** Verify how B holds ordinary sends during coalescing, how both options
  wake only at an eligible boundary, and how AWB injects the whole batch and receives
  authenticated handled IDs. If a capability is missing, the owner decides whether to
  seek a supported native capability and separately authorize its use or retain manual
  operation. No new client, proxy credential or unattended Ostrom call fills this gap.
- **Alerts.** Verify grouped retry and resolve traces, occurrence identity, and the single
  owner of paging using the existing authorized path before changing delivery.

Settle pre-cutover items in their original store before changing routes. Begin with bounded
Coordinator traffic. Compare native queue state and turn receipts, Ostrom delivery outcomes
and condition state, and Alertmanager and Telegram results. These signals show whether the
pilot saved turns and where each item landed. Exercise concurrent edits and lost replies
explicitly because normal receipts cannot prove the ordering under those races.

| Acceptance check | Pass condition |
| --- | --- |
| Ordered intake and sender controls | Both sides read the same long and multiline bodies and supported attachments. Exercise edit, reorder, retract, promote and edit after ack. Deny unauthorized cross-lane operations. Several messages produce one ordinary wake. |
| Partial handling and cancellation | Only selected revisions leave pending state. Race edit, edit back to the old text and retract against ack. Verify partial cancel failure, retry, interruption and open-question behavior. |
| Safe delivery and recovery | Race a manual turn and new question against the wake. Exercise privileged steer, reused request IDs, lost replies, deferred wake, Ostrom fallback and recorded miss, and T3 outage and recovery. Verify native dispatch does not double-deliver. |
| Alert behavior | Replay a grouped webhook, update and resolve one key, send an old update, and reopen. Verify one open item, immediate safe wake or next-turn priority and hourly critical paging during T3 failure. |
| Rollback | Disable pilot wake, injection and automatic ack. Settle in-flight operations, restore manual T3 intake, and retain manual access to outstanding items in their authoritative store. Clear only reconciled pilot wake intent. Restore the previous alert route after disabling pilot paging. Verify pending bodies and alert updates survive without duplicate wake or page. |

Pause and roll back on a lost or duplicated message, a wake that overrides a pending question,
a stale cancellation or a duplicate owner page. Expand after pilot acceptance and rollback
checks pass. Public repository checks run on GitHub-hosted CI.

| Stage | Estimated elapsed hours once inputs are available |
| --- | ---: |
| Design review and AWB/T3 capability checks | 3–6 hours plus reviewer and owner decision wait |
| B implementation, if the native capabilities exist | 6–10 hours |
| A implementation, if the native wake and promotion capabilities exist | 12–20 hours |
| Alert integration and paging cutover for the selected option | 4–8 hours |
| Coordinator acceptance, rollback rehearsal and review | 4–8 hours plus reviewer availability |

Estimates start after the prior stage clears and exclude upstream T3 work. Record any failed
dependency check and leave the affected rollout disabled.
