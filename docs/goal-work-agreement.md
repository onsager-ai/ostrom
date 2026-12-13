# Goal work attribution agreement case

Dec 20, 12:00 UTC review. The fixture uses the Semon #967 development pin
`04d1e5bc453a88ff909305a9bc6598a3e5164de1`.
[Semon lineage reference](https://github.com/onsager-ai/semon/blob/04d1e5bc453a88ff909305a9bc6598a3e5164de1/docs/reference/t3-delegation.md)
and [source fixture](https://github.com/onsager-ai/semon/blob/04d1e5bc453a88ff909305a9bc6598a3e5164de1/tests/fixtures/compatibility/t3-delegation.sql)
pin the scalar T3 identities. Ostrom's test supplies the corresponding projected rows and
synthetic cost and binding records.

For the complete synthetic window `[2026-11-30T00:00:00Z, 2026-12-02T00:00:00Z)`,
one assigned dispatch (`delegate-first`) on `thread-codex/run-codex` owns two incurred
attempts. The consumed `spawn-1` transfer links `thread-claude/run-claude`, whose
continuation is `run-claude-retry`. Only the retry has a dated, independent acceptance
receipt. Three disjoint usage IDs carry their own values and valuation classes.
The failed attempt is exact metered and the retry has a proxy valuation. The orphan's
exact metered usage remains explicitly unassigned. A remote reference remains unresolved
despite a same-named local run.

| Check before freezing | Field semantics exercised here |
| --- | --- |
| Semon lineage | A dispatch uses `(machine_key, delegate_id)`. A local attempt uses `(machine_key, child_thread_id, child_run_id)`. The remote candidate needs a verified mapping scoped to the parent machine and linked environment, plus the exact destination thread and run. Keep the query's manifest generation and each dispatch, link and run row's `_gen` distinct. |
| Semon usage | Each synthetic row has one usage ID, an incurred time, and one valuation class. Repeated links to the same qualified attempt contribute once. Conflicting or missing attempt links leave an unassigned row. Confirm qualified usage identity, supported grains, the usage-to-run link and valuation coverage. |
| Ostrom plan and AWB work assignment | The supplied assignment revision binds the qualified dispatch to the exact goal, plan revision ID and digest, and KR. Its effective interval and the separate synthetic approval interval govern attribution at incurred time. Confirm who can verify and publish the mapping, scope and effective bounds. |
| Ostrom and AWB acceptance | A separate receipt revision binds a same-lane checkpoint and its acceptance time to the exact attempt and target. The acceptance window uses the checkpoint time. Completion and cost links alone supply no acceptance. Confirm who can attest acceptance, the binding to the work, and how revisions and corrections should be represented. |

The [agreement test](../src/platform/goal-work-projection.test.ts) uses the normal Ostrom goal,
historical plan and checkpoint store reads, then invokes the internal read projection directly.
Current weekly-plan reads expose proposals and immutable history. Approval of the exact plan
digest and its effective time, the historical assignment, and the acceptance binding come from
explicit fixture input. Their producer format and authority are open. A legacy goal's decision
link, the proposed plan head and the checkpoint's generic evidence cannot establish those
bindings. The test leaves existing API and dashboard responses untouched.
