# Alert condition delivery

## Current route

Alertmanager groups by alert name and host, applies inhibition and sends resolved events.
The infrastructure bridge reads those groups on loopback, forwards critical entries to the
Chief of Staff's T3 thread and attempts a page to the configured Telegram chat. The bridge acknowledges noncritical groups and skips delivery. Warnings are available through the existing
[Ostrom host-metrics readout](platform.md) for the coordinator's review and routing to the
owning lane.

For an urgent incident, the existing manual route is a queued T3 alert to the Chief of
Staff with the impact, owner and next action. Queue mode preserves any active turn and
open question. Telegram stays critical-only and owner-only. The bridge uses its configured
bot and chat and invokes a local T3 CLI send. Its source alone cannot verify the deployed
CLI's queue behavior, the chat's owner binding or successful delivery. Keep the existing
routes and operator policy while verifying those properties.

The bridge formats each critical group independently. It has no per-condition state or
hourly limit. Its webhook response follows the T3 command's result, while the Telegram
attempt happens first. A T3 failure can cause Alertmanager to retry and the bridge to
attempt another page. Alertmanager's group and repeat intervals do not enforce a
per-condition limit on delivery attempts.

## Condition state and paging

Continue using Alertmanager grouping, inhibition and resolved events. Keep one canonical
Ostrom record per alert condition, keyed by the source and its fingerprint or stable label
identity. Preserve each entry's occurrence time inside grouped webhooks. A distinct source
observation updates details, severity, count and `lastSeen` on the open record. An exact
retry leaves the record unchanged. Count only observations the source can distinguish, and
derive `lastSeen` from their evidence. A resolution closes that occurrence. Only a newer
occurrence can reopen it. Stale updates and resolutions must leave the newer occurrence
intact. Resolving the condition is independent of someone reading or handling the notice.

Critical conditions skip additional coalescing on existing routes where delivery is already
authorized. Alertmanager's own group wait still applies. Use the existing owner Telegram
route for policy-eligible critical conditions and reserve at most one page attempt per
condition in a rolling hour across retries, restarts and resolve/reopen. Reserve it before
sending so a timeout with an unknown result cannot cause a second page in the same hour.
Record failed and ambiguous attempts as delivery outcomes. Acknowledge the webhook when
condition state is accepted, and track each delivery result separately. Existing critical
delivery can operate independently of T3 availability.

The existing `/alerts` readout is an active snapshot: absence from it is not a resolution.
It does not carry explicit resolved evidence, and its display summary drops full labels.
Wiring the condition store to that readout would therefore lose resolved webhooks, leave
stale open conditions displayed, and provide no authorized terminal path to close them.
Integration needs a source path that supplies each alert's full identity, occurrence time,
and explicit resolution evidence. Do not infer resolution from absence or clear state through
a display-only endpoint.

Use the full canonical labels for the condition identity. Since severity is a label, a
severity change currently creates a different key and condition. If paging should follow the
same incident across severity changes, define and verify a deliberate paging-key normalization
before wiring; do not silently remove labels from condition identity.

Count the first firing of an occurrence once. The condition store currently counts later
firings only when each has a distinct, verified source observation time. A source with a
stable native observation identity could also distinguish firings. Changes to annotations
or other volatile values alone never increase the count. Bound accepted label
count and size, and bound receipt retention consistently with the retention limits proposed
in [#1135](https://github.com/onsager-ai/ostrom/pull/1135). Retention must preserve enough
replay evidence to reject duplicates and stale firing events, so pruning cannot let a replay
reopen a resolved occurrence. Agree on those bounds with the source retention window before
integration.

Compare sanitized grouped retry, update, resolution and reopen examples to establish
condition identity and count semantics. Webhook traces are needed to prove resolution ordering
and distinguish a repeat delivery from a new observation. Design and validation of condition
handling and the hourly limit can proceed with fixtures and the existing route contracts
before any native queue work.

## Migration and rollback

The alert-condition persistence change on the pinned implementation branch adds schema
version 59. Pull request #1137 also currently proposes schema 59 from base schema 58, so the
two open branches collide if merged independently. Neither branch has landed on `main` as of
the design update. Do not renumber either migration in anticipation. Whichever change lands
second must reconcile the migration ID and rollback versions against the updated base before
merge. For the alert migration by itself, rollback from schema 59 to 58 uses the stopped
SQLite backup and marker-only method documented in [running.md](running.md#prepare-a-stopped-rollback-from-schema-59-to-58).

Before changing delivery, verify the deployed bridge and configured sender authority,
queue semantics, owner chat binding, and a single owner of the paging attempt. Use existing
webhook responses, service logs and delivery receipts where available. Review the
operator-facing alert summary and failure status with the people who triage incidents.
Any change in a sender's permission, credential scope or recipient requires separate owner
approval. When switching covered conditions, turn off the old delivery path for that
destination before enabling the replacement. Keep current delivery when the authorized
route or hourly limit cannot be verified. Roll back by disabling the replacement before
restoring the previous route.

## Later alert delivery in lane turns

The [lane inbox and doorbell design](lane-inbox-doorbell.md) covers key-based batching and wake.
After native enforcement is verified and the owner authorizes the wake actor, Ostrom can
publish alert wake intents and expose open conditions through recipient-authorized reads.
Ostrom sends nothing to T3. The AWB hook reads open conditions from Ostrom and pending peer
messages from T3. Active alerts appear ahead of routine work while the peer queue retains
native order. Ordinary alerts use the coalescing window. A critical condition can request
an immediate eligible wake or take priority at the next eligible turn. The condition key
ties updates and resolutions to one record and gives the wake path the current condition
state. Once hook delivery is ready for a covered condition, disable the bridge's direct T3 send
for that condition as the hook takes over. Keep the existing authorized route for other
conditions and keep Telegram paging independent of hook delivery.

Verify one open record per condition through grouped retries, resolve, stale updates and
reopen. Verify that a T3 outage leaves eligible owner paging available within the hourly
limit, that failed attempts are visible, and that switching or restoring a route produces
no duplicate deliveries. Verify safe wake or next-turn priority separately once the native
and owner authorization requirements are met.
