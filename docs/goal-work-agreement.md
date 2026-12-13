# Goal work attribution agreement case

Dec 20, 12:00 UTC review. The fixture uses Semon #967 development revision
`41533efa0074273f03b2b21fd18933cab456abb0`, pending CI and review on that revision.
Semon owns the scalar T3 identities, dispatch and run evidence, and source coverage.
Ostrom's test supplies synthetic projected rows and cost and binding records.
[Semon lineage reference](https://github.com/onsager-ai/semon/blob/41533efa0074273f03b2b21fd18933cab456abb0/docs/reference/t3-delegation.md) ·
[Semon source fixture](https://github.com/onsager-ai/semon/blob/41533efa0074273f03b2b21fd18933cab456abb0/tests/fixtures/compatibility/t3-delegation.sql)

For the complete synthetic window `[2026-11-30T00:00:00Z, 2026-12-02T00:00:00Z)`,
one assigned dispatch (`delegate-first`) on `thread-codex/run-codex` owns two incurred
attempts. The consumed `spawn-1` transfer links `thread-claude/run-claude`, whose
continuation is `run-claude-retry`. Only the retry has a dated, independent acceptance
receipt. Three exclusive model-step facts carry synthetic compute valuations. Exact metered
reconciles to $1.50 ($1.25 attributed to the failed attempt plus $0.25 unassigned for the orphan).
Proxy reconciles separately to $0.75, all attributed to the retry. These amounts are fixture
values. Their source revision is `synthetic-compute-valuations-v1`, with complete synthetic
fixture coverage as of `2026-12-02T01:00:00Z` over the same half-open UTC window. The projection
returns that source metadata with the values and rejects a different source window.

The canonical usage key combines a verified producer origin with the exclusive
`fact_step.step_uid`. When exclusive model-step facts are unavailable for the usage, an
independently verified equivalent turn fact can supply a key in its own namespace. The
fixture supplies verification and exclusivity evidence as input. Copies and overlapping
observations are excluded. Unprovable grain is an explicit gap. Identical incurred times,
valuation classes, and amounts for a qualified key normalize to one value. Any disagreement
rejects that key with a conflict gap before window filtering. Repeated links to the same qualified
attempt count once. Competing or missing attempt links leave a valid value unassigned.

The orphan and remote references with missing native IDs or no verified origin mapping
remain unresolved. A verified mapping and an exact destination thread and run pair resolve
the remote reference even if the destination trimmed unrelated runs. When the exact pair is
absent, `remote_run_unmatched` requires an explicit `runs_truncated=false` from the mapped
destination. A true, null, or absent flag gives `remote_run_coverage_incomplete`.

Semon's `dim_t3_lineage_source` row records `lineage_coverage`, `runs_truncated`, and its own
`_gen`. `invalid_identifiers` records a scalar lineage validation failure. Base run facts
remain available and ancestry requires separate lineage evidence. A local edge with
`cancelled_run_id` can identify the exact incurred attempt. Its cancelled status supplies
neither a completion nor an acceptance.

The provisional AWB #422 behavior at `092111e8d86bece3a1129c4ef338621d73e7c641` allows
rule and invocation rows to interleave. `invocation_id` fans out rule rows only. Neither row
supplies usage, cost, or billing evidence. Only the independently verified qualified usage fact
supplies a valuation. [AWB #422](https://github.com/onsager-ai/agent-workbench/pull/422)

| Check before freezing | Field semantics exercised here |
| --- | --- |
| Semon lineage | A dispatch uses `(machine_key, delegate_id)`. A local attempt uses `(machine_key, child_thread_id, child_run_id)`. The remote candidate needs a verified mapping scoped to the parent machine and linked environment, plus the exact destination thread and run. The manifest generation pins the query. The dispatch, link, run, and source coverage rows each carry their own publication generation. |
| Semon usage | Each normalized usage fact has an incurred time and one valuation class. Confirm the live usage-to-run binding and valuation coverage against the producer. |
| Ostrom plan and AWB work assignment | The supplied assignment revision binds the qualified dispatch to the exact goal, plan revision ID and digest, and KR. Its effective interval and the separate synthetic approval interval govern attribution at incurred time. Confirm who can verify and publish the mapping, scope and effective bounds. |
| Ostrom and AWB acceptance | A separate receipt revision binds a same-lane checkpoint and its acceptance time to the exact attempt and target. The acceptance window uses the checkpoint time. Completion and cost links alone supply no acceptance. Confirm who can attest acceptance, the binding to the work, and how revisions and corrections should be represented. |

The [agreement test](../src/platform/goal-work-projection.test.ts) uses the normal Ostrom goal,
historical plan and checkpoint store reads, then invokes the internal read projection directly.
Current weekly-plan reads expose proposals and immutable history. Approval of the exact plan
digest and its effective time, the historical assignment, and the acceptance binding come from
explicit fixture input. Their producer format and authority are open. A legacy goal's decision
link, the proposed plan head and the checkpoint's generic evidence cannot establish those
bindings. The test leaves existing API and dashboard responses untouched.
