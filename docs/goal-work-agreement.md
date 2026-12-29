# Goal work attribution agreement case

Dec 20, 12:00 UTC review. The fixture uses Semon #967 development revision
`72f0da0088fd1cdf9b2bc6eeffd87b393fa869f5` (static check PASS; interface and shared
fixture unchanged from `f3b33d55a444387a93abdbcd27d37d2dd687a819`).
Semon owns the scalar T3 identities, dispatch and run evidence, and source coverage.
Ostrom's test supplies synthetic projected rows, including endpoint observations and their
publication generations, along with synthetic origin mappings, cost and binding records.
[Semon lineage reference](https://github.com/onsager-ai/semon/blob/72f0da0088fd1cdf9b2bc6eeffd87b393fa869f5/docs/reference/t3-delegation.md) ·
[Semon delegation fixture](https://github.com/onsager-ai/semon/blob/72f0da0088fd1cdf9b2bc6eeffd87b393fa869f5/tests/fixtures/compatibility/t3-delegation.sql) ·
[Semon base telemetry fixture](https://github.com/onsager-ai/semon/blob/72f0da0088fd1cdf9b2bc6eeffd87b393fa869f5/tests/fixtures/compatibility/t3-telemetry.sql)

Runtime status: the separately approved consumer remains at Ostrom PR #1150 head
`40967202d7cd1b6f2fb703c52d6ca38ca728fc7f`. This documentation pin does not claim a
runtime or production update.

For the complete synthetic window `[2026-11-30T00:00:00Z, 2026-12-02T00:00:00Z)`,
one assigned dispatch (`delegate-first`) on `thread-codex/run-codex` owns two incurred
attempts. The consumed `spawn-1` transfer links `thread-claude/run-claude`, whose
continuation is `run-claude-retry`. Only the retry has a dated, independent acceptance
receipt. Three exclusive model-step facts carry synthetic compute valuations. Exact metered
reconciles to $1.50 ($1.25 attributed to the failed attempt plus $0.25 unassigned for the orphan).
Proxy reconciles separately to $0.75, all attributed to the retry. These amounts are fixture
values. Their source revision is `synthetic-compute-valuations-v2`, with complete synthetic
fixture coverage as of `2026-12-02T01:00:00Z` over the same half-open UTC window. The projection
returns that source metadata with the values and rejects a different source window.
Attempt membership uses the verified run edges, run request times, and effective assignment
and approval. Usage attribution uses its own verified attempt link and incurred time.

The canonical usage key combines a verified producer origin with the exclusive
`fact_step.step_uid`. When exclusive model-step facts are unavailable for the usage, an
independently verified equivalent turn fact can supply a key in its own namespace. The
fixture supplies verification and exclusivity evidence as input. Copies and overlapping
observations are excluded. Unprovable grain is an explicit gap. Identical incurred times,
valuation classes, and amounts for a qualified key normalize to one value. Any disagreement
rejects that key with a conflict gap before window filtering. Repeated links to the same qualified
attempt count once. Competing or missing attempt links leave a valid value unassigned.

A resolved local dispatch needs a verified child-run observation and the thread and exact run
rows at both endpoints in the same snapshot. The orphan and remote references with missing
native IDs or no verified origin mapping remain unresolved. A verified mapping and an exact
destination thread and run pair resolve the remote reference even if the destination trimmed
unrelated runs. If the destination published coverage but its thread row is absent, the
projection reports `remote_thread_coverage_incomplete`, even when the exact run is retained.
With the destination thread present and the exact run absent, `remote_run_unmatched` requires
an explicit `runs_truncated=false`. A true, null, or absent flag gives
`remote_run_coverage_incomplete`.

Semon's `dim_t3_lineage_source` row records `lineage_coverage`, `runs_truncated`, and its own
`_gen`. `invalid_identifiers` records a scalar lineage validation failure. Base run facts
remain available and ancestry requires separate lineage evidence. A local edge with
`cancelled_run_id` can identify the exact incurred attempt. Its cancelled status supplies
neither a completion nor an acceptance.

Semon #968 separately pins the retry's hook and usage evidence at
`cc95565d979d343e8c7704a0a51561f454553de1`. The full `positive.json` SHA-256 is
`4f44f568449a0600167cf7ae287a15c1bb2ba2055f6e198d1c533aa05b0da0aa`.
The local excerpt supplies the resolved evidence for this consumer test.
[Pinned fixture](https://github.com/onsager-ai/semon/blob/cc95565d979d343e8c7704a0a51561f454553de1/docs/reference/fixtures/hook-lineage-v1/positive.json) ·
[Semon fixture reference](https://github.com/onsager-ai/semon/blob/cc95565d979d343e8c7704a0a51561f454553de1/docs/reference/hook-lineage-fixture.md) ·
[Local excerpt](../src/platform/fixtures/semon-hook-lineage-positive-excerpt.ts)

The registered delivery source gives producer origin `fixture-origin`. A successful
native Claude tool result establishes execution. The originating assistant message links
the call to exclusive `fact_step` `step-fixture-retry`. The source valuation ID
`usage-retry` identifies the valuation record. The projection keys the $0.75 metered proxy
fact at `2026-12-01T00:12:00Z` by producer origin and step identity. The independent T3
run-to-native-session link and #967 continuation bind the fact to
`delegate-first / thread-claude / run-claude-retry`. Ostrom's checkpoint supplies
acceptance. The 42,000 measured turn context tokens describe the evidence. Shared parent
overhead remains outside the valuation, with no residual allocation.

With only the ambient thread hint, the hook evidence can refer to either Claude run.
The consumer test drops the verified usage-to-attempt link while retaining the #967
lineage and Ostrom receipt. The full $0.75 then remains unassigned, and the attempts,
acceptance, unresolved remote reference and $1.50 exact metered reconciliation stay the
same.

Semon #968's immutable provenance retains the historical AWB #422 pin
`092111e8d86bece3a1129c4ef338621d73e7c641`. The reviewed AWB #422 integration draft is
`ba58251762c90e5df0ed54a2aaa948191312afab`, with the same JSONL SHA-256
`d75d9f80836df969dde96658c1134cddbb68fa240125ac8a16c0b1fd0e939803`; it allows rule and
invocation rows to interleave. Semon #968 documents replay of the monitored rule at the producer boundary.
The Ostrom test exercises repeated and reordered **resolved** usage observations and links
at the internal projection. Evaluation and deduplication of raw hook rows belong to the
upstream evidence path. [AWB #422](https://github.com/onsager-ai/agent-workbench/pull/422)

| Check before freezing | Field semantics exercised here |
| --- | --- |
| Semon lineage | A dispatch uses `(machine_key, delegate_id)`. Endpoint threads use `(machine_key, thread_id)` and exact runs use `(machine_key, thread_id, run_id)`. The remote mapping is scoped to the parent machine and linked environment. The manifest generation pins the query. The dispatch, link, endpoint thread and run, and source coverage rows each carry their own publication generation. |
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
