# Managed duty review

An editor can propose giving a coordinator
responsibility for reviewing overdue work. The coordinator can see a warning
for an overdue, open objective. A held objective stays held. No publication
moves ownership, changes deadlines or adds a permission.

The [dashboard](../src/platform/dashboard.ts) can mount the
[request handler](../src/platform/managed-duties-http.ts) using its optional
`duties` argument. The CLI leaves it off. The embedding host supplies one
organization scope, authorized current facts, a dedicated persistent SQLite
journal and an Agent Workbench (AWB) evaluator. A caller cannot choose
the identity, audience, targets, facts or evaluator in the request body.
The [fixture](../src/platform/managed-duties.fixture.ts) supplies synthetic
identities only. Never use its identity selector for a live session.

The dashboard checks the signed Access subject and email against an explicit
reviewer list. Browser writes require the dashboard's HTTPS origin. Preview
servers and shared dashboard tokens cannot enable this feature. A separate
Access audience and pinned service identity identify the single target.
The target can only download and acknowledge its own publication and read
the observations authorized for that target. Changing the service identity
requires reviewing its enrollment. Never reuse a target ID for a different
recipient. This integration does not provision identities or change Access.

Access identifies the caller. The host must also supply `currentGrant(actor)`
from an independent, authoritative local source on each use. Return null
for unknown, stale, unavailable or ambiguous authority. Each grant binds
the subject, scope and role to a UTC validity interval and explicit revocation
status. Human grants include the verified email. The service grant binds
the Coordinator role to both the enrolled target and current responsible
party. A partial activity feed cannot establish that role.

After parsing the request and acquiring the journal lock, Ostrom checks
the grant and assertion expiry. It checks again before commit. A failed
check rolls back the action and withholds the response data. A delayed
receipt requires current authority even when the reported application
predates revocation. A valid late receipt keeps its original application
time. Before rollout, the operator must demonstrate that revoking access
blocks a still-unexpired assertion. The CLI has no such source configured.

## Review and publication

Open `GET /duties` as an editor, choose the advisory duty, and enter a UTC
time. Preview the new revision. A scoped approver can approve that exact
revision and then publish it. Each action reloads the current role binding
and rejects a changed binding, changed target list or stale publishing base.
The revision saves the complete policy and the enrolled target IDs so a
later software change cannot silently replace a published rule. The preview uses
current observations, so its list may change while the rule stays fixed.
The intended revision changes at the later of publication and the approved
effective time. The previous revision remains in force until then.

The same actions are available under `/v1/duties/`.

| Method and suffix | Who | Input or result |
| --- | --- | --- |
| GET status | Reviewer, editor or approver | Revision history, intended revision and latest receipt per target |
| POST draft | Editor | `base`, `enabled`, `effectiveAt` |
| POST preview | Reviewer, editor or approver | `revision` returns current findings and permission and ownership changes |
| POST approve, POST publish | Approver | `revision` |
| POST rollback | Editor | `base`, `restoreFrom`, `effectiveAt` create a new draft from a published revision |
| GET pull | Enrolled target | Currently effective publication without objective facts or people |
| GET context | Single enrolled target | Current publication and scoped observations from one read |
| POST receipt | Enrolled target | `scope`, `revision`, `appliedAt`, `result` equal to `applied` after successful load |

A target retains its last validated settings offline. Ostrom marks that target
stale. A successful download does not count as application. The target can
finish loading an older revision after a newer one takes effect. Its receipt
is retained with the real application time and marked stale. The latest
application time determines the displayed revision. A delayed retry cannot
move that time backwards, and a superseded revision that never took effect
cannot be acknowledged. A receipt records
what the authenticated target reports, without proving enforcement in a
particular harness. An offline target must withhold advice based on uncertain
facts. Rollback goes through the same approval and publication steps with
a new revision and fresh facts. It never erases older receipts.

## One target

The v1 context contains `scope`, `role` (`coordinator`), `sources`
(`objectives` with `open` and `overdue`), `publication`, `observations`
and `now`. The host must check the current responsible role, review scope,
parent version and freshness before providing observations. A review's
deadline applies only to that review. A missing deadline, missing hold state,
stale assignment or conflicting role produces an unknown outcome. The
preview reports matched, held, clear and unknown counts separately.
An application receipt alone cannot verify the actual finding. Compare
the consumer's result with the current manual disposition for the same
review before expanding. Keep assignment, custody, accepted handoff,
reporting and escalation under manual review.

The production evaluator, authenticated fact source and enrollment require
operator integration. The hosted fixture exercises the interface with
synthetic inputs. It cannot establish live adoption.

## Integration evidence

The [cross-product case](../scripts/managed-duty-integration.test.mjs) runs
the pinned AWB CLI with synthetic data. Ostrom previews use the stateless
`awb policy evaluate` command. The test passes the single-target context on
stdin to `awb policy managed TARGET SCOPE ROLE STATE_DIR`. The fixture supplies
the enrolled identity, scope and role separately from the input.

A second process opens the same private state directory with fresh facts.
Its findings change while the first application time stays fixed. Submitting
the returned receipt again leaves one entry in Ostrom. A separate standalone
history verifies that preview, application and rollback produce the same
findings. These checks do not grant access or establish live adoption.
