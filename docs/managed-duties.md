# Managed duty review

This synthetic implementation lets an editor propose giving a coordinator
responsibility for reviewing overdue work. The coordinator can see a warning
for an overdue, open objective. A held objective stays held. No publication
moves ownership, changes deadlines or adds a permission.

The [request handler](../src/platform/managed-duties-http.ts) has no live
listener or production registration. Its host supplies a trusted identity,
one organization scope, authorized current facts, an isolated SQLite
database and an Agent Workbench (AWB) evaluator. A caller cannot choose
the identity, audience, targets, facts or evaluator in the request body.
The [fixture](../src/platform/managed-duties.fixture.ts) supplies synthetic
identities only. Never use its identity selector for a live session.

## Review and publication

Open `GET /duties` as an editor, choose the advisory duty, and enter a UTC
time. Preview the new revision. A scoped approver can approve that exact
revision and then publish it. Each action reloads the current role binding
and rejects a changed binding or stale publishing base. The preview uses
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

## Integration evidence

The [cross-product case](../scripts/managed-duty-integration.test.mjs) exercises
the managed request handler, AWB's synthetic consumer and the standalone CLI
against the same facts. It compares findings, submits the consumer's returned
receipt and checks that only its own target changes. Standalone history and
preview scratch data use separate temporary directories. Git, Markdown,
a hosted service and a particular agent harness are unnecessary for the
workflow itself.
