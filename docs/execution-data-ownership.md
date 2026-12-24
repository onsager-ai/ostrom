# Execution data ownership

An agent performs work in a session. The harness assigns an execution ID
to each attempt. The attempt can finish while the task is still open. Neither
a count of attempts nor a completed execution proves that work was delivered.

| Question | Source |
| --- | --- |
| Who owns the work and what was decided? | Ostrom roster, goals, decisions and checkpoints |
| Is the session busy or waiting right now? | The client's current harness observation, with freshness |
| What needs recovery after a restart? | Ostrom's open execution references, waits, cursors, leases and receipts |
| Which executions happened, what model ran and what did they cost? | Semon history and attributed usage |

Semon records [T3 runs](https://github.com/onsager-ai/semon/blob/main/docs/reference/asi-schema.md#L416-L439)
by source machine and run ID. [Provider turns](https://github.com/onsager-ai/semon/blob/main/docs/reference/asi-schema.md#L101-L133)
may lack a T3 run link. Never equate a thread with a provider session or
join a run across machines by its ID alone. A source-local observation is
useful for control even when historical attribution is missing.

## Migration phases

1. **Separate current state from history.** Keep the active execution and wait
   fields in the v1 API. Stop counting stored runs as work items or events.
   Importing a settled result alone must leave the current revision unchanged
   in SQLite and PostgreSQL. Settling an open execution must change it.
2. **Reduce duplicate collection.** Keep the current execution, closure of
   previously open work, and the evidence needed to detect consecutive
   failures after downtime. Preserve entries within enabled budget windows,
   since unlinked attempts affect coverage. Avoid copying unrelated completed
   history from each T3 detail page. Never delete existing rows during this change.
3. **Separate cost lookup from execution history.** Resolve outstanding
   native identities and fetch each linked Semon session once. Keep spend
   coverage and budget alerts correct when Semon is unavailable. A stale or
   incomplete response cannot establish zero spend or idle status.
4. **Move history consumers before retiring storage.** Inventory consumers of
   `/v1/runs`, failure alerts, budget windows and operator session links.
   Verify an authorized Semon read covers each historical query by source,
   lane and time, including missing joins. Compare with retained records
   before switching callers. Keep the compatibility API and existing rows
   until recovery, alerting and attribution work without them. No new event
   history table, destructive migration or dependence on Semon for live reads.

## What still needs local records

| Consumer | Required evidence and retirement condition |
| --- | --- |
| Current state, lane detail, health and goal drift | Open executions and wait reasons. Retain the latest observation locally for recovery. |
| Lane silence | Use source timestamps for settled work. Import time and cost attribution are not activity. |
| Consecutive failure stop | Retain the most recent reset and failures after it. A restart during a failure streak must preserve the alert. |
| Spend and budget alerts | Preserve exact session links, earliest in-scope start and missing-link counts until Semon supplies scope and coverage for each budget period. |
| Run list and operator linking | Keep local lookup by ID for existing callers. Use [Semon for history](platform.md#live-execution-and-history). |

A direct swap of the historical endpoint is unsafe today. Semon's T3 fact
has an origin, thread and run ID but no Ostrom lane ID. The current roster
alone would assign older work to the wrong owner after a move. Before
retiring local rows, verify historical ownership intervals, paused lanes,
cross-machine ID collisions, and incomplete sources on the authorized feed.
